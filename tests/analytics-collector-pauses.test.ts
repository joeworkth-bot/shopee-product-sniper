import {AnalyticsExports} from '../src/analytics/exports.js';
import {AndroidQueue} from '../src/android/queue.js';
import {sampleHealth} from '../src/analytics/health.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {pauseQueue,manualResume} from '../src/runtime/jobs.js';
import {AnalyticsService} from '../src/analytics/service.js';

test('Collector operator pause closes only after checked resume, repeated diagnostics do not grow intervals',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const original=f.repos.rounds.get('r')!;f.repos.rounds.create({...original,roundId:'normal-pause',purpose:'normal',status:'running'});f.repos.jobs.create({jobId:'pause-job',roundId:'normal-pause',storeKey:'s',status:'queued',scheduledAt:new Date().toISOString()});
  pauseQueue(f.db,f.repos,'normal-pause','operator-pause');pauseQueue(f.db,f.repos,'normal-pause','operator-pause');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));
  assert.throws(()=>manualResume(f.db,f.repos,'normal-pause','wrong','wrong','wrong'),/mismatch/);
  manualResume(f.db,f.repos,'normal-pause',original.sessionEpoch!,original.accountRef!,original.profileRef!);
  const before=f.db.prepare('SELECT total_changes() n').get(),r=new AnalyticsService(f.db,f.store.db).system({period:'today'}).collectorPauses;
  assert.equal(r.available,true);assert.equal(r.minutes,10);assert.equal(r.operatorMinutes,10);assert.equal(r.openIntervals,0);assert.equal(r.items.length,1);assert.equal(r.items[0]!.roundId,'normal-pause');assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('schedule exclusion requires adjacent owner observations, keeps gaps and legacy history unknown',()=>{
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store);q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
  for(const at of ['2026-10-20T16:00:00.000Z','2026-10-20T16:01:00.000Z','2026-10-20T16:10:00.000Z','2026-10-20T16:11:00.000Z'])sampleHealth(f.store.db,f.db,true,at);
  const service=new AnalyticsService(f.db,f.store.db,()=>new Date('2026-10-20T16:12:00.000Z')),before=f.store.db.prepare('SELECT total_changes() n').get(),r=service.system({period:'today'}).schedule;
  assert.equal(r.available,true);assert.equal(r.outsideMinutes,2);assert.equal(r.observedMinutes,2);assert.equal(r.items.length,2);assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('Collector failure and unknown causes stay separate, re-pause gets a new episode and rollback is atomic',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const r=f.repos.rounds.get('r')!;f.repos.rounds.create({...r,roundId:'normal-repeat',purpose:'normal',status:'running'});f.repos.jobs.create({jobId:'repeat-job',roundId:'normal-repeat',storeKey:'s',status:'queued',scheduledAt:new Date().toISOString()});
  pauseQueue(f.db,f.repos,'normal-repeat','captcha-required');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:05:00.000Z'));manualResume(f.db,f.repos,'normal-repeat',r.sessionEpoch!,r.accountRef!,r.profileRef!);
  assert.throws(()=>f.db.transaction(()=>{pauseQueue(f.db,f.repos,'normal-repeat','unknown-private-provider-string');throw Error('rollback');})(),/rollback/);
  assert.equal(f.repos.rounds.get('normal-repeat')!.status,'partial');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));pauseQueue(f.db,f.repos,'normal-repeat','operator-pause');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:15:00.000Z'));manualResume(f.db,f.repos,'normal-repeat',r.sessionEpoch!,r.accountRef!,r.profileRef!);
  pauseQueue(f.db,f.repos,'normal-repeat','unclassified-private-detail');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:20:00.000Z'));
  const service=new AnalyticsService(f.db,f.store.db),report=service.system({period:'today'}).collectorPauses;
  assert.equal(report.minutes,15);assert.equal(report.failureMinutes,5);assert.equal(report.operatorMinutes,5);assert.equal(report.unknownMinutes,5);assert.equal(report.items.length,3);assert.equal(report.openIntervals,1);assert.doesNotMatch(JSON.stringify(report),/private/);
  const probe={...r,roundId:'probe-pause',purpose:'probe' as const,status:'running' as const};f.repos.rounds.create(probe);f.repos.jobs.create({jobId:'probe-job',roundId:probe.roundId,storeKey:'s',status:'queued',scheduledAt:new Date().toISOString()});pauseQueue(f.db,f.repos,probe.roundId,'operator-pause');assert.equal(service.system({period:'today'}).collectorPauses.items.length,3);
 }finally{f.close();}
});

