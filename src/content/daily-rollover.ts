import {randomUUID} from 'node:crypto';
import {bangkokDate} from '../core/use-events.js';
import {dailyBacklogRows} from './daily.js';
import {freezeDailyProductSetCarryover} from './daily-product-set-plan.js';
import {ProductionRecovery} from './production-recovery.js';
import {ProductionQueue} from './production-queue.js';
import {presetSnapshot} from './prompt-presets.js';
import {assignJobIndex} from './job-index.js';
import {releasedProductionJobSql} from './production-status.js';
import {permanentFailureSql} from './permanent-failure.js';
import {INTERRUPTED_SEND_HOLD} from './recovery.js';
import {dataWaiting,knownUnsent} from './product-data.js';
import {libraryCleared} from './lifecycle.js';
import type {ContentService} from './service.js';
import {hydratePromptJson} from './database.js';
import type {Batch,ContentJob,ContentRun,MetaRequest} from './contracts.js';

const reasons=new WeakMap<ContentService,string>();
const blockedCache=new WeakMap<ContentService,{stamp:string;reason:string;verifiers:Array<()=>boolean>}>();
export const rolloverBlockReason=(s:ContentService):string|null=>reasons.get(s)??null;

function rolloverStamp(s:ContentService,date:string):string {
 const db=s.store.db;
 const changes=(db.prepare('SELECT total_changes() n').get() as {n:number}).n;
 const dv=db.pragma('data_version',{simple:true});
 const target=s.repos.settings.get('workspace:target')?.value.state??'';
 const controls=s.repos.settings.get('workspace:controls')?.value.state??'';
 const round=s.repos.rounds.latestNormal();
 return JSON.stringify([date,dv,changes,s.hasBusyJob(),[...s.preparing].sort(),target,controls,round?.roundId??'',round?.status??'']);
}

function unreleasedOldJobs(s:ContentService,date:string):ContentJob[] {
 const db=s.store.db;
 const idx=db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
 const rows=db.prepare(`SELECT j.id,j.batch_id batchId,j.channel_id channelId,json_extract(j.json,'$.product.shopId') shopId,json_extract(j.json,'$.product.itemId') itemId FROM jobs j ${idx} JOIN batches b ON b.id=j.batch_id
  WHERE json_extract(b.json,'$.localDate')<? AND j.state NOT IN ('CANCELLED','FAILED') AND NOT ${permanentFailureSql('j')}
  AND (j.state<>'DRAFT' OR (json_extract(j.json,'$.studio') IS NOT NULL)=0)
  AND json_extract(j.json,'$.studio') IS NOT NULL
  AND NOT (j.state='APPROVED' AND ${releasedProductionJobSql('j')})
  AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision)
  AND NOT EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=j.id AND r.kind IN ('published','submitted'))
  ORDER BY b.rowid,j.rowid`).all(date) as {id:string;batchId:string;channelId:string;shopId:string;itemId:string}[];
 return rows.filter(r=>!s.generationSuppressed({id:r.id,batchId:r.batchId,channelId:r.channelId,product:{shopId:r.shopId,itemId:r.itemId}})).map(r=>s.getJob(r.id));
}

