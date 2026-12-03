import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {createApiServer} from '../src/api/server.js';
import {saveImage} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {AndroidQueue} from '../src/android/queue.js';
import {ContentService} from '../src/content/service.js';

test('job detail keeps its batch fingerprint without hydrating the full batch',async()=>{
 const {f,api,detail,headers}=await pausedFixture(),original=ContentService.prototype.getBatch;
 try{
  const before=(await api.inject({url:detail,headers})).json();
  ContentService.prototype.getBatch=()=>{throw Error('Full batch hydration on detail');};
  const after=await api.inject({url:detail,headers});assert.equal(after.statusCode,200,after.body);assert.deepEqual(after.json(),before);
 }finally{ContentService.prototype.getBatch=original;await api.close();f.close();}
});

async function pausedFixture(){
 const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
 for(const c of f.store.channels()){f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});setChannelControl(f.store,c.id,0,'ACTIVE');}
 const batch=startDaily(f.service,'production-settings-fixture',new Date().toISOString(),['1:1']);f.service.pause(batch.id);
 const token='production-settings-auth-fixture-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5173'],contentRoot:f.root,commands:{scan:()=>{throw Error('must not scan');},pause:()=>'',resume:()=>''}});await api.ready();
 return {f,api,batch,headers:{authorization:'Bearer '+token},detail:'/api/v1/content/production-workspace/detail/'+batch.jobs[0]!.id,control:'/api/v1/content/production-workspace/batches/'+batch.id+'/control'};
}

test('production recovery policy is authenticated, bounded, revision checked and idempotent without enabling controls',async()=>{
 const {f,api,headers}=await pausedFixture();try{
  const url='/api/v1/content/production-recovery-policy',controls=f.repos.settings.get('workspace:controls'),requests=f.store.requests();
  assert.equal((await api.inject({url})).statusCode,401);
  const first=(await api.inject({url,headers})).json();assert.deepEqual(first.policy.value,{maxRetries:1,failureLimit:3});
  const payload={revision:first.policy.revision,value:{maxRetries:2,failureLimit:4}},commandHeaders={...headers,'idempotency-key':'production-policy-fixture'};
  const saved=await api.inject({method:'PATCH',url,headers:commandHeaders,payload});assert.equal(saved.statusCode,200,saved.body);assert.equal(saved.json().policy.revision,first.policy.revision+1);
  assert.deepEqual((await api.inject({method:'PATCH',url,headers:commandHeaders,payload})).json(),saved.json());
  assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,'idempotency-key':'production-policy-stale'},payload})).statusCode,409);
  assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,'idempotency-key':'production-policy-invalid'},payload:{revision:saved.json().policy.revision,value:{maxRetries:6,failureLimit:4}}})).statusCode,400);
  assert.deepEqual(f.repos.settings.get('workspace:controls'),controls);assert.deepEqual(f.store.requests(),requests);
 }finally{await api.close();f.close();}
});

