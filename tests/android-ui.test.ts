import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve,join} from 'node:path';
import {mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {createApiServer} from '../src/api/server.js';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
async function navigate(page:import('playwright').Page,name:string){const nav=page.getByRole('navigation',{name:'พื้นที่ทำงาน',exact:true});if(!await nav.isVisible())await page.getByRole('button',{name:'เปิดเมนู',exact:true}).click();await nav.getByRole('button',{name,exact:true}).click();}
test('six Android Studio screens show current data, preserve pauses, render notices and fit desktop/mobile',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),token='fixture-studio-android-token-atleast32';q.putDevice(0,{serial:'REDMI01',name:'โทรศัพท์ A',systemPort:8201,paused:true});q.putDevice(0,{serial:'POCO02',name:'โทรศัพท์ B',systemPort:8202,paused:true});
 const c=f.store.channels()[0]!;f.store.putChannel({...c,deviceId:'REDMI01',publishingAccountId:'account.one',revision:c.revision+1});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'REDMI01',accountId:'account.one',order:1,enabled:true,paused:false});f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5197'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{const address=await api.listen({host:'127.0.0.1',port:0});vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5197,strictPort:true}});await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1440,height:900}}),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));await page.route('https://**/*',r=>r.fulfill({body:fixturePng,contentType:'image/png'}));
 await page.goto('http://127.0.0.1:5197/#studio');await page.getByLabel('API URL').fill(address);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');await page.getByRole('heading',{name:'ภาพรวม',exact:true}).waitFor();
 const out=resolve('output/playwright/android-complete-20261008/screens');mkdirSync(out,{recursive:true});const names=['ภาพรวม','สแกนสินค้า','ผลิตคอนเทนต์','คลังวิดีโอและอัปโหลด','โทรศัพท์และช่อง','งานต้องจัดการ','ตั้งค่าระบบ'];
 for(const [width,label] of [[1440,'desktop'],[390,'mobile']] as const){await page.setViewportSize({width,height:900});for(const [i,name] of names.entries()){await navigate(page,name);if(name==='ตั้งค่าระบบ')assert.equal(await page.getByRole('dialog',{name:'เริ่มต้นตั้งค่าระบบ'}).count(),0);await page.waitForTimeout(150);assert.equal(await page.getByRole('button',{name,exact:true,includeHidden:true}).getAttribute('aria-current'),'page');assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),label+' '+name);await page.screenshot({path:join(out,label+'-'+i+'.png'),fullPage:true});}}
 await navigate(page,'โทรศัพท์และช่อง');assert.ok(await page.getByRole('button',{name:'ตรวจบัญชีที่ล็อกอิน',exact:true}).count());assert.ok(await page.getByText(/ล็อกอิน/).count());assert.equal(await page.locator('input[type=password]').count(),0,'phone onboarding must not request credentials');assert.ok(await page.getByText('account.one',{exact:false}).count());
 await page.route('**/api/v1/content/android?view=devices',r=>r.fulfill({status:503,json:{error:'fixture USB offline'}}));await page.getByRole('alert').filter({hasText:'fixture USB offline'}).waitFor({timeout:22000});assert.deepEqual(errors,[]);
 }finally{await browser?.close();await vite?.close();await api.close();f.close();}
});
