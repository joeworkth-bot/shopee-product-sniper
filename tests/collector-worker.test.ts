import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cumulativeStoreEnd, runRuntimeCollector, RuntimeSetupError, runtimeStartSchema } from '../src/runtime/collector-worker.js';
import type { ExtensionTransport } from '../src/extension-transport.js';
import { configSchema } from '../src/contracts.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { ensureCurrentRound } from '../src/runtime/jobs.js';
import { reconcileInterruptedJobs } from '../src/runtime/jobs.js';
import { deliverAndAck, runWorkerAttempt, WorkerProcessFault } from '../src/runtime/host.js';

const end = { type: 'store-end' as const, storeKey: 'pose', at: '2026-09-25T00:00:00.000Z',
  status: 'complete' as const, reason: 'limit-reached' as const, count: 2, pages: 1, detail: '', screenshot: null };

test('restart complete uses cumulative logical count only with prior coverage', () => {
  assert.equal(cumulativeStoreEnd(end, new Set(['1']), new Set(['1', '2'])).count, 2);
  const missing = cumulativeStoreEnd(end, new Set(['1']), new Set(['2']));
  assert.equal(missing.status, 'partial');
  assert.equal(missing.reason, 'dom-changed');
  assert.equal(missing.runComplete, false);
});

test('runtime worker rejects unbound or malformed start contracts', () => {
  assert.equal(runtimeStartSchema.safeParse({ type: 'start', schemaVersion: 1 }).success, false);
  assert.equal(runtimeStartSchema.safeParse({ type: 'event' }).success, false);
});

