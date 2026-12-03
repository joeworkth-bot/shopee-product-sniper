import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {resolve} from 'node:path';
import {mkdirSync} from 'node:fs';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {createApiServer} from '../src/api/server.js';
import {productionWorkspace} from '../src/content/production-workspace.js';

test('queued product URL is projected without downloading or mutating generation references',()=>{
 const f=contentFixture();try{const batch=f.service.createBatch('image-projection'),job=batch.jobs[0]!;job.state='PREPARING';job.product.productAssetId=null;job.product.imageUrl='https://down-th.img.susercontent.com/file/image-fixture';f.store.putJob(job);const before=f.store.db.prepare('SELECT * FROM jobs ORDER BY id').all(),assets=f.store.db.prepare('SELECT * FROM assets ORDER BY id').all();const row=productionWorkspace(f.service,{channel:job.channelId,limit:50}).rows.find(r=>r.id===job.id)!;assert.equal(row.product.imageAssetId,null);assert.equal(row.product.imageUrl,job.product.imageUrl);assert.deepEqual(f.store.db.prepare('SELECT * FROM jobs ORDER BY id').all(),before);assert.deepEqual(f.store.db.prepare('SELECT * FROM assets ORDER BY id').all(),assets);
 }finally{f.close();}
});
test('production thumbnails display scan URLs and recover from missing local assets without request loops',{timeout:90000},async()=>{
 const f=contentFixture(),token='product-images-fixture-'.repeat(3),batch=f.service.createBatch('images-ui'),initial=productionWorkspace(f.service),base=initial.rows[0]!;f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5335'],contentRoot:f.root,commands:{scan:()=>{throw Error('no live scan');},pause:()=>'',resume:()=>''}});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;let missing=0,remoteFailures=0;
 try{const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),server:{host:'127.0.0.1',port:5335,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1920,height:1080}});
  await page.route('**/api/v1/content/production-workspace?*',r=>r.fulfill({json:{...initial,channels:[],rows:[{...base,id:'scan-url-only',product:{...base.product,title:'รูปจากสแกน',imageAssetId:null,imageUrl:'https://down-th.img.susercontent.com/file/scan-url'},publicStatus:'QUEUED'},{...base,id:'missing-asset',product:{...base.product,title:'รูปสำรอง',imageAssetId:'missing-image-fixture',imageUrl:'https://down-th.img.susercontent.com/file/fallback-url'},publicStatus:'QUEUED'},{...base,id:'remote-unavailable',product:{...base.product,title:'รูปโหลดไม่ได้',imageAssetId:null,imageUrl:'https://down-th.img.susercontent.com/file/unavailable'},publicStatus:'QUEUED'}],total:3,nextCursor:null}}));
  await page.route('**/api/v1/content/assets/missing-image-fixture/media',r=>{missing++;return r.fulfill({status:404,json:{error:'Asset missing'}});});
  await page.route('https://down-th.img.susercontent.com/file/*',r=>{if(r.request().url().endsWith('/unavailable')){remoteFailures++;return r.fulfill({status:404,body:''});}return r.fulfill({status:200,contentType:'image/png',body:fixturePng});});
  await page.goto('http://127.0.0.1:5335/#production');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');const rows=page.locator('.production-flow-table tbody tr');await rows.first().waitFor();
  for(const title of ['รูปจากสแกน','รูปสำรอง']){const img=page.getByRole('img',{name:'สินค้า '+title,exact:true});await img.waitFor();await img.evaluate(async(image:HTMLImageElement)=>{await image.decode();});assert.ok(await img.evaluate((image:HTMLImageElement)=>image.naturalWidth>0));}
  await rows.filter({hasText:'รูปโหลดไม่ได้'}).getByRole('button',{name:'โหลดไฟล์ไม่สำเร็จ · ลองอีกครั้ง'}).waitFor();assert.equal(missing,1);assert.equal(remoteFailures,1);await page.waitForTimeout(1200);assert.equal(missing,1);assert.equal(remoteFailures,1,'broken images must wait for a human retry');
  const evidence=resolve('output/ui-check/evidence');mkdirSync(evidence,{recursive:true});await page.screenshot({path:resolve(evidence,'product-images-desktop.png')});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 }finally{await browser?.close();await vite?.close();await api.close();f.close();}
});
