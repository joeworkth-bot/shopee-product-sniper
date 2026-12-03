import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SqliteDatabase } from '../storage/database.js';
import { qualifiedObservationSql } from '../storage/repositories.js';
import { ContentStore } from '../content/database.js';
import { AndroidQueue } from '../android/queue.js';
import type { QueueItem } from '../android/contracts.js';
import { AnalyticsError } from './service.js';
import { nextDay } from './overview.js';
import { csvCell } from './exports.js';
import type {
  LiteAnalyticsReport,
  LiteChannelOption,
  LiteChannelRow,
  LiteChannelStatus,
  LiteDailyPoint,
  LiteQuery,
  LiteSuccessMetric,
} from './lite-types.js';

export const MAX_LITE_CUSTOM_DAYS = 90;
// Cannot match the public channelId regex /^[a-zA-Z0-9_.-]+$/ so filtered queries never collide with null-channel rows.
const UNKNOWN_CHANNEL_KEY = '~unknown';

const CHANNEL_STATES = new Set(['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED']);
const STATUS_ORDER: Record<LiteChannelStatus, number> = {
  active: 0,
  paused: 1,
  disabled: 2,
  draft: 3,
  archived: 4,
};

function bangkokDay(at: Date): string {
  return new Date(at.getTime() + 7 * 3600000).toISOString().slice(0, 10);
}

function validCalendarDate(value: string | undefined): value is string {
  return !!value
    && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value + 'T00:00:00Z'))
    && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value
    && value >= '1900-01-01'
    && value < '9999-01-01';
}

function padUtc(iso: string, deltaMs: number): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(Math.max(0, ms + deltaMs)).toISOString() : iso;
}

interface ResolvedRange {
  period: LiteQuery['period'];
  from: string;
  to: string;
  trendFrom: string;
  trendTo: string;
  today: string;
  asOf: string;
  start: string;
  trendStart: string;
  end: string;
  startSeek: string;
  trendStartSeek: string;
  endSeek: string;
  channelId: string | null;
}

function resolveRange(query: LiteQuery, now: Date): ResolvedRange {
  const today = bangkokDay(now);
  let from = today;
  let to = today;
  let trendFrom = nextDay(today, -6);
  let trendTo = today;

  if (query.period === 'custom') {
    if (!validCalendarDate(query.from) || !validCalendarDate(query.to) || query.from > query.to || query.to > today) {
      throw new AnalyticsError(400, 'invalid-report-period');
    }
    const span = Math.round((Date.parse(query.to + 'T00:00:00Z') - Date.parse(query.from + 'T00:00:00Z')) / 86400000) + 1;
    if (span > MAX_LITE_CUSTOM_DAYS) {
      throw new AnalyticsError(400, 'report-range-too-large');
    }
    from = query.from;
    to = query.to;
    trendFrom = from;
    trendTo = to;
  } else {
    if (query.from !== undefined || query.to !== undefined) {
      throw new AnalyticsError(400, 'unexpected-report-dates');
    }
    if (query.period === 'today') {
      from = today;
      to = today;
      trendFrom = nextDay(today, -6);
      trendTo = today;
    } else if (query.period === 'yesterday') {
      from = nextDay(today, -1);
      to = from;
      trendFrom = nextDay(today, -7);
      trendTo = from;
    } else if (query.period === '7d') {
      from = nextDay(today, -6);
      to = today;
      trendFrom = from;
      trendTo = to;
    } else {
      from = nextDay(today, -29);
      to = today;
      trendFrom = from;
      trendTo = to;
    }
  }

  const asOf = now.toISOString();
  const start = from + 'T00:00:00+07:00';
  const trendStart = trendFrom + 'T00:00:00+07:00';
  const end = nextDay(to) + 'T00:00:00+07:00';
  const effectiveEndMs = Math.min(Date.parse(end), now.getTime());

  return {
    period: query.period,
    from,
    to,
    trendFrom,
    trendTo,
    today,
    asOf,
    start,
    trendStart,
    end,
    startSeek: padUtc(start, -86400000),
    trendStartSeek: padUtc(trendStart, -86400000),
    endSeek: Number.isFinite(effectiveEndMs) ? new Date(effectiveEndMs + 86400000).toISOString() : padUtc(end, 86400000),
    channelId: query.channelId ?? null,
  };
}

function tableExists(db: SqliteDatabase, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function indexExists(db: SqliteDatabase, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name));
}

