import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {commitExhaustedUnknownRetry,confirmedExhaustedUnknownRetry,productionAdmissionReason} from '../src/content/recovery.js';
import {sha256} from '../src/content/copy-review.js';
import type {MetaRequest} from '../src/content/contracts.js';

async function setup(){
 const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
 for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:presenter.id});
 const batch=startDaily(f.service,'admission-history');return {...f,batch};
}
function pending(f:Awaited<ReturnType<typeof setup>>,index=0){
 const job=f.service.getJob(f.batch.jobs[index]!.id);job.state='DEFERRED';job.operationId='pending-'+index;
 job.checkpoint={sendAttempted:true,conversationUrl:null};f.store.putJob(job);
 const r:MetaRequest={id:job.operationId,jobId:job.id,stage:job.stage,attempt:1,status:'WAITING',promptHash:'frozen',checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt,recovery:{checks:3,maxChecks:3,exhausted:true,scope:'job',reason:'original unknown',nextCheckAt:null}};
 f.store.putRequest(r);return {job,r};
}
test('admission excludes terminal history before full job hydration and never reads all request payloads',async()=>{
 const f=await setup();try{
  const active=pending(f);
  const insert=f.store.db.prepare('INSERT INTO meta_requests(id,job_id,stage,status,json) VALUES(?,?,?,?,?)');
  for(let i=0;i<200;i++){const r={...active.r,id:'old-'+i,status:'COMPLETED',checkpoint:{sendAttempted:true,prompt:'historical'.repeat(1000)}};insert.run(r.id,r.jobId,r.stage,r.status,JSON.stringify(r));}
  f.store.requests=()=>{throw Error('all request history hydrated');};
  const read=f.store.job.bind(f.store);let reads=0;f.store.job=id=>{reads++;return read(id);};
  const reason=productionAdmissionReason(f.service);
  assert.match(reason??'',new RegExp(active.job.channel.name));
  assert.ok(reads<=2,'only the actionable original job may be hydrated');
 }finally{f.close();}
});
test('admission rechecks pending identity and status on every read without stale cached blocker',async()=>{
 const f=await setup();try{
  const {r}=pending(f);assert.ok(productionAdmissionReason(f.service));
  r.checkpoint={...r.checkpoint,sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/identified'};f.store.putRequest(r);
  assert.equal(productionAdmissionReason(f.service),null);
  r.checkpoint={sendAttempted:true,conversationUrl:null};f.store.putRequest(r);assert.ok(productionAdmissionReason(f.service));
  r.status='COMPLETED';f.store.putRequest(r);assert.equal(productionAdmissionReason(f.service),null);
 }finally{f.close();}
});
test('manual recovery and nonexhausted requests keep their existing admission semantics',async()=>{
 const f=await setup();try{
  const {r}=pending(f);r.recovery!.manual=true;f.store.putRequest(r);assert.equal(productionAdmissionReason(f.service),null);
  r.recovery!.manual=false;r.recovery!.exhausted=false;f.store.putRequest(r);assert.equal(productionAdmissionReason(f.service),null);
 }finally{f.close();}
});
test('configured retry closes only an exact exhausted unknown UGC attempt and is idempotent',async()=>{
 const f=await setup();try{
  const {job,r}=pending(f),prompt='exact automatic isolation fixture',checkpoint={jobId:job.id,requestId:r.id,stage:'ugc' as const,prompt,sendAttempted:true,identityBound:false,conversationUrl:null};
  job.stage='ugc';job.checkpoint=checkpoint;f.store.putJob(job);r.stage='ugc';r.promptHash=sha256(prompt);r.checkpoint=checkpoint;r.recovery={...r.recovery!,windowStartedAt:'1999-12-31T23:48:00.000Z',windowDeadline:'2000-01-01T00:00:00.000Z',windowSeconds:180};f.store.putRequest(r);
   assert.equal(commitExhaustedUnknownRetry(f.service,r),true);assert.equal(f.store.request(r.id)!.status,'FAILED');assert.equal(f.store.request(r.id)!.resolution?.providerOutcome,'unknown');assert.equal(confirmedExhaustedUnknownRetry(f.store,f.store.job(job.id)),true);assert.equal(productionAdmissionReason(f.service),null);
   const receipt=structuredClone(f.store.cached('production-unknown-retry:'+r.id));assert.equal(commitExhaustedUnknownRetry(f.service,f.store.request(r.id)!),true);assert.deepEqual(f.store.cached('production-unknown-retry:'+r.id),receipt,'the retry authorization receipt is idempotent');
 }finally{f.close();}
});
for(const invalid of ['nonexhausted','account','manual','caption','stale-prompt','resolved','publication'] as const)test('configured unknown retry rejects '+invalid,async()=>{
 const f=await setup();try{
  const {job,r}=pending(f),prompt='guarded isolation fixture',checkpoint={jobId:job.id,requestId:r.id,stage:'ugc' as const,prompt,sendAttempted:true,identityBound:false,conversationUrl:null};
  job.stage='ugc';job.checkpoint=checkpoint;f.store.putJob(job);r.stage='ugc';r.promptHash=sha256(prompt);r.checkpoint=checkpoint;r.recovery={...r.recovery!,windowStartedAt:'1999-12-31T23:48:00.000Z',windowDeadline:'2000-01-01T00:00:00.000Z',windowSeconds:180};
  if(invalid==='nonexhausted'){r.recovery.exhausted=false;r.recovery.nextCheckAt='2999-01-01T00:00:00.000Z';}if(invalid==='account')r.recovery.scope='account';if(invalid==='manual')r.recovery.manual=true;if(invalid==='caption'){r.stage='caption';r.checkpoint={...checkpoint,stage:'caption'};}if(invalid==='stale-prompt')r.promptHash='0'.repeat(64);if(invalid==='resolved')r.resolution={kind:'result_deadline',observation:'no_response',providerOutcome:'unknown',receiptId:'existing',at:r.updatedAt};f.store.putRequest(r);
  if(invalid==='publication')f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('direct-proof',job.id,'uncertain','{}');
   assert.equal(commitExhaustedUnknownRetry(f.service,r),false);assert.equal(f.store.cached('production-unknown-retry:'+r.id),undefined);
 }finally{f.close();}
});
