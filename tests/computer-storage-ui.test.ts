import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {libraryUploadFixture} from './library-upload-fixture.js';
import {libraryRetentionPolicy,setLibraryRetentionPolicy} from '../src/content/library-retention.js';

test('computer storage matches phone controls, saves retention explicitly, protects drafts and keeps manual preview',{timeout:120000},async()=>{
 const origin='http://127.0.0.1:5291',f=await libraryUploadFixture(origin),api=await f.api.listen({host:'127.0.0.1',port:0});
 const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5291,strictPort:true}});await vite.listen();
 const browser=await chromium.launch({headless:true});try{
  const page=await browser.newPage({viewport:{width:1366,height:900}}),writes:Array<{path:string;body:unknown}>=[],errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(['POST','PATCH','DELETE'].includes(r.method()))writes.push({path:new URL(r.url()).pathname,body:r.postDataJSON()});});
  let fail=true;await page.route('**/api/v1/content/library/retention-policy',async route=>{if(route.request().method()==='GET'&&fail){await route.fulfill({status:503,json:{error:'Fixture storage read unavailable'}});return;}await route.continue();});
  await page.addInitScript(()=>localStorage.setItem('sniper-settings-guide-hidden-v1','true'));await page.goto(origin+'/#library/settings/cleanup');await page.getByLabel('API URL').fill(api);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(f.token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
  const drawer=page.getByRole('dialog',{name:'จัดการคลังในคอมพิวเตอร์',exact:true}),region=drawer.getByRole('region',{name:'คลังในคอมพิวเตอร์',exact:true});await region.waitFor();
  await region.getByText('ทำรายการไม่ได้ตามข้อมูลที่ได้รับ',{exact:true}).waitFor();await region.getByText('รายละเอียดทางเทคนิค',{exact:true}).click();await region.getByText(/Fixture storage read unavailable/).waitFor();assert.equal(writes.length,0);fail=false;await region.getByRole('button',{name:'อ่านการตั้งค่าคลังใหม่'}).click();
  const toggle=region.getByRole('switch',{name:'ลบไฟล์ในคอมพิวเตอร์เมื่อครบวันที่กำหนดหลังรับคำสั่งส่ง',exact:true}),days=region.getByLabel('เก็บไฟล์หลังรับคำสั่งส่ง (วัน)',{exact:true}),save=region.getByRole('button',{name:'บันทึกการล้างคลิปอัตโนมัติ',exact:true});await toggle.waitFor();assert.equal(await toggle.isChecked(),false);assert.equal(await days.inputValue(),'7');assert.equal(await save.isDisabled(),true);
  const textBounds=await region.locator('.settings-toggle-row>div').boundingBox(),switchBounds=await toggle.boundingBox();assert.ok(textBounds&&switchBounds);assert.ok(switchBounds.x>=textBounds.x+textBounds.width-1,'switch stays beside its explanation like phone storage');
  await mkdir('validation/ui',{recursive:true});await page.screenshot({path:resolve('validation/ui/computer-storage-default.png')});
  await days.fill('0');assert.equal(await save.isDisabled(),true);await days.fill('14');await toggle.check();assert.equal(writes.length,0,'draft is never persisted implicitly');await save.click();await region.getByText('บันทึกแล้ว · ระบบจะล้างคลิปที่ครบอายุในรอบตรวจถัดไป',{exact:true}).waitFor();
  assert.deepEqual(libraryRetentionPolicy(f.store),{revision:2,value:{enabled:true,keepDays:14}});assert.equal(writes.filter(w=>w.path.endsWith('/retention-policy')).length,1);
  await days.fill('21');setLibraryRetentionPolicy(f.store,{revision:2,value:{enabled:false,keepDays:30}},'external-retention');await page.evaluate(()=>window.dispatchEvent(new Event('online')));await region.getByText(/มีการตั้งค่าฉบับใหม่ · ข้อความที่กำลังแก้ยังอยู่/).waitFor();assert.equal(await days.inputValue(),'21');assert.equal(await save.isDisabled(),true);
  await region.getByRole('button',{name:'อ่านค่าล่าสุดแทนฟอร์มนี้',exact:true}).click();assert.equal(await days.inputValue(),'30');assert.equal(await toggle.isChecked(),false);
  await region.getByRole('button',{name:'ตรวจรายการก่อนลบไฟล์',exact:true}).click();await region.getByRole('region',{name:'รายการไฟล์ที่จะลบ',exact:true}).waitFor();await region.getByRole('button',{name:'ยกเลิก',exact:true}).click();assert.equal(writes.some(w=>w.path.endsWith('/library/clear')),false);
  await mkdir('validation/ui',{recursive:true});for(const width of [1366,390]){await page.setViewportSize({width,height:900});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await page.screenshot({path:resolve('validation/ui/computer-storage-'+width+'.png')});}
  assert.deepEqual(errors,[]);assert.equal(f.store.db.prepare('SELECT count(*) n FROM library_tombstones').get()&&(f.store.db.prepare('SELECT count(*) n FROM library_tombstones').get() as {n:number}).n,0);
 }finally{await browser.close();await vite.close();await f.close();}
});
