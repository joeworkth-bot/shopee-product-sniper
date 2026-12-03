import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { ShopeeClientError } from '../src/affiliate/client.js';
import { createApiServer } from '../src/api/server.js';
import { createBackup } from '../src/backup/backup.js';
import { validateBackup } from '../src/backup/manifest.js';
import { AffiliateLaneClient, assertAllowedAffiliateLaneUrl, parseCommissionRateBps } from '../src/collector/affiliate-lane.js';
import {
  createHybridOnboardingDependencies,
  ingestHybridBatch,
  planHybridWaves,
  runHybridStoreScan,
} from '../src/collector/hybrid-engine.js';
import {
  buildStorefrontUrl,
  canonicalImageUrl,
  canonicalProductUrl,
  computeStorePageBudget,
  HYBRID_ADAPTER_VERSION,
  normalizeStorefrontPage,
} from '../src/collector/storefront-lane.js';
import { checkProductData, normalizeProductTitle, sameProductImage } from '../src/content/product-data.js';
import { ScoutAlertDispatcher } from '../src/core/notifications.js';
import { createStoreWorkspace, planDailyStoreQueue, updateScanPolicy } from '../src/core/store-workspace.js';
import { ensureCurrentRound } from '../src/runtime/jobs.js';
import { scanFenceReason } from '../src/runtime/scan-recovery.js';
import { ScoutPoolManager } from '../src/scout/pool.js';
import { ScoutSecretVault } from '../src/scout/vault.js';
import { openDatabase, schemaVersion } from '../src/storage/database.js';
import { migrateTo } from '../src/storage/migrations.js';
import { createRepositories } from '../src/storage/repositories.js';
import { createStoreOnboarding } from '../src/stores/onboarding.js';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'v2-hybrid-p03-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore EPERM */ }
    });
}

function makeMemoryVault(dir: string) {
  const mem = new Map<string, Buffer>();
  return new ScoutSecretVault(dir, {
    backend: {
      async encryptToFile(path, plaintext) { mem.set(path, Buffer.from(plaintext)); },
      async decryptFromFile(path) { return mem.get(path) ? Buffer.from(mem.get(path)!) : null; },
      async deleteFile(path) { mem.delete(path); },
    },
  });
}

