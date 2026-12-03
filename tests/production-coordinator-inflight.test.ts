import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {AndroidQueue} from '../src/android/queue.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {ProductionQueue,type ProductionClaim} from '../src/content/production-queue.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {createMetaBrokerRunner,type MetaBrokerTransport} from '../src/content/meta-broker.js';
import type {MetaCommand} from '../src/content/meta-runner.js';
import {sha256} from '../src/content/copy-review.js';
import {markAccountLimit} from '../src/content/account-limit.js';
import {commitExhaustedUnknownRetry,productionAdmissionReason} from '../src/content/recovery.js';
import {defaultShopeePromptStudio,serializeShopeePromptStudio} from '../src/content/shopee-prompt-studio.js';

type Fx=Awaited<ReturnType<typeof fixture>>;
/** No capability proof and a broker without a capability option: the owner-chosen setting N is the only cap. */
async function fixture(n:number,managed=true){
 const f=contentFixture(),android=new AndroidQueue(f.store),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
 for(const [i,c] of f.store.channels().entries()){
  const serial=i===1?'PHONE2':'PHONE1';
  if(managed&&!android.devices().some(d=>d.value.serial===serial))android.putDevice(0,{serial,name:serial,systemPort:8270+i,paused:false});
  const next={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:managed?serial:null,publishingAccountId:managed?'fixture-account-'+i:null};
  f.store.putChannel(next);
  if(managed)android.putBinding(0,{channelId:c.id,channelRevision:next.revision,serial,accountId:next.publishingAccountId!,order:i+1,enabled:true,paused:false});
  setChannelControl(f.store,c.id,0,'ACTIVE');
 }
 if(managed){const policy=android.policy();android.setPolicy(policy.revision,{...policy.value,enabled:true,productionEnabled:true,publishingEnabled:false});}
 const batch=startDaily(f.service,'inflight-fixture',new Date().toISOString(),['1:1','1:2','1:3']);
 for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}
 f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});
 mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture only');
 const queue=new ProductionQueue(f.store),s=queue.settings();
 if(n!==1)queue.setSettings(s.revision,{...s.value,concurrency:n},'cfi-n'+n);
 return {...f,batch,queue};
}
const cp=(c:MetaCommand,known=true)=>({jobId:c.jobId,requestId:c.requestId,stage:c.stage,prompt:c.prompt,references:c.references,sendAttempted:true,identityBound:known,conversationUrl:known?'https://www.meta.ai/prompt/'+c.requestId:null});
function boundTransport(calls:MetaCommand[],known=true):MetaBrokerTransport{
 return {async run(c,emit){
  calls.push(c);const checkpoint=cp(c,known);
  if(c.operation==='generate'){
   await emit({type:'submitting',checkpoint:{...checkpoint,identityBound:false,conversationUrl:null}});
   await emit({type:'submitted',checkpoint:{...checkpoint,identityBound:false}});
   await emit({type:'checkpoint',checkpoint});
  }
  return {type:'waiting',checkpoint};
 },async close(){}};
}
const gen=(calls:MetaCommand[])=>calls.filter(c=>c.operation==='generate');
const setRecovery=(f:Fx,jobId:string,patch:Record<string,unknown>)=>{const r=f.store.requests().find(x=>x.jobId===jobId)!;r.recovery={...r.recovery!,...patch} as NonNullable<typeof r.recovery>;f.store.putRequest(r);};
const makeDue=(f:Fx,jobId:string,at='2000-01-01T00:00:00.000Z')=>setRecovery(f,jobId,{nextCheckAt:at});
const exhaust=(f:Fx,jobId:string)=>setRecovery(f,jobId,{checks:3,exhausted:true,nextCheckAt:null});
const noSignal=()=>new AbortController().signal;

test('the broker itself no longer caps pending requests: a second bound request may be sent while the first waits',async()=>{
 const calls:MetaCommand[]=[],broker=createMetaBrokerRunner({transport:boundTransport(calls)});
 const mk=(id:string):MetaCommand=>({operation:'generate',jobId:'job-'+id,requestId:id,stage:'ugc',prompt:'prompt '+id,references:[{id:'image',role:'product',sha256:'hash',path:'/fixture/image',mime:'image/png',bytes:4,jobId:null}],checkpoint:null,conversationUrl:null,credentials:'/fixture/private',output:'/fixture/out/'+id,headed:false,waitSeconds:30,pythonPath:'fixture'});
 await broker(mk('a'),()=>{},noSignal());await broker(mk('b'),()=>{},noSignal());
 assert.equal(gen(calls).length,2);await broker.close();
});

test('N=2: while the first clip waits the next clip is sent, and a third waits for room',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();await coordinator.tick();
  assert.equal(gen(calls).length,2);assert.notEqual(calls[0]!.jobId,calls[1]!.jobId);
  await coordinator.tick();await coordinator.tick();
  assert.equal(gen(calls).length,2,'two in flight is the cap');
  assert.equal(calls.filter(c=>c.operation==='resume').length,0,'nothing is due yet');
 }finally{await coordinator.stop();f.close();}
});

