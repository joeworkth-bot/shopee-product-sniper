import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AffiliateError } from '../affiliate/contracts.js';
import { ShopeeAffiliateClient, ShopeeClientError } from '../affiliate/client.js';
import { parseShopeeCookieInput } from '../affiliate/dpapi.js';
import type { ContentStore } from '../content/database.js';
import { ScoutAlertDispatcher } from '../core/notifications.js';
import { pauseQueue } from '../runtime/jobs.js';
import { recordScanEvent } from '../runtime/scan-recovery.js';
import { launchOutsideJob } from '../runtime/windows-process.js';
import { inTransaction, type SqliteDatabase } from '../storage/database.js';
import type { Repositories } from '../storage/repositories.js';
import {
  MAX_FAILOVER_COOLDOWN_MS,
  MIN_FAILOVER_COOLDOWN_MS,
  normalizeShopeeUsername,
  parseProxyUrl,
  ScoutError,
  type ScoutAccount,
  type ScoutAuthMode,
  type ScoutFailoverResult,
} from './contracts.js';
import { ScoutStore } from './database.js';
import type { ScoutSecretVault } from './vault.js';

export interface MonetizationIdentitySnapshot {
  usernames: Set<string>;
  userIds: Set<string>;
  affiliateIds: Set<string>;
}

export interface ScoutPoolOptions {
  contentRoot?: string | undefined;
  contentStore?: ContentStore | undefined;
  vault?: ScoutSecretVault | undefined;
  alerts?: ScoutAlertDispatcher | undefined;
  affiliateClient?: Pick<ShopeeAffiliateClient, 'fetchProfile'> | undefined;
  monetizationIdentities?: (() => MonetizationIdentitySnapshot) | undefined;
  launchChrome?: ((chromePath: string, args: string[]) => Promise<number>) | undefined;
  chromePath?: string | undefined;
  failoverCooldownMs?: (() => number) | undefined;
  now?: (() => Date) | undefined;
}

export interface ScoutFailureInput {
  roundId: string;
  jobId: string;
  attemptId?: string | null | undefined;
  scoutId: string;
  storeKey: string;
  reason: string;
}

const EXPIRED_REASONS = new Set([
  'login-required',
  'SHOPEE_CODE_30001',
  'SHOPEE_CODE_30002',
  'PROFILE_INCOMPLETE',
  'HTTP_401',
]);

function readMonetizationIdentities(contentRoot?: string, contentStore?: ContentStore): MonetizationIdentitySnapshot {
  const usernames = new Set<string>();
  const userIds = new Set<string>();
  const affiliateIds = new Set<string>();

  const collectFromContentDb = (db: Database.Database) => {
    try {
      const rows = db.prepare('SELECT json FROM channels').all() as Array<{ json: string }>;
      for (const row of rows) {
        const parsed = JSON.parse(row.json) as { publishingAccountId?: unknown };
        const norm = normalizeShopeeUsername(typeof parsed.publishingAccountId === 'string' ? parsed.publishingAccountId : null);
        if (norm) usernames.add(norm);
      }
    } catch { /* table missing on uninitialized DB */ }
  };

  if (contentStore) {
    collectFromContentDb(contentStore.db);
  } else if (contentRoot) {
    const contentDbPath = join(contentRoot, 'state', 'content.sqlite');
    if (existsSync(contentDbPath)) {
      const ro = new Database(contentDbPath, { readonly: true, fileMustExist: true });
      try { collectFromContentDb(ro); } finally { ro.close(); }
    }
  }

  if (contentRoot) {
    const affiliateDbPath = join(contentRoot, 'state', 'affiliate.sqlite');
    if (existsSync(affiliateDbPath)) {
      const ro = new Database(affiliateDbPath, { readonly: true, fileMustExist: true });
      try {
        const rows = ro.prepare(
          "SELECT shopee_user_id, shopee_affiliate_id, verified_username FROM affiliate_accounts WHERE account_origin = 'v2'",
        ).all() as Array<{
          shopee_user_id: string | null;
          shopee_affiliate_id: string | null;
          verified_username: string | null;
        }>;
        for (const row of rows) {
          if (row.shopee_user_id) userIds.add(row.shopee_user_id.trim());
          if (row.shopee_affiliate_id) affiliateIds.add(row.shopee_affiliate_id.trim());
          const norm = normalizeShopeeUsername(row.verified_username);
          if (norm) usernames.add(norm);
        }
      } catch { /* affiliate table not yet initialized */ } finally {
        ro.close();
      }
    }
  }

  return { usernames, userIds, affiliateIds };
}