function findRolloverBlocker(s:ContentService,date:string,old:ContentJob[],oldBatches:Map<string,Batch>):{reason:string;verifiers:Array<()=>boolean>}|null {
 const db=s.store.db,verifiers:Array<()=>boolean>=[];
 const currentFor=(j:ContentJob)=>db.prepare(`SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND j.channel_id=? AND j.product_id=? AND j.state NOT IN ('CANCELLED','FAILED') AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision) ORDER BY j.rowid DESC LIMIT 1`).get(date,j.channelId,j.product.shopId+':'+j.product.itemId) as {id:string}|undefined;
 const recovery=new ProductionRecovery(s.store,s.repos),getOldBatch=(id:string)=>{let b=oldBatches.get(id);if(!b){b=s.getBatch(id);oldBatches.set(id,b);}return b;};
 for(const j of old){
  if(s.isJobBusy(j.id)||s.preparing.has(j.batchId)){
   verifiers.push(()=>s.isJobBusy(j.id)||s.preparing.has(j.batchId));
   return {reason:'รอให้งานผลิตเดิมที่กำลังทำอยู่หยุดก่อนจัดงานข้ามวัน',verifiers};
  }
  if(db.prepare('SELECT 1 FROM packages WHERE job_id=? LIMIT 1').get(j.id)||db.prepare('SELECT 1 FROM publication_receipts WHERE package_id=? LIMIT 1').get(j.id))return {reason:'ตรวจคลิปหรือหลักฐานการส่งของงาน '+j.id+' ก่อนจัดงานข้ามวัน',verifiers};
  const requests=(db.prepare('SELECT json FROM meta_requests WHERE job_id=?').all(j.id) as {json:string}[]).map(r=>hydratePromptJson<MetaRequest>(db,r.json)),channel=s.store.channel(j.channelId),hold=recovery.chain(j.id)?.holdReason;
  if(requests.some(r=>r.recovery?.scope==='account'||r.checkpoint?.blockedCode||r.checkpoint?.inputConflict)||j.checkpoint?.blockedCode||j.checkpoint?.inputConflict||j.studio?.conflict)return {reason:'ตรวจบัญชีหรือหลักฐานคำขอของงาน '+j.id+' ก่อนจัดงานข้ามวัน',verifiers};
  if(!channel||channel.deviceId!==j.channel.deviceId||channel.publishingAccountId!==j.channel.publishingAccountId)return {reason:'ตรวจการผูกโทรศัพท์และบัญชีของงาน '+j.id+' ก่อนจัดงานข้ามวัน',verifiers};
  if(j.state==='BLOCKED'&&!hold){
   const waiting=dataWaiting(j)&&j.error===j.studio?.dataCheck?.reason,unsent=waiting?knownUnsent(s,j):false;
   if(!(waiting&&unsent)){
    if(waiting)verifiers.push(()=>knownUnsent(s,j)===unsent);
    return {reason:'ตรวจเหตุที่งาน '+j.id+' ถูกพักก่อนจัดงานข้ามวัน',verifiers};
   }
  }
  if(hold&&(![INTERRUPTED_SEND_HOLD,'Submission paused before Enter; original checkpoint retained'].includes(hold)||!requests.some(r=>r.id===j.operationId&&['RESERVED','SUBMITTING','SUBMITTED','WAITING'].includes(r.status))))return {reason:'ตรวจเงื่อนไขพักงาน '+j.id+': '+hold,verifiers};
  const existing=currentFor(j),current=existing?s.store.job(existing.id):undefined;
  if(existing&&current&&(getOldBatch(j.batchId).state==='PAUSED'||j.runId&&s.store.run(j.runId)?.state==='PAUSED')&&(!current.runId||s.store.run(current.runId)?.state!=='PAUSED'))return {reason:'งานเดิม '+j.id+' ถูกพักไว้ · ตรวจงานของวันนี้ก่อนรวมคิว',verifiers};
  const currentRun=current?.runId?s.store.run(current.runId):undefined,currentBatch=current?s.store.batch(current.batchId):undefined;
  if(existing&&(!current||!currentRun||currentRun.kind!=='produce'||currentRun.batchId!==current.batchId||!currentRun.jobIds.includes(current.id)||!['RUNNING','PAUSED'].includes(currentRun.state)||!currentBatch||currentBatch.state==='PAUSED'&&currentRun.state!=='PAUSED'||current.channel.deviceId!==channel.deviceId||current.channel.publishingAccountId!==channel.publishingAccountId))return {reason:'ตรวจรอบผลิตและบัญชีของงานวันนี้ '+existing.id+' ก่อนรวมคิว',verifiers};
  if(current&&(s.preparing.has(current.batchId)||s.generationSuppressed(current)||libraryCleared(s.store,current.id)||recovery.chain(current.id))){
   if(s.preparing.has(current.batchId))verifiers.push(()=>s.preparing.has(current.batchId));
   return {reason:'ตรวจการพักหรือการเตรียมงานวันนี้ '+current.id+' ก่อนรวมคิว',verifiers};
  }
  if(current&&currentBatch){
   const hasItem=s.repos.dailyItems.contains(currentBatch.dailySetId,current.product.shopId,current.product.itemId);
   const activeItem=hasItem&&s.repos.dailyItems.listForSet(currentBatch.dailySetId).some(item=>item.dailyItemId===current.product.dailyItemId&&item.status!=='removed');
   if(hasItem&&!activeItem){
    const setId=currentBatch.dailySetId,shopId=current.product.shopId,itemId=current.product.itemId,dailyItemId=current.product.dailyItemId;
    verifiers.push(()=>s.repos.dailyItems.contains(setId,shopId,itemId)&&!s.repos.dailyItems.listForSet(setId).some(item=>item.dailyItemId===dailyItemId&&item.status!=='removed'));
    return {reason:'ตรวจสินค้าของงานวันนี้ '+existing!.id+' ก่อนรวมคิว',verifiers};
   }
  }
  if(existing&&(!current||s.isJobBusy(existing.id)||!['PREPARING','QUEUED'].includes(current.state)||current.stage!=='ugc'||current.planLocked||JSON.stringify(current.plan)!==JSON.stringify({script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''})||!current.studio||current.studio.workflow!=='meta-direct-v1'||current.studio.version!==2||current.studio.caption.text||current.studio.caption.characters||current.studio.caption.status!=='pending'||current.studio.caption.repairAttempted||current.studio.caption.error||current.studio.caption.warning||current.studio.caption.sourceRequestId||current.studio.dataCheck||current.studio.promptHash||current.studio.inputHash||current.studio.imageSha256||current.studio.presenterSha256||current.studio.videoReceivedAt||current.studio.videoRequestId||current.studio.videoConversationUrl||current.studio.conflict||current.studio.shopeePlan||current.studio.shopeeCoverRequired||current.studio.shopeeParentRequestId||current.studio.nativePlan||current.studio.nativePlanRequestId||current.studio.nativePostText||current.studio.nativeRepair||current.studio.rawVideoSha256||current.studio.plannedCaption||current.studio.planCacheKey||current.studio.archetype||current.studio.presentationMode||current.studio.hookText||current.studio.hookBurnedAt||current.studio.variantSlot||current.studio.variationSeed||current.operationId||current.submissions||current.checkpoint||current.conversationUrl||current.error||current.sceneAssetId||current.coverAssetId||current.videoAssetId||current.technical||current.review||current.analysis||current.creativeDraft||current.promptDraft||current.promptTemplates||current.corrections||db.prepare('SELECT 1 FROM meta_requests WHERE job_id=? LIMIT 1').get(existing.id)||db.prepare('SELECT 1 FROM packages WHERE job_id=? LIMIT 1').get(existing.id))){
   if(s.isJobBusy(existing.id))verifiers.push(()=>s.isJobBusy(existing.id));
   return {reason:'ตรวจงานของวันนี้ '+existing.id+' ก่อนรวมกับงานข้ามวัน',verifiers};
  }
 }
 return null;
}

