import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {dailyStatus,dailyCarriedProducts} from '../src/content/daily.js';
import {bangkokDate} from '../src/core/use-events.js';
import {isWorkspaceHidden} from '../src/content/workspace-reset.js';
import type {ContentService} from '../src/content/service.js';

// Retained old implementation is an equivalence oracle, including equal revisions.
function historicalStatus(s:ContentService,at:string){
 const daily=s.selection.read(at),batches=s.store.allBatches(),metadata=new Map(batches.map(b=>[b.id,b]));
 const jobs=batches.flatMap(b=>s.latestJobs({...b,jobs:s.store.jobs(b.id)}));
 const published=new Set((s.store.db.prepare("SELECT package_id FROM publication_receipts WHERE kind IN ('published','submitted')").all() as {package_id:string}[]).map(r=>r.package_id));
 const backlog=jobs.filter(j=>!s.generationSuppressed(j)&&j.state!=='CANCELLED'&&(!j.studio||j.state!=='DRAFT')&&!published.has(j.id)&&metadata.get(j.batchId)!.localDate<bangkokDate(at));
 const carried=new Set(backlog.map(j=>`${j.product.shopId}:${j.product.itemId}`));
 return {daily,products:daily.items.map(i=>{const o=s.repos.observations.get(i.observationId);return {dailyItemId:i.dailyItemId,title:o?.title??`${i.shopId}:${i.itemId}`,imageUrl:o?.imageUrl??null};}),jobs:jobs.filter(j=>metadata.get(j.batchId)!.dailySetId===daily.dailySetId&&!isWorkspaceHidden(s.store,j.id)),backlog:backlog.filter(j=>!isWorkspaceHidden(s.store,j.id)),carriedProducts:daily.items.filter(i=>carried.has(`${i.shopId}:${i.itemId}`)).map(i=>`${i.shopId}:${i.itemId}`)};
}

test('daily status preserves latest/backlog/suppression while avoiding whole historical batch hydration',()=>{
 const f=contentFixture();try{
  const current=f.service.createBatch('daily-perf'),old={...current,id:'old-batch',dailySetId:'old-set',localDate:'2020-01-01'};f.store.putBatch(old);
  const seed=current.jobs[0]!;
  for(let i=0;i<30;i++)f.store.putJob({...seed,id:'old-'+i,batchId:old.id,product:{...seed.product,itemId:String(i+1)},state:i<10?'NEEDS_FIX':'CANCELLED'});
  f.store.putJob({...f.store.job('old-0')!,id:'newer-cancelled',revision:2,state:'CANCELLED'});
  f.store.putJob({...f.store.job('old-1')!,id:'other-channel',channelId:current.jobs.find(j=>j.channelId!==seed.channelId)!.channelId});
  f.store.cache('workspace-reset-hidden:old-2',{});f.store.cache('product-restored-job:old-3',{});f.store.cache('product-retirement:1:5',{});
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('sent-history','old-5','submitted','{}');
  f.store.putJob({...seed,id:'legacy-draft',batchId:old.id,product:{...seed.product,itemId:'31'},state:'DRAFT'});
  f.store.putJob({...seed,id:'studio-draft',batchId:old.id,product:{...seed.product,itemId:'32'},state:'DRAFT'});
  f.store.db.prepare("UPDATE jobs SET json=json_set(json,'$.studio',json('{}')) WHERE id='studio-draft'").run();
  const at=new Date().toISOString(),expected=historicalStatus(f.service,at),read=f.store.jobs.bind(f.store),wholeReads:string[]=[];
  f.store.jobs=id=>{wholeReads.push(id);return read(id);};
  assert.deepEqual(dailyStatus(f.service,at),expected);
  assert.equal(wholeReads.includes(old.id),false,'background history must not hydrate a whole historical batch');
  wholeReads.length=0;
  assert.deepEqual(dailyCarriedProducts(f.service,expected.daily,at),expected.carriedProducts);
  assert.deepEqual(wholeReads,[],'background carried membership must not hydrate current batch either');
  assert.ok(expected.backlog.some(j=>j.id==='legacy-draft'));
  assert.ok(!expected.backlog.some(j=>j.id==='studio-draft'));
  f.store.cache('workspace-reset-hidden:old-6',{});
  assert.ok(!dailyStatus(f.service,at).backlog.some(j=>j.id==='old-6'),'changes must be visible without a cache TTL');
 }finally{f.close();}
});
