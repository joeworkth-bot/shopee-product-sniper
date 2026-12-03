import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {createApiServer} from '../src/api/server.js';

// Replaces obsolete per-day manual hold UI with the user-approved permanent retirement flow.
test('two-action drawer preserves unknown retry fences and supports explicit all-channel retirement and restore',{timeout:120000},async()=>{
 const f=contentFixture(),origin='http://127.0.0.1:5432',token='manual-hold-ui-fixture-'.repeat(3);
 for(let i=4;i<=6;i++){const channel=f.store.channels()[0]!;f.store.putChannel({...channel,id:'channel-0'+i,name:'ช่องทดสอบ '+i});}
 const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const channel of f.store.channels())f.store.putChannel({...channel,revision:channel.revision+1,presenterAssetId:presenter.id});
 const batch=startDaily(f.service,'manual-ui-first-batch',undefined,['1:1']),cohort=batch.jobs.filter(j=>j.product.itemId==='1'),job=cohort[0]!;job.state='DEFERRED';job.operationId='ui-original-pending';job.submissions=1;job.stage='ugc';job.error='ผล Meta ยังไม่ทราบ';job.checkpoint={jobId:job.id,requestId:job.operationId,stage:'ugc',sendAttempted:true,prompt:'Synthetic only'};f.service.saveJob(job);f.store.putRequest({id:job.operationId,jobId:job.id,stage:'ugc',status:'WAITING',attempt:1,promptHash:createHash('sha256').update('Synthetic only').digest('hex'),checkpoint:job.checkpoint,recovery:{scope:'job',checks:3,exhausted:true,manual:false,nextCheckAt:null,reason:'synthetic exhausted'},createdAt:job.createdAt,updatedAt:job.updatedAt});f.service.pause(batch.id);f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:[origin],commands:{scan:()=>{throw Error('No scan');},pause:()=>'',resume:()=>''}});let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;

 try{const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5432,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1920,height:900}}),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(origin+'/#production/job/'+job.id);await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
 const dialog=page.getByRole('dialog',{name:'จัดการงานผลิต'});await dialog.getByRole('button',{name:'พักใช้สินค้านี้ทุกช่อง',exact:true}).waitFor();
 assert.equal(await dialog.locator('.production-action-list>section').count(),2);assert.equal(await dialog.getByRole('button',{name:'ลองรับผลคำขอเดิมต่อ',exact:true}).isDisabled(),false,'an unresolved original request exposes an enabled resume button');assert.equal(await dialog.getByRole('button',{name:'ผลิตใหม่เฉพาะช่องนี้',exact:true}).isDisabled(),true,'an unresolved original request cannot be retried from its direct link');assert.equal(await dialog.getByRole('button',{name:'ตรวจเงื่อนไขก่อนพักสินค้า'}).count(),0);
 const out=resolve('output/retirement-ui');mkdirSync(out,{recursive:true});
 for(const viewport of [{width:1920,height:900},{width:1366,height:768},{width:390,height:844}]){await page.setViewportSize(viewport);await page.screenshot({path:join(out,'actions-'+viewport.width+'.png')});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));}
 await dialog.getByRole('button',{name:'พักใช้สินค้านี้ทุกช่อง',exact:true}).click();const reason=dialog.getByLabel('เหตุผลที่พักใช้');await reason.fill('');assert.equal(await dialog.getByRole('button',{name:'ยืนยันพักใช้ทุกช่อง'}).isDisabled(),true);await reason.fill('ติดข้อจำกัดด้านลิขสิทธิ์');await dialog.getByRole('button',{name:'ยืนยันพักใช้ทุกช่อง'}).click();await dialog.getByText('พักใช้สินค้านี้ทุกช่องแล้ว',{exact:false}).waitFor();await page.screenshot({path:join(out,'retired-mobile.png')});
 const response=await fetch(address+'/api/v1/content/retired-products',{headers:{Authorization:'Bearer '+token}});const registry=await response.json() as {items:Array<{productId:string;channels:number;reason:string}>};assert.equal(registry.items.length,1);assert.equal(registry.items[0]!.productId,'1:1');assert.equal(registry.items[0]!.channels,6);
 await dialog.getByRole('button',{name:'ปิดแผงจัดการ'}).click();await page.evaluate(()=>{location.hash='scan/retired';});await page.getByRole('heading',{name:'สินค้าที่ถูกพักใช้',exact:true}).waitFor();await page.getByRole('cell',{name:'ติดข้อจำกัดด้านลิขสิทธิ์',exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'นำกลับมาใช้',exact:true}).count(),0);await page.setViewportSize({width:1920,height:900});await page.screenshot({path:join(out,'scan-retired-desktop.png')});await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await page.screenshot({path:join(out,'scan-retired-mobile.png')});await page.getByRole('button',{name:'ยกเลิกพักใช้สินค้า',exact:true}).click();await page.getByText('ยังไม่มีสินค้าที่ถูกพักใช้',{exact:true}).waitFor();const restored=await(await fetch(address+'/api/v1/content/retired-products',{headers:{Authorization:'Bearer '+token}})).json() as {items:unknown[]};assert.equal(restored.items.length,0);assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await api.close();f.close();}
});
