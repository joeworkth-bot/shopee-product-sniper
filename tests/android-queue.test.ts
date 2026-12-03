import {seedCapabilities} from './helpers/android-capability-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {UploadRecovery} from '../src/android/recovery.js';
import {DEFAULT_ANDROID_POLICY,inPublishingWindow,type QueueCandidate} from '../src/android/contracts.js';
import type {PublicationReceipt} from '../src/content/delivery.js';

const at='2026-10-08T05:00:00.000Z'; // Noon in Bangkok.
test('quota-only idle READY work reports daily cap and still selects another eligible channel',()=>{
 const f=fixture();try{
  f.q.setPolicy(f.q.policy().revision,{...f.q.policy().value,dailyLimit:1});
  const capped=f.candidate(900);f.q.enqueue(capped,at);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('quota-sent','prior','submitted',JSON.stringify({packageId:'prior',accountId:capped.accountId,serial:capped.serial,channelId:capped.channelId,sentAt:at}));
  const before=f.q.items(),progress=f.q.uploadProgress(capped.serial,at);
  assert.match(progress.waiting??'',/^ถึงเพดานวันนี้ · 1 คลิปต่อบัญชี/);
  assert.equal(progress.nextPackageId,null);assert.equal(f.q.claim(capped.serial,at),null);
  assert.deepEqual(f.q.items(),before);
  const peer=f.candidate(901,1);f.q.enqueue(peer,at);
  assert.equal(f.q.uploadProgress(capped.serial,at).nextPackageId,peer.packageId);
  assert.equal(f.q.uploadProgress(capped.serial,at).waiting,null);
  assert.equal(f.q.claim(capped.serial,at)?.packageId,peer.packageId);
 }finally{f.close();}
});
const outside='2026-10-08T16:10:00.000Z',testExpiry='2026-10-08T17:00:00.000Z';
function grant(f:ReturnType<typeof fixture>,ids:string[],expiresAt=testExpiry){const policy=f.q.policy();f.q.setPolicy(policy.revision,{...policy.value,publishingEnabled:false});const result=f.q.setTestWindow(f.q.testWindow().revision,{packageIds:ids,expiresAt},outside);f.q.setPolicy(f.q.policy().revision,{...f.q.policy().value,publishingEnabled:true});return result;}
test('test window allows only exact unsent cohort packages outside hours and survives restart',()=>{const f=fixture();try{f.q.enqueue(f.candidate(1),at);f.q.enqueue(f.candidate(2,2),at);assert.equal(f.q.claim('REDMI01',outside),null);grant(f,['pkg-1']);assert.equal(new AndroidQueue(f.store).claim('POCO02',outside),null);const lease=new AndroidQueue(f.store).claim('REDMI01',outside)!;assert.equal(lease.testWindowRevision,2);let intents=0;f.q.beginSubmission(lease,'test-window-once',()=>{intents++;return true;},outside);assert.equal(intents,1);assert.throws(()=>f.q.beginSubmission(lease,'repeat',()=>{intents++;return true;},outside));assert.equal(intents,1);assert.equal(f.q.policy().value.startHour,5);assert.equal(f.q.policy().value.endHour,23);}finally{f.close();}});
test('test window expiry blocks both claim and pre-Post intent',()=>{for(const beforeClaim of [true,false]){const f=fixture();try{f.q.enqueue(f.candidate(1),at);grant(f,['pkg-1'],'2026-10-08T16:11:00.000Z');if(beforeClaim){assert.equal(f.q.claim('REDMI01','2026-10-08T16:11:00.000Z'),null);}else{const lease=f.q.claim('REDMI01',outside)!;assert.throws(()=>f.q.beginSubmission(lease,'expired',()=>{throw Error('Intent must not execute');},'2026-10-08T16:11:00.000Z'),/eligibility/);assert.equal(f.q.item('pkg-1')!.attemptId,null);}}finally{f.close();}}});
test('test window revocation and replacement cannot lend a grant to an existing lease',()=>{const f=fixture();try{f.q.enqueue(f.candidate(1),at);grant(f,['pkg-1']);const lease=f.q.claim('REDMI01',outside)!;f.q.setPolicy(f.q.policy().revision,{...f.q.policy().value,publishingEnabled:false});assert.throws(()=>f.q.setTestWindow(2,{packageIds:['pkg-1'],expiresAt:testExpiry},outside),/Drain/);f.q.setTestWindow(2,null,outside);f.q.setPolicy(f.q.policy().revision,{...f.q.policy().value,publishingEnabled:true});assert.throws(()=>f.q.beginSubmission(lease,'revoked',()=>true,outside),/eligibility/);f.store.cache('android-test-window',{revision:4,value:{packageIds:['pkg-1'],createdAt:outside,expiresAt:testExpiry,localDate:'2026-10-08'}});assert.throws(()=>f.q.beginSubmission(lease,'reissued',()=>true,outside),/eligibility/);assert.equal(f.q.item('pkg-1')!.attemptId,null);}finally{f.close();}});
test('test grant rejects unbounded, duplicate, foreign, mixed, wrong-day and attempted packages',()=>{const f=fixture();try{f.q.enqueue(f.candidate(1),at);f.q.enqueue(f.candidate(2,1),at);assert.throws(()=>f.q.setTestWindow(1,{packageIds:['pkg-1'],expiresAt:testExpiry},outside),/Stop upload/);f.q.setPolicy(2,{...f.q.policy().value,publishingEnabled:false});for(const value of [{packageIds:[],expiresAt:testExpiry},{packageIds:['pkg-1','pkg-1'],expiresAt:testExpiry},{packageIds:['missing'],expiresAt:testExpiry},{packageIds:['pkg-1','pkg-2'],expiresAt:testExpiry},{packageIds:['pkg-1'],expiresAt:outside},{packageIds:['pkg-1'],expiresAt:'2026-10-08T19:00:00.000Z'},{packageIds:['pkg-1'],expiresAt:testExpiry,wildcard:true}])assert.throws(()=>f.q.setTestWindow(1,value,outside));assert.throws(()=>f.q.setTestWindow(1,{packageIds:['pkg-1'],expiresAt:'2026-10-09T00:30:00.000Z'},'2026-10-08T23:00:00.000Z'),/current-day admission/);for(const state of ['UNCERTAIN','SENT']){f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(state,JSON.stringify({...f.q.item('pkg-1'),state,attemptId:'already-attempted'}),'pkg-1');assert.throws(()=>f.q.setTestWindow(1,{packageIds:['pkg-1'],expiresAt:testExpiry},outside),/untouched unsent/);}assert.equal(f.q.testWindow().value,null);}finally{f.close();}});
test('test window cannot bypass paused device, cooldown, old-day admission or malformed/null grant',()=>{const f=fixture();try{f.q.enqueue(f.candidate(1),at);grant(f,['pkg-1']);const d=f.q.devices()[0]!;f.q.putDevice(d.revision,{...d.value,paused:true});assert.equal(f.q.claim('REDMI01',outside),null);f.q.putDevice(d.revision+1,d.value);const state=f.q.deviceState('REDMI01');f.store.db.prepare('UPDATE android_device_state SET json=? WHERE serial=?').run(JSON.stringify({...state,nextEligibleAt:testExpiry}),'REDMI01');assert.equal(f.q.claim('REDMI01',outside),null);f.store.db.prepare('UPDATE android_device_state SET json=? WHERE serial=?').run(JSON.stringify(state),'REDMI01');assert.equal(f.q.claim('REDMI01','2026-10-08T17:00:00.000Z'),null);assert.equal(f.q.claim('REDMI01','2026-10-08T23:10:00.000Z'),null);for(const value of [null,{revision:2,value:null},{revision:2,value:{packageIds:['pkg-1'],createdAt:outside,expiresAt:'invalid',localDate:'2026-10-08'}}]){f.store.cache('android-test-window',value);assert.equal(f.q.claim('REDMI01',outside),null);}assert.ok(f.q.claim('REDMI01',at),'normal daytime remains available without a grant');}finally{f.close();}});
test('acknowledged submission finishes as SENT, retains media, budgets once and recovers without a resend',()=>{const f=fixture();try{const p=f.candidate(999),item=f.q.enqueue(p,at),lease=f.q.claim(p.serial,at)!;f.q.beginSubmission(lease,'simple-attempt',()=>true,at);const receipt={publicationKey:'simple',packageId:p.packageId,channelId:p.channelId,accountId:p.accountId,serial:p.serial,shopId:p.shopId,itemId:p.itemId,attemptId:'simple-attempt',status:'SENT',sentAt:at,evidence:['post-command']};f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('sent-simple',p.packageId,'submitted',JSON.stringify(receipt));(f.q as unknown as {sent:Function}).sent(receipt,at);assert.equal(f.q.item(p.packageId)!.state,'SENT');assert.equal(f.q.item(p.packageId)!.cleanup,'NONE');assert.equal(f.q.dailyUsage(p.accountId,at),1);assert.equal(f.q.deviceState(p.serial).lease,null);assert.equal(f.q.deviceState(p.serial).nextEligibleAt,'2026-10-08T05:05:00.000Z');assert.equal(new AndroidQueue(f.store).item(p.packageId)!.state,'SENT');assert.equal(f.q.claim(p.serial,'2026-10-08T05:10:00.000Z'),null);assert.equal(item.packageId,p.packageId);}finally{f.close();}});
function fixture(){
 const f=contentFixture(),q=new AndroidQueue(f.store,()=>300);
 for(const [serial,port] of [['REDMI01',8231],['POCO02',8232]] as const)q.putDevice(0,{serial,name:serial,systemPort:port,paused:false});
 for(const [index,c] of f.store.channels().entries()){
  const serial=index===2?'POCO02':'REDMI01',accountId='account-'+index;
  f.store.putChannel({...c,deviceId:serial,publishingAccountId:accountId,revision:c.revision+1});
  q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial,accountId,order:index===2?1:index+1,enabled:true,paused:false});
  f.store.cache('device-inspection:'+serial,{inspection:{shopee:{version:'fixture-v1'}}});f.store.cache('android-switch-evidence:'+serial+':'+accountId,{serial,accountId,version:'fixture-v1'});f.store.cache('account-proof:'+serial+':'+accountId,{serial,accountId,switchingVerified:true}); // Fixture evidence only; live gate still requires actual inspections.
 }
 seedCapabilities(f.store,q);
 q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true});
 const candidate=(n:number,channel=0,overrides:Partial<QueueCandidate>={}):QueueCandidate=>{
  const b=q.bindings()[channel]!.value;return {packageId:'pkg-'+n,sourceHash:'a'.repeat(64),channelId:b.channelId,channelRevision:b.channelRevision,serial:b.serial,accountId:b.accountId,
   dailySetId:'daily-01',localDate:'2026-10-08',shopId:'1',itemId:String(n),videoSha256:'b'.repeat(64),freshnessAt:'2026-10-08T00:00:00.000Z',readyAt:at,rank:n,...overrides};
 };
 const commit=(id:string):PublicationReceipt=>{const p=q.item(id)!;const proof:PublicationReceipt={publicationKey:'fixture:'+id,packageId:id,channelId:p.channelId,accountId:p.accountId,shopId:p.shopId,itemId:p.itemId,postId:'post-'+id,postUrl:'https://shopee.co.th/video/'+id,evidence:['fixture-only'],verifiedAt:at};f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('post-'+id,id,'published',JSON.stringify(proof));return proof;};
 return {...f,q,candidate,commit};
}

