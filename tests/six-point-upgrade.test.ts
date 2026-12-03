import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { contentFixture, fixturePng } from './content-fixtures.js';
import { createStoreOnboarding } from '../src/stores/onboarding.js';
import {
  createStoreWorkspace,
  readScanPolicy,
  updateScanPolicy,
  planDailyStoreQueue,
  advanceScanRotation,
  sampleInterStoreCooldownMs,
} from '../src/core/store-workspace.js';
import {
  skippedScanStore,
  scanFenceReason,
  ordinaryScanFailure,
  finishScanQueue,
  scanRecoveryStatus,
} from '../src/runtime/scan-recovery.js';
import { manualResume } from '../src/runtime/jobs.js';
import { collectStore, type CapturedPage, type PageAdapter } from '../src/scanner.js';
import { configSchema, type CollectorEvent } from '../src/contracts.js';
import { strictResultSchema } from '../src/extension-protocol.js';
import { createDiscoveryService } from '../src/core/discovery.js';
import { createSelectionService } from '../src/core/selection-service.js';
import { selectionLockAdapter } from '../src/content/discovery.js';
import { bangkokDate } from '../src/core/use-events.js';
import { startDaily } from '../src/content/daily.js';
import { dailyProductionPairs } from '../src/content/daily.js';
import { ContentInventory } from '../src/android/inventory.js';
import { AndroidQueue } from '../src/android/queue.js';
import { saveImage } from '../src/content/media.js';

