import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixtureProduct} from './content-fixtures.js';
import {PublicationLedger} from '../src/content/publication.js';
import type {ContentPackage} from '../src/content/contracts.js';
import {AndroidQueue} from '../src/android/queue.js';
import {startDaily,dailyEligibleItems} from '../src/content/daily.js';
import {ProductionQueue} from '../src/content/production-queue.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {sha256} from '../src/content/copy-review.js';
import {restoreProduct,replenishRetiredProducts,retireProduct,retiredProducts,isProductRetired,syncRetiredProducts} from '../src/content/product-retirement.js';
import {productionWorkspace} from '../src/content/production-workspace.js';
import {ContentService} from '../src/content/service.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
function setup(channels=3){const f=contentFixture(),q=new AndroidQueue(f.store);for(let n=4;n<=channels;n++)f.store.putChannel({...f.store.channels()[0]!,id:'channel-0'+n,name:'Channel '+n});const p=join(f.root,'presenter.bin');writeFileSync(p,'fixture');f.store.putAsset({id:'pq-presenter',role:'presenter',path:p,mime:'image/png',bytes:7,sha256:sha256('fixture'),jobId:null});for(const [i,c]of f.store.channels().entries()){const serial=i===1?'PHONE2':'PHONE1';if(!q.devices().some(d=>d.value.serial===serial))q.putDevice(0,{serial,name:serial,systemPort:8250+i,paused:false});const next={...c,revision:c.revision+1,presenterAssetId:'pq-presenter',deviceId:serial,publishingAccountId:'account'+i};f.store.putChannel(next);q.putBinding(0,{channelId:c.id,channelRevision:next.revision,serial,accountId:next.publishingAccountId,order:i+1,enabled:true,paused:false});setChannelControl(f.store,c.id,0,'ACTIVE');}const batch=startDaily(f.service,'pq-fixture');return {...f,queue:new ProductionQueue(f.store),batch};}
test('permanent retirement cancels idle production work, denies future dates and leaves sent evidence intact',()=>{const f=setup();try{
 const job=f.batch.jobs[0]!,productId=job.product.shopId+':'+job.product.itemId,cohort=f.batch.jobs.filter(j=>j.product.itemId===job.product.itemId);
 const request={id:'retired-pending',jobId:job.id,stage:job.stage,attempt:1,status:'WAITING' as const,promptHash:'fixture',checkpoint:{sendAttempted:true,identityBound:true},createdAt:job.createdAt,updatedAt:job.updatedAt};f.store.putRequest(request);
 const result=retireProduct(f.service,job.id,'retirement-fixture-command',{expectedUpdatedAt:job.updatedAt,reason:'copyright'});
 assert.equal(result.channels,3);assert.equal(result.cancelledProduction,2);assert.equal(retiredProducts(f.store).length,1);assert.deepEqual(f.service.getJob(job.id),job);assert.deepEqual(f.store.request(request.id),request);
 for(const idle of cohort.filter(j=>j.id!==job.id)){const cancelled=f.service.getJob(idle.id);assert.equal(cancelled.state,'CANCELLED');assert.equal(cancelled.error,'copyright');}
 for(const j of cohort)assert.equal(f.service.generationSuppressed(j),true);
 assert.equal(new AndroidQueue(f.store).suppressed('any-future-day',productId,'new-channel'),true);
 assert.equal(f.selection.read(new Date().toISOString()).items.some(i=>i.itemId===job.product.itemId),false);
 assert.equal(dailyEligibleItems(f.service,{...f.selection.read(new Date().toISOString()),items:f.repos.dailyItems.listForSet(f.batch.dailySetId)}).some(i=>i.itemId===job.product.itemId),false);
 assert.ok(f.queue.preview(f.batch.jobs,100).every(p=>!cohort.some(j=>j.id===p.jobId)));
 assert.ok(productionWorkspace(f.service,{limit:50}).rows.every(j=>!cohort.some(c=>c.id===j.id)));
 assert.equal(isProductRetired(f.store,'other-shop:'+job.product.itemId),false);
 }finally{f.close();}});
