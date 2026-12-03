import {AnalyticsService} from '../src/analytics/service.js';
import {appendAnalyticsEvent} from '../src/analytics/events.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiServer } from '../src/api/server.js';
import { contentFixture } from './content-fixtures.js';
import { AndroidQueue } from '../src/android/queue.js';
import {setChannelControl} from '../src/content/lifecycle.js';

test('uploads separates selected output from current configured quota and crossday reservations without writes',async()=>{
  const f=contentFixture(),q=new AndroidQueue(f.store),token='analytics-upload-'.repeat(4),now=new Date(),at=now.toISOString(),day=new Date(now.getTime()+7*3600000).toISOString().slice(0,10),yesterday=new Date(now.getTime()-86400000).toISOString();
  q.putDevice(0,{serial:'PHONE1',name:'เครื่องทดสอบ',systemPort:8201,paused:true});
  const channel=f.store.channels()[0]!;
  f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'PHONE1',publishingAccountId:'account'});
  q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial:'PHONE1',accountId:'account',enabled:true,paused:false,order:1});
  const receipt=(id:string,packageId:string,kind:string,time:string,serial='PHONE1')=>f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(id,packageId,kind,JSON.stringify({packageId,channelId:channel.id,accountId:'account',serial,shopId:'1',itemId:id,...(kind==='submitted'?{sentAt:time}:{verifiedAt:time})}));
  receipt('sent','sent','submitted',at);receipt('verified-sent','sent','published',at);
  receipt('old','old','submitted',yesterday,'OLDPHONE');receipt('verified-old','old','published',at);
  receipt('legacy','legacy','published',at);
  for(const [i,state] of ['UNCERTAIN','IN_PROGRESS','READY','BLOCKED'].entries()){
    const item=q.enqueue({packageId:'q'+i,sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision+1,serial:'PHONE1',accountId:'account',dailySetId:'fixture',localDate:day,shopId:'1',itemId:String(i),videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:i},at);
    f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(state,JSON.stringify({...item,state,updatedAt:i<2?yesterday:at}),item.packageId);
  }
  const yesterdayDay=new Date(now.getTime()+7*3600000-86400000).toISOString().slice(0,10),staleReady=q.enqueue({packageId:'q-stale-ready',sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision+1,serial:'PHONE1',accountId:'account',dailySetId:'fixture-old',localDate:yesterdayDay,shopId:'1',itemId:'99',videoSha256:'b'.repeat(64),freshnessAt:yesterday,readyAt:yesterday,rank:99},yesterday);
  f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run('READY',JSON.stringify({...staleReady,state:'READY',admission:{localDate:yesterdayDay,observationId:1,verifiedAt:yesterday},updatedAt:yesterday}),staleReady.packageId);
  const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  const get=(url:string)=>api.inject({url,headers:{authorization:'Bearer '+token}});
  const before=f.store.db.prepare('SELECT total_changes() n').get();
  try{
    const response=await get('/api/v1/analytics/uploads?period=today');
    assert.equal(response.statusCode,200,response.body);
    const report=response.json();
    assert.equal(report.output.metrics.submitted.value,1);
    assert.equal(report.capacity.asOf.slice(0,10),at.slice(0,10));
    const current=report.capacity.items.find((item:{accountId:string})=>item.accountId==='account');
    assert.equal(current.cap,20);
    assert.equal(current.quotaUsed,4,'one submitted + one legacy-only published + two unresolved reservations');
    assert.equal(current.reserved,2);assert.equal(current.remaining,16);
    assert.equal(current.ready,1);assert.equal(current.uncertain,1);assert.equal(current.inProgress,1);assert.equal(current.blocked,1);
    const history=(await get('/api/v1/analytics/uploads?period=all&serial=OLDPHONE&channelId='+channel.id+'&accountId=account')).json();
    assert.equal(history.output.metrics.submitted.value,1);
    assert.deepEqual(history.output.descriptor.filters,{serial:'OLDPHONE',channelId:channel.id,accountId:'account'});
    assert.equal(history.capacity.items.length,0,'old device binding never reassigned to current phone');
    const detail=await get('/api/v1/analytics/submissions?report='+history.output.id);
    assert.equal(detail.json().total,1);assert.equal(detail.json().items[0].packageId,'old');
    assert.equal(detail.json().items[0].serial,'OLDPHONE');
    assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before);
    assert.equal((await get('/api/v1/analytics/uploads?period=all&serial='+'x'.repeat(101))).statusCode,400);
    receipt('unattributed','unattributed','submitted',at);
    f.store.db.prepare("UPDATE publication_receipts SET json=json_remove(json,'$.serial','$.channelId','$.accountId') WHERE id='unattributed'").run();
    const unattributed=(await get('/api/v1/analytics/uploads?period=all&serial=~missing&channelId=~missing&accountId=~missing')).json();
    assert.equal(unattributed.output.metrics.submitted.value,1);
    assert.equal(unattributed.capacity.items.length,0);
    const missingDetail=(await get('/api/v1/analytics/submissions?report='+unattributed.output.id)).json();
    assert.equal(missingDetail.items[0].packageId,'unattributed');
    assert.equal(missingDetail.items[0].serial,null);
    setChannelControl(f.store,channel.id,0,'PAUSED');
    const paused=(await get('/api/v1/analytics/uploads?period=today')).json();
    assert.equal(paused.capacity.items[0].channelState,'PAUSED');
    assert.equal(paused.capacity.items[0].remaining,16,'remaining is theoretical quota, not operational readiness');
    setChannelControl(f.store,channel.id,1,'ARCHIVED');
    const archived=(await get('/api/v1/analytics/uploads?period=today')).json();
    assert.equal(archived.capacity.items.length,0);
    assert.equal(archived.output.metrics.submitted.value,2,'archiving never erases event history');
    f.store.db.exec('ALTER TABLE android_policy RENAME TO policy_temporarily_unavailable');
    const partial=(await get('/api/v1/analytics/uploads?period=today')).json();
    assert.equal(partial.capacity.available,false);
    assert.equal(partial.output.metrics.submitted.value,2);
  }finally{await api.close();f.close();}
});


