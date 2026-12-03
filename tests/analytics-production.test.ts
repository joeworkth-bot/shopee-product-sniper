import {createHash} from 'node:crypto';
import {appendAnalyticsEvent} from '../src/analytics/events.js';
import {AnalyticsService} from '../src/analytics/service.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {createApiServer} from '../src/api/server.js';

test('production report uses captured admissions, distinct outcomes and actual execution rather than reserved counters',async()=>{
  const f=contentFixture(),image=await saveImage(f.root,f.store,fixturePng,'presenter'),token='analytics-production-'.repeat(3);
  for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:image.id});
  const batch=startDaily(f.service,'analytics-production-fixture'),recovery=new ProductionRecovery(f.store,f.repos),jobs=batch.jobs.slice(0,5);
  for(const job of jobs)recovery.admit(job);
  const [success,failure,pending,cancelled,reserved]=jobs;
  success!.state='APPROVED';success!.videoAssetId='video-received';success!.technical={technicalPass:true,sha256:'a'.repeat(64)} as NonNullable<typeof success>['technical'];
  success!.studio!.videoReceivedAt=new Date().toISOString();
  f.store.db.prepare('INSERT INTO assets VALUES(?,?)').run('video-received',JSON.stringify({jobId:success!.id,role:'video',mime:'video/mp4',sha256:'a'.repeat(64)}));
  f.store.putJob(success!);f.store.putJob(success!);
  f.store.db.prepare('INSERT INTO assets VALUES(?,?)').run('replacement-video',JSON.stringify({jobId:success!.id,role:'video',mime:'video/mp4',sha256:'a'.repeat(64)}));success!.videoAssetId='replacement-video';f.store.putJob(success!);
  f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run('released',success!.id,JSON.stringify({jobId:success!.id,channelId:success!.channelId,revision:success!.revision,product:success!.product,video:{sha256:'a'.repeat(64)},release:{kind:'automatic',at:new Date().toISOString()},status:'READY'}));recovery.succeeded(success!);recovery.succeeded(success!);
  failure!.state='NEEDS_FIX';failure!.error='fixture confirmed failure';f.store.putJob(failure!);recovery.failed(failure!);recovery.failed(failure!);
  recovery.cancelled(cancelled!.id);
  reserved!.state='NEEDS_FIX';reserved!.error='fixture retry';f.store.putJob(reserved!);
  const reservation=recovery.reserveRetry(reserved!,'caption')!;assert.ok(reservation);recovery.activateSameJob(reserved!.id);
  const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  const get=()=>api.inject({url:'/api/v1/analytics/production?period=today',headers:{authorization:'Bearer '+token}});
  try{
    const before=f.store.db.prepare('SELECT total_changes() n').get(),response=await get();
    assert.equal(response.statusCode,200,response.body);
    const report=response.json();
    assert.deepEqual(report.production,{admitted:5,succeeded:1,failed:1,pending:2,cancelled:1,successRate:50,knownOutcomeCoverage:50,recoveredSuccess:0,recoveredFailed:0,firstPassSuccessRate:50,recoveredSuccessRate:null});
    assert.equal(report.events.counts['production.video_received'],2,'two assets, despite repeated save of the first');
    assert.equal(report.durations.video.samples,1,'two receipts in one cycle contribute one first-receipt duration');
    assert.equal(report.durations.release.samples,1);
    for(const outcome of ['duration-video','duration-release']){const samples=await api.inject({url:'/api/v1/analytics/cycles?report='+report.id+'&scope=production&outcome='+outcome,headers:{authorization:'Bearer '+token}});assert.equal(samples.statusCode,200,samples.body);assert.equal(samples.json().total,1);assert.equal(samples.json().items[0].entityId,success!.id);assert.ok(samples.json().items[0].minutes>=0);}

    assert.equal(report.events.counts['production.retry_reserved'],1);
    assert.equal(report.events.counts['production.retry_activated'],1);
    assert.equal(report.events.counts['production.retry_started']??0,0,'activation is not actual execution');
    assert.equal(report.capture.available,true);
    assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
    const details=await api.inject({url:'/api/v1/analytics/cycles?report='+report.id+'&scope=production&outcome=succeeded',headers:{authorization:'Bearer '+token}});assert.equal(details.statusCode,200,details.body);assert.equal(details.json().total,report.production.succeeded);assert.equal(details.json().items[0].entityId,success!.id);const pendingRows=await api.inject({url:'/api/v1/analytics/cycles?report='+report.id+'&scope=production&outcome=pending',headers:{authorization:'Bearer '+token}});assert.equal(pendingRows.json().total,2);
    for(const [outcome,total] of [['terminal',2],['eligible',4],['first-pass',1],['recovered-success',0],['recovered-terminal',0]] as const){const selected=await api.inject({url:'/api/v1/analytics/cycles?report='+report.id+'&scope=production&outcome='+outcome,headers:{authorization:'Bearer '+token}});assert.equal(selected.statusCode,200,selected.body);assert.equal(selected.json().total,total);}
    assert.equal((await api.inject({url:'/api/v1/analytics/cycles?report='+report.id+'&scope=production&outcome=execution-first-pass',headers:{authorization:'Bearer '+token}})).statusCode,400);
    const beforeEvents=report.events.total;
    assert.throws(()=>f.store.db.transaction(()=>{recovery.cancelled(pending!.id);throw Error('rollback');})(),/rollback/);
    assert.equal((await get()).json().events.total,beforeEvents,'event and state roll back together');
    f.store.cache('unrelated-worker-cache',{});assert.equal((await api.inject({url:'/api/v1/analytics/cycles?report='+report.id+'&scope=production',headers:{authorization:'Bearer '+token}})).statusCode,200);recovery.cancelled(pending!.id);assert.equal((await api.inject({url:'/api/v1/analytics/cycles?report='+report.id+'&scope=production',headers:{authorization:'Bearer '+token}})).statusCode,409);
  }finally{await api.close();f.close();}
});


