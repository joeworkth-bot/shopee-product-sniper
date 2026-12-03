import {seedCapabilities} from './helpers/android-capability-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {createApiServer} from '../src/api/server.js';
import {AndroidQueue} from '../src/android/queue.js';
import {DEFAULT_ANDROID_POLICY} from '../src/android/contracts.js';
import type {SubmissionReceipt} from '../src/content/delivery.js';

test('work-delay command changes only cooldown with revision/idempotency and strict four-preset validation',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),token='work-delay-test-token-'.repeat(3);
 const controls={revision:9,state:'applied',desired:{scan:true,production:false,upload:false}};
 f.repos.settings.set({key:'workspace:controls',value:controls});
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5297'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  let p=(await api.inject({url:'/api/v1/content/android?summary=1',headers:{authorization:'Bearer '+token}})).json().policy;
  const channelRows=f.store.db.prepare('SELECT * FROM channel_controls').all(),channelHistory=f.store.db.prepare('SELECT * FROM channel_control_revisions').all();
  const rest=({...p.value});delete rest.minDelaySeconds;delete rest.maxDelaySeconds;
  const cases=[['continuous',0,0],['1-5',60,300],['5-10',300,600],['10-15',600,900]] as const;
  for(const [preset,min,max]of cases){
   const input={revision:p.revision,preset},headers={authorization:'Bearer '+token,'idempotency-key':'work-delay-'+preset};
   const r=await api.inject({method:'PATCH',url:'/api/v1/content/android/work-delay',headers,payload:input});assert.equal(r.statusCode,200,r.body);p=r.json();
   assert.equal(p.value.minDelaySeconds,min);assert.equal(p.value.maxDelaySeconds,max);
   const other={...p.value};delete other.minDelaySeconds;delete other.maxDelaySeconds;assert.deepEqual(other,rest);assert.deepEqual(f.store.db.prepare('SELECT * FROM channel_controls').all(),channelRows);assert.deepEqual(f.store.db.prepare('SELECT * FROM channel_control_revisions').all(),channelHistory);
   assert.deepEqual((await api.inject({method:'PATCH',url:'/api/v1/content/android/work-delay',headers,payload:input})).json(),p);
   assert.equal((await api.inject({method:'PATCH',url:'/api/v1/content/android/work-delay',headers,payload:{...input,preset:'bad'}})).statusCode,409);
   assert.deepEqual(f.repos.settings.get('workspace:controls')!.value,controls);
  }
  for(const input of [{revision:1,preset:'continuous'},{revision:p.revision,preset:'bad'},{revision:p.revision,preset:'continuous',dailyLimit:999}]){
   const r=await api.inject({method:'PATCH',url:'/api/v1/content/android/work-delay',headers:{authorization:'Bearer '+token,'idempotency-key':'invalid-'+Math.random()},payload:input});assert.ok([400,409].includes(r.statusCode));
  }
  assert.equal((await api.inject({method:'PATCH',url:'/api/v1/content/android/work-delay',headers:{authorization:'Bearer '+token},payload:{revision:p.revision,preset:'continuous'}})).statusCode,400);
 }finally{await api.close();f.close();}
});

function queueFixture(sample:number){
 const f=contentFixture(),q=new AndroidQueue(f.store,()=>sample),at='2026-10-08T05:00:00.000Z',c=f.store.channels()[0]!,serial='DELAY_PHONE',accountId='delay.account';
 q.putDevice(0,{serial,name:'fixture',systemPort:8261,paused:false});f.store.putChannel({...c,deviceId:serial,publishingAccountId:accountId,revision:c.revision+1});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial,accountId,order:1,enabled:true,paused:false});
 f.store.cache('device-inspection:'+serial,{inspection:{shopee:{version:'fixture-v1'}}});f.store.cache('android-switch-evidence:'+serial+':'+accountId,{serial,accountId,version:'fixture-v1'});f.store.cache('account-proof:'+serial+':'+accountId,{serial,accountId,switchingVerified:true});
 for(let n=1;n<=2;n++)q.enqueue({packageId:'delay-'+n,sourceHash:'a'.repeat(64),channelId:c.id,channelRevision:c.revision+1,serial,accountId,dailySetId:'delay-day',localDate:'2026-10-08',shopId:'1',itemId:String(n),videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:n},at);
 seedCapabilities(f.store,q);
 return {...f,q,at,serial};
}
test('continuous mode still requires one lease/intent/receipt and starts next job only after current submission',()=>{
 const f=queueFixture(0);try{
  f.q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true,minDelaySeconds:0,maxDelaySeconds:0});
  const lease=f.q.claim(f.serial,f.at)!;assert.ok(lease);assert.equal(f.q.claim(f.serial,f.at),null);
  f.q.beginSubmission(lease,'delay-attempt',()=>true,f.at);const item=f.q.item(lease.packageId)!;
  const receipt:SubmissionReceipt={publicationKey:'delay-proof',packageId:item.packageId,channelId:item.channelId,serial:f.serial,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,attemptId:'delay-attempt',status:'SENT',sentAt:f.at,evidence:['fixture-only']};
  assert.throws(()=>f.q.sent(receipt,f.at),/matching/);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('delay-proof',item.packageId,'submitted',JSON.stringify(receipt));f.q.sent(receipt,f.at);
  assert.equal(f.q.item(item.packageId)!.cooldownSeconds,0);assert.equal(f.q.deviceState(f.serial).nextEligibleAt,f.at);assert.ok(f.q.claim(f.serial,f.at));
 }finally{f.close();}
});
test('preset change and restart preserve an existing 15-minute deadline and original unknown-attempt sample',()=>{
 const f=queueFixture(900);try{
  f.q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true,minDelaySeconds:600,maxDelaySeconds:900});
  const lease=f.q.claim(f.serial,f.at)!;f.q.beginSubmission(lease,'held-attempt',()=>true,f.at);f.q.fail(lease,'fixture unknown',f.at);
  assert.equal(f.q.deviceState(f.serial).nextEligibleAt,'2026-10-08T05:15:00.000Z');
  f.q.setPolicy(2,{...f.q.policy().value,minDelaySeconds:0,maxDelaySeconds:0});const restarted=new AndroidQueue(f.store,()=>{throw Error('never resample old attempt');});
  assert.equal(restarted.deviceState(f.serial).nextEligibleAt,'2026-10-08T05:15:00.000Z');assert.equal(restarted.claim(f.serial,'2026-10-08T05:14:59.000Z'),null);assert.equal(restarted.item(lease.packageId)!.state,'UNCERTAIN');
  const read=restarted.claimReconciliation(lease.packageId,'2026-10-08T05:15:00.000Z');restarted.fail(read,'still unknown','2026-10-08T05:15:00.000Z');
  assert.equal(restarted.item(lease.packageId)!.cooldownSeconds,900);assert.equal(restarted.deviceState(f.serial).nextEligibleAt,'2026-10-08T05:30:00.000Z');
 }finally{f.close();}
});

