import {invalidateApiReads} from './read-resources.js';

export type PromptCategory =
  | 'FASHION_FOOTWEAR'
  | 'FASHION_APPAREL_BAGS'
  | 'BEAUTY_CARE'
  | 'GADGET_TECH'
  | 'HOME_LIVING'
  | 'FOOD_CONSUMABLE'
  | 'GENERAL';

export type PromptCategorySource = 'manual' | 'shopee_catid' | 'keyword' | 'store_default' | 'fallback';

export interface PromptCategoryMeta {
  id: PromptCategory;
  label: string;
  shortLabel: string;
  icon: 'footwear' | 'apparel' | 'beauty' | 'gadget' | 'home' | 'food' | 'general';
}

export interface CategoryClassificationResult {
  category: PromptCategory;
  source: PromptCategorySource;
  label: string;
}

export interface ScoreV2Weights {
  commission: number;
  momentum: number;
  newness: number;
  trust: number;
  roi: number;
}

export interface ScoreV2HardGates {
  minCommissionRateBps: number;
  minEstCommThb: number;
  minPrice: number | null;
  maxPrice: number | null;
  minRating: number | null;
  requireInStock: boolean;
}

export type ScoreV2PresetId = 'balanced' | 'high_commission' | 'new_drop_hunter' | 'proven_winner';

export interface ScoreV2Preset {
  id: ScoreV2PresetId;
  label: string;
  description: string;
  weights: ScoreV2Weights;
  newProductPercent: number;
  hardGates: ScoreV2HardGates;
}

export interface CommissionEconomics {
  price: number | null;
  platformRateBps: number | null;
  videoSellerRateBps: number | null;
  effectiveRateBps: number | null;
  platformCapThb: number;
  sellerCapThb: number | null;
  platformCommThb: number | null;
  sellerCommThb: number | null;
  estCommThb: number | null;
  isPlatformCapped: boolean;
  isSellerCapped: boolean;
}

export interface AffiliateProductRoi {
  orders: number;
  completedOrders: number;
  cancelledOrders: number;
  pendingOrders: number;
  netCommissionThb: number;
  cancelRate: number;
}

export interface ScoreV2Result {
  version: 'sniper-v2';
  score: number;
  tier: 'S' | 'A' | 'B' | 'C' | 'D';
  pillars: Record<keyof ScoreV2Weights, number | null>;
  weights: ScoreV2Weights;
  availableWeight: number;
  availablePillars: number;
  totalPillars: 5;
  confidence: string;
  missingPillars: Array<keyof ScoreV2Weights>;
  economics: CommissionEconomics;
  deltas: { previous: number | null; current: number | null; sold30d: number | null };
  affiliateRoi: AffiliateProductRoi | null;
  hardGateFailures: string[];
  passesHardGates: boolean;
  hot: boolean;
  breakout: boolean;
  complete: boolean;
  reasons: string[];
  quality: Record<string, string | number | boolean | null>;
}

export interface Store { key: string; name: string; url: string; shopId: string | null; limit: number; traits: string[] }
export interface StoreHybridConfig {
  storeKey: string;
  trackingMode: 'tracked' | 'marketplace_discovered' | 'archived';
  defaultPromptCategory: string | null;
  baselinePages: number;
  dailyPages: number;
  baselineCompletedAt: string | null;
  watchIntraday: boolean;
}
export type ScanCooldownMode = 'off' | '30-60' | '60-120' | '120-300';
export type ScanCoverageMode = 'legacy_rotation' | 'all_waves';
export interface ScanPolicySummary {
  maxStoresPerDay: number;
  cooldownMode: ScanCooldownMode;
  rotationCursor: number;
  enabledCount: number;
  todayQueueCount: number;
  waitingCount: number;
  disabledStoreKeys?: string[];
  coverageMode?: ScanCoverageMode;
  maxRequestsPerScoutWave?: number;
  waveCooldownMinutes?: number;
  storefrontItemsPerPage?: 30 | 60;
}
export interface ActiveScanCooldown {
  mode: ScanCooldownMode;
  totalMs: number;
  startedAt: string;
  endsAt: string;
  nextStoreKey: string;
}
export type StoreWorkspace=ReturnType<ReturnType<typeof import('../../src/core/store-workspace.js').createStoreWorkspace>['read']>;
export type StoreOperation=Omit<import('../../src/stores/onboarding.js').StoreOnboarding,'input'>;
export interface OnboardingLastError { id: string; storeName: string; url: string; reason: string; message: string; at: string }
export interface StoreRemoval {store:Store;active:boolean;counts:{observations:number;scanJobs:number};token:string;content:{jobs:number;clips:number}|null}
export interface Round { roundId: string; slot: string | null; purpose: string; status: string; startedAt: string | null;
  finishedAt: string | null; failureReason: string | null }
