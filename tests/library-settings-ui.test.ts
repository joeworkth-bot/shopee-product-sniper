import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {libraryUploadFixture} from './library-upload-fixture.js';

test('library owns upload settings, retains concurrent drafts and cancels cleanup without changing business controls',{timeout:90000},async()=>{
 const f=await libraryUploadFixture('http://127.0.0.1:5399'),writes:string[]=[],errors:string[]=[];
 f.api.addHook('onRequest',async request=>{if(!['GET','HEAD','OPTIONS'].includes(request.method))writes.push(request.url);});
 const address=await f.api.listen({host:'127.0.0.1',port:0});
 const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5399,strictPort:true}});
 await vite.listen();const browser=await chromium.launch({headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1536,height:900}});page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:5399/#library/settings/upload');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(f.token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
  const drawer=page.getByRole('dialog',{name:'ตั้งค่าการอัปโหลด',exact:true});await drawer.waitFor();
  assert.equal(await page.getByRole('switch',{name:'อัปโหลดอัตโนมัติ',exact:true}).count(),1);
  assert.equal(await page.getByLabel('รูปแบบอัปโหลด',{exact:true}).count(),1);
  assert.equal(await drawer.getByRole('link',{name:'ปรับเป้าคัดสินค้ารายวันและเพดานส่งต่อบัญชี →',exact:true}).getAttribute('href'),'#scan/settings/selection');
  const policy=f.q.policy(),select=drawer.getByLabel('รูปแบบอัปโหลด',{exact:true});
  await select.selectOption('10');const order=f.q.uploadOrder();f.q.setUploadOrder(order.revision,{batchSize:15});
  await drawer.getByText('มีการตั้งค่าฉบับใหม่ · ข้อความที่กำลังแก้ยังอยู่',{exact:false}).waitFor({timeout:22000});
  assert.equal(await select.inputValue(),'10');assert.equal(await drawer.getByRole('button',{name:'บันทึกลำดับอัปโหลด',exact:true}).isDisabled(),true);assert.equal(writes.length,0);
  await drawer.getByRole('button',{name:'อ่านค่าล่าสุดแทนฟอร์มนี้',exact:true}).click();assert.equal(await select.inputValue(),'15');
  await select.selectOption('10');await drawer.getByRole('button',{name:'บันทึกลำดับอัปโหลด',exact:true}).click();await drawer.getByText('บันทึกลำดับแล้ว · ใช้กับงานถัดไป',{exact:true}).waitFor();
  assert.equal(f.q.uploadOrder().value.batchSize,10);assert.deepEqual(f.q.policy(),policy);assert.deepEqual(writes,['/api/v1/content/android/upload-order']);
  await drawer.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();
  assert.equal(await page.getByLabel('รูปแบบอัปโหลด',{exact:true}).count(),0,'no hidden duplicate editor');
  await page.getByRole('button',{name:/^คลังในคอมพิวเตอร์/}).click();const cleanup=page.getByRole('dialog',{name:'จัดการคลังในคอมพิวเตอร์',exact:true});
  await cleanup.getByRole('button',{name:'ตรวจรายการก่อนลบไฟล์',exact:true}).click();await cleanup.getByRole('region',{name:'รายการไฟล์ที่จะลบ',exact:true}).waitFor();
  await cleanup.getByRole('button',{name:'ยกเลิก',exact:true}).click();assert.equal(writes.includes('/api/v1/content/library/clear'),false);assert.deepEqual(f.q.policy(),policy);
  for(const width of [1536,390]){await page.setViewportSize({width,height:900});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));}
  await cleanup.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();await page.goto('http://127.0.0.1:5399/#devices/settings/device/REDMI_DEMO');
  const device=page.getByRole('dialog',{name:'ตั้งค่าเครื่อง · Redmi Note 12',exact:true});await device.waitFor();assert.equal(await device.getByLabel('ชื่อเครื่อง',{exact:true}).inputValue(),'Redmi Note 12');
  await device.getByLabel('ชื่อเครื่อง',{exact:true}).fill('ชื่อที่ยังไม่บันทึก');page.once('dialog',d=>d.dismiss());await device.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();assert.equal(await device.getByLabel('ชื่อเครื่อง',{exact:true}).inputValue(),'ชื่อที่ยังไม่บันทึก');
  page.once('dialog',d=>d.accept());await device.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();assert.equal(await device.count(),0);
  await page.goto('http://127.0.0.1:5399/#devices/channel/channel-01');const profile=page.getByRole('dialog',{name:'จัดการช่อง',exact:true});await profile.waitFor();await profile.getByLabel('ชื่อช่อง',{exact:true}).waitFor();assert.equal(await profile.getByLabel('Prompt ของช่อง',{exact:true}).count(),0,'shared Prompt has one editor in Production');await profile.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();
  assert.equal(writes.includes('/api/v1/content/android/devices'),false);assert.deepEqual(errors,[]);
 }finally{await browser.close();await vite.close();await f.close();}
});
