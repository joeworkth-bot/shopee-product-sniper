import {setChannelControl,channelControl} from '../src/content/lifecycle.js';
import {join} from 'node:path';
import {existsSync} from 'node:fs';
import {openDatabase} from '../src/storage/database.js';
import {configSchema} from '../src/contracts.js';
import {runMaintenanceApi} from '../src/runtime/host.js';
import {createApiServer} from '../src/api/server.js';
import {openContentDatabase} from '../src/content/database.js';
import {setAnalyticsPause,appendAnalyticsEvent} from '../src/analytics/events.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {AnalyticsService} from '../src/analytics/service.js';

test('human admission pauses record effective intervals, repeats and rollback without claiming worker downtime',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store),service=new AnalyticsService(f.db,f.store.db);
  q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,productionEnabled:true,publishingEnabled:true},'human');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:05:00.000Z'));
  q.setPolicy(q.policy().revision,{...q.policy().value,productionEnabled:false},'human');
  q.setPolicy(q.policy().revision,q.policy().value,'human');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:15:00.000Z'));
  q.setPolicy(q.policy().revision,{...q.policy().value,productionEnabled:true},'human');
  const before=f.store.db.prepare('SELECT total_changes() n').get(),report=service.system({period:'today'}).safety;
  const group=report.groups.find(g=>g.scope==='production')!;
  assert.equal(group.minutes,10);assert.equal(group.operatorMinutes,10);assert.equal(group.intervals,1);
  assert.equal(report.details[0]!.basis,'admission');assert.equal(report.details[0]!.attribution,'operator');assert.equal(report.details[0]!.open,false);
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
  assert.throws(()=>f.store.db.transaction(()=>{q.setPolicy(q.policy().revision,{...q.policy().value,publishingEnabled:false},'human');throw Error('rollback');})(),/rollback/);
  assert.equal(q.policy().value.publishingEnabled,true);assert.equal(service.system({period:'today'}).safety.groups.some(g=>g.scope==='upload'),false);
 }finally{f.close();}
});


test('runtime shutdown records maintenance after close and recovery closes retained pause on next owner',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture(),token='pause-api-fixture-'.repeat(4);f.contentDb.close();
 const make=()=>createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,analyticsShutdownCause:()=> 'maintenance',commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 let api=make();try{
  await api.ready();t.mock.timers.setTime(Date.parse('2026-10-21T03:05:00.000Z'));await api.close();
  const db=openContentDatabase(f.root);try{const report=new AnalyticsService(f.db,db).system({period:'today'});assert.equal(report.safety.details.find(r=>r.scope==='runtime')?.open,undefined,'zero-length endpoint not fabricated as elapsed');}finally{db.close();}
  t.mock.timers.setTime(Date.parse('2026-10-21T03:15:00.000Z'));api=make();await api.ready();
  const response=await api.inject({url:'/api/v1/analytics/system?period=today',headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200,response.body);
  const group=response.json().safety.groups.find((g:{scope:string})=>g.scope==='runtime');assert.equal(group.minutes,10);assert.equal(group.maintenanceMinutes,10);assert.equal(group.openIntervals,0);assert.equal(group.basis,'runtime');
 }finally{await api.close();f.close();}
});

test('unknown policy caller stays unknown; automatic safety and admission bases are not added together',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store);q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,productionEnabled:true});
  q.setPolicy(q.policy().revision,{...q.policy().value,productionEnabled:false});
  appendAnalyticsEvent(f.store.db,'overlap','production.stop_applied','production',null,'overlap',{actor:'automatic'});
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));
  const report=new AnalyticsService(f.db,f.store.db).system({period:'today'}).safety;
  assert.equal(report.groups.length,2);assert.deepEqual(report.groups.map(g=>g.minutes),[10,10]);
  assert.equal(report.groups.find(g=>g.basis==='admission')!.unknownMinutes,10);assert.equal(report.groups.find(g=>g.basis==='safety')!.automaticMinutes,10);
  setAnalyticsPause(f.store.db,'runtime','runtime',true,'maintenance');setAnalyticsPause(f.store.db,'runtime','runtime',true,'maintenance');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:15:00.000Z'));setAnalyticsPause(f.store.db,'runtime','runtime',false,'unknown');setAnalyticsPause(f.store.db,'runtime','runtime',false,'unknown');
  const runtime=new AnalyticsService(f.db,f.store.db).system({period:'today'}).safety.groups.find(g=>g.scope==='runtime')!;assert.equal(runtime.intervals,1);assert.equal(runtime.minutes,5);
 }finally{f.close();}
});


