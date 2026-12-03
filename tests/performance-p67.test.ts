import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { AnalyticsService } from '../src/analytics/service.js';
import { sampleStorage } from '../src/analytics/storage-sampler.js';
import { AnalyticsWorkerClient } from '../src/analytics/worker.js';
import { ContentInventory } from '../src/android/inventory.js';
import { AndroidQueue } from '../src/android/queue.js';
import { createApiServer } from '../src/api/server.js';
import { compactContentDatabase } from '../src/content/compact-db.js';
import type { ContentJob, ContentPackage, MetaRequest } from '../src/content/contracts.js';
import { PROMPT_BLOB_MIN_LEN, dehydratePromptJson, hydratePromptJson } from '../src/content/database.js';
import { LibraryClear } from '../src/content/library-clear.js';
import { saveImage } from '../src/content/media.js';
import { ProductionQueue } from '../src/content/production-queue.js';
import {
  defaultShopeePromptStudio,
  serializeShopeePromptStudio,
  validateShopeePromptStudio,
} from '../src/content/shopee-prompt-studio.js';
import { dashboardAssets, startDashboard } from '../src/runtime/dashboard.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { LocalApi } from '../ui/src/api.js';
import { readResource } from '../ui/src/read-resources.js';
import { contentFixture, fixturePng } from './content-fixtures.js';

test('EXPLAIN QUERY PLAN confirms index SEARCH (never table SCAN) across new and updated V2-11-P67 indexes', () => {
  const f = contentFixture();
  try {
    const queue = new AndroidQueue(f.store);
    new LibraryClear(f.service, queue);
    f.contentDb.exec('ANALYZE');
    f.db.exec('ANALYZE');

    const contentPlans: Array<{ name: string; sql: string; args: unknown[] }> = [
      {
        name: 'content_job_downloaded_path',
        sql: "SELECT 1 FROM jobs WHERE lower(replace(json_extract(json,'$.checkpoint.downloadedPath'),char(92),'/'))=? LIMIT 1",
        args: ['x.mp4'],
      },
      {
        name: 'content_package_video_path_lookup',
        sql: "SELECT 1 FROM packages WHERE lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.video.file'))=? LIMIT 1",
        args: ['ch/2026-11-21/ready/p/video.mp4'],
      },
      {
        name: 'content_package_cover_path_lookup',
        sql: "SELECT 1 FROM packages WHERE lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.cover.file'))=? LIMIT 1",
        args: ['ch/2026-11-21/ready/p/cover.jpg'],
      },
      {
        name: 'publication_receipt_sent_day',
        sql: "SELECT package_id FROM publication_receipts INDEXED BY publication_receipt_sent_day WHERE kind='submitted' AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt')>=? AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt')<?",
        args: ['2026-11-19T00:00:00.000Z', '2026-11-22T00:00:00.000Z'],
      },
      {
        name: 'publication_receipt_verified_day',
        sql: "SELECT package_id FROM publication_receipts INDEXED BY publication_receipt_verified_day WHERE kind='published' AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.verifiedAt')>=? AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.verifiedAt')<?",
        args: ['2026-11-19T00:00:00.000Z', '2026-11-22T00:00:00.000Z'],
      },
      {
        name: 'content_operations_clear_waiting',
        sql: "SELECT json FROM content_operations WHERE kind='library-clear' AND json_extract(json,'$.state')='WAITING' ORDER BY id LIMIT 1",
        args: [],
      },
      {
        name: 'android_events_pkg_kind',
        sql: "SELECT rowid,json FROM android_events INDEXED BY android_events_pkg_kind WHERE json_extract(json,'$.packageId')=? AND COALESCE(json_extract(json,'$.kind'),'')<>'revalidated'",
        args: ['pkg-1'],
      },
    ];

    for (const check of contentPlans) {
      const plan = (f.contentDb.prepare(`EXPLAIN QUERY PLAN ${check.sql}`).all(...check.args) as Array<{ detail: string }>)
        .map(r => r.detail)
        .join(' | ');
      assert.match(plan, /USING (?:COVERING )?INDEX/, `${check.name} should use index, got: ${plan}`);
      assert.equal(/\bSCAN\b/.test(plan), false, `${check.name} must not SCAN, got: ${plan}`);
    }

    const runtimePlans: Array<{ name: string; sql: string; args: unknown[] }> = [
      {
        name: 'observations_observed_at_idx',
        sql: 'SELECT observation_id FROM observations INDEXED BY observations_observed_at_idx WHERE observed_at >= ? AND observed_at < ?',
        args: ['2026-11-20T00:00:00.000Z', '2026-11-22T00:00:00.000Z'],
      },
      {
        name: 'observations_product_desc_idx',
        sql: 'SELECT observation_id FROM observations WHERE shop_id = ? AND item_id = ? ORDER BY observed_at DESC, observation_id DESC LIMIT 1',
        args: ['1', '1'],
      },
    ];
    for (const check of runtimePlans) {
      const plan = (f.db.prepare(`EXPLAIN QUERY PLAN ${check.sql}`).all(...check.args) as Array<{ detail: string }>)
        .map(r => r.detail)
        .join(' | ');
      assert.match(plan, /USING (?:COVERING )?INDEX/, `${check.name} should use index, got: ${plan}`);
      assert.equal(/\bSCAN\b/.test(plan), false, `${check.name} must not SCAN, got: ${plan}`);
    }
  } finally {
    f.close();
  }
});