test('N=3 admits three distinct bound requests and never a fourth while all three wait',async()=>{
 const f=await fixture(3),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  for(let i=0;i<6;i++)await coordinator.tick();
  assert.equal(gen(calls).length,3);
  assert.equal(new Set(gen(calls).map(c=>c.jobId)).size,3);
  assert.equal(f.queue.inFlightSummary().inFlight,3);
  for(const c of gen(calls))assert.equal(f.store.request(c.requestId)?.checkpoint?.identityBound,true);
 }finally{await coordinator.stop();f.close();}
});

test('N=1 keeps one clip in flight while it waits within its checks',async()=>{
 const f=await fixture(1),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{await coordinator.tick();await coordinator.tick();await coordinator.tick();assert.equal(gen(calls).length,1);}
 finally{await coordinator.stop();f.close();}
});

test('a bound clip whose checks are exhausted stops counting even at N=1 and the next clip is sent',async()=>{
 const f=await fixture(1),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();assert.equal(gen(calls).length,1);
  exhaust(f,calls[0]!.jobId);await coordinator.tick();
  assert.equal(gen(calls).length,2);assert.notEqual(calls[1]!.jobId,calls[0]!.jobId);
  assert.equal(f.service.getJob(calls[0]!.jobId).submissions,1,'the stalled original is not touched or resent');
 }finally{await coordinator.stop();f.close();}
});

test('submit and check alternate: with room, a due check and a ready clip, neither side starves',async()=>{
 const f=await fixture(3),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();const first=calls[0]!.jobId;
  for(let i=0;i<4;i++){makeDue(f,first);await coordinator.tick();}
  const ops=calls.map(c=>c.operation);
  assert.equal(ops[0],'generate');
  assert.ok(ops.slice(1).filter(o=>o==='resume').length>=2,'the due request keeps being checked: '+ops.join());
  assert.ok(ops.slice(1).filter(o=>o==='generate').length>=2,'new clips are still admitted while a check is always due: '+ops.join());
  for(let i=1;i<ops.length-1;i++)assert.ok(!(ops[i]===ops[i+1]&&ops[i]==='resume'),'never two checks in a row while a clip is ready: '+ops.join());
 }finally{await coordinator.stop();f.close();}
});

test('due checks are served oldest first, so the later requests are not starved',async()=>{
 const f=await fixture(3),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();await coordinator.tick();await coordinator.tick();
  const [a,b,c]=gen(calls).map(x=>x.jobId);assert.ok(a&&b&&c);
  makeDue(f,a,'2000-01-01T00:00:03.000Z');makeDue(f,b,'2000-01-01T00:00:01.000Z');makeDue(f,c,'2000-01-01T00:00:02.000Z');
  for(let i=0;i<3;i++)await coordinator.tick();
  assert.deepEqual(calls.slice(3).map(x=>x.jobId),[b,c,a]);
 }finally{await coordinator.stop();f.close();}
});

test('a sent clip that is not bound to a conversation still blocks every later send at any N',async()=>{
 const f=await fixture(3),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls,false)}));
 try{await coordinator.tick();await coordinator.tick();await coordinator.tick();assert.equal(gen(calls).length,1);}
 finally{await coordinator.stop();f.close();}
});

test('an unidentified UGC request retries once after its result budget, then fails and unrelated production continues',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[],runnerFactory=()=>createMetaBrokerRunner({transport:boundTransport(calls,false)}),coordinator=new ContentCoordinator(f.service,runnerFactory(),{runnerFactory});
 try{
  await coordinator.tick();const original=calls[0]!,job=f.service.getJob(original.jobId),request=f.store.request(job.operationId!)!;
  request.recovery={...request.recovery!,checks:3,maxChecks:3,exhausted:true,scope:'job',manual:false,windowStartedAt:'1999-12-31T23:48:00.000Z',windowDeadline:'2000-01-01T00:00:00.000Z',windowSeconds:180,nextCheckAt:null};
  f.store.putRequest(request);const beforeSubmissions=job.submissions;
  for(let i=0;i<5&&gen(calls).length<2;i++)await coordinator.tick();
  const chain=new ProductionRecovery(f.store,f.repos).chain(job.id)!;
  assert.equal(f.store.request(request.id)!.status,'FAILED');assert.equal(f.store.request(request.id)!.resolution?.providerOutcome,'unknown');
  assert.equal(chain.retriesUsed,1);assert.equal(gen(calls).length,2,'the configured single retry must be sent first');assert.equal(f.service.getJob(calls[1]!.jobId).product.itemId,job.product.itemId);assert.notEqual(calls[1]!.jobId,job.id);
  assert.equal(f.service.getJob(job.id).submissions,beforeSubmissions,'the original attempt is never resent');
  const retry=f.service.getJob(calls[1]!.jobId),retryRequest=f.store.request(retry.operationId!)!;retryRequest.recovery={...retryRequest.recovery!,checks:3,maxChecks:3,exhausted:true,scope:'job',manual:false,windowStartedAt:'1999-12-31T23:48:00.000Z',windowDeadline:'2000-01-01T00:00:00.000Z',windowSeconds:180,nextCheckAt:null};f.store.putRequest(retryRequest);
  for(let i=0;i<6&&gen(calls).length<3;i++)await coordinator.tick();
  assert.equal(new ProductionRecovery(f.store,f.repos).chain(job.id)!.state,'failed');assert.notEqual(f.service.getJob(calls[2]!.jobId).product.itemId,job.product.itemId,'only after the retry fails may the next product run');
  assert.equal(f.queue.activeClaims().some(c=>c.jobId===job.id||c.jobId===retry.id),false);
 }finally{await coordinator.stop();f.close();}
});

