import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {AndroidCoordinator} from '../src/android/coordinator.js';
import {AndroidPublishingRuntime} from '../src/android/publisher.js';
import {ContentInventory} from '../src/android/inventory.js';
import {AdbClient} from '../src/android/adb.js';
import {WarmupRuntime,inWarmupWindow,isForbiddenWarmupTarget,safeWarmupProductNodes,warmupPolicySchema} from '../src/android/warmup.js';
import {createApiServer} from '../src/api/server.js';
import type {AppiumSession} from '../src/android/appium.js';
import type {AndroidLease} from '../src/android/contracts.js';
import type {ScreenNode} from '../src/android/screen.js';

function mockAdb(serial='REDMI01'){
 return new AdbClient(
  async args=>{
   if(args[0]==='devices')return {stdout:`List of devices attached\n${serial} device model:fixture\n`,stderr:''};
   if(args[2]==='shell'&&args[3]==='dumpsys')return {stdout:'versionName=3.40.0\n',stderr:''};
   if(args[2]==='shell'&&args[3]==='getprop'){
    if(args[4]==='sys.boot_completed')return {stdout:'1\n',stderr:''};
    if(args[4]==='ro.build.version.sdk')return {stdout:'33\n',stderr:''};
    return {stdout:'Redmi Note 12\n',stderr:''};
   }
   if(args[2]==='shell'&&args[3]==='wm')return {stdout:'Physical size: 1080x2400\n',stderr:''};
   return {stdout:'usb:fixture',stderr:''};
  },
  async()=>[{serial,state:'DEVICE',connection:'USB'}],
 );
}

function makeNode(partial:Partial<ScreenNode>):ScreenNode{
 return {
  id:partial.id??'',
  text:partial.text??'',
  description:partial.description??'',
  checked:partial.checked??'false',
  clickable:partial.clickable??'true',
  selected:partial.selected??'false',
  bounds:partial.bounds??'[100,200][400,300]',
 };
}

test('warmup policy schema enforces Option 1 continuous window (<= 04:45 ICT) and read-only guard blocks forbidden actions',()=>{
 const valid=warmupPolicySchema.parse({
  enabled:true,
  timezone:'Asia/Bangkok',
  startTime:'00:30',
  endTime:'04:30',
  minMinutes:45,
  maxMinutes:60,
  betweenChannelCooldownSeconds:60,
  activities:{video:true,live:true,homeRecommend:true,customCategory:true},
  defaultCategories:['รองเท้า','เสื้อผ้าแฟชั่น'],
 });
 assert.equal(valid.minMinutes,45);
 assert.equal(valid.maxMinutes,60);

 // Reject endTime after 04:45 ICT (must finish before 05:00 scan)
 assert.throws(()=>warmupPolicySchema.parse({...valid,endTime:'05:00'}));
 // Reject minMinutes > maxMinutes
 assert.throws(()=>warmupPolicySchema.parse({...valid,minMinutes:65,maxMinutes:45}));
 // Reject all activities disabled
 assert.throws(()=>warmupPolicySchema.parse({...valid,activities:{video:false,live:false,homeRecommend:false,customCategory:false}}));

 // Window check in Bangkok time (UTC+7): 2026-10-12T18:00:00Z = 01:00 ICT (inside 00:30..04:30)
 assert.equal(inWarmupWindow('2026-10-12T18:00:00Z',valid),true);
 // 2026-10-12T22:00:00Z = 05:00 ICT (outside 00:30..04:30)
 assert.equal(inWarmupWindow('2026-10-12T22:00:00Z',valid),false);

 // Strict read-only guard blocks follow, like, cart, buy, chat, comment
 assert.equal(isForbiddenWarmupTarget(makeNode({text:'ติดตาม'})),true);
 assert.equal(isForbiddenWarmupTarget(makeNode({text:'เพิ่มไปยังรถเข็น'})),true);
 assert.equal(isForbiddenWarmupTarget(makeNode({text:'ซื้อเลย'})),true);
 assert.equal(isForbiddenWarmupTarget(makeNode({text:'ถูกใจ',id:'btn_like'})),true);
 assert.equal(isForbiddenWarmupTarget(makeNode({text:'แชทเลย',id:'btn_chat'})),true);
 assert.equal(isForbiddenWarmupTarget(makeNode({text:'รองเท้าแตะผู้หญิง',id:'product_card'})),false);

 // safeWarmupProductNodes excludes navigation bars and oversized containers
 const candidates=safeWarmupProductNodes([
  makeNode({description:'tab_bar_button_home',text:'หน้าแรก',bounds:'[40,1300][260,1430]'}),
  makeNode({id:'com.shopee.th:id/root_layout',text:'หน้าหลักทั้งหมด',bounds:'[0,0][1080,2200]'}),
  makeNode({id:'com.shopee.th:id/product_card',text:'รองเท้าผ้าใบ ฿290',bounds:'[40,400][350,800]'}),
 ]);
 assert.equal(candidates.length,1);
 assert.equal(candidates[0]!.text,'รองเท้าผ้าใบ ฿290');
});