test('Bangkok schedule includes 05:00 and excludes 23:00 with strict clock validation',()=>{
 assert.equal(inPublishingWindow('2026-10-07T21:59:59.000Z'),false);assert.equal(inPublishingWindow('2026-10-07T22:00:00.000Z'),true);
 assert.equal(inPublishingWindow('2026-10-08T15:59:59.000Z'),true);assert.equal(inPublishingWindow('2026-10-08T16:00:00.000Z'),false);
 assert.throws(()=>inPublishingWindow('not-a-date'));
});
test('version-only upgrades retain structural capabilities; legacy or changed proof still blocks',()=>{const f=fixture();try{
 assert.equal(f.q.switchingReady('REDMI01'),true);assert.equal(f.q.switchingReady('REDMI01','fixture-v2'),true);assert.equal(f.q.switchingReady('REDMI01',null),false);
 f.store.cache('device-inspection:REDMI01',{inspection:{shopee:{version:'fixture-v2'}}});
 const key='android-switch-capability:v2:REDMI01:account-1',proof=f.store.cached<Record<string,unknown>>(key)!;f.store.cache(key,null);
 f.q.enqueue(f.candidate(1),at);assert.equal(f.q.claim('REDMI01',at),null,'legacy version-only proof cannot authorize switching');
 f.store.cache(key,{...proof,bindingHash:'different'});assert.equal(f.q.claim('REDMI01',at),null);
 f.store.cache(key,{...proof,rulesHash:'different'});assert.equal(f.q.claim('REDMI01',at),null);
 f.store.cache(key,proof);assert.ok(f.q.claim('REDMI01',at));assert.equal(f.q.switchingReady('POCO02',null),true,'single-account capability unaffected');
 assert.equal(f.store.cached<{version:string}>('android-switch-evidence:REDMI01:account-1')!.version,'fixture-v1','legacy history preserved');
}finally{f.close();}});
test('unverified account switching blocks only that phone and cleanup-pending receipts prevent binding remap',()=>{const f=fixture();try{f.store.cache('account-proof:REDMI01:account-1',{serial:'REDMI01',accountId:'account-1',switchingVerified:false});f.q.enqueue(f.candidate(1),at);f.q.enqueue(f.candidate(2,2),at);assert.equal(f.q.claim('REDMI01',at),null);assert.ok(f.q.claim('POCO02',at));f.store.cache('account-proof:REDMI01:account-1',{serial:'REDMI01',accountId:'account-1',switchingVerified:true});const lease=f.q.claim('REDMI01',at)!;f.q.beginSubmission(lease,'attempt-cleanup',()=>true,at);f.q.verified(lease,f.commit('pkg-1'),at);assert.equal(f.q.item('pkg-1')!.cleanup,'PENDING');const b=f.q.bindings()[0]!,c=f.store.channel(b.value.channelId)!;f.store.putChannel({...c,revision:c.revision+1,deviceId:'POCO02'});assert.throws(()=>f.q.putBinding(b.revision,{...b.value,serial:'POCO02',order:2}),/Resolve active or uncertain/);}finally{f.close();}});
test('prior-day work needs explicit current-day admission; unknown intents cannot be requeued',()=>{const f=fixture();try{const old='2026-10-07T05:00:00.000Z',p=f.q.enqueue(f.candidate(999,0,{localDate:'2026-10-07',readyAt:old,freshnessAt:old}),old);assert.equal(f.q.claim('REDMI01',at),null);assert.throws(()=>f.q.revalidate(p.packageId,at,'observation-1',at,at),/revision/);const admitted=f.q.revalidate(p.packageId,p.updatedAt,'observation-1',at,at);assert.equal(admitted.localDate,'2026-10-07');assert.equal(admitted.admission!.localDate,'2026-10-08');const lease=f.q.claim('REDMI01',at)!;assert.ok(lease);f.q.beginSubmission(lease,'attempt-old',()=>true,at);f.q.fail(lease,'Unknown post',at);assert.throws(()=>f.q.revalidate(p.packageId,at,'observation-1',at,at),/unsent/);assert.equal(f.q.item(p.packageId)!.state,'UNCERTAIN');}finally{f.close();}});
test('guarded revalidation may cross only a device pause and never a paused account binding',()=>{const f=fixture();try{const item=f.q.enqueue(f.candidate(998),at),device=f.q.devices().find(d=>d.value.serial===item.serial)!;f.q.putDevice(device.revision,{...device.value,paused:true});assert.throws(()=>f.q.revalidate(item.packageId,item.updatedAt,'observation-1',at,at),/Device or account is paused/);const admitted=f.q.revalidate(item.packageId,item.updatedAt,'observation-1',at,at,true);assert.equal(admitted.state,'READY');assert.equal(f.q.devices().find(d=>d.value.serial===item.serial)!.value.paused,true,'queue primitive does not resume the phone by itself');const binding=f.q.bindings().find(b=>b.value.channelId===item.channelId)!;f.q.putBinding(binding.revision,{...binding.value,paused:true});assert.throws(()=>f.q.revalidate(item.packageId,admitted.updatedAt,'observation-2',at,at,true),/Device or account is paused/);}finally{f.close();}});
test('versioned settings default off, invalid policy/order/duplicate account/port and unknown binding fail closed',()=>{
 const f=fixture();try{
  assert.equal(new AndroidQueue(f.store).policy().revision,2);
  assert.throws(()=>f.q.setPolicy(1,f.q.policy().value),/revision/);
  assert.throws(()=>f.q.setPolicy(2,{...f.q.policy().value,minDelaySeconds:600,maxDelaySeconds:300}),/Delay/);
  assert.throws(()=>f.q.setPolicy(2,{...f.q.policy().value,dailyLimit:51}));
  assert.throws(()=>f.q.setPolicy(2,{...f.q.policy().value,dailyLimit:1001}));
  assert.throws(()=>f.q.putDevice(0,{serial:'127.0.0.1:5555',name:'wireless',systemPort:8233,paused:false}));
  assert.throws(()=>f.q.putDevice(0,{serial:'OTHER',name:'same port',systemPort:8231,paused:false}),/UNIQUE/);
  const b=f.q.bindings()[1]!;assert.throws(()=>f.q.putBinding(b.revision,{...b.value,order:1}),/order/);
  assert.throws(()=>f.q.putBinding(b.revision,{...b.value,accountId:'wrong'}),/conflict/);
 }finally{f.close();}
});
test('enqueue is immutable/idempotent, unique account/cohort/product prevents second package and old evidence is accepted',()=>{
 const f=fixture();try{
  const candidate=f.candidate(1);assert.deepEqual(f.q.enqueue(candidate,at),f.q.enqueue({...candidate},at));
  candidate.sourceHash='c'.repeat(64);assert.equal(f.q.item('pkg-1')!.sourceHash,'a'.repeat(64));
  assert.throws(()=>f.q.enqueue(candidate,at),/identity/);
  assert.throws(()=>f.q.enqueue(f.candidate(2,0,{itemId:'1'}),at),/UNIQUE/);
  assert.equal(f.q.enqueue(f.candidate(3,0,{freshnessAt:'2026-10-06T00:00:00.000Z'}),at).freshnessAt,'2026-10-06T00:00:00.000Z');
  assert.throws(()=>f.q.enqueue(f.candidate(4,0,{readyAt:'2026-10-09T00:00:00.000Z'}),at),/Invalid/);
 }finally{f.close();}
});
test('one active lease per serial; devices claim independently, same-account items follow rank then ready time',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(3),at);f.q.enqueue(f.candidate(1),at);f.q.enqueue(f.candidate(2,2),at);
  const redmi=f.q.claim('REDMI01',at),poco=f.q.claim('POCO02',at);assert.equal(redmi?.packageId,'pkg-1');assert.equal(poco?.packageId,'pkg-2');
  assert.equal(f.q.claim('REDMI01',at),null);assert.equal(f.q.dailyUsage('account-0',at),1);
 }finally{f.close();}
});
test('account one drains before account two, then late-ready work loops back; persisted cooldown spans account changes and restart',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(2,1),at);f.q.enqueue(f.candidate(1),at);let lease=f.q.claim('REDMI01',at)!;assert.equal(lease.packageId,'pkg-1');
  f.q.beginSubmission(lease,'attempt-1',()=>true,at);f.q.verified(lease,f.commit('pkg-1'),at);
  const due=f.q.deviceState('REDMI01').nextEligibleAt!;assert.equal(due,'2026-10-08T05:05:00.000Z');
  const restarted=new AndroidQueue(f.store,()=>600);assert.equal(restarted.deviceState('REDMI01').nextEligibleAt,due);
  assert.equal(restarted.claim('REDMI01','2026-10-08T05:04:59.000Z'),null);
  lease=restarted.claim('REDMI01',due)!;assert.equal(lease.packageId,'pkg-2');restarted.fail(lease,'pre-publish failure',due);
  restarted.enqueue(f.candidate(3,0,{readyAt:due}),due);assert.equal(restarted.claim('REDMI01',due)?.packageId,'pkg-3');
 }finally{f.close();}
});
test('ledger intent and queue uncertainty commit atomically; only one submission even after a lost response',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);const lease=f.q.claim('REDMI01',at)!;
  assert.throws(()=>f.q.beginSubmission(lease,'attempt-1',()=>{f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('intent','pkg-1','uncertain','{}');throw Error('lost commit');},at),/lost commit/);
  assert.equal(f.q.item('pkg-1')!.state,'IN_PROGRESS');assert.equal(f.store.db.prepare('SELECT 1 FROM publication_receipts WHERE id=?').get('intent'),undefined);
  assert.throws(()=>f.q.beginSubmission(lease,'attempt-1',()=>false,at),/grant/);
  f.q.beginSubmission(lease,'attempt-1',()=>true,at);let invoked=false;assert.throws(()=>f.q.beginSubmission(lease,'attempt-2',()=>{invoked=true;return true;},at),/reserved/);assert.equal(invoked,false);
  f.q.fail(lease,'lost UI response',at);assert.equal(f.q.item('pkg-1')!.state,'UNCERTAIN');assert.equal(f.q.claim('REDMI01','2026-10-08T05:10:00.000Z'),null);
 }finally{f.close();}
});
test('uncertain account pauses, other account runs after cooldown; reservations persist across midnight without automatic backlog',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);f.q.enqueue(f.candidate(2),at);f.q.enqueue(f.candidate(3,1),at);const lease=f.q.claim('REDMI01',at)!;
  f.q.beginSubmission(lease,'attempt-1',()=>true,at);f.q.fail(lease,'unknown post',at);
  assert.equal(f.q.claim('REDMI01','2026-10-08T05:05:00.000Z')?.packageId,'pkg-3');
  assert.equal(f.q.dailyUsage('account-0','2026-10-09T00:00:00.000Z'),1);assert.equal(f.q.item('pkg-2')!.state,'READY');
 }finally{f.close();}
});
test('daily cap includes active reservation and committed historical receipts; verified proof day determines count',()=>{
 const f=fixture();try{
  f.q.setPolicy(2,{...f.q.policy().value,dailyLimit:1});f.q.enqueue(f.candidate(1),at);f.q.enqueue(f.candidate(2),at);
  const lease=f.q.claim('REDMI01',at)!;f.q.beginSubmission(lease,'attempt-1',()=>true,at);const proof=f.commit('pkg-1');
  assert.equal(f.q.dailyUsage('account-0',at),1);f.q.verified(lease,proof,at);
  assert.equal(f.q.claim('REDMI01','2026-10-08T05:05:00.000Z'),null);assert.equal(f.q.dailyUsage('account-0','2026-10-09T00:00:00.000Z'),0);
 }finally{f.close();}
});
test('pause/stop is durable, fences new claims and lets the already-owned attempt drain before read-only reconciliation',()=>{
 const drain=fixture();try{
  drain.q.enqueue(drain.candidate(1),at);const lease=drain.q.claim('REDMI01',at)!;const policy=drain.q.policy();drain.q.setPolicy(policy.revision,{...policy.value,enabled:false,publishingEnabled:false});
  let intents=0;drain.q.beginSubmission(lease,'attempt-1',()=>{intents++;return true;},at);assert.equal(intents,1);assert.equal(drain.q.item('pkg-1')!.state,'UNCERTAIN');assert.equal(new AndroidQueue(drain.store).claim('REDMI01',at),null);
 }finally{drain.close();}
 const f=fixture();try{
  f.q.enqueue(f.candidate(2),at);const lease=f.q.claim('REDMI01',at)!;f.q.beginSubmission(lease,'attempt-2',()=>true,at);f.q.fail(lease,'unknown',at);const policy=f.q.policy();f.q.setPolicy(policy.revision,{...policy.value,enabled:false,publishingEnabled:false});
  const read=f.q.claimReconciliation('pkg-2','2026-10-08T16:00:00.000Z');assert.equal(read.reconcile,true);assert.throws(()=>f.q.beginSubmission(read,'attempt-3',()=>true,'2026-10-08T16:00:00.000Z'),/reconcile/);
 }finally{f.close();}
});
test('an explicit device pause after claim still fences the in-flight Post intent',()=>{const f=fixture();try{
 f.q.enqueue(f.candidate(1),at);const lease=f.q.claim('REDMI01',at)!,device=f.q.devices().find(row=>row.value.serial==='REDMI01')!;f.q.putDevice(device.revision,{...device.value,paused:true});let intents=0;assert.throws(()=>f.q.beginSubmission(lease,'paused-device',()=>{intents++;return true;},at),/paused/);assert.equal(intents,0);assert.equal(f.q.item('pkg-1')!.attemptId,null);
 }finally{f.close();}});
