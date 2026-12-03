import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {libraryUploadFixture} from './library-upload-fixture.js';
import {fixturePng} from './content-fixtures.js';

async function setup(port:number,idle=false,beforeOpen?:(page:import('playwright').Page)=>Promise<void>){
 const f=await libraryUploadFixture('http://127.0.0.1:'+port);
 for(const row of f.q.items().filter(v=>v.state==='UNCERTAIN'))f.store.db.prepare('UPDATE android_queue SET json=? WHERE package_id=?').run(JSON.stringify({...row,cooldownSeconds:300}),row.packageId);
 if(idle)for(const row of f.q.items().filter(v=>v.state==='IN_PROGRESS'))f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run('READY',JSON.stringify({...row,state:'READY',attemptId:null}),row.packageId);
 const address=await f.api.listen({host:'127.0.0.1',port:0});
 const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port,strictPort:true}});await vite.listen();
 const browser=await chromium.launch({headless:true}),page=await browser.newPage({viewport:{width:1920,height:1080}});await page.addInitScript(()=>localStorage.setItem('sniper-settings-guide-hidden-v1','true'));
 const pageErrors:string[]=[];page.on('pageerror',e=>pageErrors.push(e.message));page.setDefaultTimeout(10000);const requests:string[]=[];page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/'))requests.push(r.url());});
 try{await beforeOpen?.(page);await page.goto('http://127.0.0.1:'+port+'/#library');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(f.token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
 await page.locator('.library-uploads-table tbody tr').first().waitFor({timeout:10000});}catch(e){const body=await page.locator('body').innerText();await browser.close();await vite.close();await f.close();throw Error(JSON.stringify({pageErrors,body},null,2),{cause:e});}
 return {f,page,requests,close:async()=>{await browser.close();await vite.close();await f.close();}};
}
async function navigate(page:import('playwright').Page,name:string){const nav=page.getByRole('navigation',{name:'พื้นที่ทำงาน',exact:true});if(!await nav.isVisible())await page.getByRole('button',{name:'เปิดเมนู',exact:true}).click();await nav.getByRole('button',{name,exact:true}).click();}
test('desired production ON and held deferred jobs do not create actual-active polling',{timeout:60000},async()=>{
 const h=await setup(5413,true);
 try{
  await h.page.route('**/api/v1/content/production-workspace?*',async route=>{const response=await route.fetch(),body=await response.json();body.summary.active=99;body.policy={enabled:true,productionEnabled:true,publishingEnabled:true};body.queue.devices=body.queue.devices.map((d:Record<string,unknown>)=>({...d,activeJobId:null}));body.rows=body.rows.map((r:Record<string,unknown>)=>({...r,state:'DEFERRED'}));await route.fulfill({response,json:body});});
  await navigate(h.page,'ผลิตคอนเทนต์');await h.page.locator('.production-flow-table tbody tr').first().waitFor();await h.page.waitForTimeout(350);
  const reads=()=>h.requests.filter(v=>v.includes('/production-workspace?')).length,initial=reads();await h.page.waitForTimeout(6200);assert.equal(reads(),initial,'held jobs and desired ON alone must wait for the idle 15-second cadence');
 }finally{await h.close();}
});
test('visible thumbnails share a three-request media queue and unmounted queued assets never start',{timeout:60000},async()=>{
 let release:()=>void=()=>{},inFlight=0,maxInFlight=0,started=0;const wait=new Promise<void>(resolve=>{release=resolve;});
 // One document owns the pool being measured; routes are ready before it mounts.
 const h=await setup(5414,true,async page=>{
  await page.route('**/api/v1/content/library-workspace?*',async route=>{const response=await route.fetch(),body=await response.json();body.rows=body.rows.map((row:{id:string;product:Record<string,unknown>})=>({...row,product:{...row.product,imageAssetId:'synthetic-media-'+row.id}}));await route.fulfill({response,json:body});});
  await page.route('**/api/v1/content/assets/*/media',async route=>{started++;inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);await wait;inFlight--;await route.fulfill({body:fixturePng,contentType:'image/png'}).catch(()=>{});});
 });
 try{
  await h.page.locator('.library-uploads-table tbody tr').first().waitFor();await h.page.locator('.library-table-scroll').scrollIntoViewIfNeeded();await h.page.waitForTimeout(450);
  assert.ok(started>0);assert.ok(maxInFlight<=3,'the thumbnail pool must cap concurrent media fetches at three');
  await navigate(h.page,'ตั้งค่าระบบ');await h.page.locator('.library-uploads').waitFor({state:'detached'});const before=started;release();await h.page.waitForTimeout(400);assert.equal(started,before,'cancelled queued assets must not start after leaving their page');
 }finally{release();await h.close();}
});
test('production prompt preview is a supporting read and hidden drawers stop their timers',{timeout:60000},async()=>{
 const h=await setup(5416,true);
 try{
  await h.page.route('**/api/v1/content/production-workspace/detail/*',async route=>{const response=await route.fetch(),body=await response.json();body.prompt={text:body.prompt?.text??'Synthetic preview',kind:'preview',error:null};await route.fulfill({response,json:body});});
  await navigate(h.page,'ผลิตคอนเทนต์');await h.page.locator('.production-flow-table tbody tr').first().waitFor();await h.page.locator('.production-flow-table tbody tr').first().getByRole('button').click();await h.page.getByRole('tab',{name:'Prompt',exact:true}).click();await h.page.locator('.production-job-detail .studio-prompt').waitFor();
  const reads=()=>h.requests.filter(v=>v.includes('/production-workspace/detail/')).length,initial=reads();await h.page.waitForTimeout(5600);assert.equal(reads(),initial,'an idle preview drawer uses the supporting 15-second cadence');
  await h.page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});await h.page.waitForTimeout(5600);assert.equal(reads(),initial,'hidden drawers send no reads');
 }finally{await h.close();}
});
for(const kind of ['phone','library'] as const)test(kind+' drawer aborts its pending supporting GET as soon as the document is hidden',{timeout:60000},async()=>{
 const h=await setup(kind==='phone'?5417:5418,true);let release:()=>void=()=>{};
 try{
  const endpoint=kind==='phone'?'/android/system/diagnostics':'/library-workspace/detail/',wait=new Promise<void>(resolve=>{release=resolve;});let failed=false;h.page.on('requestfailed',request=>{if(request.url().includes(endpoint))failed=true;});
  await h.page.route(kind==='phone'?'**/api/v1/content/android/system/diagnostics':'**/api/v1/content/library-workspace/detail/*',async route=>{await wait;await route.continue().catch(()=>{});});
  const started=h.page.waitForRequest(request=>request.url().includes(endpoint));if(kind==='phone')await h.page.locator('.library-phone-row .phone-readiness-chip').first().click();else await h.page.locator('.library-row-actions button').first().click();await started;
  await h.page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});await h.page.waitForTimeout(300);assert.equal(failed,true,'hidden '+kind+' details must release and abort the pending request');
 }finally{release();await h.close();}
});
test('idle library does not poll every two seconds or reread service diagnostics until requested',{timeout:60000},async()=>{
 const h=await setup(5297,true);
 try{
  const reads=()=>h.requests.filter(v=>v.includes('/library-workspace?')).length;
  await new Promise(r=>setTimeout(r,500));const initial=reads();
  await new Promise(r=>setTimeout(r,6200));
  assert.equal(reads(),initial,'idle page must wait for its 15-second refresh instead of issuing redundant reads');
  assert.equal(h.requests.filter(v=>v.includes('/system/diagnostics')).length,0,'closed details need no service probe');
  assert.equal(h.requests.some(v=>v.includes('/workspace/overview?recent=0')),false,'library page does not poll background workspace overview');
  await h.page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});
  const hidden=reads();await new Promise(r=>setTimeout(r,5500));assert.equal(reads(),hidden);
 }finally{await h.close();}
});
test('phone connection/details are integrated once into the job rows and stay keyboard accessible',{timeout:60000},async()=>{
 const h=await setup(5298);
 try{
  assert.equal(await h.page.locator('.workspace-topbar .phone-readiness-chip').count(),0);
  assert.equal(await h.page.locator('.library-phone-row .phone-readiness-chip').count(),2);
  const chip=h.page.locator('.library-phone-row .phone-readiness-chip').first();const diagnosticResponse=h.page.waitForResponse(r=>r.url().includes('/system/diagnostics'));await chip.focus();await h.page.keyboard.press('Enter');
  await h.page.getByRole('heading',{name:'Redmi Note 12',exact:true}).waitFor();
  await diagnosticResponse;
  assert.equal(await chip.getAttribute('aria-expanded'),'true');
  await h.page.getByRole('button',{name:'ปิดรายละเอียดโทรศัพท์',exact:true}).click();assert.equal(await chip.evaluate(el=>document.activeElement===el),true);
  for(const width of [1920]){await h.page.setViewportSize({width,height:844});assert.ok(await h.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));}
 }finally{await h.close();}
});
test('four work-delay presets save through the narrow versioned command without changing upload controls',{timeout:60000},async()=>{
 const h=await setup(5299,true);
 try{
  await h.page.getByRole('navigation',{name:'การตั้งค่าอัปโหลด'}).getByRole('button',{name:/^การอัปโหลด/}).click();const input=h.page.getByLabel('เวลาพักต่องาน',{exact:true});assert.equal(await input.count(),1);
  const before=h.f.q.policy().value;
  await input.selectOption('continuous');await h.page.getByRole('button',{name:'บันทึกเวลาพัก',exact:true}).click();
  await h.page.getByRole('status').filter({hasText:'บันทึกเวลาพักแล้ว'}).waitFor();
  const saved=h.f.q.policy().value;assert.equal(saved.minDelaySeconds,0);assert.equal(saved.maxDelaySeconds,0);
  assert.deepEqual({...saved,minDelaySeconds:before.minDelaySeconds,maxDelaySeconds:before.maxDelaySeconds},before);
  assert.equal(await input.locator('option').count(),4);
  await h.page.keyboard.press('Escape');await navigate(h.page,'ตั้งค่าระบบ');
  assert.equal(await h.page.getByLabel('เวลาพักต่องาน',{exact:true}).count(),0,'work delay editor lives only on Library');await navigate(h.page,'คลังวิดีโอและอัปโหลด');await h.page.getByRole('navigation',{name:'การตั้งค่าอัปโหลด'}).getByRole('button',{name:/^การอัปโหลด/}).click();const settingsInput=h.page.getByLabel('เวลาพักต่องาน',{exact:true});await settingsInput.waitFor();assert.equal(await settingsInput.inputValue(),'continuous');
 }finally{await h.close();}
});
test('active reads wait five seconds, delayed requests never overlap and timeout keeps data stale without stopping workers',{timeout:60000},async()=>{
 const h=await setup(5300);
 let release:(()=>void)|undefined;
 try{
  const reads=()=>h.requests.filter(v=>v.includes('/library-workspace?')).length;
  await new Promise(r=>setTimeout(r,500));const initial=reads();
  await new Promise(r=>setTimeout(r,5600));assert.equal(reads(),initial+1);
  const total=await h.page.locator('.library-metric').first().innerText();
  await h.page.route('**/api/v1/content/library-workspace?*',async route=>{await new Promise<void>(r=>{release=r;});await route.abort().catch(()=>{});});
  await h.page.waitForRequest(r=>r.url().includes('/library-workspace?'));const blocked=reads();
  await new Promise(r=>setTimeout(r,5500));assert.equal(reads(),blocked,'pending reads must not overlap');
  await h.page.getByRole('alert').filter({hasText:'อ่านข้อมูลช้า'}).waitFor({timeout:7000});
  assert.equal(await h.page.locator('.library-metric').first().innerText(),total);assert.match(await h.page.locator('.library-live').innerText(),/ข้อมูลยังไม่อัปเดต/);
  release?.();await h.page.unroute('**/api/v1/content/library-workspace?*');
  await h.page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});
  const hidden=reads();await new Promise(r=>setTimeout(r,5500));assert.equal(reads(),hidden);
  assert.ok(h.requests.every(v=>!v.includes('/devices/')&&!v.includes('/runtime-controls?')),'read failures send no recovery or device commands');
 }finally{release?.();await h.close();}
});
