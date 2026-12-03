import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {seedCapabilities} from './helpers/android-capability-fixture.js';
import {AndroidQueue} from '../src/android/queue.js';
import {DEFAULT_ANDROID_POLICY} from '../src/android/contracts.js';
import type {AndroidCoordinator} from '../src/android/coordinator.js';
import type {AndroidPublisher} from '../src/android/publisher.js';
import {DEFAULT_ENGAGEMENT_POLICY,readEngagementPolicy,writeEngagementPolicy} from '../src/android/engagement-policy.js';
import {EngagementLedger,engagementClipId} from '../src/android/engagement.js';
import {requireSafeScreen} from '../src/android/screen.js';
import {EngagementSchedule} from '../src/android/engagement-scheduler.js';
import {EngagementRunner,returnToEngagementVideo,seekEngagementCard} from '../src/android/engagement-runner.js';
import type {AppiumSession} from '../src/android/appium.js';
import type {PublicationReceipt,SubmissionReceipt} from '../src/content/delivery.js';

function fixture(){
 const f=contentFixture(),queue=new AndroidQueue(f.store),serial='ENGAGEMENT_RUNNER_PHONE',accountId='engagement_runner';
 queue.putDevice(0,{serial,name:'fixture',systemPort:8261,paused:false});
 const channel=f.store.channels()[0]!,configured={...channel,deviceId:serial,publishingAccountId:accountId,revision:channel.revision+1};
 f.store.putChannel(configured);
 queue.putBinding(0,{channelId:configured.id,channelRevision:configured.revision,serial,accountId,order:1,enabled:true,paused:false});
 f.store.cache('device-inspection:'+serial,{inspection:{shopee:{version:'fixture-v1'}}});
 f.store.cache(`android-switch-evidence:${serial}:${accountId}`,{serial,accountId,version:'fixture-v1'});
 f.store.cache(`account-proof:${serial}:${accountId}`,{serial,accountId,switchingVerified:true});
 seedCapabilities(f.store,queue);
 return {...f,queue,serial,accountId,channel:configured};
}

function cooldown(f:ReturnType<typeof fixture>,verified:boolean,at:string){
 f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true,minDelaySeconds:60,maxDelaySeconds:300});
 writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'betweenUploads'});
 const day=new Date(Date.parse(at)+7*3600000).toISOString().slice(0,10);
 const queued=f.queue.enqueue({packageId:'between-fixture',sourceHash:'a'.repeat(64),channelId:f.channel.id,channelRevision:f.channel.revision,serial:f.serial,accountId:f.accountId,dailySetId:'fixture-day',localDate:day,shopId:'1',itemId:'8',videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:1},at);
 const item={...queued,state:verified?'VERIFIED':'SENT',attemptId:'between-attempt',cooldownSeconds:180};
 f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(item.state,JSON.stringify(item),item.packageId);
 const state={...f.queue.deviceState(f.serial),cooldownToken:item.attemptId,cooldownSeconds:180,nextEligibleAt:new Date(Date.parse(at)+180000).toISOString()};
 f.store.db.prepare('UPDATE android_device_state SET json=? WHERE serial=?').run(JSON.stringify(state),f.serial);
 const submitted:SubmissionReceipt={publicationKey:'proof',packageId:item.packageId,channelId:item.channelId,serial:f.serial,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,attemptId:item.attemptId,status:'SENT',sentAt:at,evidence:['fixture-only']};
 f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('submitted',item.packageId,'submitted',JSON.stringify(submitted));
 if(verified){
  const proof:PublicationReceipt={publicationKey:submitted.publicationKey,packageId:item.packageId,channelId:item.channelId,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,postId:'123',postUrl:'https://shopee.co.th/video?contentId=123',evidence:['fixture-only'],verifiedAt:at};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('published',item.packageId,'published',JSON.stringify(proof));
 }
}

test('off mode never starts a phone session',async()=>{
 const f=fixture();
 try{
  let opened=0;
  const coordinator={isBusy:()=>false,withPhone:async()=>{opened++;}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,{} as AndroidPublisher,()=>{});
  runner.tick();await runner.stop();
  assert.equal(opened,0);
 }finally{f.close();}
});

test('committed SENT upload cooldown starts between-upload engagement without requiring a published receipt or copyPostId',async()=>{
 const f=fixture(),at=new Date().toISOString();
 try{
  cooldown(f,false,at);
  let opened=0;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,_callback:unknown,_lease:unknown,_before:unknown,options:{engagement?:boolean;check?:()=>void})=>{
   opened++;options.check!();
   const policy=readEngagementPolicy(f.store);writeEngagementPolicy(f.store,policy.revision,{...policy.value,mode:'off'});
   options.check!();
  }} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,{} as AndroidPublisher,()=>{});
  runner.tick(at);await new Promise(resolve=>setImmediate(resolve));await runner.stop();
  assert.equal(opened,1);
  assert.equal(runner.status(f.serial)?.state,'WAITING');
 }finally{f.close();}
});

test('verified between-upload run takes engagement ownership and stops when mode changes',async()=>{
 const f=fixture(),at=new Date().toISOString();
 try{
  cooldown(f,true,at);
  let engagementOwner=false,fenceInterrupted=false;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,_callback:unknown,_lease:unknown,_before:unknown,options:{engagement?:boolean;check?:()=>void})=>{
   engagementOwner=options.engagement===true;options.check!();
   const policy=readEngagementPolicy(f.store);writeEngagementPolicy(f.store,policy.revision,{...policy.value,mode:'off'});
   try{options.check!();}catch(error){fenceInterrupted=true;throw error;}
  }} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,{} as AndroidPublisher,()=>{});
  runner.tick(at);await new Promise(resolve=>setImmediate(resolve));await runner.stop();
  assert.equal(engagementOwner,true);assert.equal(fenceInterrupted,true);
  assert.equal(runner.status(f.serial)?.state,'WAITING');
 }finally{f.close();}
});