test('1. Store Onboarding 5-page Zero-ExtraComm bailout halts collectStore at page 5 and rolls back store, rounds, and progress card cleanly', async () => {
  // Direct collectStore verification (both legacy load and chunk loadChunk modes)
  const scanConfig = configSchema.parse({
    schemaVersion: 1,
    maxPages: 12,
    stores: [{ key: 'skechers', name: 'Skechers Thailand', url: 'https://shopee.co.th/skechers', shopId: '1', limit: 50 }],
  });
  const targetStore = scanConfig.stores[0]!;

  // 1a. Legacy page mode with 10 pages of non-ExtraComm products must bail out at page 5
  let legacyCalls = 0;
  let nowMs = Date.parse('2026-11-08T01:00:00Z');
  const legacyAdapter: PageAdapter = {
    now: () => nowMs,
    async delay(ms) { nowMs += ms; },
    async failureEvidence() { return null; },
    async load(_s, pageIndex): Promise<CapturedPage> {
      legacyCalls++;
      return {
        url: targetStore.url,
        access: null,
        empty: false,
        endEvidence: false,
        sortConfirmed: true,
        facts: new Map(),
        capturedAt: new Date(nowMs).toISOString(),
        resolvedShop: '1',
        screenshot: null,
        renderComplete: true,
        cards: [{ href: `https://shopee.co.th/product/1/${pageIndex + 1}`, title: `Item ${pageIndex + 1}`, text: 'regular ขายแล้ว 5 ชิ้น', images: [], structured: null }],
      };
    },
  };
  const legacyEvents: CollectorEvent[] = [];
  const legacyPaused = await collectStore(targetStore, scanConfig, legacyAdapter, async (ev) => { legacyEvents.push(ev); });
  assert.equal(legacyPaused, false);
  assert.equal(legacyCalls, 5);
  const legacyEnd = legacyEvents.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>;
  assert.equal(legacyEnd.pages, 5);
  assert.equal(legacyEnd.count, 0);
  assert.equal(legacyEnd.status, 'failed');
  assert.equal(legacyEnd.reason, 'no-extra-comm');

  // 1b. Chunk mode with 10 pages of non-ExtraComm products must bail out at page 5
  let chunkCalls = 0;
  const chunkAdapter: PageAdapter = {
    now: () => nowMs,
    async delay(ms) { nowMs += ms; },
    async failureEvidence() { return null; },
    hasChunkSupport: () => true,
    async load() { throw new Error('unused'); },
    async loadChunk(_s, pageIndex, allowance) {
      chunkCalls++;
      const capturedAt = new Date(nowMs).toISOString();
      const id = String(pageIndex + 1);
      return strictResultSchema.parse({
        version: 2,
        lease: randomUUID(),
        requestId: randomUUID(),
        storeKey: targetStore.key,
        requestedShop: { key: targetStore.key, shopId: '1', url: targetStore.url },
        requestedPage: pageIndex,
        observedContext: {
          shop: { origin: 'https://shopee.co.th', pathname: '/skechers', shopId: '1' },
          shopTab: 'all-products',
          sort: 'latest',
          sortConfirmed: true,
          listingFound: true,
          pageIndex,
          url: targetStore.url,
        },
        cursor: { in: null, out: { pageIndex, cardOffset: 1, lastItemId: id } },
        allowance,
        cards: [{
          href: `https://shopee.co.th/product/1/${id}`,
          title: `Shoe ${id}`,
          text: 'ขายแล้ว 10 ชิ้น',
          images: [],
          structured: { shopId: '1', itemId: id, ctime: 1000, historicalSold: null, periodSold: null, source: 'react', capturedAt },
        }],
        observedAt: capturedAt,
        capturedAt,
        extent: { hasMoreOnPage: false, pageExhausted: true, catalogEnd: false, empty: false },
        access: null,
        error: 'none',
      });
    },
  };
  const chunkEvents: CollectorEvent[] = [];
  await collectStore(targetStore, scanConfig, chunkAdapter, async (ev) => { chunkEvents.push(ev); });
  assert.equal(chunkCalls, 5);
  const chunkEnd = chunkEvents.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>;
  assert.equal(chunkEnd.pages, 5);
  assert.equal(chunkEnd.count, 0);
  assert.equal(chunkEnd.status, 'failed');
  assert.equal(chunkEnd.reason, 'no-extra-comm');

  // 1c. Onboarding rollback (including when onboarding paused on round 1 and then hit no-extra-comm on round 2)
  const f = contentFixture();
  try {
    const onboarding = createStoreOnboarding(f.db, f.repos);
    const op = onboarding.queue('https://shopee.co.th/skechers-thailand', 'add-skechers');
    assert.equal(onboarding.list().length, 1);

    // First attempt pauses on round 1
    await onboarding.runNext(
      {
        verify: async (link) => ({
          shopId: '999888',
          name: 'Skechers Thailand',
          url: link.url,
        }),
        scan: async (store, operation) => {
          const now = new Date().toISOString();
          f.repos.rounds.create({
            roundId: 'paused-skechers-round-1',
            slot: null,
            purpose: 'recovery',
            status: 'paused',
            startedAt: now,
            finishedAt: now,
            configHash: 'cfg',
            candidateId: 'cand',
            sourceHash: 'src',
            buildHash: 'bld',
            policyHash: 'pol',
            accountRef: 'acc',
            profileRef: 'prof',
            sessionEpoch: 'ep',
            failureReason: 'interrupted',
          });
          f.repos.jobs.create({
            jobId: 'paused-skechers-job-1',
            roundId: 'paused-skechers-round-1',
            storeKey: store.key,
            status: 'paused',
            scheduledAt: now,
            startedAt: now,
            finishedAt: now,
            failureReason: 'interrupted',
          });
          onboarding.setRound(operation.id, 'paused-skechers-round-1');
          return {
            roundId: 'paused-skechers-round-1',
            state: 'paused' as const,
            reason: 'interrupted',
            count: 0,
          };
        },
      },
      new AbortController().signal,
    );
    assert.equal(onboarding.get(op.id)?.state, 'PAUSED');
    onboarding.resume(op.id);

    // Second attempt hits no-extra-comm on round 2
    await onboarding.runNext(
      {
        verify: async (link) => ({
          shopId: '999888',
          name: 'Skechers Thailand',
          url: link.url,
        }),
        scan: async (store) => {
          const now = new Date().toISOString();
          f.repos.rounds.create({
            roundId: 'failed-skechers-round-2',
            slot: null,
            purpose: 'recovery',
            status: 'failed',
            startedAt: now,
            finishedAt: now,
            configHash: 'cfg2',
            candidateId: 'cand',
            sourceHash: 'src',
            buildHash: 'bld',
            policyHash: 'pol',
            accountRef: 'acc',
            profileRef: 'prof',
            sessionEpoch: 'ep',
            failureReason: 'no-extra-comm',
          });
          f.repos.jobs.create({
            jobId: 'failed-skechers-job-2',
            roundId: 'failed-skechers-round-2',
            storeKey: store.key,
            status: 'failed',
            scheduledAt: now,
            startedAt: now,
            finishedAt: now,
            failureReason: 'no-extra-comm',
          });
          return {
            roundId: 'failed-skechers-round-2',
            state: 'failed' as const,
            reason: 'no-extra-comm',
            count: 0,
          };
        },
      },
      new AbortController().signal,
    );

    // Progress card removed
    assert.equal(onboarding.get(op.id), undefined);
    assert.equal(onboarding.list().length, 0);
    // Newly created store and BOTH rounds/jobs rolled back from DB
    assert.equal(f.repos.stores.get('shop-999888'), undefined);
    assert.equal(f.repos.rounds.get('paused-skechers-round-1'), undefined);
    assert.equal(f.repos.jobs.get('paused-skechers-job-1'), undefined);
    assert.equal(f.repos.rounds.get('failed-skechers-round-2'), undefined);
    assert.equal(f.repos.jobs.get('failed-skechers-job-2'), undefined);
    // Clear Thai error message persisted for UI banner and clearable
    const err = onboarding.lastError();
    assert.ok(err);
    assert.equal(err.reason, 'no-extra-comm');
    assert.equal(err.storeName, 'Skechers Thailand');
    assert.match(err.message, /เพิ่มร้านไม่สำเร็จ.*5 หน้าแรก.*ExtraComm/);
    onboarding.clearLastError();
    assert.equal(onboarding.lastError(), undefined);
  } finally {
    f.close();
  }
});

