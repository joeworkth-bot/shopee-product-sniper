import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import filePromises from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage,registerVideo} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {AndroidQueue} from '../src/android/queue.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {ProductionQueue} from '../src/content/production-queue.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {ContentService} from '../src/content/service.js';
import {ContentStore,openContentDatabase} from '../src/content/database.js';
import {createMetaBrokerRunner,type MetaBrokerTransport} from '../src/content/meta-broker.js';
import {prepareDirect,captionCheck} from '../src/content/direct.js';
import {productionJobContext} from '../src/content/production-workspace.js';
import {sha256} from '../src/content/copy-review.js';

async function fixture(){
 const f=contentFixture(),q=new AndroidQueue(f.store),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
 q.putDevice(0,{serial:'PHONE',name:'Fixture',systemPort:8260,paused:false});
 for(const [i,c]of f.store.channels().entries()){
  const channel={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:'PHONE',publishingAccountId:'fixture-'+i};f.store.putChannel(channel);
  q.putBinding(0,{channelId:c.id,channelRevision:channel.revision,serial:'PHONE',accountId:channel.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');
 }
 const p=q.policy();q.setPolicy(p.revision,{...p.value,enabled:true,productionEnabled:true,publishingEnabled:false});
 f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:true,production:true,upload:false}}});
 const batch=startDaily(f.service,'interruption-fixture',new Date().toISOString(),['1:1']);
 for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}
 f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'synthetic fixture only');
 return {...f,q,batch,queue:new ProductionQueue(f.store)};
}

for(const retry of [false,true])test(`pre-send shutdown preserves ${retry?'spent retry':'original'} slot across repeated fresh SQLite recovery`,async()=>{
 const f=await fixture();let coordinator:ContentCoordinator|undefined,db:ReturnType<typeof openContentDatabase>|undefined;
 let count=0,id='',requestId='';
 try{
  if(retry){coordinator=new ContentCoordinator(f.service,async()=>({type:'blocked',beforeSubmission:true,reason:'ordinary fixture connection failure'}));await coordinator.tick();await coordinator.stop();}
  let service=f.service;
  for(let stop=0;stop<2;stop++){
   let entered!:()=>void;const ready=new Promise<void>(resolve=>entered=resolve);
   const transport:MetaBrokerTransport={async run(c,_emit,signal){count++;if(!id){id=c.jobId;requestId=c.requestId;}assert.equal(c.jobId,id);assert.equal(c.requestId,requestId);entered();return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('Meta broker stopped')),{once:true}));},async close(){}};
   coordinator=new ContentCoordinator(service,createMetaBrokerRunner({transport}));const tick=coordinator.tick();await Promise.race([ready,tick.then(()=>{throw Error('Fixture did not dispatch: '+coordinator!.ownershipError);})]);await Promise.all([coordinator.stop(),tick]);
   const recovery=new ProductionRecovery(service.store,f.repos);assert.equal(recovery.chain(id)!.retriesUsed,retry?1:0);assert.equal(recovery.chain(id)!.state,'active');assert.equal(recovery.status().consecutiveFailures,0);
   db?.close();db=openContentDatabase(f.root);const store=new ContentStore(db);service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();service.refreshRuns();
   assert.equal(service.getJob(id).id,id);assert.equal(service.getJob(id).operationId,requestId);assert.equal(service.getJob(id).submissions,0);assert.notEqual(service.getBatchState(f.batch.id),'PAUSED');
  }
  assert.equal(count,2);assert.equal(service.store.jobs(f.batch.id).filter(j=>j.channelId===service.getJob(id).channelId&&j.product.itemId==='1').length,retry?2:1);
  const finish:MetaBrokerTransport={async run(c,emit){assert.equal(c.operation,'generate');assert.equal(c.jobId,id);assert.equal(c.requestId,requestId);
   mkdirSync(c.output,{recursive:true});const video=join(c.output,'original.mp4'),text=join(c.output,'original.txt');
   execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=180x320:r=12','-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',video],{windowsHide:true,timeout:30000});
   writeFileSync(text,'[POST_TEXT]'+'ก'.repeat(102)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น[/POST_TEXT]');
   const cp={jobId:id,requestId,stage:c.stage,prompt:c.prompt,references:c.references,sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/'+requestId};await emit({type:'submitting',checkpoint:cp});
   return {type:'result',checkpoint:{...cp,completed:true,downloadedPath:video,downloadedSha256:sha256(readFileSync(video)),textPath:text,textSha256:sha256(readFileSync(text))}};
  },async close(){}};
  coordinator=new ContentCoordinator(service,createMetaBrokerRunner({transport:finish}));await coordinator.tick();
  assert.equal(service.getJob(id).state,'APPROVED');assert.equal(new ProductionRecovery(service.store,f.repos).chain(id)!.retriesUsed,retry?1:0);assert.equal(service.store.packages().length,1);assert.ok(existsSync(join(f.root,'channels',service.getJob(id).channelId,f.batch.localDate,'ready',id,'video.mp4')));
 }finally{await coordinator?.stop();db?.close();f.close();}
});

