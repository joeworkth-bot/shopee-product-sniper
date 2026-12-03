import assert from 'node:assert/strict';
import test from 'node:test';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {openDatabase} from '../src/storage/database.js';
import {createRepositories, type ObservationRecord} from '../src/storage/repositories.js';
import {createApiServer} from '../src/api/server.js';
import {bangkokDate} from '../src/core/use-events.js';

function fixture() {
  const db=openDatabase(':memory:'),repos=createRepositories(db),token='d'.repeat(64);
  repos.stores.create({key:'havaianas',name:'Havaianas',url:'https://shopee.co.th/havaianas',shopId:'1',limit:50,traits:[]});
  const api=createApiServer({db,repos,token,allowedOrigins:[],commands:{scan:()=> 'queued',pause:()=> 'paused',resume:()=> 'resumed'}});
  return {db,repos,api,token};
}
function failedRound(f:ReturnType<typeof fixture>) {
  const at=new Date().toISOString();
  f.repos.rounds.create({roundId:'today',slot:bangkokDate(at)+'-00',purpose:'normal',status:'failed',startedAt:at,
    finishedAt:at,configHash:null,candidateId:null,sourceHash:null,buildHash:null,policyHash:null,accountRef:null,profileRef:null,sessionEpoch:null});
  f.repos.jobs.create({jobId:'failed',roundId:'today',storeKey:'havaianas',status:'failed',scheduledAt:null,failureReason:'dom-changed'});
}
function addObservation(f:ReturnType<typeof fixture>) {
  const at=new Date().toISOString();
  const row:ObservationRecord={observationId:'today-item',roundId:'today',storeKey:'havaianas',shopId:'1',itemId:'2',
    title:'สินค้าทดสอบ',imageUrl:null,productUrl:'https://shopee.co.th/product/1/2',observedAt:at,postedAt:null,
    price:null,rating:null,salesValue:null,salesRaw:null,salesPrecision:'unknown',salesMetric:'unknown',salesSource:'none',
    extraComm:true,identityEvidence:'configured-shop',adapterVersion:'fixture',pageIndex:0,cardText:'fixture',badge:'ExtraCOMM',
    evidenceSource:'react',rawCtime:null,historicalSold:null,periodSold:null,dateStatus:'missing',dateSource:'none',dateCandidates:[],dateIncomplete:false};
  f.repos.observations.insert(row);
}

test('authenticated daily API reports blocked, genuine additions and idempotent no-op without modifying failed facts',async()=>{
  const f=fixture(),headers={authorization:`Bearer ${f.token}`};
  try {
    assert.equal((await f.api.inject({method:'GET',url:'/api/v1/daily'})).statusCode,401);
    assert.equal((await f.api.inject({method:'POST',url:'/api/v1/daily/refresh',headers})).json().refresh.outcome,'blocked');
    failedRound(f);addObservation(f);
    const before=f.db.prepare('SELECT * FROM observations').all();
    const blocked=(await f.api.inject({method:'POST',url:'/api/v1/daily/refresh',headers})).json();
    assert.equal(blocked.readiness.state,'scan-incomplete');assert.equal(blocked.refresh.outcome,'blocked');
    assert.equal(blocked.selectedCount,0);assert.equal(blocked.readiness.pendingStores[0].name,'Havaianas');
    assert.deepEqual(f.db.prepare('SELECT * FROM observations').all(),before);
    f.repos.runtime.setJobStatus('failed','complete',new Date().toISOString());
    f.repos.runtime.setRoundStatus('today','complete',new Date().toISOString());
    const added=(await f.api.inject({method:'POST',url:'/api/v1/daily/refresh',headers})).json();
    assert.deepEqual(added.refresh,{outcome:'updated',addedCount:1});
    const repeated=(await f.api.inject({method:'POST',url:'/api/v1/daily/refresh',headers})).json();
    assert.deepEqual(repeated.refresh,{outcome:'unchanged',addedCount:0});
    assert.deepEqual(repeated.items,added.items);
    assert.equal((f.db.prepare('SELECT COUNT(*) n FROM use_events').get() as {n:number}).n,0);
  } finally {await f.api.close();f.db.close();}
});

test('Scan UI explains failed source and shows only confirmed backend selections without mutating on refresh', {timeout:60_000},async()=>{
  const f=fixture();failedRound(f);
  let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{port:0,strictPort:true}});
  try {
    await vite.listen();const origin=vite.resolvedUrls!.local[0]!;
    // Fixture origin is deliberately added through the existing API security contract.
    await f.api.close();
    const api=createApiServer({db:f.db,repos:f.repos,token:f.token,allowedOrigins:[new URL(origin).origin],commands:{scan:()=> 'queued',pause:()=> 'paused',resume:()=> 'resumed'}});
    try {
      const liveAddress=await api.listen({host:'127.0.0.1',port:0});
      browser=await chromium.launch({headless:true});const page=await browser.newPage();
      await page.goto(origin+'/#scan');await page.getByLabel('API URL').fill(liveAddress);await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(f.token);
      await page.getByRole('button',{name:'เชื่อมต่อ',exact:true}).click();
      const writes:string[]=[];page.on('request',r=>{if(r.url().includes('/api/v1/')&&r.method()==='POST')writes.push(r.url());});
      await page.getByRole('navigation',{name:'ตั้งค่าการสแกนและคัดสินค้า',exact:true}).getByRole('button',{name:/^สถานะการสแกน/}).click();await page.getByRole('region',{name:'สถานะการสแกน',exact:true}).getByText(/อ่านโครงสร้างรายการสินค้าไม่ได้ \(dom-changed\)/).waitFor();await page.getByRole('dialog').getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();
      const headers={authorization:'Bearer '+f.token},blocked=(await api.inject({method:'POST',url:'/api/v1/daily/refresh',headers})).json();
      assert.equal(blocked.refresh.outcome,'blocked');assert.equal(blocked.selectedCount,0);
      await page.getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();await page.locator('.scan-workspace .page-summary').getByText('0 / 20',{exact:true}).waitFor();
      addObservation(f);f.repos.runtime.setJobStatus('failed','complete',new Date().toISOString());f.repos.runtime.setRoundStatus('today','complete',new Date().toISOString());
      const added=(await api.inject({method:'POST',url:'/api/v1/daily/refresh',headers})).json();assert.deepEqual(added.refresh,{outcome:'updated',addedCount:1});
      await page.getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();await page.locator('.scan-workspace .page-summary').getByText('1 / 20',{exact:true}).waitFor();
      const repeated=(await api.inject({method:'POST',url:'/api/v1/daily/refresh',headers})).json();assert.deepEqual(repeated.refresh,{outcome:'unchanged',addedCount:0});assert.deepEqual(repeated.items,added.items);
      await page.getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();assert.equal(await page.locator('.scan-workspace .page-summary').getByText('1 / 20',{exact:true}).count(),1);assert.deepEqual(writes,[]);
    } finally {await api.close();}
  } finally {await browser?.close();await vite.close();await f.api.close();f.db.close();}
});
