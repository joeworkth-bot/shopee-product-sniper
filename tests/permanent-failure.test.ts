import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {failWorkPermanently,isPermanentlyFailed} from '../src/content/permanent-failure.js';
import {dailyProductSetPlan} from '../src/content/daily-product-set-plan.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {dailyBacklog,startDaily} from '../src/content/daily.js';
import {AndroidQueue} from '../src/android/queue.js';
import {UploadRecovery} from '../src/android/recovery.js';
import {ContentInventory} from '../src/android/inventory.js';
import {dailyProductionPairs} from '../src/content/daily.js';

test('permanent failure rejects stale commands, retains unknown request and excludes only its frozen channel membership',()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('permanent-fixture'),job=batch.jobs[0]!,peer=batch.jobs.find(j=>j.product.itemId===job.product.itemId&&j.channelId!==job.channelId)!;
  job.state='DEFERRED';job.error='original unknown';job.operationId='unknown-request';f.store.putJob(job);
  const request={id:job.operationId,jobId:job.id,stage:'ugc' as const,attempt:1,status:'WAITING' as const,promptHash:'x',checkpoint:{sendAttempted:true},createdAt:job.createdAt,updatedAt:job.updatedAt};f.store.putRequest(request);
  f.store.cache('production-recovery:job:'+job.id,job.id);f.store.cache('production-recovery:chain:'+job.id,{schemaVersion:1,id:job.id,sequence:1,rootJobId:job.id,activeJobId:job.id,jobIds:[job.id],policyRevision:1,maxRetries:1,failureLimit:3,retriesUsed:0,state:'active',reservation:null,issue:null,releaseAfter:null,createdAt:job.createdAt,updatedAt:job.updatedAt});
  const localDate=dailyProductSetPlan(f.service).localDate;
  f.store.cache('daily-product-set-carryover:'+localDate,{schemaVersion:1,localDate,cutoffAt:job.createdAt,productsByChannel:{[job.channelId]:['1:1','1:2'],[peer.channelId]:['1:1']}});
  assert.throws(()=>failWorkPermanently(f.store,job.id,'stale','production','operator abandoned'),/เปลี่ยน/);
  const record=failWorkPermanently(f.store,job.id,job.updatedAt,'production','operator abandoned');
  assert.equal(f.store.job(job.id)!.state,'FAILED');assert.deepEqual(f.store.request(request.id),request);assert.equal(new ProductionRecovery(f.store).chain(job.id)!.state,'cancelled');
  assert.deepEqual(failWorkPermanently(f.store,job.id,job.updatedAt,'production','operator abandoned'),record);
  assert.equal(isPermanentlyFailed(f.store,job.channelId,'1:1'),true);assert.equal(isPermanentlyFailed(f.store,peer.channelId,'1:1'),false);
  const plan=dailyProductSetPlan(f.service);assert.equal(plan.channels.find(c=>c.channelId===job.channelId)!.carryoverCount,1);assert.equal(plan.maximumChannelCarryover,1);
  assert.equal(new ProductionRecovery(f.store).releaseAllowed(job.id),false);
  assert.equal(f.service.generationSuppressed(f.store.job(job.id)!),true);
  assert.ok(!dailyBacklog(f.service,new Date(Date.now()+86400000).toISOString()).some(j=>j.id===job.id));
 }finally{f.close();}
});

