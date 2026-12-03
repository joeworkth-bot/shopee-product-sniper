import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createServer} from 'vite';
import {chromium,type Page} from 'playwright';
import {fixturePng} from './content-fixtures.js';

// Only virtual UI components and inert in-memory clients are used here. There is
// no ContentRoot, API server, Collector, provider or Android runtime in a fixture.
async function virtualPage(port:number,name:string,entry:string,check:(page:Page)=>Promise<void>){
 const moduleId='\0navigation-'+name,origin='http://127.0.0.1:'+port;
 const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port,strictPort:true},plugins:[{name:'navigation-'+name,resolveId:id=>id==='virtual:navigation-'+name?moduleId:undefined,load:id=>id===moduleId?entry:undefined,configureServer(server){server.middlewares.use(async(request,response,next)=>{if(!request.url?.startsWith('/fixture.html')){next();return;}response.setHeader('Content-Type','text/html');response.end(await server.transformIndexHtml('/fixture.html','<div id="root"></div><script type="module" src="/@id/__x00__navigation-'+name+'"></script>'));});}}]});
 let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{await vite.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1920,height:900}}),errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));await page.goto(origin+'/fixture.html');await check(page);assert.deepEqual(errors,[]);}finally{await browser?.close();await vite.close();}
}

const onboardingEntry=`import React,{useState,useLayoutEffect} from 'react';import {createRoot} from 'react-dom/client';import {AccountOnboarding} from '/src/content/AccountOnboarding.tsx';import {confirmWorkspaceNavigation} from '/src/components/WorkspaceMotion.tsx';
history.replaceState(null,'','#devices');history.pushState(null,'','#devices/onboarding');
const at=new Date().toISOString(),operation={id:'synthetic-inspection',serial:'SYNTHETIC',kind:'onboarding',state:'COMPLETE',createdAt:at,updatedAt:at,error:null,proof:{serial:'SYNTHETIC',verifiedAt:at,accounts:['synthetic_account']},inspection:null,result:null};
const device={revision:1,value:{serial:'SYNTHETIC',name:'Synthetic phone',paused:true,systemPort:8200}};
window.navigationFixture={closed:0,denied:0,uploads:0,commands:[],uploadGate:false,releaseUpload:null,rejectFinalize:null,completeFinalize:null};
const f=window.navigationFixture,client={api:{blob:async()=>new Blob([new Uint8Array([137,80,78,71])],{type:'image/png'})},upload:async()=>{f.uploads++;if(f.uploadGate)await new Promise(resolve=>f.releaseUpload=resolve);return{id:'synthetic-presenter'};},post:async(path,body,key)=>{if(path.endsWith('/preview'))return{duplicate:false,restore:null,missing:1,deferred:false,awaitingScan:false,verificationExpiresAt:new Date(Date.now()+300000).toISOString(),expectedChannelRevision:0,expectedControlRevision:0,expectedBindingRevision:0};if(path.endsWith('/finalize')){f.commands.push({body:structuredClone(body),key});return new Promise((resolve,reject)=>{f.rejectFinalize=()=>reject(new Error('Synthetic lost acknowledgement'));f.completeFinalize=()=>resolve({...operation,id:'synthetic-finalize',kind:'finalize'});});}throw Error('Unexpected inert request '+path);}};
function App(){const [open,setOpen]=useState(true);const close=()=>{f.closed++;setOpen(false);};useLayoutEffect(()=>{const hash=location.hash,sync=()=>{if(location.hash===hash)return;if(!confirmWorkspaceNavigation()){f.denied++;history.replaceState(null,'',hash);return;}close();};window.addEventListener('hashchange',sync);return()=>window.removeEventListener('hashchange',sync);},[]);return open?React.createElement(AccountOnboarding,{client,device,operation,accountId:'synthetic_account',order:1,onClose:close,onSubmitted:close,onReinspect:()=>{}}):React.createElement('p',null,'Closed');}
createRoot(document.getElementById('root')).render(React.createElement(App));`;

type OnboardingWindow=Window&{navigationFixture:{closed:number;denied:number;uploads:number;uploadGate:boolean;releaseUpload:(()=>void)|null;rejectFinalize:(()=>void)|null;completeFinalize:(()=>void)|null;commands:Array<{key:string;body:unknown}>}};
async function editOnboarding(page:Page){const input=page.getByRole('textbox',{name:'ชื่อช่อง',exact:true});await input.waitFor();await page.waitForFunction(()=>!(document.querySelector('input[aria-label="ชื่อช่อง"]') as HTMLInputElement)?.disabled);await input.fill('ชื่อที่ยังไม่บันทึก');return input;}

