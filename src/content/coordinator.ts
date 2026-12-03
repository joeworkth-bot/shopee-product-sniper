import {rolloverDailyProduction} from './daily-rollover.js';
import {hydratePromptJson} from './database.js';
import {bangkokDate} from '../core/use-events.js';
import {isPermanentlyFailed,assertNotPermanentlyFailed} from './permanent-failure.js';
import {ADAPTIVE_RECEIVE_POLICY} from './result-poll-policy.js';
import {productionInvocation,completeProductionInvocation,productionRetryWork} from '../analytics/events.js';
import {cleanupFailedMedia} from './failed-media.js';
import {AndroidQueue} from '../android/queue.js';
import {exhaustedNoVideoSnapshot,commitExhaustedNoVideo,noVideoCommand,validateNoVideo,commitNoVideo} from './no-video-result.js';
import {UploadRecovery} from '../android/recovery.js';
import {accountLimit,assertNoAccountLimit,markAccountLimit} from './account-limit.js';
import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {mkdir,readFile} from 'node:fs/promises';
import {dirname,join,sep} from 'node:path';
import {randomUUID} from 'node:crypto';
import {acquireLock,atomicJson} from '../files.js';
import type {ContentService} from './service.js';
import {RESULT_RECEIVE_DEADLINE_SECONDS,type ContentJob,type MetaRequest} from './contracts.js';
import {contained,digest,embedCoverIntoVideo,processShopeeVideoPost,registerVideo,saveImage,readCoverAsset,verifyVideo,nativeVideoFailure,originalProductImageUrl} from './media.js';
import {configFor,executionBlock,providerCapabilities} from './creative-config.js';
import {validateCompiled} from './compiler.js';
import {analysisKey,analysisPrompt,copyPrompt,parsedAnalysis,parseMetaJson,buildMetaPlan,metaDraft} from './meta-planner.js';
import {sha256,ctaText} from './copy-review.js';
import {ProductionSafetyError,type MetaRunner} from './meta-runner.js';
import {bundleOutputSchema} from './prompt-bundle.js';
import {prepareDirect,directProblems,directInputHash,acceptCaption,repairCaptionPrompt,validateDirectPrompt,cachedFileSha256,autopilotPlanCacheKey,applyAutopilotPlanToJob,plannedCaptionCheck,shopeeRetryRequireNoFace} from './direct.js';
import {buildAutopilotPlannerPrompt,isAutopilotPrompt,parseAutopilotProductPlan,parseAutopilotSettings,type AutopilotProductPlan} from './production-prompt-20261013.js';
import {dataWaiting,knownUnsent,prepareProductData,refreshProductEvidence,ProductDataPending,productDataReader} from './product-data.js';
import {noRecordedUnknownResult,exhaustedCaption,captionDeadlineRecorded,commitExhaustedUnknownRetry,exhaustibleUnknownRequest,isolatedRestoredRequest,reconcileOriginalRead,originalReadScheduled,originalReadIdentity,deferResult,deferredRequest,pendingRequest,identifiedMetaRequest,legacyScopedMetaWait} from './recovery.js';
import {managedChannels,channelControl,libraryCleared} from './lifecycle.js';
import {ProductionQueue} from './production-queue.js';
import {stalledRequest,originalReadActive} from './meta-inflight.js';
import {BrokerTransportFailure,PreAckCancellationUnconfirmed,createMetaBrokerRunner,provenUnsent} from './meta-broker.js';
import {confirmedMetaRefusalFailure,ProductionRecovery} from './production-recovery.js';
import {productionRetryReason} from './production-retry.js';
import {ProductionDrain} from './production-drain.js';
import {isolatedInterruptedRequest,INTERRUPTED_SEND_HOLD} from './recovery.js';
import {assignJobIndex} from './job-index.js';
import {STYLE_MARKER,parseStyleConfig,legacyHookOverlay} from './prompt-style-config.js';
import {buildRoundOnePrompt} from './round-one-template.js';
import {buildRoundTwoPrompt,planRoundOneResponse} from './round-one-plan.js';
import {countThaiSyllables} from './thai-syllables.js';
import {isShopeePromptStudio,parseShopeePromptStudio,resolveShopeeSpeechBudget} from './shopee-prompt-studio.js';
import {parseShopeePlan,renderShopeeMedia} from './shopee-turn-plan.js';
import {shopeeTurnDeadline} from './recovery.js';
interface TargetFilterSnapshot {batches:Map<string,string|undefined>;items:Map<string,Set<string>>}
const TRANSIENT_SYLLABLE_HOLD='ตรวจพยางค์ภาษาไทยไม่ได้';
class StaleMetaResult extends Error {}
class ResultIdentityConflict extends Error {}
export class ContentCoordinator {
  private batchState(id:string):string|undefined{return (this.service.store.db.prepare("SELECT json_extract(json,'$.state') state FROM batches WHERE id=?").get(id) as {state:string}|undefined)?.state;}
  private currentResult(job:ContentJob):boolean {
    const persisted=this.service.store.job(job.id),request=job.operationId?this.service.store.request(job.operationId):undefined;
    return !!persisted&&!['CANCELLED','FAILED'].includes(persisted.state)&&!isPermanentlyFailed(this.service.store,persisted.channelId,persisted.product.shopId+':'+persisted.product.itemId)&&persisted.operationId===job.operationId&&!!request&&request.status!=='FAILED'&&!request.resolution&&!this.service.store.db.prepare('SELECT 1 FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? AND revision>? LIMIT 1').get(job.batchId,job.channelId,job.product.shopId+':'+job.product.itemId,job.revision);
  }
  private supersededUnsentBlock(id:string):boolean {
    const s=this.service,j=s.getJob(id),hold=new ProductionRecovery(s.store).chain(id)?.holdReason;
    const promptChanged=j.error==='Prompt changed during attachment; no prompt was sent'&&hold===j.error;
    const continuationErrors=new Set(['Original conversation changed; no correction sent','Original conversation changed before send; no correction sent','Attached product/reference thumbnails were not verified','Prompt changed during attachment; no prompt was sent']);
    const isShopeeContinuation=!!j.studio&&isShopeePromptStudio(j.studio.template)&&(j.stage==='cover'||j.stage==='ugc')&&!!j.studio.shopeeParentRequestId&&continuationErrors.has(j.error??'');
    if(j.state!=='BLOCKED'||!j.studio||j.studio.conflict||s.isJobBusy(id)||j.videoAssetId||j.sceneAssetId||!j.operationId||s.getBatchState(j.batchId)==='PAUSED'||j.runId&&s.store.run(j.runId)?.state==='PAUSED')return false;
    const requests=(s.store.db.prepare('SELECT json FROM meta_requests WHERE job_id=?').all(id) as {json:string}[]).map(row=>hydratePromptJson<MetaRequest>(s.store.db,row.json));
    const hasNewer=!!s.store.db.prepare('SELECT 1 FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? AND revision>? LIMIT 1').get(j.batchId,j.channelId,j.product.shopId+':'+j.product.itemId,j.revision);
    if(!hasNewer||!noRecordedUnknownResult(s,j))return false;
    if(isShopeeContinuation&&(!hold||hold===j.error)){
      const currentReq=requests.find(r=>r.id===j.operationId);
      const stageRank=(stage:ContentJob['stage'])=>stage==='analysis'?1:stage==='cover'?2:stage==='ugc'?3:99;
      if(!currentReq||currentReq.jobId!==id||currentReq.stage!==j.stage||currentReq.status!=='BLOCKED'||currentReq.recovery?.scope==='account'||!j.conversationUrl)return false;
      const priorRequests=requests.filter(r=>r.id!==j.operationId);
      if(!priorRequests.length||priorRequests.some(r=>r.jobId!==id||r.status!=='COMPLETED'||stageRank(r.stage)>=stageRank(j.stage)||r.checkpoint?.conversationUrl!==j.conversationUrl))return false;
      const persistedCheckpoint=j.checkpoint;
      try{s.hydrateCheckpoint(j);}catch{return false;}
      if(j.conversationUrl!==priorRequests[0]!.checkpoint?.conversationUrl)return false;
      return [{cp:persistedCheckpoint,requestId:j.operationId},{cp:j.checkpoint,requestId:j.operationId},{cp:currentReq.checkpoint,requestId:currentReq.id}].every(({cp,requestId})=>!!cp&&cp.sendAttempted===false&&cp.blockedCode==='META_INPUT'&&!cp.inputConflict&&!cp.identityBound&&(!cp.conversationUrl||cp.conversationUrl===priorRequests[0]!.checkpoint?.conversationUrl)&&!cp.downloadedPath&&!cp.textPath&&!cp.completed&&!cp.completedInvalid&&(cp.jobId===undefined||cp.jobId===id)&&(cp.requestId===undefined||cp.requestId===requestId)&&(cp.stage===undefined||cp.stage===j.stage)&&(cp.parentRequestId===undefined||cp.parentRequestId===j.studio!.shopeeParentRequestId));
    }
    if(hold&&!promptChanged)return false;
    if(!requests.some(r=>r.id===j.operationId)||requests.some(r=>r.jobId!==id||r.stage!==j.stage||r.recovery?.scope==='account'))return false;
    const persistedCheckpoint=j.checkpoint,persistedConversation=j.conversationUrl;
    try{s.hydrateCheckpoint(j);}catch{return false;}
    if(persistedConversation||j.conversationUrl||[{cp:persistedCheckpoint,requestId:j.operationId},{cp:j.checkpoint,requestId:j.operationId},...requests.map(r=>({cp:r.checkpoint,requestId:r.id}))].some(({cp,requestId})=>!cp||cp.sendAttempted!==false||(promptChanged?cp.blockedCode!=='META_INPUT':!!cp.blockedCode)||cp.inputConflict||cp.identityBound||cp.conversationUrl||cp.downloadedPath||cp.textPath||cp.completed||cp.completedInvalid||cp.jobId!==undefined&&cp.jobId!==id||cp.requestId!==undefined&&cp.requestId!==requestId||cp.stage!==undefined&&cp.stage!==j.stage))return false;
    return knownUnsent(s,j);
  }
  private pausedBeforeEnterBlock(id:string):boolean {
    const s=this.service,j=s.getJob(id),chain=new ProductionRecovery(s.store).chain(id);
    if(j.state!=='BLOCKED'||!j.studio||j.studio.conflict||s.isJobBusy(id)||j.videoAssetId||j.sceneAssetId||!j.operationId||j.submissions>0||j.checkpoint?.sendAttempted||j.conversationUrl||j.error!=='Submission paused before Enter; original checkpoint retained'||chain&&chain.holdReason!==j.error)return false;
    const r=s.store.request(j.operationId);
    if(!r||r.jobId!==id||r.stage!==j.stage||r.status!=='RESERVED'||r.recovery?.scope==='account'||r.checkpoint?.sendAttempted||r.checkpoint?.conversationUrl||r.checkpoint?.identityBound)return false;
    try{s.hydrateCheckpoint(j);}catch{return false;}
    return !j.checkpoint?.sendAttempted&&!j.conversationUrl&&!j.checkpoint?.conversationUrl&&knownUnsent(s,j)&&noRecordedUnknownResult(s,j);
  }
  private isolatedHeldBlock(id:string):boolean {
    const s=this.service,j=s.getJob(id),chain=new ProductionRecovery(s.store).chain(id);
    if(j.state!=='BLOCKED'||!j.studio||j.studio.conflict||s.isJobBusy(id)||j.videoAssetId||j.sceneAssetId||!j.operationId||!chain?.holdReason||chain.holdReason!==j.error||s.getBatchState(j.batchId)==='PAUSED'||j.runId&&s.store.run(j.runId)?.state==='PAUSED')return false;
    const r=s.store.request(j.operationId);
    if(!r||r.jobId!==id||r.stage!==j.stage||r.status!=='BLOCKED'||r.recovery?.scope==='account')return false;
    const persistedCp=j.checkpoint;
    try{s.hydrateCheckpoint(j);}catch{return false;}
    return [persistedCp,j.checkpoint,r.checkpoint].every(cp=>!!cp&&cp.jobId===id&&cp.requestId===r.id&&cp.stage===j.stage&&cp.sendAttempted===false&&cp.blockedCode==='META_INPUT'&&!cp.inputConflict&&!cp.identityBound&&!cp.downloadedPath&&!cp.textPath&&!cp.completed&&!cp.completedInvalid);
  }
  private pendingRequests():MetaRequest[]{return (this.service.store.db.prepare("SELECT json FROM meta_requests WHERE status IN ('SUBMITTING','SUBMITTED','WAITING') ORDER BY rowid").all() as {json:string}[]).map(r=>hydratePromptJson<MetaRequest>(this.service.store.db,r.json)).filter(r=>!isolatedInterruptedRequest(this.service,r));}
  private targetHeld(j:ContentJob,snapshot?:TargetFilterSnapshot):boolean{
    if(j.checkpoint?.sendAttempted||j.submissions>0||j.videoAssetId||j.sceneAssetId)return false;
    const source=()=> (this.service.store.db.prepare('SELECT daily_set_id FROM batches WHERE id=?').get(j.batchId) as {daily_set_id:string}|undefined)?.daily_set_id;
    if(snapshot&&!snapshot.batches.has(j.batchId))snapshot.batches.set(j.batchId,source());
    const setId=snapshot?snapshot.batches.get(j.batchId):source();
    if(!setId||!this.service.repos.dailyItems.contains(setId,j.product.shopId,j.product.itemId))return false;
    if(snapshot){if(!snapshot.items.has(setId))snapshot.items.set(setId,new Set(this.service.repos.dailyItems.listForSet(setId).filter(i=>i.status!=='removed').map(i=>i.dailyItemId)));return !snapshot.items.get(setId)!.has(j.product.dailyItemId);}
    return !this.service.repos.dailyItems.listForSet(setId).some(i=>i.dailyItemId===j.product.dailyItemId&&i.status!=='removed');
  }
  private rolloverDay:string|null=null;private rolloverBrokerError:string|null=null;
  private busy=false;private closing=false;private controller=new AbortController();
  private timer:ReturnType<typeof setTimeout>|undefined;private operation:Promise<void>|undefined;
  /** Alternates check/submit after every executed step. A fresh coordinator checks an already due original request first. */
  private preferRecovery=true;
  private polling=false;
  private accountRelease:(()=>void)|undefined;
  readonly queue:ProductionQueue;
  runner:MetaRunner;
  private readonly defaultRunner:boolean;private readonly runnerFactory:(()=>MetaRunner)|undefined;private readonly autopilotPlannerEnabled:boolean;private runnerClosed=false;private runnerNeedsReset=false;
  private readonly operatorJobId:string|undefined;
  ownershipError:string|null=null;
  recoveryError:string|null=null;
  constructor(readonly service:ContentService,runner?:MetaRunner,options:{queue?:ProductionQueue;runnerFactory?:()=>MetaRunner;autopilotPlanner?:boolean;operatorJobId?:string}={}){this.operatorJobId=options.operatorJobId;this.runnerFactory=options.runnerFactory;this.queue=options.queue??new ProductionQueue(service.store);this.defaultRunner=!runner;this.autopilotPlannerEnabled=options.autopilotPlanner??!runner;this.runner=runner??this.newBroker();}
  private scopedJobId():string|undefined{
    return this.operatorJobId ? new ProductionRecovery(this.service.store).chain(this.operatorJobId)?.activeJobId??this.operatorJobId : undefined;
  }
  private inScope(id:string):boolean{
    if(!this.operatorJobId)return true;
    const controls=this.service.repos.settings.get('workspace:controls')?.value;
    return controls?.state==='applied'&&(controls.desired as {production?:boolean}|undefined)?.production===false&&id===this.scopedJobId();
  }
  private brokerReplacements:number[]=[];
  private newBroker():MetaRunner{return createMetaBrokerRunner({logPath:join(this.service.root,'state','diagnostics','meta-broker.log')});}
  private pruneBrokerReplacements(now=Date.now()):void{this.brokerReplacements=this.brokerReplacements.filter(t=>now-t<10*60_000);}
  private accountRequestFenced():boolean{const idx=this.service.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='meta_request_fence_projection'").get()?'INDEXED BY meta_request_fence_projection':'';return (this.service.store.db.prepare(`SELECT json_extract(r.json,'$.recovery') json FROM meta_requests r ${idx} WHERE json_extract(r.json,'$.recovery.scope')='account'`).all() as {json:string}[]).some(row=>{const recovery=JSON.parse(row.json) as NonNullable<MetaRequest['recovery']>;return recovery.exhausted&&!recovery.manual;});}
  /** A dead broker process (exit, timeout, spawn error) is replaced by a fresh one, at most 3 times in 10 minutes. CAPTCHA/session fences stay manual. */
  private async replaceBroker():Promise<boolean>{
    const now=Date.now();this.pruneBrokerReplacements(now);
    if(this.closing||!this.runner.accountBroker||(!this.defaultRunner&&!this.runnerFactory)||typeof this.runner.close!=='function')return false;if(this.brokerReplacements.length>=3){try{await this.runner.close();this.runnerNeedsReset=false;}finally{this.accountRelease?.();this.accountRelease=undefined;this.runnerClosed=true;}return false;}
    this.brokerReplacements.push(now);
    try{await this.runner.close();this.runnerNeedsReset=false;}finally{this.accountRelease?.();this.accountRelease=undefined;this.runner=this.runnerFactory?this.runnerFactory():this.newBroker();this.runnerClosed=false;}
    return true;
  }
  /** A request that was never sent (no durable send, no submission, no conversation) must not stay pending: it would halt admission for the whole account. */
  private repairUnsentRequests():void{
    const s=this.service;if(!this.runner.accountBroker)return;
    for(const r of this.pendingRequests()){
      if(!this.inScope(r.jobId)||r.checkpoint?.sendAttempted||r.recovery?.scope==='account')continue;
      const job=s.store.job(r.jobId);
      if(!job||job.operationId!==r.id||s.isJobBusy(job.id))continue;
      if(r.status==='SUBMITTING'&&job.state==='BLOCKED'&&job.error==='Submission paused before Enter; original checkpoint retained'&&!job.checkpoint?.dispatchCompletedAt&&!job.conversationUrl&&!job.checkpoint?.conversationUrl){
        const cpPath=join(s.outputPath(job),`${job.stage}-checkpoint.json`);
        if(r.checkpoint&&existsSync(contained(s.root,cpPath)))atomicJson(contained(s.root,cpPath),r.checkpoint);
        job.checkpoint=r.checkpoint??null;job.submissions=0;s.saveJob(job);
        r.status='RESERVED';r.updatedAt=new Date().toISOString();s.store.putRequest(r);
        continue;
      }
      if(!['NEEDS_FIX','BLOCKED'].includes(job.state)||job.submissions>0||job.checkpoint?.sendAttempted||job.conversationUrl)continue;
      try{s.hydrateCheckpoint(job);}catch{continue;}
      if(job.submissions>0||job.checkpoint?.sendAttempted||job.conversationUrl||job.checkpoint?.conversationUrl)continue;
      r.status='BLOCKED';r.updatedAt=new Date().toISOString();s.store.putRequest(r);
    }
  }
  private legacyScopedWait(r:MetaRequest):boolean{return legacyScopedMetaWait(r);}
  private suppressedIdentifiedWait(r:MetaRequest):boolean{if(r.status!=='WAITING'||!identifiedMetaRequest(r)||r.recovery?.scope!=='job'||r.recovery.manual||originalReadActive(r))return false;const j=this.service.store.job(r.jobId);return !j||this.service.generationSuppressed(j);}
  private hasRunnableWork():boolean{
    const s=this.service,rows=s.store.db.prepare("SELECT id,batch_id batchId,channel_id channelId,json_extract(json,'$.runId') runId,json_extract(json,'$.stage') stage,json_extract(json,'$.videoAssetId') videoAssetId,json_extract(json,'$.checkpoint.sendAttempted') sendAttempted FROM jobs WHERE state IN ('QUEUED','PREPARING')").all() as {id:string;batchId:string;channelId:string;runId:string|null;stage:ContentJob['stage'];videoAssetId:string|null;sendAttempted:number|null}[];
    if(!rows.length)return false;
    const managed=managedChannels(s.store),targets:TargetFilterSnapshot={batches:new Map(),items:new Map()};
    return rows.some(r=>{
      if(!this.inScope(r.id)||s.isJobBusy(r.id)||this.batchState(r.batchId)==='PAUSED'||!r.runId||s.store.run(r.runId)?.state!=='RUNNING')return false;
      if(managed&&channelControl(s.store,r.channelId).state!=='ACTIVE')return false;
      const job=s.getJob(r.id);
      if(this.targetHeld(job,targets)||s.generationSuppressed(job))return false;
      const inFlightCaption=r.stage==='caption'&&!!r.videoAssetId;
      return !!(r.sendAttempted||inFlightCaption)||!this.queue.bindingHeld(job);
    });
  }
  private async releaseIdleSession():Promise<void>{if(!this.accountRelease)return;this.pruneBrokerReplacements();const s=this.service,pending=this.pendingRequests().filter(r=>!this.legacyScopedWait(r)&&!this.suppressedIdentifiedWait(r)&&!isolatedRestoredRequest(s,r)&&!captionDeadlineRecorded(s,r)),manual=pending.some(r=>!r.checkpoint?.identityBound),paused=pending.every(r=>{const row=s.store.db.prepare('SELECT batch_id FROM jobs WHERE id=?').get(r.jobId) as {batch_id:string}|undefined;if(!row)throw Error('Job not found');return this.batchState(row.batch_id)==='PAUSED';});const productionOff=(s.repos.settings.get('workspace:controls')?.value.desired as {production?:boolean}|undefined)?.production===false;const keepWarm=!this.runnerNeedsReset&&!this.closing&&!s.accountQuarantined()&&!accountLimit(s.store)?.active&&!this.accountRequestFenced()&&this.brokerReplacements.length<3&&(pending.length&&!manual&&!paused||!pending.length&&!new ProductionRecovery(s.store,s.repos).status().stop&&!productionOff&&this.hasRunnableWork());if(keepWarm)return;const fenced=s.accountQuarantined()||!!accountLimit(s.store)?.active||this.accountRequestFenced()||this.brokerReplacements.length>=3;try{await this.runner.close?.();this.runnerClosed=true;this.runnerNeedsReset=false;}finally{this.accountRelease();this.accountRelease=undefined;if((this.defaultRunner||this.runnerFactory)&&!this.closing&&!fenced){this.runner=this.runnerFactory?this.runnerFactory():this.newBroker();this.runnerClosed=false;}}}
  private lastIdleStamp='';
  private lastIdleCheckedAt=0;
  private nextIdleDueAt=Number.POSITIVE_INFINITY;
  private idleStamp(nowIso:string):string{
   const s=this.service,db=s.store.db,day=bangkokDate(nowIso);
   const targetRev=s.repos.settings.get('workspace:target')?.value;
   const controlsRev=s.repos.settings.get('workspace:controls')?.value;
   const latestRound=s.repos.rounds.latestNormal();
   const dailySet=s.repos.dailySets.getByDate(day);
   return [
    db.pragma('data_version',{simple:true}),
    (db.prepare('SELECT total_changes() c').get() as {c:number}).c,
    day,
    this.rolloverDay??'',
    this.preferRecovery?1:0,
    this.runnerClosed?1:0,
    this.runnerNeedsReset?1:0,
    targetRev?.revision??0,targetRev?.state??'',
    controlsRev?.revision??0,controlsRev?.state??'',
    latestRound?.roundId??'',latestRound?.status??'',
    dailySet?.dailySetId??'',dailySet?.revision??0,
   ].join(':');
  }
  start():void{
    this.service.recoverInterrupted();
    this.timer=setInterval(()=>{if(this.closing||this.busy||this.polling)return;this.polling=true;this.operation=(async()=>{try{if(!this.closing)await this.tick(true,true);this.recoveryError=null;}catch(error){this.recoveryError=('Content worker needs attention: '+(error instanceof Error?error.message:'Worker interrupted')).slice(0,1000);}finally{this.polling=false;}})();},1500);this.timer.unref();
  }
  async stop():Promise<void>{this.closing=true;if(this.timer)clearInterval(this.timer);this.controller.abort();try{await this.runner.close?.();await this.operation;}finally{this.accountRelease?.();this.accountRelease=undefined;}}
  async tick(releaseCompleted=this.queue.managed(),fromTimer=false):Promise<void>{
    const checkNowMs=Date.now();
    if(fromTimer&&!this.busy&&!this.closing&&!this.service.preparing.size&&!this.service.hasBusyJob()){
     const stamp=this.idleStamp(new Date(checkNowMs).toISOString());
     if(stamp===this.lastIdleStamp&&checkNowMs-this.lastIdleCheckedAt<30000&&checkNowMs<this.nextIdleDueAt)return;
    }
    this.lastIdleStamp='';
    const recovery=new ProductionRecovery(this.service.store,this.service.repos);recovery.reconcileStop();
    const drain=new ProductionDrain(this.service.store,this.service.repos);drain.rememberControls();drain.observeUploadStop();drain.reconcile();
    if(this.service.repos.settings.get('workspace:target')?.value.state==='applying'||this.service.repos.settings.get('workspace:controls')?.value.state==='applying')return;
    if(this.busy||this.closing)return;const s=this.service,now=new Date().toISOString(),day=bangkokDate(now);if(!rolloverDailyProduction(s,now))return;
    if(this.rolloverBrokerError)return;
    if(this.rolloverDay!==day){const rollover=s.store.cached<{unknownCount:number}>('production-rollover:'+day);if(rollover?.unknownCount&&this.accountRelease){if(!this.runner.accountBroker||typeof this.runner.close!=='function'||!this.defaultRunner&&!this.runnerFactory){this.ownershipError='ปิด Meta session เดิมก่อนเริ่มงานข้ามวัน';return;}this.busy=true;try{await this.runner.close();this.accountRelease?.();this.accountRelease=undefined;this.runner=this.runnerFactory?this.runnerFactory():this.newBroker();this.runnerClosed=false;}catch(error){this.rolloverBrokerError=error instanceof Error?error.message:'ปิด Meta session เดิมไม่สำเร็จ';this.ownershipError=this.rolloverBrokerError;return;}finally{this.busy=false;}}this.rolloverDay=day;}
    if(releaseCompleted)await s.releaseCompleted(this.scopedJobId());if(bangkokDate(new Date().toISOString())!==day)return;this.refreshWaitingData();this.repairUnsentRequests();this.reconcileOriginalReads();this.finishExhaustedUnknownRequests();this.finishExhaustedAnalysis();await this.finishExhaustedNoVideo();if(bangkokDate(new Date().toISOString())!==day)return;await this.finishExhaustedCaption();if(bangkokDate(new Date().toISOString())!==day)return;for(const c of recovery.chains(['failed']))if(this.inScope(c.activeJobId)&&!s.isJobBusy(c.activeJobId)&&!s.store.cached<{completedAt?:string|null}>('failed-media-cleanup:'+c.activeJobId)?.completedAt){try{cleanupFailedMedia(s,c.activeJobId);}catch(error){s.store.cache('failed-media-error:'+c.activeJobId,{reason:error instanceof Error?error.message:'Cleanup failed',at:new Date().toISOString()});}}await this.reconcileProduction();if(bangkokDate(new Date().toISOString())!==day)return;s.refreshRuns();
    if(s.accountQuarantined()||accountLimit(s.store)?.active){await this.releaseIdleSession();return;}
    this.pruneBrokerReplacements();
    if(this.runnerClosed&&!this.accountRequestFenced()&&this.brokerReplacements.length<3&&(this.defaultRunner||this.runnerFactory)){this.runner=this.runnerFactory?this.runnerFactory():this.newBroker();this.runnerClosed=false;}
    if(this.runnerClosed)return;
    const broker=!!this.runner.accountBroker,identified=identifiedMetaRequest;
    const targetSnapshot:TargetFilterSnapshot={batches:new Map(),items:new Map()};
    const queueGuards={supersededUnsent:(job:ContentJob)=>this.supersededUnsentBlock(job.id),isBusy:(id:string)=>s.isJobBusy(id),held:(job:ContentJob)=>!!recovery.chain(job.id)?.holdReason||this.targetHeld(job,targetSnapshot)||s.generationSuppressed(job),productionRecovery:true};
    this.queue.reconcile(queueGuards);
    const allPending=this.pendingRequests(),pending=allPending.filter(r=>!isolatedRestoredRequest(s,r)&&!captionDeadlineRecorded(s,r)),waiting=s.store.db.prepare(`SELECT id,json_extract(json,'$.operationId') operation_id FROM jobs WHERE state IN ('WAITING','SUBMITTED','BLOCKED') AND (json_extract(json,'$.studio') IS NULL OR json_extract(json,'$.operationId') IS NOT NULL) AND NOT (COALESCE(json_extract(json,'$.studio.dataCheck.status'),'verified')<>'verified' AND COALESCE(json_extract(json,'$.checkpoint.sendAttempted'),0)=0 AND COALESCE(json_extract(json,'$.submissions'),0)=0)`).all() as {id:string;operation_id:string|null}[];
    if(pending.some(r=>!deferredRequest(r)&&!(broker&&identified(r)))||waiting.some(j=>{const r=j.operation_id?s.store.request(j.operation_id):undefined;return !(r&&j.id===r.jobId&&isolatedInterruptedRequest(s,r))&&!(broker&&identified(r))&&!this.supersededUnsentBlock(j.id)&&!this.pausedBeforeEnterBlock(j.id)&&!this.isolatedHeldBlock(j.id);}))return;
    const idx=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
    const runnable=new Map((s.store.db.prepare(`SELECT id,batch_id,channel_id,revision,state,json_extract(json,'$.stage') stage,json_extract(json,'$.product.shopId') shop_id,json_extract(json,'$.product.itemId') item_id,json_extract(json,'$.product.dailyItemId') daily_item_id,json_extract(json,'$.product.rank') rank,json_extract(json,'$.product.title') title,json_extract(json,'$.product.imageUrl') image_url,json_extract(json,'$.product.productUrl') product_url,json_extract(json,'$.product.claims') claims,json_extract(json,'$.channel.name') channel_name,json_extract(json,'$.channel.deviceId') device_id,json_extract(json,'$.channel.publishingAccountId') account_id,json_extract(json,'$.createdAt') created_at,json_extract(json,'$.runId') run_id,json_extract(json,'$.submissions') submissions,json_extract(json,'$.operationId') operation_id,json_extract(json,'$.videoAssetId') video_asset_id,json_extract(json,'$.sceneAssetId') scene_asset_id,json_extract(json,'$.studio') IS NOT NULL has_studio,json_extract(json,'$.checkpoint.sendAttempted') send_attempted,json_extract(json,'$.checkpoint') IS NOT NULL has_checkpoint FROM jobs ${idx} WHERE state IN ('QUEUED','PREPARING')`).all() as {id:string;batch_id:string;channel_id:string;revision:number;state:ContentJob['state'];stage:ContentJob['stage'];shop_id:string;item_id:string;daily_item_id:string;rank:number;title:string;image_url:string|null;product_url:string;claims:string|null;channel_name:string;device_id:string|null;account_id:string|null;created_at:string;run_id:string|null;submissions:number;operation_id:string|null;video_asset_id:string|null;scene_asset_id:string|null;has_studio:number;send_attempted:number|null;has_checkpoint:number}[]).map(r=>[r.id,{id:r.id,batchId:r.batch_id,channelId:r.channel_id,revision:r.revision,state:r.state,stage:r.stage,product:{shopId:r.shop_id,itemId:r.item_id,dailyItemId:r.daily_item_id,rank:r.rank,title:r.title,imageUrl:r.image_url,productUrl:r.product_url,claims:r.claims?JSON.parse(r.claims) as ContentJob['product']['claims']:[]},channel:{name:r.channel_name,deviceId:r.device_id,publishingAccountId:r.account_id},createdAt:r.created_at,runId:r.run_id??undefined,submissions:r.submissions,operationId:r.operation_id??undefined,videoAssetId:r.video_asset_id,sceneAssetId:r.scene_asset_id,...(r.has_studio?{studio:{} as ContentJob['studio']}:{}),checkpoint:r.has_checkpoint?{sendAttempted:!!r.send_attempted} as ContentJob['checkpoint']:null} as ContentJob]));
    const managed=managedChannels(s.store),activeChannel=new Map<string,boolean>(),isChannelActive=(channelId:string)=>{let v=activeChannel.get(channelId);if(v===undefined){v=!managed||channelControl(s.store,channelId).state==='ACTIVE';activeChannel.set(channelId,v);}return v;},runs=s.store.runs().filter(r=>r.state==='RUNNING'&&!s.preparing.has(r.batchId)&&this.batchState(r.batchId)!=='PAUSED').map(r=>({...r,jobIds:r.jobIds.filter(id=>this.inScope(id)&&runnable.has(id)&&isChannelActive(runnable.get(id)!.channelId))}));
    // Synchronous admission scan only. paused() and the final pre-provider guard
    // deliberately read current membership again after any asynchronous work.
    const loadedJobs=new Map<string,ContentJob>(),getFullJob=(id:string)=>{let j=loadedJobs.get(id);if(!j){j=s.getJob(id);loadedJobs.set(id,j);}return j;},getRunnableJob=(id:string)=>runnable.get(id)??getFullJob(id);for(const r of runs)r.jobIds=r.jobIds.filter(id=>!this.targetHeld(getRunnableJob(id),targetSnapshot));
    const stopping=!!recovery.status().stop,productionOff=(s.repos.settings.get('workspace:controls')?.value.desired as {production?:boolean}|undefined)?.production===false;
    const uploadRecovery=new UploadRecovery(s.store),phoneHeld=new Map<string,boolean>(),isPhoneHeld=(deviceId:string)=>{let h=phoneHeld.get(deviceId);if(h===undefined){h=uploadRecovery.phone(deviceId).held;phoneHeld.set(deviceId,h);}return h;},bindingHeld=new Map<string,boolean>(),isBindingHeld=(j:ContentJob,ignorePause:boolean)=>{const k=`${j.channelId}\0${j.channel.deviceId??''}\0${j.channel.publishingAccountId??''}\0${ignorePause?1:0}`;let v=bindingHeld.get(k);if(v===undefined){v=this.queue.bindingHeld(j,ignorePause);bindingHeld.set(k,v);}return v;},inFlightCaption=(j:ContentJob)=>j.stage==='caption'&&!!j.videoAssetId,allowDrain=(j:ContentJob)=>(drain.contains(j.id)&&drain.allows(getFullJob(j.id)))||inFlightCaption(j);let candidates=runs.flatMap(r=>r.jobIds.map(id=>getRunnableJob(id)).filter(j=>j.runId===r.id&&['QUEUED','PREPARING'].includes(j.state)&&(!(stopping||productionOff)||allowDrain(j)||!!this.operatorJobId&&!stopping)&&!s.generationSuppressed(j)&&!s.isJobBusy(j.id)&&!(!(j.checkpoint?.sendAttempted||inFlightCaption(j))&&isBindingHeld(j,allowDrain(j)&&isPhoneHeld(j.channel.deviceId??'')))));
    // A configured production retry is the next step of the same logical
    // product, not a new queue item. Never admit an ordinary product while an
    // activated video retry is still preparing or waiting for admission.
    const retryJobs=new Set(recovery.chains(['active']).filter(c=>c.retriesUsed>0&&c.reservation?.kind==='video'&&c.reservation.state==='activated').map(c=>c.activeJobId));
    if(candidates.some(j=>retryJobs.has(j.id)))candidates=candidates.filter(j=>retryJobs.has(j.id));
    const dataAt=new Date().toISOString(),readData=productDataReader(s.repos,dataAt);
    for(let i=candidates.length-1;i>=0;i--){const c=candidates[i]!;if(c.studio&&knownUnsent(s,c)&&!readData(c.product).observation&&!prepareProductData(s,getFullJob(c.id),dataAt,readData)){this.queue.settle(c.id);candidates.splice(i,1);}}
    const run=runs.find(r=>candidates.some(j=>j.runId===r.id));
    const unknown=broker&&pending.some(r=>!identified(r)&&!this.legacyScopedWait(r));
    // The owner-chosen N (queue settings) is the only cap on the account broker: Meta requests in flight, read from the database (the legacy per-channel runner keeps deferring and moving on). A bound request whose result checks are exhausted no longer counts.
    const room=!broker||pending.filter(r=>!stalledRequest(r)&&!this.legacyScopedWait(r)&&!this.suppressedIdentifiedWait(r)).length<this.queue.settings().value.concurrency;
    const due=allPending.filter(r=>this.inScope(r.jobId)&&deferredRequest(r)&&r.recovery?.nextCheckAt&&Date.parse(r.recovery.nextCheckAt)<=Date.now()&&(!r.recovery.exhausted||r.recovery.manual||originalReadScheduled(r))).sort((a,b)=>(unknown?Number(identified(a))-Number(identified(b)):0)||Date.parse(a.recovery!.nextCheckAt!)-Date.parse(b.recovery!.nextCheckAt!)).find(r=>{const j=s.getJob(r.jobId),own=j.runId?s.store.run(j.runId):undefined;return (!originalReadScheduled(r)||this.canFinishNoVideo(j)&&originalReadIdentity(j,r))&&(!s.generationSuppressed(j)||r.recovery?.manual===true&&j.checkpoint?.sendAttempted===true)&&(r.recovery?.manual||!(stopping||productionOff)||drain.allows(j)||!!this.operatorJobId&&!stopping)&&j.state==='DEFERRED'&&j.operationId===r.id&&own&&['RUNNING','WAITING_RESULTS','COMPLETE_WITH_ISSUES'].includes(own.state)&&this.batchState(j.batchId)!=='PAUSED';});
    const checking=!!due&&(!run||unknown||!room||this.preferRecovery);if((!run||unknown||!room)&&!checking){await this.releaseIdleSession();this.nextIdleDueAt=allPending.reduce((min,r)=>{const t=r.recovery?.nextCheckAt?Date.parse(r.recovery.nextCheckAt):Number.POSITIVE_INFINITY;return Number.isFinite(t)&&t<min?t:min;},Number.POSITIVE_INFINITY);this.lastIdleCheckedAt=Date.now();this.lastIdleStamp=this.idleStamp(new Date(this.lastIdleCheckedAt).toISOString());return;}
    let job=checking?getFullJob(due!.jobId):candidates[0]!;
    if(s.isJobBusy(job.id)||!checking&&this.paused(job)){if(due&&!checking)this.preferRecovery=true;return;}
    this.busy=true;let release:(()=>void)|undefined,releaseJob:(()=>void)|undefined,ran=false;
    try{try{if(broker){this.accountRelease??=acquireLock(join(s.root,'state'),'.meta-main-owner.json');}else release=acquireLock(join(s.root,'state'),'.meta-main-owner.json');this.ownershipError=null;}catch(error){this.ownershipError=error instanceof Error?error.message:'Account ownership unavailable';return;}
      if(!checking&&this.queue.managed()){const claims=this.queue.activeClaims(),held=claims.find(c=>candidates.some(j=>j.id===c.jobId));const claim=held??this.queue.claim(candidates,undefined,queueGuards);if(!claim)return;job=getFullJob(claim.jobId);}
      else if(!checking)job=getFullJob(job.id);
      if(s.isJobBusy(job.id)||!checking&&this.paused(job))return;
      releaseJob=s.claimJobOperation(job.id);if(checking){if(originalReadScheduled(due!)){due!.recovery!.originalRead!.attempts++;due!.recovery!.originalRead!.state='checking';}else if(!due!.recovery!.exhausted&&due!.receivePolicy?.version!=='adaptive-v1')due!.recovery!.checks=Math.min(due!.recovery!.maxChecks??3,due!.recovery!.checks+1);due!.recovery!.manual=false;due!.recovery!.nextCheckAt=null;s.store.putRequest(due!);const own=s.store.run(job.runId!)!;own.state='RUNNING';s.store.putRun(own);job.state='QUEUED';s.saveJob(job);}drain.started(job);ran=true;await this.execute(job,checking?due!.id:undefined);}
    catch(error){
      if(error instanceof StaleMetaResult){s.store.cache('production-late-result:'+job.id,{requestId:job.operationId,at:new Date().toISOString(),reason:error.message});return;}
      this.runnerNeedsReset=true;
      const current=s.getJob(job.id);
      if(error instanceof PreAckCancellationUnconfirmed){current.state='BLOCKED';current.error=error.message;this.saveRequest(current,'SUBMITTING');s.saveJob(current);return;}
      const preEnterPaused=error instanceof ProductionSafetyError&&!current.checkpoint?.sendAttempted&&!current.submissions;
      if(!preEnterPaused){try{s.hydrateCheckpoint(current);}catch(identityError){recovery.hold(current,identityError instanceof Error?identityError.message:'Checkpoint identity conflict');return;}}
      const reason=error instanceof Error?error.message:'Worker interrupted';
      if(current.studio&&(this.closing||error instanceof BrokerTransportFailure&&provenUnsent(error))){
        if(current.checkpoint?.sendAttempted&&current.operationId)deferResult(s,current,reason);
        else if(!recovery.recoverUnsent(current,true)){
          if(!current.operationId&&!current.submissions){current.state='QUEUED';current.error=null;s.saveJob(current);}
          else{current.state='BLOCKED';current.error='Interrupted submission requires original evidence';s.saveJob(current);s.pause(current.batchId);}
        }
        if(error instanceof BrokerTransportFailure)await this.replaceBroker();return;
      }
      if(error instanceof ProductionSafetyError||error instanceof ResultIdentityConflict&&current.studio&&isShopeePromptStudio(current.studio.template)){if(preEnterPaused)this.saveRequest(current,'RESERVED');recovery.hold(current,reason);return;}
      if(error instanceof ProductDataPending&&!current.checkpoint?.sendAttempted&&!current.submissions){refreshProductEvidence(s,current);current.state='BLOCKED';current.error=reason;this.saveRequest(current,'RESERVED');s.saveJob(current);return;}
      if(current.studio&&current.checkpoint?.sendAttempted&&current.operationId){if(error instanceof BrokerTransportFailure&&checking&&due){const q=s.store.request(due.id);if(q?.recovery&&!q.recovery.originalRead&&q.recovery.checks>0){q.recovery.checks--;s.store.putRequest(q);}}deferResult(s,current,reason);}
      else{current.state=current.studio?'NEEDS_FIX':'BLOCKED';current.error=reason;s.saveJob(current);if(this.preparationTransportFailure(current,error))s.store.cache('production-recovery:preparation:'+current.id,{inputHash:sha256(JSON.stringify([current.product,current.channel])),at:new Date().toISOString()});if(current.operationId){const r=s.store.request(current.operationId);if(r){const sent=!!(current.checkpoint?.sendAttempted||current.submissions>0||r.checkpoint?.sendAttempted);r.status=(sent||!provenUnsent(error))&&['SUBMITTING','SUBMITTED','WAITING'].includes(r.status)?'WAITING':'BLOCKED';r.checkpoint=current.checkpoint;r.updatedAt=new Date().toISOString();s.store.putRequest(r);}}if(!current.studio)s.pause(job.batchId);}
      if(error instanceof BrokerTransportFailure)await this.replaceBroker();
    }
    finally{if(ran)this.preferRecovery=!checking;else if(due)this.preferRecovery=true;releaseJob?.();release?.();try{if(rolloverDailyProduction(s)){await this.continueProduction(job.id);if(new ProductionRecovery(s.store).chain(job.id))await s.releaseCompleted(this.scopedJobId());this.queue.settle(job.id);drain.reconcile();}}finally{this.busy=false;s.refreshRuns();await this.releaseIdleSession();}}
  }
  private refreshWaitingData():void {
    const s=this.service,at=new Date().toISOString(),read=productDataReader(s.repos,at),runs=new Map<string,boolean>(),bindings=new Map<string,boolean>(),targets:TargetFilterSnapshot={batches:new Map(),items:new Map()};
    const rows=s.store.db.prepare("SELECT id,json_extract(json,'$.product.shopId') shop_id,json_extract(json,'$.product.itemId') item_id,json_extract(json,'$.studio.dataCheck.sourceStamp') source_stamp FROM jobs WHERE state='BLOCKED' AND json_extract(json,'$.studio.dataCheck') IS NOT NULL").all() as {id:string;shop_id:string;item_id:string;source_stamp:string|null}[];
    for(const row of rows){if(!this.inScope(row.id)||row.source_stamp&&row.source_stamp===read.stamp(row.shop_id,row.item_id))continue;const j=s.getJob(row.id);
      if(!j.studio||s.isJobBusy(j.id)||!knownUnsent(s,j)||s.generationSuppressed(j)||this.targetHeld(j,targets))continue;
      const identity=JSON.stringify([j.channelId,j.channel.deviceId,j.channel.publishingAccountId]);if(!bindings.has(identity))bindings.set(identity,this.queue.bindingHeld(j));if(bindings.get(identity))continue;
      if(s.store.db.prepare('SELECT 1 FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? AND revision>? LIMIT 1').get(j.batchId,j.channelId,j.product.shopId+':'+j.product.itemId,j.revision)||this.batchState(j.batchId)==='PAUSED'||!j.runId)continue;
      if(!runs.has(j.runId))runs.set(j.runId,s.store.run(j.runId)?.state==='RUNNING');if(!runs.get(j.runId))continue;
      // Existing terminal recovery decisions are retained for explicit inspection.
      const chain=new ProductionRecovery(s.store).chain(j.id);if(chain&&['failed','succeeded'].includes(chain.state))continue;
      if(!j.studio.dataCheck)j.studio.dataCheck={status:'waiting',reason:j.error,roundId:null,observationId:null,checkedAt:new Date().toISOString()};
      prepareProductData(s,j,at,read);
    }
  }
  private reconcileOriginalReads():void {
    const s=this.service;if(s.accountQuarantined())return;
    for(const r of this.pendingRequests()){
      const j=s.store.job(r.jobId);if(!j||s.isJobBusy(j.id)||!this.canFinishNoVideo(j))continue;
      reconcileOriginalRead(s,j);
    }
  }
  private finishExhaustedUnknownRequests():void {
    const s=this.service;if(s.accountQuarantined())return;
    for(const r of this.pendingRequests()){
      const job=s.store.job(r.jobId);if(!job||s.isJobBusy(job.id)||!this.canFinishNoVideo(job))continue;
      if(!exhaustibleUnknownRequest(s,r))continue;const release=s.claimJobOperation(job.id);try{const recovery=new ProductionRecovery(s.store,s.repos);recovery.admit(job);if(commitExhaustedUnknownRetry(s,r))recovery.trackDeadlineOutcome(job.id);}finally{release();}
    }
  }
  private canFinishNoVideo(job:ContentJob):boolean{
    const s=this.service,policy=new AndroidQueue(s.store,undefined,undefined,true).policy().value;
    return this.inScope(job.id)&&(policy.enabled&&(policy.productionEnabled&&(s.repos.settings.get('workspace:controls')?.value.desired as {production?:boolean}|undefined)?.production!==false||!!this.operatorJobId&&!new ProductionRecovery(s.store).status().stop)||new ProductionDrain(s.store,s.repos).allows(job))
      &&!this.closing&&!s.generationSuppressed(job)&&!this.queue.bindingHeld(job,(new ProductionDrain(s.store,s.repos).allows(job)||!!job.videoAssetId)&&new UploadRecovery(s.store).phone(job.channel.deviceId??'').held)&&!this.targetHeld(job)
      &&s.getBatchState(job.batchId)!=='PAUSED'&&!!job.runId&&['RUNNING','WAITING_RESULTS','COMPLETE_WITH_ISSUES'].includes(s.store.run(job.runId)?.state??'')
      &&(!managedChannels(s.store)||channelControl(s.store,job.channelId).state==='ACTIVE');
  }
  private finishExhaustedAnalysis():void{
    const s=this.service;if(s.accountQuarantined())return;
    for(const r of this.pendingRequests()){
      if(!stalledRequest(r)||!['analysis','cover'].includes(r.stage))continue;
      const job=s.store.job(r.jobId);if(!job?.studio||s.isJobBusy(job.id)||!this.canFinishNoVideo(job))continue;
      const release=s.claimJobOperation(job.id);
      try{
        s.store.db.transaction(()=>{
          const current=s.store.request(r.id),j=s.getJob(job.id);
          if(!current||!stalledRequest(current)||!j.studio||!this.canFinishNoVideo(j))return;
          const cover=current.stage==='cover',shopee=isShopeePromptStudio(j.studio.template);
          const observation=shopee?shopeeTurnDeadline(j,current):'no_response';
          if(!observation)return;
          if(shopee){
            try{
              const folder=contained(s.root,s.outputPath(j));
              const physical=JSON.parse(readFileSync(contained(s.root,join(folder,j.stage+'-checkpoint.json')),'utf8'));
              if(!isDeepStrictEqual(physical,j.checkpoint)||readdirSync(folder,{withFileTypes:true}).some(entry=>entry.isSymbolicLink()||entry.isDirectory()||/^(?:cover\.(?:png|jpg)|response\.txt)$|\.(?:partial|part|tmp)$/i.test(entry.name)))return;
            }catch{return;}
          }
          const at=new Date().toISOString();
          const reason=cover?'ไม่ได้รับภาพหน้าปกจาก Meta ภายในเวลารับผลที่กำหนด':'ไม่ได้รับแผนสินค้าจาก Meta ภายในเวลารับผลที่กำหนด';
          current.status='FAILED';
          current.resolution={kind:'result_deadline',observation,providerOutcome:'unknown',receiptId:current.stage+'-deadline-'+current.id,at};
          current.recovery={...current.recovery!,exhausted:true,nextCheckAt:null,manual:false,reason};
          current.updatedAt=at;
          s.store.putRequest(current);
          if(!shopee){j.stage='ugc';delete j.operationId;j.checkpoint=null;j.conversationUrl=null;}
          j.state='NEEDS_FIX';j.error=reason;
          s.saveJob(j);
          new ProductionRecovery(s.store,s.repos).trackDeadlineOutcome(j.id);
        }).immediate();
      }finally{release();}
    }
  }
  private async finishExhaustedNoVideo():Promise<void>{
    const s=this.service;if(s.accountQuarantined())return;
    for(const r of this.pendingRequests()){
      if(!stalledRequest(r)||r.stage!=='ugc')continue;
      const job=s.store.job(r.jobId);if(!job||s.isJobBusy(job.id)||!this.canFinishNoVideo(job))continue;
      try{exhaustedNoVideoSnapshot(s,job.id);s.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('production-deadline-blocked:'+job.id);}catch(error){const reason=error instanceof Error?error.message:'ตรวจหลักฐานคำขอเดิมไม่สำเร็จ',key='production-deadline-blocked:'+job.id,old=s.store.cached<{reason:string;requestUpdatedAt:string}>(key);if(old?.reason!==reason||old.requestUpdatedAt!==r.updatedAt)s.store.cache(key,{reason,requestId:r.id,requestUpdatedAt:r.updatedAt,at:new Date().toISOString()});continue;}
      try{this.accountRelease??=acquireLock(join(s.root,'state'),'.meta-main-owner.json');}catch(error){this.ownershipError=error instanceof Error?error.message:'Account ownership unavailable';return;}
      const release=s.claimJobOperation(job.id);this.busy=true;
      try{
        if(this.runner.accountBroker){if(!this.defaultRunner&&!this.runnerFactory||typeof this.runner.close!=='function')continue;await this.runner.close();this.accountRelease?.();this.accountRelease=undefined;this.runner=this.runnerFactory?this.runnerFactory():this.newBroker();}
        // Closing can yield to new controls/evidence. Revalidate every fence after it.
        if(!this.canFinishNoVideo(s.getJob(job.id)))return;
        s.store.db.transaction(()=>{commitExhaustedNoVideo(s,job.id);new ProductionRecovery(s.store,s.repos).trackDeadlineOutcome(job.id);}).immediate();
      }finally{release();this.busy=false;}
    }
  }
  private async finishExhaustedCaption():Promise<void>{
    const s=this.service,recovery=new ProductionRecovery(s.store,s.repos);
    if(s.accountQuarantined())return;
    for(const r of this.pendingRequests()){
      if(!this.inScope(r.jobId)||!exhaustedCaption(s,r)||captionDeadlineRecorded(s,r))continue;
      const job=s.getJob(r.jobId),chain=recovery.chain(job.id);
      if(s.isJobBusy(job.id)||s.generationSuppressed(job)||!chain||chain.state!=='active'||chain.retriesUsed<chain.maxRetries)continue;
      const release=s.claimJobOperation(job.id);this.busy=true;
      try{
        if(this.runner.accountBroker){if(!this.defaultRunner&&!this.runnerFactory||typeof this.runner.close!=='function')continue;await this.runner.close();this.accountRelease?.();this.accountRelease=undefined;this.runner=this.runnerFactory?this.runnerFactory():this.newBroker();}
        const current=s.store.request(r.id)!;if(this.closing||!exhaustedCaption(s,current)||s.generationSuppressed(s.getJob(job.id)))continue;
        s.store.db.transaction(()=>{
          s.store.cache('caption-deadline:'+job.id,{requestId:r.id,at:new Date().toISOString(),reason:current.recovery!.reason});
          recovery.trackDeadlineOutcome(job.id);
          recovery.failed(s.getJob(job.id),'สร้างวิดีโอแล้ว แต่แก้แคปชั่นไม่สำเร็จหลังลองใหม่ครบ '+chain.maxRetries+' ครั้ง และครบเวลารับผล · เก็บวิดีโอเดิม: '+current.recovery!.reason,'caption');
          this.queue.settle(job.id);
        }).immediate();
      }finally{release();this.busy=false;}
    }
  }
  private finishExpiredHeldJobs():void{
    const s=this.service,recovery=new ProductionRecovery(s.store,s.repos);
    if(s.accountQuarantined()||accountLimit(s.store)?.active)return;
    const now=Date.now();
    for(const chain of recovery.chains(['active','retry_reserved'])){
      if(!chain.holdReason||chain.holdReason===INTERRUPTED_SEND_HOLD||!this.inScope(chain.activeJobId)||s.isJobBusy(chain.activeJobId))continue;
      const heldAt=Date.parse(chain.updatedAt);
      if(!Number.isFinite(heldAt)||now-heldAt<RESULT_RECEIVE_DEADLINE_SECONDS*1000)continue;
      const job=s.store.job(chain.activeJobId);
      if(!job||job.state!=='BLOCKED'||!this.canFinishNoVideo(job)||confirmedMetaRefusalFailure(s.store,job)||s.unresolved(job))continue;
      const r=job.operationId?s.store.request(job.operationId):undefined,code=String(job.checkpoint?.blockedCode??r?.checkpoint?.blockedCode??'');
      if(r?.recovery?.scope==='account'||['META_SESSION','META_LIMIT','captcha'].includes(code)||/(captcha|otp|verify you are human|ยืนยันว่าคุณเป็นมนุษย์)/i.test(chain.holdReason))continue;
      const release=s.claimJobOperation(job.id);
      try{
        const cur=s.getJob(job.id),curChain=recovery.chain(cur.id),curReq=cur.operationId?s.store.request(cur.operationId):undefined,curCode=String(cur.checkpoint?.blockedCode??curReq?.checkpoint?.blockedCode??'');
        if(!curChain?.holdReason||curChain.holdReason===INTERRUPTED_SEND_HOLD||now-Date.parse(curChain.updatedAt)<RESULT_RECEIVE_DEADLINE_SECONDS*1000||!this.canFinishNoVideo(cur)||s.unresolved(cur)||curReq?.recovery?.scope==='account'||['META_SESSION','META_LIMIT','captcha'].includes(curCode)||/(captcha|otp|verify you are human|ยืนยันว่าคุณเป็นมนุษย์)/i.test(curChain.holdReason))continue;
        if(recovery.failExpiredHold(cur,'งานติดปัญหาเกิน 10 นาที · เปลี่ยนสถานะเป็นล้มเหลวและเริ่มงานถัดไป: '+curChain.holdReason))this.queue.settle(cur.id);
      }finally{release();}
    }
  }
  private async reconcileProduction():Promise<void>{const s=this.service,recovery=new ProductionRecovery(s.store,s.repos);recovery.healResolvedDeadlineHolds(s,id=>this.inScope(id));this.finishExpiredHeldJobs();for(const chain of recovery.chains(['active','retry_reserved']))if(this.inScope(chain.activeJobId)&&!s.isJobBusy(chain.activeJobId)){if(chain.holdReason==='Submission paused before Enter; original checkpoint retained'&&this.pausedBeforeEnterBlock(chain.activeJobId)){const j=s.getJob(chain.activeJobId);if(!this.paused({...j,checkpoint:null},false,true)){const release=s.claimJobOperation(j.id);try{s.store.db.transaction(()=>{j.state='QUEUED';j.error=null;s.saveJob(j);delete chain.holdReason;s.store.cache('production-recovery:chain:'+chain.id,chain);}).immediate();}finally{release();}}}await this.continueProduction(chain.activeJobId);}}
  private preparationTransportFailure(job:ContentJob,error:unknown):boolean{const e=error as {name?:string;message?:string;code?:string;cause?:{code?:string}};return this.preparationInputsSafe(job)&&(e?.name==='TimeoutError'||e?.message==='fetch failed'||['ECONNRESET','ETIMEDOUT','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET'].includes(e?.code??e?.cause?.code??''));}
  private preparationInputsSafe(job:ContentJob):boolean{const s=this.service;if(job.product.productAssetId||job.operationId||job.submissions||job.checkpoint?.sendAttempted||!job.product.imageUrl||this.queue.bindingHeld(job)||s.unresolved(job))return false;try{originalProductImageUrl(job.product.imageUrl);const current=s.store.channel(job.channelId),presenter=job.channel.presenterAssetId?s.store.asset(job.channel.presenterAssetId):undefined;return current?.revision===job.channel.revision&&current.presenterAssetId===job.channel.presenterAssetId&&!!presenter&&presenter.role==='presenter'&&cachedFileSha256(contained(s.root,presenter.path))===presenter.sha256;}catch{return false;}}
  private preparationRetryAvailable(job:ContentJob):boolean{const marker=this.service.store.cached<{inputHash:string}>('production-recovery:preparation:'+job.id);return !!marker&&marker.inputHash===sha256(JSON.stringify([job.product,job.channel]))&&this.preparationInputsSafe(job);}
  /** Run only after releasing the per-job guard. Reserved retries survive a crash before child creation. */
  private async continueProduction(id:string):Promise<void>{const s=this.service,recovery=new ProductionRecovery(s.store,s.repos),chain=recovery.chain(id);if(this.closing||!chain||chain.holdReason||chain.activeJobId!==id||!['active','retry_reserved'].includes(chain.state))return;const job=s.getJob(id);
    if(dataWaiting(job))return;
    if(s.generationSuppressed(job))return;
    if(chain.state==='retry_reserved'&&(s.accountQuarantined()||!this.canFinishNoVideo(job)))return;
    const drain=new ProductionDrain(s.store,s.repos);drain.observeUploadStop();
    // During an automatic stop only caption-only completion may consume the remaining budget.
    if(recovery.status().stop&&(!drain.allows(job)||chain.reservation?.kind==='video'||!job.videoAssetId)){if(recovery.knownFailure(job))recovery.failed(job,job.error??'หยุดผลิตใหม่ · เก็บผลล้มเหลวเดิม');return;}
    if(chain.state==='retry_reserved'&&['caption','preparation'].includes(chain.reservation?.kind??'')){
      if(!recovery.knownFailure(job))return;if(chain.reservation?.kind==='preparation'&&!this.preparationRetryAvailable(job)){recovery.hold(job,'รูปอ้างอิงหรือข้อมูลสินค้าเปลี่ยนก่อนลองเตรียมข้อมูลใหม่');return;}const release=s.claimJobOperation(id);try{s.store.db.transaction(()=>{if(chain.reservation?.kind==='caption'){job.studio!.caption.repairAttempted=true;job.stage='caption';}delete job.operationId;job.checkpoint=null;job.state='QUEUED';job.error=null;s.saveJob(job);recovery.activateSameJob(id);}).immediate();}finally{release();}return;
    }
    if(chain.state==='retry_reserved'&&chain.reservation?.kind==='video'){
      const reservation=chain.reservation,reason=productionRetryReason(s,job);if(reason){recovery.hold(job,reason);return;}
      try{await s.newRevision(id,{expectedUpdatedAt:job.updatedAt,promptSource:'original',commandId:reservation.commandId,commandHash:sha256(JSON.stringify([chain.id,reservation.number,id])),recoveryMode:'automatic'});}catch(error){if(s.accountQuarantined()||!this.canFinishNoVideo(s.getJob(id)))return;recovery.hold(s.getJob(id),error instanceof Error?error.message:'สร้างงานลองใหม่ไม่สำเร็จ');}return;
    }
    if(!recovery.knownFailure(job))return;
    if(job.studio&&isShopeePromptStudio(job.studio.template)&&(job.studio.conflict||job.stage==='analysis'&&job.studio.nativeRepair&&job.error?.startsWith('SHOPEE_PLAN_INVALID'))){
      recovery.failed(job,job.error??'แผนสินค้าไม่ผ่าน');return;
    }
    const caption=!!job.videoAssetId&&job.technical?.technicalPass===true&&job.studio?.caption.status==='invalid'&&!job.studio.conflict;
    if(this.preparationRetryAvailable(job)){const reservation=recovery.reserveRetry(job,'preparation');if(reservation){await this.continueProduction(id);return;}recovery.failed(job,job.error??'ดาวน์โหลดรูปสินค้าไม่สำเร็จ','preparation');return;}
    if(caption&&job.conversationUrl&&!s.unresolved(job)){const reservation=recovery.reserveRetry(job,'caption');if(reservation){await this.continueProduction(id);return;}}
    else{const reason=productionRetryReason(s,job);if(reason||!confirmedMetaRefusalFailure(s.store,job)&&/(captcha|otp|permission|unauthori|identity|hash|lease|fence|บัญชี|(?<!ลิข)สิทธิ์)/i.test(job.error??'')){recovery.hold(job,reason??job.error??'ตรวจหลักฐานเดิมก่อนทำต่อ');return;}const reservation=recovery.reserveRetry(job,'video');if(reservation){await this.continueProduction(id);return;}}
    recovery.failed(job,job.error??'ผลิตไม่สำเร็จ',caption?'caption':'video');
  }
  resume(id:string):void{
    assertNoAccountLimit(this.service.store);
    if(this.service.accountQuarantined())throw new Error('บัญชี Meta อยู่ใน quarantine; จัดการคำขอเดิมก่อน');
    const s=this.service,job=s.getJob(id);s.hydrateCheckpoint(job);
    if(job.studio&&job.checkpoint?.sendAttempted&&job.operationId&&['WAITING','BLOCKED','DEFERRED','SUBMITTED'].includes(job.state)){
      if(this.pendingRequests().some(r=>r.id!==job.operationId&&pendingRequest(r)&&!deferredRequest(r)&&!(this.runner.accountBroker&&identifiedMetaRequest(r))&&!isolatedRestoredRequest(s,r)&&!captionDeadlineRecorded(s,r)))throw Error('Resolve the other account request first');
      const chain=new ProductionRecovery(s.store,s.repos).chain(job.id);if(chain?.holdReason&&![INTERRUPTED_SEND_HOLD,TRANSIENT_SYLLABLE_HOLD].includes(chain.holdReason))throw new Error(chain.holdReason);if(s.isJobBusy(id)){this.preferRecovery=true;return;}if(chain?.holdReason===INTERRUPTED_SEND_HOLD||chain?.holdReason===TRANSIENT_SYLLABLE_HOLD){delete chain.holdReason;s.store.cache('production-recovery:chain:'+chain.id,chain);s.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('production-interrupted-send:'+job.id);}s.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('production-deadline-blocked:'+job.id);deferResult(s,job,job.error&&![INTERRUPTED_SEND_HOLD,TRANSIENT_SYLLABLE_HOLD].includes(job.error)?job.error:'รอตรวจรับผลเดิม');const request=s.store.request(job.operationId)!;request.recovery!.exhausted=false;request.recovery!.manual=true;request.recovery!.nextCheckAt=new Date().toISOString();if(request.recovery!.originalRead?.state==='exhausted')delete request.recovery!.originalRead;s.store.putRequest(request);const run=job.runId?s.store.run(job.runId):undefined;if(!run)throw Error('Original run missing');run.state='RUNNING';s.store.putRun(run);const b=s.getBatch(job.batchId),paused=s.store.runs(job.batchId).filter(r=>r.state==='PAUSED');if(paused.length&&!s.store.runs(job.batchId).some(r=>r.jobIds.some(jid=>{const j=s.getJob(jid),req=j.operationId?s.store.request(j.operationId):undefined;return ['WAITING','SUBMITTED','SUBMITTING'].includes(j.state)||(j.state==='BLOCKED'&&(!j.studio||!!j.operationId)&&!(req&&j.id===req.jobId&&isolatedInterruptedRequest(s,req))&&!(dataWaiting(j)&&knownUnsent(s,j)));}))){for(const r of paused)if(!r.jobIds.every(jid=>{const j=s.getJob(jid);return ['NEEDS_REVIEW','NEEDS_FIX','APPROVED','CANCELLED','FAILED'].includes(j.state)||(j.state==='BLOCKED'&&!!j.operationId);})) {r.state='RUNNING';s.store.putRun(r);}}b.state='RUNNING';s.store.putBatch(b);this.brokerReplacements=[];this.preferRecovery=true;return;
    }
    if(this.busy||s.isJobBusy(id))throw new Error('Meta worker is busy');if(!['WAITING','BLOCKED','SUBMITTED'].includes(job.state))throw new Error('Job cannot be resumed');
    const request=job.operationId?s.store.request(job.operationId):undefined,pending=!!request&&pendingRequest(request);
    if((job.checkpoint?.sendAttempted||job.submissions>0||pending)&&!job.conversationUrl&&!job.checkpoint?.downloadedPath&&!job.checkpoint?.textPath)throw new Error('Unknown submission: inspect Meta manually before any action');
    if(pending&&!job.checkpoint?.sendAttempted)throw new Error('Unknown submission: durable checkpoint missing; inspect Meta manually');
    const run=job.runId?s.store.run(job.runId):undefined;
    if(!run&&!s.store.db.prepare("SELECT 1 FROM commands WHERE operation='start-batch' AND result_id=?").get(job.batchId))throw new Error('Batch has not been started');
    // Only the explicitly recovered operation is allowed through the account fence.
    if(this.pendingRequests().some(r=>r.id!==job.operationId))throw new Error('Resolve the other account request first');
    if(job.operationId){const r=s.store.request(job.operationId);if(r){r.status='RESERVED';s.store.putRequest(r);}}
    job.state=['analysis','copy'].includes(job.stage)?'PREPARING':'QUEUED';job.error=null;s.saveJob(job);
    if(run){run.state='RUNNING';s.store.putRun(run);}else{job.runId=randomUUID();s.saveJob(job);s.store.putRun({id:job.runId,batchId:job.batchId,kind:'produce',jobIds:[job.id],state:'RUNNING',createdAt:new Date().toISOString()});}
    const b=s.getBatch(job.batchId);b.state=['analysis','copy'].includes(job.stage)?'PREPARING':'RUNNING';s.store.putBatch(b);
  }
  async confirmNoVideo(id:string,actionId:string,raw:unknown){
    const prior=noVideoCommand(this.service.store,id,actionId);if(prior.recorded)return commitNoVideo(this.service,id,actionId,raw);
    assertNotPermanentlyFailed(this.service.store,id);
    if(this.busy||this.polling||this.closing)throw Error('Content operation in progress');
    const release=this.service.claimJobOperation(id);this.busy=true;
    try{validateNoVideo(this.service,id,raw,true);if(this.runner.accountBroker){if(!this.defaultRunner&&!this.runnerFactory||typeof this.runner.close!=='function')throw Error('Broker replacement unavailable');await this.runner.close();this.accountRelease?.();this.accountRelease=undefined;this.runner=this.runnerFactory?this.runnerFactory():this.newBroker();}return commitNoVideo(this.service,id,actionId,raw);}
    finally{release();this.busy=false;this.service.refreshRuns();}
  }
  checkResult(id:string):void{const s=this.service;assertNotPermanentlyFailed(s.store,id);const j=s.getJob(id);assertNoAccountLimit(s.store);if(s.accountQuarantined())throw Error('Account needs manual action');if(s.getBatchState(j.batchId)==='PAUSED')throw Error('คิวพักอยู่ กดทำต่อก่อนตรวจรับผล');if(!j.studio||!j.operationId||!j.checkpoint?.sendAttempted||j.state!=='DEFERRED')throw Error('Only a deferred original request can be checked');const r=s.store.request(j.operationId)!;if(!deferredRequest(r))throw Error('Original request identity missing');s.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('production-deadline-blocked:'+j.id);r.recovery!.exhausted=false;r.recovery!.manual=true;r.recovery!.nextCheckAt=new Date().toISOString();if(r.recovery!.originalRead?.state==='exhausted')delete r.recovery!.originalRead;s.store.putRequest(r);const run=s.store.run(j.runId!)!;if(run.state==='COMPLETE_WITH_ISSUES')run.state='WAITING_RESULTS';s.store.putRun(run);this.brokerReplacements=[];this.preferRecovery=true;s.refreshRuns();}
  private saveRequest(job:ContentJob,status:MetaRequest['status']):void{if(!job.operationId)return;const r=this.service.store.request(job.operationId);if(r){r.status=status;r.checkpoint=job.checkpoint;r.updatedAt=new Date().toISOString();this.service.store.putRequest(r);}}
  private advance(job:ContentJob,stage:ContentJob['stage']):void{job.stage=stage;delete job.operationId;job.checkpoint=null;job.conversationUrl=null;job.error=null;job.state=['analysis','copy'].includes(stage)?'PREPARING':'QUEUED';this.service.saveJob(job);}
  private paused(job:ContentJob,originalCheck=false,ignoreHold=false):boolean{if(!this.inScope(job.id))return true;const day=bangkokDate(new Date().toISOString()),batch=this.service.store.db.prepare("SELECT json_extract(json,'$.localDate') date FROM batches WHERE id=?").get(job.batchId) as {date:string}|undefined;if(batch&&batch.date<day&&!this.service.store.cached('production-rollover:'+day))return true;const s=this.service,policy=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_policy'").get()?s.store.db.prepare('SELECT json FROM android_policy WHERE id=1').get() as {json:string}|undefined:undefined,automatic=policy?JSON.parse(policy.json) as {enabled:boolean;productionEnabled:boolean}:null;
    if(!ignoreHold&&new ProductionRecovery(s.store).chain(job.id)?.holdReason)return true;
    const drain=new ProductionDrain(s.store,s.repos);drain.rememberControls();drain.observeUploadStop();const finishing=(drain.contains(job.id)&&drain.allows(job.plan?job:s.getJob(job.id)))||(job.stage==='caption'&&!!job.videoAssetId);
    if(!job.checkpoint?.sendAttempted&&!finishing&&new ProductionRecovery(s.store,s.repos).status().stop)return true;
    if(isPermanentlyFailed(s.store,job.channelId,job.product.shopId+':'+job.product.itemId)||s.generationSuppressed(job)&&!originalCheck)return true;
    const pending=s.repos.settings.get('workspace:target')?.value.state==='applying'||s.repos.settings.get('workspace:controls')?.value.state==='applying';
    // A paused physical phone cannot stop Meta completion, but binding/account drift still can.
    const bindingHeld=this.queue.bindingHeld(job,finishing&&new UploadRecovery(s.store).phone(job.channel.deviceId??'').held);
    const current=s.store.channel(job.channelId),identityChanged=!current||current.deviceId!==job.channel.deviceId||current.publishingAccountId!==job.channel.publishingAccountId;
    return !job.checkpoint?.sendAttempted&&(pending||this.targetHeld(job)||bindingHeld||identityChanged)||!job.checkpoint?.sendAttempted&&!finishing&&managedChannels(s.store)&&!!automatic&&(!automatic.enabled||!automatic.productionEnabled&&!this.operatorJobId)||libraryCleared(s.store,job.id)||(s.store.db.prepare('SELECT state FROM jobs WHERE id=?').get(job.id) as {state:string}|undefined)?.state==='CANCELLED'||!job.checkpoint?.sendAttempted&&managedChannels(s.store)&&channelControl(s.store,job.channelId).state!=='ACTIVE'||!!accountLimit(s.store)?.active||s.getBatchState(job.batchId)==='PAUSED'||!!job.runId&&s.store.run(job.runId)?.state!=='RUNNING';}
  private async execute(job:ContentJob,originalRequestId?:string):Promise<void>{
    if(new ProductionRecovery(this.service.store).chain(job.id)?.holdReason)return;
    const s=this.service,settings=s.settings(),credentials=join(s.root,'private','meta-main.bin');s.hydrateCheckpoint(job);
    const originalCheck=!!originalRequestId&&job.operationId===originalRequestId&&job.checkpoint?.sendAttempted===true;
    if(originalRequestId&&!originalCheck)throw Error('Original result check identity changed');
    if((job.checkpoint?.downloadedPath||job.checkpoint?.textPath)&&(!job.studio||job.checkpoint?.completed)){await this.accept(job);return;}
    if(!prepareProductData(s,job))return;
    if(job.studio){productionRetryWork(s.store.db,job,'preparation');if(!['analysis','cover','ugc','caption'].includes(job.stage))throw new Error('Legacy Studio requires approved reset');const drain=new ProductionDrain(s.store,s.repos);await prepareDirect(s,job,{freezeInput:()=>{s.saveJob(job);drain.preparedSnapshot(job);},preservePrompt:()=>!!new ProductionRecovery(s.store,s.repos).status().stop});job.state='QUEUED';s.saveJob(job);if(this.autopilotPlannerEnabled&&!isShopeePromptStudio(job.studio.template)&&isAutopilotPrompt(job.studio.template)&&!job.studio.template.includes(STYLE_MARKER)&&!job.videoAssetId&&!job.checkpoint?.sendAttempted&&!job.operationId){const productAsset=job.product.productAssetId?s.store.asset(job.product.productAssetId):undefined,cacheKey=productAsset?autopilotPlanCacheKey(job,productAsset.sha256,job.studio.planCacheKey?.startsWith('autopilot-plan-v1:')?1:2):null,cachedPlan=cacheKey?s.store.cached<AutopilotProductPlan>(cacheKey):undefined;if(cachedPlan){if(cachedPlan.conflict){job.stage='ugc';delete job.operationId;job.checkpoint=null;job.conversationUrl=null;job.studio.conflict=cachedPlan.conflictReason??'ข้อมูลสินค้าขัดแย้งกับภาพ';job.state='NEEDS_FIX';job.error='ชื่อสินค้าและภาพขัดแย้ง: '+job.studio.conflict;s.saveJob(job);return;}if(job.stage==='analysis'){job.stage='ugc';delete job.operationId;job.checkpoint=null;}const wantHook=parseAutopilotSettings(job.studio.template).hookOverlay;if(job.studio.planCacheKey!==cacheKey||!job.studio.archetype||job.plan.videoPrompt.includes('AUTOPILOT_WORKFLOW:')||Boolean(job.studio.hookText)!==wantHook||cachedPlan.version===2&&job.studio.caption.status!=='valid'){applyAutopilotPlanToJob(s,job,cachedPlan,cacheKey!);s.saveJob(job);drain.preparedSnapshot(job);}}else{const problems=directProblems(s,job);if(problems.length)throw new ProductionSafetyError(problems.join('; '));if(job.stage==='ugc'){job.stage='analysis';delete job.operationId;job.checkpoint=null;job.state='QUEUED';s.saveJob(job);drain.preparedSnapshot(job);}}}}
    const shopee=!!job.studio&&isShopeePromptStudio(job.studio.template);
    const native=shopee||!!job.studio?.template.includes(STYLE_MARKER);
    if(native&&job.studio&&!job.studio.nativePlan&&!job.studio.shopeePlan&&!job.videoAssetId&&!job.checkpoint?.sendAttempted&&!job.operationId&&job.stage==='ugc'){job.stage='analysis';job.state='QUEUED';s.saveJob(job);new ProductionDrain(s.store,s.repos).preparedSnapshot(job);}
    if(job.studio&&job.videoAssetId&&job.technical?.technicalPass===true&&job.studio.caption.status==='valid'&&!job.studio.conflict&&!job.operationId){job.state='NEEDS_REVIEW';s.saveJob(job);return;}
    if(this.paused(job,originalCheck))return;
    const image=job.product.productAssetId?s.store.asset(job.product.productAssetId):undefined;
    if(!job.studio&&job.stage==='analysis'&&image){const cached=s.store.cached<NonNullable<ContentJob['analysis']>>(analysisKey(job,image.sha256));if(cached){job.analysis=cached;this.advance(job,'copy');return;}}
    const media=['image','video','ugc'].includes(job.stage),config=configFor(job.channel),cap=providerCapabilities(config.provider);
    if(media||job.stage==='cover'){const block=executionBlock(cap,job.channel.duration);if(block){job.state='NEEDS_FIX';job.error=block;s.saveJob(job);return;}if(!job.checkpoint?.sendAttempted){if(!job.studio)validateCompiled(job.plan,job.product,job.channel);const errors=job.studio?directProblems(s,job):s.problems(job);if(errors.length)throw new Error(errors.join('; '));}}
    if(!existsSync(credentials)||!existsSync(settings.pythonPath)){job.state='BLOCKED';job.error='ตั้งค่าบัญชี Meta และ Python ก่อนเริ่ม';s.saveJob(job);s.pause(job.batchId);return;}
    const ids=job.studio?(job.stage==='analysis'&&!native?[job.product.productAssetId]:[job.channel.presenterAssetId,job.product.productAssetId]):media?[...(job.stage==='video'?[job.sceneAssetId]:[]),job.product.productAssetId,...(config.presentation==='product_only'?[]:[job.channel.presenterAssetId])]:[job.product.productAssetId];
    const references=ids.map(id=>id?s.store.asset(id):undefined);if(references.some(a=>!a)||references.length>cap.maxReferences)throw new Error('Reference missing or unsupported');
    for(const asset of references)if(cachedFileSha256(contained(s.root,asset!.path))!==asset!.sha256)throw new Error('Reference hash changed');
    const peers=typeof job.checkpoint?.prompt!=='string'&&job.stage==='copy'?s.latestJobs(s.getBatch(job.batchId)).filter(j=>j.id!==job.id&&j.product.shopId===job.product.shopId&&j.product.itemId===job.product.itemId&&j.plan.grounding&&!j.creativeDraft&&!j.promptDraft).map(j=>({channel:j.channel.name,script:j.plan.script,caption:j.plan.caption,cta:ctaText(j.plan),hashtags:j.plan.promptBundle?.output.hashtags??j.plan.creative?.social.hashtags??[]})):[];
    let prompt=typeof job.checkpoint?.prompt==='string'?job.checkpoint.prompt:shopee&&job.stage!=='caption'?(job.stage==='analysis'?(job.studio!.nativeRepair?'แก้เฉพาะข้อผิดพลาดต่อไปนี้และตอบ JSON ก้อนเต็มตาม schema เดิมเท่านั้น:\n'+job.studio!.nativeRepair.errors.join('\n'):job.plan.videoPrompt):job.stage==='cover'?job.plan.imagePrompt:job.plan.videoPrompt):job.stage==='caption'?repairCaptionPrompt(s,job):job.stage==='analysis'?(native&&job.studio?(job.studio.nativeRepair?`แก้ไขเฉพาะฟิลด์ที่ไม่ผ่านเกณฑ์ แล้วส่ง JSON ก้อนเต็มตาม Schema เดิมเท่านั้น:\n${job.studio.nativeRepair.errors.join('\n')}`:buildRoundOnePrompt({productName:job.product.title,channelName:job.channel.name,jobIndex:assignJobIndex(s.store.db,job.id),styleConfig:parseStyleConfig(job.studio.template),...(job.studio.variationSeed?{seed:job.studio.variationSeed}:{})})):job.studio?buildAutopilotPlannerPrompt(job.product.title,job.product.claims,job.channel.name):analysisPrompt(job)):job.stage==='copy'?copyPrompt(job,peers):job.stage==='image'?job.plan.imagePrompt:job.plan.videoPrompt;
    if(!native&&typeof job.checkpoint?.prompt!=='string'&&!job.checkpoint?.sendAttempted&&job.corrections?.[job.stage])prompt+='\nThe prior response completed but failed validation: '+(job.error??'wrong response format/type').slice(0,media?120:500)+(job.stage==='copy'?(job.promptTemplates?'. Correct the complete prompt bundle once according to the stored USER TEMPLATES, source facts, allowed/disjoint tags and140-150caption budget. Do not add a different creative structure or omit required parts.':'. Correct once; rewrite shorter while retaining required hook, grounded detail and distinct final CTA, and140-150caption with3-4tags. Preserve source facts, not invalid wording.') :'. Correct once; preserve approved facts and exact dialogue.');
    if(job.studio)validateDirectPrompt(prompt);
    else if(prompt.length>(media?1900:12000)||Buffer.byteLength(prompt)>(media?2300:24000)){job.state=media?'NEEDS_FIX':'DRAFT';job.error='Prompt ยาวเกินขอบเขต แก้บทหรือคำสั่งภาพก่อนส่ง';s.saveJob(job);return;}
    const parentId=shopee&&job.stage!=='caption'?job.studio?.shopeeParentRequestId:undefined;
    const parent=parentId?s.store.request(parentId):undefined;
    const needsParent=shopee&&job.stage!=='caption'&&(job.stage==='cover'||job.stage==='ugc'||!!job.studio?.nativeRepair||!!job.studio?.shopeeParentRequestId||!!job.studio?.shopeePlan);
    const coverFallbackParent=!!job.studio?.shopeePlan&&job.stage==='ugc'&&!job.studio.shopeeCoverRequired&&!job.coverAssetId&&parent?.stage==='cover'&&(
      parent.status==='INVALID'&&(parent.checkpoint?.completed===true||parent.checkpoint?.completedInvalid===true)||
      parent.status==='FAILED'&&parent.resolution?.kind==='result_deadline'&&parent.resolution.observation==='no_cover');
    const parentStage=job.stage==='ugc'&&(job.studio?.shopeeCoverRequired||coverFallbackParent)?'cover':'analysis';
    const parentStatusOk=job.stage==='analysis'?!!job.studio?.nativeRepair&&!job.studio?.shopeePlan&&parent?.status==='INVALID'&&(parent.checkpoint?.completed===true||parent.checkpoint?.completedInvalid===true):job.stage==='cover'?!!job.studio?.shopeePlan&&!!job.studio.shopeeCoverRequired&&!job.coverAssetId&&parent?.status==='COMPLETED'&&parent.checkpoint?.completed===true:coverFallbackParent||!!job.studio?.shopeePlan&&(job.studio.shopeeCoverRequired?!!job.coverAssetId:!job.coverAssetId)&&parent?.status==='COMPLETED'&&parent.checkpoint?.completed===true;
    if(shopee&&job.stage==='caption'&&(!job.videoAssetId||!job.conversationUrl||job.checkpoint?.parentRequestId!==undefined))throw new ProductionSafetyError('Meta continuation identity changed');
    if(needsParent&&(!parentId||parent?.jobId!==job.id||parent.stage!==parentStage||!parentStatusOk||!identifiedMetaRequest(parent)||parent.checkpoint?.conversationUrl!==job.conversationUrl||typeof parent.checkpoint?.prompt!=='string'||sha256(parent.checkpoint.prompt)!==parent.promptHash||job.checkpoint&&job.checkpoint.parentRequestId!==parentId))throw new ProductionSafetyError('Meta continuation identity changed');
    const videoOnly=job.stage==='ugc'&&(shopee||job.studio?.planCacheKey?.startsWith('autopilot-plan-v2:')===true||!!job.studio?.template.includes(STYLE_MARKER)&&!!job.studio.nativePlan);
    if(videoOnly&&job.studio?.caption.status!=='valid')throw new ProductionSafetyError('แผนงานยังไม่มีแคปชั่นที่ผ่านการตรวจ');
    if(!job.operationId){job.operationId=randomUUID();job.checkpoint={jobId:job.id,requestId:job.operationId,stage:job.stage,sendAttempted:false,prompt,...(parentId?{parentRequestId:parentId,conversationUrl:job.conversationUrl}:{}),...(videoOnly?{videoOnly:true}:{}),...(native&&job.stage==='analysis'?{nativePlan:true}:{}),...(native&&job.stage==='analysis'&&job.studio?.nativeRepair?{analysisRepair:true}:{})};const at=new Date().toISOString();s.store.putRequest({id:job.operationId,jobId:job.id,stage:job.stage,attempt:1+(job.corrections?.[job.stage]??0),status:'RESERVED',...(job.studio?{receivePolicy:{...ADAPTIVE_RECEIVE_POLICY}}:{}),promptHash:sha256(prompt),checkpoint:job.checkpoint,createdAt:at,updatedAt:at});s.saveJob(job);}
    else{const r=s.store.request(job.operationId);if(!r||r.stage!==job.stage||r.jobId!==job.id||r.promptHash!==sha256(prompt))throw new Error('Request identity or prompt changed');}
    const output=contained(s.root,s.outputPath(job));await mkdir(output,{recursive:true});const resume=!!job.checkpoint?.sendAttempted;
    new ProductionDrain(s.store,s.repos).bind(job);
    // Async preparation can yield to a pause/limit command. RESERVED is known-unsent.
    if(this.paused(job,originalCheck)||!resume&&!prepareProductData(s,job))return;
    s.store.db.transaction(()=>{job.state=resume?'WAITING':'SUBMITTING';this.saveRequest(job,job.state);s.saveJob(job);if(!resume)new ProductionRecovery(s.store,s.repos).beginExecution(job);}).immediate();
    const peersPending=s.store.requestPeers(job.id);
    // Count an adaptive read only after preparation and admission guards allow the invocation.
    if(originalCheck){const r=s.store.request(job.operationId)!;if(r.receivePolicy?.version==='adaptive-v1'&&r.recovery&&!r.recovery.exhausted&&r.recovery.originalRead?.state!=='checking'){r.recovery.checks++;s.store.putRequest(r);}}
    const invocation=productionInvocation(s.store.db,job,resume);
    const final=await this.runner({operation:resume?'resume':'generate',...(job.stage==='caption'?{parentPrompt:job.plan.videoPrompt}:native&&job.stage==='analysis'&&job.studio?.nativeRepair?{parentPrompt:job.studio.nativeRepair.parentPrompt,analysisRepair:true}:{}),...(parentId&&parent?{parentRequestId:parentId,parentPrompt:String(parent.checkpoint!.prompt)}:{}),jobId:job.id,requestId:job.operationId,stage:job.stage,prompt,...(videoOnly?{videoOnly:true}:{}),...(native&&job.stage==='analysis'?{nativePlan:true}:{}),references:references as NonNullable<typeof image>[],conversationUrl:job.conversationUrl,checkpoint:job.checkpoint,credentials,output,headed:settings.headed,waitSeconds:job.studio?(resume?30:Math.min(settings.resultCheckDelaySeconds??180,RESULT_RECEIVE_DEADLINE_SECONDS)):settings.waitSeconds,pythonPath:settings.pythonPath,excludedConversationUrls:peersPending.flatMap(r=>typeof r.conversationUrl==='string'?[r.conversationUrl]:[]),requireReferenceIdentity:peersPending.some(r=>r.promptHash===sha256(prompt))},event=>{
      s.store.db.transaction(()=>{
      if(event.type==='submission_cancelled'){
       if(!this.runner.accountBroker||resume||job.submissions||job.checkpoint?.sendAttempted||event.checkpoint?.sendAttempted!==false||!event.beforeSubmission||!event.checkpoint.submissionCancellation)throw Error('Invalid pre-ACK cancellation');
       if(refreshProductEvidence(s,job)&&!dataWaiting(job)){job.checkpoint=event.checkpoint;this.saveRequest(job,'RESERVED');new ProductionRecovery(s.store,s.repos).hold(job,'Submission paused before Enter; original checkpoint retained');return;}
       if(!dataWaiting(job))throw Error('Cancellation without product data hold');
       job.checkpoint=event.checkpoint;job.state='BLOCKED';job.error=job.studio!.dataCheck!.reason;this.saveRequest(job,'RESERVED');s.saveJob(job);return;
      }
      if(event.type==='submitting'&&!resume&&!job.checkpoint?.sendAttempted&&!refreshProductEvidence(s,job)){s.saveJob(job);throw new ProductDataPending(job.studio!.dataCheck!.reason!);}
      if(this.runner.accountBroker&&event.type==='submitting'&&!resume&&this.paused({...job,checkpoint:null}))throw new ProductionSafetyError('Submission paused before Enter; original checkpoint retained');
      if(!this.currentResult(job))throw new StaleMetaResult('ผลคำขอเดิมมาหลังปิดรอบหรือมีงานรุ่นใหม่แล้ว · ต้องตรวจหลักฐานเดิม');
      if(parentId&&event.checkpoint&&Object.keys(event.checkpoint).length&&(event.checkpoint.parentRequestId!==parentId||event.checkpoint.conversationUrl!==job.conversationUrl))throw new ResultIdentityConflict('Meta continuation receipt identity changed');
      if(event.checkpoint&&Object.keys(event.checkpoint).length){if(event.checkpoint.jobId!==job.id||event.checkpoint.stage!==job.stage||event.checkpoint.requestId!==job.operationId||(event.checkpoint.videoOnly===true)!==videoOnly||(event.checkpoint.nativePlan===true)!==(native&&job.stage==='analysis')||(event.checkpoint.analysisRepair===true)!==(native&&job.stage==='analysis'&&!!job.studio?.nativeRepair))throw new Error('Worker checkpoint identity conflict');if(job.studio&&typeof event.checkpoint.conversationUrl==='string'&&s.store.requestPeers(job.id).some(r=>r.conversationUrl===event.checkpoint!.conversationUrl))throw Error('Conversation belongs to another job');job.checkpoint=event.checkpoint;if(typeof event.checkpoint.conversationUrl==='string')job.conversationUrl=event.checkpoint.conversationUrl;}
      if(event.code==='META_LIMIT')markAccountLimit(s.store,'detected',job.operationId??null,job.conversationUrl);
      if(event.type==='submitting'){if(resume)throw Error('Recovery cannot submit again');job.state='SUBMITTING';if(media)job.submissions++;this.saveRequest(job,'SUBMITTING');}if(event.type==='submitted'){job.state='SUBMITTED';this.saveRequest(job,'SUBMITTED');}if(event.checkpoint&&job.operationId){const request=s.store.request(job.operationId);if(request)this.saveRequest(job,request.status);}s.saveJob(job);
      }).immediate();
    },this.controller.signal);
    completeProductionInvocation(s.store.db,job,invocation,resume,final.type);
    if(final.type==='submission_cancelled')return;
    if(!this.currentResult(job))return;
    if(final.code==='META_LIMIT')markAccountLimit(s.store,'detected',job.operationId??null,job.conversationUrl);
    if(final.code==='META_INPUT'){this.saveRequest(job,'BLOCKED');s.saveJob(job);new ProductionRecovery(s.store,s.repos).hold(job,final.reason??'Meta input identity needs inspection');return;}
    if(final.code==='META_LIMIT'||final.code==='META_SESSION'){job.state='BLOCKED';job.error=final.reason??'บัญชี Meta ต้องจัดการ';this.saveRequest(job,job.checkpoint?.sendAttempted?'WAITING':'BLOCKED');const r=s.store.request(job.operationId!)!;r.recovery={...r.recovery,checks:r.recovery?.checks??0,nextCheckAt:null,exhausted:true,scope:'account',reason:job.error};s.store.putRequest(r);s.saveJob(job);for(const b of s.store.allBatches())if(s.store.runs(b.id).some(r=>['RUNNING','WAITING_RESULTS'].includes(r.state)))s.pause(b.id);
      // Every other waiting request is fenced as well, including one in a run that is only complete-with-issues, so nothing keeps polling a broken session.
      for(const r of this.pendingRequests()){const j=s.getJob(r.jobId),run=j.runId?s.store.run(j.runId):undefined;if(run&&['RUNNING','WAITING_RESULTS','COMPLETE_WITH_ISSUES'].includes(run.state)){run.state='PAUSED';s.store.putRun(run);}if(this.batchState(j.batchId)!=='PAUSED')s.pause(j.batchId);}return;}
    if(final.type==='downloaded'||final.type==='text'||final.type==='result'){await this.accept(job);return;}
    if(final.type==='invalid'&&job.checkpoint?.completedInvalid){this.correct(job,final.reason??'Wrong media or response type');return;}
    try{s.hydrateCheckpoint(job);}catch{}if((job.checkpoint?.downloadedPath||job.checkpoint?.textPath)&&(!job.studio||job.checkpoint?.completed)){await this.accept(job);return;}
    if(job.studio&&job.checkpoint?.sendAttempted){deferResult(s,job,final.reason??'รับผลยังไม่ได้ ข้ามช่องนี้และจะตรวจงานเดิมอีกครั้ง',final.observation??'unclassified');return;}
    if(job.studio&&final.beforeSubmission===true){this.runnerNeedsReset=true;job.state='NEEDS_FIX';job.error=final.reason??'เตรียมงานไม่สำเร็จ ข้ามช่องนี้';this.saveRequest(job,'BLOCKED');s.saveJob(job);return;}
    job.state=final.type==='waiting'?'WAITING':'BLOCKED';job.error=final.reason??'ยังไม่ได้รับผลที่ยืนยันได้';this.saveRequest(job,final.type==='blocked'&&final.beforeSubmission===true&&!job.checkpoint?.sendAttempted?'BLOCKED':'WAITING');s.saveJob(job);s.pause(job.batchId);
  }
  private correct(job:ContentJob,reason:string):void{
    const s=this.service;this.saveRequest(job,'INVALID');job.error=reason;
    const req=job.operationId?s.store.request(job.operationId):undefined;
    if(req&&req.checkpoint?.completedInvalid===true&&this.fallbackShopeeCover(job,req))return;
    if(job.studio){if(job.checkpoint?.inputConflict)job.studio.conflict=String(job.checkpoint.inputConflict);job.state=job.videoAssetId?'NEEDS_REVIEW':'NEEDS_FIX';if(job.stage==='caption'){job.studio.caption.status='invalid';job.studio.caption.error=reason;}s.saveJob(job);return;}
    if((job.corrections?.[job.stage]??0)>=1){job.state=['analysis','copy'].includes(job.stage)?'DRAFT':'NEEDS_FIX';s.saveJob(job);return;}
    job.corrections={...job.corrections,[job.stage]:1};delete job.operationId;job.checkpoint=null;job.state=['analysis','copy'].includes(job.stage)?'PREPARING':'QUEUED';s.saveJob(job);
  }
  private async accept(job:ContentJob):Promise<void>{
    if(job.studio){try{await this.acceptDirect(job);}catch(error){if(!(error instanceof ResultIdentityConflict))throw error;job.state='BLOCKED';job.error=error.message;this.saveRequest(job,'WAITING');this.service.saveJob(job);this.service.pause(job.batchId);}return;}
    const s=this.service,cp=job.checkpoint!;const path=typeof cp.textPath==='string'?cp.textPath:typeof cp.downloadedPath==='string'?cp.downloadedPath:null;
    if(!cp.completed||cp.jobId!==job.id||cp.stage!==job.stage||(job.operationId&&cp.requestId!==job.operationId))throw new Error('Result receipt is incomplete or belongs to another request');
    if(!path)throw new Error('Missing durable result');const file=contained(s.root,path),output=contained(s.root,s.outputPath(job));if(!file.startsWith(output+sep)||await digest(file)!==(cp.textSha256??cp.downloadedSha256))throw new Error('Worker result identity/hash conflict');
    if(['analysis','copy'].includes(job.stage)){
      const text=await readFile(file,'utf8');let raw:unknown,analysis:ReturnType<typeof parsedAnalysis>|undefined,plan:ContentJob['plan']|undefined;
      try{raw=parseMetaJson(text);if(job.stage==='analysis')analysis=parsedAnalysis(raw);else{plan=buildMetaPlan(raw,job,job.operationId!);const conflicts=s.copyConflicts(job,plan);if(conflicts.length)throw new Error(conflicts.join('; '));}}
      catch(e){const reason=e instanceof Error?e.message:'Invalid completed JSON';if(job.stage==='copy'&&raw)try{if(job.promptTemplates)job.promptDraft={output:bundleOutputSchema.parse(raw),requestId:job.operationId!,error:reason};else job.creativeDraft={...metaDraft(raw,job,job.operationId!),error:reason};}catch{}this.correct(job,reason);return;}
      // Storage failures are recoverable from the same receipt, never grounds for another send.
      if(analysis){const asset=s.store.asset(job.product.productAssetId!)!;job.analysis={data:analysis,requestId:job.operationId!,imageSha256:asset.sha256};s.store.cache(analysisKey(job,asset.sha256),job.analysis);this.saveRequest(job,'COMPLETED');this.advance(job,'copy');}
      else{job.plan=plan!;delete job.creativeDraft;delete job.promptDraft;job.planLocked=false;this.saveRequest(job,'COMPLETED');this.advance(job,'image');job.state='DRAFT';s.saveJob(job);}return;
    }
    if(job.stage==='image'){
      const scene=await saveImage(s.root,s.store,await readFile(file),'scene',job.id);
      job.sceneAssetId=scene.id;this.saveRequest(job,'COMPLETED');this.advance(job,'video');
    }else{
      const asset=await registerVideo(s.root,s.store,file,job.id);job.videoAssetId=asset.id;job.technical=await verifyVideo(file,job.channel.duration,job.channel.audio);this.saveRequest(job,'COMPLETED');job.state=job.technical.technicalPass?'NEEDS_REVIEW':'NEEDS_FIX';job.error=job.technical.technicalPass?null:'ไฟล์วิดีโอไม่ผ่านการตรวจ ดูผลตรวจแล้วสร้างงานรุ่นใหม่';s.saveJob(job);
    }
  }
  private async saveDirectVideo(job:ContentJob):Promise<void>{
    const s=this.service,cp=job.checkpoint!;
    if(cp.jobId!==job.id||cp.requestId!==job.operationId||cp.stage!=='ugc'||!cp.downloadedPath)throw new ResultIdentityConflict('Video receipt identity conflict');
    const file=this.receiptFile(job,String(cp.downloadedPath));if(await digest(file)!==cp.downloadedSha256)throw new ResultIdentityConflict('Video receipt hash conflict');
    job.studio!.rawVideoSha256=String(cp.downloadedSha256);let finalFile=file,finalSha256=String(cp.downloadedSha256);
    const assetIdx=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_asset_projection'").get()?'INDEXED BY content_asset_projection':'';
    const currentVideo=job.videoAssetId?s.store.asset(job.videoAssetId):undefined;
    const shopeeStudio=isShopeePromptStudio(job.studio!.template)?parseShopeePromptStudio(job.studio!.template):null;
    const shopeePaceFactor=shopeeStudio?resolveShopeeSpeechBudget(shopeeStudio.styles).paceFactor:1;
    if(job.coverAssetId||shopeePaceFactor>1){
      const coverAsset=job.coverAssetId?s.store.asset(job.coverAssetId):null;
      if(job.coverAssetId&&(!coverAsset||coverAsset.jobId!==job.id||coverAsset.role!=='cover'))throw new ResultIdentityConflict('Cover asset missing for video mux');
      const coveredFile=join(dirname(file),'video-covered.mp4');
      if(currentVideo&&currentVideo.jobId===job.id&&currentVideo.role==='video'&&currentVideo.path===coveredFile&&existsSync(coveredFile)&&await digest(coveredFile)===currentVideo.sha256){
        finalFile=coveredFile;finalSha256=currentVideo.sha256;
      }else{
        if(shopeeStudio&&shopeePaceFactor>1){
          await processShopeeVideoPost({rawVideoPath:file,outPath:coveredFile,coverPath:coverAsset?contained(s.root,coverAsset.path):null,paceFactor:shopeePaceFactor});
        }else if(coverAsset){
          await embedCoverIntoVideo(file,contained(s.root,coverAsset.path),coveredFile);
        }
        finalFile=coveredFile;finalSha256=await digest(coveredFile);
      }
    }
    const sameCurrent=!!(currentVideo&&currentVideo.jobId===job.id&&currentVideo.role==='video'&&currentVideo.path===finalFile&&currentVideo.sha256===finalSha256),existing=!sameCurrent?s.store.db.prepare(`SELECT id FROM assets ${assetIdx} WHERE json_extract(json,'$.jobId')=? AND json_extract(json,'$.role')='video' AND json_extract(json,'$.path')=? AND json_extract(json,'$.sha256')=? ORDER BY rowid LIMIT 1`).get(job.id,finalFile,finalSha256) as {id:string}|undefined:undefined;
    const asset=sameCurrent?currentVideo!:existing?s.store.asset(existing.id):await registerVideo(s.root,s.store,finalFile,job.id);
    if(!asset||asset.jobId!==job.id||asset.role!=='video'||asset.sha256!==finalSha256||asset.path!==finalFile)throw new ResultIdentityConflict('Registered video identity/hash conflict');
    if(!job.videoAssetId||job.videoAssetId!==asset.id||!job.technical||job.technical.sha256!==asset.sha256){job.videoAssetId=asset.id;job.technical=await verifyVideo(finalFile,10,true,(job.studio!.template.includes(STYLE_MARKER)||isShopeePromptStudio(job.studio!.template)));job.studio!.videoReceivedAt??=new Date().toISOString();s.saveJob(job);}
  }
  private receiptFile(job:ContentJob,path:string):string {
    try{const file=contained(this.service.root,path);if(!file.startsWith(contained(this.service.root,this.service.outputPath(job))+sep))throw new ResultIdentityConflict('Result receipt path conflict');return file;}
    catch(error){if(error instanceof Error&&['Path outside content root','Linked content path rejected'].includes(error.message))throw new ResultIdentityConflict('Result receipt path conflict');throw error;}
  }
  private async acceptShopeeTurn(job:ContentJob,request:MetaRequest):Promise<void>{
    const s=this.service,studio=job.studio!,cp=job.checkpoint!;
    if(!identifiedMetaRequest(request)||cp.conversationUrl!==job.conversationUrl||cp.parentRequestId!==studio.shopeeParentRequestId)throw new ResultIdentityConflict('Shopee turn conversation identity conflict');
    const settings=parseShopeePromptStudio(studio.template);
    const index=assignJobIndex(s.store.db,job.id);
    if(job.stage==='analysis'){
      if(cp.nativePlan!==true||(cp.analysisRepair===true)!==!!studio.nativeRepair||typeof cp.textPath!=='string')throw new ResultIdentityConflict('Shopee planning receipt missing');
      const file=this.receiptFile(job,cp.textPath);
      if(await digest(file)!==cp.textSha256)throw new ResultIdentityConflict('Shopee planning receipt hash conflict');
      const result=parseShopeePlan(await readFile(file,'utf8'),job.product.title,index,!!studio.nativeRepair,settings.styles,shopeeRetryRequireNoFace(s,job,settings.styles.presence_mode));
      let errors=result.kind==='invalid'?[...result.errors]:[];
      const scriptToCount=result.kind==='valid'?result.plan.video_plan.thai_script:result.kind==='invalid'?result.thaiScriptCandidate:undefined;
      if(scriptToCount){
        const speech=await countThaiSyllables(s.settings().pythonPath,scriptToCount).catch(()=>null);
        if(!speech){
          if(result.kind==='valid'){
            if(!this.currentResult(job))throw new StaleMetaResult('Shopee planning result superseded');
            deferResult(s,job,'ตรวจพยางค์ภาษาไทยชั่วคราวไม่สำเร็จ · จะตรวจซ้ำจากไฟล์ผลลัพธ์เดิมอัตโนมัติ');
            return;
          }
        }else{
          const budget=resolveShopeeSpeechBudget(settings.styles);
          const minSyllables=studio.nativeRepair?budget.minRepairAccept:budget.minAccept,maxSyllables=studio.nativeRepair?budget.maxRepairAccept:budget.maxAccept;
          if(speech.count<minSyllables||speech.count>maxSyllables)errors.push(`thai_script: นับได้ ${speech.count} พยางค์ ต้องมี ${budget.targetMin}–${budget.targetMax} พยางค์ (ยอมรับ ${minSyllables}–${maxSyllables})`);
        }
      }
      if(!this.currentResult(job))throw new StaleMetaResult('Shopee planning result superseded');
      s.store.db.transaction(()=>{
        if(result.kind==='conflict'){
          this.saveRequest(job,'COMPLETED');
          studio.conflict=result.reason;
          job.state='NEEDS_FIX';
          job.error='INPUT_CONFLICT: '+result.reason;
          s.saveJob(job);return;
        }
        if(result.kind==='invalid'||errors.length){
          this.saveRequest(job,'INVALID');
          job.error='SHOPEE_PLAN_INVALID: '+errors.join('; ');
          if(studio.nativeRepair){
            job.state='NEEDS_FIX';s.saveJob(job);return;
          }
          studio.nativeRepair={parentPrompt:String(cp.prompt),conversationUrl:job.conversationUrl!,errors};
          job.corrections={...job.corrections,analysis:1};
          this.advanceShopeeTurn(job,request.id,'analysis');
          return;
        }
        const plan=result.plan,caption=plan.caption_raw,media=renderShopeeMedia(settings,job.product.title,index,plan);
        validateDirectPrompt(media.cover);validateDirectPrompt(media.video);
        studio.shopeePlan=plan;studio.shopeeCoverRequired=!!media.cover;
        studio.archetype=plan.product_blueprint.is_fashion_item?'APPAREL':'GENERAL';
        studio.nativePostText='[POST_TEXT]'+caption+'[/POST_TEXT]';studio.plannedCaption=caption;
        studio.caption={...studio.caption,text:caption,characters:Array.from(caption).length,status:'valid',revision:studio.caption.revision+1,error:null,sourceRequestId:request.id};
        delete studio.nativeRepair;
        job.plan={...job.plan,caption,script:plan.video_plan.thai_script,imagePrompt:media.cover,videoPrompt:media.video,model:'Meta.ai'};
        studio.promptHash=sha256(media.video);studio.inputHash=directInputHash(job);
        this.saveRequest(job,'COMPLETED');
        this.advanceShopeeTurn(job,request.id,media.cover?'cover':'ugc');
      }).immediate();
      return;
    }
    if(job.stage!=='cover'||typeof cp.downloadedPath!=='string'||typeof cp.downloadedSha256!=='string')throw new ResultIdentityConflict('Shopee cover receipt missing');
    const file=this.receiptFile(job,cp.downloadedPath);
    if(await digest(file)!==cp.downloadedSha256)throw new ResultIdentityConflict('Shopee cover receipt hash conflict');
    const cover=await readCoverAsset(s.root,file,job.id,cp.downloadedSha256).catch((error:unknown)=>{
      if(error instanceof Error&&/^(Invalid cover image|Cover must)/.test(error.message))return null;
      throw error;
    });
    if(!this.currentResult(job))throw new StaleMetaResult('Shopee cover result superseded');
    s.store.db.transaction(()=>{
      if(!cover){
        this.saveRequest(job,'INVALID');
        if(this.fallbackShopeeCover(job,request))return;
        job.state='NEEDS_FIX';job.error='ไฟล์ปกจาก Meta ไม่ผ่านการตรวจ PNG/JPEG 9:16';s.saveJob(job);return;
      }
      s.store.putAsset(cover);job.coverAssetId=cover.id;
      this.saveRequest(job,'COMPLETED');
      this.advanceShopeeTurn(job,request.id,'ugc');
    }).immediate();
  }
  private fallbackShopeeCover(job:ContentJob,request:MetaRequest):boolean{
    const s=this.service;
    if(!job.studio||!isShopeePromptStudio(job.studio.template)||job.stage!=='cover'||!identifiedMetaRequest(request)||request.checkpoint?.conversationUrl!==job.conversationUrl||typeof request.checkpoint?.prompt!=='string'||sha256(request.checkpoint.prompt)!==request.promptHash)return false;
    job.studio.shopeeCoverRequired=false;job.coverAssetId=null;
    const run=job.runId?s.store.run(job.runId):undefined;
    if(run&&run.state==='WAITING_RESULTS'){run.state='RUNNING';s.store.putRun(run);}
    this.advanceShopeeTurn(job,request.id,'ugc');
    return true;
  }
  private advanceShopeeTurn(job:ContentJob,parentId:string,stage:'analysis'|'cover'|'ugc'):void{
    const s=this.service;
    job.studio!.shopeeParentRequestId=parentId;
    job.stage=stage;delete job.operationId;job.checkpoint=null;job.error=null;job.state='QUEUED';
    s.saveJob(job);
    new ProductionDrain(s.store,s.repos).advanceShopeeTurn(job,parentId);
  }
  private async acceptDirect(job:ContentJob):Promise<void>{
    const s=this.service,cp=job.checkpoint!,request=job.operationId?s.store.request(job.operationId):undefined;
    if(!cp.completed||cp.jobId!==job.id||cp.requestId!==job.operationId||cp.stage!==job.stage||!request||request.promptHash!==sha256(String(cp.prompt)))throw new ResultIdentityConflict('Incomplete or mismatched direct receipt');
    const shopee=isShopeePromptStudio(job.studio!.template);
    if(shopee&&(job.stage==='analysis'||job.stage==='cover')){await this.acceptShopeeTurn(job,request);return;}
    if(shopee&&(job.stage==='ugc'?(!identifiedMetaRequest(request)||cp.parentRequestId!==job.studio!.shopeeParentRequestId||!job.studio!.shopeePlan||job.studio!.shopeeCoverRequired&&!job.coverAssetId):(!identifiedMetaRequest(request)||cp.parentRequestId!==undefined||cp.conversationUrl!==job.conversationUrl||!job.videoAssetId)))throw new ResultIdentityConflict('Shopee video receipt identity conflict');
    if(job.stage==='analysis'&&job.studio?.template.includes(STYLE_MARKER)){
      if(cp.nativePlan!==true||(cp.analysisRepair===true)!==!!job.studio.nativeRepair)throw new ResultIdentityConflict('Native planner receipt contract changed');
      if(!cp.textPath)throw new ResultIdentityConflict('Analysis receipt missing textPath');
      const file=this.receiptFile(job,String(cp.textPath));
      if(await digest(file)!==cp.textSha256)throw new ResultIdentityConflict('Analysis receipt hash conflict');
      const styleConfig=parseStyleConfig(job.studio.template);
      const hookOverlay=legacyHookOverlay(job.studio.template)?'on':'off';
      const result=planRoundOneResponse(await readFile(file,'utf8'),job.product.title,{...styleConfig,hook_overlay:hookOverlay});
      if(!this.currentResult(job))throw new StaleMetaResult('ผลวางแผนเดิมไม่ตรงกับงานปัจจุบัน');
      if(result.kind==='conflict'){
        s.store.db.transaction(()=>{this.saveRequest(job,'COMPLETED');job.studio!.conflict=result.reason;job.state='NEEDS_FIX';job.error='PAUSED_INPUT_CONFLICT: '+result.reason;s.saveJob(job);}).immediate();return;
      }
      if(result.kind==='invalid'){
        s.store.db.transaction(()=>{
          this.saveRequest(job,'INVALID');
          if(!job.studio!.nativeRepair&&job.conversationUrl&&typeof cp.prompt==='string'){
            job.studio!.nativeRepair={parentPrompt:cp.prompt,conversationUrl:job.conversationUrl,errors:result.errors};
            job.corrections={...job.corrections,analysis:1};delete job.operationId;job.checkpoint=null;job.state='QUEUED';job.error=result.errors.join('; ');
          }else{
            job.state='NEEDS_FIX';job.error='ROUND1_VALIDATION_FAILED: '+result.errors.join('; ');
          }
          s.saveJob(job);
        }).immediate();return;
      }
      let syllables:Awaited<ReturnType<typeof countThaiSyllables>>;
      try{syllables=await countThaiSyllables(s.settings().pythonPath,result.plan.speech_and_native_overlay.thai_script);}
      catch{if(!this.currentResult(job))throw new StaleMetaResult('ผลวางแผนเดิมไม่ตรงกับงานปัจจุบัน');if(job.checkpoint?.sendAttempted){deferResult(s,job,'ตรวจพยางค์ภาษาไทยชั่วคราวไม่สำเร็จ · จะตรวจซ้ำจากไฟล์ผลลัพธ์เดิมอัตโนมัติ');return;}job.state='NEEDS_FIX';job.error='SYLLABLE_VERIFICATION_UNAVAILABLE: ตรวจจำนวนพยางค์จริงก่อนสร้างวิดีโอ';this.saveRequest(job,'COMPLETED');s.saveJob(job);return;}
      if(!this.currentResult(job))throw new StaleMetaResult('ผลวางแผนเดิมไม่ตรงกับงานปัจจุบัน');
      // The independent Python counter is authoritative; the model's declared count is only a hint.
      // Length is already auto-sanitized from Thai characters, so the declared 32–38 range is not a gate.
      result.plan.speech_and_native_overlay.syllable_count=syllables.count;
      const style=parseStyleConfig(job.studio.template);
      const videoPrompt=buildRoundTwoPrompt(result.plan,{textEnabled:style.text!=='off',priceTagEnabled:style.pricetag!=='off',styleConfig:style});
      validateDirectPrompt(videoPrompt);
      s.store.db.transaction(()=>{
        this.saveRequest(job,'COMPLETED');
        job.studio!.nativePlan=result.plan;job.studio!.nativePlanRequestId=request.id;job.studio!.nativePostText=result.postText;job.studio!.plannedCaption=result.caption;
        job.studio!.caption={...job.studio!.caption,text:result.caption,characters:Array.from(result.caption).length,status:'valid',revision:job.studio!.caption.revision+1,error:null,warning:null,sourceRequestId:request.id};
        delete job.studio!.nativeRepair;
        job.plan.caption=result.caption;job.plan.videoPrompt=videoPrompt;job.plan.model='Meta.ai';job.studio!.promptHash=sha256(videoPrompt);job.studio!.inputHash=directInputHash(job);job.planLocked=true;
        job.stage='ugc';delete job.operationId;job.checkpoint=null;job.conversationUrl=null;job.error=null;job.state='QUEUED';s.saveJob(job);
      }).immediate();
      new ProductionDrain(s.store,s.repos).preparedSnapshot(job);return;
    }
    if(job.stage==='analysis'){if(!cp.textPath)throw new ResultIdentityConflict('Analysis receipt missing textPath');const file=this.receiptFile(job,String(cp.textPath));if(await digest(file)!==cp.textSha256)throw new ResultIdentityConflict('Analysis receipt hash conflict');const raw=await readFile(file,'utf8');let plan:AutopilotProductPlan;try{plan=parseAutopilotProductPlan(raw,job.product.title,String(cp.prompt).includes('{"version":2,')?2:1);if(plan.version===2&&!plan.conflict){const result=plannedCaptionCheck(s,job,plan);if(result.status!=='valid')throw Error(result.error??'แคปชั่นจากแผนไม่ผ่าน');plan.sourceRequestId=request.id;}}catch(err){this.saveRequest(job,'INVALID');const msg=err instanceof Error?err.message:'แผน JSON ไม่ถูกต้อง';if((job.corrections?.analysis??0)<1){job.corrections={...job.corrections,analysis:1};delete job.operationId;job.checkpoint=null;job.conversationUrl=null;job.state='QUEUED';job.error=msg;s.saveJob(job);return;}job.stage='ugc';delete job.operationId;job.checkpoint=null;job.conversationUrl=null;job.state='NEEDS_FIX';job.error='สร้างแผนสินค้าไม่สำเร็จ: '+msg;s.saveJob(job);return;}const productAsset=job.product.productAssetId?s.store.asset(job.product.productAssetId):undefined;if(!productAsset)throw new ResultIdentityConflict('Missing product asset for analysis receipt');const cacheKey=autopilotPlanCacheKey(job,productAsset.sha256,plan.version);s.store.cache(cacheKey,plan);this.saveRequest(job,'COMPLETED');if(plan.conflict){job.stage='ugc';delete job.operationId;job.checkpoint=null;job.conversationUrl=null;job.studio!.conflict=plan.conflictReason??'ข้อมูลสินค้าขัดแย้งกับภาพ';job.state='NEEDS_FIX';job.error='ชื่อสินค้าและภาพขัดแย้ง: '+job.studio!.conflict;s.saveJob(job);return;}job.stage='ugc';delete job.operationId;job.checkpoint=null;job.conversationUrl=null;job.error=null;job.state='QUEUED';applyAutopilotPlanToJob(s,job,plan,cacheKey);new ProductionDrain(s.store,s.repos).preparedSnapshot(job);s.saveJob(job);return;}
    if(job.stage==='ugc'){if(!cp.downloadedPath)throw new ResultIdentityConflict('Video receipt identity conflict');const vFile=this.receiptFile(job,String(cp.downloadedPath));if(await digest(vFile)!==cp.downloadedSha256)throw new ResultIdentityConflict('Video receipt hash conflict');}
    let raw='';if(cp.textPath){const file=this.receiptFile(job,String(cp.textPath));if(await digest(file)!==cp.textSha256)throw new ResultIdentityConflict('Caption receipt hash conflict');raw=await readFile(file,'utf8');}
    const videoOnly=job.stage==='ugc'&&(shopee||job.studio?.planCacheKey?.startsWith('autopilot-plan-v2:')===true||!!job.studio?.template.includes(STYLE_MARKER)&&!!job.studio.nativePlan);
    if((cp.videoOnly===true)!==videoOnly)throw new ResultIdentityConflict('Video result contract changed');
    if(!videoOnly)acceptCaption(s,job,raw,request.id);
    if(job.stage==='ugc')await this.saveDirectVideo(job);
    this.saveRequest(job,'COMPLETED');
    if(job.stage==='ugc'){job.studio!.videoRequestId=request.id;if(job.conversationUrl)job.studio!.videoConversationUrl=job.conversationUrl;}
    const recovery=new ProductionRecovery(s.store,s.repos),managed=recovery.chain(job.id);
    if(managed&&job.studio!.caption.status!=='valid'){job.state='NEEDS_REVIEW';s.saveJob(job);}
    if(job.stage==='ugc'&&job.studio!.caption.status!=='valid'&&!job.studio!.caption.repairAttempted&&!job.studio!.conflict&&job.technical?.technicalPass===true&&job.conversationUrl&&(!managed||!!recovery.reserveRetry(job,'caption'))){
      s.store.db.transaction(()=>{job.studio!.caption.repairAttempted=true;job.stage='caption';delete job.operationId;job.checkpoint=null;job.state='QUEUED';job.error=null;if(managed)recovery.activateSameJob(job.id);s.saveJob(job);}).immediate();
    }else{job.state=job.technical?.technicalPass===true&&!job.studio!.conflict?'NEEDS_REVIEW':'NEEDS_FIX';job.error=job.studio!.conflict??(job.technical?.technicalPass!==true?(job.studio!.template.includes(STYLE_MARKER)?nativeVideoFailure(job.technical):'ไฟล์วิดีโอไม่ผ่านการตรวจ'):job.studio!.caption.error);}
    s.saveJob(job);
  }
}
