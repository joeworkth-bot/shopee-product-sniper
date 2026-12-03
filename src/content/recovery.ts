import {hydratePromptJson} from './database.js';
import {isPermanentlyFailed} from './permanent-failure.js';
import {nextAdaptiveResultCheck} from './result-poll-policy.js';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync,readdirSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {isWorkspaceHidden,visibleContentJobSql} from './workspace-reset.js';
import {RESULT_RECEIVE_DEADLINE_SECONDS,type ContentJob,type MetaRequest,type ResultObservation} from './contracts.js';
import type {ContentService} from './service.js';
import {sha256} from './copy-review.js';
import {isShopeePromptStudio} from './shopee-prompt-studio.js';
export const DEFAULT_RESULT_CHECK_DELAY=180;
export const MAX_RECOVERY_CHECKS=3;
export const resultBudgetExhausted=(r:MetaRequest)=>r.recovery?.exhausted===true&&(r.recovery.windowDeadline?Number.isFinite(Date.parse(r.recovery.windowDeadline))&&Date.parse(r.recovery.windowDeadline)<=Date.now():r.receivePolicy?.version!=='adaptive-v1'&&r.recovery.checks>=(r.recovery.maxChecks??MAX_RECOVERY_CHECKS));
export const pendingRequest=(r:MetaRequest)=>['SUBMITTING','SUBMITTED','WAITING'].includes(r.status);
export const INTERRUPTED_SEND_HOLD='ระบบสะดุดระหว่างส่ง Meta · ยังผูกแชทเดิมไม่ได้ พักเฉพาะงานนี้เพื่อตรวจหลักฐาน ห้ามส่งซ้ำ';
export const interruptedSendFingerprint=(j:ContentJob,r:MetaRequest)=>sha256(JSON.stringify([j.id,j.operationId,j.revision,j.stage,j.product,j.channel,j.checkpoint,j.submissions,r]));
/** A consistent partial send is unknown, never proof of an unsent or failed attempt. */
export function partialInterruptedSend(s:Pick<ContentService,'store'>,j:ContentJob,r:MetaRequest):boolean {
 if(!j.studio||j.studio.conflict||!['analysis','cover','ugc'].includes(j.stage)||j.operationId!==r.id||r.jobId!==j.id||r.stage!==j.stage||!pendingRequest(r)||r.resolution||r.recovery||j.videoAssetId||j.sceneAssetId||j.stage==='cover'&&j.coverAssetId||![j.checkpoint,r.checkpoint].every(cp=>!!cp&&cp.jobId===j.id&&cp.requestId===r.id&&cp.stage===r.stage&&cp.sendAttempted===true&&cp.identityBound!==true&&!cp.blockedCode&&!cp.inputConflict&&!cp.completed&&!cp.completedInvalid&&!cp.downloadedPath&&!cp.textPath&&typeof cp.prompt==='string'&&sha256(cp.prompt)===r.promptHash))return false;
 if(!['references','baseline','conversationBaseline','responseCount'].every(key=>isDeepStrictEqual(j.checkpoint?.[key],r.checkpoint?.[key]))||j.conversationUrl&&j.conversationUrl!==j.checkpoint?.conversationUrl)return false;
 const expectedIds=j.stage==='analysis'&&j.checkpoint?.nativePlan!==true?[j.product.productAssetId]:[j.channel.presenterAssetId,j.product.productAssetId];
 // Native IDs may reach disk before the request commit; this permits only an unknown-send hold, never a resend.
 if(!isDeepStrictEqual(j.checkpoint?.referenceIds,r.checkpoint?.referenceIds)){
  const ids=j.checkpoint?.referenceIds;
  if(Object.hasOwn(r.checkpoint!,'referenceIds')||!Array.isArray(r.checkpoint?.references)||r.checkpoint.references.length!==expectedIds.length||!Array.isArray(ids)||ids.length!==expectedIds.length||!ids.every(id=>typeof id==='string'&&/^\d+$/.test(id))||new Set(ids).size!==expectedIds.length)return false;
 }
 // A physical checkpoint may discover the original chat before its paired request commit; it still remains unbound/held.
 if(!isDeepStrictEqual(j.checkpoint?.conversationUrl,r.checkpoint?.conversationUrl)&&!(r.checkpoint?.conversationUrl==null&&j.checkpoint?.conversationDiscovery==='exact-user-prompt/native-history'))return false;
 for(const url of [r.checkpoint?.conversationUrl,j.checkpoint?.conversationUrl])if(url!=null&&(typeof url!=='string'||!/^https:\/\/www\.meta\.ai\/prompt\/[A-Za-z0-9_-]+\/?$/.test(url)||s.store.db.prepare("SELECT 1 FROM meta_requests WHERE job_id<>? AND json_extract(json,'$.checkpoint.conversationUrl')=? LIMIT 1").get(j.id,url)||s.store.db.prepare("SELECT 1 FROM jobs WHERE id<>? AND (json_extract(json,'$.conversationUrl')=? OR json_extract(json,'$.checkpoint.conversationUrl')=?) LIMIT 1").get(j.id,url,url)))return false;
 const refs=r.checkpoint?.references;
 if(refs!==undefined){if(!Array.isArray(refs)||refs.length!==expectedIds.length)return false;const expected=expectedIds.map(id=>id?s.store.asset(id):undefined);if(!expected.every((a,i)=>{const ref:unknown=refs[i];return !!a&&!!ref&&typeof ref==='object'&&(!('id' in ref)||ref.id===a.id)&&'sha256' in ref&&ref.sha256===a.sha256&&'path' in ref&&typeof ref.path==='string'&&resolve(ref.path)===resolve(a.path)&&'role' in ref&&ref.role===a.role;}))return false;}
 return true;
}
/** Only the startup's exact durable isolation receipt may exempt a request from account-wide admission fences. */
export function isolatedInterruptedRequest(s:Pick<ContentService,'store'>,r:MetaRequest):boolean {
 const receipt=s.store.cached<{chainId:string;requestId:string;fingerprint:string}>('production-interrupted-send:'+r.jobId);if(!receipt)return false;
 const j=s.store.job(r.jobId);if(!j||j.state!=='BLOCKED'||!partialInterruptedSend(s,j,r))return false;
 const root=s.store.cached<string>('production-recovery:job:'+j.id);
 const chain=root?s.store.cached<{state:string;activeJobId:string;holdReason?:string}>('production-recovery:chain:'+root):null;
 return !!receipt&&receipt.requestId===r.id&&receipt.chainId===root&&chain?.state==='active'&&chain.activeJobId===j.id&&chain.holdReason===INTERRUPTED_SEND_HOLD&&receipt.fingerprint===interruptedSendFingerprint(j,r);
}
export const deferredRequest=(r:MetaRequest)=>r.recovery?.scope==='job'&&pendingRequest(r);
export const identifiedMetaRequest=(r:MetaRequest|undefined)=>typeof r?.checkpoint?.conversationUrl==='string'&&/^https:\/\/www\.meta\.ai\/prompt\/[A-Za-z0-9_-]+\/?$/.test(r.checkpoint.conversationUrl)&&r.checkpoint.sendAttempted===true&&r.checkpoint.identityBound===true;
export function legacyScopedMetaWait(r:MetaRequest):boolean {
 const cp=r.checkpoint,ids=cp?.referenceIds;
 return !!cp&&!('identityBound' in cp)&&cp.jobId===r.jobId&&cp.requestId===r.id&&cp.stage===r.stage&&cp.sendAttempted===true&&r.recovery?.scope==='job'&&r.recovery.exhausted&&!r.recovery.manual&&typeof cp.conversationUrl==='string'&&/^https:\/\/www\.meta\.ai\/prompt\/[A-Za-z0-9_-]+\/?$/.test(cp.conversationUrl)&&Array.isArray(ids)&&ids.length===2&&ids.every(id=>typeof id==='string'&&/^\d+$/.test(id))&&new Set(ids).size===2&&typeof cp.prompt==='string'&&sha256(cp.prompt)===r.promptHash;
}
interface ProductionUnknownRetryReceipt {schemaVersion:1;requestId:string;jobId:string;at:string;reason:'configured-result-budget-exhausted';evidenceHash:string;originalRequest:MetaRequest;originalJob:ContentJob}
const unknownRetryKey=(requestId:string)=>'production-unknown-retry:'+requestId;
const unknownRetryEvidence=(j:ContentJob,r:MetaRequest)=>sha256(JSON.stringify([j.id,j.operationId,j.state,j.stage,j.submissions,j.product,j.channel,j.plan,j.checkpoint,r.id,r.jobId,r.stage,r.status,r.promptHash,r.checkpoint,r.resolution]));
export const noRecordedUnknownResult=(s:Pick<ContentService,'store'>,j:ContentJob)=>{const assetIdx=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_asset_projection'").get()?'INDEXED BY content_asset_projection':'',roles=j.stage==='cover'?"'video','scene','cover'":"'video','scene'";return !j.videoAssetId&&!j.sceneAssetId&&!(j.stage==='cover'&&j.coverAssetId)&&!j.checkpoint?.completed&&!j.checkpoint?.completedInvalid&&!j.checkpoint?.downloadedPath&&!j.checkpoint?.textPath&&!s.store.db.prepare(`SELECT 1 FROM assets ${assetIdx} WHERE json_extract(json,'$.jobId')=? AND json_extract(json,'$.role') IN (${roles}) LIMIT 1`).get(j.id)&&!s.store.db.prepare('SELECT 1 FROM packages WHERE job_id=? LIMIT 1').get(j.id)&&!s.store.db.prepare('SELECT 1 FROM publication_receipts WHERE package_id=? LIMIT 1').get(j.id);};
function exhaustibleUnknownProof(j:ContentJob|undefined,r:MetaRequest):boolean {
 const cp=r.checkpoint;
 return !!j&&j.operationId===r.id&&j.state==='DEFERRED'&&['analysis','cover','ugc'].includes(j.stage)&&r.stage===j.stage&&!r.resolution&&deferredRequest(r)&&r.recovery?.scope==='job'&&r.recovery.exhausted===true&&resultBudgetExhausted(r)&&!r.recovery.manual&&!['scheduled','checking'].includes(r.recovery.originalRead?.state??'')&&!cp?.blockedCode&&!cp?.completed&&!identifiedMetaRequest(r)&&!legacyScopedMetaWait(r)&&cp?.sendAttempted===true&&cp.jobId===j.id&&cp.requestId===r.id&&cp.stage===r.stage&&typeof cp.prompt==='string'&&sha256(cp.prompt)===r.promptHash&&isDeepStrictEqual(j.checkpoint,cp);
}
export function exhaustibleUnknownRequest(s:Pick<ContentService,'store'>,r:MetaRequest):boolean {return exhaustibleUnknownProof(s.store.job(r.jobId),r);}
/** A proof-matched unknown original remains fenced by product while unrelated products may continue. */
export function isolatedRestoredRequest(s:Pick<ContentService,'store'>,r:MetaRequest,preloadedJob?:ContentJob):boolean {
 const j=preloadedJob??s.store.job(r.jobId);if(j&&(isPermanentlyFailed(s.store,j.channelId,j.product.shopId+':'+j.product.itemId)||!!s.store.cached('permanent-failure-cleared:'+j.id))&&r.jobId===j.id&&r.recovery?.scope!=='account')return true;const marked=!!j&&!!s.store.cached('product-restored-job:'+j.id);
 return marked&&exhaustibleUnknownProof(j,r);
}
/** Close one exact exhausted unknown attempt so the configured retry budget can create one fresh revision. */
export function commitExhaustedUnknownRetry(s:ContentService,r:MetaRequest):boolean {
 if(confirmedExhaustedUnknownRetry(s.store,s.store.job(r.jobId)))return true;
 if(!exhaustibleUnknownRequest(s,r))return false;
 return s.store.db.transaction(()=>{
  const current=s.store.request(r.id);if(!current)return false;const prior=s.store.cached<ProductionUnknownRetryReceipt>(unknownRetryKey(current.id));if(prior)return confirmedExhaustedUnknownRetry(s.store,s.store.job(current.jobId));if(!exhaustibleUnknownRequest(s,current))return false;
  const job=s.getJob(current.jobId);if(!noRecordedUnknownResult(s,job))return false;const originalRequest=structuredClone(current),originalJob=structuredClone(job),at=new Date().toISOString(),receiptId='configured-unknown-retry-'+current.id;
  current.status='FAILED';current.resolution={kind:'result_deadline',observation:'no_response',providerOutcome:'unknown',receiptId,at};current.recovery={...current.recovery!,exhausted:true,nextCheckAt:null,manual:false,reason:'ไม่พบผลหรือหลักฐานหลังตรวจครบตามค่าที่ตั้ง · อนุญาตให้ลองผลิตใหม่ตามโควตา'};current.updatedAt=at;
  job.state='NEEDS_FIX';job.error='ไม่พบผลหรือหลักฐานหลังตรวจครบตามค่าที่ตั้ง · ลองผลิตใหม่ตามโควตา';s.store.putRequest(current);s.saveJob(job);
  const receipt:ProductionUnknownRetryReceipt={schemaVersion:1,requestId:current.id,jobId:job.id,at,reason:'configured-result-budget-exhausted',evidenceHash:unknownRetryEvidence(job,current),originalRequest,originalJob};s.store.cache(unknownRetryKey(current.id),receipt);return true;
 }).immediate();
}
export function confirmedExhaustedUnknownRetry(store:ContentService['store'],j:ContentJob|undefined):boolean {
 try{if(!j?.operationId||!['NEEDS_FIX','FAILED'].includes(j.state))return false;const r=store.request(j.operationId),receipt=r?store.cached<ProductionUnknownRetryReceipt>(unknownRetryKey(r.id)):undefined;if(!r||r.status!=='FAILED'||!r.resolution||r.resolution.kind!=='result_deadline'||r.resolution.observation!=='no_response'||r.resolution.providerOutcome!=='unknown'||!receipt||receipt.schemaVersion!==1||receipt.requestId!==r.id||receipt.jobId!==j.id||receipt.reason!=='configured-result-budget-exhausted'||receipt.evidenceHash!==unknownRetryEvidence({...j,state:'NEEDS_FIX'},r)||!noRecordedUnknownResult({store},j))return false;return exhaustibleUnknownProof(receipt.originalJob,receipt.originalRequest);}catch{return false;}
}
export function isolatedProduct(s:Pick<ContentService,'store'>,productId:string):boolean {
 return (s.store.db.prepare("SELECT r.json FROM meta_requests r JOIN jobs j ON j.id=r.job_id WHERE j.product_id=? AND r.status IN ('SUBMITTING','SUBMITTED','WAITING') AND EXISTS(SELECT 1 FROM meta_cache m WHERE m.key='product-restored-job:'||j.id)").all(productId) as {json:string}[]).some(row=>{const request=hydratePromptJson<MetaRequest>(s.store.db,row.json),job=s.store.job(request.jobId);return !!job&&!isPermanentlyFailed(s.store,job.channelId,productId)&&isolatedRestoredRequest(s,request,job);});
}
/** Only the business deadline expires; the submitted provider request remains unresolved. */
export function exhaustedCaption(s:Pick<ContentService,'store'>,r:MetaRequest):boolean {
 const j=s.store.job(r.jobId),cp=r.checkpoint,video=j?.videoAssetId?s.store.asset(j.videoAssetId):undefined;
 return !!j&&j.state==='DEFERRED'&&j.stage==='caption'&&r.stage==='caption'&&j.operationId===r.id&&j.studio?.caption.repairAttempted===true&&j.studio.caption.status==='invalid'&&!j.studio.conflict&&j.technical?.technicalPass===true&&!!video&&video.jobId===j.id&&video.role==='video'&&video.sha256===j.technical.sha256&&deferredRequest(r)&&r.recovery?.exhausted===true&&resultBudgetExhausted(r)&&!r.recovery.manual&&!cp?.blockedCode&&cp?.sendAttempted===true&&!cp.completed&&cp.jobId===j.id&&cp.requestId===r.id&&cp.stage==='caption'&&typeof cp.prompt==='string'&&sha256(cp.prompt)===r.promptHash&&JSON.stringify(cp)===JSON.stringify(j.checkpoint);
}
export function captionDeadlineRecorded(s:Pick<ContentService,'store'>,r:MetaRequest):boolean {
 const marker=s.store.cached<{requestId:string}>('caption-deadline:'+r.jobId);
 return r.stage==='caption'&&r.recovery?.scope==='job'&&!r.checkpoint?.blockedCode&&marker?.requestId===r.id;
}
/** Report an exhausted, unidentified original send without changing its fences. */
export function productionAdmissionReason(s:ContentService):string|null {
 // Status polling must not hydrate terminal request payloads or their full job plans.
 // Keep row order and all original admission predicates; re-read on every call.
 const pending=(s.store.db.prepare("SELECT json FROM meta_requests WHERE status IN ('SUBMITTING','SUBMITTED','WAITING') ORDER BY rowid").all() as {json:string}[]).map(row=>hydratePromptJson<MetaRequest>(s.store.db,row.json));
 const request=pending.find(r=>deferredRequest(r)&&r.recovery?.exhausted&&!r.recovery.manual&&r.checkpoint?.sendAttempted===true&&!r.checkpoint.completed&&!identifiedMetaRequest(r)&&!legacyScopedMetaWait(r)&&!captionDeadlineRecorded(s,r)&&!isolatedRestoredRequest(s,r)&&!isolatedInterruptedRequest(s,r));
 const job=request?s.store.job(request.jobId):undefined;
 if(job?.state==='DEFERRED'&&job.operationId===request?.id)return 'รอระบุคำขอ Meta เดิมของ '+job.channel.name+' · ตรวจผลครบแล้วแต่ยังยืนยันแชทไม่ได้ งานถัดไปยังไม่ถูกส่ง';
 const blockedRows=s.store.db.prepare("SELECT id,json_extract(json,'$.batchId') batch_id,json_extract(json,'$.channelId') channel_id,json_extract(json,'$.product.shopId') shop_id,json_extract(json,'$.product.itemId') item_id,json_extract(json,'$.revision') revision,json_extract(json,'$.channel.name') channel_name FROM jobs WHERE state='BLOCKED' AND json_extract(json,'$.checkpoint.blockedCode')='META_INPUT' ORDER BY rowid").all() as {id:string;batch_id:string;channel_id:string;shop_id:string;item_id:string;revision:number;channel_name:string}[];
 for(const row of blockedRows){
  if(s.getBatchState(row.batch_id)==='PAUSED')continue;
  if(s.store.db.prepare('SELECT 1 FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? AND revision>? LIMIT 1').get(row.batch_id,row.channel_id,row.shop_id+':'+row.item_id,row.revision))continue;
  return 'รอตรวจสอบคำสั่ง Meta (META_INPUT) ของ '+row.channel_name+' · เปิดจัดการงานเพื่อแก้ไขและลองใหม่';
 }
 return null;
}
export function deferResult(s:ContentService,job:ContentJob,reason:string,observation:ResultObservation='unclassified'):void {
 const r=job.operationId?s.store.request(job.operationId):undefined;
 if(!r||!job.studio||r.jobId!==job.id||r.stage!==job.stage||!job.checkpoint?.sendAttempted)throw Error('Cannot defer an unidentified submission');
 const now=Date.now(),submitted=Number(job.checkpoint.submittedAt)*1000;
 if(r.receivePolicy?.version==='adaptive-v1'){
  const start=r.recovery?.windowStartedAt??new Date(Number.isFinite(submitted)&&submitted>0?submitted:Date.parse(r.createdAt)).toISOString();
  const deadline=r.recovery?.windowDeadline??new Date(Date.parse(start)+r.receivePolicy.deadlineSeconds*1000).toISOString();
  const exhausted=now>=Date.parse(deadline);
  r.status='WAITING';r.checkpoint=job.checkpoint;r.updatedAt=new Date(now).toISOString();
  r.recovery={...(r.recovery?.originalRead?{originalRead:r.recovery.originalRead}:{}),windowStartedAt:start,windowDeadline:deadline,checks:r.recovery?.checks??0,exhausted,scope:'job',reason:reason.slice(0,1000),observation,nextCheckAt:exhausted?null:new Date(Math.min(nextAdaptiveResultCheck(Date.parse(start),now,r.id),Date.parse(deadline))).toISOString()};
  job.state='DEFERRED';job.error=reason;s.store.db.transaction(()=>{s.store.putRequest(r);s.saveJob(job);})();return;
 }

 const windowStartedAt=r.recovery?.windowStartedAt??(!r.recovery&&Number.isFinite(submitted)&&submitted>0?new Date(submitted).toISOString():undefined);
 const windowSeconds=r.recovery?.windowSeconds??s.settings().resultCheckDelaySeconds??DEFAULT_RESULT_CHECK_DELAY,maxChecks=r.recovery?.maxChecks??s.settings().resultCheckMaxRetries??MAX_RECOVERY_CHECKS;
 const windowDeadline=r.recovery?.windowDeadline??(windowStartedAt?new Date(Date.parse(windowStartedAt)+Math.min((1+maxChecks)*windowSeconds,RESULT_RECEIVE_DEADLINE_SECONDS)*1000).toISOString():undefined);
 const checks=Math.min(maxChecks,Math.max(0,r.recovery?.checks??0)),deadlineAt=windowDeadline?Date.parse(windowDeadline):Number.NaN;
 const exhausted=checks>=maxChecks||Number.isFinite(deadlineAt)&&now>=deadlineAt;
 const scheduledAt=windowStartedAt?Date.parse(windowStartedAt)+(checks+2)*windowSeconds*1000:now+(s.settings().resultCheckDelaySeconds??DEFAULT_RESULT_CHECK_DELAY)*1000;
 const nextCheckAt=exhausted?null:new Date(Number.isFinite(deadlineAt)?Math.min(Math.max(now+1000,scheduledAt),deadlineAt):scheduledAt).toISOString();
 r.status='WAITING';r.checkpoint=job.checkpoint;r.updatedAt=new Date().toISOString();
 r.recovery={...(r.recovery?.originalRead?{originalRead:r.recovery.originalRead}:{}),observation,maxChecks,...(windowDeadline?{windowStartedAt:windowStartedAt!,windowDeadline,windowSeconds,maxChecks}:{}),checks,exhausted,scope:'job',reason:reason.slice(0,1000),nextCheckAt};
 job.state='DEFERRED';job.error=reason;s.store.db.transaction(()=>{s.store.putRequest(r);s.saveJob(job);})();
}
export interface RecoveryNotice {jobId:string;channelId:string;channelName:string;title:string;state:string;reason:string;checks:number;nextCheckAt:string|null;exhausted:boolean;scope:'job'|'account';canCheck:boolean}
export function recoveryNotices(s:ContentService):RecoveryNotice[]{
 const rows=s.store.db.prepare(`SELECT j.id jobId,j.channel_id channelId,json_extract(j.json,'$.channel.name') channelName,json_extract(j.json,'$.product.title') title,j.state,json_extract(j.json,'$.error') error,json_extract(r.json,'$.recovery') recovery
  FROM jobs j ${s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':''} JOIN batches b ON b.id=j.batch_id LEFT JOIN meta_requests r ON r.id=json_extract(j.json,'$.operationId')
  WHERE j.state IN ('DEFERRED','NEEDS_FIX','BLOCKED') AND ${visibleContentJobSql('j')}
  AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision)
  ORDER BY b.rowid,j.rowid`).all() as Array<{jobId:string;channelId:string;channelName:string;title:string;state:string;error:string|null;recovery:string|null}>;
 return rows.flatMap<RecoveryNotice>(j=>{
  const rec=j.recovery?JSON.parse(j.recovery) as NonNullable<MetaRequest['recovery']>:undefined;
  if(j.state==='DEFERRED'&&rec)return [{jobId:j.jobId,channelId:j.channelId,channelName:j.channelName,title:j.title,state:j.state,reason:rec.reason,checks:rec.checks,nextCheckAt:rec.nextCheckAt,exhausted:rec.exhausted,scope:rec.scope,canCheck:true}];
  if(['NEEDS_FIX','BLOCKED'].includes(j.state)&&j.error)return [{jobId:j.jobId,channelId:j.channelId,channelName:j.channelName,title:j.title,state:j.state,reason:j.error,checks:0,nextCheckAt:null,exhausted:true,scope:rec?.scope??'job',canCheck:false}];
  return [];
 });}

/** Exact legacy marker is accepted only to recover reads, never to authorize a replacement. */
export function unreadableOriginalHistory(r:MetaRequest):boolean {
 return r.recovery?.observation==='history_unreadable'||(r.recovery?.observation===undefined||r.recovery.observation==='unclassified')&&(['ยังไม่เรนเดอร์ประวัติแชทของ Meta หลังรอ 10 วินาที จะตรวจอีกครั้งโดยไม่ส่งซ้ำ','ตรวจรับผลคำขอเดิมต่อหลังเริ่มระบบใหม่','SDK/browser interrupted after possible submission; recover the existing request','Meta account needs manual action before admission','รอตรวจรับผลเดิม'].includes(r.recovery?.reason??'')||(r.recovery?.reason??'').startsWith('Meta broker '));
}
export function originalReadIdentity(job:ContentJob,r:MetaRequest):boolean {
 return job.operationId===r.id&&job.stage===r.stage&&r.jobId===job.id&&identifiedMetaRequest(r)&&job.checkpoint?.sendAttempted===true&&isDeepStrictEqual(job.checkpoint,r.checkpoint)&&job.conversationUrl===r.checkpoint?.conversationUrl;
}
export function shopeeTurnDeadline(job:ContentJob,r:MetaRequest):'no_response'|'no_cover'|'response_in_progress'|null {
 const cp=r.checkpoint,observation=r.recovery?.observation;
 if(!job.studio||!['analysis','cover'].includes(job.stage)||job.stage==='cover'&&(!job.studio.shopeeCoverRequired||job.coverAssetId)||job.videoAssetId||!originalReadIdentity(job,r)||
   !cp||cp.parentRequestId!==job.studio.shopeeParentRequestId||cp.completed||cp.completedInvalid||cp.downloadedPath||cp.textPath||cp.blockedCode||
   typeof cp.prompt!=='string'||job.stage==='cover'&&cp.prompt!==job.plan.imagePrompt||sha256(cp.prompt)!==r.promptHash||
   r.recovery?.scope!=='job'||r.recovery.manual||!resultBudgetExhausted(r))return null;
 return observation==='no_response'||observation==='response_in_progress'||job.stage==='cover'&&observation==='no_cover'?observation:null;
}
export function confirmedShopeeTurnDeadline(store:ContentService['store'],j:ContentJob|undefined):boolean {
 try{
  if(!j?.studio||!isShopeePromptStudio(j.studio.template)||j.submissions||!['NEEDS_FIX','FAILED','BLOCKED'].includes(j.state)||!j.operationId)return false;
  const r=store.request(j.operationId);
  if(!r||r.status!=='FAILED'||r.resolution?.kind!=='result_deadline'||r.resolution.providerOutcome!=='unknown'||r.resolution.receiptId!==j.stage+'-deadline-'+r.id||shopeeTurnDeadline(j,r)!==r.resolution.observation||!noRecordedUnknownResult({store},j))return false;
  const batch=store.db.prepare("SELECT json_extract(json,'$.localDate') localDate FROM batches WHERE id=?").get(j.batchId) as {localDate:string}|undefined;
  if(!batch)return false;
  const folder=join(dirname(dirname(store.db.name)),'channels',j.channelId,batch.localDate,'jobs',j.id,'r'+j.revision,j.operationId);
  const physical=JSON.parse(readFileSync(join(folder,j.stage+'-checkpoint.json'),'utf8'));
  return isDeepStrictEqual(physical,j.checkpoint)&&!readdirSync(folder,{withFileTypes:true}).some(entry=>entry.isSymbolicLink()||entry.isDirectory()||/^(?:cover\.(?:png|jpg)|response\.txt)$|\.(?:partial|part|tmp)$/i.test(entry.name));
 }catch{return false;}
}
export function originalReadScheduled(r:MetaRequest):boolean {
 return r.recovery?.originalRead?.state==='scheduled'&&!!r.recovery.nextCheckAt;
}
/** Persist a bounded original-only recovery after the ordinary result deadline. No provider action. */
export function reconcileOriginalRead(s:ContentService,job:ContentJob):void {
 const r=job.operationId?s.store.request(job.operationId):undefined;
 if(!r||job.state!=='DEFERRED'||!['ugc','cover'].includes(r.stage)&&!(r.stage==='analysis'&&r.checkpoint?.nativePlan===true)||r.recovery?.scope!=='job'||!pendingRequest(r)||r.checkpoint?.blockedCode||r.recovery.manual||!resultBudgetExhausted(r))return;
 if(!originalReadIdentity(job,r)){
  if(r.recovery.originalRead&&['scheduled','checking'].includes(r.recovery.originalRead.state)){
   r.recovery.originalRead.state='exhausted';r.recovery.nextCheckAt=null;r.recovery.reason='หยุดกู้คืนการอ่านผล Meta เพราะตัวตนคำขอหรือแชทเดิมเปลี่ยน · ต้องตรวจคำขอเดิมก่อนผลิตซ้ำ';r.updatedAt=new Date().toISOString();job.error=r.recovery.reason;
   s.store.db.transaction(()=>{s.store.putRequest(r);s.saveJob(job);})();
  }
  return;
 }
 const recovery=r.recovery,prior=recovery.originalRead;
 if(!prior&&!unreadableOriginalHistory(r))return;
 if(prior?.state==='resolved'||prior?.state==='exhausted')return;
 const now=Date.now(),at=new Date(now).toISOString();
 const read=prior??{attempts:0,maxAttempts:3 as const,startedAt:at,deadline:new Date(now+15*60_000).toISOString(),state:'checking' as const};
 const readable=recovery.observation==='no_response'||recovery.observation==='no_video'||recovery.observation==='no_cover'||recovery.observation==='response_in_progress';
 if(prior&&readable){read.state='resolved';recovery.nextCheckAt=null;}
 else if(read.attempts>=3||!Number.isFinite(Date.parse(read.deadline))||now>=Date.parse(read.deadline)){
  read.state='exhausted';recovery.nextCheckAt=null;
  recovery.reason='กู้คืนการอ่านผล Meta ไม่สำเร็จหลังตรวจแชทเดิม '+read.attempts+'/3 ครั้ง · ยังไม่ทราบผลคำขอเดิม ต้องตรวจแชทหรือ session ก่อนผลิตซ้ำ · คิวอื่นทำต่อได้';
 }else if(read.state==='scheduled'&&recovery.nextCheckAt)return;
 else{
  read.state='scheduled';recovery.nextCheckAt=new Date(Math.min(now+[30_000,60_000,120_000][read.attempts]!,Date.parse(read.deadline))).toISOString();
  recovery.reason='กำลังกู้คืนการอ่านผล Meta เดิม '+read.attempts+'/3 ครั้ง · นัดตรวจอีกครั้งโดยไม่ส่งคำขอใหม่';
 }
 recovery.originalRead=read;r.updatedAt=at;job.error=recovery.reason;
 s.store.db.transaction(()=>{if(read.state!=='exhausted')s.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('production-deadline-blocked:'+job.id);s.store.putRequest(r);s.saveJob(job);})();
}