test('onboarding dirty close, Escape and browser Back require confirmation and preserve its form',{timeout:60000},async()=>{
 await virtualPage(5465,'onboarding-dirty',onboardingEntry,async page=>{
  let confirmations=0;page.on('dialog',async dialog=>{assert.equal(dialog.type(),'confirm');confirmations++;await dialog.dismiss();});const name=await editOnboarding(page);
  await page.getByRole('button',{name:'ปิดขั้นตอนเพิ่มบัญชี',exact:true}).click();assert.equal(await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.closed),0,'close must ask before discarding a dirty form');assert.equal(confirmations,1);
  await page.keyboard.press('Escape');await page.waitForTimeout(80);assert.equal(confirmations,2);assert.equal(await name.inputValue(),'ชื่อที่ยังไม่บันทึก');
  await page.goBack();await page.waitForFunction(()=>location.hash==='#devices/onboarding');assert.equal(confirmations,3);assert.equal(await name.inputValue(),'ชื่อที่ยังไม่บันทึก');assert.equal(await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.closed),0);
 });
});

test('onboarding pending image upload fences history navigation without losing its draft',{timeout:60000},async()=>{
 await virtualPage(5465,'onboarding-upload',onboardingEntry,async page=>{
  const name=await editOnboarding(page);await page.evaluate(()=>{(window as unknown as OnboardingWindow).navigationFixture.uploadGate=true;});await page.getByLabel('รูปตัวละครช่องใหม่',{exact:true}).setInputFiles({name:'synthetic.png',mimeType:'image/png',buffer:fixturePng});await page.waitForFunction(()=>!!(window as unknown as OnboardingWindow).navigationFixture.releaseUpload);
  await page.goBack();await page.waitForFunction(()=> (window as unknown as OnboardingWindow).navigationFixture.denied===1);assert.equal(await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.closed),0,'pending upload must keep the drawer mounted');assert.equal(await name.inputValue(),'ชื่อที่ยังไม่บันทึก');assert.equal(await page.getByRole('button',{name:'ปิดขั้นตอนเพิ่มบัญชี',exact:true}).isDisabled(),true);
  await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.releaseUpload?.());await page.getByText('เลือกรูปตัวละครแล้ว',{exact:true}).waitFor();assert.equal(await name.inputValue(),'ชื่อที่ยังไม่บันทึก');assert.equal(await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.uploads),1);
 });
});

test('onboarding pending and unknown finalize fence hash navigation and retain the original action ID',{timeout:60000},async()=>{
 await virtualPage(5465,'onboarding-finalize',onboardingEntry,async page=>{
  await editOnboarding(page);await page.getByLabel('รูปตัวละครช่องใหม่',{exact:true}).setInputFiles({name:'synthetic.png',mimeType:'image/png',buffer:fixturePng});await page.getByText('เลือกรูปตัวละครแล้ว',{exact:true}).waitFor();await page.getByRole('button',{name:'ตรวจสรุป',exact:true}).click();await page.getByRole('button',{name:'เพิ่มและเปิดช่อง',exact:true}).click();await page.waitForFunction(()=> (window as unknown as OnboardingWindow).navigationFixture.commands.length===1);
  const original=await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.commands[0]);await page.evaluate(()=>{location.hash='#overview';});await page.waitForFunction(()=> (window as unknown as OnboardingWindow).navigationFixture.denied===1);assert.equal(await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.closed),0);
  await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.rejectFinalize?.());await page.getByRole('button',{name:'ตรวจคำสั่งเดิม',exact:true}).waitFor();await page.evaluate(()=>{location.hash='#library';});await page.waitForFunction(()=> (window as unknown as OnboardingWindow).navigationFixture.denied===2);assert.equal(await page.getByRole('button',{name:'ปิดขั้นตอนเพิ่มบัญชี',exact:true}).isDisabled(),true);assert.equal(await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.commands.length),1,'history navigation must not submit another command');
  await page.getByRole('button',{name:'ตรวจคำสั่งเดิม',exact:true}).click();await page.waitForFunction(()=> (window as unknown as OnboardingWindow).navigationFixture.commands.length===2);assert.deepEqual(await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.commands[1]),original,'explicit reconciliation retains the exact original key and body');await page.evaluate(()=> (window as unknown as OnboardingWindow).navigationFixture.completeFinalize?.());await page.getByText('Closed',{exact:true}).waitFor();
 });
});