test('current target is products per day, derived channel pairs are conditional and unused quota reasons never mutate state',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),token='analytics-target-'.repeat(4);
 f.repos.settings.set({key:'api:daily-target',value:{count:12}});
 const channels=f.store.channels();q.putDevice(0,{serial:'PHONE1',name:'Fixture',systemPort:8201,paused:false});
 for(const [i,c] of channels.entries()){f.store.putChannel({...c,revision:c.revision+1,deviceId:'PHONE1',publishingAccountId:'account-'+i});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'PHONE1',accountId:'account-'+i,enabled:true,paused:false,order:i+1});}
 q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
 setChannelControl(f.store,channels[2]!.id,1,'PAUSED');
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),get=(query='period=all')=>api.inject({url:'/api/v1/analytics/uploads?'+query,headers:{authorization:'Bearer '+token}});
 try{
  await api.ready();
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),collectorBefore=f.db.prepare('SELECT total_changes() n').get(),response=await get();assert.equal(response.statusCode,200,response.body);const r=response.json();
  assert.equal(r.target.productTarget,12);assert.equal(r.target.unit,'products/day');assert.equal(r.target.qualifiedChannels,2);assert.equal(r.target.potentialClipPairs,24);assert.equal(r.target.configuredUploadCap,36);
  assert.equal(r.capacity.noReady.count,2);assert.equal(r.capacity.noReady.excludedChannels,1);assert.deepEqual(r.capacity.noReady.groups.map(({reason,count}:{reason:string;count:number})=>({reason,count})),[{reason:'no-queued-clips',count:2}]);assert.equal(r.capacity.noReady.items.length,2);
  assert.equal((await get('period=yesterday&channelId='+channels[0]!.id)).json().target.potentialClipPairs,12,'current target remains current even when history period changes');
  assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),collectorBefore);
  f.repos.settings.set({key:'workspace:target',value:{revision:7,state:'applying',count:12}});const applying=(await get()).json();assert.equal(applying.target.productTarget,12);assert.equal(applying.target.potentialClipPairs,null);assert.equal(applying.target.state,'applying');assert.equal(applying.capacity.available,true);
  f.repos.settings.set({key:'api:daily-target',value:{count:'bad'}});const invalid=(await get()).json();assert.equal(invalid.target.available,false);assert.equal(invalid.target.productTarget,null);assert.equal(invalid.capacity.available,true);
  f.db.exec("DELETE FROM settings WHERE setting_key IN ('api:daily-target','workspace:target')");const defaults=(await get()).json();assert.equal(defaults.target.productTarget,20);assert.equal(defaults.target.source,'default');assert.equal(defaults.target.potentialClipPairs,40);
  f.repos.settings.set({key:'workspace:target',value:{revision:8,state:'invalid'}});assert.equal((await get()).json().target.available,false);
 }finally{await api.close();f.close();}
});



