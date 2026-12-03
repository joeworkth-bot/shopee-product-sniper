import { Readable } from 'node:stream';
import type { SqliteDatabase } from '../storage/database.js';
import type { ContentStore } from '../content/database.js';
import { channelControl } from '../content/lifecycle.js';
import { csvCell } from '../analytics/exports.js';
import {
  MICRO_BAHT_SCALE,
  addBangkokDays,
  bangkokDateFromUnixSec,
  bangkokDayRangeUnixSec,
  resolveDashboardDateRange,
  type AffiliateAccount,
  type CheckoutOrderRow,
  type ConnectionAccountItem,
  type ConnectionsResponse,
  type CoverageMeta,
  type DashboardQuery,
  type HaloClassification,
  type OrderItemRow,
  type OrderLevelRow,
  type OrdersQuery,
  type OrdersResponse,
  type OverviewAccountRow,
  type OverviewDailyPoint,
  type OverviewResponse,
  type ProductRoiRow,
  type ProductsQuery,
  type ProductsResponse,
  type StoreRoiRow,
  type SyncOperationProgress,
  type ValidationAccountSummary,
  type ValidationDetailRow,
  type ValidationMonthSummary,
  type ValidationResponse,
  type ValidationsQuery,
} from './contracts.js';
import type { AffiliateStore } from './database.js';

export interface AffiliateQueryServiceOptions {
  store: AffiliateStore;
  contentStore?: ContentStore | undefined;
  collectorDb?: SqliteDatabase | undefined;
  syncChannels?: (() => void) | undefined;
  activeSync?: (() => SyncOperationProgress | null) | undefined;
  now?: (() => Date) | undefined;
}

const BACKUP_DISCLOSURE =
  'ข้อมูล Shopee Dashboard เก็บแยกอยู่ใน state/affiliate.sqlite และ Cookie เข้ารหัสเก็บใน private/shopee-affiliate/ จึงไม่รวมอยู่ในปุ่มสำรองข้อมูลระบบหลัก (/api/v1/backups ซึ่งสำรองเฉพาะ runtime.sqlite)';

const VALIDATION_DISCLOSURE =
  'ข้อมูลแท็บนี้มาจาก API validation_detail/v2 ของ Shopee Affiliate เพื่อติดตามรอบตรวจสอบยอดคำสั่งซื้อเท่านั้น ไม่ใช่หลักฐานการโอนเงินเข้าธนาคารหรือใบหักภาษี ณ ที่จ่าย';

const SCORE_NOTE =
  'คะแนน Sniper Score แสดงพร้อมรุ่นสูตร (score_version) และแยกคะแนนเริ่มต้นของสินค้าใหม่ (policy100) ออกจากคะแนนที่วัดได้จริง ห้ามเปรียบเทียบข้ามรุ่นสูตร';

function normalizeStatusCategory(status: string | null | undefined, conversionStatus?: number | null): 'completed' | 'cancelled' | 'pending' {
  const upper = (status ?? '').toUpperCase();
  if (upper === 'COMPLETED' || upper === 'VALIDATED' || upper === 'PAID' || conversionStatus === 2) return 'completed';
  if (upper === 'CANCEL' || upper === 'CANCELLED' || upper === 'INVALID' || upper === 'FRAUD' || conversionStatus === 3) return 'cancelled';
  return 'pending';
}

function effectiveCommissionMicro(row: {
  estimated_total_commission_micro: number | null;
  affiliate_net_commission_micro: number | null;
  capped_commission_micro: number | null;
  gross_commission_micro: number | null;
}): number {
  return row.estimated_total_commission_micro
    ?? row.affiliate_net_commission_micro
    ?? row.capped_commission_micro
    ?? row.gross_commission_micro
    ?? 0;
}

function formatThbCell(micro: number | null): string | null {
  if (micro === null) return null;
  return (micro / MICRO_BAHT_SCALE).toFixed(2);
}

function bangkokDateFromIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return bangkokDateFromUnixSec(Math.floor(ms / 1000));
}

export class AffiliateQueryService {
  private readonly store: AffiliateStore;
  private readonly contentStore: ContentStore | undefined;
  private readonly collectorDb: SqliteDatabase | undefined;
  private readonly syncChannels: (() => void) | undefined;
  private readonly activeSync: (() => SyncOperationProgress | null) | undefined;
  private readonly now: () => Date;

  constructor(options: AffiliateQueryServiceOptions) {
    this.store = options.store;
    this.contentStore = options.contentStore;
    this.collectorDb = options.collectorDb;
    this.syncChannels = options.syncChannels;
    this.activeSync = options.activeSync;
    this.now = options.now ?? (() => new Date());
  }

  private resolveAccounts(query: Pick<DashboardQuery, 'accountGroup' | 'accountId'>): {
    allAccounts: AffiliateAccount[];
    scopedAccounts: AffiliateAccount[];
    accountChannelMap: Map<string, string[]>;
  } {
    this.syncChannels?.();
    const allAccounts = this.store.accounts();
    const links = this.store.allLinks();
    const accountChannelMap = new Map<string, string[]>();
    for (const link of links) {
      const list = accountChannelMap.get(link.affiliateAccountId) ?? [];
      if (!list.includes(link.channelId)) list.push(link.channelId);
      accountChannelMap.set(link.affiliateAccountId, list);
    }

    let scoped = allAccounts;
    if (query.accountGroup !== 'all') {
      scoped = scoped.filter(a => a.accountOrigin === query.accountGroup);
    }
    if (query.accountId) {
      scoped = scoped.filter(a => a.affiliateAccountId === query.accountId);
    }
    return { allAccounts, scopedAccounts: scoped, accountChannelMap };
  }

  private computeCoverage(scopedAccounts: AffiliateAccount[], from: string, to: string, dateBasis: 'purchase_time' | 'complete_time'): CoverageMeta {
    const activeInScope = scopedAccounts.filter(a => !a.archived || a.lastSuccessAt !== null);
    const totalAccounts = activeInScope.length;
    const covered = activeInScope.filter(a => a.lastSuccessAt !== null);
    const missingAccountIds = activeInScope.filter(a => a.lastSuccessAt === null).map(a => a.affiliateAccountId);
    const expiredAccountIds = activeInScope.filter(a => a.sessionStatus === 'expired').map(a => a.affiliateAccountId);
    const captchaAccountIds = activeInScope.filter(a => a.sessionStatus === 'captcha').map(a => a.affiliateAccountId);

    const syncTimes = covered
      .map(a => a.lastSuccessAt!)
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const oldestSyncAt = syncTimes[0] ?? null;

    let newestDataDate: string | null = null;
    if (scopedAccounts.length > 0) {
      const ids = scopedAccounts.map(a => a.affiliateAccountId);
      const placeholders = ids.map(() => '?').join(',');
      const dateCol = dateBasis === 'complete_time' ? 'complete_local_date' : 'purchase_local_date';
      const maxCheckout = this.store.db.prepare(`
        SELECT MAX(${dateCol}) AS d FROM affiliate_checkouts
        WHERE affiliate_account_id IN (${placeholders})
          AND ${dateCol} >= ? AND ${dateCol} <= ?
      `).get(...ids, from, to) as { d: string | null } | undefined;
      const maxClick = this.store.db.prepare(`
        SELECT MAX(local_date) AS d FROM affiliate_daily_clicks
        WHERE affiliate_account_id IN (${placeholders})
          AND local_date >= ? AND local_date <= ?
      `).get(...ids, from, to) as { d: string | null } | undefined;
      const candidates = [maxCheckout?.d, maxClick?.d].filter((x): x is string => !!x).sort();
      newestDataDate = candidates.at(-1) ?? null;
    }

    let comparableRanking = totalAccounts > 0 && covered.length === totalAccounts;
    if (comparableRanking && syncTimes.length >= 2) {
      const spanMs = Date.parse(syncTimes.at(-1)!) - Date.parse(syncTimes[0]!);
      if (spanMs > 24 * 3600 * 1000) comparableRanking = false;
    }

    return {
      coveredAccounts: covered.length,
      totalAccounts,
      missingAccountIds,
      expiredAccountIds,
      captchaAccountIds,
      oldestSyncAt,
      newestDataDate,
      comparableRanking,
    };
  }

