import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {createApiServer} from '../src/api/server.js';
import {LibraryClear} from '../src/content/library-clear.js';
import {AndroidQueue} from '../src/android/queue.js';

test('manual clear acknowledges durable intent before draining and serves progress between jobs',async()=>{
 const f=contentFixture(),batch=f.service.createBatch('clear-cooperative-fixture');
 for(const job of batch.jobs){job.state='NEEDS_FIX';f.service.saveJob(job);}
 const token='clear-performance-fixture-token-'.repeat(3),headers={authorization:'Bearer '+token};
 const api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:[],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  await api.ready();
  const preview=(await api.inject({method:'POST',url:'/api/v1/content/library/clear-preview',headers,payload:{}})).json();
  assert.equal(preview.count,batch.jobs.length);
  const response=await api.inject({method:'POST',url:'/api/v1/content/library/clear',headers:{...headers,'idempotency-key':'clear-cooperative-command'},payload:{scope:{},token:preview.token}});
  assert.equal(response.statusCode,200,response.body);
  const operation=response.json();
  assert.equal(operation.state,'WAITING','HTTP must acknowledge the durable command before bulk cleanup');
  assert.equal(operation.cleared.length,0);
  await new Promise<void>(resolve=>setImmediate(resolve));
  const progress=(await api.inject({url:'/api/v1/content/library/clear-operations/'+operation.id,headers})).json();
  assert.ok(progress.cleared.length>0&&progress.cleared.length<batch.jobs.length,'a progress request must run while cleanup still has work');
  const repeat=await api.inject({method:'POST',url:'/api/v1/content/library/clear',headers:{...headers,'idempotency-key':'clear-cooperative-command'},payload:{scope:{},token:preview.token}});
  assert.equal(repeat.json().id,operation.id,'same command must retain the original operation');
  let final=progress;
  for(let i=0;i<batch.jobs.length+5&&final.state!=='COMPLETE';i++){
   await new Promise<void>(resolve=>setImmediate(resolve));
   final=(await api.inject({url:'/api/v1/content/library/clear-operations/'+operation.id,headers})).json();
  }
  assert.equal(final.state,'COMPLETE');assert.equal(final.cleared.length,batch.jobs.length);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM content_operations WHERE kind='library-clear'").get()&&(f.store.db.prepare("SELECT count(*) n FROM content_operations WHERE kind='library-clear'").get() as {n:number}).n,1);
 }finally{await api.close();f.close();}
});

test('cooperative cleanup rechecks ownership after yielding and stops at durable target boundaries',async()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('clear-stop-fixture');for(const job of batch.jobs){job.state='NEEDS_FIX';f.service.saveJob(job);}const clear=new LibraryClear(f.service,new AndroidQueue(f.store)),preview=clear.preview({});
  const op=clear.execute({},preview.token,'clear-stop-command',true),first=clear.resumeCooperatively();
  assert.equal(clear.resumeCooperatively(),first,'only one cleanup runner may own the operation');
  await new Promise<void>(resolve=>setImmediate(resolve));
  const release=f.service.claimJobOperation(batch.jobs[1]!.id);
  await first;
  assert.equal(clear.operation(op.id).state,'WAITING');
  assert.ok(clear.operation(op.id).pending.some(p=>p.jobId===batch.jobs[1]!.id));
  assert.equal(clear.operation(op.id).cleared.length,batch.jobs.length-1);
  release();await clear.resumeCooperatively();assert.equal(clear.operation(op.id).state,'COMPLETE');
  const next={...batch.jobs[0]!,id:'clear-stop-extra-job',product:{...batch.jobs[0]!.product,itemId:'999'}};f.store.putJob(next);
  const p=clear.preview({}),other=clear.execute({},p.token,'clear-stop-extra',true),work=clear.resumeCooperatively();
  await clear.stop();await work;
  assert.equal(clear.operation(other.id).state,'WAITING');
  const resumed=new LibraryClear(f.service,new AndroidQueue(f.store));await resumed.resumeCooperatively();
  assert.equal(resumed.operation(other.id).state,'COMPLETE');
 }finally{f.close();}
});