test('unused-cap diagnostics separate unresolved, active and blocked stock and exclude paused/mismatched/full/ready channels',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),token='analytics-stock-'.repeat(4),at=new Date().toISOString(),day=new Date(Date.now()+7*3600000).toISOString().slice(0,10),channels=f.store.channels();
 q.putDevice(0,{serial:'PHONE1',name:'Fixture',systemPort:8201,paused:false});
 for(const [i,c] of channels.entries()){f.store.putChannel({...c,revision:c.revision+1,deviceId:'PHONE1',publishingAccountId:'account-'+i});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'PHONE1',accountId:'account-'+i,enabled:true,paused:false,order:i+1});}
 q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
 let sequence=0;const add=(index:number,id:string,state:string,revisionOffset=0)=>{const c=f.store.channel(channels[index]!.id)!,item=q.enqueue({packageId:id,sourceHash:'a'.repeat(64),channelId:c.id,channelRevision:c.revision,serial:'PHONE1',accountId:'account-'+index,dailySetId:'fixture',localDate:day,shopId:'1',itemId:String(++sequence),videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:1},at);f.contentDb.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(state,JSON.stringify({...item,state,channelRevision:item.channelRevision+revisionOffset}),id);};
 add(0,'uncertain','UNCERTAIN');add(0,'blocked-0','BLOCKED');add(0,'old-ready','READY',1);add(1,'in-progress','IN_PROGRESS');add(2,'blocked-2','BLOCKED');
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),get=async()=>{const r=await api.inject({url:'/api/v1/analytics/uploads',headers:{authorization:'Bearer '+token}});assert.equal(r.statusCode,200,r.body);return r.json();};
 try{
  await api.ready();const before=f.contentDb.prepare('SELECT total_changes() n').get(),r=await get();assert.equal(r.capacity.noReady.count,3);assert.deepEqual(r.capacity.noReady.groups.map((g:{reason:string;count:number})=>[g.reason,g.count]),[['awaiting-result',1],['blocked',1],['in-progress',1]]);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
  add(2,'ready-2','READY');assert.equal((await get()).capacity.noReady.count,2);
  const c0=f.store.channel(channels[0]!.id)!;f.store.putChannel({...c0,revision:c0.revision+1,publishingAccountId:'changed-account'});const mismatch=await get();assert.equal(mismatch.capacity.noReady.count,1);assert.equal(mismatch.capacity.noReady.excludedChannels,1);assert.equal(mismatch.capacity.items.find((i:{channelId:string})=>i.channelId===c0.id).bindingCurrent,false);
  f.contentDb.transaction(()=>{for(let i=0;i<20;i++)f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('quota-'+i,'quota-'+i,'submitted',JSON.stringify({packageId:'quota-'+i,sentAt:at,serial:'PHONE1',accountId:'account-1'}));})();const full=await get();assert.equal(full.capacity.items.find((i:{accountId:string})=>i.accountId==='account-1').remaining,0);assert.equal(full.capacity.noReady.count,0);
  q.setPolicy(q.policy().revision,{...q.policy().value,publishingEnabled:false});const paused=await get();assert.equal(paused.capacity.noReady.count,0);assert.equal(paused.capacity.noReady.excludedChannels,3);assert.equal(paused.target.qualifiedChannels,2,'production potential is independent of upload ON/OFF');
 }finally{await api.close();f.close();}
});