  private readV2SentClipsByChannel(from: string, to: string): Map<string, number> | null {
    if (!this.contentStore) return null;
    try {
      const sqlFrom = addBangkokDays(from, -1);
      const sqlTo = `${addBangkokDays(to, 1)}T23:59:59.999Z`;
      const rows = this.contentStore.db.prepare(`
        SELECT package_id, json
        FROM publication_receipts
        WHERE kind = 'submitted'
          AND json_extract(CASE WHEN json_valid(json) THEN json END, '$.sentAt') >= ?
          AND json_extract(CASE WHEN json_valid(json) THEN json END, '$.sentAt') <= ?
      `).all(sqlFrom, sqlTo) as Array<{ package_id: string; json: string }>;
      const seenPackages = new Set<string>();
      const counts = new Map<string, number>();
      for (const row of rows) {
        if (seenPackages.has(row.package_id)) continue;
        let parsed: { channelId?: unknown; sentAt?: unknown };
        try {
          parsed = JSON.parse(row.json) as { channelId?: unknown; sentAt?: unknown };
        } catch {
          continue;
        }
        if (typeof parsed.channelId !== 'string' || typeof parsed.sentAt !== 'string') continue;
        const day = bangkokDateFromIso(parsed.sentAt);
        if (!day || day < from || day > to) continue;
        seenPackages.add(row.package_id);
        counts.set(parsed.channelId, (counts.get(parsed.channelId) ?? 0) + 1);
      }
      return counts;
    } catch {
      return null;
    }
  }

  private readV2ClipMatches(): Map<string, { jobId: string; packageId: string | null; channelId: string; localDate: string | null }> {
    const matches = new Map<string, { jobId: string; packageId: string | null; channelId: string; localDate: string | null }>();
    if (!this.contentStore) return matches;
    try {
      // Only submitted/published receipts prove a clip was actually posted; never match unsent draft packages.
      const rows = this.contentStore.db.prepare(`
        SELECT r.package_id, r.json AS receipt_json, p.job_id, p.json AS pkg_json
        FROM publication_receipts r
        LEFT JOIN packages p ON p.id = r.package_id
        WHERE r.kind IN ('submitted', 'published')
        ORDER BY r.rowid DESC
        LIMIT 10000
      `).all() as Array<{ package_id: string; receipt_json: string; job_id: string | null; pkg_json: string | null }>;
      for (const row of rows) {
        let rcpt: { channelId?: unknown; shopId?: unknown; itemId?: unknown; sentAt?: unknown; verifiedAt?: unknown };
        try { rcpt = JSON.parse(row.receipt_json); } catch { continue; }
        let pkg: { channelId?: unknown; localDate?: unknown; product?: { shopId?: unknown; itemId?: unknown } } | null = null;
        if (row.pkg_json) {
          try { pkg = JSON.parse(row.pkg_json); } catch { pkg = null; }
        }
        const ch = typeof rcpt.channelId === 'string' ? rcpt.channelId : (typeof pkg?.channelId === 'string' ? pkg.channelId : null);
        const shopId = rcpt.shopId !== undefined ? String(rcpt.shopId) : (pkg?.product?.shopId !== undefined ? String(pkg.product.shopId) : null);
        const itemId = rcpt.itemId !== undefined ? String(rcpt.itemId) : (pkg?.product?.itemId !== undefined ? String(pkg.product.itemId) : null);
        if (!ch || !shopId || !itemId) continue;
        const key = `${ch}|${shopId}|${itemId}`;
        if (!matches.has(key)) {
          const fallbackDate = bangkokDateFromIso(typeof rcpt.sentAt === 'string' ? rcpt.sentAt : (typeof rcpt.verifiedAt === 'string' ? rcpt.verifiedAt : null));
          matches.set(key, {
            jobId: row.job_id ?? row.package_id,
            packageId: row.package_id,
            channelId: ch,
            localDate: typeof pkg?.localDate === 'string' ? pkg.localDate : fallbackDate,
          });
        }
      }
    } catch {
      // Read-only enrichment; absence is non-fatal.
    }
    return matches;
  }

  private channelInfo(channelId: string): { state: string | null; publishingAccountId: string | null; deviceId: string | null } {
    if (!this.contentStore) return { state: null, publishingAccountId: null, deviceId: null };
    try {
      const ch = this.contentStore.channel(channelId);
      if (!ch) return { state: null, publishingAccountId: null, deviceId: null };
      let state: string | null = null;
      try { state = channelControl(this.contentStore, ch.id).state; } catch { state = null; }
      return { state, publishingAccountId: ch.publishingAccountId ?? null, deviceId: ch.deviceId ?? null };
    } catch {
      return { state: null, publishingAccountId: null, deviceId: null };
    }
  }

