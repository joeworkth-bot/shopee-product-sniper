import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { appendAnalyticsEvent } from '../src/analytics/events.js';
import { AndroidQueue } from '../src/android/queue.js';
import { createApiServer } from '../src/api/server.js';
import { contentFixture, fixturePng, fixtureProduct } from './content-fixtures.js';

function bangkokIsoDay(offsetDays: number): string {
  const d = new Date(Date.now() + 7 * 3600000);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function noonBangkokUtc(dayOffset: number): string {
  return new Date(bangkokIsoDay(dayOffset) + 'T12:00:00+07:00').toISOString();
}

function seedReleased(
  f: ReturnType<typeof contentFixture>,
  id: string,
  channelId: string,
  itemId: string,
  releaseAt: string,
) {
  const sha = 'a'.repeat(64);
  if (!f.contentDb.prepare("SELECT 1 FROM batches WHERE id='ui-lite-batch'").get()) {
    f.contentDb.prepare('INSERT INTO batches VALUES(?,?,?)').run('ui-lite-batch', 'ui-lite-set', '{}');
  }
  f.contentDb.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)').run(
    id,
    'ui-lite-batch',
    channelId,
    '1:' + itemId,
    1,
    'APPROVED',
    JSON.stringify({ videoAssetId: 'vid-' + id, technical: { technicalPass: true, sha256: sha } }),
  );
  f.contentDb.prepare('INSERT INTO assets VALUES(?,?)').run(
    'vid-' + id,
    JSON.stringify({ role: 'video', mime: 'video/mp4', jobId: id, sha256: sha }),
  );
  f.contentDb.prepare('INSERT INTO packages VALUES(?,?,?)').run(
    id,
    id,
    JSON.stringify({
      id,
      jobId: id,
      revision: 1,
      channelId,
      product: { shopId: '1', itemId },
      video: { sha256: sha },
      release: { at: releaseAt, kind: 'automatic' },
      status: 'READY',
    }),
  );
}