test('current target and unused-cap aggregates include every filtered binding beyond the 100-row display limit',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),template=f.store.channels()[0]!,token='analytics-cap-limit-'.repeat(3);
 for(let n=0;n<2;n++)q.putDevice(0,{serial:'LIMIT-PHONE-'+n,name:'Fixture '+n,systemPort:8201+n,paused:false});
 for(let i=0;i<101;i++){const id='limit-channel-'+i,serial='LIMIT-PHONE-'+Math.floor(i/51),accountId='limit-account-'+i;f.store.putChannel({...template,id,revision:1,deviceId:serial,publishingAccountId:accountId});q.putBinding(0,{channelId:id,channelRevision:1,serial,accountId,enabled:true,paused:false,order:i%51+1});}
 q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,productionEnabled:false,publishingEnabled:true});
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{await api.ready();const before=f.contentDb.prepare('SELECT total_changes() n').get(),response=await api.inject({url:'/api/v1/analytics/uploads',headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200,response.body);const r=response.json();assert.equal(r.capacity.items.length,100);assert.equal(r.capacity.truncated,true);assert.equal(r.target.qualifiedChannels,101);assert.equal(r.target.potentialClipPairs,2020);assert.equal(r.target.configuredUploadCap,2020);assert.equal(r.capacity.noReady.count,101);assert.equal(r.capacity.noReady.items.length,100);assert.equal(r.capacity.noReady.truncated,true);assert.equal(r.capacity.noReady.groups[0].count,101);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);}finally{await api.close();f.close();}
});


test('clearing known-unsent admitted upload cycles records cancellation once and preserves terminal outcomes',()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),at=new Date().toISOString(),day=new Date(Date.now()+7*3600000).toISOString().slice(0,10),channel=f.store.channels()[0]!;
 q.putDevice(0,{serial:'CANCELPHONE',name:'Cancel fixture',systemPort:8201,paused:false});f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'CANCELPHONE',publishingAccountId:'cancel-account'});q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial:'CANCELPHONE',accountId:'cancel-account',enabled:true,paused:false,order:1});
 try{
  for(let i=0;i<10;i++)q.enqueue({packageId:'cancel-package-'+i,sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision+1,serial:'CANCELPHONE',accountId:'cancel-account',dailySetId:'cancel-set',localDate:day,shopId:'1',itemId:String(i),videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:i},at);
  for(let i=0;i<9;i++)q.suppress('cancel-set','1:'+i,channel.id,'clear-'+i,at);
  appendAnalyticsEvent(f.contentDb,'cancel-package-9:initial','upload.succeeded','upload','cancel-package-9:initial','cancel-package-9',{result:'submitted'},at);
  const service=new AnalyticsService(f.db,f.contentDb),r=service.production({period:'today'});assert.equal(r.upload!.cancelled,9);assert.equal(r.upload!.pending,0);assert.equal(r.upload!.succeeded,1);assert.equal(r.upload!.knownOutcomeCoverage,100);assert.equal(service.cycles(r.id,'upload','cancelled',0,50).total,9);
  for(let i=0;i<9;i++)q.suppress('cancel-set','1:'+i,channel.id,'repeat-'+i,at);q.suppress('cancel-set','1:9',channel.id,'clear-already-terminal',at);const again=service.production({period:'today'});assert.equal(again.upload!.cancelled,9);assert.equal(again.upload!.succeeded,1);
  q.enqueue({packageId:'cancel-rollback',sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision+1,serial:'CANCELPHONE',accountId:'cancel-account',dailySetId:'rollback-set',localDate:day,shopId:'1',itemId:'101',videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:11},at);assert.throws(()=>f.contentDb.transaction(()=>{q.suppress('rollback-set','1:101',channel.id,'rollback-clear',at);throw Error('rollback');})(),/rollback/);assert.equal(q.item('cancel-rollback')!.state,'READY');assert.equal(service.production({period:'today'}).upload!.cancelled,9,'cancellation and queue state roll back together');

 }finally{f.close();}
});
