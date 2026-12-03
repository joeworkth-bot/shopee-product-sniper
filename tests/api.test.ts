import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApiServer } from '../src/api/server.js';
import { inTransaction, openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';
import { configSchema } from '../src/contracts.js';
import { prepareRuntimeRound, requestCurrentScan, runMaintenanceApi, runRuntimeHost, seedRuntimeStores, selectRuntimeSlot } from '../src/runtime/host.js';
import type { RuntimeIdentity } from '../src/runtime/jobs.js';

test('changed runtime source waits past a completed current slot but rejects an unfinished lineage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-source-restart-'));
  const databasePath = join(dir, 'runtime.sqlite');
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [{ key: 'test', name: 'Test',
    url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] }] });
  const identity: RuntimeIdentity = { configHash: 'seed', candidateId: 'candidate', sourceHash: 'source-before', buildHash: 'build',
    policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
  const db = openDatabase(databasePath);
  const repos = createRepositories(db);
  seedRuntimeStores(db, repos, config);
  const first = prepareRuntimeRound(db, repos, { id: '2026-09-26-00', at: Date.parse('2026-09-25T17:00:00Z') }, config, identity);
  const job = repos.jobs.listForRound(first.roundId)[0]!;
  repos.runtime.setJobStatus(job.jobId, 'complete', '2026-09-26T03:00:00Z');
  repos.runtime.setRoundStatus(first.roundId, 'complete', '2026-09-26T03:00:00Z');
  const before = repos.rounds.get(first.roundId);
  db.close();
  let stopping = false;
  const options = { stateDir: join(dir, 'state'), databasePath, config, identity: { ...first.identity, sourceHash: 'source-after' },
    extensionId: 'fixture', secretHex: '0'.repeat(64), profileOwnerDir: join(dir, 'profile'), legacyDataDir: join(dir, 'poc'),
    now: () => new Date('2026-09-26T05:00:00Z'), onIdle: async () => { stopping = true; } };
  try {
    await runRuntimeHost(options, () => stopping);
    const reopened = openDatabase(databasePath);
    try {
      const state = createRepositories(reopened);
      assert.deepEqual(state.rounds.get(first.roundId), before);
      assert.equal(state.jobs.listForRound(first.roundId).length, 1);
      assert.equal(state.attempts.listForJob(job.jobId).length, 0);
      assert.equal(state.rounds.latestNormal()?.roundId, first.roundId);
      state.runtime.setJobStatus(job.jobId, 'partial', '2026-09-26T04:00:00Z','dom-changed');
      state.runtime.setRoundStatus(first.roundId, 'partial', '2026-09-26T04:00:00Z');
    } finally { reopened.close(); }
    stopping = false;
    await assert.rejects(runRuntimeHost(options, () => stopping), /different lineage/);
  } finally {
    assert.ok(dir.startsWith(join(tmpdir(), 'v2-api-source-restart-')));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store CRUD and settings validate inputs against a temporary real SQLite database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-'));
  const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db);
  const token = 'b'.repeat(64);
  const api = createApiServer({ db, repos, token, allowedOrigins: [],
    commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
  const request = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
    api.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload }) });
  try {
    const created = await request('POST', '/api/v1/stores', { key: 'test', name: 'Test', url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(repos.stores.get('test')?.limit, 10);
    assert.equal((await request('POST', '/api/v1/stores', { key: 'test', name: 'Test', url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] })).statusCode, 409);
    assert.equal((await request('PATCH', '/api/v1/stores/test', { limit: 20 })).statusCode, 200);
    assert.equal(repos.stores.get('test')?.limit, 20);
    assert.equal((await request('PATCH', '/api/v1/settings', { dailyTarget: 45, scheduleHours: [0] })).statusCode, 200);
    assert.equal(repos.settings.get('api:daily-target')?.value.count, 45);
    assert.equal((await request('PATCH', '/api/v1/settings', { dailyTarget: 51 })).statusCode, 400);
    assert.equal((await request('PATCH', '/api/v1/settings', { scheduleHours: [12] })).statusCode, 400);
    assert.equal((await request('PATCH', '/api/v1/stores/test', { limit: 0 })).statusCode, 400);
    assert.equal((await request('POST', '/api/v1/stores', { key: 'missing-shop', name: 'Missing', url: 'https://shopee.co.th/missing_shop' })).statusCode, 400);
    assert.equal((await request('DELETE', '/api/v1/stores/test')).statusCode, 204);
    assert.equal(repos.stores.list().length,0);assert.ok(repos.stores.get('test'),'archive retains identity');
    assert.equal((await request('POST', '/api/v1/stores', { key: 'other', name: 'Other', url: 'https://shopee.co.th/other_shop', shopId: '456', limit: 10, traits: [] })).statusCode, 201);
    assert.equal((await request('DELETE', '/api/v1/stores/test')).statusCode, 204);
    assert.equal((await request('GET', '/api/v1/stores')).json().stores.length, 1);
  } finally { await api.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('observation and product pages retain unknown/rounded facts and use indexed product order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-pages-'));
  const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db);
  repos.stores.create({ key: 'test', name: 'Test', url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] });
  repos.rounds.create({ roundId: 'r1', slot: '2026-09-25-00', purpose: 'normal', status: 'complete', startedAt: '2026-09-25T00:00:00Z',
    finishedAt: '2026-09-25T00:01:00Z', configHash: 'c', candidateId: 'c', sourceHash: 's', buildHash: 'b', policyHash: 'p',
    accountRef: 'a', profileRef: 'p', sessionEpoch: 'e' });
  const base: ObservationRecord = { observationId: 'z-obs', roundId: 'r1', storeKey: 'test', shopId: '123', itemId: '1',
    title: 'One', imageUrl: null, productUrl: 'https://shopee.co.th/test_shop/one-i.123.1', observedAt: '2026-09-25T00:00:00Z',
    postedAt: null, price: null, rating: null, salesValue: null, salesRaw: null, salesPrecision: 'unknown', salesMetric: 'unknown',
    salesSource: 'none', extraComm: true, identityEvidence: 'configured-shop', adapterVersion: 'fixture', pageIndex: 0,
    cardText: 'One', badge: 'ExtraCOMM', evidenceSource: 'dom', rawCtime: null, historicalSold: null, periodSold: null,
    dateStatus: 'missing', dateSource: 'none', dateCandidates: [], dateIncomplete: false };
  repos.observations.insert(base);
  repos.observations.insert({ ...base, observationId: 'a-obs', itemId: '2', salesValue: 1000, salesRaw: '1k', salesPrecision: 'rounded' });
  repos.observations.insert({ ...base, observationId: 'm-obs', itemId: '3' });
  const token = 'f'.repeat(64);
  const api = createApiServer({ db, repos, token, allowedOrigins: [],
    commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
  try {
    const headers = { authorization: `Bearer ${token}` };
    const first = (await api.inject({ method: 'GET', url: '/api/v1/observations?roundId=r1&limit=2', headers })).json();
    assert.deepEqual(first.items.map((item: { itemId: string }) => item.itemId), ['1', '2']);
    assert.equal(first.items[0].salesValue, null);
    assert.equal(first.items[1].salesPrecision, 'rounded');
    const second = (await api.inject({ method: 'GET', url: `/api/v1/observations?roundId=r1&limit=2&cursor=${first.nextCursor}`, headers })).json();
    assert.deepEqual(second.items.map((item: { itemId: string }) => item.itemId), ['3']);
    assert.equal(second.nextCursor, null);
    assert.equal((await api.inject({ method: 'GET', url: '/api/v1/products?roundId=r1&limit=1', headers })).json().items[0].itemId, '1');
  } finally { await api.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('store changes affect the next logical slot while the current round keeps its config snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-snapshot-'));
  const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db);
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [{ key: 'test', name: 'Test',
    url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] }] });
  const identity: RuntimeIdentity = { configHash: 'seed', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build',
    policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
  try {
    seedRuntimeStores(db, repos, config);
    const today = { id: '2026-09-25-00', at: Date.parse('2026-09-24T17:00:00Z') };
    const first = prepareRuntimeRound(db, repos, today, config, identity);
    assert.equal(first.config.stores[0]?.limit, 10);
    repos.stores.update({ ...repos.stores.get('test')!, limit: 20 });
    const replay = prepareRuntimeRound(db, repos, today, config, identity);
    assert.equal(replay.config.stores[0]?.limit, 10);
    assert.equal(selectRuntimeSlot(repos, { id: '2026-09-26-00', at: today.at + 86400000 }).id, '2026-09-26-00');
    repos.runtime.setJobStatus(repos.jobs.listForRound(first.roundId)[0]!.jobId, 'complete', '2026-09-25T01:00:00Z');
    repos.runtime.setRoundStatus(first.roundId, 'complete', '2026-09-25T01:00:00Z');
    assert.equal(selectRuntimeSlot(repos, { id: '2026-09-26-00', at: today.at + 86400000 }).id, '2026-09-26-00');
    const tomorrow = prepareRuntimeRound(db, repos, { id: '2026-09-26-00', at: today.at + 86400000 }, config, identity);
    assert.equal(tomorrow.config.stores[0]?.limit, 20);
    seedRuntimeStores(db, repos, config);
    assert.equal(repos.stores.get('test')?.limit, 20);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('commands are delegated and paginated queries reject unbounded or invalid requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-'));
  const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db);
  const calls: string[] = [];
  const token = 'c'.repeat(64);
  const api = createApiServer({ db, repos, token, allowedOrigins: [], commands: {
    scan: () => { calls.push('scan'); return 'queued'; },
    pause: () => { calls.push('pause'); return 'paused'; },
    resume: (body: { roundId: string; sessionEpoch: string }) => { calls.push(`resume:${body.roundId}:${body.sessionEpoch}`); return 'resumed'; },
  } });
  const request = async (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
    api.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload }) });
  try {
    assert.equal((await request('GET', '/api/v1/observations?roundId=round-1&limit=101')).statusCode, 400);
    assert.equal((await request('GET', '/api/v1/observations?roundId=round-1&limit=2')).json().items.length, 0);
    assert.equal((await request('GET', '/api/v1/products?roundId=round-1&limit=2')).json().items.length, 0);
    assert.equal((await request('POST', '/api/v1/scan', {})).statusCode, 202);
    assert.equal((await request('POST', '/api/v1/pause', {})).statusCode, 202);
    assert.equal((await request('POST', '/api/v1/resume', { roundId: 'normal-2026-09-25-00', sessionEpoch: 'epoch-1', accountRef: 'account-1', profileRef: 'profile-1' })).statusCode, 202);
    assert.deepEqual(calls, ['scan', 'pause', 'resume:normal-2026-09-25-00:epoch-1']);
  } finally { await api.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the Host owns the HTTP listener and closes it with its SQLite and profile locks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-host-'));
  const databasePath = join(dir, 'runtime.sqlite');
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [{ key: 'test', name: 'Test',
    url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] }] });
  const identity: RuntimeIdentity = { configHash: 'seed', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build',
    policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
  const db = openDatabase(databasePath);
  const repos = createRepositories(db);
  seedRuntimeStores(db, repos, config);
  const slot = { id: '2026-09-25-00', at: Date.parse('2026-09-24T17:00:00Z') };
  const current = prepareRuntimeRound(db, repos, slot, config, identity);
  const job = repos.jobs.listForRound(current.roundId)[0]!;
  repos.runtime.setJobStatus(job.jobId, 'complete', '2026-09-25T01:00:00Z');
  repos.runtime.setRoundStatus(current.roundId, 'complete', '2026-09-25T01:00:00Z');
  db.close();
  let stop = false;
  let announce!: (address: string) => void;
  const listening = new Promise<string>(resolve => { announce = resolve; });
  const token = 'd'.repeat(64);
  const host = runRuntimeHost({ stateDir: join(dir, 'state'), databasePath, config, identity,
    extensionId: 'fixture', secretHex: '0'.repeat(64), profileOwnerDir: join(dir, 'profile'), legacyDataDir: join(dir, 'poc'),
    now: () => new Date('2026-09-25T05:00:00Z'), onIdle: () => new Promise(resolve => setTimeout(resolve, 10)),
    api: { token, port: 0, allowedOrigins: [] }, onApiListening: announce }, () => stop);
  try {
    const address = await listening;
    const response = await fetch(`${address}/api/v1/status`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { round: { status: string } }).round.status, 'complete');
    assert.equal((await fetch(`${address}/api/v1/scan`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status, 409);
  } finally { stop = true; await host; rmSync(dir, { recursive: true, force: true }); }
});