test('automatic unknown retry respects Production OFF, account quarantine and account limit',async()=>{
 for(const guard of ['production-off','quarantine','account-limit'] as const){
  const f=await fixture(2),calls:MetaCommand[]=[],runnerFactory=()=>createMetaBrokerRunner({transport:boundTransport(calls,false)}),coordinator=new ContentCoordinator(f.service,runnerFactory(),{runnerFactory});
  try{
   await coordinator.tick();const job=f.service.getJob(calls[0]!.jobId),request=f.store.request(job.operationId!)!;
   request.recovery={...request.recovery!,checks:3,maxChecks:3,exhausted:true,scope:'job',manual:false,windowStartedAt:'1999-12-31T23:48:00.000Z',windowDeadline:'2000-01-01T00:00:00.000Z',windowSeconds:180,nextCheckAt:null};f.store.putRequest(request);
   if(guard==='production-off')f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:true,production:false,upload:false}}});
   else if(guard==='quarantine')writeFileSync(join(f.root,'private','meta-account-quarantine.json'),'{invalid fixture');
   else markAccountLimit(f.store,'detected',request.id,null);
   await coordinator.tick();
   assert.equal(f.store.cached('production-unknown-retry:'+request.id),undefined,guard+' must keep the unresolved request untouched');
   assert.equal(gen(calls).length,1,guard+' must not admit another product');
  }finally{await coordinator.stop();f.close();}
 }
});

test('an already reserved unknown retry remains reserved behind every production fence',async()=>{
 for(const guard of ['production-off','quarantine','account-limit'] as const){
  const f=await fixture(2),calls:MetaCommand[]=[],runnerFactory=()=>createMetaBrokerRunner({transport:boundTransport(calls,false)}),coordinator=new ContentCoordinator(f.service,runnerFactory(),{runnerFactory});
  try{
   await coordinator.tick();const job=f.service.getJob(calls[0]!.jobId),request=f.store.request(job.operationId!)!;
   request.recovery={...request.recovery!,checks:3,maxChecks:3,exhausted:true,scope:'job',manual:false,windowStartedAt:'1999-12-31T23:48:00.000Z',windowDeadline:'2000-01-01T00:00:00.000Z',windowSeconds:180,nextCheckAt:null};f.store.putRequest(request);
   const recovery=new ProductionRecovery(f.store,f.repos);recovery.admit(job);assert.equal(commitExhaustedUnknownRetry(f.service,request),true);recovery.trackDeadlineOutcome(job.id);assert.ok(recovery.reserveRetry(f.service.getJob(job.id),'video'));
   const before=structuredClone(recovery.chain(job.id));
   if(guard==='production-off')f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:true,production:false,upload:false}}});
   else if(guard==='quarantine')writeFileSync(join(f.root,'private','meta-account-quarantine.json'),'{invalid fixture');
   else markAccountLimit(f.store,'detected',request.id,null);
   await coordinator.tick();const after=recovery.chain(job.id)!;
   assert.equal(after.state,'retry_reserved');assert.equal(after.activeJobId,before!.activeJobId);assert.equal(after.retriesUsed,1);assert.equal(after.jobIds.length,1);assert.equal(gen(calls).length,1,guard+' must not create or send a child retry');
  }finally{await coordinator.stop();f.close();}
 }
});

test('a session challenge pauses every batch that still has a waiting request, even one whose run is only complete-with-issues',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[];
 const transport:MetaBrokerTransport={async run(c,emit){
  calls.push(c);const checkpoint=cp(c);
  if(c.operation==='generate'){
   await emit({type:'submitting',checkpoint:{...checkpoint,identityBound:false,conversationUrl:null}});
   await emit({type:'submitted',checkpoint:{...checkpoint,identityBound:false}});
   await emit({type:'checkpoint',checkpoint});
   return {type:'waiting',checkpoint};
  }
  return {type:'blocked',code:'META_SESSION',reason:'captcha fixture',checkpoint};
 },async close(){}};
 const coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport}));
 try{
  await coordinator.tick();const first=f.service.getJob(calls[0]!.jobId);
  const batch2={...f.store.batch(first.batchId)!,id:'inflight-batch-2',state:'RUNNING' as const};f.store.putBatch(batch2);
  const peer={...f.store.jobs(first.batchId).find(j=>j.id!==first.id)!,id:'inflight-peer',batchId:batch2.id,runId:'inflight-run-2',revision:1,state:'DEFERRED' as const,submissions:1,operationId:'inflight-peer-req',checkpoint:{sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/peer'}};
  f.store.putJob(peer);f.store.putRun({...f.store.run(first.runId!)!,id:'inflight-run-2',batchId:batch2.id,jobIds:[peer.id],state:'COMPLETE_WITH_ISSUES'});
  f.store.putRequest({id:'inflight-peer-req',jobId:peer.id,stage:peer.stage,attempt:1,status:'WAITING',promptHash:'h',checkpoint:peer.checkpoint,createdAt:peer.createdAt,updatedAt:peer.updatedAt,recovery:{checks:1,nextCheckAt:'2999-01-01T00:00:00.000Z',exhausted:false,reason:'waiting',scope:'job'}});
  makeDue(f,first.id);await coordinator.tick();
  assert.equal(calls[1]!.operation,'resume');
  assert.equal(f.store.batch(first.batchId)!.state,'PAUSED');
  assert.equal(f.store.batch(batch2.id)!.state,'PAUSED','the other waiting request is fenced too, not left polling a broken session');
  const seen=calls.length;await coordinator.tick();await coordinator.tick();assert.equal(calls.length,seen);
 }finally{await coordinator.stop();f.close();}
});

