import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AffiliateStore, openAffiliateDatabase } from '../src/affiliate/database.js';
import { captureCollectorPause, collectorPauseReport } from '../src/analytics/collector-pauses.js';
import { createApiServer } from '../src/api/server.js';
import { HYBRID_ADAPTER_VERSION, canonicalImageUrl, canonicalProductUrl } from '../src/collector/storefront-lane.js';
import { ingestHybridBatch } from '../src/collector/hybrid-engine.js';
import { classifyProductCategory, PROMPT_CATEGORIES, PROMPT_CATEGORY_META } from '../src/core/categories.js';
import { createDiscoveryService } from '../src/core/discovery.js';
import { createScorePolicyService, DEFAULT_V2_POLICY } from '../src/core/score-policy.js';
import { createScoreService } from '../src/core/score-service.js';
import {
  computeCommissionEconomics,
  DEFAULT_V2_HARD_GATES,
  DEFAULT_V2_WEIGHTS,
  evaluateHardGates,
  readAffiliateRoiMap,
  SCORE_V2_PRESETS,
  scoreProductV2,
} from '../src/core/score-v2.js';
import { createSelectionService } from '../src/core/selection-service.js';
import { createUseEventService } from '../src/core/use-events.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'v2-14-p04-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeHybridObs(overrides: Partial<ObservationRecord> = {}): ObservationRecord {
  const shopId = overrides.shopId ?? '239503851';
  const itemId = overrides.itemId ?? '1001';
  const observedAt = overrides.observedAt ?? '2026-11-22T02:00:00.000Z';
  return {
    observationId: overrides.observationId ?? `obs-${shopId}-${itemId}`,
    roundId: overrides.roundId ?? 'normal-2026-11-22-00',
    storeKey: overrides.storeKey ?? 'havaianas',
    shopId,
    itemId,
    title: overrides.title !== undefined ? overrides.title : 'HAVAIANAS Top Mix รองเท้าแตะ',
    imageUrl: overrides.imageUrl !== undefined ? overrides.imageUrl : canonicalImageUrl(`img-${itemId}`),
    productUrl: overrides.productUrl ?? canonicalProductUrl(shopId, itemId),
    observedAt,
    postedAt: overrides.postedAt !== undefined ? overrides.postedAt : '2026-11-21T10:00:00.000Z',
    price: overrides.price !== undefined ? overrides.price : 590,
    rating: overrides.rating !== undefined ? overrides.rating : 4.9,
    salesValue: overrides.salesValue !== undefined ? overrides.salesValue : 150,
    salesRaw: overrides.salesRaw !== undefined ? overrides.salesRaw : 150,
    salesPrecision: overrides.salesPrecision ?? 'exact',
    salesMetric: overrides.salesMetric ?? 'lifetime',
    salesSource: overrides.salesSource ?? 'response',
    extraComm: true,
    identityEvidence: 'configured-shop',
    adapterVersion: HYBRID_ADAPTER_VERSION,
    pageIndex: 0,
    cardText: overrides.title ?? 'HAVAIANAS Top Mix',
    badge: 'affiliate_offer:off-1',
    evidenceSource: 'response',
    rawCtime: 1795226400,
    historicalSold: overrides.salesValue !== undefined ? overrides.salesValue : 150,
    periodSold: overrides.periodSold !== undefined ? overrides.periodSold : 42,
    dateStatus: overrides.dateStatus ?? 'valid',
    dateSource: 'response',
    dateCandidates: [],
    dateIncomplete: false,
    discoverySource: overrides.discoverySource ?? 'tracked_store',
    videoCommissionRateBps: overrides.videoCommissionRateBps !== undefined ? overrides.videoCommissionRateBps : 700,
    sellerCommissionRateBps: overrides.sellerCommissionRateBps !== undefined ? overrides.sellerCommissionRateBps : 700,
    defaultCommissionRateBps: overrides.defaultCommissionRateBps !== undefined ? overrides.defaultCommissionRateBps : 0,
    sellerCommissionCapThb: overrides.sellerCommissionCapThb !== undefined ? overrides.sellerCommissionCapThb : null,
    platformCommissionCapThb: overrides.platformCommissionCapThb !== undefined ? overrides.platformCommissionCapThb : 225,
    stock: overrides.stock !== undefined ? overrides.stock : 40,
    ratingCount: overrides.ratingCount !== undefined ? overrides.ratingCount : 85,
    shopeeCatId: overrides.shopeeCatId !== undefined ? overrides.shopeeCatId : '100533',
    categoryPath: overrides.categoryPath !== undefined ? overrides.categoryPath : null,
    shopType: overrides.shopType !== undefined ? overrides.shopType : 'mall',
    offerId: overrides.offerId !== undefined ? overrides.offerId : 'off-1',
    scoutAccountId: overrides.scoutAccountId !== undefined ? overrides.scoutAccountId : 'scout-01',
    ...overrides,
  };
}

