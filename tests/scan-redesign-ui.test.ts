import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';
import { createServer } from 'vite';
import { AffiliateStore, openAffiliateDatabase } from '../src/affiliate/database.js';
import type { DpapiBackend } from '../src/affiliate/dpapi.js';
import { createApiServer } from '../src/api/server.js';
import { ingestHybridBatch } from '../src/collector/hybrid-engine.js';
import { HYBRID_ADAPTER_VERSION, canonicalImageUrl, canonicalProductUrl } from '../src/collector/storefront-lane.js';
import { ContentStore, openContentDatabase } from '../src/content/database.js';
import { ContentService } from '../src/content/service.js';
import { ScoutAlertDispatcher } from '../src/core/notifications.js';
import { createSelectionService } from '../src/core/selection-service.js';
import { ScoutStore } from '../src/scout/database.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';
import { fixturePng } from './content-fixtures.js';

const mockVaultMap = new Map<string, Buffer>();
const mockDpapi: DpapiBackend = {
  encryptToFile: async (path: string, plaintext: Buffer) => { mockVaultMap.set(path, Buffer.from(plaintext)); },
  decryptFromFile: async (path: string) => mockVaultMap.get(path) ?? null,
  deleteFile: async (path: string) => { mockVaultMap.delete(path); },
};

function makeObs(overrides: Partial<ObservationRecord>): ObservationRecord {
  const shopId = overrides.shopId ?? '239503851';
  const itemId = overrides.itemId ?? '1001';
  const observedAt = overrides.observedAt ?? new Date().toISOString();
  return {
    observationId: overrides.observationId ?? `obs-${shopId}-${itemId}`,
    roundId: overrides.roundId ?? 'normal-today',
    storeKey: overrides.storeKey ?? 'havaianas',
    shopId,
    itemId,
    title: overrides.title ?? 'HAVAIANAS Top Mix รองเท้าแตะ',
    imageUrl: overrides.imageUrl ?? canonicalImageUrl(`img-${itemId}`),
    productUrl: overrides.productUrl ?? canonicalProductUrl(shopId, itemId),
    observedAt,
    postedAt: overrides.postedAt ?? new Date(Date.now() - 4 * 3_600_000).toISOString(),
    price: overrides.price ?? 590,
    rating: overrides.rating ?? 4.9,
    salesValue: overrides.salesValue ?? 180,
    salesRaw: overrides.salesRaw ?? 180,
    salesPrecision: 'exact',
    salesMetric: 'lifetime',
    salesSource: 'response',
    extraComm: true,
    identityEvidence: 'configured-shop',
    adapterVersion: HYBRID_ADAPTER_VERSION,
    pageIndex: 0,
    cardText: overrides.title ?? 'HAVAIANAS Top Mix',
    badge: 'affiliate_offer:off-1',
    evidenceSource: 'response',
    rawCtime: Math.floor((Date.now() - 4 * 3_600_000) / 1000),
    historicalSold: overrides.salesValue ?? 180,
    periodSold: overrides.periodSold ?? 45,
    dateStatus: 'valid',
    dateSource: 'response',
    dateCandidates: [],
    dateIncomplete: false,
    discoverySource: overrides.discoverySource ?? 'tracked_store',
    videoCommissionRateBps: overrides.videoCommissionRateBps ?? 900,
    sellerCommissionRateBps: overrides.sellerCommissionRateBps ?? 900,
    defaultCommissionRateBps: 0,
    sellerCommissionCapThb: null,
    platformCommissionCapThb: 225,
    stock: overrides.stock ?? 35,
    ratingCount: overrides.ratingCount ?? 64,
    shopeeCatId: overrides.shopeeCatId ?? '100533',
    categoryPath: null,
    shopType: overrides.shopType ?? 'mall',
    offerId: 'off-1',
    scoutAccountId: 'scout-02',
    ...overrides,
  };
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  );
}