test('delay preset is frozen when an existing job starts, and next job uses the new preset',()=>{
 const f=queueFixture(300);try{
  f.q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true});
  const lease=f.q.claim(f.serial,f.at)!;assert.ok(lease);
  f.q.setPolicy(2,{...f.q.policy().value,minDelaySeconds:0,maxDelaySeconds:0});
  f.q.beginSubmission(lease,'frozen-delay-attempt',()=>true,f.at);const item=f.q.item(lease.packageId)!;
  const receipt:SubmissionReceipt={publicationKey:'frozen-proof',packageId:item.packageId,channelId:item.channelId,serial:f.serial,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,attemptId:'frozen-delay-attempt',status:'SENT',sentAt:f.at,evidence:['fixture-only']};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('frozen-proof',item.packageId,'submitted',JSON.stringify(receipt));f.q.sent(receipt,f.at);
  assert.equal(f.q.item(lease.packageId)!.cooldownSeconds,300);
  assert.equal(f.q.deviceState(f.serial).nextEligibleAt,'2026-10-08T05:05:00.000Z');
  const next=new AndroidQueue(f.store,()=>0).claim(f.serial,'2026-10-08T05:05:00.000Z')!;assert.ok(next);
  assert.equal(f.q.item(next.packageId)!.cooldownSeconds,0);
 }finally{f.close();}
});

test('work-delay rejects unfinished legacy attempts without a persisted delay and shared commands applying',async()=>{
 const f=queueFixture(300),token='delay-legacy-test-token-'.repeat(3);f.q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true});
 const lease=f.q.claim(f.serial,f.at)!;const item=f.q.item(lease.packageId)!;
 f.store.db.prepare('UPDATE android_queue SET json=? WHERE package_id=?').run(JSON.stringify({...item,cooldownSeconds:null}),item.packageId);
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5297'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  const request=()=>api.inject({method:'PATCH',url:'/api/v1/content/android/work-delay',headers:{authorization:'Bearer '+token,'idempotency-key':crypto.randomUUID()},payload:{revision:2,preset:'continuous'}});
  assert.equal((await request()).statusCode,409);assert.equal(f.q.policy().value.minDelaySeconds,300);
  f.store.db.prepare('UPDATE android_queue SET json=? WHERE package_id=?').run(JSON.stringify(item),item.packageId);
  for(const key of ['workspace:controls','workspace:target']){f.repos.settings.set({key,value:{state:'applying'}});assert.equal((await request()).statusCode,409);assert.equal(f.q.policy().revision,2);f.repos.settings.set({key,value:{state:'applied'}});}
  assert.equal((await request()).statusCode,200);
 }finally{await api.close();f.close();}
});
test('malformed persisted delay is rejected before granting native ownership',()=>{
 const f=queueFixture(300);try{f.q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true});
  const item=f.q.items()[0]!;for(const cooldownSeconds of [-1,1,901,300.5]){f.store.db.prepare('UPDATE android_queue SET json=? WHERE package_id=?').run(JSON.stringify({...item,cooldownSeconds}),item.packageId);assert.throws(()=>f.q.claim(f.serial,f.at),/Invalid cooldown sample/);assert.equal(f.q.deviceState(f.serial).lease,null);assert.equal(f.q.item(item.packageId)!.state,'READY');}
 }finally{f.close();}
});