test('Windows worker child sends fenced events and receives ACK after durable job completion', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v2-p03-worker-'));
  const workerPath = path.join(dir, 'worker-fixture.mjs');
  writeFileSync(workerPath, `let command; let sequence = 0; let step = 0;
    const events = [
      { type: 'handshake', at: new Date().toISOString(), handshake: { extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', buildHash: 'b'.repeat(64), candidateId: 'candidate', receivedAt: new Date().toISOString() } },
      { type: 'store-start', storeKey: 'pose', at: new Date().toISOString() },
      { type: 'diagnostic', storeKey: 'pose', at: new Date().toISOString(), pageIndex: 0, diagnostics: {
        version: 1, requestId: 'f9b33488-7d83-4c42-87b4-760d53413cb3', storeKey: 'pose', pageIndex: 0,
        status: 'returned', dropped: 0, storageWriteFailed: false, entries: [{ sequence: 1,
          at: new Date().toISOString(), elapsedMs: 0, action: 'observe', phase: 'state',
          route: 'https://shopee.co.th/pose', pageIndex: 0, latestRequested: true, tabIndex: 0,
          shopTab: 'all-products', sortConfirmed: true, cardCount: 0 }] } },
      { type: 'store-end', storeKey: 'pose', at: new Date().toISOString(), status: 'complete', reason: 'end-of-results', count: 0, pages: 0, detail: '', screenshot: null,runComplete:true },
      { type: 'round-end', at: new Date().toISOString(), paused: false }
    ];
    function send() { const event = events[step]; if (!event) process.exit(0);
      process.send({ schemaVersion: 1, type: 'event', roundId: command.roundId, jobId: command.jobId,
        attemptId: command.attemptId, generation: command.generation, token: command.token, sequence: ++sequence, event }); }
    process.on('message', message => { if (message.type === 'start') { command = message; send(); }
      else if (message.type === 'ack' && message.sequence === sequence) { step++; send(); } });`);
  const db = openDatabase(path.join(dir, 'runtime.sqlite'));
  try {
    const repos = createRepositories(db);
    const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [
      { key: 'pose', name: 'POSE', url: 'https://shopee.co.th/pose', shopId: '123', limit: 50 } ] });
    repos.stores.create({ key: 'pose', name: 'POSE', url: config.stores[0]!.url, shopId: '123', limit: 50, traits: [] });
    const identity = { configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash: 'b'.repeat(64),
      policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
    const round = ensureCurrentRound(db, repos, { id: '2026-09-25-00', at: Date.now() }, ['pose'], identity);
    const jobId = `${round.roundId}:pose`;
    const outcome = await runWorkerAttempt(db, repos, { stateDir: dir, databasePath: path.join(dir, 'runtime.sqlite'), config,
      identity, extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', secretHex: 'a'.repeat(64),
      profileOwnerDir: dir, legacyDataDir: dir, workerPath }, round.roundId, jobId);
    assert.equal(outcome, 'complete');
    assert.equal(repos.rounds.get(round.roundId)?.status, 'complete');
    assert.equal(repos.runtime.get(jobId)?.lastSequence, 5);
    assert.equal(repos.attempts.listForJob(jobId)[0]?.status, 'complete');
    const logDir = path.join(dir, 'diagnostics', 'logs');
    assert.ok(existsSync(logDir), 'accepted diagnostics must survive worker exit');
    const logs = readdirSync(logDir).map(file => JSON.parse(readFileSync(path.join(logDir, file), 'utf8')));
    assert.equal(logs.length, 2);
    assert.equal(logs.find(log => log.event.type === 'diagnostic').event.diagnostics.entries[0].sortConfirmed, true);
    assert.equal(logs.find(log => log.event.type === 'store-end').event.reason, 'end-of-results');
    assert.ok(logs.every(log => log.roundId === round.roundId && log.jobId === jobId && !('token' in log)));
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('pre-handshake extension failure is setup pause rather than a worker retry', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v2-p03-setup-'));
  const workerPath = path.join(dir, 'setup-fixture.mjs');
  writeFileSync(workerPath, `process.on('message', () => process.exit(3));`);
  const db = openDatabase(path.join(dir, 'runtime.sqlite'));
  try {
    const repos = createRepositories(db);
    const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [
      { key: 'pose', name: 'POSE', url: 'https://shopee.co.th/pose', shopId: '123', limit: 50 } ] });
    repos.stores.create({ key: 'pose', name: 'POSE', url: config.stores[0]!.url, shopId: '123', limit: 50, traits: [] });
    const identity = { configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash: 'b'.repeat(64),
      policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
    const round = ensureCurrentRound(db, repos, { id: '2026-09-25-00', at: Date.now() }, ['pose'], identity);
    const jobId = `${round.roundId}:pose`;
    const outcome = await runWorkerAttempt(db, repos, { stateDir: dir, databasePath: path.join(dir, 'runtime.sqlite'), config,
      identity, extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', secretHex: 'a'.repeat(64),
      profileOwnerDir: dir, legacyDataDir: dir, workerPath }, round.roundId, jobId);
    assert.equal(outcome, 'paused');
    assert.equal(repos.rounds.get(round.roundId)?.status, 'paused');
    assert.equal(repos.jobs.get(jobId)?.failureReason, 'setup-required');
    assert.equal(repos.attempts.listForJob(jobId).length, 1);
    assert.equal(repos.attempts.listForJob(jobId)[0]?.status, 'paused');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('collector classifies extension handshake failure before any event', async () => {
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [
    { key: 'pose', name: 'POSE', url: 'https://shopee.co.th/pose', shopId: '123', limit: 50 } ] });
  const command = runtimeStartSchema.parse({ type: 'start', schemaVersion: 1, roundId: 'round', jobId: 'job',
    attemptId: '14ae840b-5eef-4bfc-b673-04797663af35', generation: 1,
    token: 'e215d05e-90d1-4969-8dd2-10df346d91bc', config, store: config.stores[0],
    extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', secretHex: 'a'.repeat(64),
    expectedBuildHash: 'b'.repeat(64), candidateId: 'candidate', knownItemIds: [] });
  let emitted = 0;
  await assert.rejects(runRuntimeCollector(command, async () => { emitted++; }, () => ({
    start: async () => {}, waitForHandshake: async () => { throw new Error('timeout'); }, close: async () => {},
  }) as unknown as ExtensionTransport), RuntimeSetupError);
  assert.equal(emitted, 0);
});

