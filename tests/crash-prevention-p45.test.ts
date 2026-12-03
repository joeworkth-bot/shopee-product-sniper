import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentFixture } from './content-fixtures.js';
import { systemHarness } from './helpers/system-harness.js';
import { rolloverDailyProduction, rolloverBlockReason } from '../src/content/daily-rollover.js';
import { openContentDatabase } from '../src/content/database.js';
import { ContentInventory } from '../src/android/inventory.js';
import { AndroidQueue } from '../src/android/queue.js';
import { sampleHealth } from '../src/analytics/health.js';
import { sampleStorage } from '../src/analytics/storage-sampler.js';
import { ProductionRecovery } from '../src/content/production-recovery.js';
import { supervise } from '../src/runtime/supervisor.js';
import { ensureCurrentRound } from '../src/runtime/jobs.js';
import { runRuntimeHost, type HostOptions } from '../src/runtime/host.js';
import { currentSlotAfterWake } from '../src/runtime/scheduler.js';

test('Item 1: rollover pre-filters released APPROVED jobs in SQL and caches blocked state without repeating getJob', t => {
  const f = contentFixture();
  try {
    const at = new Date().toISOString();
    const batch = f.service.createBatch('p45-rollover-cache');
    batch.localDate = '2000-01-01';
    f.store.putBatch(batch);
    const [releasedA, releasedB, blockedJob] = batch.jobs;
    assert.ok(releasedA && releasedB && blockedJob);

    for (const [idx, j] of [releasedA, releasedB].entries()) {
      const assetId = `released-video-${idx}`;
      j.state = 'APPROVED';
      j.videoAssetId = assetId;
      j.technical = { technicalPass: true, sha256: 'a'.repeat(64) };
      j.studio = { version: 2, workflow: 'meta-direct-v1', sourceRoundId: 'r', template: 'fixture', templateRevision: 1, caption: { text: 'ok', characters: 2, status: 'pending', revision: 1, repairAttempted: false, error: null } };
      f.store.putJob(j);
      f.store.putAsset({ id: assetId, role: 'video', mime: 'video/mp4', jobId: j.id, path: `assets/${assetId}.mp4`, sha256: 'a'.repeat(64), bytes: 10 });
      f.store.putPackage({
        schemaVersion: 1, id: `pkg-${idx}`, jobId: j.id, batchId: batch.id, channelId: j.channelId, revision: j.revision,
        localDate: batch.localDate, platform: 'shopee_video', publicationKey: `pub-${idx}`,
        product: { shopId: j.product.shopId, itemId: j.product.itemId, title: j.product.title, url: j.product.productUrl },
        video: { file: 'video.mp4', sha256: 'a'.repeat(64), duration: 10 },
        caption: 'ok', release: { kind: 'automatic', at }, target: { deviceId: null, accountId: null }, status: 'READY',
      });
    }

    blockedJob.state = 'BLOCKED';
    blockedJob.error = 'fixture hold';
    blockedJob.studio = { version: 2, workflow: 'meta-direct-v1', sourceRoundId: 'r', template: 'fixture', templateRevision: 1, caption: { text: '', characters: 0, status: 'pending', revision: 1, repairAttempted: false, error: null } };
    f.store.putJob(blockedJob);
    const recovery = new ProductionRecovery(f.store, f.repos);
    recovery.admit(blockedJob, at);
    recovery.hold(blockedJob, 'fixture-caption-hold');

    let getJobCalls = 0;
    const origGetJob = f.service.getJob.bind(f.service);
    t.mock.method(f.service, 'getJob', (id: string) => {
      getJobCalls++;
      return origGetJob(id);
    });

    assert.equal(rolloverDailyProduction(f.service, at), false);
    assert.match(rolloverBlockReason(f.service) ?? '', /fixture-caption-hold/);
    assert.equal(getJobCalls, 1, 'released APPROVED jobs must not be hydrated via getJob');

    for (let i = 0; i < 5; i++) {
      assert.equal(rolloverDailyProduction(f.service, at), false);
    }
    assert.equal(getJobCalls, 1, 'repeat blocked ticks must hit blockedCache without re-hydrating jobs');

    // Clear the hold and move job to PREPARING -> cache must invalidate immediately.
    const chain = recovery.chain(blockedJob.id)!;
    delete chain.holdReason;
    f.store.cache('production-recovery:chain:' + chain.id, chain);
    blockedJob.state = 'PREPARING';
    blockedJob.error = null;
    f.store.putJob(blockedJob);

    assert.equal(rolloverDailyProduction(f.service, at), true);
    assert.equal(rolloverBlockReason(f.service), null);
    assert.equal(f.store.job(blockedJob.id)!.state, 'CANCELLED');
    assert.equal(f.store.job(releasedA.id)!.state, 'APPROVED');
  } finally {
    f.close();
  }
});