test('a fenced (account scope) bound request keeps holding the only slot, so a later batch is not sent into the broken session',async()=>{
 const f=await fixture(1),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();setRecovery(f,calls[0]!.jobId,{checks:1,exhausted:true,nextCheckAt:null,scope:'account',reason:'captcha fixture'});
  await coordinator.tick();await coordinator.tick();assert.equal(gen(calls).length,1);
 }finally{await coordinator.stop();f.close();}
});

test('a legacy scoped wait does not block admission at N=1',async()=>{
 const f=await fixture(1),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();const first=calls[0]!;
  const job=f.service.getJob(first.jobId),request=f.store.requests().find(r=>r.jobId===first.jobId)!;
  const checkpoint={jobId:job.id,requestId:request.id,stage:request.stage,sendAttempted:true,conversationUrl:'https://www.meta.ai/prompt/legacy1',referenceIds:['101','202'],prompt:first.prompt};
  request.checkpoint=checkpoint;request.promptHash=sha256(first.prompt);request.recovery={checks:3,nextCheckAt:null,exhausted:true,reason:'legacy',scope:'job'};f.store.putRequest(request);
  job.checkpoint=checkpoint;f.store.putJob(job);
  await coordinator.tick();assert.equal(gen(calls).length,2,'the next clip is sent past the legacy wait');
 }finally{await coordinator.stop();f.close();}
});

