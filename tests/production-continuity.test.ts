import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage,registerVideo} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {prepareDirect} from '../src/content/direct.js';
import {sha256} from '../src/content/copy-review.js';
import {ContentService} from '../src/content/service.js';
import {ContentStore,openContentDatabase} from '../src/content/database.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {ProductionDrain} from '../src/content/production-drain.js';
import {AndroidQueue} from '../src/android/queue.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {ADAPTIVE_RECEIVE_POLICY} from '../src/content/result-poll-policy.js';
import {createApiServer} from '../src/api/server.js';
import {createMetaBrokerRunner} from '../src/content/meta-broker.js';
import {ProductionQueue} from '../src/content/production-queue.js';
import {isolatedInterruptedRequest,deferResult} from '../src/content/recovery.js';

async function fixture(products=['1:1']){
 const f=contentFixture(),q=new AndroidQueue(f.store),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
 q.putDevice(0,{serial:'PHONE',name:'Fixture',systemPort:8260,paused:false});
 for(const [i,c]of f.store.channels().entries()){
  const channel={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:'PHONE',publishingAccountId:'fixture-'+i};f.store.putChannel(channel);
  q.putBinding(0,{channelId:c.id,channelRevision:channel.revision,serial:'PHONE',accountId:channel.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');
 }
 const policy=q.policy();q.setPolicy(policy.revision,{...policy.value,enabled:true,productionEnabled:true,publishingEnabled:false});
 f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:true,production:true,upload:false}}});
 const batch=startDaily(f.service,'continuity-fixture',new Date().toISOString(),products);
 for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}
 const job=f.service.getJob(batch.jobs[0]!.id);await prepareDirect(f.service,job);
 job.operationId='original-fixture';job.state='SUBMITTED';job.submissions=1;job.checkpoint={jobId:job.id,requestId:job.operationId,stage:'ugc',prompt:job.plan.videoPrompt,references:[presenter,product],sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/original-fixture'};job.conversationUrl=String(job.checkpoint.conversationUrl);f.service.saveJob(job);
 f.store.putRequest({id:job.operationId,jobId:job.id,stage:'ugc',attempt:1,status:'SUBMITTED',receivePolicy:{...ADAPTIVE_RECEIVE_POLICY},promptHash:sha256(job.plan.videoPrompt),checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt});
 new ProductionRecovery(f.store,f.repos).admit(job);
 f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture only');
 return {...f,q,batch,job};
}
function resultFiles(f:Awaited<ReturnType<typeof fixture>>){
 const folder=f.service.outputPath(f.job);mkdirSync(folder,{recursive:true});const video=join(folder,'video.mp4'),text=join(folder,'response.txt');
 execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=180x320:r=12','-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',video],{windowsHide:true,timeout:30000});
 const tags=' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น';writeFileSync(text,'[POST_TEXT]'+'ก'.repeat(145-Array.from(tags).length)+tags+'[/POST_TEXT]');
 const checkpoint={...f.job.checkpoint,completed:true,downloadedPath:video,downloadedSha256:sha256(readFileSync(video)),textPath:text,textSha256:sha256(readFileSync(text))};
 writeFileSync(join(folder,'ugc-checkpoint.json'),JSON.stringify(checkpoint));return checkpoint;
}

async function mixedFixture(){
 const f=await fixture(['1:1','1:2']),queue=new ProductionQueue(f.store),settings=queue.settings();
 queue.setSettings(settings.revision,{...settings.value,concurrency:4,batchSize:10},'mixed-queue');
 const known=f.service.getJob(f.job.id);known.state='PREPARING';f.service.saveJob(known);assert.ok(queue.claim([known],undefined,{productionRecovery:true}));known.state='SUBMITTED';f.service.saveJob(known);
 const other=f.service.getJob(f.batch.jobs.find(j=>j.channelId===known.channelId&&j.id!==known.id&&j.state==='PREPARING')!.id);await prepareDirect(f.service,other);assert.ok(queue.claim([other],undefined,{productionRecovery:true}));
 other.operationId='partial-send-fixture';other.state='SUBMITTING';other.submissions=1;
 const references=[f.store.asset(other.channel.presenterAssetId!)!,f.store.asset(other.product.productAssetId!)!].map(a=>({path:a.path,role:a.role,sha256:a.sha256}));
 const cp={jobId:other.id,requestId:other.operationId,stage:'ugc',prompt:other.plan.videoPrompt,sendAttempted:true,conversationUrl:null,references};
 other.conversationUrl='https://www.meta.ai/prompt/discovered-unbound-original';other.checkpoint={...cp,conversationUrl:other.conversationUrl,conversationDiscovery:'exact-user-prompt/native-history'};f.service.saveJob(other);
 const request={id:other.operationId,jobId:other.id,stage:'ugc' as const,attempt:1,status:'SUBMITTING' as const,promptHash:sha256(other.plan.videoPrompt),checkpoint:cp,createdAt:other.createdAt,updatedAt:other.updatedAt};f.store.putRequest(request);
 return {...f,other,request,queue};
}

test('late native reference IDs hold only the unknown send while its known original finishes through READY',async()=>{
 const f=await mixedFixture(),clock=Date.now,calls:string[]=[];let coordinator:ContentCoordinator|undefined,db:ReturnType<typeof openContentDatabase>|undefined;
 try{
  const folder=f.service.outputPath(f.other);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'ugc-checkpoint.json'),JSON.stringify({...f.other.checkpoint,referenceIds:['111','222']}));
  db=openContentDatabase(f.root);const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);
  service.recoverInterrupted();service.refreshRuns();assert.notEqual(store.run(f.job.runId!)!.state,'PAUSED');assert.equal(service.getJob(f.other.id).state,'BLOCKED');assert.equal(isolatedInterruptedRequest(service,store.request(f.request.id)!),true);
  service.recoverInterrupted();assert.deepEqual(store.request(f.request.id),f.request);assert.equal(new ProductionRecovery(store).chain(f.other.id)?.retriesUsed,0);
  coordinator=new ContentCoordinator(service,createMetaBrokerRunner({transport:{async run(command,emit){calls.push(command.requestId!);assert.equal(command.operation,'resume');assert.equal(command.requestId,f.job.operationId);const cp=resultFiles(f);await emit({type:'checkpoint',checkpoint:cp});return {type:'result',checkpoint:cp};},async close(){}}}));
  Date.now=()=>clock()+30000;await coordinator.tick();Date.now=clock;assert.deepEqual(calls,[f.job.operationId]);assert.equal(service.getJob(f.job.id).state,'APPROVED');assert.equal(store.packages().length,1);assert.equal(store.packages()[0]!.status,'READY');assert.deepEqual(store.request(f.request.id),f.request);assert.equal(service.getJob(f.other.id).submissions,1);assert.equal(new ProductionRecovery(store).chain(f.other.id)?.retriesUsed,0);assert.equal(store.requests().length,2);
 }finally{Date.now=clock;await coordinator?.stop();db?.close();f.close();}
});

