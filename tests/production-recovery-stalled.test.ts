import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import type {MetaRequest} from '../src/content/contracts.js';

async function setup(){
 const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
 for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:presenter.id});
 const batch=startDaily(f.service,'recovery-stalled'),recovery=new ProductionRecovery(f.store,f.repos);
 recovery.setPolicy(1,{maxRetries:0,failureLimit:3},'stalled-policy');
 return {...f,batch,recovery};
}
type Fx=Awaited<ReturnType<typeof setup>>;
const failing=(f:Fx,index:number)=>{const job=f.service.getJob(f.batch.jobs[index]!.id);f.recovery.admit(job);job.state='NEEDS_FIX';job.error='fixture confirmed terminal failure';f.store.putJob(job);return job;};
/** A job whose original request is bound to a conversation and still pending; exhausted => stalled. */
function waiting(f:Fx,index:number,exhausted:boolean){
 const job=f.service.getJob(f.batch.jobs[index]!.id);f.recovery.admit(job);
 job.state='DEFERRED';job.submissions=1;job.operationId='stalled-req-'+index;
 job.checkpoint={sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/stalled'+index};f.store.putJob(job);
 const r:MetaRequest={id:job.operationId,jobId:job.id,stage:job.stage,attempt:1,status:'WAITING',promptHash:'h',checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt,recovery:{checks:exhausted?3:1,nextCheckAt:exhausted?null:'2999-01-01T00:00:00.000Z',exhausted,reason:'waiting',scope:'job'}};
 f.store.putRequest(r);return job;
}

test('a stalled chain at the head of the line does not disable the consecutive-failure stop',async()=>{
 const f=await setup();
 try{
  waiting(f,0,true);const failed=[failing(f,1),failing(f,2),failing(f,3)];
  for(const j of failed)f.recovery.failed(j);
  const status=f.recovery.status();
  assert.equal(status.consecutiveFailures,3,'failures behind a stalled chain still count');
  assert.ok(status.stop,'the failure limit still stops production');
  assert.deepEqual(status.stop!.failedJobIds,failed.map(j=>j.id));
 }finally{f.close();}
});

test('a stalled chain that is closed later is neutral: it neither resets nor adds to the streak',async()=>{
 const f=await setup();
 try{
  const stalled=waiting(f,0,true);const failed=[failing(f,1),failing(f,2)];
  for(const j of failed)f.recovery.failed(j);
  assert.equal(f.recovery.status().consecutiveFailures,2);
  f.recovery.cancelled(stalled.id);
  const status=f.recovery.status();
  assert.equal(status.consecutiveFailures,2);assert.equal(status.stop,null);
 }finally{f.close();}
});

test('a clip that is merely awaiting (not exhausted) still holds the order as before',async()=>{
 const f=await setup();
 try{
  waiting(f,0,false);for(const j of [failing(f,1),failing(f,2),failing(f,3)])f.recovery.failed(j);
  const status=f.recovery.status();
  assert.equal(status.consecutiveFailures,0,'outcomes wait behind an original that may still succeed');
  assert.equal(status.stop,null);
 }finally{f.close();}
});

test('a stalled original request that is not bound to a conversation is never treated as stalled',async()=>{
 const f=await setup();
 try{
  const job=waiting(f,0,true);job.checkpoint={sendAttempted:true,identityBound:false,conversationUrl:null};f.store.putJob(job);
  const r=f.store.request(job.operationId!)!;r.checkpoint=job.checkpoint;f.store.putRequest(r);
  for(const j of [failing(f,1),failing(f,2),failing(f,3)])f.recovery.failed(j);
  assert.equal(f.recovery.status().consecutiveFailures,0);
 }finally{f.close();}
});

test('a chain whose request was fenced by a session or limit event (account scope) still holds the order',async()=>{
 const f=await setup();
 try{
  const job=waiting(f,0,true);const r=f.store.request(job.operationId!)!;r.recovery={...r.recovery!,scope:'account'};f.store.putRequest(r);
  for(const j of [failing(f,1),failing(f,2),failing(f,3)])f.recovery.failed(j);
  assert.equal(f.recovery.status().consecutiveFailures,0);
 }finally{f.close();}
});

test('no-video deadline is not skipped when later logical jobs fail before its retry is finalized',async()=>{
 const f=await setup();try{const j=waiting(f,0,true),r=f.store.request(j.operationId!)!;r.stage='ugc';r.recovery!.reason='ยังไม่พบวิดีโอในคำตอบของ Meta';f.store.putRequest(r);
 const later=[failing(f,1),failing(f,2)];for(const job of later)f.recovery.failed(job);assert.equal(f.recovery.status().consecutiveFailures,0,'ordered outcome waits for deadline retry');
 j.state='NEEDS_FIX';j.checkpoint={...j.checkpoint,completedInvalid:true};f.store.putJob(j);r.status='INVALID';r.checkpoint=j.checkpoint;f.store.putRequest(r);f.recovery.failed(j,'fixture deadline exhausted');
 assert.equal(f.recovery.status().consecutiveFailures,3);assert.ok(f.recovery.status().stop);assert.equal(f.recovery.status().stop!.failedJobIds[0],j.id);
 }finally{f.close();}
});

test('a held or requeued chain does not wedge processOutcomes or disable consecutive failure stops',async()=>{
 const f=await setup();try{
  const held=f.service.getJob(f.batch.jobs[0]!.id);f.recovery.admit(held);f.recovery.hold(held,'Prompt changed during attachment; no prompt was sent');
  const failed=[failing(f,1),failing(f,2),failing(f,3)];
  for(const j of failed)f.recovery.failed(j);
  assert.equal(f.recovery.status().consecutiveFailures,3);
  assert.ok(f.recovery.status().stop,'failureLimit triggers even after an earlier held chain');
  f.recovery.requeue(held.id,'requeued-child');
  assert.equal(f.recovery.chain(held.id)!.state,'cancelled');
  assert.equal(f.recovery.chain(held.id)!.holdReason,'Prompt changed during attachment; no prompt was sent');
 }finally{f.close();}
});