export interface Job { jobId: string; storeKey: string; status: string; observationCount: number; failureReason?: string | null; startedAt?: string | null }
export interface ScanRecoveryState {phase:string;canRetry:boolean;canResume?:boolean;resumeAttempts?:number;retryStoreKeys:string[];skippedStoreKeys?:string[];fence:string|null;completedStores:number;totalStores:number;autoRecoveryUsed:string[]}
export interface ScanEvent {eventId:string;roundId:string;storeKey:string|null;at:string;level:string;code:string;phase:string;detail:string}
export interface Product { observationId: string; roundId: string; storeKey: string; shopId: string; itemId: string;
  title: string | null; imageUrl: string | null; productUrl: string; observedAt: string; postedAt: string | null;
  firstSeenAt: string | null; salesValue: number | null; salesRaw: string | number | null;
  salesPrecision: 'exact' | 'rounded' | 'unknown'; salesMetric: string; salesSource: string; dateStatus: string;
  price: number | null; rating: number | null;
  discoverySource?: 'tracked_store' | 'affiliate_marketplace' | 'intraday_watch' | null;
  videoCommissionRateBps?: number | null;
  sellerCommissionRateBps?: number | null;
  defaultCommissionRateBps?: number | null;
  sellerCommissionCapThb?: number | null;
  platformCommissionCapThb?: number | null;
  stock?: number | null;
  ratingCount?: number | null;
  shopeeCatId?: string | null;
  categoryPath?: string[] | null;
  shopType?: 'mall' | 'preferred_plus' | 'preferred' | 'standard' | null;
  periodSold?: string | number | null;
}
export interface DailyItem { dailyItemId: string; observationId: string; shopId: string; itemId: string; rank: number;
  selectionGroup: 'new' | 'accelerating' | 'used' | 'all'; status: 'selected' | 'used' | 'removed' }
export interface Daily { localDate: string; targetCount: number; selectedCount: number; status: string; items: DailyItem[];
  lockedKeys?: string[]; pinnedKeys?: string[]; excludedKeys?: string[]; productionLockedKeys?: string[];
  readiness?: { state: string; sourceRoundId: string | null; sourceDate: string | null; roundStatus: string | null;
    completedStores: number; totalStores: number; pendingStores: Array<{storeKey: string; name: string; status: string; reason: string | null}> };
  refresh?: { outcome: 'updated' | 'unchanged' | 'blocked'; addedCount: number } }
export interface Score { score: number | null; components: Record<string, unknown>; quality: Record<string, unknown>;
  scoredAt: string; scoreVersionId: string }