for(const guard of ['null','empty','changed','duplicate','one','nonnumeric','missing-references','empty-references','changed-reference','bound','completed'] as const)test('late native reference IDs retain '+guard+' safety fencing',async()=>{
 const f=await mixedFixture();try{const j=f.service.getJob(f.other.id),r=f.store.request(f.request.id)!,cp={...j.checkpoint,referenceIds:['111','222']} as NonNullable<typeof j.checkpoint>;
  if(guard==='null')r.checkpoint!.referenceIds=null;
  if(guard==='empty')r.checkpoint!.referenceIds=[];
  if(guard==='changed')r.checkpoint!.referenceIds=['333','444'];
  if(guard==='duplicate')cp.referenceIds=['111','111'];if(guard==='one')cp.referenceIds=['111'];if(guard==='nonnumeric')cp.referenceIds=['111','foreign'];
  if(guard==='missing-references'){delete cp.references;delete r.checkpoint!.references;}if(guard==='empty-references'){cp.references=[];r.checkpoint!.references=[];}
  if(guard==='changed-reference'){cp.references=structuredClone(r.checkpoint!.references) as Array<{sha256:string}>;(cp.references as Array<{sha256:string}>)[0]!.sha256='wrong';}
  if(guard==='bound')cp.identityBound=true;if(guard==='completed')cp.completed=true;
  f.store.putRequest(r);const folder=f.service.outputPath(j);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'ugc-checkpoint.json'),JSON.stringify(cp));f.service.recoverInterrupted();assert.equal(f.store.run(f.job.runId!)!.state,'PAUSED');assert.equal(isolatedInterruptedRequest(f.service,f.store.request(r.id)!),false);assert.deepEqual(f.store.request(r.id),r);assert.equal(new ProductionRecovery(f.store).chain(j.id)?.retriesUsed,0);assert.equal(f.service.getJob(j.id).submissions,1);
 }finally{f.close();}
});

test('mixed restart isolates an unbound send while its known original finishes through READY during OFF',async()=>{
 const f=await mixedFixture(),token='mixed-off-fixture-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 let db:ReturnType<typeof openContentDatabase>|undefined,coordinator:ContentCoordinator|undefined;const clock=Date.now,calls:string[]=[];
 try{
  await api.ready();assert.equal((await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token},payload:{stage:'production',enabled:false,revision:1,actionId:'mixed-off'}})).statusCode,200);
  db=openContentDatabase(f.root);const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();service.refreshRuns();
  assert.notEqual(store.run(f.job.runId!)!.state,'PAUSED','A partial send must not pause its known peer');
  assert.equal(service.getJob(f.other.id).state,'BLOCKED');assert.ok(new ProductionRecovery(store).chain(f.other.id)?.holdReason);assert.deepEqual(store.request(f.request.id),f.request);
  service.recoverInterrupted();service.refreshRuns();assert.notEqual(store.run(f.job.runId!)!.state,'PAUSED');
  assert.equal(isolatedInterruptedRequest(service,store.request(f.request.id)!),true,'Exact isolation receipt must survive startup replay');
  coordinator=new ContentCoordinator(service,createMetaBrokerRunner({transport:{async run(command,emit){calls.push(command.operation);assert.equal(command.requestId,f.job.operationId);assert.equal(command.operation,'resume');const cp=resultFiles(f);await emit({type:'checkpoint',checkpoint:cp});return {type:'result',checkpoint:cp};},async close(){}}}));
  Date.now=()=>clock()+30000;await coordinator.tick();Date.now=clock;
  assert.equal(coordinator.ownershipError,null);
  assert.equal(service.getJob(f.job.id).state,'APPROVED',JSON.stringify({calls,error:service.getJob(f.job.id).error,ownership:coordinator.ownershipError}));assert.deepEqual(calls,['resume']);assert.equal(store.packages().length,1);assert.equal(store.packages()[0]!.status,'READY');
  assert.deepEqual(store.request(f.request.id),f.request);assert.equal(new ProductionRecovery(store).chain(f.other.id)?.retriesUsed,0);assert.equal(new ProductionRecovery(store).chain(f.other.id)?.state,'active');
  assert.equal(store.requests().length,2);assert.equal(new ProductionQueue(store).slotForJob(f.other.id),'stalled');
  await coordinator.tick();assert.deepEqual(calls,['resume']);assert.equal(store.packages().length,1);assert.equal(new ProductionRecovery(store).status().consecutiveFailures,0);
  assert.deepEqual(f.repos.settings.get('workspace:controls')!.value.desired,{scan:true,production:false,upload:false});
 }finally{Date.now=clock;await coordinator?.stop();db?.close();await api.close();f.close();}
});

