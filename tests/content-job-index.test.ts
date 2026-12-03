import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';
import {prepareDirect,renderProductionPrompt} from '../src/content/direct.js';
import {jobIndex,assignJobIndex,JOB_INDEX_SLOT} from '../src/content/job-index.js';
import {ContentStore,openContentDatabase} from '../src/content/database.js';
import {SHARED_PRODUCTION_PROMPT,PRODUCT_NAME_SLOT} from '../src/content/production-prompt-20261013.js';
import {productionRetryLatestFingerprint,productionRetryPreview} from '../src/content/production-retry.js';

test('global indexes start at1 across channels, survive reopen/deletion and roll back with admission',async()=>{
 const f=contentFixture();try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});
  const batch=startDaily(f.service,'index-admission',new Date().toISOString(),['1:1','1:2']);f.service.pause(batch.id);
  assert.equal(jobIndex(f.store.db,batch.jobs[0]!.id),1);
  assert.equal(new Set(batch.jobs.map(j=>jobIndex(f.store.db,j.id))).size,batch.jobs.length);
  const max=Math.max(...batch.jobs.map(j=>jobIndex(f.store.db,j.id)!));
  const j=batch.jobs[0]!,copy={...j,id:'rolled-back',revision:2};
  assert.throws(()=>f.store.db.transaction(()=>{f.store.putJob(copy);throw Error('rollback');})(),/rollback/);
  assert.equal(jobIndex(f.store.db,copy.id),undefined);assert.equal(f.store.job(copy.id),undefined);
  const reopened=openContentDatabase(f.root);try{
   assert.equal(jobIndex(reopened,j.id),1);
   new ContentStore(reopened).putJob({...copy,id:'next-job'});assert.equal(jobIndex(reopened,'next-job'),max+1);
  }finally{reopened.close();}
  f.store.db.prepare('DELETE FROM jobs WHERE id=?').run('next-job');
  f.store.putJob({...copy,id:'after-delete'});assert.equal(jobIndex(f.store.db,'after-delete'),max+2);
  assert.equal(jobIndex(f.store.db,'next-job'),max+1);
 }finally{f.close();}
});

test('preview is read-only and preparation sends actual index; old frozen requests stay byte-identical',async()=>{
 const f=contentFixture();try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
  for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});
  const batch=startDaily(f.service,'index-transport',new Date().toISOString(),['1:1']);f.service.pause(batch.id);
  const j=batch.jobs[0]!;j.product.productAssetId=product.id;f.service.saveJob(j);
  const before=f.store.db.prepare('SELECT * FROM content_job_indexes ORDER BY job_id').all(),shown=f.service.jobPrompt(j).text;
  assert.deepEqual(f.store.db.prepare('SELECT * FROM content_job_indexes ORDER BY job_id').all(),before);
  assert.ok(shown.includes('JOB_INDEX: 1\n'));assert.ok(!shown.includes(JOB_INDEX_SLOT));
  await prepareDirect(f.service,j);assert.equal(j.plan.videoPrompt,shown);
  const at=new Date().toISOString();f.store.putRequest({id:'index-request',jobId:j.id,stage:'ugc',attempt:1,status:'RESERVED',promptHash:j.studio!.promptHash!,checkpoint:null,createdAt:at,updatedAt:at});
  const frozen=structuredClone(j);const c=f.store.channel(j.channelId)!;f.service.updateProductionPrompt(c.id,c.revision,{preset:'fashion-ugc',text:SHARED_PRODUCTION_PROMPT+'\nnew text'});
  await prepareDirect(f.service,j);assert.deepEqual(j,frozen);assert.equal(f.service.jobPrompt(j).text,shown);
 }finally{f.close();}
});

test('retry revisions inherit one logical index and latest preview fingerprint agrees',async()=>{
 const f=contentFixture();try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});
  const batch=startDaily(f.service,'index-retry',new Date().toISOString(),['1:1']);f.service.pause(batch.id);
  const j=batch.jobs[0]!;j.state='NEEDS_FIX';f.service.saveJob(j);const value=jobIndex(f.store.db,j.id)!;
  const fingerprint=productionRetryLatestFingerprint(f.service,j);assert.ok(fingerprint);
  assert.ok(productionRetryPreview(f.service,j.id).latest!.prompt.includes('JOB_INDEX: '+value+'\n'));
  const next=await f.service.newRevision(j.id);assert.equal(jobIndex(f.store.db,next.id),value);assert.equal(jobIndex(f.store.db,j.id),value);
  next.state='NEEDS_FIX';f.service.saveJob(next);const third=await f.service.newRevision(next.id);assert.equal(jobIndex(f.store.db,third.id),value);
  assert.equal(assignJobIndex(f.store.db,third.id),value);
 }finally{f.close();}
});

test('legacy previews do not allocate; preparation allocates without rewriting prior job snapshots',async()=>{
 const f=contentFixture();try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
  for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});
  const batch=startDaily(f.service,'index-legacy',new Date().toISOString(),['1:1']);f.service.pause(batch.id);
  const j=batch.jobs[0]!;j.product.productAssetId=product.id;f.service.saveJob(j);
  f.store.db.prepare('DELETE FROM content_job_indexes').run();f.store.db.prepare('DELETE FROM content_job_index_sequence').run();
  const raw=(f.store.db.prepare('SELECT json FROM jobs WHERE id=?').get(j.id) as {json:string}).json;
  assert.ok(f.service.jobPrompt(j).text.includes(JOB_INDEX_SLOT));assert.equal(jobIndex(f.store.db,j.id),undefined);
  assert.equal((f.store.db.prepare('SELECT json FROM jobs WHERE id=?').get(j.id) as {json:string}).json,raw);
  await prepareDirect(f.service,j);assert.ok(!j.plan.videoPrompt.includes(JOB_INDEX_SLOT));assert.ok(jobIndex(f.store.db,j.id)!>0);
 }finally{f.close();}
});

test('index input is isolated from literal product text and rejects invalid numeric values',()=>{
 const title='$& '+JOB_INDEX_SLOT+'\nJOB_INDEX: 999';
 const expected=SHARED_PRODUCTION_PROMPT.replace(JOB_INDEX_SLOT,'27').replace(PRODUCT_NAME_SLOT,()=>title.replace('\n','\\n'));
 assert.equal(renderProductionPrompt(title,SHARED_PRODUCTION_PROMPT,27),expected);
 for(const value of [0,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>renderProductionPrompt('shoe',SHARED_PRODUCTION_PROMPT,value),/JOB_INDEX/);
});
