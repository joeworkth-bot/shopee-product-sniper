import test from 'node:test';
import assert from 'node:assert/strict';
import {saveImage} from '../src/content/media.js';
import {fixturePng,contentFixture} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {deferResult,resultBudgetExhausted} from '../src/content/recovery.js';
import {nextAdaptiveResultCheck} from '../src/content/result-poll-policy.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

test('adaptive boundaries change cadence, stagger within one second and skip missed reads',()=>{
 const start=Date.parse('2026-10-24T00:00:00Z');
 for(const [elapsed,next] of [[0,10],[11,20],[179,180],[181,200],[539,540],[541,570],[599,600]] as const){
  const at=nextAdaptiveResultCheck(start,start+elapsed*1000,'stable-request');
  assert.ok(at>=start+next*1000&&at<=Math.min(start+next*1000+1000,start+600000),`${elapsed}: ${at-start}`);
  assert.equal(at,nextAdaptiveResultCheck(start,start+elapsed*1000,'stable-request'));
 }
 assert.equal(nextAdaptiveResultCheck(start,start+900000,'late-request'),start+600000);
});

test('new adaptive request checks within eleven seconds and survives more than three original reads',async t=>{
 const now=Date.now();t.mock.timers.enable({apis:['Date'],now});const f=contentFixture();
 try{
  const image=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:image.id});}
  const job=startDaily(f.service,'adaptive-regression',new Date().toISOString(),['1:1']).jobs[0]!;
  job.operationId='adaptive-request';job.stage='ugc';job.checkpoint={sendAttempted:true,submittedAt:now/1000};
  f.store.putRequest({id:job.operationId,jobId:job.id,stage:'ugc',attempt:1,status:'SUBMITTED',promptHash:'fixture',checkpoint:job.checkpoint,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),...{receivePolicy:{version:'adaptive-v1' as const,deadlineSeconds:600 as const}}});
  deferResult(f.service,job,'pending','no_video');
  const first=f.store.request(job.operationId)!;
  assert.ok(Date.parse(first.recovery!.nextCheckAt!)-now<=11000,'first original read must not wait180/360seconds');
  assert.equal(Date.parse(first.recovery!.windowDeadline!)-now,600000);
  first.recovery!.checks=4;f.store.putRequest(first);t.mock.timers.tick(45000);
  deferResult(f.service,job,'pending','no_video');
  assert.equal(f.store.request(job.operationId)!.recovery!.exhausted,false,'poll count does not consume production retries');
  const deadline=f.store.request(job.operationId)!.recovery!.windowDeadline;
  f.store.putSettings({...f.service.settings(),resultCheckDelaySeconds:30,resultCheckMaxRetries:0});
  t.mock.timers.tick(554999);deferResult(f.service,job,'pending','no_video');
  assert.equal(f.store.request(job.operationId)!.recovery!.exhausted,false);
  t.mock.timers.tick(1);deferResult(f.service,job,'pending','no_video');
  const final=f.store.request(job.operationId)!;
  assert.equal(final.recovery!.exhausted,true);assert.equal(final.recovery!.nextCheckAt,null);
  assert.equal(final.recovery!.windowDeadline,deadline);assert.equal(final.recovery!.checks,4);
  assert.equal(final.status,'WAITING','a receive deadline does not invent a terminal provider failure');
  delete final.recovery!.windowDeadline;assert.equal(resultBudgetExhausted(final),false,'adaptive retries require the frozen deadline, never just a counter');
 }finally{f.close();}
});

test('coordinator freezes policy before send and keeps one identity through five reads and restart',async()=>{
 const f=contentFixture(),calls:Array<{operation:string;requestId:string}>=[];
 try{
  const image=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
  for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:image.id});}
  f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
  const batch=startDaily(f.service,'adaptive-coordinator',new Date().toISOString(),['1:1']);for(const job of batch.jobs){job.product.productAssetId=product.id;f.service.saveJob(job);}
  const coordinator=new ContentCoordinator(f.service,async(command,event)=>{
   calls.push({operation:command.operation,requestId:command.requestId});
   assert.equal(f.store.request(command.requestId)!.receivePolicy?.version,'adaptive-v1','policy is durable before send');
   const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,prompt:command.prompt,sendAttempted:true,submittedAt:command.checkpoint?.submittedAt??Date.now()/1000};
   event({type:command.operation==='generate'?'submitting':'checkpoint',checkpoint});return {type:'waiting',checkpoint,reason:'fixture pending',observation:'no_video'};
  });
  for(let i=0;i<3;i++)await coordinator.tick();
  const first=f.store.requests()[0]!,checkpoint=structuredClone(first.checkpoint),deadline=first.recovery!.windowDeadline;
  for(let i=0;i<5;i++){const current=f.store.request(first.id)!;current.recovery!.nextCheckAt='2000-01-01T00:00:00.000Z';f.store.putRequest(current);await coordinator.tick();}
  assert.equal(f.store.request(first.id)!.recovery!.checks,5);assert.equal(f.store.request(first.id)!.recovery!.exhausted,false);
  const interrupted=f.store.request(first.id)!;interrupted.recovery!.nextCheckAt=null;f.store.putRequest(interrupted);
  const job=f.service.getJob(first.jobId);job.state='WAITING';f.service.saveJob(job);f.service.recoverInterrupted();
  const restored=f.store.request(first.id)!;assert.equal(restored.recovery!.checks,5);assert.equal(restored.recovery!.windowDeadline,deadline);assert.ok(restored.recovery!.nextCheckAt);
  assert.deepEqual(restored.checkpoint,checkpoint);assert.equal(f.service.getJob(job.id).submissions,1);
  assert.equal(calls.filter(c=>c.operation==='generate'&&c.requestId===first.id).length,1);
  assert.equal(calls.filter(c=>c.operation==='resume'&&c.requestId===first.id).length,5);
  restored.recovery!.nextCheckAt='2000-01-01T00:00:00.000Z';f.store.putRequest(restored);
  f.store.putSettings({...f.service.settings(),pythonPath:join(f.root,'missing-python')});await coordinator.tick();
  assert.equal(f.store.request(first.id)!.recovery!.checks,5,'a pre-provider guard must not count an unstarted read');
  assert.equal(calls.filter(c=>c.operation==='resume'&&c.requestId===first.id).length,5);

 }finally{f.close();}
});
