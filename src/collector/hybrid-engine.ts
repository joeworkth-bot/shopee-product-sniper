import { randomUUID } from 'node:crypto';
import { ShopeeClientError } from '../affiliate/client.js';
import { classifyProductCategory } from '../core/categories.js';
import type { ScoutAlertDispatcher } from '../core/notifications.js';
import { bangkokDate } from '../core/use-events.js';
import type { ScoutAccount, ScoutFailoverResult } from '../scout/contracts.js';
import type { ScoutPoolManager } from '../scout/pool.js';
import type { ScoutSecretVault } from '../scout/vault.js';
import { inTransaction, type SqliteDatabase } from '../storage/database.js';
import type {
  DiscoverySource,
  ObservationRecord,
  Repositories,
  StoreDiscoveryRecord,
  StoreHybridConfig,
  StoreRecord,
} from '../storage/repositories.js';
import type { OnboardingDependencies, StoreOnboarding } from '../stores/onboarding.js';
import { StoreLinkError, type ShopLink } from '../stores/link-resolver.js';
import { AffiliateLaneClient, type AffiliateShopOffer } from './affiliate-lane.js';
import {
  buildStorefrontUrl,
  computeStorePageBudget,
  normalizeStorefrontPage,
  type StorefrontEndpoint,
} from './storefront-lane.js';

export interface HybridWaveStoreSlot {
  store: StoreRecord;
  config: StoreHybridConfig;
  expectedRequests: number;
  isBaseline: boolean;
  itemsPerPage: number;
}

export interface HybridWave {
  waveIndex: number;
  assignedScoutId: string | null;
  cooldownBeforeWaveMinutes: number;
  totalRequests: number;
  stores: HybridWaveStoreSlot[];
}

export interface HybridWavePlan {
  totalStores: number;
  totalRequests: number;
  maxRequestsPerScoutWave: number;
  waveCooldownMinutes: number;
  itemsPerPage: number;
  waves: HybridWave[];
}

/**
 * Plans 100% daily store coverage in deterministic Waves bounded by per-Scout request quota,
 * rotating across READY Scouts (#1 -> #2 -> #3) with wave cooldown whenever a Scout starts another wave.
 */
export function planHybridWaves(input: {
  stores: StoreRecord[];
  configs: Map<string, StoreHybridConfig>;
  readyScoutIds: string[];
  maxRequestsPerScoutWave?: number;
  waveCooldownMinutes?: number;
  itemsPerPage?: number;
}): HybridWavePlan {
  const maxRequests = Math.max(5, Math.min(50, Math.trunc(input.maxRequestsPerScoutWave ?? 20)));
  const waveCooldownMinutes = Math.max(0, Math.min(120, Math.trunc(input.waveCooldownMinutes ?? 15)));
  const itemsPerPage = (input.itemsPerPage ?? 30) >= 60 ? 60 : 30;

  const waves: HybridWave[] = [];
  let currentSlots: HybridWaveStoreSlot[] = [];
  let currentReqs = 0;

  const flushWave = () => {
    if (!currentSlots.length) return;
    const waveIndex = waves.length;
    const scoutCount = input.readyScoutIds.length;
    const assignedScoutId = scoutCount > 0 ? input.readyScoutIds[waveIndex % scoutCount]! : null;
    // Apply wave cooldown whenever we wrap back to a Scout that already ran an earlier wave (or single-scout >1 wave).
    const cooldownBeforeWaveMinutes = waveIndex === 0
      ? 0
      : scoutCount === 0 || waveIndex >= scoutCount
        ? waveCooldownMinutes
        : 1;
    waves.push({
      waveIndex,
      assignedScoutId,
      cooldownBeforeWaveMinutes,
      totalRequests: currentReqs,
      stores: currentSlots,
    });
    currentSlots = [];
    currentReqs = 0;
  };

  for (const store of input.stores) {
    const cfg = input.configs.get(store.key) ?? {
      storeKey: store.key,
      trackingMode: 'tracked',
      defaultPromptCategory: null,
      baselinePages: 2,
      dailyPages: 1,
      baselineCompletedAt: null,
      watchIntraday: false,
    };
    const budget = computeStorePageBudget(cfg, itemsPerPage);
    if (currentSlots.length > 0 && currentReqs + budget.maxPages > maxRequests) {
      flushWave();
    }
    currentSlots.push({
      store,
      config: cfg,
      expectedRequests: budget.maxPages,
      isBaseline: budget.isBaseline,
      itemsPerPage: budget.itemsPerPage,
    });
    currentReqs += budget.maxPages;
  }
  flushWave();

  return {
    totalStores: input.stores.length,
    totalRequests: waves.reduce((sum, w) => sum + w.totalRequests, 0),
    maxRequestsPerScoutWave: maxRequests,
    waveCooldownMinutes,
    itemsPerPage,
    waves,
  };
}

