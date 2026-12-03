import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha256} from '../src/content/copy-review.js';
import {startDaily,dailyStatus} from '../src/content/daily.js';
import {previewWorkspaceReset,executeWorkspaceReset,isWorkspaceHidden} from '../src/content/workspace-reset.js';
import {productionWorkspace} from '../src/content/production-workspace.js';
import {recoveryNotices} from '../src/content/recovery.js';
import {contentProductSummary} from '../src/content/discovery.js';

function fixture(){const f=contentFixture(),image=join(f.root,'reset-presenter.png');writeFileSync(image,fixturePng);f.store.putAsset({id:'reset-presenter',role:'presenter',path:image,mime:'image/png',bytes:fixturePng.length,sha256:sha256(fixturePng),jobId:null});for(const channel of f.store.channels())f.store.putChannel({...channel,revision:channel.revision+1,presenterAssetId:'reset-presenter'});const batch=startDaily(f.service,'reset-fixture',new Date().toISOString(),['1:1']);const jobs=f.store.jobs(batch.id);for(const j of jobs){j.state='NEEDS_FIX';j.error='fixture known failure';f.store.putJob(j);}return {...f,batch,jobs};}
test('reset deletes only known unsent jobs, prunes run/claim references and remains idempotent',()=>{
 const f=fixture();try{const target=f.jobs[0]!,other=f.jobs[1]!,at=new Date().toISOString();target.operationId='reset-unsent-request';target.checkpoint={sendAttempted:false};f.store.putJob(target);f.store.putRequest({id:target.operationId,jobId:target.id,stage:'ugc',attempt:1,status:'BLOCKED',promptHash:'fixture',checkpoint:target.checkpoint,createdAt:at,updatedAt:at});
 const beforeOther=structuredClone(f.store.job(other.id)),requests=f.store.requests();const plan=previewWorkspaceReset(f.store,[target.id]);assert.equal(f.store.requests().length,requests.length,'preview is pure');
 const result=executeWorkspaceReset(f.store,plan,'reset-once-fixture');assert.deepEqual(result.deleted,[target.id]);assert.equal(f.store.job(target.id),undefined);assert.equal(f.store.requests().some(r=>r.jobId===target.id),false);assert.equal(f.store.db.prepare('SELECT 1 FROM studio_claims WHERE job_id=?').get(target.id),undefined);assert.ok(f.store.runs().every(r=>!r.jobIds.includes(target.id)));assert.deepEqual(f.store.job(other.id),beforeOther);assert.deepEqual(executeWorkspaceReset(f.store,plan,'reset-once-fixture'),result);
 }finally{f.close();}
});
test('presentation reset preserves exact unknown job/request fences and hides legacy notices and product history',()=>{
 const f=fixture();try{const target=f.jobs[0]!,at=new Date().toISOString();target.state='DEFERRED';target.operationId='reset-unknown-request';target.checkpoint={sendAttempted:true,identityBound:false,requestId:target.operationId};target.submissions=1;f.store.putJob(target);f.store.putRequest({id:target.operationId,jobId:target.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:'fixture',checkpoint:target.checkpoint,createdAt:at,updatedAt:at,recovery:{checks:3,exhausted:true,manual:false,scope:'job',reason:'unknown',nextCheckAt:null}});
 const job=structuredClone(f.store.job(target.id)),request=structuredClone(f.store.request(target.operationId));const plan=previewWorkspaceReset(f.store,[target.id]);assert.deepEqual(plan.hideIds,[target.id]);executeWorkspaceReset(f.store,plan,'reset-hidden-fixture');assert.equal(isWorkspaceHidden(f.store,target.id),true);assert.deepEqual(f.store.job(target.id),job);assert.deepEqual(f.store.request(target.operationId),request);assert.equal(f.service.unresolved(target),true);assert.ok(!productionWorkspace(f.service).rows.some(j=>j.id===target.id));assert.ok(!recoveryNotices(f.service).some(n=>n.jobId===target.id));assert.equal(contentProductSummary(f.store,'1','1').jobCount,f.jobs.filter(j=>j.product.shopId==='1'&&j.product.itemId==='1').length-1);assert.ok(!dailyStatus(f.service).jobs.some(j=>j.id===target.id));
 }finally{f.close();}
});
test('stale target snapshots and any prior send/result cannot be destructively reset',()=>{
 const f=fixture();try{const target=f.jobs[0]!,plan=previewWorkspaceReset(f.store,[target.id]);target.error='changed';f.store.putJob(target);assert.throws(()=>executeWorkspaceReset(f.store,plan,'reset-stale-fixture'),/changed/);assert.ok(f.store.job(target.id));target.checkpoint={sendAttempted:true};f.store.putJob(target);assert.throws(()=>previewWorkspaceReset(f.store,[target.id]),/submitted|successful/);
 }finally{f.close();}
});
test('reset removes only failed turn quota while retaining other product counts and phone rotation',()=>{
 const f=fixture();try{const target=f.jobs[0]!,state={lastDeviceId:'fixture-phone',turns:{'fixture-phone':{id:'turn-1',channelId:target.channelId,batchId:target.batchId,batchSize:5,products:['1:1','1:2']}},claims:[{jobId:target.id,turnId:'turn-1',productKey:'1:1',counted:true},{jobId:'unrelated',turnId:'turn-1',productKey:'1:2',counted:true}]};f.store.cache('production-queue-state',state);executeWorkspaceReset(f.store,previewWorkspaceReset(f.store,[target.id]),'reset-turn-fixture');const after=f.store.cached<typeof state>('production-queue-state')!;assert.deepEqual(after.turns['fixture-phone'].products,['1:2']);assert.equal(after.lastDeviceId,state.lastDeviceId);assert.equal(after.claims.length,1);
 }finally{f.close();}
});
test('reset transaction rolls back deletions when an upload item or protected earlier revision exists',()=>{
 const f=fixture();try{const target=f.jobs[0]!,other=f.jobs[1]!,plan=previewWorkspaceReset(f.store,[target.id,other.id]);f.store.db.exec('CREATE TABLE IF NOT EXISTS android_queue(package_id TEXT PRIMARY KEY,json TEXT,state TEXT,account_id TEXT)');f.store.db.prepare('INSERT INTO android_queue(package_id,json,state,account_id) VALUES(?,?,?,?)').run(other.id,'{}','READY','fixture');assert.throws(()=>executeWorkspaceReset(f.store,plan,'reset-rollback-fixture'),/upload queue/);assert.ok(f.store.job(target.id));assert.ok(f.store.job(other.id));assert.equal(f.store.cached('workspace-reset-command:reset-rollback-fixture'),undefined);
 }finally{f.close();}
});