test('between-upload visits the latest post and skips predecessor when only one clip exists on the profile',async()=>{
 const f=fixture(),at=new Date(Date.now()-88000).toISOString();
 try{
  cooldown(f,true,at);
  let screen='profile',taps=0,likes=0,copyCalls=0;
  const profile=()=>`<node text="ชื่อผู้ใช้: ${f.accountId}"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/>`;
  const video=()=>`<node text="@${f.accountId}"/><node content-desc="click video share icon"/><node resource-id="like btn" content-desc="unlike vide"/><node content-desc="click video comment_icon" bounds="[600,500][700,600]"/>`;
  const phone={device:{serial:f.serial},activate:async()=>{},snapshot:async()=>({xml:screen==='profile'?profile():video(),png:Buffer.alloc(0)}),source:async()=>screen==='profile'?profile():video(),tap:async()=>{taps++;screen='video';},doubleTap:async()=>{likes++;},back:async()=>{screen='profile';}} as unknown as AppiumSession;
  const publisher={videoProfile:async()=>{screen='profile';},copyPostId:async()=>{copyCalls++;return {id:'123',url:'https://shopee.co.th/video?contentId=123'};}} as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>,_lease:unknown,_before:unknown,options:{check?:()=>void})=>{options.check!();await callback(phone);}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  runner.tick(new Date().toISOString());
  await new Promise(resolve=>setTimeout(resolve,2500));await runner.stop();
  assert.equal(taps,1);assert.equal(likes,0,'an existing heart must not be toggled');assert.equal(copyCalls,0);
  assert.match(runner.status(f.serial)?.message??'',/ข้ามคลิปก่อนหน้า/);
  assert.equal(f.store.cached('android-engagement:cooldown:'+f.serial),'between-attempt');
 }finally{f.close();}
});

test('between-upload never reacts when the visible video account conflicts with the bound channel',async()=>{
 const f=fixture(),at=new Date(Date.now()-1000).toISOString();
 try{
  cooldown(f,true,at);
  let screen='profile',likes=0,copyCalls=0;
  const profile=()=>`<node text="ชื่อผู้ใช้: ${f.accountId}"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/>`;
  const video=()=>`<node text="@other_account"/><node content-desc="click video share icon"/>`;
  const phone={device:{serial:f.serial},activate:async()=>{},source:async()=>screen==='profile'?profile():video(),snapshot:async()=>({xml:screen==='profile'?profile():video(),png:Buffer.alloc(0)}),tap:async()=>{screen='video';},doubleTap:async()=>{likes++;},back:async()=>{screen='profile';}} as unknown as AppiumSession;
  const publisher={videoProfile:async()=>{screen='profile';},copyPostId:async()=>{copyCalls++;return {id:'999',url:'https://shopee.co.th/video?contentId=999'};}} as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>,_lease:unknown,_before:unknown,options:{check?:()=>void})=>{options.check!();await callback(phone);}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  runner.tick(new Date().toISOString());await new Promise(resolve=>setImmediate(resolve));await runner.stop();
  assert.equal(likes,0);assert.equal(copyCalls,0);
  assert.equal(runner.status(f.serial)?.state,'NEEDS_ACTION');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM meta_cache WHERE key LIKE 'android-engagement:heart:%'").get() && (f.store.db.prepare("SELECT count(*) n FROM meta_cache WHERE key LIKE 'android-engagement:heart:%'").get() as {n:number}).n,0);
 }finally{f.close();}
});

test('an unverified return pauses the device before releasing the native owner',async()=>{
 const f=fixture(),at=new Date(Date.now()-1000).toISOString();
 try{
  cooldown(f,true,at);
  let pausedWhileOwned=false;
  const phone={device:{serial:f.serial},source:async()=>{throw Error('fixture park failure');}} as unknown as AppiumSession;
  const publisher={videoProfile:async()=>{throw Error('fixture open failure');}} as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>)=>{
   try{await callback(phone);}finally{pausedWhileOwned=f.queue.devices().find(device=>device.value.serial===f.serial)?.value.paused===true;}
  }} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  runner.tick(new Date().toISOString());await new Promise(resolve=>setImmediate(resolve));await runner.stop();
  assert.equal(pausedWhileOwned,true);
  assert.equal(runner.status(f.serial)?.state,'NEEDS_ACTION');
 }finally{f.close();}
});

test('a newly admitted upload interrupts the native session at its command fence',async()=>{
 const f=fixture(),at=new Date().toISOString();
 try{
  f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true});
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59'});
  let engagementOwner=false,fenceInterrupted=false;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,_callback:unknown,_lease:unknown,_before:unknown,options:{engagement?:boolean;check?:()=>void})=>{
   engagementOwner=options.engagement===true;
   options.check!();
   const day=new Date(Date.parse(at)+7*3600000).toISOString().slice(0,10);
   f.queue.enqueue({packageId:'late-upload',sourceHash:'a'.repeat(64),channelId:f.channel.id,channelRevision:f.channel.revision,serial:f.serial,accountId:f.accountId,dailySetId:'fixture-day',localDate:day,shopId:'1',itemId:'2',videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:1},at);
   f.store.cache('android-test-window',{revision:2,value:{packageIds:['late-upload'],createdAt:at,localDate:day,expiresAt:new Date(Date.parse(at)+600000).toISOString()}});
   try{options.check!();}catch(error){fenceInterrupted=true;throw error;}
  }} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,{} as AndroidPublisher,()=>{});
  runner.tick(at);await new Promise(resolve=>setImmediate(resolve));await runner.stop();
  assert.equal(engagementOwner,true);
  assert.equal(fenceInterrupted,true);
  assert.equal(runner.status(f.serial)?.state,'WAITING');
  assert.equal(f.queue.item('late-upload')?.state,'READY');
 }finally{f.close();}
});

test('an unknown heart action blocks a new phone session rather than repeating it',async()=>{
 const f=fixture();
 try{
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59'});
  f.store.cache('android-engagement:heart:fixture',{accountId:f.accountId,state:'PENDING'});
  let opened=0;
  const coordinator={isBusy:()=>false,withPhone:async()=>{opened++;}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,{} as AndroidPublisher,()=>{});
  runner.tick();await runner.stop();
  assert.equal(opened,0);
  assert.equal(runner.status(f.serial)?.state,'NEEDS_ACTION');
 }finally{f.close();}
});

test('CAPTCHA pauses only the affected phone and records a hold',async()=>{
 const f=fixture();
 try{
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59'});
  const coordinator={isBusy:()=>false,withPhone:async()=>{throw Error('ต้องจัดการ CAPTCHA/OTP/ล็อกอินบนโทรศัพท์');}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,{} as AndroidPublisher,()=>{});
  runner.tick();await new Promise(resolve=>setImmediate(resolve));await runner.stop();
  assert.equal(runner.status(f.serial)?.state,'NEEDS_ACTION');
  assert.equal(f.queue.devices().find(device=>device.value.serial===f.serial)?.value.paused,true);
 }finally{f.close();}
});

