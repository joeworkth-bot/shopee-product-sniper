import {inTransaction,type SqliteDatabase} from '../storage/database.js';
import type {Repositories,JobRecord,ScanEventRecord} from '../storage/repositories.js';
import type {RuntimeIdentity} from './jobs.js';
import {manualResume} from './jobs.js';
import {configSchema} from '../contracts.js';
import {hashConfig} from '../host.js';

const sessionReasons=new Set(['login-required','captcha-required','access-denied','all-scouts-exhausted']);
export interface ScanSessionResume {roundId:string;actionId:string;sessionChecked:true;expectedFence:string;expectedAttempts:number}
/** A checked continuation changes no historical round facts and is valid for one installed source. */
export function continuedScanIdentity(repos:Repositories,roundId:string,identity:RuntimeIdentity):RuntimeIdentity{
 const round=repos.rounds.get(roundId),continuation=repos.settings.get('runtime:session-continuation:'+roundId)?.value;
 return round&&typeof round.sourceHash==='string'&&continuation?.fromSourceHash===round.sourceHash&&continuation?.toSourceHash===identity.sourceHash?{...identity,sourceHash:round.sourceHash}:identity;
}
/** Record a checked autostart-refresh source continuation for an active unfenced current-day normal round without mutating round facts. */
export function acknowledgeRefreshedRoundSource(db:SqliteDatabase,repos:Repositories,identity:RuntimeIdentity,actionId:string,at=new Date().toISOString()):boolean{
 return inTransaction(db,()=>{
  const round=repos.rounds.latestNormal();
  const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at));
  if(!round||round.purpose!=='normal'||round.status==='complete'||!round.slot?.startsWith(date)||scanFenceReason(repos))return false;
  const saved=repos.settings.get(`runtime:round-config:${round.roundId}`)?.value.config;
  if(!saved)return false;
  const expected:RuntimeIdentity={...identity,configHash:hashConfig(configSchema.parse(saved))};
  if(Object.entries(expected).some(([k,v])=>k!=='sourceHash'&&round[k as keyof RuntimeIdentity]!==v)||round.sourceHash===identity.sourceHash)return false;
  repos.settings.set({key:'runtime:session-continuation:'+round.roundId,value:{fromSourceHash:round.sourceHash,toSourceHash:identity.sourceHash,at,actionId}});
  return true;
 });
}
/** Bind an explicit session check to the exact pause, never to a future challenge. */
export function requestScanSessionResume(db:SqliteDatabase,repos:Repositories,input:ScanSessionResume,identity:RuntimeIdentity,at=new Date().toISOString(),busy=false){
 return inTransaction(db,()=>{
  const round=repos.rounds.get(input.roundId),status=scanRecoveryStatus(repos,input.roundId,at,busy),payload=JSON.stringify(input),key='scan-session-action:'+input.actionId;
  const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at));
  if(input.sessionChecked!==true||!round||round.purpose!=='normal'||repos.rounds.latestNormal()?.roundId!==round.roundId||!round.slot?.startsWith(date)||!(/^[A-Za-z0-9_-]{8,128}$/).test(input.actionId)||Object.entries(identity).some(([k,v])=>k!=='sourceHash'&&round[k as keyof RuntimeIdentity]!==v))throw Error('Resume conflict: current-day session lineage required');
  const prior=repos.settings.get(key)?.value;
  if(prior){if(prior.payload!==payload)throw Error('Resume action conflict');return {accepted:true,roundId:round.roundId,actionId:input.actionId};}
  if(!status.canResume||status.fence!==input.expectedFence||status.resumeAttempts!==input.expectedAttempts)throw Error('Resume conflict: pause changed or runtime busy');
  // A checked continuation preserves original facts and records both installed sources.
  // The extension/config/account/profile/session/policy lineage above must still match.
  repos.settings.set({key:'runtime:session-continuation:'+round.roundId,value:{fromSourceHash:round.sourceHash,toSourceHash:identity.sourceHash,at,actionId:input.actionId}});
  manualResume(db,repos,round.roundId,identity.sessionEpoch,identity.accountRef,identity.profileRef);
  repos.settings.set({key,value:{payload}});
  recordScanEvent(repos,{eventId:'session-resume:'+input.actionId,roundId:round.roundId,jobId:null,attemptId:null,at,level:'info',code:'session-resume',phase:'manual-retry',storeKey:null,detail:'manual-retry'});
  return {accepted:true,roundId:round.roundId,actionId:input.actionId};
 });
}

