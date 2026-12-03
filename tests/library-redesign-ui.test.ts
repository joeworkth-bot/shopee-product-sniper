import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {mkdirSync} from 'node:fs';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {libraryUploadFixture} from './library-upload-fixture.js';
import {bangkokToday,displayDate} from '../ui/src/display-time.js';

test('Library reference layout, shared date ranges, reload defaults and navigation context',{timeout:120000},async()=>{
 const origin='http://127.0.0.1:5372',f=await libraryUploadFixture(origin),evidence=resolve('output/library-redesign-20261020/screens');
 mkdirSync(evidence,{recursive:true});
 let vite:Awaited<ReturnType<typeof createServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 const writes:string[]=[],errors:string[]=[];
 try{
  const address=await f.api.listen({host:'127.0.0.1',port:0});
  vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5372,strictPort:true}});
  await vite.listen();browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1680,height:1000},timezoneId:'America/Los_Angeles'});
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(new URL(request.url()).pathname.startsWith('/api/')&&!['GET','OPTIONS','HEAD'].includes(request.method()))writes.push(request.url());});
  await page.goto(origin+'/#library');await page.getByLabel('API URL').fill(address);
  await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(f.token);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
  await page.locator('.library-uploads-table tbody tr').first().waitFor();
  assert.equal(await page.locator('.library-uploads>.page-summary').count(),1);
  assert.equal(await page.locator('.library-uploads .inventory-panel,.library-uploads .inventory-tabs').count(),0);
  assert.equal(await page.getByRole('combobox',{name:'ประเภทคลิป',exact:true}).count(),1);
  assert.equal(await page.locator('.library-worklist .library-upload-filters').count(),1);
  await page.getByRole('button',{name:'กรอง อัปโหลดสำเร็จ',exact:true}).click();
  await page.waitForFunction(()=>document.querySelectorAll('.library-uploads-table tbody tr').length>0&&[...document.querySelectorAll('.library-uploads-table tbody tr')].every(r=>r.getAttribute('data-state')==='SENT'));
  assert.equal(await page.getByLabel('สถานะ',{exact:true}).inputValue(),'SENT');
  await page.getByRole('button',{name:'กรอง คลิปที่เข้าคลัง',exact:true}).click();
  await page.waitForFunction(()=>document.querySelectorAll('.library-uploads-table tbody tr').length===25);
  for(const width of [1920,1680,1366,390]){
   await page.setViewportSize({width,height:width===390?844:1080});
   const geometry=await page.locator('.library-uploads').evaluate(root=>{
    const selectors=['.page-heading','.page-summary','.page-settings-strip','.phone-readiness-strip','.library-worklist'];
    const boxes=selectors.map(selector=>root.querySelector(selector)!.getBoundingClientRect());
    return {overflow:document.documentElement.scrollWidth-innerWidth,aligned:boxes.every(box=>Math.abs(box.x-boxes[0]!.x)<2&&Math.abs(box.width-boxes[0]!.width)<2),ordered:boxes.every((box,i)=>!i||box.top>=boxes[i-1]!.bottom-1)};
   });
   assert.ok(geometry.overflow<=1,`page overflow at ${width}`);assert.ok(geometry.aligned,`full-width sections at ${width}`);assert.ok(geometry.ordered,`vertical order at ${width}`);
   await page.screenshot({path:evidence+'/library-'+width+'.png'});
  }
  await page.setViewportSize({width:1680,height:1000});
  const today=bangkokToday();
  for(const [route,label] of [['library','วันที่ใช้งานคลัง'],['production','วันที่ชุดงานผลิต']] as const){
   await page.goto(origin+'/#'+route);
   const picker=page.locator(route==='library'?'.library-worklist .worklist-date-trigger':'.production-filterbar .worklist-date-trigger');
   await picker.waitFor();assert.equal(await picker.innerText(),displayDate(today));
   assert.equal(await page.getByRole('button',{name:'รวมทุกวัน',exact:true}).count(),0);
   await picker.click();const calendar=page.getByRole('dialog',{name:label,exact:true});
   assert.equal(await calendar.getByLabel('ตั้งแต่วันที่',{exact:true}).inputValue(),today);
   await calendar.getByLabel('ตั้งแต่วันที่',{exact:true}).fill('2026-10-15');await calendar.getByLabel('ถึงวันที่',{exact:true}).fill('2026-10-20');
   const read=page.waitForResponse(response=>{const url=new URL(response.url());return url.pathname.endsWith(route==='library'?'/library-workspace':'/production-workspace')&&url.searchParams.get('dateFrom')==='2026-10-15'&&url.searchParams.get('dateTo')==='2026-10-20'&&response.ok();});
   await calendar.getByRole('button',{name:'ใช้ช่วงวันที่',exact:true}).click();await read;
   assert.match(await picker.innerText(),/15\/10\/2026.*20\/10\/2026/);
   await page.goto(origin+'/#overview');await page.goto(origin+'/#'+route);await picker.waitFor();assert.match(await picker.innerText(),/15\/10\/2026.*20\/10\/2026/,'navigation retains chosen range');
   await page.reload();await picker.waitFor();assert.equal(await picker.innerText(),displayDate(today),'F5 resets both dates');
   await picker.click();await calendar.getByLabel('ตั้งแต่วันที่',{exact:true}).fill('2026-10-01');
   await calendar.getByRole('button',{name:'15/10/2026',exact:true}).click();await calendar.getByRole('button',{name:'20/10/2026',exact:true}).click();
   assert.equal(await calendar.getByLabel('ตั้งแต่วันที่',{exact:true}).inputValue(),'2026-10-15');
   assert.equal(await calendar.getByLabel('ถึงวันที่',{exact:true}).inputValue(),'2026-10-20');
   await page.screenshot({path:evidence+'/'+route+'-calendar.png'});
   await page.keyboard.press('Escape');assert.equal(await calendar.count(),0);assert.ok(await picker.evaluate(el=>el===document.activeElement));
   await page.setViewportSize({width:390,height:844});await picker.click();await calendar.scrollIntoViewIfNeeded();
   for(const control of await calendar.locator('input,button').all()){const height=(await control.boundingBox())?.height??0;assert.ok(height>=44,route+' mobile control height '+height);}
   const box=await calendar.boundingBox();assert.ok(box&&box.x>=0&&box.x+box.width<=391,route+' calendar fits phone');
   await page.screenshot({path:evidence+'/'+route+'-calendar-mobile.png'});await calendar.getByRole('button',{name:'วันนี้',exact:true}).click();
   await page.setViewportSize({width:1680,height:1000});
  }
  assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
 }finally{await browser?.close();await vite?.close();await f.close();}
});