test('pre-action USB disconnect keeps the phone in WAITING instead of NEEDS_ACTION',async()=>{
 const f=fixture();
 try{
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59'});
  const coordinator={isBusy:()=>false,withPhone:async()=>{throw Error('Android device disconnected: '+f.serial);}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,{} as AndroidPublisher,()=>{});
  runner.tick();await new Promise(resolve=>setImmediate(resolve));await runner.stop();
  assert.equal(runner.status(f.serial)?.state,'WAITING');
  assert.equal(runner.status(f.serial)?.message,'รอเชื่อมต่อ USB ของโทรศัพท์');
  assert.equal(f.queue.devices().find(device=>device.value.serial===f.serial)?.value.paused,false);
 }finally{f.close();}
});

test('return from comment handles keyboard, editor and list while checking each screen',async()=>{
 let backCount=0;
 const screens=[
  '<node content-desc="click to comment now"/>',
  '<node content-desc="click to comment now"/>',
  '<node content-desc="show the sum of comments"/>',
  '<node text="@account_1"/><node content-desc="click video share icon"/>',
 ];
 const phone={source:async()=>screens[Math.min(backCount,screens.length-1)]!,back:async()=>{backCount++;}} as unknown as AppiumSession;
 await returnToEngagementVideo(phone,'account_1',()=>{});
 assert.equal(backCount,3);
});

test('return from comment stops on CAPTCHA without another back',async()=>{
 let backCount=0;
 const phone={source:async()=>backCount===0?'<node content-desc="click to comment now"/>':'<node text="CAPTCHA"/>',back:async()=>{backCount++;}} as unknown as AppiumSession;
 await assert.rejects(()=>returnToEngagementVideo(phone,'account_1',()=>{}),/CAPTCHA/);
 assert.equal(backCount,1);
});

test('profile pagination checks the next snapshot even when scroll reports false',async()=>{
 const account='account_1',page=(first:number,last:number)=>'<node text="ชื่อผู้ใช้: '+account+'"/>'+Array.from({length:last-first+1},(_,index)=>'<node content-desc="click video '+(first+index)+'" bounds="[0,0][100,100]"/>').join('');
 const pages=[page(0,8),page(0,8),page(9,23)];let position=0,scrolls=0;
 const phone={snapshot:async()=>({xml:pages[position]!,png:Buffer.alloc(0)}),scroll:async()=>{scrolls++;position=Math.min(position+1,pages.length-1);return false;}} as unknown as AppiumSession;
 const publisher={videoProfile:async()=>{}} as unknown as AndroidPublisher;
 assert.equal(await seekEngagementCard(phone,publisher,{serial:'fixture',channelId:'channel',accountId:account},9,()=>{}),true);
 assert.equal(scrolls,2);
});

test('only an explicitly empty profile ends a channel without a previous clip',async()=>{
 const phone={snapshot:async()=>({xml:'<node text="ชื่อผู้ใช้: account_1"/><node text="ยังไม่มีวิดีโอ"/>',png:Buffer.alloc(0)})} as unknown as AppiumSession;
 const publisher={videoProfile:async()=>{}} as unknown as AndroidPublisher,target={serial:'fixture',channelId:'channel',accountId:'account_1'};
 assert.equal(await seekEngagementCard(phone,publisher,target,0,()=>{}),false);
 await assert.rejects(()=>seekEngagementCard(phone,publisher,target,1,()=>{}),/โหลดคลิป/);
});

test('resume requires a fresh account inspection and USB proof and refuses unresolved actions',()=>{
 const f=fixture(),now=new Date(),at=now.toISOString(),old=new Date(now.getTime()-60000).toISOString(),inspectionAt=new Date(now.getTime()-2000).toISOString(),usbAt=new Date(now.getTime()-1000).toISOString();
 try{
  const coordinator={isBusy:()=>false} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,{} as AndroidPublisher,()=>{});
  f.store.cache('android-engagement:runner:'+f.serial,{serial:f.serial,state:'NEEDS_ACTION',message:'fixture',updatedAt:old});
  f.store.cache('device-inspection:'+f.serial,{inspection:{shopee:{version:'fixture-v1'}},proof:{serial:f.serial,accountId:f.accountId,username:f.accountId,verifiedAt:inspectionAt}});
  const revision=f.queue.devices()[0]!.revision;
  assert.throws(()=>runner.resume(f.serial,revision,{connected:false,checkedAt:usbAt},at),/USB/);
  assert.throws(()=>runner.resume(f.serial,revision,{connected:true,checkedAt:old},at),/USB/);
  f.store.cache('android-engagement:heart:pending',{accountId:f.accountId,state:'PENDING'});
  assert.throws(()=>runner.resume(f.serial,revision,{connected:true,checkedAt:usbAt},at),/ค้าง/);
  f.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('android-engagement:heart:pending');
  runner.resume(f.serial,revision,{connected:true,checkedAt:usbAt},at);
  assert.equal(runner.status(f.serial)?.state,'WAITING');
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59'});
  const schedule=new EngagementSchedule(f.service,f.queue);
  schedule.begin(f.serial,f.accountId,at);
  schedule.startChannel(f.serial,f.channel.id,at);
  schedule.deferChannel(f.serial,f.channel.id,'เปิดคลิปไม่สำเร็จ',at);
  f.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('android-engagement:runner:'+f.serial);
  assert.equal(runner.requiresInspection(f.serial,at),true);
  runner.resume(f.serial,revision,{connected:true,checkedAt:usbAt},at);
  assert.equal(runner.requiresInspection(f.serial,at),false);
  f.store.cache('android-engagement:runner:'+f.serial,{serial:f.serial,state:'COMPLETED',message:'ครบช่องที่กำหนดแล้ว',updatedAt:'2026-11-06T12:00:00.000Z'});
  const nextDay=runner.devices('2026-11-07T12:00:00.000Z')[0]!;
  assert.equal(nextDay.state,'WAITING');
  assert.equal(nextDay.message,'พร้อมทำงานตามกำหนดเวลา');
  f.store.cache('android-engagement:runner:'+f.serial,{serial:f.serial,state:'RUNNING',message:'กำลังตรวจคลิปของ '+f.accountId,updatedAt:'2026-11-07T11:58:00.000Z'});
  const staleRunning=runner.devices('2026-11-07T12:00:00.000Z')[0]!;
  assert.equal(staleRunning.state,'WAITING');
  assert.equal(staleRunning.message,'พร้อมทำงานตามกำหนดเวลา');
  f.store.cache('android-engagement:runner:'+f.serial,{serial:f.serial,state:'NEEDS_ACTION',message:'ต้องตรวจเครื่อง',updatedAt:'2026-11-06T12:00:00.000Z'});
  assert.equal(runner.devices('2026-11-07T12:00:00.000Z')[0]!.state,'NEEDS_ACTION');
 }finally{f.close();}
});