test('explicit production ON clears an automatic stop once; replaying that control does not erase later failures',async()=>{
 const {f,api,batch,headers}=await pausedFixture();try{
  const recovery=new ProductionRecovery(f.store,f.repos),p=recovery.policy();recovery.setPolicy(p.revision,{maxRetries:0,failureLimit:1},'stop-policy-fixture');
  const first=f.service.getJob(batch.jobs[0]!.id);first.state='NEEDS_FIX';first.error='confirmed fixture failure';f.store.putJob(first);recovery.admit(first);recovery.failed(first);assert.ok(recovery.status().stop);
  const before=(await api.inject({url:'/api/v1/runtime-controls',headers})).json();assert.equal(before.desired.production,false);assert.match(before.actual.production.reason,/ล้มเหลว/);
  const payload={stage:'production',enabled:true,revision:before.revision,actionId:'explicit-resume-fixture'};
  const resumed=await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload});assert.equal(resumed.statusCode,200,resumed.body);assert.equal(recovery.status().stop,null);assert.equal(recovery.status().consecutiveFailures,0);
  const updatedPolicy=recovery.policy();recovery.setPolicy(updatedPolicy.revision,{maxRetries:0,failureLimit:3},'post-resume-policy-fixture');
  const second=f.service.getJob(batch.jobs[1]!.id);second.state='NEEDS_FIX';second.error='next confirmed failure';f.store.putJob(second);recovery.admit(second);recovery.failed(second);assert.equal(recovery.status().consecutiveFailures,1);
  assert.equal((await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload})).statusCode,200);assert.equal(recovery.status().consecutiveFailures,1,'old command acknowledgement must not reset current streak');
  assert.deepEqual((await api.inject({url:'/api/v1/runtime-controls',headers})).json().desired.scan,before.desired.scan);
 }finally{await api.close();f.close();}
});
for(const fault of ['before-ack','after-ack','after-policy','before-applied'] as const)test('production resume intent completes after a restart at '+fault+' without replaying a newer stop',async()=>{
 const {f,api,batch,headers}=await pausedFixture();let activeApi=api;
 const originalAck=ProductionRecovery.prototype.acknowledgeResume,originalPolicy=AndroidQueue.prototype.setPolicy,originalSetting=f.repos.settings.set;let tripped=false;
 try{
  const recovery=new ProductionRecovery(f.store,f.repos);recovery.setPolicy(1,{maxRetries:0,failureLimit:1},'crash-policy-'+fault);const job=f.service.getJob(batch.jobs[0]!.id);job.state='NEEDS_FIX';job.error='confirmed failure before resume';f.store.putJob(job);recovery.admit(job);recovery.failed(job);
  const before=(await api.inject({url:'/api/v1/runtime-controls',headers})).json(),payload={stage:'production',enabled:true,revision:before.revision,actionId:'resume-crash-'+fault};
  if(fault==='before-ack'||fault==='after-ack')ProductionRecovery.prototype.acknowledgeResume=function(...args:Parameters<typeof originalAck>){if(!tripped){tripped=true;if(fault==='before-ack')throw Error('synthetic interruption before ACK');const result=originalAck.apply(this,args);throw Error('synthetic interruption after ACK');}return originalAck.apply(this,args);};
  if(fault==='after-policy')AndroidQueue.prototype.setPolicy=function(...args:Parameters<typeof originalPolicy>){const result=originalPolicy.apply(this,args);if(!tripped&&(args[1] as {productionEnabled?:boolean}).productionEnabled){tripped=true;throw Error('synthetic interruption after policy commit');}return result;};
  if(fault==='before-applied')f.repos.settings.set=function(...args:Parameters<typeof originalSetting>){const value=args[0];if(!tripped&&value.key==='workspace:controls'&&value.value.state==='applied'&&(value.value.desired as {production:boolean}).production){tripped=true;throw Error('synthetic interruption before runtime completion');}return originalSetting.apply(this,args);};
  const failed=await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload});assert.equal(failed.statusCode,409,failed.body);assert.equal(tripped,true);assert.equal(f.repos.settings.get('workspace:controls')!.value.state,'applying');assert.ok(f.repos.settings.get('controls-command:'+payload.actionId)?.value.productionResume);
  ProductionRecovery.prototype.acknowledgeResume=originalAck;AndroidQueue.prototype.setPolicy=originalPolicy;f.repos.settings.set=originalSetting;
  await api.close();activeApi=createApiServer({db:f.db,repos:f.repos,token:headers.authorization.slice(7),allowedOrigins:['http://127.0.0.1:5173'],contentRoot:f.root,commands:{scan:()=>{throw Error('no scan');},pause:()=>'',resume:()=>''}});await activeApi.ready();
  const current=(await activeApi.inject({url:'/api/v1/runtime-controls',headers})).json();assert.equal(current.desired.production,true);assert.equal(recovery.status().stop,null);assert.equal(recovery.status().consecutiveFailures,0);const receipt=f.store.cached('production-recovery:resume-command:'+payload.actionId);assert.ok(receipt);
  const next=f.service.getJob(batch.jobs[1]!.id);next.state='NEEDS_FIX';next.error='failure after completed resume';f.store.putJob(next);recovery.admit(next);recovery.failed(next);const stop=recovery.status().stop!;assert.ok(stop);
  assert.equal((await activeApi.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload})).statusCode,200);assert.equal(recovery.status().stop!.id,stop.id);assert.equal(recovery.status().consecutiveFailures,1);assert.equal((await activeApi.inject({url:'/api/v1/runtime-controls',headers})).json().desired.production,false);assert.deepEqual(f.store.cached('production-recovery:resume-command:'+payload.actionId),receipt);assert.equal(f.store.requests().length,0);
 }finally{ProductionRecovery.prototype.acknowledgeResume=originalAck;AndroidQueue.prototype.setPolicy=originalPolicy;f.repos.settings.set=originalSetting;await activeApi.close();f.close();}
});