for(const guard of ['pause','account','prompt','identity','references','hold','matched-foreign-url','matched-peer-url','matched-foreign-refs','matched-reversed-refs','matched-wrong-role','input-conflict'] as const)test('mixed restart keeps '+guard+' safety global instead of exempting arbitrary held sends',async()=>{
 const f=await mixedFixture();try{
  if(guard==='pause')f.service.pause(f.batch.id);
  if(guard==='account'){const r=f.store.request(f.request.id)!;r.recovery={scope:'account',checks:0,exhausted:true,nextCheckAt:null,reason:'Session requires operator'};f.store.putRequest(r);}
  if(guard==='prompt'){const j=f.service.getJob(f.other.id);j.checkpoint!.prompt='conflicting prompt';f.service.saveJob(j);}
  if(guard==='identity'){const r=f.store.request(f.request.id)!;r.checkpoint!.jobId='wrong-job';f.store.putRequest(r);}
  if(guard==='references'){const j=f.service.getJob(f.other.id);j.checkpoint!.referenceIds=['foreign'];f.service.saveJob(j);}
  if(guard==='hold')new ProductionRecovery(f.store).hold(f.other,'Existing identity inspection');
  if(guard.startsWith('matched-')||guard==='input-conflict'){const j=f.service.getJob(f.other.id),r=f.store.request(f.request.id)!;
   if(guard==='matched-foreign-url'||guard==='matched-peer-url'){const url=guard==='matched-peer-url'?f.job.conversationUrl:'https://foreign.example/prompt/not-meta';j.conversationUrl=url;j.checkpoint!.conversationUrl=url;r.checkpoint!.conversationUrl=url;}
   if(guard==='matched-foreign-refs'){j.checkpoint!.references=[{id:'foreign',sha256:'bad',path:'wrong'},{id:'foreign2',sha256:'bad',path:'wrong'}];r.checkpoint!.references=structuredClone(j.checkpoint!.references);}
   if(guard==='matched-reversed-refs'||guard==='matched-wrong-role'){const refs=[f.store.asset(j.channel.presenterAssetId!)!,f.store.asset(j.product.productAssetId!)!];if(guard==='matched-reversed-refs')refs.reverse();else refs[0]={...refs[0]!,role:'product'};j.checkpoint!.references=refs;r.checkpoint!.references=structuredClone(refs);}
   if(guard==='input-conflict'){j.checkpoint!.inputConflict=true;r.checkpoint!.inputConflict=true;}
   f.service.saveJob(j);f.store.putRequest(r);
  }
  f.service.recoverInterrupted();f.service.refreshRuns();if(guard!=='hold')assert.equal(f.store.run(f.job.runId!)!.state,'PAUSED');
  assert.equal(isolatedInterruptedRequest(f.service,f.store.request(f.request.id)!),false);
  assert.equal(f.store.requests().length,2);assert.equal(new ProductionRecovery(f.store).chain(f.other.id)?.retriesUsed,0);
 }finally{f.close();}
});

test('a second job pointing at an isolated request still blocks conflicting admission',async()=>{
 const f=await mixedFixture(),clock=Date.now;let calls=0;const coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:{async run(){calls++;throw Error('Conflicted row must fence dispatch');},async close(){}}}));try{
  f.service.recoverInterrupted();const peer=f.store.jobs(f.batch.id).find(j=>j.state==='PREPARING')!;peer.state='WAITING';peer.operationId=f.request.id;f.service.saveJob(peer);
  Date.now=()=>clock()+30000;await coordinator.tick();assert.equal(calls,0);assert.equal(f.store.request(f.request.id)?.status,'SUBMITTING');
 }finally{Date.now=clock;await coordinator.stop();f.close();}
});

test('a held original retains its quota but does not trap the next safe queue lane',async()=>{
 const f=await mixedFixture();try{
  f.service.recoverInterrupted();const recovery=new ProductionRecovery(f.store);recovery.cancelled(f.job.id);f.queue.settle(f.job.id);
  const peer=f.store.jobs(f.batch.id).find(j=>j.state==='PREPARING'&&j.channelId!==f.job.channelId)!;assert.ok(f.queue.claim([peer],undefined,{productionRecovery:true,held:j=>!!recovery.chain(j.id)?.holdReason}));
  const held=f.queue.activeClaims().find(c=>c.jobId===f.other.id)!;assert.ok(held);assert.equal(held.counted,false);assert.equal(held.releasedAt,undefined);assert.equal(f.queue.slotForJob(f.other.id),'stalled');assert.equal(recovery.chain(f.other.id)?.state,'active');assert.equal(recovery.status().consecutiveFailures,0);
 }finally{f.close();}
});

test('fresh conversation collision checks use indexes while preserving own-job and foreign evidence semantics',async()=>{
 const f=await mixedFixture();try{
  const db=f.store.db,requestSql="SELECT 1 FROM meta_requests WHERE job_id<>? AND json_extract(json,'$.checkpoint.conversationUrl')=? LIMIT 1",jobSql="SELECT 1 FROM jobs WHERE id<>? AND (json_extract(json,'$.conversationUrl')=? OR json_extract(json,'$.checkpoint.conversationUrl')=?) LIMIT 1";
  const plan=(sql:string,...args:string[])=>JSON.stringify(db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args));
  assert.match(plan(requestSql,f.job.id,f.job.conversationUrl!),/SEARCH.*meta_request_conversation/);assert.match(plan(jobSql,f.job.id,f.job.conversationUrl!,f.job.conversationUrl!),/MULTI-INDEX OR/);
  assert.equal(db.prepare(requestSql).get(f.job.id,f.job.conversationUrl!),undefined);assert.equal(db.prepare(jobSql).get(f.job.id,f.job.conversationUrl!,f.job.conversationUrl!),undefined);
  assert.ok(db.prepare(requestSql).get(f.other.id,f.job.conversationUrl!));assert.ok(db.prepare(jobSql).get(f.other.id,f.job.conversationUrl!,f.job.conversationUrl!));
  const ownUrl=f.other.conversationUrl!;assert.equal(db.prepare(jobSql).get(f.other.id,ownUrl,ownUrl),undefined);assert.equal(db.prepare(requestSql).get(f.other.id,ownUrl),undefined);
  const raw=f.store.request(f.request.id)!;raw.checkpoint!.conversationUrl=123;f.store.putRequest(raw);assert.equal(db.prepare(requestSql).get(f.job.id,ownUrl),undefined);
 }finally{f.close();}
});

test('isolated original stays neutral while peer outcomes still reset and trip the configured failure limit',async()=>{
 const f=await mixedFixture();try{
  const recovery=new ProductionRecovery(f.store);recovery.setPolicy(1,{maxRetries:0,failureLimit:2},'mixed-failure-limit');
  const known=recovery.chain(f.job.id)!;known.state='cancelled';f.store.cache('production-recovery:chain:'+known.id,known);
  f.service.recoverInterrupted();assert.equal(isolatedInterruptedRequest(f.service,f.store.request(f.request.id)!),true);
  const peers=f.store.jobs(f.batch.id).filter(j=>!j.operationId&&j.state==='PREPARING');assert.ok(peers.length>=4);
  const fail=(i:number)=>{const j=peers[i]!;recovery.admit(j);j.state='NEEDS_FIX';j.error='ordinary fixture failure';f.service.saveJob(j);recovery.failed(j);};
  fail(0);assert.equal(recovery.status().consecutiveFailures,1);
  const success=peers[1]!;recovery.admit(success);success.state='APPROVED';f.service.saveJob(success);f.store.db.prepare('INSERT INTO packages(id,job_id,json) VALUES(?,?,?)').run('peer-success',success.id,JSON.stringify({status:'READY'}));recovery.succeeded(success);assert.equal(recovery.status().consecutiveFailures,0);
  fail(2);fail(3);assert.equal(recovery.status().consecutiveFailures,2);assert.ok(recovery.status().stop);
  assert.equal(recovery.chain(f.other.id)?.state,'active');assert.equal(recovery.chain(f.other.id)?.retriesUsed,0);assert.deepEqual(f.store.request(f.request.id),f.request);
 }finally{f.close();}
});

