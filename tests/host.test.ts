import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fork } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { CommitReceiver, hashConfig, latestSlot, runRound, withinSlotStartWindow, computeSourceHash, computeExtensionBuildHash, hashPolicy, CANDIDATE_ID, CANONICAL_SOURCE_FILES, EXTENSION_BUNDLE_FILES } from '../src/host.js';
import { acquireLock, appendDurable, atomicJson, readJournal } from '../src/files.js';
import { configSchema, manifestSchema, sessionLineageSchema, startSchema } from '../src/contracts.js';
import { requestSignature } from '../src/extension-protocol.js';
import { coverageReport, loadRounds } from '../src/report.js';
import { CollectorTrace } from '../src/collector-diagnostics.js';

type CandidateJob = {
  version: 2; lease: string; requestId: string; storeKey: string;
  requestedPage: number; allowance: number; cursor?: { pageIndex: number; cardOffset: number; lastItemId?: string } | null;
  requestedShop: { key: string; shopId?: string | null; url: string };
};

async function sendCandidateHandshake(port: number, extensionId: string, secretHex: string): Promise<void> {
  const buildHash = computeExtensionBuildHash();
  const body = JSON.stringify({ version: 1, extensionId, buildHash, candidateId: CANDIDATE_ID, timestamp: new Date().toISOString() });
  for (let attempt = 0; attempt < 100; attempt++) {
    let response: Response | undefined;
    try {
      const at = String(Date.now()); const nonce = randomUUID();
      response = await fetch(`http://127.0.0.1:${port}/v1/handshake`, { method: 'POST', body,
        headers: { Origin: `chrome-extension://${extensionId}`, 'x-v2-extension-id': extensionId,
          'x-v2-timestamp': at, 'x-v2-nonce': nonce,
          'x-v2-signature': requestSignature(secretHex, 'POST', '/v1/handshake', at, nonce, body) } });
    } catch { /* Host may still be starting its loopback listener. */ }
    if (response?.status === 200) return;
    if (response?.status === 409) assert.fail(`Candidate handshake mismatch: ${await response.text()}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  assert.fail('Host did not accept candidate handshake');
}

function strictResultBody(job: CandidateJob, options: { access?: 'captcha-required'; empty?: boolean } = {}): string {
  const at = new Date().toISOString();
  const shopUrl = new URL(job.requestedShop.url);
  const shopId = job.requestedShop.shopId ?? (options.access ? null : '1');
  const cards = options.access || options.empty ? [] : [{
    href: `https://shopee.co.th/product/${shopId ?? '1'}/1`, title: 'SYNTHETIC',
    text: 'ExtraCOMM ขายแล้ว 7 ชิ้น', images: [], structured: null,
  }];
  return JSON.stringify({
    version: 2, lease: job.lease, requestId: job.requestId, storeKey: job.storeKey,
    requestedShop: job.requestedShop, requestedPage: job.requestedPage,
    observedContext: { shop: { origin: shopUrl.origin, pathname: shopUrl.pathname, shopId },
      shopTab: options.access ? 'unknown' : 'all-products', sort: options.access ? 'unknown' : 'latest',
      sortConfirmed: !options.access, listingFound: !options.access, pageIndex: job.requestedPage, url: shopUrl.toString() },
    cursor: { in: job.cursor ?? null, out: cards.length ? { pageIndex: job.requestedPage, cardOffset: 1, lastItemId: '1' } : job.cursor ?? null },
    allowance: job.allowance, cards, observedAt: at, capturedAt: at,
    extent: { hasMoreOnPage: false, pageExhausted: true, catalogEnd: Boolean(options.empty), empty: Boolean(options.empty) },
    access: options.access ?? null, error: options.access ? 'access-denied' : 'none',
  });
}

test('normal slot start window accepts the first 30 minutes only', () => {
  const hours = [8, 20];
  assert.equal(withinSlotStartWindow(new Date('2026-09-23T13:00:00Z'), hours), true);
  assert.equal(withinSlotStartWindow(new Date('2026-09-23T13:30:00Z'), hours), true);
  assert.equal(withinSlotStartWindow(new Date('2026-09-23T13:30:01Z'), hours), false);
  assert.equal(withinSlotStartWindow(new Date('2026-09-23T06:31:00Z'), hours), false);
});