test('2. Daily Scan 5-page Zero-ExtraComm auto-skip skips store without fencing or blocking readiness and completes the round', () => {
  const f = contentFixture();
  const at = new Date().toISOString();
  try {
    assert.equal(skippedScanStore('no-extra-comm'), true);
    assert.equal(ordinaryScanFailure('no-extra-comm'), false);

    // Ensure fixture round 'r' has an older slot so daily-skip-round is latestNormal()
    f.db.prepare("UPDATE rounds SET slot='2020-01-01-00:00' WHERE round_id='r'").run();

    f.repos.stores.create({
      key: 'no-extra-store',
      name: 'No Extra Store',
      url: 'https://shopee.co.th/noextra',
      shopId: '555',
      limit: 50,
      traits: [],
    });
    const roundId = 'daily-skip-round';
    f.repos.rounds.create({
      roundId,
      slot: bangkokDate(at) + '-00:00',
      purpose: 'normal',
      status: 'running',
      startedAt: at,
      configHash: 'cfg',
      candidateId: 'cand',
      sourceHash: 'src',
      buildHash: 'bld',
      policyHash: 'pol',
      accountRef: 'acc',
      profileRef: 'prof',
      sessionEpoch: 'ep',
    });
    f.repos.jobs.create({
      jobId: 'job-s',
      roundId,
      storeKey: 's',
      status: 'complete',
      scheduledAt: at,
      startedAt: at,
      finishedAt: at,
      failureReason: 'limit-reached',
    });
    f.repos.jobs.create({
      jobId: 'job-skip',
      roundId,
      storeKey: 'no-extra-store',
      status: 'failed',
      scheduledAt: at,
      startedAt: at,
      finishedAt: at,
      failureReason: 'no-extra-comm',
    });
    f.repos.settings.set({ key: 'scan-ledger:job-s', value: { firstUsed: true } });
    f.repos.settings.set({ key: 'scan-ledger:job-skip', value: { firstUsed: true } });
    f.repos.runtime.saveStoreEnd('job-s', 1, {
      status: 'complete',
      reason: 'limit-reached',
      count: 5,
      pages: 1,
      runComplete: true,
    });
    f.repos.runtime.saveStoreEnd('job-skip', 1, {
      status: 'failed',
      reason: 'no-extra-comm',
      count: 0,
      pages: 5,
      runComplete: false,
    });

    assert.equal(scanFenceReason(f.repos), null);
    finishScanQueue(f.repos, roundId, at);
    assert.equal(f.repos.rounds.get(roundId)?.status, 'complete');

    const rec = scanRecoveryStatus(f.repos, roundId, at);
    assert.equal(rec.fence, null);
    assert.deepEqual(rec.skippedStoreKeys, ['no-extra-store']);
    assert.equal(rec.retryStoreKeys.includes('no-extra-store'), false);

    const ws = createStoreWorkspace(f.db, f.repos).read(at);
    assert.equal(ws.skippedStores.length, 1);
    assert.equal(ws.skippedStores[0]?.key, 'no-extra-store');
    assert.equal(ws.summary.attentionStores, 0, 'skipped store must not count as an attention error');

    // Selection readiness treats the round as ready (not partial-ready) and does not list skipped store in pendingStores
    const setId = f.repos.dailySets.getByDate(bangkokDate(at))!.dailySetId;
    f.repos.settings.set({ key: `daily-source:${setId}`, value: { roundId, localDate: bangkokDate(at) } });
    const sel = createSelectionService(f.db, f.repos).read(at);
    assert.equal(sel.readiness.state, 'ready');
    assert.deepEqual(sel.readiness.pendingStores, []);

    // If round was paused on another store and manualResume is called, no-extra-comm store stays failed (skipped)
    f.repos.runtime.setRoundStatus(roundId, 'paused', at);
    manualResume(f.db, f.repos, roundId, 'ep', 'acc', 'prof');
    assert.equal(f.repos.jobs.get('job-skip')?.status, 'failed');
    assert.equal(f.repos.jobs.get('job-skip')?.failureReason, 'no-extra-comm');
  } finally {
    f.close();
  }
});