for(const fault of ['busy','publish'] as const)test(`local ${fault} failures retain verified media and finish the original package without spending retries`,async()=>{
 const f=await fixture(),originalRead=fs.readFileSync,originalRename=filePromises.rename;let inject=false;
 try{
  const claim=f.queue.claim(f.store.jobs(f.batch.id),undefined,{productionRecovery:true})!,job=f.service.getJob(claim.jobId);await prepareDirect(f.service,job);
  const file=join(f.root,'synthetic-completed.mp4');writeFileSync(file,'synthetic verified media');const asset=await registerVideo(f.root,f.store,file,job.id);
  job.videoAssetId=asset.id;job.technical={technicalPass:true,sha256:asset.sha256,duration:10};job.studio!.caption={...job.studio!.caption,...captionCheck('ก'.repeat(102)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น'),revision:2};assert.equal(job.studio!.caption.status,'valid');job.plan.caption=job.studio!.caption.text;job.state='NEEDS_REVIEW';f.service.saveJob(job);
  const base=join(f.root,'channels',job.channelId,f.batch.localDate);mkdirSync(base,{recursive:true});
  if(fault==='publish'){inject=true;filePromises.rename=async(from,to)=>{if(inject&&String(to).includes(join(base,'ready')))throw Object.assign(Error('temporary rename lock'),{code:'EBUSY'});return originalRename(from,to);};syncBuiltinESMExports();}
  else{inject=true;const exact=f.store.asset(job.channel.presenterAssetId!)!.path;fs.readFileSync=((path,...args)=>{if(inject&&String(path)===exact)throw Object.assign(Error('temporary file busy'),{code:'EBUSY'});return Reflect.apply(originalRead,fs,[path,...args]);}) as typeof fs.readFileSync;syncBuiltinESMExports();}
  const recovery=new ProductionRecovery(f.store,f.repos);
  for(let n=0;n<3;n++){
   const service=new ContentService(f.root,f.store,f.repos,f.selection);await service.releaseCompleted();
   assert.equal(recovery.chain(job.id)!.retriesUsed,0);assert.equal(recovery.status().consecutiveFailures,0);assert.notEqual(service.getJob(job.id).state,'FAILED');
   // Skip only the local delay, never a production retry or safety fence.
   const chain=recovery.chain(job.id)!;chain.releaseAfter='2000-01-01T00:00:00.000Z';f.store.cache('production-recovery:chain:'+chain.id,chain);
  }
  inject=false;
  const service=new ContentService(f.root,f.store,f.repos,f.selection);await service.releaseCompleted();
  assert.equal(service.getJob(job.id).state,'APPROVED');assert.equal(recovery.chain(job.id)!.state,'succeeded');assert.equal(recovery.chain(job.id)!.retriesUsed,0);assert.equal(f.store.packages().length,1);assert.ok(existsSync(join(base,'ready',job.id,'package.json')));assert.equal(readFileSync(file,'utf8'),'synthetic verified media');assert.equal(f.store.requests().length,0);
 }finally{fs.readFileSync=originalRead;filePromises.rename=originalRename;syncBuiltinESMExports();f.close();}
});

test('changed physical reference holds without provider, product failure, budget change or false running status',async()=>{
 const f=await fixture();let calls=0;const coordinator=new ContentCoordinator(f.service,async()=>{calls++;throw Error('Provider must not run');});
 try{const job=f.service.getJob(f.batch.jobs[0]!.id);await prepareDirect(f.service,job);f.service.saveJob(job);writeFileSync(f.store.asset(job.channel.presenterAssetId!)!.path,'changed reference');await coordinator.tick();await coordinator.tick();const r=new ProductionRecovery(f.store,f.repos);assert.equal(calls,0);assert.equal(r.chain(job.id)!.retriesUsed,0);assert.notEqual(r.chain(job.id)!.state,'failed');assert.equal(r.status().consecutiveFailures,0);assert.equal(productionJobContext(f.service,f.service.getJob(job.id)).publicStatus,'ATTENTION');assert.equal(f.store.cached('permanent-failure:'+job.channelId+':1:1'),undefined);}finally{await coordinator.stop();f.close();}
});

test('existing exhausted terminal chain and permanent fence are never refunded or revived by recovery',async()=>{
 const f=await fixture();try{
  const job=f.service.getJob(f.batch.jobs[0]!.id),r=new ProductionRecovery(f.store,f.repos);job.state='NEEDS_FIX';job.error='ordinary failure';f.service.saveJob(job);r.admit(job);r.reserveRetry(job,'preparation');r.activateSameJob(job.id);r.failed(job,'ordinary failure');
  const before=f.store.job(job.id),chain=r.chain(job.id),fence=f.store.cached('permanent-failure:'+job.channelId+':1:1');
  f.service.recoverInterrupted();await f.service.releaseCompleted();await new ContentCoordinator(f.service,async()=>{throw Error('Historical failed work must never execute');}).tick();
  assert.deepEqual(f.store.job(job.id),before);assert.deepEqual(r.chain(job.id),chain);assert.deepEqual(f.store.cached('permanent-failure:'+job.channelId+':1:1'),fence);assert.equal(r.chain(job.id)!.retriesUsed,1);
 }finally{f.close();}
});

for(const guard of ['none','alive','changed','physical-send','pause','account'] as const)test(`crash replay preserves pre-ACK identity and ${guard} guard without spending or refunding retries`,async()=>{
 const f=await fixture(),db=openContentDatabase(f.root);let coordinator:ContentCoordinator|undefined;try{
  const claim=f.queue.claim(f.store.jobs(f.batch.id),undefined,{productionRecovery:true})!,job=f.service.getJob(claim.jobId);await prepareDirect(f.service,job);
  job.operationId='crash-original-request';job.state='SUBMITTING';job.checkpoint={jobId:job.id,requestId:job.operationId,stage:job.stage,prompt:job.plan.videoPrompt,sendAttempted:false};f.service.saveJob(job);
  f.store.putRequest({id:job.operationId,jobId:job.id,stage:job.stage,status:'SUBMITTING',attempt:1,promptHash:sha256(job.plan.videoPrompt),checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt});
  const r=new ProductionRecovery(f.store,f.repos);r.beginExecution(job);
  const marker=f.store.cached<Record<string,unknown>>('production-execution:'+job.id)!;marker.ownerPid=guard==='alive'?process.pid:2_000_000_000;f.store.cache('production-execution:'+job.id,marker);
  if(guard==='changed'){const request=f.store.request(job.operationId)!;request.promptHash='unrelated-fingerprint';f.store.putRequest(request);}
  if(guard==='physical-send'){const output=f.service.outputPath(job);mkdirSync(output,{recursive:true});writeFileSync(join(output,'ugc-checkpoint.json'),JSON.stringify({...job.checkpoint,sendAttempted:true}));}
  if(guard==='pause')f.service.pause(job.batchId);
  if(guard==='account'){const request=f.store.request(job.operationId)!;request.recovery={scope:'account',checks:0,exhausted:true,manual:false,nextCheckAt:null,reason:'Session requires inspection'};f.store.putRequest(request);}
  const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();
  let calls=0;coordinator=new ContentCoordinator(service,async()=>{calls++;return {type:'waiting'};});
  if(guard==='none'){assert.equal(service.getJob(job.id).state,'QUEUED');assert.equal(store.request(job.operationId)!.status,'RESERVED');}
  else{await coordinator.tick();assert.equal(calls,0);if(guard==='pause')assert.equal(service.getBatchState(job.batchId),'PAUSED');else assert.notEqual(service.getJob(job.id).state,'QUEUED');}
  assert.equal(r.chain(job.id)!.retriesUsed,0);assert.equal(r.chain(job.id)!.activeJobId,job.id);assert.equal(store.requests().length,1);
 }finally{await coordinator?.stop();db.close();f.close();}
});

test('a held completed receipt stays held across fresh startup and never auto-accepts or rewrites its error',async()=>{
 const f=await fixture(),db=openContentDatabase(f.root);let coordinator:ContentCoordinator|undefined;try{
  const claim=f.queue.claim(f.store.jobs(f.batch.id),undefined,{productionRecovery:true})!,job=f.service.getJob(claim.jobId);await prepareDirect(f.service,job);
  job.operationId='held-completed-request';job.submissions=1;job.checkpoint={jobId:job.id,requestId:job.operationId,stage:job.stage,prompt:job.plan.videoPrompt,sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/held-completed-request',completed:true,textPath:'held-fixture-result.txt'};job.conversationUrl=String(job.checkpoint.conversationUrl);job.state='SUBMITTED';f.service.saveJob(job);
  f.store.putRequest({id:job.operationId,jobId:job.id,stage:job.stage,status:'COMPLETED',attempt:1,promptHash:sha256(job.plan.videoPrompt),checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt});
  new ProductionRecovery(f.store,f.repos).hold(job,'Inspect exact frozen input before acceptance');const before=f.store.job(job.id);
  const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();coordinator=new ContentCoordinator(service,async()=>{throw Error('Held result must not invoke Meta');});await coordinator.tick();
  assert.deepEqual(store.job(job.id),before);assert.equal(store.packages().length,0);assert.equal(productionJobContext(service,service.getJob(job.id)).publicStatus,'ATTENTION');
 }finally{await coordinator?.stop();db.close();f.close();}
});

test('structured Meta input safety rejection retains the original spent slot without finalizing or retrying',async()=>{
 const f=await fixture();let calls=0,id='';const transport:MetaBrokerTransport={async run(c){calls++;id=c.jobId;return {type:'blocked',code:'META_INPUT',beforeSubmission:true,reason:'Original video conversation changed; no caption sent',checkpoint:{...c.checkpoint,blockedCode:'META_INPUT'}};},async close(){}};
 const coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport}));try{await coordinator.tick();await coordinator.tick();const r=new ProductionRecovery(f.store,f.repos);assert.equal(calls,1);assert.equal(r.chain(id)!.state,'active');assert.equal(r.chain(id)!.retriesUsed,0);assert.equal(r.status().issues.length,0);assert.equal(productionJobContext(f.service,f.service.getJob(id)).publicStatus,'ATTENTION');}finally{await coordinator.stop();f.close();}
});