function readDiskSpace(content: SqliteDatabase | undefined): { freeBytes: number | null; totalBytes: number | null } {
  if (!content || !content.name || content.name === ':memory:') {
    return { freeBytes: null, totalBytes: null };
  }
  try {
    const stat = statfsSync(dirname(content.name));
    const free = stat.bavail * stat.bsize;
    const total = stat.blocks * stat.bsize;
    return {
      freeBytes: Number.isSafeInteger(free) && free >= 0 ? free : null,
      totalBytes: Number.isSafeInteger(total) && total > 0 ? total : null,
    };
  } catch {
    return { freeBytes: null, totalBytes: null };
  }
}

function listCalendarDays(from: string, to: string): string[] {
  const days: string[] = [];
  for (let cursor = from, guard = 0; cursor <= to && guard < MAX_LITE_CUSTOM_DAYS + 2; cursor = nextDay(cursor, 1), guard++) {
    days.push(cursor);
  }
  return days;
}

function parseDailyTarget(collector: SqliteDatabase): number | null {
  try {
    const row = collector.prepare("SELECT value_json FROM settings WHERE setting_key='api:daily-target'").get() as { value_json: string } | undefined;
    if (!row) return 20;
    const parsed = JSON.parse(row.value_json) as { count?: unknown };
    return typeof parsed.count === 'number' && Number.isInteger(parsed.count) && parsed.count >= 1 && parsed.count <= 1000
      ? parsed.count
      : null;
  } catch {
    return null;
  }
}

function toSuccessMetric(row: { succeeded: number; failed: number; pending: number } | undefined): LiteSuccessMetric {
  const succeeded = row?.succeeded ?? 0;
  const failed = row?.failed ?? 0;
  const pending = row?.pending ?? 0;
  const terminal = succeeded + failed;
  return {
    succeeded,
    failed,
    pending,
    ratePercent: terminal > 0 ? Number(((succeeded / terminal) * 100).toFixed(1)) : null,
  };
}

/**
 * Ultra-lightweight, strictly read-only summary for everyday users.
 * Uses only range-bounded indexed SQLite queries and a single statfs syscall.
 */