test('Schema v7->v8->v7 migrates cleanly, validates WAL backup manifest, and checkProductData normalizes title whitespace only', async () => {
  await withTempDir(async dir => {
    const dbPath = join(dir, 'runtime.sqlite');
    const db = new Database(dbPath);
    try {
      migrateTo(db, 7);
      assert.equal(schemaVersion(db), 7);
      migrateTo(db, 8);
      assert.equal(schemaVersion(db), 8);

      const backup = await createBackup(db, join(dir, 'backups'));
      const manifest = await validateBackup(backup.directory);
      assert.equal(manifest.schemaVersion, 8);
      assert.equal(manifest.counts.product_catalog, 0);
      assert.equal(manifest.counts.scan_store_discoveries, 0);

      // Verify whitespace-only title tolerance vs real wording change protection.
      const repos = createRepositories(db);
      const at = '2026-11-22T02:00:00.000Z';
      repos.stores.create({ key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas', shopId: '239503851', limit: 30, traits: [] });
      repos.rounds.create({
        roundId: 'r-1', slot: '2026-11-22-00', purpose: 'normal', status: 'complete', startedAt: at, finishedAt: at,
        configHash: 'a'.repeat(64), candidateId: 'cand', sourceHash: 'b'.repeat(64), buildHash: 'c'.repeat(64),
        policyHash: 'd'.repeat(64), accountRef: 'acc', profileRef: 'prof', sessionEpoch: 'ep',
      });
      repos.observations.insert({
        observationId: 'r-1:239503851:1001',
        roundId: 'r-1',
        storeKey: 'havaianas',
        shopId: '239503851',
        itemId: '1001',
        title: 'HAVAIANAS   Top\u00A0Mix  Sandal',
        imageUrl: canonicalImageUrl('th-11134207-7r98o-abc12345'),
        productUrl: canonicalProductUrl('239503851', '1001'),
        observedAt: at,
        postedAt: '2026-11-21T02:00:00.000Z',
        price: 690,
        rating: 4.9,
        salesValue: 120,
        salesRaw: 120,
        salesPrecision: 'exact',
        salesMetric: 'lifetime',
        salesSource: 'response',
        extraComm: true,
        identityEvidence: 'configured-shop',
        adapterVersion: HYBRID_ADAPTER_VERSION,
        pageIndex: 0,
        cardText: 'HAVAIANAS Top Mix Sandal',
        badge: 'affiliate_offer:off-1',
        evidenceSource: 'response',
        rawCtime: 1795226400,
        historicalSold: 120,
        periodSold: 25,
        dateStatus: 'valid',
        dateSource: 'response',
        dateCandidates: [],
        dateIncomplete: false,
      });

      assert.equal(normalizeProductTitle('  HAVAIANAS   Top\u00A0Mix  Sandal  '), 'HAVAIANAS Top Mix Sandal');
      const okCheck = checkProductData(repos, {
        shopId: '239503851',
        itemId: '1001',
        title: 'HAVAIANAS Top Mix Sandal',
        imageUrl: 'https://cf.shopee.co.th/file/th-11134207-7r98o-abc12345',
        productUrl: 'https://shopee.co.th/havaianas-top-i.239503851.1001',
        claims: [],
      }, at);
      assert.equal(okCheck.check.status, 'verified');

      const changedCheck = checkProductData(repos, {
        shopId: '239503851',
        itemId: '1001',
        title: 'HAVAIANAS Slim Sandal',
        imageUrl: 'https://cf.shopee.co.th/file/th-11134207-7r98o-abc12345',
        productUrl: 'https://shopee.co.th/product/239503851/1001',
        claims: [],
      }, at);
      assert.equal(changedCheck.check.status, 'changed');

      // Rollback v8 -> v7 cleanly.
      db.prepare('DELETE FROM observations').run();
      db.prepare('DELETE FROM rounds').run();
      db.prepare('DELETE FROM stores').run();
      migrateTo(db, 7);
      assert.equal(schemaVersion(db), 7);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='product_catalog'").get(), undefined);
    } finally {
      db.close();
    }
  });
});

test('Lane 1 AffiliateLaneClient omits list_type, parses bps/cap accurately, enforces allowlist, and fails closed with 0 retries', async () => {
  assert.equal(parseCommissionRateBps('7%'), 700);
  assert.equal(parseCommissionRateBps(0.055), 550);
  assert.equal(parseCommissionRateBps(5000), 500);
  assert.equal(parseCommissionRateBps(null), null);

  assert.throws(() => assertAllowedAffiliateLaneUrl('https://affiliate.shopee.co.th/api/v3/offer/product/list'), /ไม่อนุญาต/);
  assert.throws(() => assertAllowedAffiliateLaneUrl('https://evil.example.com/api/v3/offer/shop/list'), /ไม่อนุญาต/);

  const calls: string[] = [];
  const client = new AffiliateLaneClient({
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/api/v3/offer/shop/list')) {
        assert.equal(url.includes('list_type='), false, 'must never send list_type to offer/shop/list');
        return new Response(JSON.stringify({
          code: 0,
          data: {
            total_count: 740,
            list: [
              { shop_id: 239503851, shop_name: 'Havaianas Official', commission_rate: '7%', shop_rating: 4.8, total_sold: 235416, is_official_shop: true, offer_id: 'off-1' },
            ],
          },
        }), { status: 200 });
      }
      if (url.includes('/api/v3/offer/shop?shop_id=239503851')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { shop_id: 239503851, shop_name: 'Havaianas Official', commission_rate: 7000, shop_rating: 4.8, total_sold: 235416, follower_count: 85000, is_official_shop: 1 },
        }), { status: 200 });
      }
      if (url.includes('/api/v1/affiliates/checkout/cap')) {
        return new Response(JSON.stringify({ code: 0, data: { checkout_cap: 22500000 } }), { status: 200 });
      }
      if (url.includes('shop_id=999999')) {
        return new Response(JSON.stringify({ error: 90309999 }), { status: 403 });
      }
      return new Response(JSON.stringify({ code: 30001 }), { status: 200 });
    }) as typeof fetch,
  });

  const list = await client.fetchShopOfferList('SPC_EC=a; SPC_ST=b', { sortType: 2, pageOffset: 0, pageLimit: 20 });
  assert.equal(list.totalCount, 740);
  assert.equal(list.shops.length, 1);
  assert.equal(list.shops[0]!.sellerCommissionRateBps, 700);
  assert.equal(list.shops[0]!.shopType, 'mall');

  const offer = await client.fetchShopOffer('SPC_EC=a; SPC_ST=b', '239503851');
  assert.equal(offer?.sellerCommissionRateBps, 700);
  assert.equal(offer?.totalSold, 235416);

  const cap = await client.fetchPlatformCapThb('SPC_EC=a; SPC_ST=b');
  assert.equal(cap, 225);

  const callsBeforeFail = calls.length;
  await assert.rejects(
    client.fetchShopOffer('SPC_EC=a; SPC_ST=b', '999999'),
    err => err instanceof ShopeeClientError && err.kind === 'CAPTCHA',
  );
  assert.equal(calls.length, callsBeforeFail + 1, '0 retries on CAPTCHA');

  await assert.rejects(
    client.fetchShopOffer('SPC_EC=a; SPC_ST=b', '888888'),
    err => err instanceof ShopeeClientError && err.kind === 'EXPIRED',
  );
  assert.equal(calls.length, callsBeforeFail + 2, '0 retries on EXPIRED');
});