test('restored onboarding keeps dirty name and Prompt after stale Android data becomes fresh',{timeout:60000},async()=>{
 const entry=onboardingEntry.replace('restore:null','restore:{name:"ชื่อเดิมของช่อง",presenterAssetId:null}')
  .replace('const [open,setOpen]=useState(true);','const [open,setOpen]=useState(true),[fresh,setFresh]=useState(true);window.navigationFixture.setFresh=setFresh;')
  .replace('client,device,operation,accountId:', 'client,device,operation,statusFresh:fresh,accountId:');
 await virtualPage(5465,'onboarding-restored',entry,async page=>{
  const name=await editOnboarding(page);await page.getByText('ปรับ Prompt ช่อง').click();const prompt=page.getByLabel('Prompt ช่องใหม่',{exact:true}),savedPrompt=await prompt.inputValue();await prompt.fill(savedPrompt+'\nข้อความร่างที่ยังไม่บันทึก');
  await page.evaluate(()=> (window as unknown as Window&{navigationFixture:{setFresh:(fresh:boolean)=>void}}).navigationFixture.setFresh(false));await page.getByText('ข้อมูลโทรศัพท์ยังไม่อัปเดต · เก็บฟอร์มนี้ไว้ อ่านสถานะล่าสุดก่อนอัปโหลดรูปหรือเพิ่มช่อง',{exact:true}).waitFor();assert.equal(await name.inputValue(),'ชื่อที่ยังไม่บันทึก');
  await page.evaluate(()=> (window as unknown as Window&{navigationFixture:{setFresh:(fresh:boolean)=>void}}).navigationFixture.setFresh(true));await page.waitForFunction(()=>!(document.querySelector('input[aria-label="ชื่อช่อง"]') as HTMLInputElement)?.disabled);assert.equal(await name.inputValue(),'ชื่อที่ยังไม่บันทึก','restoring an incomplete channel must not replace a dirty name on refresh');assert.equal(await prompt.inputValue(),savedPrompt+'\nข้อความร่างที่ยังไม่บันทึก');
 });
});

test('active and archived store tabs preserve separate unsaved names and limits through form remounts',{timeout:60000},async()=>{
 const entry=`import React from 'react';import {createRoot} from 'react-dom/client';import {StoreManager} from '/src/components/StoreManager.tsx';import {WorkspaceDrawer} from '/src/components/WorkspaceChrome.tsx';
 const stores=[1,2,3].map(i=>({key:'synthetic-'+i,name:'ร้าน '+i,url:'https://shopee.co.th/shop/'+i,shopId:String(i),limit:25,active:i<3,traits:[]}));window.storeNavigation={writes:[],closed:0};const api={readGeneration:0,request:async path=>path==='/api/v1/stores/lifecycle'?{stores}:{operations:[],runtimeAvailable:true},updateStore:async(key,value)=>{window.storeNavigation.writes.push({key,value});Object.assign(stores.find(store=>store.key===key),value);}};
 createRoot(document.getElementById('root')).render(React.createElement(WorkspaceDrawer,{title:'Store preservation fixture',onClose:()=>window.storeNavigation.closed++},React.createElement(StoreManager,{api,onChanged:async()=>{}})));`;
 await virtualPage(5463,'stores',entry,async page=>{
  const dialog=page.getByRole('dialog');await dialog.locator('.store-edit').nth(1).waitFor({state:'attached'});for(const summary of await dialog.locator('.store-management-row summary').all())await summary.click();const forms=dialog.locator('.store-edit');
  await forms.nth(0).getByLabel('ชื่อร้าน',{exact:true}).fill('ร้านแรกยังไม่บันทึก');await forms.nth(0).getByLabel('สินค้า / รอบ',{exact:true}).fill('31');await forms.nth(1).getByLabel('ชื่อร้าน',{exact:true}).fill('ร้านสองยังไม่บันทึก');await forms.nth(1).getByLabel('สินค้า / รอบ',{exact:true}).fill('42');
  await dialog.getByRole('button',{name:'ร้านที่เลิกติดตาม',exact:true}).click();await dialog.getByRole('button',{name:'ติดตามอีกครั้ง',exact:true}).waitFor();assert.equal(await forms.count(),0,'switching scope remounts the active forms');await dialog.getByRole('button',{name:'ร้านที่ติดตาม',exact:true}).click();for(const summary of await dialog.locator('.store-management-row summary').all())await summary.click();
  assert.equal(await forms.nth(0).getByLabel('ชื่อร้าน',{exact:true}).inputValue(),'ร้านแรกยังไม่บันทึก');assert.equal(await forms.nth(0).getByLabel('สินค้า / รอบ',{exact:true}).inputValue(),'31');assert.equal(await forms.nth(1).getByLabel('ชื่อร้าน',{exact:true}).inputValue(),'ร้านสองยังไม่บันทึก');assert.equal(await forms.nth(1).getByLabel('สินค้า / รอบ',{exact:true}).inputValue(),'42');
  assert.deepEqual(await page.evaluate(()=> (window as unknown as Window&{storeNavigation:{writes:unknown[]}}).storeNavigation.writes),[],'scope changes never write a draft');let prompted=false;page.once('dialog',async confirmation=>{prompted=true;await confirmation.dismiss();});await dialog.getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();assert.equal(prompted,true,'preserved form values remain dirty');assert.equal(await page.evaluate(()=> (window as unknown as Window&{storeNavigation:{closed:number}}).storeNavigation.closed),0);
 });
});

