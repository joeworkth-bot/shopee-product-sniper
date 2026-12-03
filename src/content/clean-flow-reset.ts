import {hydratePromptJson, type ContentStore} from './database.js';
import type {ContentJob,ContentRun} from './contracts.js';

interface RecoveryState {
  nextSequence:number;processedSequence:number;resumeAfterSequence:number;ignoredOutcomes:number[];
  consecutiveFailures:number;failedJobIds:string[];stop:unknown|null;
}
interface RecoveryChain {id:string;sequence:number;jobIds:string[];activeJobId:string}
interface QueueState {lastDeviceId:string|null;turns:Record<string,{id:string;products:string[]}>;claims:Array<{jobId:string;counted:boolean;releasedAt?:string}>}
interface DrainState {entries:Array<{jobId:string}>}
export interface CleanFlowResetResult {jobs:string[];requests:string[];chains:string[]}

const table=(store:ContentStore,name:string)=>!!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const one=(store:ContentStore,sql:string,...params:unknown[])=>!!store.db.prepare(sql).get(...params);
const evidence=(store:ContentStore,job:ContentJob):boolean=>{
  if(job.videoAssetId||job.sceneAssetId||job.checkpoint?.completed||job.checkpoint?.completedInvalid||job.checkpoint?.downloadedPath||job.checkpoint?.textPath)return true;
  if(one(store,"SELECT 1 FROM assets WHERE json_extract(json,'$.jobId')=? AND json_extract(json,'$.role') IN ('video','scene') LIMIT 1",job.id))return true;
  if(one(store,'SELECT 1 FROM packages WHERE job_id=? LIMIT 1',job.id))return true;
  if(one(store,"SELECT 1 FROM publication_receipts WHERE package_id=? OR package_id IN (SELECT id FROM packages WHERE job_id=?) LIMIT 1",job.id,job.id))return true;
  return table(store,'android_queue')&&one(store,'SELECT 1 FROM android_queue WHERE package_id=? OR package_id IN (SELECT id FROM packages WHERE job_id=?) LIMIT 1',job.id,job.id);
};

/**
 * One-time stopped-runtime cutover. It deliberately creates no command receipt:
 * the selected pre-cutover attempts disappear from the operational model and the
 * same jobs return to the ordinary production queue as fresh UGC work.
 */
