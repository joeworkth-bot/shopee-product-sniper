import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from '../storage/database.js';
import type { ProductCatalogRecord, Repositories, ObservationRecord } from '../storage/repositories.js';
import { classifyProductCategory, type PromptCategory } from './categories.js';
import { createScoreService } from './score-service.js';
import { createSelectionService } from './selection-service.js';
import { createScorePolicyService, isV2Policy, type ScorePolicy } from './score-policy.js';
import { rankCandidates, selectionMixTargets, type SelectionCandidate } from './selection.js';
import { bangkokDate } from './use-events.js';
import { exactDelta, exactDisplayed } from './metrics.js';
import type { ContentStore } from '../content/database.js';
import { contentProductHistory, contentProductSummary, selectionLockAdapter } from '../content/discovery.js';

export type ProductSortMode =
  | 'priority'
  | 'score'
  | 'title'
  | 'recent'
  | 'uses'
  | 'score_v2'
  | 'est_comm_thb'
  | 'comm_rate'
  | 'velocity_24h'
  | 'sold_30d'
  | 'newest_posted'
  | 'newest_discovered'
  | 'price';

export interface ProductQuery {
  view?: 'today' | 'selected' | 'history';
  search?: string;
  store?: string;
  status?: string;
  group?: string;
  quality?: string;
  from?: string;
  to?: string;
  sort?: ProductSortMode;
  cursor?: string;
  limit?: number;
  compact?: boolean | '1' | 'true';
  source?: 'tracked_store' | 'affiliate_marketplace' | 'intraday_watch';
  category?: PromptCategory;
  newness?: 'new_today' | 'posted_24h' | 'posted_7d' | 'never_used';
  minCommPct?: number;
  minEstCommThb?: number;
  minPrice?: number;
  maxPrice?: number;
  minRating?: number;
  shopType?: 'mall' | 'preferred_plus' | 'preferred' | 'standard';
  inStockOnly?: boolean | '1' | 'true' | '0' | 'false';
  hasAffiliateSales?: boolean | '1' | 'true' | '0' | 'false';
}

export type ProductDetailSection = 'all' | 'score' | 'sales' | 'usage' | 'jobs';

export const scoreReason = (code: string) => ({
  'store-baseline-unknown': 'ยังไม่มีข้อมูลเทียบร้าน',
  'live-baseline-or-delta-unknown': 'ยังไม่มียอดขายที่เทียบได้',
  'acceleration-interval-unknown': 'ยังขาดช่วงยอดขายสำหรับอัตราเร่ง',
  'posted-at-unknown': 'ไม่ทราบวันลงสินค้า',
  'snapshot-stale': 'ข้อมูลสแกนไม่สด',
  'commission-rate-unknown': 'ยังไม่ทราบอัตราค่าคอมมิชชั่น',
  'sales-momentum-unknown': 'ยังไม่ทราบยอดขาย',
  'trust-signals-unknown': 'ยังขาดข้อมูลความน่าเชื่อถือ',
  'affiliate-roi-untested': 'ยังไม่มีประวัติปิดออเดอร์จริงจาก Shopee Video',
}[code] ?? code);

function isTruthyFlag(value: boolean | '1' | 'true' | '0' | 'false' | undefined): boolean {
  return value === true || value === '1' || value === 'true';
}

function affiliateDbStamp(contentRoot?: string): string {
  if (!contentRoot) return '';
  try {
    const s = statSync(join(contentRoot, 'state', 'affiliate.sqlite'));
    return `:${s.size}:${Math.trunc(s.mtimeMs)}`;
  } catch {
    return '';
  }
}