test('deadline, caller lease tampering and predecessor recovery fence stale workers without resubmission',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);const lease=f.q.claim('REDMI01',at)!;
  assert.throws(()=>f.q.assertLease({...lease,token:'other'},at),/fence/);
  assert.throws(()=>f.q.beginSubmission(lease,'attempt-1',()=>true,'2026-10-08T05:15:00.001Z'),/deadline/);
  f.q.recoverOwnedDevice('REDMI01',at);assert.equal(f.q.item('pkg-1')!.state,'BLOCKED');assert.throws(()=>f.q.assertLease(lease,at),/fence/);
  f.q.enqueue(f.candidate(2),at);const second=f.q.claim('REDMI01',at)!;f.q.beginSubmission(second,'attempt-2',()=>true,at);
  f.q.recoverOwnedDevice('REDMI01',at);assert.equal(f.q.item('pkg-2')!.state,'UNCERTAIN');const newLease=f.q.claimReconciliation('pkg-2',at);
  assert.notEqual(newLease.token,second.token);assert.throws(()=>f.q.assertLease(second,at),/fence/);
 }finally{f.close();}
});
test('a crashed pre-Post owner preserves its original slot without spending a retry',()=>{const f=fixture();try{const recovery=new UploadRecovery(f.store);recovery.setPolicy(1,{enabled:true,maxRetries:1,consecutiveProductFailureLimit:3});f.q.enqueue(f.candidate(77),at);const lease=f.q.claim('REDMI01',at)!;f.q.recoverOwnedDevice('REDMI01',at);assert.equal(f.q.item(lease.packageId)!.state,'BLOCKED');assert.equal(recovery.attempt(lease.packageId)?.retries,0);assert.equal(recovery.attempt(lease.packageId)?.disposition,'retrying');const resumed=new AndroidQueue(f.store,()=>300).resumeReservedRetry('REDMI01','2026-10-08T05:00:01.000Z');assert.equal(resumed?.packageId,lease.packageId);assert.equal(resumed?.state,'READY');assert.equal(f.q.claim('REDMI01','2026-10-08T05:00:01.000Z')?.packageId,lease.packageId);}finally{f.close();}});