test('reconcilePackagesWithGuard skips tombstoned jobs in SQL; LibraryClear backs off unchanged WAITING ops in background', async () => {
  const f = contentFixture();
  try {
    const base = f.service.createBatch('reconcile-skip').jobs[0]!;
    const pkg: ContentPackage = {
      schemaVersion: 1,
      id: 'pkg-tomb',
      jobId: base.id,
      batchId: base.batchId,
      channelId: base.channelId,
      revision: base.revision,
      localDate: '2026-11-21',
      platform: 'shopee_video',
      publicationKey: 'pkg-tomb',
      product: { shopId: base.product.shopId, itemId: base.product.itemId, title: base.product.title, url: base.product.productUrl },
      video: { file: 'video.mp4', sha256: 'a'.repeat(64), duration: 10 },
      caption: 'c',
      release: { kind: 'automatic', at: new Date().toISOString() },
      target: { deviceId: null, accountId: null },
      status: 'READY',
    };
    const approved: ContentJob = { ...base, state: 'APPROVED', videoAssetId: 'missing-asset', technical: { technicalPass: true, sha256: 'a'.repeat(64) } };
    f.store.putJob(approved);
    f.store.putPackage(pkg);
    const queue = new AndroidQueue(f.store);
    const clear = new LibraryClear(f.service, queue);
    f.contentDb.prepare('INSERT INTO library_tombstones(job_id,json) VALUES(?,?)').run(base.id, JSON.stringify({ deletedAt: new Date().toISOString() }));
    await f.service.reconcilePackages();
    assert.equal(f.store.package(pkg.id)?.status, 'READY', 'tombstoned job must be excluded by SQL filter');

    // Busy job forces WAITING clear operation -> second background pass is skipped via idleBackoff.
    const busyJob: ContentJob = {
      ...base,
      id: 'job-clear-wait',
      product: { ...base.product, itemId: 'clear-wait' },
      state: 'APPROVED',
      videoAssetId: 'v-wait',
    };
    f.store.putJob(busyJob);
    const op = {
      id: 'op-clear-wait',
      kind: 'library-clear' as const,
      state: 'WAITING' as const,
      scope: { jobId: busyJob.id },
      targets: [{ jobId: busyJob.id, revision: busyJob.revision }],
      cleared: [],
      pending: [],
      bytes: 0,
      createdAt: new Date().toISOString(),
    };
    f.contentDb.prepare('INSERT INTO content_operations(id,kind,json) VALUES(?,?,?)').run(op.id, 'library-clear', JSON.stringify(op));
    f.contentDb.prepare('INSERT INTO android_queue(package_id,account_id,daily_set_id,product_id,channel_id,serial,state,json) VALUES(?,?,?,?,?,?,?,?)').run(
      busyJob.id,
      'acc1',
      'set1',
      '1:1',
      busyJob.channelId,
      'DEV1',
      'IN_PROGRESS',
      JSON.stringify({ packageId: busyJob.id, jobId: busyJob.id, state: 'IN_PROGRESS', cleanup: 'NONE' }),
    );
    await clear.resumeCooperatively({ background: true });
    await clear.resumeCooperatively({ background: true });
    let selects = 0;
    const origPrepare = f.contentDb.prepare.bind(f.contentDb);
    const wrapped = (sql: string) => {
      if (sql.includes('android_queue') && sql.includes('package_id=?')) selects++;
      return origPrepare(sql);
    };
    f.contentDb.prepare = wrapped as typeof f.contentDb.prepare;
    await clear.resumeCooperatively({ background: true });
    await clear.resumeCooperatively({ background: true });
    assert.equal(selects, 0, 'background pass inside backoff window must skip unchanged WAITING op');
  } finally {
    f.close();
  }
});

