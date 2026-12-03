import test from 'node:test';import assert from 'node:assert/strict';import {resolve} from 'node:path';
import {createServer} from 'vite';import {chromium} from 'playwright';import {libraryUploadFixture} from './library-upload-fixture.js';
test('clear drawer distinguishes accepted, partial and complete receipts without invoking deletion',{timeout:60000},async()=>{
 const origin='http://127.0.0.1:5388',f=await libraryUploadFixture(origin),api=await f.api.listen({host:'127.0.0.1',port:0});
 const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5388,strictPort:true}});await vite.listen();const browser=await chromium.launch({headless:true});
 try{const page=await browser.newPage({viewport:{width:1536,height:900}}),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 const operation={id:'fixture-clear',kind:'library-clear',state:'WAITING',scope:{publishedOnly:true},targets:[1,2,3].map(n=>({jobId:String(n),revision:1})),cleared:[] as string[],pending:[] as Array<{jobId:string;reason:string}>,bytes:0,createdAt:new Date().toISOString()};let commands=0;
 await page.route('**/library/clear-preview',r=>r.fulfill({json:{scope:{publishedOnly:true},token:'fixture',count:3,clearable:3,pending:[],bytes:1024}}));
 await page.route('**/library/clear',r=>{commands++;return r.fulfill({json:operation});});
 await page.route('**/library/clear-operations/fixture-clear',r=>r.fulfill({json:operation}));
 await page.goto(origin+'/#library/settings/cleanup');await page.getByLabel('API URL',{exact:true}).fill(api);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)',{exact:true}).fill(f.token);await page.getByRole('button',{name:'เชื่อมต่อ',exact:true}).click();
 const drawer=page.getByRole('dialog',{name:'จัดการคลังในคอมพิวเตอร์',exact:true});await drawer.getByRole('button',{name:'ตรวจรายการก่อนลบไฟล์',exact:true}).click();await drawer.getByText(/ขนาดไฟล์ต้นทางประมาณ.*ไม่รวมสำเนาทั้งหมด/).waitFor();assert.match(await drawer.innerText(),/เรียกคืนผ่านระบบนี้ไม่ได้/);
 await drawer.getByRole('button',{name:'ยืนยันลบไฟล์ที่ลบได้',exact:true}).click();await drawer.getByText(/รับคำสั่งแล้ว.*ยังไม่เสร็จ/).waitFor();assert.equal(commands,1);
 operation.cleared=['1'];operation.pending=[{jobId:'2',reason:'ยังไม่ทราบผล'}];await drawer.getByRole('button',{name:'อ่านความคืบหน้า',exact:true}).click();await drawer.getByText(/ลบไฟล์แล้ว 1 จาก 3.*ยังลบไม่ได้ 1.*กำลังตรวจต่อ 1/).waitFor();
 operation.state='COMPLETE';operation.cleared=['1','2','3'];operation.pending=[];await drawer.getByRole('button',{name:'อ่านความคืบหน้า',exact:true}).click();await drawer.getByText(/ลบไฟล์เสร็จแล้ว 3 จาก 3/).waitFor();
 await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));assert.equal(commands,1);assert.equal(f.store.requests().length,0);assert.equal((f.store.db.prepare('SELECT count(*) n FROM library_tombstones').get() as {n:number}).n,0);assert.deepEqual(errors,[]);
 }finally{await browser.close();await vite.close();await f.close();}
});