test('3. Discovery list compact=1 omits heavy snapshot/content joins, eliminates N+1 queries, and detail section lazy-loads requested tab data', async () => {
  const f = contentFixture();
  const at = new Date().toISOString();
  try {
    const channel = f.store.channels()[0]!;
    const presenter = await saveImage(f.root, f.store, fixturePng, 'presenter');
    f.store.putChannel({ ...channel, revision: channel.revision + 1, presenterAssetId: presenter.id });
    startDaily(f.service, 'compact-list-test', at, ['1:1'], [channel.id]);

    // Mark product 1:20 as retired, 1:19 as ineligible (future observed_at), and 1:18 as missing posted_at
    f.repos.settings.set({ key: 'retired-product:1:20', value: { productId: '1:20', retiredAt: at } });
    f.db.prepare("UPDATE observations SET observed_at=? WHERE observation_id='r-19'").run(new Date(Date.parse(at) + 60_000).toISOString());
    f.db.prepare("UPDATE observations SET date_status='missing', posted_at=NULL WHERE observation_id='r-18'").run();

    const discovery = createDiscoveryService(f.db, f.repos, f.store);
    const full = discovery.list({ limit: 5 }, at);

    let settingsGetCalls = 0;
    let effectiveCountCalls = 0;
    let firstSeenCalls = 0;
    const origSettingsGet = f.repos.settings.get.bind(f.repos.settings);
    const origEffectiveCount = f.repos.useEvents.effectiveCount.bind(f.repos.useEvents);
    const origFirstSeenAt = f.repos.observations.firstSeenAt.bind(f.repos.observations);
    f.repos.settings.get = ((key: string) => {
      if (key.startsWith('retired-product:')) settingsGetCalls++;
      return origSettingsGet(key);
    }) as typeof f.repos.settings.get;
    f.repos.useEvents.effectiveCount = ((...args) => {
      effectiveCountCalls++;
      return origEffectiveCount(...args);
    }) as typeof f.repos.useEvents.effectiveCount;
    f.repos.observations.firstSeenAt = ((...args) => {
      firstSeenCalls++;
      return origFirstSeenAt(...args);
    }) as typeof f.repos.observations.firstSeenAt;

    const compact = discovery.list({ limit: 5, compact: '1' }, at);
    assert.equal(compact.items.length, 5);
    assert.equal(compact.total, 19, 'retired product 1:20 is excluded via preloaded retiredKeys');
    assert.equal(settingsGetCalls, 0, 'retired-product keys must be preloaded once in createReadContext without per-row settings.get calls');
    assert.equal(effectiveCountCalls, 0, 'unused products (!last) must short-circuit to 0 useCycles without querying use_events');
    assert.equal(firstSeenCalls, 1, 'compact list mode only queries firstSeenAt for eligible unused candidates missing postedAt');
    assert.equal(compact.items[0]?.product.shopId, full.items[0]?.product.shopId);
    assert.equal(compact.items[0]?.score?.score, full.items[0]?.score?.score);
    assert.equal(compact.items[0]?.selectionScore, null);
    assert.equal(compact.items[0]?.content, null);
    assert.ok(full.items[0]?.selectionScore !== null);
    assert.ok(full.items[0]?.content !== null);

    const scoreSection = discovery.detail('1', '1', 0, at, 'score');
    assert.ok(scoreSection);
    assert.deepEqual(scoreSection.observations, []);
    assert.deepEqual(scoreSection.useHistory, []);
    assert.equal(scoreSection.content, null);

    const salesSection = discovery.detail('1', '1', 0, at, 'sales');
    assert.ok(salesSection);
    assert.ok(salesSection.observations.length >= 1);
    assert.deepEqual(salesSection.useHistory, []);
    assert.equal(salesSection.content, null);

    const jobsSection = discovery.detail('1', '1', 0, at, 'jobs');
    assert.ok(jobsSection);
    assert.deepEqual(jobsSection.observations, []);
    assert.deepEqual(jobsSection.useHistory, []);
    assert.ok(jobsSection.content !== null);
  } finally {
    f.close();
  }
});