test('A1: 7 Canonical Categories obey strict precedence and classify non-footwear SKUs inside footwear stores accurately', () => {
  assert.equal(PROMPT_CATEGORIES.length, 7);
  assert.equal(PROMPT_CATEGORY_META.length, 7);

  // Representative live non-footwear SKU patterns inside footwear stores (storeDefault = FASHION_FOOTWEAR)
  const nonFootwearCases: Array<[string, string]> = [
    ['HAVAIANAS Mini Bag กระเป๋ามินิคล้องมือ', 'FASHION_APPAREL_BAGS'],
    ['ถุงเท้าแฟชั่นข้อสั้น ผ้าคอตตอนนุ่ม', 'FASHION_APPAREL_BAGS'],
    ['หมวกแก๊ปผ้าคอตตอนปักโลโก้', 'FASHION_APPAREL_BAGS'],
    ['ตัวติดรองเท้า Jibbitz การ์ตูนน่ารัก', 'FASHION_APPAREL_BAGS'],
    ['กระเป๋าใส่รองเท้ากันน้ำ พกพา', 'FASHION_APPAREL_BAGS'],
    ['สเปรย์กันน้ำรองเท้า สูตรปกป้องคราบ', 'HOME_LIVING'],
    ['น้ำยาเช็ดรองเท้าโฟม ไม่ต้องซักน้ำ', 'HOME_LIVING'],
    ['แผ่นรองส้นเท้าซิลิโคน กันกัด', 'HOME_LIVING'],
  ];
  for (const [title, expected] of nonFootwearCases) {
    const res = classifyProductCategory({
      title,
      shopeeCatId: '100533', // Even if broad footwear catid is present
      storeDefaultCategory: 'FASHION_FOOTWEAR',
    });
    assert.equal(res.category, expected, `"${title}" must classify as ${expected}, not ${res.category}`);
    assert.equal(res.source, 'keyword');
  }

  // Genuine footwear inside footwear store
  assert.equal(
    classifyProductCategory({ title: 'HAVAIANAS Top Mix รองเท้าแตะ', shopeeCatId: '100533', storeDefaultCategory: 'FASHION_FOOTWEAR' }).category,
    'FASHION_FOOTWEAR',
  );

  // All remaining domain categories
  assert.equal(classifyProductCategory({ title: 'เซรั่มวิตามินซี ลดจุดด่างดำ SPF50' }).category, 'BEAUTY_CARE');
  assert.equal(classifyProductCategory({ title: 'หูฟังบลูทูธไร้สาย Baseus ANC' }).category, 'GADGET_TECH');
  assert.equal(classifyProductCategory({ title: 'แก้วน้ำเก็บความเย็นสแตนเลส 900ml' }).category, 'HOME_LIVING');
  assert.equal(classifyProductCategory({ title: 'มัทฉะลาเต้แท้ ชาเขียวญี่ปุ่นชงดื่ม' }).category, 'FOOD_CONSUMABLE');

  // Precedence: Manual > CatID > Store Default > GENERAL
  const manual = classifyProductCategory({
    title: 'HAVAIANAS Mini Bag',
    shopeeCatId: '100535',
    storeDefaultCategory: 'FASHION_FOOTWEAR',
    manualCategory: 'BEAUTY_CARE',
  });
  assert.equal(manual.category, 'BEAUTY_CARE');
  assert.equal(manual.source, 'manual');

  const storeDefault = classifyProductCategory({ title: 'Mystery Item XYZ 2026', storeDefaultCategory: 'HOME_LIVING' });
  assert.equal(storeDefault.category, 'HOME_LIVING');
  assert.equal(storeDefault.source, 'store_default');

  const fallback = classifyProductCategory({ title: 'Mystery Item XYZ 2026' });
  assert.equal(fallback.category, 'GENERAL');
  assert.equal(fallback.source, 'fallback');
});

