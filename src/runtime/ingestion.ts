import { createHash } from 'node:crypto';
import { z } from 'zod';
import { inTransaction, type SqliteDatabase } from '../storage/database.js';
import type { ObservationRecord, Purpose, Repositories } from '../storage/repositories.js';
import type { Observation } from '../contracts.js';
import { parseRuntimeEnvelope, type RuntimeAck } from './worker-protocol.js';
import {recordScanEvent} from './scan-recovery.js';

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function hashEvent(event: unknown): string { return hash(JSON.stringify(event)); }

export interface BeginAttempt {
  jobId: string;
  attemptId: string;
  token: string;
  expectedRoundId: string;
  expectedPurpose: Purpose;
  expectedConfigHash: string;
  expectedSessionEpoch: string;
}

export function beginRuntimeAttempt(db: SqliteDatabase, repositories: Repositories, input: BeginAttempt): { generation: number } {
  if (!z.string().uuid().safeParse(input.token).success) throw new Error('Invalid attempt token');
  return inTransaction(db, () => {
    const job = repositories.jobs.get(input.jobId);
    const round = job ? repositories.rounds.get(job.roundId) : undefined;
    if (!job || !round || round.roundId !== input.expectedRoundId || round.purpose !== input.expectedPurpose
      || round.configHash !== input.expectedConfigHash || round.sessionEpoch !== input.expectedSessionEpoch
      || !['queued', 'running', 'partial'].includes(job.status)
      || !['queued', 'running', 'partial'].includes(round.status)
      || (round.purpose === 'normal' && (!round.candidateId || !round.buildHash)))
      throw new Error('Runtime attempt identity mismatch or paused');
    const prior = repositories.runtime.get(input.jobId);
    if (prior && repositories.attempts.listForJob(input.jobId).at(-1)?.status === 'running')
      repositories.runtime.setAttemptStatus(prior.attemptId, 'partial', new Date().toISOString());
    const generation = (prior?.generation ?? 0) + 1;
    const attemptNo = repositories.runtime.attemptCount(input.jobId) + 1;
    repositories.attempts.create({ attemptId: input.attemptId, jobId: input.jobId, attemptNo, status: 'running', workerEpoch: String(generation), startedAt: new Date().toISOString() });
    repositories.runtime.fence({ jobId: input.jobId, attemptId: input.attemptId, generation, tokenHash: hash(input.token),
      lastSequence: 0, handshakeAccepted: false });
    const startedAt = new Date().toISOString();
    repositories.runtime.setJobStatus(input.jobId, 'running', startedAt);
    repositories.runtime.setRoundStatus(round.roundId, 'running', startedAt);
    return { generation };
  });
}

export type FaultPoint = 'beforeTransaction' | 'midTransaction' | 'afterCommitBeforeAck';
export interface IngestionOptions { fault?: (point: FaultPoint) => void }

function toRecord(roundId: string, storeKey: string, observation: Observation): ObservationRecord {
  const date = observation.evidence.date;
  const { sales, evidence } = observation;
  return {
    observationId: `${roundId}:${observation.shopId}:${observation.itemId}`,
    roundId, storeKey, shopId: observation.shopId, itemId: observation.itemId,
    title: observation.title, imageUrl: observation.imageUrl, productUrl: observation.productUrl,
    observedAt: observation.observedAt, postedAt: observation.postedAt, price: observation.price, rating: observation.rating,
    salesValue: sales.value, salesRaw: sales.raw, salesPrecision: sales.precision, salesMetric: sales.metric, salesSource: sales.source,
    extraComm: true, identityEvidence: observation.identityEvidence,
    adapterVersion: evidence.adapterVersion, pageIndex: evidence.pageIndex, cardText: evidence.cardText, badge: evidence.badge,
    evidenceSource: evidence.source, rawCtime: evidence.rawCtime, historicalSold: evidence.historicalSold, periodSold: evidence.periodSold,
    dateStatus: date?.status ?? (observation.postedAt ? 'valid' : 'missing'),
    dateSource: date?.source ?? (observation.postedAt && evidence.source !== 'dom' ? evidence.source : 'none'),
    dateCandidates: date?.candidates.map(candidate => ({
      source: candidate.source, raw: candidate.raw, capturedAt: candidate.capturedAt,
      value: candidate.value, reason: candidate.reason,
      ...(candidate.location === undefined ? {} : { location: candidate.location }),
    })) ?? [], dateIncomplete: date?.incomplete ?? false,
  };
}

