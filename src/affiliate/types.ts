export const MICRO_BAHT_SCALE = 100_000;
export const BANGKOK_OFFSET_MS = 7 * 3600 * 1000;
export const MAX_COOKIE_INPUT_BYTES = 128 * 1024;

export type AffiliateAccountOrigin = 'v2' | 'external';
export type AffiliateSessionStatus = 'not_configured' | 'connected' | 'expired' | 'captcha' | 'mismatch' | 'error';
export type TrafficScope = 'shopee_video' | 'all_affiliate';
export type DateBasis = 'purchase_time' | 'complete_time';
export type AccountGroupFilter = 'all' | 'v2' | 'external';
export type DashboardPeriod = 'today' | 'yesterday' | '7d' | '30d' | 'this_month' | 'custom';
export type OrderStatusFilter = 'all' | 'pending' | 'completed' | 'cancelled';
export type AttributionFilter = 'all' | 'direct' | 'indirect';
export type SyncTriggerKind = 'manual' | 'scheduled' | 'verify';
export type SyncAccountState = 'QUEUED' | 'SYNCING' | 'DONE' | 'EXPIRED' | 'CAPTCHA' | 'ERROR';
export type LinkEvidence = 'exact_username_match' | 'operator_confirmed' | 'v2_seed';

export function isValidAutoSyncTimeIct(value: string): boolean {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return false;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return minutes > 30;
}

export interface SyncSettings {
  autoSyncEnabled: boolean;
  autoSyncTimeIct: string;
  initialLookbackDays: 30;
  refreshLookbackDays: 14;
  revision: number;
}

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  autoSyncEnabled: false,
  autoSyncTimeIct: '06:30',
  initialLookbackDays: 30,
  refreshLookbackDays: 14,
  revision: 1,
};

