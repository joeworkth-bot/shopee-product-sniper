import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { appendAnalyticsEvent } from '../src/analytics/events.js';
import { liteAnalyticsCsv, readLiteAnalytics } from '../src/analytics/lite.js';
import { registerAnalyticsRoutes } from '../src/analytics/routes.js';
import { AnalyticsWorkerClient } from '../src/analytics/worker.js';
import { AndroidQueue } from '../src/android/queue.js';
import { createApiServer } from '../src/api/server.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { contentFixture, fixtureProduct } from './content-fixtures.js';

function seedReleasedPackage(
  f: ReturnType<typeof contentFixture>,
  opts: { id: string; channelId: string; itemId: string; releaseAt: string; status?: 'READY' | 'SUPERSEDED'; technicalPass?: boolean; sha?: string },
) {
  const sha = opts.sha ?? 'a'.repeat(64);
  if (!f.contentDb.prepare("SELECT 1 FROM batches WHERE id='lite-batch'").get()) {
    f.contentDb.prepare('INSERT INTO batches VALUES(?,?,?)').run('lite-batch', 'lite-daily-set', '{}');
  }
  f.contentDb.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)').run(
    opts.id,
    'lite-batch',
    opts.channelId,
    '1:' + opts.itemId,
    1,
    'APPROVED',
    JSON.stringify({
      videoAssetId: 'vid-' + opts.id,
      technical: { technicalPass: opts.technicalPass ?? true, sha256: sha },
    }),
  );
  f.contentDb.prepare('INSERT INTO assets VALUES(?,?)').run(
    'vid-' + opts.id,
    JSON.stringify({ role: 'video', mime: 'video/mp4', jobId: opts.id, sha256: sha }),
  );
  f.contentDb.prepare('INSERT INTO packages VALUES(?,?,?)').run(
    opts.id,
    opts.id,
    JSON.stringify({
      id: opts.id,
      jobId: opts.id,
      revision: 1,
      channelId: opts.channelId,
      product: { shopId: '1', itemId: opts.itemId },
      video: { sha256: sha },
      release: { at: opts.releaseAt, kind: 'automatic' },
      status: opts.status ?? 'READY',
    }),
  );
}

