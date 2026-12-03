import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {chromium,type Page} from 'playwright';
import {createServer} from 'vite';
import {createApiServer} from '../src/api/server.js';
import {contentFixture,fixturePng} from './content-fixtures.js';

async function openSettingsCategory(page:Page,id:string){if(await page.getByRole('dialog').count())await page.keyboard.press('Escape');const labels:Record<string,string>={backup:'สำรองและกู้คืน',appearance:'การแสดงผล'};await page.getByRole('button',{name:labels[id]!,exact:true}).click();}
async function navigate(page:import('playwright').Page,name:string){const nav=page.getByRole('navigation',{name:'พื้นที่ทำงาน',exact:true});if(!await nav.isVisible())await page.getByRole('button',{name:'เปิดเมนู',exact:true}).click();await nav.getByRole('button',{name,exact:true}).click();}
test('desktop operations preserve navigation context, true loading, accessible state and reduced/rapid motion without commands',{timeout:120000},async()=>{
 const f=contentFixture(),token='sweet-spot-fixture-token-'.repeat(3);
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5207'],workspace:{store:f.store,service:f.service},contentRoot:f.root,commands:{scan:()=>{throw Error('read QA must not scan');},pause:()=>'',resume:()=>''}});
 let writes=0;api.addHook('onRequest',async r=>{if(!['GET','HEAD','OPTIONS'].includes(r.method))writes++;});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const address=await api.listen({host:'127.0.0.1',port:0});
  vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5207,strictPort:true}});await vite.listen();
  browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1920,height:1080}}),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('https://**/*',r=>r.fulfill({body:fixturePng,contentType:'image/png'}));
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/api/v1/runtime-controls',async r=>{await held;await r.continue();});
  await page.goto('http://127.0.0.1:5207/#overview');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
  await page.locator('.workspace-sync').filter({hasText:'เชื่อมต่อระบบบนคอมพิวเตอร์แล้ว'}).waitFor();
  assert.equal(await page.locator('.system-command-hero').count(),1);
  for(const viewport of [{width:1920,height:1080},{width:1366,height:768}]){
   await page.setViewportSize(viewport);const attention=await page.locator('.system-pipeline').boundingBox();assert.ok(attention&&attention.y+attention.height<viewport.height);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  }
  await navigate(page,'สแกนสินค้า');await page.waitForFunction(()=>document.activeElement?.id==='workspace-main',null,{timeout:5000}).catch(async e=>{console.log(JSON.stringify({focus:await page.evaluate(()=>({hash:location.hash,active:document.activeElement?.outerHTML?.slice(0,300),main:document.querySelector('#workspace-main')?.outerHTML.slice(0,200)})),errors}));throw e;});
  await page.locator('.automation-controls').waitFor();const scan=page.getByRole('status',{name:'สแกนอัตโนมัติ · กำลังอ่านสถานะ',exact:true});assert.equal(await scan.isVisible(),true);assert.equal(await page.getByRole('switch',{name:'สแกนอัตโนมัติ',exact:true}).count(),0,'unknown state must not fabricate an OFF switch');assert.match(await page.locator('.automation-controls').innerText(),/กำลังอ่าน/);release();
  const search=page.getByRole('searchbox',{name:'ค้นหาทั้งชุด'});await search.fill('product');await page.waitForTimeout(350);
  await page.getByRole('button',{name:'ประวัติสินค้า',exact:true}).click();await navigate(page,'คลังวิดีโอและอัปโหลด');await navigate(page,'สแกนสินค้า');
  assert.equal(await search.inputValue(),'product');assert.equal(await page.getByRole('button',{name:'ประวัติสินค้า',exact:true}).getAttribute('aria-pressed'),'true');
  await page.getByRole('button',{name:'บันทึกไว้',exact:true}).click();await page.getByRole('region',{name:'สินค้าที่บันทึกไว้'}).waitFor();await page.getByText('ยังไม่มีสินค้าที่บันทึกไว้ · เปิดจัดการสินค้าแล้วกดบันทึกไว้').waitFor();
  for(let i=0;i<20;i++){await navigate(page,i%2?'ภาพรวม':'คลังวิดีโอและอัปโหลด');}
  await page.waitForTimeout(250);assert.equal(await page.evaluate(()=>document.getAnimations().filter(a=>a.playState==='running'&&((a.effect as KeyframeEffect|null)?.target as Element|null)?.closest('[hidden]')).length),0,'hidden surfaces must not keep running animations');
  await navigate(page,'ตั้งค่าระบบ');assert.equal(await page.getByRole('dialog',{name:'เริ่มต้นตั้งค่าระบบ'}).count(),0);
  await openSettingsCategory(page,'backup');await page.getByText('ขอบเขต Backup ปัจจุบัน',{exact:true}).waitFor();assert.match(await page.locator('.backup-coverage').innerText(),/ไม่รวมฐานข้อมูล Content Studio/);
  await openSettingsCategory(page,'appearance');await page.getByRole('switch',{name:'ลดการเคลื่อนไหว',exact:true}).check();
  await page.keyboard.press('Escape');await navigate(page,'ผลิตคอนเทนต์');await page.getByRole('navigation',{name:'ตั้งค่าการผลิต',exact:true}).getByRole('button',{name:/^รับผลและลองใหม่/}).click();const delay=page.getByRole('spinbutton',{name:'ลองผลิตใหม่สูงสุด (ครั้ง)',exact:true});await delay.fill('2');page.once('dialog',d=>d.dismiss());await page.keyboard.press('Escape');assert.match(page.url(),/#production\/settings\/automation/);assert.equal(await delay.inputValue(),'2');page.once('dialog',d=>d.accept());await page.keyboard.press('Escape');
  await navigate(page,'ภาพรวม');assert.equal(await page.locator('[data-workspace-view=overview]').evaluate(el=>getComputedStyle(el).transform),'none');
  await page.emulateMedia({reducedMotion:'reduce'});
  for(let i=0;i<12;i++){await navigate(page,i%2?'ภาพรวม':'คลังวิดีโอและอัปโหลด');}
  assert.ok(await page.locator('[data-workspace-view=overview]').evaluate(el=>getComputedStyle(el).opacity==='1'));
  for(const viewport of [{width:390,height:844},{width:960,height:540}]){
   await page.setViewportSize(viewport);const toggle=page.getByRole('button',{name:'เปิดเมนู',exact:true});
    if(viewport.width===390){await toggle.click();const nav=page.getByRole('navigation',{name:'พื้นที่ทำงาน',exact:true});await nav.waitFor();assert.equal(await toggle.getAttribute('aria-controls'),'workspace-navigation');const boxes=await nav.getByRole('button').evaluateAll(es=>es.map(e=>{const b=e.getBoundingClientRect();return {x:b.x,y:b.y,width:b.width,height:b.height};}));assert.equal(boxes.length,10);assert.ok(boxes.every(b=>Math.abs(b.x-boxes[0]!.x)<1&&b.height>=44));assert.ok(boxes.every((b,i)=>i===0||b.y>=boxes[i-1]!.y+boxes[i-1]!.height));assert.equal(await nav.getByRole('button',{name:'ภาพรวม',exact:true}).evaluate(e=>document.activeElement===e),true);await page.keyboard.press('Escape');assert.equal(await toggle.getAttribute('aria-expanded'),'false');assert.equal(await toggle.evaluate(e=>document.activeElement===e),true);await toggle.click();await page.getByRole('button',{name:'ปิดเมนู',exact:true}).click();assert.equal(await toggle.evaluate(e=>document.activeElement===e),true);await toggle.click();await page.setViewportSize({width:960,height:540});await page.waitForFunction(()=>document.querySelector('.workspace-menu-toggle')?.getAttribute('aria-expanded')==='false');}
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  }
  assert.equal(writes,0,'navigation/filter/motion preferences never alter business state');assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await api.close();f.close();}
});