test('startup finishes the recorded resume without clearing a new stop created after its content ACK',async()=>{
 const {f,api,batch,headers}=await pausedFixture();let activeApi=api;const original=ProductionRecovery.prototype.acknowledgeResume;
 try{
  const recovery=new ProductionRecovery(f.store,f.repos);recovery.setPolicy(1,{maxRetries:0,failureLimit:1},'pending-resume-policy');const first=f.service.getJob(batch.jobs[0]!.id);first.state='NEEDS_FIX';first.error='first confirmed failure';f.store.putJob(first);recovery.admit(first);recovery.failed(first);
  const revision=(await api.inject({url:'/api/v1/runtime-controls',headers})).json().revision,payload={stage:'production',enabled:true,revision,actionId:'resume-ack-pending-new-stop'};
  ProductionRecovery.prototype.acknowledgeResume=function(...args:Parameters<typeof original>){original.apply(this,args);throw Error('synthetic crash after durable ACK');};assert.equal((await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload})).statusCode,409);ProductionRecovery.prototype.acknowledgeResume=original;
  const receipt=f.store.cached('production-recovery:resume-command:'+payload.actionId),next=f.service.getJob(batch.jobs[1]!.id);next.state='NEEDS_FIX';next.error='new failure after ACK';f.store.putJob(next);recovery.admit(next);recovery.failed(next);const stop=recovery.status().stop!;assert.ok(stop);assert.equal(f.repos.settings.get('workspace:controls')!.value.state,'applying');
  await api.close();activeApi=createApiServer({db:f.db,repos:f.repos,token:headers.authorization.slice(7),allowedOrigins:['http://127.0.0.1:5173'],contentRoot:f.root,commands:{scan:()=>{throw Error('no scan');},pause:()=>'',resume:()=>''}});await activeApi.ready();assert.equal((await activeApi.inject({url:'/api/v1/runtime-controls',headers})).json().desired.production,false);assert.equal(recovery.status().stop!.id,stop.id);assert.equal(recovery.status().consecutiveFailures,1);assert.deepEqual(f.store.cached('production-recovery:resume-command:'+payload.actionId),receipt);assert.equal((await activeApi.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload})).statusCode,200);assert.equal(recovery.status().stop!.id,stop.id);assert.equal(f.store.requests().length,0);
 }finally{ProductionRecovery.prototype.acknowledgeResume=original;await activeApi.close();f.close();}
});

