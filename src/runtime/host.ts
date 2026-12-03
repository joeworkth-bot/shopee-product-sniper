import type { RuntimeAck } from './worker-protocol.js';
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { existsSync, linkSync, unlinkSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { acquireLock } from '../files.js';
import { openDatabase, inTransaction, type SqliteDatabase } from '../storage/database.js';
import { createRepositories, type Repositories,type StoreRecord } from '../storage/repositories.js';
import { beginRuntimeAttempt, createRuntimeReceiver } from './ingestion.js';
import { parseRuntimeEnvelope } from './worker-protocol.js';
import { currentSlotAfterWake } from './scheduler.js';
import { ensureCurrentRound, manualResume, nextRunnableJob, pauseQueue, queueBlockedByPriorRound, reconcileInterruptedJobs, type RuntimeIdentity } from './jobs.js';
import { configSchema, type Config } from '../contracts.js';
import { hashConfig } from '../host.js';
import {ExtensionTransport} from '../extension-transport.js';
import {ExtensionAdapter} from '../extension-adapter.js';
import {waitForCollectorProfile} from './autostart.js';
import {createStoreOnboarding,type StoreOnboarding} from '../stores/onboarding.js';
import {StoreLinkError} from '../stores/link-resolver.js';
import { createApiServer, listenApi } from '../api/server.js';
import { ownerPid } from './supervisor.js';
import { assertNotRestoring, maintenanceRequested } from './maintenance.js';
import { syncFile, writeExclusiveJson } from '../backup/backup.js';
import { startDashboard, type Dashboard, type DashboardOptions } from './dashboard.js';
import { persistDiagnostic } from './diagnostics.js';
import {consumeScanDispatch,firstPassFinished,requestScanRetry,recordScanEvent,scanRecoveryStatus,skippedScanStore,scanFenceReason} from './scan-recovery.js';
import {requestScanSessionResume,continuedScanIdentity} from './scan-recovery.js';
import {planDailyStoreQueue,advanceScanRotation,readScanPolicy,sampleInterStoreCooldownMs,type ScanCooldownMode} from '../core/store-workspace.js';
import {selectionLockAdapter} from '../content/discovery.js';
import type {SelectionLockAdapter} from '../core/selection-service.js';
import type {ApiServerOptions} from '../api/server.js';

export interface ActiveScanCooldown {
  mode: ScanCooldownMode;
  totalMs: number;
  startedAt: string;
  endsAt: string;
  nextStoreKey: string;
}

/** The send callback is reachable only after the receiver's SQLite transaction returns. */
export function deliverAndAck(receiver: ReturnType<typeof createRuntimeReceiver>, raw: unknown,
  send: (ack: RuntimeAck) => void, afterAck?: (duplicate: boolean) => void): void {
  const { ack, duplicate } = receiver.accept(raw);
  send(ack);
  try { afterAck?.(duplicate); } catch { /* ACK was already sent; worker replay is safe. */ }
}

export interface HostOptions {
  contentRoot?: string;
  stateDir: string;
  databasePath: string;
  config: Config;
  identity: RuntimeIdentity;
  extensionId: string;
  secretHex: string;
  profileOwnerDir: string;
  legacyDataDir: string;
  workerPath?: string;
  now?: () => Date;
  onIdle?: () => Promise<void>;
  api?: { token: string; port: number; allowedOrigins: string[] };
  onApiListening?: (address: string) => void;
  launchRestore?: (backupId: string) => void;
  workerDeadlineMs?: number;
  requirePreparedDatabase?: boolean;
  dashboard?: DashboardOptions;
}

export interface MaintenanceApiOptions {
  contentRoot?: string;
  dashboard?: DashboardOptions;
  stateDir: string;
  databasePath: string;
  config: Config;
  identity: RuntimeIdentity;
  api: { token: string; port: number; allowedOrigins: string[] };
  now?: () => Date;
  onIdle?: () => Promise<void>;
  onApiListening?: (address: string) => void;
}

export function seedRuntimeStores(db: SqliteDatabase, repos: Repositories, config: Config): void {
  inTransaction(db, () => {
    if (repos.settings.get('runtime:stores-initialized')) return;
    for (const store of config.stores) {
      const existing = repos.stores.get(store.key);
      if (existing) {
        if (existing.url !== store.url || existing.shopId !== (store.shopId ?? null)
          || existing.limit !== store.limit) throw new Error(`Store identity changed: ${store.key}`);
      } else repos.stores.create({ ...store, shopId: store.shopId ?? null });
    }
    repos.settings.set({ key: 'runtime:stores-initialized', value: { done: true } });
  });
}

/** Persist the exact config used by each logical round before it can be dispatched. */
export function prepareRuntimeRound(db: SqliteDatabase, repos: Repositories, slot: { id: string; at: number },
  seedConfig: Config, identity: RuntimeIdentity): { roundId: string; config: Config; identity: RuntimeIdentity } {
  const roundId = `normal-${slot.id}`;
  const saved = repos.settings.get(`runtime:round-config:${roundId}`)?.value.config;
  const existing = repos.rounds.get(roundId);
  if (existing && !saved) throw new Error('Existing round has no persisted config snapshot');
  const plan = saved ? null : planDailyStoreQueue(repos);
  const config = saved ? configSchema.parse(saved) : configSchema.parse({ ...seedConfig,
    stores: plan!.todayStores.map(store => ({ ...store, shopId: store.shopId ?? undefined })) });
  const installedIdentity = { ...identity, configHash: hashConfig(config) };
  const currentIdentity=continuedScanIdentity(repos,roundId,installedIdentity);
  inTransaction(db, () => {
    ensureCurrentRound(db, repos, slot, config.stores.map(store => store.key), currentIdentity);
    if (!saved) {
      repos.settings.set({ key: `runtime:round-config:${roundId}`, value: { config } });
      if (plan) advanceScanRotation(repos, slot.id, plan.nextCursor);
    }
  });
  return { roundId, config, identity: currentIdentity };
}

export function selectRuntimeSlot(repos: Repositories, current: { id: string; at: number }): { id: string; at: number } {
  return current;
}

export function requestCurrentScan(db: SqliteDatabase, repos: Repositories, slot: { id: string; at: number },
  config: Config, identity: RuntimeIdentity): string {
  const plan = planDailyStoreQueue(repos);
  if(!plan.todayStores.length)throw new Error('Scan conflict: no tracked stores');
  const roundId = `normal-${slot.id}`;
  const previous = repos.rounds.latestNormal();
  if (repos.rounds.get(roundId) || queueBlockedByPriorRound(repos))
    throw new Error('Scan conflict: current or prior round is unresolved');
  return prepareRuntimeRound(db, repos, slot, config, identity).roundId;
}

export class WorkerProcessFault extends Error {}
export function workerDeadlineMs(config: Config): number {
  // Startup allows the 5s connection probe, 30s Windows launch RPC and 45s
  // signed readiness wait. Page ACK waits already consume storeBudgetMs.
  // Final in-flight page/event ACKs and terminal close have separate bounds.
  return 80_000 + 15_000 + config.storeBudgetMs + Math.max(70_000, config.pageTimeoutMs + 1500)
    + 3 * 15_000 + 5000;
}

export async function runWorkerAttempt(db: SqliteDatabase, repos: Repositories, options: HostOptions,
  roundId: string, jobId: string, signal?: AbortSignal): Promise<'complete' | 'partial' | 'paused' | 'failed'> {
  const round = repos.rounds.get(roundId);
  const job = repos.jobs.get(jobId);
  const store = job ? options.config.stores.find(item => item.key === job.storeKey) : undefined;
  if (!round || !job || !store) throw new Error('Missing scheduled job');
  const attemptId = randomUUID();
  const token = randomUUID();
  const { generation } = inTransaction(db,()=>{
    consumeScanDispatch(repos,roundId,jobId);
    return beginRuntimeAttempt(db, repos, { jobId, attemptId, token,
    expectedRoundId: roundId, expectedPurpose: round.purpose, expectedConfigHash: options.identity.configHash,
    expectedSessionEpoch: options.identity.sessionEpoch });
  });
  const receiver = createRuntimeReceiver(db, repos);
  const worker = fork(options.workerPath ?? join(import.meta.dirname, 'collector-worker.js'), [options.stateDir],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  let timedOut = false;
  let lastTick = performance.now();
  let deadline = lastTick + (options.workerDeadlineMs ?? workerDeadlineMs(options.config));
  const deadlineWatcher = setInterval(() => {
    const now = performance.now();
    if (now - lastTick > 10_000) deadline += now - lastTick + 120_000;
    lastTick = now;
    if (now > deadline) { timedOut = true; worker.kill(); }
  }, 200);
  let processFault = false;
  const exited = new Promise<number | null>(resolve => {
    worker.once('close', resolve);
    worker.on('error', () => { processFault = true; if (worker.pid && worker.exitCode === null && !worker.killed) worker.kill(); });
  });
  const abort = () => { worker.kill(); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let rejected: Error | null = null;
  let roundEndAccepted = false;
  let chain = Promise.resolve();
  worker.on('message', raw => {
    chain = chain.then(() => {
      const event = parseRuntimeEnvelope(raw);
      if (event.jobId !== jobId || event.attemptId !== attemptId || event.generation !== generation) throw new Error('Worker identity mismatch');
      deliverAndAck(receiver, event, ack => { if (worker.connected && !worker.killed) worker.send(ack, () => {}); }, duplicate => {
        if (duplicate || (event.event.type !== 'diagnostic' && event.event.type !== 'store-end')) return;
        try {
          // Retain the reader's precise failure and trace, never the IPC token.
          persistDiagnostic(options.stateDir, 'logs', `collector-${attemptId}-${event.sequence}.json`, {
            schemaVersion: 1, roundId, jobId, attemptId, generation, sequence: event.sequence, event: event.event,
          });
        } catch {
          // Diagnostic storage must not turn an already committed result into a retry.
          process.stderr.write('Collector diagnostic persistence failed; committed scan state retained\n');
        }
      });
      if (event.event.type === 'round-end') roundEndAccepted = true;
    }).catch(error => { rejected = error instanceof Error ? error : new Error(String(error)); worker.kill(); });
  });
  if (worker.connected && !worker.killed) worker.send({ type: 'start', schemaVersion: 1, roundId, jobId, attemptId, generation, token,
    config: { ...options.config, stores: [store] }, store, extensionId: options.extensionId,
    secretHex: options.secretHex, expectedBuildHash: options.identity.buildHash,
    candidateId: options.identity.candidateId,
    knownItemIds: repos.observations.itemIdsForStore(roundId, store.key) }, () => {});
  let exitCode: number | null;
  try { exitCode = await exited; }
  finally { clearInterval(deadlineWatcher); signal?.removeEventListener('abort', abort); }
  await chain;
  // A persisted Stop/maintenance/operator Pause takes precedence over a result
  // racing the abort. All owned Worker processes have exited before returning.
  if (rejected) {pauseQueue(db,repos,roundId,'protocol-rejected');throw new WorkerProcessFault('Worker protocol rejected after owned process exit');}
  const status = repos.jobs.get(jobId)?.status;
  // Store-end is already committed before ACK. Teardown cannot replace its
  // authentication or unknown failure with an ordinary retryable exit.
  if (status === 'paused' || status === 'partial' || status === 'failed') {
    if (timedOut || processFault || (exitCode !== 0 && !(status === 'paused' && exitCode === 2))) inTransaction(db, () => recordScanEvent(repos, {
      eventId: `drain:${jobId}:${generation}`, roundId, jobId, attemptId, at: new Date().toISOString(),
      level: 'warning', code: 'worker-drain-fault', phase: status, storeKey: job.storeKey,
      detail: timedOut ? 'worker-timeout' : 'worker-exit',
    }));
    return status;
  }
  if (signal?.aborted) return 'partial';
  if(status==='complete'&&roundEndAccepted){
    if(timedOut||processFault||exitCode!==0)inTransaction(db,()=>recordScanEvent(repos,{eventId:`drain:${jobId}:${generation}`,roundId,jobId,attemptId,at:new Date().toISOString(),level:'warning',code:'worker-drain-fault',phase:'complete',storeKey:job.storeKey,detail:timedOut?'worker-timeout':'worker-exit'}));
    return 'complete';
  }
  if(status==='complete'){pauseQueue(db,repos,roundId,'protocol-incomplete');throw new WorkerProcessFault('Worker complete outcome missing valid round-end');}
  if (timedOut || processFault) {
    inTransaction(db,()=>{
    repos.runtime.setAttemptStatus(attemptId,'partial',new Date().toISOString());
    repos.runtime.setJobStatus(jobId,'partial',new Date().toISOString(),timedOut?'worker-timeout':'worker-exit');
    recordScanEvent(repos,{eventId:`result:${jobId}:${generation}`,roundId,jobId,attemptId,at:new Date().toISOString(),level:'warning',code:'store-deferred',phase:String(repos.settings.get(`scan-ledger:${jobId}`)?.value.phase??'first-pass'),storeKey:job.storeKey,detail:timedOut?'worker-timeout':'worker-exit'});
    });
    return 'partial';
  }
  if (exitCode === 3 && status === 'running' && repos.runtime.get(jobId)?.lastSequence === 0) {
    pauseQueue(db, repos, roundId, 'setup-required');
    return 'paused';
  }
  if (!signal?.aborted) {
    inTransaction(db,()=>{
    repos.runtime.setAttemptStatus(attemptId,'partial',new Date().toISOString());
    repos.runtime.setJobStatus(jobId,'partial',new Date().toISOString(),'worker-exit');
    recordScanEvent(repos,{eventId:`result:${jobId}:${generation}`,roundId,jobId,attemptId,at:new Date().toISOString(),level:'warning',code:'store-deferred',phase:String(repos.settings.get(`scan-ledger:${jobId}`)?.value.phase??'first-pass'),storeKey:job.storeKey,detail:'worker-exit'});
    });
  }
  return 'partial';
}

/** Same-day additions use a separate normal round; original scheduled/recovery facts stay frozen. */
export async function runStoreFirstScan(db:SqliteDatabase,repos:Repositories,options:HostOptions,store:StoreRecord,operation:StoreOnboarding,signal:AbortSignal,lockAdapter?:SelectionLockAdapter){
          const config=configSchema.parse({...options.config,stores:[{...store,shopId:store.shopId??undefined}]}),identity={...options.identity,configHash:hashConfig(config)},old=operation.roundId?repos.rounds.get(operation.roundId):undefined;
          const anchor=repos.rounds.latestNormal(),slot=currentSlotAfterWake((options.now??(()=>new Date()))());
          const covered=!old&&anchor?.slot===slot.id?repos.rounds.dailySupplementJobs(anchor.roundId).find(j=>j.storeKey===store.key&&j.status==='complete'):undefined;
          if(covered){createStoreOnboarding(db,repos).setRound(operation.id,covered.roundId);return {roundId:covered.roundId,state:'complete' as const,count:repos.runtime.observationCount(covered.roundId,store.key),reason:null};}
          const inherited=old?repos.settings.get('runtime:daily-supplement:'+old.roundId)?.value.anchorRoundId:undefined;
          const changed=old&&Object.entries(identity).some(([key,value])=>old[key as keyof RuntimeIdentity]!==value);
          const anchorRoundId=old&&!changed?(typeof inherited==='string'?inherited:undefined):anchor?.slot===slot.id&&anchor.status==='complete'&&!repos.jobs.listForRound(anchor.roundId).some(j=>j.storeKey===store.key)?anchor.roundId:undefined;
          const roundId=changed?'onboarding-'+operation.id+'-'+randomUUID():operation.roundId??'onboarding-'+operation.id,jobId=roundId+':'+store.key;
          inTransaction(db,()=>{if(!repos.rounds.get(roundId)){repos.rounds.create({roundId,slot:null,purpose:anchorRoundId?'normal':'recovery',status:'queued',startedAt:null,...identity});repos.jobs.create({jobId,roundId,storeKey:store.key,status:'queued',scheduledAt:null});repos.settings.set({key:`runtime:round-config:${roundId}`,value:{config}});if(anchorRoundId)repos.settings.set({key:'runtime:daily-supplement:'+roundId,value:{anchorRoundId,storeKey:store.key}});}createStoreOnboarding(db,repos).setRound(operation.id,roundId);});
          const existing=repos.jobs.get(jobId)!;
          if(existing.status==='complete'){const fence=repos.settings.get('runtime:scan-fence')?.value,ownsFence=!!fence?.reason&&fence.roundId===roundId,complete=repos.rounds.get(roundId)?.status==='complete'&&!ownsFence;return {roundId,state:complete?'complete' as const:'paused' as const,count:repos.runtime.observationCount(roundId,store.key),reason:complete?null:ownsFence?String(fence.reason):existing.failureReason??'protocol-incomplete'};}
          // Interrupted or partial preview work resumes only after the user's explicit command.
          if(existing.status!=='queued')inTransaction(db!,()=>{repos.runtime.setJobStatus(jobId,'partial',new Date().toISOString(),existing.failureReason);repos.runtime.setRoundStatus(roundId,'partial',new Date().toISOString());repos.settings.set({key:`runtime-resume-attempt:${jobId}`,value:{attempt:repos.runtime.attemptCount(jobId)+1}});});
          const state=await runWorkerAttempt(db!,repos,{...options,config,identity},roundId,jobId,signal);
          const reason=repos.jobs.get(jobId)?.failureReason??null;
          if(anchorRoundId&&state==='complete')createSelectionService(db!,repos,lockAdapter).arrange(anchorRoundId,(options.now??(()=>new Date()))().toISOString(),{allowPartialPass:!scanFenceReason(repos),forceRerank:true});
          return {roundId,state,count:repos.runtime.observationCount(roundId,store.key),reason};
}

export async function runRuntimeHost(options: HostOptions, shouldStop: () => boolean = () => false): Promise<void> {
  assertNotRestoring(options.stateDir);
  const releaseHost = acquireLock(options.stateDir, '.runtime-host-owner.json');
  let releaseProfile: (() => void) | undefined;
  let releaseLegacyHost: (() => void) | undefined;
  let db: SqliteDatabase | undefined;
  let api: FastifyInstance | undefined;
  let dashboard: Dashboard | undefined;
  let stopWatcher: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let restoreRequested = false;
  try {
    assertNotRestoring(options.stateDir);
    releaseLegacyHost = acquireLock(options.legacyDataDir, '.host-owner.json');
    releaseProfile = acquireLock(options.profileOwnerDir, '.collector-owner.json');
    db = openDatabase(options.databasePath, options.requirePreparedDatabase ? { fileMustExist: true, migrate: false } : {});
    const repos = createRepositories(db);
    seedRuntimeStores(db, repos, options.config);
    let workerActive = false;
    let activeSlot: string | null = null;
    let pausedByOperator = false;
    let workerAbort = new AbortController();
    let activeCooldown: ActiveScanCooldown | null = null;
    let apiOptions: ApiServerOptions | undefined;
    const getLockAdapter = (): SelectionLockAdapter | undefined =>
      apiOptions?.workspace?.store
        ? selectionLockAdapter(apiOptions.workspace.store, { isJobBusy: id => apiOptions?.workspace?.service?.isJobBusy(id) ?? false, refreshRuns: () => apiOptions?.workspace?.service?.refreshRuns() })
        : undefined;
    const onboarding=createStoreOnboarding(db,repos);
    onboarding.recoverInterrupted();
    let scanPaused=false,scanPauseReason:string|null=null;
    const runOnboarding=async(scanEnabled:boolean)=>{
      if(workerAbort.signal.aborted&&!shouldStop()&&!maintenanceRequested(options.stateDir))workerAbort=new AbortController();
      workerActive=true;activeSlot=currentSlotAfterWake((options.now??(()=>new Date()))()).id;
      try{return await onboarding.runNext({
        verify:async(link,signal)=>{
          const transport=new ExtensionTransport(options.extensionId,options.secretHex,undefined,70_000,options.config.minNavigationGapMs??15_000,options.identity.buildHash,options.identity.candidateId);
          const abort=()=>{void transport.close();};signal.addEventListener('abort',abort,{once:true});
          try{await transport.start();if(signal.aborted)throw new StoreLinkError('interrupted');await waitForCollectorProfile(transport,options.stateDir);
            const result=await transport.requestChunk({key:'onboarding',url:link.url,shopId:link.shopId},0,1,null,options.config.pageTimeoutMs);
            if(result.access)throw new StoreLinkError(result.access);
            new ExtensionAdapter(transport,true).validateStrictResult({key:'onboarding',url:link.url,shopId:link.shopId??undefined,name:'onboarding',limit:50,traits:[]},0,result);
            const shopId=result.observedContext.shop.shopId;if(result.error&&result.error!=='none'||!shopId||!result.shopName||!result.observedContext.listingFound||!result.observedContext.sortConfirmed)throw new StoreLinkError('identity-unverified');
            await transport.requestControlledTabClose();return {shopId,name:result.shopName,url:link.url};
          }finally{signal.removeEventListener('abort',abort);await transport.close();}
        },
        scan:(store,operation,signal)=>runStoreFirstScan(db!,repos,options,store,operation,signal,getLockAdapter())
      },workerAbort.signal,scanEnabled);}finally{workerActive=false;activeSlot=null;}
    };
    const sendHeartbeat = () => {
      if (!process.connected || !process.env.V2_HEARTBEAT_TOKEN) return;
      // Liveness must not wait for business-state reads; the scan loop refreshes this snapshot.
      process.send?.({ type: 'runtime-heartbeat', pid: process.pid, token: process.env.V2_HEARTBEAT_TOKEN,
        state: scanPaused || pausedByOperator ? 'paused' : workerActive ? 'worker' : 'idle',
        reason: scanPauseReason }, () => {});
    };
    sendHeartbeat(); heartbeat = setInterval(sendHeartbeat, 5000);
    stopWatcher = setInterval(() => {
      if (shouldStop() || maintenanceRequested(options.stateDir) || (activeSlot && currentSlotAfterWake((options.now??(()=>new Date()))()).id!==activeSlot))workerAbort.abort();
    }, 250);
    let wake: (() => void) | undefined;
    const idle = options.onIdle ?? (() => new Promise<void>(resolve => {
      const timer = setTimeout(() => { wake = undefined; resolve(); }, 1000);
      wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
    }));
    if (options.api) {
      apiOptions = { db, repos, analyticsShutdownCause:()=>restoreRequested||maintenanceRequested(options.stateDir)?'maintenance':shouldStop()?'operator':'unknown', ...(options.contentRoot ? {contentRoot:options.contentRoot,warmAndroidServices:true} : {}), token: options.api.token, allowedOrigins: options.api.allowedOrigins,
        storeWake:()=>wake?.(),
        scanState:()=>({busy:workerActive||pausedByOperator||!!onboarding.sessionPause()||shouldStop()||maintenanceRequested(options.stateDir),now:(options.now??(()=>new Date()))().toISOString(),cooldown:activeCooldown}),
        commands: {
          resumeScanSession: body=>{
            const saved=repos.settings.get(`runtime:round-config:${body.roundId}`)?.value.config;
            const identity={...options.identity,configHash:saved?hashConfig(configSchema.parse(saved)):options.identity.configHash};
            const result=requestScanSessionResume(db!,repos,body,identity,(options.now??(()=>new Date()))().toISOString(),workerActive||pausedByOperator||!!onboarding.sessionPause()||shouldStop()||maintenanceRequested(options.stateDir));
            wake?.();return result;
          },
          retry: body => {
            const saved=repos.settings.get(`runtime:round-config:${body.roundId}`)?.value.config;
            const identity={...options.identity,configHash:saved?hashConfig(configSchema.parse(saved)):options.identity.configHash};
            const result=requestScanRetry(db!,repos,body,continuedScanIdentity(repos,body.roundId,identity),(options.now??(()=>new Date()))().toISOString(),workerActive||pausedByOperator||!!onboarding.sessionPause()||shouldStop()||maintenanceRequested(options.stateDir));
            wake?.();return result;
          },
          scan: () => {
            if (pausedByOperator || queueBlockedByPriorRound(repos) || onboarding.sessionPause()) throw new Error('Scan conflict: queue paused');
            const roundId = requestCurrentScan(db!, repos, currentSlotAfterWake((options.now ?? (() => new Date()))()), options.config, options.identity);
            wake?.(); return roundId;
          },
          pause: () => {
            const round = repos.rounds.latestNormal();
            if (!round || round.status === 'complete') throw new Error('Pause conflict: no active round');
            pausedByOperator = true;
            pauseQueue(db!, repos, round.roundId, 'operator-pause');
            if (workerActive) workerAbort.abort();
            wake?.(); return 'pausing';
          },
          resume: () => { throw new Error('Resume conflict: stop Host and use maintenance API after manual session check'); },
          restore: backupId => {
            if (!options.launchRestore || restoreRequested) throw new Error('Restore conflict or unavailable');
            const requestPath = join(options.stateDir, '.runtime-restore-request.json');
            const pending = `${requestPath}.${randomUUID()}.pending`;
            const stopPath = join(options.stateDir, '.runtime-stop');
            let requestLinked = false; let stopCreated = false;
            writeExclusiveJson(pending, { backupId, requestedAt: new Date().toISOString() });
            try {
              linkSync(pending, requestPath); requestLinked = true; syncFile(requestPath);
              writeExclusiveJson(stopPath, { reason: 'restore-request', requestedAt: new Date().toISOString() });
              stopCreated = true;
              options.launchRestore(backupId);
              restoreRequested = true; workerAbort.abort(); wake?.();
              return 'stopping-for-restore';
            } catch (error) {
              if (!restoreRequested) { if (requestLinked && existsSync(requestPath)) unlinkSync(requestPath); if (stopCreated && existsSync(stopPath)) unlinkSync(stopPath); }
              throw error;
            }
          },
        } };
      api = createApiServer(apiOptions);
      const address = await listenApi(api, { host: '127.0.0.1', port: options.api.port });
      const boundAddress = api.server.address();
      const apiPort = boundAddress && typeof boundAddress !== 'string' ? boundAddress.port : options.api.port;
      if (options.dashboard) dashboard = await startDashboard({ ...options.dashboard, ...(apiPort > 0 ? { apiPort } : {}), onFailure: () => workerAbort.abort() });
      options.onApiListening?.(address);
    }
    while (!shouldStop() && !restoreRequested && !maintenanceRequested(options.stateDir)) {
      dashboard?.assertHealthy();
      const slot = currentSlotAfterWake((options.now ?? (() => new Date()))());
      const prior = repos.rounds.latestNormal();
      if (prior) reconcileInterruptedJobs(db, repos, prior.roundId);
      if (prior && firstPassFinished(repos,prior.roundId))
        createSelectionService(db, repos, getLockAdapter()).arrange(prior.roundId, (options.now ?? (() => new Date()))().toISOString());
      const sessionPause=onboarding.sessionPause();
      scanPaused=queueBlockedByPriorRound(repos)||!!sessionPause;
      scanPauseReason=sessionPause??(prior?.status==='paused'?repos.jobs.listForRound(prior.roundId).find(j=>j.status==='paused')?.failureReason??null:null);
      const scanEnabled=(repos.settings.get('workspace:controls')?.value.desired as {scan?:boolean}|undefined)?.scan!==false;
      const plannedCount=planDailyStoreQueue(repos).todayStores.length;
      if(sessionPause){await idle();continue;}
      if(!pausedByOperator&&!queueBlockedByPriorRound(repos)&&(!scanEnabled||!plannedCount||!prior||prior.slot===slot.id&&!nextRunnableJob(repos,prior.roundId))){
        if(scanEnabled&&prior)onboarding.queueDailySupplement(prior,(options.now??(()=>new Date()))().toISOString());
        if(await runOnboarding(scanEnabled))continue;
      }
      if (pausedByOperator || queueBlockedByPriorRound(repos) || !plannedCount&&!(prior?.slot===slot.id&&nextRunnableJob(repos,prior.roundId)) || !scanEnabled) {
        await idle();
        continue;
      }
      // Completed facts retain their original lineage across a candidate restart.
      if (prior?.slot === slot.id && prior.status === 'complete') {
        await idle();
        continue;
      }
      let current: ReturnType<typeof prepareRuntimeRound>;
      try {
        current = inTransaction(db,()=>{
          const next=prepareRuntimeRound(db!, repos, selectRuntimeSlot(repos, slot), options.config, options.identity);
          if(prior?.slot && prior.slot!==slot.id)recordScanEvent(repos,{eventId:`rollover:${prior.roundId}:${slot.id}`,roundId:prior.roundId,jobId:null,attemptId:null,at:(options.now??(()=>new Date()))().toISOString(),level:'info',code:'new-slot',phase:'rollover',storeKey:null,detail:'worker-drained'});
          return next;
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Existing scheduled round has different lineage') {
          if (prior?.roundId) {
            recordScanEvent(repos, {
              eventId: `lineage-mismatch:${prior.roundId}:${options.identity.sourceHash}:${options.identity.configHash}`,
              roundId: prior.roundId, jobId: null, attemptId: null,
              at: (options.now ?? (() => new Date()))().toISOString(),
              level: 'warning', code: 'session-paused', phase: 'dispatch', storeKey: null, detail: 'lineage-mismatch',
            });
          }
          scanPaused = true;
          scanPauseReason = 'lineage-mismatch';
          sendHeartbeat();
          await idle();
          continue;
        }
        throw error;
      }
      reconcileInterruptedJobs(db, repos, current.roundId);
      const job = nextRunnableJob(repos, current.roundId);
      if (job) {
        let status: 'complete' | 'partial' | 'paused' | 'failed';
        if(workerAbort.signal.aborted&&!pausedByOperator&&!shouldStop()&&!maintenanceRequested(options.stateDir))workerAbort=new AbortController();
        activeSlot=slot.id;
        workerActive = true;
        try { status = await runWorkerAttempt(db, repos, { ...options, config: current.config, identity: current.identity }, current.roundId, job.jobId, workerAbort.signal); }
        catch (error) { if (error instanceof WorkerProcessFault) throw error;
          pauseQueue(db,repos,current.roundId,'dispatch-rejected');throw new WorkerProcessFault('Scan dispatch rejected'); }
        finally { workerActive = false; activeSlot=null; }
        if (pausedByOperator && repos.rounds.get(current.roundId)?.status !== 'complete') pauseQueue(db, repos, current.roundId, 'operator-pause');
        else if (pausedByOperator) pausedByOperator = false;
        else if (status === 'paused') pauseQueue(db, repos, current.roundId, repos.jobs.get(job.jobId)?.failureReason ?? 'access-denied');
        reconcileInterruptedJobs(db,repos,current.roundId);
        const nowIso = (options.now ?? (() => new Date()))().toISOString();
        if(firstPassFinished(repos,current.roundId) || (status==='complete'&&!scanFenceReason(repos))) {
          createSelectionService(db,repos,getLockAdapter()).arrange(current.roundId,nowIso,{allowPartialPass:!scanFenceReason(repos)});
        }
        const jobReason = repos.jobs.get(job.jobId)?.failureReason ?? null;
        const isSkipped = status === 'failed' && skippedScanStore(jobReason);
        const nextJob = nextRunnableJob(repos, current.roundId);
        if ((status === 'complete' || isSkipped) && nextJob && !pausedByOperator && !shouldStop() && !maintenanceRequested(options.stateDir)) {
          const policy = readScanPolicy(repos);
          const waitMs = sampleInterStoreCooldownMs(policy.cooldownMode);
          if (waitMs > 0) {
            const startedAt = new Date().toISOString();
            const endsAt = new Date(Date.now() + waitMs).toISOString();
            activeCooldown = { mode: policy.cooldownMode, totalMs: waitMs, startedAt, endsAt, nextStoreKey: nextJob.storeKey };
            await new Promise<void>(resolve => {
              const t = setTimeout(resolve, waitMs);
              const check = setInterval(() => {
                if (shouldStop() || pausedByOperator || maintenanceRequested(options.stateDir)) {
                  clearTimeout(t);
                  clearInterval(check);
                  resolve();
                }
              }, 100);
              t.unref?.();
              check.unref?.();
            });
            activeCooldown = null;
          }
        } else if (status === 'partial' || (status === 'failed' && !isSkipped) || status === 'paused') {
          await idle();
        }
      } else await idle();
    }
  } finally { clearInterval(heartbeat); clearInterval(stopWatcher); try {await dashboard?.close();} finally {try {await api?.close();} finally {try {db?.close();} finally {try {releaseProfile?.();} finally {try {releaseLegacyHost?.();} finally {releaseHost();}}}}} }
}

/** Sole-writer HTTP mode for a stopped Host; no browser profile lock or worker is acquired. */
export async function runMaintenanceApi(options: MaintenanceApiOptions, shouldStop: () => boolean = () => false): Promise<void> {
  assertNotRestoring(options.stateDir);
  if (ownerPid(options.stateDir, '.runtime-supervisor-owner.json')) throw new Error('Stop supervisor before maintenance API');
  if (!existsSync(options.databasePath)) throw new Error('Runtime database missing');
  const releaseHost = acquireLock(options.stateDir, '.runtime-host-owner.json');
  let db: SqliteDatabase | undefined;
  let api: FastifyInstance | undefined;
  let dashboard: Dashboard | undefined;
  try {
    assertNotRestoring(options.stateDir);
    db = openDatabase(options.databasePath);
    const repos = createRepositories(db);
    api = createApiServer({ db, repos, analyticsShutdownCause:()=> 'maintenance', ...(options.contentRoot ? {contentRoot:options.contentRoot,warmAndroidServices:true} : {}), token: options.api.token, allowedOrigins: options.api.allowedOrigins,
      commands: {
        scan: () => requestCurrentScan(db!, repos, currentSlotAfterWake((options.now ?? (() => new Date()))()), options.config, options.identity),
        pause: () => { throw new Error('Pause conflict: maintenance mode'); },
        resume: body => {
          manualResume(db!, repos, body.roundId, body.sessionEpoch, body.accountRef, body.profileRef);
          return 'resumed';
        },
      } });
    const address = await listenApi(api, { host: '127.0.0.1', port: options.api.port });
    if (options.dashboard) dashboard = await startDashboard(options.dashboard);
    options.onApiListening?.(address);
    while (!shouldStop() && !maintenanceRequested(options.stateDir)) {
      dashboard?.assertHealthy();
      await (options.onIdle ?? (() => new Promise<void>(resolve => setTimeout(resolve, 100))))();
    }
  } finally { try {await dashboard?.close();} finally {try {await api?.close();} finally {try {db?.close();} finally {releaseHost();}}} }
}
import { createSelectionService } from '../core/selection-service.js';
