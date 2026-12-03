import { randomUUID } from 'node:crypto';
import type { ContentStore } from '../content/database.js';
import { channelControl } from '../content/lifecycle.js';
import {
  AffiliateError,
  addBangkokDays,
  bangkokDayRangeUnixSec,
  bangkokTimeIct,
  bangkokToday,
  enumerateBangkokDates,
  isValidAutoSyncTimeIct,
  normalizeUsername,
  type AffiliateAccount,
  type LinkEvidence,
  type SyncAccountProgress,
  type SyncOperationProgress,
  type SyncTriggerKind,
} from './contracts.js';
import type { AffiliateStore } from './database.js';
import { parseShopeeCookieInput, type AffiliateCookieVault } from './dpapi.js';
import { ShopeeAffiliateClient, ShopeeClientError } from './client.js';

export interface AffiliateSyncCoordinatorOptions {
  store: AffiliateStore;
  vault: AffiliateCookieVault;
  client: ShopeeAffiliateClient;
  contentStore?: ContentStore | undefined;
  scanState?: (() => { busy: boolean }) | undefined;
  now?: (() => Date) | undefined;
  accountJitterMs?: (() => number) | undefined;
}

function defaultAccountJitterMs(): number {
  return 15_000 + Math.floor(Math.random() * 30_001);
}