test('schedule boundary, policy revision changes and legacy single observations cannot certify waiting minutes',()=>{
 const f=contentFixture();try{
  const service=new AnalyticsService(f.db,f.store.db,()=>new Date('2026-10-20T16:10:00.000Z'));
  assert.equal(service.system({period:'today'}).schedule.outsideMinutes,null);
  const q=new AndroidQueue(f.store);q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
  sampleHealth(f.store.db,f.db,true,'2026-10-20T15:59:00.000Z');sampleHealth(f.store.db,f.db,true,'2026-10-20T16:00:00.000Z');
  assert.equal(service.system({period:'today'}).schedule.outsideMinutes,null,'boundary pair states disagree, interval remains unknown');
  q.setPolicy(q.policy().revision,{...q.policy().value,dailyLimit:30});sampleHealth(f.store.db,f.db,true,'2026-10-20T16:01:00.000Z');assert.equal(service.system({period:'today'}).schedule.outsideMinutes,null,'policy version mismatch remains unknown');
  sampleHealth(f.store.db,f.db,true,'2026-10-20T16:02:00.000Z');let report=service.system({period:'today'}).schedule;assert.equal(report.outsideMinutes,1);
  const legacy={at:'2026-10-20T16:03:00.000Z',contentReady:true,scanEnabled:null,productionEnabled:null,uploadEnabled:null};f.store.db.prepare('INSERT INTO analytics_health_samples VALUES(?,?,?)').run(legacy.at,legacy.at,JSON.stringify(legacy));sampleHealth(f.store.db,f.db,true,'2026-10-20T16:04:00.000Z');report=service.system({period:'today'}).schedule;assert.equal(report.outsideMinutes,1);assert.equal(report.invalidSamples,1);
  assert.throws(()=>sampleHealth(f.store.db,f.db,true,'2026-02-30T00:00:00.000Z'),/Invalid observation/);
 }finally{f.close();}
});


test('global applied Scan OFF is independent of round fence and only matching controls ON closes it',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const r=f.repos.rounds.get('r')!;f.repos.rounds.create({...r,roundId:'normal-control',purpose:'normal',status:'running'});f.repos.jobs.create({jobId:'control-job',roundId:'normal-control',storeKey:'s',status:'queued',scheduledAt:new Date().toISOString()});
  const save=(scan:boolean)=>f.repos.settings.set({key:'workspace:controls',value:{state:'applied',controlActor:'human',desired:{scan,production:false,upload:false}}});
  save(false);save(false);pauseQueue(f.db,f.repos,'normal-control','captcha-required');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:05:00.000Z'));manualResume(f.db,f.repos,'normal-control',r.sessionEpoch!,r.accountRef!,r.profileRef!);
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));const service=new AnalyticsService(f.db,f.store.db);let report=service.system({period:'today'}).collectorPauses;
  assert.equal(report.operatorMinutes,10);assert.equal(report.failureMinutes,5);assert.equal(report.minutes,10);assert.equal(report.openIntervals,1);
  assert.throws(()=>f.db.transaction(()=>{save(true);throw Error('rollback');})(),/rollback/);assert.equal(service.system({period:'today'}).collectorPauses.openIntervals,1);
  save(true);report=service.system({period:'today'}).collectorPauses;assert.equal(report.openIntervals,0);assert.equal(report.operatorMinutes,10);
 }finally{f.close();}
});

