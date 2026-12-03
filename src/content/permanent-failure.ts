import type {ContentStore} from './database.js';
import type {QueueItem} from '../android/contracts.js';

const key=(channelId:string,productId:string)=>'permanent-failure:'+channelId+':'+productId;
export const isPermanentlyFailed=(store:ContentStore,channelId:string,productId:string):boolean=>!!store.cached(key(channelId,productId));
export const isUnknownProviderFailure=(store:ContentStore,channelId:string,productId:string):boolean=>store.cached<{providerOutcome?:string}>(key(channelId,productId))?.providerOutcome==='unknown';
export const permanentFailureMessage='งานล้มเหลวถาวร · ห้ามผลิต อัปโหลด หรือนำกลับเข้าคิว';
export function clearPermanentFailure(store:ContentStore,channelId:string,productId:string,at=new Date().toISOString()):void {
 if(isUnknownProviderFailure(store,channelId,productId))throw Error('งานมีหลักฐานการส่งหรือผลยังไม่แน่ชัด');
 const fenceKey=key(channelId,productId),prior=store.cached<{jobId?:string|null}>(fenceKey);
 if(!prior)return;
 store.cache('permanent-failure-history:'+channelId+':'+productId+':'+at,{...prior,clearedAt:at});
 if(prior.jobId)store.cache('permanent-failure-cleared:'+prior.jobId,{...prior,clearedAt:at});
 store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(fenceKey);
}
export function assertNotPermanentlyFailed(store:ContentStore,jobId:string):void {
 const job=store.job(jobId);
 if(job&&isPermanentlyFailed(store,job.channelId,job.product.shopId+':'+job.product.itemId))throw Error(permanentFailureMessage);
}
export function permanentFailureSql(alias='j'):string {
 if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias))throw Error('Invalid job alias');
 return `EXISTS(SELECT 1 FROM meta_cache failed_pair WHERE failed_pair.key='permanent-failure:'||${alias}.channel_id||':'||${alias}.product_id)`;
}

/** Queue-only history may have no surviving Content job; its pair still needs the same fence. */
export function failUploadPermanently(store:ContentStore,item:QueueItem,reason:string,at=new Date().toISOString()):void {
 store.db.transaction(()=>{
  const row=store.db.prepare('SELECT job_id FROM packages WHERE id=?').get(item.packageId) as {job_id:string}|undefined;
  const current=store.db.prepare('SELECT json FROM android_queue WHERE package_id=?').get(item.packageId) as {json:string}|undefined;
  const saved=current?JSON.parse(current.json) as QueueItem:null;
  if(!saved||saved.updatedAt!==item.updatedAt||saved.channelId!==item.channelId||saved.shopId!==item.shopId||saved.itemId!==item.itemId||saved.state!=='BLOCKED'||saved.attemptId||!reason.trim()||!Number.isFinite(Date.parse(at)))throw Error('Exact known-unsent blocked upload required');
  if(store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('post-intent','uncertain','submitted','published')").get(item.packageId)||store.db.prepare("SELECT 1 FROM android_device_state WHERE json_extract(json,'$.lease.packageId')=?").get(item.packageId))throw Error('Drain or reconcile upload evidence first');
  if(row){const job=store.job(row.job_id);if(!job)throw Error('Source job missing');failWorkPermanently(store,job.id,job.updatedAt,'upload',reason,at);return;}
  const productId=item.shopId+':'+item.itemId;
  if(!isPermanentlyFailed(store,item.channelId,productId))store.cache(key(item.channelId,productId),{jobId:null,packageId:item.packageId,channelId:item.channelId,productId,source:'upload',reason,at,previousState:saved.state});
  saved.state='FAILED';saved.error=reason;saved.updatedAt=at;store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(saved.state,JSON.stringify(saved),saved.packageId);
 }).immediate();
}

/** Local abandonment never rewrites provider requests, clips, packages or delivery evidence. */
export function failWorkPermanently(store:ContentStore,jobId:string,expectedUpdatedAt:string,source:'production'|'upload',reason:string,at=new Date().toISOString()) {
 if(!reason.trim()||!Number.isFinite(Date.parse(at)))throw Error('Failure reason and timestamp required');
 return store.db.transaction(()=>{
  const job=store.job(jobId);if(!job)throw Error('Job not found');
  const productId=job.product.shopId+':'+job.product.itemId,fenceKey=key(job.channelId,productId);
  const prior=store.cached<{jobId:string;source:string;reason:string;at:string}>(fenceKey);
  if(prior){if(prior.jobId!==jobId||prior.source!==source||prior.reason!==reason)throw Error('Permanent failure conflict');return prior;}
  if(job.updatedAt!==expectedUpdatedAt)throw Error('งานเปลี่ยนแล้ว กรุณาอ่านข้อมูลล่าสุด');
  if(store.db.prepare("SELECT 1 FROM publication_receipts WHERE (package_id=? OR package_id IN (SELECT id FROM packages WHERE job_id=?)) AND kind IN ('post-intent','uncertain','submitted','published') LIMIT 1").get(jobId,jobId))throw Error('Existing delivery evidence must be preserved');
  const hasQueue=!!store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_queue'").get();
  const queued=hasQueue?(store.db.prepare('SELECT q.json FROM android_queue q JOIN packages p ON p.id=q.package_id WHERE p.job_id=?').all(jobId) as {json:string}[]).map(row=>JSON.parse(row.json) as QueueItem):[];
  if(queued.some(item=>!['READY','BLOCKED','SUPPRESSED'].includes(item.state)||item.attemptId||store.db.prepare("SELECT 1 FROM android_device_state WHERE json_extract(json,'$.lease.packageId')=?").get(item.packageId)))throw Error('Drain or reconcile the upload owner before failure');
  const chainId=store.cached<string>('production-recovery:job:'+jobId),chain=chainId?store.cached<{state:string;updatedAt:string}>('production-recovery:chain:'+chainId):null,terminalChain=chain?.state==='failed';
  if(source==='production'&&!['BLOCKED','NEEDS_FIX','DEFERRED'].includes(job.state)&&!terminalChain||source==='upload'&&!queued.some(item=>item.state==='BLOCKED'))throw Error('Exact problem work required');
  const record={jobId,channelId:job.channelId,productId,source,reason,at,previousState:job.state,previousChainState:chain?.state??null,requestId:job.operationId??null};
  store.cache(fenceKey,record);
  // An operator abandonment settles local ordering without claiming a provider outcome.
  if(chainId&&chain&&['active','retry_reserved'].includes(chain.state))store.cache('production-recovery:chain:'+chainId,{...chain,state:'cancelled',updatedAt:at});
  if(source==='production'||job.state!=='APPROVED'){job.state='FAILED';job.error=reason;job.updatedAt=at;store.putJob(job);}
  for(const item of queued){item.state='FAILED';item.error=reason;item.updatedAt=at;store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(item.state,JSON.stringify(item),item.packageId);}
  return record;
 }).immediate();
}
