import test from 'node:test';
import assert from 'node:assert/strict';
import {createApiServer} from '../src/api/server.js';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily,dailyCarriedProducts} from '../src/content/daily.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import type {MetaRunner} from '../src/content/meta-runner.js';
import {AndroidQueue} from '../src/android/queue.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {failWorkPermanently} from '../src/content/permanent-failure.js';
import {knownUnsent,prepareProductData} from '../src/content/product-data.js';
import {ContentInventory} from '../src/android/inventory.js';
import {AndroidPublishingRuntime} from '../src/android/publisher.js';
import {registerAndroidRoutes} from '../src/android/routes.js';
import Fastify from 'fastify';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ContentStore,openContentDatabase} from '../src/content/database.js';
import {ContentService} from '../src/content/service.js';
import {bangkokDate} from '../src/core/use-events.js';
import {rolloverDailyProduction} from '../src/content/daily-rollover.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {dailyProductSetPlan} from '../src/content/daily-product-set-plan.js';
import {productionWorkspace} from '../src/content/production-workspace.js';

test('daily scheduler carries unfinished prior-day production as one clean job for today',async()=>{
 const f=contentFixture(),token='rollover-scheduler-fixture-token-32';
 const batch=f.service.createBatch('rollover-fixture'),job=batch.jobs[0]!,today=bangkokDate(new Date().toISOString());
 batch.localDate='2000-01-01';batch.state='RUNNING';f.store.putBatch(batch);
 job.state='PREPARING';job.stage='ugc';job.runId='rollover-fixture-run';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);
 f.store.putRun({id:job.runId,batchId:batch.id,kind:'produce',jobIds:[job.id],state:'RUNNING',createdAt:job.createdAt});
 f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:false,production:false,upload:false}}});
 f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});let db:ReturnType<typeof openContentDatabase>|undefined;
 try{
  await api.ready();await new Promise(resolve=>setTimeout(resolve,3500));db=openContentDatabase(f.root);const store=new ContentStore(db);
  const fresh=store.db.prepare("SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND j.channel_id=? AND j.product_id=? AND j.state IN ('PREPARING','QUEUED')").all(today,job.channelId,job.product.shopId+':'+job.product.itemId) as {id:string}[];
  assert.equal(fresh.length,1,'unfinished prior-day product/channel should be queued once for today');
  const next=store.job(fresh[0]!.id)!;assert.notEqual(next.id,job.id);assert.equal(next.submissions,0);assert.equal(next.checkpoint,null);assert.equal(next.operationId,undefined);
 }finally{db?.close();await api.close();f.close();}
});


test('rollover isolates the unknown request, uses the current retry policy and replays without duplicates',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),date=bangkokDate(at),batch=f.service.createBatch('unknown-rollover'),job=batch.jobs[0]!;
  batch.localDate='2000-01-01';batch.state='RUNNING';f.store.putBatch(batch);
  job.state='DEFERRED';job.stage='ugc';job.operationId='original-unknown';job.submissions=1;job.checkpoint={jobId:job.id,requestId:job.operationId,stage:'ugc',sendAttempted:true};job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);
  const request={id:job.operationId,jobId:job.id,stage:'ugc' as const,attempt:1,status:'WAITING' as const,promptHash:'fixture',checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt};f.store.putRequest(request);
  const recovery=new ProductionRecovery(f.store,f.repos);recovery.setPolicy(1,{maxRetries:2,failureLimit:4},'custom-policy');recovery.admit(job,at);
  assert.equal(rolloverDailyProduction(f.service,at),true);
  const audit=f.store.cached<{original:typeof job;requests:Array<typeof request>;newJobId:string;providerOutcome:string}>('production-rollover:job:'+job.id)!;
  assert.deepEqual(audit.requests,[request]);assert.equal(audit.providerOutcome,'unknown');assert.equal(f.store.request(request.id)!.status,'BLOCKED');assert.equal(f.store.job(job.id)!.state,'CANCELLED');
  const next=f.store.job(audit.newJobId)!;assert.equal(f.store.batch(next.batchId)!.localDate,date);assert.equal(next.state,'PREPARING');assert.equal(next.submissions,0);assert.equal(next.checkpoint,null);assert.equal(next.operationId,undefined);
  const workspace=productionWorkspace(f.service,{day:date,limit:50},at);assert.equal(workspace.rollover?.requeued,1);assert.equal(workspace.rollover?.unknownAttempts,1);assert.deepEqual(workspace.rows.find(row=>row.id===next.id)?.rolloverOriginalIds,[job.id]);
  const chain=recovery.admit(next,at)!;assert.equal(chain.maxRetries,2);assert.equal(chain.failureLimit,4);assert.equal(chain.retriesUsed,0);assert.notEqual(chain.id,recovery.chain(job.id)!.id);
  const count=f.store.db.prepare('SELECT count(*) n FROM jobs').get();assert.equal(rolloverDailyProduction(f.service,at),true);assert.deepEqual(f.store.db.prepare('SELECT count(*) n FROM jobs').get(),count);
  assert.equal(dailyProductSetPlan(f.service,at).channels.find(c=>c.channelId===job.channelId)!.carryoverCount>=1,true);
 }finally{f.close();}
});

