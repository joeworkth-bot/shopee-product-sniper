import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {ExtensionTransport} from '../src/extension-transport.js';
import {EXTENSION_PORT} from '../src/extension-protocol.js';
const {openCollectorTab}=await import(pathToFileURL(resolve('experiments/collector-extension/window-lifecycle.js')).href);
const url='https://shopee.co.th/fixture?page=0&sortBy=ctime&tab=0';
test('no normal window creates one with the requested scan as its only initial tab',async()=>{
 const calls:unknown[]=[];const tab={id:8,windowId:3,pendingUrl:url};
 const api={windows:{getAll:async(q:unknown)=>{assert.deepEqual(q,{windowTypes:['normal']});return [];},create:async(q:unknown)=>{calls.push(q);return {id:3,tabs:[tab]};}},tabs:{create:async()=>{throw Error('No current window');}}};
 assert.deepEqual(await openCollectorTab(api,url),tab);assert.deepEqual(calls,[{url,type:'normal',focused:true,incognito:false}]);
});
test('existing focused normal window gets one new scan tab without navigating a user tab',async()=>{
 const api={windows:{getAll:async()=>[{id:1,focused:false},{id:2,focused:true}],create:async()=>{throw Error('Must preserve existing windows');}},tabs:{create:async(q:unknown)=>{assert.deepEqual(q,{windowId:2,url,active:true});return {id:9,windowId:2,url};}}};
 assert.equal((await openCollectorTab(api,url)).id,9);
});
test('incognito and missing-ID windows cannot receive the scan',async()=>{
 const api={windows:{getAll:async()=>[{id:1,incognito:true},{focused:true}],create:async()=>({id:3})},tabs:{query:async(q:unknown)=>{assert.deepEqual(q,{windowId:3});return [{id:9,url:'https://example.org'},{id:10,pendingUrl:url}];},create:async()=>{throw Error('No eligible window');}}};assert.equal((await openCollectorTab(api,url)).id,10);
});
test('unacknowledged creation, wrong tab identity and API permission errors stop with no retry',async()=>{
 for(const created of [undefined,{id:3,tabs:[{id:9,url:'https://example.org'}]}]){let count=0;const api={windows:{getAll:async()=>[],create:async()=>{count++;return created;}}};await assert.rejects(openCollectorTab(api,url),/not acknowledged|identity unavailable/);assert.equal(count,1);}
 let attempts=0;await assert.rejects(openCollectorTab({windows:{getAll:async()=>[],create:async()=>{attempts++;throw Error('permission denied');}}},url),/permission denied/);assert.equal(attempts,1);
});

test('real Extension with zero windows opens a scan window and closes its last tab through signed cleanup',{timeout:45000},async()=>{
 const temp=mkdtempSync(join(tmpdir(),'v2-window-lifecycle-'));
 let transport:ExtensionTransport|undefined;
 const {buildCollectorExtension}=await import(pathToFileURL(resolve('experiments/collector-extension/build.mjs')).href);
 const bundle=join(temp,'bundle');buildCollectorExtension(bundle);
 const identity=JSON.parse(readFileSync(join(bundle,'build-identity.json'),'utf8'));
 const context=await chromium.launchPersistentContext(join(temp,'profile'),{channel:'chromium',headless:true,ignoreDefaultArgs:['--disable-extensions'],args:['--enable-unsafe-extension-debugging','--host-resolver-rules=MAP shopee.co.th 127.0.0.1','--no-proxy-server']});
 try{
  const fixtureHtml=`<!doctype html><meta charset="utf-8"><title>Owned lifecycle fixture</title>
   <h1 class="shop-page__info-name">SYNTHETIC shop</h1><nav><button aria-pressed="true" class="active">สินค้าทั้งหมด</button></nav>
   <div class="shop-all-product-view"><button aria-pressed="true">ล่าสุด</button><div class="shop-search-result-view"><div class="shop-search-result-view__item">
   <div data-sqe="item"><a href="/product/1/2"><span data-sqe="name">SYNTHETIC shoe</span></a><p>ExtraCOMM</p><p>ขายแล้ว 8 ชิ้น</p></div></div></div></div>`;
  // windows.create's initial target can precede Playwright routing. A local
  // fixture service worker covers it; DNS mapping prevents a public fallback.
  await context.route('https://shopee.co.th/**',route=>route.request().url().endsWith('/lifecycle-sw.js')
   ?route.fulfill({contentType:'application/javascript',body:`self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));self.addEventListener('fetch',event=>{if(event.request.mode==='navigate')event.respondWith(Promise.resolve(new Response(${JSON.stringify(fixtureHtml)},{headers:{'content-type':'text/html; charset=utf-8'}})));});`})
   :route.fulfill({contentType:'text/html',body:fixtureHtml}));
  const warm=await context.newPage();await warm.goto(url);
  await warm.evaluate(async()=>{await navigator.serviceWorker.register('/lifecycle-sw.js',{scope:'/'});await navigator.serviceWorker.ready;if(!navigator.serviceWorker.controller)await new Promise<void>(done=>navigator.serviceWorker.addEventListener('controllerchange',()=>done(),{once:true}));});
  const cdp=await context.browser()!.newBrowserCDPSession();
  const {id}=await cdp.send('Extensions.loadUnpacked',{path:bundle}) as {id:string};
  const worker=context.serviceWorkers().find(w=>w.url().startsWith('chrome-extension://'+id+'/'))??await context.waitForEvent('serviceworker');
  const options=await context.newPage();await options.goto('chrome-extension://'+id+'/options.html');
  await options.waitForLoadState('domcontentloaded');
  const secret='cd'.repeat(32);
  transport=new ExtensionTransport(id,secret,EXTENSION_PORT,70000,0,identity.buildHash,identity.candidateId);await transport.start();
  await worker.evaluate(async({id,secret})=>{const api=(globalThis as any).chrome;await api.storage.local.set({pairing:{extensionId:id,secretHex:secret}});}, {id,secret});
  await options.evaluate(async()=>{await (globalThis as any).chrome.runtime.sendMessage({type:'paired'});});
  await transport.waitForHandshake(7000);
  for(const page of context.pages())await page.close();
  const before=await worker.evaluate(async()=>{const api=(globalThis as any).chrome;return (await api.windows.getAll({windowTypes:['normal']})).length;});
  assert.equal(before,0,'The profile really has zero normal windows');
  const result=await transport.request('fixture',0,url,15000);
  const scan=context.pages().find(p=>p.url().startsWith('https://shopee.co.th/'))??await context.waitForEvent('page');await scan.waitForLoadState('domcontentloaded');
  assert.equal(result.renderComplete,true,JSON.stringify({renderComplete:result.renderComplete,snapshot:result.snapshot,page:await scan.evaluate(()=>({title:document.title,text:document.body.innerText,width:innerWidth,height:innerHeight,button:document.querySelector('button')?.getBoundingClientRect().toJSON()})),diagnostics:result.diagnostics?.entries.slice(-4)}));assert.equal(result.snapshot.access,null);assert.equal(result.snapshot.cards.length,1);
  assert.equal(await scan.title(),'Owned lifecycle fixture');
  assert.equal(context.pages().length,1,'No readiness/blank tab accompanies the scan');
  assert.equal(await transport.requestControlledTabClose(5000),'closed');
  assert.equal(await worker.evaluate(async()=>{const api=(globalThis as any).chrome;return (await api.windows.getAll({windowTypes:['normal']})).length;}),0);
 }finally{await transport?.close();await context.close();rmSync(temp,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
