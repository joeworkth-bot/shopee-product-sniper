import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync,writeFileSync} from 'node:fs';
import {contentFixture} from './content-fixtures.js';
import type {ContentPackage} from '../src/content/contracts.js';
import {PublicationLedger} from '../src/content/publication.js';
import {PackageHandoffs} from '../src/android/handoff.js';

function fixture(){const f=contentFixture(),batch=f.service.createBatch('handoff-fixture'),job=batch.jobs[0]!,at=new Date().toISOString();
 job.state='APPROVED';job.plan.caption='ทดสอบ 👟';job.videoAssetId='fixture-video';job.technical={technicalPass:true,sha256:'a'.repeat(64),duration:10};f.store.putAsset({id:'fixture-video',role:'video',path:join(f.root,'fixture.mp4'),mime:'video/mp4',sha256:'a'.repeat(64),bytes:1,jobId:job.id});f.service.saveJob(job);
 const pkg:ContentPackage={schemaVersion:1,id:job.id,jobId:job.id,batchId:batch.id,channelId:job.channelId,revision:job.revision,localDate:batch.localDate,platform:'shopee_video',publicationKey:`${batch.localDate}:${job.channelId}:${job.product.shopId}:${job.product.itemId}`,video:{file:'video.mp4',sha256:'a'.repeat(64),duration:10},product:{shopId:job.product.shopId,itemId:job.product.itemId,title:job.product.title,url:job.product.productUrl},caption:job.plan.caption,release:{kind:'automatic',at},target:{deviceId:null,accountId:null},status:'READY',lineage:{dailySetId:batch.dailySetId,sourceRoundId:'r',observationId:job.product.observationId,dailyItemId:job.product.dailyItemId}};
 f.store.putPackage(pkg);const channel=f.store.channel(job.channelId)!;f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'REDMI01',publishingAccountId:'account-01',updatedAt:at});
 return {...f,pkg,job,target:{channelId:job.channelId,serial:'REDMI01',accountId:'account-01'},handoffs:new PackageHandoffs(f.store,join(f.root,'handoffs')),revision:channel.revision+1};}

test('immutable handoff binds an unbound normal package without rewriting historical jobs or packages',()=>{const f=fixture();try{
 const prior=JSON.stringify(f.store.packages()),job=JSON.stringify(f.store.job(f.job.id));const h=f.handoffs.prepare(f.pkg.id,f.target,f.revision);
 assert.equal(h.package.target.deviceId,'REDMI01');assert.equal(h.package.target.accountId,'account-01');assert.equal(h.package.id,f.pkg.id);assert.match(h.sourceHash,/^[a-f0-9]{64}$/);
 assert.deepEqual(f.handoffs.prepare(f.pkg.id,{accountId:'account-01',serial:'REDMI01',channelId:f.target.channelId},f.revision),h);
 assert.deepEqual(new PackageHandoffs(f.store,join(f.root,'handoffs')).read(f.pkg.id),h);
 assert.equal(JSON.stringify(f.store.packages()),prior);assert.equal(JSON.stringify(f.store.job(f.job.id)),job);
 }finally{f.close();}});

test('wrong channel revision/account/serial and superseded job cannot create a handoff',()=>{const f=fixture();try{
 assert.throws(()=>f.handoffs.prepare(f.pkg.id,f.target,f.revision-1),/revision|binding/i);
 assert.throws(()=>f.handoffs.prepare(f.pkg.id,{...f.target,accountId:'wrong'},f.revision),/binding/i);
 assert.throws(()=>f.handoffs.prepare(f.pkg.id,{...f.target,serial:'127.0.0.1:5555'},f.revision),/serial|USB/i);
 f.store.putJob({...f.job,id:'newer-job',revision:f.job.revision+1});assert.throws(()=>f.handoffs.prepare(f.pkg.id,f.target,f.revision),/latest|supersed/i);
 }finally{f.close();}});