test('referenced store identity stays immutable while archive retains scheduled jobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-history-'));
  const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db);
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [{ key: 'test', name: 'Test',
    url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] }] });
  const identity: RuntimeIdentity = { configHash: 'seed', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build',
    policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
  seedRuntimeStores(db, repos, config);
  prepareRuntimeRound(db, repos, { id: '2026-09-25-00', at: Date.parse('2026-09-24T17:00:00Z') }, config, identity);
  const token = 'e'.repeat(64);
  const api = createApiServer({ db, repos, token, allowedOrigins: [],
    commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
  try {
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await api.inject({ method: 'PATCH', url: '/api/v1/stores/test', headers,
      payload: { url: 'https://shopee.co.th/other_shop' } })).statusCode, 409);
    assert.equal((await api.inject({ method: 'PATCH', url: '/api/v1/stores/test', headers,
      payload: { shopId: '456' } })).statusCode, 409);
    assert.equal((await api.inject({ method: 'PATCH', url: '/api/v1/stores/test', headers,
      payload: { limit: 20 } })).statusCode, 200);
    assert.equal((await api.inject({ method: 'DELETE', url: '/api/v1/stores/test', headers })).statusCode, 204);
    assert.equal(repos.stores.isActive('test'),false);assert.equal(repos.jobs.listForRound('normal-2026-09-25-00').length,1,'current round retained');
  } finally { await api.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Host rejects HTTP Resume until stopped; maintenance API checks lineage with profile unlocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-resume-'));
  const databasePath = join(dir, 'runtime.sqlite');
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [{ key: 'test', name: 'Test',
    url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] }] });
  const identity: RuntimeIdentity = { configHash: 'seed', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build',
    policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
  const db = openDatabase(databasePath);
  const repos = createRepositories(db);
  seedRuntimeStores(db, repos, config);
  const current = prepareRuntimeRound(db, repos, { id: '2026-09-25-00', at: Date.parse('2026-09-24T17:00:00Z') }, config, identity);
  const job = repos.jobs.listForRound(current.roundId)[0]!;
  repos.runtime.setJobStatus(job.jobId, 'partial', '2026-09-25T01:00:00Z', 'collector-partial');
  repos.runtime.setRoundStatus(current.roundId, 'partial', '2026-09-25T01:00:00Z');
  db.close();
  let stop = false;
  let releaseIdle!: () => void;
  const idle = new Promise<void>(resolve => { releaseIdle = resolve; });
  let announce!: (address: string) => void;
  const listening = new Promise<string>(resolve => { announce = resolve; });
  const token = 'g'.repeat(64);
  const host = runRuntimeHost({ stateDir: join(dir, 'state'), databasePath, config, identity,
    extensionId: 'fixture', secretHex: '0'.repeat(64), profileOwnerDir: join(dir, 'profile'), legacyDataDir: join(dir, 'poc'),
    now: () => new Date('2026-09-25T05:00:00Z'), onIdle: () => idle,
    api: { token, port: 0, allowedOrigins: [] }, onApiListening: announce }, () => stop);
  try {
    const address = await listening;
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    assert.equal((await fetch(`${address}/api/v1/pause`, { method: 'POST', headers, body: '{}' })).status, 202);
    const wrong = await fetch(`${address}/api/v1/resume`, { method: 'POST', headers,
      body: JSON.stringify({ roundId: current.roundId, sessionEpoch: 'wrong', accountRef: 'account', profileRef: 'profile' }) });
    assert.equal(wrong.status, 409);
    const blocked = await fetch(`${address}/api/v1/resume`, { method: 'POST', headers,
      body: JSON.stringify({ roundId: current.roundId, sessionEpoch: 'epoch', accountRef: 'account', profileRef: 'profile' }) });
    assert.equal(blocked.status, 409);
    const status = await (await fetch(`${address}/api/v1/status`, { headers })).json() as { round: Record<string, unknown> };
    assert.equal(status.round.status, 'paused');
    assert.equal('sessionEpoch' in status.round, false);
    assert.equal('accountRef' in status.round, false);
  } finally { stop = true; releaseIdle(); await host; }
  let stopMaintenance = false;
  let announceMaintenance!: (address: string) => void;
  const maintenanceListening = new Promise<string>(resolve => { announceMaintenance = resolve; });
  const maintenance = runMaintenanceApi({ stateDir: join(dir, 'state'), databasePath,
    config, identity,
    api: { token, port: 0, allowedOrigins: [] }, onApiListening: announceMaintenance,
    onIdle: () => new Promise(resolve => setTimeout(resolve, 10)) }, () => stopMaintenance);
  try {
    const address = await maintenanceListening;
    assert.equal(existsSync(join(dir, 'profile', '.collector-owner.json')), false);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const wrong = await fetch(`${address}/api/v1/resume`, { method: 'POST', headers,
      body: JSON.stringify({ roundId: current.roundId, sessionEpoch: 'wrong', accountRef: 'account', profileRef: 'profile' }) });
    assert.equal(wrong.status, 409);
    const accepted = await fetch(`${address}/api/v1/resume`, { method: 'POST', headers,
      body: JSON.stringify({ roundId: current.roundId, sessionEpoch: 'epoch', accountRef: 'account', profileRef: 'profile' }) });
    assert.equal(accepted.status, 202);
    const status = await (await fetch(`${address}/api/v1/status`, { headers })).json() as { round: Record<string, unknown> };
    assert.equal(status.round.status, 'partial');
    assert.equal('sessionEpoch' in status.round, false);
  } finally { stopMaintenance = true; await maintenance; rmSync(dir, { recursive: true, force: true }); }
});