test('deferring an unopenable clip leaves its cursor unchanged and lets the next binding start',()=>{
 const f=fixture(),at='2026-11-19T11:30:00.000Z';
 try{
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59'});
  const second={...f.store.channels()[1]!,deviceId:f.serial,publishingAccountId:'another_account',revision:2};
  f.store.putChannel(second);
  f.queue.putBinding(0,{channelId:second.id,channelRevision:second.revision,serial:f.serial,accountId:'another_account',order:2,enabled:true,paused:false});
  const schedule=new EngagementSchedule(f.service,f.queue);
  const first=f.channel.id;
  schedule.begin(f.serial,f.accountId,at);
  schedule.startChannel(f.serial,first,at);
  for(let i=0;i<9;i++)schedule.finishClip(f.serial,first,i,`clip_${i}_verified`,at);
  schedule.deferChannel(f.serial,first,'เปิดคลิปที่ 10 ไม่สำเร็จ',at);
  const continued=schedule.startChannel(f.serial,second.id,at);
  assert.equal(continued.nextCard[first],9);
  assert.equal(continued.started[second.id],at);
  const stored=f.store.cached<Record<string,unknown>>(`android-engagement:schedule:${f.serial}:2026-11-19`);
  assert.ok(stored);
  assert.equal('deferred' in stored,false);
  schedule.clearDeferrals(f.serial,at);
  assert.equal(schedule.startChannel(f.serial,first,at).nextCard[first],9);
 }finally{f.close();}
});

test('between-upload visits both the latest clip and proven predecessor clip across split cooldown windows',async()=>{
 const f=fixture();
 const startMs=Date.now()-30200,at=new Date(startMs).toISOString(),prevAt=new Date(startMs-600000).toISOString(),prevVerifiedAt=new Date(startMs-590000).toISOString();
 try{
  cooldown(f,true,at);
  const state={...f.queue.deviceState(f.serial),cooldownToken:'between-attempt',cooldownSeconds:180,nextEligibleAt:new Date(startMs+62000).toISOString()};
  f.store.db.prepare('UPDATE android_device_state SET json=? WHERE serial=?').run(JSON.stringify(state),f.serial);
  const prevSub:SubmissionReceipt={publicationKey:'prev-proof',packageId:'prev-package',channelId:f.channel.id,serial:f.serial,accountId:f.accountId,shopId:'1',itemId:'7',attemptId:'prev-attempt',status:'SENT',sentAt:prevAt,evidence:['fixture-only']};
  const prevPub:PublicationReceipt={publicationKey:prevSub.publicationKey,packageId:prevSub.packageId,channelId:f.channel.id,accountId:f.accountId,shopId:'1',itemId:'7',postId:'111',postUrl:'https://shopee.co.th/video?contentId=111',evidence:['fixture-only'],verifiedAt:prevVerifiedAt};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('prev-sub',prevSub.packageId,'submitted',JSON.stringify(prevSub));
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('prev-pub',prevPub.packageId,'published',JSON.stringify(prevPub));
  let screen='profile',currentPost='123';const visited:string[]=[];
  const profile=()=>`<node text="ชื่อผู้ใช้: ${f.accountId}"/><node content-desc="click to get back" bounds="[24,84][72,132]"/><node content-desc="click to share" bounds="[576,84][624,132]"/><node content-desc="click to see more options" bounds="[648,84][696,132]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/><node content-desc="click video 1" bounds="[220,100][420,400]" clickable="true"/>`;
  const video=()=>`<node text="@${f.accountId}"/><node content-desc="click video share icon"/><node resource-id="like btn" content-desc="unlike vide"/><node content-desc="click video comment_icon" bounds="[600,500][700,600]"/>`;
  const phone={device:{serial:f.serial},activate:async()=>{},snapshot:async()=>({xml:screen==='profile'?profile():video(),png:Buffer.alloc(0)}),source:async()=>screen==='profile'?profile():video(),tap:async(x:number)=>{currentPost=x>=200?'111':'123';visited.push(currentPost);screen='video';},doubleTap:async()=>{},back:async()=>{screen='profile';}} as unknown as AppiumSession;
  const publisher={videoProfile:async()=>{screen='profile';},copyPostId:async()=>({id:currentPost,url:'https://shopee.co.th/video?contentId='+currentPost})} as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>,_lease:unknown,_before:unknown,options:{check?:()=>void})=>{options.check!();await callback(phone);}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  runner.tick(new Date().toISOString());
  await new Promise(resolve=>setTimeout(resolve,2800));await runner.stop();
  assert.deepEqual(visited,['123','111']);
  assert.match(runner.status(f.serial)?.message??'',/ตรวจคลิปใหม่และคลิปก่อนหน้าแล้ว/);
 }finally{f.close();}
});

test('park and runScheduled accept scrolled video profiles natively and wait for profile settle after back',async()=>{
 const f=fixture(),at=new Date(Date.now()-88800).toISOString();
 try{
  cooldown(f,true,at);
  let screen:'top'|'scrolled'|'video'='top',upScrolls=0,scrollDepth=0,backPending=0,currentPost='123';
  const topProfile=()=>`<node text="ชื่อผู้ใช้: ${f.accountId}"/><node content-desc="click to get back" bounds="[24,84][72,132]"/><node content-desc="click to share" bounds="[576,84][624,132]"/><node content-desc="click to see more options" bounds="[648,84][696,132]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/><node content-desc="click video 1" bounds="[220,100][420,400]" clickable="true"/>`;
  const scrolledProfile=()=>`<node content-desc="click to get back" bounds="[24,84][72,132]"/><node text="${f.accountId}" bounds="[229,90][490,134]"/><node content-desc="click to share" bounds="[576,84][624,132]"/><node content-desc="click to see more options" bounds="[648,84][696,132]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 9" bounds="[0,255][238,573]" clickable="true"/>`;
  const video=()=>`<node text="@${f.accountId}"/><node content-desc="click video share icon"/><node resource-id="like btn" content-desc="unlike vide"/><node content-desc="click video comment_icon" bounds="[600,500][700,600]"/>`;
  const xml=()=>{
   if(backPending>0){backPending--;if(backPending===0)screen='top';return video();}
   return screen==='top'?topProfile():screen==='scrolled'?scrolledProfile():video();
  };
  let extraBackOnVideo=false;
  const phone={device:{serial:f.serial},activate:async()=>{},snapshot:async()=>({xml:xml(),png:Buffer.alloc(0)}),source:async()=>xml(),tap:async(x:number)=>{currentPost=x>=200?'456':'123';screen='video';},doubleTap:async()=>{},back:async()=>{if(backPending>0)extraBackOnVideo=true;if(scrollDepth>0)screen='scrolled';else backPending=1;},scroll:async(direction:'up'|'down')=>{if(direction==='up'){upScrolls++;if(scrollDepth>0)scrollDepth--;if(scrollDepth===0)screen='top';}return true;}} as unknown as AppiumSession;
  const publisher={videoProfile:async()=>{if(backPending>0)extraBackOnVideo=true;},copyPostId:async()=>({id:currentPost,url:'https://shopee.co.th/video?contentId='+currentPost})} as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>,_lease:unknown,_before:unknown,options:{check?:()=>void})=>{options.check!();await callback(phone);}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  scrollDepth=8;
  runner.tick(new Date().toISOString());
  await new Promise(resolve=>setTimeout(resolve,2200));await runner.stop();
  assert.equal(upScrolls,0);
  assert.equal(f.queue.devices()[0]!.value.paused,false);
  assert.equal(runner.status(f.serial)?.state,'WAITING');
  const now=new Date().toISOString(),day=new Date(Date.parse(now)+7*3600000).toISOString().slice(0,10);
  writeEngagementPolicy(f.store,2,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59',minSeconds:1,maxSeconds:1});
  f.store.cache(`android-engagement:schedule:${f.serial}:${day}`,{localDate:day,serial:f.serial,order:[f.channel.id],completed:[],started:{[f.channel.id]:now},nextCard:{[f.channel.id]:1},lastPost:{[f.channel.id]:'123'}});
  screen='scrolled';scrollDepth=2;
  const schedRunner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  schedRunner.tick(now);
  await new Promise(resolve=>setTimeout(resolve,2600));await schedRunner.stop();
  assert.ok(upScrolls>=2);
  assert.equal(extraBackOnVideo,false,'publisher.videoProfile must not run before phone.back() settles on the profile screen');
  assert.equal((f.store.cached<{nextCard:Record<string,number>}>(`android-engagement:schedule:${f.serial}:${day}`))?.nextCard[f.channel.id],2);
 }finally{f.close();}
});