test('A2: sniper-v2 separates Platform ฿225 cap from Seller ExtraComm cap, re-normalizes missing pillars honestly, and enforces Hard Gates', () => {
  // 1. Separate Platform cap (฿225) vs Seller ExtraComm uncapped vs Seller AMS cap
  const uncappedSeller = computeCommissionEconomics({
    price: 5000,
    defaultCommissionRateBps: 500, // 5% = ฿250 -> capped at ฿225
    videoCommissionRateBps: 1000, // 10% = ฿500 -> uncapped
    sellerCommissionRateBps: 1000,
    platformCommissionCapThb: 225,
    sellerCommissionCapThb: null,
  });
  assert.equal(uncappedSeller.platformCommThb, 225);
  assert.equal(uncappedSeller.sellerCommThb, 500);
  assert.equal(uncappedSeller.estCommThb, 725);
  assert.equal(uncappedSeller.isPlatformCapped, true);
  assert.equal(uncappedSeller.isSellerCapped, false);

  const cappedSeller = computeCommissionEconomics({
    price: 5000,
    defaultCommissionRateBps: 500, // ฿250 -> capped ฿225
    videoCommissionRateBps: 1000, // ฿500 -> capped at AMS offer cap ฿100
    sellerCommissionRateBps: 1000,
    platformCommissionCapThb: 225,
    sellerCommissionCapThb: 100,
  });
  assert.equal(cappedSeller.platformCommThb, 225);
  assert.equal(cappedSeller.sellerCommThb, 100);
  assert.equal(cappedSeller.estCommThb, 325);
  assert.equal(cappedSeller.isPlatformCapped, true);
  assert.equal(cappedSeller.isSellerCapped, true);

  // Unknown rate/price never coerced to 0
  const unknownEcon = computeCommissionEconomics({
    price: 590,
    defaultCommissionRateBps: null,
    videoCommissionRateBps: null,
    sellerCommissionRateBps: null,
    platformCommissionCapThb: 225,
    sellerCommissionCapThb: null,
  });
  assert.equal(unknownEcon.estCommThb, null);
  assert.equal(unknownEcon.effectiveRateBps, null);

  // 2. Missing-data re-normalization (4/5 untested vs 5/5 with ROI vs 2/5 partial)
  const at = '2026-11-22T02:00:00.000Z';
  const prev = makeHybridObs({
    observationId: 'obs-prev',
    roundId: 'normal-2026-11-21-00',
    observedAt: '2026-11-21T02:00:00.000Z',
    salesValue: 130,
    scoutAccountId: 'scout-02', // Different scout! Must still produce exact 24h delta = 20
  });
  const beforePrev = makeHybridObs({
    observationId: 'obs-before',
    roundId: 'normal-2026-11-20-00',
    observedAt: '2026-11-20T02:00:00.000Z',
    salesValue: 130, // 0 delta -> breakout 0 -> 20!
    scoutAccountId: 'scout-01',
  });
  const current = makeHybridObs({ observedAt: at, salesValue: 150 });
  const v2Untested = scoreProductV2({
    current,
    history: [current, prev, beforePrev],
    used: false,
    now: at,
    weights: DEFAULT_V2_WEIGHTS,
    affiliateRoi: null,
  });
  assert.equal(v2Untested.confidence, '4/5');
  assert.deepEqual(v2Untested.missingPillars, ['roi']);
  assert.equal(v2Untested.availableWeight, 90);
  assert.equal(v2Untested.deltas.current, 20);
  assert.equal(v2Untested.deltas.previous, 0);
  assert.equal(v2Untested.breakout, true);
  assert.equal(v2Untested.hot, true);
  assert.ok(v2Untested.score >= 70 && v2Untested.score <= 100);
  // Verify exact re-normalized math: weightedSum / 90
  const expectedReweighted = Math.round((
    (v2Untested.pillars.commission! * 30
      + v2Untested.pillars.momentum! * 30
      + v2Untested.pillars.newness! * 20
      + v2Untested.pillars.trust! * 10) / 90
  ) * 100) / 100;
  assert.equal(v2Untested.score, expectedReweighted);

  // Sparse product with missing commission & postedAt: 2/5 confidence, still honest non-zero from momentum+trust
  const sparse = makeHybridObs({
    videoCommissionRateBps: null,
    sellerCommissionRateBps: null,
    defaultCommissionRateBps: null,
    postedAt: null,
    dateStatus: 'missing',
    salesValue: null,
    salesPrecision: 'unknown',
    periodSold: 25,
  });
  const v2Sparse = scoreProductV2({ current: sparse, history: [], used: false, now: at });
  assert.equal(v2Sparse.confidence, '2/5');
  assert.deepEqual(v2Sparse.missingPillars, ['commission', 'newness', 'roi']);
  assert.equal(v2Sparse.pillars.commission, null);
  assert.equal(v2Sparse.pillars.newness, null);
  assert.ok(v2Sparse.pillars.momentum! > 0, 'sold_30d provides cold-start Day-1 momentum');

  // 3. Hard Gates: stock=0 fails, low comm/price fails, 0-review brand-new product PASSES rating gate!
  const oos = makeHybridObs({ stock: 0 });
  assert.equal(evaluateHardGates(oos, computeCommissionEconomics(oos), DEFAULT_V2_HARD_GATES).length, 1);

  const zeroReviewNewDrop = makeHybridObs({ rating: 0, ratingCount: 0, price: 390, stock: 25 });
  assert.deepEqual(
    evaluateHardGates(zeroReviewNewDrop, computeCommissionEconomics(zeroReviewNewDrop), { ...DEFAULT_V2_HARD_GATES, minRating: 4.5 }),
    [],
    'brand-new 0-review drop must NOT be penalized by minRating gate when ratingCount < 5',
  );

  const poorlyRated = makeHybridObs({ rating: 3.6, ratingCount: 12, price: 390, stock: 25 });
  assert.equal(
    evaluateHardGates(poorlyRated, computeCommissionEconomics(poorlyRated), { ...DEFAULT_V2_HARD_GATES, minRating: 4.5 }).length,
    1,
    'product with >=5 reviews below minRating fails hard gate',
  );
  assert.equal(SCORE_V2_PRESETS.length, 4);
});