test('rollover waits for active ownership or package evidence without freezing a partial day',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),batch=f.service.createBatch('rollover-busy'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);
  const release=f.service.claimJobOperation(job.id);assert.equal(rolloverDailyProduction(f.service,at),false);release();
  assert.equal(f.store.cached('production-rollover:'+bangkokDate(at)),undefined);assert.equal(dailyProductSetPlan(f.service,at).frozenCarryover,false);assert.equal(f.store.job(job.id)!.state,'PREPARING');
  f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run('fixture-partial-package',job.id,'{}');assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(job.id)!.state,'PREPARING');
 }finally{f.close();}
});


test('a rolled-over request starts a fresh adaptive receive cycle and configured retry chain',async()=>{
 const f=contentFixture(),calls:string[]=[];let coordinator:ContentCoordinator|undefined;
 try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
  const q=new AndroidQueue(f.store);q.putDevice(0,{serial:'P23PHONE',name:'Fixture',systemPort:8261,paused:false});for(const [i,c] of f.store.channels().entries()){const channel={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:'P23PHONE',publishingAccountId:'rollover-'+i};f.store.putChannel(channel);q.putBinding(0,{channelId:c.id,channelRevision:channel.revision,serial:'P23PHONE',accountId:channel.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');}q.setPolicy(1,{...q.policy().value,enabled:true,productionEnabled:true,publishingEnabled:false});f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:false,production:true,upload:false}}});
  f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
  const batch=startDaily(f.service,'rollover-real-flow',new Date().toISOString(),['1:1']);batch.localDate='2000-01-01';f.store.putBatch(batch);f.store.db.prepare('DELETE FROM meta_cache WHERE key IN (?,?)').run('production-rollover:'+bangkokDate(new Date().toISOString()),'daily-product-set-carryover:'+bangkokDate(new Date().toISOString()));
  for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}
  const old=f.service.getJob(batch.jobs[0]!.id);old.operationId='unknown-original';old.state='DEFERRED';old.submissions=1;old.checkpoint={jobId:old.id,requestId:old.operationId,stage:'ugc',sendAttempted:true};f.service.saveJob(old);
  f.store.putRequest({id:old.operationId,jobId:old.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:'fixture',checkpoint:old.checkpoint,createdAt:old.createdAt,updatedAt:old.updatedAt});
  const recovery=new ProductionRecovery(f.store,f.repos);recovery.setPolicy(1,{maxRetries:2,failureLimit:4},'rollover-policy');recovery.admit(old);
  assert.equal(rolloverDailyProduction(f.service),true);
  coordinator=new ContentCoordinator(f.service,async(command,event)=>{calls.push(command.requestId);assert.equal(command.operation,'generate');assert.notEqual(command.requestId,old.operationId);assert.deepEqual(f.store.request(command.requestId)!.receivePolicy,{version:'adaptive-v1',deadlineSeconds:600});const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,prompt:command.prompt,sendAttempted:true,submittedAt:Date.now()/1000};event({type:'submitting',checkpoint});return {type:'waiting',checkpoint,reason:'fixture pending',observation:'no_video'};});
  for(let i=0;i<3&&!calls.length;i++)await coordinator.tick();assert.equal(calls.length,1,'rollover job must actually reach normal provider admission');
  const request=f.store.request(calls[0]!)!;assert.equal(Date.parse(request.recovery!.windowDeadline!)-Date.parse(request.recovery!.windowStartedAt!),600000);assert.equal(recovery.chain(request.jobId)!.maxRetries,2);assert.equal(recovery.chain(request.jobId)!.failureLimit,4);assert.equal(f.store.request('unknown-original')!.status,'BLOCKED');
  request.recovery={...request.recovery!,windowStartedAt:'2000-01-01T00:00:00.000Z',windowDeadline:'2000-01-01T00:10:00.000Z',exhausted:true,nextCheckAt:null};f.store.putRequest(request);
  for(let i=0;i<5&&calls.length<2;i++)await coordinator.tick();assert.equal(calls.length,2,'remaining configured retry starts a new attempt');assert.notEqual(calls[0],calls[1]);const retry=f.store.request(calls[1]!)!;assert.equal(Date.parse(retry.recovery!.windowDeadline!)-Date.parse(retry.recovery!.windowStartedAt!),600000);assert.equal(recovery.chain(retry.jobId)!.retriesUsed,1);

 }finally{await coordinator?.stop();f.close();}
});