test('changed isolation evidence fails closed and never silently blesses a stale receipt',async()=>{
 const f=await mixedFixture();try{
  f.service.recoverInterrupted();const before=f.store.request(f.request.id)!;assert.equal(isolatedInterruptedRequest(f.service,before),true);
  const r=structuredClone(before);r.updatedAt=new Date(Date.now()+1000).toISOString();f.store.putRequest(r);assert.equal(isolatedInterruptedRequest(f.service,r),false);
  f.service.recoverInterrupted();assert.equal(isolatedInterruptedRequest(f.service,r),false);assert.equal(new ProductionRecovery(f.store).chain(f.other.id)?.retriesUsed,0);
 }finally{f.close();}
});

for(const exhausted of [false,true])test('restart preserves an ordinary unbound '+(exhausted?'exhausted':'scheduled')+' receive policy rather than isolating it',async()=>{
 const f=await mixedFixture();try{
  const j=f.service.getJob(f.other.id);deferResult(f.service,j,'Existing ordinary result policy');const r=f.store.request(f.request.id)!;
  if(exhausted){r.recovery!.exhausted=true;r.recovery!.windowDeadline='2000-01-01T00:00:00.000Z';r.recovery!.nextCheckAt=null;f.store.putRequest(r);}
  const before=f.store.request(r.id);f.service.recoverInterrupted();f.service.refreshRuns();
  assert.equal(f.service.getJob(j.id).state,'DEFERRED');assert.deepEqual(f.store.request(r.id),before);assert.equal(new ProductionRecovery(f.store).chain(j.id)?.holdReason,undefined);assert.equal(isolatedInterruptedRequest(f.service,f.store.request(r.id)!),false);
 }finally{f.close();}
});

test('startup recovers an identified send before its first receive schedule without pausing or resending',async()=>{
 const f=await fixture(),db=openContentDatabase(f.root);try{
  const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();service.refreshRuns();
  const job=service.getJob(f.job.id),request=store.request(f.job.operationId!)!;
  assert.equal(job.state,'DEFERRED');assert.notEqual(service.getBatch(job.batchId).state,'PAUSED');assert.ok(request.recovery?.nextCheckAt);
  assert.equal(job.operationId,f.job.operationId);assert.equal(job.submissions,1);assert.equal(request.recovery?.checks,0);
 }finally{db.close();f.close();}
});

test('startup completed-file recovery commits the same checkpoint to request and job before local acceptance',async()=>{
 const f=await fixture(),checkpoint=resultFiles(f),db=openContentDatabase(f.root);try{
  const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();
  assert.equal(service.getJob(f.job.id).state,'QUEUED');assert.deepEqual(store.request(f.job.operationId!)!.checkpoint,checkpoint);
  assert.notEqual(service.getBatch(f.job.batchId).state,'PAUSED');assert.equal(store.requests().length,1);
 }finally{db.close();f.close();}
});

test('supported OFF freezes only started work, replays without expansion and preserves UploadOFF',async()=>{
 const f=await fixture(),token='continuity-off-fixture-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  await api.ready();const request={method:'PATCH' as const,url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token},payload:{stage:'production',enabled:false,revision:1,actionId:'operator-off-fixture'}};
  const response=await api.inject(request);assert.equal(response.statusCode,200,response.body);assert.deepEqual(response.json().desired,{scan:true,production:false,upload:false});
  const drain=new ProductionDrain(f.store,f.repos),before=structuredClone(drain.state());assert.deepEqual(before?.entries.map(e=>e.jobId),[f.job.id]);assert.equal(drain.allows(f.service.getJob(f.job.id)),true);
  drain.started(f.service.getJob(f.batch.jobs[1]!.id));assert.equal((await api.inject(request)).statusCode,200);assert.deepEqual(drain.state(),before);
  assert.equal(f.q.policy().value.productionEnabled,false);assert.equal(f.q.policy().value.publishingEnabled,false);
 }finally{await api.close();f.close();}
});

test('a registered video without a persisted technical result is verified and released on replay without Meta',async()=>{
 const f=await fixture(),checkpoint=resultFiles(f);let calls=0;const coordinator=new ContentCoordinator(f.service,async()=>{calls++;throw Error('Completed receipt must not invoke Meta');});
 try{
  const asset=await registerVideo(f.root,f.store,checkpoint.downloadedPath,f.job.id),job=f.service.getJob(f.job.id);job.videoAssetId=asset.id;job.technical=null;job.state='QUEUED';job.checkpoint=checkpoint;f.service.saveJob(job);
  const r=f.store.request(job.operationId!)!;r.status='RESERVED';r.checkpoint=checkpoint;f.store.putRequest(r);
  await coordinator.tick();assert.equal(f.service.getJob(job.id).state,'APPROVED');assert.equal(calls,0);assert.equal(f.store.packages().length,1);
  const pkg=f.store.packages()[0]!;assert.equal(pkg.video.sha256,asset.sha256);assert.ok(existsSync(join(f.root,'channels',job.channelId,f.batch.localDate,'ready',pkg.id,'package.json')));
 }finally{await coordinator.stop();f.close();}
});