test('handoff reads only its source and still detects fresh supersession and binding changes',()=>{const f=fixture();try{
 f.store.putJob({...f.job,id:'other-product',revision:f.job.revision+1,product:{...f.job.product,itemId:'999999'}});
 f.store.packages=()=>{throw Error('unbounded package hydration');};
 f.store.batch=()=>{throw Error('unbounded batch hydration');};
 const h=f.handoffs.prepare(f.pkg.id,f.target,f.revision);
 assert.deepEqual(f.handoffs.read(f.pkg.id),h);
 const c=f.store.channel(f.pkg.channelId)!;
 f.store.putChannel({...c,revision:c.revision+1,deviceId:'OTHER01'});
 assert.throws(()=>f.handoffs.read(f.pkg.id),/binding/);
 f.store.putChannel({...c,revision:c.revision+2});
 f.store.putJob({...f.job,id:'fresh-successor',revision:f.job.revision+1});
 assert.throws(()=>f.handoffs.prepare(f.pkg.id,f.target,c.revision+2),/supersed/);
 }finally{f.close();}});

test('handoff rejects a canonical successor even when existing SQL identity columns are stale',()=>{const f=fixture();try{
 const other={...f.job,id:'drifted-successor',product:{...f.job.product,itemId:'999999'}};
 f.store.putJob(other);const h=f.handoffs.prepare(f.pkg.id,f.target,f.revision);assert.equal(h.package.id,f.pkg.id);
 f.store.putJob({...other,product:f.job.product,revision:f.job.revision+1});
 assert.throws(()=>f.handoffs.read(f.pkg.id),/supersed/);
 const sql="SELECT 1 FROM jobs WHERE batch_id=? AND json_extract(json,'$.channelId')=? AND json_extract(json,'$.product.shopId')=? AND json_extract(json,'$.product.itemId')=? AND json_extract(json,'$.revision')>? LIMIT 1";
 assert.match(JSON.stringify(f.store.db.prepare('EXPLAIN QUERY PLAN '+sql).all(f.job.batchId,f.job.channelId,f.job.product.shopId,f.job.product.itemId,f.job.revision)),/SEARCH jobs USING.*content_job_canonical_revision/);
 }finally{f.close();}});

test('old qualified product evidence can create an immutable handoff',()=>{const f=fixture();try{
 f.job.product.observedAt=new Date(Date.now()-7*86400000).toISOString();f.service.saveJob(f.job);assert.equal(f.handoffs.prepare(f.pkg.id,f.target,f.revision).package.id,f.pkg.id);
 }finally{f.close();}});

test('source tampering, changed bindings and handoff tampering fail closed across restarts',()=>{const f=fixture();try{
 const h=f.handoffs.prepare(f.pkg.id,f.target,f.revision);f.store.putPackage({...f.pkg,caption:'changed'});assert.throws(()=>f.handoffs.read(f.pkg.id),/source|identity/i);f.store.putPackage(f.pkg);
 const c=f.store.channel(f.pkg.channelId)!;f.store.putChannel({...c,revision:c.revision+1,updatedAt:new Date().toISOString()});assert.throws(()=>f.handoffs.read(f.pkg.id),/revision|binding/i);
 }finally{f.close();}
 const g=fixture();try{g.handoffs.prepare(g.pkg.id,g.target,g.revision);const file=join(g.root,'handoffs',g.pkg.id+'.json'),record=JSON.parse(readFileSync(file,'utf8'));record.package.target.accountId='other';writeFileSync(file,JSON.stringify(record));assert.throws(()=>g.handoffs.read(g.pkg.id),/handoff|identity|binding/i);}finally{g.close();}});