  getOverview(query: DashboardQuery): OverviewResponse {
    const { from, to, dates } = resolveDashboardDateRange(query.period, query.from, query.to, this.now());
    const { scopedAccounts, accountChannelMap } = this.resolveAccounts(query);
    const coverage = this.computeCoverage(scopedAccounts, from, to, query.dateBasis);
    const dateCol = query.dateBasis === 'complete_time' ? 'complete_local_date' : 'purchase_local_date';
    const sentByChannel = this.readV2SentClipsByChannel(from, to);

    const accountIds = scopedAccounts.map(a => a.affiliateAccountId);
    const coveredSet = new Set(scopedAccounts.filter(a => a.lastSuccessAt !== null).map(a => a.affiliateAccountId));

    // Determine which dates were actually covered by at least one DONE sync run for scoped accounts.
    const coveredDates = new Set<string>();
    if (accountIds.length > 0) {
      const placeholders = accountIds.map(() => '?').join(',');
      const runRows = this.store.db.prepare(`
        SELECT range_from, range_to FROM affiliate_sync_runs
        WHERE affiliate_account_id IN (${placeholders}) AND status = 'DONE'
      `).all(...accountIds) as Array<{ range_from: string; range_to: string }>;
      for (const r of runRows) {
        for (const d of dates) {
          if (d >= r.range_from && d <= r.range_to) coveredDates.add(d);
        }
      }
    }

    type CheckoutRow = {
      affiliate_account_id: string;
      checkout_id: string;
      local_date: string | null;
      checkout_status: string | null;
      conversion_status: number | null;
      traffic_scope: string;
      gross_commission_micro: number | null;
      capped_commission_micro: number | null;
      total_brand_commission_micro: number | null;
      estimated_total_commission_micro: number | null;
      affiliate_net_commission_micro: number | null;
      order_count: number;
      completed_orders: number;
      pending_orders: number;
      cancelled_orders: number;
      gmv_micro: number;
    };

    const acctPlaceholders = accountIds.map(() => '?').join(',');
    const checkoutRows: CheckoutRow[] = accountIds.length > 0
      ? this.store.db.prepare(`
          SELECT
            c.affiliate_account_id,
            c.checkout_id,
            c.${dateCol} AS local_date,
            c.checkout_status,
            c.conversion_status,
            c.traffic_scope,
            c.gross_commission_micro,
            c.capped_commission_micro,
            c.total_brand_commission_micro,
            c.estimated_total_commission_micro,
            c.affiliate_net_commission_micro,
            COALESCE(o.order_count, 0) AS order_count,
            COALESCE(o.completed_orders, 0) AS completed_orders,
            COALESCE(o.pending_orders, 0) AS pending_orders,
            COALESCE(o.cancelled_orders, 0) AS cancelled_orders,
            COALESCE(i.gmv_micro, 0) AS gmv_micro
          FROM affiliate_checkouts c
          LEFT JOIN (
            SELECT
              affiliate_account_id,
              checkout_id,
              COUNT(*) AS order_count,
              SUM(CASE WHEN UPPER(COALESCE(order_status, '')) IN ('COMPLETED', 'VALIDATED', 'PAID') THEN 1 ELSE 0 END) AS completed_orders,
              SUM(CASE WHEN UPPER(COALESCE(order_status, '')) IN ('CANCEL', 'CANCELLED', 'INVALID', 'FRAUD') THEN 1 ELSE 0 END) AS cancelled_orders,
              SUM(CASE WHEN UPPER(COALESCE(order_status, '')) NOT IN ('COMPLETED', 'VALIDATED', 'PAID', 'CANCEL', 'CANCELLED', 'INVALID', 'FRAUD') THEN 1 ELSE 0 END) AS pending_orders
            FROM affiliate_orders
            WHERE affiliate_account_id IN (${acctPlaceholders})
            GROUP BY affiliate_account_id, checkout_id
          ) o ON o.affiliate_account_id = c.affiliate_account_id AND o.checkout_id = c.checkout_id
          LEFT JOIN (
            SELECT
              ai.affiliate_account_id,
              ai.checkout_id,
              SUM(CASE
                WHEN UPPER(COALESCE(ao.order_status, '')) IN ('CANCEL', 'CANCELLED', 'INVALID', 'FRAUD') THEN 0
                ELSE COALESCE(ai.actual_amount_micro, 0)
              END) AS gmv_micro
            FROM affiliate_order_items ai
            LEFT JOIN affiliate_orders ao
              ON ao.affiliate_account_id = ai.affiliate_account_id AND ao.order_id = ai.order_id
            WHERE ai.affiliate_account_id IN (${acctPlaceholders})
            GROUP BY ai.affiliate_account_id, ai.checkout_id
          ) i ON i.affiliate_account_id = c.affiliate_account_id AND i.checkout_id = c.checkout_id
          WHERE c.affiliate_account_id IN (${acctPlaceholders})
            AND c.${dateCol} >= ? AND c.${dateCol} <= ?
        `).all(...accountIds, ...accountIds, ...accountIds, from, to) as CheckoutRow[]
      : [];

    const clickRows: Array<{ affiliate_account_id: string; local_date: string; traffic_scope: string; clicks_count: number; partial: number }> =
      accountIds.length > 0
        ? this.store.db.prepare(`
            SELECT affiliate_account_id, local_date, traffic_scope, clicks_count, partial
            FROM affiliate_daily_clicks
            WHERE affiliate_account_id IN (${accountIds.map(() => '?').join(',')})
              AND local_date >= ? AND local_date <= ?
              AND traffic_scope = ?
          `).all(...accountIds, from, to, query.trafficScope) as Array<{
            affiliate_account_id: string;
            local_date: string;
            traffic_scope: string;
            clicks_count: number;
            partial: number;
          }>
        : [];

    const clicksByAccount = new Map<string, { count: number; partial: boolean }>();
    const clicksByDate = new Map<string, number>();
    let totalClicks = 0;
    let anyClicksPartial = false;
    for (const c of clickRows) {
      coveredDates.add(c.local_date);
      totalClicks += c.clicks_count;
      if (c.partial === 1) anyClicksPartial = true;
      const acc = clicksByAccount.get(c.affiliate_account_id) ?? { count: 0, partial: false };
      acc.count += c.clicks_count;
      acc.partial = acc.partial || c.partial === 1;
      clicksByAccount.set(c.affiliate_account_id, acc);
      clicksByDate.set(c.local_date, (clicksByDate.get(c.local_date) ?? 0) + c.clicks_count);
    }

    // Per-account accumulators
    const accStats = new Map<string, {
      videoComm: number;
      allComm: number;
      selectedComm: number;
      orders: number;
      gmv: number;
    }>();

    // Daily accumulators
    const dailyMap = new Map<string, { comm: number; completed: number; pending: number; orders: number }>();

    let estimatedComm = 0;
    let completedComm = 0;
    let pendingComm = 0;
    let cancelledComm = 0;
    let xtraComm = 0;
    let totalOrders = 0;
    let completedOrders = 0;
    let pendingOrders = 0;
    let cancelledOrders = 0;
    let gmvMicro = 0;

    for (const row of checkoutRows) {
      const comm = effectiveCommissionMicro(row);
      const isVideo = row.traffic_scope === 'shopee_video';
      const statusCat = normalizeStatusCategory(row.checkout_status, row.conversion_status);
      const stats = accStats.get(row.affiliate_account_id) ?? { videoComm: 0, allComm: 0, selectedComm: 0, orders: 0, gmv: 0 };

      if (statusCat !== 'cancelled') {
        stats.allComm += comm;
        if (isVideo) stats.videoComm += comm;
      }

      const matchesTraffic = query.trafficScope === 'all_affiliate' || isVideo;
      if (matchesTraffic) {
        if (row.local_date) coveredDates.add(row.local_date);
        const orderNum = row.order_count > 0 ? row.order_count : 1;
        totalOrders += orderNum;
        completedOrders += row.order_count > 0 ? row.completed_orders : (statusCat === 'completed' ? 1 : 0);
        cancelledOrders += row.order_count > 0 ? row.cancelled_orders : (statusCat === 'cancelled' ? 1 : 0);
        pendingOrders += row.order_count > 0 ? row.pending_orders : (statusCat === 'pending' ? 1 : 0);

        if (statusCat === 'cancelled') {
          cancelledComm += comm;
        } else {
          estimatedComm += comm;
          if (statusCat === 'completed') completedComm += comm;
          else pendingComm += comm;
          xtraComm += row.total_brand_commission_micro ?? 0;
          gmvMicro += row.gmv_micro;
          stats.selectedComm += comm;
          stats.gmv += row.gmv_micro;
        }
        stats.orders += orderNum;

        if (row.local_date) {
          const day = dailyMap.get(row.local_date) ?? { comm: 0, completed: 0, pending: 0, orders: 0 };
          day.orders += orderNum;
          if (statusCat !== 'cancelled') {
            day.comm += comm;
            if (statusCat === 'completed') day.completed += comm;
            else day.pending += comm;
          }
          dailyMap.set(row.local_date, day);
        }
      }

      accStats.set(row.affiliate_account_id, stats);
    }

    const baseComm = Math.max(0, estimatedComm - xtraComm);

    // Strictly V2-only ฿ / คลิปที่ส่ง (both numerator & denominator restricted to synced V2 channels so unknown != 0).
    let v2CommissionMicro = 0;
    let v2CoveredSentClips = 0;
    let v2CoveredCount = 0;

    const accountRows: OverviewAccountRow[] = scopedAccounts.map(acc => {
      const hasSynced = coveredSet.has(acc.affiliateAccountId);
      const st = accStats.get(acc.affiliateAccountId);
      const clk = clicksByAccount.get(acc.affiliateAccountId);
      const linkedChannels = accountChannelMap.get(acc.affiliateAccountId) ?? [];
      const primaryChannelId = linkedChannels[0] ?? (acc.accountOrigin === 'v2' && acc.affiliateAccountId.startsWith('v2:') ? acc.affiliateAccountId.slice(3) : null);
      const chInfo = primaryChannelId ? this.channelInfo(primaryChannelId) : { state: null, publishingAccountId: null, deviceId: null };

      let sentClips: number | null = null;
      let bahtPerSentClip: number | null = null;
      if (acc.accountOrigin === 'v2') {
        if (sentByChannel !== null) {
          sentClips = linkedChannels.reduce((sum, chId) => sum + (sentByChannel.get(chId) ?? 0), 0);
        }
        if (hasSynced) {
          v2CoveredCount++;
          const accComm = st?.selectedComm ?? 0;
          v2CommissionMicro += accComm;
          if (sentClips !== null) {
            v2CoveredSentClips += sentClips;
            if (sentClips > 0) {
              bahtPerSentClip = Number(((accComm / MICRO_BAHT_SCALE) / sentClips).toFixed(2));
            }
          }
        }
      }

      return {
        affiliateAccountId: acc.affiliateAccountId,
        accountOrigin: acc.accountOrigin,
        displayLabel: acc.displayLabel,
        verifiedUsername: acc.verifiedUsername,
        channelId: primaryChannelId,
        channelState: chInfo.state,
        archived: acc.archived,
        sessionStatus: acc.sessionStatus,
        cookieConfigured: acc.cookieConfigured,
        lastSyncAt: acc.lastSyncAt,
        lastSuccessAt: acc.lastSuccessAt,
        shopeeVideoCommissionMicro: hasSynced ? (st?.videoComm ?? 0) : null,
        allAffiliateCommissionMicro: hasSynced ? (st?.allComm ?? 0) : null,
        selectedCommissionMicro: hasSynced ? (st?.selectedComm ?? 0) : null,
        ordersCount: hasSynced ? (st?.orders ?? 0) : null,
        gmvMicro: hasSynced ? (st?.gmv ?? 0) : null,
        clicksCount: hasSynced ? (clk?.count ?? 0) : null,
        clicksPartial: clk?.partial ?? false,
        sentClips,
        bahtPerSentClip,
      };
    });

    if (coverage.comparableRanking) {
      accountRows.sort((a, b) => (b.selectedCommissionMicro ?? -1) - (a.selectedCommissionMicro ?? -1) || a.displayLabel.localeCompare(b.displayLabel));
    }

    const anyCovered = coverage.coveredAccounts > 0;
    const orderRatePercent = anyCovered && totalClicks > 0 ? Number(((totalOrders / totalClicks) * 100).toFixed(2)) : null;
    const v2OnlyEfficiency = query.accountGroup === 'external' || sentByChannel === null || v2CoveredCount === 0 || v2CoveredSentClips === 0
      ? null
      : Number(((v2CommissionMicro / MICRO_BAHT_SCALE) / v2CoveredSentClips).toFixed(2));

    const daily: OverviewDailyPoint[] = dates.map(date => {
      if (!anyCovered || !coveredDates.has(date)) {
        return { date, commissionMicro: null, completedCommissionMicro: null, pendingCommissionMicro: null, orders: null, clicks: null };
      }
      const d = dailyMap.get(date);
      return {
        date,
        commissionMicro: d?.comm ?? 0,
        completedCommissionMicro: d?.completed ?? 0,
        pendingCommissionMicro: d?.pending ?? 0,
        orders: d?.orders ?? 0,
        clicks: clicksByDate.get(date) ?? 0,
      };
    });

    return {
      revision: this.store.revisionStamp(),
      range: { from, to, period: query.period, dateBasis: query.dateBasis, trafficScope: query.trafficScope, accountGroup: query.accountGroup },
      coverage,
      kpis: {
        estimatedCommissionMicro: anyCovered ? estimatedComm : null,
        completedCommissionMicro: anyCovered ? completedComm : null,
        pendingCommissionMicro: anyCovered ? pendingComm : null,
        cancelledCommissionMicro: anyCovered ? cancelledComm : null,
        baseCommissionMicro: anyCovered ? baseComm : null,
        xtraCommissionMicro: anyCovered ? xtraComm : null,
        ordersCount: anyCovered ? totalOrders : null,
        completedOrdersCount: anyCovered ? completedOrders : null,
        pendingOrdersCount: anyCovered ? pendingOrders : null,
        cancelledOrdersCount: anyCovered ? cancelledOrders : null,
        gmvMicro: anyCovered ? gmvMicro : null,
        clicksCount: anyCovered ? totalClicks : null,
        clicksPartial: anyClicksPartial,
        orderRatePercent,
        v2SentClips: query.accountGroup === 'external' || sentByChannel === null || v2CoveredCount === 0 ? null : v2CoveredSentClips,
        v2CommissionMicro: query.accountGroup === 'external' || v2CoveredCount === 0 ? null : v2CommissionMicro,
        bahtPerSentClip: v2OnlyEfficiency,
      },
      daily,
      accounts: accountRows,
    };
  }

