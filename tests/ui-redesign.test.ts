import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createServer} from 'vite';
import {chromium,type Page} from 'playwright';
import {libraryUploadFixture} from './library-upload-fixture.js';

const origin='http://127.0.0.1:5401';
async function login(page:Page,address:string,token:string,hash:string){
 await page.goto(origin+'/'+hash);await page.getByLabel('API URL',{exact:true}).fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)',{exact:true}).fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)',{exact:true}).press('Enter');
}
async function rejectBack(page:Page,hash:string){
 const asked=page.waitForEvent('dialog');await page.evaluate(()=>history.back());const dialog=await asked;assert.equal(dialog.type(),'confirm');await dialog.dismiss();await page.waitForFunction(expected=>location.hash===expected,hash);
}

test('Production tabs retain drafts without discard prompts, pending work blocks tabs, and actual close confirms once',{timeout:90000},async()=>{
 const f=await libraryUploadFixture(origin),writes:string[]=[];f.api.addHook('onRequest',async r=>{if(!['GET','HEAD','OPTIONS'].includes(r.method))writes.push(r.url);});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const address=await f.api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5401,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage(),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));let prompts=0;page.on('dialog',d=>{prompts++;void d.accept();});
  await login(page,address,f.token,'#production/settings/prompt');const drawer=page.getByRole('dialog',{name:'ตั้งค่าการผลิต'}),tabs=drawer.getByRole('navigation',{name:'หมวดตั้งค่าการผลิต'}),input=drawer.getByLabel('คำสั่งร่วมทุกช่อง (Prompt)');await input.waitFor();const draft='LOCAL_UNSAVED_DRAFT · ใช้สินค้าจริงและภาษาไทย';await input.fill(draft);
  await tabs.getByRole('button',{name:'คิวผลิต',exact:true}).click();await page.waitForFunction(()=>location.hash==='#production/settings/queue');await tabs.getByRole('button',{name:'เชื่อมต่อ Meta',exact:true}).click();await page.waitForFunction(()=>location.hash==='#production/settings/meta');await tabs.getByRole('button',{name:'คำสั่งร่วมทุกช่อง',exact:true}).click();await input.waitFor();assert.equal(await input.inputValue(),draft);assert.equal(prompts,0,'Kept forms are not discarded on internal tabs');
  await tabs.getByRole('button',{name:'เชื่อมต่อ Meta',exact:true}).click();await drawer.getByRole('button',{name:'ตั้งค่า Meta',exact:true}).click();let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),ready=new Promise<void>(r=>started=r);await page.route('**/android/system/diagnostics',async r=>{started();await gate;await r.fulfill({json:{checkedAt:new Date().toISOString(),liveVerified:false,checks:Object.fromEntries(['python','adb','appium','credentials','usb'].map(k=>[k,{state:'unknown',detail:'fixture read only'}])),devices:[]}});});await drawer.getByRole('button',{name:'ตรวจ Worker',exact:true}).click();await ready;await tabs.getByRole('button',{name:'คิวผลิต',exact:true}).click();assert.equal(new URL(page.url()).hash,'#production/settings/meta','Busy descendant still fences a retained tab');assert.equal(prompts,0);release();await drawer.getByText('ผลตรวจเครื่องมือและข้อมูลบัญชีที่บันทึก',{exact:true}).waitFor();await drawer.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).waitFor({state:'visible'});await page.waitForFunction(()=>!document.querySelector<HTMLButtonElement>('dialog[aria-label] button[aria-label="ปิดแผงจัดการ"]')?.disabled&&document.querySelector('dialog')?.getAttribute('aria-busy')==='false');
  await tabs.getByRole('button',{name:'คำสั่งร่วมทุกช่อง',exact:true}).click();assert.equal(await input.inputValue(),draft);await drawer.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();await drawer.waitFor({state:'detached'});assert.equal(prompts,1,'Actual close confirms once');assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await f.api.close();f.db.close();}
});