test('the same product and channel across prior days is requeued only once',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),batch=f.service.createBatch('duplicate-rollover'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);
  const batch2={...batch,id:'older-duplicate-batch',localDate:'2000-01-02',jobs:[]};f.store.putBatch(batch2);const duplicate={...structuredClone(job),id:'older-duplicate-job',batchId:batch2.id};f.store.putJob(duplicate);
  assert.equal(rolloverDailyProduction(f.service,at),true);
  const rows=f.store.db.prepare("SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND j.channel_id=? AND j.product_id=? AND j.state='PREPARING'").all(bangkokDate(at),job.channelId,job.product.shopId+':'+job.product.itemId);assert.equal(rows.length,1);
  assert.equal(f.store.job(job.id)!.state,'CANCELLED');assert.equal(f.store.job(duplicate.id)!.state,'CANCELLED');
 }finally{f.close();}
});


test('rollover reuses an already admitted current-day product/channel',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),date=bangkokDate(at),batch=f.service.createBatch('already-today'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);
  const currentBatch={...batch,id:'current-day-batch',localDate:date,jobs:[]};f.store.putBatch(currentBatch);const current={...structuredClone(job),id:'current-day-job',batchId:currentBatch.id,stage:'ugc' as const,plan:{script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''},planLocked:false,runId:'current-run'};delete current.promptTemplates;f.store.putJob(current);f.store.putRun({id:'current-run',batchId:currentBatch.id,kind:'produce',jobIds:[current.id],state:'RUNNING',createdAt:at});
  assert.equal(rolloverDailyProduction(f.service,at),true);
  const rows=f.store.db.prepare("SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND j.channel_id=? AND j.product_id=? AND j.state='PREPARING'").all(date,job.channelId,job.product.shopId+':'+job.product.itemId);assert.deepEqual(rows,[{id:current.id}]);assert.equal(f.store.job(job.id)!.state,'CANCELLED');
 }finally{f.close();}
});

test('rollover rejects a current-day reused job carrying old conversation or caption',()=>{
 for(const field of ['conversationUrl','caption','promptHash'] as const){const f=contentFixture();try{const at=new Date().toISOString(),batch=f.service.createBatch('dirty-today-'+field),old=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);old.state='PREPARING';old.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(old);const today={...batch,id:'dirty-batch',localDate:bangkokDate(at),jobs:[]};f.store.putBatch(today);const next={...structuredClone(old),id:'dirty-job',batchId:today.id,stage:'ugc' as const,plan:{script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''},planLocked:false,runId:'dirty-run'};delete next.promptTemplates;f.store.putRun({id:'dirty-run',batchId:today.id,kind:'produce',jobIds:[next.id],state:'RUNNING',createdAt:at});if(field==='conversationUrl')next.conversationUrl='https://www.meta.ai/prompt/old';else if(field==='caption')next.studio!.caption.text='stale result';else next.studio!.promptHash='stale';f.store.putJob(next);assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(old.id)!.state,'PREPARING');}finally{f.close();}}
});

test('rollover refuses reused work without its matching run or with a different destination',()=>{
 for(const fault of ['missing-run','wrong-run','binding','workflow','membership','paused-batch','hidden','chain','preparing'] as const){const f=contentFixture();try{const at=new Date().toISOString(),batch=f.service.createBatch('reused-'+fault),old=batch.jobs[0]!;batch.localDate='2000-01-01';if(fault==='paused-batch')batch.state='PAUSED';f.store.putBatch(batch);old.state='PREPARING';old.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(old);const today={...batch,id:'reuse-batch',localDate:bangkokDate(at),jobs:[]};f.store.putBatch(today);const next={...structuredClone(old),id:'reuse-job',batchId:today.id,stage:'ugc' as const,plan:{script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''},planLocked:false,runId:'reuse-run'};delete next.promptTemplates;if(fault==='workflow')Object.assign(next.studio!,{workflow:'legacy'});if(fault==='membership'){f.repos.dailyItems.contains=()=>true;f.repos.dailyItems.listForSet=()=>[];}if(fault==='binding')next.channel={...next.channel,deviceId:'other-phone'};f.store.putJob(next);if(fault==='hidden')f.store.cache('workspace-reset-hidden:'+next.id,true);if(fault==='chain')new ProductionRecovery(f.store,f.repos).admit(next,at);if(fault==='preparing')f.service.preparing.add(today.id);if(fault!=='missing-run')f.store.putRun({id:'reuse-run',batchId:today.id,kind:'produce',jobIds:fault==='wrong-run'?[]:[next.id],state:'RUNNING',createdAt:at});assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(old.id)!.state,'PREPARING');}finally{f.close();}}
});