for(const mode of ['on','off','pause'] as const)test('waiting original with paused sibling preserves '+mode+' behavior after restart',async()=>{
 const explicitPause=mode==='pause',f=await fixture(),clock=Date.now,calls:string[]=[],token='sibling-continuity-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});let db:ReturnType<typeof openContentDatabase>|undefined,coordinator:ContentCoordinator|undefined;
 try{
  const own=f.store.run(f.job.runId!)!,siblings=own.jobIds.filter(id=>id!==f.job.id),paused={...own,id:'paused-sibling',state:'PAUSED' as const,jobIds:siblings};
  assert.ok(siblings.length);f.store.putRun({...own,jobIds:[f.job.id]});f.store.putRun(paused);
  for(const id of siblings){const j=f.service.getJob(id);f.store.putJob({...j,runId:paused.id});}
  deferResult(f.service,f.job,'Original result still pending');f.service.refreshRuns();
  if(explicitPause)f.service.pause(f.batch.id);
  if(mode==='off'){await api.ready();const response=await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token},payload:{stage:'production',enabled:false,revision:1,actionId:'sibling-off'}});assert.equal(response.statusCode,200,response.body);}
  const siblingBefore=f.store.run(paused.id),jobsBefore=siblings.map(id=>f.store.job(id));
  db=openContentDatabase(f.root);const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();
  coordinator=new ContentCoordinator(service,createMetaBrokerRunner({transport:{async run(command,emit){calls.push(command.operation);assert.equal(command.requestId,f.job.operationId);assert.equal(command.operation,'resume');const cp=resultFiles(f);await emit({type:'checkpoint',checkpoint:cp});return {type:'result',checkpoint:cp};},async close(){}}}));
  Date.now=()=>clock()+30000;await coordinator.tick();Date.now=clock;
  assert.deepEqual(calls,explicitPause?[]:['resume']);assert.deepEqual(store.run(paused.id),siblingBefore);assert.deepEqual(siblings.map(id=>store.job(id)),jobsBefore);
  assert.equal(store.requests().length,1);assert.equal(service.getJob(f.job.id).submissions,1);assert.equal(new ProductionRecovery(store).chain(f.job.id)?.retriesUsed,0);
  assert.equal((f.repos.settings.get('workspace:controls')!.value.desired as {production:boolean}).production,mode!=='off');
  if(explicitPause){assert.equal(service.getBatch(f.batch.id).state,'PAUSED');assert.equal(store.packages().length,0);}
  else{assert.equal(service.getJob(f.job.id).state,'APPROVED');assert.equal(store.packages().length,1);assert.equal(store.packages()[0]!.status,'READY');await coordinator.tick();assert.deepEqual(calls,['resume']);assert.equal(store.packages().length,1);}
 }finally{Date.now=clock;await coordinator?.stop();db?.close();await api.close();f.close();}
});

test('OFF and fresh SQLite recovery finish the original request through READY with no Resume or another product',async()=>{
 const f=await fixture(),token='continuity-end-to-end-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 let db:ReturnType<typeof openContentDatabase>|undefined,coordinator:ContentCoordinator|undefined;const clock=Date.now,calls:string[]=[];
 try{
  await api.ready();const off=await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token},payload:{stage:'production',enabled:false,revision:1,actionId:'finish-original-off'}});assert.equal(off.statusCode,200,off.body);
  db=openContentDatabase(f.root);const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();service.refreshRuns();
  coordinator=new ContentCoordinator(service,createMetaBrokerRunner({transport:{async run(command,emit){calls.push(command.operation);assert.equal(command.requestId,f.job.operationId);assert.equal(command.operation,'resume');const cp=resultFiles(f);await emit({type:'checkpoint',checkpoint:cp});return {type:'result',checkpoint:cp};},async close(){}}}));
  Date.now=()=>clock()+30000;await coordinator.tick();Date.now=clock;
  assert.equal(service.getJob(f.job.id).state,'APPROVED',JSON.stringify({calls,error:service.getJob(f.job.id).error,drain:new ProductionDrain(store,f.repos).status(),recovery:store.request(f.job.operationId!)?.recovery}));assert.deepEqual(calls,['resume']);assert.equal(store.requests().length,1);assert.equal(store.packages().length,1);
  const pkg=store.packages()[0]!;assert.equal(pkg.status,'READY');assert.ok(existsSync(join(f.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id,'video.mp4')));
  await service.releaseCompleted();await coordinator.tick();assert.equal(store.packages().length,1);assert.deepEqual(calls,['resume']);assert.equal(new ProductionRecovery(store).chain(f.job.id)?.state,'succeeded');
  assert.deepEqual(f.repos.settings.get('workspace:controls')!.value.desired,{scan:true,production:false,upload:false});
  assert.ok(store.jobs(f.batch.id).filter(j=>j.id!==f.job.id).every(j=>j.submissions===0));
 }finally{Date.now=clock;await coordinator?.stop();db?.close();await api.close();f.close();}
});

for(const guard of ['pause','session','prompt'] as const)test('startup preserves '+guard+' safety instead of manufacturing a resume',async()=>{
 const f=await fixture();try{
  if(guard==='pause')f.service.pause(f.job.batchId);
  if(guard==='session'){const r=f.store.request(f.job.operationId!)!;r.recovery={scope:'account',checks:0,exhausted:true,nextCheckAt:null,reason:'Session requires operator'};f.store.putRequest(r);}
  if(guard==='prompt'){const folder=f.service.outputPath(f.job);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'ugc-checkpoint.json'),JSON.stringify({...f.job.checkpoint,prompt:'Wrong frozen prompt',completed:true,downloadedPath:join(folder,'wrong.mp4')}));}
  f.service.recoverInterrupted();f.service.refreshRuns();assert.equal(f.service.getBatch(f.job.batchId).state,'PAUSED');assert.equal(f.store.requests().length,1);assert.equal(f.service.getJob(f.job.id).submissions,1);
 }finally{f.close();}
});

test('completed video hash conflict is a visible safety hold rather than endless automatic result checks',async()=>{
 const f=await fixture(),checkpoint=resultFiles(f),coordinator=new ContentCoordinator(f.service,async()=>{throw Error('No Meta expected');});try{
  checkpoint.downloadedSha256='f'.repeat(64);writeFileSync(join(f.service.outputPath(f.job),'ugc-checkpoint.json'),JSON.stringify(checkpoint));f.service.recoverInterrupted();await coordinator.tick();
  assert.equal(f.service.getJob(f.job.id).state,'BLOCKED');assert.equal(f.service.getBatch(f.job.batchId).state,'PAUSED');assert.match(f.service.getJob(f.job.id).error??'',/hash conflict/);assert.equal(f.store.requests().length,1);
 }finally{await coordinator.stop();f.close();}
});

test('interrupted past-deadline send schedules bounded original-only recovery without resetting the deadline',async()=>{
 const f=await fixture(),coordinator=new ContentCoordinator(f.service,async()=>{throw Error('First recovery tick only schedules a future original read');});try{
  const r=f.store.request(f.job.operationId!)!;r.createdAt='2000-01-01T00:00:00.000Z';f.store.putRequest(r);
  f.service.recoverInterrupted();const deadline=f.store.request(r.id)!.recovery!.windowDeadline;assert.equal(deadline,'2000-01-01T00:10:00.000Z');
  await coordinator.tick();const recovered=f.store.request(r.id)!;assert.equal(recovered.recovery!.windowDeadline,deadline);assert.equal(recovered.recovery!.originalRead?.state,'scheduled');assert.equal(recovered.recovery!.originalRead?.attempts,0);assert.equal(new ProductionRecovery(f.store).chain(f.job.id)?.retriesUsed,0);
 }finally{await coordinator.stop();f.close();}
});

