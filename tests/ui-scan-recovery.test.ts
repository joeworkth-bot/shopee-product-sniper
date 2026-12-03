import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {openDatabase} from '../src/storage/database.js';
import {createRepositories} from '../src/storage/repositories.js';
import {ensureCurrentRound,reconcileInterruptedJobs} from '../src/runtime/jobs.js';
import {consumeScanDispatch,requestScanRetry,recordScanEvent} from '../src/runtime/scan-recovery.js';
import {beginRuntimeAttempt} from '../src/runtime/ingestion.js';
import {createApiServer} from '../src/api/server.js';
import {randomUUID} from 'node:crypto';
import {pauseQueue} from '../src/runtime/jobs.js';
import {requestScanSessionResume,scanRecoveryStatus} from '../src/runtime/scan-recovery.js';
const identity={configHash:'config',candidateId:'candidate',sourceHash:'source',buildHash:'build',policyHash:'policy',accountRef:'account',profileRef:'profile',sessionEpoch:'epoch'};
test('auth-fenced Scan offers checked resume and safely replays a lost response after reload',{timeout:60000},async()=>{
 const db=openDatabase(':memory:'),r=createRepositories(db),at='2026-10-09T02:00:00.000Z',token='ui-session-token-'.repeat(4);
 r.stores.create({key:'a',name:'ร้านที่ยังไม่ครบ',url:'https://shopee.co.th/a',shopId:'1',limit:50,traits:[]});
 const round=ensureCurrentRound(db,r,{id:'2026-10-09-00',at:Date.parse(at)},['a'],identity).roundId;pauseQueue(db,r,round,'access-denied');
 const api=createApiServer({db,repos:r,token,allowedOrigins:['http://127.0.0.1:5198'],scanState:()=>({busy:false,now:at}),commands:{scan:()=>'',pause:()=>'',resume:()=>'',retry:b=>requestScanRetry(db,r,b,identity,at),resumeScanSession:b=>requestScanSessionResume(db,r,b,identity,at)}});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5198,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1366,height:768}}),errors:string[]=[],bodies:Array<{actionId:string}>=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:5198/#scan');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');await page.getByRole('button',{name:/สถานะการสแกน/}).click();
  const resume=page.getByRole('button',{name:'ล็อกอินแล้ว ทำต่อร้านที่ยังไม่ครบ',exact:true});await resume.waitFor();assert.equal(await resume.isEnabled(),false);
  assert.equal(await page.getByRole('button',{name:'สแกนซ้ำเฉพาะร้านที่ไม่ผ่าน',exact:true}).isEnabled(),false);
  await page.getByRole('checkbox',{name:'ล็อกอินแล้ว และไม่มี CAPTCHA หรือหน้าจำกัดการเข้าถึงค้างอยู่',exact:true}).check();assert.equal(await resume.isEnabled(),true);
  pauseQueue(db,r,round,'captcha-required');await page.getByRole('dialog').getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();await page.getByText(/พักคิวสแกน: captcha-required/).waitFor();
  assert.equal(await resume.isEnabled(),false,'confirmation from an earlier pause must not authorize a new challenge');
  await page.getByRole('checkbox',{name:'ล็อกอินแล้ว และไม่มี CAPTCHA หรือหน้าจำกัดการเข้าถึงค้างอยู่',exact:true}).check();
  let lost=true;await page.route('**/api/v1/scan/session-resume',async route=>{bodies.push(route.request().postDataJSON());const response=await route.fetch();if(lost){lost=false;await route.fulfill({status:503,json:{error:'fixture-response-lost'}});}else await route.fulfill({response});});
  await resume.click();await page.getByRole('button',{name:'ตรวจผลคำสั่งทำต่อเดิม',exact:true}).waitFor();pauseQueue(db,r,round,'captcha-required');await page.reload();
  await page.getByRole('button',{name:'ตรวจผลคำสั่งทำต่อเดิม',exact:true}).click();await page.getByRole('button',{name:'ล็อกอินแล้ว ทำต่อร้านที่ยังไม่ครบ',exact:true}).waitFor();
  assert.equal(bodies.length,2);assert.equal(bodies[0]!.actionId,bodies[1]!.actionId);assert.equal(scanRecoveryStatus(r,round,at).fence,'captcha-required','old action must not release a later challenge');
  assert.equal(r.scanEvents.page(round).filter(e=>e.code==='session-resume').length,1);
  await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await api.close();db.close();}
});
test('Scan retry survives lost response/reload with one durable action; stale logs cannot cross Bangkok rounds',{timeout:60000},async()=>{
 const db=openDatabase(':memory:'),r=createRepositories(db),at='2026-10-09T02:00:00.000Z',token='ui-scan-token-'.repeat(4);let now=at;
 r.stores.create({key:'a',name:'ร้านที่ยังไม่ผ่าน',url:'https://shopee.co.th/a',shopId:'1',limit:50,traits:[]});
 const round=ensureCurrentRound(db,r,{id:'2026-10-09-00',at:Date.parse(at)},['a'],identity).roundId;
 for(let n=0;n<2;n++){consumeScanDispatch(r,round,round+':a',at);const attemptId=randomUUID();beginRuntimeAttempt(db,r,{jobId:round+':a',attemptId,token:randomUUID(),expectedRoundId:round,expectedPurpose:'normal',expectedConfigHash:'config',expectedSessionEpoch:'epoch'});r.runtime.setJobStatus(round+':a','partial',at,'dom-changed');r.runtime.setAttemptStatus(attemptId,'partial',at);reconcileInterruptedJobs(db,r,round);}
 let posts=0;const api=createApiServer({db,repos:r,token,allowedOrigins:['http://127.0.0.1:5198'],scanState:()=>({busy:false,now}),commands:{scan:()=>'',pause:()=>'',resume:()=>'',retry:body=>{posts++;return requestScanRetry(db,r,body,identity,now);}}});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5198,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1366,height:768}}),errors:string[]=[],bodies:Array<{actionId:string}>=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:5198/#scan');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');await page.getByRole('button',{name:/สถานะการสแกน/}).click();
  const retry=page.getByRole('button',{name:'สแกนซ้ำเฉพาะร้านที่ไม่ผ่าน',exact:true});await retry.waitFor();assert.equal(await retry.isEnabled(),true);
  await page.getByText(/รอเลือกสแกนร้านที่ไม่ผ่าน/).waitFor();
  await page.route('**/api/v1/progress',async route=>{const response=await route.fetch(),body=await response.json();await route.fulfill({json:{...body,recovery:{...body.recovery,phase:'__proto__'}}});});
  await page.getByRole('dialog').getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();await page.getByText(/ยังไม่ทราบขั้นตอน/).waitFor();
  await page.unroute('**/api/v1/progress');await page.getByRole('dialog').getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();await page.getByText(/รอเลือกสแกนร้านที่ไม่ผ่าน/).waitFor();
  let lost=true;await page.route('**/api/v1/scan/retry',async route=>{bodies.push(route.request().postDataJSON());const response=await route.fetch();if(lost){lost=false;await route.fulfill({status:503,json:{error:'fixture-response-lost'}});}else await route.fulfill({response});});
  await retry.click();await page.getByRole('button',{name:'ตรวจผลคำขอเดิม',exact:true}).waitFor();await page.reload();
  const pending=page.getByRole('button',{name:'ตรวจผลคำขอเดิม',exact:true});await pending.waitFor();await pending.click();await page.getByRole('button',{name:'สแกนซ้ำเฉพาะร้านที่ไม่ผ่าน',exact:true}).waitFor();
  assert.equal(bodies.length,2);assert.equal(bodies[0]!.actionId,bodies[1]!.actionId);assert.equal(posts,2);
  assert.equal(r.settings.get('scan-ledger:'+round+':a')?.value.manualGrant,1);assert.equal(r.runtime.attemptCount(round+':a'),2);
  assert.equal(r.scanEvents.page(round).filter(e=>e.code==='manual-requested').length,1);
  await page.getByText(/สแกนซ้ำร้านที่เลือก/).waitFor();
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});let announce!:()=>void;const requested=new Promise<void>(resolve=>{announce=resolve;});
  await page.route('**/api/v1/scan/logs?**',async route=>{announce();await held;await route.fulfill({json:{items:[{eventId:'stale',roundId:round,storeKey:'a',at,level:'warning',code:'OLD-LOG-MUST-NOT-APPEAR',phase:'first-pass',detail:'dom-changed'}],nextCursor:null}});});
  await page.getByRole('button',{name:'เปิด Log',exact:true}).click();await requested;
  now='2026-10-10T02:00:00.000Z';const next=ensureCurrentRound(db,r,{id:'2026-10-10-00',at:Date.parse(now)},['a'],identity);
  recordScanEvent(r,{eventId:'new-round-event',roundId:next.roundId,jobId:null,attemptId:null,at:now,level:'info',code:'new-slot',phase:'rollover',storeKey:null,detail:'worker-drained'});
  await page.getByRole('dialog').getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();await page.getByLabel('สถานะการสแกน').getByText(/2026-10-10-00/).waitFor();release();await page.waitForTimeout(150);
  assert.equal(await page.getByText('OLD-LOG-MUST-NOT-APPEAR',{exact:false}).count(),0);
  await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await api.close();db.close();}
});