test('failed upload is terminal across package/date changes and cannot reset its recovery budget',()=>{
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store),batch=f.service.createBatch('upload-failure'),job=batch.jobs[0]!,at=new Date().toISOString();
  const original=f.store.channel(job.channelId)!,c={...original,revision:original.revision+1,deviceId:'FAILPHONE',publishingAccountId:'failure.account'};f.store.putChannel(c);
  job.state='APPROVED';job.error=null;f.store.putJob(job);
  q.putDevice(0,{serial:'FAILPHONE',name:'Fixture',systemPort:8288,paused:false});
  q.putBinding(0,{channelId:c.id,channelRevision:c.revision,serial:'FAILPHONE',accountId:'failure.account',order:1,enabled:true,paused:false});
  f.store.putPackage({schemaVersion:1,id:'failed-package',jobId:job.id,batchId:job.batchId,channelId:job.channelId,revision:job.revision,localDate:batch.localDate,platform:'shopee_video',publicationKey:'failed-package',video:{file:'video.mp4',sha256:'a'.repeat(64),duration:10},product:{shopId:job.product.shopId,itemId:job.product.itemId,title:job.product.title,url:job.product.productUrl},caption:'caption',release:{kind:'automatic',at},target:{deviceId:'FAILPHONE',accountId:'failure.account'},status:'READY'});
  const candidate={packageId:'failed-package',sourceHash:'a'.repeat(64),channelId:c.id,channelRevision:c.revision,serial:'FAILPHONE',accountId:'failure.account',dailySetId:batch.dailySetId,localDate:batch.localDate,shopId:job.product.shopId,itemId:job.product.itemId,videoSha256:'a'.repeat(64),freshnessAt:at,readyAt:at,rank:1};
  q.enqueue(candidate,at);q.holdForData(candidate.packageId,at,'reference changed',at);
  const recovery=new UploadRecovery(f.store);recovery.setPolicy(1,{enabled:true,maxRetries:1,consecutiveProductFailureLimit:3});
  f.store.cache('android-recovery:attempt:'+candidate.packageId,{schemaVersion:1,packageId:candidate.packageId,serial:'FAILPHONE',policyRevision:2,retries:1,maxRetries:1,disposition:'manual',error:'reference changed',updatedAt:at});
  recovery.finalizeBlockedExhausted(q.item(candidate.packageId)!,at);q.suppress(batch.dailySetId,job.product.shopId+':'+job.product.itemId,c.id,'finalize-failed',at);
  assert.equal(q.item(candidate.packageId)!.state,'FAILED');
  assert.equal(f.store.job(job.id)!.state,'APPROVED');assert.equal(f.store.job(job.id)!.error,null);
  const failed=q.item(candidate.packageId)!;
  assert.throws(()=>q.revalidate(candidate.packageId,at,'r-1',at,at));
  assert.throws(()=>q.enqueue({...candidate,packageId:'future-package',dailySetId:'future-set',localDate:'2030-01-01'},at),/suppressed/);
  assert.equal(q.suppressed('future-set',job.product.shopId+':'+job.product.itemId,c.id),true);
  assert.equal(recovery.requeueEligibility(failed).allowed,true);
  recovery.resetForManualRequeue(failed,at);
  assert.equal(isPermanentlyFailed(f.store,c.id,job.product.shopId+':'+job.product.itemId),false);
  assert.equal(q.suppressed(batch.dailySetId,job.product.shopId+':'+job.product.itemId,c.id),false);
  assert.equal(q.revalidate(candidate.packageId,failed.updatedAt,'r-1',at,at).state,'READY');
  f.store.cache('permanent-failure:'+c.id+':'+job.product.shopId+':'+job.product.itemId,{providerOutcome:'unknown',at});
  assert.equal(recovery.requeueEligibility(q.item(candidate.packageId)!).allowed,false);
  assert.throws(()=>recovery.resetForManualRequeue(q.item(candidate.packageId)!),/หลักฐานการส่ง/);
  assert.equal(f.store.packages().length,1);
 }finally{f.close();}
});

test('delivery evidence refuses permanent failure atomically',()=>{
 const f=contentFixture();try{
  const job=f.service.createBatch('protected-failure').jobs[0]!;job.state='BLOCKED';f.store.putJob(job);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('intent',job.id,'post-intent','{}');
  assert.throws(()=>failWorkPermanently(f.store,job.id,job.updatedAt,'production','problem'),/evidence/);
  assert.equal(isPermanentlyFailed(f.store,job.channelId,job.product.shopId+':'+job.product.itemId),false);
  assert.equal(f.store.job(job.id)!.state,'BLOCKED');
 }finally{f.close();}
});

