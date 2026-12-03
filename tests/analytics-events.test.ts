import {createHash} from 'node:crypto';
import type {MetaRequest} from '../src/content/contracts.js';
import {UploadRecovery,ProductImportFailure} from '../src/android/recovery.js';
import type {QueueItem} from '../src/android/contracts.js';
import {beginUploadCycle} from '../src/analytics/events.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {AnalyticsService} from '../src/analytics/service.js';
import {productionInvocation,completeProductionInvocation} from '../src/analytics/events.js';

test('applied stop history survives resume/replay; performed checks distinguish interruption and SQLite backup retains events',async()=>{
  const f=contentFixture(),image=await saveImage(f.root,f.store,fixturePng,'presenter');
  for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:image.id});
  const batch=startDaily(f.service,'event-history-fixture'),job=batch.jobs[0]!,recovery=new ProductionRecovery(f.store,f.repos);
  recovery.setPolicy(1,{maxRetries:0,failureLimit:1},'stop-policy');recovery.admit(job);
  const first=productionInvocation(f.contentDb,job,true);completeProductionInvocation(f.contentDb,job,first,true,'waiting');
  completeProductionInvocation(f.contentDb,job,first,true,'waiting');
  productionInvocation(f.contentDb,job,true); // started, then process interrupted before completion.
  job.state='NEEDS_FIX';job.error='fixture';f.store.putJob(job);recovery.failed(job);recovery.reconcileStop();recovery.acknowledgeResume();
  const service=new AnalyticsService(f.db,f.contentDb),report=service.production({period:'today'});
  try{
    assert.equal(report.events.counts['production.check_started'],2);
    assert.equal(report.events.counts['production.check_completed'],1);
    assert.equal(report.events.counts['production.stop_requested'],1);
    assert.equal(report.events.counts['production.stop_applied'],1);
    assert.equal(report.events.counts['production.stop_cleared'],1);
    assert.throws(()=>f.contentDb.prepare("DELETE FROM analytics_events").run(),/immutable/);
    const path=join(f.root,'event-backup.sqlite');await f.contentDb.backup(path);
    const restored=new Database(path,{readonly:true});
    try{
      const copy=new AnalyticsService(f.db,restored).production({period:'today'});
      assert.deepEqual(copy.events.counts,report.events.counts);
      assert.equal(copy.capture.startedAt,report.capture.startedAt);
    }finally{restored.close();}
  }finally{f.close();}
});


test('legacy cause and handling duration remain readable while permanent failures reject new requeue',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-20T03:00:00.000Z')});
 const f=contentFixture(),image=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:image.id});
 const batch=startDaily(f.service,'cause-fixture'),job=batch.jobs[0]!,recovery=new ProductionRecovery(f.store,f.repos);
 try{
  recovery.admit(job);job.state='NEEDS_FIX';job.error='private diagnosis C:/secret';f.store.putJob(job);recovery.failed(job,job.error,'caption');recovery.failed(job,job.error,'caption');
  t.mock.timers.tick(120000);assert.throws(()=>recovery.requeue(job.id,'future-requeued-job'),/ล้มเหลวถาวร/);
  // Seed retained pre-policy history; the current runtime must no longer perform this requeue.
  const legacy=recovery.chain(job.id)!;legacy.issue!.resolvedAt=new Date().toISOString();f.store.cache('production-recovery:chain:'+legacy.id,legacy);f.store.cache('production-recovery:explicit-requeue:future-requeued-job',{fromJobId:job.id,at:new Date().toISOString()});
  const report=new AnalyticsService(f.db,f.contentDb).production({period:'today'}),causes=(report as unknown as {causes:{total:number;closed:number;open:number;items:Array<{scope:string;cause:string;incidents:number;closed:number;recovered:number;medianMinutes:number;completedMinutes:number;requeued:number}>}}).causes;
  assert.equal(causes.total,1);assert.equal(causes.closed,1);assert.equal(causes.open,0);const row=causes.items[0]!;assert.equal(row.scope,'production');assert.equal(row.cause,'production-caption');assert.equal(row.incidents,1);assert.equal(row.closed,1);assert.equal(row.recovered,0);assert.equal(row.requeued,1);assert.ok(Math.abs(row.medianMinutes-2)<0.00001);assert.ok(Math.abs(row.completedMinutes-2)<0.00001);assert.ok(!JSON.stringify(causes).includes('secret'));
 }finally{f.close();}
});