export interface Settings { dailyTarget: number; scheduleHours: number[] }
export interface PolicyDraft {
  formulaVersion?: 'sniper-v1' | 'sniper-v2' | undefined;
  weights: { store: number; live: number; acceleration: number; freshness: number };
  v2Weights?: ScoreV2Weights | undefined;
  v2Preset?: ScoreV2PresetId | null | undefined;
  hardGates?: ScoreV2HardGates | undefined;
  cooldownHours: number;
  maxUseCycles: number | null;
  newProductPercent?: number | null | undefined;
}
export interface ScorePolicy extends Omit<PolicyDraft, 'formulaVersion'> { policyId: string; revision: number; effectiveLocalDate: string; formulaVersion: string }
export interface PolicyState {
  revision: number;
  active: ScorePolicy;
  pending: ScorePolicy | null;
  history: Array<ScorePolicy & { cancelled: boolean }>;
  presets?: ScoreV2Preset[];
  defaultV2?: ScorePolicy;
}
export interface ProductScore {
  version?: 'sniper-v1' | 'sniper-v2';
  score: number;
  components: Record<'store' | 'live' | 'acceleration' | 'freshness', number | null>;
  quality?: Record<string, unknown>;
  reasons: string[];
  complete: boolean;
  hot: boolean;
  deltas: { previous: number | null; current: number | null };
  v2?: ScoreV2Result;
}
export interface ProductInsightItem {
  product: Product & { storeName: string };
  score: ProductScore | null;
  scoreV2?: ScoreV2Result;
  category?: CategoryClassificationResult;
  economics?: CommissionEconomics;
  affiliateRoi?: AffiliateProductRoi | null;
  discoveredAt?: string;
  isNewToday?: boolean;
  policy: ScorePolicy;
  selectionScore: { policy: ScorePolicy; result: ProductScore; selectedAt: string } | null;
  selected: boolean;
  eligible: boolean;
  rank: number | null;
  dailyStatus?: string | null;
  usedToday?: boolean;
  reasons: string[];
  group: string;
  quality: string;
  useCycles: number;
  reuseCycles: number;
  lastUsedAt: string | null;
  cooldownUntil: string | null;
  salesDelta: number | null;
  content: { sentCount: number; legacyPublishedCount: number; byChannel: Array<{ channelId: string; sentCount: number }>; jobCount: number } | null;
}
export interface ProductReadPage { items: ProductInsightItem[]; total: number; summary: { scanned: number; eligible: number; selected: number; waiting: number }; nextCursor: string | null; updatedAt: string; contentAvailable: boolean }
export interface PolicyPreview { allocation?: { target: number; newTarget?: number; reuseTarget?: number; availableNew: number; availableReuse: number; projectedNew: number; projectedReuse: number; shortage: number }; before: ProductReadPage; after: ProductReadPage; comparisons: Array<{ observationId: string; beforeScore: number | null; beforeRank: number | null; afterRank: number | null; beforeEligible: boolean; afterEligible: boolean; beforeReason: string | null; afterReason: string | null }> }
export interface ProductInsightData { item: ProductInsightItem; observations: Array<Product & { purpose: string; salesDelta: number | null }>; observationCount: number; nextObservationCursor: string | null; useHistory: Array<UseEvent & { source: 'studio' | 'manual' }>; useEventCount: number; nextUseCursor: string | null; content: { sentCount: number; legacyPublishedCount: number; unknownCount: number; sentHistory: Array<{ packageId: string; channelId: string; accountId: string; serial: string; sentAt?: string; verifiedAt?: string; localDate: string | null; dailySetId: string | null }>; nextCursor: string | null; nextJobCursor: string | null; jobs: Array<{ id: string; channelId: string; channelName: string; accountId: string; serial: string; state: string; videoAssetId: string | null; createdAt: string }> } | null; updatedAt: string }
export interface RuntimeControls { revision: number; desired: Record<'scan' | 'production' | 'upload', boolean>; state: string; actual: Record<'scan' | 'production' | 'upload', { state: string; reason: string | null; disposition?: 'running' | 'paused' | 'waiting' | 'action_required' | 'unknown' | 'ready' | 'applying' }>; updatedAt: string }
export interface RuntimeControlCommand { stage: 'scan' | 'production' | 'upload'; enabled: boolean; revision: number; actionId: string }
export interface RuntimeCommandReceipt { actionId: string; recorded: boolean; command: RuntimeControlCommand | null }
export interface TargetPreview { count: number; revision: number; fingerprint: string; addProducts: number; holdProducts: number; holdJobs: number; preserveProducts: number; resultCount: number }
export interface UseEvent { useEventId: string; observationId: string | null; shopId: string; itemId: string;
  eventKind: 'use' | 'reversal'; reversesEventId: string | null; occurredAt: string; reason: string | null }
export interface UseHistory { events: UseEvent[]; lastEffectiveUse: UseEvent | null; cooldownUntil: string | null }
export interface ShortlistItem { shortlistId: string; observationId: string; shopId: string; itemId: string;
  note: string | null; status: string; latestObservationId: string | null; lastSeenAt: string | null; title?: string | null; storeName?: string | null }
