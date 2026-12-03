import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {createApiServer} from '../src/api/server.js';
import {contentFixture} from './content-fixtures.js';

test('engagement API rejects resume without real inspection and preserves awaiting action evidence',async()=>{
 const f=contentFixture(),token='fixture-engagement-resume-token-at-least-32';
 const {AndroidQueue}=await import('../src/android/queue.js');
 const queue=new AndroidQueue(f.store),serial='ENG_PROOF_PHONE',accountId='bound_account';
 queue.putDevice(0,{serial,name:'Proof phone',systemPort:8269,paused:false});
 const channel=f.store.channels()[0]!;
 f.store.putChannel({...channel,deviceId:serial,publishingAccountId:accountId,revision:channel.revision+1});
 queue.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial,accountId,order:1,enabled:true,paused:false});
 const prior={accountId,postId:'clip_9_123456789012345678901234',state:'PENDING'};
 f.store.cache('android-engagement:heart:fixture',prior);
 f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  const status=await api.inject({url:'/api/v1/content/android/engagement',headers:{authorization:'Bearer '+token}});
  assert.equal(status.statusCode,200,status.body);
  assert.equal(status.json().devices[0].state,'WAITING');
  const {openContentDatabase,ContentStore}=await import('../src/content/database.js');
  const db=openContentDatabase(f.root);
  const store=new ContentStore(db);
  store.cache('android-engagement:runner:'+serial,{serial,state:'NEEDS_ACTION',message:'inspect phone',updatedAt:new Date().toISOString()});
  db.close();
  const reply=await api.inject({method:'POST',url:'/api/v1/content/android/engagement/'+serial+'/resume',headers:{authorization:'Bearer '+token,'idempotency-key':'proof-resume'},payload:{deviceRevision:1}});
  assert.equal(reply.statusCode,409,reply.body);
  const readDb=openContentDatabase(f.root);
  try{
   const readback=new ContentStore(readDb);
   assert.equal(readback.cached('device-inspection:'+serial),undefined);
   assert.deepEqual(readback.cached('android-engagement:heart:fixture'),prior);
   assert.equal(readback.cached<{state:string}>('android-engagement:runner:'+serial)?.state,'NEEDS_ACTION');
  }finally{readDb.close();}
 }finally{await api.close();f.close();}
});

test('engagement API exposes 100 defaults, saves active modes, and auto-disables betweenUploads on continuous delay',async()=>{
 const f=contentFixture(),token='fixture-engagement-api-token-at-least-32',headers={authorization:'Bearer '+token};
 f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  await api.ready();
  const response=await api.inject({url:'/api/v1/content/android/engagement',headers});
  assert.equal(response.statusCode,200,response.body);
  const initial=response.json();
  assert.equal(initial.policy.value.mode,'off');
  assert.equal(initial.policy.value.comments.length,100);
  assert.equal(initial.executionReady,true);
  assert.ok(Array.isArray(initial.devices));
  const scheduled=await api.inject({method:'PATCH',url:'/api/v1/content/android/engagement/policy',headers:{...headers,'idempotency-key':'engagement-scheduled'},payload:{revision:initial.policy.revision,value:{...initial.policy.value,mode:'scheduled',comments:['ข้อความที่เลือก']}}});
  assert.equal(scheduled.statusCode,200,scheduled.body);
  assert.equal(scheduled.json().value.mode,'scheduled');
  assert.deepEqual(scheduled.json().value.comments,['ข้อความที่เลือก']);
  const between=await api.inject({method:'PATCH',url:'/api/v1/content/android/engagement/policy',headers:{...headers,'idempotency-key':'engagement-between'},payload:{revision:scheduled.json().revision,value:{...scheduled.json().value,mode:'betweenUploads'}}});
  assert.equal(between.statusCode,200,between.body);
  assert.equal(between.json().value.mode,'betweenUploads');
  const delayRes=await api.inject({method:'PATCH',url:'/api/v1/content/android/work-delay',headers:{...headers,'idempotency-key':'delay-continuous'},payload:{revision:1,preset:'continuous'}});
  assert.equal(delayRes.statusCode,200,delayRes.body);
  const reread=await api.inject({url:'/api/v1/content/android/engagement',headers});
  assert.equal(reread.json().policy.value.mode,'off');
  const blocked=await api.inject({method:'PATCH',url:'/api/v1/content/android/engagement/policy',headers:{...headers,'idempotency-key':'engagement-blocked'},payload:{revision:reread.json().policy.revision,value:{...reread.json().policy.value,mode:'betweenUploads'}}});
  assert.equal(blocked.statusCode,409);
  const devRes=await api.inject({method:'POST',url:'/api/v1/content/android/devices',headers:{...headers,'idempotency-key':'seed-paused-device'},payload:{revision:0,device:{serial:'ENG_API_PHONE',name:'API Phone',systemPort:8266,paused:true}}});
  assert.equal(devRes.statusCode,200,devRes.body);
  const staleRes=await api.inject({method:'POST',url:'/api/v1/content/android/engagement/ENG_API_PHONE/resume',headers:{...headers,'idempotency-key':'engagement-resume-stale'},payload:{deviceRevision:99}});
  assert.equal(staleRes.statusCode,409);
  const startRes=await api.inject({method:'POST',url:'/api/v1/content/android/engagement/ENG_API_PHONE/resume',headers:{...headers,'idempotency-key':'engagement-resume-ok'},payload:{deviceRevision:1}});
  assert.equal(startRes.statusCode,200,startRes.body);
  assert.equal(startRes.json().paused,false);
  assert.equal(startRes.json().message,'สถานะปิด');
  const staleWaitingRes=await api.inject({method:'POST',url:'/api/v1/content/android/engagement/ENG_API_PHONE/resume',headers:{...headers,'idempotency-key':'engagement-resume-stale-waiting'},payload:{deviceRevision:1}});
  assert.equal(staleWaitingRes.statusCode,409);
 }finally{await api.close();f.close();}
});