test('a due result check is not starved when the submit side cannot run this tick',async()=>{
 const f=await fixture(3),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();await coordinator.tick();const [a,b]=gen(calls).map(x=>x.jobId);assert.ok(a&&b);
  // Both phones now hold a finished clip waiting for release (a live claim kept by its recovery chain), so no new claim is possible.
  for(const id of [a,b]){const job=f.store.job(id)!;job.state='NEEDS_REVIEW';f.store.putJob(job);const r=f.store.requests().find(x=>x.jobId===id)!;r.status='COMPLETED';f.store.putRequest(r);}
  const batch2={...f.store.batch(f.store.job(a)!.batchId)!,id:'starve-batch-2',state:'RUNNING' as const};f.store.putBatch(batch2);
  const peer={...f.store.jobs(f.store.job(a)!.batchId).find(j=>j.id!==a&&j.id!==b&&!j.operationId)!,id:'starve-peer',batchId:batch2.id,runId:'starve-run-2',revision:1,state:'DEFERRED' as const,submissions:1,operationId:'starve-peer-req',checkpoint:{sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/starvepeer'}};
  f.store.putJob(peer);f.store.putRun({...f.store.run(f.store.job(a)!.runId!)!,id:'starve-run-2',batchId:batch2.id,jobIds:[peer.id],state:'COMPLETE_WITH_ISSUES'});
  f.store.putRequest({id:'starve-peer-req',jobId:peer.id,stage:peer.stage,attempt:1,status:'WAITING',promptHash:'h',checkpoint:peer.checkpoint,createdAt:peer.createdAt,updatedAt:peer.updatedAt,recovery:{checks:1,nextCheckAt:'2000-01-01T00:00:00.000Z',exhausted:false,reason:'waiting',scope:'job'}});
  (coordinator as unknown as {preferRecovery:boolean}).preferRecovery=false;
  const checksBefore=f.store.request('starve-peer-req')!.recovery!.checks;await coordinator.tick();await coordinator.tick();
  assert.ok(f.store.request('starve-peer-req')!.recovery!.checks>checksBefore,'the due check of the waiting peer was started even though a ready clip could not be claimed');
 }finally{await coordinator.stop();f.close();}
});

test('superseded known-unsent blocked revision cannot starve a due original receive',async()=>{
 const f=await fixture(3),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  const settings=f.queue.settings();f.queue.setSettings(settings.revision,{...settings.value,batchSize:5},'superseded-finite-turn');
  await coordinator.tick();const first=calls[0]!.jobId;
  const old=f.store.jobs(f.batch.id).find(j=>j.id!==first&&j.channelId===f.store.job(first)!.channelId)!;
  const queueState=f.store.cached<{claims:ProductionClaim[]}>('production-queue-state')!,claim={...queueState.claims.find(c=>c.jobId===first)!,jobId:old.id,productKey:old.product.shopId+':'+old.product.itemId};delete claim.releasedAt;queueState.claims.push(claim);f.store.cache('production-queue-state',queueState);
  old.state='BLOCKED';old.operationId='superseded-blocked-request';old.error='Prompt changed during attachment; no prompt was sent';old.checkpoint={jobId:old.id,requestId:old.operationId,stage:old.stage,sendAttempted:false,blockedCode:'META_INPUT'};f.store.putJob(old);
  const at=new Date().toISOString();f.store.putRequest({id:old.operationId,jobId:old.id,stage:old.stage,attempt:1,status:'BLOCKED',promptHash:'fixture',checkpoint:{...old.checkpoint!},createdAt:at,updatedAt:at});
  const recovery=new ProductionRecovery(f.store,f.repos);recovery.admit(old);recovery.hold(old,old.error!);
  const dir=f.service.outputPath(old);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,old.stage+'-checkpoint.json'),JSON.stringify(old.checkpoint));
  const beforeChain=recovery.chain(old.id),beforeQueue=f.store.cached<{turns:unknown;lastDeviceId:unknown}>('production-queue-state')!;
  const next={...old,id:'superseding-ready-job',revision:old.revision+1,state:'PREPARING' as const,checkpoint:null,error:null};delete next.operationId;f.store.putJob(next);
  const beforeJob=f.store.job(old.id),beforeRequest=f.store.request(old.operationId);makeDue(f,first);const beforeCalls=calls.length;await coordinator.tick();
  assert(!f.queue.activeClaims().some(c=>c.jobId===old.id),'obsolete claim must release its finite-turn barrier');
  const claims=f.store.cached<{claims:Array<{jobId:string;counted:boolean;releasedAt?:string}>}>('production-queue-state')!.claims;const released=claims.find(c=>c.jobId===old.id)!;assert(released.releasedAt);assert.equal(released.counted,false);
  assert.equal(calls.length,beforeCalls+1,'the obsolete unsent row must not stop the due check');
  assert.equal(calls.at(-1)!.operation,'resume');assert.equal(calls.at(-1)!.jobId,first);
  assert.deepEqual(f.store.job(old.id),beforeJob);assert.deepEqual(f.store.request(old.operationId),beforeRequest);assert.deepEqual(recovery.chain(old.id),beforeChain);
  const afterQueue=f.store.cached<{turns:unknown;lastDeviceId:unknown}>('production-queue-state')!;assert.deepEqual(afterQueue.turns,beforeQueue.turns);assert.equal(afterQueue.lastDeviceId,beforeQueue.lastDeviceId);
  const releasedAt=released.releasedAt;await coordinator.tick();assert.equal(calls.length,beforeCalls+2,'next production must dispatch after the due check');assert.equal(calls.at(-1)!.operation,'generate');assert.notEqual(calls.at(-1)!.jobId,old.id);
  assert.equal(f.store.cached<{claims:ProductionClaim[]}>('production-queue-state')!.claims.find(c=>c.jobId===old.id)!.releasedAt,releasedAt);
 }finally{await coordinator.stop();f.close();}
});

