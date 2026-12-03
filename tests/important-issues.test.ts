import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {createApiServer} from '../src/api/server.js';
import {AndroidQueue} from '../src/android/queue.js';
import {AndroidNotifications} from '../src/android/notifications.js';
import type {QueueItem} from '../src/android/contracts.js';
import {actionableIssues,type ActionableIssue} from '../src/core/workspace-summary.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';
import {issuePriority,orderedIssues,filteredIssues} from '../ui/src/content/issues-model.js';

const token='important-issues-api-fixture-'.repeat(3);
async function setup(){
 const f=contentFixture(),q=new AndroidQueue(f.store),notifications=new AndroidNotifications(f.store);
 q.putDevice(0,{serial:'ISSUE_PHONE',name:'โทรศัพท์ตัวอย่าง',systemPort:8219,paused:true});
 const channel=f.store.channels()[0]!;f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'ISSUE_PHONE',publishingAccountId:'sample.account'});q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial:'ISSUE_PHONE',accountId:'sample.account',order:1,enabled:true,paused:false});
 const item=q.enqueue({packageId:'important-package',sourceHash:'a'.repeat(64),channelId:'channel-01',channelRevision:channel.revision+1,serial:'ISSUE_PHONE',accountId:'sample.account',dailySetId:'fixture-day',localDate:new Date(Date.now()+7*3600000).toISOString().slice(0,10),shopId:'1',itemId:'1',videoSha256:'b'.repeat(64),freshnessAt:new Date().toISOString(),readyAt:new Date().toISOString(),rank:0});
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>{throw Error('No live scan');},pause:()=>'',resume:()=>''}});
 const read=async()=>{const r=await api.inject({url:'/api/v1/workspace/overview?recent=0',headers:{authorization:'Bearer '+token}});assert.equal(r.statusCode,200);assert.equal(r.json().sources.content.available,true,JSON.stringify(r.json().sources));return r.json().issues as ActionableIssue[];};
 const state=(value:QueueItem['state'],error:string|null=null)=>{const next={...item,state:value,error,updatedAt:new Date().toISOString()};f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(value,JSON.stringify(next),item.packageId);return next;};
 return {...f,q,notifications,item,api,read,state,async dispose(){await api.close();f.close();}};
}

test('historical revalidation/cleanup completion notices never become current actions or mutate history',async()=>{
 const f=await setup();try{
  for(const kind of ['revalidated','submission-cleanup-complete','sent','published']){const id='historical-'+kind;f.store.db.prepare('INSERT INTO android_events VALUES(?,?)').run(id,JSON.stringify({id,kind,packageId:f.item.packageId,at:new Date().toISOString(),error:null}));f.notifications.add(id,'ต้องจัดการคิวโพสต์');}
  f.notifications.add('post-'+f.item.packageId,'ข้อผิดพลาดเก่า');f.state('SENT');
  const before=f.store.db.prepare('SELECT * FROM android_notices ORDER BY id').all();assert.deepEqual(await f.read(),[]);assert.deepEqual(await f.read(),[]);assert.deepEqual(f.store.db.prepare('SELECT * FROM android_notices ORDER BY id').all(),before);
 }finally{await f.dispose();}
});

test('multiple old Android failures collapse to one current queue incident and disappear on revalidation',async()=>{
 const f=await setup();try{
  f.state('BLOCKED','ตรวจบัญชีให้ถูกต้อง');for(const id of ['blocked-event-1','blocked-event-2']){f.store.db.prepare('INSERT INTO android_events VALUES(?,?)').run(id,JSON.stringify({id,kind:'blocked',packageId:f.item.packageId,at:new Date().toISOString(),error:'ตรวจบัญชีให้ถูกต้อง'}));f.notifications.add(id,'ตรวจบัญชีให้ถูกต้อง');}
  f.notifications.add('post-'+f.item.packageId,'ตรวจบัญชีให้ถูกต้อง');f.notifications.add('recovery-skip-'+f.item.packageId,'ลองครบแล้ว');
  const issues=await f.read();assert.equal(issues.length,1);assert.equal(issues[0]!.id,'upload:'+f.item.packageId);assert.equal(issues[0]!.production?.accountId,'sample.account');assert.equal(issues[0]!.production?.deviceName,'โทรศัพท์ตัวอย่าง');f.state('READY');assert.deepEqual(await f.read(),[]);assert.ok(f.notifications.list().every(n=>!n.acknowledged));
 }finally{await f.dispose();}
});