  private buildOrdersFilterSql(query: OrdersQuery, accountIds: string[], from: string, to: string): {
    whereSql: string;
    params: unknown[];
  } {
    const dateCol = query.dateBasis === 'complete_time' ? 'c.complete_local_date' : 'c.purchase_local_date';
    const clauses: string[] = [
      `c.affiliate_account_id IN (${accountIds.map(() => '?').join(',')})`,
      `${dateCol} >= ?`,
      `${dateCol} <= ?`,
    ];
    const params: unknown[] = [...accountIds, from, to];

    if (query.trafficScope === 'shopee_video') {
      clauses.push(`c.traffic_scope = 'shopee_video'`);
    }
    if (query.status === 'completed') {
      clauses.push(`(UPPER(COALESCE(c.checkout_status, '')) IN ('COMPLETED', 'VALIDATED', 'PAID') OR c.conversion_status = 2)`);
    } else if (query.status === 'cancelled') {
      clauses.push(`(UPPER(COALESCE(c.checkout_status, '')) IN ('CANCEL', 'CANCELLED', 'INVALID', 'FRAUD') OR c.conversion_status = 3)`);
    } else if (query.status === 'pending') {
      clauses.push(`(UPPER(COALESCE(c.checkout_status, '')) NOT IN ('COMPLETED', 'VALIDATED', 'PAID', 'CANCEL', 'CANCELLED', 'INVALID', 'FRAUD') AND COALESCE(c.conversion_status, 0) NOT IN (2, 3))`);
    }

    if (query.attributionType === 'direct') {
      clauses.push(`(c.attribution_type = 1 OR EXISTS (SELECT 1 FROM affiliate_order_items i WHERE i.affiliate_account_id = c.affiliate_account_id AND i.checkout_id = c.checkout_id AND i.attribution_type = 1))`);
    } else if (query.attributionType === 'indirect') {
      clauses.push(`(c.attribution_type = 2 OR EXISTS (SELECT 1 FROM affiliate_order_items i WHERE i.affiliate_account_id = c.affiliate_account_id AND i.checkout_id = c.checkout_id AND i.attribution_type = 2))`);
    }

    if (query.shopId) {
      clauses.push(`EXISTS (SELECT 1 FROM affiliate_order_items i WHERE i.affiliate_account_id = c.affiliate_account_id AND i.checkout_id = c.checkout_id AND i.shop_id = ?)`);
      params.push(query.shopId);
    }

    if (query.search && query.search.trim()) {
      const like = `%${query.search.trim()}%`;
      clauses.push(`(
        c.checkout_id LIKE ?
        OR EXISTS (SELECT 1 FROM affiliate_orders o WHERE o.affiliate_account_id = c.affiliate_account_id AND o.checkout_id = c.checkout_id AND o.order_sn LIKE ?)
        OR EXISTS (SELECT 1 FROM affiliate_order_items i WHERE i.affiliate_account_id = c.affiliate_account_id AND i.checkout_id = c.checkout_id AND (i.item_name LIKE ? OR i.shop_name LIKE ? OR i.shop_id LIKE ? OR i.item_id LIKE ?))
      )`);
      params.push(like, like, like, like, like, like);
    }

    return { whereSql: clauses.join(' AND '), params };
  }

