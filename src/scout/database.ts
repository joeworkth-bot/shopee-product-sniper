import type { SqliteDatabase } from '../storage/database.js';
import {
  normalizeShopeeUsername,
  scoutAuthModeSchema,
  scoutIdSchema,
  scoutStatusSchema,
  ScoutError,
  type ScoutAccount,
  type ScoutAuthMode,
  type ScoutStatus,
} from './contracts.js';

interface ScoutRow {
  scout_id: string;
  label: string;
  priority_order: number;
  auth_mode: ScoutAuthMode;
  profile_dir: string | null;
  cookie_configured: number;
  cookie_sha256_prefix: string | null;
  cookie_updated_at: string | null;
  shopee_user_id: string | null;
  verified_username: string | null;
  shopee_affiliate_id: string | null;
  has_affiliate_access: number;
  proxy_configured: number;
  proxy_scheme: string | null;
  proxy_host_masked: string | null;
  status: ScoutStatus;
  captcha_at: string | null;
  captcha_store_key: string | null;
  captcha_reason: string | null;
  cooldown_until: string | null;
  last_used_at: string | null;
  last_verified_at: string | null;
  daily_requests: number;
  daily_requests_date: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

function toScout(row: ScoutRow): ScoutAccount {
  return {
    scoutId: row.scout_id,
    label: row.label,
    priorityOrder: row.priority_order,
    authMode: row.auth_mode,
    profileDir: row.profile_dir,
    cookieConfigured: row.cookie_configured === 1,
    cookieSha256Prefix: row.cookie_sha256_prefix,
    cookieUpdatedAt: row.cookie_updated_at,
    shopeeUserId: row.shopee_user_id,
    verifiedUsername: row.verified_username,
    shopeeAffiliateId: row.shopee_affiliate_id,
    hasAffiliateAccess: row.has_affiliate_access === 1,
    proxyConfigured: row.proxy_configured === 1,
    proxyScheme: row.proxy_scheme,
    proxyHostMasked: row.proxy_host_masked,
    status: row.status,
    captchaAt: row.captcha_at,
    captchaStoreKey: row.captcha_store_key,
    captchaReason: row.captcha_reason,
    cooldownUntil: row.cooldown_until,
    lastUsedAt: row.last_used_at,
    lastVerifiedAt: row.last_verified_at,
    dailyRequests: row.daily_requests,
    dailyRequestsDate: row.daily_requests_date,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateScoutInput {
  scoutId?: string | undefined;
  label: string;
  authMode: ScoutAuthMode;
  profileDir?: string | null | undefined;
  priorityOrder?: number | undefined;
  initialStatus?: ScoutStatus | undefined;
}

export interface UpdateScoutPatch {
  label?: string | undefined;
  priorityOrder?: number | undefined;
  status?: 'READY' | 'DISABLED' | undefined;
  proxyConfigured?: boolean | undefined;
  proxyScheme?: string | null | undefined;
  proxyHostMasked?: string | null | undefined;
}

export interface CookieMetadataUpdate {
  cookieSha256Prefix: string;
  shopeeUserId: string | null;
  verifiedUsername: string;
  shopeeAffiliateId: string;
  hasAffiliateAccess: boolean;
}

export class ScoutStore {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => Date = () => new Date()) {}

  hasTable(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scout_accounts'").get());
  }

  list(): ScoutAccount[] {
    if (!this.hasTable()) return [];
    const rows = this.db.prepare(
      'SELECT * FROM scout_accounts ORDER BY priority_order ASC, created_at ASC, scout_id ASC',
    ).all() as ScoutRow[];
    return rows.map(toScout);
  }

  get(scoutId: string): ScoutAccount | undefined {
    if (!this.hasTable()) return undefined;
    const row = this.db.prepare('SELECT * FROM scout_accounts WHERE scout_id = ?').get(scoutId) as ScoutRow | undefined;
    return row ? toScout(row) : undefined;
  }

  private nextAutoScoutId(): string {
    const existing = new Set(this.list().map(s => s.scoutId));
    for (let i = 1; i <= 999; i++) {
      const candidate = `scout-${String(i).padStart(2, '0')}`;
      if (!existing.has(candidate)) return candidate;
    }
    throw new ScoutError(409, 'SCOUT_LIMIT_REACHED', 'จำนวนบัญชีสแกนเต็มขีดจำกัดแล้ว');
  }

  create(input: CreateScoutInput): ScoutAccount {
    const authMode = scoutAuthModeSchema.parse(input.authMode);
    const label = input.label.trim();
    if (!label || label.length > 100) {
      throw new ScoutError(400, 'INVALID_LABEL', 'ชื่อบัญชีสแกนต้องมีความยาว 1–100 ตัวอักษร');
    }
    const scoutId = input.scoutId ? scoutIdSchema.parse(input.scoutId) : this.nextAutoScoutId();
    if (this.get(scoutId)) {
      throw new ScoutError(409, 'DUPLICATE_SCOUT_ID', `มีบัญชีสแกนรหัส ${scoutId} อยู่ในระบบแล้ว`);
    }
    const maxRow = this.db.prepare('SELECT MAX(priority_order) AS m FROM scout_accounts').get() as { m: number | null };
    const priorityOrder = input.priorityOrder !== undefined
      ? Math.max(0, Math.trunc(input.priorityOrder))
      : (maxRow.m === null ? 0 : maxRow.m + 1);
    const status = scoutStatusSchema.parse(input.initialStatus ?? 'DISABLED');
    const at = this.now().toISOString();
    this.db.prepare(
      `INSERT INTO scout_accounts (
        scout_id, label, priority_order, auth_mode, profile_dir, cookie_configured,
        has_affiliate_access, proxy_configured, status, daily_requests, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, 0, 1, ?, ?)`,
    ).run(scoutId, label, priorityOrder, authMode, input.profileDir ?? null, status, at, at);
    return this.get(scoutId)!;
  }

  update(scoutId: string, revision: number, patch: UpdateScoutPatch): ScoutAccount {
    const existing = this.get(scoutId);
    if (!existing) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    if (existing.revision !== revision) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }
    const label = patch.label !== undefined ? patch.label.trim() : existing.label;
    if (!label || label.length > 100) {
      throw new ScoutError(400, 'INVALID_LABEL', 'ชื่อบัญชีสแกนต้องมีความยาว 1–100 ตัวอักษร');
    }
    const priorityOrder = patch.priorityOrder !== undefined ? Math.max(0, Math.trunc(patch.priorityOrder)) : existing.priorityOrder;
    const status = patch.status ?? existing.status;
    if (patch.status === 'READY' && existing.authMode === 'dpapi_cookie' && !existing.cookieConfigured) {
      throw new ScoutError(409, 'SCOUT_COOKIE_REQUIRED', 'ต้องบันทึก Cookie ของบัญชีสแกนก่อนเปิดใช้งานเป็น READY');
    }
    const proxyConfigured = patch.proxyConfigured !== undefined ? (patch.proxyConfigured ? 1 : 0) : (existing.proxyConfigured ? 1 : 0);
    const proxyScheme = patch.proxyScheme !== undefined ? patch.proxyScheme : existing.proxyScheme;
    const proxyHostMasked = patch.proxyHostMasked !== undefined ? patch.proxyHostMasked : existing.proxyHostMasked;
    const at = this.now().toISOString();
    const res = this.db.prepare(
      `UPDATE scout_accounts
       SET label = ?, priority_order = ?, status = ?, proxy_configured = ?, proxy_scheme = ?, proxy_host_masked = ?,
           revision = revision + 1, updated_at = ?
       WHERE scout_id = ? AND revision = ?`,
    ).run(label, priorityOrder, status, proxyConfigured, proxyScheme, proxyHostMasked, at, scoutId, revision);
    if (res.changes !== 1) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }
    return this.get(scoutId)!;
  }