export interface AffiliateAccount {
  affiliateAccountId: string;
  accountOrigin: AffiliateAccountOrigin;
  shopeeAffiliateId: string | null;
  shopeeUserId: string | null;
  verifiedUsername: string | null;
  displayLabel: string;
  cookieConfigured: boolean;
  cookieSha256Prefix: string | null;
  cookieUpdatedAt: string | null;
  sessionStatus: AffiliateSessionStatus;
  checkoutCapMicro: number | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  archived: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface AffiliateAccountChannelLink {
  linkId: string;
  affiliateAccountId: string;
  channelId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  linkEvidence: LinkEvidence;
  createdAt: string;
}

export interface AffiliateSyncRun {
  runId: string;
  operationId: string;
  affiliateAccountId: string;
  sourceKind: string;
  triggerKind: SyncTriggerKind;
  rangeFrom: string;
  rangeTo: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  checkoutsUpserted: number;
  ordersUpserted: number;
  itemsUpserted: number;
  clicksCounted: number;
  validationsUpserted: number;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface SyncAccountProgress {
  affiliateAccountId: string;
  displayLabel: string;
  state: SyncAccountState;
  lookbackDays: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  checkoutsUpserted: number;
  ordersUpserted: number;
  itemsUpserted: number;
  clicksCounted: number;
  validationsUpserted: number;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface SyncOperationProgress {
  operationId: string;
  triggerKind: SyncTriggerKind;
  status: 'RUNNING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS';
  startedAt: string;
  finishedAt: string | null;
  currentAccountId: string | null;
  accounts: SyncAccountProgress[];
}

export interface CoverageMeta {
  coveredAccounts: number;
  totalAccounts: number;
  missingAccountIds: string[];
  expiredAccountIds: string[];
  captchaAccountIds: string[];
  oldestSyncAt: string | null;
  newestDataDate: string | null;
  comparableRanking: boolean;
}

export interface DashboardQuery {
  period: DashboardPeriod;
  from?: string | undefined;
  to?: string | undefined;
  trafficScope: TrafficScope;
  dateBasis: DateBasis;
  accountGroup: AccountGroupFilter;
  accountId?: string | undefined;
}

export interface OrdersQuery extends DashboardQuery {
  status: OrderStatusFilter;
  attributionType: AttributionFilter;
  shopId?: string | undefined;
  search?: string | undefined;
  offset: number;
  limit: number;
}

export interface ProductsQuery extends DashboardQuery {
  view: 'products' | 'stores';
  offset: number;
  limit: number;
}

export interface ValidationsQuery extends DashboardQuery {
  month?: string | undefined;
  offset: number;
  limit: number;
}

export interface OverviewDailyPoint {
  date: string;
  commissionMicro: number | null;
  completedCommissionMicro: number | null;
  pendingCommissionMicro: number | null;
  orders: number | null;
  clicks: number | null;
}

export interface OverviewAccountRow {
  affiliateAccountId: string;
  accountOrigin: AffiliateAccountOrigin;
  displayLabel: string;
  verifiedUsername: string | null;
  channelId: string | null;
  channelState: string | null;
  archived: boolean;
  sessionStatus: AffiliateSessionStatus;
  cookieConfigured: boolean;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  shopeeVideoCommissionMicro: number | null;
  allAffiliateCommissionMicro: number | null;
  selectedCommissionMicro: number | null;
  ordersCount: number | null;
  gmvMicro: number | null;
  clicksCount: number | null;
  clicksPartial: boolean;
  sentClips: number | null;
  bahtPerSentClip: number | null;
}

export interface OverviewResponse {
  revision: string;
  range: { from: string; to: string; period: DashboardPeriod; dateBasis: DateBasis; trafficScope: TrafficScope; accountGroup: AccountGroupFilter };
  coverage: CoverageMeta;
  kpis: {
    estimatedCommissionMicro: number | null;
    completedCommissionMicro: number | null;
    pendingCommissionMicro: number | null;
    cancelledCommissionMicro: number | null;
    baseCommissionMicro: number | null;
    xtraCommissionMicro: number | null;
    ordersCount: number | null;
    completedOrdersCount: number | null;
    pendingOrdersCount: number | null;
    cancelledOrdersCount: number | null;
    gmvMicro: number | null;
    clicksCount: number | null;
    clicksPartial: boolean;
    orderRatePercent: number | null;
    v2SentClips: number | null;
    v2CommissionMicro: number | null;
    bahtPerSentClip: number | null;
  };
  daily: OverviewDailyPoint[];
  accounts: OverviewAccountRow[];
}

export interface OrderItemRow {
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
  matchedV2Clip: {
    jobId: string;
    packageId: string | null;
    channelId: string;
    localDate: string | null;
    proofLabel: 'ตรงช่อง + สินค้า';
  } | null;
}

export interface OrderLevelRow {
  orderId: string;
  orderSn: string | null;
  orderStatus: string | null;
  cancelReason: string | null;
  completeTime: number | null;
  completeLocalDate: string | null;
  items: OrderItemRow[];
}

export interface CheckoutOrderRow {
  affiliateAccountId: string;
  accountLabel: string;
  accountOrigin: AffiliateAccountOrigin;
  verifiedUsername: string | null;
  checkoutId: string;
  purchaseTime: number | null;
  purchaseLocalDate: string | null;
  checkoutCompleteTime: number | null;
  completeLocalDate: string | null;
  checkoutStatus: string | null;
  internalSource: string | null;
  trafficScope: string;
  attributionType: number | null;
  estimatedTotalCommissionMicro: number | null;
  affiliateNetCommissionMicro: number | null;
  totalBrandCommissionMicro: number | null;
  grossCommissionMicro: number | null;
  isShopeeCapped: boolean;
  estimatedValidationMonth: string | null;
  orders: OrderLevelRow[];
}

export interface OrdersResponse {
  revision: string;
  range: { from: string; to: string; period: DashboardPeriod; dateBasis: DateBasis; trafficScope: TrafficScope; accountGroup: AccountGroupFilter };
  coverage: CoverageMeta;
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  rows: CheckoutOrderRow[];
}

export type HaloClassification = 'direct_hit' | 'same_shop_spillover' | 'cross_shop_halo';

export interface ProductRoiRow {
  shopId: string;
  shopName: string | null;
  itemId: string;
  itemName: string | null;
  imgCode: string | null;
  ordersCount: number;
  qty: number;
  gmvMicro: number;
  baseCommissionMicro: number;
  xtraCommissionMicro: number;
  totalItemCommissionMicro: number;
  classification: HaloClassification;
  v2SentClips: number;
  sniperScore: number | null;
  scoreKind: 'measured' | 'policy' | 'unknown';
  scoreVersion: string | null;
  trackedStoreKey: string | null;
}

export interface StoreRoiRow {
  shopId: string;
  shopName: string | null;
  trackedStoreKey: string | null;
  trackedInV2: boolean;
  distinctItems: number;
  ordersCount: number;
  qty: number;
  gmvMicro: number;
  baseCommissionMicro: number;
  xtraCommissionMicro: number;
  totalItemCommissionMicro: number;
  v2SentClips: number;
}

export interface ProductsResponse {
  revision: string;
  range: { from: string; to: string; period: DashboardPeriod; dateBasis: DateBasis; trafficScope: TrafficScope; accountGroup: AccountGroupFilter };
  coverage: CoverageMeta;
  view: 'products' | 'stores';
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  scoreNote: string;
  classificationSummary: {
    directHitCommissionMicro: number;
    sameShopSpilloverCommissionMicro: number;
    crossShopHaloCommissionMicro: number;
  };
  products: ProductRoiRow[];
  stores: StoreRoiRow[];
}

export interface ValidationMonthSummary {
  estimatedValidationMonth: string;
  checkoutsCount: number;
  validatedCount: number;
  pendingCount: number;
  cancelledCount: number;
  estimatedTotalCommissionMicro: number;
  affiliateNetCommissionMicro: number;
  totalBrandCommissionMicro: number;
}

export interface ValidationAccountSummary {
  affiliateAccountId: string;
  displayLabel: string;
  accountOrigin: AffiliateAccountOrigin;
  verifiedUsername: string | null;
  checkoutsCount: number;
  estimatedTotalCommissionMicro: number;
  affiliateNetCommissionMicro: number;
  totalBrandCommissionMicro: number;
}

export interface ValidationDetailRow {
  affiliateAccountId: string;
  displayLabel: string;
  accountOrigin: AffiliateAccountOrigin;
  checkoutId: string;
  purchaseTime: number | null;
  checkoutCompleteTime: number | null;
  checkoutStatus: string | null;
  internalSource: string | null;
  trafficScope: string;
  estimatedValidationMonth: string | null;
  validationCycle: string | null;
  estimatedTotalCommissionMicro: number | null;
  affiliateNetCommissionMicro: number | null;
  totalBrandCommissionMicro: number | null;
  orderCount: number;
  orderSnSample: string | null;
}

export interface ValidationResponse {
  revision: string;
  range: { from: string; to: string; period: DashboardPeriod; dateBasis: DateBasis; trafficScope: TrafficScope; accountGroup: AccountGroupFilter };
  coverage: CoverageMeta;
  disclosure: string;
  months: ValidationMonthSummary[];
  byAccount: ValidationAccountSummary[];
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  rows: ValidationDetailRow[];
}

export interface ConnectionAccountItem extends AffiliateAccount {
  channelId: string | null;
  channelState: string | null;
  channelPublishingAccountId: string | null;
  deviceId: string | null;
  recentRuns: AffiliateSyncRun[];
}

export interface ConnectionsResponse {
  revision: string;
  coverage: CoverageMeta;
  syncSettings: SyncSettings;
  activeSync: SyncOperationProgress | null;
  backupDisclosure: string;
  accounts: ConnectionAccountItem[];
}

export class AffiliateError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = 'AffiliateError';
  }
}

export function normalizeUsername(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/^@+/, '').toLowerCase();
}

