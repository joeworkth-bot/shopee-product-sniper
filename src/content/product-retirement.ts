import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {ContentStore} from './database.js';
import type {ContentService} from './service.js';
import type {Repositories} from '../storage/repositories.js';
import {bangkokDate} from '../core/use-events.js';
import {startDaily,dailyEligibleItems,dailyCarriedProducts} from './daily.js';
import {productionChannels} from './lifecycle.js';
import {ProductionRecovery} from './production-recovery.js';
import {cancelUploadCycle} from '../analytics/events.js';
import type {QueueItem} from '../android/contracts.js';
import type {ContentJob} from './contracts.js';
const prefix='product-retirement:';
export interface RetiredProduct {productId:string;shopId:string;itemId:string;title:string;imageUrl:string|null;reason:string;retiredAt:string;sourceJobId:string;channels:number;cancelledProduction:number;cancelledUploads:number}
export const isRestoredHistory=(store:ContentStore,jobId:string):boolean=>!!store.cached('product-restored-job:'+jobId);
export const isProductRetired=(store:ContentStore,productId:string):boolean=>!!store.cached(prefix+productId);
export function retiredProducts(store:ContentStore):RetiredProduct[]{return (store.db.prepare("SELECT json FROM meta_cache WHERE key>='product-retirement:' AND key<'product-retirement;' ORDER BY json_extract(json,'$.retiredAt') DESC").all() as {json:string}[]).map(r=>JSON.parse(r.json));}
/** Canonical denial is committed before the selection projection. Replay repairs a lost ACK or interrupted projection. */
export function syncRetiredProducts(store:ContentStore,repos:Repositories):void {for(const row of store.db.prepare("SELECT key FROM meta_cache WHERE key>='product-restored:' AND key<'product-restored;'").all() as {key:string}[]){const id=row.key.slice('product-restored:'.length);if(!isProductRetired(store,id)&&repos.settings.get('retired-product:'+id))repos.settings.remove('retired-product:'+id);}for(const row of store.db.prepare("SELECT json FROM meta_cache WHERE key>='product-restored-day:' AND key<'product-restored-day;'").all() as {json:string}[]){const value=JSON.parse(row.json);const key='restored-product-day:'+value.localDate+':'+value.productId;if(!repos.settings.get(key))repos.settings.set({key,value});}for(const item of retiredProducts(store))if(!repos.settings.get('retired-product:'+item.productId))repos.settings.set({key:'retired-product:'+item.productId,value:{...item}});}
export function retireProduct(s:ContentService,id:string,commandId:string,raw:unknown):RetiredProduct {
 const body=z.object({expectedUpdatedAt:z.iso.datetime(),reason:z.string().trim().min(1).max(500)}).strict().parse(raw);
 z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).parse(commandId);
 const digest=createHash('sha256').update(JSON.stringify([id,body])).digest('hex'),key='retirement-command:'+commandId;
 const result=s.store.db.transaction(()=>{
  const previous=s.store.cached<{hash:string;result:RetiredProduct}>(key);if(previous){if(previous.hash!==digest)throw Error('คำสั่งเดิมมีข้อมูลไม่ตรงกัน');return previous.result;}
  const j=s.getJob(id),productId=j.product.shopId+':'+j.product.itemId;
  if(j.updatedAt!==body.expectedUpdatedAt)throw Error('งานเปลี่ยนแล้ว กรุณาอ่านข้อมูลล่าสุด');
  const existing=s.store.cached<RetiredProduct>(prefix+productId),retiredAt=existing?.retiredAt??new Date().toISOString();
  // Commit the global admission fence in the same transaction before changing queued work.
  const fence:RetiredProduct=existing??{productId,shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,imageUrl:j.product.imageUrl??null,reason:body.reason,retiredAt,sourceJobId:id,channels:(s.store.db.prepare('SELECT COUNT(DISTINCT channel_id) n FROM jobs WHERE product_id=?').get(productId) as {n:number}).n,cancelledProduction:0,cancelledUploads:0};
  s.store.cache(prefix+productId,fence);
  // Cancelling recovery is a scheduling decision, never a statement about provider/publication outcomes.
  const recovery=new ProductionRecovery(s.store),sentEvidence=new Set((s.store.db.prepare("SELECT DISTINCT r.job_id jobId FROM meta_requests r JOIN jobs j ON j.id=r.job_id WHERE j.product_id=? AND (r.status<>'RESERVED' OR json_extract(r.json,'$.checkpoint.sendAttempted')=1)").all(productId) as {jobId:string}[]).map(r=>r.jobId));
  const queueState=s.store.cached<{claims?:{jobId:string;counted:boolean;releasedAt?:string}[]}>('production-queue-state'),claimed=new Set((queueState?.claims??[]).filter(c=>!c.counted&&!c.releasedAt).map(c=>c.jobId));
  let cancelledProduction=0;
  const jobIdx=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_product'").get()?'INDEXED BY content_job_product':'';for(const row of s.store.db.prepare(`SELECT id,state FROM jobs ${jobIdx} WHERE product_id=?`).all(productId) as {id:string;state:ContentJob['state']}[]){recovery.cancelled(row.id);if(!['DRAFT','PREPARING','READY','QUEUED','BLOCKED'].includes(row.state)||s.isJobBusy(row.id)||claimed.has(row.id)||sentEvidence.has(row.id)||s.store.db.prepare('SELECT 1 FROM packages WHERE job_id=?').get(row.id))continue;const job=s.getJob(row.id);if(!job.operationId&&!job.submissions&&!job.checkpoint?.sendAttempted&&!job.videoAssetId){job.state='CANCELLED';job.error=body.reason;job.updatedAt=retiredAt;s.store.putJob(job);cancelledProduction++;}}




  let cancelledUploads=0;
  if(s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='android_queue'").get()){
   for(const row of s.store.db.prepare("SELECT json FROM android_queue WHERE product_id=? AND state IN ('READY','BLOCKED')").all(productId) as {json:string}[]){
    const queued=JSON.parse(row.json) as QueueItem;
    const hasLease=!!s.store.db.prepare("SELECT 1 FROM android_device_state WHERE json_extract(json,'$.lease.packageId')=?").get(queued.packageId),hasOutcome=!!s.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','post-intent','submitted','published')").get(queued.packageId);
    if(queued.attemptId||hasLease||hasOutcome)continue;
    cancelUploadCycle(s.store.db,queued,retiredAt);
    s.store.cache('product-retirement-queue-removal:'+queued.packageId,{packageId:queued.packageId,productId,channelId:queued.channelId,serial:queued.serial,reason:body.reason,retiredAt,retirementCommandId:commandId});
    const removed=s.store.db.prepare("DELETE FROM android_queue WHERE package_id=? AND state IN ('READY','BLOCKED')").run(queued.packageId);
    if(removed.changes!==1)throw Error('คิวอัปโหลดเปลี่ยนระหว่างพักใช้สินค้า กรุณาลองใหม่');
    cancelledUploads++;
   }
   for(const row of s.store.db.prepare('SELECT DISTINCT b.daily_set_id dailySetId,j.channel_id channelId FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.product_id=?').all(productId) as {dailySetId:string;channelId:string}[]){
    const prior=s.store.db.prepare('SELECT json FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(row.dailySetId,productId,row.channelId) as {json:string}|undefined,value={...(prior?JSON.parse(prior.json):{}),reason:body.reason,retirementCommandId:commandId,retiredAt};
    s.store.db.prepare('INSERT INTO android_suppressions VALUES(?,?,?,?) ON CONFLICT(daily_set_id,product_id,channel_id) DO UPDATE SET json=excluded.json').run(row.dailySetId,productId,row.channelId,JSON.stringify(value));
   }
  }
  const item:RetiredProduct={...fence,cancelledProduction:existing?.cancelledProduction??cancelledProduction,cancelledUploads:existing?.cancelledUploads??cancelledUploads};s.store.cache(prefix+productId,item);s.store.cache(key,{hash:digest,result:item});
  return item;
 }).immediate();
 syncRetiredProducts(s.store,s.repos);replenishRetiredProducts(s);return result;
}