/** Classify the previous day's local obligations before either scheduler can admit more work. */
export function rolloverDailyProduction(s:ContentService,at=new Date().toISOString()):boolean {
 const date=bangkokDate(at),key='production-rollover:'+date,blocked=(reason:string,verifiers:Array<()=>boolean>=[],stamp?:string)=>{reasons.set(s,reason);if(stamp)blockedCache.set(s,{stamp,reason,verifiers});else blockedCache.delete(s);return false;};
 if(s.store.cached(key)){reasons.delete(s);blockedCache.delete(s);return true;}
 if(['workspace:target','workspace:controls'].some(key=>s.repos.settings.get(key)?.value.state==='applying'))return blocked('รอการตั้งค่าและคำสั่งควบคุมเดิมบันทึกให้เสร็จก่อนจัดงานข้ามวัน');
 new ProductionRecovery(s.store,s.repos).healResolvedDeadlineHolds(s);
 const stamp=rolloverStamp(s,date),cached=blockedCache.get(s);
 if(cached&&cached.stamp===stamp&&cached.verifiers.every(ok=>ok())){reasons.set(s,cached.reason);return false;}
 const old=unreleasedOldJobs(s,date),oldBatches=new Map<string,Batch>();
 const preBlocker=findRolloverBlocker(s,date,old,oldBatches);
 if(preBlocker)return blocked(preBlocker.reason,preBlocker.verifiers,stamp);
 const batches=new Map<string,Batch>();
 return s.store.db.transaction(()=>{
  if(s.store.cached(key)){reasons.delete(s);blockedCache.delete(s);return true;}
  const txOld=unreleasedOldJobs(s,date),txBatches=new Map<string,Batch>();
  const txBlocker=findRolloverBlocker(s,date,txOld,txBatches);
  if(txBlocker)return blocked(txBlocker.reason,txBlocker.verifiers);
  const currentFor=(j:ContentJob)=>s.store.db.prepare(`SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND j.channel_id=? AND j.product_id=? AND j.state NOT IN ('CANCELLED','FAILED') AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision) ORDER BY j.rowid DESC LIMIT 1`).get(date,j.channelId,j.product.shopId+':'+j.product.itemId) as {id:string}|undefined;
  const recovery=new ProductionRecovery(s.store,s.repos),getOldBatch=(id:string)=>{let b=txBatches.get(id);if(!b){b=s.getBatch(id);txBatches.set(id,b);}return b;};
  const backlog=dailyBacklogRows(s,at);
  const snapshot=freezeDailyProductSetCarryover(s,at),before=structuredClone(snapshot);
  for(const job of backlog){const list=new Set(snapshot.productsByChannel[job.channelId]??[]);list.add(job.shopId+':'+job.itemId);snapshot.productsByChannel[job.channelId]=[...list].sort();}
  if(JSON.stringify(snapshot)!==JSON.stringify(before))s.store.cache('daily-product-set-carryover:'+date,snapshot);
  const queue=new ProductionQueue(s.store),groups=new Map<string,ContentJob[]>(),runs=new Map<string,ContentRun>(),result:Array<{oldId:string;newId:string}>=[];let unknownCount=0;
  for(const j of txOld){const pair=j.channelId+':'+j.product.shopId+':'+j.product.itemId;groups.set(pair,[...(groups.get(pair)??[]),j]);}
  for(const jobs of groups.values()){
   jobs.sort((a,b)=>{const left=getOldBatch(a.batchId),right=getOldBatch(b.batchId);return left.localDate.localeCompare(right.localDate)||a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id);});
   const j=jobs[jobs.length-1]!;
   const existing=currentFor(j);
   let batch:Batch|undefined,next:ContentJob;
   if(existing)next=s.getJob(existing.id);
   else{
    batch=batches.get(j.batchId);
    if(!batch){const oldBatch=getOldBatch(j.batchId);batch={...oldBatch,id:randomUUID(),purpose:'rollover',localDate:date,state:oldBatch.state==='PAUSED'?'PAUSED':'RUNNING',createdAt:at,jobs:[]};batches.set(j.batchId,batch);s.store.putBatch(batch);}
    const paused=batch.state==='PAUSED'||jobs.some(old=>!!old.runId&&s.store.run(old.runId)?.state==='PAUSED'),runKey=batch.id+':'+(paused?'PAUSED':'RUNNING');
    let run=runs.get(runKey);if(!run){run={id:randomUUID(),batchId:batch.id,kind:'produce',jobIds:[],state:paused?'PAUSED':'RUNNING',createdAt:at};runs.set(runKey,run);}
    const channel=s.effectiveProductionChannel(s.store.channel(j.channelId)!);
    next={...j,id:randomUUID(),batchId:batch.id,revision:1,channel:{...channel,duration:10,language:'ไทย',audio:true,imageFirst:true,subtitles:false},state:'PREPARING',stage:'ugc',studio:{version:2,workflow:'meta-direct-v1',sourceRoundId:j.studio!.sourceRoundId,...presetSnapshot(channel),caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}},plan:{script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''},planLocked:false,conversationUrl:null,sceneAssetId:null,coverAssetId:null,videoAssetId:null,technical:null,review:null,error:null,checkpoint:null,submissions:0,createdAt:at,updatedAt:at,runId:run.id};
    delete next.operationId;delete next.corrections;delete next.analysis;delete next.creativeDraft;delete next.promptDraft;delete next.promptTemplates;
    run.jobIds.push(next.id);
   }
   for(const oldJob of jobs){
    const requests=(s.store.db.prepare('SELECT json FROM meta_requests WHERE job_id=?').all(oldJob.id) as {json:string}[]).map(r=>hydratePromptJson<MetaRequest>(s.store.db,r.json));
    const original=structuredClone(oldJob);
    for(const r of requests)if(['RESERVED','SUBMITTING','SUBMITTED','WAITING'].includes(r.status))s.store.putRequest({...r,status:'BLOCKED',updatedAt:at});
    const unknown=requests.filter(r=>['SUBMITTING','SUBMITTED','WAITING'].includes(r.status)||r.resolution?.providerOutcome==='unknown');unknownCount+=unknown.length;
    s.store.cache('production-rollover:job:'+oldJob.id,{date,original,requests,newJobId:next.id,providerOutcome:unknown.length?'unknown':null});
    oldJob.state='CANCELLED';oldJob.error='ยกงานไปเริ่มใหม่ในวันถัดไป · เก็บหลักฐานคำขอเดิม';s.store.putJob({...oldJob,updatedAt:at});
    s.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('production-execution:'+oldJob.id);
    recovery.cancelled(oldJob.id);queue.settle(oldJob.id);result.push({oldId:oldJob.id,newId:next.id});
   }
   if(!existing){assignJobIndex(s.store.db,next.id,j.id);s.store.putJob(next);}
  }
  for(const run of runs.values())s.store.putRun(run);
  s.store.cache(key,{date,at,result,unknownCount,...(JSON.stringify(snapshot)!==JSON.stringify(before)?{carryoverBefore:before}: {})});reasons.delete(s);blockedCache.delete(s);return true;
 }).immediate();
}