test('manual daily admission cannot fill while prior-day work has an active owner',async()=>{
 const f=contentFixture();try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:presenter.id});}
  const old=startDaily(f.service,'prior-owned-batch',new Date().toISOString(),['1:1']);old.localDate='2000-01-01';f.store.putBatch(old);f.store.db.prepare('DELETE FROM meta_cache WHERE key IN (?,?)').run('production-rollover:'+bangkokDate(new Date().toISOString()),'daily-product-set-carryover:'+bangkokDate(new Date().toISOString()));const j=f.service.getJob(old.jobs[0]!.id),release=f.service.claimJobOperation(j.id);
  try{assert.throws(()=>startDaily(f.service,'new-day-admission',new Date().toISOString(),['1:2']),/จัดการงานค้าง/);}finally{release();}
  assert.equal(f.store.job(j.id)!.state,'PREPARING');
 }finally{f.close();}
});


test('rollover retains permanent failures, accepted Library packages and an explicitly paused run',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),batch=f.service.createBatch('classify-rollover');batch.localDate='2000-01-01';batch.state='RUNNING';f.store.putBatch(batch);
  const [failed,accepted,paused]=batch.jobs;assert.ok(failed&&accepted&&paused);
  for(const job of [failed,accepted,paused])job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};
  failed.state='BLOCKED';f.store.putJob(failed);failWorkPermanently(f.store,failed.id,failed.updatedAt,'production','terminal fixture',at);
  accepted.state='APPROVED';accepted.videoAssetId='accepted-video';accepted.technical={technicalPass:true,sha256:'f'.repeat(64)};f.store.putJob(accepted);f.store.putAsset({id:'accepted-video',role:'video',path:'fixture-video.mp4',mime:'video/mp4',sha256:'f'.repeat(64),bytes:1,jobId:accepted.id});
  f.store.putPackage({schemaVersion:1,id:'accepted-package',jobId:accepted.id,batchId:batch.id,channelId:accepted.channelId,revision:accepted.revision,localDate:batch.localDate,platform:'shopee_video',publicationKey:'accepted-package',video:{file:'video.mp4',sha256:'f'.repeat(64),duration:10},product:{shopId:accepted.product.shopId,itemId:accepted.product.itemId,title:accepted.product.title,url:accepted.product.productUrl},caption:'fixture',release:{kind:'automatic',at},target:{deviceId:null,accountId:null},status:'READY'});
  paused.state='PREPARING';paused.runId='paused-rollover-run';f.store.putJob(paused);f.store.putRun({id:paused.runId,batchId:batch.id,kind:'produce',jobIds:[paused.id],state:'PAUSED',createdAt:at});
  assert.equal(rolloverDailyProduction(f.service,at),true);
  assert.equal(f.store.job(failed.id)!.state,'FAILED');assert.equal(f.store.job(accepted.id)!.state,'APPROVED');assert.equal(f.store.packages()[0]!.status,'READY');assert.equal(f.store.cached('production-rollover:job:'+failed.id),undefined);assert.equal(f.store.cached('production-rollover:job:'+accepted.id),undefined);
  const audit=f.store.cached<{newJobId:string}>('production-rollover:job:'+paused.id)!;const next=f.store.job(audit.newJobId)!;assert.equal(f.store.run(next.runId!)!.state,'PAUSED');assert.equal(next.state,'PREPARING');
 }finally{f.close();}
});