test('an orphan registered asset is reused after interruption before its job commit',async()=>{
 const f=await fixture(),checkpoint=resultFiles(f),asset=await registerVideo(f.root,f.store,checkpoint.downloadedPath,f.job.id),coordinator=new ContentCoordinator(f.service,async()=>{throw Error('No Meta needed');});try{
  f.service.recoverInterrupted();await coordinator.tick();assert.equal(f.service.getJob(f.job.id).state,'APPROVED');assert.equal(f.service.getJob(f.job.id).videoAssetId,asset.id);
  assert.equal((f.store.db.prepare("SELECT count(*) n FROM assets WHERE json_extract(json,'$.role')='video' AND json_extract(json,'$.jobId')=?").get(f.job.id) as {n:number}).n,1);
 }finally{await coordinator.stop();f.close();}
});

for(const guard of ['outside','linked'] as const)test('completed '+guard+' receipt path stops for identity inspection without another read',async()=>{
 const f=await fixture(),checkpoint=resultFiles(f),coordinator=new ContentCoordinator(f.service,async()=>{throw Error('No Meta needed');});try{
  if(guard==='outside')checkpoint.downloadedPath=join(f.root,'..','outside.mp4');
  else{const folder=f.service.outputPath(f.job),link=join(folder,'linked');symlinkSync(join(folder,'..'),link,'junction');checkpoint.downloadedPath=join(link,'video.mp4');}
  writeFileSync(join(f.service.outputPath(f.job),'ugc-checkpoint.json'),JSON.stringify(checkpoint));f.service.recoverInterrupted();await coordinator.tick();
  assert.equal(f.service.getJob(f.job.id).state,'BLOCKED');assert.match(f.service.getJob(f.job.id).error??'',/path conflict/);assert.equal(f.service.getBatch(f.job.batchId).state,'PAUSED');assert.equal(f.store.requests().length,1);
 }finally{await coordinator.stop();f.close();}
});

test('OFF intent survives interruption between databases and fences admission before cohort reconciliation',async()=>{
 const f=await fixture(),token='continuity-cutover-fault-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),begin=ProductionDrain.prototype.begin;
 let calls=0;const coordinator=new ContentCoordinator(f.service,async()=>{calls++;throw Error('Applying controls fence admission');});
 try{
  await api.ready();ProductionDrain.prototype.begin=function(...args){if(args[0]==='operator')throw Error('Injected interruption before Content commit');return begin.apply(this,args);};
  const request={method:'PATCH' as const,url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token},payload:{stage:'production',enabled:false,revision:1,actionId:'off-cross-database-fault'}};
  assert.notEqual((await api.inject(request)).statusCode,200);const intent=f.repos.settings.get('workspace:controls')!.value;assert.equal(intent.state,'applying');assert.equal((intent.desired as {production:boolean}).production,false);assert.equal(new ProductionDrain(f.store,f.repos).state(),null);
  await coordinator.tick();assert.equal(calls,0);ProductionDrain.prototype.begin=begin;
  assert.equal((await api.inject(request)).statusCode,200);assert.equal(f.repos.settings.get('workspace:controls')!.value.state,'applied');assert.deepEqual(new ProductionDrain(f.store,f.repos).state()!.entries.map(e=>e.jobId),[f.job.id]);assert.equal(f.q.policy().value.productionEnabled,false);
 }finally{ProductionDrain.prototype.begin=begin;await coordinator.stop();await api.close();f.close();}
});

test('a second OFF action with a distinct ID cannot expand the existing pending cohort',async()=>{
 const f=await fixture(),token='continuity-second-off-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});try{
  await api.ready();const off=async(revision:number,actionId:string)=>(await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token},payload:{stage:'production',enabled:false,revision,actionId}}));
  assert.equal((await off(1,'first-off')).statusCode,200);const drain=new ProductionDrain(f.store,f.repos),ids=drain.state()!.entries.map(e=>e.jobId);
  drain.started(f.service.getJob(f.batch.jobs[1]!.id));assert.equal((await off(2,'second-off')).statusCode,200);assert.deepEqual(drain.state()!.entries.map(e=>e.jobId),ids);assert.equal(drain.allows(f.service.getJob(f.job.id)),true);
 }finally{await api.close();f.close();}
});

test('interruption after cohort commit but before policy application cannot poison finishing rights',async()=>{
 const f=await fixture(),token='continuity-policy-fault-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),setPolicy=AndroidQueue.prototype.setPolicy,coordinator=new ContentCoordinator(f.service,async()=>{throw Error('Applying must not dispatch');});try{
  await api.ready();AndroidQueue.prototype.setPolicy=function(revision,value,...args){if(typeof value==='object'&&value!==null&&'productionEnabled' in value&&value.productionEnabled===false)throw Error('Injected interruption after cohort commit');return setPolicy.call(this,revision,value,...args);};
  const request={method:'PATCH' as const,url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token},payload:{stage:'production',enabled:false,revision:1,actionId:'off-after-content-fault'}};
  assert.notEqual((await api.inject(request)).statusCode,200);assert.equal(f.repos.settings.get('workspace:controls')!.value.state,'applying');
  await coordinator.tick();const drain=new ProductionDrain(f.store,f.repos);assert.equal(drain.state()!.entries[0]!.outcome,'pending');
  AndroidQueue.prototype.setPolicy=setPolicy;assert.equal((await api.inject(request)).statusCode,200);assert.equal(drain.allows(f.service.getJob(f.job.id)),true);
 }finally{AndroidQueue.prototype.setPolicy=setPolicy;await coordinator.stop();await api.close();f.close();}
});

test('OFF finishes started work behind an earlier never-started queue row instead of stopping at the first candidate',async()=>{
 const f=await fixture(),token='continuity-prefix-off-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),coordinator=new ContentCoordinator(f.service,async()=>{throw Error('Completed receipt needs no provider');});try{
  resultFiles(f);const run=f.store.run(f.job.runId!)!;run.jobIds=[...run.jobIds.filter(id=>id!==f.job.id),f.job.id];f.store.putRun(run);
  await api.ready();const response=await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token},payload:{stage:'production',enabled:false,revision:1,actionId:'off-backlog-prefix'}});assert.equal(response.statusCode,200,response.body);
  f.service.recoverInterrupted();await coordinator.tick();assert.equal(f.service.getJob(f.job.id).state,'APPROVED');assert.ok(f.store.jobs(f.batch.id).filter(j=>j.id!==f.job.id).every(j=>j.submissions===0));
 }finally{await coordinator.stop();await api.close();f.close();}
});