test('typed upload incident captures first cause once, closes ACK/skip/requeue distinctly, and legacy retries never backfill an incident',t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-20T03:00:00.000Z')});
 const f=contentFixture(),r=new UploadRecovery(f.store),service=new AnalyticsService(f.db,f.contentDb);
 const item=(id:string):QueueItem=>({packageId:id,channelId:'channel-01',channelRevision:1,serial:'CAUSEPHONE',accountId:'cause-account',shopId:'1',itemId:'2',sourceHash:'a'.repeat(64),videoSha256:'b'.repeat(64),dailySetId:'cause-set',localDate:'2026-10-20',freshnessAt:new Date().toISOString(),readyAt:new Date().toISOString(),rank:1,state:'IN_PROGRESS',attemptId:null,cooldownSeconds:null,error:null,cleanup:'NONE',updatedAt:new Date().toISOString()});
 const failure=(p:QueueItem)=>new ProductImportFailure(p.packageId,p.serial,'empty',Error('private C:/sensitive'));
 try{
  r.setPolicy(1,{enabled:true,maxRetries:2,consecutiveProductFailureLimit:20});const ack=item('ack'),skip=item('skip'),manual=item('manual'),legacy=item('legacy');
  for(const p of [ack,skip,manual,legacy])beginUploadCycle(f.contentDb,p);
  for(const p of [ack,skip,manual]){r.reserveRetry(p,failure(p));r.reserveRetry(p,failure(p));}
  t.mock.timers.tick(60000);r.exhausted(skip,failure(skip));r.exhausted(skip,failure(skip));r.manual(manual,Error('private human help'));r.manual(manual,Error('duplicate'));
  t.mock.timers.tick(60000);const attempt='ack-proof';f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('proof',ack.packageId,'submitted',JSON.stringify({...ack,attemptId:attempt,sentAt:new Date().toISOString()}));r.succeeded({...ack,state:'SENT',attemptId:attempt});r.succeeded({...ack,state:'SENT',attemptId:attempt});
  let report=service.production({period:'today'});assert.equal(report.causes!.total,3);assert.equal(report.causes!.open,1);let group=report.causes!.items.find(row=>row.cause==='upload-import-empty')!;assert.equal(group.closed,2);assert.equal(group.recovered,1);assert.equal(group.skipped,1);assert.equal(group.requeued,0);assert.ok(Math.abs(group.completedMinutes-3)<0.00001);assert.ok(Math.abs(group.openMinutes-2)<0.00001);
  t.mock.timers.tick(60000);r.resetForManualRequeue({...manual,state:'BLOCKED'});r.resetForManualRequeue({...manual,state:'BLOCKED'});report=service.production({period:'today'});group=report.causes!.items[0]!;assert.equal(report.causes!.total,3);assert.equal(report.causes!.open,0);assert.equal(group.requeued,1);assert.ok(Math.abs(group.completedMinutes-6)<0.00001);assert.ok(!JSON.stringify(report.causes).includes('sensitive'));
  const old=r.attempt(ack.packageId)!;f.contentDb.prepare('INSERT INTO meta_cache VALUES(?,?)').run('android-recovery:attempt:'+legacy.packageId,JSON.stringify({...old,packageId:legacy.packageId,retries:1,disposition:'retrying'}));r.reserveRetry(legacy,failure(legacy));r.exhausted(legacy,failure(legacy));assert.equal(service.production({period:'today'}).causes!.total,3,'legacy mutable cache cannot backfill first opening');
  const rollback=item('rollback');beginUploadCycle(f.contentDb,rollback);assert.throws(()=>f.contentDb.transaction(()=>{r.reserveRetry(rollback,failure(rollback));throw Error('rollback');})(),/rollback/);assert.equal(service.production({period:'today'}).causes!.total,3);assert.equal(r.attempt(rollback.packageId),null);
 }finally{f.close();}
});