export function readLiteAnalytics(
  collector: SqliteDatabase,
  content: SqliteDatabase | undefined,
  query: LiteQuery,
  now: () => Date = () => new Date(),
): LiteAnalyticsReport {
  const range = resolveRange(query, now());
  const report: LiteAnalyticsReport = {
    range: {
      period: range.period,
      from: range.from,
      to: range.to,
      trendFrom: range.trendFrom,
      trendTo: range.trendTo,
      today: range.today,
      asOf: range.asOf,
      channelId: range.channelId,
      channelName: null,
    },
    availability: {
      collector: false,
      content: false,
    },
    kpis: {
      uploaded: null,
      produced: null,
      scannedProducts: null,
      scannedStores: null,
      productionSuccess: null,
      uploadSuccess: null,
      todayUploaded: null,
      todayReserved: null,
      todayCap: null,
      todayReady: null,
      dailyProductTarget: null,
    },
    daily: [],
    channels: [],
    channelOptions: [],
    health: {
      publishingEnabled: null,
      readyNow: null,
      inProgressNow: null,
      attentionNow: null,
      activeChannels: null,
      pausedChannels: null,
      pausedDevices: null,
      diskFreeBytes: null,
      diskTotalBytes: null,
    },
  };

  // 1. Collector DB: scan counts (skip when filtering by a single channel, since scans are store-wide) + daily target.
  try {
    collector.transaction(() => {
      report.kpis.dailyProductTarget = parseDailyTarget(collector);
      if (range.channelId === null) {
        const obsIdx = collector.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='observations_observed_at_idx'").get()
          ? 'INDEXED BY observations_observed_at_idx'
          : '';
        const scanned = collector.prepare(`
          SELECT COUNT(DISTINCT o.shop_id || ':' || o.item_id) AS products,
                 COUNT(DISTINCT o.shop_id) AS stores
          FROM observations o ${obsIdx}
          JOIN rounds r ON r.round_id = o.round_id
          WHERE o.observed_at >= @startSeek AND o.observed_at < @endSeek
            AND julianday(o.observed_at) >= julianday(@start)
            AND julianday(o.observed_at) < julianday(@end)
            AND julianday(o.observed_at) <= julianday(@asOf)
            AND ${qualifiedObservationSql}
        `).get({
          startSeek: range.startSeek,
          endSeek: range.endSeek,
          start: range.start,
          end: range.end,
          asOf: range.asOf,
        }) as { products: number; stores: number };
        report.kpis.scannedProducts = scanned.products ?? 0;
        report.kpis.scannedStores = scanned.stores ?? 0;
      }
      report.availability.collector = true;
    })();
  } catch {
    report.availability.collector = false;
    report.kpis.scannedProducts = null;
    report.kpis.scannedStores = null;
  }

  if (!content) {
    return report;
  }

  const disk = readDiskSpace(content);
  report.health.diskFreeBytes = disk.freeBytes;
  report.health.diskTotalBytes = disk.totalBytes;

  const channelEnabled = range.channelId === null ? 0 : 1;
  const sqlArgs = {
    startSeek: range.startSeek,
    trendStartSeek: range.trendStartSeek,
    endSeek: range.endSeek,
    start: range.start,
    trendStart: range.trendStart,
    end: range.end,
    asOf: range.asOf,
    channelEnabled,
    channelId: range.channelId,
  };

  try {
    content.transaction(() => {
      report.availability.content = true;

      const uploadedByDay = new Map<string, number>();
      const producedByDay = new Map<string, number>();
      const uploadedByChannel = new Map<string, number>();
      const producedByChannel = new Map<string, number>();
      let uploadedAvailable = false;
      let producedAvailable = false;

      // 2. Uploaded clips (canonical SENT receipts) via publication_receipt_sent_day index.
      if (tableExists(content, 'publication_receipts')) {
        try {
          const sentIdx = indexExists(content, 'publication_receipt_sent_day')
            ? 'INDEXED BY publication_receipt_sent_day'
            : '';
          const rows = content.prepare(`
            WITH scoped AS MATERIALIZED (
              SELECT package_id AS packageId,
                     CASE WHEN json_valid(json) THEN json ELSE '{}' END AS doc
              FROM publication_receipts ${sentIdx}
              WHERE kind = 'submitted'
                AND json_extract(CASE WHEN json_valid(json) THEN json END, '$.sentAt') >= @trendStartSeek
                AND json_extract(CASE WHEN json_valid(json) THEN json END, '$.sentAt') < @endSeek
            ),
            facts AS (
              SELECT packageId,
                     json_extract(doc, '$.sentAt') AS sentAt,
                     nullif(json_extract(doc, '$.serial'), '') AS serial,
                     nullif(json_extract(doc, '$.channelId'), '') AS channelId,
                     nullif(json_extract(doc, '$.accountId'), '') AS accountId,
                     nullif(json_extract(doc, '$.shopId'), '') AS shopId,
                     nullif(json_extract(doc, '$.itemId'), '') AS itemId
              FROM scoped
              WHERE json_extract(doc, '$.packageId') = packageId
                AND typeof(json_extract(doc, '$.sentAt')) = 'text'
                AND julianday(json_extract(doc, '$.sentAt')) IS NOT NULL
                AND substr(json_extract(doc, '$.sentAt'), 1, 10) = date(json_extract(doc, '$.sentAt'))
                AND substr(json_extract(doc, '$.sentAt'), -1) = 'Z'
            ),
            retained AS (
              SELECT packageId, sentAt, channelId
              FROM facts
              GROUP BY packageId
              HAVING count(DISTINCT json_array(sentAt, serial, channelId, accountId, shopId, itemId)) = 1
                 AND count(*) = (
                   SELECT count(*) FROM publication_receipts all_r
                   WHERE all_r.package_id = facts.packageId AND all_r.kind = 'submitted'
                 )
            )
            SELECT date(sentAt, '+7 hours') AS day,
                   channelId,
                   CASE WHEN julianday(sentAt) >= julianday(@start) THEN 1 ELSE 0 END AS inPeriod,
                   count(*) AS n
            FROM retained
            WHERE julianday(sentAt) >= julianday(@trendStart)
              AND julianday(sentAt) < julianday(@end)
              AND julianday(sentAt) <= julianday(@asOf)
            GROUP BY day, channelId, inPeriod
          `).all(sqlArgs) as Array<{ day: string; channelId: string | null; inPeriod: number; n: number }>;

          let totalUploaded = 0;
          for (const row of rows) {
            const matchesFilter = range.channelId === null || row.channelId === range.channelId;
            if (matchesFilter) {
              uploadedByDay.set(row.day, (uploadedByDay.get(row.day) ?? 0) + row.n);
            }
            if (row.inPeriod === 1) {
              const chKey = row.channelId ?? UNKNOWN_CHANNEL_KEY;
              uploadedByChannel.set(chKey, (uploadedByChannel.get(chKey) ?? 0) + row.n);
              if (matchesFilter) totalUploaded += row.n;
            }
          }
          report.kpis.uploaded = totalUploaded;
          uploadedAvailable = true;
        } catch {
          report.kpis.uploaded = null;
        }
      }

      // 3. Produced clips (canonical released packages) via covering projection indexes (no full table scans or job blob reads).
      if (tableExists(content, 'packages') && tableExists(content, 'jobs') && tableExists(content, 'assets')) {
        try {
          const pkgIdx = indexExists(content, 'content_package_projection')
            ? 'INDEXED BY content_package_projection'
            : '';
          const jobIdx = indexExists(content, 'content_job_read_evidence')
            ? 'INDEXED BY content_job_read_evidence'
            : '';
          const assetIdx = indexExists(content, 'content_asset_projection')
            ? 'INDEXED BY content_asset_projection'
            : '';
          const rows = content.prepare(`
            WITH scoped_pkg AS MATERIALIZED (
              SELECT id,
                     job_id,
                     json_extract(json, '$.channelId') AS chId,
                     json_extract(json, '$.release.at') AS relAt,
                     json_extract(json, '$.revision') AS rev,
                     json_extract(json, '$.product.shopId') || ':' || json_extract(json, '$.product.itemId') AS prodId
              FROM packages ${pkgIdx}
              WHERE json_extract(json, '$.status') IN ('READY', 'SUPERSEDED')
                AND json_extract(json, '$.release.at') >= @trendStartSeek
                AND json_extract(json, '$.release.at') < @endSeek
                AND json_extract(json, '$.jobId') = job_id
                AND json_extract(json, '$.id') = id
                AND julianday(json_extract(json, '$.release.at')) IS NOT NULL
                AND substr(json_extract(json, '$.release.at'), -1) = 'Z'
                AND substr(json_extract(json, '$.release.at'), 1, 10) = date(json_extract(json, '$.release.at'))
                AND julianday(json_extract(json, '$.release.at')) >= julianday(@trendStart)
                AND julianday(json_extract(json, '$.release.at')) < julianday(@end)
                AND julianday(json_extract(json, '$.release.at')) <= julianday(@asOf)
            )
            SELECT date(sp.relAt, '+7 hours') AS day,
                   j.channel_id AS channelId,
                   CASE WHEN julianday(sp.relAt) >= julianday(@start) THEN 1 ELSE 0 END AS inPeriod,
                   count(*) AS n
            FROM scoped_pkg sp
            JOIN packages p ON p.id = sp.id
            JOIN jobs j ${jobIdx} ON j.id = sp.job_id
            JOIN assets a ${assetIdx} ON a.id = json_extract(j.json, '$.videoAssetId')
            WHERE sp.rev = j.revision
              AND sp.chId = j.channel_id
              AND sp.prodId = j.product_id
              AND json_extract(p.json, '$.release.kind') IN ('human', 'automatic')
              AND json_extract(j.json, '$.technical.technicalPass') = 1
              AND json_extract(a.json, '$.role') = 'video'
              AND json_extract(a.json, '$.mime') = 'video/mp4'
              AND json_extract(a.json, '$.jobId') = j.id
              AND json_extract(a.json, '$.sha256') = json_extract(j.json, '$.technical.sha256')
              AND json_extract(p.json, '$.video.sha256') = json_extract(a.json, '$.sha256')
            GROUP BY day, j.channel_id, inPeriod
          `).all(sqlArgs) as Array<{ day: string; channelId: string; inPeriod: number; n: number }>;

          let totalProduced = 0;
          for (const row of rows) {
            const matchesFilter = range.channelId === null || row.channelId === range.channelId;
            if (matchesFilter) {
              producedByDay.set(row.day, (producedByDay.get(row.day) ?? 0) + row.n);
            }
            if (row.inPeriod === 1) {
              producedByChannel.set(row.channelId, (producedByChannel.get(row.channelId) ?? 0) + row.n);
              if (matchesFilter) totalProduced += row.n;
            }
          }
          report.kpis.produced = totalProduced;
          producedAvailable = true;
        } catch {
          report.kpis.produced = null;
        }
      }

      if (uploadedAvailable || producedAvailable) {
        const calendar = listCalendarDays(range.trendFrom, range.trendTo);
        report.daily = calendar.map((date): LiteDailyPoint => ({
          date,
          uploaded: uploadedAvailable ? (uploadedByDay.get(date) ?? 0) : null,
          produced: producedAvailable ? (producedByDay.get(date) ?? 0) : null,
        }));
      }

      // 4. Success rates (production & upload) from analytics_events via analytics_event_time + analytics_event_cycle indexes.
      if (tableExists(content, 'analytics_capture') && tableExists(content, 'analytics_events')) {
        try {
          const cap = content.prepare('SELECT version FROM analytics_capture WHERE id = 1').get() as { version: number } | undefined;
          if (cap?.version === 1) {
            const evIdx = indexExists(content, 'analytics_event_time')
              ? 'INDEXED BY analytics_event_time'
              : '';
            const cycleIdx = indexExists(content, 'analytics_event_cycle')
              ? 'INDEXED BY analytics_event_cycle'
              : '';
            const rows = content.prepare(`
              WITH admitted AS (
                SELECT scope, cycle_id
                FROM analytics_events ${evIdx}
                WHERE at >= @startSeek AND at < @endSeek
                  AND kind IN ('production.admitted', 'upload.admitted')
                  AND julianday(at) >= julianday(@start)
                  AND julianday(at) < julianday(@end)
                  AND julianday(at) <= julianday(@asOf)
                  AND (@channelEnabled = 0 OR nullif(json_extract(json, '$.channelId'), '') = @channelId)
              ),
              outcomes AS MATERIALIZED (
                SELECT a.scope,
                  (SELECT e.kind
                   FROM analytics_events e ${cycleIdx}
                   WHERE e.scope = a.scope
                     AND e.cycle_id = a.cycle_id
                     AND e.kind IN ('production.succeeded', 'production.failed', 'production.cancelled', 'upload.succeeded', 'upload.failed', 'upload.cancelled')
                     AND julianday(e.at) <= julianday(@asOf)
                   ORDER BY e.rowid DESC LIMIT 1) AS outcome
                FROM admitted a
              )
              SELECT scope,
                     coalesce(sum(outcome = scope || '.succeeded'), 0) AS succeeded,
                     coalesce(sum(outcome = scope || '.failed'), 0) AS failed,
                     coalesce(sum(outcome IS NULL), 0) AS pending
              FROM outcomes
              GROUP BY scope
            `).all(sqlArgs) as Array<{ scope: 'production' | 'upload'; succeeded: number; failed: number; pending: number }>;

            const byScope = new Map(rows.map(r => [r.scope, r]));
            report.kpis.productionSuccess = toSuccessMetric(byScope.get('production'));
            report.kpis.uploadSuccess = toSuccessMetric(byScope.get('upload'));
          }
        } catch {
          report.kpis.productionSuccess = null;
          report.kpis.uploadSuccess = null;
        }
      }

      // 5. Channel list, today's quota & live active-only queue counts (strictly projectionOnly).
      try {
        const store = new ContentStore(content);
        const queueStore = new AndroidQueue(store, undefined, undefined, true);
        const allChannels = store.channels();
        const channelMap = new Map(allChannels.map(c => [c.id, c]));
        const deviceMap = new Map(queueStore.devices().map(d => [d.value.serial, d.value]));
        const bindingByChannel = new Map(queueStore.bindings().map(b => [b.value.channelId, b.value]));
        const policy = queueStore.policy().value;
        // Read only active queue states instead of parsing thousands of historical SENT/FAILED rows.
        const activeQueueItems = tableExists(content, 'android_queue')
          ? (content.prepare("SELECT json FROM android_queue WHERE state IN ('READY', 'IN_PROGRESS', 'BLOCKED', 'UNCERTAIN')").all() as Array<{ json: string }>)
            .map(row => JSON.parse(row.json) as QueueItem)
          : [];
        const dailyUsage = queueStore.dailyUsageByAccount(range.asOf);
        const publishingEnabled = Boolean(policy.enabled && policy.publishingEnabled);
        report.health.publishingEnabled = publishingEnabled;

        const lifecycleMap = new Map<string, 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED'>();
        if (tableExists(content, 'channel_controls')) {
          for (const row of content.prepare("SELECT channel_id, json_extract(json, '$.state') AS state FROM channel_controls").all() as Array<{ channel_id: string; state: unknown }>) {
            if (typeof row.state === 'string' && CHANNEL_STATES.has(row.state)) {
              lifecycleMap.set(row.channel_id, row.state as 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED');
            }
          }
        }

        const queueByChannel = new Map<string, QueueItem[]>();
        for (const item of activeQueueItems) {
          const chKey = item.channelId || UNKNOWN_CHANNEL_KEY;
          const bucket = queueByChannel.get(chKey) ?? [];
          bucket.push(item);
          queueByChannel.set(chKey, bucket);
        }

        const allOptions: LiteChannelOption[] = [];
        const rowsByChannel = new Map<string, LiteChannelRow>();
        const pausedDeviceSerials = new Set<string>();

        let activeChannelsCount = 0;
        let pausedChannelsCount = 0;

        for (const ch of allChannels) {
          const binding = bindingByChannel.get(ch.id);
          const serial = binding?.serial ?? ch.deviceId ?? null;
          const device = serial ? deviceMap.get(serial) : undefined;
          const accountId = binding?.accountId ?? ch.publishingAccountId ?? null;
          const rawState = lifecycleMap.get(ch.id) ?? (ch.deviceId && ch.publishingAccountId ? 'ACTIVE' : 'DRAFT');
          const bindingCurrent = Boolean(
            binding && device && ch.deviceId === binding.serial && ch.publishingAccountId === binding.accountId,
          );

          // Channel status reflects the channel/binding/device state; global auto-upload ON/OFF lives in health.publishingEnabled.
          let status: LiteChannelStatus;
          if (rawState === 'ARCHIVED') {
            status = 'archived';
          } else if (rawState === 'DRAFT' || !bindingCurrent) {
            status = 'draft';
          } else if (rawState === 'PAUSED' || binding!.paused || device!.paused) {
            status = 'paused';
          } else if (!binding!.enabled) {
            status = 'disabled';
          } else {
            status = 'active';
          }

          const chUploaded = uploadedByChannel.get(ch.id) ?? 0;
          const chProduced = producedByChannel.get(ch.id) ?? 0;

          const channelQueue = queueByChannel.get(ch.id) ?? [];
          const currentBindingStock = channelQueue.filter(
            p => !binding || (p.serial === binding.serial && p.accountId === binding.accountId && p.channelRevision === binding.channelRevision),
          );
          const readyNow = status === 'archived'
            ? null
            : currentBindingStock.filter(item => item.state === 'READY' && (item.admission?.localDate ?? item.localDate) === range.today).length;
          // Count all active in-progress/stuck items on ch.id even if channelRevision bumped after an edit.
          const inProgressNow = channelQueue.filter(item => item.state === 'IN_PROGRESS').length;
          const attentionNow = channelQueue.filter(item => item.state === 'BLOCKED' || item.state === 'UNCERTAIN').length;

          const hasActivityOrLive = chUploaded > 0 || chProduced > 0 || inProgressNow > 0 || attentionNow > 0;
          if (status !== 'archived' || hasActivityOrLive || range.channelId === ch.id) {
            allOptions.push({
              channelId: ch.id,
              channelName: ch.name || ch.id,
              deviceName: device?.name ?? serial,
              accountId,
              status,
            });
          }

          if (status === 'archived' && !hasActivityOrLive && range.channelId !== ch.id) {
            continue;
          }

          if (status === 'active') activeChannelsCount++;
          else if (status === 'paused') pausedChannelsCount++;

          if (status !== 'archived' && device && device.paused) {
            pausedDeviceSerials.add(device.serial);
          }

          const hasQuota = status !== 'archived' && bindingCurrent && accountId !== null;
          const todayCap = hasQuota ? policy.dailyLimit : null;
          const todayUsed = hasQuota ? (dailyUsage.get(accountId!) ?? 0) : null;
          const todayRemaining = todayCap !== null && todayUsed !== null ? Math.max(0, todayCap - todayUsed) : null;

          rowsByChannel.set(ch.id, {
            channelId: ch.id,
            channelName: ch.name || ch.id,
            deviceName: device?.name ?? serial,
            serial,
            accountId,
            status,
            uploaded: chUploaded,
            produced: chProduced,
            todayCap,
            todayUsed,
            todayRemaining,
            readyNow,
            inProgressNow,
            attentionNow,
          });
        }

        // Include historical/deleted channels that had activity in the period or still have active in-progress/stuck queue rows.
        const activityChannelIds = new Set<string>([
          ...uploadedByChannel.keys(),
          ...producedByChannel.keys(),
          ...queueByChannel.keys(),
        ]);
        for (const chId of activityChannelIds) {
          if (rowsByChannel.has(chId)) continue;
          const isUnknown = chId === UNKNOWN_CHANNEL_KEY;
          const chUploaded = uploadedByChannel.get(chId) ?? 0;
          const chProduced = producedByChannel.get(chId) ?? 0;
          const chQueue = queueByChannel.get(chId) ?? [];
          const chInProgress = chQueue.filter(item => item.state === 'IN_PROGRESS').length;
          const chAttention = chQueue.filter(item => item.state === 'BLOCKED' || item.state === 'UNCERTAIN').length;
          if (chUploaded === 0 && chProduced === 0 && chInProgress === 0 && chAttention === 0) continue;
          const chName = isUnknown ? 'ช่องไม่ระบุ' : (channelMap.get(chId)?.name || chId);
          if (!isUnknown) {
            allOptions.push({
              channelId: chId,
              channelName: chName,
              deviceName: null,
              accountId: null,
              status: 'archived',
            });
          }
          rowsByChannel.set(chId, {
            channelId: chId,
            channelName: chName,
            deviceName: null,
            serial: null,
            accountId: null,
            status: 'archived',
            uploaded: chUploaded,
            produced: chProduced,
            todayCap: null,
            todayUsed: null,
            todayRemaining: null,
            readyNow: null,
            inProgressNow: chInProgress,
            attentionNow: chAttention,
          });
        }

        allOptions.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.channelName.localeCompare(b.channelName, 'th'));
        report.channelOptions = allOptions;

        if (range.channelId !== null) {
          const found = allOptions.find(opt => opt.channelId === range.channelId);
          report.range.channelName = found?.channelName ?? range.channelId;
        }

        const visibleRows = [...rowsByChannel.values()]
          .filter(row => range.channelId === null || row.channelId === range.channelId)
          .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.uploaded - a.uploaded || b.produced - a.produced || a.channelName.localeCompare(b.channelName, 'th'));

        report.channels = visibleRows;

        // Deduplicate daily quota by accountId so shared publishing accounts are never double-counted.
        const countedAccounts = new Set<string>();
        let sumCap = 0;
        let sumUsed = 0;
        let hasAnyQuota = false;
        let sumReady = 0;
        let sumInProgress = 0;
        let sumAttention = 0;

        for (const row of visibleRows) {
          if (row.todayCap !== null && row.todayUsed !== null && row.accountId) {
            if (!countedAccounts.has(row.accountId)) {
              countedAccounts.add(row.accountId);
              sumCap += row.todayCap;
              sumUsed += row.todayUsed;
              hasAnyQuota = true;
            }
          }
          if (row.readyNow !== null) sumReady += row.readyNow;
          sumInProgress += row.inProgressNow;
          sumAttention += row.attentionNow;
        }

        // Count active IN_PROGRESS/UNCERTAIN quota reservations that do not yet have a submitted/published receipt.
        let sumReserved = 0;
        if (hasAnyQuota) {
          const inFlight = activeQueueItems.filter(
            item => (item.state === 'IN_PROGRESS' || item.state === 'UNCERTAIN') && countedAccounts.has(item.accountId),
          );
          if (inFlight.length > 0 && tableExists(content, 'publication_receipts')) {
            const ids = [...new Set(inFlight.map(i => i.packageId))];
            const marks = ids.map(() => '?').join(',');
            const doneIds = new Set(
              (content.prepare(`SELECT DISTINCT package_id FROM publication_receipts WHERE kind IN ('submitted', 'published') AND package_id IN (${marks})`).all(...ids) as Array<{ package_id: string }>).map(r => r.package_id),
            );
            const reservedKeys = new Set<string>();
            for (const item of inFlight) {
              if (!doneIds.has(item.packageId)) reservedKeys.add(`${item.accountId}\0${item.packageId}`);
            }
            sumReserved = reservedKeys.size;
          } else {
            sumReserved = new Set(inFlight.map(i => `${i.accountId}\0${i.packageId}`)).size;
          }
        }

        const emptyUnfiltered = range.channelId === null && visibleRows.length === 0;
        report.kpis.todayCap = hasAnyQuota ? sumCap : (emptyUnfiltered ? 0 : null);
        report.kpis.todayUploaded = hasAnyQuota ? sumUsed : (emptyUnfiltered ? 0 : null);
        report.kpis.todayReserved = hasAnyQuota ? sumReserved : (emptyUnfiltered ? 0 : null);
        report.kpis.todayReady = sumReady;
        report.health.readyNow = sumReady;
        report.health.inProgressNow = sumInProgress;
        report.health.attentionNow = sumAttention;
        report.health.activeChannels = range.channelId === null
          ? activeChannelsCount
          : visibleRows.filter(r => r.status === 'active').length;
        report.health.pausedChannels = range.channelId === null
          ? pausedChannelsCount
          : visibleRows.filter(r => r.status === 'paused').length;
        report.health.pausedDevices = range.channelId === null
          ? pausedDeviceSerials.size
          : visibleRows.filter(r => r.status !== 'archived' && r.serial !== null && pausedDeviceSerials.has(r.serial)).length;
      } catch {
        // Channel/queue projection unavailable — retain period aggregates without fabricating 0s.
      }
    })();
  } catch {
    report.availability.content = false;
  }

  return report;
}

