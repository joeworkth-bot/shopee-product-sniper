import {createHash} from 'node:crypto';
import type {ContentStore} from './database.js';
import type {ContentJob} from './contracts.js';
import type {Repositories} from '../storage/repositories.js';
import {exhaustibleUnknownRequest,originalReadScheduled,shopeeTurnDeadline,unreadableOriginalHistory} from './recovery.js';
import {deadlineObservation} from './no-video-result.js';
import {isPermanentlyFailed} from './permanent-failure.js';
import {isShopeePromptStudio} from './shopee-prompt-studio.js';

export const DRAIN_MS=30*60*1000;
type Outcome='pending'|'ready'|'failed'|'cancelled'|'manual';
interface Entry {jobId:string;revision:number;channelRevision:number;inputHash:string;requestId:string|null;stage:string;captionRequestId:string|null;references:Array<{id:string;sha256:string}>;outcome:Outcome;reason:string|null}
export interface DrainState {version:1;id:string;kind:'production'|'upload'|'operator';stopAt:string;endAt:string|null;controlRevision:number;additionalProductionStop?:string;entries:Entry[]}
const key='production-drain:current';
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const input=(j:ContentJob)=>{const {productAssetId,...product}=j.product;return hash([j.id,j.revision,j.batchId,j.channelId,j.channel,product,j.studio?.template,j.studio?.templateRevision]);};
/** Finishing rights belong to a frozen started cohort, never to a whole batch. */
export class ProductionDrain {
 constructor(readonly store:ContentStore,readonly repos?:Repositories){}
 state():DrainState|null{return this.store.cached<DrainState>(key)??null;}
 private save(state:DrainState){this.store.cache(key,state);}
 started(job:ContentJob){if(!job.studio)return;const marker='production-drain:started:'+job.id;if(!this.store.cached(marker))this.store.cache(marker,{inputHash:input(job),at:new Date().toISOString()});}
 preparedSnapshot(job:ContentJob){const marker='production-drain:started:'+job.id,started=this.store.cached<{inputHash:string;at:string}>(marker),state=this.state();if(!started||state&&this.activeStop(state)&&state.entries.some(e=>e.jobId===job.id))return;this.store.cache(marker,{...started,inputHash:input(job)});}
 private activeStop(bound?:DrainState){if(bound?.kind==='operator'){const controls=this.controls();return (controls?.desired as {production?:boolean}|undefined)?.production===false&&controls?.productionDrainId===bound.id;}const state=this.store.cached<{stop:{id:string}|null}>('production-recovery:state');if(bound?.kind==='upload')return !!bound.additionalProductionStop&&state?.stop?.id===bound.additionalProductionStop;if(bound?.kind==='production')return state?.stop?.id===bound.id;if(bound?.additionalProductionStop&&state?.stop?.id===bound.additionalProductionStop)return true;return !!state?.stop;}
 private controls(){return this.repos?.settings.get('workspace:controls')?.value??this.store.cached<Record<string,unknown>>('production-drain:controls');}
 rememberControls(){if(this.repos){const value=this.repos.settings.get('workspace:controls')?.value;if(value&&JSON.stringify(value)!==JSON.stringify(this.store.cached('production-drain:controls')))this.store.cache('production-drain:controls',value);}}
 private policy(){const row=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_policy'").get()?this.store.db.prepare('SELECT json FROM android_policy WHERE id=1').get() as {json:string}|undefined:undefined;return row?JSON.parse(row.json) as {enabled:boolean;productionEnabled:boolean}:null;}
 /** Upload holds are phone-local. Kept as a no-op for rolling-upgrade compatibility. */
 observeUploadStop(){}
 begin(kind:DrainState['kind'],id:string,at:string,controlRevision?:number){
  return this.store.db.transaction(()=>{
   const old=this.state();if(old?.id===id)return old;
   // A second stop never expands the first cohort or its deadline while it is held.
   if(old&&(this.activeStop(old)||kind==='operator'&&old.kind==='operator'&&this.controls()?.productionDrainPreviousId===old.id)&&old.entries.some(e=>e.outcome==='pending')){
    if(kind==='operator'){if(old.id!==id)this.store.cache('production-drain:history:'+old.id,old);old.kind='operator';old.id=id;old.endAt=null;old.controlRevision=controlRevision??old.controlRevision;this.save(old);return old;}
    // Only the recovery coordinator's exact next automatic OFF may advance this fence.
    const controls=this.controls(),stop=this.store.cached<{stop:{id:string}|null}>('production-recovery:state');
    if(kind==='production'&&stop?.stop?.id===id&&Number(controls?.revision??0)===old.controlRevision&&controlRevision===old.controlRevision+1){old.additionalProductionStop=id;old.controlRevision=controlRevision;this.save(old);}return old;
   }
   const controls=this.controls(),policy=this.policy(),desired=controls?.desired as {production?:boolean}|undefined;
   const enabled=policy?.enabled===true&&policy.productionEnabled===true&&desired?.production!==false&&controls?.state!=='applying';
   const state:DrainState={version:1,id,kind,stopAt:at,endAt:kind==='operator'?null:new Date(Date.parse(at)+DRAIN_MS).toISOString(),controlRevision:controlRevision??Number(controls?.revision??0),entries:[]};
   if(enabled||kind==='operator'){const idx=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
    const rows=this.store.db.prepare(`SELECT j.id,j.batch_id batchId,j.channel_id channelId,json_extract(j.json,'$.product.shopId') shopId,json_extract(j.json,'$.product.itemId') itemId,json_extract(j.json,'$.runId') runId FROM jobs j ${idx} WHERE j.state NOT IN ('APPROVED','CANCELLED','FAILED') AND (json_extract(j.json,'$.studio') IS NOT NULL)=1 AND (json_extract(j.json,'$.checkpoint.sendAttempted')=1 OR json_extract(j.json,'$.videoAssetId') IS NOT NULL OR EXISTS(SELECT 1 FROM meta_cache m WHERE m.key='production-drain:started:'||j.id)) ORDER BY j.rowid`).all() as {id:string;batchId:string;channelId:string;shopId:string;itemId:string;runId:string|null}[];
    for(const row of rows){if(isPermanentlyFailed(this.store,row.channelId,row.shopId+':'+row.itemId))continue;
     const run=row.runId?this.store.run(row.runId):undefined;if(!run||!['RUNNING','WAITING_RESULTS','COMPLETE_WITH_ISSUES'].includes(run.state))continue;
     const batch=this.store.db.prepare("SELECT json_extract(json,'$.state') state FROM batches WHERE id=?").get(row.batchId) as {state:string|null}|undefined;
     if(batch?.state==='PAUSED')continue;
     const chainId=this.store.cached<string>('production-recovery:job:'+row.id),chain=chainId?this.store.cached<{state:string}>('production-recovery:chain:'+chainId):null;
     if(chain&&['failed','cancelled','succeeded'].includes(chain.state))continue;
     const j=this.store.job(row.id);if(!j?.studio||['APPROVED','CANCELLED','FAILED'].includes(j.state))continue;
     const started=this.store.cached<{inputHash:string}>('production-drain:started:'+j.id),sent=j.checkpoint?.sendAttempted===true;
     if(!sent&&!j.videoAssetId&&started?.inputHash!==input(j))continue;
     const references=[j.channel.presenterAssetId,j.product.productAssetId].flatMap(id=>{const a=id?this.store.asset(id):undefined;return a?[{id:a.id,sha256:a.sha256}]:[];});
     state.entries.push({jobId:j.id,revision:j.revision,channelRevision:this.store.channel(j.channelId)?.revision??j.channel.revision,inputHash:input(j),requestId:j.stage==='caption'?j.studio.videoRequestId??null:j.operationId??null,stage:j.stage,captionRequestId:j.stage==='caption'?j.operationId??null:null,references,outcome:'pending',reason:null});
    }
   }if(old)this.store.cache('production-drain:history:'+old.id,old);this.save(state);return state;
  }).immediate();
 }
 private valid(e:Entry,j:ContentJob,state:DrainState,at:string){
  if(e.outcome!=='pending'||e.revision!==j.revision||e.inputHash!==input(j)||isPermanentlyFailed(this.store,j.channelId,j.product.shopId+':'+j.product.itemId)||state.endAt!==null&&Date.parse(at)>=Date.parse(state.endAt))return false;
  const controls=this.controls();if(state.kind!=='operator'&&this.repos&&Number(controls?.revision??0)!==state.controlRevision||controls?.state==='applying')return false;
  const policy=this.policy(),additional=this.store.cached<{stop:{id:string}|null}>('production-recovery:state');if(state.kind==='upload'&&(!policy?.enabled||!policy.productionEnabled)&&(!state.additionalProductionStop||additional?.stop?.id!==state.additionalProductionStop))return false;
  if(!this.activeStop(state))return false;
  const batch=this.store.db.prepare("SELECT json_extract(json,'$.state') state FROM batches WHERE id=?").get(j.batchId) as {state:string|null}|undefined,run=j.runId?this.store.run(j.runId):undefined;
  if(batch?.state==='PAUSED'||!run||run.state==='PAUSED'||j.state==='CANCELLED'||this.store.cached<{active:boolean}>('meta-account-limit-v1')?.active)return false;
  if(!j.checkpoint?.sendAttempted){const current=this.store.channel(j.channelId);if(!current||current.revision!==e.channelRevision||current.deviceId!==j.channel.deviceId||current.publishingAccountId!==j.channel.publishingAccountId)return false;
   if(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='channel_controls'").get()){const row=this.store.db.prepare('SELECT json FROM channel_controls WHERE channel_id=?').get(j.channelId) as {json:string}|undefined;if(row&&JSON.parse(row.json).state!=='ACTIVE')return false;}
   if(j.channel.deviceId&&this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_bindings'").get()){const rows=this.store.db.prepare('SELECT json FROM android_bindings').all() as {json:string}[];if(!rows.some(r=>{const b=JSON.parse(r.json);return b.enabled&&!b.paused&&b.channelId===j.channelId&&b.serial===j.channel.deviceId&&b.accountId===j.channel.publishingAccountId;}))return false;
    const devices=this.store.db.prepare('SELECT json FROM android_devices').all() as {json:string}[],phone=this.store.cached<{held:boolean}>('android-recovery:phone:'+j.channel.deviceId);if(!devices.some(r=>{const d=JSON.parse(r.json);return d.serial===j.channel.deviceId&&(!d.paused||phone?.held);} ))return false;
   }
  }
  return e.references.every(r=>this.store.asset(r.id)?.sha256===r.sha256);
 }
 /** Does not relax account, cancellation, batch, input or session safety checks. */
 allows(job:ContentJob,at=new Date().toISOString()):boolean {
  const state=this.state(),e=state?.entries.find(e=>e.jobId===job.id);if(!state||!e||!this.valid(e,job,state,at))return false;
  if(job.checkpoint?.sendAttempted)return job.operationId===e.requestId||job.operationId===e.captionRequestId;
  if(job.stage==='caption'){
   const chainId=this.store.cached<string>('production-recovery:job:'+job.id),chain=chainId?this.store.cached<{activeJobId:string;retriesUsed:number;maxRetries:number;state:string;reservation:{kind:string}|null}>('production-recovery:chain:'+chainId):null;
   const original=e.requestId?this.store.request(e.requestId):undefined;
   const url=original?.checkpoint?.conversationUrl,video=job.videoAssetId?this.store.asset(job.videoAssetId):undefined;
   return !!chain&&chain.activeJobId===job.id&&chain.state==='active'&&chain.retriesUsed<=chain.maxRetries&&chain.reservation?.kind==='caption'&&original?.status==='COMPLETED'&&original.stage==='ugc'&&original.checkpoint?.identityBound===true&&typeof url==='string'&&/^https:\/\/www\.meta\.ai\/prompt\/[A-Za-z0-9_-]+\/?$/.test(url)&&job.conversationUrl===url&&job.studio?.videoConversationUrl===url&&job.studio.videoRequestId===e.requestId&&!!video&&video.jobId===job.id&&video.sha256===job.technical?.sha256&&job.technical?.technicalPass===true&&!job.studio?.conflict&&(!job.operationId||e.captionRequestId===null||e.captionRequestId===job.operationId);
  }
  // PREPARING really started before the stop can finish its single first send.
  return ['analysis','cover','ugc'].includes(e.stage)&&e.stage===job.stage&&!job.videoAssetId&&!job.submissions&&(!job.operationId||e.requestId===null||e.requestId===job.operationId);
 }
 advanceShopeeTurn(job:ContentJob,parentId:string){
  const state=this.state(),e=state?.entries.find(entry=>entry.jobId===job.id);
  if(!state||!e||e.requestId!==parentId||!this.valid(e,job,state,new Date().toISOString()))return;
  e.stage=job.stage;e.requestId=null;this.save(state);
 }
 bind(job:ContentJob){const state=this.state(),e=state?.entries.find(e=>e.jobId===job.id);if(!state||!e||!job.operationId||!this.allows(job))return;
  if(job.stage==='caption'){if(e.captionRequestId&&e.captionRequestId!==job.operationId)throw Error('Drain caption request conflict');e.captionRequestId=job.operationId;}
  else{if(e.requestId&&e.requestId!==job.operationId)throw Error('Drain request conflict');e.requestId=job.operationId;}
  for(const id of [job.channel.presenterAssetId,job.product.productAssetId]){const a=id?this.store.asset(id):undefined;if(a&&!e.references.some(r=>r.id===id))e.references.push({id:a.id,sha256:a.sha256});}this.save(state);
 }
 contains(id:string){return !!this.state()?.entries.some(e=>e.jobId===id);}
 /** Called inside the same transaction that attaches a verified automatic retry. */
 transferRetry(from:ContentJob,next:ContentJob){const state=this.state(),e=state?.entries.find(e=>e.jobId===from.id);if(state?.kind!=='operator'||!e||!this.valid(e,from,state,new Date().toISOString()))return;
  const root=this.store.cached<string>('production-recovery:job:'+from.id),chain=root?this.store.cached<{activeJobId:string;retriesUsed:number;maxRetries:number;reservation:{kind:string;state:string;nextJobId:string|null}|null}>('production-recovery:chain:'+root):null;
  if(!chain||chain.activeJobId!==next.id||chain.retriesUsed>chain.maxRetries||chain.reservation?.kind!=='video'||chain.reservation.state!=='activated'||chain.reservation.nextJobId!==next.id||next.batchId!==from.batchId||next.channelId!==from.channelId||next.product.shopId!==from.product.shopId||next.product.itemId!==from.product.itemId||next.channel.deviceId!==from.channel.deviceId||next.channel.publishingAccountId!==from.channel.publishingAccountId)throw Error('Drain retry identity conflict');
  Object.assign(e,{jobId:next.id,revision:next.revision,inputHash:input(next),stage:next.stage,requestId:null,captionRequestId:null});this.save(state);
 }
 /** Read-only projection: deadline/changed controls report manual without rewriting provider evidence. */
 status(at=new Date().toISOString()){
  const state=this.state();if(!state)return {state:'idle',remaining:0,ready:0,manual:0,endAt:null as string|null,reason:null as string|null};
  const outcomes=state.entries.map(e=>{const j=this.store.job(e.jobId);return e.outcome==='pending'&&(!j||!this.valid(e,j,state,at))?'manual':e.outcome;});
  const remaining=outcomes.filter(o=>o==='pending').length,manual=outcomes.filter(o=>o==='manual').length;
  return {state:remaining?'draining':manual?'waiting_manual':'paused',remaining,ready:outcomes.filter(o=>o==='ready').length,manual,endAt:state.endAt,reason:remaining?'พักงานใหม่ · กำลังเก็บงานเดิม '+remaining+' งาน':manual?'พักแล้ว · มีงานเดิมรอตรวจ '+manual+' งาน':'พักแล้ว · เก็บงานเดิมครบ'};
 }
 reconcile(at=new Date().toISOString()){
  if(this.controls()?.state==='applying')return;
  const state=this.state();if(!state)return;let changed=false;
  for(const e of state.entries){if(e.outcome!=='pending')continue;const j=this.store.job(e.jobId),r=j?.operationId?this.store.request(j.operationId):undefined;
   if(j?.state==='APPROVED'&&this.store.db.prepare("SELECT 1 FROM packages WHERE job_id=? AND json_extract(json,'$.status')='READY'").get(j.id)){e.outcome='ready';}
   else if(j?.state==='CANCELLED'&&!j.checkpoint?.sendAttempted){e.outcome='cancelled';}
   else if(e.stage==='analysis'&&j?.stage==='ugc'&&!j.operationId&&!j.checkpoint?.sendAttempted&&!j.submissions){e.outcome='cancelled';}
   else {const root=this.store.cached<string>('production-recovery:job:'+e.jobId),c=root?this.store.cached<{state:string}>('production-recovery:chain:'+root):null;
    if(c?.state==='failed'){e.outcome='failed';e.reason=j?.error??'ผลิตไม่สำเร็จ';}
    else if(!j||!this.valid(e,j,state,at)||r?.recovery?.scope==='account'||state.kind!=='operator'&&(r?.recovery?.exhausted||j.state==='BLOCKED'||j.state==='NEEDS_FIX')||state.kind==='operator'&&r?.recovery?.exhausted&&!r.checkpoint?.completed&&!originalReadScheduled(r)&&!(!r.recovery.originalRead&&unreadableOriginalHistory(r))&&!deadlineObservation(r)&&!(r&&j.studio&&isShopeePromptStudio(j.studio.template)&&shopeeTurnDeadline(j,r))&&!exhaustibleUnknownRequest({store:this.store},r)){e.outcome='manual';e.reason=j?.error??'หมดช่วงเก็บงานหรือมีคำสั่ง/ข้อมูลเปลี่ยน · ตรวจงานเดิม';}
   }if(e.outcome!=='pending')changed=true;
  }if(changed)this.save(state);
 }
}
