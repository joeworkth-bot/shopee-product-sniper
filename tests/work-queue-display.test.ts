import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {seedCapabilities} from './helpers/android-capability-fixture.js';
import {saveImage,registerVideo} from '../src/content/media.js';
import type {ContentJob,ContentPackage} from '../src/content/contracts.js';
import {startDaily} from '../src/content/daily.js';
import {ProductionQueue} from '../src/content/production-queue.js';
import {productionCandidates,productionWorkspace} from '../src/content/production-workspace.js';
import {productionDeviceDisplay,workTotals} from '../src/content/work-queue-display.js';
import {libraryWorkspace} from '../src/content/library-workspace.js';
import {AndroidQueue} from '../src/android/queue.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {sha256} from '../src/content/copy-review.js';

const at='2026-10-15T05:00:00.000Z';
test.beforeEach(t=>{assert.ok('mock' in t);t.mock.timers.enable({apis:['Date'],now:Date.parse(at)});});
async function fixture(){const f=contentFixture(),android=new AndroidQueue(f.store),image=await saveImage(f.root,f.store,fixturePng,'presenter');
 for(const [i,c] of f.store.channels().entries()){const serial=i===1?'PHONE2':'PHONE1';if(!android.devices().some(d=>d.value.serial===serial))android.putDevice(0,{serial,name:serial,systemPort:8260+i,paused:false});const next={...c,revision:c.revision+1,presenterAssetId:image.id,deviceId:serial,publishingAccountId:'queue.account'+i};f.store.putChannel(next);android.putBinding(0,{channelId:c.id,channelRevision:next.revision,serial,accountId:next.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');}
 const batch=startDaily(f.service,'queue-display-fixture'),queue=new ProductionQueue(f.store),settings=queue.settings();queue.setSettings(settings.revision,{...settings.value,batchSize:10},'queue-display-ten');seedCapabilities(f.store,android);return {...f,android,queue,batch};}
async function release(f:Awaited<ReturnType<typeof fixture>>,job:ContentJob){const file=join(f.root,job.id+'.mp4');writeFileSync(file,'synthetic video bytes');const asset=await registerVideo(f.root,f.store,file,job.id);job.state='APPROVED';job.videoAssetId=asset.id;job.technical={technicalPass:true,sha256:asset.sha256,duration:10};f.store.putJob(job);const pkg:ContentPackage={schemaVersion:1,id:job.id,jobId:job.id,batchId:job.batchId,channelId:job.channelId,revision:job.revision,localDate:f.batch.localDate,platform:'shopee_video',publicationKey:job.id,video:{file:'video.mp4',sha256:asset.sha256,duration:10},product:{shopId:job.product.shopId,itemId:job.product.itemId,title:job.product.title,url:job.product.productUrl},caption:'synthetic caption',release:{kind:'automatic',at},target:{deviceId:job.channel.deviceId,accountId:job.channel.publishingAccountId},status:'READY'};f.store.putPackage(pkg);return pkg;}

test('production table uses full scheduler order before pagination and keeps active work above future work',async()=>{const f=await fixture();try{
 const claim=f.queue.claim(productionCandidates(f.service))!,active=f.store.job(claim.jobId)!;active.state='SUBMITTING';f.store.putJob(active);
 const candidates=productionCandidates(f.service),expected=f.queue.preview(candidates,candidates.length).map(j=>j.jobId);assert.ok(expected.length>50,'must cover the whole queue rather than just a 12/50-row preview');
 const before=f.store.db.prepare('SELECT total_changes() n').get(),all=[...productionWorkspace(f.service,{limit:50}).rows,...productionWorkspace(f.service,{limit:50,cursor:50}).rows];assert.equal(all[0]!.id,claim.jobId);assert.deepEqual(all.filter(j=>j.queuePhase==='next').map(j=>j.id),expected);assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);assert.equal(productionWorkspace(f.service,{channel:'channel-03',limit:50}).rows[0]?.id,expected.find(id=>f.store.job(id)?.channelId==='channel-03'));assert.equal(f.queue.activeClaims().length,1);
 }finally{f.close();}});

test('all-date logical totals deduplicate retry revisions, exclude cancellation and retain unknown as pending',async()=>{const f=await fixture();try{
 const jobs=f.store.jobs(f.batch.id),first=jobs[0]!,second=jobs[1]!,cancelled=jobs[2]!,unknown=jobs[3]!;await release(f,first);await release(f,second);f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('synthetic-submission',first.id,'submitted',JSON.stringify({packageId:first.id,sentAt:at}));cancelled.state='CANCELLED';f.store.putJob(cancelled);unknown.state='DEFERRED';unknown.error='ยังไม่ทราบผล';f.store.putJob(unknown);f.store.putJob({...unknown,id:'latest-display-retry',revision:unknown.revision+1,state:'QUEUED'});
 const totals=workTotals(f.store);assert.equal(totals.workTotal,59);assert.equal(totals.workPending,58);assert.equal(totals.uploadPending,1);assert.equal(totals.productionPending,57);assert.equal(totals.workPending,totals.productionPending+totals.uploadPending);
 }finally{f.close();}});

test('production strip exposes actual 1/10 slot, zero completed, and arrays for future concurrent claims without enabling capacity',async()=>{const f=await fixture();try{
 const first=f.queue.claim(productionCandidates(f.service))!,device=productionDeviceDisplay(f.store,f.queue).find(d=>d.id===first.deviceId)!;assert.equal(device.batchSize,10);assert.equal(device.completedInTurn,0);assert.equal(device.activeJobs[0]!.slot,1);assert.equal(device.activeJobs.length,1);
 const other=f.store.jobs(f.batch.id).find(j=>j.channelId===first.channelId&&j.id!==first.jobId)!,state=f.store.cached<{claims:typeof first[]}>('production-queue-state')!;state.claims.push({...first,jobId:other.id,productKey:other.product.shopId+':'+other.product.itemId});f.store.cache('production-queue-state',state);
 const before=f.store.db.prepare('SELECT total_changes() n').get(),future=productionDeviceDisplay(f.store,f.queue).find(d=>d.id===first.deviceId)!;assert.deepEqual(future.activeJobs.map(j=>j.slot),[1,2]);assert.equal(future.activeJobs.length,2);assert.equal(future.successfulInTurn,0);assert.equal(f.queue.settings().value.concurrency,1);assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}});

test('production strip carries only the owned older-batch claim while its next-work preview stays date-scoped',async()=>{const f=await fixture();try{
 const first=f.queue.claim(productionCandidates(f.service))!,all=productionDeviceDisplay(f.store,f.queue).find(d=>d.id===first.deviceId)!;assert.equal(all.activeJobs.length,1);assert.equal(all.activeJobs[0]!.slot,1);
 const scoped=productionDeviceDisplay(f.store,f.queue,new Set()).find(d=>d.id===first.deviceId)!;assert.equal(scoped.activeJobs.length,0);assert.equal(scoped.activeJobId,null);assert.equal(scoped.currentChannelId,null);assert.equal(scoped.completedInTurn,0);assert.equal(scoped.successfulInTurn,0);assert.equal(scoped.failedInTurn,0);assert.equal(scoped.waiting,'รอคิวผลิต');
 const workspace=productionWorkspace(f.service,{day:'2026-10-16',limit:25});assert.equal(workspace.queue.preview.length,0);const operational=workspace.queue.devices.find(d=>d.id===first.deviceId)!;assert.equal(operational.activeJobId,first.jobId);assert.equal(operational.nextJobId,null);assert.equal(operational.completedInTurn,0);assert.ok(workspace.queue.devices.filter(d=>d.id!==first.deviceId).every(d=>d.activeJobId===null&&d.nextJobId===null&&d.completedInTurn===0));
 }finally{f.close();}});

test('completed failures consume their real rotation slot without being labelled successful; restart retains progress',async()=>{const f=await fixture();try{
 const claim=f.queue.claim(productionCandidates(f.service))!,job=f.store.job(claim.jobId)!;job.state='NEEDS_FIX';f.store.putJob(job);f.queue.settle(job.id);const p=productionDeviceDisplay(f.store,new ProductionQueue(f.store)).find(d=>d.id===claim.deviceId)!;assert.equal(p.completedInTurn,1);assert.equal(p.successfulInTurn,0);assert.equal(p.failedInTurn,1);assert.equal(p.activeJobs.length,0);
 }finally{f.close();}});

test('library order uses the actual channel turn before rank and never writes leases, events or receipts',async()=>{const f=await fixture();try{
 f.android.setUploadOrder(1,{batchSize:10});const bindings=f.android.bindings().filter(b=>b.value.serial==='PHONE1');const a=bindings[0]!.value,b=bindings[1]!.value;
 for(const [index,binding] of [b,a,a].entries()){const job=f.store.jobs(f.batch.id).find(j=>j.channelId===binding.channelId&&j.product.itemId===String(index+1))!;await release(f,job);f.android.enqueue({packageId:job.id,sourceHash:'a'.repeat(64),channelId:binding.channelId,channelRevision:binding.channelRevision,serial:binding.serial,accountId:binding.accountId,dailySetId:f.batch.dailySetId,localDate:f.batch.localDate,shopId:job.product.shopId,itemId:job.product.itemId,videoSha256:job.technical!.sha256!,freshnessAt:at,readyAt:at,rank:index},at);}
 const state=f.android.deviceState('PHONE1');state.currentChannel=b.channelId;state.rotationDate=f.batch.localDate;state.completedInTurn=9;state.uploadOrderRevision=f.android.uploadOrder().revision;state.uploadTurnId='synthetic-existing-turn';f.store.db.prepare('UPDATE android_device_state SET json=? WHERE serial=?').run(JSON.stringify(state),'PHONE1');
 const before=f.store.db.prepare('SELECT total_changes() n').get(),forecast=f.android.forecast(at);assert.equal(forecast[0]!.channelId,b.channelId);assert.equal(forecast[1]!.channelId,a.channelId);const rows=libraryWorkspace(f.store,f.root,{limit:2,state:'READY'},at);assert.deepEqual(rows.rows.map(r=>r.packageId),forecast.slice(0,2).map(r=>r.packageId));const next=libraryWorkspace(f.store,f.root,{limit:2,cursor:2,state:'READY'},at);assert.deepEqual(next.rows.map(r=>r.packageId),forecast.slice(2).map(r=>r.packageId));assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);assert.equal(f.android.deviceState('PHONE1').completedInTurn,9);assert.equal(f.android.deviceState('PHONE1').lease,null);
 }finally{f.close();}});

test('unified job eligibility predicates exclude FAILED, permanently failed, retired/isolated products, library tombstones and workspace suppressions across all 5 surfaces',async()=>{const f=await fixture();try{
 const jobs=f.store.jobs(f.batch.id),ch1=jobs.filter(j=>j.channelId==='channel-01'),jFailed=ch1[0]!,jPerm=ch1[1]!,jRetired=ch1[2]!,jTombstone=ch1[3]!,jHidden=ch1[4]!,jSuppressed=ch1[5]!,jRestored=ch1[6]!,jIsolated=ch1[7]!,jIsolatedOrigin=jobs.find(j=>j.channelId==='channel-02'&&j.product.itemId===jIsolated.product.itemId)!;
 jFailed.state='FAILED';f.store.putJob(jFailed);
 f.store.cache('permanent-failure:'+jPerm.channelId+':'+jPerm.product.shopId+':'+jPerm.product.itemId,{jobId:jPerm.id,channelId:jPerm.channelId,productId:jPerm.product.shopId+':'+jPerm.product.itemId,source:'production',reason:'terminal',at});
 f.store.cache('product-retirement:'+jRetired.product.shopId+':'+jRetired.product.itemId,{productId:jRetired.product.shopId+':'+jRetired.product.itemId,shopId:jRetired.product.shopId,itemId:jRetired.product.itemId,title:jRetired.product.title,imageUrl:null,reason:'retired',retiredAt:at,sourceJobId:jRetired.id,channels:3,cancelledProduction:3,cancelledUploads:0});
 f.store.db.prepare('INSERT INTO library_tombstones(job_id,json) VALUES(?,?)').run(jTombstone.id,JSON.stringify({jobId:jTombstone.id,clearedAt:at}));
 f.store.cache('workspace-reset-hidden:'+jHidden.id,{jobId:jHidden.id,at});
 f.store.db.prepare('INSERT INTO android_suppressions(daily_set_id,product_id,channel_id,json) VALUES(?,?,?,?)').run(f.batch.dailySetId,jSuppressed.product.shopId+':'+jSuppressed.product.itemId,jSuppressed.channelId,JSON.stringify({dailySetId:f.batch.dailySetId,productId:jSuppressed.product.shopId+':'+jSuppressed.product.itemId,channelId:jSuppressed.channelId}));
 f.store.cache('product-restored-job:'+jRestored.id,{jobId:jRestored.id,restoredAt:at});
 const cp={jobId:jIsolatedOrigin.id,requestId:'req-isolated',stage:'ugc' as const,sendAttempted:true,identityBound:false,prompt:'Historical request'};
 jIsolatedOrigin.stage='ugc';jIsolatedOrigin.state='DEFERRED';jIsolatedOrigin.operationId='req-isolated';jIsolatedOrigin.checkpoint=cp;jIsolatedOrigin.submissions=1;
 f.store.putJob(jIsolatedOrigin);
 f.store.putRequest({id:'req-isolated',jobId:jIsolatedOrigin.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:sha256('Historical request'),checkpoint:cp,createdAt:jIsolatedOrigin.createdAt,updatedAt:jIsolatedOrigin.updatedAt,recovery:{checks:3,nextCheckAt:null,exhausted:true,scope:'job',reason:'Unidentified original'}});
 f.store.cache('product-restored-job:'+jIsolatedOrigin.id,{jobId:jIsolatedOrigin.id,restoredAt:at});
 const candidateIds=new Set(productionCandidates(f.service).map(c=>c.id));
 for(const excluded of [jFailed,jPerm,jRetired,jTombstone,jHidden,jSuppressed,jRestored,jIsolated]){
  assert.equal(candidateIds.has(excluded.id),false,'productionCandidates must exclude '+excluded.id);
 }
 for(const suppressedJob of [jPerm,jRetired,jTombstone,jHidden,jSuppressed,jRestored,jIsolated]){
  assert.equal(f.service.generationSuppressed(suppressedJob),true,'generationSuppressed must exclude '+suppressedJob.id);
 }
 const claimIds=new Set(f.queue.preview(jobs.filter(j=>j.state!=='FAILED'),60).map(p=>p.jobId));
 for(const suppressedJob of [jPerm,jRetired,jTombstone,jHidden,jSuppressed,jRestored,jIsolated]){
  assert.equal(claimIds.has(suppressedJob.id),false,'ProductionQueue.suppressed must exclude '+suppressedJob.id);
 }
 const totals=workTotals(f.store);
 assert.equal(totals.workTotal,49);
 assert.equal(totals.workPending,48);
 assert.equal(totals.productionPending,48);
 const excludedProducts=new Set([jRetired.product.itemId,jIsolated.product.itemId]);
 for(const j of jobs)if(![jFailed.id,jPerm.id,jTombstone.id,jHidden.id,jSuppressed.id,jRestored.id].includes(j.id)&&!excludedProducts.has(j.product.itemId)){j.state='FAILED';f.store.putJob(j);}
 const nextDay='2026-10-16T05:00:00.000Z';
 const ws=productionWorkspace(f.service,{day:'2026-10-16',limit:25},nextDay);
 assert.equal(ws.scope.carriedProducts,0);
 }finally{f.close();}});