test('lite analytics enforces auth, period validation, 90-day cap, Bangkok midnight boundaries, and read-only queries', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-18T10:00:00.000Z') }); // 2026-10-18 17:00 ICT
  const f = contentFixture();
  const token = 'analytics-lite-token-'.repeat(3);
  const channels = f.store.channels();
  const ch1 = channels[0]!;
  const ch2 = channels[1]!;

  // Set up real human-readable device + binding + daily policy.
  const q = new AndroidQueue(f.store);
  q.putDevice(0, { serial: 'DEV-REDMI', name: 'เครื่อง 1 - Redmi', systemPort: 8201, paused: false });
  q.putDevice(0, { serial: 'DEV-POCO', name: 'เครื่อง 2 - POCO', systemPort: 8202, paused: true });
  f.store.putChannel({ ...ch1, name: 'ช่องแฟชั่น 1', revision: ch1.revision + 1, deviceId: 'DEV-REDMI', publishingAccountId: 'acc_fashion_1' });
  f.store.putChannel({ ...ch2, name: 'ช่องของใช้ 2', revision: ch2.revision + 1, deviceId: 'DEV-POCO', publishingAccountId: 'acc_home_2' });
  q.putBinding(0, { channelId: ch1.id, channelRevision: ch1.revision + 1, serial: 'DEV-REDMI', accountId: 'acc_fashion_1', enabled: true, paused: false, order: 1 });
  q.putBinding(0, { channelId: ch2.id, channelRevision: ch2.revision + 1, serial: 'DEV-POCO', accountId: 'acc_home_2', enabled: true, paused: false, order: 2 });
  q.setPolicy(q.policy().revision, { ...q.policy().value, enabled: true, productionEnabled: true, publishingEnabled: true, dailyLimit: 15 });

  // Bangkok Oct 18 = 2026-10-17T17:00:00.000Z .. 2026-10-18T16:59:59.999Z
  const putReceipt = (id: string, pkg: string, sentAt: string, channelId: string | null, extra: Record<string, unknown> = {}) => {
    f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(
      id,
      pkg,
      'submitted',
      JSON.stringify({ packageId: pkg, sentAt, channelId, serial: 'DEV-REDMI', accountId: 'acc_fashion_1', shopId: '1', itemId: '100', ...extra }),
    );
  };
  putReceipt('r-before', 'pkg-before', '2026-10-17T16:59:59.999Z', ch1.id); // Oct 17 ICT (outside today)
  putReceipt('r-start', 'pkg-start', '2026-10-17T17:00:00.000Z', ch1.id);   // Oct 18 ICT
  putReceipt('r-dup', 'pkg-start', '2026-10-17T17:00:00.000Z', ch1.id);     // duplicate replay -> still 1
  putReceipt('r-ch2', 'pkg-ch2', '2026-10-18T03:00:00.000Z', ch2.id, { accountId: 'acc_home_2', serial: 'DEV-POCO' });
  putReceipt('r-future', 'pkg-future', '2026-10-18T11:00:00.000Z', ch1.id); // after asOf -> excluded
  // Conflicting duplicate -> excluded
  putReceipt('r-conf-1', 'pkg-conflict', '2026-10-18T01:00:00.000Z', ch1.id);
  putReceipt('r-conf-2', 'pkg-conflict', '2026-10-18T02:00:00.000Z', ch1.id);
  // Valid row + malformed sibling -> excluded
  putReceipt('r-bad-1', 'pkg-bad', '2026-10-18T01:00:00.000Z', ch1.id);
  f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('r-bad-2', 'pkg-bad', 'submitted', '{bad-json');

  // Released packages: 2 valid on Oct 18 ICT, 1 invalid technicalPass, 1 on Oct 17 ICT.
  seedReleasedPackage(f, { id: 'rel-1', channelId: ch1.id, itemId: '101', releaseAt: '2026-10-18T01:00:00.000Z', status: 'READY' });
  seedReleasedPackage(f, { id: 'rel-2', channelId: ch2.id, itemId: '102', releaseAt: '2026-10-18T02:00:00.000Z', status: 'SUPERSEDED' });
  seedReleasedPackage(f, { id: 'rel-bad', channelId: ch1.id, itemId: '103', releaseAt: '2026-10-18T03:00:00.000Z', technicalPass: false });
  seedReleasedPackage(f, { id: 'rel-prev', channelId: ch1.id, itemId: '104', releaseAt: '2026-10-17T10:00:00.000Z' });

  // Analytics events: production 2 ok, 1 fail, 1 cancelled, 1 pending -> 66.7%; upload 1 ok, 0 fail -> 100%.
  for (const [id, ch, outcome] of [
    ['p1', ch1.id, 'succeeded'],
    ['p2', ch2.id, 'succeeded'],
    ['p3', ch1.id, 'failed'],
    ['p4', ch1.id, 'cancelled'],
    ['p5', ch1.id, null],
  ] as const) {
    appendAnalyticsEvent(f.contentDb, id, 'production.admitted', 'production', id, id, { channelId: ch }, '2026-10-18T01:00:00.000Z');
    if (outcome) appendAnalyticsEvent(f.contentDb, id, 'production.' + outcome, 'production', id, id, { channelId: ch }, '2026-10-18T01:10:00.000Z');
  }
  appendAnalyticsEvent(f.contentDb, 'u1', 'upload.admitted', 'upload', 'u1', 'pkg-start', { channelId: ch1.id }, '2026-10-18T02:00:00.000Z');
  appendAnalyticsEvent(f.contentDb, 'u1', 'upload.succeeded', 'upload', 'u1', 'pkg-start', { channelId: ch1.id }, '2026-10-18T02:05:00.000Z');

  // Observations: 2 distinct products on Oct 18 ICT in normal round + 1 in probe round (must be excluded).
  fixtureProduct(f.repos, '501', '2026-10-18T01:00:00.000Z');
  fixtureProduct(f.repos, '502', '2026-10-18T02:00:00.000Z');
  const probeBase = f.repos.observations.get('r-1')!;
  f.repos.rounds.create({ ...f.repos.rounds.get('r')!, roundId: 'probe-round', purpose: 'probe' });
  f.repos.observations.insert({ ...probeBase, observationId: 'probe-obs', roundId: 'probe-round', itemId: '999', observedAt: '2026-10-18T02:30:00.000Z' });

  // Live queue: 1 READY today for ch1, 1 BLOCKED for ch2.
  f.contentDb.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(
    'q-ready-1', 'acc_fashion_1', 'ds1', '1:101', ch1.id, 'DEV-REDMI', 'READY',
    JSON.stringify({ packageId: 'q-ready-1', channelId: ch1.id, channelRevision: ch1.revision + 1, serial: 'DEV-REDMI', accountId: 'acc_fashion_1', localDate: '2026-10-18', state: 'READY' }),
  );
  f.contentDb.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(
    'q-blocked-1', 'acc_home_2', 'ds1', '1:102', ch2.id, 'DEV-POCO', 'BLOCKED',
    JSON.stringify({ packageId: 'q-blocked-1', channelId: ch2.id, channelRevision: ch2.revision + 1, serial: 'DEV-POCO', accountId: 'acc_home_2', localDate: '2026-10-18', state: 'BLOCKED' }),
  );

  const api = createApiServer({
    db: f.db,
    repos: f.repos,
    token,
    allowedOrigins: [],
    workspace: { store: f.store, service: f.service },
    commands: { scan: () => { throw Error('must not scan'); }, pause: () => '', resume: () => '' },
  });
  const headers = { authorization: 'Bearer ' + token };

  try {
    // 1. Auth required
    assert.equal((await api.inject({ url: '/api/v1/analytics/lite' })).statusCode, 401);
    assert.equal((await api.inject({ url: '/api/v1/analytics/lite/export.csv' })).statusCode, 401);

    // 2. Input validation & 90-day range cap
    for (const bad of [
      '?period=all',
      '?period=today&from=2026-10-18',
      '?period=custom&from=2026-10-19&to=2026-10-18',
      '?period=custom&from=2026-02-30&to=2026-03-01',
      '?period=custom&from=2026-10-18&to=2026-10-19',
      '?period=custom&from=2026-01-01&to=2026-10-18',
      '?period=7d&channelId=~missing',
      '?period=7d&unknownParam=1',
    ]) {
      const res = await api.inject({ url: '/api/v1/analytics/lite' + bad, headers });
      assert.equal(res.statusCode, 400, bad + ' -> ' + res.body);
    }
    const tooLarge = await api.inject({ url: '/api/v1/analytics/lite?period=custom&from=2026-06-01&to=2026-10-18', headers });
    assert.equal(tooLarge.statusCode, 400);
    assert.equal(tooLarge.json().error, 'report-range-too-large');

    // 3. Today query: exact counts + 7-day trend + zero DB writes
    const beforeCollector = f.db.prepare('SELECT total_changes() n').get();
    const beforeContent = f.contentDb.prepare('SELECT total_changes() n').get();

    const todayRes = await api.inject({ url: '/api/v1/analytics/lite?period=today', headers });
    assert.equal(todayRes.statusCode, 200, todayRes.body);
    const today = todayRes.json();

    assert.equal(today.range.from, '2026-10-18');
    assert.equal(today.range.to, '2026-10-18');
    assert.equal(today.range.trendFrom, '2026-10-12');
    assert.equal(today.daily.length, 7);
    assert.equal(today.kpis.uploaded, 2);
    assert.equal(today.kpis.produced, 2);
    assert.equal(today.kpis.scannedProducts, 22, '20 seeded normal-round products + 2 added today; probe product excluded');
    assert.equal(today.kpis.scannedStores, 1);
    assert.deepEqual(today.kpis.productionSuccess, { succeeded: 2, failed: 1, pending: 1, ratePercent: 66.7 });
    assert.deepEqual(today.kpis.uploadSuccess, { succeeded: 1, failed: 0, pending: 0, ratePercent: 100 });
    assert.equal(today.kpis.todayCap, 40, '2 bound channels x synced dailyTarget 20');
    assert.equal(today.kpis.todayReserved, 0);
    assert.equal(today.kpis.todayReady, 1);
    assert.equal(today.health.publishingEnabled, true);
    assert.equal(today.health.readyNow, 1);
    assert.equal(today.health.attentionNow, 1);
    assert.equal(today.health.activeChannels, 1);
    assert.equal(today.health.pausedChannels, 1);
    assert.equal(today.health.pausedDevices, 1);

    // Trend includes Oct 17 data while KPI is today-only
    const oct17 = today.daily.find((d: { date: string }) => d.date === '2026-10-17');
    const oct18 = today.daily.find((d: { date: string }) => d.date === '2026-10-18');
    assert.deepEqual(oct17, { date: '2026-10-17', uploaded: 1, produced: 1 });
    assert.deepEqual(oct18, { date: '2026-10-18', uploaded: 1 + 1, produced: 2 });

    // 4. Channel filter isolates channel metrics and never fabricates per-channel scan numbers
    const ch1Res = await api.inject({ url: `/api/v1/analytics/lite?period=today&channelId=${ch1.id}`, headers });
    assert.equal(ch1Res.statusCode, 200, ch1Res.body);
    const ch1Data = ch1Res.json();
    assert.equal(ch1Data.range.channelId, ch1.id);
    assert.equal(ch1Data.range.channelName, 'ช่องแฟชั่น 1');
    assert.equal(ch1Data.kpis.uploaded, 1);
    assert.equal(ch1Data.kpis.produced, 1);
    assert.equal(ch1Data.kpis.scannedProducts, null);
    assert.equal(ch1Data.kpis.scannedStores, null);
    assert.deepEqual(ch1Data.kpis.productionSuccess, { succeeded: 1, failed: 1, pending: 1, ratePercent: 50 });
    assert.equal(ch1Data.kpis.todayCap, 20);
    assert.equal(ch1Data.channels.length, 1);
    assert.ok(ch1Data.channelOptions.length >= 2, 'channelOptions must retain all channels even when filtered');

    // Zero writes occurred during all reads
    assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(), beforeCollector);
    assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(), beforeContent);
  } finally {
    await api.close();
    f.close();
  }
});

