import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve,join} from 'node:path';
import {mkdirSync} from 'node:fs';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {libraryUploadFixture} from './library-upload-fixture.js';
import {fixturePng} from './content-fixtures.js';

// Browser plugin not available. Existing Playwright/disposable loopback fixtures
// exercise the rendered drawer. Mutations are intercepted; no live app/provider.
test('changed-data requeue uses required fresh snapshot and guarded revision through the two-action drawer',{timeout:120000},async()=>{
 const origin='http://127.0.0.1:5391',f=await libraryUploadFixture(origin),id=f.ids[0]!,savedPolicy=JSON.stringify(f.q.policy()),requestCount=f.store.requests().length;
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 const errors:string[]=[],writes:Array<{path:string;body:any}>=[],image='https://down-th.img.susercontent.com/file/changed-ui-product',title='รองเท้าจากข้อมูลสินค้าล่าสุด';
 try{
  const address=await f.api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5391,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1440,height:1000}});page.on('pageerror',e=>errors.push(e.message));
  await page.route(image,r=>r.fulfill({contentType:'image/png',body:fixturePng}));
  await page.route('**/api/v1/content/production-workspace**',async r=>{const response=await r.fetch(),data=await response.json();if(new URL(r.request().url()).pathname.includes('/detail/')){data.job.state='BLOCKED';data.job.updatedAt='2026-10-15T06:00:00.000Z';data.job.error='ข้อมูลสินค้าเปลี่ยน: ต้องตรวจงานรุ่นใหม่';}else if(data.rows){for(const row of data.rows)if(row.id===id){row.state='BLOCKED';row.updatedAt='2026-10-15T06:00:00.000Z';row.canRetry=true;row.retryReason=null;}}await r.fulfill({response,json:data});});
  await page.route('**/api/v1/content/jobs/'+id+'/retry-preview',r=>r.fulfill({json:{allowed:true,reason:null,expectedUpdatedAt:'2026-10-15T06:00:00.000Z',original:{prompt:'original product prompt',preset:null,refs:[]},latest:{prompt:'latest prompt: '+title,preset:null,refs:[]},latestFingerprint:'b'.repeat(64),diff:['ชื่อและภาพสินค้าจากข้อมูลล่าสุด'],requiresFreshProduct:true,replacementProduct:{title,imageUrl:image,observationId:'qualified-new-observation',observedAt:'2026-10-15T06:00:00.000Z'}}}));
  await page.route('**/api/v1/content/jobs/'+id+'/retry',async r=>{writes.push({path:new URL(r.request().url()).pathname,body:r.request().postDataJSON()});assert.ok(r.request().headers()['idempotency-key']);await r.fulfill({json:{job:{...f.store.job(id),id:'reviewed-new-revision',revision:2}}});});
  await page.goto(origin+'/#production/job/'+id);await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(f.token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
  const dialog=page.getByRole('dialog');await dialog.getByRole('button',{name:'ผลิตใหม่เฉพาะช่องนี้',exact:true}).waitFor();
  const out=resolve('output/product-data-refresh');mkdirSync(out,{recursive:true});const section=dialog.locator('.production-action-list');await section.scrollIntoViewIfNeeded();await section.screenshot({path:join(out,'changed-data-desktop.png')});await page.setViewportSize({width:390,height:844});await section.screenshot({path:join(out,'changed-data-mobile.png')});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await dialog.getByRole('button',{name:'ผลิตใหม่เฉพาะช่องนี้',exact:true}).click();await dialog.getByText('รับคำสั่งผลิตใหม่เฉพาะช่องนี้แล้ว · รอคิวตามเงื่อนไข',{exact:true}).waitFor();assert.equal(writes.length,1);assert.equal(writes[0]!.body.promptSource,'latest');assert.equal(writes[0]!.body.latestFingerprint,'b'.repeat(64));assert.equal(writes[0]!.body.expectedUpdatedAt,'2026-10-15T06:00:00.000Z');assert.equal(JSON.stringify(f.q.policy()),savedPolicy);assert.equal(f.store.requests().length,requestCount);assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await f.close();}
});