test('uncertain uploads remain urgent without a notice; ordinary ready work and pending successful cleanup stay quiet',async()=>{
 const f=await setup();try{assert.deepEqual(await f.read(),[]);f.state('UNCERTAIN');const issue=(await f.read())[0]!;assert.equal(issue.id,'upload:'+f.item.packageId);assert.equal(issue.priority,'urgent');assert.match(issue.nextAction!,/ห้ามส่งซ้ำ/);assert.equal(issue.href,'#library/clip/'+f.item.packageId);f.state('SENT');assert.deepEqual(await f.read(),[]);const sent={...f.state('SENT','ลบไฟล์ไม่สำเร็จ'),cleanup:'PENDING'};f.store.db.prepare('UPDATE android_queue SET json=? WHERE package_id=?').run(JSON.stringify(sent),f.item.packageId);assert.match((await f.read())[0]!.title,/ลบสำเนา/);}finally{await f.dispose();}
});

test('unknown legacy safety notices remain visible and durable acknowledgment still works',async()=>{
 const f=await setup();try{f.notifications.add('unknown-source','โทรศัพท์ต้องตรวจสิทธิ์');let issues=await f.read();assert.equal(issues.length,1);const id=issues[0]!.id.slice(8);const r=await f.api.inject({method:'POST',url:'/api/v1/content/android/notices/'+id+'/acknowledge',headers:{authorization:'Bearer '+token,'idempotency-key':'important-ack-once'},payload:{}});assert.equal(r.statusCode,200,r.body);issues=await f.read();assert.deepEqual(issues,[]);}finally{await f.dispose();}
});

test('resolved phone inspections and ordinary stock shortage do not leave historical alerts; unknown failures stay visible',async()=>{
 const f=await setup();try{
  const at=new Date().toISOString(),failed={id:'inspection-old',kind:'inspect',state:'NEEDS_ACTION',serial:'ISSUE_PHONE',createdAt:at,updatedAt:at,error:'ตรวจบัญชี',proof:null,inspection:null,result:null};
  f.store.db.prepare('INSERT INTO content_operations VALUES(?,?,?)').run(failed.id,'android-inspect',JSON.stringify(failed));f.notifications.add('operation-'+failed.id,'ตรวจบัญชี');
  assert.equal((await f.read()).filter(i=>i.id.startsWith('phone:')).length,1);
  const success={...failed,id:'inspection-new',state:'COMPLETE',error:null};f.store.db.prepare('INSERT INTO content_operations VALUES(?,?,?)').run(success.id,'android-inspect',JSON.stringify(success));
  f.store.db.prepare('INSERT INTO content_operations VALUES(?,?,?)').run('clear-failed','library-clear',JSON.stringify({id:'clear-failed',kind:'clear',state:'NEEDS_ACTION',updatedAt:at,error:'ล้างไฟล์ไม่สำเร็จ'}));
  const plan=f.store.db.prepare("EXPLAIN QUERY PLAN SELECT id,json_extract(json,'$.kind') kind,json_extract(json,'$.state') state,json_extract(json,'$.serial') serial,json_extract(json,'$.updatedAt') updatedAt,json_extract(json,'$.error') error FROM content_operations WHERE kind>='android-' AND kind<'android.' ORDER BY rowid DESC").all() as Array<{detail:string}>;
  assert.ok(plan.some(p=>p.detail.includes('USING COVERING INDEX content_operation_summary')));
  f.notifications.add('inventory-'+at.slice(0,10),'สินค้าเข้าเกณฑ์ไม่พอเติมสต็อก');assert.deepEqual(await f.read(),[]);
  f.notifications.add('inventory-'+at.slice(0,10)+'-permission denied','permission denied');assert.equal((await f.read()).length,1,'an unclassified permission failure must never be hidden as ordinary waiting');
 }finally{await f.dispose();}
});