export interface BackupManifest { formatVersion: 1; appVersion: string; backupId: string; createdAt: string;
  kind: 'manual' | 'migration-safety' | 'restore-safety'; database: 'snapshot.sqlite'; schemaVersion: number;
  sha256: string; bytes: number; integrity: 'ok'; foreignKeys: 'ok'; counts: Record<string, number>; durationMs: number }
export interface BackupStatus { backups: BackupManifest[]; invalidCount: number; maintenance: boolean }
export interface DiagnosticRetention { dryRun: boolean; scannedFiles: number; scannedBytes: number; retainedBytes: number;
  removedBytes: number; removed: Array<{ path: string; kind: string; bytes: number; modifiedAt: string; reason: string }>;
  protected: string[]; capSatisfied: boolean }

export type ScoutStatus = 'READY' | 'ACTIVE' | 'COOLDOWN' | 'CAPTCHA_REQUIRED' | 'EXPIRED' | 'DISABLED';
export type ScoutAuthMode = 'browser_profile' | 'dpapi_cookie';

export interface ScoutAccount {
  scoutId: string;
  label: string;
  priorityOrder: number;
  authMode: ScoutAuthMode;
  profileDir: string | null;
  cookieConfigured: boolean;
  cookieSha256Prefix: string | null;
  shopeeUserId: string | null;
  verifiedUsername: string | null;
  shopeeAffiliateId: string | null;
  hasAffiliateAccess: boolean;
  proxyConfigured: boolean;
  proxyScheme: string | null;
  proxyHostMasked: string | null;
  status: ScoutStatus;
  cooldownUntil: string | null;
  captchaAt: string | null;
  captchaStoreKey: string | null;
  captchaReason: string | null;
  lastUsedAt: string | null;
  dailyRequests: number;
  revision: number;
}

export interface ScoutAlert {
  alertId: string;
  kind: string;
  severity: 'info' | 'warning' | 'urgent';
  title: string;
  message: string;
  scoutId: string | null;
  acknowledged: boolean;
  windowsStatus: string | null;
  telegramStatus: string | null;
  acknowledgedAt: string | null;
  createdAt: string;
}

export interface ScoutPoolSummary {
  scouts: ScoutAccount[];
  summary: {
    total: number;
    readyCount: number;
    captchaCount: number;
    expiredCount: number;
    cooldownCount: number;
    exhausted: boolean;
  };
  activeAlerts: ScoutAlert[];
}

export interface ScoutNotificationSettings {
  revision: number;
  windowsToastEnabled: boolean;
  telegramEnabled: boolean;
  notifyOnScoutCaptcha: boolean;
  notifyOnAllExhausted: boolean;
  notifyOnNewProducts: boolean;
  telegramConfigured: boolean;
  telegramChatIdMasked: string | null;
}

export interface NewTodaySummary {
  localDate: string;
  totalNewProducts: number;
  totalNewlyPosted24h: number;
  storesWithNewCount: number;
  stores: Array<{
    roundId: string;
    storeKey: string;
    storeName: string;
    totalScanned: number;
    newFirstSeenCount: number;
    newlyPosted24hCount: number;
    newExtraCommCount: number;
    newItemIds: string[];
    createdAt: string;
  }>;
}