test('Items 2 & 3: 16 KiB default page_size, covering package projection, and safe sample retention', async t => {
  const freshRoot = mkdtempSync(join(tmpdir(), 'v2-p45-db-'));
  const freshDb = openContentDatabase(freshRoot);
  try {
    assert.equal(freshDb.pragma('page_size', { simple: true }), 16384);
    const plan = freshDb.prepare("EXPLAIN QUERY PLAN SELECT id FROM packages INDEXED BY content_package_projection WHERE json_extract(json,'$.status')='READY'").all() as Array<{ detail: string }>;
    assert.ok(plan.some(r => /COVERING INDEX content_package_projection/.test(r.detail)), JSON.stringify(plan));
  } finally {
    freshDb.close();
    rmSync(freshRoot, { recursive: true, force: true });
  }

  const f = contentFixture();
  try {
    const at = new Date().toISOString();
    const q = new AndroidQueue(f.store);
    const ch = f.store.channels()[0]!;
    q.putDevice(0, { serial: 'FASTPHONE', name: 'Fixture', systemPort: 8299, paused: false });
    f.store.putChannel({ ...ch, revision: ch.revision + 1, deviceId: 'FASTPHONE', publishingAccountId: 'acc-1' });
    q.putBinding(0, { channelId: ch.id, channelRevision: ch.revision + 1, serial: 'FASTPHONE', accountId: 'acc-1', order: 1, enabled: true, paused: false });
    q.setPolicy(1, { ...q.policy().value, enabled: true, productionEnabled: true, publishingEnabled: false });

    const inv = new ContentInventory(f.service, q);
    const status = inv.read(at);
    assert.equal(status.source.ready, true, 'fixture source must be ready');

    // Mutable sample pruning must retain recent samples and NEVER touch immutable analytics_events.
    const oldAt = '2025-01-01T00:00:00.000Z';
    const recentAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
    f.contentDb.prepare('INSERT INTO analytics_health_samples VALUES(?,?,?)').run(oldAt, oldAt, '{}');
    f.contentDb.prepare('INSERT INTO analytics_health_samples VALUES(?,?,?)').run(recentAt, recentAt, '{}');
    f.contentDb.prepare('INSERT INTO analytics_storage_samples VALUES(?,?,?)').run('2025-01-01T00', oldAt, '{}');
    f.contentDb.prepare('INSERT INTO analytics_storage_samples VALUES(?,?,?)').run(recentAt.slice(0, 13), recentAt, '{}');
    f.contentDb.prepare("INSERT INTO analytics_events(id,kind,at,recorded_at,scope,cycle_id,entity_id,json) VALUES('evt-old-p45','storage.file_removed',?,?,'storage',NULL,'entity-1','{}')").run(oldAt, oldAt);

    sampleHealth(f.contentDb, f.db, true, at);
    await sampleStorage(f.service, inv);

    const healthRows = f.contentDb.prepare('SELECT at FROM analytics_health_samples').all() as Array<{ at: string }>;
    assert.equal(healthRows.some(r => r.at === oldAt), false, 'expired health sample must be pruned');
    assert.equal(healthRows.some(r => r.at === recentAt), true, 'recent health sample must remain');

    const storageRows = f.contentDb.prepare('SELECT at FROM analytics_storage_samples').all() as Array<{ at: string }>;
    assert.equal(storageRows.some(r => r.at === oldAt), false, 'expired storage sample must be pruned');
    assert.equal(storageRows.some(r => r.at === recentAt), true, 'recent storage sample must remain');

    const eventCount = (f.contentDb.prepare("SELECT count(*) n FROM analytics_events WHERE id='evt-old-p45'").get() as { n: number }).n;
    assert.equal(eventCount, 1, 'immutable analytics_events must never be deleted');
  } finally {
    f.close();
  }
});