for(const guard of ['no-newer','other-product','other-channel','busy','job-sent','request-sent','sent-history','video','scene','account','captcha','request-conflict','job-conversation','request-conversation','download','text','held','batch-paused','run-paused','missing-marker','native-sent','native-identity','db-job-identity','db-request-identity','db-stage','request-stage','recorded-asset','recorded-package','recorded-receipt','studio-conflict','mixed-native-unsent','other-input','mismatched-prompt-hold','exact-hold-no-code','exact-code-no-hold','exact-prompt-other-code'])test('superseded block exception retains '+guard+' safety fence',async()=>{
 const f=await fixture(1),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));let release:(()=>void)|undefined;
 try{
  await coordinator.tick();const first=calls[0]!.jobId,old=f.store.jobs(f.batch.id).find(j=>j.id!==first&&j.channelId===f.store.job(first)!.channelId)!;
  const queueState=f.store.cached<{claims:ProductionClaim[]}>('production-queue-state')!,claim={...queueState.claims.find(c=>c.jobId===first)!,jobId:old.id,productKey:old.product.shopId+':'+old.product.itemId};delete claim.releasedAt;queueState.claims.push(claim);f.store.cache('production-queue-state',queueState);
  old.state='BLOCKED';old.operationId='guard-blocked-request';old.error='Prompt changed during attachment; no prompt was sent';old.checkpoint={sendAttempted:guard==='job-sent'};
  if(guard==='job-sent')old.submissions=1;
  if(guard==='mixed-native-unsent')old.checkpoint!.sendAttempted=true;
  if(guard==='studio-conflict')old.studio!.conflict='fixture conflict';
  if(guard==='run-paused'){old.runId='guard-old-run';f.store.putRun({id:old.runId,batchId:old.batchId,kind:'produce',jobIds:[old.id],state:'PAUSED',createdAt:new Date().toISOString()});}
  if(guard==='video')old.videoAssetId='guard-video';if(guard==='scene')old.sceneAssetId='guard-scene';f.store.putJob(old);
  const at=new Date().toISOString();f.store.putRequest({id:old.operationId,jobId:old.id,stage:old.stage,attempt:1,status:'BLOCKED',promptHash:'fixture',checkpoint:{sendAttempted:guard==='request-sent'},createdAt:at,updatedAt:at});
  if(guard==='sent-history')f.store.putRequest({id:'guard-sent-history',jobId:old.id,stage:old.stage,attempt:1,status:'COMPLETED',promptHash:'fixture',checkpoint:{sendAttempted:true},createdAt:at,updatedAt:at});
  if(guard!=='no-newer'){const next={...old,id:'guard-newer-job',revision:old.revision+1,state:'PREPARING' as const,checkpoint:null,error:null};delete next.operationId;if(guard==='other-product')next.product={...old.product,itemId:'999'};if(guard==='other-channel')next.channelId=f.store.channels().find(c=>c.id!==old.channelId)!.id;f.store.putJob(next);}
  const req=f.store.request(old.operationId)!;
  if(guard==='account')req.recovery={checks:0,exhausted:true,scope:'account',reason:'fixture safety',nextCheckAt:null};
  if(guard==='exact-hold-no-code'||guard==='exact-prompt-other-code'){const recovery=new ProductionRecovery(f.store,f.repos);recovery.admit(old);recovery.hold(old,old.error!);if(guard==='exact-prompt-other-code'){old.checkpoint!.blockedCode='captcha';req.checkpoint!.blockedCode='captcha';}}
  if(guard==='exact-code-no-hold'){old.checkpoint!.blockedCode='META_INPUT';req.checkpoint!.blockedCode='META_INPUT';}
  if(guard==='other-input'){req.checkpoint!.blockedCode='META_INPUT';old.error='Different input failure';}
  if(guard==='mismatched-prompt-hold'){const recovery=new ProductionRecovery(f.store,f.repos);recovery.admit(old);recovery.hold(old,old.error!);old.error='Different input failure';}
  if(guard==='captcha')req.checkpoint!.blockedCode='captcha';if(guard==='request-conflict')req.checkpoint!.inputConflict=true;
  if(guard==='job-conversation')old.conversationUrl='https://www.meta.ai/prompt/old';
  if(guard==='request-conversation')req.checkpoint!.conversationUrl='https://www.meta.ai/prompt/old';
  if(guard==='download')old.checkpoint!.downloadedPath='fixture-original-result';if(guard==='text')req.checkpoint!.textPath='fixture-original-caption';
  if(guard==='missing-marker')delete old.checkpoint!.sendAttempted;
  if(guard==='db-job-identity')old.checkpoint!.jobId='wrong';if(guard==='db-request-identity')req.checkpoint!.requestId='wrong';if(guard==='db-stage')old.checkpoint!.stage='image';if(guard==='request-stage')req.stage='image';
  f.store.putJob(old);f.store.putRequest(req);
  if(guard==='recorded-asset')f.store.putAsset({id:'guard-asset',jobId:old.id,role:'video',mime:'video/mp4',path:'fixture',bytes:1,sha256:'a'.repeat(64)});
  if(guard==='recorded-package')f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run('guard-package',old.id,JSON.stringify({id:'guard-package',jobId:old.id,channelId:old.channelId,localDate:f.batch.localDate,status:'SUPERSEDED'}));
  if(guard==='recorded-receipt')f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('guard-receipt',old.id,'delivered','{}');
  if(guard==='held'){const recovery=new ProductionRecovery(f.store,f.repos);recovery.admit(old);recovery.hold(old,'fixture safety hold');}
  if(guard==='batch-paused')f.service.pause(f.batch.id);
  if(guard==='run-paused'){const run=f.store.run(old.runId!)!;f.store.putRun({...run,state:'PAUSED'});}
  if(guard==='mixed-native-unsent'){const dir=f.service.outputPath(old);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,old.stage+'-checkpoint.json'),JSON.stringify({jobId:old.id,requestId:old.operationId,stage:old.stage,sendAttempted:false}));}
  if(guard==='native-sent'||guard==='native-identity'){const dir=f.service.outputPath(old);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,old.stage+'-checkpoint.json'),JSON.stringify({jobId:guard==='native-identity'?'wrong':old.id,requestId:old.operationId,stage:old.stage,sendAttempted:true}));}
  if(guard==='busy')release=f.service.claimJobOperation(old.id);
  makeDue(f,first);const before=calls.length;await coordinator.tick();assert.equal(calls.length,before,'unsafe or unrelated row must keep blocking: '+guard);assert(f.queue.activeClaims().some(c=>c.jobId===old.id),'unsafe claim remains owned: '+guard);
 }finally{release?.();await coordinator.stop();f.close();}
});