export function bangkokToday(now = new Date()): string {
  return new Date(now.getTime() + BANGKOK_OFFSET_MS).toISOString().slice(0, 10);
}

export function bangkokTimeIct(now = new Date()): string {
  return new Date(now.getTime() + BANGKOK_OFFSET_MS).toISOString().slice(11, 16);
}

export function bangkokDateFromUnixSec(sec: number | null | undefined): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return null;
  const ms = sec > 1e12 ? sec : sec * 1000;
  return new Date(ms + BANGKOK_OFFSET_MS).toISOString().slice(0, 10);
}

export function isValidIsoDate(value: string | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function addBangkokDays(isoDate: string, deltaDays: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

export function bangkokDayRangeUnixSec(isoDate: string): { startSec: number; endSec: number } {
  const startMs = Date.parse(`${isoDate}T00:00:00+07:00`);
  const endMs = Date.parse(`${isoDate}T23:59:59+07:00`);
  return { startSec: Math.floor(startMs / 1000), endSec: Math.floor(endMs / 1000) };
}

export function enumerateBangkokDates(from: string, to: string): string[] {
  const dates: string[] = [];
  let cursor = from;
  while (cursor <= to && dates.length < 400) {
    dates.push(cursor);
    cursor = addBangkokDays(cursor, 1);
  }
  return dates;
}

export function resolveDashboardDateRange(
  period: DashboardPeriod,
  from?: string,
  to?: string,
  now = new Date(),
): { from: string; to: string; dates: string[] } {
  const today = bangkokToday(now);
  let resolvedFrom = today;
  let resolvedTo = today;
  if (period === 'today') {
    resolvedFrom = today;
    resolvedTo = today;
  } else if (period === 'yesterday') {
    const y = addBangkokDays(today, -1);
    resolvedFrom = y;
    resolvedTo = y;
  } else if (period === '7d') {
    resolvedFrom = addBangkokDays(today, -6);
    resolvedTo = today;
  } else if (period === '30d') {
    resolvedFrom = addBangkokDays(today, -29);
    resolvedTo = today;
  } else if (period === 'this_month') {
    resolvedFrom = `${today.slice(0, 7)}-01`;
    resolvedTo = today;
  } else {
    if (!isValidIsoDate(from) || !isValidIsoDate(to) || from > to) {
      throw new AffiliateError(400, 'INVALID_DATE_RANGE', 'ช่วงวันที่ไม่ถูกต้อง');
    }
    const diffDays = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
    if (diffDays > 366) {
      throw new AffiliateError(400, 'DATE_RANGE_TOO_LARGE', 'ช่วงวันที่ต้องไม่เกิน 366 วัน');
    }
    resolvedFrom = from;
    resolvedTo = to;
  }
  return { from: resolvedFrom, to: resolvedTo, dates: enumerateBangkokDates(resolvedFrom, resolvedTo) };
}