test('runtime command receipt GET aborts on hidden tabs while unknown mutation survives without replay',{timeout:60000},async()=>{
 const entry=`import React from 'react';import {createRoot} from 'react-dom/client';import {LocalApi} from '/src/api.ts';import {AutomationControls} from '/src/components/AutomationControls.tsx';import {runtimeController} from '/src/components/RuntimeControlContext.tsx';const api=new LocalApi(location.origin,'synthetic-token-'.repeat(4));window.receiptNavigation=runtimeController(api);createRoot(document.getElementById('root')).render(React.createElement(AutomationControls,{api,stage:'production'}));`;
 let release:()=>void=()=>{};
 try{await virtualPage(5464,'receipt',entry,async page=>{
  const commands:Array<{actionId:string;revision:number;stage:string;enabled:boolean}>=[],failed:string[]=[];let receiptCount=0,getCount=0,started:()=>void=()=>{};const receiptStarted=new Promise<void>(resolve=>started=resolve),gate=new Promise<void>(resolve=>release=resolve);page.on('requestfailed',request=>{if(request.url().includes('/runtime-controls/commands/'))failed.push(request.url());});
  // The component may request its initial status before goto resolves. Reload
  // after installing all interception routes so no fixture depends on a server.
  await page.route('**/api/v1/runtime-controls',async route=>{if(route.request().method()==='PATCH'){commands.push(route.request().postDataJSON());await route.fulfill({status:503,json:{error:'Synthetic lost acknowledgement'}});return;}getCount++;await route.fulfill({json:{revision:11,desired:{scan:false,production:false,upload:false},state:'applied',actual:{scan:{state:'paused',reason:null},production:{state:'paused',reason:null},upload:{state:'paused',reason:null}},updatedAt:new Date().toISOString()}});});
  await page.route('**/api/v1/runtime-controls/commands/*',async route=>{receiptCount++;if(receiptCount===1){started();await gate;await route.fulfill({json:{actionId:commands[0]!.actionId,recorded:true,command:commands[0]}}).catch(()=>{});}else await route.fulfill({json:{actionId:commands[0]!.actionId,recorded:false,command:null}});});
  await page.reload();const control=page.getByRole('switch',{name:'ผลิตคอนเทนต์อัตโนมัติ',exact:true});await page.waitForFunction(()=>!(document.querySelector('button[role="switch"]') as HTMLButtonElement)?.disabled);await control.click();await receiptStarted;
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});const readsAtHide=getCount;release();for(let i=0;i<40&&!failed.length;i++)await page.waitForTimeout(25);assert.equal(failed.length,1,'an in-flight command receipt GET must be cancelled on hide');assert.equal(await page.evaluate(()=> (window as unknown as Window&{receiptNavigation:{snapshot:()=>{unknown:boolean}}}).receiptNavigation.snapshot().unknown),true);assert.equal(await control.isDisabled(),true);assert.equal(commands.length,1);assert.equal(getCount,readsAtHide,'hidden cancellation never starts another status GET');
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'));});for(let i=0;i<40&&receiptCount<2;i++)await page.waitForTimeout(25);assert.ok(receiptCount>=2,'visibility restores read-only command lookup');assert.equal(await page.evaluate(()=> (window as unknown as Window&{receiptNavigation:{snapshot:()=>{unknown:boolean}}}).receiptNavigation.snapshot().unknown),true,'missing receipt keeps the command unknown');assert.equal(commands.length,1,'visibility reconciliation never replays PATCH');
 });}finally{release();}
});