  private hydrateCheckouts(
    rawCheckouts: Array<Record<string, unknown>>,
    accountMap: Map<string, AffiliateAccount>,
    accountChannelMap: Map<string, string[]>,
    includeClipMatches = true,
  ): CheckoutOrderRow[] {
    if (!rawCheckouts.length) return [];
    const clipMatches = includeClipMatches ? this.readV2ClipMatches() : null;

    const rows: CheckoutOrderRow[] = [];
    const orderStmt = this.store.db.prepare(`
      SELECT * FROM affiliate_orders
      WHERE affiliate_account_id = ? AND checkout_id = ?
      ORDER BY order_id ASC
    `);
    const itemStmt = this.store.db.prepare(`
      SELECT * FROM affiliate_order_items
      WHERE affiliate_account_id = ? AND order_id = ?
      ORDER BY item_id ASC, model_id ASC
    `);

    for (const c of rawCheckouts) {
      const accountId = String(c.affiliate_account_id);
      const checkoutId = String(c.checkout_id);
      const acc = accountMap.get(accountId);
      const linkedChannels = accountChannelMap.get(accountId) ?? [];

      const rawOrders = orderStmt.all(accountId, checkoutId) as Array<Record<string, unknown>>;
      const orders: OrderLevelRow[] = rawOrders.map(o => {
        const orderId = String(o.order_id);
        const rawItems = itemStmt.all(accountId, orderId) as Array<Record<string, unknown>>;
        const items: OrderItemRow[] = rawItems.map(it => {
          const shopId = String(it.shop_id);
          const itemId = String(it.item_id);
          let matchedV2Clip: OrderItemRow['matchedV2Clip'] = null;
          if (clipMatches) {
            for (const chId of linkedChannels) {
              const found = clipMatches.get(`${chId}|${shopId}|${itemId}`);
              if (found) {
                matchedV2Clip = { ...found, proofLabel: 'ตรงช่อง + สินค้า' };
                break;
              }
            }
          }
          return {
            shopId,
            shopName: (it.shop_name as string | null) ?? null,
            itemId,
            itemName: (it.item_name as string | null) ?? null,
            modelId: String(it.model_id),
            imgCode: (it.img_code as string | null) ?? null,
            qty: Number(it.qty ?? 1),
            itemPriceMicro: (it.item_price_micro as number | null) ?? null,
            actualAmountMicro: (it.actual_amount_micro as number | null) ?? null,
            refundedAmountMicro: (it.refunded_amount_micro as number | null) ?? null,
            itemCommissionMicro: (it.item_commission_micro as number | null) ?? null,
            cappedBrandCommissionMicro: (it.capped_brand_commission_micro as number | null) ?? null,
            brandCommissionRate: (it.brand_commission_rate as number | null) ?? null,
            platformCommissionRate: (it.platform_commission_rate as number | null) ?? null,
            attributionType: (it.attribution_type as number | null) ?? null,
            globalCategoryLv1: (it.global_category_lv1 as string | null) ?? null,
            globalCategoryLv2: (it.global_category_lv2 as string | null) ?? null,
            globalCategoryLv3: (it.global_category_lv3 as string | null) ?? null,
            isFraud: Number(it.is_fraud ?? 0) === 1,
            matchedV2Clip,
          };
        });
        return {
          orderId,
          orderSn: (o.order_sn as string | null) ?? null,
          orderStatus: (o.order_status as string | null) ?? null,
          cancelReason: (o.cancel_reason as string | null) ?? null,
          completeTime: (o.complete_time as number | null) ?? null,
          completeLocalDate: (o.complete_local_date as string | null) ?? null,
          items,
        };
      });

      rows.push({
        affiliateAccountId: accountId,
        accountLabel: acc?.displayLabel ?? accountId,
        accountOrigin: acc?.accountOrigin ?? 'external',
        verifiedUsername: acc?.verifiedUsername ?? null,
        checkoutId,
        purchaseTime: (c.purchase_time as number | null) ?? null,
        purchaseLocalDate: (c.purchase_local_date as string | null) ?? null,
        checkoutCompleteTime: (c.checkout_complete_time as number | null) ?? null,
        completeLocalDate: (c.complete_local_date as string | null) ?? null,
        checkoutStatus: (c.checkout_status as string | null) ?? null,
        internalSource: (c.internal_source as string | null) ?? null,
        trafficScope: String(c.traffic_scope ?? 'other_affiliate'),
        attributionType: (c.attribution_type as number | null) ?? null,
        estimatedTotalCommissionMicro: (c.estimated_total_commission_micro as number | null) ?? null,
        affiliateNetCommissionMicro: (c.affiliate_net_commission_micro as number | null) ?? null,
        totalBrandCommissionMicro: (c.total_brand_commission_micro as number | null) ?? null,
        grossCommissionMicro: (c.gross_commission_micro as number | null) ?? null,
        isShopeeCapped: Number(c.is_shopee_capped ?? 0) === 1,
        estimatedValidationMonth: (c.estimated_validation_month as string | null) ?? null,
        orders,
      });
    }

    return rows;
  }

  getOrders(query: OrdersQuery): OrdersResponse {
    const { from, to } = resolveDashboardDateRange(query.period, query.from, query.to, this.now());
    const { scopedAccounts, accountChannelMap } = this.resolveAccounts(query);
    const coverage = this.computeCoverage(scopedAccounts, from, to, query.dateBasis);
    const accountIds = scopedAccounts.map(a => a.affiliateAccountId);
    const accountMap = new Map(scopedAccounts.map(a => [a.affiliateAccountId, a]));

    if (accountIds.length === 0) {
      return {
        revision: this.store.revisionStamp(),
        range: { from, to, period: query.period, dateBasis: query.dateBasis, trafficScope: query.trafficScope, accountGroup: query.accountGroup },
        coverage,
        total: 0,
        offset: query.offset,
        limit: query.limit,
        nextOffset: null,
        rows: [],
      };
    }

    const { whereSql, params } = this.buildOrdersFilterSql(query, accountIds, from, to);
    const totalRow = this.store.db.prepare(`SELECT COUNT(*) AS cnt FROM affiliate_checkouts c WHERE ${whereSql}`).get(...params) as { cnt: number };
    const total = totalRow.cnt;
    const rawCheckouts = this.store.db.prepare(`
      SELECT c.* FROM affiliate_checkouts c
      WHERE ${whereSql}
      ORDER BY COALESCE(c.purchase_time, 0) DESC, c.checkout_id DESC
      LIMIT ? OFFSET ?
    `).all(...params, query.limit, query.offset) as Array<Record<string, unknown>>;

    const rows = this.hydrateCheckouts(rawCheckouts, accountMap, accountChannelMap);
    const nextOffset = query.offset + rows.length < total ? query.offset + rows.length : null;

    return {
      revision: this.store.revisionStamp(),
      range: { from, to, period: query.period, dateBasis: query.dateBasis, trafficScope: query.trafficScope, accountGroup: query.accountGroup },
      coverage,
      total,
      offset: query.offset,
      limit: query.limit,
      nextOffset,
      rows,
    };
  }