test('an old account broker is closed before new-day generation after an unknown original',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-25T04:00:00Z')});const f=contentFixture(),actions:string[]=[];let coordinator:ContentCoordinator|undefined;
 try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product'),q=new AndroidQueue(f.store);q.putDevice(0,{serial:'BROKERP23',name:'Fixture',systemPort:8262,paused:false});
  for(const [i,c] of f.store.channels().entries()){const channel={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:'BROKERP23',publishingAccountId:'rollover-'+i};f.store.putChannel(channel);q.putBinding(0,{channelId:c.id,channelRevision:channel.revision,serial:'BROKERP23',accountId:channel.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');}q.setPolicy(1,{...q.policy().value,enabled:true,productionEnabled:true,publishingEnabled:false});f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:false,production:true,upload:false}}});
  f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');const batch=startDaily(f.service,'broker-rollover',new Date().toISOString(),['1:1']);for(const job of batch.jobs){job.product.productAssetId=product.id;f.service.saveJob(job);}
  let runnerNo=0;const factory=()=>{const no=++runnerNo;const runner:MetaRunner=async(command,event)=>{actions.push('send:'+no+':'+command.requestId);const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,prompt:command.prompt,sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/'+command.requestId,submittedAt:Date.now()/1000};event({type:'submitted',checkpoint});return {type:'waiting',checkpoint,reason:'fixture pending',observation:'no_video'};};runner.accountBroker=true;runner.close=async()=>{actions.push('close:'+no);};return runner;};
  coordinator=new ContentCoordinator(f.service,factory(),{runnerFactory:factory});await coordinator.tick();assert.equal(actions.filter(a=>a.startsWith('send:')).length,1);
  t.mock.timers.setTime(Date.parse('2026-10-26T04:00:00Z'));await coordinator.tick();const second=actions.findIndex((a,i)=>i>0&&a.startsWith('send:'));assert.ok(second>0,'new day must submit a fresh request');assert.ok(actions.slice(0,second).includes('close:1'),'old broker must close before a replacement request');
 }finally{await coordinator?.stop();f.close();}
});


test('a current-day rollover pair stays protected from subsequent daily refill',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),batch=f.service.createBatch('rollover-refill-identity'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);
  for(const peer of batch.jobs.filter(x=>x.id!==job.id)){peer.state='CANCELLED';f.store.putJob(peer);}job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);
  assert.equal(rolloverDailyProduction(f.service,at),true);const key=job.product.shopId+':'+job.product.itemId,carried=dailyCarriedProducts(f.service,f.selection.read(at),at);assert.ok(carried.includes(key),'daily admission must not re-create a rolled-over product');
 }finally{f.close();}
});


test('a broker close failure holds rollover without releasing the owner or sending again',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-25T04:00:00Z')});const f=contentFixture(),actions:string[]=[];let coordinator:ContentCoordinator|undefined;
 try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product'),q=new AndroidQueue(f.store);q.putDevice(0,{serial:'BROKERP23',name:'Fixture',systemPort:8262,paused:false});
  for(const [i,c] of f.store.channels().entries()){const channel={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:'BROKERP23',publishingAccountId:'rollover-'+i};f.store.putChannel(channel);q.putBinding(0,{channelId:c.id,channelRevision:channel.revision,serial:'BROKERP23',accountId:channel.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');}q.setPolicy(1,{...q.policy().value,enabled:true,productionEnabled:true,publishingEnabled:false});f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:false,production:true,upload:false}}});
  f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');const batch=startDaily(f.service,'broker-rollover',new Date().toISOString(),['1:1']);for(const job of batch.jobs){job.product.productAssetId=product.id;f.service.saveJob(job);}
  let runnerNo=0;const factory=()=>{const no=++runnerNo;const runner:MetaRunner=async(command,event)=>{actions.push('send:'+no+':'+command.requestId);const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,prompt:command.prompt,sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/'+command.requestId,submittedAt:Date.now()/1000};event({type:'submitted',checkpoint});return {type:'waiting',checkpoint,reason:'fixture pending',observation:'no_video'};};runner.accountBroker=true;runner.close=async()=>{actions.push('close:'+no);if(no===1&&actions.filter(a=>a==='close:1').length===1)throw Error('fixture broker close failed');};return runner;};
  coordinator=new ContentCoordinator(f.service,factory(),{runnerFactory:factory});await coordinator.tick();assert.equal(actions.filter(a=>a.startsWith('send:')).length,1);
  t.mock.timers.setTime(Date.parse('2026-10-26T04:00:00Z'));await coordinator.tick();assert.match(coordinator.ownershipError??'',/fixture broker close failed/);await coordinator.tick();assert.equal(actions.filter(a=>a.startsWith('send:')).length,1);assert.equal(actions.filter(a=>a==='close:1').length,1);
 }finally{await coordinator?.stop();f.close();}
});



test('startup classifies prior-day work before local package release',async t=>{
 const f=contentFixture(),token='startup-rollover-fixture-token-32',states:string[]=[];let api:ReturnType<typeof createApiServer>|undefined;
 try{
  const batch=f.service.createBatch('startup-order'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);f.contentDb.close();
  t.mock.method(ContentService.prototype,'releaseCompleted',async function(this:ContentService){states.push(this.store.job(job.id)!.state);});
  api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});await api.ready();assert.deepEqual(states,['CANCELLED']);
 }finally{await api?.close();f.close();}
});


test('rollover cannot replace old work with an in-flight current-day request',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),date=bangkokDate(at),batch=f.service.createBatch('old-with-inflight'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);
  const currentBatch={...batch,id:'inflight-current-batch',localDate:date,jobs:[]};f.store.putBatch(currentBatch);const current={...structuredClone(job),id:'inflight-current-job',batchId:currentBatch.id,state:'DEFERRED' as const,submissions:1,operationId:'inflight-current-request',checkpoint:{sendAttempted:true}};f.store.putJob(current);
  assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(job.id)!.state,'PREPARING');assert.deepEqual(f.store.job(current.id),current);assert.equal(f.store.cached('production-rollover:'+date),undefined);
 }finally{f.close();}
});