export interface HybridBatchInput {
  roundId: string;
  jobId?: string | null;
  generation?: number | null;
  observations: ObservationRecord[];
  marketplaceShops?: Map<string, { name: string; url?: string; defaultPromptCategory?: string | null }>;
  forceBaselineStoreKeys?: Set<string>;
  markBaselineComplete?: boolean;
  at?: string;
}

export interface HybridBatchResult {
  insertedCount: number;
  skippedDuplicateCount: number;
  discoveries: StoreDiscoveryRecord[];
  pendingAlertIds: string[];
}

/**
 * Commit-before-ACK atomic Hybrid ingestion:
 * - Auto-upserts marketplace_discovered shops without modifying tracked stores
 * - Persists enriched observations + product_catalog preserving first_seen_at
 * - Computes per-store scan_store_discoveries (+N ใหม่) excluding baseline scans from new-item alerts
 */
export function ingestHybridBatch(
  db: SqliteDatabase,
  repos: Repositories,
  input: HybridBatchInput,
  alerts?: ScoutAlertDispatcher,
): HybridBatchResult {
  const at = input.at ?? new Date().toISOString();
  const cutoff24hMs = Date.parse(at) - 24 * 3600_000;

  return inTransaction(db, () => {
    let insertedCount = 0;
    let skippedDuplicateCount = 0;

    type StoreTally = {
      storeKey: string;
      isBaselineScan: boolean;
      totalScanned: number;
      newItemIds: string[];
      newlyPosted24hCount: number;
      newExtraCommCount: number;
    };
    const tallies = new Map<string, StoreTally>();

    const ensureTally = (storeKey: string): StoreTally => {
      let t = tallies.get(storeKey);
      if (!t) {
        const cfg = repos.stores.config(storeKey);
        const isBaseline = Boolean(input.forceBaselineStoreKeys?.has(storeKey) || (cfg && cfg.baselineCompletedAt === null));
        t = {
          storeKey,
          isBaselineScan: isBaseline,
          totalScanned: 0,
          newItemIds: [],
          newlyPosted24hCount: 0,
          newExtraCommCount: 0,
        };
        tallies.set(storeKey, t);
      }
      return t;
    };

    for (const rawObs of input.observations) {
      let effectiveStoreKey = rawObs.storeKey;
      if (!repos.stores.get(effectiveStoreKey)) {
        const shopMeta = input.marketplaceShops?.get(rawObs.shopId);
        const upserted = repos.stores.upsertMarketplaceDiscovered({
          shopId: rawObs.shopId,
          name: shopMeta?.name ?? `Shop ${rawObs.shopId}`,
          url: shopMeta?.url,
          defaultPromptCategory: shopMeta?.defaultPromptCategory ?? null,
        });
        effectiveStoreKey = upserted.key;
      }
      const obs: ObservationRecord = effectiveStoreKey === rawObs.storeKey ? rawObs : { ...rawObs, storeKey: effectiveStoreKey };

      const existing = repos.observations.get(obs.observationId);
      if (existing) {
        skippedDuplicateCount++;
      } else {
        repos.observations.insert(obs);
        if (input.jobId && input.generation) {
          repos.runtime.saveObservationOrigin(obs.observationId, input.jobId, input.generation);
        }
        insertedCount++;
      }

      const storeCfg = repos.stores.config(effectiveStoreKey);
      const classified = classifyProductCategory({
        title: obs.title,
        shopeeCatId: obs.shopeeCatId,
        categoryPath: obs.categoryPath,
        storeDefaultCategory: storeCfg?.defaultPromptCategory ?? null,
      });
      const { isNewFirstSeen } = repos.catalog.upsertFromObservation(obs, {
        promptCategory: classified.category,
        promptCategorySource: classified.source,
      });
      const tally = ensureTally(effectiveStoreKey);
      tally.totalScanned++;
      if (isNewFirstSeen) {
        tally.newItemIds.push(`${obs.shopId}:${obs.itemId}`);
        if (obs.extraComm) tally.newExtraCommCount++;
      }
      if (obs.postedAt && Date.parse(obs.postedAt) >= cutoff24hMs) {
        tally.newlyPosted24hCount++;
      }
    }

    const discoveries: StoreDiscoveryRecord[] = [];
    const pendingAlertIds: string[] = [];

    for (const tally of tallies.values()) {
      const record: StoreDiscoveryRecord = {
        roundId: input.roundId,
        storeKey: tally.storeKey,
        isBaselineScan: tally.isBaselineScan,
        totalScanned: tally.totalScanned,
        newFirstSeenCount: tally.newItemIds.length,
        newlyPosted24hCount: tally.newlyPosted24hCount,
        newExtraCommCount: tally.newExtraCommCount,
        newItemIds: tally.newItemIds,
        createdAt: at,
      };
      repos.discoveries.record(record);
      discoveries.push(record);

      if (input.markBaselineComplete !== false && tally.isBaselineScan) {
        repos.stores.markBaselineCompleted(tally.storeKey, at);
      }

      // Only alert on genuine post-baseline daily/intraday new discoveries (never onboarding baseline).
      if (alerts && !tally.isBaselineScan && tally.newItemIds.length > 0) {
        const storeName = repos.stores.get(tally.storeKey)?.name ?? tally.storeKey;
        const alert = alerts.recordAlert({
          kind: 'new_products',
          severity: 'info',
          scoutId: null,
          title: `พบสินค้าเข้าใหม่ +${tally.newItemIds.length} รายการ จากร้าน ${storeName}`,
          message: `ร้าน ${storeName} มีสินค้าใหม่ ${tally.newItemIds.length} รายการ (ลงขายใน 24 ชม. ${tally.newlyPosted24hCount} รายการ)`,
        });
        pendingAlertIds.push(alert.alertId);
      }
    }

    return { insertedCount, skippedDuplicateCount, discoveries, pendingAlertIds };
  });
}

