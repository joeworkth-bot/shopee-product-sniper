import {captureCollectorPause,captureCollectorControls} from '../analytics/collector-pauses.js';
import type { SqliteDatabase } from './database.js';

type JsonObject = Record<string, unknown>;
type SalesPrecision = 'exact' | 'rounded' | 'unknown';
type SalesMetric = 'lifetime' | 'period' | 'displayed' | 'unknown';
type SalesSource = 'response' | 'react' | 'dom' | 'none';
type DateStatus = 'valid' | 'missing' | 'invalid' | 'conflict';
type DateSource = 'response' | 'react' | 'none';
type DateCandidateSource = 'response' | 'react';
type DateCandidateReason = 'valid' | 'missing' | 'invalid-value' | 'future-or-wrong-unit' | 'invalid-capture-time';

export interface StoreRecord {
  key: string;
  name: string;
  url: string;
  shopId: string | null;
  limit: number;
  traits: string[];
}

export type StoreTrackingMode = 'tracked' | 'marketplace_discovered' | 'archived';

export interface StoreHybridConfig {
  storeKey: string;
  trackingMode: StoreTrackingMode;
  defaultPromptCategory: string | null;
  baselinePages: number;
  dailyPages: number;
  baselineCompletedAt: string | null;
  watchIntraday: boolean;
}

export type DiscoverySource = 'tracked_store' | 'affiliate_marketplace' | 'intraday_watch';
export type ShopType = 'mall' | 'preferred_plus' | 'preferred' | 'standard';

export interface ProductCatalogRecord {
  shopId: string;
  itemId: string;
  storeKey: string;
  discoverySource: DiscoverySource;
  firstSeenAt: string;
  firstSeenRoundId: string;
  latestObservationId: string;
  latestRoundId: string;
  title: string | null;
  imageUrl: string | null;
  productUrl: string;
  price: number | null;
  rating: number | null;
  ratingCount: number | null;
  stock: number | null;
  isInStock: boolean | null;
  salesValue: number | null;
  salesPrecision: SalesPrecision;
  salesMetric: SalesMetric;
  periodSold: number | null;
  latestPostedAt: string | null;
  videoCommissionRateBps: number | null;
  sellerCommissionRateBps: number | null;
  defaultCommissionRateBps: number | null;
  sellerCommissionCapThb: number | null;
  platformCommissionCapThb: number | null;
  shopeeCatId: string | null;
  categoryPath: string[] | null;
  shopType: ShopType | null;
  offerId: string | null;
  promptCategory: string | null;
  promptCategorySource: string | null;
  latestV2Score: number | null;
  latestV2Tier: string | null;
  latestEstCommThb: number | null;
  updatedAt: string;
}

export interface StoreDiscoveryRecord {
  roundId: string;
  storeKey: string;
  isBaselineScan: boolean;
  totalScanned: number;
  newFirstSeenCount: number;
  newlyPosted24hCount: number;
  newExtraCommCount: number;
  newItemIds: string[];
  createdAt: string;
}

export interface CohortRecord {
  cohortId: string;
  candidateId: string;
  sourceHash: string | null;
  buildHash: string | null;
  configHash: string | null;
  policyHash: string | null;
  route: string | null;
  adapterVersion: string | null;
  accountRef: string | null;
  profileRef: string | null;
  sessionEpoch: string | null;
}

export type RoundStatus = 'queued' | 'running' | 'complete' | 'partial' | 'paused' | 'failed';
export interface ScanEventRecord {
  eventId: string; roundId: string; jobId: string | null; attemptId: string | null;
  at: string; level: 'info' | 'warning' | 'error'; code: string; phase: string; storeKey: string | null; detail: string;
}
/** Legacy complete normal rounds remain valid. Other rounds require committed store completion. */
export const qualifiedObservationSql = `r.purpose = 'normal'
 AND NOT EXISTS (SELECT 1 FROM settings ds LEFT JOIN rounds a ON a.round_id=json_extract(ds.value_json,'$.anchorRoundId')
  WHERE ds.setting_key='runtime:daily-supplement:'||r.round_id AND (
    r.status<>'complete' OR a.round_id IS NULL OR a.purpose<>'normal'
    OR date(r.finished_at,'+7 hours') IS NOT substr(a.slot,1,10)
    OR json_extract(ds.value_json,'$.storeKey') IS NOT o.store_key
    OR EXISTS (SELECT 1 FROM settings sf WHERE sf.setting_key='runtime:scan-fence'
      AND json_extract(sf.value_json,'$.roundId')=r.round_id AND json_extract(sf.value_json,'$.reason') IS NOT NULL)))
 AND (EXISTS (
 SELECT 1 FROM jobs qj JOIN runtime_store_ends qe ON qe.job_id=qj.job_id
 WHERE qj.round_id=o.round_id AND qj.store_key=o.store_key AND qj.status='complete'
 AND r.candidate_id IS NOT NULL AND r.source_hash IS NOT NULL AND r.build_hash IS NOT NULL
 AND r.config_hash IS NOT NULL AND r.policy_hash IS NOT NULL AND r.account_ref IS NOT NULL
 AND r.profile_ref IS NOT NULL AND r.session_epoch IS NOT NULL AND o.identity_evidence!='card-only'
 AND qe.generation=(SELECT MAX(generation) FROM runtime_store_ends WHERE job_id=qj.job_id)
 AND qe.status='complete' AND qe.run_complete=1) OR (r.status = 'complete' AND NOT EXISTS (SELECT 1 FROM settings ds WHERE ds.setting_key='runtime:daily-supplement:'||r.round_id) AND NOT EXISTS (
 SELECT 1 FROM jobs lj JOIN settings ls ON ls.setting_key='scan-ledger:'||lj.job_id WHERE lj.round_id=r.round_id)))`;
export type Purpose = 'probe' | 'normal' | 'recovery';

export interface RoundRecord {
  roundId: string;
  cohortId?: string | null;
  slot: string | null;
  purpose: Purpose;
  status: RoundStatus;
  startedAt: string | null;
  finishedAt?: string | null;
  configHash: string | null;
  candidateId: string | null;
  sourceHash: string | null;
  buildHash: string | null;
  policyHash: string | null;
  accountRef: string | null;
  profileRef: string | null;
  sessionEpoch: string | null;
  failureReason?: string | null;
}

export interface JobRecord {
  jobId: string;
  roundId: string;
  storeKey: string;
  status: RoundStatus;
  scheduledAt: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  failureReason?: string | null;
}

export interface AttemptRecord {
  attemptId: string;
  jobId: string;
  attemptNo: number;
  status: RoundStatus;
  workerEpoch?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  failureReason?: string | null;
  scoutAccountId?: string | null;
  accountRef?: string | null;
  profileRef?: string | null;
  sessionEpoch?: string | null;
}

export interface RuntimeIngestState {
  jobId: string;
  generation: number;
  attemptId: string;
  tokenHash: string;
  lastSequence: number;
  handshakeAccepted: boolean;
}

export interface RuntimeStoreEnd {
  status: 'complete' | 'partial' | 'paused' | 'failed';
  reason: string;
  count: number;
  pages: number;
  targetMet?: boolean | 'unknown';
  catalogExhausted?: boolean | 'unknown';
  runComplete?: boolean;
}

export interface DateCandidateRecord {
  source: DateCandidateSource;
  raw: string | number | null;
  capturedAt: string;
  value: string | null;
  reason: DateCandidateReason;
  location?: string;
}

export interface ObservationRecord {
  observationId: string;
  roundId: string;
  storeKey: string;
  shopId: string;
  itemId: string;
  title: string | null;
  imageUrl: string | null;
  productUrl: string;
  observedAt: string;
  postedAt: string | null;
  price: number | null;
  rating: number | null;
  salesValue: number | null;
  salesRaw: string | number | null;
  salesPrecision: SalesPrecision;
  salesMetric: SalesMetric;
  salesSource: SalesSource;
  extraComm: true;
  identityEvidence: 'configured-shop' | 'shop-response' | 'card-only';
  adapterVersion: string;
  pageIndex: number;
  cardText: string;
  badge: string;
  evidenceSource: 'response' | 'react' | 'dom';
  rawCtime: string | number | null;
  historicalSold: string | number | null;
  periodSold: string | number | null;
  dateStatus: DateStatus;
  dateSource: DateSource;
  dateCandidates: DateCandidateRecord[];
  dateIncomplete: boolean;
  discoverySource?: DiscoverySource | null;
  videoCommissionRateBps?: number | null;
  sellerCommissionRateBps?: number | null;
  defaultCommissionRateBps?: number | null;
  sellerCommissionCapThb?: number | null;
  platformCommissionCapThb?: number | null;
  stock?: number | null;
  ratingCount?: number | null;
  shopeeCatId?: string | null;
  categoryPath?: string[] | null;
  shopType?: ShopType | null;
  offerId?: string | null;
  scoutAccountId?: string | null;
}

export interface ScoreVersionRecord {
  scoreVersionId: string;
  version: string;
  rules: JsonObject;
}

export interface ScoreProjectionRecord {
  projectionId: string;
  observationId: string;
  scoreVersionId: string;
  score: number | null;
  components: JsonObject;
  quality: JsonObject;
  scoredAt: string;
}

export interface DailySetRecord {
  kind?: 'daily';
  revision?: number;
  dailySetId: string;
  localDate: string;
  targetCount: number;
  status: 'draft' | 'fixed' | 'closed';
  fixedAt?: string | null;
}

export interface DailyItemRecord {
  dailyItemId: string;
  dailySetId: string;
  observationId: string;
  shopId: string;
  itemId: string;
  rank: number;
  selectionGroup: 'new' | 'accelerating' | 'used' | 'all';
  status: 'selected' | 'removed' | 'used';
  reason?: string | null;
  removedAt?: string | null;
}

export interface ShortlistRecord {
  shortlistId: string;
  observationId: string;
  shopId: string;
  itemId: string;
  note: string | null;
  status: 'active' | 'archived';
}

export interface UseEventRecord {
  useEventId: string;
  observationId: string | null;
  shopId: string;
  itemId: string;
  eventKind: 'use' | 'reversal';
  idempotencyKey: string;
  reversesEventId: string | null;
  reason: string | null;
  occurredAt: string;
}

export interface SettingRecord {
  key: string;
  value: JsonObject;
}

export interface BackupMetadataRecord {
  backupId: string;
  path: string;
  sha256: string;
  schemaVersion: number;
  sourceKind: 'migration-safety' | 'manual' | 'scheduled';
  integrityStatus: 'pending' | 'verified' | 'failed';
  verifiedAt?: string | null;
}