export function createDiscoveryService(db: SqliteDatabase, repos: Repositories, content?: ContentStore, contentRoot?: string) {
  const stmtCache = new Map<string, ReturnType<SqliteDatabase['prepare']>>();
  const stmt = (sql: string) => {
    if (Object.hasOwn(db, 'prepare')) return db.prepare(sql);
    let s = stmtCache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      stmtCache.set(sql, s);
    }
    return s;
  };
  const initialFns = [
    repos.dailySets.getByDate,
    repos.dailyItems.listForSet,
    repos.useEvents.lastEffectiveUse,
    repos.useEvents.effectiveCount,
    repos.observations.scoreHistory,
    repos.observations.scorePeers,
    repos.observations.firstSeenAt,
    repos.stores.get,
    repos.stores.isActive,
    db.prepare,
  ] as const;
  const hasRepoSpy = () =>
    repos.dailySets.getByDate !== initialFns[0]
    || repos.dailyItems.listForSet !== initialFns[1]
    || repos.useEvents.lastEffectiveUse !== initialFns[2]
    || repos.useEvents.effectiveCount !== initialFns[3]
    || repos.observations.scoreHistory !== initialFns[4]
    || repos.observations.scorePeers !== initialFns[5]
    || repos.observations.firstSeenAt !== initialFns[6]
    || repos.stores.get !== initialFns[7]
    || repos.stores.isActive !== initialFns[8]
    || db.prepare !== initialFns[9];

  const listProjectionCache = new Map<
    string,
    {
      atMs: number;
      nextBoundaryMs: number;
      policy: ScorePolicy;
      all: ReturnType<typeof base>;
      summary: { scanned: number; eligible: number; selected: number; waiting: number };
      priority: Map<string, number>;
    }
  >();
  const scores = createScoreService(db, repos, contentRoot);
  const policies = createScorePolicyService(db, repos);

  // All caches are local to a synchronous projection. The next request reads new
  // policy, membership, use/reversal and cohort data from the repositories.
  const createReadContext = (at: string, policy = policies.active(at)) => {
    const score = scores.createReadContext();
    const dailySet = repos.dailySets.getByDate(bangkokDate(at));
    const dailyItems = new Map<string, ReturnType<typeof repos.dailyItems.listForSet>[number]>();
    for (const item of dailySet ? repos.dailyItems.listForSet(dailySet.dailySetId) : []) {
      if (item.status !== 'removed') {
        const key = JSON.stringify([item.shopId, item.itemId]);
        if (!dailyItems.has(key)) dailyItems.set(key, item);
      }
    }
    let retired: Set<string> | undefined;
    const retiredKeys = () =>
      retired ?? (retired = new Set((stmt("SELECT setting_key FROM settings WHERE setting_key LIKE 'retired-product:%'").all() as { setting_key: string }[]).map(r => r.setting_key)));

    let catalogMapCache: Map<string, ProductCatalogRecord> | undefined;
    const catalogMap = () => catalogMapCache ?? (catalogMapCache = repos.catalog.listMap());

    let storeDefaultCatCache: Map<string, string | null> | undefined;
    const storeDefaultCategory = (storeKey: string): string | null => {
      if (!storeDefaultCatCache) {
        storeDefaultCatCache = new Map();
        try {
          const cols = stmt('PRAGMA table_info(stores)').all() as Array<{ name: string }>;
          if (cols.some(c => c.name === 'default_prompt_category')) {
            const rows = stmt('SELECT store_key, default_prompt_category FROM stores').all() as Array<{ store_key: string; default_prompt_category: string | null }>;
            for (const r of rows) storeDefaultCatCache.set(r.store_key, r.default_prompt_category);
          }
        } catch {
          // Schema < v8 fallback
        }
      }
      return storeDefaultCatCache.get(storeKey) ?? null;
    };

    let newTodayKeysCache: Set<string> | undefined;
    const newTodayKeys = (): Set<string> => {
      if (!newTodayKeysCache) {
        newTodayKeysCache = new Set();
        for (const d of repos.discoveries.newOnBangkokDate(bangkokDate(at))) {
          for (const id of d.newItemIds) newTodayKeysCache.add(id);
        }
      }
      return newTodayKeysCache;
    };

    const counts = new Map<string, number>();
    const firstSeen = new Map<string, string | null>();
    const stores = new Map<string, ReturnType<typeof repos.stores.get>>();
    const active = new Map<string, boolean>();
    const memo = <T>(values: Map<string, T>, key: string, read: () => T): T => {
      if (!values.has(key)) values.set(key, read());
      return values.get(key)!;
    };
    return {
      score,
      policy,
      dailyItems,
      retiredKeys,
      catalogMap,
      storeDefaultCategory,
      newTodayKeys,
      useCycles: (shopId: string, itemId: string) => memo(counts, JSON.stringify([shopId, itemId]), () => repos.useEvents.effectiveCount(shopId, itemId)),
      firstSeen: (shopId: string, itemId: string) => memo(firstSeen, JSON.stringify([shopId, itemId]), () => repos.observations.firstSeenAt(shopId, itemId)),
      store: (key: string) => memo(stores, key, () => repos.stores.get(key)),
      active: (key: string) => memo(active, key, () => repos.stores.isActive(key)),
    };
  };

  const eligibility = (
    observation: ObservationRecord,
    at: string,
    context: ReturnType<typeof createReadContext>,
    summaryOnly = false,
    displayHistory = true,
  ) => {
    context.score.observe(observation);
    const policy = context.policy;
    const v2Mode = isV2Policy(policy);
    const last = context.score.lastUse(observation.shopId, observation.itemId);
    const useCycles = !last
      ? (summaryOnly ? null : 0)
      : summaryOnly && policy.maxUseCycles === null
        ? null
        : context.useCycles(observation.shopId, observation.itemId);
    const qualified = context.score.qualified(observation.observationId);
    const score = qualified ? scores.evaluate(observation.observationId, at, policy, context.score) : null;
    // Every used product in sniper-v1 needs canonical history before admission/ranking.
    // Unused display deltas wait until the product is actually returned on the page.
    const history = !v2Mode && qualified && ((!summaryOnly && displayHistory) || last) ? context.score.history(observation) : [];
    const cooldownUntil = last ? new Date(Date.parse(last.occurredAt) + policy.cooldownHours * 3600000).toISOString() : null;
    const reasons: string[] = [];
    if (Date.parse(observation.observedAt) > Date.parse(at)) reasons.push('เวลาผลสแกนอยู่ในอนาคต');
    if (!context.active(observation.storeKey)) reasons.push('ร้านเลิกติดตามแล้ว');
    if (!qualified) reasons.push('ร้านยังสแกนไม่สำเร็จ');
    if (!observation.extraComm) reasons.push('ไม่พบ ExtraCOMM');

    if (v2Mode) {
      if (score?.v2 && !score.v2.passesHardGates) reasons.push(...score.v2.hardGateFailures);
      if (last) {
        if (policy.maxUseCycles !== null && useCycles !== null && useCycles >= policy.maxUseCycles) reasons.push('ครบเพดานรอบใช้');
        if (cooldownUntil && Date.parse(cooldownUntil) > Date.parse(at)) reasons.push('ยังอยู่ในช่วงพัก');
        if (!score?.complete) reasons.push(...(score?.reasons.map(scoreReason) ?? ['ยังไม่มีคะแนนที่ประเมินได้']));
      }
    } else if (last) {
      if (policy.maxUseCycles !== null && useCycles !== null && useCycles >= policy.maxUseCycles) reasons.push('ครบเพดานรอบใช้');
      if (cooldownUntil && Date.parse(cooldownUntil) > Date.parse(at)) reasons.push('ยังอยู่ในช่วงพัก');
      if (!score?.complete) reasons.push(...(score?.reasons.map(scoreReason) ?? ['ยังไม่มีคะแนนที่ประเมินได้']));
      if (Number(score?.quality.storePeerCount ?? 0) + 1 < 10 || Number(score?.quality.livePeerCount ?? 0) + 1 < 10) {
        reasons.push('ข้อมูลเทียบร้านต้องมีอย่างน้อย 10 สินค้า');
      }
      if (!history[2] || Date.parse(history[2].observedAt) < Date.parse(last.occurredAt)) {
        reasons.push('รอช่วงยอดขายที่เทียบได้หลังใช้ล่าสุด');
      }
      if (score?.deltas.current === null || score?.deltas.previous === null) reasons.push('รอช่วงยอดขาย exact สองช่วง');
      else if ((score?.deltas.current ?? 0) <= 0) reasons.push('ยังไม่มียอดขายเพิ่ม');
    }

    const key = JSON.stringify([observation.shopId, observation.itemId]);
    const dailyItem = context.dailyItems.get(key);
    return { policy, last, useCycles, qualified, score, history, cooldownUntil, reasons, dailyItem };
  };

  const displayDetails = (observation: ObservationRecord, context: ReturnType<typeof createReadContext>, skipSnapshot = false) => {
    const key = JSON.stringify([observation.shopId, observation.itemId]);
    const dailyItem = context.dailyItems.get(key);
    const snapshot = !skipSnapshot && dailyItem
      ? stmt('SELECT json FROM daily_score_snapshots WHERE daily_item_id=?').get(dailyItem.dailyItemId) as { json: string } | undefined
      : undefined;
    const history = context.score.qualified(observation.observationId) ? context.score.history(observation) : [];
    return {
      selectionScore: snapshot
        ? (JSON.parse(snapshot.json) as { policy: ScorePolicy; result: ReturnType<typeof scores.evaluate>; selectedAt: string })
        : null,
      salesDelta: history[1] ? exactDelta(history[1], observation)?.delta ?? null : null,
    };
  };

  const row = (
    observation: ObservationRecord,
    at: string,
    context: ReturnType<typeof createReadContext>,
    withDisplayDetails = true,
    isCompact = false,
  ) => {
    const projection = eligibility(observation, at, context, false, withDisplayDetails);
    const { policy, last, qualified, score, history, cooldownUntil, reasons, dailyItem } = projection;
    const useCycles = projection.useCycles!;
    const eligible = reasons.length === 0;
    const firstSeenAt = !isCompact || (eligible && !last && observation.postedAt === null)
      ? context.firstSeen(observation.shopId, observation.itemId)
      : null;

    const prodKey = `${observation.shopId}:${observation.itemId}`;
    const catalog = context.catalogMap().get(prodKey);
    const scoreV2 = score?.v2 ?? scores.evaluateV2(observation, at, policy, context.score, !!last);
    const category = classifyProductCategory({
      title: observation.title,
      shopeeCatId: observation.shopeeCatId ?? catalog?.shopeeCatId ?? null,
      categoryPath: observation.categoryPath ?? catalog?.categoryPath ?? null,
      storeDefaultCategory: context.storeDefaultCategory(observation.storeKey),
      manualCategory: catalog?.promptCategorySource === 'manual' ? catalog.promptCategory : null,
    });

    const candidate: SelectionCandidate = {
      observation,
      firstSeenAt,
      lastEffectiveUseAt: last?.occurredAt ?? null,
      score: score?.score ?? 0,
      scoreComplete: score?.complete ?? false,
      storePeerCount: Number(score?.quality.storePeerCount ?? 0),
      livePeerCount: Number(score?.quality.livePeerCount ?? 0),
      beforePreviousAt: history[2]?.observedAt ?? null,
      previousDelta: score?.deltas.previous ?? null,
      currentDelta: score?.deltas.current ?? null,
      hot: score?.hot ?? false,
      useCycles,
      passesHardGates: scoreV2.passesHardGates,
    };
    const usedToday = Boolean(last && bangkokDate(last.occurredAt) === bangkokDate(at));
    const discoveredAt = firstSeenAt ?? catalog?.firstSeenAt ?? observation.observedAt;
    const isNewToday = context.newTodayKeys().has(prodKey);

    return {
      product: {
        ...observation,
        firstSeenAt: candidate.firstSeenAt,
        storeName: context.store(observation.storeKey)?.name ?? observation.storeKey,
      },
      score,
      scoreV2,
      category,
      economics: scoreV2.economics,
      affiliateRoi: scoreV2.affiliateRoi,
      discoveredAt,
      isNewToday,
      policy,
      ...(withDisplayDetails ? displayDetails(observation, context) : { selectionScore: null, salesDelta: null }),
      selected: !!dailyItem,
      rank: dailyItem?.rank ?? null,
      dailyStatus: dailyItem?.status ?? null,
      usedToday,
      eligible,
      reasons: [...new Set(reasons)],
      group: last ? 'used' : 'new',
      useCycles,
      reuseCycles: Math.max(0, useCycles - 1),
      lastUsedAt: last?.occurredAt ?? null,
      cooldownUntil,
      quality: qualified ? 'fresh' : 'incomplete',
      candidate,
    };
  };

  const baseObservations = (q: ProductQuery, at: string, context: ReturnType<typeof createReadContext>) => {
    for (const d of [q.from, q.to]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw Error('Invalid date scope');
    const padIso = (isoDate: string, deltaDays: number) =>
      new Date(Date.parse(isoDate + 'T00:00:00.000Z') + deltaDays * 86400000).toISOString().slice(0, 10);
    const view = q.view ?? 'today';
    const date = bangkokDate(at);
    const params: string[] = [];
    let where = "r.purpose='normal'";
    if (view === 'today') {
      where += ` AND o.observed_at>='${padIso(date, -2)}' AND o.observed_at<'${padIso(date, 2)}' AND date(o.observed_at,'+7 hours')=?`;
      params.push(date);
    }
    if (view === 'selected') {
      where += " AND EXISTS(SELECT 1 FROM daily_items i JOIN daily_sets d ON i.daily_set_id=d.daily_set_id WHERE d.local_date=? AND d.kind='daily' AND i.shop_id=o.shop_id AND i.item_id=o.item_id AND i.included=1 AND i.status!='removed')";
      params.push(date);
    }
    const scope = (alias: string) => [
      ...(q.from ? [`${alias}.observed_at>='${padIso(q.from, -2)}' AND date(${alias}.observed_at,'+7 hours')>='${q.from}'`] : []),
      ...(q.to ? [`${alias}.observed_at<'${padIso(q.to, 2)}' AND date(${alias}.observed_at,'+7 hours')<='${q.to}'`] : []),
    ];
    where += scope('o').map(c => ' AND ' + c).join('');
    const rows = stmt(
      `SELECT o.observation_id AS id FROM observations o JOIN rounds r ON o.round_id=r.round_id WHERE ${where} AND NOT EXISTS(SELECT 1 FROM observations n JOIN rounds nr ON n.round_id=nr.round_id WHERE nr.purpose='normal' ${scope('n').map(c => ' AND ' + c).join('')} AND n.shop_id=o.shop_id AND n.item_id=o.item_id AND (n.observed_at>o.observed_at OR (n.observed_at=o.observed_at AND n.observation_id>o.observation_id)))`,
    ).all(...params) as { id: string }[];
    const retired = context.retiredKeys();
    return rows.map(r => context.score.get(r.id)!).filter(o => !retired.has('retired-product:' + o.shopId + ':' + o.itemId));
  };

  const base = (q: ProductQuery, at: string, context = createReadContext(at), withDisplayDetails = true, isCompact = false) =>
    baseObservations(q, at, context).map(observation => row(observation, at, context, withDisplayDetails, isCompact));

  const listWithContext = (
    q: ProductQuery,
    at: string,
    previewPolicy: ScorePolicy | undefined,
    context?: ReturnType<typeof createReadContext>,
  ) => {
    const limit = q.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid limit');
    const isCompact = isTruthyFlag(q.compact);
    const spy = hasRepoSpy();
    const atMs = Date.parse(at);
    const dbStamp = !spy && !previewPolicy && !context
      ? `${stmt('SELECT count(*) FROM sqlite_schema').get() ? db.pragma('data_version', { simple: true }) : 0}:${(stmt('SELECT total_changes() c').get() as { c: number }).c}${affiliateDbStamp(contentRoot)}`
      : '';
    const cacheKey = !spy && !previewPolicy && !context
      ? `${dbStamp}|${q.view ?? 'today'}|${q.from ?? ''}|${q.to ?? ''}|${bangkokDate(at)}|${isCompact ? 1 : 0}`
      : '';
    const cached = !spy && !previewPolicy && !context ? listProjectionCache.get(cacheKey) : undefined;
    let all: ReturnType<typeof base>;
    let summary: { scanned: number; eligible: number; selected: number; waiting: number };
    let priority: Map<string, number>;
    let policyUsed: ScorePolicy;

    if (cached && atMs >= cached.atMs && atMs < cached.nextBoundaryMs) {
      all = cached.all;
      summary = cached.summary;
      priority = cached.priority;
      policyUsed = cached.policy;
      context = createReadContext(at, policyUsed);
    } else {
      const activeContext = context ?? createReadContext(at, previewPolicy);
      context = activeContext;
      all = base(q, at, activeContext, false, isCompact);
      summary = {
        scanned: all.length,
        eligible: all.filter(r => r.eligible).length,
        selected: all.filter(r => r.selected).length,
        waiting: all.filter(r => !r.eligible && !r.selected).length,
      };
      const ranked = rankCandidates(all.filter(r => r.eligible).map(r => r.candidate), at, activeContext.policy);
      priority = new Map(ranked.map((r, i) => [r.candidate.observation.observationId, i]));
      policyUsed = activeContext.policy;
      if (cacheKey && Number.isFinite(atMs)) {
        let nextBoundaryMs = Number.POSITIVE_INFINITY;
        for (const r of all) {
          if (r.cooldownUntil) {
            const cMs = Date.parse(r.cooldownUntil);
            if (cMs > atMs && cMs < nextBoundaryMs) nextBoundaryMs = cMs;
          }
          const oMs = Date.parse(r.product.observedAt);
          if (oMs > atMs && oMs < nextBoundaryMs) nextBoundaryMs = oMs;
        }
        if (listProjectionCache.size >= 8) listProjectionCache.clear();
        listProjectionCache.set(cacheKey, { atMs, nextBoundaryMs, policy: policyUsed, all, summary, priority });
      }
    }

    const inStockOnly = isTruthyFlag(q.inStockOnly);
    const hasAffiliateSales = isTruthyFlag(q.hasAffiliateSales);
    const todayBkk = bangkokDate(at);
    const filtered = all.filter(r => {
      if (q.search && !`${r.product.title ?? ''} ${r.product.storeName} ${r.product.shopId}:${r.product.itemId}`.toLocaleLowerCase().includes(q.search.toLocaleLowerCase())) return false;
      if (q.store && r.product.storeKey !== q.store) return false;
      if (q.status && q.status !== (r.selected ? 'selected' : r.eligible ? 'eligible' : 'waiting')) return false;
      if (q.group && r.group !== q.group) return false;
      if (q.quality && !(q.quality === 'missing-date' ? r.product.postedAt === null : ['exact', 'rounded', 'unknown'].includes(q.quality) ? r.product.salesPrecision === q.quality : r.quality === q.quality)) return false;
      if (q.from && bangkokDate(r.product.observedAt) < q.from) return false;
      if (q.to && bangkokDate(r.product.observedAt) > q.to) return false;
      if (q.source && (r.product.discoverySource ?? 'tracked_store') !== q.source) return false;
      if (q.category && r.category.category !== q.category) return false;
      if (q.newness) {
        if (q.newness === 'new_today') {
          if (!r.isNewToday && bangkokDate(r.discoveredAt) !== todayBkk) return false;
        } else if (q.newness === 'posted_24h') {
          const pMs = r.product.postedAt && r.product.dateStatus === 'valid' && !r.product.dateIncomplete ? Date.parse(r.product.postedAt) : NaN;
          if (!Number.isFinite(pMs) || pMs > atMs || atMs - pMs > 24 * 3_600_000) return false;
        } else if (q.newness === 'posted_7d') {
          const pMs = r.product.postedAt && r.product.dateStatus === 'valid' && !r.product.dateIncomplete ? Date.parse(r.product.postedAt) : NaN;
          if (!Number.isFinite(pMs) || pMs > atMs || atMs - pMs > 7 * 86_400_000) return false;
        } else if (q.newness === 'never_used') {
          if (r.group !== 'new') return false;
        }
      }
      if (q.minCommPct !== undefined) {
        if (r.economics.effectiveRateBps === null || r.economics.effectiveRateBps / 100 < q.minCommPct) return false;
      }
      if (q.minEstCommThb !== undefined) {
        if (r.economics.estCommThb === null || r.economics.estCommThb < q.minEstCommThb) return false;
      }
      if (q.minPrice !== undefined) {
        if (r.product.price === null || r.product.price < q.minPrice) return false;
      }
      if (q.maxPrice !== undefined) {
        if (r.product.price === null || r.product.price > q.maxPrice) return false;
      }
      if (q.minRating !== undefined) {
        if (r.product.rating === null || r.product.rating < q.minRating) return false;
      }
      if (q.shopType && r.product.shopType !== q.shopType) return false;
      if (inStockOnly && r.product.stock !== null && r.product.stock !== undefined && r.product.stock <= 0) return false;
      if (hasAffiliateSales && (r.affiliateRoi?.orders ?? 0) <= 0) return false;
      return true;
    });

    filtered.sort((a, b) => {
      let n = 0;
      switch (q.sort) {
        case 'title':
          n = (a.product.title ?? '').localeCompare(b.product.title ?? '', 'th');
          break;
        case 'recent':
          n = b.product.observedAt.localeCompare(a.product.observedAt);
          break;
        case 'uses':
          n = b.useCycles - a.useCycles;
          break;
        case 'score':
          n = (b.score?.score ?? -1) - (a.score?.score ?? -1);
          break;
        case 'score_v2':
          n = b.scoreV2.score - a.scoreV2.score;
          break;
        case 'est_comm_thb':
          n = (b.economics.estCommThb ?? -1) - (a.economics.estCommThb ?? -1);
          break;
        case 'comm_rate':
          n = (b.economics.effectiveRateBps ?? -1) - (a.economics.effectiveRateBps ?? -1);
          break;
        case 'velocity_24h':
          n = (b.scoreV2.deltas.current ?? -1) - (a.scoreV2.deltas.current ?? -1);
          break;
        case 'sold_30d':
          n = (b.scoreV2.deltas.sold30d ?? -1) - (a.scoreV2.deltas.sold30d ?? -1);
          break;
        case 'newest_posted': {
          const ap = a.product.postedAt ? Date.parse(a.product.postedAt) : -Infinity;
          const bp = b.product.postedAt ? Date.parse(b.product.postedAt) : -Infinity;
          n = (Number.isFinite(bp) ? bp : -Infinity) - (Number.isFinite(ap) ? ap : -Infinity);
          break;
        }
        case 'newest_discovered': {
          const ad = Date.parse(a.discoveredAt);
          const bd = Date.parse(b.discoveredAt);
          n = (Number.isFinite(bd) ? bd : -Infinity) - (Number.isFinite(ad) ? ad : -Infinity);
          break;
        }
        case 'price':
          n = (b.product.price ?? -1) - (a.product.price ?? -1);
          break;
        default:
          n = previewPolicy
            ? (priority.get(a.product.observationId) ?? Infinity) - (priority.get(b.product.observationId) ?? Infinity)
            : Number(b.selected) - Number(a.selected)
              || ((a.selected ? a.rank : priority.get(a.product.observationId)) ?? Infinity)
                - ((b.selected ? b.rank : priority.get(b.product.observationId)) ?? Infinity);
      }
      return n || a.product.shopId.localeCompare(b.product.shopId) || a.product.itemId.localeCompare(b.product.itemId);
    });

    const { cursor, ...query } = q;
    const signature = createHash('sha256').update(JSON.stringify(query)).digest('hex');
    let offset = 0;
    if (cursor) {
      let parsed: { signature: string; offset: number };
      try {
        parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      } catch {
        throw Error('Invalid product cursor');
      }
      if (parsed.signature !== signature || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0) {
        throw Error('Invalid product cursor');
      }
      offset = parsed.offset;
    }

    let contentAvailable = !!content;
    const items = filtered.slice(offset, offset + limit).map(({ candidate, ...r }) => {
      const details = displayDetails(r.product, context, isCompact);
      let section: ReturnType<typeof contentProductSummary> | null = null;
      if (!isCompact) {
        try {
          section = content ? contentProductSummary(content, r.product.shopId, r.product.itemId) : null;
        } catch {
          contentAvailable = false;
        }
      }
      return { ...r, ...details, content: section };
    });
    return {
      items,
      total: filtered.length,
      summary,
      nextCursor: offset + limit < filtered.length
        ? Buffer.from(JSON.stringify({ signature, offset: offset + limit })).toString('base64url')
        : null,
      updatedAt: at,
      contentAvailable,
    };
  };

  const list = (q: ProductQuery = {}, at = new Date().toISOString(), previewPolicy?: ScorePolicy) =>
    listWithContext(q, at, previewPolicy);

  return {
    list,
    storeSummary: (at = new Date().toISOString()) => {
      // Aggregate the same NORMAL product projection before paging or UI filters.
      // Onboarding/recovery previews never enter this source.
      const context = createReadContext(at);
      const rows = baseObservations({ view: 'today' }, at, context).map(product => {
        const { reasons, dailyItem } = eligibility(product, at, context, true);
        return { product, eligible: reasons.length === 0, selected: !!dailyItem };
      });
      const stores = new Map<
        string,
        { storeKey: string; scanned: number; eligible: number; selected: number; waiting: number; latestObservedAt: string | null }
      >();
      for (const r of rows) {
        const value = stores.get(r.product.storeKey) ?? {
          storeKey: r.product.storeKey,
          scanned: 0,
          eligible: 0,
          selected: 0,
          waiting: 0,
          latestObservedAt: null,
        };
        value.scanned++;
        if (r.eligible) value.eligible++;
        if (r.selected) value.selected++;
        if (!r.eligible && !r.selected) value.waiting++;
        if (!value.latestObservedAt || r.product.observedAt > value.latestObservedAt) {
          value.latestObservedAt = r.product.observedAt;
        }
        stores.set(r.product.storeKey, value);
      }
      return {
        summary: {
          scanned: rows.length,
          eligible: rows.filter(r => r.eligible).length,
          selected: rows.filter(r => r.selected).length,
          waiting: rows.filter(r => !r.eligible && !r.selected).length,
        },
        stores: [...stores.values()],
      };
    },
    preview: (policy: ScorePolicy, at = new Date().toISOString()) => {
      const context = createReadContext(at);
      const active = context.policy;
      const beforeRows = base({}, at, context);
      const afterContext = { ...context, policy };
      const afterRows = beforeRows.map(r => row(r.product, at, afterContext));
      const ranks = (rows: typeof beforeRows, p: ScorePolicy) =>
        new Map(rankCandidates(rows.filter(r => r.eligible).map(r => r.candidate), at, p).map((r, i) => [r.candidate.observation.observationId, i + 1]));
      const beforeRanks = ranks(beforeRows, active);
      const afterRanks = ranks(afterRows, policy);
      const old = new Map(beforeRows.map(r => [r.product.observationId, r]));
      const before = listWithContext({ limit: 100 }, at, active, context);
      const after = listWithContext({ limit: 100 }, at, policy, afterContext);
      const comparisons = after.items.map(r => {
        const previous = old.get(r.product.observationId)!;
        return {
          observationId: r.product.observationId,
          beforeScore: previous.score?.score ?? null,
          beforeRank: beforeRanks.get(r.product.observationId) ?? null,
          afterRank: afterRanks.get(r.product.observationId) ?? null,
          beforeEligible: previous.eligible,
          afterEligible: r.eligible,
          beforeReason: previous.reasons[0] ?? null,
          afterReason: r.reasons[0] ?? null,
        };
      });
      const target = Number(repos.settings.get('api:daily-target')?.value.count ?? 20);
      const mix = policy.newProductPercent == null ? null : selectionMixTargets(target, policy.newProductPercent);
      const selection = createSelectionService(db, repos, content ? selectionLockAdapter(content) : undefined, contentRoot);
      const daily = selection.read(at);
      const source = daily.sourceRoundId ?? daily.readiness.sourceRoundId;
      const occupied = new Set([...selection.occupiedInventoryKeys(daily.dailySetId), ...selection.excludedKeys(daily.dailySetId)]);
      const prodLocked = new Set(selection.productionLockedKeys(daily.dailySetId, daily.items));
      const eligible = (source ? selection.ranked(source, at, policy, true, true) : []).filter(({ candidate }) => {
        const k = `${candidate.observation.shopId}:${candidate.observation.itemId}`;
        return !occupied.has(k) || prodLocked.has(k);
      });
      const availableNew = eligible.filter(r => r.group === 'new').length;
      const availableReuse = eligible.length - availableNew;
      let projectedNew = Math.min(availableNew, mix?.newTarget ?? target);
      let projectedReuse = Math.min(availableReuse, mix?.reuseTarget ?? Math.max(0, target - projectedNew));
      projectedNew += Math.min(availableNew - projectedNew, Math.max(0, target - projectedNew - projectedReuse));
      projectedReuse += Math.min(availableReuse - projectedReuse, Math.max(0, target - projectedNew - projectedReuse));
      return {
        before,
        after,
        comparisons,
        allocation: {
          target,
          ...mix,
          availableNew,
          availableReuse,
          projectedNew,
          projectedReuse,
          shortage: Math.max(0, target - projectedNew - projectedReuse),
        },
      };
    },
    detail: (shopId: string, itemId: string, offset = 0, at = new Date().toISOString(), sectionMode: ProductDetailSection = 'all') => {
      const o = stmt(
        "SELECT o.observation_id AS id FROM observations o JOIN rounds r ON o.round_id=r.round_id WHERE shop_id=? AND item_id=? AND r.purpose='normal' ORDER BY observed_at DESC,observation_id DESC LIMIT 1",
      ).get(shopId, itemId) as { id: string } | undefined;
      if (!o) throw Error('Product not found');
      const context = createReadContext(at);
      const { candidate, ...item } = row(context.score.get(o.id)!, at, context);
      const needSales = sectionMode === 'all' || sectionMode === 'sales';
      const needUsage = sectionMode === 'all' || sectionMode === 'usage';
      const needJobs = sectionMode === 'all' || sectionMode === 'usage' || sectionMode === 'jobs';
      const observations = needSales
        ? (stmt('SELECT o.observation_id AS id,r.purpose FROM observations o JOIN rounds r ON o.round_id=r.round_id WHERE shop_id=? AND item_id=? ORDER BY observed_at DESC,observation_id DESC LIMIT 50 OFFSET ?').all(shopId, itemId, offset) as { id: string; purpose: string }[]).map(r => {
            const observation = repos.observations.get(r.id)!;
            const h = exactDisplayed(observation) !== null && repos.observations.isQualified(r.id)
              ? repos.observations.scoreHistory(shopId, itemId, observation.observedAt, observation.roundId, 2)
              : [];
            return { ...observation, purpose: r.purpose, salesDelta: h[1] ? exactDelta(h[1], observation)?.delta ?? null : null };
          })
        : [];
      const count = needSales
        ? (stmt('SELECT count(*) AS n FROM observations WHERE shop_id=? AND item_id=?').get(shopId, itemId) as { n: number }).n
        : 0;
      const useRows = needUsage
        ? (stmt('SELECT use_event_id AS id,idempotency_key AS action FROM use_events WHERE shop_id=? AND item_id=? ORDER BY occurred_at DESC,created_at DESC,use_event_id DESC LIMIT 50 OFFSET ?').all(shopId, itemId, offset) as { id: string; action: string }[])
        : [];
      const useEventCount = needUsage
        ? (stmt('SELECT count(*) AS n FROM use_events WHERE shop_id=? AND item_id=?').get(shopId, itemId) as { n: number }).n
        : 0;
      const useHistory = needUsage
        ? useRows.map(r => ({ ...repos.useEvents.get(r.id)!, source: r.action.startsWith('studio-') ? 'studio' : 'manual' }))
        : [];
      let section: ReturnType<typeof contentProductHistory> | null = null;
      let summary: ReturnType<typeof contentProductSummary> | null = null;
      try {
        summary = content ? contentProductSummary(content, shopId, itemId) : null;
        section = needJobs && content
          ? contentProductHistory(content, shopId, itemId, offset, summary ?? undefined, sectionMode === 'usage' || sectionMode === 'jobs' ? sectionMode : 'all')
          : null;
      } catch {
        /* Collector facts remain available when Content cannot be read. */
      }
      return {
        item: { ...item, content: summary },
        observations,
        observationCount: count,
        nextObservationCursor: needSales && offset + observations.length < count ? String(offset + 50) : null,
        useHistory,
        useEventCount,
        nextUseCursor: needUsage && offset + useHistory.length < useEventCount ? String(offset + 50) : null,
        content: section,
        updatedAt: at,
      };
    },
  };
}