test('retirement removes every safely waiting upload from the queue with the same reason and preserves submitted evidence',()=>{const f=setup();try{
 const cohort=f.batch.jobs.filter(j=>j.product.itemId===f.batch.jobs[0]!.product.itemId),job=cohort[0]!,productId=job.product.shopId+':'+job.product.itemId,android=new AndroidQueue(f.store),at=new Date().toISOString(),reason='สินค้านี้มีข้อจำกัดด้านลิขสิทธิ์';
 const queued=cohort.map((j,index)=>{const channel=f.store.channel(j.channelId)!;return android.enqueue({packageId:'retirement-upload-'+index,sourceHash:'a'.repeat(64),channelId:j.channelId,channelRevision:channel.revision,serial:channel.deviceId!,accountId:channel.publishingAccountId!,dailySetId:f.batch.dailySetId,localDate:f.batch.localDate,shopId:j.product.shopId,itemId:j.product.itemId,videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:index+1},at);});
 android.holdForData(queued[1]!.packageId,queued[1]!.updatedAt,'รอตรวจข้อมูล',at);
 const sent={...queued[2]!,state:'SENT' as const,attemptId:'durable-sent',error:null,updatedAt:at};f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(sent.state,JSON.stringify(sent),sent.packageId);
 const result=retireProduct(f.service,job.id,'retire-waiting-upload-command',{expectedUpdatedAt:job.updatedAt,reason});
 assert.equal(result.cancelledProduction,3);assert.equal(result.cancelledUploads,2);
 for(const j of cohort){const cancelled=f.service.getJob(j.id);assert.equal(cancelled.state,'CANCELLED');assert.equal(cancelled.error,reason);}
 for(const p of queued.slice(0,2)){assert.equal(android.item(p.packageId),undefined,'safely waiting upload is no longer a queue member');const removal=f.store.cached<{reason:string;productId:string}>('product-retirement-queue-removal:'+p.packageId);assert.equal(removal?.reason,reason);assert.equal(removal?.productId,productId);}
 assert.deepEqual(android.item(sent.packageId),sent,'durable SENT evidence is never rewritten by retirement');
 for(const row of f.store.db.prepare('SELECT json FROM android_suppressions WHERE product_id=?').all(productId) as {json:string}[])assert.equal(JSON.parse(row.json).reason,reason);
 }finally{f.close();}});
test('retirement replay is stable, conflicts reject, and startup repairs a missing selection projection',()=>{const f=setup();try{
 const j=f.batch.jobs[0]!,body={expectedUpdatedAt:j.updatedAt,reason:'copyright'},first=retireProduct(f.service,j.id,'retire-idempotent-command',body);
 assert.deepEqual(retireProduct(f.service,j.id,'retire-idempotent-command',body),first);
 assert.throws(()=>retireProduct(f.service,j.id,'retire-idempotent-command',{...body,reason:'changed'}));
 assert.throws(()=>retireProduct(f.service,j.id,'retire-stale-command',{...body,expectedUpdatedAt:'2000-01-01T00:00:00.000Z'}));
 f.db.prepare('DELETE FROM settings WHERE setting_key=?').run('retired-product:'+first.productId);new ContentService(f.root,f.store,f.repos,f.selection);
 assert.ok(f.repos.settings.get('retired-product:'+first.productId));syncRetiredProducts(f.store,f.repos);assert.equal(retiredProducts(f.store).length,1);
 }finally{f.close();}});
test('retiring a claimed product releases its logical slot only after active local operation finishes',()=>{const f=setup();try{
 const claim=f.queue.claim(f.batch.jobs,undefined,{productionRecovery:true})!,j=f.service.getJob(claim.jobId),before=structuredClone(j);
 retireProduct(f.service,j.id,'retire-claimed-command',{expectedUpdatedAt:j.updatedAt,reason:'copyright'});
 f.queue.reconcile({isBusy:()=>true});assert.equal(f.queue.activeClaims().length,1);
 f.queue.reconcile();assert.equal(f.queue.activeClaims().length,0);assert.equal(new ProductionRecovery(f.store).chain(j.id)?.state,'cancelled');assert.deepEqual(f.service.getJob(j.id),before);
 assert.ok(f.queue.claim(f.batch.jobs)?.jobId!==j.id);
 }finally{f.close();}});