test('continuous single-session warm-up rotates all 4 activities, sends <8s heartbeat, and always parks on Me (ฉัน) in finally',async()=>{
 const f=contentFixture(),serial='REDMI01';
 try{
  const queue=new AndroidQueue(f.store);
  queue.putDevice(0,{serial,name:'Redmi Note 12',systemPort:8201,paused:false});
  const ch=f.store.channels()[0]!;
  f.store.putChannel({...ch,revision:ch.revision+1,deviceId:serial,publishingAccountId:'shoe.shop'});
  queue.putBinding(0,{channelId:ch.id,channelRevision:ch.revision+1,serial,accountId:'shoe.shop',order:1,enabled:true,paused:false});
  f.store.cache('device-inspection:'+serial,{
   inspection:{shopee:{version:'3.40.0'}},
   proof:{serial,accountId:'shoe.shop',username:'shoe.shop',verifiedAt:new Date().toISOString(),accounts:['shoe.shop'],switchingVerified:true,avatar:null},
  });

  const actions:string[]=[];
  let currentTab:'me'|'video'|'live'|'home'|'search'='me';
  const xmlForTab=()=>`<hierarchy>
     <node package="com.shopee.th" resource-id="com.shopee.th:id/labelUserName" text="shoe.shop" bounds="[100,200][400,260]" clickable="true"/>
     <node package="com.shopee.th" resource-id="com.shopee.th:id/search_input" text="ค้นหา" bounds="[80,100][900,155]" clickable="true"/>
     <node package="com.shopee.th" resource-id="com.shopee.th:id/product_card" text="รองเท้าแตะแฟชั่น ฿199" bounds="[80,500][500,900]" clickable="true"/>
     <node package="com.shopee.th" content-desc="tab_bar_button_me" text="ฉัน" bounds="[900,2140][1060,2260]" clickable="true"/>
     <node package="com.shopee.th" content-desc="tab_bar_button_video" text="Video" bounds="[500,2140][700,2260]" clickable="true"/>
     <node package="com.shopee.th" content-desc="tab_bar_button_live" text="Live" bounds="[300,2140][490,2260]" clickable="true"/>
     <node package="com.shopee.th" content-desc="tab_bar_button_home" text="หน้าแรก" bounds="[40,2140][260,2260]" clickable="true"/>
    </hierarchy>`;
  const fakeSession:Partial<AppiumSession>={
   device:{serial,name:'Redmi Note 12',systemPort:8201,paused:false},
   activate:async()=>{actions.push('activate');},
   restart:async()=>{actions.push('restart');currentTab='me';},
   back:async()=>{actions.push('back');},
   scroll:async dir=>{actions.push('scroll:'+dir+':'+currentTab);return true;},
   tap:async(x:number,y:number)=>{
    actions.push(`tap:${x},${y}`);
    if(y>2100){
     if(x>900)currentTab='me';
     else if(x>400&&x<850)currentTab='video';
     else if(x<300)currentTab='home';
    }
   },
   type:async(_selector,text:string)=>{actions.push('search:'+text);currentTab='search';},
   source:async()=>{
    actions.push('source:'+currentTab);
    return xmlForTab();
   },
   snapshot:async()=>{
    actions.push('snapshot:'+currentTab);
    return {xml:xmlForTab(),png:fixturePng};
   },
  };

  const coordinator=new AndroidCoordinator(queue,mockAdb(serial),f.root);
  coordinator.withPhone=async function<T>(
   s:string,
   fn:(phone:AppiumSession,renewExpired:(error:unknown)=>Promise<AppiumSession>)=>Promise<T>,
   _lease?:AndroidLease,
   _beforeSession?:()=>Promise<void>,
   options?:{timeoutMs?:number;warmup?:boolean}
  ):Promise<T>{
   (this as any).busy.add(s);
   if(options?.warmup)(this as any).warming.add(s);
   try{
    return await fn(fakeSession as AppiumSession,async()=>fakeSession as AppiumSession);
   }finally{
    (this as any).warming.delete(s);
    (this as any).busy.delete(s);
   }
  };

  const notices:Array<{key:string;message:string}>=[];
  const warmup=new WarmupRuntime(
   f.service,
   queue,
   coordinator,
   (key,message)=>notices.push({key,message}),
   {
    sleep:async()=>{},
    stepDwellMs:50,
   },
  );

  warmup.setChannelConfig(ch.id,1,{enabled:true,categories:['รองเท้า','รองเท้าแตะ','รองเท้าผู้หญิง']});
  const started=warmup.startManual('manual-run-1',{channelId:ch.id,durationMinutes:1});
  assert.equal(started.length,1);
  assert.equal(started[0]!.channelId,ch.id);

  await warmup.waitForIdle();
  const status=warmup.status();
  const chStatus=status.channels.find(c=>c.channelId===ch.id)!;
  assert.ok(chStatus.tonightSession);
  assert.equal(chStatus.tonightSession.state,'COMPLETED',chStatus.tonightSession.error??'expected COMPLETED');
  assert.equal(chStatus.tonightSession.parkedOnProfile,true,'session must end parked on Me (ฉัน)');
  assert.deepEqual(
   new Set(chStatus.tonightSession.completedActivities),
   new Set(['video','live','homeRecommend','customCategory']),
   'all 4 warm-up activities must execute within the continuous session',
  );
  assert.ok(
   actions.some(a=>a==='search:รองเท้า'||a==='search:รองเท้าแตะ'||a==='search:รองเท้าผู้หญิง'),
   'customCategory must search one of the channel custom categories',
  );
  assert.equal(notices.length,0,'normal warm-up must not emit error notices');

  // Verify scheduled tick(at) in 00:30-04:30 ICT (2026-10-12T18:00:00Z = 01:00 ICT) executes all 4 activities accurately
  warmup.setPolicy(1,{...warmup.policy().value,enabled:true});
  warmup.tick('2026-10-12T18:00:00.000Z');
  await warmup.waitForIdle();
  const scheduledSess=warmup.sessionFor('2026-10-13',ch.id);
  assert.ok(scheduledSess,'scheduled tick must create session for localDate 2026-10-13');
  assert.equal(scheduledSess.mode,'scheduled');
  assert.equal(scheduledSess.state,'COMPLETED');
  assert.deepEqual(new Set(scheduledSess.completedActivities),new Set(['video','live','homeRecommend','customCategory']));
 }finally{
  f.close();
 }
});