function defaultFailoverCooldownMs(): number {
  const span = MAX_FAILOVER_COOLDOWN_MS - MIN_FAILOVER_COOLDOWN_MS;
  return MIN_FAILOVER_COOLDOWN_MS + Math.floor(Math.random() * (span + 1));
}

function resolveDefaultChromePath(): string {
  return process.env.V2_CHROME_PATH ?? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe');
}

export class ScoutPoolManager {
  readonly store: ScoutStore;
  readonly alerts: ScoutAlertDispatcher;
  private readonly now: () => Date;
  private readonly client: Pick<ShopeeAffiliateClient, 'fetchProfile'>;
  private readonly launchChrome: (chromePath: string, args: string[]) => Promise<number>;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly repos: Repositories,
    private readonly options: ScoutPoolOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.store = new ScoutStore(db, this.now);
    this.alerts = options.alerts ?? new ScoutAlertDispatcher(db, repos, {
      vault: options.vault,
      now: this.now,
    });
    this.client = options.affiliateClient ?? new ShopeeAffiliateClient();
    this.launchChrome = options.launchChrome ?? launchOutsideJob;
  }

  profileDirForScout(scoutId: string): string | null {
    if (!this.options.contentRoot) return null;
    return resolve(join(this.options.contentRoot, 'scout-profiles', scoutId));
  }

  /** Enforces hard isolation: zero overlap with any monetization channel or V2 affiliate account. */
  assertNotMonetizationAccount(candidate: {
    shopeeUserId?: string | null;
    shopeeAffiliateId?: string | null;
    username?: string | null;
  }): void {
    const protectedIds = this.options.monetizationIdentities
      ? this.options.monetizationIdentities()
      : readMonetizationIdentities(this.options.contentRoot, this.options.contentStore);

    const normUser = normalizeShopeeUsername(candidate.username);
    if (normUser && protectedIds.usernames.has(normUser)) {
      throw new ScoutError(
        409,
        'MONETIZATION_ACCOUNT_FORBIDDEN',
        'ห้ามใช้บัญชีช่องทำเงินเป็นบัญชีสแกน (Scout) กรุณาใช้บัญชีสำรองที่แยกต่างหาก',
        { matchedBy: 'username' },
      );
    }
    if (candidate.shopeeUserId && protectedIds.userIds.has(candidate.shopeeUserId.trim())) {
      throw new ScoutError(
        409,
        'MONETIZATION_ACCOUNT_FORBIDDEN',
        'ห้ามใช้บัญชีช่องทำเงินเป็นบัญชีสแกน (Scout) กรุณาใช้บัญชีสำรองที่แยกต่างหาก',
        { matchedBy: 'shopee_user_id' },
      );
    }
    if (candidate.shopeeAffiliateId && protectedIds.affiliateIds.has(candidate.shopeeAffiliateId.trim())) {
      throw new ScoutError(
        409,
        'MONETIZATION_ACCOUNT_FORBIDDEN',
        'ห้ามใช้บัญชีช่องทำเงินเป็นบัญชีสแกน (Scout) กรุณาใช้บัญชีสำรองที่แยกต่างหาก',
        { matchedBy: 'shopee_affiliate_id' },
      );
    }
  }

  poolSummary() {
    this.store.releaseExpiredCooldowns(this.now().toISOString());
    const scouts = this.store.list();
    const readyCount = scouts.filter(s => s.status === 'READY' || s.status === 'ACTIVE').length;
    const captchaCount = scouts.filter(s => s.status === 'CAPTCHA_REQUIRED').length;
    const expiredCount = scouts.filter(s => s.status === 'EXPIRED').length;
    const cooldownCount = scouts.filter(s => s.status === 'COOLDOWN').length;
    const activeAlerts = this.alerts.activeUrgentAlerts();
    return {
      scouts,
      summary: {
        total: scouts.length,
        readyCount,
        captchaCount,
        expiredCount,
        cooldownCount,
        exhausted: scouts.length > 0 && readyCount === 0 && cooldownCount === 0 && (captchaCount > 0 || expiredCount > 0),
      },
      activeAlerts,
    };
  }

  createScout(input: { scoutId?: string | undefined; label: string; authMode: ScoutAuthMode; priorityOrder?: number | undefined }): ScoutAccount {
    const previewId = input.scoutId;
    const created = this.store.create({
      scoutId: previewId,
      label: input.label,
      authMode: input.authMode,
      priorityOrder: input.priorityOrder,
      profileDir: null,
      initialStatus: input.authMode === 'browser_profile' ? 'READY' : 'DISABLED',
    });
    if (created.authMode === 'browser_profile') {
      const dir = this.profileDirForScout(created.scoutId);
      if (dir) {
        this.db.prepare('UPDATE scout_accounts SET profile_dir = ? WHERE scout_id = ?').run(dir, created.scoutId);
        return this.store.get(created.scoutId)!;
      }
    }
    return created;
  }

  async updateScout(
    scoutId: string,
    revision: number,
    patch: { label?: string | undefined; priorityOrder?: number | undefined; status?: 'READY' | 'DISABLED' | undefined; proxyUrl?: string | null | undefined },
  ): Promise<ScoutAccount> {
    const existing = this.store.get(scoutId);
    if (!existing) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    if (existing.revision !== revision) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }

    if (patch.proxyUrl === undefined) {
      return this.store.update(scoutId, revision, {
        label: patch.label,
        priorityOrder: patch.priorityOrder,
        status: patch.status,
      });
    }

    if (!this.options.vault) {
      throw new ScoutError(503, 'SCOUT_VAULT_UNAVAILABLE', 'ระบบจัดเก็บข้อมูลลับ Scout ยังไม่พร้อมใช้งาน');
    }

    if (patch.proxyUrl === null || patch.proxyUrl.trim() === '') {
      return this.options.vault.saveScoutSecretsWithCommit(scoutId, { proxyUrl: null }, () =>
        this.store.update(scoutId, revision, {
          label: patch.label,
          priorityOrder: patch.priorityOrder,
          status: patch.status,
          proxyConfigured: false,
          proxyScheme: null,
          proxyHostMasked: null,
        }),
      );
    }

    const parsedProxy = parseProxyUrl(patch.proxyUrl);
    return this.options.vault.saveScoutSecretsWithCommit(scoutId, { proxyUrl: parsedProxy.normalizedUrl }, () =>
      this.store.update(scoutId, revision, {
        label: patch.label,
        priorityOrder: patch.priorityOrder,
        status: patch.status,
        proxyConfigured: true,
        proxyScheme: parsedProxy.scheme,
        proxyHostMasked: parsedProxy.hostMasked,
      }),
    );
  }

  async saveScoutCookie(scoutId: string, revision: number, rawCookieInput: string): Promise<ScoutAccount> {
    if (!this.options.vault) {
      throw new ScoutError(503, 'SCOUT_VAULT_UNAVAILABLE', 'ระบบจัดเก็บ Cookie Scout ยังไม่พร้อมใช้งาน');
    }
    const existing = this.store.get(scoutId);
    if (!existing) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    if (existing.revision !== revision) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }

    let parsed;
    try {
      parsed = parseShopeeCookieInput(rawCookieInput);
    } catch (error) {
      if (error instanceof AffiliateError) {
        throw new ScoutError(error.status, error.code, error.message, error.details);
      }
      throw error;
    }

    // Read-only identity check with 0 retries before accepting any Scout cookie.
    let profile;
    try {
      profile = await this.client.fetchProfile(parsed.cookieHeader, parsed.csrfToken);
    } catch (error) {
      if (error instanceof ShopeeClientError) {
        const status = error.kind === 'EXPIRED' ? 401 : error.kind === 'CAPTCHA' ? 403 : 502;
        throw new ScoutError(status, error.code, error.message);
      }
      throw new ScoutError(502, 'SCOUT_VERIFY_FAILED', 'ไม่สามารถยืนยันตัวตนบัญชีสแกนกับ Shopee ได้');
    }

    // Hard monetization isolation guard (checks both content.sqlite and affiliate.sqlite).
    this.assertNotMonetizationAccount({
      shopeeUserId: profile.userId,
      shopeeAffiliateId: profile.affiliateId,
      username: profile.shopeeUserName,
    });

    const dup = this.store.findDuplicateIdentity(
      {
        shopeeUserId: profile.userId,
        shopeeAffiliateId: profile.affiliateId,
        username: profile.shopeeUserName,
      },
      scoutId,
    );
    if (dup) {
      throw new ScoutError(
        409,
        'DUPLICATE_SCOUT_ACCOUNT',
        `บัญชี Shopee นี้ถูกผูกกับบัญชีสแกน "${dup.label}" อยู่แล้ว`,
        { duplicateScoutId: dup.scoutId },
      );
    }

    const updated = await this.options.vault.saveScoutSecretsWithCommit(
      scoutId,
      { cookieHeader: parsed.cookieHeader, csrfToken: parsed.csrfToken },
      () => this.store.saveCookieMetadata(scoutId, revision, {
        cookieSha256Prefix: parsed.sha256Prefix,
        shopeeUserId: profile.userId,
        verifiedUsername: profile.shopeeUserName,
        shopeeAffiliateId: profile.affiliateId,
        hasAffiliateAccess: true,
      }),
    );

    this.alerts.resolveScoutAlerts(scoutId);
    return updated;
  }

  async deleteScoutCookie(scoutId: string, revision: number): Promise<ScoutAccount> {
    if (!this.options.vault) {
      throw new ScoutError(503, 'SCOUT_VAULT_UNAVAILABLE', 'ระบบจัดเก็บ Cookie Scout ยังไม่พร้อมใช้งาน');
    }
    const existing = this.store.get(scoutId);
    if (!existing) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    if (existing.revision !== revision) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }
    return this.options.vault.saveScoutSecretsWithCommit(
      scoutId,
      { cookieHeader: null, csrfToken: null },
      () => this.store.clearCookieMetadata(scoutId, revision),
    );
  }

  /**
   * Non-fencing Auto-Failover:
   * - Quarantines ONLY the failed Scout with 0 retries.
   * - Marks the failed attempt as paused (preserving scout provenance) WITHOUT pausing the job/round if another READY Scout exists.
   * - Applies a 30-60s cooldown on the next Scout so the same round continues cleanly.
   * - Calls pauseQueue(..., 'all-scouts-exhausted') ONLY when 0 READY Scouts remain.
   */
  async handleScoutFailure(input: ScoutFailureInput): Promise<ScoutFailoverResult> {
    const failedScout = this.store.get(input.scoutId);
    if (!failedScout) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    const atDate = this.now();
    const at = atDate.toISOString();
    const failedStatus: 'CAPTCHA_REQUIRED' | 'EXPIRED' = EXPIRED_REASONS.has(input.reason) ? 'EXPIRED' : 'CAPTCHA_REQUIRED';

    const rawCooldown = this.options.failoverCooldownMs ? this.options.failoverCooldownMs() : defaultFailoverCooldownMs();
    const cooldownMs = Math.max(MIN_FAILOVER_COOLDOWN_MS, Math.min(MAX_FAILOVER_COOLDOWN_MS, Math.trunc(rawCooldown)));
    const cooldownUntil = new Date(atDate.getTime() + cooldownMs).toISOString();

    const result = inTransaction(this.db, (): ScoutFailoverResult => {
      // 1. Quarantine failed scout immediately (0 retries on this scout).
      this.store.quarantine(input.scoutId, failedStatus, {
        storeKey: input.storeKey,
        reason: input.reason,
        at,
      });

      // 2. Mark only the failed attempt paused (never the job/round yet) with reason preserved.
      if (input.attemptId) {
        this.repos.runtime.setAttemptStatus(input.attemptId, 'paused', at, input.reason);
      }

      // 3. Release any other scouts whose cooldown already elapsed, then pick next READY (or soonest COOLDOWN) scout.
      this.store.releaseExpiredCooldowns(at);
      const candidates = this.store.listSelectable(at, input.scoutId);
      const coolingCandidates = candidates.length === 0
        ? this.store.list()
          .filter(s => s.scoutId !== input.scoutId && s.status === 'COOLDOWN' && (s.authMode !== 'dpapi_cookie' || s.cookieConfigured))
          .sort((a, b) => (a.cooldownUntil ?? '').localeCompare(b.cooldownUntil ?? ''))
        : [];
      const nextScout = candidates[0] ?? coolingCandidates[0];

      if (nextScout) {
        const effectiveCooldownUntil = nextScout.status === 'COOLDOWN' && nextScout.cooldownUntil && nextScout.cooldownUntil > cooldownUntil
          ? nextScout.cooldownUntil
          : cooldownUntil;
        const effectiveCooldownMs = Math.max(cooldownMs, Date.parse(effectiveCooldownUntil) - atDate.getTime());
        this.store.markCooldown(nextScout.scoutId, effectiveCooldownUntil, at);
        // Leave job in non-fencing 'partial' with controlled failover reason so nextScanDispatch resumes cleanly.
        this.repos.runtime.setJobStatus(input.jobId, 'partial', at, 'scout-captcha-failover');
        this.repos.runtime.setRoundStatus(input.roundId, 'partial', at);
        const attemptCount = this.repos.runtime.attemptCount(input.jobId);
        recordScanEvent(this.repos, {
          eventId: `scout-failover:${input.jobId}:${attemptCount}:${input.scoutId}->${nextScout.scoutId}`,
          roundId: input.roundId,
          jobId: input.jobId,
          attemptId: input.attemptId ?? null,
          at,
          level: 'warning',
          code: 'scout-failover',
          phase: 'automatic-recovery',
          storeKey: input.storeKey,
          detail: 'scout-captcha-failover',
        });
        const cooldownSec = Math.round(effectiveCooldownMs / 1000);
        const kindLabel = failedStatus === 'EXPIRED' ? 'เซสชันหมดอายุ' : 'ติด CAPTCHA';
        const alert = this.alerts.recordAlert({
          kind: failedStatus === 'EXPIRED' ? 'scout_expired' : 'scout_captcha',
          severity: 'warning',
          scoutId: failedScout.scoutId,
          title: `บัญชีสแกน ${failedScout.label} ${kindLabel} (สลับอัตโนมัติแล้ว)`,
          message: `ร้าน ${input.storeKey}: พัก ${failedScout.label} ทันที (0 retry) และสลับไปใช้ ${nextScout.label} อัตโนมัติหลังคูลดาวน์ ${cooldownSec} วินาที`,
        });
        return {
          outcome: 'failover',
          failedScoutId: failedScout.scoutId,
          failedStatus,
          nextScoutId: nextScout.scoutId,
          cooldownMs: effectiveCooldownMs,
          cooldownUntil: effectiveCooldownUntil,
          reason: 'scout-captcha-failover',
          alertId: alert.alertId,
        };
      }

      // 4. Zero READY scouts left -> fence the round cleanly with all-scouts-exhausted.
      pauseQueue(this.db, this.repos, input.roundId, 'all-scouts-exhausted');
      const alert = this.alerts.recordAlert({
        kind: 'all_scouts_exhausted',
        severity: 'urgent',
        scoutId: failedScout.scoutId,
        title: 'บัญชีสแกนทั้งหมดไม่พร้อมใช้งาน — พักรอบสแกนแล้ว',
        message: `บัญชีสแกน ${failedScout.label} หยุดที่ร้าน ${input.storeKey} และไม่มีบัญชีสแกนสำรองเหลืออยู่ กรุณาแก้ CAPTCHA หรืออัปเดต Cookie อย่างน้อย 1 บัญชีในหน้า จัดการบัญชีสแกน`,
      });
      return {
        outcome: 'exhausted',
        failedScoutId: failedScout.scoutId,
        failedStatus,
        reason: 'all-scouts-exhausted',
        alertId: alert.alertId,
      };
    });

    // Deliver Windows Toast / Telegram asynchronously outside the SQLite write transaction.
    await this.alerts.deliverPending(result.alertId);
    return result;
  }

  /** Launches the Scout's isolated Chrome profile for 1-click manual CAPTCHA/login resolution. */
  async openScoutProfile(scoutId: string): Promise<{ scoutId: string; profileDir: string; pid: number }> {
    const scout = this.store.get(scoutId);
    if (!scout) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    const profileDir = scout.profileDir ?? this.profileDirForScout(scout.scoutId);
    if (!profileDir) {
      throw new ScoutError(503, 'SCOUT_PROFILE_UNAVAILABLE', 'ไม่พบโฟลเดอร์โปรไฟล์แยกสำหรับบัญชีสแกน');
    }
    mkdirSync(profileDir, { recursive: true });
    if (!scout.profileDir) {
      this.db.prepare('UPDATE scout_accounts SET profile_dir = ? WHERE scout_id = ?').run(profileDir, scout.scoutId);
    }
    const chromePath = this.options.chromePath ?? resolveDefaultChromePath();
    const args = [
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://affiliate.shopee.co.th',
      'https://shopee.co.th',
    ];
    const pid = await this.launchChrome(chromePath, args);
    return { scoutId: scout.scoutId, profileDir, pid };
  }

  /** Verifies Scout readiness (read-only profile check for DPAPI cookies; explicit manual confirmation for browser profile). */
  async verifyAndMarkReady(scoutId: string, options: { confirmManualCheck?: boolean } = {}): Promise<ScoutAccount> {
    const scout = this.store.get(scoutId);
    if (!scout) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');

    if (scout.authMode === 'dpapi_cookie') {
      if (!this.options.vault || !scout.cookieConfigured) {
        throw new ScoutError(409, 'SCOUT_COOKIE_REQUIRED', 'กรุณาวาง Cookie ของบัญชีสแกนก่อนยืนยันความพร้อม');
      }
      const secrets = await this.options.vault.readScoutSecrets(scoutId);
      if (!secrets?.cookieHeader) {
        throw new ScoutError(409, 'SCOUT_COOKIE_REQUIRED', 'ไม่พบไฟล์ Cookie ที่เข้ารหัสของบัญชีสแกน กรุณาวาง Cookie ใหม่');
      }
      let profile;
      try {
        profile = await this.client.fetchProfile(secrets.cookieHeader, secrets.csrfToken);
      } catch (error) {
        if (error instanceof ShopeeClientError) {
          const status = error.kind === 'EXPIRED' ? 401 : error.kind === 'CAPTCHA' ? 403 : 502;
          throw new ScoutError(status, error.code, error.message);
        }
        throw new ScoutError(502, 'SCOUT_VERIFY_FAILED', 'ยืนยันตัวตนบัญชีสแกนไม่สำเร็จ');
      }
      this.assertNotMonetizationAccount({
        shopeeUserId: profile.userId,
        shopeeAffiliateId: profile.affiliateId,
        username: profile.shopeeUserName,
      });
    } else if (options.confirmManualCheck !== true) {
      throw new ScoutError(400, 'CONFIRMATION_REQUIRED', 'กรุณายืนยันว่าได้ตรวจแก้ CAPTCHA/ล็อกอินในโปรไฟล์แยกเรียบร้อยแล้ว');
    }

    const updated = inTransaction(this.db, () => {
      const ready = this.store.markReady(scoutId, this.now().toISOString());
      this.alerts.resolveScoutAlerts(scoutId);
      this.alerts.recordAlert({
        kind: 'scout_recovered',
        severity: 'info',
        scoutId: ready.scoutId,
        title: `บัญชีสแกน ${ready.label} กลับมาพร้อมใช้งาน`,
        message: `ยืนยันความพร้อมของ ${ready.label} เรียบร้อยแล้ว`,
      });
      return ready;
    });

    return updated;
  }

  /** Selects the highest-priority READY scout (releasing any expired cooldowns first). */
  selectNextReadyScout(excludeScoutId?: string): ScoutAccount | null {
    const at = this.now().toISOString();
    this.store.releaseExpiredCooldowns(at);
    return this.store.listSelectable(at, excludeScoutId)[0] ?? null;
  }
}
