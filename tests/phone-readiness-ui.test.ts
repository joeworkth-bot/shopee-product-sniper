import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {createApiServer} from '../src/api/server.js';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {DEFAULT_ANDROID_POLICY} from '../src/android/contracts.js';
async function navigate(page:import('playwright').Page,name:string){const nav=page.getByRole('navigation',{name:'พื้นที่ทำงาน',exact:true});if(!await nav.isVisible())await page.getByRole('button',{name:'เปิดเมนู',exact:true}).click();await nav.getByRole('button',{name,exact:true}).click();}
test('all routes have no header phone bar; integrated Library status stays accessible; independent USB/services, stale/error/reload and keyboard detail remain read-only',{timeout:90000},async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),token='phone-readiness-fixture-token-'.repeat(3);
 q.putDevice(0,{serial:'REDMI_TEST',name:'Redmi ทดสอบ',systemPort:8200,paused:true});
 q.putDevice(0,{serial:'POCO_TEST',name:'POCO ทดสอบ',systemPort:8201,paused:true});f.contentDb.close();
 let writes=0,inventoryFailure=false,serviceFailure=false,serviceMissing=false,usbState='CONNECTED',stale=false;
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5204'],contentRoot:f.root,commands:{scan:()=>{throw Error('phone status must not scan');},pause:()=>'',resume:()=>''}});
 api.addHook('onRequest',async r=>{if(!['GET','OPTIONS','HEAD'].includes(r.method))writes++;});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const address=await api.listen({host:'127.0.0.1',port:0}),response=await api.inject({url:'/api/v1/content/android',headers:{authorization:'Bearer '+token}}),android=JSON.parse(response.body);
  android.policy.value={...DEFAULT_ANDROID_POLICY};
  vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5204,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1920,height:1080}}),errors:string[]=[],methods:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/'))methods.push(r.method());});
  await page.route('https://**/*',r=>r.fulfill({body:fixturePng,contentType:'image/png'}));
  await page.route('**/api/v1/content/**',async route=>{
   const p=new URL(route.request().url()).pathname;
   if(p.endsWith('/system/diagnostics')){if(serviceFailure)return route.fulfill({status:503,json:{error:'fixture service offline'}});const check={state:'available',detail:'fixture check only'},missing={state:'missing',detail:'fixture ADB missing'};return route.fulfill({json:{checkedAt:new Date().toISOString(),liveVerified:false,checks:{python:check,credentials:check,adb:serviceMissing?missing:check,appium:check,usb:check},devices:[]}});}
   if(p.endsWith('/android')){if(inventoryFailure)return route.fulfill({status:503,json:{error:'fixture android offline'}});for(const d of android.devices)d.usb={state:d.value.serial==='REDMI_TEST'?usbState:'CONNECTED',checkedAt:new Date(Date.now()-(stale?60000:0)).toISOString(),error:null};return route.fulfill({json:android});}
   return route.continue();
  });
  await page.goto('http://127.0.0.1:5204/#library');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
  const strip=page.getByRole('region',{name:'สถานะโทรศัพท์',exact:true}),redmi=strip.getByRole('button',{name:/Redmi ทดสอบ.*ดูรายละเอียด/}),poco=strip.getByRole('button',{name:/POCO ทดสอบ.*ดูรายละเอียด/});
  await redmi.filter({hasText:'เชื่อมต่อ'}).waitFor();await poco.filter({hasText:'เชื่อมต่อ'}).waitFor();await strip.getByRole('button',{name:'อ่านสถานะใหม่',exact:true}).waitFor({state:'visible'});
  await redmi.focus();await page.keyboard.press('Enter');await strip.getByRole('heading',{name:'Redmi ทดสอบ',exact:true}).waitFor();assert.equal(await redmi.getAttribute('aria-expanded'),'true');
  await strip.getByRole('button',{name:'ปิดรายละเอียดโทรศัพท์',exact:true}).click();assert.equal(await redmi.evaluate(el=>el===document.activeElement),true);
  const pages=['ภาพรวม','สแกนสินค้า','ผลิตคอนเทนต์','คลังวิดีโอและอัปโหลด','โทรศัพท์และช่อง','งานต้องจัดการ','ตั้งค่าระบบ'];
  for(const name of pages){await navigate(page,name);if(name==='ตั้งค่าระบบ')assert.equal(await page.getByRole('dialog',{name:'เริ่มต้นตั้งค่าระบบ'}).count(),0);if(name==='ผลิตคอนเทนต์'){assert.equal(await strip.count(),0,'production has no duplicated phone strip');assert.equal(await page.getByRole('button',{name:'Flow และโทรศัพท์',exact:true}).count(),0);assert.equal(await page.locator('.production-device-row').count(),0,'unbound phones are not fabricated as production lanes');await page.getByRole('switch',{name:'ผลิตคอนเทนต์อัตโนมัติ',exact:true}).waitFor();}else if(name==='คลังวิดีโอและอัปโหลด'){await redmi.waitFor();assert.equal(await strip.count(),1,name);assert.equal(await redmi.count(),1,name);}else{assert.equal(await strip.count(),0,name);}assert.equal(await page.locator('.workspace-topbar .phone-readiness-strip').count(),0,name);assert.equal(await page.locator('.workspace-topbar .phone-readiness-chip').count(),0,name);assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),name);}
  await navigate(page,'คลังวิดีโอและอัปโหลด');
  const read=async()=>{const b=strip.getByRole('button',{name:'อ่านสถานะใหม่',exact:true});await b.click();await b.waitFor({state:'visible'});};
  serviceMissing=true;await read();await redmi.filter({hasText:'บริการไม่พร้อม'}).waitFor();assert.match(await poco.innerText(),/บริการไม่พร้อม/,'common service failure affects both, independently from USB');await redmi.click();assert.match(await strip.innerText(),/fixture ADB missing/);
  serviceMissing=false;serviceFailure=true;await read();await redmi.filter({hasText:'ยังตรวจบริการไม่ได้'}).waitFor();assert.doesNotMatch(await strip.innerText(),/พร้อม 0\/2/,'unknown service is not exact zero readiness');
  serviceFailure=false;usbState='UNAUTHORIZED';await read();await redmi.filter({hasText:'รออนุญาต USB'}).waitFor();assert.match(await poco.innerText(),/เชื่อมต่อ/);
  usbState='DISCONNECTED';await read();await redmi.filter({hasText:'ไม่เชื่อมต่อ'}).waitFor();
  usbState='CONNECTED';stale=true;await read();await redmi.filter({hasText:'ข้อมูลเก่า'}).waitFor();assert.match(await redmi.innerText(),/ข้อมูลเก่า/);
  stale=false;inventoryFailure=true;await read();await redmi.filter({hasText:'ยังไม่ทราบ'}).waitFor();assert.match(await strip.innerText(),/ผลเดิม: เชื่อมต่อ/);assert.equal(await redmi.getAttribute('aria-expanded'),'true','failed refresh preserves selected phone evidence');
  inventoryFailure=false;await page.reload();await redmi.filter({hasText:'เชื่อมต่อ'}).waitFor();await poco.filter({hasText:'เชื่อมต่อ'}).waitFor();assert.equal(await redmi.getAttribute('aria-expanded'),'false');
  for(const width of [1366,390]){await page.setViewportSize({width,height:width===1366?768:900});await redmi.click();await strip.getByRole('heading',{name:'Redmi ทดสอบ',exact:true}).waitFor();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'no viewport overflow '+width);assert.equal(await page.locator('.workspace-topbar .phone-readiness-chip').count(),0,'header phone strip remains absent at every viewport');await strip.getByRole('button',{name:'ปิดรายละเอียดโทรศัพท์',exact:true}).click();}
  for(const hash of ['library','upload']){await page.goto('http://127.0.0.1:5204/#'+hash);await redmi.waitFor();assert.equal(await page.locator('.workspace-topbar .phone-readiness-chip').count(),0,'no header phone duplication on '+hash);assert.equal(await strip.count(),1,'one integrated phone region on '+hash);assert.equal(await page.locator('.library-phone-row .phone-readiness-chip').count(),2,'two job-row phone chips on '+hash);}
  await page.goto('http://127.0.0.1:5204/#library');await redmi.waitFor();
  android.devices=[];await read();assert.equal(await strip.locator('.phone-readiness-chip').count(),0,'empty inventory never displays a fabricated phone');inventoryFailure=true;await read();assert.equal(await strip.locator('.phone-readiness-chip').count(),0,'failed empty inventory remains unknown without fabricated readiness');
  assert.equal(writes,0);assert.ok(methods.every(method=>['GET','OPTIONS','HEAD'].includes(method)),JSON.stringify(methods));assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await api.close();f.close();}
});