test('retirement replaces six channel jobs to restore120, preserving OFF controls and immutable evidence',()=>{const f=setup(6);try{
 fixtureProduct(f.repos,'21');const q=new AndroidQueue(f.store),policy=q.policy();q.setPolicy(policy.revision,{...policy.value,enabled:true,productionEnabled:false,publishingEnabled:false});
 const j=f.batch.jobs[0]!,before=f.store.db.prepare('SELECT * FROM jobs ORDER BY id').all(),body={expectedUpdatedAt:j.updatedAt,reason:'copyright'},controls=q.policy();
 retireProduct(f.service,j.id,'refill-six-channel-command',body);
 assert.equal(f.selection.read(new Date().toISOString()).selectedCount,20);
 assert.equal(productionWorkspace(f.service).summary.total,120);
 const newJobs=f.store.jobs(f.batch.id).filter(x=>x.product.itemId==='21');assert.equal(newJobs.length,6);assert.ok(newJobs.every(x=>x.state==='PREPARING'&&x.submissions===0&&!x.operationId));
 assert.deepEqual(q.policy(),controls);for(const row of before as {id:string;product_id:string;json:string}[]){const actual=f.store.db.prepare('SELECT * FROM jobs WHERE id=?').get(row.id) as typeof row&{state:string};if(row.product_id!==j.product.shopId+':'+j.product.itemId){assert.deepEqual(actual,row);continue;}const prior=JSON.parse(row.json),cancelled=JSON.parse(actual.json);assert.equal(actual.state,'CANCELLED');assert.equal(cancelled.state,'CANCELLED');assert.equal(cancelled.error,'copyright');delete prior.state;delete prior.error;delete prior.updatedAt;delete cancelled.state;delete cancelled.error;delete cancelled.updatedAt;assert.deepEqual(cancelled,prior);}
 retireProduct(f.service,j.id,'refill-six-channel-command',body);replenishRetiredProducts(f.service);assert.equal(f.store.jobs(f.batch.id).length,126);
 }finally{f.close();}});
test('normal reconciliation catches prior retirement and selection-only crash while preserving paused batch',()=>{const f=setup();try{
 const j=f.batch.jobs[0]!;retireProduct(f.service,j.id,'refill-later-command',{expectedUpdatedAt:j.updatedAt,reason:'copyright'});
 assert.equal(f.selection.read(new Date().toISOString()).selectedCount,19);
 fixtureProduct(f.repos,'21');f.selection.refresh(); // Collector commit succeeded before the content job transaction.
 const b=f.service.pause(f.batch.id);
 const result=replenishRetiredProducts(f.service);assert.equal(result.created,3);assert.equal(result.reason,null);assert.equal(f.service.getBatch(b.id).state,'PAUSED');
 assert.equal(f.store.jobs(b.id).length,63);assert.equal(replenishRetiredProducts(f.service).created,0);
 f.service.refreshRuns();assert.equal(f.service.getBatch(b.id).state,'PAUSED','refill remains paused through coordinator reconciliation');assert.ok(f.store.runs(b.id).every(run=>run.state==='PAUSED'));
 assert.equal(f.service.resumeBatch(b.id).state,'RUNNING','explicit resume releases the paused refill');
 }finally{f.close();}});
test('shortage remains honest; closed and future-day cohorts cannot be refilled from old source',()=>{const f=setup();try{
 const j=f.batch.jobs[0]!;retireProduct(f.service,j.id,'refill-shortage-command',{expectedUpdatedAt:j.updatedAt,reason:'copyright'});
 const result=replenishRetiredProducts(f.service);assert.equal(result.created,0);assert.match(result.reason!,/ไม่พอ/);assert.equal(productionWorkspace(f.service).summary.total,57);
 fixtureProduct(f.repos,'21');const tomorrow=new Date(Date.now()+86400000).toISOString();assert.equal(replenishRetiredProducts(f.service,tomorrow).created,0);
 f.repos.dailySets.setStatus(f.batch.dailySetId,'closed',new Date().toISOString());assert.equal(replenishRetiredProducts(f.service).created,0);assert.equal(f.store.jobs(f.batch.id).length,60);
 }finally{f.close();}});
test('applying controls defers reconciliation and permanent retired candidates never return',()=>{const f=setup();try{
 fixtureProduct(f.repos,'21');const j=f.batch.jobs[0]!;
 f.repos.settings.set({key:'workspace:controls',value:{state:'applying',desired:{production:false}}});
 retireProduct(f.service,j.id,'refill-applying-command',{expectedUpdatedAt:j.updatedAt,reason:'copyright'});assert.equal(f.store.jobs(f.batch.id).length,60);
 f.repos.settings.set({key:'workspace:controls',value:{state:'applied',desired:{production:false}}});assert.equal(replenishRetiredProducts(f.service).created,3);
 assert.equal(f.selection.read(new Date().toISOString()).items.some(i=>i.itemId===j.product.itemId),false);
 assert.equal(f.store.jobs(f.batch.id).filter(x=>x.product.itemId===j.product.itemId).length,3);
 }finally{f.close();}});

