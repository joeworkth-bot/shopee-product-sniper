import {AnalyticsService} from '../src/analytics/service.js';
import Database from 'better-sqlite3';
import {ContentStore,openContentDatabase} from '../src/content/database.js';
import {initializeAnalyticsEvents} from '../src/analytics/events.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {channelControl,setChannelControl} from '../src/content/lifecycle.js';
import {readCapacityChanges} from '../src/analytics/capacity-history.js';

test('policy changes retain effective revisions without backdating existing configuration',()=>{
 const f=contentFixture();try {
  const before=new Date().toISOString(),q=new AndroidQueue(f.store),initial=readCapacityChanges(f.store.db,new Date().toISOString());
  assert.equal(initial.available,true);assert.equal(initial.items.length,1);
  assert.ok(initial.items[0]!.effectiveAt>=before);
  assert.equal(initial.items[0]!.snapshot.policy.dailyLimit,20);
  const policy=q.policy();q.setPolicy(policy.revision,{...policy.value,dailyLimit:25});
  const after=readCapacityChanges(f.store.db,new Date().toISOString());
  assert.equal(after.items.at(-1)!.snapshot.policy.dailyLimit,25);
  assert.equal(after.items.at(-1)!.snapshot.policy.revision,policy.revision+1);
  assert.equal(after.items[0]!.snapshot.policy.dailyLimit,20);
 }finally{f.close();}
});


test('captured target history survives remapping and archiving with bounded as-of reads',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try {
  const q=new AndroidQueue(f.store),channel=f.store.channels()[0]!;
  t.mock.timers.setTime(Date.parse('2026-10-21T04:00:00.000Z'));
  q.putDevice(0,{serial:'OLD',name:'PRIVATE DEVICE LABEL',systemPort:8201,paused:false});
  f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'OLD',publishingAccountId:'old-account',name:'PRIVATE CHANNEL LABEL'});
  q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial:'OLD',accountId:'old-account',enabled:true,paused:false,order:1});
  const oldAsOf=new Date().toISOString(),old=readCapacityChanges(f.store.db,oldAsOf);
  assert.deepEqual(old.items.at(-1)!.snapshot.bindings[0],{channelId:channel.id,revision:1,channelRevision:channel.revision+1,serial:'OLD',accountId:'old-account',enabled:true,paused:false,order:1});
  assert.ok(!JSON.stringify(old).includes('PRIVATE'));
  t.mock.timers.setTime(Date.parse('2026-10-21T05:00:00.000Z'));
  q.putDevice(0,{serial:'NEW',name:'New',systemPort:8202,paused:false});
  f.store.putChannel({...f.store.channel(channel.id)!,revision:channel.revision+2,deviceId:'NEW',publishingAccountId:'new-account'});
  q.putBinding(1,{channelId:channel.id,channelRevision:channel.revision+2,serial:'NEW',accountId:'new-account',enabled:true,paused:false,order:1});
  setChannelControl(f.store,channel.id,0,'ARCHIVED');
  const changes=f.store.db.prepare('SELECT total_changes() n').get(),schema=f.store.db.pragma('schema_version');
  assert.deepEqual(readCapacityChanges(f.store.db,oldAsOf),old,'new target never rewrites original target or asOf population');
  const current=readCapacityChanges(f.store.db,new Date().toISOString());
  assert.equal(current.items.at(-1)!.snapshot.bindings[0]!.serial,'NEW');
  assert.equal(current.items.at(-1)!.snapshot.channels.find(c=>c.id===channel.id)!.state,'ARCHIVED');
  const paged=[];let offset=0;
  while(true){const page=readCapacityChanges(f.store.db,new Date().toISOString(),offset,2);paged.push(...page.items);if(page.nextOffset===null)break;offset=page.nextOffset;}
  assert.deepEqual(paged,current.items);assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),changes);assert.deepEqual(f.store.db.pragma('schema_version'),schema);
  assert.throws(()=>readCapacityChanges(f.store.db,new Date().toISOString(),0,1001));
 }finally{f.close();}
});

