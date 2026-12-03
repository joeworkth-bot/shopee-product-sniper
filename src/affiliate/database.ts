import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  AffiliateError,
  DEFAULT_SYNC_SETTINGS,
  syncSettingsSchema,
  type AffiliateAccount,
  type AffiliateAccountChannelLink,
  type AffiliateAccountOrigin,
  type AffiliateSessionStatus,
  type AffiliateSyncRun,
  type LinkEvidence,
  type SyncSettings,
  type SyncTriggerKind,
} from './contracts.js';

function normalizeUnixSec(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? Math.floor(value / 1000) : Math.trunc(value);
}

export interface NormalizedCheckoutRecord {
  checkoutId: string;
  purchaseTime: number | null;
  purchaseLocalDate: string | null;
  checkoutCompleteTime: number | null;
  completeLocalDate: string | null;
  clickTime: number | null;
  clickId: string | null;
  checkoutStatus: string | null;
  conversionStatus: number | null;
  internalSource: string | null;
  trafficScope: 'shopee_video' | 'other_affiliate';
  referrerJson: string | null;
  userStatus: string | null;
  device: string | null;
  attributionType: number | null;
  grossCommissionMicro: number | null;
  cappedCommissionMicro: number | null;
  totalBrandCommissionMicro: number | null;
  estimatedTotalCommissionMicro: number | null;
  affiliateNetCommissionMicro: number | null;
  eligibleSellerCommissionMicro: number | null;
  checkoutCapMicro: number | null;
  isShopeeCapped: boolean;
  estimatedValidationMonth: string | null;
  validationInfoJson: string | null;
  sourceKind: string;
  orders: NormalizedOrderRecord[];
}

export interface NormalizedOrderRecord {
  orderId: string;
  checkoutId: string;
  orderSn: string | null;
  orderStatus: string | null;
  displayOrderStatus: number | null;
  shopeeOrderStatus: number | null;
  shopType: number | null;
  cancelReason: string | null;
  completeTime: number | null;
  completeLocalDate: string | null;
  fraudCompleteTime: number | null;
  affiliateTransactionId: string | null;
  isAmsCapped: boolean;
  isFixedFee: boolean;
  items: NormalizedOrderItemRecord[];
}

export interface NormalizedOrderItemRecord {
  orderId: string;
  checkoutId: string;
  shopId: string;
  shopName: string | null;
  itemId: string;
  itemName: string | null;
  modelId: string;
  imgCode: string | null;
  qty: number;
  itemPriceMicro: number | null;
  actualAmountMicro: number | null;
  refundedAmountMicro: number | null;
  itemCommissionMicro: number | null;
  cappedBrandCommissionMicro: number | null;
  brandCommissionRate: number | null;
  platformCommissionRate: number | null;
  attributionType: number | null;
  globalCategoryLv1: string | null;
  globalCategoryLv2: string | null;
  globalCategoryLv3: string | null;
  isFraud: boolean;
  fraudStatus: number | null;
}

export interface NormalizedDailyClickRecord {
  localDate: string;
  trafficScope: 'shopee_video' | 'all_affiliate';
  clicksCount: number;
  partial: boolean;
}

export interface NormalizedValidationRecord {
  checkoutId: string;
  purchaseTime: number | null;
  checkoutCompleteTime: number | null;
  checkoutStatus: string | null;
  conversionStatus: number | null;
  internalSource: string | null;
  trafficScope: 'shopee_video' | 'other_affiliate';
  estimatedValidationMonth: string | null;
  validationCycle: string | null;
  validationPeriodStart: string | null;
  validationPeriodEnd: string | null;
  estimatedTotalCommissionMicro: number | null;
  affiliateNetCommissionMicro: number | null;
  totalBrandCommissionMicro: number | null;
  orderCount: number;
  orderSnSample: string | null;
}