test('rollover refuses changed phone or account binding for existing work',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),batch=f.service.createBatch('rollover-binding'),job=batch.jobs[0]!,channel=f.store.channel(job.channelId)!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='BLOCKED';job.error='account mismatch';job.channel={...job.channel,deviceId:'OLDPHONE',publishingAccountId:'old-account'};job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'NEWPHONE',publishingAccountId:'new-account'});
  assert.equal(rolloverDailyProduction(f.service,at),false);assert.deepEqual(f.store.job(job.id),job);assert.equal(f.store.cached('production-rollover:'+bangkokDate(at)),undefined);
 }finally{f.close();}
});


test('rollover keeps a reference or identity safety hold instead of clearing it',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),batch=f.service.createBatch('rollover-hold'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='BLOCKED';job.error='reference hash conflict';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);const recovery=new ProductionRecovery(f.store,f.repos);recovery.admit(job,at);recovery.hold(job,'reference hash conflict');const before=structuredClone(recovery.chain(job.id));assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(job.id)!.state,'BLOCKED');assert.deepEqual(recovery.chain(job.id),before);}finally{f.close();}
});

test('manual daily start does not duplicate a rolled-over product and channel',async()=>{
 const f=contentFixture();try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels()){const {id,revision,updatedAt,...value}=c;f.service.updateChannel(id,revision,{...value,presenterAssetId:presenter.id});}
  const batch=f.service.createBatch('manual-duplicate'),job=batch.jobs[0]!;batch.localDate='2000-01-01';batch.dailySetId='older-set';f.store.db.prepare('UPDATE batches SET daily_set_id=?,json=? WHERE id=?').run(batch.dailySetId,JSON.stringify({...batch,jobs:[]}),batch.id);
  for(const peer of batch.jobs.filter(j=>j.product.itemId===job.product.itemId&&j.id!==job.id)){peer.state='CANCELLED';f.store.putJob(peer);}
  job.state='PREPARING';job.stage='ugc';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);const at=new Date().toISOString(),key=job.product.shopId+':'+job.product.itemId;assert.equal(rolloverDailyProduction(f.service,at),true);
  try{startDaily(f.service,'manual-new-day',at,[key],[job.channelId]);}catch(error){assert.match(String(error),/ไม่มีงานใหม่|งานค้าง/);}
  const rows=f.store.db.prepare("SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.channel_id=? AND j.product_id=? AND j.state IN ('PREPARING','QUEUED')").all(job.channelId,key);assert.equal(rows.length,1);
 }finally{f.close();}
});


test('coordinator timer classifies a day boundary before releasing old media',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-25T04:00:00Z')});const f=contentFixture(),states:string[]=[];let coordinator:ContentCoordinator|undefined;
 try{const batch=f.service.createBatch('timer-rollover'),job=batch.jobs[0]!;job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);t.mock.method(f.service,'releaseCompleted',async()=>{states.push(f.store.job(job.id)!.state);});coordinator=new ContentCoordinator(f.service);coordinator.start();t.mock.timers.setTime(Date.parse('2026-10-26T04:00:00Z'));await new Promise(resolve=>setTimeout(resolve,1800));assert.deepEqual(states,['CANCELLED']);}finally{await coordinator?.stop();f.close();}
});


test('rollover adds newly discovered prior-day work to an already frozen cutoff before refill',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),date=bangkokDate(at),batch=f.service.createBatch('stale-cutoff'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);for(const peer of batch.jobs.filter(x=>x.id!==job.id)){peer.state='CANCELLED';f.store.putJob(peer);}job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);f.store.cache('daily-product-set-carryover:'+date,{schemaVersion:1,localDate:date,cutoffAt:at,productsByChannel:Object.fromEntries(f.store.channels().map(c=>[c.id,[]]))});
 assert.equal(rolloverDailyProduction(f.service,at),true);const plan=dailyProductSetPlan(f.service,at,f.store.channels().map(c=>c.id)),key=job.product.shopId+':'+job.product.itemId;assert.equal(plan.channels.find(c=>c.channelId===job.channelId)!.carryoverCount,1);assert.ok(!plan.refillProducts.includes(key));
 }finally{f.close();}
});


for(const setting of ['workspace:target','workspace:controls'])test('rollover waits for '+setting+' journal to finish',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),batch=f.service.createBatch('rollover-journal'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);f.repos.settings.set({key:setting,value:{state:'applying'}});assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(job.id)!.state,'PREPARING');assert.equal(f.store.cached('production-rollover:'+bangkokDate(at)),undefined);f.repos.settings.set({key:setting,value:{state:'applied'}});assert.equal(rolloverDailyProduction(f.service,at),true);assert.equal(f.store.job(job.id)!.state,'CANCELLED');}finally{f.close();}
});


