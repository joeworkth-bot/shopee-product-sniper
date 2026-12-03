import {isPermanentlyFailed,isUnknownProviderFailure} from './permanent-failure.js';
import {jobIndex} from './job-index.js';
import {cleanFailedRequeue} from './failed-media.js';
import {existsSync,statSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {ContentService} from './service.js';
import type {ContentJob} from './contracts.js';
import {identifier} from './contracts.js';
import {presetById,productionPrompt} from './prompt-presets.js';
import {renderProductionPrompt} from './direct.js';
import {contained,originalProductImageUrl} from './media.js';
import {replacementObservation} from './product-data.js';
import {ProductionRecovery} from './production-recovery.js';
export const productionRetryBody=z.object({expectedUpdatedAt:z.iso.datetime(),promptSource:z.enum(['original','latest']).default('original'),latestFingerprint:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict().refine(value=>value.promptSource!=='latest'||!!value.latestFingerprint,{message:'Latest snapshot preview required before retry',path:['latestFingerprint']});
export type ProductionRetryBody=z.infer<typeof productionRetryBody>;
type RetrySnapshot={prompt:string;preset:{id:string;name:string;revision:number}|null;refs:Array<{assetId:string;role:string}>};
export interface ProductionRetryPreview {allowed:boolean;reason:string|null;expectedUpdatedAt:string;original:RetrySnapshot;latest:RetrySnapshot|null;latestFingerprint:string|null;diff:string[];retainsVideo?:boolean;requiresFreshProduct?:boolean;replacementProduct?:{title:string;imageUrl:string;observationId:string;observedAt:string}}

export function productionRetryLatestFingerprint(s:ContentService,job:ContentJob):string|null {const channel=s.store.channel(job.channelId);if(!channel)return null;const prompt=productionPrompt(channel);return createHash('sha256').update(JSON.stringify({channelId:channel.id,revision:channel.revision,prompt:renderProductionPrompt(job.product.title,prompt.text,jobIndex(s.store.db,job.id)),preset:prompt.preset??null,presenterAssetId:channel.presenterAssetId,productAssetId:job.product.productAssetId,replacement:replacementObservation(s,job)??null})).digest('hex');}

export function productionRetryReason(s:ContentService,j:ContentJob,checkReferences=true,owned=false,requeue=false):string|null {
 if(!requeue&&isPermanentlyFailed(s.store,j.channelId,j.product.shopId+':'+j.product.itemId)||isUnknownProviderFailure(s.store,j.channelId,j.product.shopId+':'+j.product.itemId))return 'งานล้มเหลวถาวร · ห้ามนำกลับเข้าคิว';
 const chain=new ProductionRecovery(s.store).chain(j.id),failed=chain?.state==='failed';
 const clean=requeue&&cleanFailedRequeue(s,j);
 if(requeue&&failed&&!clean)return 'กำลังล้างวิดีโองานล้มเหลว · รอสักครู่แล้วอ่านข้อมูลใหม่';
 const replacement=replacementObservation(s,j);
 if(j.studio?.dataCheck&&j.studio.dataCheck.status!=='verified'&&!replacement)return 'รอตรวจข้อมูลสินค้าใหม่ · ไม่ต้องผลิตคลิปซ้ำ';
 if(!j.studio||!(requeue?['NEEDS_FIX','BLOCKED','FAILED']:['NEEDS_FIX','BLOCKED']).includes(j.state)&&!clean)return 'สร้างซ้ำได้เฉพาะงานผลิตที่ล้มเหลวชัดเจน';
 if(!owned&&s.isJobBusy(j.id)||!clean&&(s.unresolved(j)||j.checkpoint?.sendAttempted&&(!j.operationId||!['COMPLETED','FAILED','INVALID'].includes(s.store.request(j.operationId)?.status??''))))return 'รอตรวจผลคำขอเดิม · ยังสร้างซ้ำไม่ได้';
 if(!clean&&j.submissions>0&&(!j.operationId||!['COMPLETED','FAILED','INVALID'].includes(s.store.request(j.operationId)?.status??'')))return 'คำขอเดิมยังไม่ยืนยันผล';
 if(s.generationSuppressed(j,requeue))return 'สินค้าและช่องนี้ถูกพักไว้';
 const table=(name:string)=>!!s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name);
 if(table('library_tombstones')&&s.store.db.prepare('SELECT 1 FROM library_tombstones WHERE job_id=?').get(j.id))return 'งานนี้ล้างไฟล์แล้ว';
 const receipt=s.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id IN (SELECT id FROM packages WHERE job_id=?) AND kind IN ('submitted','published','uncertain','post-intent') UNION ALL SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published','uncertain','post-intent') LIMIT 1").get(j.id,j.id);
 if(receipt||table('android_queue')&&s.store.db.prepare("SELECT 1 FROM android_queue WHERE package_id IN (SELECT id FROM packages WHERE job_id=?) AND state IN ('IN_PROGRESS','SENT','VERIFIED','UNCERTAIN')").get(j.id))return 'งานมีการส่งอัปโหลดหรือผลที่ต้องตรวจแล้ว';
 const current=s.store.channel(j.channelId);if(!current)return 'ไม่พบช่องเดิม';
 if(current.deviceId!==j.channel.deviceId||current.publishingAccountId!==j.channel.publishingAccountId)return 'การผูกโทรศัพท์หรือบัญชีของช่องเปลี่ยนแล้ว';
 if(table('channel_controls')){const c=s.store.db.prepare('SELECT json FROM channel_controls WHERE channel_id=?').get(j.channelId) as {json:string}|undefined;if(c&&JSON.parse(c.json).state!=='ACTIVE')return 'ช่องนี้พักหรือไม่ได้เปิดใช้งาน';}
 const rows=s.store.db.prepare('SELECT id,revision FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? ORDER BY revision DESC LIMIT 1').get(j.batchId,j.channelId,j.product.shopId+':'+j.product.itemId) as {id:string}|undefined;if(rows?.id!==j.id)return 'งานนี้มีรุ่นใหม่แล้ว';
 // A failed first image download has no asset to preserve. Only a never-sent
 // studio job may acquire its trusted original URL in the new revision.
 let acquireProduct=!!replacement;
 if(j.studio&&j.product.productAssetId===null&&j.submissions===0&&!j.operationId&&!j.checkpoint&&!j.planLocked&&!j.plan.videoPrompt&&!j.studio.imageSha256&&j.product.imageUrl&&!s.store.db.prepare('SELECT 1 FROM meta_requests WHERE job_id=? LIMIT 1').get(j.id)){
  try{originalProductImageUrl(j.product.imageUrl);acquireProduct=true;}catch{/* Untrusted URLs retain the ordinary reference rejection. */}
 }
 if(checkReferences)for(const [index,id] of [j.product.productAssetId,j.channel.presenterAssetId].entries()){if(index===0&&acquireProduct)continue;const a=id?s.store.asset(id):undefined;try{if(!a||!existsSync(contained(s.root,a.path))||statSync(contained(s.root,a.path)).size!==a.bytes)return 'รูปอ้างอิงเดิมหายหรือเปลี่ยน';}catch{return 'รูปอ้างอิงเดิมเปิดไม่ได้';}}
 return null;
}
export function productionRetryPreview(s:ContentService,id:string):ProductionRetryPreview {
 const job=s.getJob(id),channel=s.store.channel(job.channelId),preset=(id:string|undefined,revision:number)=>id?{id,name:presetById(id as 'fashion-ugc').name,revision}:null;
 const chain=new ProductionRecovery(s.store).chain(id),retainsVideo=false;
 const original={prompt:job.plan.videoPrompt||(job.studio?renderProductionPrompt(job.product.title,job.studio.template,jobIndex(s.store.db,job.id)):''),preset:preset(job.studio?.presetId,job.studio?.templateRevision??job.channel.revision),refs:[...(job.channel.presenterAssetId?[{assetId:job.channel.presenterAssetId,role:'presenter'}]:[]),...(job.product.productAssetId?[{assetId:job.product.productAssetId,role:'product'}]:[])]};
 const replacement=replacementObservation(s,job),next=channel?productionPrompt(channel):null,latest=channel&&next?{prompt:renderProductionPrompt(replacement?.title??job.product.title,next.text,jobIndex(s.store.db,job.id)),preset:preset(next.preset,channel.revision),refs:[...(channel.presenterAssetId?[{assetId:channel.presenterAssetId,role:'presenter'}]:[]),...(!replacement&&job.product.productAssetId?[{assetId:job.product.productAssetId,role:'product'}]:[])]}:null;
 const reason=productionRetryReason(s,job,true,false,true),diff:string[]=[];if(replacement)diff.push('ใช้ข้อมูลสินค้าใหม่: '+replacement.title+' · รูปอ้างอิงจากผลสแกน '+replacement.observationId);if(latest&&latest.prompt!==original.prompt)diff.push('Prompt ล่าสุดต่างจาก Prompt ของงานเดิม');if(latest&&JSON.stringify(latest.refs)!==JSON.stringify(original.refs))diff.push('รูปตัวละครหรือรูปสินค้าต่างจากงานเดิม');if(latest&&latest.preset?.revision!==original.preset?.revision)diff.push('ใช้การตั้งค่าช่องรุ่นใหม่');
 return {allowed:reason===null,reason,expectedUpdatedAt:job.updatedAt,original,latest:retainsVideo?null:latest,latestFingerprint:retainsVideo?null:productionRetryLatestFingerprint(s,job),diff:retainsVideo?[]:diff,retainsVideo,requiresFreshProduct:!!replacement,...(replacement?{replacementProduct:{title:replacement.title!,imageUrl:replacement.imageUrl!,observationId:replacement.observationId,observedAt:replacement.observedAt}}:{})};
}
export async function retryProduction(s:ContentService,id:string,raw:unknown,key:string,mode:'retry'|'requeue'='retry'):Promise<{job:ContentJob}> {
 const body=productionRetryBody.parse(raw);identifier.parse(key);const hash=createHash('sha256').update(JSON.stringify(mode==='requeue'?{id,body,mode}:{id,body})).digest('hex');
 const prior=s.store.cached<{hash:string;jobId:string}>('production-retry-command:'+key);if(prior){if(prior.hash!==hash)throw Error('Retry command conflict');return {job:s.getJob(prior.jobId)};}
 const job=s.getJob(id);if(job.updatedAt!==body.expectedUpdatedAt)throw Error('Job changed; reload before retry');const reason=productionRetryReason(s,job,true,false,mode==='requeue');if(reason)throw Error(reason);
 return {job:await s.newRevision(id,{...body,commandId:key,commandHash:hash,...(mode==='requeue'?{recoveryMode:'requeue' as const}:{})})};
}
export const requeueProduction=(s:ContentService,id:string,raw:unknown,key:string)=>retryProduction(s,id,raw,key,'requeue');