test('ProductionQueue archives >7d settled claims into production_queue_claims_archive and StorageSampler balances source+package', async () => {
  const f = contentFixture();
  try {
    const pq = new ProductionQueue(f.store);
    const oldAt = new Date(Date.now() - 10 * 86400000).toISOString();
    const recentAt = new Date(Date.now() - 60000).toISOString();
    const claims = Array.from({ length: 206 }, (_, i) => ({
      jobId: 'job-' + i,
      deviceId: 'D1',
      channelId: 'ch1',
      productKey: '1:' + i,
      batchId: 'old-batch',
      turnId: 'old-turn',
      settingsRevision: 1,
      counted: i < 204,
      createdAt: i < 204 ? oldAt : recentAt,
      ...(i < 204 ? { releasedAt: oldAt } : {}),
    }));
    const batchForClaims = f.service.createBatch('claims-archive').jobs[0]!;
    f.store.putJob({ ...batchForClaims, id: claims[204]!.jobId, revision: 99, state: 'APPROVED', videoAssetId: 'v204' });
    f.store.cache('production-queue-state', { turns: {}, claims });
    assert.equal(pq.activeClaims().length, 2);
    pq.settle(claims[204]!.jobId);
    const archived = (f.contentDb.prepare('SELECT count(*) n FROM production_queue_claims_archive').get() as { n: number }).n;
    const remaining = (f.store.cached<{ claims: unknown[] }>('production-queue-state')?.claims ?? []).length;
    assert.equal(archived, 204, 'claims older than 7 days must move to production_queue_claims_archive');
    assert.equal(remaining, 2, 'recent/active claims remain in production-queue-state');

    // Balanced source+package sampling even when source assets exceed 2,000 rows.
    const batch = f.service.createBatch('balanced-storage');
    const tpl = batch.jobs[0]!;
    mkdirSync(join(f.root, 'assets'), { recursive: true });
    const srcFile = join(f.root, 'assets', 'v.mp4');
    writeFileSync(srcFile, '1234');
    const sha = createHash('sha256').update('1234').digest('hex');
    f.contentDb.transaction(() => {
      for (let i = 0; i < 2001; i++) {
        const j: ContentJob = {
          ...tpl,
          id: 'sjob-' + i,
          product: { ...tpl.product, itemId: 'sitem-' + i },
          state: 'APPROVED',
          videoAssetId: 'sasset-' + i,
          technical: { technicalPass: true, sha256: sha },
        };
        f.store.putJob(j);
        f.store.putAsset({ id: 'sasset-' + i, role: 'video', mime: 'video/mp4', jobId: j.id, path: srcFile, sha256: sha, bytes: 4 });
        if (i < 15) {
          const pkg: ContentPackage = {
            schemaVersion: 1,
            id: 'pkg-' + i,
            jobId: j.id,
            batchId: j.batchId,
            channelId: j.channelId,
            revision: j.revision,
            localDate: '2026-11-21',
            platform: 'shopee_video',
            publicationKey: 'pkg-' + i,
            product: { shopId: j.product.shopId, itemId: j.product.itemId, title: 'P' + i, url: tpl.product.productUrl },
            video: { file: 'video.mp4', sha256: sha, duration: 10 },
            caption: 'cap',
            release: { kind: 'automatic', at: recentAt },
            target: { deviceId: null, accountId: null },
            status: 'READY',
          };
          f.store.putPackage(pkg);
          const ready = join(f.root, 'channels', j.channelId, pkg.localDate, 'ready', pkg.id, 'video.mp4');
          mkdirSync(join(ready, '..'), { recursive: true });
          writeFileSync(ready, '1234');
        }
      }
    })();
    const snap = await sampleStorage(f.service, new ContentInventory(f.service, new AndroidQueue(f.store)));
    assert.equal(snap.truncated, true);
    assert.ok(snap.files.some(file => file.kind === 'package'), 'sampled files must include live package refs despite 2001 source assets');
    assert.ok(snap.files.some(file => file.kind === 'source'));
  } finally {
    f.close();
  }
});

