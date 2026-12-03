import {seedCapabilities} from './helpers/android-capability-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {DEFAULT_ANDROID_POLICY,type QueueCandidate,type AndroidLease} from '../src/android/contracts.js';
import type {SubmissionReceipt} from '../src/content/delivery.js';
const start='2026-10-11T05:00:00.000Z',plus=(n:number)=>new Date(Date.parse(start)+n*300000).toISOString();
function fixture(){const f=contentFixture(),q=new AndroidQueue(f.store,()=>300);for(const [serial,port] of [['PHONE1',8241],['PHONE2',8242]] as const)q.putDevice(0,{serial,name:serial,systemPort:port,paused:false});for(const [i,c] of f.store.channels().entries()){const serial=i===2?'PHONE2':'PHONE1',accountId='rotate-'+i;f.store.putChannel({...c,deviceId:serial,publishingAccountId:accountId,revision:c.revision+1});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial,accountId,order:i===2?1:i+1,enabled:true,paused:false});f.store.cache('device-inspection:'+serial,{inspection:{shopee:{version:'fixture'}}});f.store.cache('android-switch-evidence:'+serial+':'+accountId,{serial,accountId,version:'fixture'});f.store.cache('account-proof:'+serial+':'+accountId,{serial,accountId,switchingVerified:true});}seedCapabilities(f.store,q);q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true,dailyLimit:50});
const add=(channel:number,n:number,at=start)=>{const b=q.bindings()[channel]!.value;const c:QueueCandidate={packageId:'rot-'+channel+'-'+n,sourceHash:'a'.repeat(64),channelId:b.channelId,channelRevision:b.channelRevision,serial:b.serial,accountId:b.accountId,dailySetId:'rotation-day-'+at.slice(0,10),localDate:new Date(Date.parse(at)+7*3600000).toISOString().slice(0,10),shopId:'1',itemId:String(n),videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:n};return q.enqueue(c,at);};
const sent=(owner:AndroidQueue,lease:AndroidLease,at:string)=>{owner.beginSubmission(lease,'attempt-'+lease.packageId,()=>true,at);const p=owner.item(lease.packageId)!,r:SubmissionReceipt={publicationKey:'submission-'+p.packageId,packageId:p.packageId,channelId:p.channelId,accountId:p.accountId,serial:p.serial,shopId:p.shopId,itemId:p.itemId,attemptId:p.attemptId!,status:'SENT',sentAt:at,evidence:['fixture-only']};f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(r.publicationKey,p.packageId,'submitted',JSON.stringify(r));owner.sent(r,at);return r;};return {...f,q,add,sent};}