test('repeated crash recovery retains the already-spent retry and paused phones cannot re-enter',()=>{const f=fixture();try{
 const recovery=new UploadRecovery(f.store);recovery.setPolicy(1,{enabled:true,maxRetries:1,consecutiveProductFailureLimit:3});f.q.enqueue(f.candidate(78),at);const lease=f.q.claim('REDMI01',at)!;recovery.reserveRetry(f.q.item(lease.packageId)!,Error('ordinary failure'),at);
 for(let n=0;n<2;n++){f.q.recoverOwnedDevice('REDMI01',at);assert.equal(recovery.attempt(lease.packageId)?.retries,1);assert.equal(recovery.attempt(lease.packageId)?.resumePending,true);assert.equal(recovery.phone('REDMI01').failedProducts.length,0);assert.equal(f.q.resumeReservedRetry('REDMI01',at)?.packageId,lease.packageId);assert.ok(f.q.claim('REDMI01',at));}
 f.q.recoverOwnedDevice('REDMI01',at);const device=f.q.devices().find(d=>d.value.serial==='REDMI01')!;f.q.putDevice(device.revision,{...device.value,paused:true});assert.equal(f.q.resumeReservedRetry('REDMI01',at),null);assert.equal(f.q.item(lease.packageId)!.state,'BLOCKED');
}finally{f.close();}});
test('verified state/cleanup requires the exact committed receipt; uncertain reconciliation never resamples cooldown',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);const lease=f.q.claim('REDMI01',at)!;f.q.beginSubmission(lease,'attempt-1',()=>true,at);
  const fabricated:PublicationReceipt={publicationKey:'fixture',packageId:'pkg-1',channelId:'channel-01',accountId:'account-0',shopId:'1',itemId:'1',postId:'not-committed',postUrl:'https://shopee.co.th/video/1',evidence:['fixture-only'],verifiedAt:at};
  assert.throws(()=>f.q.verified(lease,fabricated,at),/Committed/);assert.throws(()=>f.q.cleanupComplete('pkg-1',fabricated),/Verified/);
  f.q.fail(lease,'unknown',at);const due=f.q.deviceState('REDMI01').nextEligibleAt,newLease=f.q.claimReconciliation('pkg-1',at),proof=f.commit('pkg-1');
  f.q.verified(newLease,proof,at);assert.equal(f.q.deviceState('REDMI01').nextEligibleAt,due);assert.equal(f.q.item('pkg-1')!.cleanup,'PENDING');
  assert.throws(()=>f.q.cleanupComplete('pkg-1',{...proof,accountId:'other'}),/Verified/);f.q.cleanupComplete('pkg-1',proof);assert.equal(f.q.item('pkg-1')!.cleanup,'COMPLETE');
 }finally{f.close();}
});
test('profile edits preserve queued identity; binding revisions block stale packages and uncertain remapping is forbidden',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);const c=f.store.channel('channel-01')!;f.store.putChannel({...c,revision:c.revision+1});
  const metadataLease=f.q.claim('REDMI01',at)!;assert.equal(metadataLease.packageId,'pkg-1');f.q.fail(metadataLease,'fixture stop before publish',at);
  const b=f.q.bindings()[0]!;f.q.enqueue(f.candidate(3),at);f.q.putBinding(b.revision,{...b.value,channelRevision:c.revision+1});assert.equal(f.q.claim('REDMI01',at),null);assert.equal(f.q.item('pkg-3')!.state,'READY','binding drift requires fresh capability before any admission processing');seedCapabilities(f.store,f.q);assert.equal(f.q.claim('REDMI01',at),null);assert.equal(f.q.item('pkg-3')!.state,'BLOCKED');
  f.q.enqueue(f.candidate(2),at);const lease=f.q.claim('REDMI01',at)!;f.q.beginSubmission(lease,'attempt-2',()=>true,at);
  const current=f.store.channel('channel-01')!;f.store.putChannel({...current,revision:current.revision+1});
  const refreshed=f.q.putBinding(b.revision+1,{...b.value,channelRevision:current.revision+1});assert.equal(refreshed.value.channelRevision,current.revision+1);
  f.q.fail(lease,'unknown after metadata change',at);assert.equal(f.q.claimReconciliation('pkg-2',at).reconcile,true);
  f.store.putChannel({...current,revision:current.revision+2,deviceId:'POCO02'});
  assert.throws(()=>f.q.putBinding(refreshed.revision,{...refreshed.value,channelRevision:current.revision+2,serial:'POCO02',order:2}),/Resolve/);
 }finally{f.close();}
});
test('suppression survives restart, hides queued work and prevents regeneration by a different package revision',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);f.q.suppress('daily-01','1:1','channel-01','clear-1',at);assert.equal(f.q.item('pkg-1')!.state,'SUPPRESSED');
  const restarted=new AndroidQueue(f.store);assert.equal(restarted.suppressed('daily-01','1:1','channel-01'),true);
  assert.throws(()=>restarted.enqueue(f.candidate(2,0,{itemId:'1'}),at),/suppressed/);assert.equal(restarted.claim('REDMI01',at),null);
  restarted.enqueue(f.candidate(3,1,{itemId:'1'}),at);assert.equal(restarted.claim('REDMI01',at)?.packageId,'pkg-3');
 }finally{f.close();}
});
test('clear never suppresses active/unknown work; another account can be cleared without deleting receipts or evidence',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);const lease=f.q.claim('REDMI01',at)!;
  assert.throws(()=>f.q.suppress('daily-01','1:1','channel-01','clear-1',at),/Drain/);f.q.beginSubmission(lease,'attempt-1',()=>true,at);
  assert.throws(()=>f.q.suppress('daily-01','1:1','channel-01','clear-2',at),/Drain/);
  f.q.suppress('daily-01','1:1','channel-02','clear-3',at);assert.equal(f.q.item('pkg-1')!.state,'UNCERTAIN');
 }finally{f.close();}
});
test('mapped unavailable product suppresses only the exact known-unsent lease and releases the next item',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);f.q.enqueue(f.candidate(2,1),at);const lease=f.q.claim('REDMI01',at)!;
  f.q.suppressUnavailable(lease,'Shopee ไม่พบสินค้านี้','automatic-product-unavailable:pkg-1',at);
  assert.equal(f.q.item('pkg-1')!.state,'SUPPRESSED');assert.equal(f.q.item('pkg-1')!.error,'Shopee ไม่พบสินค้านี้');assert.equal(f.q.deviceState('REDMI01').lease,null);
  assert.equal(f.q.suppressed('daily-01','1:1','channel-01'),true);assert.equal(f.q.claim('REDMI01',at)?.packageId,'pkg-2');assert.equal(f.q.events()[0]!.kind,'product-unavailable');
 }finally{f.close();}
});
test('unavailable-product suppression rejects stale or expired leases and every post-intent state',()=>{
 for(const mode of ['stale','expired','post-intent']){const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);const lease=f.q.claim('REDMI01',at)!;
  if(mode==='post-intent')f.q.beginSubmission(lease,'attempt-1',()=>true,at);
  assert.throws(()=>f.q.suppressUnavailable(mode==='stale'?{...lease,token:'other'}:lease,'must stay','automatic-product-unavailable:pkg-1',mode==='expired'?lease.deadlineAt:at),mode==='stale'?/fence/:mode==='expired'?/deadline/:/known-unsent/);
  assert.equal(f.q.item('pkg-1')!.state,mode==='post-intent'?'UNCERTAIN':'IN_PROGRESS');assert.equal(f.q.suppressed('daily-01','1:1','channel-01'),false);assert.ok(f.q.deviceState('REDMI01').lease);
 }finally{f.close();}}
});
test('old daily cohorts never auto-claim and jobs started before 23:00 may finish within their fixed deadline',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1,0,{localDate:'2026-10-07'}),at);assert.equal(f.q.claim('REDMI01',at),null);
  const late='2026-10-08T15:59:00.000Z';f.q.enqueue(f.candidate(2,0,{readyAt:late}),late);const lease=f.q.claim('REDMI01',late)!;
  f.q.beginSubmission(lease,'attempt-2',()=>true,'2026-10-08T16:01:00.000Z');assert.equal(f.q.item('pkg-2')!.state,'UNCERTAIN');
 }finally{f.close();}
});

