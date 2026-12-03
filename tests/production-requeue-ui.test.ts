import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {createApiServer} from '../src/api/server.js';
import {requeueFixture} from './helpers/production-requeue-fixture.js';

test('production requeue inspection is read-only, shows reasons, and a lost acknowledgement reuses the same command',{timeout:90000},async()=>{
 const f=await requeueFixture(3),token='production-bulk-browser-'.repeat(4),blocked=f.jobs[0]!;blocked.state='BLOCKED';blocked.operationId='original-pending';blocked.submissions=1;f.store.putJob(blocked);const before=(f.store.db.prepare('SELECT count(*) n FROM jobs').get() as {n:number}).n;f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5334'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5334,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1366,height:900}}),keys:string[]=[],writes:string[]=[];
 page.on('request',request=>{if(request.url().includes('/api/')&&request.method()==='POST')writes.push(new URL(request.url()).pathname);});
 await page.route('**/production-workspace/requeue-all',async route=>{keys.push(route.request().headers()['idempotency-key']!);const response=await route.fetch();if(keys.length===1)await route.abort('failed');else await route.fulfill({response});});
 await page.goto('http://127.0.0.1:5334/#production');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
 const inspect=page.getByRole('button',{name:'ตรวจรายการที่นำกลับเข้าคิวได้',exact:true});await inspect.waitFor();await page.getByLabel('ช่องผลิต',{exact:true}).selectOption(f.channel);await page.getByRole('button',{name:'กรอง ต้องจัดการ',exact:true}).click();await inspect.click();const drawer=page.getByRole('dialog',{name:'ตรวจงานผลิตที่นำกลับเข้าคิวได้'});await drawer.getByText('ตรงตัวกรองทุกหน้า 3 รายการ · นำกลับได้ 2 · ทำไม่ได้ 1',{exact:true}).waitFor();assert.equal(writes.filter(path=>path.endsWith('requeue-all')).length,0);await drawer.getByText('รายการที่ทำไม่ได้ (1)',{exact:true}).waitFor();assert.match(await drawer.innerText(),/ล้มเหลว|เดิม/);
 assert.ok((await drawer.getByRole('button',{name:'ยืนยันนำกลับเข้าคิว 2 รายการ',exact:true}).boundingBox())!.height>=40,'drawer confirmation keeps its normal control size');const evidence=resolve('data/ui-production-requeue');mkdirSync(evidence,{recursive:true});await page.screenshot({path:resolve(evidence,'desktop.png')});await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await page.screenshot({path:resolve(evidence,'mobile.png')});
 await drawer.getByRole('button',{name:'ยืนยันนำกลับเข้าคิว 2 รายการ',exact:true}).click();const retry=drawer.getByRole('button',{name:'ตรวจผลคำสั่งเดิมอีกครั้ง',exact:true});await retry.waitFor();await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='ตรวจผลคำสั่งเดิมอีกครั้ง'&&!b.disabled));await retry.click();await drawer.getByText('นำกลับคิวแล้ว 2 รายการ · ไม่สำเร็จ 0 รายการ',{exact:true}).waitFor();assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);assert.equal(await drawer.getByRole('button',{name:/ยืนยันนำกลับเข้าคิว/}).count(),0);await drawer.getByText('กลับเข้าคิวแล้ว · รอเปิดระบบผลิต',{exact:true}).waitFor();
 const detail=(await api.inject({url:'/api/v1/content/jobs/'+blocked.id,headers:{authorization:'Bearer '+token}})).json();assert.equal(detail.job.state,'BLOCKED');assert.ok(before>=3);
 }finally{await browser?.close();await vite?.close();await api.close();f.close();}
});
