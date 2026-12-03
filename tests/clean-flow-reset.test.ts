import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {cleanRestartProductionFlow} from '../src/content/clean-flow-reset.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {saveImage} from '../src/content/media.js';

async function setup(){
 const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:presenter.id});
 const batch=startDaily(f.service,'clean-flow-reset'),job=f.store.job(batch.jobs[0]!.id)!;
 job.state='DEFERRED';job.stage='ugc';job.runId='clean-run';job.operationId='old-request';job.submissions=1;job.checkpoint={sendAttempted:true,identityBound:false,conversationUrl:null};job.error='old flow';f.store.putJob(job);
 f.store.putRun({id:'clean-run',batchId:batch.id,kind:'produce',jobIds:[job.id],state:'COMPLETE_WITH_ISSUES',createdAt:job.createdAt});
 f.store.putRequest({id:'old-request',jobId:job.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:'old',checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt,recovery:{checks:3,maxChecks:3,exhausted:true,scope:'job',reason:'old flow',nextCheckAt:null}});
 const recovery=new ProductionRecovery(f.store);recovery.admit(job);
 const chain=recovery.chain(job.id)!;
 f.store.cache('production-queue-state',{lastDeviceId:null,turns:{},claims:[{jobId:job.id,deviceId:'phone',channelId:job.channelId,productKey:job.product.shopId+':'+job.product.itemId,batchId:job.batchId,turnId:'turn',settingsRevision:1,counted:false,createdAt:job.createdAt,logicalSequence:chain.sequence}]});
 f.store.cache('production-drain:current',{version:1,id:'old-stop',kind:'production',stopAt:job.createdAt,endAt:'2999-01-01T00:00:00.000Z',controlRevision:1,entries:[{jobId:job.id}]});
 return {...f,job,chain};
}
test('clean cutover forgets the selected old flow and returns the same product to the normal queue',async()=>{const f=await setup();try{
 assert.ok(f.store.db.prepare('SELECT 1 FROM analytics_events WHERE entity_id=?').get(f.job.id));
 const result=cleanRestartProductionFlow(f.store,[f.job.id],'2026-10-22T00:00:00.000Z'),job=f.store.job(f.job.id)!;
 assert.deepEqual(result,{jobs:[f.job.id],requests:['old-request'],chains:[f.chain.id]});assert.equal(job.state,'PREPARING');assert.equal(job.stage,'ugc');assert.equal(job.operationId,undefined);assert.equal(job.submissions,0);assert.equal(job.checkpoint,null);assert.equal(job.error,null);assert.equal(job.studio!.caption.status,'pending');assert.equal(job.studio!.caption.text,'');
 assert.equal(f.store.request('old-request'),undefined);assert.equal(new ProductionRecovery(f.store).chain(job.id),null);assert.equal(f.store.cached<{claims:unknown[]}>('production-queue-state')!.claims.length,0);assert.equal(f.store.cached('production-drain:current'),undefined);assert.equal(f.store.db.prepare('SELECT 1 FROM analytics_events WHERE entity_id=? OR cycle_id=?').get(job.id,job.id),undefined);assert.ok(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='analytics_event_no_delete'").get());assert.equal(f.store.run('clean-run')!.state,'RUNNING');assert.equal(f.store.batch(job.batchId)!.state,'RUNNING');assert.equal(new ProductionRecovery(f.store).status().consecutiveFailures,0);
 }finally{f.close();}});
test('clean cutover fails closed when result or publication evidence exists',async()=>{for(const kind of ['asset','receipt'] as const){const f=await setup();try{
  if(kind==='asset')f.store.putAsset({id:'video-proof',role:'video',path:'proof.mp4',mime:'video/mp4',sha256:'proof',bytes:1,jobId:f.job.id});
  else f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('proof',f.job.id,'uncertain','{}');
  assert.throws(()=>cleanRestartProductionFlow(f.store,[f.job.id]),/evidence/);assert.equal(f.store.job(f.job.id)!.state,'DEFERRED');assert.ok(f.store.request('old-request'));
 }finally{f.close();}}});