test('delayed verification extends cooldown from actual completion using the original sample after restart/policy changes',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);const lease=f.q.claim('REDMI01',at)!;f.q.beginSubmission(lease,'attempt-1',()=>true,at);f.q.fail(lease,'unknown',at);
  f.q.setPolicy(2,{...f.q.policy().value,minDelaySeconds:600,maxDelaySeconds:600});
  const q=new AndroidQueue(f.store,()=>{throw Error('must not resample');}),completed='2026-10-08T05:20:00.000Z',read=q.claimReconciliation('pkg-1',completed),proof=f.commit('pkg-1');
  proof.verifiedAt=completed;f.store.db.prepare("UPDATE publication_receipts SET json=? WHERE package_id=? AND kind='published'").run(JSON.stringify(proof),'pkg-1');
  q.verified(read,proof,completed);assert.equal(q.deviceState('REDMI01').nextEligibleAt,'2026-10-08T05:25:00.000Z');assert.equal(q.deviceState('REDMI01').cooldownSeconds,300);
 }finally{f.close();}
});

test('new Bangkok day resets account order but retains cooldown; read-only reconciliation never moves the posting cursor',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1,1),at);const lease=f.q.claim('REDMI01',at)!;f.q.fail(lease,'before publish',at);assert.equal(f.q.deviceState('REDMI01').currentChannel,'channel-02');
  const tomorrow='2026-10-09T00:00:00.000Z';f.q.enqueue(f.candidate(2,0,{dailySetId:'daily-02',localDate:'2026-10-09',freshnessAt:tomorrow,readyAt:tomorrow}),tomorrow);
  f.q.enqueue(f.candidate(3,1,{dailySetId:'daily-02',localDate:'2026-10-09',freshnessAt:tomorrow,readyAt:tomorrow}),tomorrow);
  const first=new AndroidQueue(f.store).claim('REDMI01',tomorrow)!;assert.equal(first.packageId,'pkg-2');assert.equal(f.q.deviceState('REDMI01').rotationDate,'2026-10-09');
 }finally{f.close();}
});

