import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { createApiServer } from '../src/api/server.js';
import { createScoreService } from '../src/core/score-service.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';

test('browser reads bounded real API pages, quality, score, paused state and Host after UI closes', { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-ui-read-'));
  const db = openDatabase(join(dir, 'data.sqlite'));
  const repos = createRepositories(db);
  const token = 'u'.repeat(64);
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const api = createApiServer({ db, repos, token, allowedOrigins: ['http://127.0.0.1:5296'],
    commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
  let productRequests = 0;
  api.addHook('onRequest', async request => { if (request.url.startsWith('/api/v1/discovery/products')) productRequests++; });
  try {
    repos.stores.create({ key: 'a', name: 'Alpha', url: 'https://shopee.co.th/alpha', shopId: '1', limit: 50, traits: [] });
    repos.stores.create({ key: 'b', name: 'Beta', url: 'https://shopee.co.th/beta', shopId: '2', limit: 50, traits: [] });
    repos.rounds.create({ roundId: 'r-ui', slot: '2026-09-25-00', purpose: 'normal', status: 'complete',
      startedAt: null, finishedAt: '2026-09-25T00:10:00Z', configHash: null,
      candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null,
      profileRef: null, sessionEpoch: null });
    repos.jobs.create({ jobId: 'ui-job', roundId: 'r-ui', storeKey: 'a', status: 'failed', scheduledAt: null,
      startedAt: '2026-09-25T00:00:00Z', failureReason: 'dom-changed' });
    for (let index = 1; index <= 27; index++) {
      const rounded = index === 2; const unknown = index === 3;
      const record: ObservationRecord = { observationId: `o-${String(index).padStart(2, '0')}`, roundId: 'r-ui',
        storeKey: index === 3 ? 'b' : 'a', shopId: index === 3 ? '2' : '1', itemId: String(index), title: `Fixture product ${index}`,
        imageUrl: null, productUrl: `https://shopee.co.th/product-i.${index === 3 ? 2 : 1}.${index}`,
        observedAt: `2026-09-25T00:${String(index).padStart(2, '0')}:00Z`, postedAt: unknown ? null : '2026-09-20T00:00:00Z',
        price: null, rating: null, salesValue: unknown ? null : index, salesRaw: unknown ? null : rounded ? '2k+' : String(index),
        salesPrecision: unknown ? 'unknown' : rounded ? 'rounded' : 'exact', salesMetric: 'displayed', salesSource: 'dom',
        extraComm: true, identityEvidence: 'configured-shop', adapterVersion: 'fixture', pageIndex: 0, cardText: `Fixture product ${index}`,
        badge: 'ExtraCOMM', evidenceSource: 'react', rawCtime: unknown ? null : 1, historicalSold: null, periodSold: null,
        dateStatus: unknown ? 'missing' : 'valid', dateSource: unknown ? 'none' : 'react', dateCandidates: [], dateIncomplete: false };
      repos.observations.insert(record);
    }
    createScoreService(db, repos).recompute('o-01', '2026-09-25T00:30:00Z');
    repos.runtime.setRoundStatus('r-ui', 'paused', '2026-09-25T00:35:00Z');
    const apiAddress = await api.listen({ host: '127.0.0.1', port: 0 });
    vite = await createServer({ configFile: resolve('ui/vite.config.ts'), logLevel: 'silent', server:{host:'127.0.0.1',port:5296,strictPort:true} });
    await vite.listen();
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:5296/#scan');
    await page.getByLabel('API URL').fill(apiAddress);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill('wrong-token-long-enough-000000000000');
    await page.getByRole('button', { name: 'เชื่อมต่อ' }).click();
    await page.getByRole('alert').getByText('Token ไม่ถูกต้องหรือหมดอายุ').waitFor();
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await page.getByRole('button', { name: 'เชื่อมต่อ' }).click();
    await page.getByRole('region',{name:'สถานะรายการสินค้า',exact:true}).getByText('ยังไม่มีข้อมูลสินค้าจากรอบสแกนปกติวันนี้',{exact:true}).waitFor();
    await page.getByRole('button',{name:'ประวัติสินค้า',exact:true}).click();
    await page.getByText('Fixture product 1', { exact: true }).waitFor();
    await page.getByRole('button',{name:/สถานะการสแกน/}).click();
    assert.match(await page.getByRole('region',{name:'สถานะการสแกน',exact:true}).innerText(), /paused/);
    assert.match(await page.getByRole('region',{name:'สถานะการสแกน',exact:true}).innerText(), /อ่านโครงสร้างรายการสินค้าไม่ได้/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.discovery-table tbody tr').count(),25);
    await page.getByRole('button',{name:'จัดการ',exact:true}).first().click();
    await page.getByRole('dialog').getByText('ไม่มีข้อมูลที่บันทึกไว้').waitFor();
    assert.match(await page.getByRole('dialog').innerText(),/ไม่มีข้อมูลที่บันทึกไว้/);
    await page.keyboard.press('Escape');
    const previous=await page.locator('.discovery-table tbody tr').allTextContents();
    await page.getByRole('button',{name:'ถัดไป',exact:true}).click();
    await page.waitForFunction(()=>document.querySelectorAll('.discovery-table tbody tr').length===2);
    const second=await page.locator('.discovery-table tbody tr').allTextContents();assert.equal(second.some(x=>previous.includes(x)),false);
    await page.getByLabel('คุณภาพข้อมูล').selectOption('unknown');
    await page.waitForFunction(()=>document.querySelectorAll('.discovery-table tbody tr').length===1);
    assert.match(await page.locator('.discovery-table tbody').innerText(),/Fixture product 3/);
    await page.getByRole('combobox',{name:'ร้าน',exact:true}).selectOption('a');
    await page.getByText('ไม่พบสินค้าตามตัวกรองนี้').waitFor();
    assert.equal(await page.locator('.discovery-table tbody tr').count(),0);
    assert.ok(productRequests<=10,'reads remain bounded including polling and one drawer');
    const output = resolve('output/playwright'); mkdirSync(output, { recursive: true });
    await page.screenshot({ path: join(output, 'v2-06-p01-read.png'), fullPage: true });
    await page.close();
    const stillAlive = await fetch(`${apiAddress}/api/v1/status`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(stillAlive.status, 200);
  } finally {
    await browser?.close(); await vite?.close(); await api.close(); db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