test('runScheduled finishes a channel when a clip crosses channelDeadline without NEEDS_ACTION and does not mark channels completed on window reserve exhaustion',async()=>{
 const f=fixture();
 try{
  const secondChannel={...f.store.channels()[1]!,deviceId:f.serial,publishingAccountId:'account_2',revision:2};
  f.store.putChannel(secondChannel);
  f.queue.putBinding(0,{channelId:secondChannel.id,channelRevision:secondChannel.revision,serial:f.serial,accountId:'account_2',order:2,enabled:true,paused:false});
  f.store.cache(`android-switch-evidence:${f.serial}:account_2`,{serial:f.serial,accountId:'account_2',version:'fixture-v1'});
  f.store.cache(`account-proof:${f.serial}:account_2`,{serial:f.serial,accountId:'account_2',switchingVerified:true});
  const nowMs=Date.now(),day=new Date(nowMs+7*3600000).toISOString().slice(0,10);
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59',minSeconds:1,maxSeconds:1,channelMinutes:1});
  const startedChannel1=new Date(nowMs-58800).toISOString();
  f.store.cache(`android-engagement:schedule:${f.serial}:${day}`,{localDate:day,serial:f.serial,order:[f.channel.id,secondChannel.id],completed:[],started:{[f.channel.id]:startedChannel1},nextCard:{[f.channel.id]:36},lastPost:{}});
  let activeAccount=f.accountId,inVideo=false,slowTap=false,liked=0,heartState='unlike vide',yieldOnDoubleTap=false,activeCheck=()=>{} ;
  const profile=()=>`<node text="ชื่อผู้ใช้: ${activeAccount}"/><node content-desc="click to get back" bounds="[24,84][72,132]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 36" bounds="[0,100][200,400]" clickable="true"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/>`;
  const video=()=>`<node text="@${activeAccount}"/><node bounds="[0,0][720,1408]" clickable="true"/><node content-desc="click video share icon"/><node resource-id="like btn" content-desc="${heartState}" bounds="[602,880][718,996]"/><node content-desc="click video comment_icon" bounds="[600,500][700,600]"/>`;
  const phone={
   device:{serial:f.serial},
   activate:async()=>{activeCheck();},
   snapshot:async()=>{activeCheck();return {xml:inVideo?video():profile(),png:Buffer.alloc(0)};},
   source:async()=>{activeCheck();return inVideo?video():profile();},
   tap:async()=>{activeCheck();if(slowTap)await new Promise(resolve=>setTimeout(resolve,450));inVideo=true;activeCheck();},
   doubleTap:async()=>{liked++;heartState='unlike vide';if(yieldOnDoubleTap)void runner.stop();activeCheck();},
   back:async()=>{activeCheck();inVideo=false;activeCheck();},
  } as unknown as AppiumSession;
  const publisher={
   videoProfile:async(_phone:AppiumSession,target:{accountId:string})=>{
    activeAccount=target.accountId;
    inVideo=false;
   },
  } as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>,_lease:unknown,_before:unknown,options:{check?:()=>void})=>{activeCheck=options.check??(()=>{});activeCheck();await callback(phone);}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  await (runner as unknown as {runScheduled:(serial:string,end:number)=>Promise<void>}).runScheduled(f.serial,Date.now()+31200);
  const after=f.store.cached<{completed:string[];nextCard:Record<string,number>;started:Record<string,string>}>(`android-engagement:schedule:${f.serial}:${day}`)!;
  assert.deepEqual(after.completed,[f.channel.id],'first channel completes after its clip crosses channelBudgetEnd, while second channel is not falsely completed when window reserve is exhausted');
  assert.equal(after.nextCard[f.channel.id],37);
  assert.equal(after.started[secondChannel.id],undefined,'second channel must not be started when less than minSeconds remain before window reserve');
  assert.equal(runner.status(f.serial)?.state,'WAITING');
  activeAccount='account_2';inVideo=false;slowTap=true;liked=0;
  await (runner as unknown as {runScheduled:(serial:string,end:number)=>Promise<void>}).runScheduled(f.serial,Date.now()+31200);
  const afterSlowOpen=f.store.cached<{completed:string[];nextCard:Record<string,number>;started:Record<string,string>}>(`android-engagement:schedule:${f.serial}:${day}`)!;
  assert.deepEqual(afterSlowOpen.completed,[f.channel.id],'slow openEngagementPost consuming window reserve must skip actOnClip without completing second channel');
  assert.equal(afterSlowOpen.nextCard[secondChannel.id],undefined);
  assert.equal(liked,0);
  assert.equal(runner.status(f.serial)?.state,'WAITING');
  slowTap=false;heartState='like vide';yieldOnDoubleTap=true;
  await (runner as unknown as {runScheduled:(serial:string,end:number)=>Promise<void>}).runScheduled(f.serial,Date.now()+35000);
  assert.equal(liked,1);
  assert.equal(runner.status(f.serial)?.state,'WAITING','soft yield during doubleTap must let heart confirmation finish before yielding');
 }finally{f.close();}
});