test('each attempt retains its own cooldown sample when another account runs before reconciliation',()=>{
 const f=fixture();try{
  f.q.enqueue(f.candidate(1),at);f.q.enqueue(f.candidate(2,1),at);const first=f.q.claim('REDMI01',at)!;
  f.q.beginSubmission(first,'attempt-A',()=>true,at);f.q.fail(first,'unknown A',at);assert.equal(f.q.item('pkg-1')!.cooldownSeconds,300);
  f.q.setPolicy(2,{...f.q.policy().value,minDelaySeconds:600,maxDelaySeconds:600});const q=new AndroidQueue(f.store,()=>600),bAt='2026-10-08T05:05:00.000Z',second=q.claim('REDMI01',bAt)!;
  q.beginSubmission(second,'attempt-B',()=>true,bAt);const proofB=f.commit('pkg-2');proofB.verifiedAt=bAt;f.store.db.prepare("UPDATE publication_receipts SET json=? WHERE package_id=? AND kind='published'").run(JSON.stringify(proofB),'pkg-2');q.verified(second,proofB,bAt);
  assert.equal(q.deviceState('REDMI01').cooldownSeconds,600);
  const restarted=new AndroidQueue(f.store,()=>{throw Error('attempt A must not resample');}),aAt='2026-10-08T05:20:00.000Z',read=restarted.claimReconciliation('pkg-1',aAt),proofA=f.commit('pkg-1');
  proofA.verifiedAt=aAt;f.store.db.prepare("UPDATE publication_receipts SET json=? WHERE package_id=? AND kind='published'").run(JSON.stringify(proofA),'pkg-1');restarted.verified(read,proofA,aAt);
  assert.equal(restarted.item('pkg-1')!.cooldownSeconds,300);assert.equal(restarted.deviceState('REDMI01').nextEligibleAt,'2026-10-08T05:25:00.000Z');
 }finally{f.close();}
});

