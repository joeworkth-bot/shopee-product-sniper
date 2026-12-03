import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {createApiServer} from '../src/api/server.js';
import {contentFixture} from './content-fixtures.js';
import {currentMetaConversation} from '../ui/src/content/meta-conversation-link.js';

test('Meta link selects only the current request and only a canonical Meta conversation',()=>{
 const old={id:'old',checkpoint:{conversationUrl:'https://www.meta.ai/prompt/old'}};
 assert.equal(currentMetaConversation('current',[old]),null);
 assert.equal(currentMetaConversation(undefined,[old]),null);
 assert.equal(currentMetaConversation('current',[old,{id:'current',checkpoint:{conversationUrl:'https://www.meta.ai/prompt/current_1-2'}}]),'https://www.meta.ai/prompt/current_1-2');
 for(const value of [null,'','javascript:alert(1)','https://meta.ai.evil.test/prompt/x','https://meta.ai@evil.test/prompt/x','http://meta.ai/prompt/x','https://meta.ai/prompt/x?redirect=evil','https://www.meta.ai/'])assert.equal(currentMetaConversation('current',[old,{id:'current',checkpoint:{conversationUrl:value}}]),null);
});

test('production drawer opens exact current Meta chat and explains missing binding',{timeout:60000},async()=>{
 const f=contentFixture(),token='meta-link-fixture-'.repeat(4),job=f.service.createBatch('meta-link').jobs[0]!,at=new Date().toISOString();
 job.operationId='current-meta-link';job.state='SUBMITTED';job.conversationUrl='https://www.meta.ai/prompt/stale-job-url';f.service.saveJob(job);
 f.store.putRequest({id:job.operationId,jobId:job.id,stage:job.stage,attempt:1,status:'WAITING',promptHash:'fixture',checkpoint:{conversationUrl:'https://www.meta.ai/prompt/current-link'},createdAt:at,updatedAt:at});
 f.contentDb.close();const api=createApiServer({db:f.db,repos:f.repos,token,contentRoot:f.root,allowedOrigins:['http://127.0.0.1:5341'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5341,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1366,height:900}}),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:5341/#production/job/'+job.id);await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
  const drawer=page.getByRole('dialog',{name:'จัดการงานผลิต'}),link=drawer.getByRole('link',{name:'เปิดแชท Meta AI (แท็บใหม่)'});await link.waitFor();assert.equal(await link.getAttribute('href'),'https://www.meta.ai/prompt/current-link');assert.equal(await link.getAttribute('target'),'_blank');assert.match(await link.getAttribute('rel')??'',/noopener/);await link.focus();assert.equal(await link.evaluate(e=>e===document.activeElement),true);
  const evidence=resolve('output/meta-link-evidence');mkdirSync(evidence,{recursive:true});await page.screenshot({path:resolve(evidence,'desktop.png')});
  await page.setViewportSize({width:375,height:812});await page.emulateMedia({reducedMotion:'reduce'});assert.ok(await link.isVisible());assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await page.screenshot({path:resolve(evidence,'narrow.png')});
  await page.route('**/production-workspace/detail/'+job.id,async route=>{const response=await route.fetch(),body=await response.json();body.requests[0].checkpoint=null;await route.fulfill({json:body});});await page.reload();await drawer.getByText('ยังไม่มีลิงก์แชทของคำขอปัจจุบัน',{exact:true}).waitFor();assert.equal(await drawer.getByRole('button',{name:'เปิดแชท Meta AI',exact:true}).isDisabled(),true);assert.equal(await drawer.getByRole('link',{name:/เปิดแชท Meta AI/}).count(),0);assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await api.close();f.close();}
});
