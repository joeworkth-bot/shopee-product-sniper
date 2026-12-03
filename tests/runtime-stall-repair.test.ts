import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createApiServer} from '../src/api/server.js';
import {contentFixture} from './content-fixtures.js';
import {workTotals} from '../src/content/work-queue-display.js';

test('paused interrupted SUBMITTING is actionable rather than running; polling preserves evidence',async()=>{
 const f=contentFixture(),token='stall-repair-fixture-token-'.repeat(3),batch=f.service.createBatch('stall-status-fixture');
 const api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  await api.ready();const job=f.store.jobs(batch.id)[0]!,at=new Date().toISOString();
  job.state='WAITING';job.operationId='interrupted-request';job.error='Interrupted: recover the existing result before another send';f.store.putJob(job);
  f.store.putRequest({id:job.operationId,jobId:job.id,stage:job.stage,attempt:1,status:'SUBMITTING',promptHash:'f'.repeat(64),checkpoint:{sendAttempted:true,identityBound:false},createdAt:at,updatedAt:at});
  f.store.putBatch({...batch,state:'PAUSED'});f.repos.settings.set({key:'workspace:controls',value:{revision:182,desired:{scan:true,production:true,upload:false},state:'applied'}});
  const before=f.store.db.prepare('SELECT total_changes() n').get(),request=f.store.request(job.operationId);
  const response=await api.inject({url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200,response.body);
  const controls=response.json();assert.equal(controls.desired.production,true);assert.notEqual(controls.actual.production.state,'running');assert.equal(controls.actual.production.disposition,'action_required');assert.match(controls.actual.production.reason,/คิว.*พัก|คำขอเดิม/);
  assert.deepEqual(f.store.request(job.operationId),request);assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
  mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private/meta-main.bin'),'invalid-fixture-credentials-never-opened');
  f.store.putSettings({...f.store.settings()!,pythonPath:process.execPath});
  f.store.cache('meta-account-limit-v1',{active:true});
  const limited=(await api.inject({url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token}})).json();
  assert.notEqual(limited.actual.production.state,'running');assert.match(limited.actual.production.reason,/ข้อจำกัด|limit/);
 }finally{await api.close();f.close();}
});

test('work totals retain both legacy job-ID receipts and distinct package-ID receipts without full receipt scans',()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('receipt-lookup-fixture'),jobs=f.store.jobs(batch.id),before=workTotals(f.store);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('legacy-receipt',jobs[0]!.id,'submitted','{}');
  f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run('different-package-id',jobs[1]!.id,'{}');
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('package-receipt','different-package-id','published','{}');
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('not-sent',jobs[2]!.id,'uncertain','{}');
  const after=workTotals(f.store);assert.equal(after.workTotal,before.workTotal);assert.equal(after.workPending,before.workPending-2);
  assert.equal(after.workPending,after.productionPending+after.uploadPending);
  const plans:string[]=[],prepare=f.store.db.prepare.bind(f.store.db);
  f.store.db.prepare=((sql:string)=>{if(sql.startsWith('WITH work AS'))plans.push(...(prepare('EXPLAIN QUERY PLAN '+sql).all() as {detail:string}[]).map(r=>r.detail));return prepare(sql);}) as typeof f.store.db.prepare;
  workTotals(f.store);assert.ok(!plans.some(p=>/SCAN r\b/.test(p)),plans.join('\n'));
 }finally{f.close();}
});

test('an actual local production operation remains running until its owner releases it',async()=>{
 const f=contentFixture(),token='live-owner-fixture-token-'.repeat(3),batch=f.service.createBatch('owner-status-fixture'),job=batch.jobs[0]!;
 const api=createApiServer({db:f.db,repos:f.repos,workspace:{store:f.store,service:f.service},token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 let release:(()=>void)|undefined;
 try{
  release=f.service.claimJobOperation(job.id);
  const read=async()=>(await api.inject({url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token}})).json().actual.production;
  for(const state of ['SUBMITTING','NEEDS_REVIEW','APPROVED','NEEDS_FIX','BLOCKED'] as const){job.state=state;f.store.putJob(job);assert.equal((await read()).state,'running',state);}
  release();release=undefined;assert.notEqual((await read()).state,'running');
 }finally{release?.();await api.close();f.close();}
});