test('profile readiness precedes scan events and only acknowledged complete scans close their controlled tab',async()=>{
 const config=configSchema.parse({schemaVersion:1,scheduleHours:[0],minNavigationGapMs:5000,stores:[{key:'pose',name:'POSE',url:'https://shopee.co.th/pose',shopId:'123',limit:50}]});
 const command=runtimeStartSchema.parse({type:'start',schemaVersion:1,roundId:'round',jobId:'job',attemptId:'14ae840b-5eef-4bfc-b673-04797663af35',generation:1,token:'e215d05e-90d1-4969-8dd2-10df346d91bc',config,store:config.stores[0],extensionId:'a'.repeat(32),secretHex:'a'.repeat(64),expectedBuildHash:'b'.repeat(64),candidateId:'candidate',knownItemIds:[]});
 for(const outcome of ['complete','paused','failed'] as const){
  const calls:string[]=[],at=new Date().toISOString();
  const transport={start:async()=>{calls.push('start');},close:async()=>{calls.push('transport-close');},requestControlledTabClose:async()=>{calls.push('tab-close');},request:async()=>{calls.push('capture');return {version:1,capturedAt:at,renderComplete:true,snapshot:{url:config.stores[0]!.url,access:outcome==='paused'?'captcha-required':null,empty:outcome==='complete',endEvidence:outcome==='complete',sortConfirmed:true,shopTab:'all-products',cards:[]}};}} as unknown as ExtensionTransport;
  assert.equal(await runRuntimeCollector(command,async event=>{calls.push(event.type);},()=>transport,async()=>{calls.push('profile-ready');return {extensionId:command.extensionId,buildHash:command.expectedBuildHash,candidateId:command.candidateId,receivedAt:at};}),outcome);
  assert.ok(calls.indexOf('profile-ready')<calls.indexOf('handshake'));
  assert.ok(calls.indexOf('profile-ready')<calls.indexOf('capture'));
  assert.equal(calls.includes('tab-close'),outcome==='complete');
  if(outcome==='complete')assert.ok(calls.indexOf('round-end')<calls.indexOf('tab-close'),'committed event ACKs must precede terminal cleanup');
  assert.equal(calls.at(-1),'transport-close');
 }
});