test('all finite turn sizes rotate at committed submission count and wrap back',()=>{for(const size of [5,10,15,20,25,30,35,40,45,49]){const f=fixture();try{if(size===49){f.q.setUploadOrder(1,{batchSize:50});assert.equal(f.q.uploadOrder().value.batchSize,50);continue;}f.q.setUploadOrder(1,{batchSize:size});for(let i=1;i<=size+1;i++){f.add(0,i);f.add(1,100+i);}for(let i=0;i<size*2;i++){const l=f.q.claim('PHONE1',plus(i))!;assert.ok(l);assert.equal(f.q.item(l.packageId)!.channelId,f.q.bindings()[i<size?0:1]!.value.channelId);f.sent(f.q,l,plus(i));}assert.equal(f.q.claim('PHONE1',plus(size*2))!.packageId,'rot-0-'+(size+1));}finally{f.close();}}});
test('default drains channel, finite shortage advances and new arrivals do not interrupt the next channel',()=>{for(const mode of [null,5]){const f=fixture();try{assert.deepEqual(f.q.uploadOrder(),{revision:1,value:{batchSize:null}});if(mode)f.q.setUploadOrder(1,{batchSize:mode});for(let i=1;i<=3;i++)f.add(0,i);for(let i=10;i<=16;i++)f.add(1,i);for(let i=0;i<3;i++)f.sent(f.q,f.q.claim('PHONE1',plus(i))!,plus(i));const l=f.q.claim('PHONE1',plus(3))!;assert.equal(l.packageId,'rot-1-10');f.sent(f.q,l,plus(3));f.add(0,30,plus(3));assert.equal(f.q.claim('PHONE1',plus(4))!.packageId,'rot-1-11');assert.equal(f.q.deviceState('PHONE1').completedInTurn,1);}finally{f.close();}}});
test('turn state survives restart, preview does not write, duplicate receipt cannot advance twice',()=>{const f=fixture();try{f.q.setUploadOrder(1,{batchSize:5});for(let i=1;i<=6;i++)f.add(0,i);f.add(1,20);let receipt:SubmissionReceipt;for(let i=0;i<3;i++)receipt=f.sent(f.q,f.q.claim('PHONE1',plus(i))!,plus(i));const restarted=new AndroidQueue(f.store,()=>300),before=f.store.db.prepare('SELECT total_changes() AS n').get();const preview=restarted.uploadProgress('PHONE1',plus(3));assert.equal(preview.completedInTurn,3);assert.equal(preview.nextPackageId,'rot-0-4');assert.deepEqual(f.store.db.prepare('SELECT total_changes() AS n').get(),before);restarted.sent(receipt!,plus(3));assert.equal(restarted.deviceState('PHONE1').completedInTurn,3);for(let i=3;i<5;i++)f.sent(restarted,restarted.claim('PHONE1',plus(i))!,plus(i));assert.equal(restarted.claim('PHONE1',plus(5))!.packageId,'rot-1-20');}finally{f.close();}});
test('order change is revision checked, keeps active lease and starts a new turn at the next claim',()=>{const f=fixture();try{f.add(0,1);f.add(0,2);const l=f.q.claim('PHONE1',start)!;f.q.setUploadOrder(1,{batchSize:5});assert.equal(f.q.deviceState('PHONE1').lease?.token,l.token);assert.throws(()=>f.q.setUploadOrder(1,{batchSize:10}),/revision/);for(const batchSize of [1,6,55,'5'])assert.throws(()=>f.q.setUploadOrder(2,{batchSize}));f.sent(f.q,l,start);assert.equal(f.q.uploadProgress('PHONE1',plus(1)).completedInTurn,0);const next=f.q.claim('PHONE1',plus(1))!;assert.equal(next.packageId,'rot-0-2');f.sent(f.q,next,plus(1));assert.equal(f.q.deviceState('PHONE1').completedInTurn,1);}finally{f.close();}});
test('phones run independently; cap, pause, unknown and pre-Post failures do not become successful turns',()=>{const f=fixture();try{f.q.setUploadOrder(1,{batchSize:35});f.q.setPolicy(2,{...f.q.policy().value,dailyLimit:2});for(let i=1;i<=4;i++)f.add(0,i);f.add(1,20);f.add(2,30);const other=f.q.claim('PHONE2',start)!;assert.equal(other.packageId,'rot-2-30');for(let i=0;i<2;i++)f.sent(f.q,f.q.claim('PHONE1',plus(i))!,plus(i));assert.equal(f.q.claim('PHONE1',plus(2))!.packageId,'rot-1-20');assert.equal(f.q.deviceState('PHONE2').completedInTurn,0);f.q.fail(other,'pre-Post failure',start);assert.equal(f.q.deviceState('PHONE2').completedInTurn,0);}finally{f.close();}});
test('paused channel is skipped; no eligible work, cooldown and hours still prevent claims',()=>{const f=fixture();try{f.q.setUploadOrder(1,{batchSize:5});f.add(0,1);f.add(1,20);const b=f.q.bindings()[0]!;f.q.putBinding(b.revision,{...b.value,paused:true});const l=f.q.claim('PHONE1',start)!;assert.equal(l.packageId,'rot-1-20');f.sent(f.q,l,start);assert.equal(f.q.claim('PHONE1',new Date(Date.parse(start)+1000).toISOString()),null);assert.equal(f.q.claim('PHONE1',plus(1)),null);assert.equal(f.q.claim('PHONE1','2026-10-11T16:00:00.000Z'),null);const d=f.q.devices()[0]!;f.q.putDevice(d.revision,{...d.value,paused:true});assert.equal(f.q.claim('PHONE1',plus(2)),null);}finally{f.close();}});
test('Bangkok midnight resets channel/count, retains cooldown and requires current-day admission',()=>{const f=fixture();try{f.q.setUploadOrder(1,{batchSize:5});f.add(1,20);f.sent(f.q,f.q.claim('PHONE1',start)!,start);const tomorrow='2026-10-11T22:00:00.000Z';f.add(0,40,tomorrow);f.add(1,50,tomorrow);const restarted=new AndroidQueue(f.store,()=>300);assert.equal(restarted.uploadProgress('PHONE1',tomorrow).completedInTurn,0);assert.equal(restarted.claim('PHONE1',tomorrow)!.packageId,'rot-0-40');assert.equal(restarted.deviceState('PHONE1').completedInTurn,0);}finally{f.close();}});
test('unknown intent blocks its account without counting, and malformed order fails closed',()=>{const f=fixture();try{f.q.setUploadOrder(1,{batchSize:5});f.add(0,1);f.add(0,2);f.add(1,20);const l=f.q.claim('PHONE1',start)!;f.q.beginSubmission(l,'unknown-once',()=>true,start);f.q.fail(l,'unknown after Post',start);assert.equal(f.q.deviceState('PHONE1').completedInTurn,0);assert.equal(f.q.claim('PHONE1',plus(1))!.packageId,'rot-1-20');assert.equal(f.q.item('rot-0-1')!.state,'UNCERTAIN');f.store.cache('android-upload-order',{revision:2,value:{batchSize:4}});assert.throws(()=>f.q.uploadOrder());}finally{f.close();}});

