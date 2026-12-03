import {createHash} from 'node:crypto';
import {hydratePromptJson, type ContentStore} from './database.js';
import type {ContentJob,ContentRun,MetaRequest} from './contracts.js';

const hiddenKey=(id:string)=>'workspace-reset-hidden:'+id;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Presentation reset never erases a provider request or relaxes its send fence. */
export function isWorkspaceHidden(store:ContentStore,id:string):boolean {
  return !!store.db.prepare('SELECT 1 FROM meta_cache WHERE key=?').get(hiddenKey(id));
}
export function visibleContentJobSql(alias='j'):string {
  if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias))throw Error('Invalid job alias');
  return `NOT EXISTS(SELECT 1 FROM meta_cache workspace_reset WHERE workspace_reset.key='workspace-reset-hidden:'||${alias}.id)`;
}
export interface WorkspaceResetPlan {ids:string[];deleteIds:string[];hideIds:string[];discardDormantRequests:boolean;discardRequestIds:string[];fingerprint:string}
export interface WorkspaceResetResult {deleted:string[];hidden:string[];fingerprint:string}
const requests=(store:ContentStore,id:string)=>(store.db.prepare('SELECT json FROM meta_requests WHERE job_id=? ORDER BY id').all(id) as {json:string}[]).map(row=>hydratePromptJson<MetaRequest>(store.db,row.json));
function protectedJob(store:ContentStore,job:ContentJob):boolean {
  if(job.videoAssetId||job.sceneAssetId||job.submissions>0||job.checkpoint?.sendAttempted||job.checkpoint?.downloadedPath||job.checkpoint?.textPath)return true;
  if(requests(store,job.id).some(r=>['SUBMITTING','SUBMITTED','WAITING','COMPLETED'].includes(r.status)||r.checkpoint?.sendAttempted))return true;
  return !!store.db.prepare("SELECT 1 FROM packages WHERE job_id=? UNION ALL SELECT 1 FROM publication_receipts WHERE package_id=? LIMIT 1").get(job.id,job.id);
}
/** Pure snapshot. The stopped installer separately checks owners, files and controls. */
export function previewWorkspaceReset(store:ContentStore,ids:string[],options:{discardDormantRequests?:boolean}={}):WorkspaceResetPlan {
  if(!ids.length||new Set(ids).size!==ids.length||ids.some(id=>!id||id.length>100))throw Error('Choose exact unique reset jobs');
  const discardDormantRequests=options.discardDormantRequests===true;
  const deleteIds:string[]=[],hideIds:string[]=[],discardRequestIds:string[]=[],payload:unknown[]=[];
  for(const id of [...ids].sort()){
    const job=store.job(id);if(!job||isWorkspaceHidden(store,id))throw Error('Reset target changed');
    if(job.state==='DEFERRED'){
      const original=job.operationId?store.request(job.operationId):undefined;
      if(!original||original.jobId!==id||original.status!=='WAITING'||!job.checkpoint?.sendAttempted||!original.recovery?.exhausted||original.recovery.manual||original.recovery.nextCheckAt)throw Error('Original request must remain dormant and fenced');
      if(!discardDormantRequests){hideIds.push(id);payload.push([job,requests(store,id)]);continue;}
      if(original.recovery.scope!=='job'||job.videoAssetId||job.sceneAssetId||job.checkpoint.completed||job.checkpoint.downloadedPath||job.checkpoint.textPath||original.checkpoint?.completed||original.checkpoint?.downloadedPath||original.checkpoint?.textPath||store.db.prepare('SELECT 1 FROM packages WHERE job_id=? UNION ALL SELECT 1 FROM publication_receipts WHERE package_id=? LIMIT 1').get(id,id))throw Error('Discard cannot remove successful or account-owned work');
      const own=requests(store,id);if(own.some(r=>r.id!==original.id&&(['SUBMITTING','SUBMITTED','WAITING','COMPLETED'].includes(r.status)||r.checkpoint?.sendAttempted)))throw Error('Unexpected protected request');
      const siblings=(store.db.prepare('SELECT json FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? ORDER BY revision').all(job.batchId,job.channelId,job.product.shopId+':'+job.product.itemId) as {json:string}[]).map(r=>hydratePromptJson<ContentJob>(store.db,r.json));
      for(const sibling of siblings){if(sibling.id!==id&&(!['NEEDS_FIX','BLOCKED','CANCELLED','DRAFT'].includes(sibling.state)||protectedJob(store,sibling)))throw Error('Earlier revision has protected work');if(!deleteIds.includes(sibling.id)){deleteIds.push(sibling.id);payload.push([sibling,requests(store,sibling.id)]);}}
      discardRequestIds.push(original.id);continue;
    }
    if(!['NEEDS_FIX','BLOCKED'].includes(job.state)||protectedJob(store,job))throw Error('Reset cannot remove submitted or successful work');
    const siblings=(store.db.prepare('SELECT json FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? ORDER BY revision').all(job.batchId,job.channelId,job.product.shopId+':'+job.product.itemId) as {json:string}[]).map(r=>hydratePromptJson<ContentJob>(store.db,r.json));
    for(const sibling of siblings){
      if(!['NEEDS_FIX','BLOCKED','CANCELLED','DRAFT'].includes(sibling.state)||protectedJob(store,sibling))throw Error('Earlier revision has protected work');
      if(!deleteIds.includes(sibling.id)){deleteIds.push(sibling.id);payload.push([sibling,requests(store,sibling.id)]);}
    }
  }
  const relatedRuns=store.runs().filter(run=>run.jobIds.some(id=>deleteIds.includes(id)||hideIds.includes(id)));
  const relatedClaims=store.db.prepare('SELECT daily_set_id,product_id,channel_id,job_id FROM studio_claims').all();
  const queue=store.cached('production-queue-state')??null;
  return {ids:[...ids].sort(),deleteIds:deleteIds.sort(),hideIds:hideIds.sort(),discardDormantRequests,discardRequestIds:discardRequestIds.sort(),fingerprint:hash([discardDormantRequests,payload,relatedRuns,relatedClaims,queue])};
}
export function executeWorkspaceReset(store:ContentStore,plan:WorkspaceResetPlan,commandId:string):WorkspaceResetResult {
  if(!/^[A-Za-z0-9_-]{8,100}$/.test(commandId))throw Error('Invalid reset command');
  const commandKey='workspace-reset-command:'+commandId;
  const old=store.cached<WorkspaceResetResult>(commandKey);
  if(old){if(old.fingerprint!==plan.fingerprint)throw Error('Reset command conflict');return old;}
  return store.db.transaction(()=>{
    const fresh=previewWorkspaceReset(store,plan.ids,{discardDormantRequests:plan.discardDormantRequests});
    if(JSON.stringify(fresh)!==JSON.stringify(plan))throw Error('Reset targets changed; capture again');
    for(const id of plan.deleteIds){
      if(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_queue'").get()&&store.db.prepare('SELECT 1 FROM android_queue WHERE package_id=?').get(id))throw Error('Reset target has an upload queue item');
      const job=store.job(id)!;
      if(plan.discardDormantRequests&&store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_suppressions'").get()){
        const batch=store.batch(job.batchId);if(batch?.dailySetId)store.db.prepare('DELETE FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').run(batch.dailySetId,job.product.shopId+':'+job.product.itemId,job.channelId);
      }
      store.db.prepare('DELETE FROM plan_history WHERE job_id=?').run(id);
      store.db.prepare('DELETE FROM meta_requests WHERE job_id=?').run(id);
      store.db.prepare('DELETE FROM studio_claims WHERE job_id=?').run(id);
      if(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='library_tombstones'").get())store.db.prepare('DELETE FROM library_tombstones WHERE job_id=?').run(id);
      store.db.prepare('DELETE FROM jobs WHERE id=?').run(id);
      for(const row of store.db.prepare('SELECT key,json FROM meta_cache').all() as {key:string;json:string}[]){
        if(row.key.endsWith(':'+id)&&!row.key.startsWith('workspace-reset-')||plan.discardRequestIds.some(requestId=>row.key.endsWith(':'+requestId)))store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(row.key);
      }
      if(plan.discardDormantRequests)store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(hiddenKey(id));
    }
    for(const id of plan.hideIds)store.cache(hiddenKey(id),true);
    for(const run of store.runs()){
      const remaining=run.jobIds.filter(id=>!plan.deleteIds.includes(id));
      if(remaining.length===run.jobIds.length)continue;
      if(!remaining.length)store.db.prepare('DELETE FROM content_runs WHERE id=?').run(run.id);
      else store.putRun({...run,jobIds:remaining} as ContentRun);
    }
    const state=store.cached<{claims:Array<{jobId:string;turnId:string;productKey:string;counted:boolean}>;turns:Record<string,{id:string;products:string[]}>}>('production-queue-state');
    if(state){
      const removed=state.claims.filter(claim=>plan.deleteIds.includes(claim.jobId));state.claims=state.claims.filter(claim=>!plan.deleteIds.includes(claim.jobId));
      for(const turn of Object.values(state.turns))turn.products=turn.products.filter(product=>!removed.some(c=>c.turnId===turn.id&&c.productKey===product)||state.claims.some(c=>c.turnId===turn.id&&c.productKey===product&&c.counted));
      store.cache('production-queue-state',state);
    }
    const result={deleted:[...plan.deleteIds],hidden:[...plan.hideIds],fingerprint:plan.fingerprint};store.cache(commandKey,result);return result;
  }).immediate();
}