const STATUS_LABEL_TH: Record<LiteChannelStatus, string> = {
  active: 'พร้อมใช้งาน',
  paused: 'พักอยู่',
  disabled: 'ปิดใช้งาน',
  draft: 'ตั้งค่าไม่ครบ',
  archived: 'เก็บถาวร',
};

function rowLine(cells: Array<string | number | null>): string {
  return cells.map(csvCell).join(',') + '\r\n';
}

function formatGb(bytes: number | null): string {
  return bytes === null ? '—' : (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

function formatBangkokStamp(isoUtc: string): string {
  const ms = Date.parse(isoUtc);
  if (!Number.isFinite(ms)) return isoUtc;
  return new Date(ms + 7 * 3600000).toISOString().replace('T', ' ').slice(0, 19) + ' (+07:00)';
}

/** Generate a single clean, human-readable, formula-safe UTF-8 BOM CSV directly from the lite report. */
export function liteAnalyticsCsv(report: LiteAnalyticsReport): string {
  const lines: string[] = ['\uFEFF'];
  const { range, kpis, health } = report;

  lines.push(rowLine(['สรุปสถิติและรายงาน Shopee Sniper']));
  lines.push(rowLine(['ช่วงวันที่ (เวลาไทย)', `${range.from} ถึง ${range.to}`]));
  lines.push(rowLine(['ขอบเขตช่อง', range.channelName ?? 'ทุกช่อง']));
  lines.push(rowLine(['ข้อมูล ณ (เวลาไทย)', formatBangkokStamp(range.asOf)]));
  if (health.publishingEnabled === false) {
    lines.push(rowLine(['สถานะระบบอัปโหลด', 'ปิดอัปโหลดอัตโนมัติอยู่']));
  }
  lines.push(rowLine([]));

  const quotaNoteParts: string[] = [];
  if (kpis.todayCap !== null) quotaNoteParts.push(`จากเพดาน ${kpis.todayCap} คลิป/วัน`);
  if (kpis.todayReserved && kpis.todayReserved > 0) quotaNoteParts.push(`รวมกำลังส่ง/รอตรวจผล ${kpis.todayReserved}`);

  lines.push(rowLine(['ตัวชี้วัดหลัก', 'ค่า', 'หน่วย / หมายเหตุ']));
  lines.push(rowLine(['อัปโหลดสำเร็จ', kpis.uploaded, 'คลิป']));
  lines.push(rowLine(['ผลิตคลิปผ่านเข้าคลัง', kpis.produced, 'คลิป']));
  lines.push(rowLine([
    'สินค้าที่สแกนพบ',
    kpis.scannedProducts,
    kpis.scannedStores !== null ? `สินค้า (จาก ${kpis.scannedStores} ร้าน)` : 'ไม่แยกตามช่อง',
  ]));
  lines.push(rowLine([
    'อัตราผลิตสำเร็จ',
    kpis.productionSuccess?.ratePercent ?? null,
    kpis.productionSuccess ? `% (สำเร็จ ${kpis.productionSuccess.succeeded} / ล้มเหลว ${kpis.productionSuccess.failed})` : '—',
  ]));
  lines.push(rowLine([
    'อัตราอัปโหลดสำเร็จ',
    kpis.uploadSuccess?.ratePercent ?? null,
    kpis.uploadSuccess ? `% (สำเร็จ ${kpis.uploadSuccess.succeeded} / ล้มเหลว ${kpis.uploadSuccess.failed})` : '—',
  ]));
  lines.push(rowLine(['ใช้โควตาวันนี้', kpis.todayUploaded, quotaNoteParts.join(' · ') || 'คลิป']));
  lines.push(rowLine(['คลิปพร้อมส่งในคลังวันนี้', health.readyNow, 'คลิป']));
  lines.push(rowLine(['งานติดขัดในคิว', health.attentionNow, 'รายการ']));
  lines.push(rowLine(['พื้นที่ว่างบนเครื่อง', formatGb(health.diskFreeBytes), health.diskTotalBytes !== null ? `จากทั้งหมด ${formatGb(health.diskTotalBytes)}` : '']));
  lines.push(rowLine([]));

  lines.push(rowLine(['แนวโน้มรายวัน (เวลาไทย)']));
  lines.push(rowLine(['วันที่', 'ผลิตผ่าน (คลิป)', 'อัปโหลดสำเร็จ (คลิป)']));
  for (const point of report.daily) {
    lines.push(rowLine([point.date, point.produced, point.uploaded]));
  }
  lines.push(rowLine([]));

  lines.push(rowLine(['สรุปรายช่อง']));
  lines.push(rowLine(['ชื่อช่อง', 'เครื่องที่ใช้', 'บัญชี', 'สถานะ', 'ผลิตผ่าน', 'อัปโหลดสำเร็จ', 'ใช้โควตาวันนี้', 'เพดานวันนี้', 'คลิปพร้อมส่งตอนนี้', 'งานติดขัด']));
  for (const ch of report.channels) {
    lines.push(rowLine([
      ch.channelName,
      ch.deviceName ?? '—',
      ch.accountId ?? '—',
      STATUS_LABEL_TH[ch.status],
      ch.produced,
      ch.uploaded,
      ch.todayUsed,
      ch.todayCap,
      ch.readyNow,
      ch.attentionNow,
    ]));
  }

  return lines.join('');
}