test('lite analytics handles unavailable sources truthfully and sanitizes CSV formulas', () => {
  const f = contentFixture();
  try {
    const q = new AndroidQueue(f.store);
    const [ch1, ch2] = f.store.channels();
    assert.ok(ch1 && ch2);
    q.putDevice(0, { serial: 'D1', name: '=CMD|calc', systemPort: 8201, paused: false });
    f.store.putChannel({ ...ch1, name: '+SUM(A1:A2)', revision: ch1.revision + 1, deviceId: 'D1', publishingAccountId: 'acc_formula_1' });
    f.store.putChannel({ ...ch2, name: '@evil-channel', revision: ch2.revision + 1, deviceId: 'D1', publishingAccountId: 'acc_formula_2' });
    q.putBinding(0, { channelId: ch1.id, channelRevision: ch1.revision + 1, serial: 'D1', accountId: 'acc_formula_1', enabled: true, paused: false, order: 1 });
    q.putBinding(0, { channelId: ch2.id, channelRevision: ch2.revision + 1, serial: 'D1', accountId: 'acc_formula_2', enabled: true, paused: false, order: 2 });
    q.setPolicy(q.policy().revision, { ...q.policy().value, enabled: true, publishingEnabled: true, dailyLimit: 10 });

    const report = readLiteAnalytics(f.db, f.contentDb, { period: '7d' });
    assert.equal(report.kpis.todayCap, 20);

    // CSV must start with UTF-8 BOM and neutralize leading formula characters.
    const csv = liteAnalyticsCsv(report);
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes('"\'+SUM(A1:A2)"'), 'formula channel name must be prefixed with apostrophe');
    assert.ok(csv.includes('"\'=CMD|calc"'), 'formula device name must be prefixed with apostrophe');
    assert.ok(csv.includes('"\'@evil-channel"'), 'at-sign channel name must be prefixed with apostrophe');

    // Missing content DB returns truthful nulls (never fake 0s) while collector still works.
    const noContent = readLiteAnalytics(f.db, undefined, { period: '7d' });
    assert.equal(noContent.availability.collector, true);
    assert.equal(noContent.availability.content, false);
    assert.equal(noContent.kpis.uploaded, null);
    assert.equal(noContent.kpis.produced, null);
    assert.deepEqual(noContent.daily, []);

    // Missing publication_receipts keeps uploaded=null while produced still works.
    f.contentDb.exec('ALTER TABLE publication_receipts RENAME TO receipts_gone');
    const partial = readLiteAnalytics(f.db, f.contentDb, { period: '7d' });
    assert.equal(partial.kpis.uploaded, null);
    assert.equal(typeof partial.kpis.produced, 'number');
    assert.ok(partial.daily.every(d => d.uploaded === null && typeof d.produced === 'number'));
  } finally {
    f.close();
  }
});

