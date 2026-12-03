import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readDomSnapshot } from '../src/dom.js';
import { BrowserAdapter } from '../src/browser.js';
import { configSchema } from '../src/contracts.js';
import type { CollectorEvent } from '../src/contracts.js';
import { collectStore } from '../src/scanner.js';

test('real Chromium fixture: visible sales override hidden response counts while dates and pagination work', async () => {
  const output = mkdtempSync(join(tmpdir(), 'sniper-browser-'));
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  try {
    const page = await browser.newPage();
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/')) {
        const index = Number(url.searchParams.get('page'));
        await route.fulfill({ json: { data: { items: [{ item_basic: { shopid: 1, itemid: index + 1, ctime: 1700000000, historical_sold: 100 + index, sold: 2 } }] } } });
        return;
      }
      const index = Number(url.searchParams.get('page'));
      await route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><title>SYNTHETIC collector fixture</title>
        <button class="shopee-sort-by-options__option--selected">ล่าสุด</button>
        <div class="shop-search-result-view"><div class="shop-search-result-view__item">
          <a href="/product/1/${index + 1}"><div data-sqe="name">รองเท้าทดสอบ</div></a><p>ExtraCOMM</p><p>ขายแล้ว 1.2พัน</p><p>฿199</p>
        </div></div><button class="shopee-mini-page-controller__next-btn" ${index === 1 ? 'disabled' : ''}>Next</button>
        <script>fetch('/api/v4/search/search_items?sort_by=ctime&page=${index}').then(r=>r.json());</script>` });
    });
    const config = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1', limit: 2 }] });
    const events: CollectorEvent[] = [];
    const adapter = new BrowserAdapter(page, 'headless', output);
    await collectStore(config.stores[0]!, config, adapter, async event => { events.push(event); });
    const pages = events.filter((e): e is Extract<CollectorEvent, { type: 'page' }> => e.type === 'page');
    assert.equal(pages.length, 2);
    assert.equal(pages[0]!.observations[0]!.sales.value, 1200);
    assert.equal(pages[0]!.observations[0]!.sales.metric, 'displayed');
    assert.equal(pages[0]!.observations[0]!.sales.precision, 'rounded');
    assert.equal(pages[0]!.observations[0]!.sales.source, 'dom');
    assert.equal(pages[0]!.observations[0]!.postedAt, '2023-11-14T22:13:20.000Z');
    assert.equal((events.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>).status, 'complete');
  } finally {
    await browser.close();
    assert.equal(dirname(resolve(output)), resolve(tmpdir()));
    rmSync(output, { recursive: true, force: true });
  }
});

test('language setup, actual login and CAPTCHA are distinguished; generic roots and header login are not CAPTCHA', async () => {
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="captcha-root"><p>เลือกภาษา</p><button>ไทย</button><button>English</button></div>');
    assert.equal((await page.evaluate(readDomSnapshot)).access, 'setup-required');
    await page.setContent('<div id="captcha-root"><a href="/buyer/login">เข้าสู่ระบบ</a><p>สินค้า</p></div>');
    assert.equal((await page.evaluate(readDomSnapshot)).access, null);
    await page.setContent('<input type="password">');
    assert.equal((await page.evaluate(readDomSnapshot)).access, 'login-required');
    await page.setContent('<p>Verify you are human</p>');
    assert.equal((await page.evaluate(readDomSnapshot)).access, 'captcha-required');
    await page.setContent('<p>ไม่มีสินค้าในรถเข็น</p>');
    assert.equal((await page.evaluate(readDomSnapshot)).empty, false);
    await page.route('https://shopee.co.th/verify/traffic/error', route => route.fulfill({
      contentType: 'text/html', body: '<main><h1>Traffic error</h1></main>',
    }));
    await page.goto('https://shopee.co.th/verify/traffic/error');
    assert.equal((await page.evaluate(readDomSnapshot)).access, 'access-denied');
  } finally { await browser.close(); }
});