test('4 & 5. Per-store scan toggle, cross-day Round-Robin daily cap (15 of 20), and inter-store cooldown sampling', () => {
  const f = contentFixture();
  try {
    // Archive default store 's' and create 20 zero-padded stores s01..s20 for deterministic sort order
    createStoreOnboarding(f.db, f.repos).archive('s');
    for (let i = 1; i <= 20; i++) {
      const key = `s${String(i).padStart(2, '0')}`;
      f.repos.stores.create({
        key,
        name: `Store ${i}`,
        url: `https://shopee.co.th/${key}`,
        shopId: String(100 + i),
        limit: 50,
        traits: [],
      });
    }
    updateScanPolicy(f.repos, { maxStoresPerDay: 15, cooldownMode: '30-60', resetRotation: true });

    // Day 1: scans stores s01..s15, waiting stores s16..s20
    const day1 = planDailyStoreQueue(f.repos);
    assert.equal(day1.enabledStores.length, 20);
    assert.equal(day1.todayStores.length, 15);
    assert.equal(day1.waitingStores.length, 5);
    assert.equal(day1.todayStores[0]?.key, 's01');
    assert.equal(day1.todayStores[14]?.key, 's15');
    assert.equal(day1.waitingStores[0]?.key, 's16');
    assert.equal(day1.waitingStores[4]?.key, 's20');
    assert.equal(day1.nextCursor, 15);

    // Advance rotation for Day 1 slot (idempotent on same slot)
    advanceScanRotation(f.repos, '2026-11-08-00:00', day1.nextCursor);
    advanceScanRotation(f.repos, '2026-11-08-00:00', 99);
    assert.equal(readScanPolicy(f.repos).rotationCursor, 15);

    // Day 2: scans stores s16..s20 and wraps around to s01..s10
    const day2 = planDailyStoreQueue(f.repos);
    assert.equal(day2.todayStores.length, 15);
    assert.deepEqual(
      day2.todayStores.slice(0, 5).map((s) => s.key),
      ['s16', 's17', 's18', 's19', 's20'],
    );
    assert.deepEqual(
      day2.todayStores.slice(5).map((s) => s.key),
      ['s01', 's02', 's03', 's04', 's05', 's06', 's07', 's08', 's09', 's10'],
    );
    assert.deepEqual(
      day2.waitingStores.map((s) => s.key),
      ['s11', 's12', 's13', 's14', 's15'],
    );

    // Toggle scanEnabled=false for s16
    updateScanPolicy(f.repos, { storeKey: 's16', scanEnabled: false });
    const afterToggle = planDailyStoreQueue(f.repos);
    assert.equal(afterToggle.enabledStores.length, 19);
    assert.equal(afterToggle.todayStores.some((s) => s.key === 's16'), false);
    const ws = createStoreWorkspace(f.db, f.repos).read();
    const s16 = ws.stores.find((s) => s.key === 's16')!;
    assert.equal(s16.scanEnabled, false);
    assert.equal(s16.inTodayQueue, false);

    // Cooldown sampling bounds
    assert.equal(sampleInterStoreCooldownMs('off', () => 0.5), 0);
    assert.equal(sampleInterStoreCooldownMs('30-60', () => 0), 30_000);
    assert.equal(sampleInterStoreCooldownMs('30-60', () => 1), 60_000);
    assert.equal(sampleInterStoreCooldownMs('60-120', () => 0.5), 90_000);
    assert.equal(sampleInterStoreCooldownMs('120-300', () => 0), 120_000);
    assert.equal(sampleInterStoreCooldownMs('120-300', () => 1), 300_000);
  } finally {
    f.close();
  }
});