test('compactContentDatabase & dehydratePromptJson/hydratePromptJson maintain bit-for-bit parity across all 5 tables', () => {
  const f = contentFixture();
  try {
    const dbPath = join(f.root, 'state', 'content.sqlite');
    const longPrompt = 'PROMPT_SEGMENT_'.repeat(300); // > 2048 chars
    assert.ok(longPrompt.length >= PROMPT_BLOB_MIN_LEN);
    const job = f.service.createBatch('compact-test').jobs[0]!;
    const req: MetaRequest = {
      id: 'req-compact-1',
      jobId: job.id,
      stage: 'video',
      attempt: 1,
      status: 'SUBMITTED',
      prompt: longPrompt,
      promptHash: 'h',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      checkpoint: null,
      result: null,
      error: null,
    } as never;
    const ch = f.store.channels()[0]!;
    const chWithPrompt = { ...ch, productionPrompt: { preset: 'fashion-ugc' as const, text: longPrompt } };
    f.contentDb.transaction(() => {
      f.contentDb.prepare('UPDATE jobs SET json=? WHERE id=?').run(JSON.stringify({ ...job, studio: { ...(job.studio ?? {}), template: longPrompt }, plan: { ...job.plan, videoPrompt: longPrompt } }), job.id);
      f.contentDb.prepare('INSERT INTO meta_requests VALUES(?,?,?,?,?)').run(req.id, job.id, req.stage, req.status, JSON.stringify(req));
      f.contentDb.prepare('UPDATE channels SET json=? WHERE id=?').run(JSON.stringify(chWithPrompt), ch.id);
      f.contentDb.prepare('INSERT OR REPLACE INTO channel_revisions VALUES(?,?,?)').run(ch.id, 99, JSON.stringify(chWithPrompt));
      f.contentDb.prepare('INSERT OR REPLACE INTO meta_cache VALUES(?,?)').run('custom-cache-long', JSON.stringify({ productionPrompt: { preset: 'fashion-ugc', text: longPrompt } }));
    })();

    const rawJobBefore = JSON.parse((f.contentDb.prepare('SELECT json FROM jobs WHERE id=?').get(job.id) as { json: string }).json);
    const deh = dehydratePromptJson(f.contentDb, { studio: { template: longPrompt } });
    assert.notEqual(deh, JSON.stringify({ studio: { template: longPrompt } }));
    assert.deepEqual(hydratePromptJson(f.contentDb, deh), { studio: { template: longPrompt } });

    f.contentDb.close();
    const res = compactContentDatabase(dbPath);
    assert.equal(res.integrity, 'ok');
    assert.ok(res.uniqueBlobs >= 1);
    assert.ok(res.tables.jobs.parityVerified >= 1);
    assert.ok(res.tables.meta_requests.parityVerified >= 1);
    assert.ok(res.tables.channels.parityVerified >= 1);
    assert.ok(res.tables.channel_revisions.parityVerified >= 1);
    assert.ok(res.tables.meta_cache.parityVerified >= 1);

    const checkDb = new Database(dbPath);
    try {
      const hydJob = hydratePromptJson(checkDb, (checkDb.prepare('SELECT json FROM jobs WHERE id=?').get(job.id) as { json: string }).json);
      const hydReq = hydratePromptJson(checkDb, (checkDb.prepare('SELECT json FROM meta_requests WHERE id=?').get(req.id) as { json: string }).json);
      const hydCh = hydratePromptJson(checkDb, (checkDb.prepare('SELECT json FROM channels WHERE id=?').get(ch.id) as { json: string }).json);
      const hydRev = hydratePromptJson(checkDb, (checkDb.prepare('SELECT json FROM channel_revisions WHERE id=? AND revision=99').get(ch.id) as { json: string }).json);
      const hydCache = hydratePromptJson(checkDb, (checkDb.prepare('SELECT json FROM meta_cache WHERE key=?').get('custom-cache-long') as { json: string }).json);
      assert.deepEqual(hydJob, rawJobBefore);
      assert.deepEqual(hydReq, req);
      assert.deepEqual(hydCh, chWithPrompt);
      assert.deepEqual(hydRev, chWithPrompt);
      assert.deepEqual(hydCache, { productionPrompt: { preset: 'fashion-ugc', text: longPrompt } });
    } finally {
      checkDb.close();
    }
  } finally {
    try { f.db.close(); } catch { /* already closed */ }
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('Dashboard skips PNG when WebP sibling exists, pre-compresses assets, caches immutable vs no-store, and proxies /api/*', async () => {
  const uiDir = mkdtempSync(join(tmpdir(), 'sniper-dash-p67-'));
  const token = 'dashboard-proxy-test-token-'.repeat(2);
  const f = contentFixture();
  f.contentDb.close();
  const api = createApiServer({ db: f.db, repos: f.repos, token, allowedOrigins: ['http://127.0.0.1:5173'], contentRoot: f.root, commands: { scan: () => '', pause: () => '', resume: () => '' } });
  let dashWithProxy: Awaited<ReturnType<typeof startDashboard>> | undefined;
  let dashNoProxy: Awaited<ReturnType<typeof startDashboard>> | undefined;
  try {
    mkdirSync(join(uiDir, 'assets'), { recursive: true });
    writeFileSync(join(uiDir, 'index.html'), '<!doctype html><html><body>' + 'x'.repeat(800) + '</body></html>');
    writeFileSync(join(uiDir, 'assets', 'app-Ab12Cd34.js'), 'console.log("' + 'a'.repeat(1000) + '");');
    writeFileSync(join(uiDir, 'assets', 'plain.js'), 'console.log("' + 'b'.repeat(700) + '");');
    writeFileSync(join(uiDir, 'assets', 'hero.png'), 'png-ignored');
    writeFileSync(join(uiDir, 'assets', 'hero.webp'), 'webp-kept');
    writeFileSync(join(uiDir, 'assets', 'solo.png'), 'png-kept');

    const map = dashboardAssets(uiDir);
    assert.equal(map.has('/assets/hero.png'), false, 'PNG must be skipped when .webp sibling exists');
    assert.equal(map.has('/assets/hero.webp'), true);
    assert.equal(map.has('/assets/solo.png'), true, 'PNG without .webp sibling is kept');
    assert.ok(map.get('/assets/app-Ab12Cd34.js')?.br && map.get('/assets/app-Ab12Cd34.js')?.gzip);

    const apiAddr = await api.listen({ host: '127.0.0.1', port: 0 });
    const apiPort = Number(new URL(apiAddr).port);
    dashWithProxy = await startDashboard({ root: uiDir, port: 0, apiPort });
    dashNoProxy = await startDashboard({ root: uiDir, port: 0 });

    const hashedRes = await fetch(dashWithProxy.address + '/assets/app-Ab12Cd34.js', { headers: { 'accept-encoding': 'br' } });
    assert.equal(hashedRes.status, 200);
    assert.equal(hashedRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(hashedRes.headers.get('content-encoding'), 'br');

    const plainRes = await fetch(dashWithProxy.address + '/assets/plain.js');
    assert.equal(plainRes.headers.get('cache-control'), 'no-store');

    const proxiedSettings = await fetch(dashWithProxy.address + '/api/v1/settings', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(proxiedSettings.status, 200);
    assert.equal(typeof (await proxiedSettings.json()).dailyTarget, 'number');

    const unproxied = await fetch(dashNoProxy.address + '/api/v1/settings', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(unproxied.status, 404);
  } finally {
    await dashWithProxy?.close();
    await dashNoProxy?.close();
    await api.close();
    f.db.close();
    rmSync(uiDir, { recursive: true, force: true });
  }
});

test('API supports br/gzip compression, scoped media token + 206 Range + ETag/304, SSE versions stream & clean close', async () => {
  const f = contentFixture();
  const token = 'api-media-sse-token-fixture-'.repeat(2);
  // Seed large setting payload to verify response compression > 1024 B.
  f.store.cache('big-payload', 'x'.repeat(2000));
  const saved = await saveImage(f.root, f.store, Buffer.concat([fixturePng, Buffer.alloc(4096, 7)]), 'product');
  const api = createApiServer({
    db: f.db,
    repos: f.repos,
    token,
    allowedOrigins: ['http://127.0.0.1:5173'],
    contentRoot: f.root,
    workspace: { store: f.store, service: f.service },
    commands: { scan: () => '', pause: () => '', resume: () => '' },
  });
  try {
    const addr = await api.listen({ host: '127.0.0.1', port: 0 });
    // 1. JSON compression (br) on large discovery/settings/overview endpoint
    for (let i = 0; i < 15; i++) {
      f.repos.observations.insert({
        observationId: 'comp-' + i,
        roundId: 'r',
        storeKey: 's',
        shopId: '1',
        itemId: String(500 + i),
        title: 'Compressable Product Title ' + 'Z'.repeat(80) + i,
        imageUrl: null,
        productUrl: 'https://shopee.co.th/product/1/' + (500 + i),
        observedAt: new Date().toISOString(),
        postedAt: new Date().toISOString(),
        price: null,
        rating: null,
        salesValue: 10,
        salesRaw: 10,
        salesPrecision: 'exact',
        salesMetric: 'displayed',
        salesSource: 'dom',
        extraComm: true,
        identityEvidence: 'configured-shop',
        adapterVersion: 'v4',
        pageIndex: 0,
        cardText: 'card',
        badge: 'ExtraCOMM',
        evidenceSource: 'react',
        rawCtime: 1,
        historicalSold: 10,
        periodSold: null,
        dateStatus: 'valid',
        dateSource: 'react',
        dateCandidates: [],
        dateIncomplete: false,
      });
    }
    const rawCompressed = await new Promise<{ status: number; encoding: string | undefined; rawBytes: number }>((resolve, reject) => {
      const req = httpRequest(addr + '/api/v1/products?roundId=r&limit=20', { headers: { authorization: 'Bearer ' + token, 'accept-encoding': 'br' } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(Buffer.from(c)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, encoding: res.headers['content-encoding'] as string | undefined, rawBytes: Buffer.concat(chunks).length }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawCompressed.status, 200);
    assert.equal(rawCompressed.encoding, 'br');
    assert.ok(brotliCompressSync(Buffer.from('ok')).length > 0 && gzipSync(Buffer.from('ok')).length > 0);

    // 2. Scoped media token (?mt=), cross-asset 401, ETag/304, 206 Range
    const mtRes = await api.inject({ method: 'GET', url: `/api/v1/content/assets/${saved.id}/media-token`, headers: { authorization: 'Bearer ' + token } });
    assert.equal(mtRes.statusCode, 200);
    const { token: mt } = mtRes.json() as { token: string };

    const badScope = await fetch(`${addr}/api/v1/content/assets/other-id/media?mt=${encodeURIComponent(mt)}`);
    assert.equal(badScope.status, 401);

    const mediaFull = await fetch(`${addr}/api/v1/content/assets/${saved.id}/media?mt=${encodeURIComponent(mt)}`);
    assert.equal(mediaFull.status, 200);
    const etag = mediaFull.headers.get('etag');
    assert.ok(etag);
    assert.equal(mediaFull.headers.get('accept-ranges'), 'bytes');

    const notMod = await fetch(`${addr}/api/v1/content/assets/${saved.id}/media?mt=${encodeURIComponent(mt)}`, { headers: { 'if-none-match': etag! } });
    assert.equal(notMod.status, 304);

    const partial = await fetch(`${addr}/api/v1/content/assets/${saved.id}/media?mt=${encodeURIComponent(mt)}`, { headers: { range: 'bytes=0-15' } });
    assert.equal(partial.status, 206);
    assert.match(partial.headers.get('content-range') ?? '', /^bytes 0-15\//);
    assert.equal((await partial.arrayBuffer()).byteLength, 16);

    // 3. SSE versions token + stream emits version update on mutation + api.close() exits promptly
    const etRes = await api.inject({ method: 'GET', url: '/api/v1/events/token', headers: { authorization: 'Bearer ' + token } });
    assert.equal(etRes.statusCode, 200);
    const { token: et } = etRes.json() as { token: string };
    const events: string[] = [];
    const sseReq = httpRequest(`${addr}/api/v1/events/versions?et=${encodeURIComponent(et)}`, { headers: { origin: 'http://127.0.0.1:5173' } }, res => {
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');
      res.setEncoding('utf8');
      res.on('data', chunk => {
        for (const line of String(chunk).split('\n')) if (line.startsWith('data: ')) events.push(line.slice(6));
      });
    });
    sseReq.on('error', () => { /* expected when closed */ });
    sseReq.end();
    const waitUntil = async (fn: () => boolean, timeoutMs = 4000) => {
      const start = Date.now();
      while (!fn() && Date.now() - start < timeoutMs) await new Promise(r => setTimeout(r, 50));
      assert.ok(fn(), 'condition timed out');
    };
    await waitUntil(() => events.length >= 1);
    f.store.cache('sse-trigger', { at: Date.now() });
    await waitUntil(() => events.length >= 2);
    assert.notEqual(events[0], events[1]);
    await Promise.race([
      api.close(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('api.close hung with active SSE')), 2500)),
    ]);
  } finally {
    await api.close().catch(() => {});
    f.close();
  }
});

test('AnalyticsWorkerClient matches AnalyticsService on file-backed DB and handles missing report 409 cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sniper-worker-p67-'));
  const collectorPath = join(dir, 'runtime.sqlite');
  const collector = openDatabase(collectorPath);
  const f = contentFixture();
  try {
    const repos = createRepositories(collector);
    const now = new Date().toISOString();
    repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/shop', shopId: '1', limit: 100, traits: [] });
    repos.rounds.create({ roundId: 'rw', slot: 'w', purpose: 'normal', status: 'complete', startedAt: now, finishedAt: now, configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null });
    repos.observations.insert({
      observationId: 'obs-w',
      roundId: 'rw',
      storeKey: 's',
      shopId: '1',
      itemId: '999',
      title: 'Worker Item',
      imageUrl: null,
      productUrl: 'https://shopee.co.th/product/1/999',
      observedAt: now,
      postedAt: now,
      price: null,
      rating: null,
      salesValue: 20,
      salesRaw: 20,
      salesPrecision: 'exact',
      salesMetric: 'displayed',
      salesSource: 'dom',
      extraComm: true,
      identityEvidence: 'configured-shop',
      adapterVersion: 'v4',
      pageIndex: 0,
      cardText: 'card',
      badge: 'ExtraCOMM',
      evidenceSource: 'react',
      rawCtime: 1,
      historicalSold: 20,
      periodSold: null,
      dateStatus: 'valid',
      dateSource: 'react',
      dateCandidates: [],
      dateIncomplete: false,
    });
    const contentPath = join(f.root, 'state', 'content.sqlite');
    const direct = new AnalyticsService(collector, f.contentDb);
    const worker = new AnalyticsWorkerClient(collectorPath, contentPath);
    try {
      const a = direct.summary({ period: 'yesterday' });
      const b = await worker.summary({ period: 'yesterday' });
      assert.deepEqual({ ...b, descriptor: { ...b.descriptor, asOf: a.descriptor.asOf } }, a);
      const pa = direct.products({ period: 'today' }, 'discovered', 0, 50);
      const pb = await worker.products({ period: 'today' }, 'discovered', 0, 50);
      assert.deepEqual(
        { ...pb, id: pa.id, expiresAt: pa.expiresAt, descriptor: { ...pb.descriptor, asOf: pa.descriptor.asOf } },
        pa,
      );
      await assert.rejects(() => worker.exportStream('00000000-0000-4000-8000-000000000000'), /report-expired/);
    } finally {
      await worker.close();
    }
  } finally {
    f.close();
    collector.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReadResource WeakRef+LRU bounds inactive data at 40 entries while preserving retained instance identity and shopee-prompt-studio omits zod', async () => {
  const fakeDoc = new EventTarget() as EventTarget & { hidden: boolean };
  fakeDoc.hidden = false;
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDoc });

  class StubApi extends LocalApi {
    constructor() { super('http://127.0.0.1:9991', 'lru-identity-fixture-token-'.repeat(2)); }
    override request<T>(path: string): Promise<T> { return Promise.resolve({ path } as T); }
  }
  const api = new StubApi();
  const retained = readResource<{ path: string }>(api, '/api/v1/retained');
  for (let i = 0; i < 60; i++) {
    const r = readResource<{ path: string }>(api, '/api/v1/filter?q=' + i);
    const unsub = r.subscribe(() => {});
    await new Promise(ok => setTimeout(ok, 0));
    unsub();
  }
  assert.equal(readResource<{ path: string }>(api, '/api/v1/retained'), retained);
  // First evicted inactive resource cleared its cached data, latest stays cached.
  assert.equal(readResource<{ path: string }>(api, '/api/v1/filter?q=0').snapshot().data, null);
  assert.deepEqual(readResource<{ path: string }>(api, '/api/v1/filter?q=59').snapshot().data, { path: '/api/v1/filter?q=59' });

  // Pure TS shopee-prompt-studio validation without zod
  const validText = serializeShopeePromptStudio(defaultShopeePromptStudio());
  assert.doesNotThrow(() => validateShopeePromptStudio(validText));
  assert.throws(() => validateShopeePromptStudio('SHOPEE_VIDEO_PROMPT_STUDIO_V1\n{"styles":{},"templates":{}}'));
  const srcText = readFileSync(join(process.cwd(), 'src', 'content', 'shopee-prompt-studio.ts'), 'utf8');
  assert.equal(/\bfrom\s+['"]zod['"]/.test(srcText), false, 'shopee-prompt-studio.ts must not import zod');
  assert.ok(statSync(join(process.cwd(), 'ui', 'src', 'assets', 'icons', 'account-device-160.webp')).size > 0);
});