  streamOrdersCsv(query: OrdersQuery): Readable {
    const { from, to } = resolveDashboardDateRange(query.period, query.from, query.to, this.now());
    const { scopedAccounts, accountChannelMap } = this.resolveAccounts(query);
    const accountIds = scopedAccounts.map(a => a.affiliateAccountId);
    const accountMap = new Map(scopedAccounts.map(a => [a.affiliateAccountId, a]));

    const header = [
      'checkout_id',
      'order_sn',
      'purchase_local_date',
      'complete_local_date',
      'account',
      'verified_username',
      'channel_group',
      'internal_source',
      'order_status',
      'shop_id',
      'shop_name',
      'item_id',
      'item_name',
      'qty',
      'actual_amount_thb',
      'base_comm_thb',
      'xtra_comm_thb',
      'checkout_net_comm_thb',
      'checkout_item_index',
    ];
    const csvLine = (cells: Array<string | number | boolean | null>) => cells.map(csvCell).join(',') + '\r\n';

    const db = this.store.db;
    const hydrate = (batch: Array<Record<string, unknown>>) => this.hydrateCheckouts(batch, accountMap, accountChannelMap, false);
    const filter = accountIds.length > 0 ? this.buildOrdersFilterSql(query, accountIds, from, to) : null;

    return Readable.from((function* () {
      yield '\uFEFF';
      yield csvLine(header);
      if (!filter) return;
      let offset = 0;
      const pageSize = 200;
      while (true) {
        const rawCheckouts = db.prepare(`
          SELECT c.* FROM affiliate_checkouts c
          WHERE ${filter.whereSql}
          ORDER BY COALESCE(c.purchase_time, 0) DESC, c.checkout_id DESC
          LIMIT ? OFFSET ?
        `).all(...filter.params, pageSize, offset) as Array<Record<string, unknown>>;
        if (!rawCheckouts.length) break;
        const hydrated = hydrate(rawCheckouts);
        for (const checkout of hydrated) {
          const checkoutNet = checkout.affiliateNetCommissionMicro ?? checkout.estimatedTotalCommissionMicro;
          let itemIndex = 0;
          if (!checkout.orders.length) {
            yield csvLine([
              checkout.checkoutId,
              null,
              checkout.purchaseLocalDate,
              checkout.completeLocalDate,
              checkout.accountLabel,
              checkout.verifiedUsername,
              checkout.accountOrigin,
              checkout.internalSource,
              checkout.checkoutStatus,
              null,
              null,
              null,
              null,
              0,
              null,
              null,
              formatThbCell(checkout.totalBrandCommissionMicro),
              formatThbCell(checkoutNet),
              1,
            ]);
            continue;
          }
          for (const order of checkout.orders) {
            if (!order.items.length) {
              itemIndex++;
              yield csvLine([
                checkout.checkoutId,
                order.orderSn,
                checkout.purchaseLocalDate,
                order.completeLocalDate ?? checkout.completeLocalDate,
                checkout.accountLabel,
                checkout.verifiedUsername,
                checkout.accountOrigin,
                checkout.internalSource,
                order.orderStatus ?? checkout.checkoutStatus,
                null,
                null,
                null,
                null,
                0,
                null,
                null,
                null,
                itemIndex === 1 ? formatThbCell(checkoutNet) : null,
                itemIndex,
              ]);
              continue;
            }
            for (const item of order.items) {
              itemIndex++;
              yield csvLine([
                checkout.checkoutId,
                order.orderSn,
                checkout.purchaseLocalDate,
                order.completeLocalDate ?? checkout.completeLocalDate,
                checkout.accountLabel,
                checkout.verifiedUsername,
                checkout.accountOrigin,
                checkout.internalSource,
                order.orderStatus ?? checkout.checkoutStatus,
                item.shopId,
                item.shopName,
                item.itemId,
                item.itemName,
                item.qty,
                formatThbCell(item.actualAmountMicro),
                formatThbCell(item.itemCommissionMicro),
                formatThbCell(item.cappedBrandCommissionMicro),
                // Emit checkout-level net commission only on row 1 of each checkout so Excel SUM never double-counts.
                itemIndex === 1 ? formatThbCell(checkoutNet) : null,
                itemIndex,
              ]);
            }
          }
        }
        offset += rawCheckouts.length;
        if (rawCheckouts.length < pageSize) break;
      }
    })());
  }