test('request store captures dispatch proof once only after durable reservation, matching bound identity, with transaction rollback',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-21T01:00:00.000Z')});
 const f=contentFixture();try{
  const image=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:image.id});const job=startDaily(f.service,'generation-trace').jobs[0]!;new ProductionRecovery(f.store,f.repos).admit(job);
  const prompt='private-generation-prompt',r:MetaRequest={id:'proof-request',jobId:job.id,stage:'ugc',attempt:1,status:'RESERVED',promptHash:createHash('sha256').update(prompt).digest('hex'),checkpoint:{jobId:job.id,requestId:'proof-request',stage:'ugc',prompt,sendAttempted:false},createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  const service=new AnalyticsService(f.db,f.contentDb),read=()=>service.production({period:'today'}).generation;
  f.store.putRequest(r);assert.equal(read().sent,0);assert.equal(read().cohort!.reservedUnsent,1);assert.equal(read().cohort!.traced,1);
  t.mock.timers.tick(1000);r.status='SUBMITTING';r.checkpoint={...r.checkpoint,sendAttempted:true,submittedAt:Date.now()/1000};f.store.putRequest(r);assert.equal(read().sent,0);assert.equal(read().cohort!.unknownAttempts,1);
  t.mock.timers.tick(1000);r.checkpoint={...r.checkpoint,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/proof-request'};f.store.putRequest(r);assert.equal(read().sent,0,'legacy pre-Enter submittedAt cannot become actual send time');
  r.checkpoint={...r.checkpoint,dispatchCompletedAt:(Date.now()-500)/1000};r.status='WAITING';f.store.putRequest(r);f.store.putRequest(r);const g=read();assert.equal(g.sent,1);assert.equal(g.cohort!.unknownAttempts,0);assert.equal(g.items[0]!.cycleId,job.id);assert.equal(g.items[0]!.sentAt,'2026-10-21T01:00:01.500Z');assert.equal(g.items[0]!.confirmedAt,'2026-10-21T01:00:02.000Z');assert.ok(!JSON.stringify(g).includes(prompt));
  const rollback={...r,id:'rollback-request',status:'RESERVED' as const,checkpoint:{...r.checkpoint,requestId:'rollback-request',sendAttempted:false}};assert.throws(()=>f.contentDb.transaction(()=>{f.store.putRequest(rollback);throw Error('rollback');})(),/rollback/);assert.equal(f.store.request(rollback.id),undefined);assert.equal(read().cohort!.reservedUnsent,0);
  const before=f.contentDb.prepare('SELECT total_changes() n').get();read();assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('completed result inspections retain their original request, stage and invocation when the job advances',async()=>{
 const f=contentFixture();try{
  const image=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:image.id});
  const job=startDaily(f.service,'inspection-linkage').jobs[0]!;new ProductionRecovery(f.store,f.repos).admit(job);
  job.operationId='original-request';const stage=job.stage;
  const first=productionInvocation(f.contentDb,job,true),interrupted=productionInvocation(f.contentDb,job,true);
  job.operationId='next-request';job.stage='caption';
  completeProductionInvocation(f.contentDb,job,first,true,'waiting');completeProductionInvocation(f.contentDb,job,first,true,'waiting');
  const report=new AnalyticsService(f.db,f.contentDb).production({period:'today'});
  const starts=report.events.items.filter(r=>r.kind==='production.check_started'),ends=report.events.items.filter(r=>r.kind==='production.check_completed');
  assert.equal(starts.length,2);assert.equal(ends.length,1);
  assert.equal(ends[0]!.data.requestId,'original-request');assert.equal(ends[0]!.data.stage,stage);
  assert.equal(ends[0]!.data.invocationId,first.id);
  assert.equal(starts.find(r=>r.data.invocationId===first.id)!.data.requestId,'original-request');
  assert.ok(starts.some(r=>r.data.invocationId===interrupted.id));assert.ok(!ends.some(r=>r.data.invocationId===interrupted.id));
 }finally{f.close();}
});