test('configuration rollback, restart and A to B to A preserve append-only history',()=>{
 const f=contentFixture();try {
  const q=new AndroidQueue(f.store),policy=q.policy();
  q.setPolicy(policy.revision,{...policy.value,dailyLimit:25});
  q.setPolicy(q.policy().revision,{...q.policy().value,dailyLimit:20});
  const at=()=>new Date().toISOString(),before=readCapacityChanges(f.store.db,at());
  assert.deepEqual(before.items.filter(row=>row.reason==='policy').map(row=>row.snapshot.policy.dailyLimit),[25,20]);
  assert.throws(()=>f.store.db.transaction(()=>{q.putDevice(0,{serial:'ROLLED-BACK',name:'Rollback',systemPort:8201,paused:false});throw Error('outer rollback');})(),/outer rollback/);
  assert.equal(q.devices().length,0);assert.deepEqual(readCapacityChanges(f.store.db,at()),before);
  new AndroidQueue(f.store);new AndroidQueue(f.store,undefined,undefined,true);
  assert.deepEqual(readCapacityChanges(f.store.db,at()),before,'unchanged startup does not append snapshots');
  assert.throws(()=>f.store.db.prepare("UPDATE analytics_capacity_history SET effective_at='2000-01-01T00:00:00.000Z'").run(),/immutable/);
  assert.throws(()=>f.store.db.prepare('DELETE FROM analytics_capacity_history').run(),/immutable/);
  assert.deepEqual(readCapacityChanges(f.store.db,at()),before);
 }finally{f.close();}
});

test('clock reversal stays explicit and missing history is unavailable without reader writes',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T04:00:00.000Z')});
 const f=contentFixture();try {
  const changes=f.store.db.prepare('SELECT total_changes() n').get();
  assert.equal(readCapacityChanges(f.store.db,new Date().toISOString()).available,false);
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),changes);
  const q=new AndroidQueue(f.store);
  t.mock.timers.setTime(Date.parse('2026-10-21T03:00:00.000Z'));
  q.setWorkDelay(q.policy().revision,300,400);
  t.mock.timers.setTime(Date.parse('2026-10-21T05:00:00.000Z'));
  const history=readCapacityChanges(f.store.db,new Date().toISOString());
  assert.equal(history.items.at(-1)!.clockRegressed,true);
  assert.equal(history.items.at(-1)!.effectiveAt,'2026-10-21T03:00:00.000Z');
  assert.equal(history.firstRecordedAt,'2026-10-21T04:00:00.000Z');
  assert.equal(readCapacityChanges(undefined,new Date().toISOString()).total,null);
 }finally{f.close();}
});


test('an existing database starts its baseline now and never assigns old revisions an invented effective date',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-21T01:00:00.000Z')});
 const db=new Database(':memory:');try {
  // Pre-history schema fixture, with real existing queue policy and no analytics history table.
  db.exec('CREATE TABLE channels(id TEXT PRIMARY KEY,revision INTEGER,json TEXT); CREATE TABLE publication_receipts(id TEXT PRIMARY KEY,package_id TEXT,kind TEXT,json TEXT)');
  const store=new ContentStore(db),q=new AndroidQueue(store);
  q.setPolicy(q.policy().revision,{...q.policy().value,dailyLimit:30});
  assert.equal(readCapacityChanges(db,new Date().toISOString()).available,false);
  t.mock.timers.setTime(Date.parse('2026-10-21T02:00:00.000Z'));
  initializeAnalyticsEvents(db);new AndroidQueue(store);
  const history=readCapacityChanges(db,new Date().toISOString());
  assert.equal(history.total,1);assert.equal(history.items[0]!.reason,'baseline');
  assert.equal(history.items[0]!.snapshot.policy.dailyLimit,30);
  assert.equal(history.firstRecordedAt,'2026-10-21T02:00:00.000Z');
  assert.equal(history.items[0]!.effectiveAt,'2026-10-21T02:00:00.000Z');
  assert.equal(readCapacityChanges(db,'2026-10-21T01:59:59.999Z').available,false);
 }finally{db.close();}
});

test('reopening the source owner retains the same baseline without fabricating a new configuration',()=>{
 const f=contentFixture();try {
  new AndroidQueue(f.store);
  const before=readCapacityChanges(f.store.db,new Date().toISOString());
  const reopened=openContentDatabase(f.root);try {
   new AndroidQueue(new ContentStore(reopened));
   assert.deepEqual(readCapacityChanges(reopened,new Date().toISOString()),before);
  }finally{reopened.close();}
  assert.deepEqual(readCapacityChanges(f.store.db,new Date().toISOString()),before);
 }finally{f.close();}
});