test('pre-send comment drafts can be removed but real pending actions survive a worker restart',async()=>{
 const f=fixture();
 try{
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59',minSeconds:1,maxSeconds:1});
  const ledger=new EngagementLedger(f.store);
  const orphan=ledger.beginComment(f.accountId,'clip_0_0123456789abcdef01234567','😊 สวัสดี',new Date().toISOString(),true);
  let screen:'profile'|'video'|'editor'='profile',activeCheck=()=>{} ;
  const emojis=Array.from({length:8},(_,i)=>`<node content-desc="click emos now" clickable="true" bounds="[${i*80},800][${i*80+70},870]"/><node text="😄" bounds="[${i*80+10},810][${i*80+60},860]"/>`).join('');
  const profile=()=>`<node text="ชื่อผู้ใช้: ${f.accountId}"/><node content-desc="click to get back" bounds="[24,84][72,132]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/>`;
  const video=()=>`<node text="@${f.accountId}"/><node bounds="[0,0][720,1408]" clickable="true"/><node content-desc="click video share icon"/><node resource-id="like btn" content-desc="unlike vide" bounds="[602,880][718,996]"/><node content-desc="click video comment_icon" bounds="[600,500][700,600]"/><node text="0" bounds="[620,520][680,580]"/>`;
  const editor=()=>`<node text="@${f.accountId}"/><node content-desc="show the sum of comments" text="0 Comments"/><node text="มาคอมเมนต์วิดีโอของฉันสิ"/><node content-desc="click comment avatar" bounds="[20,900][80,960]"/><node content-desc="click to comment now" text="😄" max-text-length="512" bounds="[100,900][550,960]"/><node content-desc="send comment now" bounds="[580,900][680,960]"/>${emojis}`;
  const xml=()=>screen==='profile'?profile():screen==='video'?video():editor();
  let runner!:EngagementRunner;
  const phone={
   device:{serial:f.serial},
   activate:async()=>{activeCheck();},
   snapshot:async()=>{activeCheck();return {xml:xml(),png:Buffer.alloc(0)};},
   source:async()=>{activeCheck();return xml();},
   tap:async(_x:number,y:number)=>{activeCheck();if(screen==='profile')screen='video';else if(screen==='video')screen='editor';else if(y>=800&&y<=870){void runner.stop();}activeCheck();},
   doubleTap:async()=>{activeCheck();},
   type:async()=>{activeCheck();},
   back:async()=>{activeCheck();screen=screen==='editor'?'video':'profile';activeCheck();},
  } as unknown as AppiumSession;
  const publisher={videoProfile:async()=>{screen='profile';}} as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>,_lease:unknown,_before:unknown,options:{check?:()=>void})=>{activeCheck=options.check??(()=>{});activeCheck();await callback(phone);}} as unknown as AndroidCoordinator;
  runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  runner.tick(new Date().toISOString());
  assert.equal(f.store.db.prepare('SELECT 1 FROM android_engagement_comments WHERE id=?').get(orphan.id),undefined,'orphaned pre-send draft must be cleaned up before tick checks pending comments');
  await new Promise(resolve=>setTimeout(resolve,400));await runner.stop();
  assert.equal(runner.status(f.serial)?.state,'WAITING','stopping during emoji/comment typing before send must cancel draft and stay WAITING');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM android_engagement_comments WHERE state='PENDING'").get()?.['n' as never],0);
  const sent=ledger.beginComment(f.accountId,'clip_1_0123456789abcdef01234567','😊 สวัสดี2',new Date().toISOString());
  const heart={accountId:f.accountId,postId:'clip_6_0bcfb5e985e6d1c70f32a193',state:'PENDING'};
  f.store.cache('android-engagement:heart:orphan-clip',heart);
  const restarted=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  assert.equal(restarted.devices()[0]?.state,'WAITING');
  assert.deepEqual(f.store.cached('android-engagement:heart:orphan-clip'),heart);
  assert.ok(f.store.db.prepare("SELECT 1 FROM android_engagement_comments WHERE id=? AND state='PENDING'").get(sent.id));
 }finally{f.close();}
});

test('a persisted uncertain heart fences the same card after its rendered text changes',async()=>{
 const f=fixture();
 try{
  const target={serial:f.serial,channelId:f.channel.id,accountId:f.accountId};
  const heart={accountId:f.accountId,postId:'clip_19_341813547fefff4f41eefef1',state:'PENDING'};
  const key='android-engagement:heart:pending-card';
  f.store.cache(key,heart);
  const runner=new EngagementRunner(f.service,f.queue,{} as AndroidCoordinator,{} as AndroidPublisher,()=>{});
  const phone={snapshot:async()=>assert.fail('pending clip must be skipped before any action')} as unknown as AppiumSession;
  const act=runner as unknown as {actOnClip(phone:AppiumSession,binding:typeof target,postId:string,comments:string[],check:()=>void):Promise<boolean>};
  assert.equal(await act.actOnClip(phone,target,'clip_19_123456789012345678901234',[],()=>{}),false);
  assert.deepEqual(f.store.cached(key),heart);
  const shot={xml:`<node text="@${f.accountId}"/><node content-desc="video caption content" text="Same clip"/>`,png:Buffer.alloc(0)};
  const screen=requireSafeScreen(shot),postId=engagementClipId(screen,f.accountId,19);
  f.store.cache(key,{...heart,postId});
  const moved={snapshot:async()=>shot,doubleTap:async()=>assert.fail('do not act on moved pending clip')} as unknown as AppiumSession;
  assert.equal(await act.actOnClip(moved,target,engagementClipId(screen,f.accountId,20),[],()=>{}),false);
  assert.deepEqual(f.store.cached(key),{...heart,postId});
 }finally{f.close();}
});