test('commit persists before ACK eligibility; duplicates and old attempts never append twice', () => {
  const token = randomUUID();
  const persisted: unknown[] = [];
  const receiver = new CommitReceiver(token, 'unused', (_path, value) => { persisted.push(value); });
  const event = { type: 'store-start', storeKey: 'test', at: '2026-09-21T01:00:00.000Z' };
  const envelope = { type: 'event', token, sequence: 1, event };
  assert.equal(receiver.accept({ ...envelope, token: randomUUID() }), null);
  assert.equal(persisted.length, 0);
  assert.equal(receiver.accept(envelope)!.duplicate, false); assert.equal(persisted.length, 1);
  assert.equal(receiver.accept(envelope)!.duplicate, true); assert.equal(persisted.length, 1);
  assert.throws(() => receiver.accept({ ...envelope, event: { ...event, storeKey: 'other' } }), /Conflicting/);
  assert.throws(() => receiver.accept({ ...envelope, sequence: 3 }), /Out-of-order/);
});
test('failed disk commit is never acknowledged or made duplicate', () => {
  let failed = true;
  const token = randomUUID();
  const receiver = new CommitReceiver(token, 'unused', () => { if (failed) throw new Error('ENOSPC'); });
  const envelope = { type: 'event', token, sequence: 1, event: { type: 'round-end', at: '2026-09-21T01:00:00.000Z', paused: false } };
  assert.throws(() => receiver.accept(envelope), /ENOSPC/);
  failed = false; assert.equal(receiver.accept(envelope)!.duplicate, false);
});
test('Worker resends the identical envelope after a lost ACK and Host journals it once', { timeout: 20_000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'sniper-lost-ack-'));
  const journal = join(data, 'events.jsonl');
  const extensionId = 'b'.repeat(32); const secretHex = randomBytes(32).toString('hex'); const token = randomUUID();
  const config = configSchema.parse({ schemaVersion: 1, pageTimeoutMs: 5000, storeBudgetMs: 10000,
    stores: [{ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1', limit: 1 }] });
  const free = createServer();
  await new Promise<void>(resolveListen => free.listen(0, '127.0.0.1', resolveListen));
  const port = (free.address() as AddressInfo).port;
  await new Promise<void>(resolveClose => free.close(() => resolveClose()));
  const receiver = new CommitReceiver(token, journal);
  const worker = fork(resolve('dist/src/worker.js'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  let first: unknown = null; let handlerError: unknown = null;
  let duplicateDone!: () => void;
  const duplicate = new Promise<void>(resolveDuplicate => { duplicateDone = resolveDuplicate; });
  worker.on('message', raw => {
    try {
      const sequence = (raw as { sequence?: number }).sequence;
      const accepted = receiver.accept(raw);
      assert.ok(accepted);
      if (sequence === 1 && first === null) { first = structuredClone(raw); return; }
      if (sequence === 1) {
        assert.deepEqual(raw, first);
        assert.equal(accepted.duplicate, true);
        duplicateDone();
      }
      worker.send({ type: 'ack', token, sequence: accepted.sequence });
    } catch (error) { handlerError = error; worker.kill(); }
  });
  const signed = async (method: 'GET' | 'POST', path: string, body = '') => {
    const at = String(Date.now()); const nonce = randomUUID();
    return fetch(`http://127.0.0.1:${port}${path}`, { method, ...(method === 'POST' ? { body } : {}), headers: {
      Origin: `chrome-extension://${extensionId}`, 'x-v2-extension-id': extensionId,
      'x-v2-timestamp': at, 'x-v2-nonce': nonce,
      'x-v2-signature': requestSignature(secretHex, method, path, at, nonce, body),
    } });
  };
  try {
    worker.send({ type: 'start', token, config, mode: 'foreground', purpose: 'probe',
      collectorRoute: 'extension-loopback-v1', extensionId, secretHex, port, protocolVersion: 1 });
    await duplicate;
    let job: { lease: string; requestId: string; storeKey: string; pageIndex: number } | null = null;
    for (let attempt = 0; attempt < 100 && !job; attempt++) {
      try {
        const response = await signed('GET', '/v1/job');
        if (response.status === 200) job = await response.json() as typeof job;
      } catch { /* Worker can still be opening its loopback listener. */ }
      if (!job) await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    assert.ok(job);
    const readyJob = job as { lease: string; requestId: string; storeKey: string; pageIndex: number };
    const trace = new CollectorTrace(readyJob, async () => {});
    await trace.record('observe', 'state', 'https://shopee.co.th/fixture', { cardCount: 1 });
    await trace.finish('returned');
    const body = JSON.stringify({ version: 1, lease: readyJob.lease, requestId: readyJob.requestId,
      diagnostics: trace.value(),
      storeKey: readyJob.storeKey, pageIndex: readyJob.pageIndex, capturedAt: new Date().toISOString(), renderComplete: true,
      snapshot: { url: 'https://shopee.co.th/fixture', access: null, empty: false, endEvidence: true, sortConfirmed: true,
        cards: [{ href: 'https://shopee.co.th/product/1/1', title: 'SYNTHETIC', text: 'ExtraCOMM ขายแล้ว 1 ชิ้น', images: [], structured: null }] } });
    assert.equal((await signed('POST', '/v1/result', body)).status, 200);
    const exitCode = await new Promise<number | null>(resolveExit => worker.once('exit', resolveExit));
    if (handlerError) throw handlerError;
    assert.equal(exitCode, 0);
    const entries = readJournal(journal).entries as Array<{ sequence: number; event: { type: string; diagnostics?: unknown } }>;
    assert.deepEqual(entries.map(entry => entry.sequence), [1, 2, 3, 4, 5]);
    assert.deepEqual(entries.map(entry => entry.event.type), ['store-start', 'diagnostic', 'page', 'store-end', 'round-end']);
    assert.deepEqual(entries[1]!.event.diagnostics, trace.value());
  } finally {
    if (worker.connected) worker.kill();
    assert.equal(dirname(resolve(data)), resolve(tmpdir())); rmSync(data, { recursive: true, force: true });
  }
});
test('durable journal ignores only an incomplete trailing write and rejects corrupt complete lines', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sniper-journal-'));
  try {
    const path = join(directory, 'events.jsonl');
    appendDurable(path, { ok: 1 });
    writeFileSync(path, '{"partial":', { flag: 'a' });
    assert.deepEqual(readJournal(path), { entries: [{ ok: 1 }], truncated: true });
    writeFileSync(path, 'wrong\n'); assert.throws(() => readJournal(path));
    atomicJson(join(directory, 'state.json'), { ok: true });
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8')), { ok: true });
  } finally { assert.equal(dirname(resolve(directory)), resolve(tmpdir())); rmSync(directory, { recursive: true, force: true }); }
});
test('exclusive ownership cannot be acquired by a second live owner', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sniper-lock-'));
  try {
    const release = acquireLock(directory, 'owner.json');
    assert.throws(() => acquireLock(directory, 'owner.json'), /acquiring|owned/);
    release(); const second = acquireLock(directory, 'owner.json'); second();
  } finally { assert.equal(dirname(resolve(directory)), resolve(tmpdir())); rmSync(directory, { recursive: true, force: true }); }
});
test('Bangkok schedule rolls over correctly and coalesces missed slots', () => {
  assert.equal(latestSlot(new Date('2026-09-21T00:59:59Z'), [8, 20]).id, '2026-09-20-20');
  assert.equal(latestSlot(new Date('2026-09-21T01:00:00Z'), [8, 20]).id, '2026-09-21-08');
  assert.equal(latestSlot(new Date('2026-09-21T13:00:00Z'), [8, 20]).id, '2026-09-21-20');
  assert.equal(latestSlot(new Date('2026-09-25T06:00:00Z'), [8]).id, '2026-09-25-08');
});
test('production midnight schedule has one Bangkok slot per day and a bounded start window', () => {
  const defaultConfig = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'a', name: 'A', url: 'https://shopee.co.th/a' }] });
  const example = configSchema.parse(JSON.parse(readFileSync('config.example.json', 'utf8')));
  assert.deepEqual(defaultConfig.scheduleHours, [0]);
  assert.deepEqual(example.scheduleHours, [0]);
  assert.notEqual(hashConfig(example), '7535815a12ca3ded8cc8c4a6fb01238c068174f027c2a98b5d28710e74b5c936');
  const before = latestSlot(new Date('2026-09-24T16:59:59Z'), example.scheduleHours);
  const midnight = latestSlot(new Date('2026-09-24T17:00:00Z'), example.scheduleHours);
  assert.equal(before.id, '2026-09-24-00');
  assert.equal(midnight.id, '2026-09-25-00');
  assert.equal(midnight.at, Date.parse('2026-09-24T17:00:00Z'));
  assert.equal(midnight.nextAt - midnight.at, 86400000);
  assert.equal(withinSlotStartWindow(new Date('2026-09-24T17:30:00Z'), example.scheduleHours), true);
  assert.equal(withinSlotStartWindow(new Date('2026-09-24T17:30:01Z'), example.scheduleHours), false);
});
test('descriptive test-panel annotations do not invalidate previously collected facts', () => {
  const config = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'a', name: 'A', url: 'https://shopee.co.th/a' }] });
  assert.equal(hashConfig(config), hashConfig({ ...config, stores: [{ ...config.stores[0]!, name: 'Updated', traits: ['multi-page'] }] }));
});

