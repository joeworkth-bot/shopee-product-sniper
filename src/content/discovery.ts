import {visibleContentJobSql} from './workspace-reset.js';
import {permanentFailureSql} from './permanent-failure.js';
import type {Repositories} from '../storage/repositories.js';
import type {ContentStore} from './database.js';
import type {TargetAdapter} from '../core/daily-target.js';
import type {SelectionLockAdapter} from '../core/selection-service.js';
import {AndroidQueue} from '../android/queue.js';
import {ProductionRecovery} from './production-recovery.js';
import {ProductionQueue} from './production-queue.js';
import type {ContentService} from './service.js';
const stmtCache=new WeakMap<ContentStore['db'],Map<string,ReturnType<ContentStore['db']['prepare']>>>();
const stmt=(store:ContentStore,sql:string)=>{if(Object.hasOwn(store.db,'prepare'))return store.db.prepare(sql);let m=stmtCache.get(store.db);if(!m){m=new Map();stmtCache.set(store.db,m);}let s=m.get(sql);if(!s){s=store.db.prepare(sql);m.set(sql,s);}return s;};
const hasRequest=(store:ContentStore,jobId:string)=>!!stmt(store,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta_requests'").get()&&!!stmt(store,'SELECT 1 FROM meta_requests WHERE job_id=? LIMIT 1').get(jobId);
type JobLockMeta={id:string;channelId:string;shopId:string;itemId:string;revision:number;state:string;operationId:string|null;submissions:number;videoAssetId:string|null;sceneAssetId:string|null;sendAttempted:number|null};
const jobLockMeta=(store:ContentStore,setId:string):JobLockMeta[]=>{
 try{
  return stmt(store,"SELECT j.id,j.channel_id AS channelId,json_extract(j.json,'$.product.shopId') AS shopId,json_extract(j.json,'$.product.itemId') AS itemId,j.revision,j.state,json_extract(j.json,'$.operationId') AS operationId,COALESCE(json_extract(j.json,'$.submissions'),0) AS submissions,json_extract(j.json,'$.videoAssetId') AS videoAssetId,json_extract(j.json,'$.sceneAssetId') AS sceneAssetId,json_extract(j.json,'$.checkpoint.sendAttempted') AS sendAttempted FROM batches b CROSS JOIN jobs p INDEXED BY content_job_overview ON p.batch_id=b.id CROSS JOIN jobs j INDEXED BY content_job_library_projection ON j.id=p.id WHERE b.daily_set_id=?").all(setId) as JobLockMeta[];
 }catch{
  return stmt(store,"SELECT jobs.id,jobs.channel_id AS channelId,json_extract(jobs.json,'$.product.shopId') AS shopId,json_extract(jobs.json,'$.product.itemId') AS itemId,jobs.revision,jobs.state,json_extract(jobs.json,'$.operationId') AS operationId,COALESCE(json_extract(jobs.json,'$.submissions'),0) AS submissions,json_extract(jobs.json,'$.videoAssetId') AS videoAssetId,json_extract(jobs.json,'$.sceneAssetId') AS sceneAssetId,json_extract(jobs.json,'$.checkpoint.sendAttempted') AS sendAttempted FROM batches b CROSS JOIN jobs ON jobs.batch_id=b.id WHERE b.daily_set_id=?").all(setId) as JobLockMeta[];
 }
};
const isProtectedMeta=(store:ContentStore,service:Pick<ContentService,'isJobBusy'>|undefined,j:JobLockMeta)=>!!service?.isJobBusy(j.id)||j.revision>1||!!j.operationId||j.submissions>0||!!j.videoAssetId||!!j.sceneAssetId||!!j.sendAttempted||!['DRAFT','QUEUED','PREPARING','CANCELLED'].includes(j.state)||hasRequest(store,j.id);
export function occupiedContentProducts(store:ContentStore,excludeSetId=''):string[]{
 try{
  const jobRows=stmt(store,`SELECT DISTINCT j.product_id AS productId FROM jobs j JOIN batches b ON b.id=j.batch_id
   WHERE COALESCE(b.daily_set_id,'')<>?
   AND j.state NOT IN ('CANCELLED','DRAFT','FAILED')
   AND NOT ${permanentFailureSql('j')}
   AND ${visibleContentJobSql('j')}
   AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision)
   AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=j.id)
   AND NOT EXISTS(SELECT 1 FROM publication_receipts r WHERE (r.package_id=j.id OR r.package_id IN (SELECT p.id FROM packages p WHERE p.job_id=j.id)) AND r.kind IN ('submitted','published'))
   AND (j.state<>'APPROVED' OR NOT EXISTS(SELECT 1 FROM packages p WHERE p.job_id=j.id))`).all(excludeSetId) as {productId:string}[];
  const pkgRows=stmt(store,`SELECT DISTINCT json_extract(p.json,'$.product.shopId')||':'||json_extract(p.json,'$.product.itemId') AS productId FROM packages p
   WHERE json_extract(p.json,'$.status')='READY'
   AND COALESCE(json_extract(p.json,'$.lineage.dailySetId'),'')<>?
   AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=p.job_id OR t.job_id=p.id)
   AND NOT EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=p.id AND r.kind IN ('submitted','published'))
   AND NOT EXISTS(SELECT 1 FROM android_queue q WHERE q.package_id=p.id AND q.state IN ('SUPPRESSED','FAILED'))`).all(excludeSetId) as {productId:string}[];
  return [...new Set([...jobRows,...pkgRows].map(r=>r.productId).filter(Boolean))].sort();
 }catch{return [];}
}
export function targetAdapter(store:ContentStore,service?:Pick<ContentService,'isJobBusy'>):TargetAdapter{
 const jobs=(setId:string)=>jobLockMeta(store,setId);
 const protectedJob=(j:JobLockMeta)=>isProtectedMeta(store,service,j);
 return {currentCount:()=>new AndroidQueue(store).policy().value.dailyLimit,protectedProducts:setId=>[...new Set(jobs(setId).filter(protectedJob).map(j=>j.shopId+':'+j.itemId))].sort(),
  occupiedProducts:setId=>occupiedContentProducts(store,setId??''),
  unstartedJobs:(setId,keys)=>jobs(setId).filter(j=>keys.includes(j.shopId+':'+j.itemId)&&!protectedJob(j)).length,
  apply:(count,revision,held,setId)=>store.db.transaction(()=>{const q=new AndroidQueue(store),policy=q.policy();if(policy.value.dailyLimit!==count)q.setPolicy(policy.revision,{...policy.value,dailyLimit:count});store.cache('workspace:target',{count,revision,held,setId,state:'applied'});})()};
}
export function selectionLockAdapter(store:ContentStore,service?:Pick<ContentService,'isJobBusy'>&Partial<Pick<ContentService,'refreshRuns'>>):SelectionLockAdapter{
 const jobs=(setId:string)=>jobLockMeta(store,setId);
 const activeClaimIds=()=>{const q=store.cached<{claims?:{jobId:string;counted:boolean;releasedAt?:string}[]}>('production-queue-state');return new Set((q?.claims??[]).filter(c=>!c.counted&&!c.releasedAt).map(c=>c.jobId));};
 const isLockedJob=(j:JobLockMeta,claimed:Set<string>)=>claimed.has(j.id)||isProtectedMeta(store,service,j);
 return {
  lockedProducts:(setId:string)=>{
   try{
    const claimed=activeClaimIds();
    return [...new Set(jobs(setId).filter(j=>isLockedJob(j,claimed)).map(j=>j.shopId+':'+j.itemId))].sort();
   }catch{return [];}
  },
  occupiedProducts:(setId?:string)=>occupiedContentProducts(store,setId??''),
  cancelUnstarted:(setId:string,productKeys:string[],at=new Date().toISOString())=>{
   if(!productKeys.length)return 0;
   try{
    const targetSet=new Set(productKeys);
    return store.db.transaction(()=>{
     const claimed=activeClaimIds();
     const hasClaims=!!stmt(store,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_claims'").get();
     let cancelled=0;
     for(const m of jobs(setId)){
      const key=m.shopId+':'+m.itemId;
      if(!targetSet.has(key)||isLockedJob(m,claimed)||m.state==='CANCELLED')continue;
      const j=store.job(m.id);
      if(!j)continue;
      j.state='CANCELLED';
      j.error='ถูกแทนที่ด้วยสินค้าที่คะแนนสูงกว่าในการจัดอันดับระหว่างวัน';
      j.updatedAt=at;
      store.putJob(j);
      if(hasClaims)stmt(store,'DELETE FROM studio_claims WHERE daily_set_id=? AND product_id=? AND channel_id=?').run(setId,key,j.channelId);
      new ProductionRecovery(store).cancelled(j.id);
      new ProductionQueue(store).settle(j.id);
      cancelled++;
     }
     if(cancelled>0)service?.refreshRuns?.();
     return cancelled;
    })();
   }catch{return 0;}
  }
 };
}
export function contentProductHistory(store:ContentStore,shopId:string,itemId:string,offset=0,existingSummary?:ReturnType<typeof contentProductSummary>,sectionMode:'all'|'usage'|'jobs'='all'){
 const identity=shopId+':'+itemId,needJobs=sectionMode==='all'||sectionMode==='jobs',needUsage=sectionMode==='all'||sectionMode==='usage';
 type JobProjection={id:string;batchId:string;channelId:string;channelName:string;accountId:string|null;serial:string|null;state:string;videoAssetId:string|null;createdAt:string};
 let jobs:JobProjection[]=[];
 if(needJobs){
  try{
   jobs=stmt(store,"SELECT j.id,j.batch_id AS batchId,j.channel_id AS channelId,json_extract(j.json,'$.channel.name') AS channelName,json_extract(j.json,'$.channel.publishingAccountId') AS accountId,json_extract(j.json,'$.channel.deviceId') AS serial,j.state,json_extract(j.json,'$.videoAssetId') AS videoAssetId,json_extract(j.json,'$.createdAt') AS createdAt FROM (SELECT id,rowid AS r FROM jobs INDEXED BY content_job_product WHERE product_id=? AND "+visibleContentJobSql('jobs')+" ORDER BY rowid DESC LIMIT 50 OFFSET ?) p CROSS JOIN jobs j INDEXED BY content_job_library_projection ON j.id=p.id ORDER BY p.r DESC").all(identity,offset) as JobProjection[];
  }catch{
   jobs=stmt(store,"SELECT id,batch_id AS batchId,channel_id AS channelId,json_extract(json,'$.channel.name') AS channelName,json_extract(json,'$.channel.publishingAccountId') AS accountId,json_extract(json,'$.channel.deviceId') AS serial,state,json_extract(json,'$.videoAssetId') AS videoAssetId,json_extract(json,'$.createdAt') AS createdAt FROM jobs WHERE product_id=? AND "+visibleContentJobSql('jobs')+" ORDER BY rowid DESC LIMIT 50 OFFSET ?").all(identity,offset) as JobProjection[];
  }
 }
 const receipts=needUsage?(stmt(store,"SELECT json FROM publication_receipts WHERE rowid IN (SELECT rowid FROM publication_receipts WHERE kind='submitted' AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.shopId')=? AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.itemId')=?) GROUP BY package_id ORDER BY rowid DESC LIMIT 50 OFFSET ?").all(shopId,itemId,offset) as {json:string}[]).map(r=>JSON.parse(r.json) as Record<string,unknown>):[];
 const sent=new Map<string,Record<string,unknown>>();for(const r of receipts){const id=String(r.packageId);if(!sent.has(id)||r.sentAt)sent.set(id,r);}
 const ids=receipts.map(r=>String(r.packageId));
 const packages=ids.length?stmt(store,`SELECT id,json_extract(json,'$.target.accountId') AS accountId,json_extract(json,'$.target.deviceId') AS deviceId,json_extract(json,'$.localDate') AS localDate,json_extract(json,'$.lineage.dailySetId') AS dailySetId FROM packages WHERE id IN (${ids.map(()=>'?').join(',')})`).all(...ids) as {id:string;accountId:string|null;deviceId:string|null;localDate:string|null;dailySetId:string|null}[]:[];
 const pkgById=new Map(packages.map(p=>[p.id,p]));
 const sentHistory=[...sent.values()].map(r=>{const p=pkgById.get(String(r.packageId));return {...r,accountId:r.accountId??p?.accountId??undefined,serial:r.serial??p?.deviceId??undefined,localDate:p?.localDate??null,dailySetId:p?.dailySetId??null};});
 const summary=existingSummary??contentProductSummary(store,shopId,itemId);
 const uncertain=needUsage?(stmt(store,"SELECT count(*) AS n FROM publication_receipts u JOIN packages p ON u.package_id=p.id WHERE u.kind='uncertain' AND json_extract(p.json,'$.product.shopId')=? AND json_extract(p.json,'$.product.itemId')=? AND NOT EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=u.package_id AND r.kind IN ('submitted','published'))").get(shopId,itemId) as {n:number}).n:0;
 return {...summary,sentHistory,nextCursor:needUsage&&offset+sentHistory.length<summary.sentCount?String(offset+50):null,unknownCount:uncertain,nextJobCursor:needJobs&&offset+jobs.length<summary.jobCount?String(offset+50):null,jobs:jobs.map(j=>({id:j.id,batchId:j.batchId,channelId:j.channelId,channelName:j.channelName,accountId:j.accountId??undefined,serial:j.serial??undefined,state:j.state,videoAssetId:j.videoAssetId??undefined,createdAt:j.createdAt})),updatedAt:new Date().toISOString()};
}
export function contentProductSummary(store:ContentStore,shopId:string,itemId:string){
 const byChannel=stmt(store,"SELECT json_extract(json,'$.channelId') AS channelId,count(DISTINCT package_id) AS sentCount FROM publication_receipts WHERE rowid IN (SELECT rowid FROM publication_receipts WHERE kind='submitted' AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.shopId')=? AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.itemId')=?) GROUP BY channelId").all(shopId,itemId) as {channelId:string;sentCount:number}[];
 const legacyPublishedCount=(stmt(store,"SELECT count(DISTINCT p.package_id) AS n FROM publication_receipts p WHERE p.kind='published' AND json_extract(CASE WHEN json_valid(p.json) THEN p.json END,'$.shopId')=? AND json_extract(CASE WHEN json_valid(p.json) THEN p.json END,'$.itemId')=? AND NOT EXISTS(SELECT 1 FROM publication_receipts s WHERE s.package_id=p.package_id AND s.kind='submitted')").get(shopId,itemId) as {n:number}).n;
 const jobs=(stmt(store,'SELECT count(*) AS n FROM jobs WHERE product_id=? AND '+visibleContentJobSql('jobs')).get(shopId+':'+itemId) as {n:number}).n;
 return {sentCount:byChannel.reduce((a,b)=>a+b.sentCount,0),legacyPublishedCount,byChannel,jobCount:jobs};
}

export function productUsage(repos:Repositories,store:ContentStore,shopId:string,itemId:string){const cycles=repos.useEvents.effectiveCount(shopId,itemId);return {cycles,reuseCycles:Math.max(0,cycles-1),lastUsedAt:repos.useEvents.lastEffectiveUse(shopId,itemId)?.occurredAt??null,sentCount:contentProductSummary(store,shopId,itemId).sentCount};}
