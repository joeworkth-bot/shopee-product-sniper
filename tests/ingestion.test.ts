import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { beginRuntimeAttempt, createRuntimeReceiver } from '../src/runtime/ingestion.js';
import { deliverAndAck } from '../src/runtime/host.js';

const at = '2026-09-25T01:00:00.000Z';
const token = '14ae840b-5eef-4bfc-b673-04797663af35';

test('first runtime attempt starts its round and a later resume retains the first start', () => setup(({ db, repositories }) => {
  repositories.rounds.create({ roundId: 'queued-round', slot: null, purpose: 'probe', status: 'queued', startedAt: null,
    configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build', policyHash: 'policy',
    accountRef: 'account', profileRef: 'profile', sessionEpoch: 'session' });
  repositories.jobs.create({ jobId: 'queued-job', roundId: 'queued-round', storeKey: 'havaianas', status: 'queued', scheduledAt: null });
  const input = { jobId: 'queued-job', attemptId: 'queued-attempt', token, expectedRoundId: 'queued-round',
    expectedPurpose: 'probe' as const, expectedConfigHash: 'config', expectedSessionEpoch: 'session' };
  beginRuntimeAttempt(db, repositories, input);
  const first = repositories.rounds.get('queued-round')!;
  assert.equal(first.status, 'running');
  assert.ok(first.startedAt);
  assert.equal(first.startedAt, repositories.jobs.get('queued-job')?.startedAt);
  assert.equal(first.finishedAt, null);
  repositories.runtime.setRoundStatus('queued-round', 'partial', '2026-10-07T01:00:00.000Z');
  beginRuntimeAttempt(db, repositories, { ...input, attemptId: 'queued-attempt-2' });
  const resumed = repositories.rounds.get('queued-round')!;
  assert.equal(resumed.startedAt, first.startedAt);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.finishedAt, null);
}));

function setup(run: (context: ReturnType<typeof fixture>) => void): void {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'shopee-v2-ingestion-'));
  const db = openDatabase(path.join(directory, 'business.db'));
  try { run(fixture(db)); } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
}