test('Redesigned lightweight Analytics UI renders cleanly, uses only /lite API, never writes or polls, and passes responsive/export QA', { timeout: 90000 }, async () => {
  const f = contentFixture();
  const token = 'analytics-lite-ui-token-'.repeat(3);
  const channels = f.store.channels();
  const ch1 = channels[0]!;
  const ch2 = channels[1]!;
  const ch3 = channels[2]!;

  // Configure 2 active/paused channels + 1 archived channel with historical uploads.
  const q = new AndroidQueue(f.store);
  q.putDevice(0, { serial: 'DEV-REDMI-1', name: 'เครื่อง 1 - Redmi', systemPort: 8201, paused: false });
  q.putDevice(0, { serial: 'DEV-POCO-2', name: 'เครื่อง 2 - POCO', systemPort: 8202, paused: true });

  f.store.putChannel({ ...ch1, name: 'ช่องแฟชั่นหลัก', revision: ch1.revision + 1, deviceId: 'DEV-REDMI-1', publishingAccountId: 'fashion_main' });
  f.store.putChannel({ ...ch2, name: 'ช่องของใช้บ้าน', revision: ch2.revision + 1, deviceId: 'DEV-POCO-2', publishingAccountId: 'home_living' });
  f.store.putChannel({ ...ch3, name: 'ช่องเก่าเก็บถาวร', revision: ch3.revision + 1, deviceId: null, publishingAccountId: null });
  f.contentDb.exec('CREATE TABLE IF NOT EXISTS channel_controls(channel_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,json TEXT NOT NULL)');
  f.contentDb.prepare('INSERT OR REPLACE INTO channel_controls VALUES(?,?,?)').run(ch3.id, 1, JSON.stringify({ state: 'ARCHIVED' }));

  q.putBinding(0, { channelId: ch1.id, channelRevision: ch1.revision + 1, serial: 'DEV-REDMI-1', accountId: 'fashion_main', enabled: true, paused: false, order: 1 });
  q.putBinding(0, { channelId: ch2.id, channelRevision: ch2.revision + 1, serial: 'DEV-POCO-2', accountId: 'home_living', enabled: true, paused: false, order: 2 });
  q.setPolicy(q.policy().revision, { ...q.policy().value, enabled: true, productionEnabled: true, publishingEnabled: true, dailyLimit: 20 });

  // Seed multi-day uploaded & produced clips across the last 5 days.
  const todayAt = new Date(Date.now() - 10 * 60000).toISOString();
  const dayOffsets = [
    { offset: 0, at: todayAt, ch: ch1.id, acc: 'fashion_main', serial: 'DEV-REDMI-1', up: 3, prod: 4 },
    { offset: -1, at: noonBangkokUtc(-1), ch: ch1.id, acc: 'fashion_main', serial: 'DEV-REDMI-1', up: 4, prod: 5 },
    { offset: -1, at: noonBangkokUtc(-1), ch: ch2.id, acc: 'home_living', serial: 'DEV-POCO-2', up: 2, prod: 3 },
    { offset: -2, at: noonBangkokUtc(-2), ch: ch1.id, acc: 'fashion_main', serial: 'DEV-REDMI-1', up: 5, prod: 5 },
    { offset: -3, at: noonBangkokUtc(-3), ch: ch2.id, acc: 'home_living', serial: 'DEV-POCO-2', up: 3, prod: 4 },
    { offset: -4, at: noonBangkokUtc(-4), ch: ch3.id, acc: 'archived_acc', serial: 'OLD-PHONE', up: 1, prod: 1 },
  ];
  let seq = 1;
  for (const d of dayOffsets) {
    for (let i = 0; i < d.up; i++) {
      const id = `up-${seq++}`;
      f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(
        id,
        id,
        'submitted',
        JSON.stringify({ packageId: id, sentAt: d.at, channelId: d.ch, accountId: d.acc, serial: d.serial, shopId: '1', itemId: String(100 + seq) }),
      );
    }
    for (let i = 0; i < d.prod; i++) {
      const id = `prod-${seq++}`;
      seedReleased(f, id, d.ch, String(200 + seq), d.at);
    }
  }

  // Seed success rates via analytics_events.
  for (let i = 0; i < 9; i++) {
    const id = `ev-prod-ok-${i}`;
    appendAnalyticsEvent(f.contentDb, id, 'production.admitted', 'production', id, id, { channelId: i < 6 ? ch1.id : ch2.id }, todayAt);
    appendAnalyticsEvent(f.contentDb, id, 'production.succeeded', 'production', id, id, { channelId: i < 6 ? ch1.id : ch2.id }, todayAt);
  }
  appendAnalyticsEvent(f.contentDb, 'ev-prod-fail', 'production.admitted', 'production', 'ev-prod-fail', 'ev-prod-fail', { channelId: ch1.id }, todayAt);
  appendAnalyticsEvent(f.contentDb, 'ev-prod-fail', 'production.failed', 'production', 'ev-prod-fail', 'ev-prod-fail', { channelId: ch1.id }, todayAt);
  for (let i = 0; i < 4; i++) {
    const id = `ev-up-ok-${i}`;
    appendAnalyticsEvent(f.contentDb, id, 'upload.admitted', 'upload', id, id, { channelId: ch1.id }, todayAt);
    appendAnalyticsEvent(f.contentDb, id, 'upload.succeeded', 'upload', id, id, { channelId: ch1.id }, todayAt);
  }

  // Seed today's queue (0 READY on ch1 -> shows "รอคลิป" badge; 1 BLOCKED on ch2 -> shows attention count).
  f.contentDb.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(
    'ui-blocked-1', 'home_living', 'ui-ds', '1:999', ch2.id, 'DEV-POCO-2', 'BLOCKED',
    JSON.stringify({ packageId: 'ui-blocked-1', channelId: ch2.id, channelRevision: ch2.revision + 1, serial: 'DEV-POCO-2', accountId: 'home_living', localDate: bangkokIsoDay(0), state: 'BLOCKED' }),
  );

  // Seed fresh scanned products for today.
  fixtureProduct(f.repos, '901', todayAt);
  fixtureProduct(f.repos, '902', todayAt);

  f.contentDb.close();

  const api = createApiServer({
    db: f.db,
    repos: f.repos,
    token,
    allowedOrigins: ['http://127.0.0.1:5399'],
    contentRoot: f.root,
    commands: { scan: () => { throw Error('must not scan'); }, pause: () => '', resume: () => '' },
  });

  let writes = 0;
  let liteCalls = 0;
  const legacyCalls: string[] = [];
  api.addHook('onRequest', async request => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) writes++;
    if (request.url.startsWith('/api/v1/analytics/lite?')) liteCalls++;
    if (
      request.url.startsWith('/api/v1/analytics/')
      && !request.url.startsWith('/api/v1/analytics/lite')
    ) {
      legacyCalls.push(request.url);
    }
  });

  const outDir = resolve('output/analytics-redesign-qa');
  mkdirSync(outDir, { recursive: true });

  const vite = await createServer({
    configFile: resolve('ui/vite.config.ts'),
    cacheDir: resolve('output/analytics-redesign-qa/vite-cache'),
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 5399, strictPort: true },
  });
  const browser = await chromium.launch({ headless: true });

  try {
    const address = await api.listen({ host: '127.0.0.1', port: 0 });
    await vite.listen();
    const page = await browser.newPage({ viewport: { width: 1920, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    await page.route('https://**/*', route => route.fulfill({ body: fixturePng, contentType: 'image/png' }));

    // Connect and open #analytics
    await page.goto('http://127.0.0.1:5399/#analytics');
    await page.getByLabel('API URL').fill(address);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');

    await page.getByRole('heading', { name: 'สถิติและรายงาน', exact: true }).waitFor();
    assert.equal(await page.locator('.workspace-sidebar nav button').count(), 11);

    // Default 7d data rendered
    await page.getByRole('heading', { name: /ผลงานและโควตารายช่อง/ }).waitFor();
    const kpiGrid = page.locator('.an-kpi-grid');
    assert.match(await kpiGrid.innerText(), /อัปโหลดสำเร็จ[\s\S]*18/);
    assert.match(await kpiGrid.innerText(), /ผลิตคลิปผ่านเข้าคลัง[\s\S]*22/);
    assert.match(await kpiGrid.innerText(), /สำเร็จ 90\.0%/);
    assert.match(await kpiGrid.innerText(), /สำเร็จ 100\.0%/);
    assert.match(await kpiGrid.innerText(), /3[\s\S]*\/ 40/);

    // KPI Card #3 shows store count + dailyProductTarget; Card #4 shows remaining upload quota (never repeating readyNow or product target)
    const kpiCards = page.locator('.an-kpi-card');
    const card3Text = await kpiCards.nth(2).innerText();
    const card4Text = await kpiCards.nth(3).innerText();
    assert.match(card3Text, /จาก 1 ร้านค้าในช่วงนี้/);
    assert.match(card3Text, /เป้า 20 สินค้า\/วัน/);
    assert.match(card4Text, /เหลือส่งได้อีก 37 คลิป/);
    assert.doesNotMatch(card4Text, /เป้า 20 สินค้า\/วัน/);
    assert.doesNotMatch(card4Text, /พร้อมส่งในคลัง/);

    // Human-readable channel & device names, badges, per-channel stuck badge, and "รอคลิป" hint
    const channelTable = page.getByRole('table', { name: 'ตารางผลงานรายช่อง' });
    await channelTable.getByText('ช่องแฟชั่นหลัก', { exact: true }).waitFor();
    assert.match(await channelTable.innerText(), /เครื่อง 1 - Redmi/);
    assert.match(await channelTable.innerText(), /เครื่อง 2 - POCO/);
    assert.match(await channelTable.innerText(), /พร้อมใช้งาน/);
    assert.match(await channelTable.innerText(), /พักอยู่/);
    assert.match(await channelTable.innerText(), /เก็บถาวร/);
    assert.match(await channelTable.innerText(), /รอคลิป/);
    assert.match(await channelTable.innerText(), /ติดขัด 1/);
    assert.equal(await page.locator('.an-pipeline').count(), 0, 'redundant scope-mixing pipeline strip removed');

    // Disk space & pulse cards rendered cleanly
    const pulse = page.locator('.an-pulse-grid');
    assert.match(await pulse.innerText(), /ว่าง \d+\.\d+ GB/);
    assert.match(await pulse.innerText(), /เปิดหน้างานต้องจัดการ/);
    assert.match(await pulse.innerText(), /ดูค่าคอม Shopee/);

    // Confirm ZERO legacy forensic API calls and ZERO background polling
    assert.deepEqual(legacyCalls, [], 'new UI must never call legacy heavy analytics endpoints');
    const callsAfterLoad = liteCalls;
    assert.ok(callsAfterLoad >= 1 && callsAfterLoad <= 2, `initial load should perform at most 1 GET (<=2 in React StrictMode dev), got ${callsAfterLoad}`);
    await page.waitForTimeout(1800);
    assert.equal(liteCalls, callsAfterLoad, 'must not auto-poll in the background');

    // Capture full-desktop screenshot
    await page.screenshot({ path: resolve(outDir, 'desktop-1920.png'), fullPage: true });

    // Interactive SVG chart: keyboard arrow navigation + toggle daily table
    const chartSlots = page.locator('.an-chart-slot');
    const readout = page.locator('.an-chart-readout');
    const initialReadout = await readout.innerText();
    await chartSlots.last().focus();
    await page.keyboard.press('ArrowLeft');
    const prevDayReadout = await readout.innerText();
    assert.notEqual(prevDayReadout, initialReadout, 'ArrowLeft must move active day readout to previous day');
    await page.getByRole('button', { name: 'ดูแบบตาราง', exact: true }).click();
    const dailyTable = page.getByRole('table', { name: 'ตารางสรุปรายวัน' });
    await dailyTable.waitFor();
    assert.equal(await dailyTable.locator('tbody tr').count(), 7);
    await page.getByRole('button', { name: 'ซ่อนตารางรายวัน', exact: true }).click();
    await dailyTable.waitFor({ state: 'detached' });

    // Period switching: today
    await page.getByRole('button', { name: 'วันนี้', exact: true }).click();
    await page.waitForURL(/period=today/);
    await page.getByRole('heading', { name: 'แนวโน้ม 7 วันล่าสุด', exact: true }).waitFor();
    assert.match(await kpiGrid.innerText(), /อัปโหลดสำเร็จ[\s\S]*3/);

    // Custom date validation + valid submit + Back/Forward
    await page.getByRole('button', { name: 'กำหนดเอง', exact: true }).click();
    await page.getByLabel('ตั้งแต่วันที่').fill(bangkokIsoDay(-1));
    await page.getByLabel('ถึงวันที่').fill(bangkokIsoDay(-3));
    await page.getByRole('button', { name: 'ดูรายงาน', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'กรุณาระบุวันเริ่มต้นและวันสิ้นสุดให้ถูกต้อง' }).waitFor();

    await page.getByLabel('ตั้งแต่วันที่').fill(bangkokIsoDay(-2));
    await page.getByLabel('ถึงวันที่').fill(bangkokIsoDay(0));
    await page.getByRole('button', { name: 'ดูรายงาน', exact: true }).click();
    await page.waitForURL(/period=custom/);
    assert.match(await kpiGrid.innerText(), /อัปโหลดสำเร็จ[\s\S]*14/);

    // Channel filter via dropdown (custom 3d range has 2 active channels -> 3 options incl. "ทุกช่อง")
    await page.getByLabel('เลือกช่อง', { exact: true }).selectOption(ch1.id);
    await page.waitForURL(new RegExp(`channelId=${ch1.id}`));
    await page.getByText('การสแกนเป็นภาพรวมทุกช่อง', { exact: true }).waitFor();
    assert.equal(await channelTable.locator('tbody tr').count(), 1);
    assert.equal(await page.getByLabel('เลือกช่อง', { exact: true }).locator('option').count(), 3, 'dropdown keeps all active channels while filtered');
    await page.getByRole('button', { name: 'ล้างตัวกรองช่อง', exact: true }).click();
    await page.waitForURL(url => !url.hash.includes('channelId='));
    assert.equal(await channelTable.locator('tbody tr').count(), 2);

    // Back to 7d range: archived channel with activity 4d ago reappears, and filtering keeps all 4 dropdown options
    await page.getByRole('button', { name: '7 วัน', exact: true }).click();
    await page.waitForURL(/period=7d/);
    await channelTable.getByText('ช่องเก่าเก็บถาวร', { exact: true }).waitFor();
    assert.equal(await channelTable.locator('tbody tr').count(), 3);
    await channelTable.getByRole('button', { name: 'ดูเฉพาะช่อง' }).first().click();
    await page.waitForURL(/channelId=/);
    await page.getByText('การสแกนเป็นภาพรวมทุกช่อง', { exact: true }).waitFor();
    assert.equal(await channelTable.locator('tbody tr').count(), 1);
    assert.equal(await page.getByLabel('เลือกช่อง', { exact: true }).locator('option').count(), 4, '7d dropdown keeps all 3 channels + "ทุกช่อง" while filtered');
    await page.getByRole('button', { name: 'ล้างตัวกรองช่อง', exact: true }).click();
    await page.waitForURL(url => !url.hash.includes('channelId='));
    await channelTable.getByText('ช่องเก่าเก็บถาวร', { exact: true }).waitFor();
    assert.equal(await channelTable.locator('tbody tr').count(), 3);

    // One-click CSV download
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'ดาวน์โหลด CSV', exact: true }).click();
    const download = await downloadPromise;
    assert.match(download.suggestedFilename(), /^shopee-sniper-report-\d{4}-\d{2}-\d{2}\.csv$/);
    const csvPath = await download.path();
    assert.ok(csvPath);
    const csvText = readFileSync(csvPath!, 'utf8');
    assert.ok(csvText.startsWith('\uFEFF'), 'CSV must include UTF-8 BOM for Thai Excel compatibility');
    assert.match(csvText, /สรุปสถิติและรายงาน Shopee Sniper/);
    assert.match(csvText, /ช่องแฟชั่นหลัก/);
    assert.match(csvText, /ใช้โควตาวันนี้/);

    // Print / PDF verification: real popup DOM + popup-blocked error handling
    const popupPromise = page.waitForEvent('popup');
    await page.evaluate(() => {
      const origOpen = window.open.bind(window);
      (window as unknown as { __origOpen?: typeof window.open; __printed?: boolean }).__origOpen = origOpen;
      window.open = (...args) => {
        const w = origOpen(...args);
        if (w) {
          w.print = () => { (window as unknown as { __printed?: boolean }).__printed = true; };
        }
        return w;
      };
    });
    await page.getByRole('button', { name: 'พิมพ์ / PDF', exact: true }).click();
    const popup = await popupPromise;
    await popup.locator('h1').waitFor();
    const printText = await popup.locator('body').innerText();
    assert.match(printText, /สถิติและรายงานการทำงาน — Shopee Sniper/);
    assert.match(printText, /ช่องแฟชั่นหลัก/);
    assert.match(printText, /ติดขัด 1/);
    assert.equal(await page.evaluate(() => Boolean((window as unknown as { __printed?: boolean }).__printed)), true, 'printLiteReport must call popup.print()');
    await popup.close();

    // Popup blocked shows clear Thai alert
    await page.evaluate(() => { window.open = () => null; });
    await page.getByRole('button', { name: 'พิมพ์ / PDF', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'เบราว์เซอร์บล็อกหน้าต่างพิมพ์' }).waitFor();
    await page.evaluate(() => {
      const orig = (window as unknown as { __origOpen?: typeof window.open }).__origOpen;
      if (orig) window.open = orig;
    });

    // 60-day custom range: wide SVG chart preserves readable height (>= 200px) and scrolls horizontally without page overflow
    await page.getByRole('button', { name: 'กำหนดเอง', exact: true }).click();
    await page.getByLabel('ตั้งแต่วันที่').fill(bangkokIsoDay(-59));
    await page.getByLabel('ถึงวันที่').fill(bangkokIsoDay(0));
    await page.getByRole('button', { name: 'ดูรายงาน', exact: true }).click();
    await page.waitForURL(/period=custom/);
    await page.waitForFunction(() => document.querySelectorAll('.an-chart-slot').length === 60);
    const wideMetrics = await page.evaluate(() => {
      const svg = document.querySelector('.an-chart-svg')!;
      const wrap = document.querySelector('.an-chart-scroll')!;
      const rect = svg.getBoundingClientRect();
      return { height: rect.height, width: rect.width, scrollWidth: wrap.scrollWidth, clientWidth: wrap.clientWidth, pageOverflow: document.documentElement.scrollWidth - window.innerWidth };
    });
    assert.ok(wideMetrics.height >= 200, `60d chart must stay >=200px tall, got ${JSON.stringify(wideMetrics)}`);
    assert.ok(wideMetrics.width >= 1500, `60d chart must expand horizontally inside scroll wrap, got ${JSON.stringify(wideMetrics)}`);
    assert.ok(wideMetrics.pageOverflow <= 1, `60d chart must not cause body overflow, got ${wideMetrics.pageOverflow}`);

    // Archived channel filter renders truthful "—" quota without "— / —"
    await page.goto(`http://127.0.0.1:5399/#analytics/overview?period=7d&channelId=${ch3.id}`);
    await page.getByText('ไม่มีโควตาในช่องที่เลือก', { exact: true }).waitFor();
    assert.doesNotMatch(await kpiGrid.innerText(), /—\s*\/\s*—/);

    // Unknown/deleted channelId in URL stays reflected in <select> and renders truthful "—" quota (never 0 / 0)
    await page.goto('http://127.0.0.1:5399/#analytics/overview?period=7d&channelId=deleted-legacy-ch');
    await page.getByText('ยังไม่มีข้อมูลช่องในตัวกรองที่เลือก', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('เลือกช่อง', { exact: true }).inputValue(), 'deleted-legacy-ch');
    const unknownCard4Text = await kpiCards.nth(3).innerText();
    assert.match(unknownCard4Text, /ไม่มีโควตาในช่องที่เลือก/);
    assert.doesNotMatch(unknownCard4Text, /0\s*\/\s*0/);

    // Direct #analytics/overview?period=custom without dates shows clear prompt and disables CSV export
    await page.goto('http://127.0.0.1:5399/#analytics/overview?period=custom');
    await page.getByText(/เลือกวันเริ่มต้นและวันสิ้นสุด/).first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'ดาวน์โหลด CSV', exact: true }).isDisabled(), true);

    // Global auto-upload OFF with 0 stuck items and 0 paused devices: pulse badge must show warning "ปิดอัปโหลดอัตโนมัติ" (NEVER green "สถานะปกติ")
    await page.route('**/api/v1/analytics/lite?**', async route => {
      const res = await route.fetch();
      const body = await res.json();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...body,
          health: { ...body.health, publishingEnabled: false, attentionNow: 0, pausedDevices: 0 },
        }),
      });
    });
    await page.goto('http://127.0.0.1:5399/#analytics/overview?period=7d');
    const pulseAttentionCard = pulse.locator('.an-pulse-card').nth(1);
    await pulseAttentionCard.locator('.an-badge-warn', { hasText: 'ปิดอัปโหลดอัตโนมัติ' }).waitFor();
    assert.doesNotMatch(await pulseAttentionCard.innerText(), /สถานะปกติ/, 'auto-upload OFF must never show green normal status');
    await page.unroute('**/api/v1/analytics/lite?**');

    // Content DB unavailable: pulse card must show neutral "ยังไม่มีข้อมูล" (NEVER green "สถานะปกติ")
    await page.route('**/api/v1/analytics/lite?**', async route => {
      const res = await route.fetch();
      const body = await res.json();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...body,
          availability: { collector: true, content: false },
          kpis: { ...body.kpis, uploaded: null, produced: null, todayUploaded: null, todayReserved: null, todayCap: null, todayReady: null, productionSuccess: null, uploadSuccess: null },
          daily: [],
          channels: [],
          health: { publishingEnabled: null, readyNow: null, inProgressNow: null, attentionNow: null, activeChannels: null, pausedChannels: null, pausedDevices: null, diskFreeBytes: null, diskTotalBytes: null },
        }),
      });
    });
    await page.getByRole('button', { name: 'รีเฟรช', exact: true }).click();
    await page.getByText('ฐานข้อมูลคลังวิดีโอไม่พร้อมชั่วคราว', { exact: false }).waitFor();
    assert.match(await pulse.innerText(), /ยังไม่มีข้อมูล/);
    assert.doesNotMatch(await pulse.innerText(), /สถานะปกติ/, 'unavailable content DB must never display green normal status');
    await page.unroute('**/api/v1/analytics/lite?**');

    // Unfiltered view with draft/unbound channels only (todayCap: null, channelId: null) + collector unavailable print check
    await page.route('**/api/v1/analytics/lite?**', async route => {
      const res = await route.fetch();
      const body = await res.json();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...body,
          availability: { collector: false, content: true },
          kpis: { ...body.kpis, scannedProducts: null, scannedStores: null, todayUploaded: null, todayReserved: null, todayCap: null },
          health: { ...body.health, publishingEnabled: false },
        }),
      });
    });
    await page.getByRole('button', { name: 'รีเฟรช', exact: true }).click();
    await kpiCards.nth(3).getByText('ยังไม่มีช่องที่เปิดโควตา', { exact: true }).waitFor();
    assert.doesNotMatch(await kpiCards.nth(3).innerText(), /ไม่มีโควตาในช่องที่เลือก/, 'unfiltered view must not claim a channel is selected');
    const popup2Promise = page.waitForEvent('popup');
    await page.evaluate(() => {
      const origOpen = window.open.bind(window);
      (window as unknown as { __origOpen2?: typeof window.open }).__origOpen2 = origOpen;
      window.open = (...args) => {
        const w = origOpen(...args);
        if (w) w.print = () => {};
        return w;
      };
    });
    await page.getByRole('button', { name: 'พิมพ์ / PDF', exact: true }).click();
    const popup2 = await popup2Promise;
    await popup2.locator('h1').waitFor();
    const print2Text = await popup2.locator('body').innerText();
    assert.match(print2Text, /อัปโหลดอัตโนมัติปิดอยู่/);
    assert.match(print2Text, /ยังไม่มีช่องที่เปิดโควตา/);
    assert.doesNotMatch(print2Text, /สินค้าที่สแกนพบ[\s\S]*ภาพรวมทุกช่อง/, 'unavailable collector must print dash, not channel-filter label');
    await popup2.close();
    await page.evaluate(() => {
      const orig = (window as unknown as { __origOpen2?: typeof window.open }).__origOpen2;
      if (orig) window.open = orig;
    });
    await page.unroute('**/api/v1/analytics/lite?**');

    // Legacy hash compatibility (#analytics/uploads?period=7d)
    await page.goto('http://127.0.0.1:5399/#analytics/uploads?period=7d');
    await page.getByRole('heading', { name: /ผลงานและโควตารายช่อง/ }).waitFor();

    // Error state & recovery via retry button
    let failOnce = true;
    await page.route('**/api/v1/analytics/lite?**', async route => {
      if (failOnce) {
        failOnce = false;
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'report-source-unavailable' }) });
      } else {
        await route.continue();
      }
    });
    await page.getByRole('button', { name: 'รีเฟรช', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'โหลดข้อมูลสถิติไม่สำเร็จ' }).waitFor();
    await page.getByRole('button', { name: 'ลองอีกครั้ง', exact: true }).click();
    await page.getByRole('alert').waitFor({ state: 'detached' });
    await page.unroute('**/api/v1/analytics/lite?**');

    // Responsive verification across 5 viewports (zero horizontal overflow + clean mobile 7d chart & stacked channel cards)
    for (const vp of [
      { width: 1440, height: 900, file: 'compact-1440.png' },
      { width: 1536, height: 760, file: null },
      { width: 768, height: 1024, file: null },
      { width: 390, height: 844, file: 'mobile-390.png' },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(160);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `unexpected horizontal overflow (${overflow}px) at ${vp.width}px`);
      if (vp.width === 768) {
        // 14-day real-scale 3-digit values on 768px tablet must never produce overlapping bar value labels.
        await page.route('**/api/v1/analytics/lite?**', async route => {
          const res = await route.fetch();
          const body = await res.json();
          const daily14 = Array.from({ length: 14 }, (_, i) => ({
            date: bangkokIsoDay(i - 13),
            produced: 260 + (i % 25),
            uploaded: 245 + (i % 20),
          }));
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ...body, daily: daily14 }),
          });
        });
        await page.getByRole('button', { name: 'รีเฟรช', exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('.an-chart-slot').length === 14);
        await page.waitForTimeout(80);
        const overlappingBarTexts = await page.evaluate(() => {
          let overlaps = 0;
          for (const slot of document.querySelectorAll('.an-chart-slot')) {
            const rects = [...slot.querySelectorAll('text')].map(t => t.getBoundingClientRect());
            for (let i = 0; i < rects.length; i++) {
              for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i]!;
                const b = rects[j]!;
                if (a.right > b.left && b.right > a.left && a.bottom > b.top && b.bottom > a.top) overlaps++;
              }
            }
          }
          return overlaps;
        });
        assert.equal(overlappingBarTexts, 0, 'bar value labels must never collide on 768px tablet with 3-digit counts');
        await page.unroute('**/api/v1/analytics/lite?**');
        await page.getByRole('button', { name: 'รีเฟรช', exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('.an-chart-slot').length === 7);
      } else if (vp.width === 390) {
        assert.equal(await page.locator('.an-mobile-hint').count(), 0, 'mobile table swipe hint must be removed in card mode');
        // 7-day chart fits 1:1 on 390px mobile with Y-axis + all 7 days visible and zero horizontal scroll.
        const mobile7d = await page.evaluate(() => {
          const wrap = document.querySelector('.an-chart-scroll')!;
          const svg = document.querySelector('.an-chart-svg')!;
          const wrapRect = wrap.getBoundingClientRect();
          const svgRect = svg.getBoundingClientRect();
          const slots = [...document.querySelectorAll('.an-chart-slot')].map(el => el.getBoundingClientRect());
          const yTicks = [...document.querySelectorAll('.an-chart-yaxis text')].map(el => el.getBoundingClientRect());
          const tableWrap = document.querySelector('.an-channel-table-wrap')!;
          const badges = [...document.querySelectorAll('.an-channel-table .an-badge')].map(el => {
            const r = el.getBoundingClientRect();
            return { text: el.textContent ?? '', left: r.left, right: r.right };
          });
          return {
            chartHeight: svgRect.height,
            chartScrollOverflow: wrap.scrollWidth - wrap.clientWidth,
            slotCount: slots.length,
            allSlotsVisible: slots.every(r => r.left >= wrapRect.left - 1 && r.right <= wrapRect.right + 1),
            yTickCount: yTicks.length,
            allYTicksVisible: yTicks.every(r => r.left >= wrapRect.left - 1 && r.right <= wrapRect.right + 1),
            tableScrollOverflow: tableWrap.scrollWidth - tableWrap.clientWidth,
            badgesClipped: badges.filter(b => b.left < 0 || b.right > window.innerWidth + 1),
          };
        });
        assert.ok(mobile7d.chartHeight >= 180, `mobile 390px chart must stay readable (>=180px tall), got ${mobile7d.chartHeight}px`);
        assert.ok(mobile7d.chartScrollOverflow <= 1, `mobile 390px 7d chart must not scroll horizontally, got ${mobile7d.chartScrollOverflow}px`);
        assert.equal(mobile7d.slotCount, 7);
        assert.equal(mobile7d.allSlotsVisible, true, 'all 7 days must fit visibly inside 390px mobile chart');
        assert.equal(mobile7d.yTickCount, 3);
        assert.equal(mobile7d.allYTicksVisible, true, 'Y-axis ticks must remain visible on 390px mobile chart');
        assert.ok(mobile7d.tableScrollOverflow <= 1, `mobile 390px channel cards must not scroll horizontally, got ${mobile7d.tableScrollOverflow}px`);
        assert.deepEqual(mobile7d.badgesClipped, [], 'mobile channel card badges must never be clipped');
        assert.equal(await page.getByRole('table', { name: 'ตารางผลงานรายช่อง' }).locator('tbody tr').count(), 3, 'semantic table role and rows stay intact in mobile card layout');

        if (vp.file) {
          await page.screenshot({ path: resolve(outDir, vp.file), fullPage: true });
        }

        // 30-day range on 390px mobile must scroll horizontally with auto-right alignment and show scroll hint.
        await page.getByRole('button', { name: '30 วัน', exact: true }).click();
        await page.waitForURL(/period=30d/);
        await page.waitForFunction(() => document.querySelectorAll('.an-chart-slot').length === 30);
        await page.waitForTimeout(100);
        const mobile30d = await page.evaluate(() => {
          const wrap = document.querySelector('.an-chart-scroll')!;
          return { scrollWidth: wrap.scrollWidth, clientWidth: wrap.clientWidth, scrollLeft: wrap.scrollLeft };
        });
        assert.ok(mobile30d.scrollWidth > mobile30d.clientWidth + 10, `30d chart on 390px must scroll horizontally, got ${JSON.stringify(mobile30d)}`);
        assert.ok(mobile30d.scrollLeft > 0, `30d chart on 390px must auto-align right to latest dates, got ${JSON.stringify(mobile30d)}`);
        await page.getByText('เลื่อนแนวนอนเพื่อดูวันย้อนหลัง', { exact: false }).waitFor();

        // 90-day range with real-scale 3-digit daily counts on 390px mobile: zero body overflow and readable scroll hint.
        await page.route('**/api/v1/analytics/lite?**', async route => {
          const res = await route.fetch();
          const body = await res.json();
          const daily90 = Array.from({ length: 90 }, (_, i) => ({
            date: bangkokIsoDay(i - 89),
            produced: 240 + (i % 35),
            uploaded: 225 + (i % 30),
          }));
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ...body, daily: daily90 }),
          });
        });
        await page.getByRole('button', { name: 'รีเฟรช', exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('.an-chart-slot').length === 90);
        await page.waitForTimeout(100);
        const mobile90d = await page.evaluate(() => {
          const wrap = document.querySelector('.an-chart-scroll')!;
          return {
            scrollWidth: wrap.scrollWidth,
            clientWidth: wrap.clientWidth,
            scrollLeft: wrap.scrollLeft,
            pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        });
        assert.ok(mobile90d.pageOverflow <= 1, `90d mobile chart must not cause body overflow, got ${mobile90d.pageOverflow}`);
        assert.ok(mobile90d.scrollWidth > mobile90d.clientWidth + 100, '90d mobile chart must scroll horizontally');
        assert.ok(mobile90d.scrollLeft > 0, '90d mobile chart must auto-align right');
        await page.unroute('**/api/v1/analytics/lite?**');
      } else if (vp.file) {
        await page.screenshot({ path: resolve(outDir, vp.file), fullPage: true });
      }
    }

    assert.equal(writes, 0, 'analytics navigation and export must perform zero write requests');
    assert.deepEqual(legacyCalls, [], 'no legacy heavy analytics endpoints called');
    assert.deepEqual(pageErrors, [], 'zero uncaught browser errors');
  } finally {
    await browser.close();
    await vite.close();
    await api.close();
    f.close();
  }
});