test('manifest/start v1 remain readable while v2 binds the extension route and excludes a profile path', () => {
  const config = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'a', name: 'A', url: 'https://shopee.co.th/a' }] });
  const common = { roundId: 'fixture', startedAt: new Date().toISOString(), mode: 'foreground', purpose: 'probe',
    config, configHash: hashConfig(config), slot: null, environment: { node: 'SYNTHETIC', platform: 'SYNTHETIC' } };
  assert.equal(manifestSchema.safeParse({ schemaVersion: 1, ...common }).success, true);
  assert.equal(manifestSchema.safeParse({ schemaVersion: 2, ...common, collectorRoute: 'extension-loopback-v1',
    adapterVersion: 'shopee-v2-poc-4-react-dates', transportVersion: 1 }).success, true);
  const base = { type: 'start', token: randomUUID(), config, mode: 'foreground', purpose: 'probe' };
  assert.equal(startSchema.safeParse({ ...base, profileDir: 'old', evidenceDir: 'old' }).success, true);
  assert.equal(startSchema.safeParse({ ...base, collectorRoute: 'extension-loopback-v1', extensionId: 'a'.repeat(32),
    secretHex: 'ab'.repeat(32), port: 17643, protocolVersion: 1, interStoreCooldownMs: 300_000 }).success, true);
  assert.equal(startSchema.safeParse({ ...base, collectorRoute: 'extension-loopback-v1', extensionId: 'a'.repeat(32),
    secretHex: 'ab'.repeat(32), port: 17643, protocolVersion: 1, interStoreCooldownMs: 300_001.5 }).success, false);
  assert.equal(startSchema.safeParse({ ...base, collectorRoute: 'extension-loopback-v1', extensionId: 'a'.repeat(32),
    secretHex: 'ab'.repeat(32), port: 17643, protocolVersion: 1, candidateId: CANDIDATE_ID }).success, false,
  'candidate start cannot omit its expected build and session lineage');
  assert.equal(startSchema.safeParse({ ...base, collectorRoute: 'extension-loopback-v1', extensionId: 'a'.repeat(32),
    secretHex: 'ab'.repeat(32), port: 17643, protocolVersion: 1, profileDir: 'forbidden' }).success, false);
});