test('6. Dynamic intraday re-ranking & Production Lock (Option ก) protects started/pinned items and replaces + cancels unstarted items', async () => {
  const f = contentFixture();
  const at = new Date().toISOString();
  try {
    const date = bangkokDate(at);
    const identity = {
      candidateId: 'fixture',
      sourceHash: 'source',
      buildHash: 'build',
      configHash: 'config',
      policyHash: 'policy',
      accountRef: 'account',
      profileRef: 'profile',
      sessionEpoch: 'session',
    };
    f.db.prepare("UPDATE rounds SET slot=? WHERE round_id='r'").run(date + '-00:00');
    f.repos.jobs.create({ jobId: 'anchor-job', roundId: 'r', storeKey: 's', status: 'complete', scheduledAt: at });
    f.repos.settings.set({ key: 'api:daily-target', value: { count: 3 } });
    f.db.prepare("UPDATE daily_sets SET target_count=3,status='draft'").run();
    f.db.prepare('DELETE FROM daily_score_snapshots').run();
    f.db.prepare('DELETE FROM daily_items').run();

    const lockAdapter = selectionLockAdapter(f.store, f.service);
    const selection = createSelectionService(f.db, f.repos, lockAdapter);

    f.db.prepare("DELETE FROM observations WHERE round_id='r' AND item_id NOT IN ('1','2','3')").run();
    f.db.prepare("UPDATE observations SET posted_at='2026-10-03T00:00:00.000Z' WHERE observation_id='r-1'").run();
    f.db.prepare("UPDATE observations SET posted_at='2026-10-02T00:00:00.000Z' WHERE observation_id='r-2'").run();
    f.db.prepare("UPDATE observations SET posted_at='2026-10-01T00:00:00.000Z' WHERE observation_id='r-3'").run();

    const initial = selection.arrange('r', at);
    assert.equal(initial.selectedCount, 3);
    assert.deepEqual(
      initial.items.map((i) => `${i.shopId}:${i.itemId}`),
      ['1:1', '1:2', '1:3'],
    );

    const channel = f.store.channels()[0]!;
    const presenter = await saveImage(f.root, f.store, fixturePng, 'presenter');
    f.store.putChannel({ ...channel, revision: channel.revision + 1, presenterAssetId: presenter.id });

    const batch = startDaily(f.service, 'intraday-lock-test', at, ['1:1', '1:3'], [channel.id]);
    assert.equal(batch.jobs.length, 2);
    const job1 = batch.jobs.find((j) => j.product.itemId === '1')!;
    const job3 = batch.jobs.find((j) => j.product.itemId === '3')!;
    // Mark job1 as having submitted to Meta (Production Lock)
    f.service.saveJob({ ...job1, state: 'SUBMITTED', submissions: 1, operationId: 'op-meta-1' });
    // Leave job3 as unstarted PREPARING
    assert.equal(f.service.getJob(job3.id).state, 'PREPARING');

    // Pin 1:2 manually
    selection.manualSelect({ shopId: '1', itemId: '2', action: 'pin' }, at);
    assert.deepEqual(selection.pinnedKeys(initial.dailySetId), ['1:2']);
    assert.deepEqual(selection.productionLockedKeys(initial.dailySetId), ['1:1']);

    // Trying to manually exclude production-locked 1:1 must fail
    assert.throws(
      () => selection.manualSelect({ shopId: '1', itemId: '1', action: 'exclude' }, at),
      /เริ่มกระบวนการผลิต/,
    );

    // Intraday supplement store 'store-2' completes with a higher-ranked new product 2:99 (rawCtime=999)
    const orig = f.repos.observations.get('r-1')!;
    f.repos.stores.create({
      key: 'store-2',
      name: 'Store 2',
      url: 'https://shopee.co.th/store2',
      shopId: '2',
      limit: 50,
      traits: [],
    });
    f.repos.rounds.create({
      ...identity,
      roundId: 'supp-2',
      slot: null,
      purpose: 'normal',
      status: 'complete',
      startedAt: at,
      finishedAt: at,
    });
    f.repos.jobs.create({
      jobId: 'supp-2-job',
      roundId: 'supp-2',
      storeKey: 'store-2',
      status: 'complete',
      scheduledAt: at,
    });
    f.repos.settings.set({ key: 'runtime:daily-supplement:supp-2', value: { anchorRoundId: 'r', storeKey: 'store-2' } });
    f.repos.settings.set({ key: 'scan-ledger:supp-2-job', value: { firstUsed: true } });
    f.repos.runtime.saveStoreEnd('supp-2-job', 1, {
      status: 'complete',
      reason: 'limit-reached',
      count: 1,
      pages: 1,
      runComplete: true,
    });
    f.repos.observations.insert({
      ...orig,
      observationId: 'supp-2-obs-99',
      roundId: 'supp-2',
      storeKey: 'store-2',
      shopId: '2',
      itemId: '99',
      title: 'Top Intraday Product',
      productUrl: 'https://shopee.co.th/product/2/99',
      observedAt: at,
      postedAt: '2026-10-10T00:00:00.000Z',
      rawCtime: 999,
    });

    // Re-arrange after intraday store finishes
    const after = selection.arrange('r', at);
    assert.equal(after.selectedCount, 3);
    const activeIdentities = after.items.filter((i) => i.status !== 'removed').map((i) => `${i.shopId}:${i.itemId}`);
    assert.equal(activeIdentities.includes('1:1'), true);
    assert.equal(activeIdentities.includes('1:2'), true);
    assert.equal(activeIdentities.includes('2:99'), true);
    assert.equal(activeIdentities.includes('1:3'), false);

    // Unstarted Content Studio job for 1:3 is cleanly cancelled and its studio_claims row deleted
    assert.equal(f.service.getJob(job3.id).state, 'CANCELLED');
    assert.equal(f.service.getJob(job1.id).state, 'SUBMITTED');
    const claim3 = f.contentDb
      .prepare('SELECT * FROM studio_claims WHERE daily_set_id=? AND product_id=?')
      .get(initial.dailySetId!, '1:3');
    assert.equal(claim3, undefined);

    // Unpinning 1:2 re-evaluates unlocked items (2:99 and 1:2) and ranks higher-priority 2:99 (rank 2) ahead of 1:2 (rank 3)
    const unpinned = selection.manualSelect({ shopId: '1', itemId: '2', action: 'unpin' }, at);
    assert.deepEqual(
      unpinned.items.map((i) => `${i.shopId}:${i.itemId}@${i.rank}`),
      ['1:1@1', '2:99@2', '1:2@3'],
    );

    // Re-including previously displaced 1:3 re-admits it cleanly in dailyProductionPairs and startDaily at revision 2
    const reincluded = selection.manualSelect({ shopId: '1', itemId: '3', action: 'include' }, at);
    assert.equal(
      reincluded.items.some((i) => `${i.shopId}:${i.itemId}` === '1:3'),
      true,
    );
    const queue = new AndroidQueue(f.store);
    const inventory = new ContentInventory(f.service, queue);
    const pairs = dailyProductionPairs(f.service, inventory, [channel.id], at);
    assert.equal(pairs[channel.id]?.includes('1:3'), true);
    const batch2 = startDaily(f.service, 'readmit-displaced-test', at, ['1:3'], [channel.id]);
    const latestJob3 = f.service.latestJobs(batch2).find((j) => j.product.itemId === '3')!;
    assert.ok(latestJob3);
    assert.equal(latestJob3.revision, 2);
    assert.equal(latestJob3.state, 'PREPARING');
  } finally {
    f.close();
  }
});