function fixture(db: ReturnType<typeof openDatabase>) {
  const repositories = createRepositories(db);
  repositories.stores.create({ key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas_officialshop', shopId: '239503851', limit: 50, traits: [] });
  repositories.rounds.create({ roundId: 'round-1', purpose: 'probe', status: 'running', slot: '2026-09-25-00', startedAt: at,
    configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build', policyHash: 'policy',
    accountRef: 'account', profileRef: 'profile', sessionEpoch: 'session' });
  repositories.jobs.create({ jobId: 'job-1', roundId: 'round-1', storeKey: 'havaianas', status: 'queued', scheduledAt: at });
  const attempt = beginRuntimeAttempt(db, repositories, { jobId: 'job-1', attemptId: 'attempt-1', token, expectedRoundId: 'round-1', expectedPurpose: 'probe', expectedConfigHash: 'config', expectedSessionEpoch: 'session' });
  const envelope = (sequence: number, event: unknown) => ({ schemaVersion: 1, type: 'event', jobId: 'job-1', roundId: 'round-1', attemptId: 'attempt-1', generation: attempt.generation, token, sequence, event });
  return { db, repositories, attempt, envelope };
}

function observation(itemId = '50804896584') {
  return { shopId: '239503851', itemId, title: 'shoe', imageUrl: null, productUrl: `https://shopee.co.th/product/239503851/${itemId}`,
    observedAt: at, postedAt: null, price: 100, rating: null,
    sales: { value: null, raw: null, precision: 'unknown', metric: 'unknown', source: 'none' },
    extraComm: true, identityEvidence: 'configured-shop', evidence: { adapterVersion: 'shopee-v2-poc-1', pageIndex: 0,
      cardText: 'shoe', badge: 'ExtraCOMM', source: 'dom', rawCtime: null, historicalSold: null, periodSold: null } };
}

function page(itemId?: string) {
  return { type: 'page', storeKey: 'havaianas', at, pageIndex: 0, cardCount: 1, fingerprint: 'page-0', sortConfirmed: true,
    observations: [observation(itemId)], roundedCards: 0, screenshot: null };
}

test('commit, duplicate replay and restart preserve one logical observation and progress', () => setup(({ db, repositories, envelope }) => {
  const receiver = createRuntimeReceiver(db, repositories);
  const message = envelope(1, page());
  assert.equal(receiver.accept(message).duplicate, false);
  assert.equal(receiver.accept(message).duplicate, true);
  assert.equal(repositories.observations.listForRound('round-1').length, 1);
  assert.equal(repositories.runtime.get('job-1')?.lastSequence, 1);
  const restarted = createRuntimeReceiver(db, repositories);
  assert.equal(restarted.accept(message).duplicate, true);
  assert.equal(repositories.observations.listForRound('round-1').length, 1);
  assert.throws(() => restarted.accept(envelope(1, page('40058215466'))), /Conflicting duplicate/);
  assert.throws(() => restarted.accept(envelope(3, page())), /Out-of-order/);
}));

test('fault matrix rolls back before/mid commit, retries after commit-before-ACK, and survives after-ACK fault', () => setup(({ db, repositories, envelope }) => {
  const message = envelope(1, page());
  for (const point of ['beforeTransaction', 'midTransaction'] as const) {
    const receiver = createRuntimeReceiver(db, repositories, { fault: atPoint => { if (atPoint === point) throw new Error(`fault:${point}`); } });
    assert.throws(() => receiver.accept(message), /fault:/);
    assert.equal(repositories.observations.listForRound('round-1').length, 0);
    assert.equal(repositories.runtime.get('job-1')?.lastSequence, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM runtime_ingest_receipts').get() as { n: number }).n, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n, 0);
  }
  const acks: unknown[] = [];
  const afterCommit = createRuntimeReceiver(db, repositories, { fault: atPoint => { if (atPoint === 'afterCommitBeforeAck') throw new Error('lost ACK'); } });
  assert.throws(() => deliverAndAck(afterCommit, message, ack => { acks.push(ack); }), /lost ACK/);
  assert.equal(acks.length, 0);
  assert.equal(repositories.observations.listForRound('round-1').length, 1);
  assert.equal(repositories.runtime.get('job-1')?.lastSequence, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM runtime_ingest_receipts').get() as { n: number }).n, 1);
  const retry = createRuntimeReceiver(db, repositories);
  deliverAndAck(retry, message, ack => { acks.push(ack); }, () => { throw new Error('after ACK'); });
  assert.equal(acks.length, 1);
  assert.equal(repositories.observations.listForRound('round-1').length, 1);
}));

test('stale generation, bad identity, wrong store and malformed messages fail without advancing', () => setup(({ db, repositories, envelope }) => {
  const receiver = createRuntimeReceiver(db, repositories);
  assert.throws(() => receiver.accept({ ...envelope(1, page()), token: 'e215d05e-90d1-4969-8dd2-10df346d91bc' }), /stale|identity/i);
  assert.throws(() => receiver.accept({ ...envelope(1, page()), roundId: 'other' }), /identity/i);
  assert.throws(() => receiver.accept(envelope(1, { ...page(), storeKey: 'other' })), /identity/i);
  assert.throws(() => receiver.accept({ ...envelope(1, page()), schemaVersion: 2 }), /Invalid runtime message/);
  assert.equal(repositories.runtime.get('job-1')?.lastSequence, 0);
  const next = beginRuntimeAttempt(db, repositories, { jobId: 'job-1', attemptId: 'attempt-2', token: 'e215d05e-90d1-4969-8dd2-10df346d91bc', expectedRoundId: 'round-1', expectedPurpose: 'probe', expectedConfigHash: 'config', expectedSessionEpoch: 'session' });
  assert.equal(next.generation, 2);
  assert.throws(() => receiver.accept(envelope(1, page())), /stale/i);
  assert.equal(repositories.observations.listForRound('round-1').length, 0);
}));

test('new generation replays the same logical product without duplication and closes job atomically', () => setup(({ db, repositories, envelope }) => {
  const first = createRuntimeReceiver(db, repositories);
  first.accept(envelope(1, page()));
  const secondToken = 'e215d05e-90d1-4969-8dd2-10df346d91bc';
  const second = beginRuntimeAttempt(db, repositories, { jobId: 'job-1', attemptId: 'attempt-2', token: secondToken,
    expectedRoundId: 'round-1', expectedPurpose: 'probe', expectedConfigHash: 'config', expectedSessionEpoch: 'session' });
  assert.equal(second.generation, 2);
  assert.equal(repositories.attempts.listForJob('job-1')[0]?.status, 'partial');
  assert.throws(() => first.accept(envelope(2, page())), /stale/i);
  const next = (sequence: number, event: unknown) => ({ ...envelope(sequence, event), attemptId: 'attempt-2', generation: 2, token: secondToken });
  const receiver = createRuntimeReceiver(db, repositories);
  receiver.accept(next(1, { ...page(), observations: [{ ...observation(), observedAt: '2026-09-25T01:00:05.000Z' }] }));
  assert.equal(repositories.observations.listForRound('round-1').length, 1);
  const end = { type: 'store-end', storeKey: 'havaianas', at, status: 'complete', reason: 'limit-reached', count: 1, pages: 1,
    detail: '', screenshot: null };
  receiver.accept(next(2, end));
  assert.equal(repositories.jobs.get('job-1')?.status, 'complete');
  assert.equal(repositories.attempts.listForJob('job-1')[1]?.status, 'complete');
  assert.equal(repositories.runtime.get('job-1')?.lastSequence, 2);
  assert.deepEqual(db.prepare('SELECT status FROM jobs WHERE job_id = ?').get('job-1'), { status: 'complete' });
  assert.deepEqual(db.prepare('SELECT status FROM attempts WHERE attempt_id = ?').get('attempt-2'), { status: 'complete' });
  assert.equal(receiver.accept(next(2, end)).duplicate, true);
  assert.throws(() => beginRuntimeAttempt(db, repositories, { jobId: 'job-1', attemptId: 'attempt-3', token,
    expectedRoundId: 'round-1', expectedPurpose: 'probe', expectedConfigHash: 'config', expectedSessionEpoch: 'session' }), /identity mismatch/);
}));

test('a restarted worker cannot claim complete with fewer products than already committed', () => setup(({ db, repositories, envelope }) => {
  createRuntimeReceiver(db, repositories).accept(envelope(1, page()));
  const secondToken = 'e215d05e-90d1-4969-8dd2-10df346d91bc';
  beginRuntimeAttempt(db, repositories, { jobId: 'job-1', attemptId: 'attempt-2', token: secondToken,
    expectedRoundId: 'round-1', expectedPurpose: 'probe', expectedConfigHash: 'config', expectedSessionEpoch: 'session' });
  const end = { ...envelope(1, { type: 'store-end', storeKey: 'havaianas', at, status: 'complete', reason: 'end-of-results',
    count: 0, pages: 0, detail: '', screenshot: null }), attemptId: 'attempt-2', generation: 2, token: secondToken };
  assert.throws(() => createRuntimeReceiver(db, repositories).accept(end), /Store count/);
  assert.equal(repositories.jobs.get('job-1')?.status, 'running');
  assert.equal(repositories.runtime.get('job-1')?.lastSequence, 0);
}));

test('a paused CAPTCHA end records reason and blocks further events and automatic restart', () => setup(({ db, repositories, envelope }) => {
  const receiver = createRuntimeReceiver(db, repositories);
  const end = { type: 'store-end', storeKey: 'havaianas', at, status: 'paused', reason: 'captcha-required', count: 0, pages: 0,
    detail: 'challenge', screenshot: null, targetMet: false, catalogExhausted: 'unknown', runComplete: false };
  receiver.accept(envelope(1, end));
  assert.equal(repositories.jobs.get('job-1')?.status, 'paused');
  assert.equal(repositories.jobs.get('job-1')?.failureReason, 'captcha-required');
  assert.deepEqual(repositories.runtime.storeEnd('job-1'), { status: 'paused', reason: 'captcha-required', count: 0,
    pages: 0, targetMet: false, catalogExhausted: 'unknown', runComplete: false });
  assert.throws(() => receiver.accept(envelope(2, page())), /terminal/i);
  receiver.accept(envelope(2, { type: 'round-end', at, paused: true }));
  assert.equal(repositories.rounds.get('round-1')?.status, 'paused');
  assert.throws(() => beginRuntimeAttempt(db, repositories, { jobId: 'job-1', attemptId: 'attempt-2', token: 'e215d05e-90d1-4969-8dd2-10df346d91bc',
    expectedRoundId: 'round-1', expectedPurpose: 'probe', expectedConfigHash: 'config', expectedSessionEpoch: 'session' }), /pause|identity/i);
  assert.equal(repositories.runtime.get('job-1')?.lastSequence, 2);
}));

test('partial store end persists a partial round while retaining replayable facts', () => setup(({ db, repositories, envelope }) => {
  const receiver = createRuntimeReceiver(db, repositories);
  receiver.accept(envelope(1, page()));
  receiver.accept(envelope(2, { type: 'store-end', storeKey: 'havaianas', at, status: 'partial', reason: 'time-budget',
    count: 1, pages: 1, detail: '', screenshot: null }));
  receiver.accept(envelope(3, { type: 'round-end', at, paused: false }));
  assert.equal(repositories.rounds.get('round-1')?.status, 'partial');
  assert.equal(repositories.runtime.storeEnd('job-1')?.reason, 'time-budget');
  assert.equal(repositories.observations.listForRound('round-1').length, 1);
}));

test('round-end persists round completion before ACK and rejects premature finish', () => setup(({ db, repositories, envelope }) => {
  const receiver = createRuntimeReceiver(db, repositories);
  assert.throws(() => receiver.accept(envelope(1, { type: 'round-end', at, paused: false })), /incomplete/i);
  receiver.accept(envelope(1, { type: 'store-end', storeKey: 'havaianas', at, status: 'complete', reason: 'end-of-results',
    count: 0, pages: 1, detail: '', screenshot: null }));
  receiver.accept(envelope(2, { type: 'round-end', at, paused: false }));
  assert.equal(repositories.rounds.get('round-1')?.status, 'complete');
  assert.equal((db.prepare('SELECT status FROM rounds WHERE round_id = ?').get('round-1') as { status: string }).status, 'complete');
}));

test('store-end count mismatch rolls back status and receipt', () => setup(({ db, repositories, envelope }) => {
  const receiver = createRuntimeReceiver(db, repositories);
  const end = { type: 'store-end', storeKey: 'havaianas', at, status: 'complete', reason: 'limit-reached', count: 1, pages: 1,
    detail: '', screenshot: null };
  assert.throws(() => receiver.accept(envelope(1, end)), /Store count/);
  assert.equal(repositories.jobs.get('job-1')?.status, 'running');
  assert.equal(repositories.runtime.get('job-1')?.lastSequence, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM runtime_ingest_receipts').get() as { n: number }).n, 0);
}));

test('begin attempt requires exact purpose, config and session lineage', () => setup(({ db, repositories }) => {
  const input = { jobId: 'job-1', attemptId: 'attempt-x', token: 'e215d05e-90d1-4969-8dd2-10df346d91bc',
    expectedRoundId: 'round-1', expectedPurpose: 'probe' as const, expectedConfigHash: 'config', expectedSessionEpoch: 'session' };
  assert.throws(() => beginRuntimeAttempt(db, repositories, { ...input, expectedPurpose: 'normal' }), /identity mismatch/);
  assert.throws(() => beginRuntimeAttempt(db, repositories, { ...input, expectedConfigHash: 'other' }), /identity mismatch/);
  assert.throws(() => beginRuntimeAttempt(db, repositories, { ...input, expectedSessionEpoch: 'other' }), /identity mismatch/);
  assert.equal(repositories.attempts.listForJob('job-1').length, 1);
  assert.equal(repositories.runtime.get('job-1')?.generation, 1);
}));

test('committed receipt and observation survive closing and reopening the file-backed database', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'shopee-v2-reopen-'));
  const filename = path.join(directory, 'business.db');
  let db = openDatabase(filename);
  try {
    const initial = fixture(db);
    const message = initial.envelope(1, page());
    createRuntimeReceiver(db, initial.repositories).accept(message);
    db.close();
    db = openDatabase(filename);
    const reopened = createRepositories(db);
    assert.equal(createRuntimeReceiver(db, reopened).accept(message).duplicate, true);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n, 1);
    assert.equal((db.prepare('SELECT last_sequence FROM runtime_ingest_state WHERE job_id = ?').get('job-1') as { last_sequence: number }).last_sequence, 1);
  } finally {
    if (db.open) db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('normal page requires a matching durable handshake before any facts are ACKed', () => setup(({ db, repositories }) => {
  const buildHash = 'a'.repeat(64);
  repositories.rounds.create({ roundId: 'round-normal', purpose: 'normal', status: 'running', slot: '2026-09-25-00', startedAt: at,
    configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash, policyHash: 'policy',
    accountRef: 'account', profileRef: 'profile', sessionEpoch: 'session' });
  repositories.jobs.create({ jobId: 'job-normal', roundId: 'round-normal', storeKey: 'havaianas', status: 'queued', scheduledAt: at });
  const attemptId = 'attempt-normal';
  const { generation } = beginRuntimeAttempt(db, repositories, { jobId: 'job-normal', attemptId, token,
    expectedRoundId: 'round-normal', expectedPurpose: 'normal', expectedConfigHash: 'config', expectedSessionEpoch: 'session' });
  const message = (sequence: number, event: unknown) => ({ schemaVersion: 1, type: 'event', jobId: 'job-normal',
    roundId: 'round-normal', attemptId, generation, token, sequence, event });
  const receiver = createRuntimeReceiver(db, repositories);
  assert.throws(() => receiver.accept(message(1, page())), /handshake missing/);
  const handshake = { type: 'handshake', at, handshake: { extensionId: 'a'.repeat(32), buildHash, candidateId: 'candidate', receivedAt: at } };
  assert.throws(() => receiver.accept(message(1, { ...handshake, handshake: { ...handshake.handshake, buildHash: 'b'.repeat(64) } })), /handshake identity/);
  assert.equal(repositories.runtime.get('job-normal')?.lastSequence, 0);
  receiver.accept(message(1, handshake));
  assert.equal(repositories.runtime.get('job-normal')?.handshakeAccepted, true);
  receiver.accept(message(2, page()));
  assert.equal(repositories.runtime.get('job-normal')?.lastSequence, 2);
  assert.equal(repositories.observations.listForRound('round-normal').length, 1);
}));
