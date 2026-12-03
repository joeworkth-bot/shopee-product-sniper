import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {checkProductData,sameProductImage,prepareProductData} from '../src/content/product-data.js';
import {saveImage,registerVideo} from '../src/content/media.js';
import {ProductionQueue} from '../src/content/production-queue.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {AndroidQueue} from '../src/android/queue.js';
import {UploadRecovery} from '../src/android/recovery.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {prepareDirect,captionCheck,directProblems} from '../src/content/direct.js';
import {PublicationLedger} from '../src/content/publication.js';
import {AndroidPublishingRuntime} from '../src/android/publisher.js';
import type {AndroidCoordinator} from '../src/android/coordinator.js';
import {productionRetryPreview,retryProduction} from '../src/content/production-retry.js';

async function fixture(){
 const f=contentFixture(),q=new AndroidQueue(f.store),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),image=await saveImage(f.root,f.store,fixturePng,'product');
 q.putDevice(0,{serial:'DATAPHONE',name:'Data fixture phone',systemPort:8291,paused:false});
 for(const [i,c]of f.store.channels().entries()){const channel={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:'DATAPHONE',publishingAccountId:'data.account.'+i};f.store.putChannel(channel);q.putBinding(0,{channelId:c.id,channelRevision:channel.revision,serial:'DATAPHONE',accountId:channel.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');}
 const policy=q.policy();q.setPolicy(policy.revision,{...policy.value,enabled:true,productionEnabled:true,publishingEnabled:false});
 const batch=startDaily(f.service,'data-fixture',new Date().toISOString(),['1:1','1:2']);
 for(const j of batch.jobs){j.product.productAssetId=image.id;f.service.saveJob(j);}
 f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'synthetic credentials');
 const recovery=new ProductionRecovery(f.store,f.repos);recovery.setPolicy(1,{maxRetries:1,failureLimit:20},'data-test-policy');
 return {...f,q,batch,recovery,queue:new ProductionQueue(f.store)};
}
function scan(f:ReturnType<typeof contentFixture>,id:string,items:string[],at=new Date().toISOString()){
 const round=f.repos.rounds.get('r')!;f.repos.rounds.create({...round,roundId:id,slot:'z-data-'+String((f.db.prepare('SELECT count(*) n FROM rounds').get() as {n:number}).n).padStart(4,'0'),startedAt:at,finishedAt:at});
 for(const item of items){const old=f.repos.observations.get('r-'+item)!;f.repos.observations.insert({...old,observationId:id+'-'+item,roundId:id,observedAt:at});}
}
const oldEvidence=()=>new Date(Date.now()-7*86400000).toISOString();
test('old qualified scan evidence remains valid; URL variants retain only trusted file identity',async()=>{
 const f=await fixture();try{
  const j=f.service.getJob(f.batch.jobs[0]!.id);j.product.observedAt=oldEvidence();const original=JSON.stringify(j.product);assert.equal(prepareProductData(f.service,j),true);assert.equal(JSON.stringify(j.product),original);assert.equal(j.studio!.freshnessObservationId,'r-1');
  assert.equal(sameProductImage('https://down-th.img.susercontent.com/file/abc123@resize_w450_nl.webp?x=1','https://down-sg.img.susercontent.com/file/abc123?x=2'),true);
  assert.equal(sameProductImage('https://down-th.img.susercontent.com/file/abc123','https://evil.example/file/abc123'),false);
  assert.equal(sameProductImage('https://down-th.img.susercontent.com/file/abc123','https://down-th.img.susercontent.com/file/abc124'),false);
  f.db.prepare('UPDATE observations SET observed_at=? WHERE observation_id=?').run(oldEvidence(),'r-1');assert.equal(checkProductData(f.repos,j.product).check.status,'verified');
 }finally{f.close();}
});
test('source validation is read-only, accepts old qualified evidence and rejects changed, inactive or foreign product data',async()=>{
 const f=await fixture();try{const j=f.service.getJob(f.batch.jobs[0]!.id),before=JSON.stringify(f.store.allBatches());
  assert.equal(checkProductData(f.repos,j.product).check.status,'verified');
  for(const change of [{title:'different'},{productUrl:'https://shopee.co.th/product/1/99'},{claims:[{text:'unverified',source:'user'}]}])assert.notEqual(checkProductData(f.repos,{...j.product,...change} as typeof j.product).check.status,'verified');
  scan(f,'new-without-product',['2']);assert.equal(checkProductData(f.repos,j.product).check.status,'verified','a newer round missing a product does not invalidate its qualified evidence');f.db.prepare('UPDATE observations SET observed_at=? WHERE observation_id=?').run(oldEvidence(),'r-1');assert.equal(checkProductData(f.repos,j.product).check.status,'verified');
  scan(f,'unqualified',['1']);f.db.prepare("UPDATE rounds SET status='partial' WHERE round_id='unqualified'").run();assert.equal(checkProductData(f.repos,j.product).check.status,'verified');
  scan(f,'active-source',['1']);f.repos.stores.remove('s');assert.equal(checkProductData(f.repos,j.product).check.status,'changed');f.repos.stores.restore('s');
  assert.equal(JSON.stringify(f.store.allBatches()),before);
 }finally{f.close();}
});
test('old qualified product evidence remains admissible without creating a data wait',async()=>{
 const f=await fixture();try{f.db.prepare('UPDATE observations SET observed_at=?').run(oldEvidence());for(const job of f.store.jobs(f.batch.id)){job.product.observedAt=oldEvidence();f.service.saveJob(job);assert.equal(prepareProductData(f.service,job),true);assert.equal(job.studio?.dataCheck?.status,'verified');assert.notEqual(job.state,'BLOCKED');}assert.equal(f.recovery.status().consecutiveFailures,0);assert.equal(f.recovery.status().stop,null);}finally{f.close();}
});
test('completed old video enters library without expiry; final ledger checks newest product data and never permits resend',async()=>{
 const f=await fixture();try{
  const j=f.service.getJob(f.batch.jobs[0]!.id);j.product.observedAt=oldEvidence();await prepareDirect(f.service,j);const video=join(f.root,'synthetic-completed.mp4');writeFileSync(video,'synthetic video receipt');const asset=await registerVideo(f.root,f.store,video,j.id);
  const caption='ก'.repeat(102)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น';j.studio!.caption={...j.studio!.caption,...captionCheck(caption),revision:2};j.plan.caption=caption;j.videoAssetId=asset.id;j.technical={technicalPass:true,sha256:asset.sha256,duration:10};j.state='NEEDS_REVIEW';f.service.saveJob(j);const original=JSON.stringify(j.product);
  assert.deepEqual(directProblems(f.service,j,true),[]);
  await f.service.releaseCompleted();assert.equal(f.service.getJob(j.id).state,'APPROVED');assert.equal(f.service.getJob(j.id).videoAssetId,asset.id);assert.equal(JSON.stringify(f.service.getJob(j.id).product),original);
  const pkg=f.store.packages().find(p=>p.jobId===j.id)!;assert.ok(pkg);const ledger=new PublicationLedger(f.store,f.db,f.repos);assert.equal(ledger.mayPublish(pkg.id),true);
  scan(f,'missing-before-post',['2']);assert.equal(ledger.mayPublish(pkg.id),true,'incomplete global coverage must not block a qualified product');f.db.prepare('UPDATE observations SET observed_at=? WHERE observation_id=?').run(oldEvidence(),'r-1');assert.equal(ledger.mayPublish(pkg.id),true);f.repos.stores.remove('s');assert.equal(ledger.mayPublish(pkg.id),false);f.repos.stores.restore('s');assert.equal(ledger.mayPublish(pkg.id),true);
  ledger.uncertain(pkg.id,'original-attempt');assert.equal(ledger.mayPublish(pkg.id),false);assert.equal(f.service.getJob(j.id).videoAssetId,asset.id);
 }finally{f.close();}
});
test('unknown Meta submission is never refreshed into a generate candidate',async()=>{
 const f=await fixture();try{const j=f.service.getJob(f.batch.jobs[0]!.id);j.product.observedAt=oldEvidence();j.state='BLOCKED';j.submissions=1;j.operationId='unknown-request';j.checkpoint={sendAttempted:true};f.service.saveJob(j);const before=JSON.stringify(j);prepareProductData(f.service,j);assert.equal(JSON.stringify(j),before);assert.equal(f.store.requests().length,0);}finally{f.close();}
});
test('queued data holds preserve files, do not pause the phone, and recover only known unsent work',async()=>{
 const f=await fixture();try{
  const j=f.service.getJob(f.batch.jobs[0]!.id);await prepareDirect(f.service,j);const file=join(f.root,'queue-data-video.mp4');writeFileSync(file,'synthetic video');const asset=await registerVideo(f.root,f.store,file,j.id),caption='ก'.repeat(102)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น';
  j.videoAssetId=asset.id;j.technical={technicalPass:true,sha256:asset.sha256,duration:10};j.studio!.caption={...j.studio!.caption,...captionCheck(caption),revision:2};j.plan.caption=caption;j.state='NEEDS_REVIEW';f.service.saveJob(j);await f.service.releaseCompleted();
  const pkg=f.store.packages().find(p=>p.jobId===j.id)!;assert.ok(pkg);mkdirSync(join(f.root,'state/android/handoffs'),{recursive:true});
  const runtime=new AndroidPublishingRuntime(f.service,f.db,f.q,{adb:{},isBusy:()=>false} as unknown as AndroidCoordinator,()=>{throw Error('Data wait must not raise a phone incident');}),target={channelId:j.channelId,serial:'DATAPHONE',accountId:j.channel.publishingAccountId!},binding=f.q.bindings().find(b=>b.value.channelId===j.channelId)!.value;
  const handoff=runtime.handoffs.prepare(pkg.id,target,binding.channelRevision);
  f.q.enqueue({packageId:pkg.id,sourceHash:handoff.sourceHash,channelId:j.channelId,channelRevision:binding.channelRevision,serial:target.serial,accountId:target.accountId,dailySetId:f.batch.dailySetId,localDate:f.batch.localDate,shopId:j.product.shopId,itemId:j.product.itemId,videoSha256:asset.sha256,freshnessAt:j.product.observedAt,readyAt:new Date().toISOString(),rank:1});
  const recheck=()=> (runtime as unknown as {refreshQueuedData(serial:string):void}).refreshQueuedData(target.serial),saved=JSON.stringify(f.store.packages()),phones=JSON.stringify(f.q.devices());
  f.repos.stores.remove('s');recheck();assert.equal(f.q.item(pkg.id)!.state,'BLOCKED');assert.match(f.q.item(pkg.id)!.error!,/ข้อมูลสินค้า/);assert.equal(JSON.stringify(f.q.devices()),phones);assert.equal(f.service.getJob(j.id).videoAssetId,asset.id);
  const events=f.store.db.prepare('SELECT count(*) n FROM android_events').get();recheck();assert.deepEqual(f.store.db.prepare('SELECT count(*) n FROM android_events').get(),events);
  const uploadRecovery=new UploadRecovery(f.store);uploadRecovery.setPolicy(1,{enabled:true,maxRetries:1,consecutiveProductFailureLimit:3});
  const attempted={...f.q.item(pkg.id)!,state:'IN_PROGRESS' as const};assert.ok(uploadRecovery.reserveRetry(attempted,Error('ECONNRESET')));assert.equal(uploadRecovery.exhausted(attempted,Error('ECONNRESET')).skip,true);
  const phoneRecovery=uploadRecovery.phone(target.serial),attemptRecovery=uploadRecovery.attempt(pkg.id);
  f.repos.stores.restore('s');scan(f,'restored-queued',['1','2']);recheck();assert.deepEqual(uploadRecovery.phone(target.serial),phoneRecovery,'automatic source validation preserves phone failures');assert.deepEqual(uploadRecovery.attempt(pkg.id),attemptRecovery,'automatic source validation preserves retry budget');assert.equal(f.q.item(pkg.id)!.state,'READY');assert.equal(f.q.item(pkg.id)!.admission?.observationId,'restored-queued-1');assert.equal(JSON.stringify(f.store.packages()),saved);
  runtime.revalidate(pkg.id,f.q.item(pkg.id)!.updatedAt);assert.equal(uploadRecovery.phone(target.serial).failedProducts.length,0,'explicit operator requeue still clears the streak');assert.equal(uploadRecovery.attempt(pkg.id),null);
  const other=f.q.bindings().find(b=>b.value.channelId!==j.channelId)!,otherJob=f.store.jobs(f.batch.id).find(v=>v.channelId===other.value.channelId&&v.product.itemId===j.product.itemId)!;
  f.store.putPackage({...pkg,id:otherJob.id,jobId:otherJob.id,channelId:other.value.channelId,target:{deviceId:target.serial,accountId:other.value.accountId}});
  f.q.enqueue({packageId:otherJob.id,sourceHash:handoff.sourceHash,channelId:other.value.channelId,channelRevision:other.value.channelRevision,serial:target.serial,accountId:other.value.accountId,dailySetId:f.batch.dailySetId,localDate:f.batch.localDate,shopId:j.product.shopId,itemId:j.product.itemId,videoSha256:asset.sha256,freshnessAt:new Date(Date.now()-3600000).toISOString(),readyAt:new Date().toISOString(),rank:2});
  f.q.putBinding(other.revision,{...other.value,paused:true});const revalidations:string[]=[],originalRevalidate=runtime.revalidate.bind(runtime);runtime.revalidate=(...args)=>{revalidations.push(args[0]);return originalRevalidate(...args);};const otherBefore=JSON.stringify(f.q.item(otherJob.id));recheck();assert.equal(JSON.stringify(f.q.item(otherJob.id)),otherBefore);assert.ok(!revalidations.includes(otherJob.id),'an unrelated paused channel never reaches revalidation');assert.equal(JSON.stringify(f.q.devices()),phones);
  // A per-item manifest failure remains isolated even when it occurs after a
  // newer qualified evidence becomes available for that exact item.
  await new Promise(r=>setTimeout(r,2));scan(f,'newer-queued-source',['1','2']);runtime.revalidate=()=>{throw Error('synthetic missing handoff manifest');};recheck();assert.equal(f.q.item(pkg.id)!.state,'BLOCKED');assert.match(f.q.item(pkg.id)!.error!,/^ตรวจข้อมูลสินค้า:/);assert.equal(JSON.stringify(f.q.item(otherJob.id)),otherBefore);assert.equal(JSON.stringify(f.q.devices()),phones);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('unknown-data-fixture',pkg.id,'uncertain',JSON.stringify({packageId:pkg.id,attemptId:'original'}));
  scan(f,'missing-after-unknown',['2']);const before=JSON.stringify(f.q.item(pkg.id));recheck();assert.equal(JSON.stringify(f.q.item(pkg.id)),before);assert.throws(()=>f.q.holdForData(pkg.id,f.q.item(pkg.id)!.updatedAt,'รอข้อมูลสินค้า'),/Known idle unsent/);
 }finally{f.close();}
});
test('known-unsent data wait with RESERVED operation can resume its paused batch without resetting the request',async()=>{
 const f=await fixture();try{
  const j=f.service.getJob(f.batch.jobs[0]!.id);j.operationId='reserved-data-wait';j.checkpoint={jobId:j.id,stage:j.stage,requestId:j.operationId,sendAttempted:false};f.service.saveJob(j);const at=new Date().toISOString();f.store.putRequest({id:j.operationId,jobId:j.id,stage:j.stage,attempt:1,status:'RESERVED',promptHash:'a'.repeat(64),checkpoint:j.checkpoint,createdAt:at,updatedAt:at});f.repos.stores.remove('s');assert.equal(prepareProductData(f.service,j),false);f.service.pause(f.batch.id);
  const {createApiServer}=await import('../src/api/server.js'),token='data-resume-fixture-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:[],commands:{scan:()=>{throw Error('No scan');},pause:()=>'',resume:()=>''}});
  try{const response=await api.inject({method:'GET',url:'/api/v1/content/production-workspace/detail/'+j.id,headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200);assert.equal(response.json().batchControl.canResume,true);}finally{await api.close();}
  f.service.resumeBatch(f.batch.id);f.repos.stores.restore('s');scan(f,'resume-data-source',['1','2']);const waiting=f.service.getJob(j.id);assert.equal(prepareProductData(f.service,waiting),true);assert.equal(waiting.state,'QUEUED');assert.equal(waiting.operationId,'reserved-data-wait');assert.equal(f.store.request(waiting.operationId!)!.status,'RESERVED');assert.equal(waiting.submissions,0);
 }finally{f.close();}
});
test('changed product replacement requires explicit latest-source preview and retains the original immutable evidence',async()=>{
 const f=await fixture();try{
  const j=f.service.getJob(f.batch.jobs[0]!.id);j.product.observedAt=oldEvidence();f.service.saveJob(j);const original=JSON.stringify(j.product),policies=JSON.stringify(f.q.policy());
  const add=async(id:string,title:string)=>{await new Promise(r=>setTimeout(r,2));const at=new Date().toISOString(),base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;f.repos.rounds.create({...round,roundId:id,slot:id,startedAt:at,finishedAt:at});f.repos.observations.insert({...base,roundId:id,observationId:id,observedAt:at,title,imageUrl:'https://down-th.img.susercontent.com/file/changed-product'});};
  await add('changed-one','ชื่อสินค้าล่าสุด');assert.equal(prepareProductData(f.service,j),false);assert.equal(j.studio!.dataCheck!.status,'changed');const preview=productionRetryPreview(f.service,j.id);assert.equal(preview.allowed,true);assert.equal(preview.requiresFreshProduct,true);assert.equal(preview.replacementProduct!.title,'ชื่อสินค้าล่าสุด');assert.ok(preview.latest!.prompt.includes('ชื่อสินค้าล่าสุด'));assert.ok(preview.latest!.refs.every(r=>r.assetId!==j.product.productAssetId));
  await assert.rejects(()=>retryProduction(f.service,j.id,{expectedUpdatedAt:j.updatedAt,promptSource:'original'},'changed-original'),/เลือกข้อมูล|Preset ล่าสุด/);
  await add('changed-two','ชื่อที่เปลี่ยนอีกครั้ง');await assert.rejects(()=>retryProduction(f.service,j.id,{expectedUpdatedAt:j.updatedAt,promptSource:'latest',latestFingerprint:preview.latestFingerprint},'changed-stale-preview'),/changed|preview/i);
  const current=productionRetryPreview(f.service,j.id),body={expectedUpdatedAt:j.updatedAt,promptSource:'latest',latestFingerprint:current.latestFingerprint},next=(await retryProduction(f.service,j.id,body,'changed-explicit')).job;
  assert.equal(next.revision,j.revision+1);assert.equal(next.product.title,'ชื่อที่เปลี่ยนอีกครั้ง');assert.equal(next.product.observationId,'changed-two');assert.equal(next.product.productAssetId,null);assert.equal(next.studio!.sourceRoundId,'changed-two');assert.equal(next.submissions,0);assert.equal(next.operationId,undefined);assert.equal(JSON.stringify(f.service.getJob(j.id).product),original);assert.equal(JSON.stringify(f.q.policy()),policies);assert.equal((await retryProduction(f.service,j.id,body,'changed-explicit')).job.id,next.id);assert.equal(f.store.requests().length,0);
 }finally{f.close();}
});

test('queued data polling uses indexed packages and shares each product lookup across waiting clips',async()=>{
 const f=await fixture();try{
  const j=f.service.getJob(f.batch.jobs[0]!.id);await prepareDirect(f.service,j);const file=join(f.root,'queue-data-video.mp4');writeFileSync(file,'synthetic video');const asset=await registerVideo(f.root,f.store,file,j.id),caption='ก'.repeat(102)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น';
  j.videoAssetId=asset.id;j.technical={technicalPass:true,sha256:asset.sha256,duration:10};j.studio!.caption={...j.studio!.caption,...captionCheck(caption),revision:2};j.plan.caption=caption;j.state='NEEDS_REVIEW';f.service.saveJob(j);await f.service.releaseCompleted();
  const pkg=f.store.packages().find(p=>p.jobId===j.id)!;assert.ok(pkg);mkdirSync(join(f.root,'state/android/handoffs'),{recursive:true});
  const runtime=new AndroidPublishingRuntime(f.service,f.db,f.q,{adb:{},isBusy:()=>false} as unknown as AndroidCoordinator,()=>{throw Error('Data wait must not raise a phone incident');}),target={channelId:j.channelId,serial:'DATAPHONE',accountId:j.channel.publishingAccountId!},binding=f.q.bindings().find(b=>b.value.channelId===j.channelId)!.value;
  const handoff=runtime.handoffs.prepare(pkg.id,target,binding.channelRevision);
  f.q.enqueue({packageId:pkg.id,sourceHash:handoff.sourceHash,channelId:j.channelId,channelRevision:binding.channelRevision,serial:target.serial,accountId:target.accountId,dailySetId:f.batch.dailySetId,localDate:f.batch.localDate,shopId:j.product.shopId,itemId:j.product.itemId,videoSha256:asset.sha256,freshnessAt:j.product.observedAt,readyAt:new Date().toISOString(),rank:1});

  for(let i=0;i<30;i++){const id=pkg.id+'-waiting-'+i,jobId=j.id+'-waiting-'+i;f.store.putJob({...j,id:jobId,revision:100+i});f.store.putPackage({...pkg,id,jobId});const {state,attemptId,cooldownSeconds,error,cleanup,updatedAt,...input}=f.q.item(pkg.id)!;f.q.enqueue({...input,packageId:id,dailySetId:input.dailySetId+'-cohort-'+i,rank:i+2});}
  f.repos.stores.remove('s');
  f.store.packages=()=>{throw Error('Whole package hydration in queue polling');};
  let reads=0;const latest=f.repos.observations.latestForProduct;f.repos.observations.latestForProduct=(...args)=>{reads++;return latest(...args);};
  const recheck=()=>(runtime as unknown as {refreshQueuedData(serial:string):void}).refreshQueuedData(target.serial);
  recheck();assert.equal(reads,1,'one lookup shared by31waiting clips');assert.ok(f.q.items().every(q=>q.state==='BLOCKED'));
  const before=JSON.stringify(f.q.items());recheck();assert.equal(reads,2,'one indexed product read on unchanged next tick');assert.equal(JSON.stringify(f.q.items()),before);assert.equal(f.q.devices()[0]!.value.paused,false);
 }finally{f.close();}
});