test('next channel means the next distinct turn, not the next clip in the current channel',()=>{
 const f=fixture();try{
  f.q.setUploadOrder(1,{batchSize:5});
  for(let i=1;i<=6;i++)f.add(0,i);
  f.add(1,20);f.add(2,30);
  f.sent(f.q,f.q.claim('PHONE1',start)!,start);
  const before=f.store.db.prepare('SELECT total_changes() AS n').get(),p=f.q.uploadProgress('PHONE1',plus(1));
  assert.equal(p.currentChannel,'channel-01');
  assert.equal(p.nextChannel,'channel-01','immediate next clip still belongs to the current turn');
  // Before the fix the UI used nextChannel for this label.
  assert.equal(p.nextTurnChannel,'channel-02');
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() AS n').get(),before,'preview must not write');
  for(let i=1;i<5;i++)f.sent(f.q,f.q.claim('PHONE1',plus(i))!,plus(i));
  assert.equal(f.q.item(f.q.claim('PHONE1',plus(5))!.packageId)!.channelId,'channel-02');
 }finally{f.close();}
});

test('next-turn preview handles an in-flight boundary, drain mode, unavailable channels and one-phone scope',()=>{
 for(const mode of [5,null]){const f=fixture();try{
  if(mode)f.q.setUploadOrder(1,{batchSize:mode});
  for(let i=1;i<=5;i++)f.add(0,i);
  f.add(1,20);f.add(2,30);
  for(let i=0;i<4;i++)f.sent(f.q,f.q.claim('PHONE1',plus(i))!,plus(i));
  const lease=f.q.claim('PHONE1',plus(4))!,state=structuredClone(f.q.deviceState('PHONE1')),changes=f.store.db.prepare('SELECT total_changes() AS n').get();
  assert.equal(f.q.uploadProgress('PHONE1',plus(4)).nextTurnChannel,'channel-02');
  assert.deepEqual(f.q.deviceState('PHONE1'),state);assert.deepEqual(f.store.db.prepare('SELECT total_changes() AS n').get(),changes);
  const binding=f.q.bindings()[1]!;f.q.putBinding(binding.revision,{...binding.value,paused:true});
  assert.equal(f.q.uploadProgress('PHONE1',plus(4)).nextTurnChannel,null,'must not substitute the other phone or paused channel');
  f.q.putBinding(binding.revision+1,binding.value);
  f.q.beginSubmission(lease,'unknown-next-turn',()=>true,plus(4));f.q.fail(lease,'unknown',plus(4));
  assert.equal(f.q.uploadProgress('PHONE1',plus(5)).nextTurnChannel,'channel-02');
 }finally{f.close();}}
});

test('next-turn preview does not invent work after exhaustion, midnight or quota',()=>{
 const f=fixture();try{
  f.q.setUploadOrder(1,{batchSize:5});f.add(0,1);f.add(0,2);f.add(1,20);
  f.sent(f.q,f.q.claim('PHONE1',start)!,start);
  f.q.setPolicy(2,{...f.q.policy().value,dailyLimit:1});
  assert.equal(f.q.uploadProgress('PHONE1',plus(1)).nextTurnChannel,'channel-02');
  f.sent(f.q,f.q.claim('PHONE1',plus(1))!,plus(1));
  assert.equal(f.q.uploadProgress('PHONE1',plus(2)).nextTurnChannel,null);
  assert.equal(f.q.uploadProgress('PHONE1','2026-10-12T05:00:00.000Z').nextTurnChannel,null);
 }finally{f.close();}
});

test('next-turn projection follows the new revision without replacing an active lease',()=>{
 const f=fixture();try{
  f.q.setUploadOrder(1,{batchSize:5});for(let i=1;i<=12;i++)f.add(0,i);f.add(1,30);
  for(let i=0;i<4;i++)f.sent(f.q,f.q.claim('PHONE1',plus(i))!,plus(i));
  const lease=f.q.claim('PHONE1',plus(4))!;
  f.q.setUploadOrder(2,{batchSize:10});
  const before=structuredClone(f.q.deviceState('PHONE1')),changes=f.store.db.prepare('SELECT total_changes() AS n').get();
  const preview=f.q.uploadProgress('PHONE1',plus(4));
  assert.equal(preview.completedInTurn,0);assert.equal(preview.nextTurnChannel,'channel-02');
  assert.deepEqual(f.q.deviceState('PHONE1'),before);assert.equal(before.lease!.token,lease.token);
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() AS n').get(),changes);
 }finally{f.close();}
});