test('authenticated controls capture human origin once and reporting GET never reconciles it',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture(),token='control-pause-fixture-'.repeat(4),q=new AndroidQueue(f.store);
 q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,productionEnabled:true,publishingEnabled:true});
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{
  const payload={stage:'upload',enabled:false,revision:0,actionId:'pause-fixture'};
  assert.equal((await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',payload})).statusCode,401);
  assert.equal((await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload})).statusCode,200);
  assert.equal((await api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload})).statusCode,200);
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));
  const before=f.store.db.prepare('SELECT total_changes() n').get();
  const response=await api.inject({url:'/api/v1/analytics/system?period=today',headers});assert.equal(response.statusCode,200,response.body);
  const group=response.json().safety.groups.find((g:{scope:string;basis:string})=>g.scope==='upload'&&g.basis==='admission');assert.equal(group.operatorMinutes,10);assert.equal(group.intervals,1);assert.equal(group.openIntervals,1);
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
 }finally{await api.close();f.close();}
});


test('per-device admission pauses retain original serial and do not pause another device',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store),a={serial:'PHONE-A',name:'A',systemPort:8201,paused:false},b={serial:'PHONE-B',name:'B',systemPort:8202,paused:false};q.putDevice(0,a);q.putDevice(0,b);
  q.putDevice(1,{...a,paused:true},'human');q.putDevice(2,{...a,paused:true},'human');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));q.putDevice(3,a,'human');
  const report=new AnalyticsService(f.db,f.store.db).system({period:'today'}).safety;
  assert.equal(report.groups.length,1);assert.equal(report.groups[0]!.serial,'PHONE-A');assert.equal(report.groups[0]!.operatorMinutes,10);assert.equal(report.groups[0]!.basis,'admission');assert.equal(report.groups[0]!.intervals,1);assert.equal(report.groups[0]!.openIntervals,0);
 }finally{f.close();}
});


test('failed shutdown evidence keeps the error and releases real maintenance Host ownership',{timeout:20000},async()=>{
 const f=contentFixture(),databasePath=join(f.root,'runtime.sqlite'),runtime=openDatabase(databasePath);runtime.close();
 f.contentDb.exec("CREATE TRIGGER fail_pause_evidence BEFORE INSERT ON analytics_events WHEN NEW.kind='pause.opened' BEGIN SELECT RAISE(ABORT,'fixture pause persistence failure'); END");f.contentDb.close();
 let stop=false;try{
  await assert.rejects(runMaintenanceApi({stateDir:f.root,databasePath,contentRoot:f.root,config:configSchema.parse({schemaVersion:1,scheduleHours:[0],stores:[{key:'test',name:'Test',url:'https://shopee.co.th/test_shop',shopId:'123',limit:10,traits:[]}]}),identity:{configHash:'fixture',candidateId:'fixture',sourceHash:'fixture',buildHash:'fixture',policyHash:'fixture',accountRef:'fixture',profileRef:'fixture',sessionEpoch:'fixture'},api:{token:'maintenance-error-'.repeat(4),port:0,allowedOrigins:[]},onIdle:async()=>{stop=true;}},()=>stop),/fixture pause persistence failure/);
  assert.equal(existsSync(join(f.root,'.runtime-host-owner.json')),false,'Host ownership released even when api.close rejects');
  const reopened=openContentDatabase(f.root);reopened.close();
 }finally{f.close();}
});