export function openAffiliateDatabase(root: string): Database.Database {
  mkdirSync(join(root, 'state'), { recursive: true });
  const db = new Database(join(root, 'state', 'affiliate.sqlite'));
  try {
    db.pragma('page_size = 16384');
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('temp_store = MEMORY');
    db.pragma('cache_size = -65536');
    db.exec(`
      CREATE TABLE IF NOT EXISTS affiliate_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        revision INTEGER NOT NULL,
        json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS affiliate_accounts (
        affiliate_account_id TEXT PRIMARY KEY,
        account_origin TEXT NOT NULL CHECK(account_origin IN ('v2', 'external')),
        shopee_affiliate_id TEXT,
        shopee_user_id TEXT,
        verified_username TEXT,
        display_label TEXT NOT NULL,
        cookie_configured INTEGER NOT NULL DEFAULT 0 CHECK(cookie_configured IN (0, 1)),
        cookie_sha256_prefix TEXT,
        cookie_updated_at TEXT,
        session_status TEXT NOT NULL DEFAULT 'not_configured',
        checkout_cap_micro INTEGER,
        last_sync_at TEXT,
        last_success_at TEXT,
        last_error_code TEXT,
        last_error_message TEXT,
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS affiliate_accounts_active_shopee_id_uq
        ON affiliate_accounts(shopee_affiliate_id)
        WHERE shopee_affiliate_id IS NOT NULL AND archived = 0;

      CREATE TABLE IF NOT EXISTS affiliate_account_channel_links (
        link_id TEXT PRIMARY KEY,
        affiliate_account_id TEXT NOT NULL REFERENCES affiliate_accounts(affiliate_account_id),
        channel_id TEXT NOT NULL,
        effective_from TEXT NOT NULL,
        effective_to TEXT,
        link_evidence TEXT NOT NULL CHECK(link_evidence IN ('exact_username_match', 'operator_confirmed', 'v2_seed')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS affiliate_links_account_idx
        ON affiliate_account_channel_links(affiliate_account_id, channel_id, effective_to);
      CREATE INDEX IF NOT EXISTS affiliate_links_channel_idx
        ON affiliate_account_channel_links(channel_id, effective_to);

      CREATE TABLE IF NOT EXISTS affiliate_sync_runs (
        run_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        affiliate_account_id TEXT NOT NULL REFERENCES affiliate_accounts(affiliate_account_id),
        source_kind TEXT NOT NULL DEFAULT 'cookie_sync',
        trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('manual', 'scheduled', 'verify')),
        range_from TEXT NOT NULL,
        range_to TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        checkouts_upserted INTEGER NOT NULL DEFAULT 0,
        orders_upserted INTEGER NOT NULL DEFAULT 0,
        items_upserted INTEGER NOT NULL DEFAULT 0,
        clicks_counted INTEGER NOT NULL DEFAULT 0,
        validations_upserted INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT
      );
      CREATE INDEX IF NOT EXISTS affiliate_sync_runs_account_idx
        ON affiliate_sync_runs(affiliate_account_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS affiliate_checkouts (
        affiliate_account_id TEXT NOT NULL REFERENCES affiliate_accounts(affiliate_account_id),
        checkout_id TEXT NOT NULL,
        purchase_time INTEGER,
        purchase_local_date TEXT,
        checkout_complete_time INTEGER,
        complete_local_date TEXT,
        click_time INTEGER,
        click_id TEXT,
        checkout_status TEXT,
        conversion_status INTEGER,
        internal_source TEXT,
        traffic_scope TEXT NOT NULL,
        referrer_json TEXT,
        user_status TEXT,
        device TEXT,
        attribution_type INTEGER,
        gross_commission_micro INTEGER,
        capped_commission_micro INTEGER,
        total_brand_commission_micro INTEGER,
        estimated_total_commission_micro INTEGER,
        affiliate_net_commission_micro INTEGER,
        eligible_seller_commission_micro INTEGER,
        checkout_cap_micro INTEGER,
        is_shopee_capped INTEGER NOT NULL DEFAULT 0 CHECK(is_shopee_capped IN (0, 1)),
        estimated_validation_month TEXT,
        validation_info_json TEXT,
        source_kind TEXT NOT NULL DEFAULT 'cookie_sync',
        last_seen_run_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (affiliate_account_id, checkout_id)
      );
      CREATE INDEX IF NOT EXISTS affiliate_checkouts_purchase_scope_idx
        ON affiliate_checkouts(purchase_local_date, traffic_scope, affiliate_account_id);
      CREATE INDEX IF NOT EXISTS affiliate_checkouts_complete_scope_idx
        ON affiliate_checkouts(complete_local_date, traffic_scope, affiliate_account_id);

      CREATE TABLE IF NOT EXISTS affiliate_orders (
        affiliate_account_id TEXT NOT NULL REFERENCES affiliate_accounts(affiliate_account_id),
        order_id TEXT NOT NULL,
        checkout_id TEXT NOT NULL,
        order_sn TEXT,
        order_status TEXT,
        display_order_status INTEGER,
        shopee_order_status INTEGER,
        shop_type INTEGER,
        cancel_reason TEXT,
        complete_time INTEGER,
        complete_local_date TEXT,
        fraud_complete_time INTEGER,
        affiliate_transaction_id TEXT,
        is_ams_capped INTEGER NOT NULL DEFAULT 0 CHECK(is_ams_capped IN (0, 1)),
        is_fixed_fee INTEGER NOT NULL DEFAULT 0 CHECK(is_fixed_fee IN (0, 1)),
        last_seen_run_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (affiliate_account_id, order_id)
      );
      CREATE INDEX IF NOT EXISTS affiliate_orders_checkout_idx
        ON affiliate_orders(affiliate_account_id, checkout_id);

      CREATE TABLE IF NOT EXISTS affiliate_order_items (
        affiliate_account_id TEXT NOT NULL REFERENCES affiliate_accounts(affiliate_account_id),
        order_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        checkout_id TEXT NOT NULL,
        shop_id TEXT NOT NULL,
        shop_name TEXT,
        item_name TEXT,
        img_code TEXT,
        qty INTEGER NOT NULL,
        item_price_micro INTEGER,
        actual_amount_micro INTEGER,
        refunded_amount_micro INTEGER,
        item_commission_micro INTEGER,
        capped_brand_commission_micro INTEGER,
        brand_commission_rate INTEGER,
        platform_commission_rate INTEGER,
        attribution_type INTEGER,
        global_category_lv1 TEXT,
        global_category_lv2 TEXT,
        global_category_lv3 TEXT,
        is_fraud INTEGER NOT NULL DEFAULT 0 CHECK(is_fraud IN (0, 1)),
        fraud_status INTEGER,
        last_seen_run_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (affiliate_account_id, order_id, item_id, model_id)
      );
      CREATE INDEX IF NOT EXISTS affiliate_items_shop_item_idx
        ON affiliate_order_items(shop_id, item_id);
      CREATE INDEX IF NOT EXISTS affiliate_items_checkout_idx
        ON affiliate_order_items(affiliate_account_id, checkout_id);

      CREATE TABLE IF NOT EXISTS affiliate_daily_clicks (
        affiliate_account_id TEXT NOT NULL REFERENCES affiliate_accounts(affiliate_account_id),
        local_date TEXT NOT NULL,
        traffic_scope TEXT NOT NULL CHECK(traffic_scope IN ('shopee_video', 'all_affiliate')),
        clicks_count INTEGER NOT NULL DEFAULT 0,
        partial INTEGER NOT NULL DEFAULT 0 CHECK(partial IN (0, 1)),
        last_seen_run_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (affiliate_account_id, local_date, traffic_scope)
      );

      CREATE TABLE IF NOT EXISTS affiliate_validations (
        affiliate_account_id TEXT NOT NULL REFERENCES affiliate_accounts(affiliate_account_id),
        checkout_id TEXT NOT NULL,
        purchase_time INTEGER,
        checkout_complete_time INTEGER,
        checkout_status TEXT,
        conversion_status INTEGER,
        internal_source TEXT,
        traffic_scope TEXT NOT NULL,
        estimated_validation_month TEXT,
        validation_cycle TEXT,
        validation_period_start TEXT,
        validation_period_end TEXT,
        estimated_total_commission_micro INTEGER,
        affiliate_net_commission_micro INTEGER,
        total_brand_commission_micro INTEGER,
        order_count INTEGER NOT NULL DEFAULT 0,
        order_sn_sample TEXT,
        last_seen_run_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (affiliate_account_id, checkout_id)
      );
      CREATE INDEX IF NOT EXISTS affiliate_validations_month_idx
        ON affiliate_validations(affiliate_account_id, estimated_validation_month);

      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    if (Number(db.pragma('user_version', { simple: true })) < 1) {
      db.pragma('user_version = 1');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

interface RawAccountRow {
  affiliate_account_id: string;
  account_origin: AffiliateAccountOrigin;
  shopee_affiliate_id: string | null;
  shopee_user_id: string | null;
  verified_username: string | null;
  display_label: string;
  cookie_configured: number;
  cookie_sha256_prefix: string | null;
  cookie_updated_at: string | null;
  session_status: AffiliateSessionStatus;
  checkout_cap_micro: number | null;
  last_sync_at: string | null;
  last_success_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  archived: number;
  revision: number;
  created_at: string;
  updated_at: string;
}

function mapAccount(row: RawAccountRow): AffiliateAccount {
  return {
    affiliateAccountId: row.affiliate_account_id,
    accountOrigin: row.account_origin,
    shopeeAffiliateId: row.shopee_affiliate_id,
    shopeeUserId: row.shopee_user_id,
    verifiedUsername: row.verified_username,
    displayLabel: row.display_label,
    cookieConfigured: row.cookie_configured === 1,
    cookieSha256Prefix: row.cookie_sha256_prefix,
    cookieUpdatedAt: row.cookie_updated_at,
    sessionStatus: row.session_status,
    checkoutCapMicro: row.checkout_cap_micro,
    lastSyncAt: row.last_sync_at,
    lastSuccessAt: row.last_success_at,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    archived: row.archived === 1,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AffiliateStore {
  constructor(readonly db: Database.Database) {
    const existing = this.db.prepare('SELECT 1 FROM affiliate_settings WHERE id = 1').get();
    if (!existing) {
      this.db.prepare('INSERT INTO affiliate_settings(id, revision, json) VALUES(1, ?, ?)').run(
        DEFAULT_SYNC_SETTINGS.revision,
        JSON.stringify(DEFAULT_SYNC_SETTINGS),
      );
    }
  }

  revisionStamp(): string {
    const row = this.db.prepare(`
      SELECT
        COALESCE((SELECT MAX(updated_at) FROM affiliate_accounts), '') AS acct,
        COALESCE((SELECT MAX(finished_at) FROM affiliate_sync_runs), '') AS run_at,
        COALESCE((SELECT revision FROM affiliate_settings WHERE id = 1), 1) AS srev,
        (SELECT COUNT(*) FROM affiliate_checkouts) AS c_cnt,
        (SELECT COUNT(*) FROM affiliate_validations) AS v_cnt
    `).get() as { acct: string; run_at: string; srev: number; c_cnt: number; v_cnt: number };
    return `${row.srev}:${row.c_cnt}:${row.v_cnt}:${row.acct}:${row.run_at}`;
  }

  settings(): SyncSettings {
    const row = this.db.prepare('SELECT revision, json FROM affiliate_settings WHERE id = 1').get() as { revision: number; json: string } | undefined;
    if (!row) return { ...DEFAULT_SYNC_SETTINGS };
    const parsed = syncSettingsSchema.parse(JSON.parse(row.json));
    return { ...parsed, revision: row.revision };
  }

  putSettings(expectedRevision: number, patch: { autoSyncEnabled: boolean; autoSyncTimeIct: string }): SyncSettings {
    return this.db.transaction(() => {
      const current = this.settings();
      if (current.revision !== expectedRevision) {
        throw new Error('SETTINGS_REVISION_CONFLICT');
      }
      const next = syncSettingsSchema.parse({
        ...current,
        autoSyncEnabled: patch.autoSyncEnabled,
        autoSyncTimeIct: patch.autoSyncTimeIct,
        revision: current.revision + 1,
      });
      this.db.prepare('UPDATE affiliate_settings SET revision = ?, json = ? WHERE id = 1').run(next.revision, JSON.stringify(next));
      return next;
    }).immediate();
  }

  accounts(): AffiliateAccount[] {
    const rows = this.db.prepare(
      'SELECT * FROM affiliate_accounts ORDER BY archived ASC, account_origin DESC, display_label COLLATE NOCASE ASC, affiliate_account_id ASC',
    ).all() as RawAccountRow[];
    return rows.map(mapAccount);
  }

  account(id: string): AffiliateAccount | undefined {
    const row = this.db.prepare('SELECT * FROM affiliate_accounts WHERE affiliate_account_id = ?').get(id) as RawAccountRow | undefined;
    return row ? mapAccount(row) : undefined;
  }

  findActiveByShopeeAffiliateId(shopeeAffiliateId: string, excludeAccountId?: string): AffiliateAccount | undefined {
    const row = excludeAccountId
      ? this.db.prepare(
        'SELECT * FROM affiliate_accounts WHERE shopee_affiliate_id = ? AND archived = 0 AND affiliate_account_id <> ? LIMIT 1',
      ).get(shopeeAffiliateId, excludeAccountId) as RawAccountRow | undefined
      : this.db.prepare(
        'SELECT * FROM affiliate_accounts WHERE shopee_affiliate_id = ? AND archived = 0 LIMIT 1',
      ).get(shopeeAffiliateId) as RawAccountRow | undefined;
    return row ? mapAccount(row) : undefined;
  }

  upsertV2ChannelAccount(input: {
    affiliateAccountId: string;
    channelId: string;
    displayLabel: string;
    archived: boolean;
    nowIso: string;
  }): AffiliateAccount {
    return this.db.transaction(() => {
      const existing = this.account(input.affiliateAccountId);
      if (!existing) {
        this.db.prepare(`
          INSERT INTO affiliate_accounts(
            affiliate_account_id, account_origin, display_label, session_status, archived, revision, created_at, updated_at
          ) VALUES(?, 'v2', ?, 'not_configured', ?, 1, ?, ?)
        `).run(input.affiliateAccountId, input.displayLabel, input.archived ? 1 : 0, input.nowIso, input.nowIso);
        this.db.prepare(`
          INSERT INTO affiliate_account_channel_links(
            link_id, affiliate_account_id, channel_id, effective_from, effective_to, link_evidence, created_at
          ) VALUES(?, ?, ?, ?, NULL, 'v2_seed', ?)
        `).run(`link:${input.affiliateAccountId}:${input.channelId}:seed`, input.affiliateAccountId, input.channelId, input.nowIso, input.nowIso);
      } else {
        const archivedChanged = existing.archived !== input.archived;
        const labelChanged = existing.displayLabel !== input.displayLabel;
        if (archivedChanged || labelChanged) {
          const conflictingActive = !input.archived && existing.archived && existing.shopeeAffiliateId
            ? this.findActiveByShopeeAffiliateId(existing.shopeeAffiliateId, input.affiliateAccountId)
            : undefined;
          if (conflictingActive) {
            // Unarchiving a V2 channel whose old Shopee account is now active elsewhere must not crash reads; preserve history and require fresh binding.
            this.db.prepare(`
              UPDATE affiliate_accounts
              SET display_label = ?,
                  archived = 0,
                  shopee_affiliate_id = NULL,
                  cookie_configured = 0,
                  cookie_sha256_prefix = NULL,
                  session_status = 'not_configured',
                  last_error_code = NULL,
                  last_error_message = NULL,
                  updated_at = ?
              WHERE affiliate_account_id = ?
            `).run(input.displayLabel, input.nowIso, input.affiliateAccountId);
          } else {
            this.db.prepare(`
              UPDATE affiliate_accounts
              SET display_label = ?, archived = ?, updated_at = ?
              WHERE affiliate_account_id = ?
            `).run(input.displayLabel, input.archived ? 1 : 0, input.nowIso, input.affiliateAccountId);
          }
        }
        const activeLink = this.db.prepare(
          'SELECT link_id FROM affiliate_account_channel_links WHERE affiliate_account_id = ? AND channel_id = ? AND effective_to IS NULL LIMIT 1',
        ).get(input.affiliateAccountId, input.channelId) as { link_id: string } | undefined;
        if (!activeLink) {
          this.db.prepare(`
            INSERT INTO affiliate_account_channel_links(
              link_id, affiliate_account_id, channel_id, effective_from, effective_to, link_evidence, created_at
            ) VALUES(?, ?, ?, ?, NULL, 'v2_seed', ?)
          `).run(`link:${input.affiliateAccountId}:${input.channelId}:${Date.now()}`, input.affiliateAccountId, input.channelId, input.nowIso, input.nowIso);
        }
      }
      return this.account(input.affiliateAccountId)!;
    }).immediate();
  }

  createExternalAccount(affiliateAccountId: string, displayLabel: string, nowIso: string): AffiliateAccount {
    this.db.prepare(`
      INSERT INTO affiliate_accounts(
        affiliate_account_id, account_origin, display_label, session_status, archived, revision, created_at, updated_at
      ) VALUES(?, 'external', ?, 'not_configured', 0, 1, ?, ?)
    `).run(affiliateAccountId, displayLabel, nowIso, nowIso);
    return this.account(affiliateAccountId)!;
  }

  updateAccountMeta(
    affiliateAccountId: string,
    expectedRevision: number,
    patch: { displayLabel?: string | undefined; archived?: boolean | undefined },
    nowIso: string,
  ): AffiliateAccount {
    return this.db.transaction(() => {
      const current = this.account(affiliateAccountId);
      if (!current) throw new Error('ACCOUNT_NOT_FOUND');
      if (current.revision !== expectedRevision) throw new Error('ACCOUNT_REVISION_CONFLICT');
      const nextLabel = patch.displayLabel ?? current.displayLabel;
      const nextArchived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : (current.archived ? 1 : 0);
      if (nextArchived === 0 && current.archived && current.shopeeAffiliateId) {
        const duplicate = this.findActiveByShopeeAffiliateId(current.shopeeAffiliateId, affiliateAccountId);
        if (duplicate) {
          throw new AffiliateError(
            409,
            'DUPLICATE_AFFILIATE_ACCOUNT',
            `ไม่สามารถยกเลิกการเก็บถาวรได้ เนื่องจากบัญชี Shopee (ID: ${current.shopeeAffiliateId}) ถูกผูกอยู่กับ "${duplicate.displayLabel}" แล้ว`,
            { existingAccountId: duplicate.affiliateAccountId, existingLabel: duplicate.displayLabel },
          );
        }
      }
      this.db.prepare(`
        UPDATE affiliate_accounts
        SET display_label = ?, archived = ?, revision = ?, updated_at = ?
        WHERE affiliate_account_id = ?
      `).run(nextLabel, nextArchived, current.revision + 1, nowIso, affiliateAccountId);
      return this.account(affiliateAccountId)!;
    }).immediate();
  }

  recordCookieVerified(input: {
    affiliateAccountId: string;
    expectedRevision: number;
    shopeeAffiliateId: string;
    shopeeUserId: string | null;
    verifiedUsername: string;
    cookieSha256Prefix: string;
    checkoutCapMicro: number | null;
    linkEvidence?: LinkEvidence | undefined;
    nowIso: string;
  }): AffiliateAccount {
    return this.db.transaction(() => {
      const current = this.account(input.affiliateAccountId);
      if (!current) throw new Error('ACCOUNT_NOT_FOUND');
      if (current.revision !== input.expectedRevision) throw new Error('ACCOUNT_REVISION_CONFLICT');
      if (!current.archived) {
        const duplicate = this.findActiveByShopeeAffiliateId(input.shopeeAffiliateId, input.affiliateAccountId);
        if (duplicate) {
          throw new AffiliateError(
            409,
            'DUPLICATE_AFFILIATE_ACCOUNT',
            `บัญชี Shopee @${input.verifiedUsername} (ID: ${input.shopeeAffiliateId}) ถูกผูกอยู่กับ "${duplicate.displayLabel}" แล้ว`,
            { existingAccountId: duplicate.affiliateAccountId, existingLabel: duplicate.displayLabel },
          );
        }
      }
      this.db.prepare(`
        UPDATE affiliate_accounts
        SET shopee_affiliate_id = ?,
            shopee_user_id = ?,
            verified_username = ?,
            cookie_configured = 1,
            cookie_sha256_prefix = ?,
            cookie_updated_at = ?,
            session_status = 'connected',
            checkout_cap_micro = COALESCE(?, checkout_cap_micro),
            last_error_code = NULL,
            last_error_message = NULL,
            revision = ?,
            updated_at = ?
        WHERE affiliate_account_id = ?
      `).run(
        input.shopeeAffiliateId,
        input.shopeeUserId,
        input.verifiedUsername,
        input.cookieSha256Prefix,
        input.nowIso,
        input.checkoutCapMicro,
        current.revision + 1,
        input.nowIso,
        input.affiliateAccountId,
      );
      if (input.linkEvidence) {
        this.db.prepare(`
          UPDATE affiliate_account_channel_links
          SET link_evidence = ?
          WHERE affiliate_account_id = ? AND effective_to IS NULL
        `).run(input.linkEvidence, input.affiliateAccountId);
      }
      return this.account(input.affiliateAccountId)!;
    }).immediate();
  }

  clearCookieMetadata(affiliateAccountId: string, expectedRevision: number, nowIso: string): AffiliateAccount {
    return this.db.transaction(() => {
      const current = this.account(affiliateAccountId);
      if (!current) throw new Error('ACCOUNT_NOT_FOUND');
      if (current.revision !== expectedRevision) throw new Error('ACCOUNT_REVISION_CONFLICT');
      this.db.prepare(`
        UPDATE affiliate_accounts
        SET cookie_configured = 0,
            cookie_sha256_prefix = NULL,
            session_status = 'not_configured',
            last_error_code = NULL,
            last_error_message = NULL,
            revision = ?,
            updated_at = ?
        WHERE affiliate_account_id = ?
      `).run(current.revision + 1, nowIso, affiliateAccountId);
      return this.account(affiliateAccountId)!;
    }).immediate();
  }

  markAccountSessionFailure(input: {
    affiliateAccountId: string;
    sessionStatus: AffiliateSessionStatus;
    errorCode: string;
    errorMessage: string;
    nowIso: string;
    touchLastSync?: boolean | undefined;
  }): AffiliateAccount {
    const current = this.account(input.affiliateAccountId);
    if (!current) throw new Error('ACCOUNT_NOT_FOUND');
    this.db.prepare(`
      UPDATE affiliate_accounts
      SET session_status = ?,
          last_sync_at = CASE WHEN ? = 1 THEN ? ELSE last_sync_at END,
          last_error_code = ?,
          last_error_message = ?,
          updated_at = ?
      WHERE affiliate_account_id = ?
    `).run(
      input.sessionStatus,
      input.touchLastSync ? 1 : 0,
      input.nowIso,
      input.errorCode,
      input.errorMessage,
      input.nowIso,
      input.affiliateAccountId,
    );
    return this.account(input.affiliateAccountId)!;
  }

  linksForAccount(affiliateAccountId: string): AffiliateAccountChannelLink[] {
    const rows = this.db.prepare(
      'SELECT * FROM affiliate_account_channel_links WHERE affiliate_account_id = ? ORDER BY created_at ASC',
    ).all(affiliateAccountId) as Array<{
      link_id: string;
      affiliate_account_id: string;
      channel_id: string;
      effective_from: string;
      effective_to: string | null;
      link_evidence: LinkEvidence;
      created_at: string;
    }>;
    return rows.map(r => ({
      linkId: r.link_id,
      affiliateAccountId: r.affiliate_account_id,
      channelId: r.channel_id,
      effectiveFrom: r.effective_from,
      effectiveTo: r.effective_to,
      linkEvidence: r.link_evidence,
      createdAt: r.created_at,
    }));
  }

  allLinks(): AffiliateAccountChannelLink[] {
    const rows = this.db.prepare('SELECT * FROM affiliate_account_channel_links ORDER BY created_at ASC').all() as Array<{
      link_id: string;
      affiliate_account_id: string;
      channel_id: string;
      effective_from: string;
      effective_to: string | null;
      link_evidence: LinkEvidence;
      created_at: string;
    }>;
    return rows.map(r => ({
      linkId: r.link_id,
      affiliateAccountId: r.affiliate_account_id,
      channelId: r.channel_id,
      effectiveFrom: r.effective_from,
      effectiveTo: r.effective_to,
      linkEvidence: r.link_evidence,
      createdAt: r.created_at,
    }));
  }

  recordSyncRunFailure(input: {
    runId: string;
    operationId: string;
    affiliateAccountId: string;
    triggerKind: SyncTriggerKind;
    rangeFrom: string;
    rangeTo: string;
    status: string;
    sessionStatus: AffiliateSessionStatus;
    startedAt: string;
    finishedAt: string;
    errorCode: string;
    errorMessage: string;
  }): void {
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO affiliate_sync_runs(
          run_id, operation_id, affiliate_account_id, source_kind, trigger_kind,
          range_from, range_to, status, started_at, finished_at, error_code, error_message
        ) VALUES(?, ?, ?, 'cookie_sync', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.runId,
        input.operationId,
        input.affiliateAccountId,
        input.triggerKind,
        input.rangeFrom,
        input.rangeTo,
        input.status,
        input.startedAt,
        input.finishedAt,
        input.errorCode,
        input.errorMessage,
      );
      this.markAccountSessionFailure({
        affiliateAccountId: input.affiliateAccountId,
        sessionStatus: input.sessionStatus,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        nowIso: input.finishedAt,
        touchLastSync: true,
      });
    }).immediate();
  }

  commitAccountSync(input: {
    runId: string;
    operationId: string;
    affiliateAccountId: string;
    triggerKind: SyncTriggerKind;
    rangeFrom: string;
    rangeTo: string;
    startedAt: string;
    finishedAt: string;
    checkoutCapMicro: number | null;
    verifiedUsername?: string | undefined;
    shopeeAffiliateId?: string | undefined;
    shopeeUserId?: string | null | undefined;
    checkouts: NormalizedCheckoutRecord[];
    dailyClicks: NormalizedDailyClickRecord[];
    validations: NormalizedValidationRecord[];
  }): { checkoutsUpserted: number; ordersUpserted: number; itemsUpserted: number; clicksCounted: number; validationsUpserted: number } {
    return this.db.transaction(() => {
      const upsertCheckout = this.db.prepare(`
        INSERT INTO affiliate_checkouts(
          affiliate_account_id, checkout_id, purchase_time, purchase_local_date,
          checkout_complete_time, complete_local_date, click_time, click_id,
          checkout_status, conversion_status, internal_source, traffic_scope,
          referrer_json, user_status, device, attribution_type,
          gross_commission_micro, capped_commission_micro, total_brand_commission_micro,
          estimated_total_commission_micro, affiliate_net_commission_micro, eligible_seller_commission_micro,
          checkout_cap_micro, is_shopee_capped, estimated_validation_month, validation_info_json,
          source_kind, last_seen_run_id, updated_at
        ) VALUES(
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(affiliate_account_id, checkout_id) DO UPDATE SET
          purchase_time = excluded.purchase_time,
          purchase_local_date = excluded.purchase_local_date,
          checkout_complete_time = excluded.checkout_complete_time,
          complete_local_date = excluded.complete_local_date,
          click_time = excluded.click_time,
          click_id = excluded.click_id,
          checkout_status = excluded.checkout_status,
          conversion_status = excluded.conversion_status,
          internal_source = excluded.internal_source,
          traffic_scope = excluded.traffic_scope,
          referrer_json = excluded.referrer_json,
          user_status = excluded.user_status,
          device = excluded.device,
          attribution_type = excluded.attribution_type,
          gross_commission_micro = excluded.gross_commission_micro,
          capped_commission_micro = excluded.capped_commission_micro,
          total_brand_commission_micro = excluded.total_brand_commission_micro,
          estimated_total_commission_micro = excluded.estimated_total_commission_micro,
          affiliate_net_commission_micro = excluded.affiliate_net_commission_micro,
          eligible_seller_commission_micro = excluded.eligible_seller_commission_micro,
          checkout_cap_micro = excluded.checkout_cap_micro,
          is_shopee_capped = excluded.is_shopee_capped,
          estimated_validation_month = excluded.estimated_validation_month,
          validation_info_json = excluded.validation_info_json,
          source_kind = excluded.source_kind,
          last_seen_run_id = excluded.last_seen_run_id,
          updated_at = excluded.updated_at
      `);

      const upsertOrder = this.db.prepare(`
        INSERT INTO affiliate_orders(
          affiliate_account_id, order_id, checkout_id, order_sn, order_status,
          display_order_status, shopee_order_status, shop_type, cancel_reason,
          complete_time, complete_local_date, fraud_complete_time, affiliate_transaction_id,
          is_ams_capped, is_fixed_fee, last_seen_run_id, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(affiliate_account_id, order_id) DO UPDATE SET
          checkout_id = excluded.checkout_id,
          order_sn = excluded.order_sn,
          order_status = excluded.order_status,
          display_order_status = excluded.display_order_status,
          shopee_order_status = excluded.shopee_order_status,
          shop_type = excluded.shop_type,
          cancel_reason = excluded.cancel_reason,
          complete_time = excluded.complete_time,
          complete_local_date = excluded.complete_local_date,
          fraud_complete_time = excluded.fraud_complete_time,
          affiliate_transaction_id = excluded.affiliate_transaction_id,
          is_ams_capped = excluded.is_ams_capped,
          is_fixed_fee = excluded.is_fixed_fee,
          last_seen_run_id = excluded.last_seen_run_id,
          updated_at = excluded.updated_at
      `);

      const upsertItem = this.db.prepare(`
        INSERT INTO affiliate_order_items(
          affiliate_account_id, order_id, item_id, model_id, checkout_id,
          shop_id, shop_name, item_name, img_code, qty,
          item_price_micro, actual_amount_micro, refunded_amount_micro,
          item_commission_micro, capped_brand_commission_micro,
          brand_commission_rate, platform_commission_rate, attribution_type,
          global_category_lv1, global_category_lv2, global_category_lv3,
          is_fraud, fraud_status, last_seen_run_id, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(affiliate_account_id, order_id, item_id, model_id) DO UPDATE SET
          checkout_id = excluded.checkout_id,
          shop_id = excluded.shop_id,
          shop_name = excluded.shop_name,
          item_name = excluded.item_name,
          img_code = excluded.img_code,
          qty = excluded.qty,
          item_price_micro = excluded.item_price_micro,
          actual_amount_micro = excluded.actual_amount_micro,
          refunded_amount_micro = excluded.refunded_amount_micro,
          item_commission_micro = excluded.item_commission_micro,
          capped_brand_commission_micro = excluded.capped_brand_commission_micro,
          brand_commission_rate = excluded.brand_commission_rate,
          platform_commission_rate = excluded.platform_commission_rate,
          attribution_type = excluded.attribution_type,
          global_category_lv1 = excluded.global_category_lv1,
          global_category_lv2 = excluded.global_category_lv2,
          global_category_lv3 = excluded.global_category_lv3,
          is_fraud = excluded.is_fraud,
          fraud_status = excluded.fraud_status,
          last_seen_run_id = excluded.last_seen_run_id,
          updated_at = excluded.updated_at
      `);

      const upsertClick = this.db.prepare(`
        INSERT INTO affiliate_daily_clicks(
          affiliate_account_id, local_date, traffic_scope, clicks_count, partial, last_seen_run_id, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(affiliate_account_id, local_date, traffic_scope) DO UPDATE SET
          clicks_count = excluded.clicks_count,
          partial = excluded.partial,
          last_seen_run_id = excluded.last_seen_run_id,
          updated_at = excluded.updated_at
      `);

      const upsertValidation = this.db.prepare(`
        INSERT INTO affiliate_validations(
          affiliate_account_id, checkout_id, purchase_time, checkout_complete_time,
          checkout_status, conversion_status, internal_source, traffic_scope,
          estimated_validation_month, validation_cycle, validation_period_start, validation_period_end,
          estimated_total_commission_micro, affiliate_net_commission_micro, total_brand_commission_micro,
          order_count, order_sn_sample, last_seen_run_id, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(affiliate_account_id, checkout_id) DO UPDATE SET
          purchase_time = excluded.purchase_time,
          checkout_complete_time = excluded.checkout_complete_time,
          checkout_status = excluded.checkout_status,
          conversion_status = excluded.conversion_status,
          internal_source = excluded.internal_source,
          traffic_scope = excluded.traffic_scope,
          estimated_validation_month = excluded.estimated_validation_month,
          validation_cycle = excluded.validation_cycle,
          validation_period_start = excluded.validation_period_start,
          validation_period_end = excluded.validation_period_end,
          estimated_total_commission_micro = excluded.estimated_total_commission_micro,
          affiliate_net_commission_micro = excluded.affiliate_net_commission_micro,
          total_brand_commission_micro = excluded.total_brand_commission_micro,
          order_count = excluded.order_count,
          order_sn_sample = excluded.order_sn_sample,
          last_seen_run_id = excluded.last_seen_run_id,
          updated_at = excluded.updated_at
      `);

      let ordersUpserted = 0;
      let itemsUpserted = 0;
      for (const c of input.checkouts) {
        upsertCheckout.run(
          input.affiliateAccountId,
          c.checkoutId,
          normalizeUnixSec(c.purchaseTime),
          c.purchaseLocalDate,
          normalizeUnixSec(c.checkoutCompleteTime),
          c.completeLocalDate,
          normalizeUnixSec(c.clickTime),
          c.clickId,
          c.checkoutStatus,
          c.conversionStatus,
          c.internalSource,
          c.trafficScope,
          c.referrerJson,
          c.userStatus,
          c.device,
          c.attributionType,
          c.grossCommissionMicro,
          c.cappedCommissionMicro,
          c.totalBrandCommissionMicro,
          c.estimatedTotalCommissionMicro,
          c.affiliateNetCommissionMicro,
          c.eligibleSellerCommissionMicro,
          c.checkoutCapMicro,
          c.isShopeeCapped ? 1 : 0,
          c.estimatedValidationMonth,
          c.validationInfoJson,
          c.sourceKind,
          input.runId,
          input.finishedAt,
        );
        for (const o of c.orders) {
          upsertOrder.run(
            input.affiliateAccountId,
            o.orderId,
            c.checkoutId,
            o.orderSn,
            o.orderStatus,
            o.displayOrderStatus,
            o.shopeeOrderStatus,
            o.shopType,
            o.cancelReason,
            o.completeTime,
            o.completeLocalDate,
            o.fraudCompleteTime,
            o.affiliateTransactionId,
            o.isAmsCapped ? 1 : 0,
            o.isFixedFee ? 1 : 0,
            input.runId,
            input.finishedAt,
          );
          ordersUpserted++;
          for (const item of o.items) {
            upsertItem.run(
              input.affiliateAccountId,
              o.orderId,
              item.itemId,
              item.modelId,
              c.checkoutId,
              item.shopId,
              item.shopName,
              item.itemName,
              item.imgCode,
              item.qty,
              item.itemPriceMicro,
              item.actualAmountMicro,
              item.refundedAmountMicro,
              item.itemCommissionMicro,
              item.cappedBrandCommissionMicro,
              item.brandCommissionRate,
              item.platformCommissionRate,
              item.attributionType,
              item.globalCategoryLv1,
              item.globalCategoryLv2,
              item.globalCategoryLv3,
              item.isFraud ? 1 : 0,
              item.fraudStatus,
              input.runId,
              input.finishedAt,
            );
            itemsUpserted++;
          }
        }
      }

      let clicksCounted = 0;
      for (const click of input.dailyClicks) {
        upsertClick.run(
          input.affiliateAccountId,
          click.localDate,
          click.trafficScope,
          click.clicksCount,
          click.partial ? 1 : 0,
          input.runId,
          input.finishedAt,
        );
        if (click.trafficScope === 'all_affiliate') clicksCounted += click.clicksCount;
      }

      for (const v of input.validations) {
        upsertValidation.run(
          input.affiliateAccountId,
          v.checkoutId,
          normalizeUnixSec(v.purchaseTime),
          normalizeUnixSec(v.checkoutCompleteTime),
          v.checkoutStatus,
          v.conversionStatus,
          v.internalSource,
          v.trafficScope,
          v.estimatedValidationMonth,
          v.validationCycle,
          v.validationPeriodStart,
          v.validationPeriodEnd,
          v.estimatedTotalCommissionMicro,
          v.affiliateNetCommissionMicro,
          v.totalBrandCommissionMicro,
          v.orderCount,
          v.orderSnSample,
          input.runId,
          input.finishedAt,
        );
      }

      this.db.prepare(`
        INSERT INTO affiliate_sync_runs(
          run_id, operation_id, affiliate_account_id, source_kind, trigger_kind,
          range_from, range_to, status, started_at, finished_at,
          checkouts_upserted, orders_upserted, items_upserted, clicks_counted, validations_upserted
        ) VALUES(?, ?, ?, 'cookie_sync', ?, ?, ?, 'DONE', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.runId,
        input.operationId,
        input.affiliateAccountId,
        input.triggerKind,
        input.rangeFrom,
        input.rangeTo,
        input.startedAt,
        input.finishedAt,
        input.checkouts.length,
        ordersUpserted,
        itemsUpserted,
        clicksCounted,
        input.validations.length,
      );

      this.db.prepare(`
        UPDATE affiliate_accounts
        SET session_status = 'connected',
            shopee_affiliate_id = COALESCE(?, shopee_affiliate_id),
            shopee_user_id = COALESCE(?, shopee_user_id),
            verified_username = COALESCE(?, verified_username),
            checkout_cap_micro = COALESCE(?, checkout_cap_micro),
            last_sync_at = ?,
            last_success_at = ?,
            last_error_code = NULL,
            last_error_message = NULL,
            updated_at = ?
        WHERE affiliate_account_id = ?
      `).run(
        input.shopeeAffiliateId ?? null,
        input.shopeeUserId ?? null,
        input.verifiedUsername ?? null,
        input.checkoutCapMicro,
        input.finishedAt,
        input.finishedAt,
        input.finishedAt,
        input.affiliateAccountId,
      );

      return {
        checkoutsUpserted: input.checkouts.length,
        ordersUpserted,
        itemsUpserted,
        clicksCounted,
        validationsUpserted: input.validations.length,
      };
    }).immediate();
  }

  recentRunsForAccount(affiliateAccountId: string, limit = 5): AffiliateSyncRun[] {
    const rows = this.db.prepare(`
      SELECT * FROM affiliate_sync_runs
      WHERE affiliate_account_id = ?
      ORDER BY started_at DESC
      LIMIT ?
    `).all(affiliateAccountId, limit) as Array<{
      run_id: string;
      operation_id: string;
      affiliate_account_id: string;
      source_kind: string;
      trigger_kind: SyncTriggerKind;
      range_from: string;
      range_to: string;
      status: string;
      started_at: string;
      finished_at: string | null;
      checkouts_upserted: number;
      orders_upserted: number;
      items_upserted: number;
      clicks_counted: number;
      validations_upserted: number;
      error_code: string | null;
      error_message: string | null;
    }>;
    return rows.map(r => ({
      runId: r.run_id,
      operationId: r.operation_id,
      affiliateAccountId: r.affiliate_account_id,
      sourceKind: r.source_kind,
      triggerKind: r.trigger_kind,
      rangeFrom: r.range_from,
      rangeTo: r.range_to,
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      checkoutsUpserted: r.checkouts_upserted,
      ordersUpserted: r.orders_upserted,
      itemsUpserted: r.items_upserted,
      clicksCounted: r.clicks_counted,
      validationsUpserted: r.validations_upserted,
      errorCode: r.error_code,
      errorMessage: r.error_message,
    }));
  }

  lookupCommand(id: string): { operation: string; hash: string; resultJson: string } | undefined {
    const row = this.db.prepare('SELECT operation, hash, result_json FROM commands WHERE id = ?').get(id) as {
      operation: string;
      hash: string;
      result_json: string;
    } | undefined;
    return row ? { operation: row.operation, hash: row.hash, resultJson: row.result_json } : undefined;
  }

  saveCommand(id: string, operation: string, hash: string, result: unknown, nowIso: string): void {
    this.db.prepare('INSERT INTO commands(id, operation, hash, result_json, created_at) VALUES(?, ?, ?, ?, ?)').run(
      id,
      operation,
      hash,
      JSON.stringify(result),
      nowIso,
    );
  }
}