test('historical channel-day cap uses day-end revision once and same-window retained output',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-18T16:00:00.000Z')});
 const f=contentFixture();try {
  const q=new AndroidQueue(f.store),channel=f.store.channels()[0]!;
  q.putDevice(0,{serial:'PHONE',name:'Phone',systemPort:8201,paused:false});
  f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'PHONE',publishingAccountId:'account'});
  q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial:'PHONE',accountId:'account',enabled:true,paused:false,order:1});
  q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
  t.mock.timers.setTime(Date.parse('2026-10-19T05:00:00.000Z'));
  q.setPolicy(q.policy().revision,{...q.policy().value,dailyLimit:30});
  t.mock.timers.setTime(Date.parse('2026-10-20T03:00:00.000Z'));
  q.setPolicy(q.policy().revision,{...q.policy().value,dailyLimit:40});
  for(const [id,sentAt] of [['1','2026-10-19T07:00:00.000Z'],['2','2026-10-19T17:00:00.000Z'],['3','2026-10-20T04:00:00.000Z']])f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(id,id,'submitted',JSON.stringify({packageId:id,sentAt,serial:'PHONE',channelId:channel.id,accountId:'account'}));
  t.mock.timers.setTime(Date.parse('2026-10-20T10:00:00.000Z'));
  const before=f.store.db.prepare('SELECT total_changes() n').get(),service=new AnalyticsService(f.db,f.store.db),report=service.uploads({period:'custom',from:'2026-10-19',to:'2026-10-20'}).historicalCapacity;
  assert.equal(report.available,true);assert.equal(report.totalCap,70);assert.equal(report.submitted,3);
  assert.equal(report.ratioPercent,3/70*100);assert.equal(report.coverage,'partial');
  assert.deepEqual(report.days.map(d=>[d.day,d.cap,d.submitted]),[['2026-10-19',30,1],['2026-10-20',40,2]]);
  assert.equal(report.days[0]!.changes,1);assert.equal(report.days[1]!.changes,1);
  assert.equal(report.items.length,2);assert.equal(report.items[0]!.accountId,'account');
  assert.equal(report.items[0]!.policyRevision,q.policy().revision-1);
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('missing whole-day history, zero ceiling and changed receipt targets keep ratios unavailable',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-19T05:00:00.000Z')});
 const f=contentFixture();try {
  const q=new AndroidQueue(f.store),channel=f.store.channels()[0]!;
  q.putDevice(0,{serial:'OLD',name:'Old',systemPort:8201,paused:false});
  f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'OLD',publishingAccountId:'old-account'});
  q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial:'OLD',accountId:'old-account',enabled:true,paused:false,order:1});
  q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
  const service=new AnalyticsService(f.db,f.store.db);
  let h=service.uploads({period:'today'}).historicalCapacity;
  assert.equal(h.unknownDays,1);assert.equal(h.totalCap,null);assert.equal(h.ratioPercent,null);
  t.mock.timers.setTime(Date.parse('2026-10-20T05:00:00.000Z'));
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('old','old','submitted',JSON.stringify({packageId:'old',sentAt:new Date().toISOString(),serial:'OLD',channelId:channel.id,accountId:'old-account'}));
  q.putDevice(0,{serial:'NEW',name:'New',systemPort:8202,paused:false});
  f.store.putChannel({...f.store.channel(channel.id)!,revision:channel.revision+2,deviceId:'NEW',publishingAccountId:'new-account'});
  q.putBinding(1,{channelId:channel.id,channelRevision:channel.revision+2,serial:'NEW',accountId:'new-account',enabled:true,paused:false,order:1});
  h=service.uploads({period:'today'}).historicalCapacity;
  assert.equal(h.totalCap,20);assert.equal(h.submitted,1);assert.equal(h.days[0]!.unmatchedSubmitted,1);assert.equal(h.ratioPercent,null);
  assert.equal(h.items[0]!.serial,'NEW');assert.match(h.reason,/ตัวตนยอดส่งไม่ตรง/);
  const old=service.uploads({period:'today',serial:'OLD'}).historicalCapacity;
  assert.equal(old.totalCap,0);assert.equal(old.submitted,1);assert.equal(old.ratioPercent,null);
  const filtered=service.uploads({period:'today',serial:'NEW',accountId:'new-account'}).historicalCapacity;
  assert.equal(filtered.totalCap,20);assert.equal(filtered.submitted,0);assert.equal(filtered.ratioPercent,0);
  setChannelControl(f.store,channel.id,channelControl(f.store,channel.id).revision,'ARCHIVED');
  h=service.uploads({period:'today',serial:'NEW'}).historicalCapacity;
  assert.equal(h.totalCap,0);assert.equal(h.ratioPercent,null);assert.equal(h.items.length,0);
  const range=service.uploads({period:'custom',from:'2026-10-18',to:'2026-10-20'}).historicalCapacity;
  assert.equal(range.totalCap,null);assert.equal(range.unknownDays,2);assert.equal(range.ratioPercent,null);
  const all=service.uploads({period:'all'}).historicalCapacity;
  assert.equal(all.totalDays,2);assert.equal(all.totalCap,null);
 }finally{f.close();}
});

