import {captureCollectorPause,closeCollectorPause} from '../analytics/collector-pauses.js';
import { randomUUID } from 'node:crypto';
import { inTransaction, type SqliteDatabase } from '../storage/database.js';
import type { JobRecord, Repositories, RoundRecord, RoundStatus } from '../storage/repositories.js';
import {finishScanQueue,nextScanDispatch,scanFenceReason,recordScanEvent} from './scan-recovery.js';

export interface RuntimeIdentity {
  configHash: string;
  candidateId: string;
  sourceHash: string;
  buildHash: string;
  policyHash: string;
  accountRef: string;
  profileRef: string;
  sessionEpoch: string;
}

export function ensureCurrentRound(db: SqliteDatabase, repos: Repositories, slot: { id: string; at: number },
  storeKeys: string[], identity: RuntimeIdentity): RoundRecord {
  if (!storeKeys.length || new Set(storeKeys).size !== storeKeys.length) throw new Error('Invalid scheduled stores');
  if (storeKeys.some(key => !repos.stores.get(key)?.shopId)) throw new Error('Scheduled store lacks configured shop identity');
  const roundId = `normal-${slot.id}`;
  return inTransaction(db, () => {
    const existing = repos.rounds.get(roundId);
    if (existing) {
      const jobs = repos.jobs.listForRound(roundId);
      if (existing.purpose !== 'normal' || existing.slot !== slot.id || jobs.length !== storeKeys.length
        || jobs.some(job => !storeKeys.includes(job.storeKey))
        || Object.entries(identity).some(([key, value]) => existing[key as keyof RuntimeIdentity] !== value))
        throw new Error('Existing scheduled round has different lineage');
      return existing;
    }
    const round: RoundRecord = {
      roundId, slot: slot.id, purpose: 'normal', status: 'queued', startedAt: null, finishedAt: null,
      ...identity,
    };
    repos.rounds.create(round);
    for (const storeKey of storeKeys) repos.jobs.create({ jobId: `${roundId}:${storeKey}`, roundId, storeKey,
      status: 'queued', scheduledAt: new Date(slot.at).toISOString() });
    return round;
  });
}

/** A persisted auth/failure stop blocks later slots until a checked manual Resume. */
export function queueBlockedByPriorRound(repos: Repositories): boolean {
  return Boolean(scanFenceReason(repos));
}

export function nextRunnableJob(repos: Repositories, roundId: string, maxAttempts = 3): JobRecord | undefined {
  return nextScanDispatch(repos,roundId)?.job;
}

export function reconcileInterruptedJobs(db: SqliteDatabase, repos: Repositories, roundId: string,
  maxAttempts = 3): void {
  inTransaction(db, () => {
    const round = repos.rounds.get(roundId);
    if (!round || round.status === 'complete') return;
    if (repos.runtime.allJobsComplete(roundId) && !scanFenceReason(repos)) {
      repos.runtime.setRoundStatus(roundId, 'complete', new Date().toISOString());
      return;
    }
    const jobs = repos.jobs.listForRound(roundId);
    if (jobs.some(job => job.status === 'paused')) {
      const pauseReason = jobs.find(job => job.status === 'paused')?.failureReason ?? 'access-denied';
      for (const job of jobs) if (['queued', 'running', 'partial'].includes(job.status)) {
        if (job.status === 'running') {
          const last = repos.attempts.listForJob(job.jobId).at(-1);
          if (last?.status === 'running') repos.runtime.setAttemptStatus(last.attemptId, 'paused', new Date().toISOString());
        }
        repos.runtime.setJobStatus(job.jobId, 'paused', new Date().toISOString(), job.failureReason ?? pauseReason);
      }
      repos.runtime.setRoundStatus(roundId, 'paused', new Date().toISOString());
      return;
    }
    if (jobs.some(job => job.status === 'partial') && round.status !== 'partial')
      repos.runtime.setRoundStatus(roundId, 'partial', new Date().toISOString());
    for (const job of jobs) {
      if (job.status !== 'running') continue;
      const attempts = repos.attempts.listForJob(job.jobId);
      const last = attempts.at(-1);
      if (last?.status === 'running') repos.runtime.setAttemptStatus(last.attemptId, 'partial', new Date().toISOString());
      repos.runtime.setJobStatus(job.jobId, 'partial', new Date().toISOString(), 'worker-failed');
      recordScanEvent(repos,{eventId:`result:${job.jobId}:${repos.runtime.get(job.jobId)?.generation??attempts.length}`,roundId,jobId:job.jobId,attemptId:last?.attemptId??null,at:new Date().toISOString(),level:'warning',code:'store-deferred',phase:String(repos.settings.get(`scan-ledger:${job.jobId}`)?.value.phase??'first-pass'),storeKey:job.storeKey,detail:'worker-failed'});
    }
    finishScanQueue(repos,roundId);
  });
}