for(const guard of ['batch','channel','product','device','busy','retired'])test('obsolete claim release preserves '+guard+' queue guard',async()=>{
 const f=await fixture(3),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();const first=calls[0]!.jobId,old=f.store.jobs(f.batch.id).find(j=>j.id!==first&&j.channelId===f.store.job(first)!.channelId)!;
  const state=f.store.cached<{claims:ProductionClaim[]}>('production-queue-state')!,claim={...state.claims.find(c=>c.jobId===first)!,jobId:old.id,productKey:old.product.shopId+':'+old.product.itemId};delete claim.releasedAt;
  if(guard==='batch')claim.batchId='wrong';if(guard==='channel')claim.channelId='wrong';if(guard==='product')claim.productKey='wrong';if(guard==='device')claim.deviceId='wrong';state.claims.push(claim);f.store.cache('production-queue-state',state);
  if(guard==='retired')f.store.cache('product-retirement:'+claim.productKey,{retiredAt:new Date().toISOString()});
  f.queue.reconcile({isBusy:id=>guard==='busy'&&id===old.id,supersededUnsent:j=>j.id===old.id});
  const after=f.store.cached<{claims:ProductionClaim[]}>('production-queue-state')!.claims.find(c=>c.jobId===old.id)!;assert.equal(after.releasedAt,undefined);assert.equal(after.counted,guard==='retired','existing retirement counting wins before obsolete release');
 }finally{await coordinator.stop();f.close();}
});