test('permanent retirement after acquiring a lease denies post intent without invoking publication grant',()=>{const f=fixture();try{const item=f.candidate(1);f.q.enqueue(item,at);const lease=f.q.claim('REDMI01',at)!;assert.ok(lease);f.store.cache('product-retirement:'+item.shopId+':'+item.itemId,{reason:'copyright'});let intents=0;assert.throws(()=>f.q.beginSubmission(lease,'retired-after-lease',()=>{intents++;return true;},at));assert.equal(intents,0);}finally{f.close();}});


test('queue forecast stays responsive with retained publication history and observes new duplicate receipts',()=>{
 const f=fixture();try{
  const pkg=f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)'),receipt=f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)');
  f.store.db.transaction(()=>{for(let i=0;i<300;i++){
   const id='history-'+i;pkg.run(id,'history-job-'+i,JSON.stringify({id,lineage:{dailySetId:'old-day'},caption:'x'.repeat(8192)}));
   receipt.run('history-proof-'+i,id,'submitted',JSON.stringify({packageId:id,accountId:'history-account',shopId:'1',itemId:String(10000+i),sentAt:'2026-10-07T05:00:00.000Z'}));
  }})();
  for(let i=1;i<=12;i++)f.q.enqueue(f.candidate(i),at);
  let usageReads=0;const usage=f.q.dailyUsageByAccount.bind(f.q);f.q.dailyUsageByAccount=(...args)=>{usageReads++;return usage(...args);};
  const start=performance.now(),order=f.q.forecast(at).map(p=>p.packageId),elapsed=performance.now()-start;
  assert.deepEqual(order,Array.from({length:12},(_,i)=>'pkg-'+(i+1)));
  assert.equal(usageReads,1,'one projection reads retained usage once, independent of its length');
  assert.ok(elapsed<1500,'forecast exceeded 1500ms with 300 retained receipts: '+Math.round(elapsed)+'ms');
  assert.equal(f.q.item('pkg-1')!.state,'READY');assert.equal(f.q.deviceState('REDMI01').lease,null);
  pkg.run('matching-history','matching-job',JSON.stringify({id:'matching-history',lineage:{dailySetId:'daily-01'}}));
  receipt.run('new-proof','matching-history','submitted',JSON.stringify({packageId:'matching-history',accountId:f.candidate(1).accountId,shopId:'1',itemId:'1',sentAt:at}));
  assert.equal(f.q.forecast(at).some(p=>p.packageId==='pkg-1'),false,'next projection must see newly committed duplicate proof');
  assert.equal(f.q.claim('REDMI01',at)?.packageId,'pkg-2','claim applies the same fresh duplicate fence');
 }finally{f.close();}
});

test('forecast usage is local to one call and actual claim checks newly committed quota',()=>{
 const f=fixture();try{
  f.q.setPolicy(f.q.policy().revision,{...f.q.policy().value,dailyLimit:2});
  for(let i=1;i<=3;i++)f.q.enqueue(f.candidate(i),at);
  assert.deepEqual(f.q.forecast(at).map(p=>p.packageId),['pkg-1','pkg-2']);
  const insert=f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)'),accountId=f.candidate(1).accountId;
  insert.run('daily-one','daily-one','submitted',JSON.stringify({packageId:'daily-one',accountId,sentAt:at}));
  assert.deepEqual(f.q.forecast(at).map(p=>p.packageId),['pkg-1'],'next call sees the first durable receipt');
  insert.run('daily-two','daily-two','submitted',JSON.stringify({packageId:'daily-two',accountId,sentAt:at}));
  assert.equal(f.q.claim('REDMI01',at),null,'claim must not reuse the earlier projection quota');
  assert.deepEqual(f.q.forecast(at),[]);
  assert.equal(f.q.deviceState('REDMI01').lease,null);
  assert(f.q.items().every(p=>p.state==='READY'));
 }finally{f.close();}
});

test('publication duplicate fence requires matching account, product and package cohort for either receipt kind',()=>{
 for(const kind of ['submitted','published'])for(const mismatch of ['none','account','shop','item','cohort','missing-package']){
  const f=fixture();try{
   const candidate=f.candidate(1),id='previous-package';
   if(mismatch!=='missing-package')f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run(id,'previous-job',JSON.stringify({id,lineage:{dailySetId:mismatch==='cohort'?'other-day':candidate.dailySetId}}));
   f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('previous-receipt',id,kind,JSON.stringify({packageId:id,accountId:mismatch==='account'?'other-account':candidate.accountId,shopId:mismatch==='shop'?'other-shop':candidate.shopId,itemId:mismatch==='item'?'other-item':candidate.itemId,sentAt:at,verifiedAt:at}));
   if(mismatch==='none')assert.throws(()=>f.q.enqueue(candidate,at),/already published/);
   else assert.equal(f.q.enqueue(candidate,at).state,'READY',kind+': '+mismatch);
  }finally{f.close();}
 }
});


