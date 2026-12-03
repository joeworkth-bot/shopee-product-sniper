import test from 'node:test';import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {dailyStatus,dailyEligibleItems} from '../src/content/daily.js';
import {bangkokDate} from '../src/core/use-events.js';
test('checkpoint path reads batch metadata without hydrating its cohort; latest revisions retain full product/channel identity and equal ties',()=>{const f=contentFixture();try{const batch=f.service.createBatch('read-efficiency'),base=batch.jobs[0]!;const original=f.store.jobs;f.store.jobs=()=>{throw Error('Must not load prompt-bearing cohort for a file path');};assert.match(f.service.outputPath(base),/r1$/);f.store.jobs=original;const newer={...base,id:'new',revision:2},tie={...newer,id:'tie'},otherShop={...base,id:'other',product:{...base.product,shopId:'2'}};assert.deepEqual(f.service.latestJobs({...batch,jobs:[base,newer,tie,otherShop]}).map(j=>j.id),['new','tie','other']);}finally{f.close();}});
test('suppression hints read only immutable batch metadata and retain product, channel and day fences',()=>{const f=contentFixture();try{const batch=f.service.createBatch('suppression-read'),job=batch.jobs[0]!,q=new AndroidQueue(f.store);q.suppress(batch.dailySetId,job.product.shopId+':'+job.product.itemId,job.channelId,'owned-clear');f.store.jobs=()=>{throw Error('Whole cohort read in suppression hint');};assert.equal(f.service.generationSuppressed(job),true);assert.equal(f.service.generationSuppressed({...job,product:{...job.product,itemId:'other'}}),false);assert.equal(f.service.generationSuppressed({...job,channelId:'other-channel'}),false);assert.equal(f.service.generationSuppressed({...job,batchId:'missing'}),false);for(const invalid of [{unexpected:'identity'},true]){f.store.db.prepare('UPDATE batches SET json=? WHERE id=?').run(JSON.stringify({...batch,jobs:[],dailySetId:invalid}),batch.id);assert.throws(()=>f.service.generationSuppressed(job),'malformed identity must fail closed as before; never coerce it to an unsuppressed string');}f.store.db.prepare('UPDATE batches SET json=? WHERE id=?').run(JSON.stringify({...batch,jobs:[],dailySetId:[batch.dailySetId]}),batch.id);assert.equal(f.service.generationSuppressed(job),true,'preserve the original SQLite array-binding suppression behavior for legacy malformed data');}finally{f.close();}});

test('daily read hydrates current batches only while preserving backlog, current jobs, legacy drafts and receipt semantics',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString(),batch=f.service.createBatch('daily-cost-current'),old={...batch,id:'cost-old-batch',dailySetId:'old-source-set',localDate:bangkokDate(new Date(Date.parse(at)-86400000).toISOString())};
  f.store.putBatch(old);for(const j of batch.jobs)f.store.putJob({...j,id:'old-'+j.id,batchId:old.id,plan:{...j.plan,videoPrompt:'ข้อมูลสังเคราะห์'.repeat(500)}});
  const oldJobs=f.store.jobs(old.id),cancelled=oldJobs[0]!,held=oldJobs[1]!;cancelled.state='CANCELLED';f.store.putJob(cancelled);held.state='WAITING';f.store.putJob(held);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('cost-receipt',oldJobs[2]!.id,'submitted','{}');
  const batches=f.store.allBatches(),all=batches.flatMap(b=>f.service.latestJobs(f.service.getBatch(b.id))),pending=all.filter(j=>j.state!=='CANCELLED'&&(!j.studio||j.state!=='DRAFT')&&j.id!==oldJobs[2]!.id),backlog=pending.filter(j=>f.service.getBatch(j.batchId).localDate<bangkokDate(at)),daily=f.selection.read(at);
  const expected={jobs:all.filter(j=>f.service.getBatch(j.batchId).dailySetId===daily.dailySetId),backlog,carriedProducts:daily.items.filter(i=>backlog.some(j=>j.product.shopId===i.shopId&&j.product.itemId===i.itemId)).map(i=>i.shopId+':'+i.itemId)};
  let reads=0;const original=f.store.jobs.bind(f.store);f.store.jobs=id=>{reads++;return original(id);};const changes=(f.store.db.prepare('SELECT total_changes() n').get() as {n:number}).n;
  const result=dailyStatus(f.service,at);
  assert.deepEqual({jobs:result.jobs,backlog:result.backlog,carriedProducts:result.carriedProducts},expected);
  assert.equal(reads,batches.filter(b=>b.dailySetId===daily.dailySetId).length,'only current Prompt-bearing cohorts may be hydrated; historical backlog must use filtered jobs');
  assert.equal((f.store.db.prepare('SELECT total_changes() n').get() as {n:number}).n,changes,'read path must not mutate Content');
  assert.ok(result.backlog.some(j=>j.state==='DRAFT'&&!j.studio),'legacy drafts stay pending');assert.ok(result.backlog.some(j=>j.id===held.id&&j.state==='WAITING'));
 }finally{f.close();}
});

test('daily eligibility reads packages once for many receipts and retains source-set and qualified observation rules',()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('eligible-cost'),job=batch.jobs[0]!,daily=f.selection.read(new Date().toISOString());
  f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run('eligible-package',job.id,JSON.stringify({id:'eligible-package',product:{shopId:job.product.shopId,itemId:job.product.itemId},lineage:{dailySetId:daily.dailySetId}}));
  for(let i=0;i<40;i++)f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('eligible-receipt-'+i,'eligible-package',i%2?'published':'submitted','{}');
  f.db.prepare("UPDATE daily_items SET status='used' WHERE daily_item_id=?").run(job.product.dailyItemId);const current=f.selection.read(new Date().toISOString());
  let reads=0;const original=f.store.packages.bind(f.store);f.store.packages=()=>{reads++;return original();};
  const result=dailyEligibleItems(f.service,current);assert.equal(reads,1,'receipt count must not multiply full package reads');assert.equal(result.length,current.items.length);assert.ok(result.some(i=>i.dailyItemId===job.product.dailyItemId));
 }finally{f.close();}
});