test('preserves an uncertain comment and advances to the next clip without counting a success',async()=>{
 const f=fixture();
 try{
  let backCount=0,postBackReads=0;
  const settlePhone={
   source:async()=>{
    if(backCount<3)return '<node content-desc="show the sum of comments"/>';
    postBackReads++;
    return postBackReads===1?'<node bounds="[0,0][720,1408]"/>':`<node text="@${f.accountId}"/><node content-desc="click video comment_icon"/>`;
   },
   back:async()=>{backCount++;},
  } as unknown as AppiumSession;
  await returnToEngagementVideo(settlePhone,f.accountId,()=>{});
  assert.equal(backCount,3);
  assert.ok(postBackReads>=2);

  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59',minSeconds:1,maxSeconds:1});
  let screen:'profile'|'video'|'editor'='profile',commentText='😄',card=0,activeCheck=()=>{} ;
  const emojis=Array.from({length:8},(_,i)=>`<node content-desc="click emos now" clickable="true" bounds="[${i*80},800][${i*80+70},870]"/><node text="😄" bounds="[${i*80+10},810][${i*80+60},860]"/>`).join('');
  const profile=()=>`<node text="ชื่อผู้ใช้: ${f.accountId}"/><node content-desc="click to get back" bounds="[24,84][72,132]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/><node content-desc="click video 1" bounds="[240,100][440,400]" clickable="true"/>`;
  const video=()=>`<node text="@${f.accountId}"/><node content-desc="video caption content" text="Fixture clip ${card}"/><node bounds="[0,0][720,1408]" clickable="true"/><node content-desc="click video share icon"/><node resource-id="like btn" content-desc="unlike vide" bounds="[602,880][718,996]"/><node content-desc="click video comment_icon" bounds="[600,500][700,600]"/>${card===0?'<node text="0" bounds="[620,520][680,580]"/>' : ''}`;
  const editor=()=>`<node text="@${f.accountId}"/><node content-desc="show the sum of comments" text="0 Comments"/><node text="มาคอมเมนต์วิดีโอของฉันสิ"/><node content-desc="click comment avatar" bounds="[20,900][80,960]"/><node content-desc="click to comment now" text="${commentText}" max-text-length="512" bounds="[100,900][550,960]"/><node content-desc="send comment now" bounds="[580,900][680,960]"/>${emojis}`;
  const xml=()=>screen==='profile'?profile():screen==='video'?video():editor();
  const phone={
   device:{serial:f.serial},
   activate:async()=>{activeCheck();},
   snapshot:async()=>{activeCheck();return {xml:xml(),png:Buffer.alloc(0)};},
   source:async()=>{activeCheck();return xml();},
   tap:async(x:number,_y:number)=>{activeCheck();if(screen==='profile'){card=x<200?0:1;screen='video';}else if(screen==='video')screen='editor';activeCheck();},
   doubleTap:async()=>{activeCheck();},
   type:async(_sel:string,val:string)=>{activeCheck();commentText=val;activeCheck();},
   back:async()=>{activeCheck();screen=screen==='editor'?'video':'profile';activeCheck();},
   scroll:async()=>false,
  } as unknown as AppiumSession;
  const publisher={videoProfile:async()=>{screen='profile';}} as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>,_lease:unknown,_before:unknown,options:{check?:()=>void})=>{activeCheck=options.check??(()=>{});activeCheck();await callback(phone);}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  await (runner as unknown as {runScheduled:(serial:string,end:number)=>Promise<void>}).runScheduled(f.serial,Date.now()+40000);
  assert.equal(runner.status(f.serial)?.state,'COMPLETED',runner.status(f.serial)?.message);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM android_engagement_comments WHERE state='PENDING'").pluck().get(),1);
  const progress=runner.devices()[0]?.channels[0];
  assert.equal(progress?.clipsDone,1);
  assert.equal(progress?.clipsSkipped,1);
  assert.match(progress?.lastPostId??'',/^clip_1_/);
 }finally{f.close();}
});