export interface StorefrontTransport {
  fetchJson(url: string, options: { scoutId: string; signal?: AbortSignal | undefined }): Promise<Record<string, unknown>>;
}

export interface RunHybridStoreScanDeps {
  affiliateLane: AffiliateLaneClient;
  storefront: StorefrontTransport;
  pool: ScoutPoolManager;
  vault?: ScoutSecretVault | undefined;
  endpoint?: StorefrontEndpoint | undefined;
  itemsPerPage?: number | undefined;
  platformCapThb?: number | null | undefined;
  now?: (() => Date) | undefined;
}

export interface RunHybridStoreScanInput {
  roundId: string;
  jobId: string;
  attemptId?: string | null;
  generation?: number | null;
  store: StoreRecord;
  scout: ScoutAccount;
  discoverySource?: DiscoverySource;
  signal?: AbortSignal;
}

export type RunHybridStoreScanResult =
  | {
    status: 'complete';
    pagesFetched: number;
    observationCount: number;
    discovery: StoreDiscoveryRecord | null;
    shopOffer: AffiliateShopOffer | null;
  }
  | {
    status: 'failover' | 'paused';
    failover: ScoutFailoverResult;
  };

/**
 * Executes a single store scan across Lane 1 (Direct HTTP offer/shop) + Lane 2 (Fixed Page-Budget Storefront JSON)
 * with 0-retry CAPTCHA/EXPIRED failover via ScoutPoolManager and atomic commit-before-ACK ingestion.
 */
