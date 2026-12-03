import {createHash} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import {z} from 'zod';
import type {ContentService} from './service.js';
import {identifier} from './contracts.js';
import {productionWorkspace,productionWorkspaceQuery} from './production-workspace.js';
import {isUnknownProviderFailure} from './permanent-failure.js';
import {replacementObservation} from './product-data.js';
import {productionRetryReason,requeueProduction} from './production-retry.js';
import {ProductionRecovery} from './production-recovery.js';

export const productionRequeueFilters=productionWorkspaceQuery.omit({cursor:true,limit:true});
const entrySchema=z.object({jobId:identifier,expectedUpdatedAt:z.iso.datetime(),title:z.string(),channelName:z.string()}).strict();
const confirmSchema=z.object({filters:productionRequeueFilters,token:z.string().regex(/^[a-f0-9]{64}$/),entries:z.array(entrySchema).max(5000)}).strict();
type Entry=z.infer<typeof entrySchema>;
type Rejection={jobId:string;title:string;reason:string};
export interface ProductionRequeueResult {succeeded:Array<{jobId:string;nextJobId:string;title:string}>;rejected:Rejection[];productionEnabled:boolean;complete:boolean}
interface Command {hash:string;body:z.infer<typeof confirmSchema>;result:ProductionRequeueResult;processed:number}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const running=new WeakMap<ContentService,Map<string,{hash:string;promise:Promise<ProductionRequeueResult>}>>();
const enabled=(s:ContentService)=>{const controls=s.repos.settings.get('workspace:controls')?.value as {desired?:{production?:boolean}}|undefined;return controls?.desired?.production===true;};
function automaticRetryReason(s:ContentService,id:string):string|null {const chain=new ProductionRecovery(s.store).chain(id);return chain?.state==='retry_reserved'||chain?.state==='active'&&chain.retriesUsed>0?'งานนี้อยู่ในกระบวนการลองใหม่อัตโนมัติ · รอผลคิวเดิมก่อน':chain?.state==='active'?'งานเดิมยังไม่ปิดผล · เปิดจัดการเพื่อตรวจคำขอเดิมหรือเงื่อนไขที่ค้างก่อน':null;}
export function previewProductionRequeue(s:ContentService,raw:unknown){
 const filters=productionRequeueFilters.parse(raw),rows=productionWorkspace(s,filters,new Date().toISOString(),true).rows;
 if(rows.length>5000)throw Error('มีงานมากกว่า 5,000 รายการ กรุณาจำกัดวันที่หรือช่องก่อนตรวจ');
 const eligible:Entry[]=[],rejected:Rejection[]=[],quarantined=s.accountQuarantined();
 for(const row of rows){
  let reason=quarantined?'ต้องตรวจคำขอ Meta เดิมของบัญชีก่อน':automaticRetryReason(s,row.id)??(isUnknownProviderFailure(s.store,row.channel.id,row.product.shopId+':'+row.product.itemId)?'งานล้มเหลวถาวร · ห้ามนำกลับเข้าคิว':row.state==='APPROVED'&&row.recovery?.state!=='failed'?'สร้างซ้ำได้เฉพาะงานผลิตที่ล้มเหลวชัดเจน':null);
  let expectedUpdatedAt=row.updatedAt;
  if(!reason){const job=s.getJob(row.id);expectedUpdatedAt=job.updatedAt;reason=productionRetryReason(s,job,true,false,true)??(replacementObservation(s,job)?'ข้อมูลสินค้าเปลี่ยน เปิดจัดการงานเพื่อเลือกข้อมูลล่าสุดก่อน':null);}
  if(reason)rejected.push({jobId:row.id,title:row.product.title,reason});else eligible.push({jobId:row.id,expectedUpdatedAt,title:row.product.title,channelName:row.channel.name});
 }
 return {filters,token:hash([filters,eligible]),eligible,rejected,total:rows.length,productionEnabled:enabled(s)};
}
export type ProductionRequeuePreview=ReturnType<typeof previewProductionRequeue>;
/** Persist each result; deterministic child keys recover a crash between revision commit and progress acknowledgement. */
export function confirmProductionRequeue(s:ContentService,raw:unknown,key:string):Promise<ProductionRequeueResult>{
 identifier.parse(key);const body=confirmSchema.parse(raw),bodyHash=hash(body),cacheKey='production-bulk-requeue:'+key;
 let active=running.get(s);if(!active){active=new Map();running.set(s,active);}const priorRunning=active.get(key);if(priorRunning){if(priorRunning.hash!==bodyHash)throw Error('คำสั่งนำกลับเข้าคิวขัดแย้ง');return priorRunning.promise;}
 const prior=s.store.cached<Command>(cacheKey);if(prior&&prior.hash!==bodyHash)throw Error('คำสั่งนำกลับเข้าคิวขัดแย้ง');
 if(prior?.result.complete)return Promise.resolve(prior.result);
 if(!prior){const current=previewProductionRequeue(s,body.filters);if(hash([body.filters,body.entries])!==body.token||current.token!==body.token||JSON.stringify(current.eligible)!==JSON.stringify(body.entries))throw Error('รายการเปลี่ยนแล้ว กรุณาตรวจรายการใหม่ก่อนยืนยัน');}
 const command=prior??{hash:bodyHash,body,result:{succeeded:[],rejected:[],productionEnabled:enabled(s),complete:false},processed:0};
 s.store.cache(cacheKey,command);
 const promise=(async()=>{await setImmediate();for(let i=command.processed;i<command.body.entries.length;i++){
  if(s.shutdown.signal.aborted)throw Error('ระบบกำลังหยุด ใช้คำสั่งเดิมเพื่อตรวจผลต่อ');
  const entry=command.body.entries[i]!,childKey=hash(['production-bulk',key,entry.jobId]);
  try{if(s.accountQuarantined())throw Error('ต้องตรวจคำขอ Meta เดิมของบัญชีก่อน');if(!s.store.cached('production-retry-command:'+childKey)){const reason=automaticRetryReason(s,entry.jobId);if(reason)throw Error(reason);}const result=await requeueProduction(s,entry.jobId,{expectedUpdatedAt:entry.expectedUpdatedAt,promptSource:'original'},childKey);command.result.succeeded.push({jobId:entry.jobId,nextJobId:result.job.id,title:entry.title});}
  catch(error){if(s.store.cached('production-retry-command:'+childKey)){const result=await requeueProduction(s,entry.jobId,{expectedUpdatedAt:entry.expectedUpdatedAt,promptSource:'original'},childKey);command.result.succeeded.push({jobId:entry.jobId,nextJobId:result.job.id,title:entry.title});}else command.result.rejected.push({jobId:entry.jobId,title:entry.title,reason:error instanceof Error?error.message:'นำกลับเข้าคิวไม่สำเร็จ'});}
  command.processed=i+1;s.store.cache(cacheKey,command);await setImmediate();
 }command.result.productionEnabled=enabled(s);command.result.complete=true;s.store.cache(cacheKey,command);return command.result;})();
 active.set(key,{hash:bodyHash,promise});void promise.finally(()=>active!.delete(key)).catch(()=>{});return promise;
}