test('startup retains the original native planner request when both references bind',async()=>{
 const f=await mixedFixture();try{
  const j=f.service.getJob(f.other.id),r=f.store.request(f.request.id)!;
  const base:Record<string,unknown>={...j.checkpoint!,stage:'analysis',nativePlan:true};delete base.identityBound;delete base.referenceIds;
  j.stage='analysis';j.state='WAITING';j.checkpoint=base;f.service.saveJob(j);
  r.stage='analysis';r.status='SUBMITTED';r.checkpoint=base;delete r.recovery;f.store.putRequest(r);
  const folder=f.service.outputPath(j);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'analysis-checkpoint.json'),JSON.stringify({...base,referenceIds:['111','222'],identityBound:true}));
  f.service.recoverInterrupted();
  const job=f.service.getJob(j.id),req=f.store.request(r.id)!;
  assert.equal(job.state,'DEFERRED');assert.equal(req.checkpoint?.identityBound,true);assert.equal(job.operationId,r.id);
 }finally{f.close();}
});

test('startup recovers post-SUBMITTED physical identityBound and native-history referenceIds discovery into DEFERRED without pausing',async()=>{
 for(const withDiskIds of [false,true]){
  const f=await mixedFixture();try{
   const j1=f.service.getJob(f.job.id),r1=f.store.request(j1.operationId!)!,cp1:Record<string,unknown>={...j1.checkpoint!,referenceIds:['111','222'],...(withDiskIds?{timing:{checkStartedAt:[1794169257.83]}}:{})};
   const unbound1:Record<string,unknown>={...cp1};delete unbound1.identityBound;delete unbound1.timing;if(withDiskIds)delete unbound1.referenceIds;j1.state='WAITING';j1.error='Interrupted: recover the existing result before another send';j1.checkpoint=unbound1;f.service.saveJob(j1);
   r1.status='SUBMITTED';r1.checkpoint=unbound1;delete r1.recovery;f.store.putRequest(r1);
   const folder1=f.service.outputPath(j1);mkdirSync(folder1,{recursive:true});writeFileSync(join(folder1,'ugc-checkpoint.json'),JSON.stringify(cp1));
   const j2=f.service.getJob(f.other.id),r2=f.store.request(f.request.id)!,cp2:Record<string,unknown>={...j2.checkpoint!};delete cp2.referenceIds;
   j2.state='BLOCKED';j2.checkpoint=cp2;f.service.saveJob(j2);r2.status='SUBMITTED';r2.checkpoint=cp2;f.store.putRequest(r2);
   const folder2=f.service.outputPath(j2);mkdirSync(folder2,{recursive:true});writeFileSync(join(folder2,'ugc-checkpoint.json'),JSON.stringify(withDiskIds?{...cp2,referenceIds:['333','444'],timing:{checkStartedAt:[1794169257.83]}}:cp2));
   new ProductionRecovery(f.store,f.repos).hold(j2,'ระบบสะดุดระหว่างส่ง Meta · ยังผูกแชทเดิมไม่ได้ พักเฉพาะงานนี้เพื่อตรวจหลักฐาน ห้ามส่งซ้ำ');
   f.store.cache('production-interrupted-send:'+j2.id,{chainId:j2.id,requestId:r2.id,fingerprint:'prior',at:new Date().toISOString()});
   f.service.recoverInterrupted();f.service.refreshRuns();
   assert.notEqual(f.service.getBatch(f.batch.id).state,'PAUSED');
   for(const id of [j1.id,j2.id]){
    const job=f.service.getJob(id),req=f.store.request(job.operationId!)!;
    assert.equal(job.state,'DEFERRED');assert.equal(job.checkpoint?.identityBound,true);assert.equal(req.checkpoint?.identityBound,true);
    assert.equal(new ProductionRecovery(f.store,f.repos).chain(id)?.holdReason,undefined);
    assert.equal(f.store.cached('production-interrupted-send:'+id),undefined);
   }
  }finally{f.close();}
 }
 const fSub=await mixedFixture();let cSub:ContentCoordinator|undefined;try{
  const j=fSub.service.getJob(fSub.other.id),r=fSub.store.request(fSub.request.id)!;
  const dbCp:Record<string,unknown>={...j.checkpoint!,conversationUrl:null,submittedAt:1794169255.73,dispatchCompletedAt:1794169257.68};delete dbCp.conversationDiscovery;delete dbCp.identityBound;
  const diskCp:Record<string,unknown>={...dbCp,conversationUrl:'https://www.meta.ai/prompt/b6be2228-31c7-49ee-941d-9dc393edd349',conversationDiscovery:'exact-user-prompt/native-history',timing:{checkStartedAt:[1794169257.83]}};
  j.state='BLOCKED';j.checkpoint=diskCp;fSub.service.saveJob(j);r.status='SUBMITTING';r.checkpoint=dbCp;r.recovery={checks:1,nextCheckAt:'2000-01-01T00:00:00.000Z',exhausted:false,scope:'job',reason:'รอตรวจผล'};fSub.store.putRequest(r);
  const folder=fSub.service.outputPath(j);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'ugc-checkpoint.json'),JSON.stringify(diskCp));
  new ProductionRecovery(fSub.store,fSub.repos).hold(j,'ระบบสะดุดระหว่างส่ง Meta · ยังผูกแชทเดิมไม่ได้ พักเฉพาะงานนี้เพื่อตรวจหลักฐาน ห้ามส่งซ้ำ');
  fSub.store.cache('production-interrupted-send:'+j.id,{chainId:j.id,requestId:r.id,fingerprint:'prior',at:new Date().toISOString()});
  fSub.store.cache('production-drain:current',{version:1,id:'resolved-stop',kind:'production',stopAt:'2000-01-01T00:00:00.000Z',endAt:'2000-01-01T00:30:00.000Z',controlRevision:1,entries:[{jobId:j.id,revision:j.revision,channelRevision:1,inputHash:'prior',requestId:r.id,stage:'ugc',captionRequestId:null,references:[],outcome:'manual',reason:'ระบบสะดุดระหว่างส่ง Meta · ยังผูกแชทเดิมไม่ได้ พักเฉพาะงานนี้เพื่อตรวจหลักฐาน ห้ามส่งซ้ำ'}]});
  fSub.service.recoverInterrupted();fSub.service.refreshRuns();
  const job=fSub.service.getJob(j.id),req=fSub.store.request(r.id)!;
  assert.equal(job.state,'DEFERRED');assert.equal(req.status,'WAITING');assert.equal(job.checkpoint?.identityBound,true);assert.equal(req.checkpoint?.identityBound,true);
  assert.notEqual(job.error,'ระบบสะดุดระหว่างส่ง Meta · ยังผูกแชทเดิมไม่ได้ พักเฉพาะงานนี้เพื่อตรวจหลักฐาน ห้ามส่งซ้ำ');
  assert.equal(req.checkpoint?.conversationUrl,'https://www.meta.ai/prompt/b6be2228-31c7-49ee-941d-9dc393edd349');
  assert.equal(new ProductionRecovery(fSub.store,fSub.repos).chain(j.id)?.holdReason,undefined);
  assert.equal(fSub.store.cached('production-interrupted-send:'+j.id),undefined);
  const resumed:string[]=[];
  cSub=new ContentCoordinator(fSub.service,createMetaBrokerRunner({transport:{async run(cmd){resumed.push(cmd.requestId+':'+cmd.operation);return {type:'waiting',observation:'no_video',reason:'ยังไม่พบวิดีโอในคำตอบของ Meta',checkpoint:cmd.checkpoint!};},async close(){}}}));
  const pReq=fSub.store.request(fSub.job.operationId!)!;pReq.status='COMPLETED';fSub.store.putRequest(pReq);const pJob=fSub.service.getJob(fSub.job.id);pJob.state='APPROVED';fSub.service.saveJob(pJob);
  await cSub.tick();
  assert.deepEqual(resumed,[r.id+':resume']);
 }finally{await cSub?.stop();fSub.close();}
 const f2=await mixedFixture();let c2:ContentCoordinator|undefined;try{
  f2.service.recoverInterrupted();assert.equal(f2.service.getJob(f2.other.id).state,'BLOCKED');
  c2=new ContentCoordinator(f2.service,createMetaBrokerRunner({transport:{async run(cmd){return {type:'waiting',observation:'no_video',reason:'waiting',checkpoint:cmd.checkpoint!};},async close(){}}}));
  c2.resume(f2.other.id);
  assert.equal(f2.service.getJob(f2.other.id).state,'DEFERRED');
  assert.equal(new ProductionRecovery(f2.store,f2.repos).chain(f2.other.id)?.holdReason,undefined);
  assert.equal(f2.store.cached('production-interrupted-send:'+f2.other.id),undefined);
  assert.equal(f2.store.request(f2.request.id)?.recovery?.manual,true);
  const waitingPeer=f2.service.getJob(f2.job.id);waitingPeer.state='WAITING';waitingPeer.error='Interrupted: recover the existing result before another send';f2.service.saveJob(waitingPeer);
  f2.service.pause(f2.batch.id);
  c2.resume(waitingPeer.id);
  assert.equal(f2.service.getJob(waitingPeer.id).state,'DEFERRED');
  assert.equal(f2.service.getBatch(f2.batch.id).state,'RUNNING');
  const healthySiblingRun=f2.store.runs(f2.batch.id).find(r=>!r.jobIds.includes(waitingPeer.id)&&!r.jobIds.includes(f2.other.id));
  if(healthySiblingRun)assert.equal(healthySiblingRun.state,'RUNNING');
 }finally{await c2?.stop();f2.close();}
});