export async function runHybridStoreScan(
  db: SqliteDatabase,
  repos: Repositories,
  deps: RunHybridStoreScanDeps,
  input: RunHybridStoreScanInput,
): Promise<RunHybridStoreScanResult> {
  const now = deps.now ?? (() => new Date());
  const at = now().toISOString();
  const day = bangkokDate(at);
  if (!input.store.shopId) throw new Error(`Store ${input.store.key} missing shopId`);

  const cfg = repos.stores.config(input.store.key) ?? {
    storeKey: input.store.key,
    trackingMode: 'tracked',
    defaultPromptCategory: null,
    baselinePages: 2,
    dailyPages: 1,
    baselineCompletedAt: null,
    watchIntraday: false,
  };
  const budget = computeStorePageBudget(cfg, deps.itemsPerPage ?? 30);

  let shopOffer: AffiliateShopOffer | null = null;
  let platformCapThb: number | null = deps.platformCapThb ?? null;

  const triggerFailover = async (reason: string): Promise<RunHybridStoreScanResult> => {
    const failover = await deps.pool.handleScoutFailure({
      roundId: input.roundId,
      jobId: input.jobId,
      attemptId: input.attemptId ?? null,
      scoutId: input.scout.scoutId,
      storeKey: input.store.key,
      reason,
    });
    return {
      status: failover.outcome === 'failover' ? 'failover' : 'paused',
      failover,
    };
  };

  // Lane 1: Direct HTTP Affiliate offer enrichment (0 Browser, 0 SAP) when scout cookie is available.
  if (deps.vault && input.scout.cookieConfigured) {
    const secrets = await deps.vault.readScoutSecrets(input.scout.scoutId);
    if (secrets?.cookieHeader) {
      try {
        shopOffer = await deps.affiliateLane.fetchShopOffer(secrets.cookieHeader, input.store.shopId, {
          csrfToken: secrets.csrfToken,
          signal: input.signal,
        });
        deps.pool.store.incrementDailyRequests(input.scout.scoutId, day, 1, at);
        if (platformCapThb === null) {
          platformCapThb = await deps.affiliateLane.fetchPlatformCapThb(secrets.cookieHeader, {
            csrfToken: secrets.csrfToken,
            signal: input.signal,
          });
        }
      } catch (error) {
        if (error instanceof ShopeeClientError && (error.kind === 'CAPTCHA' || error.kind === 'EXPIRED')) {
          return triggerFailover(error.code);
        }
        // Non-auth transient error on Lane 1 degrades gracefully; Lane 2 badge detection still runs.
      }
    }
  }

  // Lane 2: Fixed Page-Budget Storefront JSON (1-2 calls max, sorted by ctime).
  const collected: ObservationRecord[] = [];
  let pagesFetched = 0;

  for (let pageIndex = 0; pageIndex < budget.maxPages; pageIndex++) {
    const url = buildStorefrontUrl({
      shopId: input.store.shopId,
      offset: pageIndex * budget.itemsPerPage,
      limit: budget.itemsPerPage,
      endpoint: deps.endpoint ?? 'rcmd_items',
    });
    let payload: Record<string, unknown>;
    try {
      payload = await deps.storefront.fetchJson(url, { scoutId: input.scout.scoutId, signal: input.signal });
      deps.pool.store.incrementDailyRequests(input.scout.scoutId, day, 1, at);
    } catch (error) {
      if (error instanceof ShopeeClientError && (error.kind === 'CAPTCHA' || error.kind === 'EXPIRED')) {
        return triggerFailover(error.code);
      }
      throw error;
    }

    pagesFetched++;
    const page = normalizeStorefrontPage(payload, {
      roundId: input.roundId,
      storeKey: input.store.key,
      expectedShopId: input.store.shopId,
      pageIndex,
      observedAt: now().toISOString(),
      discoverySource: input.discoverySource ?? 'tracked_store',
      scoutAccountId: input.scout.scoutId,
      shopOffer,
      platformCapThb,
      identityEvidence: 'configured-shop',
    });
    collected.push(...page.observations);
    if (page.noMore || page.rawItemCount < budget.itemsPerPage) break;
  }

  // Deduplicate within batch by shopId:itemId keeping first appearance (latest ctime).
  const uniqueMap = new Map<string, ObservationRecord>();
  for (const obs of collected) {
    const key = `${obs.shopId}:${obs.itemId}`;
    if (!uniqueMap.has(key)) uniqueMap.set(key, obs);
  }
  const uniqueObs = [...uniqueMap.values()];

  const batchResult = ingestHybridBatch(
    db,
    repos,
    {
      roundId: input.roundId,
      jobId: input.jobId,
      generation: input.generation ?? null,
      observations: uniqueObs,
      markBaselineComplete: true,
      at: now().toISOString(),
    },
    deps.pool.alerts,
  );

  // Record committed store-end proof atomically so qualifiedObservationSql admits these observations.
  inTransaction(db, () => {
    const endAt = now().toISOString();
    const reason = uniqueObs.length === 0 ? 'no-extra-comm' : 'page-budget';
    const status = uniqueObs.length === 0 ? 'failed' : 'complete';
    if (input.generation) {
      repos.runtime.saveStoreEnd(input.jobId, input.generation, {
        status,
        reason,
        count: uniqueObs.length,
        pages: pagesFetched,
        targetMet: uniqueObs.length > 0,
        catalogExhausted: pagesFetched < budget.maxPages,
        runComplete: true,
      });
    }
    repos.runtime.setJobStatus(input.jobId, status, endAt, status === 'complete' ? null : reason);
    if (input.attemptId) {
      repos.runtime.setAttemptStatus(input.attemptId, status, endAt, status === 'complete' ? null : reason);
    }
  });

  for (const alertId of batchResult.pendingAlertIds) {
    await deps.pool.alerts.deliverPending(alertId);
  }

  return {
    status: 'complete',
    pagesFetched,
    observationCount: uniqueObs.length,
    discovery: batchResult.discoveries[0] ?? null,
    shopOffer,
  };
}