test('upload timing excludes legacy/incomplete traces and publication-only ACK, retains pending and cross-day intervals',()=>{
 const f=contentFixture(),admit='2026-10-19T16:59:00.000Z',start='2026-10-19T17:01:00.000Z',ack='2026-10-19T17:04:00.000Z',asOf='2026-10-19T17:09:00.000Z';
 const emit=(id:string,kind:string,at:string,result?:string)=>appendAnalyticsEvent(f.contentDb,id+':'+kind+':'+at,'upload.'+kind,'upload',id,id,result?{result}:{},at);
 try{
  for(const id of ['first','retry','reserved','prior-failure','failed','legacy','unstarted','waiting','running','published','cancelled']){
   emit(id,'admitted',admit,id==='legacy'?undefined:'execution-v1');
   if(!['unstarted','waiting'].includes(id))emit(id,'execution_started',start);
   if(['first','retry','reserved','prior-failure','legacy'].includes(id))emit(id,'succeeded',ack,'submitted');
  }
  emit('prior-failure','failed','2026-10-19T17:02:00.000Z');
  emit('retry','execution_started','2026-10-19T17:02:00.000Z');
  emit('reserved','retry_reserved',start);emit('failed','failed',ack);
  emit('published','succeeded',ack,'published');emit('cancelled','cancelled',ack);
  emit('unstarted','succeeded',ack,'submitted');emit('unstarted','execution_started','2026-10-19T17:20:00.000Z');
  const before=f.contentDb.prepare('SELECT total_changes() n').get();
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date(asOf)),report=service.production({period:'custom',from:'2026-10-19',to:'2026-10-19'}),timing=report.uploadTiming!;
  assert.equal(timing.tracedAdmissions,10);assert.equal(timing.terminal,8);assert.equal(timing.tracedTerminal,6);assert.equal(timing.firstPass,2);assert.equal(timing.firstPassRate,2/6*100);assert.equal(timing.traceCoverage,6/8*100);
  const ids=(outcome:string)=>service.cycles(report.id,'upload',outcome,0,50).items.map(r=>r.entityId).sort();
  assert.equal(service.cycles(report.id,'upload','terminal',0,50).total,timing.terminal);
  assert.equal(service.cycles(report.id,'upload','trace-terminal',0,50).total,timing.tracedTerminal);
  assert.deepEqual(ids('execution-first-pass'),['first','published']);
  assert.equal(ids('execution-first-pass').length,timing.firstPass);
  assert.equal(service.cycles(report.id,'upload','eligible',0,50).total,report.upload!.admitted-report.upload!.cancelled);
  assert.deepEqual(ids('first-pass'),['first','legacy','published','reserved','retry','unstarted']);
  assert.deepEqual(ids('recovered-terminal'),[],'reservation/execution replay does not imply retry_started');
  for(const [outcome,key] of [['duration-wait','wait'],['duration-ack','ack']] as const){const samples=service.cycles(report.id,'upload',outcome,0,50);assert.equal(samples.total,timing[key].samples);assert.equal(samples.items.filter(r=>r.crossDay).length,timing[key].crossDay);assert.ok(samples.items.every(r=>r.minutes!==null&&r.minutes!>=0));}
  assert.equal(timing.wait.samples,8);assert.equal(timing.wait.crossDay,8);assert.ok(Math.abs(timing.wait.medianMinutes!-2)<0.00001);
  assert.equal(timing.ack.samples,4,'published-only, missing starts and legacy traces are not ACK timings');assert.ok(Math.abs(timing.ack.p90Minutes!-3)<0.00001);
  assert.deepEqual(timing.open.map(r=>[r.entityId,r.stage]).sort(),[['running','awaiting-ack'],['waiting','waiting']]);
  assert.ok(Math.abs(timing.open.find(r=>r.entityId==='waiting')!.minutes-10)<0.00001);
  assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before,'report is SELECT only');
 }finally{f.close();}
});