test('Lane 2 Fixed Page-Budget, Storefront JSON normalizer, and Wave Pacing cover 100% of stores cleanly', () => {
  // Fixed Page-Budget rules: 30/page -> Baseline 2, Daily 1 (or override 2); 60/page -> 1 call always.
  assert.deepEqual(
    computeStorePageBudget({ baselinePages: 2, dailyPages: 1, baselineCompletedAt: null }, 30),
    { isBaseline: true, maxPages: 2, itemsPerPage: 30 },
  );
  assert.deepEqual(
    computeStorePageBudget({ baselinePages: 2, dailyPages: 1, baselineCompletedAt: '2026-11-21T00:00:00.000Z' }, 30),
    { isBaseline: false, maxPages: 1, itemsPerPage: 30 },
  );
  assert.deepEqual(
    computeStorePageBudget({ baselinePages: 2, dailyPages: 2, baselineCompletedAt: '2026-11-21T00:00:00.000Z' }, 30),
    { isBaseline: false, maxPages: 2, itemsPerPage: 30 },
  );
  assert.deepEqual(
    computeStorePageBudget({ baselinePages: 2, dailyPages: 1, baselineCompletedAt: null }, 60),
    { isBaseline: true, maxPages: 1, itemsPerPage: 60 },
  );

  // Storefront normalizer preserves exact historical_sold vs sold (30d), unknown nulls, canonical URLs/images.
  const observedAt = '2026-11-22T02:00:00.000Z';
  const ctimeSec = Math.floor(Date.parse('2026-11-21T18:00:00.000Z') / 1000);
  const page = normalizeStorefrontPage({
    data: {
      no_more: false,
      items: [
        {
          shopid: 239503851,
          itemid: 50001,
          name: 'HAVAIANAS  Mini  Bag',
          image: 'sg-11134201-7rd3x-bag001',
          ctime: ctimeSec,
          price_min: 59000000,
          historical_sold: 420,
          sold: 38,
          stock: 15,
          catid: 100535,
          item_rating: { rating_star: 4.9, rating_count: [110, 0, 0, 2, 8, 100] },
          is_official_shop: true,
        },
        {
          shopid: 239503851,
          itemid: 50002,
          name: 'Brand New Zero Review Drop',
          image: 'sg-11134201-7rd3x-new002',
          ctime: ctimeSec,
          price: 39000000,
          stock: 50,
          // historical_sold intentionally absent -> must remain null/unknown (never 0)
        },
      ],
    },
  }, {
    roundId: 'normal-2026-11-22-00',
    storeKey: 'havaianas',
    expectedShopId: '239503851',
    pageIndex: 0,
    observedAt,
    discoverySource: 'tracked_store',
    scoutAccountId: 'scout-01',
    platformCapThb: 225,
    shopOffer: {
      shopId: '239503851',
      shopName: 'Havaianas Official',
      shopUrl: 'https://shopee.co.th/havaianas_officialshop',
      offerId: 'off-1',
      sellerCommissionRateBps: 700,
      videoCommissionRateBps: 700,
      defaultCommissionRateBps: 0,
      sellerCommissionCapThb: null,
      shopRating: 4.8,
      totalSold: 235416,
      followerCount: 80000,
      shopType: 'mall',
    },
  });

  assert.equal(page.observations.length, 2);
  const first = page.observations[0]!;
  assert.equal(first.productUrl, 'https://shopee.co.th/product/239503851/50001');
  assert.equal(first.imageUrl, 'https://down-th.img.susercontent.com/file/sg-11134201-7rd3x-bag001');
  assert.equal(sameProductImage(first.imageUrl, 'https://cf.shopee.co.th/file/sg-11134201-7rd3x-bag001'), true);
  assert.equal(first.title, 'HAVAIANAS Mini Bag');
  assert.equal(first.price, 590);
  assert.equal(first.salesValue, 420);
  assert.equal(first.salesPrecision, 'exact');
  assert.equal(first.salesMetric, 'lifetime');
  assert.equal(first.salesSource, 'response');
  assert.equal(first.periodSold, 38);
  assert.equal(first.stock, 15);
  assert.equal(first.ratingCount, 110);
  assert.equal(first.shopeeCatId, '100535');
  assert.equal(first.videoCommissionRateBps, 700);
  assert.equal(first.platformCommissionCapThb, 225);

  const second = page.observations[1]!;
  assert.equal(second.salesValue, null);
  assert.equal(second.salesPrecision, 'unknown');
  assert.equal(second.rating, null);

  // Without verified shopOffer or item badge, items are skipped honestly.
  const noOfferPage = normalizeStorefrontPage({
    data: { items: [{ shopid: 239503851, itemid: 99999, name: 'Plain Item', ctime: ctimeSec }] },
  }, {
    roundId: 'r', storeKey: 'havaianas', expectedShopId: '239503851', pageIndex: 0, observedAt, discoverySource: 'tracked_store',
  });
  assert.equal(noOfferPage.observations.length, 0);
  assert.equal(noOfferPage.skippedNonExtraComm, 1);

  // Wave Pacing across 45 stores with 3 READY Scouts covers 100% (0 dropped stores).
  const stores45 = Array.from({ length: 45 }, (_, i) => ({
    key: `s${String(i + 1).padStart(2, '0')}`,
    name: `Store ${i + 1}`,
    url: `https://shopee.co.th/s${i + 1}`,
    shopId: String(1000 + i),
    limit: 30,
    traits: [] as string[],
  }));
  const cfgs = new Map(stores45.map(s => [s.key, {
    storeKey: s.key, trackingMode: 'tracked' as const, defaultPromptCategory: null,
    baselinePages: 2, dailyPages: 1, baselineCompletedAt: '2026-11-21T00:00:00.000Z', watchIntraday: false,
  }]));
  const wavePlan = planHybridWaves({
    stores: stores45,
    configs: cfgs,
    readyScoutIds: ['scout-01', 'scout-02', 'scout-03'],
    maxRequestsPerScoutWave: 20,
    waveCooldownMinutes: 15,
    itemsPerPage: 30,
  });
  assert.equal(wavePlan.totalStores, 45);
  assert.equal(wavePlan.totalRequests, 45);
  assert.equal(wavePlan.waves.length, 3);
  assert.deepEqual(wavePlan.waves.map(w => w.assignedScoutId), ['scout-01', 'scout-02', 'scout-03']);
  assert.equal(wavePlan.waves.reduce((sum, w) => sum + w.stores.length, 0), 45);
  assert.equal(buildStorefrontUrl({ shopId: '239503851', offset: 30, limit: 30, endpoint: 'search_items' }).includes('sort_by=ctime'), true);
});