export interface MarketplaceStoreItem extends Store {
  config: StoreHybridConfig;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public serverMessage?: string,
    public details?: Record<string, unknown>,
  ) { super(`${code} (${status})`); }
}
export function isLoopbackApi(value: string): boolean {
  try { const url = new URL(value); return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && url.username === '' && url.password === '' && url.pathname === '/' && url.search === '' && url.hash === ''; }
  catch { return false; }
}
export class LocalApi {
  readonly base: string;
  readonly readGeneration=0;
  constructor(base: string, private token: string) {
    if (!isLoopbackApi(base) || token.length < 32) throw new Error('ต้องใช้ Local API บนเครื่องนี้และ token อย่างน้อย 32 ตัวอักษร');
    this.base = new URL(base).origin;
  }
  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const read=!init.method||init.method.toUpperCase()==='GET',deadline=AbortSignal.timeout(read?10000:60000);
    // These audited previews read proof/selection or simulate a cloned queue.
    // Their POST payloads do not change domain state or invalidate GET data.
    const mutation=!read&&!(init.method?.toUpperCase()==='POST'&&(/^\/api\/v1\/content\/android\/(?:onboarding|gallery)\/[^/?]+\/preview$|^\/api\/v1\/content\/android\/channels\/[^/?]+\/remove-preview$|^\/api\/v1\/content\/assets\/[^/?]+\/media-token$/.test(path)||['/api/v1/score-policy/preview','/api/v1/events/token','/api/v1/content/production-queue/preview','/api/v1/content/android/queue/requeue-preview','/api/v1/content/library/clear-preview','/api/v1/content/production-workspace/requeue-preview'].includes(path)));
    if(mutation)invalidateApiReads(this,false);
    try {
    const response = await fetch(`${this.base}${path}`, { ...init, signal:init.signal?AbortSignal.any([init.signal,deadline]):deadline, headers: {
      authorization: `Bearer ${this.token}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers,
    } });
    if (!response.ok) { let code = 'request-failed', serverMessage: string | undefined, details: Record<string, unknown> | undefined; try { const body = await response.json() as {error?: string; message?: string; details?: Record<string, unknown>}; code = body.error ?? code; serverMessage = body.message; details = body.details; } catch { /* retain status */ }
      throw new ApiError(response.status, code, serverMessage, details); }
    return response.status === 204 ? undefined as T : await response.json() as T;
    }finally{if(mutation)invalidateApiReads(this);}
  }
  async blob(path: string,init:RequestInit={},timeoutMs=20000): Promise<Blob> {
    const deadline=AbortSignal.timeout(timeoutMs),response = await fetch(`${this.base}${path}`,{...init,signal:init.signal?AbortSignal.any([init.signal,deadline]):deadline,headers:{authorization:`Bearer ${this.token}`,...init.headers}});
    if(!response.ok)throw new ApiError(response.status,'media-failed');return response.blob();
  }
  private post<T>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    return this.request<T>(path, { method: 'POST', ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  settings() { return this.request<Settings>('/api/v1/settings'); }
  categories() { return this.request<{ categories: PromptCategoryMeta[] }>('/api/v1/categories'); }
  setProductCategory(shopId: string, itemId: string, category: PromptCategory | null) {
    return this.request<{ shopId: string; itemId: string; category: CategoryClassificationResult }>(
      `/api/v1/products/${encodeURIComponent(shopId)}/${encodeURIComponent(itemId)}/category`,
      { method: 'PATCH', body: JSON.stringify({ category }) },
    );
  }
  setStoreCategory(key: string, defaultPromptCategory: PromptCategory | null) {
    return this.request<{ storeKey: string; defaultPromptCategory: PromptCategory | null; config: StoreHybridConfig }>(
      `/api/v1/stores/${encodeURIComponent(key)}/category`,
      { method: 'PATCH', body: JSON.stringify({ defaultPromptCategory }) },
    );
  }
  updateStoreScanConfig(key: string, patch: { baselinePages?: number; dailyPages?: number; watchIntraday?: boolean; defaultPromptCategory?: PromptCategory | null }) {
    return this.request<{ config: StoreHybridConfig }>(
      `/api/v1/stores/${encodeURIComponent(key)}/scan-config`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    );
  }
  marketplaceStores() { return this.request<{ stores: MarketplaceStoreItem[] }>('/api/v1/stores/marketplace'); }
  promoteMarketplaceStore(key: string) {
    return this.post<{ store: Store; config: StoreHybridConfig | null }>(`/api/v1/stores/${encodeURIComponent(key)}/promote`);
  }
  newTodayDiscoveries(date?: string) {
    return this.request<NewTodaySummary>('/api/v1/discovery/new-today' + (date ? `?date=${encodeURIComponent(date)}` : ''));
  }
  scouts() { return this.request<ScoutPoolSummary>('/api/v1/scouts'); }
  createScout(body: { scoutId?: string; label: string; authMode: ScoutAuthMode; priorityOrder?: number }) {
    return this.post<{ scout: ScoutAccount }>('/api/v1/scouts', body);
  }
  updateScout(scoutId: string, body: { revision: number; label?: string; priorityOrder?: number; status?: 'READY' | 'DISABLED'; proxyUrl?: string | null }) {
    return this.request<{ scout: ScoutAccount }>(`/api/v1/scouts/${encodeURIComponent(scoutId)}`, { method: 'PATCH', body: JSON.stringify(body) });
  }
  reorderScouts(orderedIds: string[]) {
    return this.post<{ scouts: ScoutAccount[] }>('/api/v1/scouts/reorder', { orderedIds });
  }
  saveScoutCookie(scoutId: string, revision: number, cookieInput: string, idempotencyKey: string) {
    return this.post<{ scout: ScoutAccount }>(`/api/v1/scouts/${encodeURIComponent(scoutId)}/cookie`, { revision, cookieInput }, { 'Idempotency-Key': idempotencyKey });
  }
  deleteScoutCookie(scoutId: string, revision: number) {
    return this.request<{ scout: ScoutAccount }>(`/api/v1/scouts/${encodeURIComponent(scoutId)}/cookie`, { method: 'DELETE', body: JSON.stringify({ revision }) });
  }
  openScoutProfile(scoutId: string) {
    return this.post<{ scoutId: string; profileDir: string; pid: number }>(`/api/v1/scouts/${encodeURIComponent(scoutId)}/open-profile`);
  }
  markScoutReady(scoutId: string, confirmManualCheck = true) {
    return this.post<{ scout: ScoutAccount }>(`/api/v1/scouts/${encodeURIComponent(scoutId)}/mark-ready`, { confirmManualCheck });
  }
  scoutAlerts(limit = 50) { return this.request<{ alerts: ScoutAlert[] }>(`/api/v1/scouts/alerts?limit=${limit}`); }
  ackScoutAlert(alertId: string) { return this.post<{ alert: ScoutAlert }>(`/api/v1/scouts/alerts/${encodeURIComponent(alertId)}/acknowledge`); }
  scoutNotifications() { return this.request<{ settings: ScoutNotificationSettings }>('/api/v1/scouts/notifications'); }
  updateScoutNotifications(body: { revision: number; windowsToastEnabled: boolean; telegramEnabled: boolean; notifyOnScoutCaptcha: boolean; notifyOnAllExhausted: boolean; notifyOnNewProducts: boolean }) {
    return this.request<{ settings: ScoutNotificationSettings }>('/api/v1/scouts/notifications', { method: 'PATCH', body: JSON.stringify(body) });
  }
  saveTelegramConfig(botToken: string, chatId: string, idempotencyKey: string) {
    return this.post<{ settings: ScoutNotificationSettings }>('/api/v1/scouts/notifications/telegram', { botToken, chatId }, { 'Idempotency-Key': idempotencyKey });
  }
  deleteTelegramConfig() {
    return this.request<{ settings: ScoutNotificationSettings }>('/api/v1/scouts/notifications/telegram', { method: 'DELETE' });
  }
  sendTestNotification() {
    return this.post<{ alert: ScoutAlert }>('/api/v1/scouts/notifications/test');
  }
  discovery(query:Record<string,string>={}){return this.request<ProductReadPage>('/api/v1/discovery/products?'+new URLSearchParams(query));}
  storeWorkspace(init:RequestInit={}){return this.request<StoreWorkspace>('/api/v1/discovery/stores',init);}
  insight(shopId:string,itemId:string,cursor?:string,section?:'all'|'score'|'sales'|'usage'|'jobs'){
    const q=new URLSearchParams();
    if(cursor)q.set('cursor',cursor);
    if(section)q.set('section',section);
    const qs=q.toString();
    return this.request<ProductInsightData>(`/api/v1/discovery/products/${encodeURIComponent(shopId)}/${encodeURIComponent(itemId)}`+(qs?'?'+qs:''));
  }
  scorePolicy(){return this.request<PolicyState>('/api/v1/score-policy');}
  previewPolicy(draft:PolicyDraft){return this.post<PolicyPreview>('/api/v1/score-policy/preview',draft);}
  savePolicy(draft:PolicyDraft,revision:number,actionId:string,applyNow?:boolean){return this.request<PolicyState>('/api/v1/score-policy',{method:'PATCH',body:JSON.stringify({draft,revision,actionId,...(applyNow?{applyNow:true}:{})})});}
  cancelPolicy(revision:number,actionId:string){return this.post<PolicyState>('/api/v1/score-policy/cancel',{revision,actionId});}
  runtimeControls(){return this.request<RuntimeControls>('/api/v1/runtime-controls');}
  runtimeControlCommand(actionId:string){return this.request<RuntimeCommandReceipt>('/api/v1/runtime-controls/commands/'+encodeURIComponent(actionId));}
  setRuntimeControl(stage:'scan'|'production'|'upload',enabled:boolean,revision:number,actionId:string){return this.request<RuntimeControls>('/api/v1/runtime-controls',{method:'PATCH',body:JSON.stringify({stage,enabled,revision,actionId})});}
  targetPreview(count:number){return this.post<TargetPreview>('/api/v1/daily-target/preview',{count});}
  applyTarget(preview:TargetPreview,actionId:string){return this.request<{count:number;revision:number;state:string}>('/api/v1/daily-target',{method:'PATCH',body:JSON.stringify({count:preview.count,revision:preview.revision,fingerprint:preview.fingerprint,actionId})});}
  updateSettings(dailyTarget: number) { return this.request<Settings>('/api/v1/settings', {
    method: 'PATCH', body: JSON.stringify({ dailyTarget }),
  }); }
  addStore(store: {key: string; name: string; url: string; shopId?: string; limit: number; traits: string[]}) {
    return this.post<{store: Store}>('/api/v1/stores', store);
  }
  updateStore(key: string, changes: {name?: string; limit?: number}) { return this.request<{store: Store}>(`/api/v1/stores/${encodeURIComponent(key)}`, {
    method: 'PATCH', body: JSON.stringify(changes),
  }); }
  removeStore(key: string) { return this.request<void>(`/api/v1/stores/${encodeURIComponent(key)}`, { method: 'DELETE' }); }
  scan() { return this.post<{state: string}>('/api/v1/scan'); }
  pause() { return this.post<{state: string}>('/api/v1/pause'); }
  resume(body: {roundId: string; accountRef: string; profileRef: string; sessionEpoch: string}) {
    return this.post<{state: string}>('/api/v1/resume', body);
  }
  backups() { return this.request<BackupStatus>('/api/v1/backups'); }
  backup() { return this.post<{manifest: BackupManifest}>('/api/v1/backups'); }
  restore(backupId: string, confirmation: string) { return this.post<{state: string; backupId: string;
    maintenance: true; autoResume: false}>('/api/v1/restores', {backupId, confirmation}); }
  diagnosticRetention(dryRun = true) { return this.request<DiagnosticRetention>('/api/v1/diagnostics/retention',
    dryRun ? {} : {method: 'POST', body: JSON.stringify({dryRun: false})}); }
  refreshDaily() { return this.post<Daily>('/api/v1/daily/refresh'); }
  manualDailySelect(body:{shopId:string;itemId:string;action:'pin'|'unpin'|'include'|'exclude'}){
    return this.post<Daily>('/api/v1/daily/items/manual',body);
  }
  shortlists() { return this.request<{items: ShortlistItem[]}>('/api/v1/shortlist?limit=50'); }
  shortlist(observationId: string, note: string | null = null) { return this.post<{item: ShortlistItem}>('/api/v1/shortlist', {observationId, note}); }
  copyText(dailyItemId: string) { return this.request<{text: string}>(`/api/v1/daily/items/${encodeURIComponent(dailyItemId)}/copy`); }
  async exportCsv(): Promise<string> {
    const response = await fetch(`${this.base}/api/v1/daily/export.csv`, {headers: {authorization: `Bearer ${this.token}`}});
    if (!response.ok) throw new ApiError(response.status, 'export-failed');
    return response.text();
  }
  markUsed(observationId: string, actionId: string) { return this.post<{event: UseEvent}>('/api/v1/use-events', {observationId, actionId}); }
  undo(eventId: string, actionId: string, reason: string | null = null) {
    return this.post<{event: UseEvent}>(`/api/v1/use-events/${encodeURIComponent(eventId)}/undo`, {actionId, reason});
  }
  useHistory(shopId: string, itemId: string) { return this.request<UseHistory>(`/api/v1/use-events?shopId=${encodeURIComponent(shopId)}&itemId=${encodeURIComponent(itemId)}&limit=50`); }
  stores() { return this.request<{ stores: Store[] }>('/api/v1/stores'); }
  storeLifecycle(){return this.request<{stores:Array<Store&{active:boolean;scanEnabled?:boolean;inTodayQueue?:boolean;queueOrder?:number|null;nextRoundOrder?:number|null}>;scanPolicy?:ScanPolicySummary}>('/api/v1/stores/lifecycle');}
  scanPolicy(){return this.request<ScanPolicySummary>('/api/v1/scan/policy');}
  updateScanPolicy(patch:{maxStoresPerDay?:number;cooldownMode?:ScanCooldownMode;storeKey?:string;scanEnabled?:boolean;resetRotation?:boolean;coverageMode?:ScanCoverageMode;maxRequestsPerScoutWave?:number;waveCooldownMinutes?:number;storefrontItemsPerPage?:30|60}){
    return this.request<ScanPolicySummary>('/api/v1/scan/policy',{method:'PATCH',body:JSON.stringify(patch)});
  }
  storeOperations(){return this.request<{operations:StoreOperation[];lastError?:OnboardingLastError|null;runtimeAvailable:boolean}>('/api/v1/store-onboardings');}
  clearOnboardingLastError(){return this.request<{ok:boolean}>('/api/v1/store-onboardings/last-error',{method:'DELETE'});}
  onboardStore(input:string,actionId:string){return this.post<{operation:StoreOperation}>('/api/v1/store-onboardings',{input,actionId});}
  resumeStore(id:string){return this.post<{operation:StoreOperation}>('/api/v1/store-onboardings/'+encodeURIComponent(id)+'/resume',{sessionChecked:true});}
  storePreview(id:string){return this.request<{items:Product[];total:number;selectionEligible:boolean}>('/api/v1/store-onboardings/'+encodeURIComponent(id)+'/products?limit=25');}
  removalPreview(key:string){return this.post<StoreRemoval>('/api/v1/stores/'+encodeURIComponent(key)+'/remove-preview');}
  archiveStore(key:string,token:string){return this.post<StoreRemoval>('/api/v1/stores/'+encodeURIComponent(key)+'/archive',{token});}
  restoreStore(key:string){return this.post<{store:Store}>('/api/v1/stores/'+encodeURIComponent(key)+'/restore');}
  progress() { return this.request<{ round: Round | null; stores: Job[]; recovery?:ScanRecoveryState|null; cooldown?:ActiveScanCooldown|null }>('/api/v1/progress'); }
  scanLogs(roundId:string,cursor?:string){const query=new URLSearchParams({roundId,limit:'50'});if(cursor)query.set('cursor',cursor);return this.request<{items:ScanEvent[];nextCursor:string|null}>('/api/v1/scan/logs?'+query);}
  retryScan(body:{roundId:string;storeKeys:string[];actionId:string}){return this.post<{accepted:boolean;actionId:string;roundId:string}>('/api/v1/scan/retry',body);}
  resumeScanSession(body:{roundId:string;actionId:string;sessionChecked:true;expectedFence:string;expectedAttempts:number}){return this.post<{accepted:boolean;actionId:string;roundId:string}>('/api/v1/scan/session-resume',body);}
  daily() { return this.request<Daily>('/api/v1/daily'); }
  products(roundId: string, cursor: string | null, limit = 25) {
    const params = new URLSearchParams({ roundId, limit: String(limit) }); if (cursor) params.set('cursor', cursor);
    return this.request<{items: Product[]; nextCursor: string | null}>(`/api/v1/products?${params}`);
  }
  product(id: string) { return this.request<{item: Product}>(`/api/v1/observations/${encodeURIComponent(id)}`); }
  score(id: string) { return this.request<{projection: Score}>(`/api/v1/scores/${encodeURIComponent(id)}`); }
}