test('rollover does not reuse a running current-day job when the old run is paused',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),date=bangkokDate(at),batch=f.service.createBatch('paused-before-rollover'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.runId='old-explicit-pause';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);f.store.putRun({id:job.runId,batchId:batch.id,kind:'produce',jobIds:[job.id],state:'PAUSED',createdAt:at});const today={...batch,id:'running-today-batch',localDate:date,jobs:[]};f.store.putBatch(today);const current={...structuredClone(job),id:'running-today-job',batchId:today.id,runId:'running-today'};f.store.putJob(current);f.store.putRun({id:current.runId,batchId:today.id,kind:'produce',jobIds:[current.id],state:'RUNNING',createdAt:at});assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(job.id)!.state,'PREPARING');assert.equal(f.store.run(job.runId)!.state,'PAUSED');}finally{f.close();}
});


test('a rollover safety blocker is visible in status and makes production unready',async()=>{
 const f=contentFixture(),token='rollover-block-reason-token-32-extra';let api:ReturnType<typeof createApiServer>|undefined;try{const batch=f.service.createBatch('rollover-block-status'),job=batch.jobs[0]!,channel=f.store.channel(job.channelId)!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='BLOCKED';job.channel={...job.channel,deviceId:'OLDPHONE',publishingAccountId:'old-account'};job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'NEWPHONE',publishingAccountId:'new-account'});f.contentDb.close();api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});await api.ready();const headers={authorization:'Bearer '+token},status=(await api.inject({url:'/api/v1/content/status?summary=1',headers})).json(),workspace=(await api.inject({url:'/api/v1/content/production-workspace',headers})).json();assert.equal(status.recoveryError,null);assert.match(status.rolloverError,/โทรศัพท์และบัญชี/);assert.match(status.rolloverError,new RegExp(job.id));assert.equal(workspace.ready,false);const controls=(await api.inject({url:'/api/v1/runtime-controls',headers})).json();assert.match(controls.actual.production.reason,/โทรศัพท์และบัญชี/);assert.notEqual(controls.actual.upload.reason,controls.actual.production.reason);}finally{await api?.close();f.close();}
});


test('rollover retains an untracked safety hold when no recovery chain exists',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),batch=f.service.createBatch('rollover-hold-no-chain'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);new ProductionRecovery(f.store,f.repos).hold(job,'reference hash conflict');assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(job.id)!.state,'BLOCKED');}finally{f.close();}
});


test('a tick whose release I/O crosses midnight cannot dispatch while old work is owned',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-25T04:00:00Z')});const f=contentFixture(),calls:string[]=[];let coordinator:ContentCoordinator|undefined,unlock:(()=>void)|undefined;
 try{const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:presenter.id});}f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');const batch=startDaily(f.service,'crossing-tick',new Date().toISOString(),['1:1']);for(const job of batch.jobs){job.product.productAssetId=product.id;f.service.saveJob(job);}unlock=f.service.claimJobOperation(batch.jobs[0]!.id);
 let resume!:()=>void,entered!:()=>void;const enteredPromise=new Promise<void>(r=>{entered=r;}),releasePromise=new Promise<void>(r=>{resume=r;});t.mock.method(f.service,'releaseCompleted',async()=>{entered();await releasePromise;});coordinator=new ContentCoordinator(f.service,async(command,event)=>{calls.push(command.requestId);return {type:'waiting',checkpoint:command.checkpoint??{},reason:'fixture'};});const pending=coordinator.tick(true);await enteredPromise;t.mock.timers.setTime(Date.parse('2026-10-26T04:00:00Z'));resume();await pending;assert.deepEqual(calls,[]);assert.equal(f.store.job(batch.jobs[0]!.id)!.state,'PREPARING');
 }finally{unlock?.();await coordinator?.stop();f.close();}
});