test('Phase 4 Scan UX/UI redesign works end-to-end across 1920x900, 1536x760 and 390x844 with zero overflow and zero overview API calls', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sniper-scan-p05-'));
  const db = openDatabase(':memory:');
  const repos = createRepositories(db);
  const selection = createSelectionService(db, repos, undefined, root);
  const contentDb = openContentDatabase(root);
  const store = new ContentStore(contentDb);
  const service = new ContentService(root, store, repos, selection);
  const f = {
    root, db, repos, selection, contentDb, store, service,
    close() { contentDb.close(); db.close(); rmSync(root, { recursive: true, force: true }); },
  };
  const token = 'scan-redesign-phase4-token-'.repeat(3);
  const origin = 'http://127.0.0.1:5341';
  const now = new Date();
  const nowIso = now.toISOString();
  const yesterdayIso = new Date(now.getTime() - 26 * 3_600_000).toISOString();

  // Seed a real tracked footwear store with completed baseline + a non-baseline round producing +1 new SKU (Mini Bag -> FASHION_APPAREL_BAGS)
  f.repos.stores.create({
    key: 'havaianas',
    name: 'Havaianas Official',
    url: 'https://shopee.co.th/shop/239503851',
    shopId: '239503851',
    limit: 60,
    traits: [],
  });
  f.repos.stores.updateScanConfig('havaianas', { defaultPromptCategory: 'FASHION_FOOTWEAR', baselinePages: 2, dailyPages: 1, watchIntraday: false });

  // Baseline round yesterday
  f.repos.rounds.create({
    roundId: 'normal-baseline',
    slot: 'baseline',
    purpose: 'normal',
    status: 'complete',
    startedAt: yesterdayIso,
    finishedAt: yesterdayIso,
    configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null,
  });
  ingestHybridBatch(f.db, f.repos, {
    roundId: 'normal-baseline',
    markBaselineComplete: true,
    at: yesterdayIso,
    observations: [
      makeObs({
        observationId: 'obs-base-1001',
        roundId: 'normal-baseline',
        shopId: '239503851',
        itemId: '1001',
        title: 'HAVAIANAS Top Mix รองเท้าแตะ',
        observedAt: yesterdayIso,
        price: 590,
        salesValue: 150,
        periodSold: 40,
        videoCommissionRateBps: 700,
        sellerCommissionRateBps: 700,
      }),
    ],
  });

  // Today's normal round (post-baseline -> item 1002 Mini Bag is +1 new today!)
  f.repos.rounds.create({
    roundId: 'normal-today',
    slot: 'today-00',
    purpose: 'normal',
    status: 'complete',
    startedAt: nowIso,
    finishedAt: nowIso,
    configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null,
  });
  ingestHybridBatch(f.db, f.repos, {
    roundId: 'normal-today',
    at: nowIso,
    observations: [
      makeObs({
        observationId: 'obs-today-1001',
        roundId: 'normal-today',
        shopId: '239503851',
        itemId: '1001',
        title: 'HAVAIANAS Top Mix รองเท้าแตะ',
        observedAt: nowIso,
        price: 590,
        salesValue: 185,
        periodSold: 55,
        videoCommissionRateBps: 800,
        sellerCommissionRateBps: 800,
      }),
      makeObs({
        observationId: 'obs-today-1002',
        roundId: 'normal-today',
        shopId: '239503851',
        itemId: '1002',
        title: 'HAVAIANAS Mini Bag กระเป๋ามินิคล้องมือ',
        observedAt: nowIso,
        price: 790,
        salesValue: 62,
        periodSold: 28,
        videoCommissionRateBps: 1200,
        sellerCommissionRateBps: 1200,
      }),
    ],
  });

  // Marketplace ExtraComm discovered shop + product
  const mktShop = f.repos.stores.upsertMarketplaceDiscovered({
    shopId: '99887766',
    name: 'Glow Beauty Official',
    defaultPromptCategory: 'BEAUTY_CARE',
  });
  ingestHybridBatch(f.db, f.repos, {
    roundId: 'normal-today',
    at: nowIso,
    observations: [
      makeObs({
        observationId: 'obs-mkt-9001',
        roundId: 'normal-today',
        storeKey: mktShop.key,
        shopId: '99887766',
        itemId: '9001',
        title: 'Glow Serum วิตามินซี เซรั่มหน้าใส',
        observedAt: nowIso,
        price: 300,
        salesValue: 80,
        periodSold: 20,
        videoCommissionRateBps: 1100,
        sellerCommissionRateBps: 1100,
        shopeeCatId: '100630',
        discoverySource: 'affiliate_marketplace',
      }),
    ],
  });

  // Real Affiliate Video ROI for item 1002 in affiliate.sqlite
  const affDb = openAffiliateDatabase(f.root);
  const affStore = new AffiliateStore(affDb);
  const localDay = new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
  affStore.upsertV2ChannelAccount({
    affiliateAccountId: 'v2:channel-01',
    channelId: 'channel-01',
    displayLabel: 'Channel 01',
    archived: false,
    nowIso,
  });
  affStore.commitAccountSync({
    runId: 'run-roi-1',
    operationId: 'op-roi-1',
    affiliateAccountId: 'v2:channel-01',
    triggerKind: 'manual',
    rangeFrom: localDay,
    rangeTo: localDay,
    startedAt: nowIso,
    finishedAt: nowIso,
    checkoutCapMicro: 22_500_000,
    dailyClicks: [],
    validations: [],
    checkouts: [
      {
        checkoutId: 'ck-vid-1',
        purchaseTime: Math.floor(now.getTime() / 1000) - 3600,
        purchaseLocalDate: localDay,
        checkoutCompleteTime: Math.floor(now.getTime() / 1000) - 1800,
        completeLocalDate: localDay,
        clickTime: Math.floor(now.getTime() / 1000) - 4000,
        clickId: 'cl-vid-1',
        checkoutStatus: 'COMPLETED',
        conversionStatus: 2,
        internalSource: 'Shopeevideo-Shopee',
        trafficScope: 'shopee_video',
        referrerJson: null,
        userStatus: null,
        device: 'app',
        attributionType: 1,
        grossCommissionMicro: 18_900_000,
        cappedCommissionMicro: 18_900_000,
        totalBrandCommissionMicro: 18_900_000,
        estimatedTotalCommissionMicro: 18_900_000,
        affiliateNetCommissionMicro: 18_900_000,
        eligibleSellerCommissionMicro: 18_900_000,
        checkoutCapMicro: 22_500_000,
        isShopeeCapped: false,
        estimatedValidationMonth: localDay.slice(0, 7),
        validationInfoJson: null,
        sourceKind: 'cookie_sync',
        orders: [{
          orderId: 'ord-vid-1',
          checkoutId: 'ck-vid-1',
          orderSn: 'SN-VID-1',
          orderStatus: 'COMPLETED',
          displayOrderStatus: 2,
          shopeeOrderStatus: 3,
          shopType: 1,
          cancelReason: null,
          completeTime: Math.floor(now.getTime() / 1000) - 1800,
          completeLocalDate: localDay,
          fraudCompleteTime: null,
          affiliateTransactionId: null,
          isAmsCapped: false,
          isFixedFee: false,
          items: [{
            orderId: 'ord-vid-1',
            checkoutId: 'ck-vid-1',
            shopId: '239503851',
            shopName: 'Havaianas Official',
            itemId: '1002',
            itemName: 'HAVAIANAS Mini Bag กระเป๋ามินิคล้องมือ',
            modelId: 'm1',
            imgCode: null,
            qty: 2,
            itemPriceMicro: 79_000_000,
            actualAmountMicro: 158_000_000,
            refundedAmountMicro: 0,
            itemCommissionMicro: 18_900_000,
            cappedBrandCommissionMicro: 18_900_000,
            brandCommissionRate: 12000,
            platformCommissionRate: 0,
            attributionType: 1,
            globalCategoryLv1: 'Bags',
            globalCategoryLv2: null,
            globalCategoryLv3: null,
            isFraud: false,
            fraudStatus: 0,
          }],
        }],
      },
    ],
  });
  affDb.close();

  // Seed Scout Pool (scout-01 CAPTCHA_REQUIRED + urgent alert, scout-02 READY)
  const scoutStore = new ScoutStore(f.db);
  scoutStore.create({ scoutId: 'scout-01', label: 'Scout Alpha', authMode: 'browser_profile', priorityOrder: 0, initialStatus: 'READY' });
  scoutStore.quarantine('scout-01', 'CAPTCHA_REQUIRED', { storeKey: 'havaianas', reason: 'shopee-captcha-banner', at: nowIso });
  scoutStore.create({ scoutId: 'scout-02', label: 'Scout Beta', authMode: 'dpapi_cookie', priorityOrder: 1, initialStatus: 'READY' });
  const alertDispatcher = new ScoutAlertDispatcher(f.db, f.repos, { sendWindows: async () => {}, sendTelegram: async () => {} });
  alertDispatcher.recordAlert({
    kind: 'scout_captcha',
    severity: 'urgent',
    scoutId: 'scout-01',
    title: 'Scout Alpha ติด CAPTCHA — สลับไป Scout Beta แล้ว',
    message: 'ระบบสลับไปใช้ Scout Beta อัตโนมัติ (0 Retry) กรุณาเปิดโปรไฟล์แยกของ Scout Alpha เพื่อแก้ CAPTCHA',
  });

  f.repos.settings.set({ key: 'api:daily-target', value: { count: 1 } });
  f.selection.refresh(nowIso);

  let policyPatchCalls = 0;
  let windowsTestSent = 0;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('affiliate.shopee.co.th')) {
      return new Response(JSON.stringify({
        code: 0,
        data: {
          affiliate_id: 'aff-scout-999',
          user_id: '999002',
          shopee_user_name: 'scout_clean_backup',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let rejectMonetizationNext = true;
  const cookieFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('affiliate.shopee.co.th')) {
      const cookieHeader = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '');
      if (cookieHeader.includes('MONETIZE_COOKIE') || rejectMonetizationNext) {
        rejectMonetizationNext = false;
        return new Response(JSON.stringify({
          code: 0,
          data: {
            affiliate_id: 'aff-monetize-01',
            user_id: '777001',
            shopee_user_name: 'monetization_owner',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return mockFetch(input, init);
    }
    return mockFetch(input, init);
  };

  const api = createApiServer({
    db: f.db,
    repos: f.repos,
    token,
    allowedOrigins: [origin],
    contentRoot: f.root,
    workspace: { store: f.store, service: f.service },
    scout: {
      dpapiBackend: mockDpapi,
      fetchImpl: cookieFetch,
      monetizationIdentities: () => ({
        usernames: new Set(['monetization_owner']),
        userIds: new Set(['777001']),
        affiliateIds: new Set(['aff-monetize-01']),
      }),
      sendWindows: async () => { windowsTestSent++; },
      sendTelegram: async () => {},
      launchChrome: async () => 4242,
      chromePath: process.execPath,
    },
    commands: { scan: () => '', pause: () => '', resume: () => '' },
  });
  api.addHook('preHandler', async req => {
    if (req.method === 'PATCH' && req.url.startsWith('/api/v1/score-policy')) policyPatchCalls++;
  });

  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

  try {
    const address = await api.listen({ host: '127.0.0.1', port: 0 });
    vite = await createServer({
      configFile: resolve('ui/vite.config.ts'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 5341, strictPort: true },
    });
    await vite.listen();
    browser = await chromium.launch({ headless: true });

    const page = await browser.newPage({ viewport: { width: 1920, height: 900 } });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let overviewForbiddenApiCalls = 0;
    let onOverview = true;

    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('request', req => {
      if (!onOverview) return;
      const pathname = new URL(req.url()).pathname;
      if (pathname.startsWith('/api/v1/workspace/overview') || pathname.startsWith('/api/v1/discovery') || pathname.startsWith('/api/v1/scouts')) {
        overviewForbiddenApiCalls++;
      }
    });
    await page.route('https://**/*', route => route.fulfill({ body: fixturePng, contentType: 'image/png' }));

    // 1) Overview zero-API invariant
    await page.goto(`${origin}/#overview`);
    await page.getByLabel('API URL').fill(address);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
    await page.locator('.workspace-sync').filter({ hasText: 'เชื่อมต่อระบบบนคอมพิวเตอร์แล้ว' }).waitFor();
    await page.waitForTimeout(250);
    assert.equal(overviewForbiddenApiCalls, 0, '#overview must make 0 overview/discovery/scout API calls');

    // 2) Navigate to #scan at 1920x900
    onOverview = false;
    await page.goto(`${origin}/#scan`);
    await page.locator('.discovery-table tbody tr').first().waitFor();
    await assertNoHorizontalOverflow(page, '1920x900 #scan products');

    // Verify exact 5 headers & zero <a> inside tbody
    assert.deepEqual(
      await page.locator('.discovery-table thead th').allTextContents(),
      ['สินค้า / ร้าน', 'ราคา / ยอดขาย', 'คะแนนคัดเลือก', 'สถานะ', 'การจัดการ'],
    );
    assert.equal(await page.locator('.discovery-table tbody a').count(), 0);
    assert.equal(await page.getByRole('group', { name: 'ตัวกรองด่วน', exact: true }).count(), 0);

    // Verify Live Scout Health Strip + clickable +1 สินค้าใหม่ pill + Urgent Failover Banner
    const healthStrip = page.getByRole('region', { name: 'สถานะบัญชีสแกนและสินค้าใหม่วันนี้' });
    await healthStrip.waitFor();
    assert.match(await healthStrip.innerText(), /Scout Alpha/);
    assert.match(await healthStrip.innerText(), /Scout Beta/);
    const newPill = healthStrip.getByRole('button', { name: /\+1 สินค้าใหม่จาก 1 ร้าน/ });
    await newPill.waitFor();

    const failoverBanner = page.getByRole('region', { name: 'แจ้งเตือนบัญชีสแกนเร่งด่วน' });
    await failoverBanner.waitFor();
    assert.match(await failoverBanner.innerText(), /Scout Alpha ติด CAPTCHA/);
    await failoverBanner.getByRole('button', { name: 'รับทราบ', exact: true }).click();
    await failoverBanner.waitFor({ state: 'detached' });

    // Click +1 สินค้าใหม่ pill -> drills down to Mini Bag only
    await newPill.click();
    await page.getByText('พบ 1 รายการจากทั้งชุด', { exact: false }).waitFor();
    assert.match(await page.locator('.discovery-table tbody').innerText(), /HAVAIANAS Mini Bag/);
    assert.match(await page.locator('.discovery-table tbody').innerText(), /ออเดอร์จริง 1/);
    assert.match(await page.locator('.discovery-table tbody').innerText(), /ExtraComm 12\.0%/);
    await page.getByRole('button', { name: 'ล้างตัวกรอง', exact: true }).click();
    await page.locator('.discovery-table tbody tr').nth(1).waitFor();

    // 3) 7-Category Chip Bar + Advanced Commercial Filters + Sniper v2 Sorts
    const catBar = page.getByRole('group', { name: 'กรองตามหมวดสินค้า', exact: true });
    assert.equal(await catBar.locator('button').count(), 8); // ทุกหมวด + 7 categories
    await catBar.getByRole('button', { name: 'เสื้อผ้า/กระเป๋า', exact: true }).click();
    await page.getByText('พบ 1 รายการจากทั้งชุด', { exact: false }).waitFor();
    assert.match(await page.locator('.discovery-table tbody').innerText(), /HAVAIANAS Mini Bag/);
    await catBar.getByRole('button', { name: 'ทุกหมวด', exact: true }).click();

    await page.locator('.discovery-advanced-filters > summary').click();
    await page.getByLabel('คอมขั้นต่ำ (%)', { exact: true }).fill('10');
    await page.getByLabel('เรียงเพื่อดู', { exact: true }).selectOption('est_comm_thb');
    await page.getByText('พบ 2 รายการจากทั้งชุด', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'ล้างตัวกรอง', exact: true }).click();

    // 4) Product Insight v2 Drawer: Commission card + inline Category override + 5 pillars + Affiliate ROI
    await page.getByLabel('ค้นหาทั้งชุด').fill('Mini Bag');
    await page.getByText('พบ 1 รายการจากทั้งชุด', { exact: false }).waitFor();
    await page.locator('.discovery-table').getByRole('button', { name: 'จัดการ', exact: true }).click();
    const insightDrawer = page.getByRole('dialog');
    await insightDrawer.getByText('ประมาณการค่าคอม Video').waitFor();
    assert.match(await insightDrawer.innerText(), /฿94\.80 \/ ออเดอร์/);
    assert.match(await insightDrawer.innerText(), /รายละเอียด Sniper Score v2 \(5 เสาหลัก\)/);
    assert.match(await insightDrawer.innerText(), /ประวัติปิดออเดอร์จริง \(Shopee Video\)/);
    await insightDrawer.getByLabel('หมวดสินค้า (Prompt Category)', { exact: true }).selectOption('GADGET_TECH');
    await insightDrawer.getByText('เปลี่ยนหมวดสินค้าเป็น', { exact: false }).waitFor();
    assert.equal(f.repos.catalog.get('239503851', '1002')?.promptCategory, 'GADGET_TECH');
    await insightDrawer.getByLabel('หมวดสินค้า (Prompt Category)', { exact: true }).selectOption('__auto__');
    await insightDrawer.getByText('คืนค่าหมวดสินค้าเป็นอัตโนมัติ', { exact: false }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'ล้างตัวกรอง', exact: true }).click();

    // 5) Score Policy v2 Editor: presets, 5-pillar weights, Hard Gates, Live Top-10 Simulator (0 writes on preview)
    await page.getByRole('button', { name: 'กฎคัดสินค้า', exact: true }).click();
    const policyDrawer = page.getByRole('dialog');
    await policyDrawer.getByRole('button', { name: /Sniper Score v2/ }).click();
    await policyDrawer.getByRole('button', { name: /ล่าค่าคอมสูง/ }).click();
    assert.match(await policyDrawer.innerText(), /น้ำหนักรวม 100%/);
    await policyDrawer.getByRole('button', { name: /ดูผลก่อนบันทึก \(Top-10 Simulator\)/ }).click();
    await policyDrawer.getByRole('heading', { name: /Preview Top-10/ }).waitFor();
    assert.equal(policyPatchCalls, 0, 'Top-10 Simulator preview must perform 0 policy writes');
    await policyDrawer.getByRole('button', { name: 'บันทึกและใช้ทันทีวันนี้', exact: true }).click();
    await policyDrawer.getByText('บันทึกและใช้กฎนี้กับชุดวันนี้ทันทีแล้ว').waitFor();
    assert.equal(policyPatchCalls, 1);
    await page.keyboard.press('Escape');

    // 6) Marketplace Radar tab: category chip + 1-click include + 1-click promote shop
    await page.getByRole('button', { name: 'ตลาด ExtraComm', exact: true }).click();
    await page.locator('.marketplace-table tbody tr').first().waitFor();
    await assertNoHorizontalOverflow(page, '1920x900 #scan marketplace');
    assert.match(await page.locator('.marketplace-table tbody').innerText(), /Glow Serum/);
    await page.locator('.marketplace-table tbody').getByRole('button', { name: 'ส่งเข้าชุดผลิตวันนี้', exact: true }).click();
    await page.getByText('เข้าชุดผลิตวันนี้แล้ว', { exact: false }).waitFor();
    await page.locator('.marketplace-shops-box').getByRole('button', { name: 'ติดตามร้านนี้', exact: true }).click();
    await page.getByText('เข้ารายการร้านที่ติดตามแล้ว', { exact: false }).waitFor();
    assert.equal(f.repos.stores.config(mktShop.key)?.trackingMode, 'tracked');
    assert.equal(f.repos.stores.config(mktShop.key)?.baselineCompletedAt, null);

    // 7) Tracked Stores tab: +1 ใหม่ pill, inline default category, dailyPages, VIP switch (default OFF -> ON)
    await page.getByRole('button', { name: 'ร้านค้า', exact: true }).click();
    await page.locator('.scan-store-table tbody tr').first().waitFor();
    await assertNoHorizontalOverflow(page, '1920x900 #scan stores');
    const vipSwitch = page.getByRole('switch', { name: 'เฝ้าดูระหว่างวัน (VIP) Havaianas Official', exact: true });
    assert.equal(await vipSwitch.getAttribute('aria-checked'), 'false', 'VIP watchIntraday must default OFF');
    await vipSwitch.click();
    await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="เฝ้าดูระหว่างวัน (VIP) Havaianas Official"]')?.getAttribute('aria-checked') === 'true');
    assert.equal(f.repos.stores.config('havaianas')?.watchIntraday, true);

    await page.getByLabel('งบหน้าต่อวัน Havaianas Official', { exact: true }).selectOption('2');
    await page.waitForFunction(() => (document.querySelector('select[aria-label="งบหน้าต่อวัน Havaianas Official"]') as HTMLSelectElement | null)?.value === '2');
    assert.equal(f.repos.stores.config('havaianas')?.dailyPages, 2);

    // Click +1 ใหม่ drill-down pill from Stores table
    await page.getByRole('button', { name: 'ดูสินค้าใหม่วันนี้ของ Havaianas Official', exact: true }).click();
    await page.locator('.discovery-table tbody tr').first().waitFor();
    assert.match(await page.locator('.discovery-table tbody').innerText(), /HAVAIANAS Mini Bag/);

    // 8) Scout Pool Manager (#scan/scouts): Isolation banner, Wave Pacing, add/reorder, 409 monetization block + valid cookie, Proxy, CAPTCHA recovery, Telegram & test notification
    await page.getByRole('button', { name: 'บัญชีสแกน', exact: true }).click();
    const scoutPanel = page.getByRole('region', { name: 'บัญชีสแกน (Scout Pool)' });
    await scoutPanel.waitFor();
    await assertNoHorizontalOverflow(page, '1920x900 #scan scouts');
    assert.match(await scoutPanel.innerText(), /แยกจาก 6 ช่องทำเงิน 100%/);

    // Update Wave Pacing
    await scoutPanel.getByLabel('โหมดความครอบคลุมร้าน', { exact: true }).selectOption('all_waves');
    await scoutPanel.getByText('บันทึกโหมดความครอบคลุมร้านแล้ว').waitFor();

    // Add new scout
    await scoutPanel.getByLabel('ชื่อบัญชีสแกนใหม่', { exact: true }).fill('Scout Gamma');
    await scoutPanel.getByLabel('วิธีเชื่อมต่อบัญชีสแกน', { exact: true }).selectOption('dpapi_cookie');
    await scoutPanel.getByRole('button', { name: 'เพิ่มบัญชีสแกน', exact: true }).click();
    await scoutPanel.getByText('เพิ่มบัญชีสแกนใหม่แล้ว').waitFor();
    assert.match(await scoutPanel.locator('.scout-table tbody').innerText(), /Scout Gamma/);

    // 409 Monetization guard on cookie paste, then clean cookie save
    const gammaRow = scoutPanel.locator('.scout-table tbody tr').filter({ hasText: 'Scout Gamma' });
    await gammaRow.getByRole('button', { name: 'วาง Cookie', exact: true }).click();
    const cookieDialog = page.getByRole('dialog');
    await cookieDialog.getByLabel('วาง Cookie บัญชีสแกน', { exact: true }).fill('SPC_EC=MONETIZE_COOKIE; SPC_ST=abc123; csrftoken=csrf123');
    await cookieDialog.getByRole('button', { name: 'ตรวจสอบและบันทึก Cookie', exact: true }).click();
    await cookieDialog.getByRole('alert').filter({ hasText: /ห้ามใช้บัญชีช่องทำเงิน/ }).waitFor();

    await cookieDialog.getByLabel('วาง Cookie บัญชีสแกน', { exact: true }).fill('SPC_EC=CLEAN_SCOUT_COOKIE; SPC_ST=xyz789; csrftoken=csrf999');
    await cookieDialog.getByRole('button', { name: 'ตรวจสอบและบันทึก Cookie', exact: true }).click();
    await scoutPanel.getByText('ยืนยันและบันทึก Cookie สำหรับ Scout Gamma แล้ว').waitFor();

    // Encrypted Proxy save
    await gammaRow.getByRole('button', { name: 'Proxy', exact: true }).click();
    const proxyDialog = page.getByRole('dialog');
    await proxyDialog.getByLabel('Proxy URL', { exact: true }).fill('http://user:secret@127.0.0.1:8888');
    await proxyDialog.getByRole('button', { name: 'บันทึก Proxy', exact: true }).click();
    await scoutPanel.getByText('บันทึก Proxy สำหรับ Scout Gamma แล้ว').waitFor();

    // CAPTCHA Recovery on Scout Alpha
    const alphaRow = scoutPanel.locator('.scout-table tbody tr').filter({ hasText: 'Scout Alpha' });
    await alphaRow.getByRole('button', { name: 'แก้ CAPTCHA', exact: true }).click();
    const recoveryDialog = page.getByRole('dialog');
    await recoveryDialog.getByRole('button', { name: 'เปิดโปรไฟล์แก้ CAPTCHA', exact: true }).click();
    await recoveryDialog.getByText('PID 4242', { exact: false }).waitFor();
    await recoveryDialog.getByRole('button', { name: 'ยืนยันแก้แล้ว', exact: true }).click();
    await scoutPanel.getByText('ปลดพัก Scout Alpha กลับเป็นพร้อมสแกนแล้ว', { exact: false }).waitFor();
    assert.equal(scoutStore.get('scout-01')?.status, 'READY');

    // Notifications: toggle switch + save Telegram + send test notification
    await scoutPanel.getByLabel('Telegram Bot Token', { exact: true }).fill('123456:FAKE_TELEGRAM_BOT_TOKEN_FOR_TEST');
    await scoutPanel.getByLabel('Telegram Chat ID', { exact: true }).fill('-100987654321');
    await scoutPanel.getByRole('button', { name: 'บันทึก Telegram', exact: true }).click();
    await scoutPanel.getByText('บันทึกการตั้งค่า Telegram Bot (เข้ารหัส DPAPI) แล้ว').waitFor();
    await scoutPanel.getByRole('button', { name: 'ส่งข้อความทดสอบ', exact: true }).click();
    await scoutPanel.getByText('ส่งข้อความทดสอบการแจ้งเตือนแล้ว').waitFor();
    assert.ok(windowsTestSent >= 1);

    // 9) Multi-viewport zero-overflow checks: 1536x760 and 390x844
    for (const vp of [{ width: 1536, height: 760 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      const tag = `${vp.width}x${vp.height}`;
      await page.getByRole('button', { name: 'สินค้า', exact: true }).click();
      await page.locator('.discovery-table tbody tr').first().waitFor();
      await assertNoHorizontalOverflow(page, `${tag} products`);

      await page.getByRole('button', { name: 'ตลาด ExtraComm', exact: true }).click();
      await page.locator('.marketplace-radar').waitFor();
      await assertNoHorizontalOverflow(page, `${tag} marketplace`);

      await page.getByRole('button', { name: 'ร้านค้า', exact: true }).click();
      await page.locator('.scan-store-table tbody tr').first().waitFor();
      await assertNoHorizontalOverflow(page, `${tag} stores`);

      await page.getByRole('button', { name: 'บัญชีสแกน', exact: true }).click();
      await page.locator('.scout-pool-panel').waitFor();
      await assertNoHorizontalOverflow(page, `${tag} scouts`);
    }

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    const unexpectedConsoleErrors = consoleErrors.filter(msg => !msg.includes('status of 409 (Conflict)'));
    assert.deepEqual(unexpectedConsoleErrors, [], `Unexpected console errors: ${unexpectedConsoleErrors.join('; ')}`);
    assert.equal(
      consoleErrors.filter(msg => msg.includes('status of 409 (Conflict)')).length,
      1,
      'Expected exactly one HTTP 409 console entry from the intentional MONETIZATION_ACCOUNT_FORBIDDEN test',
    );
  } finally {
    await browser?.close();
    await vite?.close();
    await api.close();
    f.close();
  }
});