test('a capped or over-cap channel never blocks peers; pair shortages, readiness and replay stay explicit',()=>{
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store),channels=f.store.channels().map(c=>c.id),at=new Date().toISOString(),localDate=dailyProductSetPlan(f.service,at).localDate;
  const snapshot={schemaVersion:1,localDate,cutoffAt:at,productsByChannel:{[channels[0]!]:Array.from({length:21},(_,i)=>'old:'+i),[channels[1]!]:[],[channels[2]!]:[]}};
  f.store.cache('daily-product-set-carryover:'+localDate,snapshot);
  const plan=dailyProductSetPlan(f.service,at,channels.slice(0,2));
  assert.deepEqual(plan.channels.map(c=>c.refillCount),[0,20,0]);assert.equal(plan.channels[0]!.overCap,1);
  assert.equal(plan.channels[2]!.ready,false);assert.equal(plan.plannedNewClips,20);
  assert.deepEqual(dailyProductSetPlan(f.service,at,channels.slice(0,2)),plan);
  const pairs=dailyProductionPairs(f.service,new ContentInventory(f.service,q),channels.slice(0,2),at);
  assert.equal(pairs[channels[0]!]!.length,0);assert.equal(pairs[channels[1]!]!.length,20);
  // A limited source list reports missing pairs rather than inventing replacements.
  const daily=f.selection.read(at);f.selection.read=()=>({...daily,items:daily.items.slice(0,2)});
  const short=dailyProductSetPlan(f.service,at,channels.slice(0,2));assert.equal(short.shortage,18);assert.equal(short.plannedNewClips,2);
  q.setPolicy(1,{...q.policy().value,dailyLimit:15});assert.equal(dailyProductSetPlan(f.service,at,channels).effectiveChannelPlanningCeiling,15);
  q.setPolicy(2,{...q.policy().value,dailyLimit:30});assert.equal(dailyProductSetPlan(f.service,at,channels).effectiveChannelPlanningCeiling,20);
 }finally{f.close();}
});

test('manual approval, edit, retry and future-day admission cannot revive a permanent pair',async()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('permanent-fixture'),job=batch.jobs[0]!;job.state='BLOCKED';job.error='bad data';f.store.putJob(job);
  failWorkPermanently(f.store,job.id,job.updatedAt,'production','bad data');
  await assert.rejects(f.service.approve(job.id,{}),/ล้มเหลวถาวร/);
  await assert.rejects(f.service.editCaption(job.id,job.revision,'test'),/ล้มเหลวถาวร/);
  await assert.rejects(f.service.newRevision(job.id),/ล้มเหลวถาวร/);
  assert.equal(new ProductionRecovery(f.store).admit(f.store.job(job.id)!),null);
  assert.throws(()=>new ProductionRecovery(f.store).requeue(job.id,'next'),/ล้มเหลวถาวร/);
  assert.equal(f.service.generationSuppressed({...job,id:'future',batchId:'future'}),true);
  f.store.putRun({id:'failed-run',batchId:batch.id,kind:'produce',jobIds:[job.id],state:'RUNNING',createdAt:job.createdAt});f.service.refreshRuns();
  assert.equal(f.store.run('failed-run')!.state,'COMPLETE_WITH_ISSUES');
  const peer=batch.jobs.find(j=>j.id!==job.id)!;peer.state='APPROVED';f.store.putJob(peer);
  f.store.putRun({id:'mixed-run',batchId:batch.id,kind:'produce',jobIds:[job.id,peer.id],state:'RUNNING',createdAt:job.createdAt});f.service.refreshRuns();
  assert.equal(f.store.run('mixed-run')!.state,'COMPLETE_WITH_ISSUES');
 }finally{f.close();}
});
