import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {createApiServer} from '../src/api/server.js';
import {AndroidQueue} from '../src/android/queue.js';
import {createDailyTargetService} from '../src/core/daily-target.js';
import {targetAdapter} from '../src/content/discovery.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';
import {prepareDirect} from '../src/content/direct.js';
import {setChannelControl,channelControl} from '../src/content/lifecycle.js';
import {bangkokDate} from '../src/core/use-events.js';

const token='workspace-safety-token-'.repeat(3),headers={authorization:'Bearer '+token};
const options=(f:ReturnType<typeof contentFixture>)=>({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''},workspace:{store:f.store,service:f.service}});

test('idle ready target B cannot mask missing USB or exhausted cap of the only queued target A',async context=>{
 context.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-10T01:00:00Z')});
 const f=contentFixture(),q=new AndroidQueue(f.store),at=new Date().toISOString(),day=bangkokDate(at);let connected=false;const channels=f.store.channels().slice(0,2);
 for(const [i,c] of channels.entries()){const serial='TARGET'+i,account='target.account.'+i;q.putDevice(0,{serial,name:serial,systemPort:8201+i,paused:false});f.store.putChannel({...c,revision:c.revision+1,deviceId:serial,publishingAccountId:account});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial,accountId:account,order:1,enabled:true,paused:false});}
 const p=q.policy();q.setPolicy(p.revision,{...p.value,enabled:true,productionEnabled:false,publishingEnabled:true});
 q.enqueue({packageId:'readiness-candidate-a',sourceHash:'b'.repeat(64),channelId:channels[0]!.id,channelRevision:channels[0]!.revision+1,serial:'TARGET0',accountId:'target.account.0',dailySetId:'readiness-cohort',localDate:day,shopId:'1',itemId:'1',rank:1,readyAt:at,freshnessAt:at,videoSha256:'a'.repeat(64)},at);
 const api=createApiServer({...options(f),workspace:{...options(f).workspace,readiness:()=>channels.map(c=>({id:c.id,ready:true,missing:[]})),usb:async()=>[{serial:'TARGET0',connected},{serial:'TARGET1',connected:true}]}});
 try{await api.ready();const read=async()=>(await api.inject({url:'/api/v1/runtime-controls',headers})).json();const noUsb=await read();assert.equal(noUsb.actual.upload.state,'blocked');assert.match(noUsb.actual.upload.reason,/USB/);connected=true;assert.equal((await read()).actual.upload.state,'ready');
  for(let i=0;i<20;i++)f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('target-cap-proof-'+i,'target-cap-pkg-'+i,'submitted',JSON.stringify({packageId:'target-cap-pkg-'+i,accountId:'target.account.0',channelId:channels[0]!.id,shopId:'1',itemId:String(i+10),sentAt:at}));const capped=await read();assert.equal(capped.actual.upload.state,'blocked');assert.match(capped.actual.upload.reason,/เพดาน/);assert.equal(q.item('readiness-candidate-a')!.state,'READY');assert.equal(q.deviceState('TARGET0').lease,null);assert.equal(q.deviceState('TARGET1').lease,null);
 }finally{await api.close();f.close();}
});

test('concurrent controls commands with the same revision acknowledge only one winner',async()=>{
 const f=contentFixture();let release!:()=>void;const delayed=new Promise<void>(r=>release=r),api=createApiServer({...options(f),workspace:{...options(f).workspace,usb:async()=>{await delayed;return [];}}});
 try{await api.ready();const pending=Promise.all(['production','upload'].map((stage,i)=>api.inject({method:'PATCH',url:'/api/v1/runtime-controls',headers,payload:{stage,enabled:true,revision:0,actionId:'concurrent-control-'+i}})));await new Promise(r=>setTimeout(r,30));release();const responses=await pending;
  assert.deepEqual(responses.map(r=>r.statusCode).sort(),[200,409]);const saved=f.repos.settings.get('workspace:controls')!.value;assert.equal(saved.revision,1);const desired=saved.desired as {production:boolean;upload:boolean};assert.notEqual(desired.production,desired.upload);
 }finally{release();await api.close();f.close();}
});

test('target changes wait for pending controls and restart cannot replay a stale legacy cap',async()=>{
 const f=contentFixture();try{const target=createDailyTargetService(f.db,f.repos,targetAdapter(f.store)),p=target.preview(10);
  f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applying',desired:{scan:true,production:false,upload:false},legacyPolicy:{dailyLimit:20}}});
  assert.throws(()=>target.apply(10,p.revision,p.fingerprint,'pending-target-command'),/กำลังปรับใช้|conflict/);assert.equal(target.read().count,20);
  f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:true,production:false,upload:false}}});const current=target.preview(10);target.apply(10,current.revision,current.fingerprint,'ready-target-command');
  f.repos.settings.set({key:'workspace:controls',value:{revision:2,state:'applying',desired:{scan:true,production:false,upload:false},legacyPolicy:{dailyLimit:20}}});const api=createApiServer(options(f));try{await api.ready();assert.equal(new AndroidQueue(f.store).policy().value.dailyLimit,10);assert.equal(target.read().count,10);assert.equal(f.repos.settings.get('workspace:controls')!.value.state,'applied');}finally{await api.close();}
 }finally{f.close();}
});