test('shared drawers lock pending saves and protect same-page Back drafts while Android setup survives initial Meta failure',{timeout:120000},async()=>{
 const f=await libraryUploadFixture(origin),writes:string[]=[],errors:string[]=[];
 f.api.addHook('onRequest',async request=>{if(!['GET','HEAD','OPTIONS'].includes(request.method))writes.push(request.url);});
 const address=await f.api.listen({host:'127.0.0.1',port:0});const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5401,strictPort:true}});
 await vite.listen();const browser=await chromium.launch({headless:true});let releaseSave:()=>void=()=>{},releaseTools:()=>void=()=>{};
 try{
  let page=await browser.newPage({viewport:{width:1440,height:900}});page.on('pageerror',e=>errors.push(e.message));
  await login(page,address,f.token,'#settings/overview');await page.getByRole('button',{name:'การแจ้งเตือน',exact:true}).click();
  let notifications=page.getByRole('dialog',{name:'การแจ้งเตือน',exact:true}),toggle=notifications.getByRole('switch',{name:'แจ้งเตือน Windows',exact:true});await toggle.waitFor();
  const before=await toggle.isChecked();await toggle.click();await rejectBack(page,'#settings/notifications');assert.equal(await toggle.isChecked(),!before,'Back rejection retains the same-page draft');
  let sidebarRejects=0;page.once('dialog',dialog=>{sidebarRejects++;void dialog.dismiss();});await page.getByRole('button',{name:'ตั้งค่าระบบ',exact:true}).evaluate(button=>(button as HTMLElement).click());await page.waitForFunction(()=>location.hash==='#settings/notifications');assert.equal(sidebarRejects,1,'same-page Sidebar command still guards a changed destination');assert.equal(await toggle.isChecked(),!before);
  let settingsConfirmations=0;const acceptSettings=(dialog:import('playwright').Dialog)=>{settingsConfirmations++;void dialog.accept();};page.on('dialog',acceptSettings);
  await notifications.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();await page.waitForFunction(()=>location.hash==='#settings/overview');await page.getByRole('button',{name:'การแจ้งเตือน',exact:true}).click();await toggle.waitFor();assert.equal(await toggle.isChecked(),before,'accepted discard restores the saved notification value');assert.equal(settingsConfirmations,1,'reopening a discarded form does not ask again');
  await toggle.click();await page.getByRole('button',{name:'การแสดงผล',exact:true}).evaluate(button=>(button as HTMLElement).click());await page.getByRole('dialog',{name:'การแสดงผล',exact:true}).waitFor();await page.waitForFunction(()=>location.hash==='#settings/appearance');assert.equal(settingsConfirmations,2,'accepted category change confirms exactly once');await page.getByRole('button',{name:'การแจ้งเตือน',exact:true}).evaluate(button=>(button as HTMLElement).click());await toggle.waitFor();assert.equal(await toggle.isChecked(),before,'accepted category change also discards the hidden notification draft');assert.equal(settingsConfirmations,2);await notifications.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();await page.waitForFunction(()=>location.hash==='#settings/overview');page.off('dialog',acceptSettings);
  await page.close();page=await browser.newPage({viewport:{width:1440,height:900}});page.on('pageerror',e=>errors.push(e.message));await login(page,address,f.token,'#settings/overview');await page.getByRole('button',{name:'การแจ้งเตือน',exact:true}).click();notifications=page.getByRole('dialog',{name:'การแจ้งเตือน',exact:true});toggle=notifications.getByRole('switch',{name:'แจ้งเตือน Windows',exact:true});await toggle.waitFor();await toggle.click();
  let saveSent=false;const saveWait=new Promise<void>(resolve=>{releaseSave=resolve;});
  await page.route('**/api/v1/content/android/notifications',async route=>{if(route.request().method()==='PATCH'){saveSent=true;await saveWait;}await route.continue();});
  await notifications.getByRole('button',{name:'บันทึกการแจ้งเตือน',exact:true}).click();await page.waitForFunction(()=>document.querySelector<HTMLDialogElement>('dialog[open]')?.getAttribute('aria-busy')==='true');assert.equal(saveSent,true);
  assert.equal(await notifications.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).isDisabled(),true);
  await page.getByRole('button',{name:'ตั้งค่าระบบ',exact:true}).evaluate(button=>(button as HTMLElement).click());await page.waitForFunction(()=>location.hash==='#settings/notifications');assert.equal(await notifications.isVisible(),true,'pending save also blocks the same-page Sidebar command');
  await page.keyboard.press('Escape');await page.evaluate(()=>history.back());await page.waitForFunction(()=>location.hash==='#settings/notifications');assert.equal(await notifications.isVisible(),true,'pending save remains open through Escape and Back');
  releaseSave();await notifications.getByText('บันทึกการแจ้งเตือนแล้ว',{exact:true}).waitFor();await notifications.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();await page.waitForFunction(()=>location.hash==='#settings/overview');
  assert.equal(writes.filter(path=>path==='/api/v1/content/android/notifications').length,1);

  await page.getByRole('button',{name:'สแกนสินค้า',exact:true}).click();await page.getByRole('button',{name:/^เป้าสินค้าต่อวัน/}).click();
  const selection=page.getByRole('dialog',{name:'เป้าสินค้าต่อวัน',exact:true}),target=selection.getByLabel('เป้ารายวัน',{exact:true});await target.waitFor();await target.fill('27');await rejectBack(page,'#scan/settings/selection');assert.equal(await target.inputValue(),'27','Scan Back rejection preserves its draft');
  let scanSidebarRejects=0;page.once('dialog',dialog=>{scanSidebarRejects++;void dialog.dismiss();});await page.getByRole('button',{name:'สแกนสินค้า',exact:true}).evaluate(button=>(button as HTMLElement).click());await page.waitForFunction(()=>location.hash==='#scan/settings/selection');assert.equal(scanSidebarRejects,1);assert.equal(await target.inputValue(),'27','same-page Scan Sidebar rejection preserves its draft');
  let confirmations=0;const accept=(dialog:import('playwright').Dialog)=>{confirmations++;void dialog.accept();};page.on('dialog',accept);await selection.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();await page.waitForFunction(()=>location.hash==='#scan');page.off('dialog',accept);assert.equal(confirmations,1,'committed close does not ask twice');

  await page.route('**/api/v1/content/status?summary=1',route=>route.fulfill({status:503,json:{error:'fixture Meta initially unavailable'}}));
  await page.goto(origin+'/#devices/settings/android');const android=page.getByRole('dialog',{name:'การเชื่อมต่อ Android',exact:true});await android.waitFor();await android.getByRole('button',{name:'เชื่อมต่อ Android',exact:true}).click();await android.getByText('ตั้งค่าขั้นสูง (ADB / Appium)',{exact:true}).click();
  const adb=android.getByLabel('ADB path',{exact:true});await adb.waitFor();assert.ok(await adb.inputValue(),'Android tools are readable without Content settings');
  let toolsSent=false;const toolsWait=new Promise<void>(resolve=>{releaseTools=resolve;});
  await page.route('**/api/v1/content/android/tools',async route=>{if(route.request().method()==='PATCH'){toolsSent=true;await toolsWait;await route.fulfill({json:route.request().postDataJSON().value});}else await route.continue();});
  await adb.fill('C:/synthetic-fixture/adb.exe');await android.getByRole('button',{name:'บันทึกการเชื่อมต่อ Android',exact:true}).click();await page.waitForFunction(()=>document.querySelector<HTMLDialogElement>('dialog[open]')?.getAttribute('aria-busy')==='true');assert.equal(toolsSent,true);
  assert.equal(await android.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).isDisabled(),true,'inline wizard registers pending work with outer drawer');await page.keyboard.press('Escape');assert.equal(await android.isVisible(),true);releaseTools();await android.getByText('บันทึกการเชื่อมต่อ Android แล้ว',{exact:true}).waitFor();
  await android.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();assert.equal(writes.some(path=>path.includes('/daily/start')||path.includes('/jobs/')||path.includes('/scan')),false);
  assert.deepEqual(errors,[]);
 }finally{releaseSave();releaseTools();await browser.close();await vite.close();await f.close();}
});

