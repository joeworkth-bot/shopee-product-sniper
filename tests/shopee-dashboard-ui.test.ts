import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { createApiServer } from '../src/api/server.js';
import { contentFixture, fixturePng } from './content-fixtures.js';
import type { DpapiBackend } from '../src/affiliate/dpapi.js';

function memoryDpapi(): DpapiBackend {
  const map = new Map<string, Buffer>();
  return {
    async encryptToFile(path, plaintext) { map.set(path, Buffer.from(plaintext)); },
    async decryptFromFile(path) { return map.get(path) ?? null; },
    async deleteFile(path) { map.delete(path); },
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('Shopee Dashboard E2E: 6th overview card (0 API on #overview), hash preservation, all 5 tabs, external account, cookie save/delete, sync, toggles, CSV, desktop & mobile', { timeout: 90_000 }, async () => {
  const f = contentFixture();
  const origin = 'http://127.0.0.1:5488';
  const token = 'shopee-dashboard-ui-token-'.repeat(3);
  const fixedNow = new Date('2026-11-21T10:00:00+07:00');
  const buySec = Math.floor(Date.parse('2026-11-20T14:00:00+07:00') / 1000);
  const doneSec = Math.floor(Date.parse('2026-11-21T08:00:00+07:00') / 1000);

  const ch1 = f.store.channel('channel-01')!;
  f.store.putChannel({ ...ch1, name: 'ช่องหลัก V2', publishingAccountId: 'v2_main', revision: ch1.revision + 1 });
  f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run(
    'ui-pkg-1',
    'ui-job-1',
    JSON.stringify({ id: 'ui-pkg-1', jobId: 'ui-job-1', channelId: 'channel-01', localDate: '2026-11-20', product: { shopId: '1', itemId: '1', title: 'Product 1' } }),
  );
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(
    'ui-rcpt-1',
    'ui-pkg-1',
    'submitted',
    JSON.stringify({ packageId: 'ui-pkg-1', channelId: 'channel-01', shopId: '1', itemId: '1', sentAt: '2026-11-20T05:00:00.000Z' }),
  );
  f.repos.scoreVersions.create({ scoreVersionId: 'sv-ui', version: 'sniper-v2.1', rules: {} });
  f.repos.scoreProjections.replace({
    projectionId: 'proj-ui-1',
    observationId: 'r-1',
    scoreVersionId: 'sv-ui',
    score: 91.2,
    components: { complete: true },
    quality: { fresh: true },
    scoredAt: '2026-11-20T01:00:00.000Z',
  });
  f.contentDb.close();

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const cookie = new Headers(init?.headers).get('cookie') ?? '';
    const isV2 = cookie.includes('SPC_EC=ui-v2-ec');
    const isV2Unbound = cookie.includes('SPC_EC=ui-unbound-ec');
    const isExt = cookie.includes('SPC_EC=ui-ext-ec');

    if (url.pathname === '/api/v3/user/profile') {
      if (isV2) return jsonRes({ code: 0, data: { affiliate_id: 'aff-ui-v2', user_id: '11', shopee_user_name: 'v2_main', region: 'TH' } });
      if (isV2Unbound) return jsonRes({ code: 0, data: { affiliate_id: 'aff-ui-unbound', user_id: '12', shopee_user_name: 'v2_unbound_shop', region: 'TH' } });
      if (isExt) return jsonRes({ code: 0, data: { affiliate_id: 'aff-ui-ext', user_id: '22', shopee_user_name: 'ext_creator', region: 'TH' } });
      return jsonRes({ code: 30001 });
    }
    if (url.pathname === '/api/v1/affiliates/checkout/cap') {
      return jsonRes({ code: 0, data: { checkout_cap: 5_000_000 } });
    }
    if (url.pathname === '/api/v3/report/list') {
      if (isV2) {
        return jsonRes({
          code: 0,
          data: {
            total_count: 2,
            list: [
              {
                checkout_id: 'ui-chk-v2-1',
                purchase_time: buySec,
                checkout_complete_time: doneSec,
                checkout_status: 'COMPLETED',
                conversion_status: 2,
                internal_source: 'Shopeevideo-Shopee',
                attribution_type: 1,
                estimated_total_commission: 3_500_000, // ฿35.00
                affiliate_net_commission: 3_500_000,
                total_brand_commission: 1_500_000,
                estimated_validation_month: '2026-12',
                orders: [{
                  order_id: 'ui-ord-v2-1',
                  order_sn: '261120UIV201',
                  order_status: 'COMPLETED',
                  complete_time: doneSec,
                  items: [{
                    shop_id: '1', shop_name: 'ร้านรองเท้าหลัก', item_id: '1', item_name: 'รองเท้าแฟชั่นตัวท็อป',
                    model_id: 'm1', qty: 1, item_price: 50_000_000, actual_amount: 50_000_000,
                    item_commission: 2_000_000, capped_brand_commission: 1_500_000, attribution_type: 1,
                  }],
                }],
              },
              {
                checkout_id: 'ui-chk-v2-2',
                purchase_time: buySec,
                checkout_status: 'PENDING',
                conversion_status: 1,
                internal_source: 'Facebook',
                attribution_type: 2,
                estimated_total_commission: 1_500_000, // ฿15.00
                affiliate_net_commission: 1_500_000,
                total_brand_commission: 0,
                orders: [{
                  order_id: 'ui-ord-v2-2',
                  order_sn: '261120UIV202',
                  order_status: 'PENDING',
                  items: [{
                    shop_id: '888', shop_name: 'ร้านภายนอก Halo', item_id: '777', item_name: 'กระเป๋า Halo',
                    model_id: '0', qty: 1, item_price: 40_000_000, actual_amount: 40_000_000,
                    item_commission: 1_500_000, capped_brand_commission: 0, attribution_type: 2,
                  }],
                }],
              },
            ],
          },
        });
      }
      if (isExt) {
        return jsonRes({
          code: 0,
          data: {
            total_count: 1,
            list: [{
              checkout_id: 'ui-chk-ext-1',
              purchase_time: buySec,
              checkout_complete_time: doneSec,
              checkout_status: 'COMPLETED',
              conversion_status: 2,
              internal_source: 'Shopeevideo-Shopee',
              attribution_type: 1,
              estimated_total_commission: 6_500_000, // ฿65.00
              affiliate_net_commission: 6_500_000,
              total_brand_commission: 1_000_000,
              estimated_validation_month: '2026-12',
              orders: [{
                order_id: 'ui-ord-ext-1',
                order_sn: '261120UIEXT1',
                order_status: 'COMPLETED',
                complete_time: doneSec,
                items: [{
                  shop_id: '1', shop_name: 'ร้านรองเท้าหลัก', item_id: '99', item_name: 'ถุงเท้า Spillover',
                  model_id: '0', qty: 2, item_price: 20_000_000, actual_amount: 40_000_000,
                  item_commission: 5_500_000, capped_brand_commission: 1_000_000, attribution_type: 1,
                }],
              }],
            }],
          },
        });
      }
      return jsonRes({ code: 0, data: { total_count: 0, list: [] } });
    }
    if (url.pathname === '/api/v1/click_report/list') {
      const start = Number(url.searchParams.get('click_time_s'));
      if (start === Math.floor(Date.parse('2026-11-20T00:00:00+07:00') / 1000)) {
        return jsonRes({
          code: 0,
          data: {
            total_count: 5,
            list: Array.from({ length: 5 }, (_, i) => ({ internal_source: 'Shopeevideo-Shopee', click_time: start + i * 10 })),
          },
        });
      }
      return jsonRes({ code: 0, data: { total_count: 0, list: [] } });
    }
    if (url.pathname === '/api/v3/report/validation_detail/v2') {
      if (!isV2 && !isExt) return jsonRes({ code: 0, data: { total_count: 0, list: [] } });
      return jsonRes({
        code: 0,
        data: {
          total_count: 1,
          list: [{
            checkout_id: isV2 ? 'ui-chk-v2-1' : 'ui-chk-ext-1',
            purchase_time: buySec,
            checkout_complete_time: doneSec,
            checkout_status: 'COMPLETED',
            conversion_status: 2,
            internal_source: 'Shopeevideo-Shopee',
            estimated_validation_month: '2026-12',
            estimated_total_commission: isV2 ? 3_500_000 : 6_500_000,
            affiliate_net_commission: isV2 ? 3_500_000 : 6_500_000,
            total_brand_commission: isV2 ? 1_500_000 : 1_000_000,
            orders: [{ order_sn: isV2 ? '261120UIV201' : '261120UIEXT1' }],
          }],
        },
      });
    }
    throw new Error(`Unexpected mock fetch: ${url}`);
  };

  const api = createApiServer({
    db: f.db,
    repos: f.repos,
    token,
    allowedOrigins: [origin],
    contentRoot: f.root,
    commands: { scan: () => '', pause: () => '', resume: () => '' },
    affiliate: {
      fetchImpl: mockFetch,
      accountJitterMs: () => 0,
      pageDelayMs: () => 0,
      now: () => fixedNow,
      dpapiBackend: memoryDpapi(),
      disableScheduler: true,
    },
  });

  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

  try {
    const address = await api.listen({ host: '127.0.0.1', port: 0 });
    vite = await createServer({
      configFile: resolve('ui/vite.config.ts'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 5488, strictPort: true },
    });
    await vite.listen();
    browser = await chromium.launch({ headless: true });

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    let overviewApiCalls = 0;

    page.on('pageerror', e => pageErrors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('request', r => {
      if (r.url().includes('/api/v1/') && new URL(page.url()).hash === '#overview') overviewApiCalls++;
    });
    await page.route('https://**/*', r => r.fulfill({ body: fixturePng, contentType: 'image/png' }));

    // 1. Overview: 6 module cards, 0 API requests, click 6th card to enter Shopee Dashboard
    await page.goto(`${origin}/#overview`);
    await page.getByLabel('API URL').fill(address);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
    await page.locator('.system-command-hero').waitFor();
    assert.equal(overviewApiCalls, 0, '#overview must make 0 API requests');
    assert.equal(await page.locator('.overview-module-card').count(), 6);
    assert.equal(await page.locator('.workspace-sidebar nav button').count(), 11);

    await page.getByRole('button', { name: 'เปิด Shopee Dashboard →', exact: true }).click();
    await page.getByRole('heading', { name: 'Shopee Dashboard', exact: true }).waitFor();
    assert.match(page.url(), /#shopee-dashboard\/overview/);

    // 2. Hash query preservation: #shopee-dashboard?period=30d stays on shopee-dashboard with 30d active
    await page.goto(`${origin}/#shopee-dashboard?period=30d`);
    await page.waitForURL(/#shopee-dashboard\/overview\?period=30d/);
    assert.equal(await page.getByRole('button', { name: '30 วัน', exact: true }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: '7 วัน', exact: true }).click();

    // 3. Tab 5: Connections — add external account & save cookies for V2 + external
    await page.getByRole('tab', { name: 'เชื่อมต่อ Cookie รายช่อง', exact: true }).click();
    await page.getByRole('button', { name: '+ เพิ่มบัญชีนอกระบบ', exact: true }).click();
    await page.getByLabel('ชื่อเรียกบัญชีนอกระบบ', { exact: true }).fill('บัญชีเพจภายนอก');
    await page.getByRole('button', { name: 'สร้างบัญชีนอกระบบ', exact: true }).click();
    await page.getByText('บัญชีเพจภายนอก', { exact: true }).waitFor();

    // Save V2 cookie
    const v2Row = page.locator('tbody tr').filter({ hasText: 'ช่องหลัก V2' });
    await v2Row.getByRole('button', { name: 'ใส่ Cookie', exact: true }).click();
    const cookieBox = page.getByLabel('ข้อมูล Cookie Shopee', { exact: true });
    await cookieBox.fill('SPC_EC=ui-v2-ec; SPC_ST=ui-v2-st; _ga=dropme');
    await page.getByRole('button', { name: 'ตรวจสอบและบันทึกแบบเข้ารหัส', exact: true }).click();
    await v2Row.getByText('@v2_main', { exact: false }).waitFor();

    // Save V2 cookie on unbound channel-02 -> 409 USERNAME_CONFIRMATION_REQUIRED -> confirm -> connected!
    const unboundRow = page.locator('tbody tr').filter({ hasText: 'channel-02' });
    await unboundRow.getByRole('button', { name: 'ใส่ Cookie', exact: true }).click();
    await cookieBox.fill('SPC_EC=ui-unbound-ec; SPC_ST=ui-unbound-st');
    await page.getByRole('button', { name: 'ตรวจสอบและบันทึกแบบเข้ารหัส', exact: true }).click();
    const confirmBtn = page.getByRole('button', { name: /ยืนยันผูกบัญชี @v2_unbound_shop/ });
    await confirmBtn.waitFor();
    await confirmBtn.click();
    await unboundRow.getByText('@v2_unbound_shop', { exact: false }).waitFor();

    // Save External cookie
    const extRow = page.locator('tbody tr').filter({ hasText: 'บัญชีเพจภายนอก' });
    await extRow.getByRole('button', { name: 'ใส่ Cookie', exact: true }).click();
    await cookieBox.fill('SPC_EC=ui-ext-ec; SPC_ST=ui-ext-st');
    await page.getByRole('button', { name: 'ตรวจสอบและบันทึกแบบเข้ารหัส', exact: true }).click();
    await extRow.getByText('@ext_creator', { exact: false }).waitFor();

    // 4. Tab 1: Overview — trigger Sync All, verify live progress & exact totals
    await page.getByRole('tab', { name: 'ภาพรวมรายช่อง', exact: true }).click();
    await page.getByRole('button', { name: 'ซิงก์ข้อมูลทั้งหมด', exact: true }).click();
    await page.getByText('ซิงก์ข้อมูลเสร็จสมบูรณ์แล้ว', { exact: true }).waitFor({ timeout: 15_000 });

    // Default: Shopee Video + All accounts = ฿35 + ฿65 = ฿100.00; in-system baht/clip = ฿35.00 / 1 = ฿35.00
    await page.locator('.sd-kpi-value').filter({ hasText: '฿100.00' }).waitFor();
    await page.locator('.sd-kpi-card').filter({ hasText: '฿ / คลิปที่ส่ง (เฉพาะบัญชีในระบบ)' }).locator('.sd-kpi-value').filter({ hasText: '฿35.00' }).waitFor();
    await page.locator('.sd-badge-v2').filter({ hasText: 'บัญชีในระบบ' }).first().waitFor();
    await page.locator('.sd-badge-ext').filter({ hasText: 'บัญชีนอกระบบ' }).first().waitFor();
    const compareTable = page.getByLabel('ตารางเปรียบเทียบรายช่องและบัญชี');
    await compareTable.locator('th', { hasText: 'ค่าคอม (Shopee Video)' }).waitFor();
    assert.equal(await compareTable.locator('th', { hasText: 'ค่าคอม (รวม)' }).count(), 0);
    assert.equal(await compareTable.locator('th', { hasText: '฿ / คลิป' }).count(), 0);

    // Toggle daily table & Affiliate รวม & in-system/external group filters
    await page.getByRole('button', { name: 'ดูตารางรายวัน', exact: true }).click();
    await page.getByLabel('ตารางค่าคอมมิชชั่นรายวัน', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Affiliate รวม', exact: true }).click();
    await page.locator('.sd-kpi-value').filter({ hasText: '฿115.00' }).waitFor();
    await compareTable.locator('th', { hasText: 'ค่าคอม (Shopee Affiliate)' }).waitFor();
    assert.equal(await compareTable.locator('th', { hasText: 'ค่าคอม (Shopee Video)' }).count(), 0);
    await page.getByRole('button', { name: 'บัญชีนอกระบบ', exact: true }).click();
    await page.locator('.sd-kpi-value').filter({ hasText: '฿65.00' }).waitFor();
    await page.getByRole('button', { name: 'ทั้งหมด', exact: true }).click();
    await page.getByRole('button', { name: 'เฉพาะ Shopee Video', exact: true }).click();

    // Selecting a single account in dropdown must NEVER drop the other accounts from the selector!
    const acctSelect = page.getByLabel('เลือกบัญชีเฉพาะ', { exact: true });
    const countBeforeSelect = await acctSelect.locator('option').count();
    assert.ok(countBeforeSelect >= 4, `Expected all accounts in dropdown, got ${countBeforeSelect}`);
    await acctSelect.selectOption('v2:channel-01');
    await page.locator('.sd-kpi-value').filter({ hasText: '฿35.00' }).first().waitFor();
    assert.equal(await acctSelect.locator('option').count(), countBeforeSelect, 'Filtering by 1 account must preserve all dropdown options');
    await acctSelect.selectOption('');
    await page.locator('.sd-kpi-value').filter({ hasText: '฿100.00' }).waitFor();

    // 5. Tab 2: Orders — inspect detail drawer + verify CSV export endpoint returns 200
    await page.getByRole('tab', { name: 'คำสั่งซื้อ', exact: true }).click();
    await page.getByText('รองเท้าแฟชั่นตัวท็อป', { exact: false }).waitFor();
    await page.getByText('ตรงช่อง + สินค้า (คลังในระบบ)', { exact: true }).waitFor();
    await page.locator('tbody tr').filter({ hasText: '261120UIV201' }).getByRole('button', { name: 'รายละเอียด', exact: true }).click();
    const drawer = page.getByRole('dialog');
    await drawer.getByText('Order 261120UIV201', { exact: true }).waitFor();
    await drawer.getByRole('button', { name: 'ปิดแผงจัดการ', exact: true }).click();

    const csvRespPromise = page.waitForResponse(r => r.url().includes('/api/v1/shopee-dashboard/orders/export.csv') && r.status() === 200);
    await page.getByRole('button', { name: 'ส่งออก CSV ตามตัวกรองนี้', exact: true }).click();
    await csvRespPromise;

    // Hidden Tab 2 filters must NOT leak into Tab 1 top-bar CSV export
    await page.getByLabel('สถานะคำสั่งซื้อ', { exact: true }).selectOption('cancelled');
    await page.getByLabel('ค้นหา (Order SN / ชื่อสินค้า / ร้านค้า)', { exact: true }).fill('hidden-tab2-query');
    await page.getByRole('tab', { name: 'ภาพรวมรายช่อง', exact: true }).click();
    const tab1CsvReqPromise = page.waitForRequest(r => r.url().includes('/api/v1/shopee-dashboard/orders/export.csv'));
    await page.getByRole('button', { name: 'ส่งออก CSV', exact: true }).click();
    const tab1CsvReq = await tab1CsvReqPromise;
    assert.equal(new URL(tab1CsvReq.url()).searchParams.get('status'), null, 'Tab 1 CSV export must not leak hidden Tab 2 status filter');
    assert.equal(new URL(tab1CsvReq.url()).searchParams.get('search'), null, 'Tab 1 CSV export must not leak hidden Tab 2 search filter');
    // Reset Tab 2 filters for clean subsequent tabs
    await page.getByRole('tab', { name: 'คำสั่งซื้อ', exact: true }).click();
    await page.getByLabel('สถานะคำสั่งซื้อ', { exact: true }).selectOption('all');
    await page.getByLabel('ค้นหา (Order SN / ชื่อสินค้า / ร้านค้า)', { exact: true }).fill('');

    // 6. Tab 3: Products & Stores ROI
    await page.getByRole('tab', { name: 'สินค้าและร้านทำเงิน', exact: true }).click();
    await page.getByText('ตรงคลิปที่โพสต์', { exact: true }).waitFor();
    await page.getByText('sniper-v2.1', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'อันดับร้านค้า', exact: true }).click();
    await page.getByText('ติดตามในระบบ', { exact: true }).waitFor();

    // 7. Tab 4: Validation cycles
    await page.getByRole('tab', { name: 'รอบตรวจสอบยอด', exact: true }).click();
    await page.getByRole('button', { name: '2026-12', exact: true }).waitFor();
    await page.getByText('validation_detail/v2', { exact: false }).waitFor();

    // 8. Delete external cookie -> history preserved
    await page.getByRole('tab', { name: 'เชื่อมต่อ Cookie รายช่อง', exact: true }).click();
    const extRow2 = page.locator('tbody tr').filter({ hasText: 'บัญชีเพจภายนอก' });
    await extRow2.getByRole('button', { name: 'ลบ Cookie', exact: true }).click();
    await page.getByRole('button', { name: 'ยืนยันลบ Cookie (เก็บประวัติเดิมไว้)', exact: true }).click();
    await extRow2.getByText('ยังไม่ใส่ Cookie', { exact: true }).waitFor();

    await page.getByRole('tab', { name: 'ภาพรวมรายช่อง', exact: true }).click();
    await page.locator('.sd-kpi-value').filter({ hasText: '฿100.00' }).waitFor();

    // 9. Zero horizontal overflow on desktop 1440x900, 1536x720 (scrollable sidebar), and mobile 390x844
    await page.setViewportSize({ width: 1536, height: 720 });
    const sidebarOverflowY = await page.locator('.workspace-sidebar').evaluate(el => getComputedStyle(el).overflowY);
    assert.equal(sidebarOverflowY, 'auto', 'Short desktop viewport 1536x720 must allow scrolling the 11-item sidebar');
    for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      for (const tabLabel of ['ภาพรวมรายช่อง', 'คำสั่งซื้อ', 'สินค้าและร้านทำเงิน', 'รอบตรวจสอบยอด', 'เชื่อมต่อ Cookie รายช่อง']) {
        await page.getByRole('tab', { name: tabLabel, exact: true }).click();
        await page.waitForTimeout(150);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(overflow <= 1, `Horizontal overflow at ${vp.width}x${vp.height} on ${tabLabel}: ${overflow}px`);
      }
    }

    assert.deepEqual(pageErrors, [], 'Zero uncaught page errors');
    const unexpectedConsoleErrors = consoleErrors.filter(msg => !msg.includes('status of 409 (Conflict)'));
    assert.deepEqual(unexpectedConsoleErrors, [], 'Zero unexpected console errors');
    assert.equal(consoleErrors.length, 1, 'Only the intentional 409 USERNAME_CONFIRMATION_REQUIRED network log is expected');
  } finally {
    await browser?.close();
    await vite?.close();
    await api.close();
    f.close();
  }
});