async function readyJob(){
 const f=contentFixture(),image=await saveImage(f.root,f.store,fixturePng,'product'),presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
 for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:presenter.id});}
 const q=new AndroidQueue(f.store),policy=q.policy();q.setPolicy(policy.revision,{...policy.value,enabled:true,productionEnabled:true,publishingEnabled:false});for(const c of f.store.channels())setChannelControl(f.store,c.id,channelControl(f.store,c.id).revision,'ACTIVE');
 const batch=startDaily(f.service,'safety-run-command',new Date().toISOString(),['1:9']),job=f.service.getJob(batch.jobs.find(j=>j.product.itemId==='9')!.id);job.product.productAssetId=image.id;await prepareDirect(f.service,job);
 const run=f.store.run(job.runId!)!;run.jobIds=[job.id];f.store.putRun(run);mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');const python=join(f.root,'fixture-python');writeFileSync(python,'fixture');f.store.putSettings({...f.service.settings(),pythonPath:python});
 return {f,job};
}

test('target shrink preserves the specifically claimed job while holding untouched peers in its running cohort',async()=>{
 const {f,job}=await readyJob();let release:(()=>void)|undefined;try{release=f.service.claimJobOperation(job.id);const target=createDailyTargetService(f.db,f.repos,targetAdapter(f.store,f.service)),p=target.preview(1);assert.equal(p.preserveProducts,1);assert.equal(p.holdProducts,19);target.apply(1,p.revision,p.fingerprint,'preserve-busy-command');assert.deepEqual(f.selection.read(new Date().toISOString()).items.map(i=>i.dailyItemId),[job.product.dailyItemId]);assert.equal(f.service.getJob(job.id).runId,'safety-run-command');release();release=undefined;let calls=0;const coordinator=new ContentCoordinator(f.service,async input=>{assert.equal(input.jobId,job.id);calls++;return {type:'blocked',beforeSubmission:true,reason:'fixture completed admission'};});await coordinator.tick();assert.equal(calls,1);assert.equal(f.service.getJob(job.id).state,'NEEDS_FIX');}finally{release?.();f.close();}
});

test('a later target cache never releases an excluded original daily item',async()=>{
 const {f,job}=await readyJob();let sends=0;try{const target=createDailyTargetService(f.db,f.repos,targetAdapter(f.store)),p=target.preview(1);target.apply(1,p.revision,p.fingerprint,'hold-original-command');assert.equal(f.repos.dailyItems.listForSet(f.store.batch(job.batchId)!.dailySetId).some(i=>i.dailyItemId===job.product.dailyItemId),false);
  f.store.cache('workspace:target',{setId:'tomorrow-cohort',held:[],count:20,revision:2,state:'applied'});const coordinator=new ContentCoordinator(f.service,async()=>{sends++;return {type:'blocked',beforeSubmission:true,reason:'fixture'};});await coordinator.tick();assert.equal(sends,0);assert.equal(f.service.getJob(job.id).operationId,undefined);
 }finally{f.close();}
});

test('pre-submission admission rechecks a journal introduced during asynchronous preparation',async()=>{
 const {f,job}=await readyJob();let sends=0;try{const original=f.service.saveJob.bind(f.service);f.service.saveJob=j=>{original(j);if(j.id===job.id&&j.state==='QUEUED')f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applying',desired:{scan:true,production:false,upload:false}}});};
  const coordinator=new ContentCoordinator(f.service,async()=>{sends++;return {type:'blocked',beforeSubmission:true,reason:'fixture'};});await coordinator.tick();assert.equal(sends,0);assert.equal(f.service.getJob(job.id).operationId,undefined);
 }finally{f.close();}
});

test('pre-submission admission rechecks original membership after asynchronous preparation',async()=>{
 const {f,job}=await readyJob();let sends=0;try{const original=f.service.saveJob.bind(f.service);f.service.saveJob=j=>{original(j);if(j.id===job.id&&j.state==='QUEUED')f.db.prepare('UPDATE daily_items SET included=0 WHERE daily_item_id=?').run(j.product.dailyItemId);};const coordinator=new ContentCoordinator(f.service,async()=>{sends++;return {type:'blocked',beforeSubmission:true,reason:'fixture'};});await coordinator.tick();assert.equal(sends,0);assert.equal(f.service.getJob(job.id).operationId,undefined);}finally{f.close();}
});
