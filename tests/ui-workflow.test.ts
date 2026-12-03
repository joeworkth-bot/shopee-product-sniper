import {createStoreOnboarding} from '../src/stores/onboarding.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import {createSelectionService} from '../src/core/selection-service.js';
import { createApiServer } from '../src/api/server.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';

test('store drawer → shared target preview → scan fixture → frozen scores/copy/export/shortlist → legacy history replay → reopen', {timeout: 90_000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-ui-workflow-')); const db = openDatabase(join(dir, 'data.sqlite'));
  const repos = createRepositories(db); const token = 'w'.repeat(64);
  let scanCalls = 0; let paused = false;
  const api = createApiServer({db, repos, token, allowedOrigins: ['http://127.0.0.1:5174'], commands: {
    scan: () => { scanCalls++; if (scanCalls > 1) throw new Error('conflict');
      const now = new Date().toISOString(); repos.rounds.create({roundId: 'r-workflow', slot: 'fixture', purpose: 'normal', status: 'complete',
        startedAt: now, finishedAt: now, configHash: null, candidateId: null, sourceHash: null, buildHash: null,
        policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null});
      const observation: ObservationRecord = {observationId: 'o-workflow', roundId: 'r-workflow', storeKey: 'shop-3', shopId: '3', itemId: '4',
        title: 'สินค้าทดสอบ', imageUrl: null, productUrl: 'https://shopee.co.th/product-i.3.4', observedAt: now, postedAt: '2026-09-20T00:00:00Z',
        price: null, rating: null, salesValue: null, salesRaw: null, salesPrecision: 'unknown', salesMetric: 'displayed', salesSource: 'dom',
        extraComm: true, identityEvidence: 'configured-shop', adapterVersion: 'fixture', pageIndex: 0, cardText: 'fixture', badge: 'ExtraCOMM',
        evidenceSource: 'react', rawCtime: null, historicalSold: null, periodSold: null, dateStatus: 'valid', dateSource: 'react',
        dateCandidates: [], dateIncomplete: false}; repos.observations.insert(observation);createSelectionService(db,repos).refresh(now); return 'r-workflow'; },
    pause: () => { paused = true; return 'paused'; }, resume: () => { throw new Error('session check'); },
  }});
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    repos.stores.create({key: 'original', name: 'Original', url: 'https://shopee.co.th/original', shopId: '1', limit: 10, traits: []});
    const address = await api.listen({host: '127.0.0.1', port: 0});
    vite = await createServer({configFile: resolve('ui/vite.config.ts'), logLevel: 'silent', server: {port: 5174, strictPort: true}}); await vite.listen();
    browser = await chromium.launch({headless: true}); const context = await browser.newContext({acceptDownloads: true,
      permissions: ['clipboard-read', 'clipboard-write']});
    const page = await context.newPage(); await page.goto('http://127.0.0.1:5174/#scan');
    await page.getByLabel('API URL').fill(address); await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
    await page.getByRole('button',{name:'เพิ่มร้าน',exact:true}).click();
    await page.getByLabel('ลิงก์ร้านหรือข้อความแชร์').fill('https://shopee.co.th/newshop');
    await page.getByRole('button',{name:'เพิ่มร้านและสแกน'}).click();await page.getByText('รับลิงก์แล้ว ติดตามความคืบหน้าด้านล่าง').waitFor();
    await createStoreOnboarding(db,repos).runNext({verify:async link=>({shopId:'3',name:'New Shop',url:link.url}),scan:async()=>({roundId:'preview-workflow',state:'complete',count:0,reason:null})},new AbortController().signal);
    await page.getByRole('dialog').getByRole('button',{name:'ปิดแผงจัดการ',exact:true}).click();await page.getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();await page.getByRole('button',{name:'ร้านค้า',exact:true}).click();await page.getByRole('button',{name:'จัดการร้าน New Shop',exact:true}).click();const newStore=page.locator('.store-management-row').filter({hasText:'New Shop'});await newStore.waitFor();
    await newStore.getByRole('spinbutton',{name:'สินค้า / รอบ'}).fill('5');await newStore.getByRole('button',{name:'บันทึก',exact:true}).click();await page.getByText('บันทึกการตั้งค่าร้านแล้ว').waitFor();
    assert.equal(repos.stores.get('shop-3')?.limit,5);
    await page.getByRole('button',{name:'ปิดแผงจัดการ'}).click();
    const targetBefore=repos.settings.get('api:daily-target');await page.getByRole('button',{name:/^เป้าสินค้าต่อวัน/}).click();await page.getByLabel('เป้ารายวัน',{exact:true}).fill('2');await page.getByRole('button',{name:'ตรวจผลกระทบ'}).click();
    assert.deepEqual(repos.settings.get('api:daily-target'),targetBefore,'preview is pure');
    await page.getByRole('button',{name:'บันทึก · มีผลวันนี้'}).click();await page.getByText('ปัจจุบัน 2 รายการ/วัน และ 2 คลิป/บัญชี/วัน',{exact:false}).waitFor();
    await page.getByRole('button',{name:'ปิดแผงจัดการ'}).click();assert.equal(await page.getByRole('button',{name:'เริ่มสแกน',exact:true}).count(),0,'normal page owns only the automatic admission switch');assert.equal(await page.getByLabel('Round ID',{exact:true}).count(),0);assert.equal(await page.getByRole('switch',{name:'สแกนอัตโนมัติ',exact:true}).count(),1);const scanHeaders={authorization:'Bearer '+token};assert.equal((await api.inject({method:'POST',url:'/api/v1/scan',headers:scanHeaders})).statusCode,202);assert.equal(scanCalls,1);assert.equal((await api.inject({method:'POST',url:'/api/v1/scan',headers:scanHeaders})).statusCode,409,'legacy command conflict still rejects a duplicate scan');assert.equal(scanCalls,2);await page.getByRole('button',{name:'สินค้า',exact:true}).click();await page.getByRole('button',{name:'อ่านข้อมูลล่าสุด',exact:true}).click();
    await page.getByText('สินค้าทดสอบ',{exact:true}).first().waitFor();assert.equal(createSelectionService(db,repos).read(new Date().toISOString()).selectedCount,1);
    assert.match(await page.locator('.discovery-table').innerText(),/100.0/);assert.equal(await page.getByRole('button',{name:'บันทึกใช้',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'Undo',exact:true}).count(),0);
    await page.getByRole('button',{name:'จัดการ',exact:true}).click();const detail=page.getByRole('dialog');await detail.getByText('คะแนนตอนคัดเลือก',{exact:true}).waitFor();
    await detail.getByRole('button',{name:'คัดลอกลิงก์'}).click();await detail.getByText('คัดลอกลิงก์สำเร็จ').waitFor();assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'https://shopee.co.th/product-i.3.4');
    await page.evaluate(()=>Object.defineProperty(navigator.clipboard,'writeText',{value:async()=>{throw new Error('clipboard denied');}}));await detail.getByRole('button',{name:'คัดลอกลิงก์'}).click();await detail.getByRole('alert').filter({hasText:'clipboard denied'}).waitFor();assert.equal(await detail.getByText('คัดลอกลิงก์สำเร็จ').count(),0);
    await detail.getByRole('button',{name:'บันทึกไว้',exact:true}).click();await detail.getByText('บันทึกสินค้าไว้แล้ว').waitFor();assert.equal(repos.useEvents.listForProduct('3','4',50).length,0);
    await page.getByRole('button',{name:'ปิดแผงจัดการ'}).click();await page.getByRole('button',{name:'ชุดที่เลือกวันนี้',exact:true}).click();const downloadPromise=page.waitForEvent('download');await page.getByRole('button',{name:'ส่งออก CSV'}).click();const download=await downloadPromise;assert.match(readFileSync(await download.path()!,'utf8'),/https:\/\/shopee\.co\.th\/product-i\.3\.4/);
    // The retired manual workflow remains replay-safe through its legacy API; no daily UI button restores it.
    const headers={authorization:'Bearer '+token};const command={observationId:'o-workflow',actionId:'legacy-replay-use'};
    const used=await api.inject({method:'POST',url:'/api/v1/use-events',headers,payload:command});assert.equal(used.statusCode,201);assert.equal((await api.inject({method:'POST',url:'/api/v1/use-events',headers,payload:command})).statusCode,201);assert.equal(repos.useEvents.listForProduct('3','4',50).length,1);
    const undoUrl='/api/v1/use-events/'+used.json().event.useEventId+'/undo';for(let i=0;i<2;i++)assert.equal((await api.inject({method:'POST',url:undoUrl,headers,payload:{actionId:'legacy-replay-undo'}})).statusCode,201);
    assert.deepEqual(repos.useEvents.listForProduct('3','4',50).map(e=>e.eventKind).sort(),['reversal','use']);
    const beforeControls=(await api.inject({url:'/api/v1/runtime-controls',headers})).json();const controlResponse=page.waitForResponse(response=>response.url().endsWith('/runtime-controls')&&response.request().method()==='PATCH');await page.getByRole('switch',{name:'สแกนอัตโนมัติ',exact:true}).click();const controlResult=await controlResponse;assert.equal(controlResult.status(),200);const afterControls=(await api.inject({url:'/api/v1/runtime-controls',headers})).json();assert.equal(afterControls.desired.scan,false);assert.equal(afterControls.desired.production,beforeControls.desired.production);assert.equal(afterControls.desired.upload,beforeControls.desired.upload);assert.equal(paused,false,'the automatic switch does not invoke immediate legacy pause');assert.equal((await api.inject({method:'POST',url:'/api/v1/pause',headers})).statusCode,202);assert.equal(paused,true);const resume=await api.inject({method:'POST',url:'/api/v1/resume',headers,payload:{roundId:'r-workflow',accountRef:'account',profileRef:'profile',sessionEpoch:'epoch'}});assert.equal(resume.statusCode,409,'manual resume remains guarded by actual session checking');
    await page.close();
    const reopened = await context.newPage(); await reopened.goto('http://127.0.0.1:5174/#scan');
    await reopened.getByLabel('API URL').fill(address); await reopened.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await reopened.getByRole('button', {name: 'เชื่อมต่อ'}).click();
    await reopened.getByText('สินค้าทดสอบ',{exact:true}).first().waitFor();await reopened.getByRole('button',{name:'จัดการ',exact:true}).click();await reopened.getByRole('button',{name:'การใช้และการส่ง',exact:true}).click();
    assert.match(await reopened.getByRole('dialog').innerText(),/ใช้สินค้าแล้ว 0 ชุดงาน/);assert.equal(repos.useEvents.listForProduct('3','4',50).length,2);
    assert.equal((await fetch(`${address}/api/v1/status`, {headers: {authorization: `Bearer ${token}`}})).status, 200);
  } finally { await browser?.close(); await vite?.close(); await api.close(); db.close(); rmSync(dir, {recursive: true, force: true}); }
});
