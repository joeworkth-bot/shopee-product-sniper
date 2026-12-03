import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {createApiServer} from '../src/api/server.js';
import {contentFixture,fixtureProduct,fixturePng} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {AndroidNotifications} from '../src/android/notifications.js';
async function navigate(page:import('playwright').Page,name:string){const nav=page.getByRole('navigation',{name:'พื้นที่ทำงาน',exact:true});if(!await nav.isVisible())await page.getByRole('button',{name:'เปิดเมนู',exact:true}).click();await nav.getByRole('button',{name,exact:true}).click();}
test('delayed history and production detail responses cannot replace a newly opened product or job',{timeout:45000},async()=>{
 const f=contentFixture(),token='identity-fixture-token-'.repeat(3),headers={authorization:'Bearer '+token},batch=f.service.createBatch('identity-fixture-batch'),a=batch.jobs.find(j=>j.product.itemId==='1')!,b=batch.jobs.find(j=>j.product.itemId==='2')!;
 const api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://127.0.0.1:5199'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined,historyRelease:(()=>void)|undefined,jobRelease:(()=>void)|undefined;
 try{const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5199,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage(),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));await page.route('https://**/*',r=>r.fulfill({body:fixturePng,contentType:'image/png'}));
  const insight=(await api.inject({url:'/api/v1/discovery/products/1/1',headers})).json();insight.nextObservationCursor='50';insight.observationCount=51;let historyStarted!:()=>void;const started=new Promise<void>(r=>historyStarted=r),waitHistory=new Promise<void>(r=>historyRelease=r);
  await page.route('**/api/v1/discovery/products/1/1*',async route=>{if(new URL(route.request().url()).searchParams.has('cursor')){historyStarted();await waitHistory;}await route.fulfill({json:insight});});
  await page.goto('http://127.0.0.1:5199/#scan/product/1/1');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');await page.getByRole('dialog',{name:'Product 1',exact:true}).waitFor();await page.getByRole('dialog').getByRole('button',{name:'ยอดขาย',exact:true}).click();await page.getByRole('button',{name:'โหลดประวัติเพิ่ม'}).click();await started;
  await page.evaluate(()=>{location.hash='scan/product/1/2';});await page.getByRole('dialog',{name:'Product 2',exact:true}).waitFor();historyRelease!();await page.waitForTimeout(250);assert.equal(await page.getByRole('dialog',{name:'Product 2',exact:true}).count(),1);assert.equal(await page.getByRole('dialog',{name:'Product 1',exact:true}).count(),0);await page.keyboard.press('Escape');
  let jobStarted!:()=>void;const begun=new Promise<void>(r=>jobStarted=r),waitJob=new Promise<void>(r=>jobRelease=r);await page.route('**/api/v1/content/production-workspace/detail/'+a.id,async route=>{jobStarted();await waitJob;await route.fulfill({json:{job:a}});});
  await page.evaluate(id=>{location.hash='production/job/'+id;},a.id);await begun;await page.evaluate(id=>{location.hash='production/job/'+id;},b.id);const productionDrawer=page.getByRole('dialog',{name:'จัดการงานผลิต',exact:true});await productionDrawer.getByRole('heading',{name:'Product 2',exact:true}).waitFor();jobRelease!();await page.waitForTimeout(250);assert.equal(await productionDrawer.getByRole('heading',{name:'Product 2',exact:true}).count(),1);assert.equal(await productionDrawer.getByRole('heading',{name:'Product 1',exact:true}).count(),0);assert.deepEqual(errors,[]);
 }finally{historyRelease?.();jobRelease?.();await browser?.close();await vite?.close();await api.close();f.close();}
});
test('eight-page release: backend search, accessible drawer, preview purity, independent controls and draft conflict at three widths',{timeout:120000},async()=>{
 const f=contentFixture(),token='optimization-fixture-token-'.repeat(3),q=new AndroidQueue(f.store),channel=f.store.channels()[0]!;
 q.putDevice(0,{serial:'TESTPHONE',name:'โทรศัพท์ fixture',systemPort:8201,paused:true});
 f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'TESTPHONE',publishingAccountId:'fixture.account'});
 q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision+1,serial:'TESTPHONE',accountId:'fixture.account',order:1,enabled:true,paused:true});
 const diagnostic='Phone entry screen is not mapped; open account profile manually',notices=new AndroidNotifications(f.store,async()=>{throw Error('fixture must not notify');});notices.add('legacy-entry',diagnostic);
 for(let i=21;i<=75;i++)fixtureProduct(f.repos,String(i));
 const long=f.repos.observations.get('r-69')!;f.db.prepare('UPDATE observations SET title=? WHERE observation_id=?').run('สินค้าชื่อยาว '.repeat(35)+' 69',long.observationId);
 const api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://127.0.0.1:5199'],commands:{scan:()=>{throw Error('fixture must not scan');},pause:()=>'',resume:()=>''}});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 const evidence=resolve('data/operations/workspace-score-optimization-20261010','browser-fixture-'+new Date().toISOString().replaceAll(':','-'));mkdirSync(evidence,{recursive:true});
 try{
  const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5199,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1366,height:900}}),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));await page.route('https://**/*',r=>r.fulfill({body:fixturePng,contentType:'image/png'}));
  await page.goto('http://127.0.0.1:5199/#scan');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');await page.locator('.discovery-table tbody tr').first().waitFor();
  await page.getByLabel('ค้นหาทั้งชุด').fill('69');await page.getByText('พบ 1 รายการจากทั้งชุด',{exact:false}).waitFor();assert.equal(await page.locator('.discovery-table tbody tr').count(),1);
  const detailButton=page.getByRole('button',{name:'จัดการ',exact:true});await detailButton.click();await page.getByRole('dialog').getByText('คะแนนตอนคัดเลือก',{exact:true}).waitFor();await page.keyboard.press('Escape');assert.equal(await page.getByRole('dialog').count(),0);assert.equal(await detailButton.evaluate(el=>document.activeElement===el),true);assert.equal(await page.getByLabel('ค้นหาทั้งชุด').inputValue(),'69');
  await page.setViewportSize({width:390,height:900});await detailButton.click();await page.getByRole('dialog').getByText('คะแนนตอนคัดเลือก',{exact:true}).waitFor();await page.getByRole('dialog').evaluate(async element=>{await Promise.all(element.getAnimations().map(animation=>animation.finished.catch(()=>{})));});const mobileBounds=await page.getByRole('dialog').boundingBox();assert.ok(mobileBounds);assert.ok(Math.abs(mobileBounds.x)<1,'mobile drawer starts at the viewport edge');assert.ok(Math.abs(mobileBounds.width-390)<1,'mobile drawer fills the viewport');await page.keyboard.press('Escape');assert.equal(await page.getByLabel('ค้นหาทั้งชุด').inputValue(),'69');await page.setViewportSize({width:1366,height:900});
  await page.getByRole('button',{name:'กฎคัดสินค้า',exact:true}).click();
  const policy=page.getByRole('dialog'),previewButton=policy.getByRole('button',{name:'ดูผลก่อนบันทึก'});
  await policy.getByLabel('วิธีคัดสินค้า').selectOption('mix');
  await policy.getByText('สินค้าใหม่ 80%',{exact:true}).waitFor();
  await policy.getByLabel('สินค้าใหม่ (%)',{exact:true}).fill('101');
  assert.equal(await previewButton.isDisabled(),true);
  await policy.getByLabel('สินค้าใหม่ (%)',{exact:true}).fill('80');
  await page.setViewportSize({width:390,height:900});
  await previewButton.click();await policy.getByText(/Preview จากสินค้า/).waitFor();
  await policy.getByText(/จำลองจากข้อมูลวันนี้/).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  assert.equal((f.db.prepare('SELECT count(*) AS n FROM score_policies').get() as {n:number}).n,0);
  await page.screenshot({path:join(evidence,'selection-rules-mobile.png'),fullPage:false});
  await page.setViewportSize({width:1366,height:900});
  await page.screenshot({path:join(evidence,'selection-rules-desktop.png'),fullPage:false});
  const beforeMix=f.selection.read(new Date().toISOString());
  await policy.getByRole('button',{name:'บันทึกกฎ · เริ่มใช้วันถัดไปเวลาไทย',exact:true}).click();
  await policy.getByText('บันทึกกฎสำหรับวันถัดไปแล้ว',{exact:true}).waitFor();
  const mixPolicy=(await api.inject({url:'/api/v1/score-policy',headers:{authorization:'Bearer '+token}})).json();
  assert.equal(mixPolicy.pending.newProductPercent,80);assert.equal(mixPolicy.active.revision,0);
  assert.deepEqual(f.selection.read(new Date().toISOString()),beforeMix);
  await policy.getByRole('button',{name:'ยกเลิกกฎที่รอ'}).click();
  await policy.getByText('ยกเลิกกฎที่รอใช้แล้ว',{exact:true}).waitFor();
  await page.keyboard.press('Escape');
  const headers={authorization:'Bearer '+token};const controls=(await api.inject({url:'/api/v1/runtime-controls',headers})).json();
  const toggle=(await api.inject({url:'/api/v1/runtime-controls',method:'PATCH',headers,payload:{stage:'production',enabled:true,revision:controls.revision,actionId:'fixture-independent-control'}})).json();assert.equal(toggle.desired.production,true);assert.equal(toggle.desired.upload,false);assert.equal(toggle.desired.scan,controls.desired.scan);
  // Fake runtime has no runnable production jobs or provider credentials; this checks desired flags only.
  const off=await api.inject({url:'/api/v1/runtime-controls',method:'PATCH',headers,payload:{stage:'production',enabled:false,revision:toggle.revision,actionId:'fixture-independent-off'}});assert.equal(off.statusCode,200);
  await page.goto('http://127.0.0.1:5199/#devices/channel/'+channel.id);await page.getByLabel('ชื่อช่อง',{exact:true}).waitFor();await page.getByLabel('ชื่อช่อง',{exact:true}).fill('ข้อความที่ยังไม่บันทึก');
  const current=f.store.channel(channel.id)!;f.store.putChannel({...current,name:'ข้อมูลต้นทางเปลี่ยน',revision:current.revision+1});await page.getByRole('alert').filter({hasText:'โปรไฟล์ต้นทางเปลี่ยนแล้ว'}).waitFor({timeout:20000});assert.equal(await page.getByLabel('ชื่อช่อง',{exact:true}).inputValue(),'ข้อความที่ยังไม่บันทึก');assert.equal(await page.getByRole('button',{name:'บันทึกช่อง',exact:true}).isDisabled(),true);
  page.once('dialog',dialog=>dialog.dismiss());await page.keyboard.press('Escape');assert.equal(await page.getByLabel('ชื่อช่อง',{exact:true}).inputValue(),'ข้อความที่ยังไม่บันทึก');assert.ok((await page.url()).includes('/channel/'),'rejected navigation retains the conflicted channel draft');
  page.once('dialog',dialog=>dialog.accept());
  await page.keyboard.press('Escape');
  for(const width of [390,1366,1920]){await page.setViewportSize({width,height:900});for(const [id,label] of [['overview','ภาพรวม'],['scan','สแกนสินค้า'],['production','ผลิตคอนเทนต์'],['library','คลังวิดีโอและอัปโหลด'],['devices','โทรศัพท์และช่อง'],['issues','งานต้องจัดการ'],['settings','ตั้งค่าระบบ']]){await navigate(page,label!);if(id==='settings')assert.equal(await page.getByRole('dialog',{name:'เริ่มต้นตั้งค่าระบบ'}).count(),0);await page.waitForTimeout(180);if(id==='issues'){await page.getByText('ระบบยังไม่รู้จักหน้าจอนี้ เปิดหน้าโปรไฟล์บัญชีบนโทรศัพท์ด้วยตนเองแล้วตรวจใหม่',{exact:true}).waitFor();await page.getByRole('button',{name:'จัดการ',exact:true}).click();const issueDrawer=page.getByRole('dialog',{name:'จัดการเรื่องที่ต้องจัดการ'});const source=issueDrawer.getByText(diagnostic,{exact:true});assert.equal(await source.isVisible(),false);await page.getByText('รายละเอียดต้นทาง',{exact:true}).click();assert.equal(await source.isVisible(),true);assert.equal(notices.list().find(n=>n.kind==='action'&&n.message===diagnostic)!.message,diagnostic);await page.getByText('รายละเอียดต้นทาง',{exact:true}).click();await issueDrawer.getByRole('button',{name:'ปิดแผงจัดการ'}).click();}assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),id+' '+width);assert.equal(await page.locator('main').count(),1,id+' one main');assert.equal(await page.locator('h1').count(),1,id+' one page heading');await page.screenshot({path:join(evidence,id+'-'+width+'.png'),fullPage:false});}}
  await page.goto('http://127.0.0.1:5199/#scan');await page.route('**/api/v1/content/**',r=>r.fulfill({status:503,json:{error:'fixture Content offline'}}));await page.getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();await page.locator('.discovery-table tbody tr').first().waitFor();assert.match(await page.locator('.discovery-table').innerText(),/100.0/);assert.deepEqual(errors,[]);
  writeFileSync(join(evidence,'result.json'),JSON.stringify({result:'PASS',widths:[390,1366,1920],pages:7,consoleErrors:errors,fixtureOnly:true}));
 }finally{await browser?.close();await vite?.close();await api.close();f.close();}
});