test('cause ranking separates open elapsed, invalid durations, unknown identities and verification cutoff without GET writes',()=>{
 const f=contentFixture(),open='2026-10-19T16:59:00.000Z',asOf='2026-10-19T17:10:00.000Z';
 const incident=(id:string,scope:'production'|'upload',cause:string,at:string)=>appendAnalyticsEvent(f.contentDb,id,scope+'.incident_opened',scope,id,id,{incidentId:id,causeCode:cause},at);
 const close=(id:string,scope:'production'|'upload',at:string)=>appendAnalyticsEvent(f.contentDb,id,scope+'.incident_closed',scope,id,id,{incidentId:id,result:'requeued'},at);
 try{
  incident('cross','production','production-video',open);close('cross','production','2026-10-19T17:02:00.000Z');
  incident('open','production','production-video',open);incident('invalid','production','production-caption',open);close('invalid','production','2026-10-19T16:58:00.000Z');
  incident('future-end','upload','upload-import-pending',open);close('future-end','upload','2026-10-19T17:11:00.000Z');
  appendAnalyticsEvent(f.contentDb,'wrong-identity-close','production.incident_closed','production','wrong-cycle','open',{incidentId:'open',result:'requeued'},'2026-10-19T17:01:00.000Z');
  incident('unknown','upload','private raw exception',open);incident('outside','upload','upload-compose','2026-10-19T17:00:00.000Z');
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),r=new AnalyticsService(f.db,f.contentDb,()=>new Date(asOf)).production({period:'custom',from:'2026-10-19',to:'2026-10-19'}),c=r.causes!;
  assert.equal(c.total,5);assert.equal(c.closed,2);assert.equal(c.open,3);const video=c.items.find(r=>r.cause==='production-video')!;assert.equal(video.incidents,2);assert.equal(video.products,0);assert.equal(video.knownProductIncidents,0);assert.equal(video.durationSamples,1);assert.ok(Math.abs(video.completedMinutes-3)<0.00001);assert.ok(Math.abs(video.openMinutes-11)<0.00001);const invalid=c.items.find(r=>r.cause==='production-caption')!;assert.equal(invalid.invalidDurations,1);assert.equal(invalid.durationSamples,0);assert.equal(invalid.medianMinutes,null);assert.equal(c.items.find(r=>r.cause==='unknown')!.incidents,1);assert.ok(!JSON.stringify(c).includes('private raw'));assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

test('actual request evidence counts by send time and divides the same fully traced admission cohort only',()=>{
 const f=contentFixture();try{
  const at='2026-10-21T01:00:00.000Z',now='2026-10-21T06:00:00.000Z';
  for(const id of ['g1','g2']){appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,{result:'requests-v1'},at);appendAnalyticsEvent(f.contentDb,id,'production.succeeded','production',id,id,{},now);for(const stage of ['ugc','caption']){const requestId=id+'-'+stage,identity={requestId,stage};appendAnalyticsEvent(f.contentDb,requestId,'production.request_reserved','production',id,id,identity,at);appendAnalyticsEvent(f.contentDb,requestId,'production.request_attempted','production',id,id,identity,at);appendAnalyticsEvent(f.contentDb,requestId,'production.request_submitted','production',id,id,{...identity,confirmedAt:now},'2026-10-21T02:00:00.000Z');}}
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),g=new AnalyticsService(f.db,f.contentDb,()=>new Date(now)).production({period:'today'}).generation;
  assert.equal(g.available,true);assert.ok(g.cohort);assert.equal(g.sent,4);assert.equal(g.cohort.admitted,2);assert.equal(g.cohort.traced,2);assert.equal(g.cohort.sent,4);assert.equal(g.cohort.released,2);assert.equal(g.cohort.requestsPerRelease,2);assert.deepEqual(g.stages,[{stage:'caption',sent:2},{stage:'ugc',sent:2}]);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

test('generation cohort keeps cross-day sends separate, discloses pending/cancelled and refuses incomplete trace ratios',()=>{
 const f=contentFixture();try{
  const now='2026-10-21T06:00:00.000Z',at='2026-10-21T01:00:00.000Z';
  const admit=(id:string,old=false,time=at)=>appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,old?{}:{result:'requests-v1'},time);
  const sent=(id:string,cycle:string,time=at,confirmation=now)=>{const identity={requestId:id,stage:'ugc'};appendAnalyticsEvent(f.contentDb,id,'production.request_reserved','production',cycle,cycle,identity,time);appendAnalyticsEvent(f.contentDb,id,'production.request_attempted','production',cycle,cycle,identity,time);appendAnalyticsEvent(f.contentDb,id,'production.request_submitted','production',cycle,cycle,{...identity,confirmedAt:confirmation},time);};
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date(now)),read=()=>service.production({period:'today'}).generation;
  admit('release');appendAnalyticsEvent(f.contentDb,'release','production.succeeded','production','release','release',{},now);sent('a','release');admit('pending');sent('b','pending');admit('cancel');sent('c','cancel');appendAnalyticsEvent(f.contentDb,'cancel','production.cancelled','production','cancel','cancel',{},now);
  admit('yesterday',false,'2026-10-20T01:00:00.000Z');sent('outside-cohort','yesterday');let g=read();assert.equal(g.sent,4);assert.equal(g.cohort!.sent,3);assert.equal(g.cohort!.requestsPerRelease,3);assert.equal(g.cohort!.pending,1);assert.equal(g.cohort!.cancelled,1);
  sent('future-confirmation','release',at,'2026-10-21T07:00:00.000Z');g=read();assert.equal(g.sent,4);assert.equal(g.cohort!.unknownAttempts,1);assert.equal(g.cohort!.requestsPerRelease,null);
  admit('legacy',true);g=read();assert.equal(g.cohort!.traced,3);assert.equal(g.cohort!.admitted,4);assert.equal(g.cohort!.requestsPerRelease,null);
  appendAnalyticsEvent(f.contentDb,'unmatched','production.check_started','production','release','release',{requestId:'legacy-request'},at);g=read();assert.equal(g.cohort!.unmatchedInvocations,1);
  const yesterday=service.production({period:'yesterday'}).generation;assert.equal(yesterday.sent,0);assert.equal(yesterday.cohort!.sent,1);assert.equal(yesterday.cohort!.requestsPerRelease,null,'no released denominator');
  f.contentDb.exec('ALTER TABLE analytics_events RENAME TO generation_source_unavailable');const missing=read();assert.equal(missing.available,false);assert.equal(missing.sent,null);assert.equal(missing.cohort,null);
 }finally{f.close();}
});

test('production dimensions follow captured admission for terminal, request, cause and contributor rows without current bindings',()=>{
 const f=contentFixture();try{
  const at='2026-10-21T01:00:00.000Z',end='2026-10-21T02:00:00.000Z',asOf='2026-10-21T06:00:00.000Z';
  for(const [id,serial,channelId,accountId] of [['a','OLDPHONE','archived-channel','old-account'],['b','OTHERPHONE','other-channel','other-account'],['missing',null,null,null]] as const){const identity={serial,channelId,accountId,result:'requests-v1'};appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,identity,at);appendAnalyticsEvent(f.contentDb,id,'production.succeeded','production',id,id,{},end);appendAnalyticsEvent(f.contentDb,id,'upload.admitted','upload',id,id,identity,at);appendAnalyticsEvent(f.contentDb,id,'upload.failed','upload',id,id,{},end);const requestId='request-'+id;for(const kind of ['production.request_reserved','production.request_attempted','production.request_submitted'])appendAnalyticsEvent(f.contentDb,requestId,kind,'production',id,id,{requestId,stage:'ugc',confirmedAt:end},end);appendAnalyticsEvent(f.contentDb,id,'production.incident_opened','production',id,id,{incidentId:id,causeCode:'production-caption'},at);}
  appendAnalyticsEvent(f.contentDb,'global','production.stop_applied','production',null,'global',{},at);
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date(asOf)),before=f.contentDb.prepare('SELECT total_changes() n').get(),r=service.production({period:'today',serial:'OLDPHONE',channelId:'archived-channel',accountId:'old-account'});
  assert.equal(r.production!.admitted,1);assert.equal(r.production!.succeeded,1);assert.equal(r.upload!.failed,1);assert.equal(r.generation.sent,1);assert.equal(r.generation.cohort!.requestsPerRelease,1);assert.equal(r.causes!.total,1);assert.equal(r.incidents.length,0);assert.equal(r.events.items.filter(e=>e.kind==='production.succeeded').length,1);assert.equal(r.events.items.some(e=>e.entityId==='b'),false);const detail=service.cycles(r.id,'production','all',0,50);assert.equal(detail.total,1);assert.equal(detail.items[0]!.serial,'OLDPHONE');
  const missing=service.production({period:'today',serial:null});assert.equal(missing.production!.admitted,1);assert.equal(missing.events.items.some(e=>e.entityId==='global'),false);const none=service.production({period:'today',serial:'OLDPHONE',channelId:'other-channel'});assert.equal(none.production!.admitted,0);assert.equal(none.generation.sent,0);assert.equal(none.events.total,0);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

test('production filter API accepts captured missing identities and rejects malformed or unsupported scope',async()=>{
 const f=contentFixture(),token='production-filter-api-'.repeat(3),at=new Date().toISOString();appendAnalyticsEvent(f.contentDb,'filter-api','production.admitted','production','filter-api','job',{channelId:'archived'},at);
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{const r=await api.inject({url:'/api/v1/analytics/production?period=all&serial=~missing&channelId=archived',headers});assert.equal(r.statusCode,200,r.body);assert.equal(r.json().production.admitted,1);assert.equal(r.json().descriptor.filters.serial,null);assert.equal((await api.inject({url:'/api/v1/analytics/production?serial=%27OR1&channelId=archived',headers})).statusCode,400);assert.equal((await api.inject({url:'/api/v1/analytics/production?storeKey=s',headers})).statusCode,400);assert.equal((await api.inject({url:'/api/v1/analytics/prepare?kind=production&period=all&serial=~missing&channelId=archived',headers})).statusCode,200);assert.equal((await api.inject({url:'/api/v1/analytics/prepare?kind=system&serial=~missing',headers})).statusCode,400);
 }finally{await api.close();f.close();}
});


test('recovered numerator and denominator require actual retry starts and preserve captured dimensions',()=>{
 const f=contentFixture(),at='2026-10-19T12:00:00.000Z',service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-19T13:00:00Z'));
 try{
  for(const scope of ['production','upload'] as const)for(const [id,result,retry] of [['ok','succeeded',true],['bad','failed',true],['pending',null,true],['cancel','cancelled',true],['reserved','succeeded',false],['other','succeeded',true]] as const){
   const cycle=scope+'-'+id;appendAnalyticsEvent(f.contentDb,cycle+'-admit',scope+'.admitted',scope,cycle,id,{serial:id==='other'?'OTHER':'PHONE'},at);
   appendAnalyticsEvent(f.contentDb,cycle+'-retry',scope+(retry?'.retry_started':'.retry_reserved'),scope,cycle,id,{},at);
   if(result)appendAnalyticsEvent(f.contentDb,cycle+'-result',scope+'.'+result,scope,cycle,id,{},at);
  }
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),report=service.production({period:'custom',from:'2026-10-19',to:'2026-10-19',serial:'PHONE'});
  for(const scope of ['production','upload'] as const){
   const rows=(selector:string)=>service.cycles(report.id,scope,selector,0,50);
   assert.deepEqual(rows('recovered-success').items.map(r=>r.entityId),['ok']);
   assert.deepEqual(rows('recovered-terminal').items.map(r=>r.entityId).sort(),['bad','ok']);
   assert.deepEqual(rows('first-pass').items.map(r=>r.entityId),['reserved']);
   assert.equal(rows('recovered-success').total,report[scope]!.recoveredSuccess);
   assert.equal(rows('recovered-terminal').total,report[scope]!.recoveredSuccess+report[scope]!.recoveredFailed);
   assert.equal(rows('terminal').total,3);assert.equal(rows('eligible').total,4);
   assert.equal(service.cycles(report.id,scope,'eligible',1,1).nextOffset,2);
  }
  assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('duration contributors share the exact bounded sample population, earliest valid endpoints and captured target',()=>{
 const f=contentFixture(),at='2026-10-19T16:59:00.000Z',end='2026-10-19T17:01:00.000Z',asOf='2026-10-19T17:09:00.000Z';
 const emit=(cycle:string,scope:'production'|'upload',kind:string,time:string,data:Record<string,string>={})=>appendAnalyticsEvent(f.contentDb,cycle+':'+kind+':'+time,scope+'.'+kind,scope,cycle,cycle,data,time);
 try{
  f.contentDb.transaction(()=>{
   for(let i=0;i<5002;i++)for(const scope of ['production','upload'] as const){const id=scope+'-'+String(i).padStart(4,'0');emit(id,scope,'admitted',at,{serial:'PHONE',result:'execution-v1'});emit(id,scope,scope==='production'?'video_received':'execution_started',end);}
   emit('production-5001','production','video_received','2026-10-19T17:02:00.000Z');
   for(const id of ['missing','invalid','future','other']){emit(id,'production','admitted',at,{serial:id==='other'?'OTHER':'PHONE'});if(id!=='missing')emit(id,'production','video_received',id==='invalid'?'2026-10-19T16:58:00Z':id==='future'?'2026-10-19T17:20:00Z':end);}
  })();
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),service=new AnalyticsService(f.db,f.contentDb,()=>new Date(asOf)),report=service.production({period:'custom',from:'2026-10-19',to:'2026-10-19',serial:'PHONE'});
  for(const [scope,outcome,summary] of [['production','duration-video',report.durations!.video],['upload','duration-wait',report.uploadTiming!.wait]] as const){
   assert.equal(summary.samples,5000);assert.equal(summary.truncated,true);assert.equal(summary.crossDay,5000);assert.ok(Math.abs(summary.medianMinutes!-2)<0.00001);
   const ids=new Set<string>();for(let offset=0;offset<5000;offset+=1000){const rows=service.cycles(report.id,scope,outcome,offset,1000);assert.equal(rows.total,5000);assert.equal(rows.sampleLimit,5000);assert.equal(rows.truncated,true);for(const row of rows.items){ids.add(row.entityId);assert.ok(Math.abs(row.minutes!-2)<0.00001);assert.equal(row.crossDay,1);assert.equal(row.startedAt,at);assert.equal(row.completedAt,end);}}
   assert.equal(ids.size,5000);
   if(scope==='production'){assert.equal(ids.has('production-0000'),false);assert.equal(ids.has('production-0001'),false);assert.equal(ids.has('production-5001'),true);}
   else{assert.equal(ids.has('upload-0000'),true);assert.equal(ids.has('upload-5001'),false);}
   assert.equal(ids.has('missing'),false);assert.equal(ids.has('invalid'),false);assert.equal(ids.has('future'),false);assert.equal(ids.has('other'),false);
  }
  assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('applied stop and hold durations match exact opening identity and never clamp invalid chronology to zero',()=>{
 const f=contentFixture(),start='2026-10-21T00:00:00.000Z',close='2026-10-21T00:04:00.000Z',asOf='2026-10-21T00:10:00.000Z';
 const hold=(key:string,at:string)=>{appendAnalyticsEvent(f.contentDb,key,'upload.hold_applied','upload',null,'PHONE',{serial:'PHONE'},at);return createHash('sha256').update('upload.hold_applied:'+key).digest('hex');};
 try{
  const old=hold('old',start),later=hold('later','2026-10-21T00:02:00.000Z');appendAnalyticsEvent(f.contentDb,later,'upload.hold_cleared','upload',null,'PHONE',{},close);
  const future=hold('future',start);appendAnalyticsEvent(f.contentDb,future,'upload.hold_cleared','upload',null,'PHONE',{},'2026-10-21T00:11:00.000Z');
  const invalid=hold('invalid',start);appendAnalyticsEvent(f.contentDb,invalid,'upload.hold_cleared','upload',null,'PHONE',{},'2026-10-20T23:59:00.000Z');
  const wrong=hold('wrong-entity',start);appendAnalyticsEvent(f.contentDb,wrong,'upload.hold_cleared','upload',null,'OTHER',{},close);
  appendAnalyticsEvent(f.contentDb,'prod-stop','production.stop_applied','production',null,'prod-stop',{},start);appendAnalyticsEvent(f.contentDb,'prod-stop','production.stop_cleared','production',null,'prod-stop',{},close);
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),r=new AnalyticsService(f.db,f.contentDb,()=>new Date(asOf)).production({period:'today'}),rows=r.incidents;
  assert.equal(rows.find(i=>i.id===old)!.closedAt,null);assert.equal(rows.find(i=>i.id===old)!.minutes,10);assert.equal(rows.find(i=>i.id===later)!.closedAt,close);assert.ok(Math.abs(rows.find(i=>i.id===later)!.minutes!-2)<0.00001);assert.equal(rows.find(i=>i.id===future)!.closedAt,null);assert.equal(rows.find(i=>i.id===future)!.minutes,10);assert.equal(rows.find(i=>i.id===invalid)!.minutes,null);assert.match(rows.find(i=>i.id===invalid)!.reason,/เวลา/);assert.equal(rows.find(i=>i.id===wrong)!.minutes,null);assert.equal(rows.find(i=>i.entityId==='prod-stop')!.minutes,4);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('cross-day carry-in selects endpoint dates and carry-out selects admissions with exact captured cycle contributors',()=>{
 const f=contentFixture(),service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T03:00:00.000Z'));
 const emit=(cycle:string,kind:string,at:string)=>appendAnalyticsEvent(f.contentDb,cycle+kind+at,'production.'+kind,'production',cycle,cycle,{channelId:'original-channel',serial:'original-phone'},at);
 try{
  for(const [id,admitted,finished] of [['in','2026-10-19T16:59:00.000Z','2026-10-19T17:02:00.000Z'],['out','2026-10-20T16:59:00.000Z','2026-10-20T17:02:00.000Z'],['same','2026-10-20T01:00:00.000Z','2026-10-20T02:00:00.000Z']] as const){emit(id,'admitted',admitted);emit(id,'video_received',finished);emit(id,'succeeded',finished);emit(id,'video_received','2026-10-21T02:00:00.000Z');}
  emit('pending','admitted','2026-10-20T01:00:00.000Z');emit('future','admitted','2026-10-20T01:00:00.000Z');emit('future','succeeded','2026-10-22T01:00:00.000Z');
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),report=service.production({period:'custom',from:'2026-10-20',to:'2026-10-20'});
  assert.ok(report.crossDay);
  for(const kind of ['video','release'] as const)for(const direction of ['in','out'] as const){
   const group:{cycles:number;truncated:boolean}=report.crossDay.items.find(r=>r.kind===kind&&r.direction===direction)!;assert.equal(group.cycles,1);assert.equal(group.truncated,false);
   const detail=service.cycles(report.id,'production','carry-'+kind+'-'+direction,0,50);assert.equal(detail.total,1);assert.equal(detail.items[0]!.cycleId,direction);assert.equal(detail.items[0]!.crossDay,1);assert.equal(detail.items[0]!.serial,'original-phone');assert.ok(detail.items[0]!.startedAt);assert.ok(detail.items[0]!.completedAt);
  }
  const filtered=service.production({period:'custom',from:'2026-10-20',to:'2026-10-20',serial:'other-phone'});assert.ok(filtered.crossDay!.items.every(r=>r.cycles===0));
  assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('Prompt outcome comparison retains product/store/day composition, pending/cancelled and matching timing samples',()=>{
 const f=contentFixture(),at='2026-10-21T01:00:00.000Z',hashA='a'.repeat(64),hashB='b'.repeat(64),service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T04:00:00.000Z'));
 const emit=(id:string,kind:string,time:string)=>appendAnalyticsEvent(f.contentDb,id+kind+time,'production.'+kind,'production',id,id,{},time);
 try{
  for(const [id,hash,productId] of [['a',hashA,'1:1'],['b',hashA,'1:2'],['c',hashB,'2:1'],['d','missing','bad'],['e',hashA,'1:1']] as const)appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,{promptHash:hash,productId},at);
  emit('a','video_received','2026-10-21T01:10:00.000Z');emit('a','video_received','2026-10-21T01:50:00.000Z');emit('a','succeeded','2026-10-21T01:20:00.000Z');
  emit('b','retry_started','2026-10-21T01:05:00.000Z');emit('b','failed','2026-10-21T01:30:00.000Z');emit('c','retry_started','2026-10-21T01:05:00.000Z');emit('c','video_received','2026-10-21T01:15:00.000Z');emit('c','succeeded','2026-10-21T01:40:00.000Z');emit('d','cancelled','2026-10-21T01:05:00.000Z');emit('e','succeeded','2026-10-21T05:00:00.000Z');
  appendAnalyticsEvent(f.contentDb,'f','production.admitted','production','f','f',{promptHash:hashB,productId:'1:1'},'2026-10-20T16:59:00.000Z');emit('f','video_received','2026-10-20T16:58:00.000Z');emit('f','video_received','2026-10-20T17:04:00.000Z');emit('f','succeeded','2026-10-20T17:09:00.000Z');
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),a=service.production({period:'today'}).promptAnalysis!;
  assert.equal(a.cohortSize,5);assert.equal(a.knownPromptCycles,4);assert.equal(a.sourceTruncated,false);
  const prompt=a.groupings.find(g=>g.kind==='prompt')!.rows.find(r=>r.hash===hashA)!;assert.equal(prompt.admitted,3);assert.equal(prompt.succeeded,1);assert.equal(prompt.failed,1);assert.equal(prompt.pending,1);assert.equal(prompt.cancelled,0);assert.equal(prompt.successRate,50);assert.equal(prompt.firstPassSuccessRate,50);assert.equal(prompt.knownOutcomeCoverage,2/3*100);assert.equal(prompt.release.samples,1);assert.equal(prompt.release.medianMinutes,20);assert.equal(prompt.video.medianMinutes,10);
  const product=a.groupings.find(g=>g.kind==='product')!.rows.find(r=>r.productId==='1:1')!;assert.equal(product.admitted,2);assert.equal(product.shopId,'1');assert.equal(product.knownOutcomeCoverage,50);
  const store=a.groupings.find(g=>g.kind==='store')!.rows.find(r=>r.shopId==='1')!;assert.equal(store.admitted,3);assert.equal(a.groupings.find(g=>g.kind==='day')!.rows.find(r=>r.hash===hashB)!.day,'2026-10-21');
  const unknown=a.groupings.find(g=>g.kind==='prompt')!.rows.find(r=>r.hash===null)!;assert.equal(unknown.cancelled,1);assert.equal(unknown.successRate,null);assert.equal(unknown.knownOutcomeCoverage,null);assert.equal(a.details.find(r=>r.cycleId==='d')!.productId,null);assert.equal(a.details.find(r=>r.cycleId==='c')!.recovered,true);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
  assert.equal(new AnalyticsService(f.db,undefined).production({period:'today'}).promptAnalysis,null);
  const all=service.production({period:'all'}).promptAnalysis!;assert.equal(all.groupings.find(g=>g.kind==='product')!.rows.filter(r=>r.productId==='1:1').length,2);const previousDay=all.groupings.find(g=>g.kind==='day')!.rows.find(r=>r.day==='2026-10-20')!;assert.equal(previousDay.video.medianMinutes,5);assert.equal(previousDay.release.medianMinutes,10);assert.equal(previousDay.release.crossDay,1);
  f.contentDb.transaction(()=>{for(let i=0;i<5001;i++)appendAnalyticsEvent(f.contentDb,'bounded-prompt-'+i,'production.admitted','production','bounded-prompt-'+i,'bounded-prompt-'+i,{promptHash:hashA,productId:'3:'+i},at);})();emit('bounded-prompt-5000','video_received','2026-10-21T01:04:00.000Z');emit('bounded-prompt-5000','succeeded','2026-10-21T01:05:00.000Z');const bounded=service.production({period:'all'}).promptAnalysis!;assert.equal(bounded.cohortSize,5000);assert.equal(bounded.sourceTruncated,true);assert.equal(bounded.groupings.find(g=>g.kind==='prompt')!.rows[0]!.succeeded,1);assert.equal(bounded.groupings.find(g=>g.kind==='prompt')!.rows[0]!.video.samples,1);assert.ok(bounded.groupings.every(g=>g.rows.every(r=>r.successRate===null&&r.knownOutcomeCoverage===null&&r.video.medianMinutes===null)));assert.equal(bounded.details.length,100);assert.equal(bounded.detailsTruncated,true);
 }finally{f.close();}
});


test('pending production elapsed uses frozen admission identity and separates open stages from completed samples',()=>{
 const f=contentFixture(),asOf='2026-10-21T04:00:00.000Z',at='2026-10-21T01:00:00.000Z',service=new AnalyticsService(f.db,f.contentDb,()=>new Date(asOf));
 try{
  for(const id of ['wait','video','done','failed','cancelled'])appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,{productId:'001:002',channelId:'captured-channel',serial:'captured-phone'},at);
  for(const [id,kind,time] of [['video','video_received','2026-10-21T02:00:00.000Z'],['wait','video_received','2026-10-21T05:00:00.000Z'],['done','video_received','2026-10-21T01:10:00.000Z'],['done','succeeded','2026-10-21T01:20:00.000Z'],['failed','failed','2026-10-21T01:30:00.000Z'],['cancelled','cancelled','2026-10-21T01:40:00.000Z']] as const)appendAnalyticsEvent(f.contentDb,id+kind,'production.'+kind,'production',id,id,{},time);
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),report=service.production({period:'today'}),a=report.activeProduction!;assert.equal(a.total,2);assert.equal(a.awaitingVideo,1);assert.equal(a.awaitingRelease,1);assert.equal(a.details.length,2);assert.equal(a.details.find(r=>r.cycleId==='wait')!.stage,'awaiting-video');assert.equal(a.details.find(r=>r.cycleId==='video')!.stage,'awaiting-release');assert.ok(a.details.every(r=>Math.abs(r.minutes!-180)<.0001&&r.channelId==='captured-channel'));assert.equal(report.durations!.release.samples,1);assert.ok(Math.abs(report.durations!.release.medianMinutes!-20)<.0001);
  const detail=service.cycles(report.id,'production','active-video',0,50);assert.equal(detail.total,1);assert.equal(detail.items[0]!.cycleId,'wait');assert.equal(detail.items[0]!.completedAt,undefined);assert.equal(detail.sampleLimit,null);assert.equal(detail.items[0]!.measuredAsOf,asOf);assert.equal(service.cycles(report.id,'production','active-release',0,50).items[0]!.cycleId,'video');assert.equal(service.production({period:'today',channelId:'other'}).activeProduction!.total,0);assert.equal(new AnalyticsService(f.db,undefined).production({period:'today'}).activeProduction,null);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});