test('channel lifecycle and binding pauses retain original target with independent overlapping intervals',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store),c=f.store.channels()[0]!;
  q.putDevice(0,{serial:'ORIGINAL',name:'Original',systemPort:8201,paused:false});
  f.store.putChannel({...c,revision:c.revision+1,deviceId:'ORIGINAL',publishingAccountId:'old-account'});
  q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'ORIGINAL',accountId:'old-account',enabled:true,paused:false,order:1});
  setChannelControl(f.store,c.id,0,'PAUSED','human');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:02:00.000Z'));
  q.putBinding(1,{...q.bindings()[0]!.value,paused:true},'human');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));
  q.putDevice(0,{serial:'NEW',name:'New',systemPort:8202,paused:false});
  f.store.putChannel({...f.store.channel(c.id)!,revision:c.revision+2,deviceId:'NEW',publishingAccountId:'new-account'});
  q.putBinding(2,{...q.bindings()[0]!.value,channelRevision:c.revision+2,serial:'NEW',accountId:'new-account',paused:false},'human');
  setChannelControl(f.store,c.id,channelControl(f.store,c.id).revision,'ACTIVE','human');
  const before=f.store.db.prepare('SELECT total_changes() n').get(),report=new AnalyticsService(f.db,f.store.db).system({period:'today'}).safety;
  assert.equal(report.groups.length,1);const group=report.groups[0]!;assert.equal(group.scope,'channel');assert.equal(group.channelId,c.id);assert.equal(group.accountId,'old-account');assert.equal(group.serial,'ORIGINAL');assert.equal(group.operatorMinutes,10);assert.equal(group.intervals,2);assert.equal(group.openIntervals,0);
  assert.deepEqual(report.details.map(d=>d.minutes).sort((a,b)=>a-b),[8,10]);assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('channel pause rollback and repeated state writes do not invent extra intervals or human origin',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store),c=f.store.channels()[0]!;q.putDevice(0,{serial:'PHONE',name:'Phone',systemPort:8201,paused:false});f.store.putChannel({...c,revision:c.revision+1,deviceId:'PHONE',publishingAccountId:'account'});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'PHONE',accountId:'account',enabled:true,paused:false,order:1});
  assert.throws(()=>f.store.db.transaction(()=>{setChannelControl(f.store,c.id,0,'PAUSED','human');throw Error('rollback');})(),/rollback/);assert.equal(channelControl(f.store,c.id).state,'ACTIVE');
  setChannelControl(f.store,c.id,0,'PAUSED');setChannelControl(f.store,c.id,1,'PAUSED');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));setChannelControl(f.store,c.id,2,'ARCHIVED','human');
  const report=new AnalyticsService(f.db,f.store.db).system({period:'today'}).safety;assert.equal(report.groups.length,1);assert.equal(report.groups[0]!.unknownMinutes,10);assert.equal(report.groups[0]!.operatorMinutes,0);assert.equal(report.groups[0]!.intervals,1);assert.equal(report.groups[0]!.openIntervals,0);
 }finally{f.close();}
});


test('archiving an ACTIVE channel closes its binding pause at archive time with original target',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const q=new AndroidQueue(f.store),c=f.store.channels()[0]!;q.putDevice(0,{serial:'PHONE',name:'Phone',systemPort:8201,paused:false});f.store.putChannel({...c,revision:c.revision+1,deviceId:'PHONE',publishingAccountId:'account'});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'PHONE',accountId:'account',enabled:true,paused:false,order:1});
  q.putBinding(1,{...q.bindings()[0]!.value,paused:true},'human');
  t.mock.timers.setTime(Date.parse('2026-10-21T03:10:00.000Z'));setChannelControl(f.store,c.id,0,'ARCHIVED','human');
  t.mock.timers.setTime(Date.parse('2026-10-21T04:00:00.000Z'));
  const group=new AnalyticsService(f.db,f.store.db).system({period:'today'}).safety.groups[0]!;assert.equal(group.minutes,10);assert.equal(group.openIntervals,0);assert.equal(group.accountId,'account');assert.equal(group.serial,'PHONE');assert.equal(q.bindings()[0]!.value.paused,true,'archival does not alter historical/current binding flags');
 }finally{f.close();}
});