test('lite analytics SQL queries use indexes (no full table scans) and worker thread matches direct read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sniper-lite-worker-'));
  const collectorPath = join(dir, 'runtime.sqlite');
  const collector = openDatabase(collectorPath);
  const f = contentFixture();
  try {
    const repos = createRepositories(collector);
    const now = new Date().toISOString();
    repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/shop', shopId: '1', limit: 100, traits: [] });
    repos.rounds.create({ roundId: 'rw', slot: 'w', purpose: 'normal', status: 'complete', startedAt: now, finishedAt: now, configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null });
    repos.observations.insert({
      observationId: 'obs-lite', roundId: 'rw', storeKey: 's', shopId: '1', itemId: '777', title: 'Lite Product',
      imageUrl: null, productUrl: 'https://shopee.co.th/product/1/777', observedAt: now, postedAt: now,
      price: null, rating: null, salesValue: 10, salesRaw: 10, salesPrecision: 'exact', salesMetric: 'displayed',
      salesSource: 'dom', extraComm: true, identityEvidence: 'configured-shop', adapterVersion: 'v4', pageIndex: 0,
      cardText: 'card', badge: 'ExtraCOMM', evidenceSource: 'react', rawCtime: 1, historicalSold: 10, periodSold: null,
      dateStatus: 'valid', dateSource: 'react', dateCandidates: [], dateIncomplete: false,
    });
    collector.exec('ANALYZE');
    f.contentDb.exec('ANALYZE');

    // Verify EXPLAIN QUERY PLAN uses indexes for bounded range seeks (no table scans).
    const obsPlan = (collector.prepare(
      'EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT o.shop_id) FROM observations o INDEXED BY observations_observed_at_idx JOIN rounds r ON r.round_id = o.round_id WHERE o.observed_at >= ? AND o.observed_at < ?',
    ).all('2026-10-01T00:00:00.000Z', '2026-10-31T00:00:00.000Z') as Array<{ detail: string }>).map(r => r.detail).join(' | ');
    assert.match(obsPlan, /SEARCH o USING INDEX observations_observed_at_idx/, obsPlan);

    const receiptPlan = (f.contentDb.prepare(
      "EXPLAIN QUERY PLAN SELECT package_id FROM publication_receipts WHERE kind='submitted' AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt')>=? AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt')<?",
    ).all('2026-10-01T00:00:00.000Z', '2026-10-31T00:00:00.000Z') as Array<{ detail: string }>).map(r => r.detail).join(' | ');
    assert.match(receiptPlan, /publication_receipt_sent_day/, receiptPlan);

    const eventPlan = (f.contentDb.prepare(
      "EXPLAIN QUERY PLAN SELECT cycle_id FROM analytics_events INDEXED BY analytics_event_time WHERE at >= ? AND at < ? AND kind IN ('production.admitted','upload.admitted')",
    ).all('2026-10-01T00:00:00.000Z', '2026-10-31T00:00:00.000Z') as Array<{ detail: string }>).map(r => r.detail).join(' | ');
    assert.match(eventPlan, /SEARCH analytics_events USING INDEX analytics_event_time/, eventPlan);

    const pkgPlan = (f.contentDb.prepare(`
      EXPLAIN QUERY PLAN
      WITH scoped_pkg AS MATERIALIZED (
        SELECT id, job_id FROM packages INDEXED BY content_package_projection
        WHERE json_extract(json, '$.status') IN ('READY', 'SUPERSEDED')
          AND json_extract(json, '$.release.at') >= ? AND json_extract(json, '$.release.at') < ?
      )
      SELECT sp.id FROM scoped_pkg sp
      JOIN packages p ON p.id = sp.id
      JOIN jobs j INDEXED BY content_job_read_evidence ON j.id = sp.job_id
      JOIN assets a INDEXED BY content_asset_projection ON a.id = json_extract(j.json, '$.videoAssetId')
    `).all('2026-10-01T00:00:00.000Z', '2026-10-31T00:00:00.000Z') as Array<{ detail: string }>).map(r => r.detail).join(' | ');
    assert.match(pkgPlan, /USING COVERING INDEX content_package_projection/, pkgPlan);
    assert.match(pkgPlan, /USING COVERING INDEX content_job_read_evidence/, pkgPlan);
    assert.match(pkgPlan, /USING COVERING INDEX content_asset_projection/, pkgPlan);
    assert.doesNotMatch(pkgPlan, /SCAN packages\b/, pkgPlan);

    // Worker thread parity + real disk space reading on file-backed DB.
    const contentPath = join(f.root, 'state', 'content.sqlite');
    const direct = readLiteAnalytics(collector, f.contentDb, { period: '7d' });
    const worker = new AnalyticsWorkerClient(collectorPath, contentPath);
    try {
      const fromWorker = await worker.lite({ period: '7d' });
      assert.deepEqual(
        { ...fromWorker, range: { ...fromWorker.range, asOf: direct.range.asOf }, health: { ...fromWorker.health, diskFreeBytes: direct.health.diskFreeBytes } },
        direct,
      );
      assert.ok(typeof fromWorker.health.diskFreeBytes === 'number' && fromWorker.health.diskFreeBytes > 0);
      assert.ok(typeof fromWorker.health.diskTotalBytes === 'number' && fromWorker.health.diskTotalBytes > 0);
      const csvWorker = await worker.liteCsv({ period: '7d' });
      assert.ok(csvWorker.startsWith('\uFEFF'));
      assert.ok(csvWorker.includes('สรุปสถิติและรายงาน Shopee Sniper'));
    } finally {
      await worker.close();
    }
  } finally {
    f.close();
    collector.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime startup with warmAndroidServices does not run background storage or health samplers', async () => {
  const f = contentFixture();
  const sha = createHash('sha256').update('x').digest('hex');
  seedReleasedPackage(f, { id: 'bg-check', channelId: f.store.channels()[0]!.id, itemId: '888', releaseAt: new Date().toISOString(), sha });
  f.contentDb.close();

  const token = 'no-bg-samplers-token-'.repeat(3);
  const api = createApiServer({
    db: f.db,
    repos: f.repos,
    token,
    allowedOrigins: [],
    contentRoot: f.root,
    warmAndroidServices: true,
    commands: { scan: () => '', pause: () => '', resume: () => '' },
  });

  try {
    await api.ready();
    await new Promise(resolve => setTimeout(resolve, 120));
    const storageCount = (api.log && (f.db ? 0 : 0)); // keep api alive
    void storageCount;
  } finally {
    await api.close();
  }

  // Reopen content DB and verify neither background sampler wrote anything.
  const verifyDb = openDatabase(join(f.root, 'state', 'content.sqlite'), { readonly: true, migrate: false, fileMustExist: true });
  try {
    const storageRows = (verifyDb.prepare('SELECT count(*) n FROM analytics_storage_current').get() as { n: number }).n;
    const healthRows = (verifyDb.prepare('SELECT count(*) n FROM analytics_health_samples').get() as { n: number }).n;
    assert.equal(storageRows, 0, 'background storage sampler must NOT run on startup');
    assert.equal(healthRows, 0, 'background health sampler must NOT run on startup');
  } finally {
    verifyDb.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('lite analytics preserves channel status when publishing is OFF, tracks quota reservations truthfully, prevents __unknown__ collision, and handles empty DB', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-18T10:00:00.000Z') }); // 2026-10-18 17:00 ICT
  const f = contentFixture();
  try {
    const q = new AndroidQueue(f.store);
    const [ch1, ch2, ch3] = f.store.channels();
    assert.ok(ch1 && ch2 && ch3);

    q.putDevice(0, { serial: 'D-OK', name: 'Redmi OK', systemPort: 8201, paused: false });
    q.putDevice(0, { serial: 'D-HOLD', name: 'POCO Hold', systemPort: 8202, paused: true });
    f.store.putChannel({ ...ch1, name: 'Active Channel', revision: ch1.revision + 1, deviceId: 'D-OK', publishingAccountId: 'acc_ok' });
    f.store.putChannel({ ...ch2, name: 'Paused Phone Channel', revision: ch2.revision + 1, deviceId: 'D-HOLD', publishingAccountId: 'acc_hold' });
    f.store.putChannel({ ...ch3, name: 'Archived With Stuck', revision: ch3.revision + 1, deviceId: null, publishingAccountId: null });
    f.contentDb.exec('CREATE TABLE IF NOT EXISTS channel_controls(channel_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,json TEXT NOT NULL)');
    f.contentDb.prepare('INSERT OR REPLACE INTO channel_controls VALUES(?,?,?)').run(ch3.id, 1, JSON.stringify({ state: 'ARCHIVED' }));

    q.putBinding(0, { channelId: ch1.id, channelRevision: ch1.revision + 1, serial: 'D-OK', accountId: 'acc_ok', enabled: true, paused: false, order: 1 });
    q.putBinding(0, { channelId: ch2.id, channelRevision: ch2.revision + 1, serial: 'D-HOLD', accountId: 'acc_hold', enabled: true, paused: false, order: 2 });
    // Global auto-upload is OFF, yet individual channel statuses must remain truthful (active vs paused).
    q.setPolicy(q.policy().revision, { ...q.policy().value, enabled: true, productionEnabled: true, publishingEnabled: false, dailyLimit: 20 });

    // Seed an unresolved UNCERTAIN queue item from yesterday (reserves 1 quota slot while 0 clips uploaded today) + archived stuck item.
    f.contentDb.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(
      'q-uncertain-1', 'acc_hold', 'ds-prev', '1:500', ch2.id, 'D-HOLD', 'UNCERTAIN',
      JSON.stringify({ packageId: 'q-uncertain-1', channelId: ch2.id, channelRevision: ch2.revision + 1, serial: 'D-HOLD', accountId: 'acc_hold', localDate: '2026-10-17', state: 'UNCERTAIN' }),
    );
    f.contentDb.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(
      'q-arch-uncertain', 'acc_arch', 'ds-prev', '1:501', ch3.id, 'OLD', 'UNCERTAIN',
      JSON.stringify({ packageId: 'q-arch-uncertain', channelId: ch3.id, channelRevision: ch3.revision + 1, serial: 'OLD', accountId: 'acc_arch', localDate: '2026-10-17', state: 'UNCERTAIN' }),
    );

    // Seed a legacy receipt with channelId = null.
    f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(
      'r-null-ch', 'pkg-null-ch', 'submitted',
      JSON.stringify({ packageId: 'pkg-null-ch', sentAt: '2026-10-17T12:00:00.000Z', channelId: null, serial: null, accountId: null, shopId: '1', itemId: '700' }),
    );

    const report = readLiteAnalytics(f.db, f.contentDb, { period: '7d' });
    assert.equal(report.health.publishingEnabled, false);
    assert.equal(report.health.activeChannels, 1, 'active channel stays active when global publishing is OFF');
    assert.equal(report.health.pausedChannels, 1, 'paused phone channel stays paused when global publishing is OFF');
    assert.equal(report.channels.find(c => c.channelId === ch1.id)?.status, 'active');
    assert.equal(report.channels.find(c => c.channelId === ch2.id)?.status, 'paused');
    assert.ok(report.channels.some(c => c.channelId === ch3.id && c.attentionNow === 1), 'archived channel with UNCERTAIN work remains visible');
    assert.equal(report.health.attentionNow, 2);

    // Quota reservation tracked separately from sent clips today.
    assert.equal(report.kpis.todayUploaded, 1);
    assert.equal(report.kpis.todayReserved, 1);
    const csv = liteAnalyticsCsv(report);
    assert.ok(csv.includes('ปิดอัปโหลดอัตโนมัติอยู่'));
    assert.ok(csv.includes('ใช้โควตาวันนี้'));
    assert.ok(csv.includes('รวมกำลังส่ง/รอตรวจผล 1'));
    assert.ok(!csv.includes('ส่งแล้ววันนี้'), 'CSV must not mislabel reserved quota usage as sent clips');

    // Null-channel receipt appears in unfiltered report under internal ~unknown key, never in dropdown options.
    const unknownRow = report.channels.find(c => c.channelName === 'ช่องไม่ระบุ');
    assert.ok(unknownRow && unknownRow.channelId === '~unknown' && unknownRow.uploaded === 1);
    assert.ok(!report.channelOptions.some(o => o.channelId === '~unknown'));
    // Filtering by "__unknown__" or any nonexistent channelId must never collide with null-channel receipts or fabricate 0/0 quota.
    const collisionCheck = readLiteAnalytics(f.db, f.contentDb, { period: '7d', channelId: '__unknown__' });
    assert.equal(collisionCheck.kpis.uploaded, 0);
    assert.equal(collisionCheck.channels.length, 0);
    assert.equal(collisionCheck.kpis.todayCap, null);
    assert.equal(collisionCheck.kpis.todayUploaded, null);
    assert.equal(collisionCheck.kpis.todayReserved, null);

    const unknownCh = readLiteAnalytics(f.db, f.contentDb, { period: '7d', channelId: 'deleted-legacy-ch' });
    assert.equal(unknownCh.channels.length, 0);
    assert.equal(unknownCh.kpis.todayCap, null);
    assert.equal(unknownCh.kpis.todayUploaded, null);
    assert.equal(unknownCh.kpis.todayReserved, null);

    // Archived channel with legacy deviceId pointing to a paused device must NOT report pausedDevices=1 when filtered.
    f.store.putChannel({ ...ch3, name: 'Archived On Paused Phone', revision: ch3.revision + 2, deviceId: 'D-HOLD', publishingAccountId: null });
    const archivedFiltered = readLiteAnalytics(f.db, f.contentDb, { period: '7d', channelId: ch3.id });
    assert.equal(archivedFiltered.channels.length, 1);
    assert.equal(archivedFiltered.channels[0]?.status, 'archived');
    assert.equal(archivedFiltered.health.pausedDevices, 0, 'archived channel must not claim paused device ownership');

    // Hard-deleted channel with active BLOCKED/IN_PROGRESS queue items must stay visible in channels and health counts.
    f.contentDb.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(
      'q-orphan-blocked', 'acc_gone', 'ds-prev', '1:601', 'hard-deleted-ch', 'DEV-GONE', 'BLOCKED',
      JSON.stringify({ packageId: 'q-orphan-blocked', channelId: 'hard-deleted-ch', channelRevision: 1, serial: 'DEV-GONE', accountId: 'acc_gone', localDate: '2026-10-18', state: 'BLOCKED' }),
    );
    f.contentDb.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(
      'q-orphan-prog', 'acc_gone', 'ds-prev', '1:602', 'hard-deleted-ch', 'DEV-GONE', 'IN_PROGRESS',
      JSON.stringify({ packageId: 'q-orphan-prog', channelId: 'hard-deleted-ch', channelRevision: 1, serial: 'DEV-GONE', accountId: 'acc_gone', localDate: '2026-10-18', state: 'IN_PROGRESS' }),
    );
    const withOrphan = readLiteAnalytics(f.db, f.contentDb, { period: 'today' });
    const orphanRow = withOrphan.channels.find(c => c.channelId === 'hard-deleted-ch');
    assert.ok(orphanRow, 'hard-deleted channel with active queue items must appear in channels');
    assert.equal(orphanRow.attentionNow, 1);
    assert.equal(orphanRow.inProgressNow, 1);
    assert.equal(withOrphan.health.inProgressNow, 1);
    assert.equal(withOrphan.health.attentionNow, 3);

    // Empty / brand-new installation state (0 channels, 0 observations, 0 packages, 0 receipts).
    f.contentDb.exec('DELETE FROM android_queue; DELETE FROM android_bindings; DELETE FROM channels; DELETE FROM publication_receipts; DELETE FROM packages; DELETE FROM jobs; DELETE FROM assets;');
    const emptyCollector = openDatabase(':memory:');
    try {
      const emptyReport = readLiteAnalytics(emptyCollector, f.contentDb, { period: '7d' });
      assert.equal(emptyReport.kpis.uploaded, 0);
      assert.equal(emptyReport.kpis.produced, 0);
      assert.equal(emptyReport.kpis.scannedProducts, 0);
      assert.equal(emptyReport.kpis.todayCap, 0);
      assert.equal(emptyReport.kpis.todayUploaded, 0);
      assert.equal(emptyReport.kpis.todayReserved, 0);
      assert.equal(emptyReport.channels.length, 0);
      assert.equal(emptyReport.daily.length, 7);
      assert.ok(emptyReport.daily.every(d => d.uploaded === 0 && d.produced === 0));
    } finally {
      emptyCollector.close();
    }
  } finally {
    f.close();
  }
});

test('lite analytics keeps active IN_PROGRESS/BLOCKED/UNCERTAIN counts visible after channelRevision bump while scoping readyNow to current revision', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-18T10:00:00.000Z') }); // 2026-10-18 17:00 ICT
  const f = contentFixture();
  try {
    const q = new AndroidQueue(f.store);
    const ch1 = f.store.channels()[0]!;
    q.putDevice(0, { serial: 'DEV-REV', name: 'Redmi Rev', systemPort: 8201, paused: false });
    const rev1 = ch1.revision + 1;
    f.store.putChannel({ ...ch1, name: 'Edited Channel', revision: rev1, deviceId: 'DEV-REV', publishingAccountId: 'acc_rev' });
    const b1 = q.putBinding(0, { channelId: ch1.id, channelRevision: rev1, serial: 'DEV-REV', accountId: 'acc_rev', enabled: true, paused: false, order: 1 });

    // Seed queue items under rev1: 1 READY (stale after edit), 1 IN_PROGRESS, 1 BLOCKED, 1 UNCERTAIN.
    const seedQueue = (id: string, rev: number, state: 'READY' | 'IN_PROGRESS' | 'BLOCKED' | 'UNCERTAIN') => {
      f.contentDb.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(
        id, 'acc_rev', 'ds-rev', '1:' + id, ch1.id, 'DEV-REV', state,
        JSON.stringify({ packageId: id, channelId: ch1.id, channelRevision: rev, serial: 'DEV-REV', accountId: 'acc_rev', localDate: '2026-10-18', state }),
      );
    };
    seedQueue('q-old-ready', rev1, 'READY');
    seedQueue('q-old-prog', rev1, 'IN_PROGRESS');
    seedQueue('q-old-blocked', rev1, 'BLOCKED');
    seedQueue('q-old-uncertain', rev1, 'UNCERTAIN');

    // User edits channel -> revision bumps to rev2 and binding updates; 1 new READY added under rev2.
    const rev2 = rev1 + 1;
    f.store.putChannel({ ...ch1, name: 'Edited Channel v2', revision: rev2, deviceId: 'DEV-REV', publishingAccountId: 'acc_rev' });
    q.putBinding(b1.revision, { channelId: ch1.id, channelRevision: rev2, serial: 'DEV-REV', accountId: 'acc_rev', enabled: true, paused: false, order: 1 });
    seedQueue('q-new-ready', rev2, 'READY');

    const report = readLiteAnalytics(f.db, f.contentDb, { period: 'today', channelId: ch1.id });
    assert.equal(report.channels.length, 1);
    const row = report.channels[0]!;
    assert.equal(row.readyNow, 1, 'readyNow stays scoped to current binding/channelRevision');
    assert.equal(row.inProgressNow, 1, 'active IN_PROGRESS from previous channelRevision must remain visible');
    assert.equal(row.attentionNow, 2, 'active BLOCKED and UNCERTAIN from previous channelRevision must remain visible');
    assert.equal(report.health.readyNow, 1);
    assert.equal(report.health.inProgressNow, 1);
    assert.equal(report.health.attentionNow, 2);
  } finally {
    f.close();
  }
});