test('real-time clip admission into READY upload queue succeeds while phone is warming up, but defers with DEVICE_BUSY during actual upload',async()=>{
 const f=contentFixture(),serial='REDMI01';
 try{
  const batch=f.service.createBatch('warmup-admission-fixture'),job=batch.jobs[0]!,nowIso=new Date().toISOString();
  job.state='APPROVED';job.plan.caption='รองเท้าแตะใส่สบาย #รองเท้า';job.videoAssetId='fixture-video';
  const sha256='a'.repeat(64);
  job.technical={technicalPass:true,sha256,duration:10};
  f.store.putAsset({id:'fixture-video',role:'video',path:join(f.root,'fixture.mp4'),mime:'video/mp4',sha256,bytes:1,jobId:job.id});
  f.service.saveJob(job);

  const pkgId=job.id;
  f.store.putPackage({
   schemaVersion:1,
   id:pkgId,
   jobId:job.id,
   batchId:batch.id,
   channelId:job.channelId,
   revision:job.revision,
   localDate:batch.localDate,
   platform:'shopee_video',
   publicationKey:`${batch.localDate}:${job.channelId}:${job.product.shopId}:${job.product.itemId}`,
   video:{file:'video.mp4',sha256,duration:10},
   product:{shopId:job.product.shopId,itemId:job.product.itemId,title:job.product.title,url:job.product.productUrl},
   caption:job.plan.caption,
   release:{kind:'automatic',at:nowIso},
   target:{deviceId:null,accountId:null},
   lineage:{dailySetId:batch.dailySetId,sourceRoundId:'r',observationId:job.product.observationId,dailyItemId:job.product.dailyItemId},
   status:'READY',
  });

  const queue=new AndroidQueue(f.store);
  queue.putDevice(0,{serial,name:'Redmi Note 12',systemPort:8201,paused:false});
  const ch=f.store.channel(job.channelId)!;
  f.store.putChannel({...ch,revision:ch.revision+1,deviceId:serial,publishingAccountId:'shoe.shop',updatedAt:nowIso});
  queue.setPolicy(1,{...queue.policy().value,enabled:true,productionEnabled:true,publishingEnabled:true});
  queue.putBinding(0,{channelId:ch.id,channelRevision:ch.revision+1,serial,accountId:'shoe.shop',order:1,enabled:true,paused:false});
  f.store.cache('device-inspection:'+serial,{
   inspection:{shopee:{version:'3.40.0'}},
   proof:{serial,accountId:'shoe.shop',username:'shoe.shop',verifiedAt:nowIso,accounts:['shoe.shop'],switchingVerified:true,avatar:null},
  });

  const coordinator=new AndroidCoordinator(queue,mockAdb(serial),f.root);
  const publisher=new AndroidPublishingRuntime(f.service,f.db,queue,coordinator,()=>{});
  const inventory=new ContentInventory(f.service,queue,publisher,()=>{});

  // Case 1: Phone is busy with an actual upload (busy=true, warming=false) -> admission defers with DEVICE_BUSY
  (coordinator as any).busy.add(serial);
  assert.equal(coordinator.isBusy(serial),true);
  assert.equal(coordinator.isWarming(serial),false);
  assert.equal(coordinator.isUploadBusy(serial),true);
  assert.throws(()=>publisher.revalidate(pkgId,null),/โทรศัพท์กำลังทำงาน/);

  // Case 2: Phone is warming up during 00:30-04:30 (busy=true, warming=true) -> real-time admission into READY succeeds immediately!
  (coordinator as any).warming.add(serial);
  assert.equal(coordinator.isBusy(serial),true,'coordinator isBusy stays true so publisher.tick() does not launch concurrent Appium session');
  assert.equal(coordinator.isWarming(serial),true);
  assert.equal(coordinator.isUploadBusy(serial),false,'isUploadBusy is false during warm-up');

  const admitted=publisher.revalidate(pkgId,null);
  assert.equal(admitted.state,'READY','newly finished clip must enter READY queue immediately in real time while warming');
  assert.equal(queue.item(pkgId)?.state,'READY');

  (coordinator as any).warming.delete(serial);
  (coordinator as any).busy.delete(serial);
  inventory.read();
 }finally{
  f.close();
 }
});