/**
 * Migrated Store Onboarding adapter powered by Hybrid JSON (0 DOM scraping):
 * - verify(): checks Direct HTTP `/api/v3/offer/shop?shop_id=...` first, falling back to Storefront `get_shop_base`.
 * - scan(): runs Baseline scan (`isBaselineScan = true`) and suppresses new-item alerts cleanly.
 */
export function createHybridOnboardingDependencies(deps: RunHybridStoreScanDeps & {
  db: SqliteDatabase;
  repos: Repositories;
  identity: {
    configHash: string;
    candidateId: string;
    sourceHash: string;
    buildHash: string;
    policyHash: string;
    accountRef: string;
    profileRef: string;
    sessionEpoch: string;
  };
  resolveLink?: (input: string, signal: AbortSignal) => Promise<ShopLink>;
}): OnboardingDependencies {
  const now = deps.now ?? (() => new Date());

  return {
    ...(deps.resolveLink ? { resolve: deps.resolveLink } : {}),
    async verify(link, signal) {
      const scout = deps.pool.selectNextReadyScout();
      if (!scout) throw new StoreLinkError('setup-required');

      // Prefer Direct HTTP Lane 1 when shopId is known & scout has DPAPI cookie.
      if (link.shopId && deps.vault && scout.cookieConfigured) {
        const secrets = await deps.vault.readScoutSecrets(scout.scoutId);
        if (secrets?.cookieHeader) {
          try {
            const offer = await deps.affiliateLane.fetchShopOffer(secrets.cookieHeader, link.shopId, {
              csrfToken: secrets.csrfToken,
              signal,
            });
            if (offer) {
              return { shopId: offer.shopId, name: offer.shopName, url: link.url };
            }
          } catch (error) {
            if (error instanceof ShopeeClientError && (error.kind === 'CAPTCHA' || error.kind === 'EXPIRED')) {
              throw new StoreLinkError(error.kind === 'CAPTCHA' ? 'captcha-required' : 'login-required');
            }
          }
        }
      }

      // Fallback: read-only Storefront JSON shop metadata endpoint (no DOM scrape).
      const slug = new URL(link.url).pathname.replace(/^\/+|\/+$/g, '');
      const baseUrl = link.shopId
        ? `https://shopee.co.th/api/v4/shop/get_shop_base?need_cancel_rate=false&shopid=${link.shopId}`
        : `https://shopee.co.th/api/v4/shop/get_shop_base?need_cancel_rate=false&username=${encodeURIComponent(slug)}`;
      try {
        const res = await deps.storefront.fetchJson(baseUrl, { scoutId: scout.scoutId, signal });
        const data = (res.data && typeof res.data === 'object' ? res.data : res) as Record<string, unknown>;
        const shopId = String(data.shopid ?? data.shop_id ?? link.shopId ?? '');
        const name = String(data.name ?? data.shop_name ?? '').trim();
        if (!/^[1-9]\d*$/.test(shopId) || !name) throw new StoreLinkError('identity-unverified');
        return { shopId, name, url: link.url };
      } catch (error) {
        if (error instanceof StoreLinkError) throw error;
        if (error instanceof ShopeeClientError) {
          throw new StoreLinkError(error.kind === 'CAPTCHA' ? 'captcha-required' : error.kind === 'EXPIRED' ? 'login-required' : 'identity-unverified');
        }
        throw new StoreLinkError('identity-unverified');
      }
    },

    async scan(store, operation: StoreOnboarding, signal) {
      const scout = deps.pool.selectNextReadyScout();
      if (!scout) {
        return { roundId: operation.roundId ?? '', state: 'paused', count: 0, reason: 'all-scouts-exhausted' };
      }
      const at = now().toISOString();
      const roundId = operation.roundId ?? `onboarding-${store.key}-${randomUUID().slice(0, 8)}`;
      const jobId = `${roundId}:${store.key}`;
      const attemptId = randomUUID();

      inTransaction(deps.db, () => {
        if (!deps.repos.rounds.get(roundId)) {
          deps.repos.rounds.create({
            roundId,
            slot: null,
            purpose: 'recovery',
            status: 'running',
            startedAt: at,
            ...deps.identity,
          });
        }
        if (!deps.repos.jobs.get(jobId)) {
          deps.repos.jobs.create({ jobId, roundId, storeKey: store.key, status: 'running', scheduledAt: at, startedAt: at });
        }
        deps.repos.attempts.create({
          attemptId,
          jobId,
          attemptNo: deps.repos.runtime.attemptCount(jobId) + 1,
          status: 'running',
          startedAt: at,
          scoutAccountId: scout.scoutId,
          accountRef: `scout:${scout.scoutId}`,
          profileRef: scout.authMode,
          sessionEpoch: deps.identity.sessionEpoch,
        });
      });

      const outcome = await runHybridStoreScan(deps.db, deps.repos, deps, {
        roundId,
        jobId,
        attemptId,
        generation: 1,
        store,
        scout,
        discoverySource: 'tracked_store',
        signal,
      });

      if (outcome.status === 'complete') {
        const finalState = outcome.observationCount === 0 ? 'failed' : 'complete';
        deps.repos.runtime.setRoundStatus(roundId, finalState, now().toISOString());
        return {
          roundId,
          state: finalState,
          count: outcome.observationCount,
          reason: outcome.observationCount === 0 ? 'no-extra-comm' : null,
        };
      }
      return {
        roundId,
        state: outcome.status === 'paused' ? 'paused' : 'partial',
        count: 0,
        reason: outcome.failover.reason,
      };
    },
  };
}