test('in-flight caption repair finishes through APPROVED even when its bound phone is paused by UploadRecovery',async()=>{
 const f=await fixture(),calls:string[]=[];let coordinator:ContentCoordinator|undefined;try{
  const cp=resultFiles(f);
  const videoAsset=await registerVideo(f.root,f.store,cp.downloadedPath,f.job.id);
  const j=f.service.getJob(f.job.id);
  j.videoAssetId=videoAsset.id;j.technical={technicalPass:true,durationSec:10,width:180,height:320,fps:12,hasAudio:true,sha256:cp.downloadedSha256,issues:[]};j.stage='caption';j.state='QUEUED';delete j.operationId;j.checkpoint=null;
  j.studio={...j.studio!,videoReceivedAt:new Date().toISOString(),videoRequestId:'original-fixture',caption:{text:'bad',characters:3,status:'invalid',error:'missing hashtags',revision:1,repairAttempted:true}};
  f.service.saveJob(j);
  const req=f.store.request('original-fixture')!;req.status='COMPLETED';f.store.putRequest(req);
  const queue=new ProductionQueue(f.store);assert.ok(queue.claim([j],undefined,{productionRecovery:true}));
  const dev=f.q.devices().find(d=>d.value.serial==='PHONE')!;
  f.q.putDevice(dev.revision,{...dev.value,paused:true});
  f.store.cache('android-recovery:phone:PHONE',{serial:'PHONE',revision:1,held:true,pauseRevision:dev.revision+1,reason:'ADB transport service rejected',failedProducts:['1:99'],failedJobs:['other-pkg'],updatedAt:new Date().toISOString()});
  const tags=' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น';
  const validPost='[POST_TEXT]'+'ก'.repeat(145-Array.from(tags).length)+tags+'[/POST_TEXT]';
  coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:{async run(command,emit){
   calls.push(command.stage+':'+command.operation);
   const text=join(command.output,'caption-repaired.txt');
   writeFileSync(text,validPost);
   const out={jobId:j.id,requestId:command.requestId,stage:'caption',prompt:command.prompt,references:command.references,conversationUrl:j.conversationUrl,sendAttempted:true,identityBound:true,completed:true,textPath:text,textSha256:sha256(Buffer.from(validPost))};
   await emit({type:'checkpoint',checkpoint:out});
   return {type:'result',checkpoint:out};
  },async close(){}}}));
  const originalChannel=f.store.channel(j.channelId)!;
  f.store.putChannel({...originalChannel,revision:originalChannel.revision+1,publishingAccountId:'drifted-account'});
  assert.equal(queue.bindingHeld(j,true),true);
  await coordinator.tick();
  assert.deepEqual(calls,[]);
  assert.equal(f.service.getJob(j.id).state,'QUEUED');
  f.store.db.prepare('UPDATE channels SET revision=?,json=? WHERE id=?').run(originalChannel.revision,JSON.stringify(originalChannel),originalChannel.id);
  assert.equal(queue.bindingHeld(j,true),false);
  await coordinator.tick();
  assert.deepEqual(calls,['caption:generate']);
  assert.equal(f.service.getJob(j.id).state,'APPROVED');
  assert.equal(queue.activeClaims().filter(c=>c.jobId===j.id&&!c.releasedAt).length,0);
 }finally{await coordinator?.stop();f.close();}
});