test('midnight revision belongs to new Bangkok day and current cutoff includes changes at asOf',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-18T16:00:00.000Z')});
 const f=contentFixture();try {
  const q=new AndroidQueue(f.store),channel=f.store.channels()[0]!;
  q.putDevice(0,{serial:'PHONE',name:'Phone',systemPort:8201,paused:false});
  f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'PHONE',publishingAccountId:'account'});
  q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial:'PHONE',accountId:'account',enabled:true,paused:false,order:1});
  q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
  t.mock.timers.setTime(Date.parse('2026-10-19T17:00:00.000Z'));q.setPolicy(q.policy().revision,{...q.policy().value,dailyLimit:30});
  const service=new AnalyticsService(f.db,f.store.db),h=service.uploads({period:'custom',from:'2026-10-19',to:'2026-10-20'}).historicalCapacity;
  assert.deepEqual(h.days.map(d=>[d.day,d.cap,d.changes]),[['2026-10-19',20,0],['2026-10-20',30,1]]);
  assert.equal(h.totalCap,50);assert.equal(h.ratioPercent,0);
  assert.equal(h.days[1]!.cutoff,'2026-10-19T17:00:00.000Z');
  assert.equal(service.uploads({period:'today',serial:null}).historicalCapacity.totalCap,0);
  t.mock.timers.setTime(Date.parse('2026-10-19T16:30:00.000Z'));q.setPolicy(q.policy().revision,{...q.policy().value,dailyLimit:40});
  t.mock.timers.setTime(Date.parse('2026-10-20T04:00:00.000Z'));
  const bad=service.uploads({period:'today'}).historicalCapacity;assert.equal(bad.available,false);assert.equal(bad.totalCap,null);assert.equal(bad.ratioPercent,null);assert.match(bad.reason,/นาฬิกาย้อนกลับ/);
 }finally{f.close();}
});


test('range limits suppress incomplete totals and ratios above 100 percent are not clamped',t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-01-01T00:00:00.000Z')});
 const f=contentFixture();try {
  const q=new AndroidQueue(f.store),c=f.store.channels()[0]!;
  q.putDevice(0,{serial:'PHONE',name:'Phone',systemPort:8201,paused:false});f.store.putChannel({...c,revision:c.revision+1,deviceId:'PHONE',publishingAccountId:'account'});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'PHONE',accountId:'account',enabled:true,paused:false,order:1});q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true,dailyLimit:1});
  t.mock.timers.setTime(Date.parse('2027-02-01T03:00:00.000Z'));
  for(const id of ['1','2'])f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(id,id,'submitted',JSON.stringify({packageId:id,sentAt:new Date().toISOString(),serial:'PHONE',channelId:c.id,accountId:'account'}));
  const service=new AnalyticsService(f.db,f.store.db),today=service.uploads({period:'today'}).historicalCapacity;
  assert.equal(today.totalCap,1);assert.equal(today.ratioPercent,200);
  const all=service.uploads({period:'all'}).historicalCapacity;
  assert.equal(all.truncated,true);assert.equal(all.days.length,366);assert.equal(all.totalDays,397);assert.equal(all.totalCap,null);assert.equal(all.ratioPercent,null);assert.equal(all.unknownDays,null);
  const row=f.store.db.prepare('SELECT * FROM analytics_capacity_history LIMIT 1').get() as {effective_at:string;recorded_at:string;reason:string;clock_regressed:number;json:string};
  f.store.db.transaction(()=>{for(let i=0;i<10001;i++)f.store.db.prepare('INSERT INTO analytics_capacity_history(effective_at,recorded_at,reason,clock_regressed,json) VALUES(?,?,?,?,?)').run(row.effective_at,row.recorded_at,row.reason,row.clock_regressed,row.json);})();
  const bounded=service.uploads({period:'today'}).historicalCapacity;
  assert.equal(bounded.available,false);assert.equal(bounded.truncated,true);assert.equal(bounded.totalCap,null);assert.equal(bounded.ratioPercent,null);assert.match(bounded.reason,/10,000รุ่น/);
 }finally{f.close();}
});
