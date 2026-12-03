import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {accountLimit,markAccountLimit,clearAccountLimit} from '../src/content/account-limit.js';
import {ContentStore,openContentDatabase} from '../src/content/database.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

test('quota persists across restart; stale clear fails and clear never resumes paused work',async()=>{
 const f=contentFixture();try{
 const batch=f.service.createBatch('limit-batch');f.store.putRun({id:'limit-run',batchId:batch.id,kind:'produce',state:'RUNNING',jobIds:[batch.jobs[0]!.id],createdAt:new Date().toISOString()});
 const frozen=f.store.jobs(batch.id),notice=markAccountLimit(f.store,'operator-reported');assert.equal(f.store.run('limit-run')!.state,'PAUSED');assert.deepEqual(f.store.jobs(batch.id),frozen);
 const other=openContentDatabase(f.root);try{assert.deepEqual(accountLimit(new ContentStore(other)),notice);}finally{other.close();}
 let sends=0;const coordinator=new ContentCoordinator(f.service,async()=>{sends++;return {type:'waiting'};});await coordinator.tick();assert.equal(sends,0);assert.throws(()=>coordinator.resume(batch.jobs[0]!.id),/limit/);assert.throws(()=>f.service.resumeBatch(batch.id),/limit/);assert.throws(()=>f.service.start(batch.id,'no-start'),/limit/);await assert.rejects(f.service.prepare(batch.id,[batch.jobs[0]!.id],'no-prepare'),/limit/);
 assert.throws(()=>clearAccountLimit(f.store,'stale'),/เปลี่ยน/);clearAccountLimit(f.store,notice.id);assert.equal(f.store.run('limit-run')!.state,'PAUSED');const second=markAccountLimit(f.store,'detected');assert.notEqual(second.id,notice.id);assert.throws(()=>clearAccountLimit(f.store,notice.id),/เปลี่ยน/);assert.equal(accountLimit(f.store)!.active,true);assert.equal(sends,0);
 }finally{f.close();}
});
test('detected quota retains original request and fences other channels without retries',async()=>{
 const f=contentFixture();try{
 const p=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:p.id});}
 const b=startDaily(f.service,'quota-direct',new Date().toISOString(),['1:1']);for(const job of b.jobs){job.product.productAssetId=product.id;f.service.saveJob(job);}f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');let calls=0;
 const coordinator=new ContentCoordinator(f.service,async(cmd,event)=>{calls++;const checkpoint={...cmd.checkpoint,sendAttempted:true,jobId:cmd.jobId,stage:cmd.stage,requestId:cmd.requestId,conversationUrl:'https://www.meta.ai/prompt/quota',blockedCode:'META_LIMIT'};event({type:'submitting',checkpoint});event({type:'blocked',code:'META_LIMIT',checkpoint});return {type:'blocked',code:'META_LIMIT',checkpoint};});
 await coordinator.tick();const request=f.store.requests()[0]!;assert.equal(request.status,'WAITING');assert.equal(accountLimit(f.store)!.requestId,request.id);assert.equal(accountLimit(f.store)!.conversationUrl,'https://www.meta.ai/prompt/quota');assert.equal(f.store.run('quota-direct')!.state,'PAUSED');await coordinator.tick();await coordinator.tick();assert.equal(calls,1);assert.equal(f.store.requests().length,1);assert.equal(f.service.getJob(b.jobs[1]!.id).submissions,0);clearAccountLimit(f.store,accountLimit(f.store)!.id);await coordinator.tick();assert.equal(calls,1,'clearing is not a retry or resume');
 }finally{f.close();}
});

test('quota arriving during image preparation prevents request reservation and revision creation',async()=>{
 const f=contentFixture(),fetchBefore=globalThis.fetch;try{
 const p=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:p.id});}
 const imageUrl='https://down-th.img.susercontent.com/file/fixture-image@resize_w320_nl.webp';f.db.prepare('UPDATE observations SET image_url=? WHERE observation_id=?').run(imageUrl,'r-1');
 const b=startDaily(f.service,'quota-mid-prepare',new Date().toISOString(),['1:1']);const first=f.service.getJob(b.jobs[0]!.id);
 let entered!:()=>void,finish!:(r:Response)=>void;const started=new Promise<void>(r=>entered=r);globalThis.fetch=async()=>{entered();return new Promise<Response>(r=>finish=r);};let calls=0;const coordinator=new ContentCoordinator(f.service,async()=>{calls++;return {type:'waiting'};});const pending=coordinator.tick();await started;markAccountLimit(f.store,'operator-reported');finish(new Response(new Uint8Array(fixturePng)));await pending;
 assert.equal(calls,0);assert.equal(f.store.requests().length,0);assert.equal(f.service.getJob(first.id).submissions,0);assert.equal(f.store.run('quota-mid-prepare')!.state,'PAUSED');const before=f.store.jobs(b.id);await assert.rejects(f.service.newRevision(first.id),/limit/);assert.deepEqual(f.store.jobs(b.id),before);
 }finally{globalThis.fetch=fetchBefore;f.close();}
});