test('explicit discard removes dormant Meta work and every production fence so an eligible item can enter a fresh queue',()=>{
 const f=fixture();try{const target=f.jobs[0]!,other=f.jobs[1]!,at=new Date().toISOString();target.state='DEFERRED';target.operationId='discard-request';target.checkpoint={sendAttempted:true,identityBound:false,requestId:target.operationId};target.submissions=1;f.store.putJob(target);f.store.putRequest({id:target.operationId,jobId:target.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:'fixture',checkpoint:target.checkpoint,createdAt:at,updatedAt:at,recovery:{checks:3,exhausted:true,manual:false,scope:'job',reason:'unknown',nextCheckAt:null}});f.store.cache('per-job-fence:'+target.id,{jobId:target.id});
 const unchanged=structuredClone(f.store.job(other.id)),plan=previewWorkspaceReset(f.store,[target.id],{discardDormantRequests:true});assert.deepEqual(plan.hideIds,[]);assert.deepEqual(plan.discardRequestIds,[target.operationId]);const result=executeWorkspaceReset(f.store,plan,'discard-exact-fixture');assert.deepEqual(result.deleted,[target.id]);assert.equal(f.store.job(target.id),undefined);assert.equal(f.store.request(target.operationId),undefined);assert.equal(f.store.cached('per-job-fence:'+target.id),undefined);assert.equal(isWorkspaceHidden(f.store,target.id),false);assert.equal(f.store.db.prepare('SELECT 1 FROM studio_claims WHERE job_id=?').get(target.id),undefined);assert.deepEqual(f.store.job(other.id),unchanged);assert.deepEqual(executeWorkspaceReset(f.store,plan,'discard-exact-fixture'),result);
 const next=startDaily(f.service,'fresh-after-discard',at,['1:1']);const replacement=next.jobs.find(j=>j.channelId===target.channelId&&j.product.shopId===target.product.shopId&&j.product.itemId===target.product.itemId)!;assert.ok(replacement&&replacement.id!==target.id);assert.equal(replacement.state,'PREPARING');assert.equal(replacement.operationId,undefined);assert.equal(replacement.checkpoint,null);assert.equal(replacement.submissions,0);
 }finally{f.close();}
});

test('explicit discard still refuses successful files, account incidents and non-dormant requests',()=>{
 const f=fixture();try{const target=f.jobs[0]!,at=new Date().toISOString();target.state='DEFERRED';target.operationId='discard-refused';target.checkpoint={sendAttempted:true};target.submissions=1;f.store.putJob(target);const request={id:target.operationId,jobId:target.id,stage:'ugc' as const,attempt:1,status:'WAITING' as const,promptHash:'fixture',checkpoint:target.checkpoint,createdAt:at,updatedAt:at,recovery:{checks:3,exhausted:true,manual:false,scope:'account' as 'account'|'job',reason:'session',nextCheckAt:null as string|null}};f.store.putRequest(request);assert.throws(()=>previewWorkspaceReset(f.store,[target.id],{discardDormantRequests:true}),/successful|account/);request.recovery.scope='job';request.recovery.nextCheckAt=at;f.store.putRequest(request);assert.throws(()=>previewWorkspaceReset(f.store,[target.id],{discardDormantRequests:true}),/dormant/);request.recovery.nextCheckAt=null;f.store.putRequest(request);target.checkpoint.downloadedPath='existing-success.mp4';f.store.putJob(target);assert.throws(()=>previewWorkspaceReset(f.store,[target.id],{discardDormantRequests:true}),/successful|account/);assert.ok(f.store.job(target.id));assert.ok(f.store.request(target.operationId));
 }finally{f.close();}
});