test('runScheduled enforces dailyUploads and customClips per-channel limits and skips zero-upload channels',async()=>{
 const f=fixture();
 try{
  const secondChannel={...f.store.channels()[1]!,deviceId:f.serial,publishingAccountId:'account_2',revision:2};
  f.store.putChannel(secondChannel);
  f.queue.putBinding(0,{channelId:secondChannel.id,channelRevision:secondChannel.revision,serial:f.serial,accountId:'account_2',order:2,enabled:true,paused:false});
  f.store.cache(`android-switch-evidence:${f.serial}:account_2`,{serial:f.serial,accountId:'account_2',version:'fixture-v1'});
  f.store.cache(`account-proof:${f.serial}:account_2`,{serial:f.serial,accountId:'account_2',switchingVerified:true});

  const nowIso=new Date().toISOString(),day=new Date(Date.parse(nowIso)+7*3600000).toISOString().slice(0,10);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('u-acc2-1','pkg-acc2-1','submitted',JSON.stringify({packageId:'pkg-acc2-1',accountId:'account_2',sentAt:nowIso}));
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('u-acc2-2','pkg-acc2-2','submitted',JSON.stringify({packageId:'pkg-acc2-2',accountId:'account_2',sentAt:nowIso}));

  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59',minSeconds:1,maxSeconds:1,channelLimitMode:'dailyUploads'});

  let activeAccount=f.accountId,inVideo=false,activeCard=0,activeCheck=()=>{};
  const openedByAccount:Record<string,number[]>={};
  const profile=()=>`<node text="ชื่อผู้ใช้: ${activeAccount}"/><node content-desc="click to get back" bounds="[24,84][72,132]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/><node content-desc="click video 1" bounds="[220,100][420,400]" clickable="true"/><node content-desc="click video 2" bounds="[440,100][640,400]" clickable="true"/>`;
  const video=()=>`<node text="@${activeAccount}"/><node text="clip-${activeAccount}-${activeCard}"/><node bounds="[0,0][720,1408]" clickable="true"/><node content-desc="click video share icon"/><node resource-id="like btn" content-desc="unlike vide" bounds="[602,880][718,996]"/><node content-desc="click video comment_icon" bounds="[600,500][700,600]"/>`;
  const phone={
   device:{serial:f.serial},
   activate:async()=>{activeCheck();},
   snapshot:async()=>{activeCheck();return {xml:inVideo?video():profile(),png:Buffer.alloc(0)};},
   source:async()=>{activeCheck();return inVideo?video():profile();},
   tap:async(x:number)=>{activeCheck();activeCard=x>=440?2:x>=220?1:0;(openedByAccount[activeAccount]??=[]).push(activeCard);inVideo=true;activeCheck();},
   doubleTap:async()=>{activeCheck();},
   scroll:async(dir:'up'|'down')=>{activeCheck();if(inVideo&&dir==='down'){activeCard++;(openedByAccount[activeAccount]??=[]).push(activeCard);return true;}return false;},
   back:async()=>{activeCheck();inVideo=false;activeCheck();},
  } as unknown as AppiumSession;
  const publisher={
   videoProfile:async(_phone:AppiumSession,target:{accountId:string})=>{activeAccount=target.accountId;inVideo=false;},
  } as unknown as AndroidPublisher;
  const coordinator={isBusy:()=>false,withPhone:async(_serial:string,callback:(value:AppiumSession)=>Promise<void>,_lease:unknown,_before:unknown,options:{check?:()=>void})=>{activeCheck=options.check??(()=>{});activeCheck();await callback(phone);}} as unknown as AndroidCoordinator;
  const runner=new EngagementRunner(f.service,f.queue,coordinator,publisher,()=>{});
  await (runner as unknown as {runScheduled:(serial:string,end:number)=>Promise<void>}).runScheduled(f.serial,Date.now()+45000);

  const afterDaily=f.store.cached<{completed:string[];nextCard:Record<string,number>}>(`android-engagement:schedule:${f.serial}:${day}`)!;
  assert.deepEqual(afterDaily.completed,[f.channel.id,secondChannel.id]);
  assert.equal(openedByAccount[f.accountId],undefined,'zero-upload channel is completed immediately without opening any clip');
  assert.deepEqual(openedByAccount['account_2'],[0,1],'channel with 2 uploads today stops after 2 clips even though 3 clips exist');
  assert.equal(afterDaily.nextCard[secondChannel.id],2);
  assert.equal(runner.status(f.serial)?.state,'COMPLETED');

  for(const key of Object.keys(openedByAccount))delete openedByAccount[key];
  activeAccount=f.accountId;inVideo=false;
  writeEngagementPolicy(f.store,2,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59',minSeconds:1,maxSeconds:1,channelLimitMode:'customClips',channelMaxClips:1});
  assert.equal(runner.status(f.serial),null,'changing per-channel limit policy clears stale COMPLETED runner status');
  await (runner as unknown as {runScheduled:(serial:string,end:number)=>Promise<void>}).runScheduled(f.serial,Date.now()+45000);
  const afterCustom1=f.store.cached<{completed:string[];nextCard:Record<string,number>}>(`android-engagement:schedule:${f.serial}:${day}`)!;
  assert.deepEqual(afterCustom1.completed,[f.channel.id,secondChannel.id]);
  assert.deepEqual(openedByAccount[f.accountId],[0],'previously zero-upload channel runs 1 clip after switching to customClips=1');
  assert.equal(openedByAccount['account_2'],undefined,'channel that already processed 2 clips completes immediately when customClips=1');
  assert.equal(afterCustom1.nextCard[f.channel.id],1);
  assert.equal(afterCustom1.nextCard[secondChannel.id],2);

  for(const key of Object.keys(openedByAccount))delete openedByAccount[key];
  activeAccount=f.accountId;inVideo=false;
  writeEngagementPolicy(f.store,3,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59',minSeconds:1,maxSeconds:1,channelLimitMode:'customClips',channelMaxClips:3});
  const beforeRunDevice=runner.devices(nowIso)[0]!;
  assert.equal(beforeRunDevice.totalChannels,2);
  assert.equal(beforeRunDevice.completedChannels,0);
  assert.equal(beforeRunDevice.totalClipsDone,3);
  assert.equal(beforeRunDevice.activeChannel?.channelId,f.channel.id);
  assert.equal(beforeRunDevice.activeChannel?.targetClips,3);
  await (runner as unknown as {runScheduled:(serial:string,end:number)=>Promise<void>}).runScheduled(f.serial,Date.now()+45000);
  const afterCustom3=f.store.cached<{completed:string[];nextCard:Record<string,number>}>(`android-engagement:schedule:${f.serial}:${day}`)!;
  assert.deepEqual(afterCustom3.completed,[f.channel.id,secondChannel.id]);
  assert.deepEqual(openedByAccount[f.accountId],[1,2],'resumes from nextCard=1 up to customClips=3');
  assert.deepEqual(openedByAccount['account_2'],[2],'resumes from nextCard=2 up to customClips=3');
  assert.equal(afterCustom3.nextCard[f.channel.id],3);
  assert.equal(afterCustom3.nextCard[secondChannel.id],3);
  const afterRunDevice=runner.devices(nowIso)[0]!;
  assert.equal(afterRunDevice.completedChannels,2);
  assert.equal(afterRunDevice.totalClipsDone,6);
  assert.ok(afterRunDevice.channels.every(c=>c.status==='COMPLETED'&&c.clipsDone===3));

  writeEngagementPolicy(f.store,4,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startTime:'00:00',endTime:'23:59',minSeconds:1,maxSeconds:1,channelLimitMode:'minutes',channelMinutes:60});
  f.store.cache(`android-engagement:schedule:${f.serial}:${day}`,{localDate:day,serial:f.serial,order:[f.channel.id,secondChannel.id],completed:[],started:{[f.channel.id]:nowIso},nextCard:{[f.channel.id]:2},lastPost:{}});
  const minutesDevice=runner.devices(nowIso)[0]!;
  assert.equal(minutesDevice.channels[0]?.remainingMinutes,60,'started channel in minutes mode reports remainingMinutes');
  assert.equal(minutesDevice.channels[1]?.remainingMinutes,null,'unstarted WAITING channel in minutes mode reports remainingMinutes as null');

  f.store.cache(`android-engagement:schedule:${f.serial}:${day}`,{localDate:day,serial:f.serial,order:[f.channel.id,secondChannel.id],completed:[f.channel.id],started:{[f.channel.id]:nowIso,[secondChannel.id]:nowIso},nextCard:{[f.channel.id]:2,[secondChannel.id]:1},lastPost:{}});
  (runner as unknown as {workers:Map<string,Promise<void>>}).workers.set(f.serial,Promise.resolve());
  (runner as unknown as {activeChannelBySerial:Map<string,string>}).activeChannelBySerial.set(f.serial,f.channel.id);
  const fallbackRunning=runner.devices(nowIso)[0]!;
  assert.equal(fallbackRunning.channels[0]?.status,'COMPLETED');
  assert.equal(fallbackRunning.channels[0]?.remainingMinutes,0);
  assert.equal(fallbackRunning.channels[1]?.status,'RUNNING','when activeChannelBySerial points to an already-completed channel, the next started channel is marked RUNNING');
  assert.equal(fallbackRunning.activeChannel?.channelId,secondChannel.id);

  writeEngagementPolicy(f.store,5,{...DEFAULT_ENGAGEMENT_POLICY,mode:'betweenUploads'});
  const betweenRunning=runner.devices(nowIso)[0]!;
  assert.equal(betweenRunning.channels[0]?.status,'RUNNING','betweenUploads mode marks the active channel RUNNING even if completed in an earlier scheduled run today');
  assert.equal(betweenRunning.channels[0]?.targetClips,2);
  (runner as unknown as {workers:Map<string,Promise<void>>}).workers.delete(f.serial);
  (runner as unknown as {activeChannelBySerial:Map<string,string>}).activeChannelBySerial.delete(f.serial);
 }finally{f.close();}
});