test('today completion admits only frozen real queued IDs after 23 and survives restart',()=>{const f=fixture();try{f.q.enqueue(f.candidate(901),at);f.q.enqueue(f.candidate(902,2),at);const grant=f.q.setCompletionWindow(1,{localDate:'2026-10-08',packageIds:['pkg-901']},outside);assert.equal(grant.value?.expiresAt,'2026-10-08T17:00:00.000Z');assert.equal(new AndroidQueue(f.store).claim('POCO02',outside),null);const lease=new AndroidQueue(f.store).claim('REDMI01',outside)!;assert.equal(lease.completionWindowRevision,2);let intents=0;f.q.beginSubmission(lease,'real-completion',()=>{intents++;return true;},outside);assert.equal(intents,1);assert.equal(f.q.policy().value.endHour,23);assert.equal(f.q.testWindow().value,null);}finally{f.close();}});

test('today completion expiry, revoke and replacement fence the pre-Post intent and never authorize tomorrow',()=>{for(const mode of ['expiry','revoke','replacement']){const f=fixture();try{f.q.enqueue(f.candidate(903),at);f.q.setCompletionWindow(1,{localDate:'2026-10-08',packageIds:['pkg-903']},outside);const lease=f.q.claim('REDMI01',mode==='expiry'?'2026-10-08T16:59:00.000Z':outside)!;if(mode==='revoke')f.q.setCompletionWindow(2,null,outside);if(mode==='replacement')f.q.setCompletionWindow(2,{localDate:'2026-10-08',packageIds:['pkg-903']},outside);let intents=0;assert.throws(()=>f.q.beginSubmission(lease,'must-not-post',()=>{intents++;return true;},mode==='expiry'?'2026-10-08T17:00:00.000Z':outside),/eligibility/);assert.equal(intents,0);assert.equal(f.q.item('pkg-903')!.attemptId,null);}finally{f.close();}}const f=fixture();try{f.q.enqueue(f.candidate(904),at);f.q.setCompletionWindow(1,{localDate:'2026-10-08',packageIds:['pkg-904']},outside);assert.equal(f.q.claim('REDMI01','2026-10-08T17:00:00.000Z'),null);assert.equal(f.q.claim('REDMI01','2026-10-09T16:10:00.000Z'),null);}finally{f.close();}});

test('today completion rejects other dates, attempted, sent, suppressed, stale or unqueued work',()=>{const f=fixture();try{f.q.enqueue(f.candidate(905),at);for(const value of [{localDate:'2026-10-07',packageIds:['pkg-905']},{localDate:'2026-10-08',packageIds:['missing']},{localDate:'2026-10-08',packageIds:['pkg-905','pkg-905']},{localDate:'2026-10-08',packageIds:['pkg-905'],expiresAt:'2026-10-10T00:00:00.000Z'}])assert.throws(()=>f.q.setCompletionWindow(1,value,outside));for(const state of ['UNCERTAIN','SENT','SUPPRESSED','BLOCKED']){f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(state,JSON.stringify({...f.q.item('pkg-905'),state}),'pkg-905');assert.throws(()=>f.q.setCompletionWindow(1,{localDate:'2026-10-08',packageIds:['pkg-905']},outside));}assert.equal(f.q.completionWindow().value,null);}finally{f.close();}});

test('today completion retains manual stop, device pause and account daily quota fences',()=>{for(const mode of ['off','paused','quota']){const f=fixture();try{f.q.enqueue(f.candidate(906),at);f.q.setCompletionWindow(1,{localDate:'2026-10-08',packageIds:['pkg-906']},outside);if(mode==='off')f.q.setPolicy(f.q.policy().revision,{...f.q.policy().value,publishingEnabled:false});if(mode==='paused'){const d=f.q.devices()[0]!;f.q.putDevice(d.revision,{...d.value,paused:true});}if(mode==='quota')f.q.dailyUsage=()=>20;assert.equal(f.q.claim('REDMI01',outside),null);}finally{f.close();}}});

test('abandoned uncertain upload closes locally without erasing receipts or blocking its account',()=>{const f=fixture();try{f.q.enqueue(f.candidate(951),at);f.q.enqueue(f.candidate(952),at);const lease=f.q.claim('REDMI01',at)!;f.q.beginSubmission(lease,'abandoned-attempt',()=>{f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('abandoned-intent','pkg-951','uncertain',JSON.stringify({packageId:'pkg-951',attemptId:'abandoned-attempt'}));return true;},at);f.q.fail(lease,'runtime stopped',at);const item=f.q.item('pkg-951')!,receipts=f.store.db.prepare('SELECT * FROM publication_receipts ORDER BY id').all();assert.equal(f.q.claim('REDMI01',at),null);const finalize=Reflect.get(f.q,'finalizeUnacknowledged');assert.equal(typeof finalize,'function','restart must finalize abandoned uncertain outcome');finalize.call(f.q,item.packageId,item.updatedAt,'ไม่พบหลักฐานรับคำสั่ง · ไม่ส่งซ้ำ',at);assert.equal(f.q.item(item.packageId)!.state,'FAILED');assert.equal(f.q.item(item.packageId)!.attemptId,'abandoned-attempt');assert.deepEqual(f.store.db.prepare('SELECT * FROM publication_receipts ORDER BY id').all(),receipts);assert.equal(f.q.claim('REDMI01','2026-10-08T05:16:00.000Z')?.packageId,'pkg-952');}finally{f.close();}});

test('unknown finalization rejects success, active ownership, mismatched evidence and stale revision',()=>{for(const guard of ['submitted','published','lease','mismatch','stale']){const f=fixture();try{f.q.enqueue(f.candidate(961),at);const lease=f.q.claim('REDMI01',at)!;f.q.beginSubmission(lease,'intent-961',()=>{f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('intent-961','pkg-961','uncertain',JSON.stringify({attemptId:guard==='mismatch'?'other':'intent-961'}));return true;},at);if(guard!=='lease')f.q.fail(lease,'interruption',at);if(['submitted','published'].includes(guard))f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('success-961','pkg-961',guard,'{}');const before=f.q.item('pkg-961'),phone=new UploadRecovery(f.store).phone('REDMI01');assert.throws(()=>f.q.finalizeUnacknowledged('pkg-961',guard==='stale'?'old':before!.updatedAt,'unknown',at));assert.deepEqual(f.q.item('pkg-961'),before);assert.deepEqual(new UploadRecovery(f.store).phone('REDMI01'),phone);}finally{f.close();}}});