test('malformed schedule sample is a continuity barrier and historical SQL bound precedes source limit',()=>{
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store);q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
  sampleHealth(f.store.db,f.db,true,'2026-10-20T16:00:00.000Z');sampleHealth(f.store.db,f.db,true,'2026-10-20T16:01:00.000Z');
  const service=new AnalyticsService(f.db,f.store.db,()=>new Date('2026-12-20T04:00:00.000Z'));
  const insert=f.store.db.prepare('INSERT INTO analytics_health_samples VALUES(?,?,?)'),legacy={contentReady:true,scanEnabled:null,productionEnabled:null,uploadEnabled:null};
  f.store.db.transaction(()=>{for(let i=0;i<45010;i++){const at=new Date(Date.parse('2026-10-21T00:00:00.000Z')+i*60000).toISOString();insert.run(at,at,JSON.stringify({...legacy,at}));}})();
  let report=service.system({period:'custom',from:'2026-10-20',to:'2026-10-20'}).schedule;assert.equal(report.outsideMinutes,1);assert.equal(report.truncated,false,'later retained samples do not displace selected historical day before LIMIT');
  insert.run('2026-10-20T16:00:30.000Z','2026-10-20T16:00:30.000Z','{broken');report=service.system({period:'custom',from:'2026-10-20',to:'2026-10-20'}).schedule;
  assert.equal(report.outsideMinutes,null);assert.equal(report.observedMinutes,null);assert.equal(report.invalidSamples,1);
 }finally{f.close();}
});


test('an already-OFF legacy Scan never inherits the actor of an unrelated applied human command',()=>{
 const f=contentFixture();try{
  const legacy={state:'applied',desired:{scan:false,production:false,upload:false}};
  f.db.prepare('INSERT INTO settings(setting_key,value_json,updated_at) VALUES(?,?,?)').run('workspace:controls',JSON.stringify(legacy),new Date().toISOString());
  f.repos.settings.set({key:'workspace:controls',value:{...legacy,state:'applying',controlActor:'human',desired:{scan:false,production:false,upload:true}}});
  f.repos.settings.set({key:'workspace:controls',value:{...legacy,state:'applied',controlActor:'human',desired:{scan:false,production:false,upload:true}}});
  const report=new AnalyticsService(f.db,f.store.db).system({period:'today'}).collectorPauses;
  assert.equal(report.available,false);assert.equal(report.operatorMinutes,null);assert.equal(report.items.length,0);
 }finally{f.close();}
});


test('prepared system CSV and print freeze the same Collector pause and observed schedule values',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-20T16:00:00.000Z')});
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store);q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
  const r=f.repos.rounds.get('r')!;f.repos.rounds.create({...r,roundId:'normal-export',purpose:'normal',status:'running'});f.repos.jobs.create({jobId:'export-job',roundId:'normal-export',storeKey:'s',status:'queued',scheduledAt:new Date().toISOString()});
  pauseQueue(f.db,f.repos,'normal-export','operator-pause');sampleHealth(f.store.db,f.db,true);
  t.mock.timers.setTime(Date.parse('2026-10-20T16:01:00.000Z'));manualResume(f.db,f.repos,'normal-export',r.sessionEpoch!,r.accountRef!,r.profileRef!);sampleHealth(f.store.db,f.db,true);
  const exports=new AnalyticsExports(f.db,f.store.db),prepared=exports.prepare('system',{period:'today'}),pause=prepared.sections.find(s=>s.title==='พักรับงานสแกนตามหลักฐาน')!,schedule=prepared.sections.find(s=>s.title==='นอกเวลาอัปโหลดที่สังเกตจริง')!;
  assert.equal(pause.rows[0]![2],1);assert.equal(pause.rows[0]![3],1);assert.equal(schedule.rows[0]![1],1);assert.equal(schedule.rows[0]![2],1);
  const read=async()=>{let text='';for await(const chunk of exports.stream(prepared.id))text+=chunk;return text;};
  const csv=await read();assert.match(csv,/normal-export/);assert.match(csv,/นอกเวลาอัปโหลดที่สังเกตจริง/);
  pauseQueue(f.db,f.repos,'normal-export','captcha-required');t.mock.timers.setTime(Date.parse('2026-10-20T16:02:00.000Z'));sampleHealth(f.store.db,f.db,true);
  assert.equal(await read(),csv,'prepared print sections and CSV stay frozen after newer facts');
  const fresh=exports.prepare('system',{period:'today'});assert.equal(fresh.sections.find(s=>s.title==='นอกเวลาอัปโหลดที่สังเกตจริง')!.rows[0]![2],2);
 }finally{f.close();}
});