  getProducts(query: ProductsQuery): ProductsResponse {
    const { from, to } = resolveDashboardDateRange(query.period, query.from, query.to, this.now());
    const { scopedAccounts } = this.resolveAccounts(query);
    const coverage = this.computeCoverage(scopedAccounts, from, to, query.dateBasis);
    const accountIds = scopedAccounts.map(a => a.affiliateAccountId);
    const dateCol = query.dateBasis === 'complete_time' ? 'c.complete_local_date' : 'c.purchase_local_date';

    if (accountIds.length === 0) {
      return {
        revision: this.store.revisionStamp(),
        range: { from, to, period: query.period, dateBasis: query.dateBasis, trafficScope: query.trafficScope, accountGroup: query.accountGroup },
        coverage,
        view: query.view,
        total: 0,
        offset: query.offset,
        limit: query.limit,
        nextOffset: null,
        scoreNote: SCORE_NOTE,
        classificationSummary: { directHitCommissionMicro: 0, sameShopSpilloverCommissionMicro: 0, crossShopHaloCommissionMicro: 0 },
        products: [],
        stores: [],
      };
    }

    const trafficClause = query.trafficScope === 'shopee_video' ? `AND c.traffic_scope = 'shopee_video'` : '';
    const acctPlaceholders = accountIds.map(() => '?').join(',');
    const itemRows = this.store.db.prepare(`
      SELECT
        i.shop_id,
        MAX(i.shop_name) AS shop_name,
        i.item_id,
        MAX(i.item_name) AS item_name,
        MAX(i.img_code) AS img_code,
        COUNT(DISTINCT i.affiliate_account_id || ':' || i.order_id) AS orders_count,
        SUM(i.qty) AS qty,
        SUM(COALESCE(i.actual_amount_micro, 0)) AS gmv_micro,
        SUM(COALESCE(i.item_commission_micro, 0)) AS base_comm_micro,
        SUM(COALESCE(i.capped_brand_commission_micro, 0)) AS xtra_comm_micro
      FROM affiliate_order_items i
      JOIN affiliate_checkouts c
        ON c.affiliate_account_id = i.affiliate_account_id AND c.checkout_id = i.checkout_id
      LEFT JOIN affiliate_orders o
        ON o.affiliate_account_id = i.affiliate_account_id AND o.order_id = i.order_id
      WHERE i.affiliate_account_id IN (${acctPlaceholders})
        AND ${dateCol} >= ? AND ${dateCol} <= ?
        ${trafficClause}
        AND UPPER(COALESCE(o.order_status, c.checkout_status, '')) NOT IN ('CANCEL', 'CANCELLED', 'INVALID', 'FRAUD')
        AND COALESCE(c.conversion_status, 0) <> 3
      GROUP BY i.shop_id, i.item_id
    `).all(...accountIds, from, to) as Array<{
      shop_id: string;
      shop_name: string | null;
      item_id: string;
      item_name: string | null;
      img_code: string | null;
      orders_count: number;
      qty: number;
      gmv_micro: number;
      base_comm_micro: number;
      xtra_comm_micro: number;
    }>;

    // Distinct order count per shop so multi-item orders from the same shop are never double-counted.
    const storeOrderRows = this.store.db.prepare(`
      SELECT
        i.shop_id,
        COUNT(DISTINCT i.affiliate_account_id || ':' || i.order_id) AS orders_count
      FROM affiliate_order_items i
      JOIN affiliate_checkouts c
        ON c.affiliate_account_id = i.affiliate_account_id AND c.checkout_id = i.checkout_id
      LEFT JOIN affiliate_orders o
        ON o.affiliate_account_id = i.affiliate_account_id AND o.order_id = i.order_id
      WHERE i.affiliate_account_id IN (${acctPlaceholders})
        AND ${dateCol} >= ? AND ${dateCol} <= ?
        ${trafficClause}
        AND UPPER(COALESCE(o.order_status, c.checkout_status, '')) NOT IN ('CANCEL', 'CANCELLED', 'INVALID', 'FRAUD')
        AND COALESCE(c.conversion_status, 0) <> 3
      GROUP BY i.shop_id
    `).all(...accountIds, from, to) as Array<{ shop_id: string; orders_count: number }>;
    const storeOrderCounts = new Map(storeOrderRows.map(r => [r.shop_id, r.orders_count]));

    // Cross-DB enrichment: V2 actually submitted/published products & sent counts from content.sqlite
    const v2PostedProducts = new Set<string>();
    const v2PostedShops = new Set<string>();
    const v2ProductSentCounts = new Map<string, number>();
    const v2ShopSentCounts = new Map<string, number>();

    if (this.contentStore) {
      try {
        const receipts = this.contentStore.db.prepare(`
          SELECT package_id, kind, json FROM publication_receipts WHERE kind IN ('submitted', 'published')
        `).all() as Array<{ package_id: string; kind: string; json: string }>;
        const seenSent = new Set<string>();
        for (const r of receipts) {
          let p: { shopId?: unknown; itemId?: unknown };
          try { p = JSON.parse(r.json); } catch { continue; }
          const shopId = p.shopId !== undefined ? String(p.shopId) : null;
          const itemId = p.itemId !== undefined ? String(p.itemId) : null;
          if (!shopId || !itemId) continue;
          const key = `${shopId}:${itemId}`;
          v2PostedProducts.add(key);
          v2PostedShops.add(shopId);
          if (r.kind === 'submitted' && !seenSent.has(r.package_id)) {
            seenSent.add(r.package_id);
            v2ProductSentCounts.set(key, (v2ProductSentCounts.get(key) ?? 0) + 1);
            v2ShopSentCounts.set(shopId, (v2ShopSentCounts.get(shopId) ?? 0) + 1);
          }
        }
      } catch { /* content DB optional */ }
    }

    // Cross-DB enrichment: tracked stores & Sniper Scores from runtime.sqlite
    const trackedStores = new Map<string, { storeKey: string; name: string }>();
    const scoreByProduct = new Map<string, { score: number | null; scoreKind: 'measured' | 'policy' | 'unknown'; scoreVersion: string | null }>();

    if (this.collectorDb) {
      try {
        const stores = this.collectorDb.prepare(`
          SELECT store_key, name, shop_id FROM stores WHERE shop_id IS NOT NULL
        `).all() as Array<{ store_key: string; name: string; shop_id: string }>;
        for (const s of stores) {
          trackedStores.set(String(s.shop_id), { storeKey: s.store_key, name: s.name });
        }

        const uniquePairs = [...new Set(itemRows.map(r => `${r.shop_id}:${r.item_id}`))];
        const scoreStmt = this.collectorDb.prepare(`
          SELECT o.observation_id, p.score, p.quality_json, v.version
          FROM observations o
          LEFT JOIN score_projections p ON p.projection_id = (
            SELECT sp.projection_id FROM score_projections sp
            WHERE sp.observation_id = o.observation_id
            ORDER BY sp.scored_at DESC, sp.projection_id DESC
            LIMIT 1
          )
          LEFT JOIN score_versions v ON v.score_version_id = p.score_version_id
          WHERE o.shop_id = ? AND o.item_id = ?
          ORDER BY o.observed_at DESC, o.observation_id DESC
          LIMIT 1
        `);
        for (const pair of uniquePairs) {
          const [shopId, itemId] = pair.split(':');
          const sRow = scoreStmt.get(shopId!, itemId!) as {
            score: number | null;
            quality_json: string | null;
            version: string | null;
          } | undefined;
          if (!sRow) continue;
          let quality: { policy?: unknown } = {};
          try { quality = JSON.parse(sRow.quality_json ?? '{}'); } catch { quality = {}; }
          const scoreKind: 'measured' | 'policy' | 'unknown' =
            quality.policy === 'never-used' ? 'policy' : sRow.score === null ? 'unknown' : 'measured';
          scoreByProduct.set(pair, {
            score: sRow.score,
            scoreKind,
            scoreVersion: sRow.version,
          });
        }
      } catch { /* collector DB optional */ }
    }

    let directHitCommissionMicro = 0;
    let sameShopSpilloverCommissionMicro = 0;
    let crossShopHaloCommissionMicro = 0;

    const allProducts: ProductRoiRow[] = itemRows.map(r => {
      const key = `${r.shop_id}:${r.item_id}`;
      const totalItemComm = r.base_comm_micro + r.xtra_comm_micro;
      let classification: HaloClassification;
      if (v2PostedProducts.has(key)) {
        classification = 'direct_hit';
        directHitCommissionMicro += totalItemComm;
      } else if (trackedStores.has(r.shop_id) || v2PostedShops.has(r.shop_id)) {
        classification = 'same_shop_spillover';
        sameShopSpilloverCommissionMicro += totalItemComm;
      } else {
        classification = 'cross_shop_halo';
        crossShopHaloCommissionMicro += totalItemComm;
      }

      const scoreInfo = scoreByProduct.get(key);
      return {
        shopId: r.shop_id,
        shopName: r.shop_name ?? trackedStores.get(r.shop_id)?.name ?? null,
        itemId: r.item_id,
        itemName: r.item_name,
        imgCode: r.img_code,
        ordersCount: r.orders_count,
        qty: r.qty,
        gmvMicro: r.gmv_micro,
        baseCommissionMicro: r.base_comm_micro,
        xtraCommissionMicro: r.xtra_comm_micro,
        totalItemCommissionMicro: totalItemComm,
        classification,
        v2SentClips: v2ProductSentCounts.get(key) ?? 0,
        sniperScore: scoreInfo?.score ?? null,
        scoreKind: scoreInfo?.scoreKind ?? 'unknown',
        scoreVersion: scoreInfo?.scoreVersion ?? null,
        trackedStoreKey: trackedStores.get(r.shop_id)?.storeKey ?? null,
      };
    }).sort((a, b) => b.totalItemCommissionMicro - a.totalItemCommissionMicro || b.gmvMicro - a.gmvMicro || a.itemId.localeCompare(b.itemId));

    const storeMap = new Map<string, StoreRoiRow>();
    for (const p of allProducts) {
      const existing = storeMap.get(p.shopId) ?? {
        shopId: p.shopId,
        shopName: p.shopName,
        trackedStoreKey: p.trackedStoreKey,
        trackedInV2: trackedStores.has(p.shopId) || v2PostedShops.has(p.shopId),
        distinctItems: 0,
        ordersCount: storeOrderCounts.get(p.shopId) ?? 0,
        qty: 0,
        gmvMicro: 0,
        baseCommissionMicro: 0,
        xtraCommissionMicro: 0,
        totalItemCommissionMicro: 0,
        v2SentClips: v2ShopSentCounts.get(p.shopId) ?? 0,
      };
      existing.distinctItems++;
      existing.qty += p.qty;
      existing.gmvMicro += p.gmvMicro;
      existing.baseCommissionMicro += p.baseCommissionMicro;
      existing.xtraCommissionMicro += p.xtraCommissionMicro;
      existing.totalItemCommissionMicro += p.totalItemCommissionMicro;
      if (!existing.shopName && p.shopName) existing.shopName = p.shopName;
      storeMap.set(p.shopId, existing);
    }

    const allStores = [...storeMap.values()].sort(
      (a, b) => b.totalItemCommissionMicro - a.totalItemCommissionMicro || b.gmvMicro - a.gmvMicro || a.shopId.localeCompare(b.shopId),
    );

    const activeTotal = query.view === 'stores' ? allStores.length : allProducts.length;
    const pagedProducts = query.view === 'products' ? allProducts.slice(query.offset, query.offset + query.limit) : allProducts.slice(0, 20);
    const pagedStores = query.view === 'stores' ? allStores.slice(query.offset, query.offset + query.limit) : allStores.slice(0, 20);
    const nextOffset = query.offset + query.limit < activeTotal ? query.offset + query.limit : null;

    return {
      revision: this.store.revisionStamp(),
      range: { from, to, period: query.period, dateBasis: query.dateBasis, trafficScope: query.trafficScope, accountGroup: query.accountGroup },
      coverage,
      view: query.view,
      total: activeTotal,
      offset: query.offset,
      limit: query.limit,
      nextOffset,
      scoreNote: SCORE_NOTE,
      classificationSummary: {
        directHitCommissionMicro,
        sameShopSpilloverCommissionMicro,
        crossShopHaloCommissionMicro,
      },
      products: pagedProducts,
      stores: pagedStores,
    };
  }

