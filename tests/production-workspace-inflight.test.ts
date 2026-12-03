import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {startDaily} from '../src/content/daily.js';
import {ProductionQueue} from '../src/content/production-queue.js';
import type {ContentJob,MetaRequest} from '../src/content/contracts.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha256} from '../src/content/copy-review.js';
import {productionCandidates,productionWorkspace} from '../src/content/production-workspace.js';

type F=ReturnType<typeof setup>;
const url=(id:string)=>'https://www.meta.ai/prompt/'+id;
/** Put a claimed job into the state a bound, still-waiting Meta request leaves in the database. */
function awaiting(f:F,jobId:string,exhausted=false){const job=f.store.job(jobId)!;job.state='DEFERRED';job.submissions=1;job.operationId='req-'+jobId;job.checkpoint={sendAttempted:true,identityBound:true,conversationUrl:url(jobId)};f.store.putJob(job);
 const r:MetaRequest={id:job.operationId,jobId,stage:job.stage,attempt:1,status:'WAITING',promptHash:'h',checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt,recovery:{checks:exhausted?3:1,nextCheckAt:exhausted?null:new Date(Date.now()+180000).toISOString(),exhausted,reason:'waiting',scope:'job'}};f.store.putRequest(r);}
function finish(f:F,jobId:string){const job=f.store.job(jobId)!;job.state='APPROVED';f.store.putJob(job);f.queue.settle(jobId);}
const setN=(f:F,n:number,key:string)=>{const s=f.queue.settings();f.queue.setSettings(s.revision,{...s.value,concurrency:n},key);};


test('the workspace payload reports Meta in-flight counts and the per-clip state, and no capability proof',()=>{
 const f=setup();
 try{
  setN(f,3,'pwi-n3');const jobs=f.store.jobs(f.batch.id),a=f.queue.claim(jobs)!;awaiting(f,a.jobId);const c=f.queue.claim(jobs)!;awaiting(f,c.jobId,true);
  const b=f.queue.claim(jobs)!;
  const queue=productionWorkspace(f.service,{limit:50}).queue as unknown as {capability?:unknown;inFlight?:Record<string,number>;devices:Array<{activeJobs:Array<{id:string;meta?:string|null}>}>};
  assert.equal('capability' in queue,false,'no capability proof is exposed any more');
  assert.deepEqual(queue.inFlight,{sending:1,awaiting:1,stalled:1,inFlight:2,limit:3});
  const meta=new Map(queue.devices.flatMap(d=>d.activeJobs).map(j=>[j.id,j.meta]));
  assert.equal(meta.get(a.jobId),'awaiting');assert.equal(meta.get(b.jobId),'sending');assert.equal(meta.get(c.jobId),'stalled');
 }finally{f.close();}
});
test('the in-flight summary has a zero shape with no claims',()=>{
 const f=setup();
 try{const queue=productionWorkspace(f.service,{limit:50}).queue as unknown as {inFlight?:unknown};assert.deepEqual(queue.inFlight,{sending:0,awaiting:0,stalled:0,inFlight:0,limit:1});}finally{f.close();}
});

function setup(){const f=contentFixture(),q=new AndroidQueue(f.store);const p=join(f.root,'presenter.bin');writeFileSync(p,'fixture');f.store.putAsset({id:'pq-presenter',role:'presenter',path:p,mime:'image/png',bytes:7,sha256:sha256('fixture'),jobId:null});for(const [i,c]of f.store.channels().entries()){const serial=i===1?'PHONE2':'PHONE1';if(!q.devices().some(d=>d.value.serial===serial))q.putDevice(0,{serial,name:serial,systemPort:8250+i,paused:false});const next={...c,revision:c.revision+1,presenterAssetId:'pq-presenter',deviceId:serial,publishingAccountId:'account'+i};f.store.putChannel(next);q.putBinding(0,{channelId:c.id,channelRevision:next.revision,serial,accountId:next.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');}const batch=startDaily(f.service,'pq-fixture');return {...f,queue:new ProductionQueue(f.store),batch};}


test('exhausted claimed job is waiting for handling rather than active and exposes its blocked reason',()=>{
 const f=setup();try{const claim=f.queue.claim(f.store.jobs(f.batch.id))!;awaiting(f,claim.jobId,true);const job=f.store.job(claim.jobId)!;job.error='No response';f.store.putJob(job);
 const r=f.store.request(job.operationId!)!;f.store.cache('production-deadline-blocked:'+job.id,{requestId:r.id,requestUpdatedAt:r.updatedAt,reason:'Original references missing'});
 const result=productionWorkspace(f.service,{limit:50,channel:job.channelId,search:job.product.title}),row=result.rows.find(r=>r.id===job.id)!;
 assert.equal(row.publicStatus,'ATTENTION');assert.equal(row.queuePhase,'waiting');assert.equal(row.resultWait?.exhausted,true);assert.equal(row.resultWait?.blockedReason,'Original references missing');
 }finally{f.close();}
});

test('original-read recovery has matching queue-card and row status until its bounded terminal outcome',()=>{
 const f=setup();try{const claim=f.queue.claim(f.store.jobs(f.batch.id))!;awaiting(f,claim.jobId,true);const job=f.store.job(claim.jobId)!;job.error='Unreadable original history';f.store.putJob(job);const r=f.store.request(job.operationId!)!;
 for(const state of ['scheduled','checking','exhausted'] as const){r.recovery={...r.recovery!,originalRead:{attempts:2,maxAttempts:3,startedAt:new Date().toISOString(),deadline:new Date(Date.now()+900000).toISOString(),state},nextCheckAt:state==='scheduled'?new Date(Date.now()+30000).toISOString():null};f.store.putRequest(r);
 const result=productionWorkspace(f.service,{limit:50,channel:job.channelId,search:job.product.title}),row=result.rows.find(x=>x.id===job.id)!,card=result.queue.devices.flatMap(d=>d.activeJobs).find(x=>x.id===job.id)!;
 assert.equal(row.publicStatus,state==='exhausted'?'ATTENTION':'WAITING_META');assert.equal(card.meta,state==='exhausted'?'stalled':'awaiting');assert.equal(row.resultWait!.originalRead!.state,state);
 }
 }finally{f.close();}
});