export function createRuntimeReceiver(db: SqliteDatabase, repositories: Repositories, options: IngestionOptions = {}) {
  return {
    accept(raw: unknown): { ack: RuntimeAck; duplicate: boolean } {
      const message = parseRuntimeEnvelope(raw);
      const eventHash = hashEvent(message.event);
      options.fault?.('beforeTransaction');
      const duplicate = inTransaction(db, () => {
        const state = repositories.runtime.get(message.jobId);
        const job = repositories.jobs.get(message.jobId);
        const round = job ? repositories.rounds.get(job.roundId) : undefined;
        if (!state || !job || !round || state.generation !== message.generation || state.attemptId !== message.attemptId
          || state.tokenHash !== hash(message.token)) throw new Error('Rejected stale worker identity');
        if (round.roundId !== message.roundId) throw new Error('Runtime round identity mismatch');
        if ('storeKey' in message.event && message.event.storeKey !== job.storeKey) throw new Error('Runtime store identity mismatch');
        if (message.sequence <= state.lastSequence) {
          if (repositories.runtime.receipt(message.jobId, message.generation, message.sequence) !== eventHash) throw new Error('Conflicting duplicate result');
          return true;
        }
        if (message.sequence !== state.lastSequence + 1) throw new Error('Out-of-order worker result');
        if (round.status === 'complete' || round.status === 'paused' || round.status === 'failed')
          throw new Error('Runtime round is terminal');
        if (message.event.type === 'handshake') {
          if (state.lastSequence !== 0 || state.handshakeAccepted) throw new Error('Duplicate runtime handshake');
          if ((round.buildHash && message.event.handshake.buildHash !== round.buildHash)
            || (round.candidateId && message.event.handshake.candidateId !== round.candidateId))
            throw new Error('Runtime handshake identity mismatch');
          repositories.runtime.markHandshake(message.jobId, message.generation);
        } else if (round.purpose === 'normal' && !state.handshakeAccepted) {
          throw new Error('Normal worker handshake missing');
        }
        if (message.event.type === 'round-end') {
          if (message.event.paused) {
            if (job.status !== 'paused') throw new Error('Paused round-end without paused job');
            repositories.runtime.setRoundStatus(round.roundId, 'paused', message.event.at);
          } else {
            if (job.status === 'failed' || job.status === 'partial')
              repositories.runtime.setRoundStatus(round.roundId, 'partial', message.event.at);
            else if (job.status === 'complete' && repositories.runtime.allJobsComplete(round.roundId))
              repositories.runtime.setRoundStatus(round.roundId, 'complete', message.event.at);
            else if (job.status !== 'complete') throw new Error('Round-end with incomplete job');
          }
        } else if (['complete', 'partial', 'paused', 'failed'].includes(job.status)) {
          throw new Error('Runtime job is terminal');
        }
        if (message.event.type === 'page') {
          const isMarketplaceBatch = job.storeKey === '__marketplace__';
          if (!isMarketplaceBatch && !message.event.sortConfirmed) throw new Error('Unverified sort');
          const store = isMarketplaceBatch ? undefined : repositories.stores.get(job.storeKey);
          if (!isMarketplaceBatch && (!store || !store.shopId)) throw new Error('Missing configured shop identity');
          for (const observation of message.event.observations) {
            if (observation.evidence.pageIndex !== message.event.pageIndex) throw new Error('Observation page identity mismatch');
            if (!isMarketplaceBatch && (observation.shopId !== store!.shopId || (round.purpose === 'normal' && observation.identityEvidence === 'card-only')))
              throw new Error('Observation shop identity mismatch');
            const effectiveStoreKey = isMarketplaceBatch
              ? repositories.stores.upsertMarketplaceDiscovered({ shopId: observation.shopId, name: `Shop ${observation.shopId}` }).key
              : job.storeKey;
            const record = toRecord(round.roundId, effectiveStoreKey, observation);
            const existing = repositories.observations.get(record.observationId);
            if (existing) {
              const origin = repositories.runtime.observationOrigin(record.observationId);
              if (!origin || origin.jobId !== job.jobId || origin.generation > state.generation)
                throw new Error('Unbound logical observation');
              if (origin.generation === state.generation && JSON.stringify(existing) !== JSON.stringify(record))
                throw new Error('Conflicting logical observation');
              // A new generation may recapture a changed card; the first committed fact remains immutable.
            } else {
              repositories.observations.insert(record);
              repositories.runtime.saveObservationOrigin(record.observationId, job.jobId, state.generation);
              repositories.catalog.upsertFromObservation(record);
            }
          }
        } else if (message.event.type === 'store-end') {
          if(round.purpose==='normal' && repositories.settings.get(`scan-ledger:${job.jobId}`)
            && message.event.status==='complete' && message.event.runComplete!==true)
            throw new Error('Complete store requires runComplete proof');
          const committedCount = repositories.runtime.observationCount(round.roundId, job.storeKey);
          if (message.event.status === 'complete' || state.generation === 1
            ? message.event.count !== committedCount : message.event.count > committedCount)
            throw new Error('Store count does not match committed observations');
          repositories.runtime.saveStoreEnd(job.jobId, state.generation, {
            status: message.event.status, reason: message.event.reason, count: message.event.count, pages: message.event.pages,
            ...(message.event.targetMet === undefined ? {} : { targetMet: message.event.targetMet }),
            ...(message.event.catalogExhausted === undefined ? {} : { catalogExhausted: message.event.catalogExhausted }),
            ...(message.event.runComplete === undefined ? {} : { runComplete: message.event.runComplete }),
          });
          repositories.runtime.setJobStatus(job.jobId, message.event.status, message.event.at,
            message.event.status === 'complete' ? null : message.event.reason);
          repositories.runtime.setAttemptStatus(message.attemptId, message.event.status, message.event.at);
          const phase=String(repositories.settings.get(`scan-ledger:${job.jobId}`)?.value.phase??'first-pass');
          recordScanEvent(repositories,{eventId:`result:${job.jobId}:${message.generation}`,roundId:round.roundId,
            jobId:job.jobId,attemptId:message.attemptId,at:message.event.at,level:message.event.status==='complete'?'info':'warning',
            code:message.event.status==='complete'?'recovered':'store-deferred',phase,storeKey:job.storeKey,detail:message.event.reason});
        }
        options.fault?.('midTransaction');
        repositories.runtime.commitReceipt(message.jobId, message.generation, message.sequence, eventHash);
        return false;
      });
      options.fault?.('afterCommitBeforeAck');
      return { ack: { schemaVersion: 1, type: 'ack', jobId: message.jobId, attemptId: message.attemptId,
        generation: message.generation, sequence: message.sequence }, duplicate };
    },
  };
}