  reorder(orderedIds: string[]): ScoutAccount[] {
    const existing = this.list();
    if (!orderedIds.length || new Set(orderedIds).size !== orderedIds.length) {
      throw new ScoutError(400, 'INVALID_ORDER', 'รายการจัดลำดับบัญชีสแกนไม่ถูกต้อง');
    }
    const existingIds = new Set(existing.map(s => s.scoutId));
    for (const id of orderedIds) {
      if (!existingIds.has(id)) {
        throw new ScoutError(404, 'SCOUT_NOT_FOUND', `ไม่พบบัญชีสแกน ${id}`);
      }
    }
    const remaining = existing.map(s => s.scoutId).filter(id => !orderedIds.includes(id));
    const finalOrder = [...orderedIds, ...remaining];
    const at = this.now().toISOString();
    this.db.transaction(() => {
      const stmt = this.db.prepare(
        'UPDATE scout_accounts SET priority_order = ?, revision = revision + 1, updated_at = ? WHERE scout_id = ?',
      );
      finalOrder.forEach((id, idx) => stmt.run(idx, at, id));
    })();
    return this.list();
  }

  findDuplicateIdentity(
    identity: { shopeeUserId?: string | null; shopeeAffiliateId?: string | null; username?: string | null },
    excludeScoutId?: string,
  ): ScoutAccount | undefined {
    const normUser = normalizeShopeeUsername(identity.username);
    for (const scout of this.list()) {
      if (excludeScoutId && scout.scoutId === excludeScoutId) continue;
      if (identity.shopeeAffiliateId && scout.shopeeAffiliateId === identity.shopeeAffiliateId) return scout;
      if (identity.shopeeUserId && scout.shopeeUserId === identity.shopeeUserId) return scout;
      if (normUser && normalizeShopeeUsername(scout.verifiedUsername) === normUser) return scout;
    }
    return undefined;
  }

