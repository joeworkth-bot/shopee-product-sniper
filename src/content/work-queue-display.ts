import {permanentFailureSql} from './permanent-failure.js';
import {isolatedProduct} from './recovery.js';
import type {ContentStore} from './database.js';
import {ProductionQueue,type ProductionClaim} from './production-queue.js';
import {visibleContentJobSql} from './workspace-reset.js';
import {releasedProductionJobSql} from './production-status.js';

const exists=(store:ContentStore,name:string)=>!!store.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
/** One latest logical product/channel job across both production and upload, all dates. */
export function workTotals(store:ContentStore){
 const idx=exists(store,'content_job_library_projection')?'INDEXED BY content_job_library_projection':'';
 const isolated=exists(store,'meta_requests')?(store.db.prepare("SELECT DISTINCT j.product_id productId FROM meta_requests r JOIN jobs j ON j.id=r.job_id WHERE r.status IN ('SUBMITTING','SUBMITTED','WAITING') AND EXISTS(SELECT 1 FROM meta_cache m WHERE m.key='product-restored-job:'||j.id)").all() as {productId:string}[]).map(r=>r.productId).filter(id=>isolatedProduct({store},id)):[];
 const where=[visibleContentJobSql('j'),"NOT EXISTS(SELECT 1 FROM meta_cache retired WHERE retired.key='product-retirement:'||j.product_id) AND NOT EXISTS(SELECT 1 FROM meta_cache restored WHERE restored.key='product-restored-job:'||j.id)","j.state<>'CANCELLED'","j.state<>'FAILED'",`NOT ${permanentFailureSql('j')}`,"NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision)"];
 if(isolated.length)where.push(`j.product_id NOT IN (${isolated.map(()=>'?').join(',')})`);
 if(exists(store,'library_tombstones'))where.push('NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=j.id)');
 if(exists(store,'channel_controls'))where.push("NOT EXISTS(SELECT 1 FROM channel_controls cc WHERE cc.channel_id=j.channel_id AND json_extract(cc.json,'$.state')='ARCHIVED')");
 const suppressed=exists(store,'android_suppressions')?"EXISTS(SELECT 1 FROM android_suppressions s JOIN batches b ON b.daily_set_id=s.daily_set_id WHERE b.id=j.batch_id AND s.product_id=j.product_id AND s.channel_id=j.channel_id)":'0';
 const sent="(EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=j.id AND r.kind IN ('submitted','published')) OR EXISTS(SELECT 1 FROM packages p JOIN publication_receipts r ON r.package_id=p.id WHERE p.job_id=j.id AND r.kind IN ('submitted','published')))";
 const row=store.db.prepare(`WITH work AS MATERIALIZED (SELECT j.id,CASE WHEN NOT ${sent} AND NOT (${suppressed}) THEN ${releasedProductionJobSql('j')} ELSE 0 END released,${suppressed} suppressed,${sent} sent
 FROM jobs j ${idx} WHERE ${where.join(' AND ')}) SELECT count(*) workTotal,coalesce(sum(NOT sent AND NOT suppressed),0) workPending,coalesce(sum(NOT sent AND NOT suppressed AND NOT released),0) productionPending,coalesce(sum(NOT sent AND NOT suppressed AND released),0) uploadPending FROM work`).get(...isolated) as {workTotal:number;workPending:number;productionPending:number;uploadPending:number};
 return row;
}
import type {MetaSlotState} from './meta-inflight.js';
export interface ProductionActiveDisplay {id:string;channelId:string;channelName:string;productTitle:string;state:string;slot:number|null;turnId:string;meta?:MetaSlotState|null}
export interface ProductionDeviceDisplay {id:string;name:string;currentChannelId:string|null;currentChannelName:string|null;completedInTurn:number;batchSize:number|null;activeJobId:string|null;activeJobs:ProductionActiveDisplay[];successfulInTurn:number;failedInTurn:number;nextJobId:string|null;nextChannelName:string|null;waiting:string}
/** Read only: active arrays are intentionally independent of the current verified Meta capacity. */
export function productionDeviceDisplay(store:ContentStore,queue:ProductionQueue,batchIds?:ReadonlySet<string>):ProductionDeviceDisplay[]{
 const state=store.cached<{claims:ProductionClaim[];turns:Record<string,{id:string;products:string[]}>}>('production-queue-state'),claims=state?.claims??[],idx=exists(store,'content_job_library_projection')?'INDEXED BY content_job_library_projection':'';
 const scoped=claims.filter(c=>!batchIds||batchIds.has(c.batchId));
 const relevant=scoped.filter(c=>(!c.counted&&!c.releasedAt)||c.turnId===state?.turns[c.deviceId]?.id),ids=[...new Set(relevant.map(c=>c.jobId))],jobs=new Map(ids.length?(store.db.prepare(`SELECT j.id,j.state,json_extract(j.json,'$.channel.name') channel_name,json_extract(j.json,'$.product.title') title,${releasedProductionJobSql('j')} released,EXISTS(SELECT 1 FROM meta_cache m JOIN meta_cache c ON c.key='production-recovery:chain:'||json_extract(m.json,'$') WHERE m.key='production-recovery:job:'||j.id AND json_extract(c.json,'$.state')='failed') failed FROM jobs j ${idx} WHERE j.id IN (`+ids.map(()=>'?').join(',')+')').all(...ids) as {id:string;state:string;channel_name:string;title:string;released:number;failed:number}[]).map(j=>[j.id,j]):[]);
 return queue.progress().map(device=>{
  const storedTurn=state?.turns[device.id],turnClaim=storedTurn&&scoped.find(c=>c.deviceId===device.id&&c.turnId===storedTurn.id),turnId=turnClaim?storedTurn!.id:undefined,current=turnId?scoped.filter(c=>c.deviceId===device.id&&c.turnId===turnId):[],products=turnId?storedTurn!.products:[];
  const active=scoped.filter(c=>c.deviceId===device.id&&!c.counted&&!c.releasedAt),uncompleted=[...new Set(current.filter(c=>!c.counted&&!c.releasedAt&&!products.includes(c.productKey)).map(c=>c.productKey))];
  const activeJobs=active.map(c=>{const j=jobs.get(c.jobId);return {id:c.jobId,channelId:c.channelId,channelName:j?.channel_name??c.channelId,productTitle:j?.title??'กำลังอ่านงาน',state:j?.state??'UNKNOWN',turnId:c.turnId,slot:c.turnId===turnId?products.includes(c.productKey)?products.indexOf(c.productKey)+1:products.length+uncompleted.indexOf(c.productKey)+1:null};});
  const lastByProduct=new Map<string,ProductionClaim>();for(const c of current)if(c.counted)lastByProduct.set(c.productKey,c);
  const terminal=[...lastByProduct.values()].map(c=>jobs.get(c.jobId));
  const scopedDevice=turnId?device:{...device,currentChannelId:null,currentChannelName:null,completedInTurn:0,activeJobId:null,waiting:device.waiting==='พักโทรศัพท์'?'พักโทรศัพท์':'รอคิวผลิต'};
  return {...scopedDevice,activeJobs,successfulInTurn:terminal.filter(j=>j?.released&&!j.failed).length,failedInTurn:terminal.filter(j=>j?.failed||j?.state==='NEEDS_FIX'||j?.state==='BLOCKED').length};
 });
}