test('engagement resume acknowledges terminalized unknown upload in scheduled afterUpload mode',async()=>{
 const f=contentFixture(),token='fixture-engagement-ack-token-at-least-32',headers={authorization:'Bearer '+token};
 const day=new Date(Date.now()+7*3600000).toISOString().slice(0,10);
 const {AndroidQueue}=await import('../src/android/queue.js');
 const queue=new AndroidQueue(f.store);
 queue.putDevice(0,{serial:'ENG_ACK_PHONE',name:'Ack Phone',systemPort:8268,paused:false});
 const ch=f.store.channels()[0]!,updated={...ch,deviceId:'ENG_ACK_PHONE',publishingAccountId:'eng_ack_acc',revision:ch.revision+1};
 f.store.putChannel(updated);
 queue.putBinding(0,{channelId:updated.id,channelRevision:updated.revision,serial:'ENG_ACK_PHONE',accountId:'eng_ack_acc',order:1,enabled:true,paused:false});
 f.store.cache('daily-product-set-carryover:'+day,{schemaVersion:1,localDate:day,cutoffAt:new Date(Date.now()-60000).toISOString(),productsByChannel:{[ch.id]:['1:99']}});
 f.store.cache(`permanent-failure:${ch.id}:1:99`,{providerOutcome:'unknown',at:new Date(Date.now()-30000).toISOString()});
 f.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run('api-unknown-fail','eng_ack_acc','ds-api','1:99',ch.id,'ENG_ACK_PHONE','FAILED',JSON.stringify({localDate:day}));
 f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  await api.ready();
  const initial=await api.inject({url:'/api/v1/content/android/engagement',headers});
  const saveRes=await api.inject({method:'PATCH',url:'/api/v1/content/android/engagement/policy',headers:{...headers,'idempotency-key':'engagement-afterupload-ack'},payload:{revision:initial.json().policy.revision,value:{...initial.json().policy.value,mode:'scheduled',startMode:'afterUpload',endTime:'23:59'}}});
  assert.equal(saveRes.statusCode,200,saveRes.body);
  const beforeTrigger=await api.inject({url:'/api/v1/content/android/engagement',headers});
  assert.equal(beforeTrigger.json().devices[0].message,'มีผลอัปโหลดที่ยังไม่ทราบ');
  const triggerRes=await api.inject({method:'POST',url:'/api/v1/content/android/engagement/ENG_ACK_PHONE/resume',headers:{...headers,'idempotency-key':'engagement-trigger-unknown'},payload:{deviceRevision:1}});
  assert.equal(triggerRes.statusCode,200,triggerRes.body);
  assert.notEqual(triggerRes.json().message,'มีผลอัปโหลดที่ยังไม่ทราบ');
 }finally{await api.close();f.close();}
});