test('store create rejects the 101st store before persisting an invalid next-round config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-store-cap-'));
  const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db);
  inTransaction(db, () => { for (let index = 0; index < 100; index++) repos.stores.create({
    key: `s${index}`, name: `S${index}`, url: `https://shopee.co.th/store${index}`, shopId: String(index + 1), limit: 50, traits: [],
  }); });
  const token = 'h'.repeat(64);
  const api = createApiServer({ db, repos, token, allowedOrigins: [], commands: {
    scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed',
  } });
  try {
    const result = await api.inject({ method: 'POST', url: '/api/v1/stores', headers: { authorization: `Bearer ${token}` },
      payload: { key: 's100', name: 'S100', url: 'https://shopee.co.th/store100', shopId: '101', limit: 50, traits: [] } });
    assert.equal(result.statusCode, 400);
    assert.equal(repos.stores.list().length, 100);
  } finally { await api.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('scan command rejects duplicate current slots and permits a new slot despite ordinary unfinished history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-scan-'));
  const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db);
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [{ key: 'test', name: 'Test',
    url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] }] });
  const identity: RuntimeIdentity = { configHash: 'seed', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build',
    policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
  const slot = { id: '2026-09-25-00', at: Date.parse('2026-09-24T17:00:00Z') };
  try {
    seedRuntimeStores(db, repos, config);
    assert.equal(requestCurrentScan(db, repos, slot, config, identity), `normal-${slot.id}`);
    assert.equal(repos.jobs.listForRound(`normal-${slot.id}`).length, 1);
    assert.throws(() => requestCurrentScan(db, repos, slot, config, identity), /conflict/i);
    assert.equal(requestCurrentScan(db, repos, { id: '2026-09-26-00', at: slot.at + 86400000 }, config, identity),'normal-2026-09-26-00');
    assert.equal(repos.jobs.listForRound(`normal-${slot.id}`).length,1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('maintenance HTTP scan stages one current-slot job while the scanner Host is stopped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-maint-scan-'));
  const databasePath = join(dir, 'runtime.sqlite');
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [{ key: 'test', name: 'Test',
    url: 'https://shopee.co.th/test_shop', shopId: '123', limit: 10, traits: [] }] });
  const identity: RuntimeIdentity = { configHash: 'seed', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build',
    policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
  const db = openDatabase(databasePath);
  seedRuntimeStores(db, createRepositories(db), config);
  db.close();
  let stop = false;
  let announce!: (address: string) => void;
  const listening = new Promise<string>(resolve => { announce = resolve; });
  const token = 'i'.repeat(64);
  const maintenance = runMaintenanceApi({ stateDir: join(dir, 'state'), databasePath, config, identity,
    now: () => new Date('2026-09-25T05:00:00Z'), api: { token, port: 0, allowedOrigins: [] }, onApiListening: announce,
    onIdle: () => new Promise(resolve => setTimeout(resolve, 10)) }, () => stop);
  try {
    const address = await listening;
    const headers = { authorization: `Bearer ${token}` };
    const first = await fetch(`${address}/api/v1/scan`, { method: 'POST', headers });
    assert.equal(first.status, 202);
    assert.equal((await first.json() as { state: string }).state, 'normal-2026-09-25-00');
    assert.equal((await fetch(`${address}/api/v1/scan`, { method: 'POST', headers })).status, 409);
    const status = await (await fetch(`${address}/api/v1/status`, { headers })).json() as { round: { status: string }; jobs: unknown[] };
    assert.equal(status.round.status, 'queued');
    assert.equal(status.jobs.length, 1);
  } finally { stop = true; await maintenance; rmSync(dir, { recursive: true, force: true }); }
});