test('Meta recovery evidence fields reject drawer dismissal without issuing a new provider request',{timeout:90000},async()=>{
 const f=await libraryUploadFixture(origin),writes:string[]=[],errors:string[]=[];
 f.api.addHook('onRequest',async request=>{if(!['GET','HEAD','OPTIONS'].includes(request.method))writes.push(request.url);});
 const address=await f.api.listen({host:'127.0.0.1',port:0}),vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5401,strictPort:true}});await vite.listen();const browser=await chromium.launch({headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1366,height:900}});page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/v1/content/account/quarantine',route=>route.fulfill({json:{hash:'a'.repeat(64),quarantine:{requests:[{requestId:'original-fixture-request',jobId:f.ids[0],stage:'ugc',createdAt:new Date().toISOString()}]}}}));
  await login(page,address,f.token,'#production/settings/meta');const drawer=page.getByRole('dialog',{name:'ตั้งค่าการผลิต',exact:true});await drawer.getByRole('button',{name:'อ่านคำขอเดิม',exact:true}).click();await drawer.getByRole('button',{name:'ตรวจคำขอนี้',exact:true}).click();
  const original=drawer.getByLabel('ข้อความคำขอเดิมแบบครบถ้วน'),url=drawer.getByLabel('URL บทสนทนาเดิม');await original.fill('ข้อความหลักฐานเดิมที่ยังไม่บันทึก');await url.fill('https://www.meta.ai/prompt/original_fixture');await drawer.getByRole('checkbox',{name:'ตรวจผลเดิมและยืนยันว่าเสร็จแล้ว',exact:true}).check();
  page.once('dialog',dialog=>dialog.dismiss());await drawer.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();assert.equal(await drawer.isVisible(),true);assert.equal(await original.count(),1,'recovery fields remain visible after rejected close: '+await drawer.innerText());assert.equal(await original.inputValue(),'ข้อความหลักฐานเดิมที่ยังไม่บันทึก');assert.equal(await url.inputValue(),'https://www.meta.ai/prompt/original_fixture');
  let confirmations=0;const accept=(dialog:import('playwright').Dialog)=>{confirmations++;void dialog.accept();};page.on('dialog',accept);await drawer.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();await page.waitForFunction(()=>location.hash==='#production');page.off('dialog',accept);assert.equal(confirmations,1);assert.equal(writes.length,0,'reading and cancelling evidence never sends or resolves work');assert.deepEqual(errors,[]);
 }finally{await browser.close();await vite.close();await f.close();}
});