test('EngagementPage renders mode-specific settings, inline validation, CTA preview, and per-phone status',{timeout:60000},async()=>{
 const f=contentFixture(),token='engagement-browser-token-'.repeat(2),origin='http://127.0.0.1:5479';
 f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[origin],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 const address=await api.listen({host:'127.0.0.1',port:0});
 const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5479,strictPort:true}});
 await vite.listen();
 const browser=await chromium.launch({headless:true});
 try{
  const headers={authorization:'Bearer '+token,'idempotency-key':'seed-device'};
  await api.inject({method:'POST',url:'/api/v1/content/android/devices',headers,payload:{revision:0,device:{serial:'ENG_UI_PHONE',name:'Phone 1',systemPort:8265,paused:true}}});
  const page=await browser.newPage({viewport:{width:1366,height:900}});
  await page.goto(origin+'/#engagement');
  await page.getByLabel('API URL',{exact:true}).fill(address);
  await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)',{exact:true}).fill(token);
  await page.getByRole('button',{name:'เชื่อมต่อ',exact:true}).click();
  await page.getByText('โหมดที่บันทึก · ปิด',{exact:true}).waitFor();
  const summary=page.getByLabel('สรุปการมีส่วนร่วมวันนี้',{exact:true});
  await summary.waitFor();
  for(const label of ['โหมดที่ใช้งาน','กำลังทำงาน','เสร็จวันนี้','ต้องตรวจเครื่อง'])await summary.getByText(label,{exact:true}).waitFor();
  await page.getByText('การตั้งค่าเป็นปัจจุบันแล้ว',{exact:true}).waitFor();
  await page.getByText('100 ประโยค · ระบบสุ่มข้อความซ้ำได้',{exact:true}).waitFor();
  await page.getByText('ตัวอย่างก่อนบันทึก:',{exact:true}).waitFor();
  await page.getByRole('radio',{name:/ระหว่างอัปโหลด/}).check();
  await page.getByText('มีการแก้ไขที่ยังไม่บันทึก',{exact:true}).waitFor();
  await page.getByText('คลิปที่ 1 · คลิปที่เพิ่งอัปโหลด (50% แรก)',{exact:true}).waitFor();
  await page.getByText('คลิปที่ 2 · คลิปก่อนหน้า (50% หลัง หักสำรอง 30 วินาที)',{exact:true}).waitFor();
  await page.getByText(/ตัวอย่างแบ่งเวลาให้ 2 คลิป: หากสุ่มเวลาพักได้ 180 วินาที จะมีงบสูงสุดคลิปละ 90 วินาที/).waitFor();
  await page.getByRole('radio',{name:/ตามกำหนดเวลา/}).check();
  await page.getByLabel('เวลาเริ่ม',{exact:true}).fill('23:30');
  await page.getByText('เวลาเริ่มต้องอยู่ก่อนเวลาสิ้นสุดภายในวันเดียวกัน',{exact:true}).waitFor();
  await page.getByRole('radio',{name:/ระหว่างอัปโหลด/}).check();
  await page.getByRole('button',{name:'บันทึกการตั้งค่า',exact:true}).click();
  await page.getByText('บันทึกการตั้งค่าแล้ว',{exact:true}).waitFor();
  await page.getByText('โหมดที่บันทึก · ระหว่างอัปโหลด',{exact:true}).waitFor();
  await page.getByRole('radio',{name:/ตามกำหนดเวลา/}).check();
  await page.getByLabel('เวลาเริ่ม',{exact:true}).fill('06:00');
  await page.getByLabel('เวลาสูงสุดต่อคลิป (วินาที)').fill('30');
  await page.getByText('ค่าสูงสุดต้องไม่น้อยกว่าค่าต่ำสุด',{exact:true}).waitFor();
  await page.getByLabel('เวลาสูงสุดต่อคลิป (วินาที)').fill('120');
  await page.getByRole('radio',{name:/ตามจำนวนอัปโหลดสำเร็จในวันนี้/}).check();
  await page.getByText(/ระบบจะนับจำนวนคลิปที่อัปโหลดสำเร็จของแต่ละช่องในวันนี้เป็นเพดานสูงสุดต่อช่องอัตโนมัติ/).waitFor();
  await page.getByRole('button',{name:'บันทึกการตั้งค่า',exact:true}).click();
  await page.getByText('บันทึกการตั้งค่าแล้ว',{exact:true}).waitFor();
  await page.getByRole('radio',{name:/กรอกจำนวนคลิปสูงสุดเอง/}).check();
  await page.getByLabel('จำนวนคลิปสูงสุดต่อช่อง (คลิป)',{exact:true}).fill('0');
  await page.getByText('จำนวนคลิปสูงสุดต่อช่องต้องตั้งแต่ 1–1,000 คลิป',{exact:true}).waitFor();
  await page.getByLabel('จำนวนคลิปสูงสุดต่อช่อง (คลิป)',{exact:true}).fill('15');
  await page.getByRole('button',{name:'บันทึกการตั้งค่า',exact:true}).click();
  await page.getByText('บันทึกการตั้งค่าแล้ว',{exact:true}).waitFor();
  await page.getByRole('radio',{name:/เวลาต่อช่อง \(นาที\)/}).check();
  await page.getByLabel('เวลาต่อช่อง (นาที)',{exact:true}).fill('45');
  await page.getByRole('button',{name:'บันทึกการตั้งค่า',exact:true}).click();
  await page.getByText('บันทึกการตั้งค่าแล้ว',{exact:true}).waitFor();
  await page.getByText('โหมดที่บันทึก · ตามกำหนดเวลา',{exact:true}).waitFor();
  await page.getByText('การตั้งค่าเป็นปัจจุบันแล้ว',{exact:true}).waitFor();
  const phonesPanel=page.getByLabel('สถานะรายเครื่อง',{exact:true});
  await phonesPanel.getByText('Phone 1',{exact:true}).waitFor();
  await phonesPanel.getByText('ENG_UI_PHONE · พักเครื่องไว้',{exact:true}).waitFor();
  await phonesPanel.getByRole('button',{name:'เริ่มการทำงานทุกเครื่อง',exact:true}).waitFor();
  await phonesPanel.getByRole('button',{name:'เริ่มการทำงาน',exact:true}).click();
  await page.getByText('เริ่มการทำงานของ Phone 1 แล้ว',{exact:true}).waitFor();
  await phonesPanel.getByText('ENG_UI_PHONE',{exact:true}).waitFor();
  await phonesPanel.getByRole('button',{name:'กระตุ้นการทำงานทุกเครื่อง',exact:true}).waitFor();
  await phonesPanel.getByRole('button',{name:'กระตุ้นการทำงาน',exact:true}).click();
  await page.getByText('กระตุ้นการทำงานของ Phone 1 แล้ว',{exact:true}).waitFor();
  await api.inject({method:'POST',url:'/api/v1/content/android/devices',headers:{authorization:'Bearer '+token,'idempotency-key':'seed-device-2'},payload:{revision:0,device:{serial:'ENG_UI_PHONE_2',name:'Phone 2',systemPort:8267,paused:true}}});
  await phonesPanel.getByRole('button',{name:'กระตุ้นการทำงาน',exact:true}).click();
  await phonesPanel.getByText('ENG_UI_PHONE_2 · พักเครื่องไว้',{exact:true}).waitFor();
  await page.route('**/api/v1/content/android/engagement/ENG_UI_PHONE/resume',route=>route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:'พักเครื่องรอตรวจอัปโหลด กรุณาปลดพักในหน้าโทรศัพท์'})}));
  await phonesPanel.getByRole('button',{name:'เริ่มการทำงานทุกเครื่อง',exact:true}).click();
  await phonesPanel.getByText('ENG_UI_PHONE_2',{exact:true}).waitFor();
  await phonesPanel.getByText(/Phone 1: พักเครื่องรอตรวจอัปโหลด กรุณาปลดพักในหน้าโทรศัพท์/).waitFor();
  await page.unroute('**/api/v1/content/android/engagement/ENG_UI_PHONE/resume');
  const order:string[]=[];
  await page.route('**/api/v1/content/android/engagement',async route=>{
   const res=await route.fetch(),payload=await res.json();
   payload.devices[0]={...payload.devices[0],state:'NEEDS_ACTION',message:'ตรวจบัญชีใหม่ก่อนทำต่อ'};
   await route.fulfill({json:payload});
  });
  await page.route('**/api/v1/content/android/devices/ENG_UI_PHONE/inspect',async route=>{
   order.push('inspect');await route.fulfill({json:{id:'fresh-inspection',state:'RUNNING'}});
  });
  await page.route('**/api/v1/content/android/operations/fresh-inspection',async route=>{
   order.push('complete');await route.fulfill({json:{id:'fresh-inspection',state:'COMPLETE'}});
  });
  await page.route('**/api/v1/content/android/engagement/ENG_UI_PHONE/resume',async route=>{
   order.push('resume');await route.fulfill({json:{state:'WAITING'}});
  });
  await page.reload();
  await phonesPanel.getByRole('button',{name:'ทำต่อหลังตรวจเครื่อง',exact:true}).click();
  await page.getByText('ปลดพักการมีส่วนร่วมของ Phone 1 แล้ว',{exact:true}).waitFor();
  assert.deepEqual(order,['inspect','complete','resume']);
  await page.unroute('**/api/v1/content/android/engagement');
  await page.unroute('**/api/v1/content/android/devices/ENG_UI_PHONE/inspect');
  await page.unroute('**/api/v1/content/android/operations/fresh-inspection');
  await page.unroute('**/api/v1/content/android/engagement/ENG_UI_PHONE/resume');
  const geometry=await page.evaluate(()=>{
   const layout=document.querySelector('.engagement-layout');
   const columns=layout?getComputedStyle(layout).gridTemplateColumns.trim().split(/\s+/).length:0;
   const radios=[...document.querySelectorAll('input[name="engagement-channel-limit"]')].map(el=>{
    const r=el.getBoundingClientRect();
    return {width:r.width,height:r.height};
   });
   return {columns,overflowX:document.documentElement.scrollWidth-document.documentElement.clientWidth,radios};
  });
  assert.equal(geometry.columns,2);
  assert.ok(geometry.overflowX<=0);
  assert.equal(geometry.radios.length,3);
  for(const r of geometry.radios){
   assert.ok(r.width>0&&r.width<=24,`expected radio width <= 24px, got ${r.width}`);
   assert.ok(r.height>0&&r.height<=24,`expected radio height <= 24px, got ${r.height}`);
  }

  await page.route('**/api/v1/content/android/engagement',async route=>{
   const res=await route.fetch();
   const json=await res.json();
   json.devices=[
    {
     serial:'ENG_UI_PHONE',
     name:'Phone 1',
     deviceRevision:2,
     paused:false,
     state:'RUNNING',
     message:'กำลังตรวจคลิปที่ 6 ของ @novaluxmart',
     updatedAt:new Date().toISOString(),
     cooldownSeconds:177,
     completedChannels:1,
     totalChannels:2,
     totalClipsDone:19,
     activeChannel:{channelId:'ch-2',name:'NovaLuxMart',accountId:'novaluxmart',order:2,status:'RUNNING',clipsDone:5,targetClips:15,startedAt:new Date().toISOString(),remainingMinutes:null,lastPostId:'post-5'},
     channels:[
      {channelId:'ch-1',name:'QuantumBuyHub',accountId:'quantumbuyhub',order:1,status:'COMPLETED',clipsDone:14,targetClips:15,startedAt:new Date().toISOString(),remainingMinutes:null,lastPostId:'post-14'},
      {channelId:'ch-2',name:'NovaLuxMart',accountId:'novaluxmart',order:2,status:'RUNNING',clipsDone:5,targetClips:15,startedAt:new Date().toISOString(),remainingMinutes:null,lastPostId:'post-5'},
      {channelId:'ch-3',name:'ZeroUploadShop',accountId:'zerouploadshop',order:3,status:'WAITING',clipsDone:0,targetClips:0,startedAt:null,remainingMinutes:null,lastPostId:null},
     ],
    },
   ];
   await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(json)});
  });
  await page.reload();
  await phonesPanel.getByText('ช่องปัจจุบัน · กำลังทำ',{exact:true}).waitFor();
  await phonesPanel.getByText('เสร็จแล้ว 1/2 ช่อง · ทำแล้วรวม 19 คลิป',{exact:true}).waitFor();
  await phonesPanel.getByText('กำลังทำคลิปที่ 6 จากเป้า 15 คลิป',{exact:true}).waitFor();
  await phonesPanel.getByText('กำลังตรวจคลิปที่ 6 ของ @novaluxmart',{exact:true}).waitFor();
  await phonesPanel.getByText('เวลาพักรอบนี้ 177 วินาที',{exact:true}).waitFor();
  await phonesPanel.getByText('QuantumBuyHub',{exact:true}).waitFor();
  await phonesPanel.getByText('14 / 15 คลิป',{exact:true}).waitFor();
  await phonesPanel.getByText('0 / 0 คลิป (ไม่มีอัปโหลด)',{exact:true}).waitFor();

  await page.setViewportSize({width:390,height:844});
  const mobileOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  assert.ok(mobileOverflow<=0,`expected mobile overflowX <= 0, got ${mobileOverflow}`);
  await page.unroute('**/api/v1/content/android/engagement');
 }finally{
  await browser.close();await vite.close();await api.close();f.close();
 }
});