test('real retry chain -> final failure -> automatic production stop -> API details; successful retry is silent',async()=>{
 const f=await setup();try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:'ISSUE_PHONE',publishingAccountId:c.id});
  const batch=startDaily(f.service,'important-recovery-real'),recovery=new ProductionRecovery(f.store,f.repos);recovery.setPolicy(1,{maxRetries:1,failureLimit:1},'important-recovery-policy');
  const original=f.store.job(batch.jobs[0]!.id)!;recovery.admit(original);original.state='NEEDS_FIX';original.error='ผลิตไม่สำเร็จ';f.store.putJob(original);const reservation=recovery.reserveRetry(original,'video')!;assert.ok(reservation);assert.deepEqual(await f.read(),[],'reserved retries must not notify');
  const child={...original,id:'important-retry-child',revision:original.revision+1};f.store.putJob(child);recovery.attachRetry(original.id,child.id,reservation.commandId);recovery.failed(child);
  const issues=await f.read();assert.equal(issues.length,2);const failure=issues.find(i=>i.id==='job:'+child.id)!;assert.equal(failure.production?.retriesUsed,1);assert.equal(failure.production?.maxRetries,1);assert.equal(failure.production?.batchId,batch.id);assert.equal(failure.production?.batchDate,batch.localDate);assert.equal(failure.production?.deviceName,'โทรศัพท์ตัวอย่าง');assert.equal(failure.production?.accountId,child.channelId);assert.ok(issues.some(i=>i.id.startsWith('production-stop:')&&i.priority==='urgent'));assert.equal(f.q.policy().value.productionEnabled,false);assert.equal((f.repos.settings.get('workspace:controls')!.value.desired as {production:boolean}).production,false);
  const success=f.store.job(batch.jobs[1]!.id)!;recovery.admit(success);success.state='NEEDS_FIX';f.store.putJob(success);const retry=recovery.reserveRetry(success,'caption')!;assert.ok(retry);recovery.activateSameJob(success.id);success.state='APPROVED';f.store.putJob(success);f.store.db.prepare('INSERT INTO packages(id,job_id,json) VALUES(?,?,?)').run(success.id,success.id,JSON.stringify({status:'READY'}));recovery.succeeded(success);assert.equal(recovery.chain(success.id)!.state,'succeeded');assert.ok(!(await f.read()).some(i=>i.id==='job:'+success.id));
 }finally{await f.dispose();}
});

test('priority order and account/phone search work without changing source arrays',()=>{
 const issues:ActionableIssue[]=[{id:'job:a',title:'ผลิตล้มเหลว',reason:'ตรวจงาน',href:'#production',production:{at:'2026-10-15T02:00:00Z',accountId:'sample.account',deviceName:'เครื่องตัวอย่าง'}},{id:'production-stop:1',title:'หยุดผลิต',reason:'ครบเกณฑ์',href:'#production'}];assert.equal(issuePriority(orderedIssues(issues)[0]!),'urgent');assert.equal(issues[0]!.id,'job:a');assert.equal(filteredIssues(issues,'content','sample.account').length,1);assert.equal(filteredIssues(issues,'content','เครื่องตัวอย่าง').length,1);
});

test('intentional scan pauses stay quiet while challenges and unknown or failed rounds remain actionable',()=>{
 for(const reason of ['operator-pause','restore-maintenance'])assert.deepEqual(actionableIssues({scan:{roundId:'intentional',status:'paused',failureReason:reason}}),[]);
 for(const reason of ['captcha','permission denied',null])assert.equal(actionableIssues({scan:{roundId:'unsafe',status:'paused',failureReason:reason}}).length,1);
 assert.equal(actionableIssues({scan:{roundId:'failed',status:'failed',failureReason:null}}).length,1);
});