const ordinaryReasons = new Set(['dom-changed','missing-listing','sort-unverified','wrong-page','navigation-failed',
 'time-budget','page-budget','timeout','network','network-error','worker-failed','worker-timeout','worker-exit','catalog-timeout']);
export function ordinaryScanFailure(reason: string | null | undefined): boolean {return !!reason && ordinaryReasons.has(reason);}
export function isScoutFailoverReason(reason: string | null | undefined): boolean {return reason === 'scout-captcha-failover';}
export function skippedScanStore(reason: string | null | undefined): boolean {return reason === 'no-extra-comm';}
const publicReasons=new Set([...ordinaryReasons,'no-extra-comm','captcha-required','login-required','setup-required','access-denied',
 'scout-captcha-failover','all-scouts-exhausted',
 'operator-pause','protocol-rejected','protocol-incomplete','dispatch-rejected','lineage-mismatch','limit-reached','end-of-results','empty-catalog',
 'first-pass','automatic-recovery','manual-retry','worker-drained']);
export function recordScanEvent(repos:Repositories,event:Omit<ScanEventRecord,'detail'>&{detail?:string|undefined}):void {
 // Persist only controlled reason codes, never provider text/exception/URLs/credentials.
 const detail=event.detail && publicReasons.has(event.detail)?event.detail:'unknown';
 repos.scanEvents.append({...event,detail});
}
interface Ledger {firstUsed:boolean;autoUsed:boolean;manualGrant:number;manualConsumed:number}
function ledger(repos:Repositories,job:JobRecord):Ledger {
 const count=repos.runtime.attemptCount(job.jobId),saved=repos.settings.get(`scan-ledger:${job.jobId}`)?.value;
 return {firstUsed: saved?.firstUsed===true || count>0 || job.status==='complete',
 autoUsed:saved?.autoUsed===true || (!saved && count>=2),manualGrant:Number(saved?.manualGrant??0),manualConsumed:Number(saved?.manualConsumed??0)};
}
export function orderedScanJobs(repos:Repositories,roundId:string):JobRecord[]{
 const jobs=repos.jobs.listForRound(roundId),config=repos.settings.get(`runtime:round-config:${roundId}`)?.value.config as {stores?:{key:string}[]}|undefined;
 const order=config?.stores?.map(s=>s.key);return order?jobs.sort((a,b)=>order.indexOf(a.storeKey)-order.indexOf(b.storeKey)):jobs;
}
export function scanFenceReason(repos:Repositories):string|null {
 const saved=repos.settings.get('runtime:scan-fence')?.value.reason;
 if(typeof saved==='string' && saved)return saved;
 const round=repos.rounds.latestNormal();if(!round)return null;
 const jobs=repos.jobs.listForRound(round.roundId);
 const unsafe=jobs.find(j=>(j.status==='paused'||(['partial','failed'].includes(j.status)&&!ordinaryScanFailure(j.failureReason)&&!skippedScanStore(j.failureReason)&&!isScoutFailoverReason(j.failureReason)))
  && !(Number(repos.settings.get(`runtime-resume-attempt:${j.jobId}`)?.value.attempt)>repos.runtime.attemptCount(j.jobId)));
 return unsafe?.failureReason??(unsafe?'unknown':round.status==='paused'?'account-paused':null);
}
export function firstPassFinished(repos:Repositories,roundId:string):boolean {
 const round=repos.rounds.get(roundId);if(round?.status==='complete')return true;
 const jobs=orderedScanJobs(repos,roundId);
 return jobs.length>0 && jobs.every(j=>ledger(repos,j).firstUsed && j.status!=='running');
}
type Phase='first-pass'|'automatic-recovery'|'manual-retry';
export function nextScanDispatch(repos:Repositories,roundId:string):{job:JobRecord;phase:Phase}|undefined {
 const round=repos.rounds.get(roundId);if(!round||round.status==='complete'||scanFenceReason(repos))return;
 const jobs=orderedScanJobs(repos,roundId);
 if(jobs.some(j=>j.status==='running'))return;
 const first=jobs.find(j=>!ledger(repos,j).firstUsed && (j.status==='queued'||(j.status==='partial'
  && Number(repos.settings.get(`runtime-resume-attempt:${j.jobId}`)?.value.attempt)>repos.runtime.attemptCount(j.jobId))));
 if(first)return {job:first,phase:'first-pass'};
 for(const job of jobs){
  if(!['failed','partial'].includes(job.status))continue;
  const l=ledger(repos,job),legacyManual=Number(repos.settings.get(`runtime-resume-attempt:${job.jobId}`)?.value.attempt)>repos.runtime.attemptCount(job.jobId);
  if(l.manualGrant>l.manualConsumed || legacyManual)return {job,phase:'manual-retry'};
  if(job.status==='partial'&&isScoutFailoverReason(job.failureReason))return {job,phase:'automatic-recovery'};
  if(!ordinaryScanFailure(job.failureReason))continue;
  if(l.firstUsed&&!l.autoUsed)return {job,phase:'automatic-recovery'};
 }
}
/** Must be committed in the same transaction as attempt creation, before opening any Worker. */
export function consumeScanDispatch(repos:Repositories,roundId:string,jobId:string,at=new Date().toISOString()):Phase {
 const choice=nextScanDispatch(repos,roundId);if(!choice||choice.job.jobId!==jobId)throw Error('Scan dispatch conflict');
 const l=ledger(repos,choice.job);l.firstUsed=true;
 if(choice.phase==='automatic-recovery'&&!isScoutFailoverReason(choice.job.failureReason))l.autoUsed=true;
 if(choice.phase==='manual-retry'){l.manualConsumed=l.manualGrant;repos.settings.set({key:`runtime-resume-attempt:${jobId}`,value:{attempt:0}});}
 repos.settings.set({key:`scan-ledger:${jobId}`,value:{...l,phase:choice.phase}});
 repos.runtime.setJobStatus(jobId,'partial',at,choice.job.failureReason);
 repos.runtime.setRoundStatus(roundId,'partial',at);
 recordScanEvent(repos,{eventId:`dispatch:${jobId}:${repos.runtime.attemptCount(jobId)+1}`,roundId,jobId,attemptId:null,at,
  level:'info',code:'dispatch',phase:choice.phase,storeKey:choice.job.storeKey,detail:choice.phase});
 return choice.phase;
}
export function finishScanQueue(repos:Repositories,roundId:string,at=new Date().toISOString()):void {
 const jobs=orderedScanJobs(repos,roundId);if(!jobs.length)return;
 const fence=scanFenceReason(repos);
 if(fence){repos.settings.set({key:'runtime:scan-fence',value:{reason:fence,roundId}});repos.runtime.setRoundStatus(roundId,'paused',at);
  recordScanEvent(repos,{eventId:`fence:${roundId}:${jobs.map(j=>repos.runtime.attemptCount(j.jobId)).join('-')}`,roundId,jobId:null,attemptId:null,at,level:'error',code:'account-pause',phase:'account-paused',storeKey:null,detail:fence});return;}
 if(jobs.every(j=>j.status==='complete'||skippedScanStore(j.failureReason)))repos.runtime.setRoundStatus(roundId,'complete',at);
 else if(nextScanDispatch(repos,roundId))repos.runtime.setRoundStatus(roundId,'running',at);
 else {
  repos.runtime.setRoundStatus(roundId,jobs.some(j=>j.status==='complete'||skippedScanStore(j.failureReason))?'partial':'failed',at);
  for(const job of jobs.filter(j=>['partial','failed'].includes(j.status)&&!skippedScanStore(j.failureReason)))recordScanEvent(repos,{eventId:`waiting:${job.jobId}:${repos.runtime.attemptCount(job.jobId)}`,
   roundId,jobId:job.jobId,attemptId:null,at,level:'warning',code:'waiting-manual',phase:'waiting-manual',storeKey:job.storeKey,detail:job.failureReason??undefined});
 }
}
export function scanRecoveryStatus(repos:Repositories,roundId:string,at=new Date().toISOString(),busy=false){
 const round=repos.rounds.get(roundId),jobs=orderedScanJobs(repos,roundId),fence=scanFenceReason(repos);
 const today=!!round?.slot?.startsWith(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at)));
 const choice=nextScanDispatch(repos,roundId),active=busy||!!choice||jobs.some(j=>j.status==='running');
 const running=jobs.find(j=>j.status==='running'),savedPhase=running?repos.settings.get(`scan-ledger:${running.jobId}`)?.value.phase:undefined;
 const runningPhase=running?(['first-pass','automatic-recovery','manual-retry'].includes(String(savedPhase))?String(savedPhase):'first-pass'):undefined;
 const eligible=jobs.filter(j=>['failed','partial'].includes(j.status)&&ordinaryScanFailure(j.failureReason)&&repos.stores.isActive(j.storeKey));
 const skipped=jobs.filter(j=>skippedScanStore(j.failureReason));
 return {phase:fence?'account-paused':runningPhase??choice?.phase??(round?.status==='complete'?'complete':'waiting-manual'),
  canResume:today&&!busy&&!!fence&&sessionReasons.has(fence)&&round?.status==='paused'&&repos.rounds.latestNormal()?.roundId===roundId&&jobs.some(j=>j.status==='paused')&&!jobs.some(j=>j.status==='running'||(['paused','failed','partial'].includes(j.status)&&(!j.failureReason||!sessionReasons.has(j.failureReason)&&!ordinaryScanFailure(j.failureReason)&&!skippedScanStore(j.failureReason)&&!isScoutFailoverReason(j.failureReason)))),
  resumeAttempts:jobs.reduce((n,j)=>n+repos.runtime.attemptCount(j.jobId),0),
  canRetry:today&&!fence&&!active&&eligible.length>0,retryStoreKeys:eligible.map(j=>j.storeKey),skippedStoreKeys:skipped.map(j=>j.storeKey),fence,
  completedStores:jobs.filter(j=>j.status==='complete').length,totalStores:jobs.length,
  autoRecoveryUsed:jobs.filter(j=>ledger(repos,j).autoUsed).map(j=>j.storeKey)};
}
export function requestScanRetry(db:SqliteDatabase,repos:Repositories,input:{roundId:string;storeKeys:string[];actionId:string},
 identity:RuntimeIdentity,at=new Date().toISOString(),busy=false){
 return inTransaction(db,()=>{
  const round=repos.rounds.get(input.roundId),status=scanRecoveryStatus(repos,input.roundId,at,busy);
  const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at));
  if(!round||round.purpose!=='normal'||!round.slot?.startsWith(date)||Object.entries(identity).some(([key,value])=>round[key as keyof RuntimeIdentity]!==value))throw Error('Retry conflict: current-day lineage required');
  if(!/^[A-Za-z0-9_-]{8,128}$/.test(input.actionId)||!input.storeKeys.length||new Set(input.storeKeys).size!==input.storeKeys.length)throw Error('Invalid retry action');
  const payload=JSON.stringify({roundId:input.roundId,storeKeys:[...input.storeKeys].sort()}),key=`scan-action:${input.actionId}`,prior=repos.settings.get(key)?.value.payload;
  if(prior){if(prior!==payload)throw Error('Retry action conflict');return {actionId:input.actionId,roundId:input.roundId,accepted:true};}
  if(!status.canRetry||input.storeKeys.some(key=>!status.retryStoreKeys.includes(key)))throw Error('Retry conflict: queue active, paused or ineligible store');
  for(const storeKey of input.storeKeys){const job=orderedScanJobs(repos,input.roundId).find(j=>j.storeKey===storeKey)!;const l=ledger(repos,job);l.manualGrant++;
   repos.settings.set({key:`scan-ledger:${job.jobId}`,value:{...l}});
   recordScanEvent(repos,{eventId:`manual:${input.actionId}:${storeKey}`,roundId:input.roundId,jobId:job.jobId,attemptId:null,at,level:'info',code:'manual-requested',phase:'manual-retry',storeKey,detail:'manual-retry'});
  }
  repos.settings.set({key,value:{payload}});repos.runtime.setRoundStatus(input.roundId,'partial',at);
  return {actionId:input.actionId,roundId:input.roundId,accepted:true};
 });
}
