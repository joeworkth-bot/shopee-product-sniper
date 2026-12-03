import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import type {ContentJob} from '../src/content/contracts.js';

test('state-only batch guards see pause and resume immediately without reading frozen job plans',()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('state-guard'),read=f.store.jobs.bind(f.store);let reads=0;f.store.jobs=id=>{reads++;return read(id);};
  assert.equal(f.service.getBatchState(batch.id),batch.state);
  f.store.putBatch({...batch,state:'PAUSED'});assert.equal(f.service.getBatchState(batch.id),'PAUSED');
  f.store.putBatch({...batch,state:'RUNNING'});assert.equal(f.service.getBatchState(batch.id),'RUNNING');
  assert.equal(reads,0);assert.throws(()=>f.service.getBatchState('missing'),/Batch not found/);
 }finally{f.close();}
});

test('run refresh keeps paused work and legacy completion states without hydrating job plans',()=>{
 const f=contentFixture();try{
  const b=f.service.createBatch('refresh-guard');
  for(const job of b.jobs)f.store.putJob({...job,state:'NEEDS_FIX'});
  f.store.putRun({id:'legacy-run',batchId:b.id,kind:'produce',jobIds:b.jobs.map(j=>j.id),state:'RUNNING',createdAt:b.createdAt});
  f.store.jobs=()=>{throw Error('whole plans should not be read by run refresh');};
  f.service.refreshRuns();assert.equal(f.store.run('legacy-run')!.state,'COMPLETE');
  const j=b.jobs[0]!;f.store.putJob({...j,state:'QUEUED'});
  f.store.putRun({id:'paused-run',batchId:b.id,kind:'produce',jobIds:[j.id],state:'PAUSED',createdAt:b.createdAt});
  f.service.refreshRuns();assert.equal(f.store.run('paused-run')!.state,'PAUSED');assert.equal(f.service.getBatchState(b.id),'PAUSED');
 }finally{f.close();}
});

test('no-video completion guard reads current batch state without hydrating its frozen job plans',()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('no-video-state-guard'),job=f.service.getJob(batch.jobs[0]!.id),android=new AndroidQueue(f.store),policy=android.policy();
  android.setPolicy(policy.revision,{...policy.value,enabled:true,productionEnabled:true});
  f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:true,production:true,upload:false}}});
  job.runId='no-video-running';job.checkpoint={jobId:job.id,stage:job.stage,sendAttempted:true};f.service.saveJob(job);
  f.store.putRun({id:job.runId,batchId:batch.id,kind:'produce',jobIds:[job.id],state:'RUNNING',createdAt:batch.createdAt});
  f.store.putBatch({...batch,state:'RUNNING'});
  f.service.getBatch=()=>{throw Error('whole batch should not be read by no-video guard');};
  f.store.jobs=()=>{throw Error('frozen job plans should not be hydrated by no-video guard');};
  const readState=f.service.getBatchState.bind(f.service);let stateReads=0;f.service.getBatchState=id=>{stateReads++;return readState(id);};
  f.service.generationSuppressed=()=>false;
  const coordinator=new ContentCoordinator(f.service);coordinator.queue.bindingHeld=()=>false;
  const guard=(coordinator as unknown as {canFinishNoVideo(job:ContentJob):boolean});
  assert.doesNotThrow(()=>guard.canFinishNoVideo(job));assert.equal(stateReads,1);
  f.store.putBatch({...batch,state:'PAUSED'});assert.equal(guard.canFinishNoVideo(job),false);assert.equal(stateReads,2);
 }finally{f.close();}
});