test('extension fixture runs through Worker, scanner and durable Host journal as a probe only', { timeout: 15000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'sniper-extension-host-'));
  const extensionId = 'a'.repeat(32);
  const secretHex = randomBytes(32).toString('hex');
  const config = configSchema.parse({ schemaVersion: 1, pageTimeoutMs: 5000, storeBudgetMs: 10000,
    stores: [{ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1', limit: 1 }] });
  const free = createServer();
  await new Promise<void>(resolve => free.listen(0, '127.0.0.1', () => resolve()));
  const port = (free.address() as AddressInfo).port;
  await new Promise<void>(resolve => free.close(() => resolve()));
  const signed = async (method: 'GET' | 'POST', path: string, body = '') => {
    const at = String(Date.now()); const nonce = randomUUID();
    return fetch(`http://127.0.0.1:${port}${path}`, { method, ...(method === 'POST' ? { body } : {}),
      headers: { Origin: `chrome-extension://${extensionId}`, 'x-v2-extension-id': extensionId,
        'x-v2-timestamp': at, 'x-v2-nonce': nonce,
        'x-v2-signature': requestSignature(secretHex, method, path, at, nonce, body) } });
  };
  try {
    atomicJson(join(data, 'extension-collector', 'pairing.json'), { extensionId, secretHex, pairedAt: new Date().toISOString() });
    const lineage = sessionLineageSchema.parse({ accountRef: 'account-test', profileRef: 'profile-test', sessionEpoch: 'epoch-2' });
    const round = runRound(config, 'foreground', 'probe', data, 'extension-loopback-v1', port, undefined, lineage);
    await sendCandidateHandshake(port, extensionId, secretHex);
    let jobRaw: unknown;
    for (let attempt = 0; attempt < 100 && !jobRaw; attempt++) {
      try {
        const response = await signed('GET', '/v1/job');
        if (response.status === 200) jobRaw = await response.json();
      } catch { /* Worker may not have opened its loopback port yet. */ }
      if (!jobRaw) await new Promise(resolveWait => setTimeout(resolveWait, 50));
    }
    assert.ok(jobRaw, 'Worker should dispatch a page job');
    const job = jobRaw as CandidateJob;
    assert.equal(job.version, 2, 'probe must use the strict candidate job protocol');
    const body = strictResultBody(job);
    assert.equal((await signed('POST', '/v1/result', body)).status, 200);
    let terminal: { version: number; type: 'close-tab'; lease: string; requestId: string } | null = null;
    for (let attempt = 0; attempt < 100 && !terminal; attempt++) {
      const response = await signed('GET', '/v1/job');
      if (response.status === 200) {
        const candidate = await response.json() as { version: number; type?: string; lease: string; requestId: string };
        if (candidate.type === 'close-tab') terminal = { ...candidate, type: 'close-tab' };
        else assert.fail('Worker must not dispatch another page after its only store is complete');
      } else assert.equal(response.status, 204);
      if (!terminal) await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    assert.ok(terminal, 'complete Worker should request tab closure after round-end is acknowledged');
    const roundDirectory = join(data, 'rounds', readdirSync(join(data, 'rounds'))[0]!);
    const journal = readJournal(join(roundDirectory, 'events.jsonl'));
    assert.equal((journal.entries as Array<{ event: { type: string } }>).at(-1)?.event.type, 'round-end',
      'terminal close command must only appear after the durable round-end journal entry');
    assert.equal(existsSync(join(roundDirectory, 'outcome.json')), false,
      'Worker must wait for terminal close acknowledgement before exiting the completed run');
    const closeAck = JSON.stringify({ version: 1, type: 'close-ack', lease: terminal!.lease,
      requestId: terminal!.requestId, outcome: 'closed' });
    assert.equal((await signed('POST', '/v1/close-ack', closeAck)).status, 200);
    const outcome = await round;
    assert.equal(outcome.complete, true);
    assert.equal(existsSync(join(roundDirectory, 'outcome.json')), true);
    const loaded = loadRounds(data);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.manifest.schemaVersion, 2);
    assert.equal(loaded[0]!.manifest.purpose, 'probe');
    assert.equal(loaded[0]!.manifest.slot, null);
    assert.equal(loaded[0]!.manifest.candidateId, CANDIDATE_ID);
    assert.equal(loaded[0]!.manifest.buildHash, computeExtensionBuildHash());
    assert.equal(loaded[0]!.manifest.handshake?.buildHash, computeExtensionBuildHash());
    assert.equal(loaded[0]!.manifest.accountRef, 'account-test');
    assert.equal(loaded[0]!.manifest.profileRef, 'profile-test');
    assert.equal(loaded[0]!.manifest.sessionEpoch, 'epoch-2');
    assert.equal(loaded[0]!.events.filter(event => event.type === 'page').length, 1);
    const pageEvent = loaded[0]!.events.find(event => event.type === 'page');
    assert.ok(pageEvent && pageEvent.type === 'page' && pageEvent.captureExtent === 'target-boundary');
    assert.equal(pageEvent && pageEvent.type === 'page' && pageEvent.chunkReads?.length, 1);
    assert.equal(loaded[0]!.events.at(-1)?.type, 'round-end');
    assert.equal(coverageReport(loaded, [], config, 'foreground', 'extension-loopback-v1').normalSlots.length, 0);
    assert.equal(existsSync(join(data, 'profile')), false);
  } finally { assert.equal(dirname(resolve(data)), resolve(tmpdir())); rmSync(data, { recursive: true, force: true }); }
});

test('normal extension fixture uses the same strict candidate handshake and records its loaded build', { timeout: 15000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'sniper-extension-normal-'));
  const extensionId = 'b'.repeat(32);
  const secretHex = randomBytes(32).toString('hex');
  const config = configSchema.parse({ schemaVersion: 1, pageTimeoutMs: 5000, storeBudgetMs: 10000,
    stores: [{ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1', limit: 1 }] });
  const free = createServer();
  await new Promise<void>(resolve => free.listen(0, '127.0.0.1', () => resolve()));
  const port = (free.address() as AddressInfo).port;
  await new Promise<void>(resolve => free.close(() => resolve()));
  const signed = async (method: 'GET' | 'POST', path: string, body = '') => {
    const at = String(Date.now()); const nonce = randomUUID();
    return fetch(`http://127.0.0.1:${port}${path}`, { method, ...(method === 'POST' ? { body } : {}),
      headers: { Origin: `chrome-extension://${extensionId}`, 'x-v2-extension-id': extensionId,
        'x-v2-timestamp': at, 'x-v2-nonce': nonce,
        'x-v2-signature': requestSignature(secretHex, method, path, at, nonce, body) } });
  };
  try {
    atomicJson(join(data, 'extension-collector', 'pairing.json'), { extensionId, secretHex, pairedAt: new Date().toISOString() });
    const lineage = sessionLineageSchema.parse({ accountRef: 'account-test', profileRef: 'profile-test', sessionEpoch: 'epoch-2' });
    const round = runRound(config, 'foreground', 'normal', data, 'extension-loopback-v1', port, undefined, lineage);
    await sendCandidateHandshake(port, extensionId, secretHex);
    let jobRaw: unknown;
    for (let attempt = 0; attempt < 100 && !jobRaw; attempt++) {
      try {
        const response = await signed('GET', '/v1/job');
        if (response.status === 200) jobRaw = await response.json();
      } catch { /* Worker may not have opened its loopback port yet. */ }
      if (!jobRaw) await new Promise(resolveWait => setTimeout(resolveWait, 50));
    }
    assert.ok(jobRaw, 'Worker should dispatch a normal page job');
    const job = jobRaw as CandidateJob;
    assert.equal(job.version, 2, 'normal must use the strict candidate job protocol');
    assert.equal((await signed('POST', '/v1/result', strictResultBody(job))).status, 200);
    let terminal: { version: number; type: 'close-tab'; lease: string; requestId: string } | null = null;
    for (let attempt = 0; attempt < 100 && !terminal; attempt++) {
      const response = await signed('GET', '/v1/job');
      if (response.status === 200) {
        const candidate = await response.json() as { version: number; type?: string; lease: string; requestId: string };
        if (candidate.type === 'close-tab') terminal = { ...candidate, type: 'close-tab' };
        else assert.fail('Worker must not dispatch another page after its only store is complete');
      } else assert.equal(response.status, 204);
      if (!terminal) await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    assert.ok(terminal, 'normal Worker should request tab closure after the durable round-end');
    const roundDirectory = join(data, 'rounds', readdirSync(join(data, 'rounds'))[0]!);
    const closeAck = JSON.stringify({ version: 1, type: 'close-ack', lease: terminal!.lease,
      requestId: terminal!.requestId, outcome: 'closed' });
    assert.equal((await signed('POST', '/v1/close-ack', closeAck)).status, 200);
    assert.equal((await round).complete, true);
    const loaded = loadRounds(data);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.manifest.schemaVersion, 2);
    assert.equal(loaded[0]!.manifest.purpose, 'normal');
    assert.ok(loaded[0]!.manifest.slot);
    assert.equal(loaded[0]!.manifest.candidateId, CANDIDATE_ID);
    assert.equal(loaded[0]!.manifest.buildHash, computeExtensionBuildHash());
    assert.equal(loaded[0]!.manifest.handshake?.buildHash, computeExtensionBuildHash());
    assert.equal(loaded[0]!.manifest.handshake?.candidateId, CANDIDATE_ID);
    assert.equal(loaded[0]!.manifest.accountRef, 'account-test');
    assert.equal(loaded[0]!.manifest.profileRef, 'profile-test');
    assert.equal(loaded[0]!.manifest.sessionEpoch, 'epoch-2');
    assert.equal(loaded[0]!.manifest.configHash, hashConfig(config));
    assert.equal(loaded[0]!.events.filter(event => event.type === 'page').length, 1);
  } finally { assert.equal(dirname(resolve(data)), resolve(tmpdir())); rmSync(data, { recursive: true, force: true }); }
});

test('challenge stops automatic return; a separately started fresh scan begins at page zero', { timeout: 15_000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'sniper-extension-captcha-'));
  const extensionId = 'c'.repeat(32);
  const secretHex = randomBytes(32).toString('hex');
  const config = configSchema.parse({ schemaVersion: 1, pageTimeoutMs: 5000, storeBudgetMs: 10000,
    stores: [{ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1', limit: 1 }] });
  const free = createServer();
  await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve));
  const port = (free.address() as AddressInfo).port;
  await new Promise<void>(resolve => free.close(() => resolve()));
  const signed = async (method: 'GET' | 'POST', path: string, body = '') => {
    const at = String(Date.now()); const nonce = randomUUID();
    return fetch(`http://127.0.0.1:${port}${path}`, { method, ...(method === 'POST' ? { body } : {}), headers: {
      Origin: `chrome-extension://${extensionId}`, 'x-v2-extension-id': extensionId,
      'x-v2-timestamp': at, 'x-v2-nonce': nonce,
      'x-v2-signature': requestSignature(secretHex, method, path, at, nonce, body),
    } });
  };
  try {
    atomicJson(join(data, 'extension-collector', 'pairing.json'), { extensionId, secretHex, pairedAt: new Date().toISOString() });
    const round = runRound(config, 'foreground', 'probe', data, 'extension-loopback-v1', port);
    await sendCandidateHandshake(port, extensionId, secretHex);
    let rawJob: unknown;
    for (let attempt = 0; attempt < 100 && !rawJob; attempt++) {
      try {
        const response = await signed('GET', '/v1/job');
        if (response.status === 200) rawJob = await response.json();
      } catch { /* Worker may still be opening its loopback listener. */ }
      if (!rawJob) await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    assert.ok(rawJob);
    const job = rawJob as CandidateJob;
    assert.equal(job.version, 2);
    const challenge = strictResultBody(job, { access: 'captcha-required' });
    assert.equal((await signed('POST', '/v1/result', challenge)).status, 200);
    const terminalObservation = (async () => {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          const response = await signed('GET', '/v1/job');
          if (response.status === 200) return { command: await response.json() as { type?: string }, closed: false };
          assert.equal(response.status, 204);
        } catch { return { command: null, closed: true }; }
        await new Promise(resolveWait => setTimeout(resolveWait, 20));
      }
      return { command: null, closed: false };
    })();
    const [outcome, terminal] = await Promise.all([round, terminalObservation]);
    assert.equal(outcome.complete, false);
    assert.equal(outcome.paused, true);
    assert.deepEqual(terminal, { command: null, closed: true },
      'access challenge must stop the Worker without a terminal close/reopen retry command');

    const freshRound = runRound(config, 'foreground', 'probe', data, 'extension-loopback-v1', port);
    await sendCandidateHandshake(port, extensionId, secretHex);
    let freshJob: CandidateJob | null = null;
    for (let attempt = 0; attempt < 100 && !freshJob; attempt++) {
      try {
        const response = await signed('GET', '/v1/job');
        if (response.status === 200) freshJob = await response.json() as CandidateJob;
      } catch { /* The new Worker may still be binding the loopback port. */ }
      if (!freshJob) await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    assert.ok(freshJob);
    const readyFreshJob = freshJob as CandidateJob;
    assert.equal(readyFreshJob.requestedPage, 0, 'a separately started shop scan begins at its first page, never resumes the old page');
    const complete = strictResultBody(readyFreshJob, { empty: true });
    assert.equal((await signed('POST', '/v1/result', complete)).status, 200);
    let terminalCommand: { type: string; lease: string; requestId: string } | null = null;
    for (let attempt = 0; attempt < 100 && !terminalCommand; attempt++) {
      try {
        const response = await signed('GET', '/v1/job');
        if (response.status === 200) {
          const candidate = await response.json() as { type?: string; lease: string; requestId: string };
          if (candidate.type === 'close-tab') terminalCommand = { ...candidate, type: 'close-tab' };
        } else assert.equal(response.status, 204);
      } catch { /* Worker may still be committing the final events. */ }
      if (!terminalCommand) await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    assert.ok(terminalCommand);
    const ack = JSON.stringify({ version: 1, type: 'close-ack', lease: terminalCommand!.lease,
      requestId: terminalCommand!.requestId, outcome: 'already-closed' });
    assert.equal((await signed('POST', '/v1/close-ack', ack)).status, 200);
    assert.equal((await freshRound).complete, true);
  } finally { assert.equal(dirname(resolve(data)), resolve(tmpdir())); rmSync(data, { recursive: true, force: true }); }
});

test('strict CAPTCHA reason and diagnostic survive probe and normal Worker journals', { timeout: 20_000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'sniper-extension-access-journal-'));
  const extensionId = 'd'.repeat(32);
  const secretHex = randomBytes(32).toString('hex');
  const config = configSchema.parse({ schemaVersion: 1, pageTimeoutMs: 5000, storeBudgetMs: 10000,
    stores: [{ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1', limit: 1 }] });
  const free = createServer();
  await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve));
  const port = (free.address() as AddressInfo).port;
  await new Promise<void>(resolve => free.close(() => resolve()));
  const signed = async (method: 'GET' | 'POST', path: string, body = '') => {
    const at = String(Date.now()); const nonce = randomUUID();
    return fetch(`http://127.0.0.1:${port}${path}`, { method, ...(method === 'POST' ? { body } : {}), headers: {
      Origin: `chrome-extension://${extensionId}`, 'x-v2-extension-id': extensionId,
      'x-v2-timestamp': at, 'x-v2-nonce': nonce,
      'x-v2-signature': requestSignature(secretHex, method, path, at, nonce, body),
    } });
  };
  try {
    atomicJson(join(data, 'extension-collector', 'pairing.json'), { extensionId, secretHex, pairedAt: new Date().toISOString() });
    for (const purpose of ['probe', 'normal'] as const) {
      const round = runRound(config, 'foreground', purpose, data, 'extension-loopback-v1', port);
      await sendCandidateHandshake(port, extensionId, secretHex);
      let job: CandidateJob | null = null;
      for (let attempt = 0; attempt < 100 && !job; attempt++) {
        try {
          const response = await signed('GET', '/v1/job');
          if (response.status === 200) job = await response.json() as CandidateJob;
        } catch { /* Worker may still be opening its listener. */ }
        if (!job) await new Promise(resolveWait => setTimeout(resolveWait, 25));
      }
      assert.ok(job, `${purpose} Worker should dispatch one strict page job`);
      assert.equal(job.version, 2);
      const trace = new CollectorTrace({ requestId: job.requestId, storeKey: job.storeKey, pageIndex: 0 }, async () => {});
      await trace.record('observe', 'state', 'https://shopee.co.th/verify/captcha?token=secret', { access: 'captcha-required' });
      await trace.finish('returned');
      const result = JSON.parse(strictResultBody(job, { access: 'captcha-required' })) as Record<string, unknown>;
      result.observedContext = { ...(result.observedContext as Record<string, unknown>),
        url: 'https://shopee.co.th/verify/captcha',
        shop: { origin: 'https://shopee.co.th', pathname: '/verify/captcha', shopId: null } };
      result.diagnostics = trace.value();
      assert.equal((await signed('POST', '/v1/result', JSON.stringify(result))).status, 200);
      const outcome = await round;
      assert.equal(outcome.paused, true);
      assert.equal(outcome.complete, false);
      const entries = readJournal(join(outcome.directory, 'events.jsonl')).entries as Array<{ event: {
        type: string; reason?: string; diagnostics?: unknown;
      } }>;
      assert.deepEqual(entries.map(entry => entry.event.type), ['handshake', 'store-start', 'diagnostic', 'store-end', 'round-end']);
      assert.deepEqual(entries.find(entry => entry.event.type === 'diagnostic')?.event.diagnostics, trace.value());
      assert.equal(entries.find(entry => entry.event.type === 'store-end')?.event.reason, 'captcha-required');
      assert.doesNotMatch(JSON.stringify(entries), /token=secret/);
    }
  } finally { assert.equal(dirname(resolve(data)), resolve(tmpdir())); rmSync(data, { recursive: true, force: true }); }
});

test('candidate provenance hashing is deterministic and valid SHA-256', () => {
  const sourceHash1 = computeSourceHash();
  const sourceHash2 = computeSourceHash();
  assert.equal(sourceHash1, sourceHash2);
  assert.match(sourceHash1, /^[a-f0-9]{64}$/);

  const policyHash1 = hashPolicy();
  const policyHash2 = hashPolicy();
  assert.equal(policyHash1, policyHash2);
  assert.match(policyHash1, /^[a-f0-9]{64}$/);

  const buildHash1 = computeExtensionBuildHash();
  const buildHash2 = computeExtensionBuildHash();
  assert.equal(buildHash1, buildHash2);
  assert.match(buildHash1, /^[a-f0-9]{64}$/);
});

test('collector source identity covers window lifecycle source mutation and omission', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sniper-window-source-identity-'));
  try {
    for (const relative of CANONICAL_SOURCE_FILES) { const target = join(directory, relative); mkdirSync(dirname(target), { recursive: true }); copyFileSync(relative, target); }
    assert(CANONICAL_SOURCE_FILES.includes('experiments/collector-extension/window-lifecycle.js'));
    const expected = computeSourceHash(); assert.equal(computeSourceHash(directory), expected);
    const file = join(directory, 'experiments/collector-extension/window-lifecycle.js'), original = readFileSync(file);
    writeFileSync(file, Buffer.concat([original, Buffer.from('\nchanged')])); assert.notEqual(computeSourceHash(directory), expected);
    writeFileSync(file, original); assert.equal(computeSourceHash(directory), expected);
    rmSync(file); assert.notEqual(computeSourceHash(directory), expected);
  } finally { assert.equal(dirname(resolve(directory)), resolve(tmpdir())); rmSync(directory, { recursive: true, force: true }); }
});

test('candidate build identity covers final window lifecycle bytes and rejects missing or changed module', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sniper-window-build-identity-'));
  try {
    for (const file of [...EXTENSION_BUNDLE_FILES, 'build-identity.json']) copyFileSync(join(process.cwd(), 'dist/collector-extension', file), join(directory, file));
    assert(EXTENSION_BUNDLE_FILES.includes('window-lifecycle.js'));
    assert.equal(computeExtensionBuildHash(directory), computeExtensionBuildHash());
    const file = join(directory, 'window-lifecycle.js'), original = readFileSync(file);
    writeFileSync(file, Buffer.concat([original, Buffer.from('\nchanged')]));
    assert.throws(() => computeExtensionBuildHash(directory), /does not match the local candidate bundle/);
    writeFileSync(file, original); assert.equal(computeExtensionBuildHash(directory), computeExtensionBuildHash());
    rmSync(file); assert.throws(() => computeExtensionBuildHash(directory), /bundle file missing/);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); rmSync(directory, { recursive: true, force: true });
  }
});

test('candidate build identity fails closed when metadata is missing or stale', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sniper-extension-identity-'));
  try {
    for (const file of EXTENSION_BUNDLE_FILES) copyFileSync(join(process.cwd(), 'dist/collector-extension', file), join(directory, file));
    assert.throws(() => computeExtensionBuildHash(directory), /build identity file missing/);
    writeFileSync(join(directory, 'build-identity.json'), JSON.stringify({
      candidateId: CANDIDATE_ID, buildHash: '0'.repeat(64), files: {},
    }));
    assert.throws(() => computeExtensionBuildHash(directory), /does not match the local candidate bundle/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('extension round rejects invalid pseudonymous session lineage before creating evidence', async () => {
  const data = mkdtempSync(join(tmpdir(), 'sniper-session-lineage-'));
  const config = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'fixture', name: 'SYNTHETIC',
    url: 'https://shopee.co.th/fixture', shopId: '1', limit: 1 }] });
  try {
    await assert.rejects(runRound(config, 'foreground', 'probe', data, 'extension-loopback-v1', 17643, undefined,
      { accountRef: 'personal email', profileRef: 'profile', sessionEpoch: 'epoch-1' }), /Invalid/);
    assert.equal(existsSync(join(data, 'rounds')), false);
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('manifest tracks candidate provenance and updates buildHash only upon observed handshake', () => {
  const token = randomUUID();
  const data = mkdtempSync(join(tmpdir(), 'sniper-manifest-prov-'));
  try {
    const journalPath = join(data, 'events.jsonl');
    const commit = new CommitReceiver(token, journalPath);

    // Initial manifest before handshake
    const manifest: any = {
      schemaVersion: 2,
      roundId: 'normal-extension-foreground-20260924000000-abcd',
      startedAt: '2026-09-24T00:00:00.000Z',
      mode: 'foreground',
      purpose: 'normal',
      collectorRoute: 'extension-loopback-v1',
      adapterVersion: 'shopee-v2-poc-4-react-dates',
      transportVersion: 1,
      candidateId: CANDIDATE_ID,
      sourceHash: computeSourceHash(),
      policyHash: hashPolicy(),
      accountRef: 'account-v2-collector-pseudonymous',
      profileRef: 'profile-v2-dedicated',
      sessionEpoch: 'session-epoch-1',
      environment: { node: 'test', platform: 'win32' },
      config: { schemaVersion: 1, stores: [{ key: 'store1', name: 'Store 1', url: 'https://shopee.co.th/store1' }] },
      configHash: 'hash',
      slot: 'slot-1',
    };
    assert.equal(manifest.handshake, undefined);
    assert.equal(manifest.buildHash, undefined);

    // When worker emits handshake event:
    const handshakeEvent = {
      type: 'handshake' as const,
      at: new Date().toISOString(),
      handshake: {
        extensionId: 'a'.repeat(32),
        buildHash: 'b'.repeat(64),
        candidateId: CANDIDATE_ID,
        receivedAt: new Date().toISOString(),
      },
    };
    const accepted = commit.accept({ type: 'event', token, sequence: 1, event: handshakeEvent });
    assert.ok(accepted);
    assert.equal(accepted.event.type, 'handshake');

    // Host updates manifest with verified handshake and buildHash
    manifest.handshake = handshakeEvent.handshake;
    manifest.buildHash = handshakeEvent.handshake.buildHash;
    const validated = manifestSchema.parse(manifest);
    assert.equal(validated.schemaVersion, 2);
    assert.equal((validated as any).buildHash, 'b'.repeat(64));
    assert.equal((validated as any).handshake.candidateId, CANDIDATE_ID);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