test('Item 4a: supervise captures sanitized and byte-bounded Host stderr without polluting runtime-events.local.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-p45-sup-'));
  try {
    const hostPath = join(dir, 'fake-host.mjs');
    writeFileSync(hostPath, `
      const filler = 'frame '.repeat(12000);
      process.stderr.write(filler + '\\n');
      process.stderr.write('Error boom Bearer super-secret-token-123 https://shopee.co.th/api?code=secretquery token=abc123def ' + 'a'.repeat(40) + '\\n');
      process.stderr.write('    at crashHere (file:///app/host.js:420:11)\\n');
      process.exit(1);
    `);
    await assert.rejects(
      supervise({
        stateDir: dir,
        hostPath,
        hostArgs: [],
        maxRestarts: 0,
        restartDelayMs: 0,
      }),
      /Host restart budget exhausted/,
    );

    const stderrLogPath = join(dir, 'host-stderr.local.log');
    assert.equal(existsSync(stderrLogPath), true);
    const logBytes = readFileSync(stderrLogPath);
    assert.ok(logBytes.byteLength <= 32_768, `host-stderr.local.log must be <= 32768 bytes, got ${logBytes.byteLength}`);
    const logText = logBytes.toString('utf8');
    assert.ok(logText.includes('crashHere'), 'stack location must be preserved');
    assert.equal(logText.includes('super-secret-token-123'), false, 'Bearer secret must be redacted');
    assert.equal(logText.includes('secretquery'), false, 'query string must be redacted');
    assert.equal(logText.includes('a'.repeat(32)), false, 'long hex secret must be redacted');

    const eventsText = readFileSync(join(dir, 'runtime-events.local.json'), 'utf8');
    assert.equal(eventsText.includes('crashHere'), false, 'runtime-events schema stays separate from stderr log');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 4b: runRuntimeHost isolates Existing scheduled round has different lineage without crashing HTTP API', async () => {
  const h = systemHarness();
  const slot = currentSlotAfterWake(new Date());
  const round = ensureCurrentRound(h.db, h.repos, slot, h.config.stores.map(s => s.key), h.identity);
  h.repos.settings.set({ key: 'runtime:round-config:' + round.roundId, value: { config: h.config } });
  h.db.close();

  let stop = false;
  let host: Promise<void> | undefined;
  let announce!: (address: string) => void;
  const listening = new Promise<string>(resolve => { announce = resolve; });
  const options: HostOptions = {
    stateDir: h.directory,
    databasePath: h.filename,
    config: h.config,
    identity: { ...h.identity, sourceHash: 'new-unacknowledged-source' },
    extensionId: 'a'.repeat(32),
    secretHex: 'a'.repeat(64),
    profileOwnerDir: join(h.directory, 'profile'),
    legacyDataDir: join(h.directory, 'poc'),
    api: { token: h.token, port: 0, allowedOrigins: [] },
    onApiListening: announce,
  };
  try {
    host = runRuntimeHost(options, () => stop);
    const address = await listening;
    await new Promise(r => setTimeout(r, 1200));
    const headers = { authorization: 'Bearer ' + h.token };
    const statusRes = await fetch(`${address}/api/v1/status`, { headers });
    assert.equal(statusRes.status, 200, 'HTTP API must remain alive on scan lineage mismatch');
    const logsRes = await fetch(`${address}/api/v1/scan/logs?roundId=${encodeURIComponent(round.roundId)}`, { headers });
    assert.equal(logsRes.status, 200);
    const logs = await logsRes.json() as { items: Array<{ code: string; detail: string }> };
    assert.ok(logs.items.some(e => e.code === 'session-paused' && e.detail === 'lineage-mismatch'), JSON.stringify(logs));
    stop = true;
    await host;
    host = undefined;
  } finally {
    stop = true;
    await host;
    h.cleanup();
  }
});