function extractCsrfFromHeader(cookieHeader: string): string | null {
  for (const seg of cookieHeader.split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    if (seg.slice(0, idx).trim() === 'csrftoken') {
      const value = seg.slice(idx + 1).trim();
      return value || null;
    }
  }
  return null;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class AffiliateSyncCoordinator {
  private readonly store: AffiliateStore;
  private readonly vault: AffiliateCookieVault;
  private readonly client: ShopeeAffiliateClient;
  private readonly contentStore: ContentStore | undefined;
  private readonly scanState: (() => { busy: boolean }) | undefined;
  private readonly now: () => Date;
  private readonly accountJitterMs: () => number;

  private readonly operations = new Map<string, SyncOperationProgress>();
  private activeOperationId: string | null = null;
  private activePromise: Promise<void> | null = null;
  private shutdownController = new AbortController();
  private schedulerTimer: ReturnType<typeof setTimeout> | null = null;
  private schedulerStopped = false;
  private lastScheduledDay: string | null = null;

  constructor(options: AffiliateSyncCoordinatorOptions) {
    this.store = options.store;
    this.vault = options.vault;
    this.client = options.client;
    this.contentStore = options.contentStore;
    this.scanState = options.scanState;
    this.now = options.now ?? (() => new Date());
    this.accountJitterMs = options.accountJitterMs ?? defaultAccountJitterMs;
  }

  syncV2ChannelsFromContentStore(): void {
    if (!this.contentStore) return;
    const nowIso = this.now().toISOString();
    let channels;
    try {
      channels = this.contentStore.channels();
    } catch {
      return;
    }
    for (const channel of channels) {
      let archived = false;
      try {
        archived = channelControl(this.contentStore, channel.id).state === 'ARCHIVED';
      } catch {
        archived = false;
      }
      this.store.upsertV2ChannelAccount({
        affiliateAccountId: `v2:${channel.id}`,
        channelId: channel.id,
        displayLabel: channel.name,
        archived,
        nowIso,
      });
    }
  }

  private v2ChannelForAccount(affiliateAccountId: string): { channelId: string; publishingAccountId: string | null } | null {
    if (!this.contentStore) return null;
    const links = this.store.linksForAccount(affiliateAccountId);
    const active = links.find(l => l.effectiveTo === null) ?? links.at(-1);
    const channelId = active?.channelId ?? (affiliateAccountId.startsWith('v2:') ? affiliateAccountId.slice(3) : null);
    if (!channelId) return null;
    const channel = this.contentStore.channel(channelId);
    return channel ? { channelId: channel.id, publishingAccountId: channel.publishingAccountId ?? null } : null;
  }

  async saveCookieForAccount(
    affiliateAccountId: string,
    input: { cookieInput: string; revision: number; confirmUsername?: string | undefined },
  ): Promise<{ account: AffiliateAccount; cookieNames: string[]; strippedCount: number }> {
    this.syncV2ChannelsFromContentStore();
    const account = this.store.account(affiliateAccountId);
    if (!account) {
      throw new AffiliateError(404, 'ACCOUNT_NOT_FOUND', 'ไม่พบบัญชีที่เลือก');
    }
    if (account.revision !== input.revision) {
      throw new AffiliateError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีถูกเปลี่ยนแปลงแล้ว กรุณารีเฟรชก่อนบันทึกใหม่');
    }

    const parsed = parseShopeeCookieInput(input.cookieInput);
    const nowIso = this.now().toISOString();
    // Preserve an already-working saved cookie's status if a draft replacement fails verification.
    const recordDraftFailure = (sessionStatus: AffiliateAccount['sessionStatus'], errorCode: string, errorMessage: string) => {
      if (account.cookieConfigured && account.sessionStatus === 'connected') return;
      this.store.markAccountSessionFailure({
        affiliateAccountId,
        sessionStatus,
        errorCode,
        errorMessage,
        nowIso,
      });
    };

    let profile;
    try {
      profile = await this.client.fetchProfile(parsed.cookieHeader, parsed.csrfToken, this.shutdownController.signal);
    } catch (error) {
      if (error instanceof ShopeeClientError) {
        const status = error.kind === 'EXPIRED' ? 'expired' : error.kind === 'CAPTCHA' ? 'captcha' : 'error';
        recordDraftFailure(status, error.code, error.message);
        const httpStatus = error.kind === 'EXPIRED' ? 401 : error.kind === 'CAPTCHA' ? 403 : 502;
        throw new AffiliateError(httpStatus, error.code, error.message);
      }
      throw error;
    }

    const actualNorm = normalizeUsername(profile.shopeeUserName);
    let linkEvidence: LinkEvidence | undefined;

    if (account.accountOrigin === 'v2') {
      const v2Channel = this.v2ChannelForAccount(affiliateAccountId);
      const expectedPublishing = normalizeUsername(v2Channel?.publishingAccountId);
      if (expectedPublishing) {
        if (actualNorm !== expectedPublishing) {
          recordDraftFailure(
            'mismatch',
            'ACCOUNT_MISMATCH',
            `Cookie เป็นของ @${profile.shopeeUserName} แต่ช่องนี้ผูกกับ @${v2Channel!.publishingAccountId}`,
          );
          throw new AffiliateError(
            409,
            'ACCOUNT_MISMATCH',
            `Cookie นี้เป็นของบัญชี @${profile.shopeeUserName} ไม่ตรงกับบัญชีของช่อง (@${v2Channel!.publishingAccountId})`,
            { expectedUsername: v2Channel!.publishingAccountId, actualUsername: profile.shopeeUserName },
          );
        }
        linkEvidence = 'exact_username_match';
      } else {
        // V2 channel has no publishingAccountId yet; require explicit operator confirmation of detected username.
        const confirmed = normalizeUsername(input.confirmUsername);
        if (!confirmed || confirmed !== actualNorm) {
          throw new AffiliateError(
            409,
            'USERNAME_CONFIRMATION_REQUIRED',
            `ตรวจพบบัญชี Shopee @${profile.shopeeUserName} (ID: ${profile.affiliateId}) — กรุณายืนยันว่าตรงกับช่องนี้ก่อนบันทึก`,
            { detectedUsername: profile.shopeeUserName, shopeeAffiliateId: profile.affiliateId },
          );
        }
        linkEvidence = 'operator_confirmed';
      }
    } else if (account.shopeeAffiliateId && account.shopeeAffiliateId !== profile.affiliateId) {
      recordDraftFailure(
        'mismatch',
        'ACCOUNT_MISMATCH',
        `Cookie เป็นของ @${profile.shopeeUserName} ไม่ตรงกับบัญชีเดิม (@${account.verifiedUsername ?? account.shopeeAffiliateId})`,
      );
      throw new AffiliateError(
        409,
        'ACCOUNT_MISMATCH',
        `Cookie นี้เป็นของ @${profile.shopeeUserName} ไม่ตรงกับบัญชีเดิม (@${account.verifiedUsername ?? account.shopeeAffiliateId})`,
        { expectedUsername: account.verifiedUsername, actualUsername: profile.shopeeUserName },
      );
    }

    const duplicate = this.store.findActiveByShopeeAffiliateId(profile.affiliateId, affiliateAccountId);
    if (duplicate) {
      throw new AffiliateError(
        409,
        'DUPLICATE_AFFILIATE_ACCOUNT',
        `บัญชี Shopee @${profile.shopeeUserName} (ID: ${profile.affiliateId}) ถูกผูกอยู่กับ "${duplicate.displayLabel}" แล้ว`,
        { existingAccountId: duplicate.affiliateAccountId, existingLabel: duplicate.displayLabel },
      );
    }

    let checkoutCapMicro: number | null = null;
    try {
      checkoutCapMicro = await this.client.fetchCheckoutCap(parsed.cookieHeader, parsed.csrfToken, this.shutdownController.signal);
    } catch (error) {
      if (error instanceof ShopeeClientError && (error.kind === 'EXPIRED' || error.kind === 'CAPTCHA')) {
        const status = error.kind === 'EXPIRED' ? 'expired' : 'captcha';
        recordDraftFailure(status, error.code, error.message);
        throw new AffiliateError(error.kind === 'EXPIRED' ? 401 : 403, error.code, error.message);
      }
    }

    let updated: AffiliateAccount;
    try {
      updated = await this.vault.saveCookieWithCommit(affiliateAccountId, parsed.cookieHeader, () =>
        this.store.recordCookieVerified({
          affiliateAccountId,
          expectedRevision: input.revision,
          shopeeAffiliateId: profile.affiliateId,
          shopeeUserId: profile.userId,
          verifiedUsername: profile.shopeeUserName,
          cookieSha256Prefix: parsed.sha256Prefix,
          checkoutCapMicro,
          linkEvidence,
          nowIso,
        }),
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'ACCOUNT_REVISION_CONFLICT') {
        throw new AffiliateError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีถูกเปลี่ยนแปลงแล้ว กรุณารีเฟรชก่อนบันทึกใหม่');
      }
      throw error;
    }

    return {
      account: updated,
      cookieNames: parsed.cookieNames,
      strippedCount: parsed.strippedCount,
    };
  }

  async deleteCookieForAccount(affiliateAccountId: string, expectedRevision: number): Promise<AffiliateAccount> {
    const account = this.store.account(affiliateAccountId);
    if (!account) throw new AffiliateError(404, 'ACCOUNT_NOT_FOUND', 'ไม่พบบัญชีที่เลือก');
    let cleared: AffiliateAccount;
    try {
      // Commit DB metadata clearance first so a concurrent revision conflict never deletes a still-active DPAPI file.
      cleared = this.store.clearCookieMetadata(affiliateAccountId, expectedRevision, this.now().toISOString());
    } catch (error) {
      if (error instanceof Error && error.message === 'ACCOUNT_REVISION_CONFLICT') {
        throw new AffiliateError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีถูกเปลี่ยนแปลงแล้ว กรุณารีเฟรช');
      }
      throw error;
    }
    await this.vault.deleteCookie(affiliateAccountId);
    return cleared;
  }

  getActiveOperation(): SyncOperationProgress | null {
    if (!this.activeOperationId) return null;
    const op = this.operations.get(this.activeOperationId);
    return op ? structuredClone(op) : null;
  }

  getOperation(operationId: string): SyncOperationProgress | null {
    const op = this.operations.get(operationId);
    return op ? structuredClone(op) : null;
  }

  startSync(options?: {
    accountIds?: string[] | undefined;
    lookbackDays?: 7 | 14 | 30 | 90 | undefined;
    triggerKind?: SyncTriggerKind | undefined;
  }): SyncOperationProgress {
    if (this.activeOperationId) {
      throw new AffiliateError(409, 'SYNC_ALREADY_RUNNING', 'กำลังซิงก์ข้อมูล Shopee Affiliate อยู่แล้ว', {
        operationId: this.activeOperationId,
      });
    }

    this.syncV2ChannelsFromContentStore();
    const all = this.store.accounts();
    let targets: AffiliateAccount[];
    if (options?.accountIds && options.accountIds.length > 0) {
      const wanted = new Set(options.accountIds);
      targets = all.filter(a => wanted.has(a.affiliateAccountId));
      if (targets.length !== wanted.size) {
        throw new AffiliateError(404, 'ACCOUNT_NOT_FOUND', 'ไม่พบบัญชีที่ระบุ');
      }
      targets = targets.filter(a => a.cookieConfigured);
    } else {
      targets = all.filter(a => !a.archived && a.cookieConfigured);
    }

    if (targets.length === 0) {
      throw new AffiliateError(400, 'NO_CONFIGURED_ACCOUNTS', 'ยังไม่มีบัญชีที่เชื่อมต่อ Cookie สำหรับซิงก์ข้อมูล');
    }

    const operationId = randomUUID();
    const triggerKind = options?.triggerKind ?? 'manual';
    const progress: SyncOperationProgress = {
      operationId,
      triggerKind,
      status: 'RUNNING',
      startedAt: this.now().toISOString(),
      finishedAt: null,
      currentAccountId: null,
      accounts: targets.map<SyncAccountProgress>(a => ({
        affiliateAccountId: a.affiliateAccountId,
        displayLabel: a.displayLabel,
        state: 'QUEUED',
        lookbackDays: null,
        startedAt: null,
        finishedAt: null,
        checkoutsUpserted: 0,
        ordersUpserted: 0,
        itemsUpserted: 0,
        clicksCounted: 0,
        validationsUpserted: 0,
        errorCode: null,
        errorMessage: null,
      })),
    };

    this.operations.set(operationId, progress);
    while (this.operations.size > 20) {
      const oldest = this.operations.keys().next().value;
      if (oldest && oldest !== operationId) this.operations.delete(oldest);
      else break;
    }

    this.activeOperationId = operationId;
    this.activePromise = this.runOperation(progress, targets, options?.lookbackDays).finally(() => {
      if (this.activeOperationId === operationId) {
        this.activeOperationId = null;
        this.activePromise = null;
      }
    });

    return structuredClone(progress);
  }

  async waitForIdle(): Promise<void> {
    if (this.activePromise) {
      await this.activePromise;
    }
  }

  private async runOperation(
    progress: SyncOperationProgress,
    targets: AffiliateAccount[],
    explicitLookbackDays?: 7 | 14 | 30 | 90,
  ): Promise<void> {
    const settings = this.store.settings();
    let anyFailed = false;

    for (let i = 0; i < targets.length; i++) {
      if (this.shutdownController.signal.aborted) break;
      const target = targets[i]!;
      const item = progress.accounts[i]!;

      if (i > 0) {
        try {
          await sleepAbortable(this.accountJitterMs(), this.shutdownController.signal);
        } catch {
          break;
        }
      }

      progress.currentAccountId = target.affiliateAccountId;
      item.state = 'SYNCING';
      item.startedAt = this.now().toISOString();

      const freshAccount = this.store.account(target.affiliateAccountId) ?? target;
      const lookbackDays = explicitLookbackDays ?? (freshAccount.lastSuccessAt === null ? settings.initialLookbackDays : settings.refreshLookbackDays);
      item.lookbackDays = lookbackDays;

      const today = bangkokToday(this.now());
      const rangeFrom = addBangkokDays(today, -(lookbackDays - 1));
      const rangeTo = today;
      const dates = enumerateBangkokDates(rangeFrom, rangeTo);
      const { startSec } = bangkokDayRangeUnixSec(rangeFrom);
      const { endSec } = bangkokDayRangeUnixSec(rangeTo);
      const runId = randomUUID();

      try {
        const cookieHeader = await this.vault.readCookie(target.affiliateAccountId);
        if (!cookieHeader) {
          throw new ShopeeClientError('EXPIRED', 'COOKIE_MISSING', 'ไม่พบไฟล์ Cookie ที่เข้ารหัสไว้ กรุณาใส่ Cookie ใหม่');
        }
        const csrfToken = extractCsrfFromHeader(cookieHeader);

        // 1. Verify profile & identity match before writing any rows.
        const profile = await this.client.fetchProfile(cookieHeader, csrfToken, this.shutdownController.signal);
        if (freshAccount.shopeeAffiliateId && freshAccount.shopeeAffiliateId !== profile.affiliateId) {
          throw new ShopeeClientError(
            'ERROR',
            'ACCOUNT_MISMATCH',
            `Cookie ของ "${freshAccount.displayLabel}" เปลี่ยนเป็นบัญชี @${profile.shopeeUserName} ไม่ตรงกับที่ผูกไว้`,
          );
        }

        // 2. Checkout cap (best effort; fail closed on auth/CAPTCHA).
        let checkoutCapMicro: number | null = null;
        try {
          checkoutCapMicro = await this.client.fetchCheckoutCap(cookieHeader, csrfToken, this.shutdownController.signal);
        } catch (err) {
          if (err instanceof ShopeeClientError && (err.kind === 'EXPIRED' || err.kind === 'CAPTCHA')) throw err;
        }

        // 3. Conversions (all traffic scopes in one pass so UI toggles cleanly).
        const { checkouts } = await this.client.fetchConversions(cookieHeader, startSec, endSec, {
          csrfToken,
          signal: this.shutdownController.signal,
        });

        // 4. Daily clicks per Bangkok calendar day.
        const dailyClicks = await this.client.fetchDailyClicks(cookieHeader, dates, {
          csrfToken,
          signal: this.shutdownController.signal,
        });

        // 5. Validation cycles (validation_detail/v2).
        const { validations } = await this.client.fetchValidations(cookieHeader, startSec, endSec, {
          csrfToken,
          signal: this.shutdownController.signal,
        });

        const finishedAt = this.now().toISOString();
        const counts = this.store.commitAccountSync({
          runId,
          operationId: progress.operationId,
          affiliateAccountId: target.affiliateAccountId,
          triggerKind: progress.triggerKind,
          rangeFrom,
          rangeTo,
          startedAt: item.startedAt,
          finishedAt,
          checkoutCapMicro,
          verifiedUsername: profile.shopeeUserName,
          shopeeAffiliateId: profile.affiliateId,
          shopeeUserId: profile.userId,
          checkouts,
          dailyClicks,
          validations,
        });

        item.state = 'DONE';
        item.finishedAt = finishedAt;
        item.checkoutsUpserted = counts.checkoutsUpserted;
        item.ordersUpserted = counts.ordersUpserted;
        item.itemsUpserted = counts.itemsUpserted;
        item.clicksCounted = counts.clicksCounted;
        item.validationsUpserted = counts.validationsUpserted;
      } catch (error) {
        anyFailed = true;
        const finishedAt = this.now().toISOString();
        let accountState: SyncAccountProgress['state'] = 'ERROR';
        let sessionStatus: AffiliateAccount['sessionStatus'] = 'error';
        let errorCode = 'SYNC_ERROR';
        let errorMessage = error instanceof Error ? error.message : 'ซิงก์ข้อมูลไม่สำเร็จ';

        if (error instanceof ShopeeClientError) {
          errorCode = error.code;
          errorMessage = error.message;
          if (error.kind === 'EXPIRED') {
            accountState = 'EXPIRED';
            sessionStatus = 'expired';
          } else if (error.kind === 'CAPTCHA') {
            accountState = 'CAPTCHA';
            sessionStatus = 'captcha';
          } else if (error.code === 'ACCOUNT_MISMATCH') {
            accountState = 'ERROR';
            sessionStatus = 'mismatch';
          }
        }

        this.store.recordSyncRunFailure({
          runId,
          operationId: progress.operationId,
          affiliateAccountId: target.affiliateAccountId,
          triggerKind: progress.triggerKind,
          rangeFrom,
          rangeTo,
          status: accountState,
          sessionStatus,
          startedAt: item.startedAt,
          finishedAt,
          errorCode,
          errorMessage,
        });

        item.state = accountState;
        item.finishedAt = finishedAt;
        item.errorCode = errorCode;
        item.errorMessage = errorMessage;
      }
    }

    if (this.shutdownController.signal.aborted) {
      const abortedAt = this.now().toISOString();
      for (const item of progress.accounts) {
        if (item.state === 'QUEUED') {
          item.state = 'ERROR';
          item.finishedAt = abortedAt;
          item.errorCode = 'SYNC_ABORTED';
          item.errorMessage = 'หยุดการซิงก์ก่อนครบทุกบัญชี';
          anyFailed = true;
        }
      }
    }

    progress.currentAccountId = null;
    progress.finishedAt = this.now().toISOString();
    progress.status = anyFailed ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
  }

  evaluateScheduledTick(): { triggered: boolean; reason: string; operationId?: string } {
    const settings = this.store.settings();
    if (!settings.autoSyncEnabled) {
      return { triggered: false, reason: 'disabled' };
    }
    const currentDate = this.now();
    const timeIct = bangkokTimeIct(currentDate);
    if (!isValidAutoSyncTimeIct(timeIct)) {
      return { triggered: false, reason: 'collector-scan-window' };
    }
    if (timeIct < settings.autoSyncTimeIct) {
      return { triggered: false, reason: 'before-scheduled-time' };
    }
    if (this.scanState?.().busy) {
      return { triggered: false, reason: 'scan-busy' };
    }
    if (this.activeOperationId) {
      return { triggered: false, reason: 'sync-running' };
    }
    const today = bangkokToday(currentDate);
    if (this.lastScheduledDay === today) {
      return { triggered: false, reason: 'already-ran-today' };
    }
    const ranInDb = this.store.db.prepare(`
      SELECT 1 FROM affiliate_sync_runs
      WHERE trigger_kind = 'scheduled'
        AND date(datetime(started_at, '+7 hours')) = ?
      LIMIT 1
    `).get(today);
    if (ranInDb) {
      this.lastScheduledDay = today;
      return { triggered: false, reason: 'already-ran-today' };
    }

    this.syncV2ChannelsFromContentStore();
    const configured = this.store.accounts().filter(a => !a.archived && a.cookieConfigured);
    if (!configured.length) {
      return { triggered: false, reason: 'no-configured-accounts' };
    }

    const op = this.startSync({ triggerKind: 'scheduled' });
    this.lastScheduledDay = today;
    return { triggered: true, reason: 'started', operationId: op.operationId };
  }

  startScheduler(intervalMs = 60_000): void {
    if (this.schedulerTimer || this.schedulerStopped) return;
    const loop = () => {
      if (this.schedulerStopped) return;
      try {
        this.evaluateScheduledTick();
      } catch {
        // Non-fatal background schedule guard.
      }
      if (!this.schedulerStopped) {
        this.schedulerTimer = setTimeout(loop, intervalMs);
        this.schedulerTimer.unref?.();
      }
    };
    this.schedulerTimer = setTimeout(loop, intervalMs);
    this.schedulerTimer.unref?.();
  }

  stopScheduler(): void {
    this.schedulerStopped = true;
    this.shutdownController.abort();
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }
}