export function cleanRestartProductionFlow(store:ContentStore,ids:string[],at=new Date().toISOString()):CleanFlowResetResult {
  if(!Number.isFinite(Date.parse(at))||!ids.length||ids.length>20||new Set(ids).size!==ids.length||ids.some(id=>!/^[A-Za-z0-9_-]{1,100}$/.test(id)))throw Error('Choose exact unique clean-reset jobs');
  return store.db.transaction(()=>{
    const jobs=ids.map(id=>store.job(id));
    if(jobs.some((job):job is undefined=>!job))throw Error('Clean-reset target changed');
    const requests:string[]=[],chains=new Map<string,RecoveryChain>();
    for(const job of jobs as ContentJob[]){
      if(job.state!=='DEFERRED'||job.stage!=='ugc'||!job.studio||!job.operationId||!job.checkpoint?.sendAttempted||job.submissions<1)throw Error('Clean reset requires an unresolved sent UGC job');
      if(evidence(store,job))throw Error('Clean reset refuses result or publication evidence');
      const own=store.db.prepare('SELECT json FROM meta_requests WHERE job_id=? ORDER BY rowid').all(job.id) as {json:string}[];
      if(!own.length)throw Error('Clean-reset request missing');
      for(const row of own){const request=hydratePromptJson<{id:string;status:string;resolution?:unknown;checkpoint?:Record<string,unknown>|null}>(store.db,row.json);if(request.resolution||request.checkpoint?.completed||request.checkpoint?.completedInvalid||request.checkpoint?.downloadedPath||request.checkpoint?.textPath||!['RESERVED','SUBMITTING','SUBMITTED','WAITING','BLOCKED','FAILED','INVALID'].includes(request.status))throw Error('Clean reset refuses recorded result');requests.push(request.id);}
      const chainId=store.cached<string>('production-recovery:job:'+job.id);
      if(chainId){const chain=store.cached<RecoveryChain>('production-recovery:chain:'+chainId);if(!chain||chain.activeJobId!==job.id||chain.jobIds.some(id=>!ids.includes(id)))throw Error('Clean-reset recovery chain changed');chains.set(chainId,chain);}
    }
    const queue=store.cached<QueueState>('production-queue-state');
    if(queue){for(const claim of queue.claims.filter(claim=>ids.includes(claim.jobId)))if(claim.counted||claim.releasedAt)throw Error('Clean reset refuses settled queue history');queue.claims=queue.claims.filter(claim=>!ids.includes(claim.jobId));}
    const state=store.cached<RecoveryState>('production-recovery:state');
    if(state){
      const suffix=[...chains.values()].map(c=>c.sequence).filter(n=>n>state.processedSequence).sort((a,b)=>a-b);
      const expected=Array.from({length:suffix.length},(_,i)=>state.nextSequence-suffix.length+i);
      if(JSON.stringify(suffix)!==JSON.stringify(expected))throw Error('Clean-reset recovery sequence is not a removable suffix');
      state.nextSequence-=suffix.length;state.consecutiveFailures=0;state.failedJobIds=[];state.stop=null;
    }
    const drain=store.cached<DrainState>('production-drain:current');
    if(drain)drain.entries=drain.entries.filter(entry=>!ids.includes(entry.jobId));
    for(const job of jobs as ContentJob[]){
      const run=job.runId?store.run(job.runId):undefined;if(!run||run.kind!=='produce'||!run.jobIds.includes(job.id))throw Error('Clean-reset production run missing');
      const studio={...job.studio!,caption:{...job.studio!.caption,text:'',characters:0,status:'pending' as const,repairAttempted:false,error:null}};
      delete studio.videoReceivedAt;delete studio.videoRequestId;delete studio.videoConversationUrl;delete studio.conflict;
      const clean:ContentJob={...job,studio,state:'PREPARING',stage:'ugc',conversationUrl:null,sceneAssetId:null,videoAssetId:null,error:null,technical:null,review:null,submissions:0,checkpoint:null,updatedAt:at};
      delete clean.operationId;delete clean.corrections;
      store.putJob(clean);store.putRun({...run,state:'RUNNING'} as ContentRun);
      const batch=store.batch(job.batchId)!;batch.state='RUNNING';store.putBatch(batch);
      store.db.prepare('DELETE FROM plan_history WHERE job_id=?').run(job.id);
      store.db.prepare('DELETE FROM meta_requests WHERE job_id=?').run(job.id);
      store.db.prepare('DELETE FROM studio_claims WHERE job_id=?').run(job.id);
    }
    for(const chain of chains.values())store.db.prepare('DELETE FROM meta_cache WHERE key IN (?,?)').run('production-recovery:chain:'+chain.id,'production-recovery:job:'+chain.activeJobId);
    for(const id of [...ids,...requests])store.db.prepare("DELETE FROM meta_cache WHERE key<> 'production-recovery:state' AND key<> 'production-queue-state' AND key LIKE ?").run('%:'+id);
    if(table(store,'analytics_events')){
      // Analytics events are normally immutable. This explicit pre-cutover reset is
      // the sole exception: erase only events owned by these exact old cycles/jobs.
      store.db.exec('DROP TRIGGER IF EXISTS analytics_event_no_delete');
      const marks=ids.map(()=>'?').join(','),removed=store.db.prepare(`DELETE FROM analytics_events WHERE entity_id IN (${marks}) OR cycle_id IN (${marks})`).run(...ids,...ids).changes;
      store.db.exec("CREATE TRIGGER analytics_event_no_delete BEFORE DELETE ON analytics_events BEGIN SELECT RAISE(ABORT,'Analytics events are immutable'); END;");
      if(removed&&table(store,'analytics_source_revisions'))store.db.prepare("UPDATE analytics_source_revisions SET revision=revision+1 WHERE family='cycles'").run();
    }
    if(queue)store.db.prepare("INSERT INTO meta_cache VALUES('production-queue-state',?) ON CONFLICT(key) DO UPDATE SET json=excluded.json").run(JSON.stringify(queue));
    if(state)store.db.prepare("INSERT INTO meta_cache VALUES('production-recovery:state',?) ON CONFLICT(key) DO UPDATE SET json=excluded.json").run(JSON.stringify(state));
    if(drain?.entries.length)store.db.prepare("INSERT INTO meta_cache VALUES('production-drain:current',?) ON CONFLICT(key) DO UPDATE SET json=excluded.json").run(JSON.stringify(drain));else store.db.prepare("DELETE FROM meta_cache WHERE key='production-drain:current'").run();
    return {jobs:[...ids],requests,chains:[...chains.keys()]};
  }).immediate();
}