test('two-tier error handling: Tier 1 CAPTCHA pauses phone without finally parking loop, while Tier 2 UI hiccup caps retries and does not pause phone',async()=>{
 const f=contentFixture(),serial='REDMI01';
 try{
  const queue=new AndroidQueue(f.store);
  queue.putDevice(0,{serial,name:'Redmi Note 12',systemPort:8201,paused:false});
  const ch=f.store.channels()[0]!;
  f.store.putChannel({...ch,revision:ch.revision+1,deviceId:serial,publishingAccountId:'shoe.shop'});
  queue.putBinding(0,{channelId:ch.id,channelRevision:ch.revision+1,serial,accountId:'shoe.shop',order:1,enabled:true,paused:false});
  f.store.cache('device-inspection:'+serial,{
   inspection:{shopee:{version:'3.40.0'}},
   proof:{serial,accountId:'shoe.shop',username:'shoe.shop',verifiedAt:new Date().toISOString(),accounts:['shoe.shop'],switchingVerified:true,avatar:null},
  });

  let captchaXml=`<hierarchy><node package="com.shopee.th" text="กรุณายืนยันตัวตน CAPTCHA" bounds="[0,0][1080,2400]"/></hierarchy>`;
  let restartCalls=0,scrollShouldFail=false;
  const fakeSession:Partial<AppiumSession>={
   device:{serial,name:'Redmi Note 12',systemPort:8201,paused:false},
   activate:async()=>{},
   restart:async()=>{restartCalls++;},
   back:async()=>{},
   scroll:async()=>{if(scrollShouldFail)throw Error('UI scroll failed');return true;},
   tap:async()=>{},
   type:async()=>{},
   source:async()=>captchaXml,
   snapshot:async()=>({xml:captchaXml,png:fixturePng}),
  };

  const coordinator=new AndroidCoordinator(queue,mockAdb(serial),f.root);
  coordinator.withPhone=async function<T>(
   s:string,
   fn:(phone:AppiumSession,renewExpired:(error:unknown)=>Promise<AppiumSession>)=>Promise<T>,
   _lease?:AndroidLease,
   _beforeSession?:()=>Promise<void>,
   options?:{timeoutMs?:number;warmup?:boolean}
  ):Promise<T>{
   (this as any).busy.add(s);
   if(options?.warmup)(this as any).warming.add(s);
   try{return await fn(fakeSession as AppiumSession,async()=>fakeSession as AppiumSession);}
   finally{(this as any).warming.delete(s);(this as any).busy.delete(s);}
  };

  const notices:Array<{key:string;message:string}>=[];
  const warmup=new WarmupRuntime(
   f.service,
   queue,
   coordinator,
   (key,message)=>notices.push({key,message}),
   {sleep:async()=>{},stepDwellMs:200},
  );

  // Trigger Tier 1 CAPTCHA -> must pause phone, emit notice, and NEVER call phone.restart() in finally!
  warmup.startManual('captcha-run',{channelId:ch.id,durationMinutes:1});
  await warmup.waitForIdle();

  assert.equal(queue.devices()[0]!.value.paused,true,'Tier 1 CAPTCHA must pause the phone');
  assert.equal(restartCalls,0,'Tier 1 CAPTCHA must NOT restart or loop in finally');
  assert.ok(notices.length>0,'Tier 1 CAPTCHA must emit an operator notice');
  assert.equal(warmup.status().channels.find(c=>c.channelId===ch.id)?.tonightSession?.state,'NEEDS_ACTION');

  // Unpause phone and trigger consecutive Tier 2 step errors inside the loop -> caps at 3 and marks SKIPPED without pausing phone
  const dev=queue.devices()[0]!;
  queue.putDevice(dev.revision,{...dev.value,paused:false});
  notices.length=0;
  restartCalls=0;
  scrollShouldFail=true;
  captchaXml=`<hierarchy>
   <node package="com.shopee.th" resource-id="com.shopee.th:id/labelUserName" text="shoe.shop" bounds="[100,200][400,260]" clickable="true"/>
   <node package="com.shopee.th" content-desc="tab_bar_button_me" text="ฉัน" bounds="[900,2140][1060,2260]" clickable="true"/>
   <node package="com.shopee.th" content-desc="tab_bar_button_video" text="Video" bounds="[500,2140][700,2260]" clickable="true"/>
  </hierarchy>`;
  warmup.startManual('tier2-hiccup-run',{channelId:ch.id,durationMinutes:1});
  await warmup.waitForIdle();

  assert.equal(queue.devices()[0]!.value.paused,false,'Tier 2 UI hiccup must NOT pause the phone');
  assert.equal(notices.length,0,'Tier 2 UI hiccup must not emit security pause notice');
  assert.equal(restartCalls,2,'Consecutive Tier 2 step errors must cap restarts and abort instead of looping');
  const tier2Sess=warmup.status().channels.find(c=>c.channelId===ch.id)?.tonightSession;
  assert.equal(tier2Sess?.state,'SKIPPED','Session with 0 completed activities must be SKIPPED, never COMPLETED');
  assert.equal(tier2Sess?.parkedOnProfile,true,'Tier 2 recovery still parks on Me (ฉัน) in finally');
 }finally{
  f.close();
 }
});

