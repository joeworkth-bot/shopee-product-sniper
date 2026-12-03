import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { beginRuntimeAttempt } from '../src/runtime/ingestion.js';
import { ensureCurrentRound, manualResume, nextRunnableJob, pauseQueue, queueBlockedByPriorRound, reconcileInterruptedJobs } from '../src/runtime/jobs.js';

const identity = { configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build',
  policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch' };
const slot = { id: '2026-09-25-00', at: Date.parse('2026-09-24T17:00:00.000Z') };
function fixture(run: (db: ReturnType<typeof openDatabase>, repos: ReturnType<typeof createRepositories>) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v2-p03-jobs-'));
  const db = openDatabase(path.join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db);
  repos.stores.create({ key: 'pose', name: 'POSE', url: 'https://shopee.co.th/pose', shopId: '123', limit: 50, traits: [] });
  try { run(db, repos); } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('current slot creation is atomic, idempotent, and rejects changed lineage', () => fixture((db, repos) => {
  const first = ensureCurrentRound(db, repos, slot, ['pose'], identity);
  const second = ensureCurrentRound(db, repos, slot, ['pose'], identity);
  assert.equal(first.roundId, second.roundId);
  assert.equal(repos.jobs.listForRound(first.roundId).length, 1);
  assert.throws(() => ensureCurrentRound(db, repos, slot, ['pose'], { ...identity, buildHash: 'changed' }), /lineage/);
  assert.equal(repos.jobs.listForRound(first.roundId).length, 1);
}));

test('interrupted worker attempts are fenced and bounded; pause needs checked manual resume', () => fixture((db, repos) => {
  const round = ensureCurrentRound(db, repos, slot, ['pose'], identity);
  const jobId = `${round.roundId}:pose`;
  beginRuntimeAttempt(db, repos, { jobId, attemptId: 'attempt-1', token: '14ae840b-5eef-4bfc-b673-04797663af35',
    expectedRoundId: round.roundId, expectedPurpose: 'normal', expectedConfigHash: identity.configHash, expectedSessionEpoch: identity.sessionEpoch });
  reconcileInterruptedJobs(db, repos, round.roundId);
  assert.equal(repos.jobs.get(jobId)?.status, 'partial');
  assert.equal(repos.attempts.listForJob(jobId)[0]?.status, 'partial');
  assert.equal(nextRunnableJob(repos, round.roundId)?.jobId, jobId);
  pauseQueue(db, repos, round.roundId, 'captcha-required');
  assert.equal(repos.jobs.get(jobId)?.failureReason, 'worker-failed');
  assert.equal(nextRunnableJob(repos, round.roundId), undefined);
  assert.throws(() => manualResume(db, repos, round.roundId, 'wrong', 'account', 'profile'), /session/);
  assert.equal(repos.rounds.get(round.roundId)?.status, 'paused');
  manualResume(db, repos, round.roundId, 'epoch', 'account', 'profile');
  assert.equal(repos.rounds.get(round.roundId)?.status, 'partial');
  assert.equal(nextRunnableJob(repos, round.roundId)?.jobId, jobId);
}));

test('collector partial preserves its reason and offers its single automatic recovery', () => fixture((db, repos) => {
  const round = ensureCurrentRound(db, repos, slot, ['pose'], identity);
  const jobId = `${round.roundId}:pose`;
  beginRuntimeAttempt(db, repos, { jobId, attemptId: 'attempt-1', token: '14ae840b-5eef-4bfc-b673-04797663af35',
    expectedRoundId: round.roundId, expectedPurpose: 'normal', expectedConfigHash: identity.configHash, expectedSessionEpoch: identity.sessionEpoch });
  repos.runtime.setJobStatus(jobId, 'partial', new Date().toISOString(), 'dom-changed');
  repos.runtime.setAttemptStatus('attempt-1', 'partial', new Date().toISOString());
  repos.runtime.setRoundStatus(round.roundId, 'partial', new Date().toISOString());
  reconcileInterruptedJobs(db, repos, round.roundId);
  assert.equal(repos.jobs.get(jobId)?.failureReason, 'dom-changed');
  assert.equal(nextRunnableJob(repos, round.roundId)?.jobId, jobId);
  assert.throws(()=>manualResume(db, repos, round.roundId, 'epoch', 'account', 'profile'),/round state/);
  assert.equal(nextRunnableJob(repos, round.roundId)?.jobId, jobId);
}));

test('recovery finalizes a round after all store ends committed but final round-end was lost', () => fixture((db, repos) => {
  const round = ensureCurrentRound(db, repos, slot, ['pose'], identity);
  const jobId = `${round.roundId}:pose`;
  repos.runtime.setJobStatus(jobId, 'complete', new Date().toISOString());
  reconcileInterruptedJobs(db, repos, round.roundId);
  assert.equal(repos.rounds.get(round.roundId)?.status, 'complete');
  assert.equal(nextRunnableJob(repos, round.roundId), undefined);
}));

test('paused auth queue blocks the next Bangkok day until checked manual Resume', () => fixture((db, repos) => {
  const yesterday = ensureCurrentRound(db, repos, slot, ['pose'], identity);
  pauseQueue(db, repos, yesterday.roundId, 'captcha-required');
  assert.equal(queueBlockedByPriorRound(repos), true);
  assert.equal(repos.rounds.latestNormal()?.roundId, yesterday.roundId);
  manualResume(db, repos, yesterday.roundId, 'epoch', 'account', 'profile');
  assert.equal(queueBlockedByPriorRound(repos), false);
  const today = ensureCurrentRound(db, repos, { id: '2026-09-26-00', at: slot.at + 86_400_000 }, ['pose'], identity);
  assert.notEqual(today.roundId, yesterday.roundId);
}));

test('lost round-end after partial store-end leaves a durable recovery-ready round', () => fixture((db, repos) => {
  const round = ensureCurrentRound(db, repos, slot, ['pose'], identity);
  const jobId = `${round.roundId}:pose`;
  beginRuntimeAttempt(db,repos,{jobId,attemptId:'lost-end-attempt',token:'14ae840b-5eef-4bfc-b673-04797663af35',expectedRoundId:round.roundId,expectedPurpose:'normal',expectedConfigHash:'config',expectedSessionEpoch:'epoch'});
  repos.runtime.setJobStatus(jobId, 'partial', new Date().toISOString(), 'dom-changed');
  repos.runtime.setAttemptStatus('lost-end-attempt','partial',new Date().toISOString());
  assert.equal(repos.rounds.get(round.roundId)?.status, 'running');
  reconcileInterruptedJobs(db, repos, round.roundId);
  assert.equal(repos.rounds.get(round.roundId)?.status, 'running');
  assert.equal(repos.jobs.get(jobId)?.failureReason, 'dom-changed');
  assert.throws(()=>manualResume(db, repos, round.roundId, 'epoch', 'account', 'profile'),/round state/);
  assert.equal(nextRunnableJob(repos, round.roundId)?.jobId, jobId);
}));

test('cross-midnight auth store-end blocks before a lost round-end is reconciled', () => fixture((db, repos) => {
  const yesterday = ensureCurrentRound(db, repos, slot, ['pose'], identity);
  const jobId = `${yesterday.roundId}:pose`;
  repos.runtime.setJobStatus(jobId, 'paused', new Date().toISOString(), 'captcha-required');
  assert.equal(repos.rounds.get(yesterday.roundId)?.status, 'queued');
  assert.equal(queueBlockedByPriorRound(repos), true);
  reconcileInterruptedJobs(db, repos, yesterday.roundId);
  assert.equal(repos.rounds.get(yesterday.roundId)?.status, 'paused');
  assert.equal(repos.jobs.get(jobId)?.failureReason, 'captcha-required');
}));