test('restoring a missing presenter retries the skipped replacement channel exactly once',()=>{const f=setup();try{
 fixtureProduct(f.repos,'21');const channel=f.store.channels()[0]!;f.store.putChannel({...channel,revision:channel.revision+1,presenterAssetId:null});
 const j=f.batch.jobs[0]!;retireProduct(f.service,j.id,'refill-presenter-command',{expectedUpdatedAt:j.updatedAt,reason:'copyright'});
 assert.equal(f.store.jobs(f.batch.id).filter(x=>x.product.itemId==='21').length,2);assert.equal(replenishRetiredProducts(f.service).created,0);
 f.store.putChannel({...channel,revision:channel.revision+2});assert.equal(replenishRetiredProducts(f.service).created,1);assert.equal(replenishRetiredProducts(f.service).created,0);
 assert.equal(productionWorkspace(f.service).summary.total,60);
 }finally{f.close();}});

test('explicit restoration is audited, repairs projection, preserves provider evidence and rejects stale/new-retirement replay',()=>{const f=setup();try{
 const j=f.batch.jobs[0]!,r=retireProduct(f.service,j.id,'restore-retire-command',{expectedUpdatedAt:j.updatedAt,reason:'test'}),before=f.store.db.prepare('SELECT * FROM jobs ORDER BY id').all();
 const result=restoreProduct(f.service,r.productId,'restore-command-fixture',{expectedRetiredAt:r.retiredAt});assert.equal(isProductRetired(f.store,r.productId),false);assert.equal(f.repos.settings.get('retired-product:'+r.productId),undefined);assert.equal(f.selection.read(new Date().toISOString()).selectedCount,19);assert.equal(f.service.generationSuppressed(j),true);assert.deepEqual(f.store.db.prepare('SELECT * FROM jobs ORDER BY id').all(),before);
 f.repos.settings.set({key:'retired-product:'+r.productId,value:{...r}});syncRetiredProducts(f.store,f.repos);assert.equal(f.repos.settings.get('retired-product:'+r.productId),undefined);
 assert.deepEqual(restoreProduct(f.service,r.productId,'restore-command-fixture',{expectedRetiredAt:r.retiredAt}),result);
 const again=retireProduct(f.service,j.id,'restore-retire-again',{expectedUpdatedAt:f.service.getJob(j.id).updatedAt,reason:'new reason'});restoreProduct(f.service,r.productId,'restore-command-fixture',{expectedRetiredAt:r.retiredAt});assert.equal(isProductRetired(f.store,r.productId),true);assert.ok(f.repos.settings.get('retired-product:'+r.productId));assert.throws(()=>restoreProduct(f.service,r.productId,'restore-stale-command',{expectedRetiredAt:'2000-01-01T00:00:00.000Z'}));assert.equal(retiredProducts(f.store)[0]!.reason,again.reason);
 }finally{f.close();}});

test('restoring after replacement keeps target20 and120 visible jobs without reviving old work',()=>{const f=setup(6);try{
 fixtureProduct(f.repos,'21');const j=f.batch.jobs[0]!,r=retireProduct(f.service,j.id,'restore-after-refill-retire',{expectedUpdatedAt:j.updatedAt,reason:'test'});assert.equal(productionWorkspace(f.service).summary.total,120);
 restoreProduct(f.service,r.productId,'restore-after-refill-restore',{expectedRetiredAt:r.retiredAt});assert.equal(f.selection.read(new Date().toISOString()).selectedCount,20);assert.equal(productionWorkspace(f.service).summary.total,120);assert.equal(f.service.generationSuppressed(j),true);assert.equal(f.queue.preview(f.store.jobs(f.batch.id),120).some(x=>x.jobId===j.id),false);
 }finally{f.close();}});

test('restored historical READY package cannot acquire publication intent',()=>{const f=setup();try{
 const j=f.batch.jobs[0]!,p:ContentPackage={schemaVersion:1,id:j.id,jobId:j.id,batchId:j.batchId,channelId:j.channelId,revision:1,localDate:f.batch.localDate,platform:'shopee_video',publicationKey:'restore:'+j.id,video:{file:'video.mp4',sha256:'abc',duration:10},product:{shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,url:j.product.productUrl},caption:'caption',release:{kind:'automatic',at:j.createdAt},target:{deviceId:j.channel.deviceId,accountId:j.channel.publishingAccountId},status:'READY'};f.store.putPackage(p);const ledger=new PublicationLedger(f.store,f.db,f.repos);assert.equal(ledger.mayPublish(p.id),true);
 const r=retireProduct(f.service,j.id,'restore-publication-retire',{expectedUpdatedAt:j.updatedAt,reason:'test'});restoreProduct(f.service,r.productId,'restore-publication-restore',{expectedRetiredAt:r.retiredAt});assert.equal(ledger.mayPublish(p.id),false);assert.equal(ledger.beginPublishing(p.id,'restore-should-not-post'),false);assert.deepEqual(f.store.packages().find(x=>x.id===p.id),p);
 }finally{f.close();}});