test('two real worker generations replay one logical observation after crash', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v2-p03-replay-'));
  const workerPath = path.join(dir, 'replay-fixture.mjs');
  writeFileSync(workerPath, `let command, sequence = 0, step = 0;
    const at = '2026-09-25T01:00:00.000Z';
    const observation = { shopId: '123', itemId: '456', title: 'shoe', imageUrl: null,
      productUrl: 'https://shopee.co.th/product/123/456', observedAt: at, postedAt: null,
      price: 100, rating: null, sales: { value: null, raw: null, precision: 'unknown', metric: 'unknown', source: 'none' },
      extraComm: true, identityEvidence: 'configured-shop', evidence: { adapterVersion: 'shopee-v2-poc-1',
        pageIndex: 0, cardText: 'shoe', badge: 'ExtraCOMM', source: 'dom', rawCtime: null,
        historicalSold: null, periodSold: null } };
    function events() { const common = [
      { type: 'handshake', at, handshake: { extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        buildHash: 'b'.repeat(64), candidateId: 'candidate', receivedAt: at } },
      { type: 'page', storeKey: 'pose', at, pageIndex: 0, cardCount: 1, fingerprint: 'page',
        sortConfirmed: true, observations: [observation], roundedCards: 0, screenshot: null } ];
      return command.generation === 1 ? common : [...common,
        { type: 'store-end', storeKey: 'pose', at, status: 'complete', reason: 'limit-reached',
          count: 1, pages: 1, detail: '', screenshot: null,runComplete:true },
        { type: 'round-end', at, paused: false } ]; }
    function send() { const event = events()[step]; if (!event) process.exit(command.generation === 1 ? 1 : 0);
      process.send({ schemaVersion: 1, type: 'event', roundId: command.roundId, jobId: command.jobId,
        attemptId: command.attemptId, generation: command.generation, token: command.token, sequence: ++sequence, event }); }
    process.on('message', message => { if (message.type === 'start') { command = message; send(); }
      else if (message.type === 'ack' && message.sequence === sequence) { step++; send(); } });`);
  const db = openDatabase(path.join(dir, 'runtime.sqlite'));
  try {
    const repos = createRepositories(db);
    const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [
      { key: 'pose', name: 'POSE', url: 'https://shopee.co.th/pose', shopId: '123', limit: 50 } ] });
    repos.stores.create({ key: 'pose', name: 'POSE', url: config.stores[0]!.url, shopId: '123', limit: 50, traits: [] });
    const identity = { configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash: 'b'.repeat(64),
      policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
    const round = ensureCurrentRound(db, repos, { id: '2026-09-25-00', at: Date.now() }, ['pose'], identity);
    const jobId = `${round.roundId}:pose`;
    const options = { stateDir: dir, databasePath: path.join(dir, 'runtime.sqlite'), config, identity,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', secretHex: 'a'.repeat(64),
      profileOwnerDir: dir, legacyDataDir: dir, workerPath };
    assert.equal(await runWorkerAttempt(db, repos, options, round.roundId, jobId), 'partial');
    assert.equal(repos.jobs.get(jobId)?.failureReason,'worker-exit');
    reconcileInterruptedJobs(db, repos, round.roundId);
    assert.equal(repos.observations.listForRound(round.roundId).length, 1);
    assert.equal(await runWorkerAttempt(db, repos, options, round.roundId, jobId), 'complete');
    assert.equal(repos.observations.listForRound(round.roundId).length, 1);
    assert.equal(repos.runtime.get(jobId)?.generation, 2);
    assert.equal(repos.jobs.get(jobId)?.status, 'complete');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('runWorkerAttempt ignores duplicate diagnostic writes and closed IPC channel during ACK replay', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shopee-v2-worker-ipc-close-'));
  const workerPath = path.join(dir, 'fake-worker-ipc-close.mjs');
  writeFileSync(workerPath, `
    const at = '2026-09-25T17:00:05.000Z';
    process.on('message', message => {
      if (message.type !== 'start') return;
      const env = (sequence, event) => ({ schemaVersion: 1, type: 'event', roundId: message.roundId, jobId: message.jobId,
        attemptId: message.attemptId, generation: message.generation, token: message.token, sequence, event });
      const handshake = env(1, { type: 'handshake', at, handshake: { extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        buildHash: 'b'.repeat(64), candidateId: 'candidate', receivedAt: at } });
      const end = env(2, { type: 'store-end', storeKey: 'pose', at, status: 'partial', reason: 'time-budget',
        count: 0, pages: 0, detail: 'stall', screenshot: null, runComplete: false });
      process.send(handshake);
      process.send(end);
      process.send(end);
      process.disconnect();
      process.exit(1);
    });`);
  const db = openDatabase(path.join(dir, 'runtime.sqlite'));
  try {
    const repos = createRepositories(db);
    const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [
      { key: 'pose', name: 'POSE', url: 'https://shopee.co.th/pose', shopId: '123', limit: 50 } ] });
    repos.stores.create({ key: 'pose', name: 'POSE', url: config.stores[0]!.url, shopId: '123', limit: 50, traits: [] });
    const identity = { configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash: 'b'.repeat(64),
      policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
    const round = ensureCurrentRound(db, repos, { id: '2026-09-25-00', at: Date.now() }, ['pose'], identity);
    const jobId = `${round.roundId}:pose`;
    const options = { stateDir: dir, databasePath: path.join(dir, 'runtime.sqlite'), config, identity,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', secretHex: 'a'.repeat(64),
      profileOwnerDir: dir, legacyDataDir: dir, workerPath };
    assert.equal(await runWorkerAttempt(db, repos, options, round.roundId, jobId), 'partial');
    assert.equal(repos.jobs.get(jobId)?.status, 'partial');
    assert.equal(readdirSync(path.join(dir, 'diagnostics', 'logs')).filter(name => name.startsWith('collector-')).length, 1);
    const seenDuplicates: boolean[] = [];
    const fakeReceiver = { accept: (raw: unknown) => ({ ack: { schemaVersion: 1 as const, type: 'ack' as const, jobId, attemptId: 'a', generation: 1, sequence: 1 }, duplicate: Boolean(raw) }) };
    deliverAndAck(fakeReceiver as never, false, () => {}, dup => seenDuplicates.push(dup));
    deliverAndAck(fakeReceiver as never, true, () => {}, dup => seenDuplicates.push(dup));
    assert.deepEqual(seenDuplicates, [false, true]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