  getValidations(query: ValidationsQuery): ValidationResponse {
    const { from, to } = resolveDashboardDateRange(query.period, query.from, query.to, this.now());
    const { scopedAccounts } = this.resolveAccounts(query);
    const coverage = this.computeCoverage(scopedAccounts, from, to, query.dateBasis);
    const accountIds = scopedAccounts.map(a => a.affiliateAccountId);
    const accountMap = new Map(scopedAccounts.map(a => [a.affiliateAccountId, a]));

    if (accountIds.length === 0) {
      return {
        revision: this.store.revisionStamp(),
        range: { from, to, period: query.period, dateBasis: query.dateBasis, trafficScope: query.trafficScope, accountGroup: query.accountGroup },
        coverage,
        disclosure: VALIDATION_DISCLOSURE,
        months: [],
        byAccount: [],
        total: 0,
        offset: query.offset,
        limit: query.limit,
        nextOffset: null,
        rows: [],
      };
    }

    const { startSec } = bangkokDayRangeUnixSec(from);
    const { endSec } = bangkokDayRangeUnixSec(to);
    const rawTimeExpr = query.dateBasis === 'complete_time'
      ? 'COALESCE(v.checkout_complete_time, v.purchase_time)'
      : 'COALESCE(v.purchase_time, v.checkout_complete_time)';
    const timeExpr = `(CASE WHEN ${rawTimeExpr} > 1000000000000 THEN ${rawTimeExpr} / 1000 ELSE ${rawTimeExpr} END)`;
    const clauses: string[] = [
      `v.affiliate_account_id IN (${accountIds.map(() => '?').join(',')})`,
      `(${timeExpr} IS NULL OR (${timeExpr} >= ? AND ${timeExpr} <= ?))`,
    ];
    const params: unknown[] = [...accountIds, startSec, endSec];
    if (query.trafficScope === 'shopee_video') {
      clauses.push(`v.traffic_scope = 'shopee_video'`);
    }
    if (query.month) {
      clauses.push(`COALESCE(v.estimated_validation_month, 'ไม่ระบุรอบ') = ?`);
      params.push(query.month);
    }

    const allRows = this.store.db.prepare(`
      SELECT v.* FROM affiliate_validations v
      WHERE ${clauses.join(' AND ')}
      ORDER BY COALESCE(v.estimated_validation_month, '') DESC, COALESCE(v.checkout_complete_time, v.purchase_time, 0) DESC, v.checkout_id DESC
    `).all(...params) as Array<{
      affiliate_account_id: string;
      checkout_id: string;
      purchase_time: number | null;
      checkout_complete_time: number | null;
      checkout_status: string | null;
      conversion_status: number | null;
      internal_source: string | null;
      traffic_scope: string;
      estimated_validation_month: string | null;
      validation_cycle: string | null;
      estimated_total_commission_micro: number | null;
      affiliate_net_commission_micro: number | null;
      total_brand_commission_micro: number | null;
      order_count: number;
      order_sn_sample: string | null;
    }>;

    const monthMap = new Map<string, ValidationMonthSummary>();
    const accMap = new Map<string, ValidationAccountSummary>();

    for (const r of allRows) {
      const monthKey = r.estimated_validation_month ?? 'ไม่ระบุรอบ';
      const statusCat = normalizeStatusCategory(r.checkout_status, r.conversion_status);
      const est = r.estimated_total_commission_micro ?? 0;
      const net = r.affiliate_net_commission_micro ?? est;
      const brand = r.total_brand_commission_micro ?? 0;

      const m = monthMap.get(monthKey) ?? {
        estimatedValidationMonth: monthKey,
        checkoutsCount: 0,
        validatedCount: 0,
        pendingCount: 0,
        cancelledCount: 0,
        estimatedTotalCommissionMicro: 0,
        affiliateNetCommissionMicro: 0,
        totalBrandCommissionMicro: 0,
      };
      m.checkoutsCount++;
      if (statusCat === 'completed') m.validatedCount++;
      else if (statusCat === 'cancelled') m.cancelledCount++;
      else m.pendingCount++;
      if (statusCat !== 'cancelled') {
        m.estimatedTotalCommissionMicro += est;
        m.affiliateNetCommissionMicro += net;
        m.totalBrandCommissionMicro += brand;
      }
      monthMap.set(monthKey, m);

      const acc = accountMap.get(r.affiliate_account_id);
      const a = accMap.get(r.affiliate_account_id) ?? {
        affiliateAccountId: r.affiliate_account_id,
        displayLabel: acc?.displayLabel ?? r.affiliate_account_id,
        accountOrigin: acc?.accountOrigin ?? 'external',
        verifiedUsername: acc?.verifiedUsername ?? null,
        checkoutsCount: 0,
        estimatedTotalCommissionMicro: 0,
        affiliateNetCommissionMicro: 0,
        totalBrandCommissionMicro: 0,
      };
      a.checkoutsCount++;
      if (statusCat !== 'cancelled') {
        a.estimatedTotalCommissionMicro += est;
        a.affiliateNetCommissionMicro += net;
        a.totalBrandCommissionMicro += brand;
      }
      accMap.set(r.affiliate_account_id, a);
    }

    const total = allRows.length;
    const paged: ValidationDetailRow[] = allRows.slice(query.offset, query.offset + query.limit).map(r => {
      const acc = accountMap.get(r.affiliate_account_id);
      return {
        affiliateAccountId: r.affiliate_account_id,
        displayLabel: acc?.displayLabel ?? r.affiliate_account_id,
        accountOrigin: acc?.accountOrigin ?? 'external',
        checkoutId: r.checkout_id,
        purchaseTime: r.purchase_time,
        checkoutCompleteTime: r.checkout_complete_time,
        checkoutStatus: r.checkout_status,
        internalSource: r.internal_source,
        trafficScope: r.traffic_scope,
        estimatedValidationMonth: r.estimated_validation_month,
        validationCycle: r.validation_cycle,
        estimatedTotalCommissionMicro: r.estimated_total_commission_micro,
        affiliateNetCommissionMicro: r.affiliate_net_commission_micro,
        totalBrandCommissionMicro: r.total_brand_commission_micro,
        orderCount: r.order_count,
        orderSnSample: r.order_sn_sample,
      };
    });

    return {
      revision: this.store.revisionStamp(),
      range: { from, to, period: query.period, dateBasis: query.dateBasis, trafficScope: query.trafficScope, accountGroup: query.accountGroup },
      coverage,
      disclosure: VALIDATION_DISCLOSURE,
      months: [...monthMap.values()].sort((a, b) => b.estimatedValidationMonth.localeCompare(a.estimatedValidationMonth)),
      byAccount: [...accMap.values()].sort((a, b) => b.affiliateNetCommissionMicro - a.affiliateNetCommissionMicro),
      total,
      offset: query.offset,
      limit: query.limit,
      nextOffset: query.offset + paged.length < total ? query.offset + paged.length : null,
      rows: paged,
    };
  }

  getConnections(): ConnectionsResponse {
    const { from, to } = resolveDashboardDateRange('7d', undefined, undefined, this.now());
    const { scopedAccounts, accountChannelMap } = this.resolveAccounts({ accountGroup: 'all' });
    const coverage = this.computeCoverage(scopedAccounts, from, to, 'purchase_time');

    const accounts: ConnectionAccountItem[] = scopedAccounts.map(acc => {
      const linked = accountChannelMap.get(acc.affiliateAccountId) ?? [];
      const primaryChannelId = linked[0] ?? (acc.accountOrigin === 'v2' && acc.affiliateAccountId.startsWith('v2:') ? acc.affiliateAccountId.slice(3) : null);
      const info = primaryChannelId ? this.channelInfo(primaryChannelId) : { state: null, publishingAccountId: null, deviceId: null };
      return {
        ...acc,
        channelId: primaryChannelId,
        channelState: info.state,
        channelPublishingAccountId: info.publishingAccountId,
        deviceId: info.deviceId,
        recentRuns: this.store.recentRunsForAccount(acc.affiliateAccountId, 5),
      };
    });

    return {
      revision: this.store.revisionStamp(),
      coverage,
      syncSettings: this.store.settings(),
      activeSync: this.activeSync?.() ?? null,
      backupDisclosure: BACKUP_DISCLOSURE,
      accounts,
    };
  }
}