test('Hybrid scan tracks baseline vs daily +N new discoveries, triggers non-fencing failover, supports Marketplace promote & Hybrid Onboarding', async () => {
  await withTempDir(async dir => {
    let clockMs = Date.parse('2026-11-22T02:00:00.000Z');
    const now = () => new Date(clockMs);
    const db = openDatabase(join(dir, 'runtime.sqlite'));
    try {
      const repos = createRepositories(db);
      const vault = makeMemoryVault(dir);
      const toastMessages: string[] = [];
      const alerts = new ScoutAlertDispatcher(db, repos, { vault, sendWindows: async m => { toastMessages.push(m); }, now });
      const pool = new ScoutPoolManager(db, repos, {
        contentRoot: dir,
        vault,
        alerts,
        failoverCooldownMs: () => 30_000,
        affiliateClient: {
          async fetchProfile() {
            return { affiliateId: '66001122', userId: '77001122', shopeeUserName: 'hybrid_scout_1', region: 'TH', accountType: 1 };
          },
        },
        now,
      });

      const s1 = pool.createScout({ scoutId: 'scout-01', label: 'Scout 01', authMode: 'dpapi_cookie' });
      pool.createScout({ scoutId: 'scout-02', label: 'Scout 02', authMode: 'browser_profile' });
      const savedS1 = await pool.saveScoutCookie(s1.scoutId, s1.revision, 'SPC_EC=ec; SPC_ST=st');

      repos.stores.create({ key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas', shopId: '239503851', limit: 30, traits: [] });
      const identity = {
        configHash: 'a'.repeat(64), candidateId: 'cand-1', sourceHash: 'b'.repeat(64),
        buildHash: 'c'.repeat(64), policyHash: 'd'.repeat(64),
        accountRef: 'scout-pool', profileRef: 'scout-pool', sessionEpoch: 'epoch-1',
      };

      const affiliateLane = new AffiliateLaneClient({
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('/api/v1/affiliates/checkout/cap')) {
            return new Response(JSON.stringify({ code: 0, data: { checkout_cap: 22500000 } }), { status: 200 });
          }
          return new Response(JSON.stringify({
            code: 0,
            data: { shop_id: 239503851, shop_name: 'Havaianas', commission_rate: '7%', shop_rating: 4.8, total_sold: 235416, offer_id: 'off-hav' },
          }), { status: 200 });
        }) as typeof fetch,
      });

      // 1. Baseline scan (2 pages x 30 items, baselineCompletedAt = null -> isBaselineScan = true, 0 new-product alerts!).
      let sfCalls = 0;
      const oldCtime = Math.floor(Date.parse('2026-10-01T00:00:00.000Z') / 1000);
      const r1 = ensureCurrentRound(db, repos, { id: '2026-11-21-00', at: clockMs - 86_400_000 }, ['havaianas'], identity);
      const j1 = repos.jobs.listForRound(r1.roundId)[0]!;
      const baseRes = await runHybridStoreScan(db, repos, {
        affiliateLane,
        pool,
        vault,
        itemsPerPage: 30,
        now,
        storefront: {
          async fetchJson(url) {
            sfCalls++;
            const offset = Number(new URL(url).searchParams.get('offset'));
            return {
              data: {
                no_more: false,
                items: Array.from({ length: 30 }, (_, idx) => ({
                  shopid: 239503851,
                  itemid: 10_000 + offset + idx,
                  name: `Shoe ${offset + idx}`,
                  ctime: oldCtime,
                  price_min: 49000000,
                  historical_sold: 50 + idx,
                  sold: 10,
                  stock: 20,
                })),
              },
            };
          },
        },
      }, { roundId: r1.roundId, jobId: j1.jobId, generation: 1, store: repos.stores.get('havaianas')!, scout: savedS1 });

      assert.equal(baseRes.status, 'complete');
      if (baseRes.status === 'complete') {
        assert.equal(baseRes.pagesFetched, 2, 'Baseline scan must fetch baselinePages=2');
        assert.equal(baseRes.observationCount, 60);
        assert.equal(baseRes.discovery?.isBaselineScan, true);
        assert.equal(baseRes.discovery?.newFirstSeenCount, 60);
      }
      assert.equal(sfCalls, 2);
      assert.equal(toastMessages.length, 0, 'Baseline scan must NEVER emit new-product alerts');
      assert.ok(repos.stores.config('havaianas')?.baselineCompletedAt !== null);

      // 2. Daily scan next day (baselineCompletedAt set -> strictly 1 page! Finds 2 brand new items -> fires alert!).
      clockMs += 3600_000;
      const freshCtime = Math.floor((clockMs - 2 * 3600_000) / 1000);
      sfCalls = 0;
      const r2 = ensureCurrentRound(db, repos, { id: '2026-11-22-00', at: clockMs }, ['havaianas'], identity);
      const j2 = repos.jobs.listForRound(r2.roundId)[0]!;
      const dailyRes = await runHybridStoreScan(db, repos, {
        affiliateLane,
        pool,
        vault,
        itemsPerPage: 30,
        now,
        storefront: {
          async fetchJson() {
            sfCalls++;
            return {
              data: {
                no_more: false,
                items: [
                  { shopid: 239503851, itemid: 99001, name: 'Fresh Drop Today', ctime: freshCtime, price_min: 59000000, historical_sold: 0, sold: 0, stock: 30 },
                  { shopid: 239503851, itemid: 99002, name: 'Second New Drop', ctime: oldCtime, price_min: 69000000, historical_sold: 5, sold: 5, stock: 12 },
                  { shopid: 239503851, itemid: 10000, name: 'Shoe 0', ctime: oldCtime, price_min: 49000000, historical_sold: 55, sold: 12, stock: 18 },
                ],
              },
            };
          },
        },
      }, { roundId: r2.roundId, jobId: j2.jobId, generation: 1, store: repos.stores.get('havaianas')!, scout: savedS1 });

      assert.equal(dailyRes.status, 'complete');
      if (dailyRes.status === 'complete') {
        assert.equal(dailyRes.pagesFetched, 1, 'Daily scan must fetch strictly dailyPages=1');
        assert.equal(dailyRes.discovery?.isBaselineScan, false);
        assert.equal(dailyRes.discovery?.newFirstSeenCount, 2);
        assert.equal(dailyRes.discovery?.newlyPosted24hCount, 1);
        assert.deepEqual(dailyRes.discovery?.newItemIds, ['239503851:99001', '239503851:99002']);
      }
      assert.equal(sfCalls, 1);
      assert.equal(toastMessages.length, 1, 'Daily scan with +2 new items emits new_products notification');
      // Verify first_seen_at preserved on existing item 10000.
      const existingCat = repos.catalog.get('239503851', '10000')!;
      assert.equal(existingCat.firstSeenRoundId, r1.roundId);
      assert.equal(existingCat.latestRoundId, r2.roundId);
      assert.equal(existingCat.salesValue, 55);

      // 3. Lane 2 CAPTCHA triggers 0-retry failover to Scout 02 without fencing the round!
      const r3 = ensureCurrentRound(db, repos, { id: '2026-11-23-00', at: clockMs + 86_400_000 }, ['havaianas'], identity);
      const j3 = repos.jobs.listForRound(r3.roundId)[0]!;
      const failRes = await runHybridStoreScan(db, repos, {
        affiliateLane,
        pool,
        vault,
        itemsPerPage: 30,
        now,
        storefront: {
          async fetchJson() {
            throw new ShopeeClientError('CAPTCHA', 'SHOPEE_SAP_90309999', 'CAPTCHA hit', 403);
          },
        },
      }, { roundId: r3.roundId, jobId: j3.jobId, generation: 1, store: repos.stores.get('havaianas')!, scout: savedS1 });

      assert.equal(failRes.status, 'failover');
      assert.equal(pool.store.get('scout-01')?.status, 'CAPTCHA_REQUIRED');
      assert.equal(scanFenceReason(repos), null);

      // 4. Marketplace multi-shop batch auto-upserts marketplace_discovered without polluting tracked stores!
      const mktBatch = ingestHybridBatch(db, repos, {
        roundId: r2.roundId,
        at: now().toISOString(),
        marketplaceShops: new Map([['777888', { name: 'Pose Global', url: 'https://shopee.co.th/poseglobal' }]]),
        observations: [{
          observationId: `${r2.roundId}:777888:44001`,
          roundId: r2.roundId,
          storeKey: 'mkt-777888',
          shopId: '777888',
          itemId: '44001',
          title: 'POSE Slipper',
          imageUrl: canonicalImageUrl('th-11134207-pose001'),
          productUrl: canonicalProductUrl('777888', '44001'),
          observedAt: now().toISOString(),
          postedAt: now().toISOString(),
          price: 299,
          rating: 4.9,
          salesValue: 1200,
          salesRaw: 1200,
          salesPrecision: 'exact',
          salesMetric: 'lifetime',
          salesSource: 'response',
          extraComm: true,
          identityEvidence: 'shop-response',
          adapterVersion: HYBRID_ADAPTER_VERSION,
          pageIndex: 0,
          cardText: 'POSE Slipper',
          badge: 'affiliate_offer:off-pose',
          evidenceSource: 'response',
          rawCtime: freshCtime,
          historicalSold: 1200,
          periodSold: 250,
          dateStatus: 'valid',
          dateSource: 'response',
          dateCandidates: [],
          dateIncomplete: false,
          discoverySource: 'affiliate_marketplace',
          videoCommissionRateBps: 500,
        }],
      });
      assert.equal(mktBatch.insertedCount, 1);
      assert.equal(repos.stores.list(false).some(s => s.key === 'mkt-777888'), false, 'Marketplace shop must not pollute tracked stores');
      assert.equal(repos.stores.listMarketplace().length, 1);

      // 5. Store routes API verification: scan-config, marketplace, promote, new-today, wave policy, store workspace!
      const token = 'hybrid-api-token-value-123456789012345';
      const api = createApiServer({
        db,
        repos,
        contentRoot: dir,
        token,
        allowedOrigins: [],
        commands: { scan: () => 'ok', pause: () => 'ok', resume: () => 'ok' },
      });
      try {
        await api.ready();
        const auth = { authorization: `Bearer ${token}` };

        const newTodayRes = await api.inject({ method: 'GET', url: '/api/v1/discovery/new-today?date=2026-11-22', headers: auth });
        assert.equal(newTodayRes.statusCode, 200);
        assert.equal(newTodayRes.json().totalNewProducts, 2);
        assert.equal(newTodayRes.json().storesWithNewCount, 1);

        const cfgRes = await api.inject({
          method: 'PATCH',
          url: '/api/v1/stores/havaianas/scan-config',
          headers: auth,
          payload: { dailyPages: 2, watchIntraday: true, defaultPromptCategory: 'FASHION_FOOTWEAR' },
        });
        assert.equal(cfgRes.statusCode, 200);
        assert.equal(cfgRes.json().config.dailyPages, 2);
        assert.equal(cfgRes.json().config.watchIntraday, true);

        const mktRes = await api.inject({ method: 'GET', url: '/api/v1/stores/marketplace', headers: auth });
        assert.equal(mktRes.statusCode, 200);
        assert.equal(mktRes.json().stores.length, 1);

        const promoteRes = await api.inject({ method: 'POST', url: '/api/v1/stores/mkt-777888/promote', headers: auth });
        assert.equal(promoteRes.statusCode, 200);
        assert.equal(promoteRes.json().config.trackingMode, 'tracked');
        assert.equal(promoteRes.json().config.baselineCompletedAt, null, 'promoted marketplace store resets baseline so its first tracked scan runs a full baseline');
        assert.equal(repos.stores.list(false).some(s => s.key === 'mkt-777888'), true);

        const policyRes = await api.inject({
          method: 'PATCH',
          url: '/api/v1/scan/policy',
          headers: auth,
          payload: { coverageMode: 'all_waves', maxRequestsPerScoutWave: 25, waveCooldownMinutes: 10, storefrontItemsPerPage: 60 },
        });
        assert.equal(policyRes.statusCode, 200);
        assert.equal(policyRes.json().coverageMode, 'all_waves');
        assert.equal(policyRes.json().storefrontItemsPerPage, 60);
        assert.equal(planDailyStoreQueue(repos).waitingStores.length, 0);

        const ws = createStoreWorkspace(db, repos).read(now().toISOString());
        assert.equal(ws.wavePlan.totalStores, 2);
        assert.equal(ws.stores.find(s => s.key === 'havaianas')?.discovery?.newFirstSeenCount, 2);
      } finally {
        await api.close();
      }

      // 6. Hybrid Store Onboarding verifies & baseline-scans a new shop via JSON (0 DOM scraping)!
      clockMs += 40_000; // release scout-02 cooldown
      const onboarding = createStoreOnboarding(db, repos);
      const op = onboarding.queue('https://shopee.co.th/mago_official', 'onboard-mago-1');
      const hybridDeps = createHybridOnboardingDependencies({
        db,
        repos,
        affiliateLane,
        pool,
        vault,
        identity,
        now,
        resolveLink: async () => ({ url: 'https://shopee.co.th/mago_official', shopId: '555666', source: 'direct-url' } as never),
        storefront: {
          async fetchJson(url) {
            if (url.includes('get_shop_base')) return { data: { shopid: 555666, name: 'MAGO Official' } };
            return {
              data: {
                no_more: true,
                items: [{ shopid: 555666, itemid: 88001, name: 'MAGO Slipper', ctime: freshCtime, price_min: 19900000, historical_sold: 300, sold: 40, stock: 90, extra_comm: true }],
              },
            };
          },
        },
      });
      const ran = await onboarding.runNext(hybridDeps, new AbortController().signal, true);
      assert.equal(ran, true);
      const finishedOp = onboarding.get(op.id)!;
      assert.equal(finishedOp.state, 'COMPLETE');
      assert.equal(finishedOp.count, 1);
      assert.equal(repos.stores.get('shop-555666')?.shopId, '555666');
    } finally {
      db.close();
    }
  });
});