test('bound read adapter uses normal publication ledger; transfer is not use, uncertainty fences retries and published replay is idempotent',()=>{const f=fixture();try{
 const h=f.handoffs.prepare(f.pkg.id,f.target,f.revision),pubStore=f.handoffs.publicationStore(f.pkg.id),ledger=new PublicationLedger(pubStore,f.db,f.repos),at=new Date().toISOString();
 pubStore.packages=()=>{throw Error('unbounded package hydration in PublicationLedger');};
 ledger.delivered(f.target,{packageId:f.pkg.id,serial:f.target.serial,remotePath:'/owned/video.mp4',sha256:f.pkg.video.sha256,verifiedAt:at});assert.equal(f.repos.useEvents.listForProduct(f.pkg.product.shopId,f.pkg.product.itemId).length,0);
 assert.equal(ledger.beginPublishing(f.pkg.id,'attempt-one'),true);assert.equal(ledger.beginPublishing(f.pkg.id,'attempt-two'),false);
 const proof={publicationKey:f.pkg.publicationKey,packageId:f.pkg.id,channelId:f.pkg.channelId,accountId:f.target.accountId,shopId:f.pkg.product.shopId,itemId:f.pkg.product.itemId,postId:'post-1',postUrl:'https://shopee.co.th/video/post-1',evidence:['fixture-only'],verifiedAt:at};
 ledger.published(proof);ledger.published(proof);assert.equal(f.repos.useEvents.listForProduct(f.pkg.product.shopId,f.pkg.product.itemId).length,1);assert.equal(ledger.mayPublish(f.pkg.id),false);assert.equal(f.store.packages()[0]!.target.accountId,null);
 }finally{f.close();}});

test('Shopee UTF-16 limit is enforced even if Unicode point count fits',()=>{const f=fixture();try{f.job.plan.caption='ก'.repeat(149)+'👟';f.service.saveJob(f.job);f.store.putPackage({...f.pkg,caption:f.job.plan.caption});assert.throws(()=>f.handoffs.prepare(f.pkg.id,f.target,f.revision),/caption|150/i);}finally{f.close();}});

test('changed video asset or technical hash fences the immutable package handoff',()=>{const f=fixture();try{f.handoffs.prepare(f.pkg.id,f.target,f.revision);f.job.technical={...f.job.technical!,sha256:'b'.repeat(64)};f.service.saveJob(f.job);assert.throws(()=>f.handoffs.read(f.pkg.id),/video|identity/i);}finally{f.close();}});

test('existing uncertain handoff reconciles after a prompt/name revision without allowing a new submission or physical remap',()=>{
 const f=fixture();try{
  f.handoffs.prepare(f.pkg.id,f.target,f.revision);assert.throws(()=>f.handoffs.readForReconciliation(f.pkg.id),/intent/);
  const original=new PublicationLedger(f.handoffs.publicationStore(f.pkg.id),f.db,f.repos);assert.equal(original.beginPublishing(f.pkg.id,'existing-attempt'),true);
  const c=f.store.channel(f.pkg.channelId)!;f.store.putChannel({...c,name:'Updated metadata',revision:c.revision+1});
  assert.throws(()=>f.handoffs.read(f.pkg.id),/revision/);assert.equal(f.handoffs.readForReconciliation(f.pkg.id).package.id,f.pkg.id);
  const reconcileStore=f.handoffs.publicationStoreForReconciliation(f.pkg.id);reconcileStore.packages=()=>{throw Error('unbounded package hydration in reconciliation');};
  const reconciler=new PublicationLedger(reconcileStore,f.db,f.repos);assert.equal(reconciler.beginPublishing(f.pkg.id,'must-not-send'),false);
  reconciler.published({publicationKey:f.pkg.publicationKey,packageId:f.pkg.id,channelId:f.pkg.channelId,accountId:f.target.accountId,shopId:f.pkg.product.shopId,itemId:f.pkg.product.itemId,postId:'existing-post',postUrl:'https://shopee.co.th/video/existing-post',evidence:['fixture-only'],verifiedAt:new Date().toISOString()});
  assert.equal(f.repos.useEvents.listForProduct(f.pkg.product.shopId,f.pkg.product.itemId).length,1);
  f.store.putChannel({...c,revision:c.revision+2,deviceId:'OTHER01'});assert.throws(()=>f.handoffs.readForReconciliation(f.pkg.id),/binding/);
 }finally{f.close();}
});