test('Manage exposes paused batch context and guarded resume is authenticated, revision checked and idempotent without changing jobs or controls',async()=>{
 const {f,api,batch,headers,detail,control}=await pausedFixture();try{
 const read=(await api.inject({url:detail,headers})).json();assert.equal(read.batchControl.state,'PAUSED');assert.equal(read.batchControl.runState,'PAUSED');assert.equal(read.batchControl.canResume,true);
 const jobs=f.store.db.prepare('SELECT id,json FROM jobs ORDER BY id').all(),controls=f.repos.settings.get('workspace:controls'),policy=f.store.db.prepare('SELECT * FROM android_policy').all();
 const payload={action:'resume',expectedFingerprint:read.batchControl.fingerprint},commandHeaders={...headers,'idempotency-key':'resume-specific-fixture'};
 assert.equal((await api.inject({method:'POST',url:control,payload})).statusCode,401);
 assert.equal((await api.inject({method:'POST',url:control,headers:{...headers,'idempotency-key':'stale-specific-fixture'},payload:{...payload,expectedFingerprint:'0'.repeat(64)}})).statusCode,409);
 const resumed=await api.inject({method:'POST',url:control,headers:commandHeaders,payload});assert.equal(resumed.statusCode,200,resumed.body);assert.equal(resumed.json().state,'RUNNING');assert.deepEqual((await api.inject({method:'POST',url:control,headers:commandHeaders,payload})).json(),resumed.json());
 assert.equal((await api.inject({method:'POST',url:control,headers:commandHeaders,payload:{action:'pause',expectedFingerprint:resumed.json().fingerprint}})).statusCode,409);
 assert.deepEqual(f.store.db.prepare('SELECT id,json FROM jobs ORDER BY id').all(),jobs);assert.deepEqual(f.repos.settings.get('workspace:controls'),controls);assert.deepEqual(f.store.db.prepare('SELECT * FROM android_policy').all(),policy);assert.equal(f.store.requests().length,0);
 const paused=await api.inject({method:'POST',url:control,headers:{...headers,'idempotency-key':'pause-specific-fixture'},payload:{action:'pause',expectedFingerprint:resumed.json().fingerprint}});assert.equal(paused.statusCode,200,paused.body);assert.equal(paused.json().state,'PAUSED');assert.equal(f.store.batch(batch.id)!.state,'PAUSED');
 }finally{await api.close();f.close();}
});
test('unknown original Meta request remains held and cannot be resumed by a batch control',async()=>{
 const {f,api,batch,headers,detail,control}=await pausedFixture();try{
 const job=f.service.getJob(batch.jobs[0]!.id);job.state='DEFERRED';job.operationId='unknown-original-fixture';job.checkpoint={sendAttempted:true,identityBound:false};f.service.saveJob(job);
 const at=new Date().toISOString();f.store.putRequest({id:job.operationId,jobId:job.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:'a'.repeat(64),checkpoint:job.checkpoint,createdAt:at,updatedAt:at});
 const read=(await api.inject({url:detail,headers})).json();assert.equal(read.batchControl.canResume,false);assert.match(read.batchControl.resumeReason,/คำขอเดิม/);const jobs=f.store.db.prepare('SELECT id,json FROM jobs ORDER BY id').all(),requests=f.store.requests();
 const rejected=await api.inject({method:'POST',url:control,headers:{...headers,'idempotency-key':'must-preserve-unknown'},payload:{action:'resume',expectedFingerprint:read.batchControl.fingerprint}});assert.equal(rejected.statusCode,409);assert.deepEqual(f.store.db.prepare('SELECT id,json FROM jobs ORDER BY id').all(),jobs);assert.deepEqual(f.store.requests(),requests);assert.equal(f.store.batch(batch.id)!.state,'PAUSED');
 }finally{await api.close();f.close();}
});


test('production detail projects adaptive identity and actual read counts without changing stored request',async()=>{
 const {f,api,headers,batch,detail}=await pausedFixture();try{
  const job=f.service.getJob(batch.jobs[0]!.id),at=new Date().toISOString();job.operationId='adaptive-detail';job.state='DEFERRED';job.stage='ugc';f.store.putJob(job);
  f.store.putRequest({id:job.operationId,jobId:job.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:'fixture',checkpoint:null,createdAt:at,updatedAt:at,receivePolicy:{version:'adaptive-v1',deadlineSeconds:600},recovery:{scope:'job',checks:17,nextCheckAt:at,exhausted:false,reason:'fixture',windowDeadline:at}});
  const before=f.store.request(job.operationId),response=await api.inject({url:detail,headers});assert.equal(response.statusCode,200,response.body);
  const body=response.json();assert.equal(body.production.resultWait.policy,'adaptive-v1');assert.equal(body.production.resultWait.checks,17);assert.deepEqual(body.requests[0].receivePolicy,{version:'adaptive-v1',deadlineSeconds:600});assert.deepEqual(f.store.request(job.operationId),before);
 }finally{await api.close();f.close();}
});