test('A2 & A3: affiliate.sqlite read-only ROI join, sniper-v2 70/30 New/Reuse quota + backfill (no 10-peer lock), and persisted projections', async () => {
  await withTempDir(dir => {
    // 1. Seed real state/affiliate.sqlite with Shopee Video completed vs cancelled vs other_affiliate checkouts
    const affDb = openAffiliateDatabase(dir);
    try {
      const affStore = new AffiliateStore(affDb);
      const nowIso = '2026-11-22T01:00:00.000Z';
      affStore.upsertV2ChannelAccount({
        affiliateAccountId: 'v2:channel-01',
        channelId: 'channel-01',
        displayLabel: 'Channel 1',
        archived: false,
        nowIso,
      });
      affStore.commitAccountSync({
        runId: 'run-1',
        operationId: 'op-1',
        affiliateAccountId: 'v2:channel-01',
        triggerKind: 'manual',
        rangeFrom: '2026-11-15',
        rangeTo: '2026-11-22',
        startedAt: nowIso,
        finishedAt: nowIso,
        checkoutCapMicro: 22_500_000,
        dailyClicks: [],
        validations: [],
        checkouts: [
        {
          checkoutId: 'ck-win-1',
          purchaseTime: 1795200000,
          purchaseLocalDate: '2026-11-21',
          checkoutCompleteTime: 1795210000,
          completeLocalDate: '2026-11-21',
          clickTime: 1795199000,
          clickId: 'cl-1',
          checkoutStatus: 'COMPLETED',
          conversionStatus: 2,
          internalSource: 'Shopeevideo-Shopee',
          trafficScope: 'shopee_video',
          referrerJson: null,
          userStatus: null,
          device: 'app',
          attributionType: 1,
          grossCommissionMicro: 15_000_000,
          cappedCommissionMicro: 15_000_000,
          totalBrandCommissionMicro: 15_000_000,
          estimatedTotalCommissionMicro: 15_000_000,
          affiliateNetCommissionMicro: 15_000_000,
          eligibleSellerCommissionMicro: 15_000_000,
          checkoutCapMicro: 22_500_000,
          isShopeeCapped: false,
          estimatedValidationMonth: '2026-12',
          validationInfoJson: null,
          sourceKind: 'cookie_sync',
          orders: [{
            orderId: 'ord-win-1',
            checkoutId: 'ck-win-1',
            orderSn: 'SN1',
            orderStatus: 'COMPLETED',
            displayOrderStatus: 2,
            shopeeOrderStatus: 3,
            shopType: 1,
            cancelReason: null,
            completeTime: 1795210000,
            completeLocalDate: '2026-11-21',
            fraudCompleteTime: null,
            affiliateTransactionId: null,
            isAmsCapped: false,
            isFixedFee: false,
            items: [{
              orderId: 'ord-win-1',
              checkoutId: 'ck-win-1',
              shopId: '239503851',
              shopName: 'Havaianas',
              itemId: '2001',
              itemName: 'Winner Item',
              modelId: 'm1',
              imgCode: null,
              qty: 2,
              itemPriceMicro: 59_000_000,
              actualAmountMicro: 118_000_000,
              refundedAmountMicro: 0,
              itemCommissionMicro: 15_000_000,
              cappedBrandCommissionMicro: 15_000_000,
              brandCommissionRate: 10000,
              platformCommissionRate: 0,
              attributionType: 1,
              globalCategoryLv1: 'Shoes',
              globalCategoryLv2: null,
              globalCategoryLv3: null,
              isFraud: false,
              fraudStatus: 0,
            }],
          }],
        },
        {
          checkoutId: 'ck-cancel-1',
          purchaseTime: 1795200000,
          purchaseLocalDate: '2026-11-21',
          checkoutCompleteTime: null,
          completeLocalDate: null,
          clickTime: 1795199000,
          clickId: 'cl-2',
          checkoutStatus: 'CANCELLED',
          conversionStatus: 3,
          internalSource: 'Shopeevideo-Shopee',
          trafficScope: 'shopee_video',
          referrerJson: null,
          userStatus: null,
          device: 'app',
          attributionType: 1,
          grossCommissionMicro: 0,
          cappedCommissionMicro: 0,
          totalBrandCommissionMicro: 0,
          estimatedTotalCommissionMicro: 0,
          affiliateNetCommissionMicro: 0,
          eligibleSellerCommissionMicro: 0,
          checkoutCapMicro: 22_500_000,
          isShopeeCapped: false,
          estimatedValidationMonth: null,
          validationInfoJson: null,
          sourceKind: 'cookie_sync',
          orders: [
            {
              orderId: 'ord-cancel-1',
              checkoutId: 'ck-cancel-1',
              orderSn: 'SN2',
              orderStatus: 'CANCELLED',
              displayOrderStatus: 3,
              shopeeOrderStatus: 4,
              shopType: 1,
              cancelReason: 'buyer',
              completeTime: null,
              completeLocalDate: null,
              fraudCompleteTime: null,
              affiliateTransactionId: null,
              isAmsCapped: false,
              isFixedFee: false,
              items: [{
                orderId: 'ord-cancel-1',
                checkoutId: 'ck-cancel-1',
                shopId: '239503851',
                shopName: 'Havaianas',
                itemId: '2002',
                itemName: 'Cancelled Item',
                modelId: 'm1',
                imgCode: null,
                qty: 1,
                itemPriceMicro: 59_000_000,
                actualAmountMicro: 59_000_000,
                refundedAmountMicro: 59_000_000,
                itemCommissionMicro: 0,
                cappedBrandCommissionMicro: 0,
                brandCommissionRate: 5000,
                platformCommissionRate: 0,
                attributionType: 1,
                globalCategoryLv1: null,
                globalCategoryLv2: null,
                globalCategoryLv3: null,
                isFraud: false,
                fraudStatus: 0,
              }],
            },
          ],
        },
        {
          checkoutId: 'ck-other-1',
          purchaseTime: 1795200000,
          purchaseLocalDate: '2026-11-21',
          checkoutCompleteTime: 1795210000,
          completeLocalDate: '2026-11-21',
          clickTime: 1795199000,
          clickId: 'cl-3',
          checkoutStatus: 'COMPLETED',
          conversionStatus: 2,
          internalSource: 'Web-Link',
          trafficScope: 'other_affiliate',
          referrerJson: null,
          userStatus: null,
          device: 'web',
          attributionType: 1,
          grossCommissionMicro: 9_000_000,
          cappedCommissionMicro: 9_000_000,
          totalBrandCommissionMicro: 9_000_000,
          estimatedTotalCommissionMicro: 9_000_000,
          affiliateNetCommissionMicro: 9_000_000,
          eligibleSellerCommissionMicro: 9_000_000,
          checkoutCapMicro: 22_500_000,
          isShopeeCapped: false,
          estimatedValidationMonth: '2026-12',
          validationInfoJson: null,
          sourceKind: 'cookie_sync',
          orders: [{
            orderId: 'ord-other-1',
            checkoutId: 'ck-other-1',
            orderSn: 'SN3',
            orderStatus: 'COMPLETED',
            displayOrderStatus: 2,
            shopeeOrderStatus: 3,
            shopType: 1,
            cancelReason: null,
            completeTime: 1795210000,
            completeLocalDate: '2026-11-21',
            fraudCompleteTime: null,
            affiliateTransactionId: null,
            isAmsCapped: false,
            isFixedFee: false,
            items: [{
              orderId: 'ord-other-1',
              checkoutId: 'ck-other-1',
              shopId: '239503851',
              shopName: 'Havaianas',
              itemId: '2003',
              itemName: 'Non-Video Order',
              modelId: 'm1',
              imgCode: null,
              qty: 1,
              itemPriceMicro: 40_000_000,
              actualAmountMicro: 40_000_000,
              refundedAmountMicro: 0,
              itemCommissionMicro: 9_000_000,
              cappedBrandCommissionMicro: 9_000_000,
              brandCommissionRate: 5000,
              platformCommissionRate: 0,
              attributionType: 1,
              globalCategoryLv1: null,
              globalCategoryLv2: null,
              globalCategoryLv3: null,
              isFraud: false,
              fraudStatus: 0,
            }],
          }],
        },
        ],
      });
    } finally {
      affDb.close();
    }

    const roiMap = readAffiliateRoiMap(dir);
    assert.equal(roiMap.get('239503851:2001')?.completedOrders, 1);
    assert.equal(roiMap.get('239503851:2001')?.netCommissionThb, 150);
    assert.equal(roiMap.get('239503851:2002')?.cancelledOrders, 1);
    assert.equal(roiMap.get('239503851:2002')?.cancelRate, 1);
    assert.equal(roiMap.has('239503851:2003'), false, 'non-Shopeevideo traffic is ignored in video ROI feedback');

    // 2. Test sniper-v2 selection with 70/30 New/Reuse quota on only 6 items (proves 10-peer lock is removed!)
    const db = openDatabase(join(dir, 'runtime.sqlite'));
    try {
      const repos = createRepositories(db);
      const at = '2026-11-22T02:00:00.000Z';
      repos.stores.create({ key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas', shopId: '239503851', limit: 30, traits: [] });
      repos.rounds.create({
        roundId: 'normal-2026-11-22-00', slot: '2026-11-22-00', purpose: 'normal', status: 'complete',
        startedAt: at, finishedAt: at, configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null,
      });
      repos.jobs.create({ jobId: 'job-hav', roundId: 'normal-2026-11-22-00', storeKey: 'havaianas', status: 'complete', scheduledAt: at, startedAt: at, finishedAt: at });

      // 4 New items (varying comm/price/sold) + 2 Reuse items (only 6 total — well below v1's 10-peer minimum!)
      const batchObs: ObservationRecord[] = [
        makeHybridObs({ observationId: 'o-new-low', itemId: '1001', price: 99, videoCommissionRateBps: 200, sellerCommissionRateBps: 200, periodSold: 2, postedAt: '2026-09-01T00:00:00.000Z' }),
        makeHybridObs({ observationId: 'o-new-high', itemId: '1002', price: 890, videoCommissionRateBps: 1500, sellerCommissionRateBps: 1500, periodSold: 180, postedAt: '2026-11-21T20:00:00.000Z' }),
        makeHybridObs({ observationId: 'o-new-mid', itemId: '1003', price: 450, videoCommissionRateBps: 800, sellerCommissionRateBps: 800, periodSold: 40, postedAt: '2026-11-19T00:00:00.000Z' }),
        makeHybridObs({ observationId: 'o-new-oos', itemId: '1004', price: 990, videoCommissionRateBps: 2000, sellerCommissionRateBps: 2000, stock: 0 }), // fails stock hard gate!
        makeHybridObs({ observationId: 'o-reuse-win', itemId: '2001', price: 790, videoCommissionRateBps: 1000, sellerCommissionRateBps: 1000, periodSold: 120 }),
        makeHybridObs({ observationId: 'o-reuse-bad', itemId: '2002', price: 590, videoCommissionRateBps: 500, sellerCommissionRateBps: 500, periodSold: 10 }),
      ];
      ingestHybridBatch(db, repos, { roundId: 'normal-2026-11-22-00', observations: batchObs, at });

      // Mark 2001 & 2002 as used 72h ago (past 48h cooldown)
      const uses = createUseEventService(db, repos);
      uses.markUsed('o-reuse-win', 'use-win-72h', '2026-11-19T00:00:00.000Z');
      uses.markUsed('o-reuse-bad', 'use-bad-72h', '2026-11-19T00:00:00.000Z');

      // Activate sniper-v2 policy immediately with target=4, 70% New (3 New / 1 Reuse)
      repos.settings.set({ key: 'api:daily-target', value: { count: 4 } });
      const policies = createScorePolicyService(db, repos);
      policies.save({
        formulaVersion: 'sniper-v2',
        v2Weights: DEFAULT_V2_WEIGHTS,
        v2Preset: 'balanced',
        hardGates: DEFAULT_V2_HARD_GATES,
        cooldownHours: 48,
        maxUseCycles: null,
        newProductPercent: 70,
      }, 0, 'enable-sniper-v2-now', at, true);

      const selection = createSelectionService(db, repos, undefined, dir);
      const daily = selection.refresh(at);
      assert.equal(daily.selectedCount, 4);

      const selectedIds = daily.items.filter(i => i.status !== 'removed').map(i => i.itemId);
      assert.equal(selectedIds.includes('1004'), false, 'OOS item blocked by Hard Gate');
      // 70% of 4 = round(2.8) = 3 New + 1 Reuse; New ranked by v2 score (1002 first!), Reuse picks ROI winner 2001 over cancelled 2002!
      assert.equal(daily.items[0]!.itemId, '1002', 'highest-scoring New product ranks #1 (not flat-100)');
      assert.equal(daily.items.filter(i => i.selectionGroup === 'new').length, 3);
      assert.equal(daily.items.filter(i => i.selectionGroup !== 'new').length, 1);
      assert.equal(selectedIds.includes('2001'), true, 'ROI winner 2001 beats cancelled 2002 in Reuse pool');
      assert.equal(selectedIds.includes('2002'), false);

      // Verify persisted sniper-v2 projections for BOTH New and Reuse + product_catalog updated!
      const scoreSvc = createScoreService(db, repos, dir);
      const newProj = scoreSvc.read('o-new-high');
      const reuseProj = scoreSvc.read('o-reuse-win');
      assert.ok(newProj && newProj.score !== null && newProj.score > 70);
      assert.ok(reuseProj && reuseProj.score !== null && reuseProj.score > 70);
      const winnerCatalog = repos.catalog.get('239503851', '2001')!;
      assert.equal(winnerCatalog.latestV2Score, reuseProj.score);
      assert.equal(winnerCatalog.latestEstCommThb, 79);
      assert.ok(winnerCatalog.latestV2Tier !== null);

      // Verify ROI winner 2001 has higher ROI pillar than cancelled 2002
      const winV2 = scoreSvc.evaluate('o-reuse-win', at, policies.active(at)).v2!;
      const badV2 = scoreSvc.evaluate('o-reuse-bad', at, policies.active(at)).v2!;
      assert.equal(winV2.confidence, '5/5');
      assert.ok(winV2.pillars.roi! > badV2.pillars.roi!, `winner ROI (${winV2.pillars.roi}) > cancelled ROI (${badV2.pillars.roi})`);
    } finally {
      db.close();
    }
  });
});

test('A1, A3 & A4: SQL Multi-Facet Discovery API, all 9 sort modes, Category Overrides, Policy v2 Preview, and collector pause code', async () => {
  await withTempDir(async dir => {
    // Seed 1 affiliate video sale on item 3001
    const affDb = openAffiliateDatabase(dir);
    try {
      const affStore = new AffiliateStore(affDb);
      const nowIso = '2026-11-22T01:00:00.000Z';
      affStore.upsertV2ChannelAccount({
        affiliateAccountId: 'v2:channel-01',
        channelId: 'channel-01',
        displayLabel: 'Ch1',
        archived: false,
        nowIso,
      });
      affStore.commitAccountSync({
        runId: 'run-api-1',
        operationId: 'op-api-1',
        affiliateAccountId: 'v2:channel-01',
        triggerKind: 'manual',
        rangeFrom: '2026-11-15',
        rangeTo: '2026-11-22',
        startedAt: nowIso,
        finishedAt: nowIso,
        checkoutCapMicro: 22_500_000,
        dailyClicks: [],
        validations: [],
        checkouts: [{
        checkoutId: 'ck-api-1', purchaseTime: 1795200000, purchaseLocalDate: '2026-11-21', checkoutCompleteTime: 1795210000, completeLocalDate: '2026-11-21',
        clickTime: 1795199000, clickId: 'cl-1', checkoutStatus: 'COMPLETED', conversionStatus: 2, internalSource: 'Shopeevideo-Shopee', trafficScope: 'shopee_video',
        referrerJson: null, userStatus: null, device: 'app', attributionType: 1, grossCommissionMicro: 8_000_000, cappedCommissionMicro: 8_000_000,
        totalBrandCommissionMicro: 8_000_000, estimatedTotalCommissionMicro: 8_000_000, affiliateNetCommissionMicro: 8_000_000, eligibleSellerCommissionMicro: 8_000_000,
        checkoutCapMicro: 22_500_000, isShopeeCapped: false, estimatedValidationMonth: '2026-12', validationInfoJson: null, sourceKind: 'cookie_sync',
        orders: [{
          orderId: 'ord-api-1', checkoutId: 'ck-api-1', orderSn: 'SNA', orderStatus: 'COMPLETED', displayOrderStatus: 2, shopeeOrderStatus: 3, shopType: 1,
          cancelReason: null, completeTime: 1795210000, completeLocalDate: '2026-11-21', fraudCompleteTime: null, affiliateTransactionId: null, isAmsCapped: false, isFixedFee: false,
          items: [{
            orderId: 'ord-api-1', checkoutId: 'ck-api-1', shopId: '239503851', shopName: 'Havaianas', itemId: '3001', itemName: 'Mini Bag', modelId: 'm1', imgCode: null,
            qty: 1, itemPriceMicro: 80_000_000, actualAmountMicro: 80_000_000, refundedAmountMicro: 0, itemCommissionMicro: 8_000_000, cappedBrandCommissionMicro: 8_000_000,
            brandCommissionRate: 10000, platformCommissionRate: 0, attributionType: 1, globalCategoryLv1: null, globalCategoryLv2: null, globalCategoryLv3: null, isFraud: false, fraudStatus: 0,
          }],
        }],
      }],
      });
    } finally {
      affDb.close();
    }

    const db = openDatabase(join(dir, 'runtime.sqlite'));
    try {
      const repos = createRepositories(db);
      const at = new Date().toISOString();
      const prevAt = new Date(Date.parse(at) - 24 * 3_600_000).toISOString();
      const posted6hAgo = new Date(Date.parse(at) - 6 * 3_600_000).toISOString();
      const posted5dAgo = new Date(Date.parse(at) - 5 * 86_400_000).toISOString();
      const posted40dAgo = new Date(Date.parse(at) - 40 * 86_400_000).toISOString();

      repos.stores.create({ key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas', shopId: '239503851', limit: 30, traits: [] });
      repos.stores.updateScanConfig('havaianas', { defaultPromptCategory: 'FASHION_FOOTWEAR' });
      repos.stores.markBaselineCompleted('havaianas', prevAt);

      repos.rounds.create({
        roundId: 'round-prev', slot: '2026-11-21-00', purpose: 'normal', status: 'complete',
        startedAt: prevAt, finishedAt: prevAt, configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null,
      });
      repos.jobs.create({ jobId: 'job-prev', roundId: 'round-prev', storeKey: 'havaianas', status: 'complete', scheduledAt: prevAt, startedAt: prevAt, finishedAt: prevAt });
      ingestHybridBatch(db, repos, {
        roundId: 'round-prev', forceBaselineStoreKeys: new Set(['havaianas']),
        observations: [
          makeHybridObs({ observationId: 'prev-3001', roundId: 'round-prev', itemId: '3001', observedAt: prevAt, salesValue: 100, title: 'HAVAIANAS Mini Bag' }),
        ],
        at: prevAt,
      });

      repos.rounds.create({
        roundId: 'round-today', slot: `${at.slice(0, 10)}-00`, purpose: 'normal', status: 'complete',
        startedAt: at, finishedAt: at, configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null,
      });
      repos.jobs.create({ jobId: 'job-today', roundId: 'round-today', storeKey: 'havaianas', status: 'complete', scheduledAt: at, startedAt: at, finishedAt: at });

      ingestHybridBatch(db, repos, {
        roundId: 'round-today',
        observations: [
          makeHybridObs({
            observationId: 'cur-3001', roundId: 'round-today', itemId: '3001', observedAt: at,
            title: 'HAVAIANAS Mini Bag', price: 800, videoCommissionRateBps: 1000, sellerCommissionRateBps: 1000,
            salesValue: 130, periodSold: 90, rating: 4.9, ratingCount: 120, shopType: 'mall', stock: 12,
            postedAt: posted5dAgo, discoverySource: 'tracked_store',
          }),
          makeHybridObs({
            observationId: 'cur-3002', roundId: 'round-today', itemId: '3002', observedAt: at,
            title: 'HAVAIANAS Top Sandal', price: 390, videoCommissionRateBps: 600, sellerCommissionRateBps: 600,
            salesValue: 15, periodSold: 15, rating: 4.8, ratingCount: 10, shopType: 'mall', stock: 0,
            postedAt: posted6hAgo, discoverySource: 'tracked_store',
          }),
          makeHybridObs({
            observationId: 'cur-3003', roundId: 'round-today', storeKey: 'mkt-998877', shopId: '998877', itemId: '9001', observedAt: at,
            title: 'เซรั่มวิตามินซี เกาหลี', price: 1200, videoCommissionRateBps: 1500, sellerCommissionRateBps: 1500,
            salesValue: 500, periodSold: 250, rating: 4.6, ratingCount: 50, shopType: 'preferred_plus', stock: 80,
            postedAt: posted40dAgo, discoverySource: 'affiliate_marketplace', shopeeCatId: '100630',
          }),
        ],
        marketplaceShops: new Map([['998877', { name: 'K-Beauty Shop' }]]),
        at,
      });

      const token = 'score-v2-api-token-value-123456789012345';
      const api = createApiServer({
        db, repos, contentRoot: dir, token, allowedOrigins: [],
        commands: { scan: () => 'ok', pause: () => 'ok', resume: () => 'ok' },
      });
      try {
        await api.ready();
        const auth = { authorization: `Bearer ${token}` };

        // 1. GET /api/v1/categories & store/product category override APIs
        const catList = await api.inject({ method: 'GET', url: '/api/v1/categories', headers: auth });
        assert.equal(catList.statusCode, 200);
        assert.equal(catList.json().categories.length, 7);

        const storeCatRes = await api.inject({
          method: 'PATCH', url: '/api/v1/stores/havaianas/category', headers: auth,
          payload: { defaultPromptCategory: 'FASHION_FOOTWEAR' },
        });
        assert.equal(storeCatRes.statusCode, 200);
        assert.equal(storeCatRes.json().defaultPromptCategory, 'FASHION_FOOTWEAR');
        assert.equal((await api.inject({ method: 'PATCH', url: '/api/v1/stores/missing-store/category', headers: auth, payload: { defaultPromptCategory: 'GENERAL' } })).statusCode, 404);

        // Multi-facet filters: category=FASHION_APPAREL_BAGS finds HAVAIANAS Mini Bag even inside footwear store!
        const bagsRes = await api.inject({ method: 'GET', url: '/api/v1/discovery/products?category=FASHION_APPAREL_BAGS', headers: auth });
        assert.equal(bagsRes.statusCode, 200);
        assert.equal(bagsRes.json().total, 1);
        assert.equal(bagsRes.json().items[0].product.itemId, '3001');
        assert.equal(bagsRes.json().items[0].category.source, 'keyword');

        // Manual product category override & reset back to auto
        const prodOverride = await api.inject({
          method: 'PATCH', url: '/api/v1/products/239503851/3001/category', headers: auth,
          payload: { category: 'HOME_LIVING' },
        });
        assert.equal(prodOverride.statusCode, 200);
        assert.equal(prodOverride.json().category.category, 'HOME_LIVING');
        assert.equal(prodOverride.json().category.source, 'manual');

        const homeRes = await api.inject({ method: 'GET', url: '/api/v1/discovery/products?category=HOME_LIVING', headers: auth });
        assert.equal(homeRes.json().total, 1);
        assert.equal(homeRes.json().items[0].product.itemId, '3001');

        const resetOverride = await api.inject({
          method: 'PATCH', url: '/api/v1/products/239503851/3001/category', headers: auth,
          payload: { category: null },
        });
        assert.equal(resetOverride.statusCode, 200);
        assert.equal(resetOverride.json().category.category, 'FASHION_APPAREL_BAGS');
        assert.equal(resetOverride.json().category.source, 'keyword');

        assert.equal((await api.inject({ method: 'PATCH', url: '/api/v1/products/999/999/category', headers: auth, payload: { category: 'GENERAL' } })).statusCode, 404);

        // Multi-facet filters: source, newness, minCommPct, minEstCommThb, price range, minRating, shopType, inStockOnly, hasAffiliateSales
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?source=affiliate_marketplace', headers: auth })).json().total, 1);
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?newness=new_today', headers: auth })).json().total, 2); // 3002 & 9001 (3001 was baseline!)
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?newness=posted_24h', headers: auth })).json().total, 1); // 3002
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?newness=posted_7d', headers: auth })).json().total, 2); // 3001 & 3002
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?minCommPct=12', headers: auth })).json().total, 1); // 9001 (15%)
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?minEstCommThb=100', headers: auth })).json().total, 1); // 9001 (฿180)
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?minPrice=500&maxPrice=1000', headers: auth })).json().total, 1); // 3001 (฿800)
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?minRating=4.85', headers: auth })).json().total, 1); // 3001 (4.9)
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?shopType=preferred_plus', headers: auth })).json().total, 1); // 9001
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?inStockOnly=1', headers: auth })).json().total, 2); // excludes OOS 3002
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?hasAffiliateSales=1', headers: auth })).json().total, 1); // 3001

        // All 9 sort modes execute cleanly with deterministic ordering
        const sorts = ['priority', 'score_v2', 'est_comm_thb', 'comm_rate', 'velocity_24h', 'sold_30d', 'newest_posted', 'newest_discovered', 'price'] as const;
        for (const sort of sorts) {
          const res = await api.inject({ method: 'GET', url: `/api/v1/discovery/products?sort=${sort}`, headers: auth });
          assert.equal(res.statusCode, 200, `sort=${sort} failed: ${res.body}`);
          assert.equal(res.json().items.length, 3, `sort=${sort} item count`);
        }
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?sort=est_comm_thb', headers: auth })).json().items[0].product.itemId, '9001'); // ฿180
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?sort=velocity_24h', headers: auth })).json().items[0].product.itemId, '3001'); // delta 30
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?sort=sold_30d', headers: auth })).json().items[0].product.itemId, '9001'); // 250
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?sort=newest_posted', headers: auth })).json().items[0].product.itemId, '3002'); // 6h ago
        assert.equal((await api.inject({ method: 'GET', url: '/api/v1/discovery/products?sort=price', headers: auth })).json().items[0].product.itemId, '9001'); // ฿1200

        // Score Policy v2 read + preview (strictly read-only) + save
        const policyRead = await api.inject({ method: 'GET', url: '/api/v1/score-policy', headers: auth });
        assert.equal(policyRead.statusCode, 200);
        assert.equal(policyRead.json().presets.length, 4);
        assert.equal(policyRead.json().defaultV2.formulaVersion, 'sniper-v2');

        const beforeChanges = db.prepare('SELECT total_changes() c').get();
        const previewRes = await api.inject({
          method: 'POST', url: '/api/v1/score-policy/preview', headers: auth,
          payload: {
            formulaVersion: 'sniper-v2',
            v2Weights: DEFAULT_V2_POLICY.v2Weights,
            v2Preset: 'balanced',
            hardGates: { ...DEFAULT_V2_HARD_GATES, requireInStock: true },
            cooldownHours: 48,
            maxUseCycles: null,
            newProductPercent: 70,
          },
        });
        assert.equal(previewRes.statusCode, 200, previewRes.body);
        assert.deepEqual(db.prepare('SELECT total_changes() c').get(), beforeChanges, 'v2 preview must never mutate DB');
        const oosCmp = previewRes.json().comparisons.find((c: { observationId: string }) => c.observationId === 'cur-3002');
        assert.equal(oosCmp.afterEligible, false, 'v2 preview catches OOS hard gate failure');
      } finally {
        await api.close();
      }

      // Collector pause compatibility: all-scouts-exhausted classifies as known-failure (never unknown)
      captureCollectorPause(db, {
        eventId: 'ev-exhaust', roundId: 'round-today', jobId: null, attemptId: null,
        at, level: 'warning', code: 'account-pause', phase: 'admission', storeKey: null, detail: 'all-scouts-exhausted',
      });
      const pauseReport = collectorPauseReport(db, {
        definitionVersion: 'analytics-v1', timeZone: 'Asia/Bangkok', timeBasis: 'event',
        period: 'today', from: at.slice(0, 10), to: at.slice(0, 10), trendFrom: at.slice(0, 10),
        asOf: new Date(Date.parse(at) + 60_000).toISOString(), filters: {},
      });
      assert.equal(pauseReport.available, true);
      assert.equal(pauseReport.items[0]?.cause, 'known-failure');
    } finally {
      db.close();
    }
  });
});