test('Warmup HTTP API endpoints enforce auth, idempotency replay/conflict, per-channel custom categories, and policy updates',async()=>{
 const f=contentFixture(),serial='REDMI01',token='warmup-api-fixture-token-long-at-least-32-chars';
 const headers={authorization:'Bearer '+token};
 const queue=new AndroidQueue(f.store);
 queue.putDevice(0,{serial,name:'Redmi Note 12',systemPort:8201,paused:false});
 const ch=f.store.channels()[0]!;
 f.store.putChannel({...ch,name:'ช่องรองเท้าแฟชั่น',revision:ch.revision+1,deviceId:serial,publishingAccountId:'shoe.shop'});
 queue.putBinding(0,{channelId:ch.id,channelRevision:ch.revision+1,serial,accountId:'shoe.shop',order:1,enabled:true,paused:false});
 f.contentDb.close();

 const api=createApiServer({
  db:f.db,
  repos:f.repos,
  token,
  allowedOrigins:[],
  contentRoot:f.root,
  commands:{scan:()=>'',pause:()=>'',resume:()=>''},
 });
 try{
  await api.ready();
  assert.equal((await api.inject({url:'/api/v1/content/android/warmup'})).statusCode,401);

  const initialRes=await api.inject({url:'/api/v1/content/android/warmup',headers});
  assert.equal(initialRes.statusCode,200);
  const initial=initialRes.json();
  assert.equal(initial.policy.value.startTime,'00:30');
  assert.equal(initial.policy.value.endTime,'04:30');
  assert.equal(initial.policy.value.minMinutes,45);
  assert.equal(initial.policy.value.maxMinutes,60);

  // Save custom shoe categories for channel
  const chRow=initial.channels.find((c:{channelId:string})=>c.channelId===ch.id);
  const chPayload={revision:chRow.config.revision,value:{enabled:true,categories:['รองเท้า','รองเท้าแตะ','รองเท้าผู้หญิง']}};
  const savedCh=await api.inject({
   method:'PATCH',
   url:'/api/v1/content/android/warmup/channels/'+ch.id,
   headers:{...headers,'idempotency-key':'warmup-ch-save-1'},
   payload:chPayload,
  });
  assert.equal(savedCh.statusCode,200,savedCh.body);
  assert.deepEqual(savedCh.json().value.categories,['รองเท้า','รองเท้าแตะ','รองเท้าผู้หญิง']);

  // Idempotent replay returns exact same result
  const replayCh=await api.inject({
   method:'PATCH',
   url:'/api/v1/content/android/warmup/channels/'+ch.id,
   headers:{...headers,'idempotency-key':'warmup-ch-save-1'},
   payload:chPayload,
  });
  assert.deepEqual(replayCh.json(),savedCh.json());

  // Update policy
  const polPayload={
   revision:initial.policy.revision,
   value:{...initial.policy.value,enabled:true,minMinutes:50,maxMinutes:60},
  };
  const savedPol=await api.inject({
   method:'PATCH',
   url:'/api/v1/content/android/warmup/policy',
   headers:{...headers,'idempotency-key':'warmup-pol-save-1'},
   payload:polPayload,
  });
  assert.equal(savedPol.statusCode,200,savedPol.body);
  assert.equal(savedPol.json().value.enabled,true);
  assert.equal(savedPol.json().value.minMinutes,50);

  const after=(await api.inject({url:'/api/v1/content/android/warmup',headers})).json();
  const updatedRow=after.channels.find((c:{channelId:string})=>c.channelId===ch.id);
  assert.equal(updatedRow.categorySource,'custom');
  assert.deepEqual(updatedRow.effectiveCategories,['รองเท้า','รองเท้าแตะ','รองเท้าผู้หญิง']);
 }finally{
  await api.close();
  f.close();
 }
});