interface StoreRow { store_key: string; name: string; url: string; shop_id: string | null; limit_count: number; traits_json: string }
interface RoundRow { round_id: string; cohort_id: string | null; slot: string | null; purpose: Purpose; status: RoundStatus; started_at: string | null; finished_at: string | null; config_hash: string | null; candidate_id: string | null; source_hash: string | null; build_hash: string | null; policy_hash: string | null; account_ref: string | null; profile_ref: string | null; session_epoch: string | null; failure_reason: string | null }
interface JobRow { job_id: string; round_id: string; store_key: string; status: RoundStatus; scheduled_at: string | null; started_at: string | null; finished_at: string | null; failure_reason: string | null }
interface AttemptRow { attempt_id: string; job_id: string; attempt_no: number; status: RoundStatus; worker_epoch: string | null; started_at: string | null; finished_at: string | null; failure_reason: string | null; scout_account_id?: string | null; account_ref?: string | null; profile_ref?: string | null; session_epoch?: string | null }
interface ObservationRow {
  observation_id: string; round_id: string; store_key: string; shop_id: string; item_id: string; title: string | null; image_url: string | null; product_url: string; observed_at: string; posted_at: string | null; price: number | null; rating: number | null; sales_value: number | null; sales_raw_json: string; sales_precision: SalesPrecision; sales_metric: SalesMetric; sales_source: SalesSource; extra_comm: number; identity_evidence: ObservationRecord['identityEvidence']; adapter_version: string; page_index: number; card_text: string; badge: string; evidence_source: ObservationRecord['evidenceSource']; raw_ctime_json: string; historical_sold_json: string; period_sold_json: string; date_status: DateStatus; date_source: DateSource; date_candidates_json: string; date_incomplete: number;
  discovery_source?: DiscoverySource | null; video_commission_rate_bps?: number | null; seller_commission_rate_bps?: number | null; default_commission_rate_bps?: number | null; seller_commission_cap_thb?: number | null; platform_commission_cap_thb?: number | null; stock?: number | null; rating_count?: number | null; shopee_cat_id?: string | null; category_path_json?: string | null; shop_type?: ShopType | null; offer_id?: string | null; scout_account_id?: string | null;
}
interface UseEventRow { use_event_id: string; observation_id: string | null; shop_id: string; item_id: string; event_kind: 'use' | 'reversal'; idempotency_key: string; reverses_event_id: string | null; reason: string | null; occurred_at: string }
function toUseEvent(row: UseEventRow): UseEventRecord { return { useEventId: row.use_event_id, observationId: row.observation_id,
  shopId: row.shop_id, itemId: row.item_id, eventKind: row.event_kind, idempotencyKey: row.idempotency_key,
  reversesEventId: row.reverses_event_id, reason: row.reason, occurredAt: row.occurred_at }; }

function now(): string { return new Date().toISOString(); }
function json(value: unknown): string { return JSON.stringify(value); }
function parse<T>(value: string): T { return JSON.parse(value) as T; }

function toStore(row: StoreRow): StoreRecord {
  return { key: row.store_key, name: row.name, url: row.url, shopId: row.shop_id, limit: row.limit_count, traits: parse<string[]>(row.traits_json) };
}

function toRound(row: RoundRow): RoundRecord {
  return { roundId: row.round_id, cohortId: row.cohort_id, slot: row.slot, purpose: row.purpose, status: row.status, startedAt: row.started_at, finishedAt: row.finished_at, configHash: row.config_hash, candidateId: row.candidate_id, sourceHash: row.source_hash, buildHash: row.build_hash, policyHash: row.policy_hash, accountRef: row.account_ref, profileRef: row.profile_ref, sessionEpoch: row.session_epoch, failureReason: row.failure_reason };
}

function toJob(row: JobRow): JobRecord { return { jobId: row.job_id, roundId: row.round_id, storeKey: row.store_key, status: row.status, scheduledAt: row.scheduled_at, startedAt: row.started_at, finishedAt: row.finished_at, failureReason: row.failure_reason }; }
function toAttempt(row: AttemptRow): AttemptRecord {
  return {
    attemptId: row.attempt_id, jobId: row.job_id, attemptNo: row.attempt_no, status: row.status,
    workerEpoch: row.worker_epoch, startedAt: row.started_at, finishedAt: row.finished_at, failureReason: row.failure_reason,
    ...(row.scout_account_id !== undefined ? { scoutAccountId: row.scout_account_id } : {}),
    ...(row.account_ref !== undefined ? { accountRef: row.account_ref } : {}),
    ...(row.profile_ref !== undefined ? { profileRef: row.profile_ref } : {}),
    ...(row.session_epoch !== undefined ? { sessionEpoch: row.session_epoch } : {}),
  };
}

function toObservation(row: ObservationRow): ObservationRecord {
  return {
    observationId: row.observation_id, roundId: row.round_id, storeKey: row.store_key, shopId: row.shop_id, itemId: row.item_id,
    title: row.title, imageUrl: row.image_url, productUrl: row.product_url, observedAt: row.observed_at, postedAt: row.posted_at,
    price: row.price, rating: row.rating, salesValue: row.sales_value, salesRaw: parse<string | number | null>(row.sales_raw_json),
    salesPrecision: row.sales_precision, salesMetric: row.sales_metric, salesSource: row.sales_source, extraComm: true,
    identityEvidence: row.identity_evidence, adapterVersion: row.adapter_version, pageIndex: row.page_index, cardText: row.card_text,
    badge: row.badge, evidenceSource: row.evidence_source, rawCtime: parse<string | number | null>(row.raw_ctime_json),
    historicalSold: parse<string | number | null>(row.historical_sold_json), periodSold: parse<string | number | null>(row.period_sold_json),
    dateStatus: row.date_status, dateSource: row.date_source, dateCandidates: parse<DateCandidateRecord[]>(row.date_candidates_json), dateIncomplete: row.date_incomplete === 1,
    ...(row.discovery_source != null ? { discoverySource: row.discovery_source } : {}),
    ...(row.video_commission_rate_bps != null ? { videoCommissionRateBps: row.video_commission_rate_bps } : {}),
    ...(row.seller_commission_rate_bps != null ? { sellerCommissionRateBps: row.seller_commission_rate_bps } : {}),
    ...(row.default_commission_rate_bps != null ? { defaultCommissionRateBps: row.default_commission_rate_bps } : {}),
    ...(row.seller_commission_cap_thb != null ? { sellerCommissionCapThb: row.seller_commission_cap_thb } : {}),
    ...(row.platform_commission_cap_thb != null ? { platformCommissionCapThb: row.platform_commission_cap_thb } : {}),
    ...(row.stock != null ? { stock: row.stock } : {}),
    ...(row.rating_count != null ? { ratingCount: row.rating_count } : {}),
    ...(row.shopee_cat_id != null ? { shopeeCatId: row.shopee_cat_id } : {}),
    ...(row.category_path_json != null ? { categoryPath: parse<string[]>(row.category_path_json) } : {}),
    ...(row.shop_type != null ? { shopType: row.shop_type } : {}),
    ...(row.offer_id != null ? { offerId: row.offer_id } : {}),
    ...(row.scout_account_id != null ? { scoutAccountId: row.scout_account_id } : {}),
  };
}