  saveCookieMetadata(scoutId: string, revision: number, meta: CookieMetadataUpdate): ScoutAccount {
    const existing = this.get(scoutId);
    if (!existing) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    if (existing.revision !== revision) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }
    const at = this.now().toISOString();
    const res = this.db.prepare(
      `UPDATE scout_accounts
       SET cookie_configured = 1,
           cookie_sha256_prefix = ?,
           cookie_updated_at = ?,
           shopee_user_id = ?,
           verified_username = ?,
           shopee_affiliate_id = ?,
           has_affiliate_access = ?,
           status = 'READY',
           captcha_at = NULL,
           captcha_store_key = NULL,
           captcha_reason = NULL,
           cooldown_until = NULL,
           last_verified_at = ?,
           revision = revision + 1,
           updated_at = ?
       WHERE scout_id = ? AND revision = ?`,
    ).run(
      meta.cookieSha256Prefix,
      at,
      meta.shopeeUserId,
      meta.verifiedUsername,
      meta.shopeeAffiliateId,
      meta.hasAffiliateAccess ? 1 : 0,
      at,
      at,
      scoutId,
      revision,
    );
    if (res.changes !== 1) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }
    return this.get(scoutId)!;
  }

  clearCookieMetadata(scoutId: string, revision: number): ScoutAccount {
    const existing = this.get(scoutId);
    if (!existing) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    if (existing.revision !== revision) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }
    const at = this.now().toISOString();
    const res = this.db.prepare(
      `UPDATE scout_accounts
       SET cookie_configured = 0,
           cookie_sha256_prefix = NULL,
           cookie_updated_at = NULL,
           status = 'DISABLED',
           cooldown_until = NULL,
           revision = revision + 1,
           updated_at = ?
       WHERE scout_id = ? AND revision = ?`,
    ).run(at, scoutId, revision);
    if (res.changes !== 1) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'ข้อมูลบัญชีสแกนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }
    return this.get(scoutId)!;
  }

  quarantine(
    scoutId: string,
    status: 'CAPTCHA_REQUIRED' | 'EXPIRED',
    details: { storeKey?: string | null; reason: string; at?: string },
  ): ScoutAccount {
    const existing = this.get(scoutId);
    if (!existing) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    const at = details.at ?? this.now().toISOString();
    this.db.prepare(
      `UPDATE scout_accounts
       SET status = ?,
           captcha_at = ?,
           captcha_store_key = ?,
           captcha_reason = ?,
           cooldown_until = NULL,
           revision = revision + 1,
           updated_at = ?
       WHERE scout_id = ?`,
    ).run(status, at, details.storeKey ?? null, details.reason, at, scoutId);
    return this.get(scoutId)!;
  }

  markCooldown(scoutId: string, cooldownUntil: string, at?: string): ScoutAccount {
    const ts = at ?? this.now().toISOString();
    const res = this.db.prepare(
      `UPDATE scout_accounts
       SET status = 'COOLDOWN', cooldown_until = ?, revision = revision + 1, updated_at = ?
       WHERE scout_id = ?`,
    ).run(cooldownUntil, ts, scoutId);
    if (res.changes !== 1) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    return this.get(scoutId)!;
  }

  markReady(scoutId: string, at?: string): ScoutAccount {
    const ts = at ?? this.now().toISOString();
    const res = this.db.prepare(
      `UPDATE scout_accounts
       SET status = 'READY',
           captcha_at = NULL,
           captcha_store_key = NULL,
           captcha_reason = NULL,
           cooldown_until = NULL,
           last_verified_at = ?,
           revision = revision + 1,
           updated_at = ?
       WHERE scout_id = ?`,
    ).run(ts, ts, scoutId);
    if (res.changes !== 1) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    return this.get(scoutId)!;
  }

  markActive(scoutId: string, at?: string): ScoutAccount {
    const ts = at ?? this.now().toISOString();
    const res = this.db.prepare(
      `UPDATE scout_accounts
       SET status = 'ACTIVE', last_used_at = ?, cooldown_until = NULL, revision = revision + 1, updated_at = ?
       WHERE scout_id = ?`,
    ).run(ts, ts, scoutId);
    if (res.changes !== 1) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    return this.get(scoutId)!;
  }

  releaseExpiredCooldowns(atIso?: string): number {
    if (!this.hasTable()) return 0;
    const at = atIso ?? this.now().toISOString();
    const res = this.db.prepare(
      `UPDATE scout_accounts
       SET status = 'READY', cooldown_until = NULL, revision = revision + 1, updated_at = ?
       WHERE status = 'COOLDOWN' AND (cooldown_until IS NULL OR cooldown_until <= ?)`,
    ).run(at, at);
    return res.changes;
  }

  incrementDailyRequests(scoutId: string, bangkokDate: string, delta = 1, at?: string): ScoutAccount {
    const existing = this.get(scoutId);
    if (!existing) throw new ScoutError(404, 'SCOUT_NOT_FOUND', 'ไม่พบบัญชีสแกนที่ระบุ');
    const ts = at ?? this.now().toISOString();
    const nextCount = existing.dailyRequestsDate === bangkokDate
      ? existing.dailyRequests + Math.max(0, Math.trunc(delta))
      : Math.max(0, Math.trunc(delta));
    this.db.prepare(
      `UPDATE scout_accounts
       SET daily_requests = ?, daily_requests_date = ?, last_used_at = ?, updated_at = ?
       WHERE scout_id = ?`,
    ).run(nextCount, bangkokDate, ts, ts, scoutId);
    return this.get(scoutId)!;
  }

  listSelectable(atIso?: string, excludeScoutId?: string): ScoutAccount[] {
    const at = atIso ?? this.now().toISOString();
    return this.list().filter(scout => {
      if (excludeScoutId && scout.scoutId === excludeScoutId) return false;
      if (scout.authMode === 'dpapi_cookie' && !scout.cookieConfigured) return false;
      if (scout.status === 'READY' || scout.status === 'ACTIVE') return true;
      if (scout.status === 'COOLDOWN' && (!scout.cooldownUntil || scout.cooldownUntil <= at)) return true;
      return false;
    });
  }
}