test('an in-flight Meta operation finishing after midnight rolls over before local release',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-25T04:00:00Z')});const f=contentFixture(),states:string[]=[];let coordinator:ContentCoordinator|undefined;
 try{const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product'),q=new AndroidQueue(f.store);q.putDevice(0,{serial:'CROSSDAY',name:'Fixture',systemPort:8263,paused:false});for(const [i,c] of f.store.channels().entries()){const channel={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:'CROSSDAY',publishingAccountId:'cross-'+i};f.store.putChannel(channel);q.putBinding(0,{channelId:c.id,channelRevision:channel.revision,serial:'CROSSDAY',accountId:channel.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');}q.setPolicy(1,{...q.policy().value,enabled:true,productionEnabled:true,publishingEnabled:false});f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:false,production:true,upload:false}}});f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');const batch=startDaily(f.service,'crossday-provider',new Date().toISOString(),['1:1']);for(const job of batch.jobs){job.product.productAssetId=product.id;f.service.saveJob(job);}
 let resume!:()=>void,entered!:()=>void,activeId='';const enteredPromise=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{resume=r;});t.mock.method(f.service,'releaseCompleted',async()=>{states.push(f.store.job(activeId)!.state);});coordinator=new ContentCoordinator(f.service,async(command,event)=>{activeId=command.jobId;const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,prompt:command.prompt,sendAttempted:true,submittedAt:Date.now()/1000};event({type:'submitting',checkpoint});entered();await gate;return {type:'waiting',checkpoint,reason:'fixture pending',observation:'no_video'};});const pending=coordinator.tick(false);await enteredPromise;t.mock.timers.setTime(Date.parse('2026-10-26T04:00:00Z'));resume();await pending;assert.ok(states.length>0);assert.ok(states.every(state=>state==='CANCELLED'),'release must follow rollover');
 }finally{await coordinator?.stop();f.close();}
});


test('proven unsent product-data waits return to a fresh preflight',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),batch=f.service.createBatch('rollover-data-wait'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='BLOCKED';job.error='รอข้อมูลสินค้า';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,dataCheck:{status:'waiting',reason:'รอข้อมูลสินค้า',roundId:null,observationId:null,checkedAt:at},caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);assert.equal(knownUnsent(f.service,job),true);assert.equal(rolloverDailyProduction(f.service,at),true);const audit=f.store.cached<{newJobId:string}>('production-rollover:job:'+job.id)!,next=f.store.job(audit.newJobId)!;assert.equal(next.state,'PREPARING');assert.equal(next.operationId,undefined);assert.equal(next.submissions,0);assert.equal(next.studio!.dataCheck,undefined);assert.equal(prepareProductData(f.service,next,at,Object.assign(()=>({check:{status:'waiting' as const,reason:'fixture missing',roundId:null,observationId:null,checkedAt:at}}),{stamp:()=>''})),false);assert.equal(f.store.requests().length,0);}finally{f.close();}
});

test('an old batch being asynchronously prepared cannot roll over',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),batch=f.service.createBatch('preparing-old-batch'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);f.service.preparing.add(batch.id);assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(job.id)!.state,'PREPARING');assert.equal(f.store.cached('production-rollover:'+bangkokDate(at)),undefined);assert.equal(f.store.cached('daily-product-set-carryover:'+bangkokDate(at)),undefined);}finally{f.close();}
});

test('a safety hold superseding an unsent data wait is not cleared',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),batch=f.service.createBatch('rollover-data-hold'),job=batch.jobs[0]!;batch.localDate='2000-01-01';f.store.putBatch(batch);job.state='BLOCKED';job.error='รอข้อมูลสินค้า';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,dataCheck:{status:'waiting',reason:'รอข้อมูลสินค้า',roundId:null,observationId:null,checkedAt:at},caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);new ProductionRecovery(f.store,f.repos).hold(job,'reference hash conflict');assert.equal(rolloverDailyProduction(f.service,at),false);assert.equal(f.store.job(job.id)!.error,'reference hash conflict');}finally{f.close();}
});

test('Android timer crossing midnight fences refill but still advances upload',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-25T04:00:00Z')});const f=contentFixture(),api=Fastify();let unblock:(()=>void)|undefined;try{const batch=f.service.createBatch('android-cross-day'),job=batch.jobs[0]!;job.state='PREPARING';job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template:'fixture',templateRevision:1,caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};f.store.putJob(job);const queue=new AndroidQueue(f.store);queue.setPolicy(1,{...queue.policy().value,enabled:true,productionEnabled:true,publishingEnabled:true});let entered!:()=>void,resume!:()=>void,published!:()=>void;const entering=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{resume=r;}),publication=new Promise<void>(r=>{published=r;});t.mock.method(ContentInventory.prototype,'admit',async()=>{entered();await gate;});t.mock.method(AndroidPublishingRuntime.prototype,'tick',()=>{published();});registerAndroidRoutes(api,f.service,f.db);await api.ready();await entering;unblock=f.service.claimJobOperation(job.id);t.mock.timers.setTime(Date.parse('2026-10-26T04:00:00Z'));resume();await publication;assert.equal(f.store.job(job.id)!.state,'PREPARING');assert.equal(f.repos.dailySets.getByDate('2026-10-26'),undefined);assert.equal(f.store.cached('production-rollover:2026-10-26'),undefined);}finally{unblock?.();await api.close();f.close();}
});
