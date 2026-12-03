import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {libraryUploadFixture} from './library-upload-fixture.js';

test('bulk requeue preview uses all filtered pages and remains usable on desktop and mobile',{timeout:120000},async()=>{
 const f=await libraryUploadFixture('http://127.0.0.1:5295');let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;const errors:string[]=[];
 try{const address=await f.api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5295,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1536,height:900}});page.on('pageerror',e=>errors.push(e.message));await page.goto('http://127.0.0.1:5295/#library');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(f.token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');await page.locator('.library-uploads-table tbody tr').first().waitFor();await page.getByRole('button',{name:'ตรวจรายการที่นำกลับเข้าคิวได้',exact:true}).click();const dialog=page.getByRole('dialog',{name:'ตรวจรายการที่นำกลับเข้าคิวได้'});await dialog.waitFor();assert.match(await dialog.getByRole('status').innerText(),/ตรงตัวกรองทุกหน้า 36 รายการ/);assert.ok(await dialog.getByRole('button',{name:/ยืนยันนำกลับเข้าคิว/}).isEnabled());await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));assert.ok(await dialog.getByRole('button',{name:/ยืนยันนำกลับเข้าคิว/}).isVisible());assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await f.close();}
});