export function pauseQueue(db: SqliteDatabase, repos: Repositories, roundId: string, reason: string): void {
  inTransaction(db, () => {
    const round = repos.rounds.get(roundId);
    if (!round || (round.status === 'complete'&&!['protocol-rejected','protocol-incomplete','dispatch-rejected'].includes(reason))) throw new Error('Cannot pause completed round');
    repos.settings.set({key:'runtime:scan-fence',value:{reason,roundId}});
    recordScanEvent(repos,{eventId:`pause:${roundId}:${reason}:${repos.jobs.listForRound(roundId).map(j=>repos.runtime.attemptCount(j.jobId)).join('-')}`,roundId,jobId:null,attemptId:null,at:new Date().toISOString(),level:'error',code:'account-pause',phase:'account-paused',storeKey:null,detail:reason});
    captureCollectorPause(db,{eventId:'pause-command',roundId,jobId:null,attemptId:null,at:new Date().toISOString(),level:'info',code:'account-pause',phase:'admission',storeKey:null,detail:reason});
    if(round.status==='complete')return;
    for (const job of repos.jobs.listForRound(roundId)) {
      if (job.status === 'running') {
        const last = repos.attempts.listForJob(job.jobId).at(-1);
        if (last?.status === 'running') repos.runtime.setAttemptStatus(last.attemptId, 'paused', new Date().toISOString());
      }
      if (job.status === 'queued' || job.status === 'running' || job.status === 'partial')
        repos.runtime.setJobStatus(job.jobId, 'paused', new Date().toISOString(), job.failureReason ?? reason);
    }
    repos.runtime.setRoundStatus(roundId, 'paused', new Date().toISOString());
  });
}

export function manualResume(db: SqliteDatabase, repos: Repositories, roundId: string,
  checkedSessionEpoch: string, checkedAccountRef: string, checkedProfileRef: string): void {
  inTransaction(db, () => {
    const round = repos.rounds.get(roundId);
    const completeFence=round?.status==='complete'&&repos.settings.get('runtime:scan-fence')?.value.roundId===roundId;
    if (!round || (!['paused', 'failed', 'partial'].includes(round.status)&&!completeFence)
      || round.sessionEpoch !== checkedSessionEpoch || round.accountRef !== checkedAccountRef
      || round.profileRef !== checkedProfileRef)
      throw new Error('Manual session check or round state mismatch');
    for (const job of repos.jobs.listForRound(roundId)) {
      if ((job.status === 'paused' || job.status === 'failed' || job.status === 'partial') && job.failureReason !== 'no-extra-comm') {
        repos.settings.set({ key: `runtime-resume-attempt:${job.jobId}`,
          value: { attempt: repos.runtime.attemptCount(job.jobId) + 1 } });
        repos.runtime.setJobStatus(job.jobId, 'partial', new Date().toISOString(), job.failureReason);
      }
    }
    if(!completeFence)repos.runtime.setRoundStatus(roundId, 'partial', new Date().toISOString());
    const fence=repos.settings.get('runtime:scan-fence');
    if(fence?.value.roundId && fence.value.roundId!==roundId)throw Error('Resume conflict: another round owns account pause');
    repos.settings.set({key:'runtime:scan-fence',value:{reason:null,roundId:null}});closeCollectorPause(db,roundId);
  });
}

export function newAttemptIdentity(): { attemptId: string; token: string } {
  return { attemptId: randomUUID(), token: randomUUID() };
}