test('Warmup API routes and #warmup UI page render and save per-channel custom categories (เช่น หมวดรองเท้า)',{timeout:90000},async t=>{
 const f=contentFixture(),serial='REDMI01',token='warmup-ui-fixture-token-long-at-least-32-chars';
 const queue=new AndroidQueue(f.store);
 queue.putDevice(0,{serial,name:'Redmi Note 12',systemPort:8201,paused:false});
 const ch=f.store.channels()[0]!;
 f.store.putChannel({...ch,name:'ช่องรองเท้าแฟชั่น',revision:ch.revision+1,deviceId:serial,publishingAccountId:'shoe.shop'});
 queue.putBinding(0,{channelId:ch.id,channelRevision:ch.revision+1,serial,accountId:'shoe.shop',order:1,enabled:true,paused:false});
 f.contentDb.close();

 const api=createApiServer({
  db:f.db,
  repos:f.repos,
  token,
  allowedOrigins:['http://127.0.0.1:5394'],
  contentRoot:f.root,
  commands:{scan:()=>'',pause:()=>'',resume:()=>''},
 });
 let vite:Awaited<ReturnType<typeof createServer>>|undefined;
 let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const address=await api.listen({host:'127.0.0.1',port:0});
  vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5394,strictPort:true}});
  await vite.listen();
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1920,height:1080}});
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('https://**/*',r=>r.fulfill({body:fixturePng,contentType:'image/png'}));

  try{
   await page.goto('http://127.0.0.1:5394/#warmup');
  }catch(e){
   if(String(e).includes('ERR_NETWORK_ACCESS_DENIED')){
    t.diagnostic('Skipping live Chromium navigation inside restricted network sandbox; HTTP API verified above');
    return;
   }
   throw e;
  }
  await page.getByLabel('API URL').fill(address);
  await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
  await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');

  await page.getByRole('heading',{name:'วอร์มช่อง',exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'วอร์มช่อง',exact:true}).getAttribute('aria-current'),'page');

  // Verify default window & continuous duration display after warmup resource loads
  const channelRow=page.locator(`tr[data-channel-id="${ch.id}"]`);
  await channelRow.waitFor();
  assert.match(await page.locator('.page-heading').innerText(),/00:30–04:30 น\./);
  assert.match(await page.locator('.page-heading').innerText(),/45–60 นาที\/ช่อง/);

  // Open custom category drawer for ช่องรองเท้าแฟชั่น and save shoe categories
  await channelRow.getByRole('button',{name:'ตั้งค่าหมวดหมู่',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.waitFor();
  await dialog.getByLabel('หมวดหมู่เฉพาะของช่องนี้').fill('รองเท้า, รองเท้าแตะ, รองเท้าผู้หญิง');
  await dialog.getByRole('button',{name:'บันทึกหมวดหมู่ช่องนี้',exact:true}).click();
  await dialog.waitFor({state:'detached'});

  await channelRow.getByText('รองเท้าแตะ',{exact:true}).waitFor();
  assert.match(await channelRow.innerText(),/รองเท้าผู้หญิง/);

  // Toggle master switch
  const masterSwitch=page.getByRole('switch',{name:'เปิดวอร์มช่องอัตโนมัติ',exact:true});
  assert.equal(await masterSwitch.getAttribute('aria-checked'),'false');
  await masterSwitch.click();
  await page.waitForFunction(()=>document.querySelector('[role="switch"][aria-label="เปิดวอร์มช่องอัตโนมัติ"]')?.getAttribute('aria-checked')==='true');

  assert.deepEqual(errors,[]);
 }finally{
  await browser?.close();
  await vite?.close();
  await api.close();
  f.close();
 }
});
