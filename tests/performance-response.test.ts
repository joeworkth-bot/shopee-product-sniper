import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {dailyStatus} from '../src/content/daily.js';

for(const count of [1000,10000])test('Daily full-job hydration grows once per batch for '+count+' synthetic jobs',()=>{
 const f=contentFixture();try{
  const original=f.service.createBatch('scale-budget-'+count),base=original.jobs[0]!;
  f.contentDb.prepare('DELETE FROM jobs').run();f.contentDb.prepare('DELETE FROM batches').run();
  const batches=Math.ceil(count/250);
  f.contentDb.transaction(()=>{
   for(let b=0;b<batches;b++)f.store.putBatch({...original,id:'scale-'+b,jobs:[],localDate:b?'2026-01-01':original.localDate});
   for(let i=0;i<count;i++)f.store.putJob({...base,id:'scale-job-'+i,batchId:'scale-'+Math.floor(i/250),product:{...base.product,itemId:String(i+1)},state:i%2?'WAITING':'DRAFT',plan:{...base.plan,videoPrompt:'Synthetic count stress; long-Prompt stress is measured separately.'}});
  })();
  let reads=0,hydrated=0;const load=f.store.jobs.bind(f.store);f.store.jobs=id=>{reads++;const jobs=load(id);hydrated+=jobs.length;return jobs;};
  const before=(f.contentDb.prepare('SELECT total_changes() n').get() as {n:number}).n;
  const result=dailyStatus(f.service,new Date().toISOString());
  assert.equal(reads,batches);assert.equal(hydrated,count);assert.equal(result.jobs.length,count);
  assert.equal((f.contentDb.prepare('SELECT total_changes() n').get() as {n:number}).n,before);
 }finally{f.close();}
});