test('P61 superseded 3-turn Shopee META_INPUT block after COMPLETED analysis+cover unblocks requeue and reports un-superseded holds',async()=>{
 const f=contentFixture(),android=new AndroidQueue(f.store),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product'),calls:MetaCommand[]=[];
 const ch0=f.store.channels()[0]!;
 android.putDevice(0,{serial:'PHONE1',name:'PHONE1',systemPort:8275,paused:false});
 const nextCh={...ch0,revision:ch0.revision+1,presenterAssetId:presenter.id,deviceId:'PHONE1',publishingAccountId:'fixture-account-0',productionPrompt:{preset:'fashion-ugc' as const,text:serializeShopeePromptStudio(defaultShopeePromptStudio())}};
 f.store.putChannel(nextCh);
 android.putBinding(0,{channelId:ch0.id,channelRevision:nextCh.revision,serial:'PHONE1',accountId:'fixture-account-0',order:1,enabled:true,paused:false});
 setChannelControl(f.store,ch0.id,0,'ACTIVE');
 const pol=android.policy();android.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:false});
 f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});
 mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture only');
 const queue=new ProductionQueue(f.store);
 const coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  const batch=startDaily(f.service,'p61-3turn',new Date().toISOString(),['1:1'],[ch0.id]);
  const rev1=f.service.getJob(batch.jobs[0]!.id);
  rev1.product.productAssetId=product.id;f.store.putJob(rev1);
  const claim=queue.claim([rev1],undefined,{productionRecovery:true});
  assert.ok(claim,'rev1 initially owns slot claim');
  rev1.stage='ugc';rev1.state='BLOCKED';rev1.operationId='req-t3-blocked';rev1.submissions=0;
  rev1.conversationUrl='https://www.meta.ai/prompt/conv-3turn';
  rev1.error='Original conversation changed; no correction sent';
  rev1.studio={
    ...(rev1.studio!),
    template:serializeShopeePromptStudio(defaultShopeePromptStudio()),
    shopeeParentRequestId:'req-t2-cover',
    shopeePlan:{} as never,
    promptHash:'h3',
    inputHash:'ih3',
  };
  rev1.checkpoint={jobId:rev1.id,requestId:'req-t3-blocked',stage:'ugc',sendAttempted:false,blockedCode:'META_INPUT',parentRequestId:'req-t2-cover',conversationUrl:'https://www.meta.ai/prompt/conv-3turn',references:[]};
  f.store.putJob(rev1);
  const at=rev1.createdAt;
  f.store.putRequest({id:'req-t1-analysis',jobId:rev1.id,stage:'analysis',attempt:1,status:'COMPLETED',promptHash:'h1',checkpoint:{jobId:rev1.id,requestId:'req-t1-analysis',stage:'analysis',sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/conv-3turn',completed:true},createdAt:at,updatedAt:at});
  f.store.putRequest({id:'req-t2-cover',jobId:rev1.id,stage:'cover',attempt:1,status:'COMPLETED',promptHash:'h2',checkpoint:{jobId:rev1.id,requestId:'req-t2-cover',stage:'cover',parentRequestId:'req-t1-analysis',sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/conv-3turn',completed:true},createdAt:at,updatedAt:at});
  f.store.putRequest({id:'req-t3-blocked',jobId:rev1.id,stage:'ugc',attempt:1,status:'BLOCKED',promptHash:'h3',checkpoint:rev1.checkpoint,createdAt:at,updatedAt:at});
  const recovery=new ProductionRecovery(f.store,f.repos);
  recovery.admit(rev1);
  recovery.hold(rev1,'Original conversation changed; no correction sent');

  // While un-superseded, productionAdmissionReason surfaces the active META_INPUT blocker
  assert.match(productionAdmissionReason(f.service)??'',/META_INPUT|แก้ไข/u);

  // Requeue creates rev2, settles rev1's claim, and lets coordinator admit rev2 without deadlock
  const rev2=await f.service.newRevision(rev1.id,{expectedUpdatedAt:rev1.updatedAt,promptSource:'original',recoveryMode:'requeue',commandId:'p61-cmd-requeue',commandHash:'p61-cmd-hash'});
  assert.equal(queue.activeClaims().some(c=>c.jobId===rev1.id),false,'requeue must settle prior blocked job claim');
  // Even if a legacy orphaned claim remained on rev1, coordinator.tick() must unblock and dispatch rev2
  const state=f.store.cached<{claims:ProductionClaim[]}>('production-queue-state')!;
  const {releasedAt:_rel,...orphanedClaim}=claim!;
  state.claims.push(orphanedClaim);
  f.store.cache('production-queue-state',state);

  await coordinator.tick(true);
  assert.equal(calls.some(c=>c.jobId===rev2.id&&c.stage==='analysis'),true,'coordinator must admit rev2 past superseded 3-turn META_INPUT block');
 }finally{await coordinator.stop();f.close();}
});

test('P61 releaseIdleSession preserves warm broker session while runnable work remains and closes when paused or idle',async()=>{
 const f=contentFixture(),android=new AndroidQueue(f.store),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product'),calls:MetaCommand[]=[];
 let closes=0;
 const ch0=f.store.channels()[0]!;
 android.putDevice(0,{serial:'PHONE1',name:'PHONE1',systemPort:8276,paused:false});
 const nextCh={...ch0,revision:ch0.revision+1,presenterAssetId:presenter.id,deviceId:'PHONE1',publishingAccountId:'fixture-account-0',productionPrompt:{preset:'fashion-ugc' as const,text:serializeShopeePromptStudio(defaultShopeePromptStudio())}};
 f.store.putChannel(nextCh);
 android.putBinding(0,{channelId:ch0.id,channelRevision:nextCh.revision,serial:'PHONE1',accountId:'fixture-account-0',order:1,enabled:true,paused:false});
 setChannelControl(f.store,ch0.id,0,'ACTIVE');
 const pol=android.policy();android.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:false});
 f.store.putSettings({...f.service.settings(),pythonPath:process.env.P41_TEST_PYTHON??'python'});
 mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture only');
 const batch=startDaily(f.service,'p61-warm',new Date().toISOString(),['1:1'],[ch0.id]);
 const job=f.service.getJob(batch.jobs[0]!.id);
 job.product.productAssetId=product.id;
 f.service.saveJob(job);
 const samplePlan={
  input_conflict:{has_conflict:false,reason:null},
  product_blueprint:{detected_category:'FASHION_FOOTWEAR',is_fashion_item:true,product_style_dna:'รองเท้าสีดำ',locked_presentation_mode:'HAND_HOLD_ONLY',locked_scene_lighting_outfit_anchor:'โต๊ะไม้ แสงหน้าต่าง ชุดสีครีม',verified_product_visuals_th_en:'รองเท้าสีดำ'},
  cover_plan:{cover_headline_th:'ดูทรงรองเท้า',cover_badge_or_subtext_th:null,cover_generation_prompt:'Single continuous full-frame smartphone lens shot, black shoes on table'},
  first_frame_plan:{starting_pose_and_camera:'ถือรองเท้า',video_hook_overlay_th:'ดูทรงรองเท้า',kinematic_bridge_to_video:'หมุนข้อมือ',first_frame_generation_prompt:'Single continuous full-frame smartphone lens shot, hands holding black shoes'},
  video_plan:{thai_script:'รองเท้ารองเท้ารองเท้ารองเท้ารองเท้ารองเท้า รองเท้ารองเท้ารองเท้ารองเท้ารองเท้ารองเท้า รองเท้ารองเท้ารองเท้ารองเท้ารองเท้าเด็ก',video_generation_prompt:'Continuous motion showing black shoes'},
  caption_raw:'รองเท้าคู่นี้ใส่ง่ายเดินสบายแมตช์กับชุดประจำวันได้ลงตัวดีไซน์สวยเรียบหรู #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น',
 };
 const transport:MetaBrokerTransport={
  async run(c,emit){
   calls.push(c);
   const cpObj={...cp(c),nativePlan:true};
   await emit({type:'submitting',checkpoint:cpObj});
   await emit({type:'checkpoint',checkpoint:cpObj});
   if(c.stage==='analysis'){
    const textPath=join(c.output,'response.txt');
    mkdirSync(c.output,{recursive:true});
    writeFileSync(textPath,JSON.stringify(samplePlan));
    return {type:'text',path:textPath,checkpoint:{...cpObj,completed:true,textPath,textSha256:sha256(JSON.stringify(samplePlan))}};
   }
   return {type:'waiting',checkpoint:cpObj};
  },
  async close(){closes++;},
 };
 const make=()=>createMetaBrokerRunner({transport});
 const coordinator=new ContentCoordinator(f.service,make(),{runnerFactory:make});
 try{
  // Complete Turn 1 (analysis) -> job queues Turn 2 (cover) immediately; pendingRequests() is empty, so broker MUST stay open (closes===0)
  await coordinator.tick(true);
  assert.equal(calls.length,1);
  assert.equal(f.service.getJob(job.id).stage,'cover');
  assert.equal(closes,0,'broker must stay warm between Shopee Turn 1 and Turn 2 while runnable queue work exists');
  // Pausing batch while pending cover has been submitted (or before Turn 2) releases idle session
  f.service.pause(batch.id);
  await coordinator.tick(true);
  assert.equal(closes,1,'broker must close cleanly once queue is paused/idle');
 }finally{await coordinator.stop();f.close();}
});
