import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {createApiServer} from '../src/api/server.js';
import {contentFixture} from './content-fixtures.js';

test('refresh automatically restores the saved tab connection, deep link and read-only workspace on desktop/mobile',async()=>{
 const f=contentFixture(),token='automatic-tab-fixture-token-'.repeat(2);f.contentDb.close();
 const writes:string[]=[];
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5188'],contentRoot:f.root,commands:{scan:()=>{throw Error('must not scan');},pause:()=>'',resume:()=>''}});
 api.addHook('onRequest',async req=>{if(!['GET','HEAD','OPTIONS'].includes(req.method))writes.push(req.url);});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const address=await api.listen({host:'127.0.0.1',port:0});
  vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5188,strictPort:true}});await vite.listen();
  browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1366,height:900}}),errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:5188/#scan');
  await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
  await page.locator('.workspace-sync').filter({hasText:'เชื่อมต่อระบบบนคอมพิวเตอร์แล้ว'}).waitFor();
  for(const width of [1366,390]){
   await page.setViewportSize({width,height:900});await page.reload();
   await page.locator('.workspace-sync').filter({hasText:'เชื่อมต่อระบบบนคอมพิวเตอร์แล้ว'}).waitFor({timeout:5000});
   assert.equal(await page.locator('.workspace-connection:visible').count(),0);
   assert.equal(new URL(page.url()).hash,'#scan');
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  }
  assert.equal(await page.evaluate(()=>localStorage.getItem('v2-api-token')),null);
  assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
  const invalid=await browser.newPage();let remoteRequests=0;
  invalid.on('request',r=>{if(r.url().startsWith('https://invalid.example'))remoteRequests++;});
  await invalid.addInitScript(()=>{sessionStorage.setItem('v2-api-base','https://invalid.example');sessionStorage.setItem('v2-api-token','fixture'.repeat(8));});
  await invalid.goto('http://127.0.0.1:5188/#scan');await invalid.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').waitFor();
  assert.equal(await invalid.getByRole('button',{name:'เชื่อมต่อ',exact:true}).isVisible(),true);
  assert.equal(remoteRequests,0);assert.deepEqual(writes,[]);
 }finally{await browser?.close();await vite?.close();await api.close();f.db.close();}
});