export function createRepositories(db: SqliteDatabase) {
  const stmtCache = new Map<string, ReturnType<SqliteDatabase['prepare']>>();
  const stmt = (sql: string) => {
    if (Object.hasOwn(db, 'prepare')) return db.prepare(sql);
    let prepared = stmtCache.get(sql);
    if (!prepared) { prepared = db.prepare(sql); stmtCache.set(sql, prepared); }
    return prepared;
  };
  const hasV8StoreCols = () => {
    const cols = db.prepare('PRAGMA table_info(stores)').all() as Array<{ name: string }>;
    return cols.some(c => c.name === 'tracking_mode');
  };
  const hasV8ObsCols = () => {
    const cols = db.prepare('PRAGMA table_info(observations)').all() as Array<{ name: string }>;
    return cols.some(c => c.name === 'discovery_source');
  };
  const hasCatalogTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='product_catalog'").get());
  const hasDiscoveriesTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scan_store_discoveries'").get());

  const stores = {
    create(record: StoreRecord): void {
      const timestamp = now();
      db.prepare(`INSERT INTO stores (store_key, name, url, shop_id, limit_count, traits_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(record.key, record.name, record.url, record.shopId, record.limit, json(record.traits), timestamp, timestamp);
    },
    get(key: string): StoreRecord | undefined {
      const row = stmt('SELECT store_key, name, url, shop_id, limit_count, traits_json FROM stores WHERE store_key = ?').get(key) as StoreRow | undefined;
      return row ? toStore(row) : undefined;
    },
    isActive(key: string): boolean {
      return Boolean(stmt('SELECT 1 FROM stores WHERE store_key = ? AND is_active = 1').get(key));
    },
    list(includeArchived=false): StoreRecord[] {
      if (hasV8StoreCols()) {
        const where = includeArchived
          ? "WHERE tracking_mode <> 'marketplace_discovered'"
          : "WHERE is_active = 1 AND tracking_mode = 'tracked'";
        return (stmt(`SELECT store_key, name, url, shop_id, limit_count, traits_json FROM stores ${where} ORDER BY store_key`).all() as StoreRow[]).map(toStore);
      }
      return (stmt('SELECT store_key, name, url, shop_id, limit_count, traits_json FROM stores '+(includeArchived?'':'WHERE is_active=1 ')+'ORDER BY store_key').all() as StoreRow[]).map(toStore);
    },
    listMarketplace(): Array<StoreRecord & { config: StoreHybridConfig }> {
      if (!hasV8StoreCols()) return [];
      const rows = db.prepare(
        "SELECT store_key, name, url, shop_id, limit_count, traits_json, tracking_mode, default_prompt_category, baseline_pages, daily_pages, baseline_completed_at, watch_intraday FROM stores WHERE tracking_mode = 'marketplace_discovered' ORDER BY updated_at DESC, store_key",
      ).all() as Array<StoreRow & { tracking_mode: StoreTrackingMode; default_prompt_category: string | null; baseline_pages: number; daily_pages: number; baseline_completed_at: string | null; watch_intraday: number }>;
      return rows.map(r => ({
        ...toStore(r),
        config: {
          storeKey: r.store_key,
          trackingMode: r.tracking_mode,
          defaultPromptCategory: r.default_prompt_category,
          baselinePages: r.baseline_pages,
          dailyPages: r.daily_pages,
          baselineCompletedAt: r.baseline_completed_at,
          watchIntraday: r.watch_intraday === 1,
        },
      }));
    },
    config(key: string): StoreHybridConfig | undefined {
      if (!hasV8StoreCols()) {
        return this.get(key) ? {
          storeKey: key, trackingMode: this.isActive(key) ? 'tracked' : 'archived',
          defaultPromptCategory: null, baselinePages: 2, dailyPages: 1, baselineCompletedAt: null, watchIntraday: false,
        } : undefined;
      }
      const r = db.prepare(
        'SELECT store_key, tracking_mode, default_prompt_category, baseline_pages, daily_pages, baseline_completed_at, watch_intraday FROM stores WHERE store_key = ?',
      ).get(key) as { store_key: string; tracking_mode: StoreTrackingMode; default_prompt_category: string | null; baseline_pages: number; daily_pages: number; baseline_completed_at: string | null; watch_intraday: number } | undefined;
      return r ? {
        storeKey: r.store_key, trackingMode: r.tracking_mode, defaultPromptCategory: r.default_prompt_category,
        baselinePages: r.baseline_pages, dailyPages: r.daily_pages, baselineCompletedAt: r.baseline_completed_at, watchIntraday: r.watch_intraday === 1,
      } : undefined;
    },
    updateScanConfig(key: string, patch: { baselinePages?: number | undefined; dailyPages?: number | undefined; watchIntraday?: boolean | undefined; defaultPromptCategory?: string | null | undefined }): StoreHybridConfig {
      if (!hasV8StoreCols()) throw new Error('Hybrid store config requires Schema v8');
      const current = this.config(key);
      if (!current) throw new Error('Store missing');
      const baselinePages = patch.baselinePages ?? current.baselinePages;
      const dailyPages = patch.dailyPages ?? current.dailyPages;
      const watchIntraday = patch.watchIntraday !== undefined ? (patch.watchIntraday ? 1 : 0) : (current.watchIntraday ? 1 : 0);
      const defaultPromptCategory = patch.defaultPromptCategory !== undefined ? patch.defaultPromptCategory : current.defaultPromptCategory;
      db.prepare(
        'UPDATE stores SET baseline_pages = ?, daily_pages = ?, watch_intraday = ?, default_prompt_category = ?, updated_at = ? WHERE store_key = ?',
      ).run(baselinePages, dailyPages, watchIntraday, defaultPromptCategory, now(), key);
      return this.config(key)!;
    },
    markBaselineCompleted(key: string, at = now()): void {
      if (!hasV8StoreCols()) return;
      db.prepare('UPDATE stores SET baseline_completed_at = COALESCE(baseline_completed_at, ?), updated_at = ? WHERE store_key = ?').run(at, at, key);
    },
    upsertMarketplaceDiscovered(input: { shopId: string; name: string; url?: string | undefined; defaultPromptCategory?: string | null | undefined }): StoreRecord {
      if (!hasV8StoreCols()) throw new Error('Marketplace store upsert requires Schema v8');
      const existingByShop = db.prepare('SELECT store_key, name, url, shop_id, limit_count, traits_json FROM stores WHERE shop_id = ?').get(input.shopId) as StoreRow | undefined;
      if (existingByShop) return toStore(existingByShop);
      const storeKey = `mkt-${input.shopId}`;
      const existingByKey = this.get(storeKey);
      if (existingByKey) return existingByKey;
      const safeUrl = input.url ?? `https://shopee.co.th/shop/${input.shopId}`;
      const existingByUrl = db.prepare('SELECT store_key, name, url, shop_id, limit_count, traits_json FROM stores WHERE url = ?').get(safeUrl) as StoreRow | undefined;
      if (existingByUrl) return toStore(existingByUrl);
      const timestamp = now();
      db.prepare(
        `INSERT INTO stores (store_key, name, url, shop_id, limit_count, traits_json, is_active, tracking_mode, default_prompt_category, baseline_pages, daily_pages, watch_intraday, created_at, updated_at)
         VALUES (?, ?, ?, ?, 30, '[]', 1, 'marketplace_discovered', ?, 2, 1, 0, ?, ?)`,
      ).run(storeKey, input.name.trim().slice(0, 200) || `Shop ${input.shopId}`, safeUrl, input.shopId, input.defaultPromptCategory ?? null, timestamp, timestamp);
      return this.get(storeKey)!;
    },
    promoteToTracked(key: string): StoreRecord {
      if (!hasV8StoreCols()) throw new Error('Store promote requires Schema v8');
      const existing = this.get(key);
      if (!existing) throw new Error('Store missing');
      const trackedCount = this.list(false).length;
      const cfg = this.config(key)!;
      if (cfg.trackingMode !== 'tracked' && trackedCount >= 100) throw new Error('Store limit exceeded');
      db.prepare("UPDATE stores SET tracking_mode = 'tracked', is_active = 1, baseline_completed_at = CASE WHEN tracking_mode = 'marketplace_discovered' THEN NULL ELSE baseline_completed_at END, updated_at = ? WHERE store_key = ?").run(now(), key);
      return this.get(key)!;
    },
    update(record: StoreRecord): void {
      const result = db.prepare(`UPDATE stores SET name = ?, url = ?, shop_id = ?, limit_count = ?, traits_json = ?, updated_at = ? WHERE store_key = ?`)
        .run(record.name, record.url, record.shopId, record.limit, json(record.traits), now(), record.key);
      if (result.changes !== 1) throw new Error('Store missing');
    },
    remove(key: string): void {
      const result = hasV8StoreCols()
        ? db.prepare("UPDATE stores SET is_active=0,tracking_mode=CASE WHEN tracking_mode='marketplace_discovered' THEN 'marketplace_discovered' ELSE 'archived' END,updated_at=? WHERE store_key = ?").run(now(), key)
        : db.prepare('UPDATE stores SET is_active=0,updated_at=? WHERE store_key = ?').run(now(),key);
      if (result.changes !== 1) throw new Error('Store missing');
    },
    restore(key:string):void {
      const result = hasV8StoreCols()
        ? db.prepare("UPDATE stores SET is_active=1,tracking_mode='tracked',updated_at=? WHERE store_key=?").run(now(),key)
        : db.prepare('UPDATE stores SET is_active=1,updated_at=? WHERE store_key=?').run(now(),key);
      if(result.changes!==1)throw Error('Store missing');
    },
    hasHistory(key: string): boolean {
      return Boolean(db.prepare('SELECT 1 FROM jobs WHERE store_key = ? LIMIT 1').get(key)
        || db.prepare('SELECT 1 FROM observations WHERE store_key = ? LIMIT 1').get(key));
    },
  };

  const cohorts = {
    create(record: CohortRecord): void {
      db.prepare(`INSERT INTO cohorts (cohort_id, candidate_id, source_hash, build_hash, config_hash, policy_hash, route, adapter_version, account_ref, profile_ref, session_epoch, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.cohortId, record.candidateId, record.sourceHash, record.buildHash, record.configHash, record.policyHash, record.route, record.adapterVersion, record.accountRef, record.profileRef, record.sessionEpoch, now());
    },
  };

  const rounds = {
    create(record: RoundRecord): void {
      const timestamp = now();
      db.prepare(`INSERT INTO rounds (round_id, cohort_id, slot, purpose, status, started_at, finished_at, config_hash, candidate_id, source_hash, build_hash, policy_hash, account_ref, profile_ref, session_epoch, failure_reason, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.roundId, record.cohortId ?? null, record.slot, record.purpose, record.status, record.startedAt, record.finishedAt ?? null, record.configHash, record.candidateId, record.sourceHash, record.buildHash, record.policyHash, record.accountRef, record.profileRef, record.sessionEpoch, record.failureReason ?? null, timestamp, timestamp);
    },
    get(roundId: string): RoundRecord | undefined {
      const row = stmt('SELECT * FROM rounds WHERE round_id = ?').get(roundId) as RoundRow | undefined;
      return row ? toRound(row) : undefined;
    },
    latestNormal(): RoundRecord | undefined {
      const row = stmt("SELECT * FROM rounds r WHERE purpose = 'normal' AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.setting_key='runtime:daily-supplement:'||r.round_id) ORDER BY slot DESC LIMIT 1").get() as RoundRow | undefined;
      return row ? toRound(row) : undefined;
    },
    latestCompleteNormal(): RoundRecord | undefined {
      const row = stmt("SELECT * FROM rounds WHERE purpose = 'normal' AND status = 'complete' ORDER BY slot DESC, finished_at DESC LIMIT 1")
        .get() as RoundRow | undefined;
      return row ? toRound(row) : undefined;
    },
    dailySupplementJobs(anchorRoundId:string): JobRecord[] {
      const rows=stmt(`SELECT j.*,CASE WHEN EXISTS (SELECT 1 FROM settings sf WHERE sf.setting_key='runtime:scan-fence'
          AND json_extract(sf.value_json,'$.roundId')=r.round_id AND json_extract(sf.value_json,'$.reason') IS NOT NULL)
        THEN 'paused' WHEN r.status='complete' AND NOT EXISTS (SELECT 1 FROM runtime_store_ends e
          WHERE e.job_id=j.job_id AND e.status='complete' AND e.run_complete=1
          AND e.generation=(SELECT MAX(generation) FROM runtime_store_ends WHERE job_id=j.job_id))
        THEN 'partial' ELSE r.status END supplement_status FROM rounds a JOIN settings s ON s.setting_key LIKE 'runtime:daily-supplement:%'
        AND json_extract(s.value_json,'$.anchorRoundId')=a.round_id
        JOIN rounds r ON s.setting_key='runtime:daily-supplement:'||r.round_id
        JOIN jobs j ON j.round_id=r.round_id AND j.store_key=json_extract(s.value_json,'$.storeKey')
        WHERE a.round_id=? AND a.purpose='normal' AND r.purpose='normal' AND r.slot IS NULL
        AND (r.status<>'complete' OR date(r.finished_at,'+7 hours')=substr(a.slot,1,10))
        ORDER BY j.created_at,j.job_id`).all(anchorRoundId) as (JobRow&{supplement_status:RoundStatus})[];
      return [...new Map(rows.map(row=>[row.store_key,toJob({...row,status:row.status==='complete'?row.supplement_status:row.status})])).values()];
    },
  };

  const jobs = {
    create(record: JobRecord): void {
      const timestamp = now();
      db.prepare(`INSERT INTO jobs (job_id, round_id, store_key, status, scheduled_at, started_at, finished_at, failure_reason, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.jobId, record.roundId, record.storeKey, record.status, record.scheduledAt, record.startedAt ?? null, record.finishedAt ?? null, record.failureReason ?? null, timestamp, timestamp);
    },
    get(jobId: string): JobRecord | undefined {
      const row = stmt('SELECT job_id, round_id, store_key, status, scheduled_at, started_at, finished_at, failure_reason FROM jobs WHERE job_id = ?').get(jobId) as JobRow | undefined;
      return row ? toJob(row) : undefined;
    },
    listForRound(roundId: string): JobRecord[] {
      return (stmt('SELECT * FROM jobs WHERE round_id = ? ORDER BY store_key').all(roundId) as JobRow[]).map(toJob);
    },
  };

  const hasAttemptScoutCols = () => {
    const cols = db.prepare('PRAGMA table_info(attempts)').all() as Array<{ name: string }>;
    return cols.some(c => c.name === 'scout_account_id');
  };

  const attempts = {
    create(record: AttemptRecord): void {
      if (hasAttemptScoutCols()) {
        db.prepare(`INSERT INTO attempts (attempt_id, job_id, attempt_no, status, worker_epoch, started_at, finished_at, failure_reason, scout_account_id, account_ref, profile_ref, session_epoch, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          record.attemptId, record.jobId, record.attemptNo, record.status, record.workerEpoch ?? null,
          record.startedAt ?? null, record.finishedAt ?? null, record.failureReason ?? null,
          record.scoutAccountId ?? null, record.accountRef ?? null, record.profileRef ?? null, record.sessionEpoch ?? null, now(),
        );
        return;
      }
      db.prepare(`INSERT INTO attempts (attempt_id, job_id, attempt_no, status, worker_epoch, started_at, finished_at, failure_reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.attemptId, record.jobId, record.attemptNo, record.status, record.workerEpoch ?? null, record.startedAt ?? null, record.finishedAt ?? null, record.failureReason ?? null, now());
    },
    listForJob(jobId: string): AttemptRecord[] {
      if (hasAttemptScoutCols()) {
        return (stmt('SELECT attempt_id, job_id, attempt_no, status, worker_epoch, started_at, finished_at, failure_reason, scout_account_id, account_ref, profile_ref, session_epoch FROM attempts WHERE job_id = ? ORDER BY attempt_no').all(jobId) as AttemptRow[]).map(toAttempt);
      }
      return (stmt('SELECT attempt_id, job_id, attempt_no, status, worker_epoch, started_at, finished_at, failure_reason FROM attempts WHERE job_id = ? ORDER BY attempt_no').all(jobId) as AttemptRow[]).map(toAttempt);
    },
  };

  const observations = {
    isQualified(observationId: string): boolean {
      return Boolean(stmt(`SELECT 1 FROM observations o JOIN rounds r ON r.round_id=o.round_id
        WHERE o.observation_id=? AND ${qualifiedObservationSql}`).get(observationId));
    },
    insert(record: ObservationRecord): void {
      if (hasV8ObsCols()) {
        db.prepare(`INSERT INTO observations (observation_id, round_id, store_key, shop_id, item_id, title, image_url, product_url, observed_at, posted_at, price, rating, sales_value, sales_raw_json, sales_precision, sales_metric, sales_source, extra_comm, identity_evidence, adapter_version, page_index, card_text, badge, evidence_source, raw_ctime_json, historical_sold_json, period_sold_json, date_status, date_source, date_candidates_json, date_incomplete, discovery_source, video_commission_rate_bps, seller_commission_rate_bps, default_commission_rate_bps, seller_commission_cap_thb, platform_commission_cap_thb, stock, rating_count, shopee_cat_id, category_path_json, shop_type, offer_id, scout_account_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          record.observationId, record.roundId, record.storeKey, record.shopId, record.itemId, record.title, record.imageUrl, record.productUrl,
          record.observedAt, record.postedAt, record.price, record.rating, record.salesValue, json(record.salesRaw), record.salesPrecision,
          record.salesMetric, record.salesSource, record.extraComm ? 1 : 0, record.identityEvidence, record.adapterVersion, record.pageIndex,
          record.cardText, record.badge, record.evidenceSource, json(record.rawCtime), json(record.historicalSold), json(record.periodSold),
          record.dateStatus, record.dateSource, json(record.dateCandidates), record.dateIncomplete ? 1 : 0,
          record.discoverySource ?? null, record.videoCommissionRateBps ?? null, record.sellerCommissionRateBps ?? null, record.defaultCommissionRateBps ?? null,
          record.sellerCommissionCapThb ?? null, record.platformCommissionCapThb ?? null, record.stock ?? null, record.ratingCount ?? null,
          record.shopeeCatId ?? null, record.categoryPath != null ? json(record.categoryPath) : null, record.shopType ?? null, record.offerId ?? null, record.scoutAccountId ?? null,
        );
        return;
      }
      db.prepare(`INSERT INTO observations (observation_id, round_id, store_key, shop_id, item_id, title, image_url, product_url, observed_at, posted_at, price, rating, sales_value, sales_raw_json, sales_precision, sales_metric, sales_source, extra_comm, identity_evidence, adapter_version, page_index, card_text, badge, evidence_source, raw_ctime_json, historical_sold_json, period_sold_json, date_status, date_source, date_candidates_json, date_incomplete)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        record.observationId, record.roundId, record.storeKey, record.shopId, record.itemId, record.title, record.imageUrl, record.productUrl,
        record.observedAt, record.postedAt, record.price, record.rating, record.salesValue, json(record.salesRaw), record.salesPrecision,
        record.salesMetric, record.salesSource, record.extraComm ? 1 : 0, record.identityEvidence, record.adapterVersion, record.pageIndex,
        record.cardText, record.badge, record.evidenceSource, json(record.rawCtime), json(record.historicalSold), json(record.periodSold),
        record.dateStatus, record.dateSource, json(record.dateCandidates), record.dateIncomplete ? 1 : 0,
      );
    },
    get(observationId: string): ObservationRecord | undefined {
      const row = stmt('SELECT * FROM observations WHERE observation_id = ?').get(observationId) as ObservationRow | undefined;
      return row ? toObservation(row) : undefined;
    },
    listForRound(roundId: string): ObservationRecord[] {
      return (stmt('SELECT * FROM observations WHERE round_id = ? ORDER BY shop_id, item_id').all(roundId) as ObservationRow[]).map(toObservation);
    },
    pageForRound(roundId: string, limit: number, cursor?: string): ObservationRecord[] {
      if (!Number.isInteger(limit) || limit < 1 || limit > 101) throw new Error('Invalid observation page size');
      const position = cursor === undefined ? undefined : stmt('SELECT shop_id, item_id FROM observations WHERE observation_id = ? AND round_id = ?')
        .get(cursor, roundId) as { shop_id: string; item_id: string } | undefined;
      if (cursor !== undefined && !position) throw new Error('Invalid cursor');
      const rows = position === undefined
        ? stmt('SELECT * FROM observations WHERE round_id = ? ORDER BY shop_id, item_id LIMIT ?').all(roundId, limit)
        : stmt('SELECT * FROM observations WHERE round_id = ? AND (shop_id, item_id) > (?, ?) ORDER BY shop_id, item_id LIMIT ?')
          .all(roundId, position.shop_id, position.item_id, limit);
      return (rows as ObservationRow[]).map(toObservation);
    },
    itemIdsForStore(roundId: string, storeKey: string): string[] {
      return (stmt('SELECT item_id FROM observations WHERE round_id = ? AND store_key = ? ORDER BY item_id')
        .all(roundId, storeKey) as { item_id: string }[]).map(row => row.item_id);
    },
    scoreHistory(shopId: string, itemId: string, observedAt: string, currentRoundId: string, limit = 3): ObservationRecord[] {
      // Runtime UI/production edits (source_hash) and daily rotated store subsets (config_hash) do not
      // change a proven collector build or observation adapter. Keep sales_source/sales_metric/sales_precision
      // unfiltered here so intervening period/unknown/rounded snapshots stay in chronological history
      // and fail exactDelta() instead of being skipped to fabricate a cross-gap delta.
      // Drive from current_round and check scalar cohort hashes before qualifiedObservationSql subqueries;
      // tie-break identical timestamps in memory so SQLite walks observations_product_idx without a temp B-tree.
      const rows = stmt(`SELECT o.* FROM rounds current_round
        CROSS JOIN observations current_observation ON current_observation.round_id = current_round.round_id
          AND current_observation.shop_id = ? AND current_observation.item_id = ?
        CROSS JOIN observations o ON o.shop_id = current_observation.shop_id AND o.item_id = current_observation.item_id
        CROSS JOIN rounds r ON r.round_id = o.round_id
        WHERE current_round.round_id = ? AND o.observed_at <= ?
        AND r.cohort_id IS current_round.cohort_id AND r.candidate_id IS current_round.candidate_id
        AND r.build_hash IS current_round.build_hash
        AND (r.config_hash IS current_round.config_hash OR (
          length(r.config_hash)=64 AND length(current_round.config_hash)=64 AND length(r.build_hash)=64
          AND r.config_hash NOT GLOB '*[^0-9a-f]*' AND current_round.config_hash NOT GLOB '*[^0-9a-f]*'
          AND r.build_hash NOT GLOB '*[^0-9a-f]*'
          AND length(o.adapter_version)>0 AND o.adapter_version=current_observation.adapter_version))
        AND r.policy_hash IS current_round.policy_hash
        AND r.account_ref IS current_round.account_ref AND r.profile_ref IS current_round.profile_ref
        AND r.session_epoch IS current_round.session_epoch
        AND (r.source_hash IS current_round.source_hash OR (
          length(r.source_hash)=64 AND length(current_round.source_hash)=64 AND length(r.build_hash)=64
          AND r.source_hash NOT GLOB '*[^0-9a-f]*' AND current_round.source_hash NOT GLOB '*[^0-9a-f]*'
          AND r.build_hash NOT GLOB '*[^0-9a-f]*'
          AND length(o.adapter_version)>0 AND o.adapter_version=current_observation.adapter_version))
        AND ${qualifiedObservationSql}
        ORDER BY o.observed_at DESC`).all(shopId, itemId, currentRoundId, observedAt) as ObservationRow[];
      rows.sort((a, b) => (b.observed_at < a.observed_at ? -1 : b.observed_at > a.observed_at ? 1 : b.observation_id < a.observation_id ? -1 : b.observation_id > a.observation_id ? 1 : 0));
      return rows.slice(0, limit).map(toObservation);
    },
    /** Cross-scout / cross-config_hash qualified history for sniper-v2 24h delta lookup. */
    v2History(shopId: string, itemId: string, observedAt: string, limit = 8): ObservationRecord[] {
      const rows = stmt(`SELECT o.* FROM observations o JOIN rounds r ON r.round_id = o.round_id
        WHERE o.shop_id = ? AND o.item_id = ? AND o.observed_at <= ? AND ${qualifiedObservationSql}
        ORDER BY o.observed_at DESC, o.observation_id DESC LIMIT ?`).all(shopId, itemId, observedAt, limit) as ObservationRow[];
      return rows.map(toObservation);
    },
    scorePeers(roundId: string, storeKey: string): ObservationRecord[] {
      return (stmt(`SELECT o.* FROM observations o JOIN rounds r ON r.round_id = o.round_id
        WHERE o.round_id = ? AND o.store_key = ? AND ${qualifiedObservationSql}
        ORDER BY o.shop_id, o.item_id`).all(roundId, storeKey) as ObservationRow[]).map(toObservation);
    },
    firstSeenAt(shopId: string, itemId: string): string | null {
      const row = stmt(`SELECT MIN(o.observed_at) AS first_seen FROM observations o JOIN rounds r ON r.round_id = o.round_id
        WHERE o.shop_id = ? AND o.item_id = ? AND ${qualifiedObservationSql}`)
        .get(shopId, itemId) as { first_seen: string | null };
      return row.first_seen;
    },
    latestForProduct(shopId: string, itemId: string): ObservationRecord | undefined {
      const row = stmt(`SELECT o.* FROM observations o JOIN rounds r ON r.round_id = o.round_id
        WHERE o.shop_id = ? AND o.item_id = ? AND ${qualifiedObservationSql}
        ORDER BY o.observed_at DESC, o.observation_id DESC LIMIT 1`).get(shopId, itemId) as ObservationRow | undefined;
      return row ? toObservation(row) : undefined;
    },
  };

  const scoreVersions = {
    create(record: ScoreVersionRecord): void {
      db.prepare('INSERT INTO score_versions (score_version_id, version, rules_json, created_at) VALUES (?, ?, ?, ?)').run(record.scoreVersionId, record.version, json(record.rules), now());
    },
    getByVersion(version: string): ScoreVersionRecord | undefined {
      const row = stmt('SELECT score_version_id, version, rules_json FROM score_versions WHERE version = ?')
        .get(version) as { score_version_id: string; version: string; rules_json: string } | undefined;
      return row ? { scoreVersionId: row.score_version_id, version: row.version, rules: parse<JsonObject>(row.rules_json) } : undefined;
    },
  };

  const scoreProjections = {
    create(record: ScoreProjectionRecord): void {
      db.prepare('INSERT INTO score_projections (projection_id, observation_id, score_version_id, score, components_json, quality_json, scored_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(record.projectionId, record.observationId, record.scoreVersionId, record.score, json(record.components), json(record.quality), record.scoredAt);
    },
    get(observationId: string, scoreVersionId: string): ScoreProjectionRecord | undefined {
      const row = stmt('SELECT * FROM score_projections WHERE observation_id = ? AND score_version_id = ?').get(observationId, scoreVersionId) as
        { projection_id: string; observation_id: string; score_version_id: string; score: number | null; components_json: string; quality_json: string; scored_at: string } | undefined;
      return row ? { projectionId: row.projection_id, observationId: row.observation_id, scoreVersionId: row.score_version_id,
        score: row.score, components: parse<JsonObject>(row.components_json), quality: parse<JsonObject>(row.quality_json), scoredAt: row.scored_at } : undefined;
    },
    replace(record: ScoreProjectionRecord): void {
      db.prepare(`INSERT INTO score_projections (projection_id, observation_id, score_version_id, score, components_json, quality_json, scored_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(observation_id, score_version_id) DO UPDATE SET score = excluded.score,
        components_json = excluded.components_json, quality_json = excluded.quality_json, scored_at = excluded.scored_at`)
        .run(record.projectionId, record.observationId, record.scoreVersionId, record.score, json(record.components), json(record.quality), record.scoredAt);
    },
  };

  const dailySets = {
    create(record: DailySetRecord): void {
      db.prepare('INSERT INTO daily_sets (daily_set_id, local_date, target_count, status, created_at, fixed_at,kind) VALUES (?, ?, ?, ?, ?, ?,?)').run(record.dailySetId, record.localDate, record.targetCount, record.status, now(), record.fixedAt ?? null,record.kind??'daily');
    },
    recordRevision(dailySetId: string, reason: string, at: string): void {
      const set = db.prepare('SELECT revision, target_count FROM daily_sets WHERE daily_set_id=?').get(dailySetId) as {revision:number;target_count:number};
      const revision = set.revision + 1;
      const snapshot = db.prepare('SELECT * FROM daily_items WHERE daily_set_id=? AND included=1 ORDER BY rank').all(dailySetId);
      db.prepare('INSERT INTO daily_selection_revisions VALUES(?,?,?,?,?,?,?)').run(`${dailySetId}:${revision}`, dailySetId, revision, set.target_count, reason, JSON.stringify(snapshot), at);
      db.prepare('UPDATE daily_sets SET revision=? WHERE daily_set_id=?').run(revision,dailySetId);
    },
    revisions(dailySetId: string): unknown[] {
      return stmt('SELECT * FROM daily_selection_revisions WHERE daily_set_id=? ORDER BY revision').all(dailySetId);
    },
    getByDate(localDate: string): DailySetRecord | undefined {
      const cohorts = Number(db.pragma('user_version', {simple:true})) >= 6;
      const query = cohorts
        ? "SELECT daily_set_id, local_date, target_count, status, fixed_at, revision, kind FROM daily_sets WHERE local_date = ? AND kind='daily'"
        : "SELECT daily_set_id, local_date, target_count, status, fixed_at, revision,'daily' AS kind FROM daily_sets WHERE local_date = ?";
      const row = stmt(query).get(localDate) as { daily_set_id: string; local_date: string; target_count: number; status: DailySetRecord['status']; fixed_at: string | null; revision: number; kind:'daily' } | undefined;
      return row ? { dailySetId: row.daily_set_id, localDate: row.local_date, targetCount: row.target_count,
        status: row.status, fixedAt: row.fixed_at, revision: row.revision, kind:row.kind } : undefined;
    },
    setStatus(dailySetId: string, status: DailySetRecord['status'], fixedAt: string | null): void {
      const result = db.prepare('UPDATE daily_sets SET status = ?, fixed_at = COALESCE(fixed_at, ?) WHERE daily_set_id = ?')
        .run(status, fixedAt, dailySetId);
      if (result.changes !== 1) throw new Error('Daily set missing');
    },
  };

  const dailyItems = {
    create(record: DailyItemRecord): void {
      db.prepare('INSERT INTO daily_items (daily_item_id, daily_set_id, observation_id, shop_id, item_id, rank, selection_group, status, reason, created_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(record.dailyItemId, record.dailySetId, record.observationId, record.shopId, record.itemId, record.rank, record.selectionGroup, record.status, record.reason ?? null, now(), record.removedAt ?? null);
    },
    markProductUsed(localDate: string, shopId: string, itemId: string): void {
      db.prepare(`UPDATE daily_items SET status = 'used' WHERE shop_id = ? AND item_id = ? AND status = 'selected'
        AND daily_set_id IN (SELECT daily_set_id FROM daily_sets WHERE local_date = ?)`)
        .run(shopId, itemId, localDate);
    },
    listForSet(dailySetId: string): DailyItemRecord[] {
      return (stmt('SELECT * FROM daily_items WHERE daily_set_id = ? AND included=1 ORDER BY rank').all(dailySetId) as Array<{
        daily_item_id: string; daily_set_id: string; observation_id: string; shop_id: string; item_id: string; rank: number;
        selection_group: DailyItemRecord['selectionGroup']; status: DailyItemRecord['status']; reason: string | null; removed_at: string | null;
      }>).map(row => ({ dailyItemId: row.daily_item_id, dailySetId: row.daily_set_id, observationId: row.observation_id,
        shopId: row.shop_id, itemId: row.item_id, rank: row.rank, selectionGroup: row.selection_group,
        status: row.status, reason: row.reason, removedAt: row.removed_at }));
    },
    reactivate(dailySetId: string, shopId: string, itemId: string, observationId: string, rank?: number): boolean {
      return (rank === undefined
        ? db.prepare("UPDATE daily_items SET included=1,observation_id=? WHERE daily_set_id=? AND shop_id=? AND item_id=? AND included=0 AND status='selected'")
          .run(observationId,dailySetId,shopId,itemId)
        : db.prepare("UPDATE daily_items SET included=1,observation_id=?,rank=? WHERE daily_set_id=? AND shop_id=? AND item_id=? AND included=0 AND status='selected'")
          .run(observationId,rank,dailySetId,shopId,itemId)
      ).changes === 1;
    },
    contains(dailySetId: string, shopId: string, itemId: string): boolean {
      return !!stmt('SELECT 1 FROM daily_items WHERE daily_set_id=? AND shop_id=? AND item_id=?').get(dailySetId,shopId,itemId);
    },
    nextRank(dailySetId: string): number {
      return (stmt('SELECT COALESCE(MAX(rank),0)+1 AS n FROM daily_items WHERE daily_set_id=?').get(dailySetId) as {n:number}).n;
    },
    removeSelected(dailyItemId: string, reason: string, at: string): void {
      const result = db.prepare("UPDATE daily_items SET status = 'removed', reason = ?, removed_at = ? WHERE daily_item_id = ? AND status = 'selected'")
        .run(reason, at, dailyItemId);
      if (result.changes !== 1) throw new Error('Daily item not removable');
    },
  };

  const shortlists = {
    create(record: ShortlistRecord): void {
      const timestamp = now();
      db.prepare('INSERT INTO shortlists (shortlist_id, observation_id, shop_id, item_id, note, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(record.shortlistId, record.observationId, record.shopId, record.itemId, record.note, record.status, timestamp, timestamp);
    },
    get(shopId: string, itemId: string): ShortlistRecord | undefined {
      const row = stmt('SELECT * FROM shortlists WHERE shop_id = ? AND item_id = ?').get(shopId, itemId) as
        { shortlist_id: string; observation_id: string; shop_id: string; item_id: string; note: string | null; status: ShortlistRecord['status'] } | undefined;
      return row ? { shortlistId: row.shortlist_id, observationId: row.observation_id, shopId: row.shop_id,
        itemId: row.item_id, note: row.note, status: row.status } : undefined;
    },
    list(limit = 100): ShortlistRecord[] {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid shortlist limit');
      return (stmt('SELECT * FROM shortlists ORDER BY updated_at DESC, shortlist_id DESC LIMIT ?').all(limit) as Array<{
        shortlist_id: string; observation_id: string; shop_id: string; item_id: string; note: string | null; status: ShortlistRecord['status'];
      }>).map(row => ({ shortlistId: row.shortlist_id, observationId: row.observation_id, shopId: row.shop_id,
        itemId: row.item_id, note: row.note, status: row.status }));
    },
    save(record: ShortlistRecord): void {
      const result = db.prepare('UPDATE shortlists SET observation_id = ?, note = ?, status = ?, updated_at = ? WHERE shop_id = ? AND item_id = ?')
        .run(record.observationId, record.note, record.status, now(), record.shopId, record.itemId);
      if (result.changes !== 1) throw new Error('Shortlist missing');
    },
  };

  const useEvents = {
    effectiveCount(shopId:string,itemId:string):number {
      return (stmt(`SELECT count(DISTINCT coalesce((SELECT 'cohort:'||c.daily_set_id FROM use_event_cohorts c WHERE c.use_event_id=u.use_event_id),(SELECT 'cohort:'||i.daily_set_id FROM daily_items i JOIN daily_sets d ON d.daily_set_id=i.daily_set_id
        WHERE i.observation_id=u.observation_id AND i.shop_id=u.shop_id AND i.item_id=u.item_id AND (u.idempotency_key LIKE 'studio-%' OR d.local_date=date(u.occurred_at,'+7 hours')) LIMIT 1),'event:'||u.use_event_id)) AS n
        FROM use_events u WHERE shop_id=? AND item_id=? AND event_kind='use' AND NOT EXISTS(SELECT 1 FROM use_events r WHERE r.shop_id=u.shop_id AND r.item_id=u.item_id AND r.event_kind='reversal' AND r.reverses_event_id=u.use_event_id)`).get(shopId,itemId) as {n:number}).n;
    },
    create(record: UseEventRecord): void {
      const timestamp = now();
      db.prepare('INSERT INTO use_events (use_event_id, observation_id, shop_id, item_id, event_kind, idempotency_key, reverses_event_id, reason, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(record.useEventId, record.observationId, record.shopId, record.itemId, record.eventKind, record.idempotencyKey, record.reversesEventId, record.reason, record.occurredAt, timestamp);
    },
    get(eventId: string): UseEventRecord | undefined {
      const row = stmt('SELECT * FROM use_events WHERE use_event_id = ?').get(eventId) as UseEventRow | undefined;
      return row ? toUseEvent(row) : undefined;
    },
    byAction(actionId: string): UseEventRecord | undefined {
      const row = stmt('SELECT * FROM use_events WHERE idempotency_key = ?').get(actionId) as UseEventRow | undefined;
      return row ? toUseEvent(row) : undefined;
    },
    reversalFor(eventId: string): UseEventRecord | undefined {
      const row = stmt("SELECT * FROM use_events WHERE event_kind = 'reversal' AND reverses_event_id = ? LIMIT 1").get(eventId) as UseEventRow | undefined;
      return row ? toUseEvent(row) : undefined;
    },
    listForProduct(shopId: string, itemId: string, limit = 100): UseEventRecord[] {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid use history limit');
      return (stmt('SELECT * FROM use_events WHERE shop_id = ? AND item_id = ? ORDER BY occurred_at DESC, created_at DESC, use_event_id DESC LIMIT ?')
        .all(shopId, itemId, limit) as UseEventRow[]).map(toUseEvent);
    },
    lastEffectiveUse(shopId: string, itemId: string): UseEventRecord | null {
      const row = stmt(`SELECT u.* FROM use_events u WHERE u.shop_id = ? AND u.item_id = ? AND u.event_kind = 'use'
        AND NOT EXISTS (SELECT 1 FROM use_events r WHERE r.shop_id = u.shop_id AND r.item_id = u.item_id AND r.event_kind = 'reversal' AND r.reverses_event_id = u.use_event_id)
        AND NOT(u.idempotency_key NOT LIKE 'studio-%' AND EXISTS(SELECT 1 FROM daily_items i JOIN daily_sets d ON d.daily_set_id=i.daily_set_id WHERE i.shop_id=u.shop_id AND i.item_id=u.item_id AND i.observation_id=u.observation_id AND d.local_date=date(u.occurred_at,'+7 hours'))
          AND EXISTS(SELECT 1 FROM use_events s WHERE s.shop_id=u.shop_id AND s.item_id=u.item_id AND s.observation_id=u.observation_id AND s.event_kind='use' AND s.idempotency_key LIKE 'studio-%' AND NOT EXISTS(SELECT 1 FROM use_events r WHERE r.shop_id=s.shop_id AND r.item_id=s.item_id AND r.reverses_event_id=s.use_event_id AND r.event_kind='reversal')))
        ORDER BY u.occurred_at DESC, u.created_at DESC, u.use_event_id DESC LIMIT 1`).get(shopId, itemId) as UseEventRow | undefined;
      return row ? toUseEvent(row) : null;
    },
  };

  const settings = {
    remove(key:string):void {db.prepare('DELETE FROM settings WHERE setting_key=?').run(key);},
    set(record: SettingRecord): void {
      db.transaction(()=>{const previous=record.key==='workspace:controls'?db.prepare('SELECT value_json FROM settings WHERE setting_key=?').get(record.key) as {value_json:string}|undefined:undefined;db.prepare(`INSERT INTO settings (setting_key, value_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`).run(record.key, json(record.value), now());if(record.key==='workspace:controls')captureCollectorControls(db,record.value,previous?parse<JsonObject>(previous.value_json):undefined);})();
    },
    get(key: string): SettingRecord | undefined {
      const row = stmt('SELECT setting_key, value_json FROM settings WHERE setting_key = ?').get(key) as { setting_key: string; value_json: string } | undefined;
      return row ? { key: row.setting_key, value: parse<JsonObject>(row.value_json) } : undefined;
    },
  };

  const backups = {
    create(record: BackupMetadataRecord): void {
      db.prepare('INSERT INTO backup_metadata (backup_id, path, sha256, schema_version, source_kind, integrity_status, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(record.backupId, record.path, record.sha256, record.schemaVersion, record.sourceKind, record.integrityStatus, now(), record.verifiedAt ?? null);
    },
  };

  const runtime = {
    get(jobId: string): RuntimeIngestState | undefined {
      const row = db.prepare('SELECT job_id, generation, attempt_id, token_hash, last_sequence, handshake_accepted FROM runtime_ingest_state WHERE job_id = ?')
        .get(jobId) as { job_id: string; generation: number; attempt_id: string; token_hash: string; last_sequence: number; handshake_accepted: number } | undefined;
      return row ? { jobId: row.job_id, generation: row.generation, attemptId: row.attempt_id, tokenHash: row.token_hash,
        lastSequence: row.last_sequence, handshakeAccepted: row.handshake_accepted === 1 } : undefined;
    },
    fence(record: RuntimeIngestState): void {
      db.prepare(`INSERT INTO runtime_ingest_state (job_id, generation, attempt_id, token_hash, last_sequence, handshake_accepted, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET generation = excluded.generation, attempt_id = excluded.attempt_id,
          token_hash = excluded.token_hash, last_sequence = excluded.last_sequence,
          handshake_accepted = excluded.handshake_accepted, updated_at = excluded.updated_at`)
        .run(record.jobId, record.generation, record.attemptId, record.tokenHash, record.lastSequence,
          record.handshakeAccepted ? 1 : 0, now());
    },
    receipt(jobId: string, generation: number, sequence: number): string | undefined {
      const row = db.prepare('SELECT event_hash FROM runtime_ingest_receipts WHERE job_id = ? AND generation = ? AND sequence = ?')
        .get(jobId, generation, sequence) as { event_hash: string } | undefined;
      return row?.event_hash;
    },
    commitReceipt(jobId: string, generation: number, sequence: number, eventHash: string): void {
      db.prepare('INSERT INTO runtime_ingest_receipts (job_id, generation, sequence, event_hash, committed_at) VALUES (?, ?, ?, ?, ?)')
        .run(jobId, generation, sequence, eventHash, now());
      const result = db.prepare('UPDATE runtime_ingest_state SET last_sequence = ?, updated_at = ? WHERE job_id = ? AND generation = ? AND last_sequence = ?')
        .run(sequence, now(), jobId, generation, sequence - 1);
      if (result.changes !== 1) throw new Error('Runtime progress fence changed');
    },
    markHandshake(jobId: string, generation: number): void {
      const result = db.prepare('UPDATE runtime_ingest_state SET handshake_accepted = 1, updated_at = ? WHERE job_id = ? AND generation = ? AND handshake_accepted = 0')
        .run(now(), jobId, generation);
      if (result.changes !== 1) throw new Error('Runtime handshake state changed');
    },
    setJobStatus(jobId: string, status: RoundStatus, at: string, reason: string | null = null): void {
      const result = db.prepare(`UPDATE jobs SET status = ?, started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at, ?) ELSE started_at END,
        finished_at = CASE WHEN ? IN ('complete','partial','paused','failed') THEN ? ELSE finished_at END,
        failure_reason = ?, updated_at = ? WHERE job_id = ?`)
        .run(status, status, at, status, at, reason, now(), jobId);
      if (result.changes !== 1) throw new Error('Runtime job missing');
    },
    setRoundStatus(roundId: string, status: RoundStatus, at: string): void {
      const result = db.prepare(`UPDATE rounds SET status = ?,
        started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at,
          (SELECT MIN(started_at) FROM jobs WHERE jobs.round_id = rounds.round_id), ?) ELSE started_at END,
        finished_at = CASE WHEN ? IN ('complete','partial','paused','failed') THEN ? ELSE NULL END,
        updated_at = ? WHERE round_id = ?`)
        .run(status, status, at, status, at, now(), roundId);
      if (result.changes !== 1) throw new Error('Runtime round missing');
    },
    allJobsComplete(roundId: string): boolean {
      const row = db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END) AS done FROM jobs WHERE round_id = ?")
        .get(roundId) as { total: number; done: number | null };
      return row.total > 0 && row.done === row.total;
    },
    saveStoreEnd(jobId: string, generation: number, end: RuntimeStoreEnd): void {
      db.prepare(`INSERT INTO runtime_store_ends (job_id, generation, status, reason, count, pages, target_met,
        catalog_exhausted, run_complete, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(jobId, generation, end.status, end.reason, end.count, end.pages,
          end.targetMet === undefined ? null : JSON.stringify(end.targetMet),
          end.catalogExhausted === undefined ? null : JSON.stringify(end.catalogExhausted),
          end.runComplete === undefined ? null : end.runComplete ? 1 : 0, now());
    },
    storeEnd(jobId: string): RuntimeStoreEnd | undefined {
      const row = db.prepare('SELECT status, reason, count, pages, target_met, catalog_exhausted, run_complete FROM runtime_store_ends WHERE job_id = ? ORDER BY generation DESC LIMIT 1')
        .get(jobId) as { status: RuntimeStoreEnd['status']; reason: string; count: number; pages: number;
          target_met: string | null; catalog_exhausted: string | null; run_complete: number | null } | undefined;
      return row ? { status: row.status, reason: row.reason, count: row.count, pages: row.pages,
        ...(row.target_met === null ? {} : { targetMet: JSON.parse(row.target_met) as boolean | 'unknown' }),
        ...(row.catalog_exhausted === null ? {} : { catalogExhausted: JSON.parse(row.catalog_exhausted) as boolean | 'unknown' }),
        ...(row.run_complete === null ? {} : { runComplete: row.run_complete === 1 }) } : undefined;
    },
    observationOrigin(observationId: string): { jobId: string; generation: number } | undefined {
      const row = db.prepare('SELECT job_id, generation FROM runtime_observation_origin WHERE observation_id = ?')
        .get(observationId) as { job_id: string; generation: number } | undefined;
      return row ? { jobId: row.job_id, generation: row.generation } : undefined;
    },
    saveObservationOrigin(observationId: string, jobId: string, generation: number): void {
      db.prepare('INSERT INTO runtime_observation_origin (observation_id, job_id, generation) VALUES (?, ?, ?)')
        .run(observationId, jobId, generation);
    },
    setAttemptStatus(attemptId: string, status: RoundStatus, at: string, failureReason?: string | null): void {
      const result = failureReason === undefined
        ? db.prepare(`UPDATE attempts SET status = ?, finished_at = CASE WHEN ? IN ('complete','partial','paused','failed') THEN ? ELSE finished_at END
          WHERE attempt_id = ?`).run(status, status, at, attemptId)
        : db.prepare(`UPDATE attempts SET status = ?, failure_reason = ?, finished_at = CASE WHEN ? IN ('complete','partial','paused','failed') THEN ? ELSE finished_at END
          WHERE attempt_id = ?`).run(status, failureReason, status, at, attemptId);
      if (result.changes !== 1) throw new Error('Runtime attempt missing');
    },
    attemptCount(jobId: string): number {
      const row = db.prepare('SELECT COUNT(*) AS count FROM attempts WHERE job_id = ?').get(jobId) as { count: number };
      return row.count;
    },
    observationCount(roundId: string, storeKey: string): number {
      const row = db.prepare('SELECT COUNT(*) AS count FROM observations WHERE round_id = ? AND store_key = ?')
        .get(roundId, storeKey) as { count: number };
      return row.count;
    },
  };


  const scanEvents = {
    append(event: ScanEventRecord): void {
      db.transaction(()=>{const result=db.prepare('INSERT OR IGNORE INTO runtime_scan_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(event.eventId,event.roundId,event.jobId,event.attemptId,event.at,event.level,event.code,event.phase,event.storeKey,event.detail);if(result.changes)captureCollectorPause(db,event);})();
    },
    page(roundId: string, limit = 50, cursor?: string): ScanEventRecord[] {
      if(!Number.isInteger(limit)||limit<1||limit>101)throw Error('Invalid log page size');
      if(!rounds.get(roundId))throw Error('Invalid log round');
      const position=cursor?db.prepare('SELECT at,event_id FROM runtime_scan_events WHERE event_id=? AND round_id=?').get(cursor,roundId) as {at:string;event_id:string}|undefined:undefined;
      if(cursor&&!position)throw Error('Invalid log cursor');
      const rows=position?db.prepare('SELECT * FROM runtime_scan_events WHERE round_id=? AND (at,event_id)>(?,?) ORDER BY at,event_id LIMIT ?').all(roundId,position.at,position.event_id,limit):db.prepare('SELECT * FROM runtime_scan_events WHERE round_id=? ORDER BY at,event_id LIMIT ?').all(roundId,limit);
      return (rows as Array<{event_id:string;round_id:string;job_id:string|null;attempt_id:string|null;at:string;level:ScanEventRecord['level'];code:string;phase:string;store_key:string|null;detail:string}>).map(row=>({eventId:row.event_id,roundId:row.round_id,jobId:row.job_id,attemptId:row.attempt_id,at:row.at,level:row.level,code:row.code,phase:row.phase,storeKey:row.store_key,detail:row.detail}));
    },
  };

  const catalog = {
    upsertFromObservation(record: ObservationRecord, extra?: { promptCategory?: string | null; promptCategorySource?: string | null }): { isNewFirstSeen: boolean } {
      if (!hasCatalogTable()) return { isNewFirstSeen: false };
      const existing = db.prepare('SELECT first_seen_at FROM product_catalog WHERE shop_id = ? AND item_id = ?').get(record.shopId, record.itemId) as { first_seen_at: string } | undefined;
      const isNewFirstSeen = !existing;
      const periodSold = typeof record.periodSold === 'number' && Number.isFinite(record.periodSold) ? Math.trunc(record.periodSold) : null;
      const isInStock = record.stock === undefined || record.stock === null ? null : (record.stock > 0 ? 1 : 0);
      const discoverySource: DiscoverySource = record.discoverySource ?? 'tracked_store';
      db.prepare(
        `INSERT INTO product_catalog (
          shop_id, item_id, store_key, discovery_source, first_seen_at, first_seen_round_id,
          latest_observation_id, latest_round_id, title, image_url, product_url, price, rating, rating_count,
          stock, is_in_stock, sales_value, sales_precision, sales_metric, period_sold, latest_posted_at,
          video_commission_rate_bps, seller_commission_rate_bps, default_commission_rate_bps,
          seller_commission_cap_thb, platform_commission_cap_thb, shopee_cat_id, category_path_json,
          shop_type, offer_id, prompt_category, prompt_category_source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop_id, item_id) DO UPDATE SET
          store_key = excluded.store_key,
          discovery_source = CASE WHEN product_catalog.discovery_source = 'tracked_store' AND excluded.discovery_source = 'affiliate_marketplace' THEN product_catalog.discovery_source ELSE excluded.discovery_source END,
          latest_observation_id = excluded.latest_observation_id,
          latest_round_id = excluded.latest_round_id,
          title = COALESCE(excluded.title, product_catalog.title),
          image_url = COALESCE(excluded.image_url, product_catalog.image_url),
          product_url = excluded.product_url,
          price = COALESCE(excluded.price, product_catalog.price),
          rating = COALESCE(excluded.rating, product_catalog.rating),
          rating_count = COALESCE(excluded.rating_count, product_catalog.rating_count),
          stock = COALESCE(excluded.stock, product_catalog.stock),
          is_in_stock = COALESCE(excluded.is_in_stock, product_catalog.is_in_stock),
          sales_value = excluded.sales_value,
          sales_precision = excluded.sales_precision,
          sales_metric = excluded.sales_metric,
          period_sold = COALESCE(excluded.period_sold, product_catalog.period_sold),
          latest_posted_at = COALESCE(excluded.latest_posted_at, product_catalog.latest_posted_at),
          video_commission_rate_bps = COALESCE(excluded.video_commission_rate_bps, product_catalog.video_commission_rate_bps),
          seller_commission_rate_bps = COALESCE(excluded.seller_commission_rate_bps, product_catalog.seller_commission_rate_bps),
          default_commission_rate_bps = COALESCE(excluded.default_commission_rate_bps, product_catalog.default_commission_rate_bps),
          seller_commission_cap_thb = COALESCE(excluded.seller_commission_cap_thb, product_catalog.seller_commission_cap_thb),
          platform_commission_cap_thb = COALESCE(excluded.platform_commission_cap_thb, product_catalog.platform_commission_cap_thb),
          shopee_cat_id = COALESCE(excluded.shopee_cat_id, product_catalog.shopee_cat_id),
          category_path_json = COALESCE(excluded.category_path_json, product_catalog.category_path_json),
          shop_type = COALESCE(excluded.shop_type, product_catalog.shop_type),
          offer_id = COALESCE(excluded.offer_id, product_catalog.offer_id),
          prompt_category = CASE WHEN product_catalog.prompt_category_source = 'manual' THEN product_catalog.prompt_category ELSE COALESCE(excluded.prompt_category, product_catalog.prompt_category) END,
          prompt_category_source = CASE WHEN product_catalog.prompt_category_source = 'manual' THEN product_catalog.prompt_category_source ELSE COALESCE(excluded.prompt_category_source, product_catalog.prompt_category_source) END,
          updated_at = excluded.updated_at`,
      ).run(
        record.shopId, record.itemId, record.storeKey, discoverySource, record.observedAt, record.roundId,
        record.observationId, record.roundId, record.title, record.imageUrl, record.productUrl, record.price, record.rating, record.ratingCount ?? null,
        record.stock ?? null, isInStock, record.salesValue, record.salesPrecision, record.salesMetric, periodSold, record.postedAt,
        record.videoCommissionRateBps ?? null, record.sellerCommissionRateBps ?? null, record.defaultCommissionRateBps ?? null,
        record.sellerCommissionCapThb ?? null, record.platformCommissionCapThb ?? null, record.shopeeCatId ?? null,
        record.categoryPath != null ? json(record.categoryPath) : null, record.shopType ?? null, record.offerId ?? null,
        extra?.promptCategory ?? null, extra?.promptCategorySource ?? null, record.observedAt,
      );
      return { isNewFirstSeen };
    },
    get(shopId: string, itemId: string): ProductCatalogRecord | undefined {
      if (!hasCatalogTable()) return undefined;
      const r = db.prepare('SELECT * FROM product_catalog WHERE shop_id = ? AND item_id = ?').get(shopId, itemId) as Record<string, unknown> | undefined;
      if (!r) return undefined;
      return {
        shopId: String(r.shop_id), itemId: String(r.item_id), storeKey: String(r.store_key),
        discoverySource: r.discovery_source as DiscoverySource,
        firstSeenAt: String(r.first_seen_at), firstSeenRoundId: String(r.first_seen_round_id),
        latestObservationId: String(r.latest_observation_id), latestRoundId: String(r.latest_round_id),
        title: (r.title as string | null) ?? null, imageUrl: (r.image_url as string | null) ?? null, productUrl: String(r.product_url),
        price: (r.price as number | null) ?? null, rating: (r.rating as number | null) ?? null, ratingCount: (r.rating_count as number | null) ?? null,
        stock: (r.stock as number | null) ?? null, isInStock: r.is_in_stock === null ? null : r.is_in_stock === 1,
        salesValue: (r.sales_value as number | null) ?? null, salesPrecision: r.sales_precision as SalesPrecision, salesMetric: r.sales_metric as SalesMetric,
        periodSold: (r.period_sold as number | null) ?? null, latestPostedAt: (r.latest_posted_at as string | null) ?? null,
        videoCommissionRateBps: (r.video_commission_rate_bps as number | null) ?? null,
        sellerCommissionRateBps: (r.seller_commission_rate_bps as number | null) ?? null,
        defaultCommissionRateBps: (r.default_commission_rate_bps as number | null) ?? null,
        sellerCommissionCapThb: (r.seller_commission_cap_thb as number | null) ?? null,
        platformCommissionCapThb: (r.platform_commission_cap_thb as number | null) ?? null,
        shopeeCatId: (r.shopee_cat_id as string | null) ?? null,
        categoryPath: r.category_path_json ? parse<string[]>(String(r.category_path_json)) : null,
        shopType: (r.shop_type as ShopType | null) ?? null, offerId: (r.offer_id as string | null) ?? null,
        promptCategory: (r.prompt_category as string | null) ?? null, promptCategorySource: (r.prompt_category_source as string | null) ?? null,
        latestV2Score: (r.latest_v2_score as number | null) ?? null, latestV2Tier: (r.latest_v2_tier as string | null) ?? null,
        latestEstCommThb: (r.latest_est_comm_thb as number | null) ?? null, updatedAt: String(r.updated_at),
      };
    },
    has(shopId: string, itemId: string): boolean {
      if (!hasCatalogTable()) return false;
      return Boolean(db.prepare('SELECT 1 FROM product_catalog WHERE shop_id = ? AND item_id = ?').get(shopId, itemId));
    },
    setManualCategory(shopId: string, itemId: string, category: string | null, at = now()): boolean {
      if (!hasCatalogTable()) return false;
      if (!this.has(shopId, itemId)) {
        const latest = observations.latestForProduct(shopId, itemId);
        if (!latest) return false;
        this.upsertFromObservation(latest);
      }
      const res = category === null
        ? db.prepare('UPDATE product_catalog SET prompt_category = NULL, prompt_category_source = NULL, updated_at = ? WHERE shop_id = ? AND item_id = ?').run(at, shopId, itemId)
        : db.prepare("UPDATE product_catalog SET prompt_category = ?, prompt_category_source = 'manual', updated_at = ? WHERE shop_id = ? AND item_id = ?").run(category, at, shopId, itemId);
      return res.changes === 1;
    },
    updateV2Score(
      shopId: string,
      itemId: string,
      score: number | null,
      tier: string | null,
      estCommThb: number | null,
      category?: { category: string; source: string } | undefined,
    ): void {
      if (!hasCatalogTable()) return;
      if (category) {
        db.prepare(
          `UPDATE product_catalog
           SET latest_v2_score = ?,
               latest_v2_tier = ?,
               latest_est_comm_thb = ?,
               prompt_category = CASE WHEN prompt_category_source = 'manual' THEN prompt_category ELSE ? END,
               prompt_category_source = CASE WHEN prompt_category_source = 'manual' THEN prompt_category_source ELSE ? END,
               updated_at = ?
           WHERE shop_id = ? AND item_id = ?`,
        ).run(score, tier, estCommThb, category.category, category.source, now(), shopId, itemId);
      } else {
        db.prepare(
          'UPDATE product_catalog SET latest_v2_score = ?, latest_v2_tier = ?, latest_est_comm_thb = ?, updated_at = ? WHERE shop_id = ? AND item_id = ?',
        ).run(score, tier, estCommThb, now(), shopId, itemId);
      }
    },
    listMap(): Map<string, ProductCatalogRecord> {
      const map = new Map<string, ProductCatalogRecord>();
      if (!hasCatalogTable()) return map;
      const rows = db.prepare('SELECT * FROM product_catalog').all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const entry: ProductCatalogRecord = {
          shopId: String(r.shop_id), itemId: String(r.item_id), storeKey: String(r.store_key),
          discoverySource: r.discovery_source as DiscoverySource,
          firstSeenAt: String(r.first_seen_at), firstSeenRoundId: String(r.first_seen_round_id),
          latestObservationId: String(r.latest_observation_id), latestRoundId: String(r.latest_round_id),
          title: (r.title as string | null) ?? null, imageUrl: (r.image_url as string | null) ?? null, productUrl: String(r.product_url),
          price: (r.price as number | null) ?? null, rating: (r.rating as number | null) ?? null, ratingCount: (r.rating_count as number | null) ?? null,
          stock: (r.stock as number | null) ?? null, isInStock: r.is_in_stock === null ? null : r.is_in_stock === 1,
          salesValue: (r.sales_value as number | null) ?? null, salesPrecision: r.sales_precision as SalesPrecision, salesMetric: r.sales_metric as SalesMetric,
          periodSold: (r.period_sold as number | null) ?? null, latestPostedAt: (r.latest_posted_at as string | null) ?? null,
          videoCommissionRateBps: (r.video_commission_rate_bps as number | null) ?? null,
          sellerCommissionRateBps: (r.seller_commission_rate_bps as number | null) ?? null,
          defaultCommissionRateBps: (r.default_commission_rate_bps as number | null) ?? null,
          sellerCommissionCapThb: (r.seller_commission_cap_thb as number | null) ?? null,
          platformCommissionCapThb: (r.platform_commission_cap_thb as number | null) ?? null,
          shopeeCatId: (r.shopee_cat_id as string | null) ?? null,
          categoryPath: r.category_path_json ? parse<string[]>(String(r.category_path_json)) : null,
          shopType: (r.shop_type as ShopType | null) ?? null, offerId: (r.offer_id as string | null) ?? null,
          promptCategory: (r.prompt_category as string | null) ?? null, promptCategorySource: (r.prompt_category_source as string | null) ?? null,
          latestV2Score: (r.latest_v2_score as number | null) ?? null, latestV2Tier: (r.latest_v2_tier as string | null) ?? null,
          latestEstCommThb: (r.latest_est_comm_thb as number | null) ?? null, updatedAt: String(r.updated_at),
        };
        map.set(`${entry.shopId}:${entry.itemId}`, entry);
      }
      return map;
    },
  };

  const discoveries = {
    record(entry: StoreDiscoveryRecord): void {
      if (!hasDiscoveriesTable()) return;
      db.prepare(
        `INSERT INTO scan_store_discoveries (round_id, store_key, is_baseline_scan, total_scanned, new_first_seen_count, newly_posted_24h_count, new_extracomm_count, new_item_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(round_id, store_key) DO UPDATE SET
           is_baseline_scan = excluded.is_baseline_scan,
           total_scanned = excluded.total_scanned,
           new_first_seen_count = excluded.new_first_seen_count,
           newly_posted_24h_count = excluded.newly_posted_24h_count,
           new_extracomm_count = excluded.new_extracomm_count,
           new_item_ids_json = excluded.new_item_ids_json,
           created_at = excluded.created_at`,
      ).run(
        entry.roundId, entry.storeKey, entry.isBaselineScan ? 1 : 0, entry.totalScanned,
        entry.newFirstSeenCount, entry.newlyPosted24hCount, entry.newExtraCommCount, json(entry.newItemIds), entry.createdAt,
      );
    },
    forRound(roundId: string): StoreDiscoveryRecord[] {
      if (!hasDiscoveriesTable()) return [];
      const rows = db.prepare('SELECT * FROM scan_store_discoveries WHERE round_id = ? ORDER BY store_key').all(roundId) as Array<Record<string, unknown>>;
      return rows.map(r => ({
        roundId: String(r.round_id), storeKey: String(r.store_key), isBaselineScan: r.is_baseline_scan === 1,
        totalScanned: Number(r.total_scanned), newFirstSeenCount: Number(r.new_first_seen_count),
        newlyPosted24hCount: Number(r.newly_posted_24h_count), newExtraCommCount: Number(r.new_extracomm_count),
        newItemIds: parse<string[]>(String(r.new_item_ids_json)), createdAt: String(r.created_at),
      }));
    },
    latestByStore(): Map<string, StoreDiscoveryRecord> {
      const map = new Map<string, StoreDiscoveryRecord>();
      if (!hasDiscoveriesTable()) return map;
      const rows = db.prepare(
        `SELECT d.* FROM scan_store_discoveries d
         JOIN (SELECT store_key, MAX(created_at) AS max_at FROM scan_store_discoveries GROUP BY store_key) m
           ON m.store_key = d.store_key AND m.max_at = d.created_at`,
      ).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        map.set(String(r.store_key), {
          roundId: String(r.round_id), storeKey: String(r.store_key), isBaselineScan: r.is_baseline_scan === 1,
          totalScanned: Number(r.total_scanned), newFirstSeenCount: Number(r.new_first_seen_count),
          newlyPosted24hCount: Number(r.newly_posted_24h_count), newExtraCommCount: Number(r.new_extracomm_count),
          newItemIds: parse<string[]>(String(r.new_item_ids_json)), createdAt: String(r.created_at),
        });
      }
      return map;
    },
    newOnBangkokDate(localDate: string): StoreDiscoveryRecord[] {
      if (!hasDiscoveriesTable()) return [];
      const rows = db.prepare(
        "SELECT * FROM scan_store_discoveries WHERE is_baseline_scan = 0 AND date(created_at, '+7 hours') = ? ORDER BY new_first_seen_count DESC, store_key",
      ).all(localDate) as Array<Record<string, unknown>>;
      return rows.map(r => ({
        roundId: String(r.round_id), storeKey: String(r.store_key), isBaselineScan: false,
        totalScanned: Number(r.total_scanned), newFirstSeenCount: Number(r.new_first_seen_count),
        newlyPosted24hCount: Number(r.newly_posted_24h_count), newExtraCommCount: Number(r.new_extracomm_count),
        newItemIds: parse<string[]>(String(r.new_item_ids_json)), createdAt: String(r.created_at),
      }));
    },
  };

  return { scanEvents, stores, cohorts, rounds, jobs, attempts, observations, scoreVersions, scoreProjections, dailySets, dailyItems, shortlists, useEvents, settings, backups, runtime, catalog, discoveries };
}

export type Repositories = ReturnType<typeof createRepositories>;