/** Repair the cross-database selection/job gap. This queues work only; existing execution gates still own all I/O. */
export function replenishRetiredProducts(s:ContentService,at=new Date().toISOString()):{created:number;reason:string|null} {
 try {
  if(s.repos.settings.get('workspace:target')?.value.state==='applying'||s.repos.settings.get('workspace:controls')?.value.state==='applying')return {created:0,reason:null};
  syncRetiredProducts(s.store,s.repos);
  const current=s.selection.read(at);
  if(!current.dailySetId||current.status==='closed')return {created:0,reason:null};
  const members=s.repos.dailyItems.listForSet(current.dailySetId);
  if(!members.some(i=>isProductRetired(s.store,i.shopId+':'+i.itemId)||s.repos.settings.get('restored-product-day:'+current.localDate+':'+i.shopId+':'+i.itemId)))return {created:0,reason:null};
  const batch=s.store.db.prepare("SELECT id,json_extract(json,'$.sourceRoundId') sourceRoundId FROM batches WHERE daily_set_id=? AND coalesce(json_extract(json,'$.purpose'),'daily')='daily' ORDER BY rowid DESC LIMIT 1").get(current.dailySetId) as {id:string;sourceRoundId:string|null}|undefined;
  // Never start a new cohort just because a product was retired in a historical batch.
  if(!batch?.sourceRoundId)return {created:0,reason:null};
  const daily=current.selectedCount<current.targetCount?s.selection.refresh(at):current;
  if(!['ready','partial-ready'].includes(daily.readiness.state))return {created:0,reason:'รอรอบสแกนปกติของวันนี้เพื่อเติมสินค้าทดแทน'};
  const cohortChannels=new Set((s.store.db.prepare('SELECT DISTINCT channel_id FROM jobs WHERE batch_id=?').all(batch.id) as {channel_id:string}[]).map(r=>r.channel_id));
  const carried=new Set(dailyCarriedProducts(s,s.selection.read(at),at));
  const eligible=dailyEligibleItems(s,daily).filter(i=>!carried.has(i.shopId+':'+i.itemId)&&s.repos.stores.isActive(s.repos.observations.get(i.observationId)!.storeKey));
  const suppressions=!!s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_suppressions'").get();
  const pairs=Object.fromEntries(productionChannels(s.store).filter(c=>cohortChannels.has(c.id)&&c.presenterAssetId&&s.store.asset(c.presenterAssetId)).map(c=>[c.id,eligible.filter(i=>(!suppressions||!s.store.db.prepare('SELECT 1 FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(daily.dailySetId,i.shopId+':'+i.itemId,c.id))&&!s.store.db.prepare('SELECT 1 FROM studio_claims WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(daily.dailySetId,i.shopId+':'+i.itemId,c.id)).map(i=>i.shopId+':'+i.itemId)] as const).filter(([,keys])=>keys.length));
  let created=0;
  if(Object.keys(pairs).length){
   const command='retirement-refill-'+createHash('sha256').update(JSON.stringify([daily.dailySetId,daily.selectionRevisionId,pairs])).digest('hex');
   const countJobs=()=>(s.store.db.prepare('SELECT count(*) n FROM jobs WHERE batch_id=?').get(batch.id) as {n:number}).n,before=countJobs();
   startDaily(s,command,at,undefined,Object.keys(pairs),{daily,purpose:'daily',pairs,preservePause:true});
   created=countJobs()-before;
  }
  const result={created,reason:daily.selectedCount<daily.targetCount?'สินค้าเข้าเกณฑ์ไม่พอเติมชุดประจำวันหลังพักใช้สินค้า':null};
  const key='retirement-refill-status:'+daily.dailySetId,old=s.store.cached<{reason:string|null}>(key);
  if(created||old?.reason!==result.reason)s.store.cache(key,{...result,at});
  return result;
 }catch(e){
  // Retirement is already committed. Keep its ACK truthful and let the normal tick repair the pending refill.
  const reason=e instanceof Error?e.message:'เติมสินค้าทดแทนไม่สำเร็จ';
  s.store.cache('retirement-refill-error',{reason,at});return {created:0,reason};
 }
}

/** Explicit user restoration removes only the scheduling denial, never original provider evidence. */
export function restoreProduct(s:ContentService,productId:string,commandId:string,raw:unknown){
 z.string().regex(/^\d+:\d+$/).parse(productId);z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).parse(commandId);
 const body=z.object({expectedRetiredAt:z.iso.datetime()}).strict().parse(raw),key='product-restore-command:'+commandId,hash=createHash('sha256').update(JSON.stringify([productId,body])).digest('hex');
 const result=s.store.db.transaction(()=>{
  const prior=s.store.cached<{hash:string;result:{productId:string;restoredAt:string}}>(key);if(prior){if(prior.hash!==hash)throw Error('คำสั่งกู้คืนเดิมมีข้อมูลไม่ตรงกัน');return prior.result;}
  const retired=s.store.cached<RetiredProduct>(prefix+productId);if(!retired||retired.retiredAt!==body.expectedRetiredAt)throw Error('สถานะพักใช้เปลี่ยนแล้ว กรุณาอ่านรายการล่าสุด');
  const result={productId,restoredAt:new Date().toISOString()};
  s.store.cache('product-retirement-history:'+commandId,{...retired,...result});
  const localDate=bangkokDate(result.restoredAt);s.store.cache('product-restored-day:'+localDate+':'+productId,{...result,localDate});
  const hasSuppressions=!!s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_suppressions'").get();for(const row of s.store.db.prepare("SELECT j.id,j.channel_id,json_extract(b.json,'$.localDate') local_date,b.daily_set_id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.product_id=?").all(productId) as {id:string;channel_id:string;local_date:string;daily_set_id:string}[]){s.store.cache('product-restored-job:'+row.id,{...result});s.store.cache('product-restored-day:'+row.local_date+':'+productId,{...result,localDate:row.local_date});if(hasSuppressions)s.store.db.prepare('INSERT OR IGNORE INTO android_suppressions VALUES(?,?,?,?)').run(row.daily_set_id,productId,row.channel_id,result.restoredAt);}
  s.store.cache('product-restored:'+productId,result);s.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(prefix+productId);
  s.store.cache(key,{hash,result});return result;
 }).immediate();
 syncRetiredProducts(s.store,s.repos);replenishRetiredProducts(s);return result;
}