test('analytics worker auto-closes on idle (short stateless vs longer stateful timeout) and respawns cleanly on next request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sniper-lite-idle-'));
  const collectorPath = join(dir, 'runtime.sqlite');
  const collector = openDatabase(collectorPath);
  const f = contentFixture();
  const contentPath = join(f.root, 'state', 'content.sqlite');

  const waitUntil = async (fn: () => boolean, timeoutMs = 3000) => {
    const start = Date.now();
    while (!fn() && Date.now() - start < timeoutMs) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(fn(), 'condition timed out');
  };

  try {
    // 1. Stateless lite-only worker closes after short idle timeout.
    const stateless = new AnalyticsWorkerClient(collectorPath, contentPath, { idleTimeoutMs: 120, statefulIdleTimeoutMs: 600 });
    try {
      const r1 = await stateless.lite({ period: '7d' });
      assert.equal(r1.availability.collector, true);
      assert.equal(stateless.alive, true);
      await waitUntil(() => !stateless.alive, 2000);
      await assert.rejects(() => stateless.lite({ period: '7d' }), /report-source-unavailable/);
    } finally {
      await stateless.close();
    }

    // 2. Stateful legacy call upgrades to the longer idle window so report UUIDs survive past short idle timeout.
    const stateful = new AnalyticsWorkerClient(collectorPath, contentPath, { idleTimeoutMs: 100, statefulIdleTimeoutMs: 550 });
    try {
      const ov = await stateful.overview({ period: 'today' });
      assert.ok(ov.id);
      await new Promise(r => setTimeout(r, 220));
      assert.equal(stateful.alive, true, 'stateful worker must stay alive past stateless idleTimeoutMs');
      const subs = await stateful.submissions(ov.id, 0, 10);
      assert.equal(subs.report, ov.id);
      await waitUntil(() => !stateful.alive, 2500);
    } finally {
      await stateful.close();
    }

    // 3. Routes transparently respawn a fresh worker after idle auto-close.
    const api = Fastify({ logger: false });
    registerAnalyticsRoutes(
      api,
      {
        db: collector,
        repos: createRepositories(collector),
        token: 'idle-respawn-token-'.repeat(3),
        allowedOrigins: [],
        workspace: { store: f.store, service: f.service },
        commands: { scan: () => '', pause: () => '', resume: () => '' },
      },
      { idleTimeoutMs: 120, statefulIdleTimeoutMs: 600 },
    );
    try {
      const res1 = await api.inject({ url: '/api/v1/analytics/lite?period=7d' });
      assert.equal(res1.statusCode, 200, res1.body);
      // Let idle timer shut down worker #1 completely.
      await new Promise(r => setTimeout(r, 320));
      // Next request respawns worker #2 seamlessly.
      const res2 = await api.inject({ url: '/api/v1/analytics/lite?period=7d' });
      assert.equal(res2.statusCode, 200, res2.body);
      assert.equal(res2.json().availability.content, true);
      assert.equal(res2.json().range.period, '7d');
      const csvRes = await api.inject({ url: '/api/v1/analytics/lite/export.csv?period=7d' });
      assert.equal(csvRes.statusCode, 200);
      assert.ok(csvRes.body.startsWith('\uFEFF'));

      // Concurrent requests across idle-timeout boundaries never return 503.
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 110 + (i % 25)));
        const [a, b] = await Promise.all([
          api.inject({ url: '/api/v1/analytics/lite?period=7d' }),
          api.inject({ url: '/api/v1/analytics/lite?period=today' }),
        ]);
        assert.equal(a.statusCode, 200, a.body);
        assert.equal(b.statusCode, 200, b.body);
      }
    } finally {
      await api.close();
    }

    // 4. Closing worker mid-stream without an attached error listener must not crash Node with an unhandled error.
    const streamWorker = new AnalyticsWorkerClient(collectorPath, contentPath, { idleTimeoutMs: 5000, statefulIdleTimeoutMs: 5000 });
    let uncaught: unknown = null;
    const onUncaught = (err: unknown) => { uncaught = err; };
    process.on('uncaughtException', onUncaught);
    try {
      const prep = await streamWorker.prepare('overview', { period: 'today' });
      const opened = await streamWorker.exportStream(prep.id);
      await streamWorker.close();
      await new Promise(r => setTimeout(r, 60));
      assert.equal(opened.destroyed, true);
      assert.equal(uncaught, null, 'closing worker with an opened stream must not emit uncaught error');
    } finally {
      process.off('uncaughtException', onUncaught);
      await streamWorker.close();
    }
  } finally {
    f.close();
    collector.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
