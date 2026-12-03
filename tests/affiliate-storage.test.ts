import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AffiliateCookieVault, createPowerShellDpapiBackend, createWindowsDpapiBackend, parseShopeeCookieInput } from '../src/affiliate/dpapi.js';
import { AffiliateStore, openAffiliateDatabase, type NormalizedCheckoutRecord } from '../src/affiliate/database.js';
import { AffiliateQueryService } from '../src/affiliate/service.js';

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'sniper-affiliate-storage-'));
}

test('parseShopeeCookieInput accepts Cookie-Editor JSON and raw headers, strips trackers, and rejects invalid/oversized payloads', () => {
  const jsonInput = JSON.stringify([
    { name: 'SPC_EC', value: 'ec-secret-val', domain: '.shopee.co.th' },
    { name: 'SPC_ST', value: 'st-secret-val', domain: '.shopee.co.th' },
    { name: 'SPC_U', value: '123456', domain: '.shopee.co.th' },
    { name: 'csrftoken', value: 'csrf-tok', domain: 'affiliate.shopee.co.th' },
    { name: '_ga', value: 'GA1.1.99999', domain: '.shopee.co.th' },
    { name: '_fbp', value: 'fb.1.88888', domain: '.shopee.co.th' },
    { name: 'SPC_EC', value: 'wrong-domain', domain: '.evil.example.com' },
  ]);
  const parsedJson = parseShopeeCookieInput(jsonInput);
  assert.equal(parsedJson.strippedCount, 3);
  assert.deepEqual(parsedJson.cookieNames, ['SPC_EC', 'SPC_ST', 'SPC_U', 'csrftoken']);
  assert.equal(parsedJson.csrfToken, 'csrf-tok');
  assert.match(parsedJson.sha256Prefix, /^[0-9a-f]{12}$/);
  assert.ok(!parsedJson.cookieHeader.includes('_ga'));
  assert.ok(!parsedJson.cookieHeader.includes('wrong-domain'));

  const rawHeader = 'Cookie: _ga=GA1.2.1; SPC_EC=raw-ec-1; SPC_ST=raw-st-2; _fbp=fb.1; SPC_F=dev-f\n';
  const parsedRaw = parseShopeeCookieInput(rawHeader);
  assert.equal(parsedRaw.strippedCount, 2);
  assert.deepEqual(parsedRaw.cookieNames, ['SPC_EC', 'SPC_F', 'SPC_ST']);
  assert.equal(parsedRaw.cookieHeader, 'SPC_EC=raw-ec-1; SPC_F=dev-f; SPC_ST=raw-st-2');

  assert.throws(() => parseShopeeCookieInput('SPC_U=123; _ga=foo'), /MISSING_REQUIRED_COOKIES|ไม่พบ Cookie สำคัญ/);
  assert.throws(() => parseShopeeCookieInput('SPC_EC=abc\r\nX-Injected: 1; SPC_ST=xyz'), /INVALID_COOKIE_FORMAT|ควบคุม/);
  assert.throws(
    () => parseShopeeCookieInput(JSON.stringify([
      { name: 'SPC_EC', value: 'abc\x07def', domain: '.shopee.co.th' },
      { name: 'SPC_ST', value: 'xyz\t123', domain: '.shopee.co.th' },
    ])),
    /INVALID_COOKIE_FORMAT|ควบคุม/,
  );
  assert.throws(() => parseShopeeCookieInput('SPC_EC=' + 'a'.repeat(130 * 1024) + '; SPC_ST=1'), /COOKIE_TOO_LARGE|128 KiB/);
});

test('Windows DPAPI vault encrypts/decrypts round-trip atomically without leaving plaintext on disk', async () => {
  const root = makeTempRoot();
  try {
    const vault = new AffiliateCookieVault(root);
    const secret = 'SPC_EC=super-secret-ec-token-999; SPC_ST=super-secret-st-token-888';

    await vault.saveCookie('v2:channel-01', secret);
    assert.equal(vault.hasCookie('v2:channel-01'), true);

    const blobPath = vault.blobPath('v2:channel-01');
    assert.equal(existsSync(blobPath), true);
    const rawBytes = readFileSync(blobPath);
    assert.ok(rawBytes.length > 0);
    assert.equal(rawBytes.toString('utf8').includes('super-secret-ec-token-999'), false, 'Encrypted DPAPI file must never contain plaintext cookie');
    assert.equal(rawBytes.toString('utf8').includes('super-secret-st-token-888'), false);

    const decrypted = await vault.readCookie('v2:channel-01');
    assert.equal(decrypted, secret);

    // PowerShell DPAPI fallback must decrypt Python-encrypted blobs and round-trip back to Python DPAPI
    const psVault = new AffiliateCookieVault(root, { backend: createPowerShellDpapiBackend() });
    assert.equal(await psVault.readCookie('v2:channel-01'), secret, 'PowerShell DPAPI must decrypt Python DPAPI blob');
    const psSecret = 'SPC_EC=ps-fallback-ec-777; SPC_ST=ps-fallback-st-666';
    await psVault.saveCookie('v2:channel-ps', psSecret);
    assert.equal(await psVault.readCookie('v2:channel-ps'), psSecret);
    const pyVault = new AffiliateCookieVault(root, { backend: createWindowsDpapiBackend() });
    assert.equal(await pyVault.readCookie('v2:channel-ps'), psSecret, 'Python DPAPI must decrypt PowerShell DPAPI blob');

    await vault.deleteCookie('v2:channel-01');
    assert.equal(vault.hasCookie('v2:channel-01'), false);
    assert.equal(await vault.readCookie('v2:channel-01'), null);

    // Path traversal rejection
    assert.throws(() => vault.blobPath('../escape'), /INVALID_ACCOUNT_ID|รหัสบัญชีไม่ถูกต้อง/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('3-level Checkout->Order->Item micro_baht storage never double-counts multi-item checkouts, handles idempotent status transitions, and preserves links/history', () => {
  const root = makeTempRoot();
  const db = openAffiliateDatabase(root);
  try {
    const store = new AffiliateStore(db);
    const nowIso = '2026-11-21T03:00:00.000Z';

    store.upsertV2ChannelAccount({
      affiliateAccountId: 'v2:channel-01',
      channelId: 'channel-01',
      displayLabel: 'ช่องหลัก 01',
      archived: false,
      nowIso,
    });
    store.recordCookieVerified({
      affiliateAccountId: 'v2:channel-01',
      expectedRevision: 1,
      shopeeAffiliateId: 'aff-1001',
      shopeeUserId: 'u-1001',
      verifiedUsername: 'shop_one',
      cookieSha256Prefix: 'abcdef123456',
      checkoutCapMicro: 5_000_000,
      linkEvidence: 'exact_username_match',
      nowIso,
    });

    const purchaseSec = Math.floor(Date.parse('2026-11-20T12:00:00+07:00') / 1000);
    const checkoutPending: NormalizedCheckoutRecord = {
      checkoutId: 'chk-multi-1',
      purchaseTime: purchaseSec,
      purchaseLocalDate: '2026-11-20',
      checkoutCompleteTime: null,
      completeLocalDate: null,
      clickTime: purchaseSec - 60,
      clickId: 'clk-1',
      checkoutStatus: 'PENDING',
      conversionStatus: 1,
      internalSource: 'Shopeevideo-Shopee',
      trafficScope: 'shopee_video',
      referrerJson: '{"channel":"Shopeevideo-Shopee"}',
      userStatus: 'EXISTING',
      device: 'APP',
      attributionType: 1,
      grossCommissionMicro: 2_500_000, // ฿25.00
      cappedCommissionMicro: 2_500_000,
      totalBrandCommissionMicro: 1_000_000, // ฿10.00 XTRA
      estimatedTotalCommissionMicro: 2_500_000, // ฿25.00 total checkout comm
      affiliateNetCommissionMicro: 2_500_000,
      eligibleSellerCommissionMicro: 1_000_000,
      checkoutCapMicro: 5_000_000,
      isShopeeCapped: false,
      estimatedValidationMonth: '2026-12',
      validationInfoJson: null,
      sourceKind: 'cookie_sync',
      orders: [
        {
          orderId: 'ord-1',
          checkoutId: 'chk-multi-1',
          orderSn: '261120ABC001',
          orderStatus: 'PENDING',
          displayOrderStatus: 1,
          shopeeOrderStatus: 1,
          shopType: 1,
          cancelReason: null,
          completeTime: null,
          completeLocalDate: null,
          fraudCompleteTime: null,
          affiliateTransactionId: null,
          isAmsCapped: false,
          isFixedFee: false,
          items: [
            {
              orderId: 'ord-1',
              checkoutId: 'chk-multi-1',
              shopId: '500',
              shopName: 'ร้านรองเท้า A',
              itemId: '9001',
              itemName: 'รองเท้าผ้าใบ รุ่น 1',
              modelId: 'm1',
              imgCode: null,
              qty: 1,
              itemPriceMicro: 50_000_000,
              actualAmountMicro: 50_000_000, // ฿500
              refundedAmountMicro: 0,
              itemCommissionMicro: 750_000, // ฿7.50 base
              cappedBrandCommissionMicro: 500_000, // ฿5.00 xtra
              brandCommissionRate: 1000,
              platformCommissionRate: 1500,
              attributionType: 1,
              globalCategoryLv1: 'Shoes',
              globalCategoryLv2: null,
              globalCategoryLv3: null,
              isFraud: false,
              fraudStatus: 0,
            },
            {
              orderId: 'ord-1',
              checkoutId: 'chk-multi-1',
              shopId: '500',
              shopName: 'ร้านรองเท้า A',
              itemId: '9002',
              itemName: 'ถุงเท้าแฟชั่น รุ่น 2',
              modelId: 'm2',
              imgCode: null,
              qty: 2,
              itemPriceMicro: 25_000_000,
              actualAmountMicro: 50_000_000, // ฿500
              refundedAmountMicro: 0,
              itemCommissionMicro: 750_000, // ฿7.50 base
              cappedBrandCommissionMicro: 500_000, // ฿5.00 xtra
              brandCommissionRate: 1000,
              platformCommissionRate: 1500,
              attributionType: 1,
              globalCategoryLv1: 'Shoes',
              globalCategoryLv2: null,
              globalCategoryLv3: null,
              isFraud: false,
              fraudStatus: 0,
            },
          ],
        },
      ],
    };

    store.commitAccountSync({
      runId: 'run-1',
      operationId: 'op-1',
      affiliateAccountId: 'v2:channel-01',
      triggerKind: 'manual',
      rangeFrom: '2026-11-15',
      rangeTo: '2026-11-21',
      startedAt: nowIso,
      finishedAt: nowIso,
      checkoutCapMicro: 5_000_000,
      checkouts: [checkoutPending],
      dailyClicks: [
        { localDate: '2026-11-20', trafficScope: 'all_affiliate', clicksCount: 25, partial: false },
        { localDate: '2026-11-20', trafficScope: 'shopee_video', clicksCount: 20, partial: false },
      ],
      validations: [],
    });

    const service = new AffiliateQueryService({ store, now: () => new Date('2026-11-21T04:00:00+07:00') });
    const overview1 = service.getOverview({
      period: '7d',
      trafficScope: 'shopee_video',
      dateBasis: 'purchase_time',
      accountGroup: 'all',
    });

    // Multi-item checkout MUST be counted ONCE (฿25.00 = 2_500_000 micro-baht), NOT doubled to ฿50.00!
    assert.equal(overview1.kpis.estimatedCommissionMicro, 2_500_000);
    assert.equal(overview1.kpis.pendingCommissionMicro, 2_500_000);
    assert.equal(overview1.kpis.completedCommissionMicro, 0);
    assert.equal(overview1.kpis.ordersCount, 1);
    assert.equal(overview1.kpis.gmvMicro, 100_000_000); // ฿1,000 combined from both items

    // Store ROI view must count DISTINCT orders per shop (1 order, NOT 2 summed across 2 items in same order)
    const storesView = service.getProducts({
      period: '7d',
      trafficScope: 'shopee_video',
      dateBasis: 'purchase_time',
      accountGroup: 'all',
      view: 'stores',
      offset: 0,
      limit: 50,
    });
    assert.equal(storesView.stores.length, 1);
    assert.equal(storesView.stores[0]?.ordersCount, 1, 'Multi-item order in same shop must count as 1 order, not 2');
    assert.equal(storesView.stores[0]?.distinctItems, 2);

    // Mixed-status checkout (1 COMPLETED + 1 CANCEL order): GMV excludes cancelled order & ms validation timestamps normalize
    const mixedCheckout: NormalizedCheckoutRecord = {
      ...checkoutPending,
      checkoutId: 'chk-mixed-cancel',
      checkoutStatus: 'COMPLETED',
      conversionStatus: 2,
      estimatedTotalCommissionMicro: 1_000_000,
      affiliateNetCommissionMicro: 1_000_000,
      totalBrandCommissionMicro: 0,
      orders: [
        {
          ...checkoutPending.orders[0]!,
          orderId: 'ord-mixed-ok',
          checkoutId: 'chk-mixed-cancel',
          orderStatus: 'COMPLETED',
          items: [{
            ...checkoutPending.orders[0]!.items[0]!,
            orderId: 'ord-mixed-ok',
            checkoutId: 'chk-mixed-cancel',
            actualAmountMicro: 20_000_000,
          }],
        },
        {
          ...checkoutPending.orders[0]!,
          orderId: 'ord-mixed-cancel',
          checkoutId: 'chk-mixed-cancel',
          orderStatus: 'CANCEL',
          items: [{
            ...checkoutPending.orders[0]!.items[1]!,
            orderId: 'ord-mixed-cancel',
            checkoutId: 'chk-mixed-cancel',
            actualAmountMicro: 90_000_000,
          }],
        },
      ],
    };
    store.commitAccountSync({
      runId: 'run-mixed',
      operationId: 'op-mixed',
      affiliateAccountId: 'v2:channel-01',
      triggerKind: 'manual',
      rangeFrom: '2026-11-15',
      rangeTo: '2026-11-21',
      startedAt: nowIso,
      finishedAt: nowIso,
      checkoutCapMicro: 5_000_000,
      checkouts: [mixedCheckout],
      dailyClicks: [],
      validations: [{
        checkoutId: 'chk-val-ms',
        purchaseTime: Date.parse('2026-11-20T12:00:00+07:00'),
        checkoutCompleteTime: Date.parse('2026-11-21T02:00:00+07:00'),
        checkoutStatus: 'COMPLETED',
        conversionStatus: 2,
        internalSource: 'Shopeevideo-Shopee',
        trafficScope: 'shopee_video',
        estimatedValidationMonth: '2026-12',
        validationCycle: null,
        validationPeriodStart: null,
        validationPeriodEnd: null,
        estimatedTotalCommissionMicro: 1_000_000,
        affiliateNetCommissionMicro: 1_000_000,
        totalBrandCommissionMicro: 0,
        orderCount: 1,
        orderSnSample: 'SN-MS',
      }],
    });
    const overviewMixed = service.getOverview({
      period: '7d',
      trafficScope: 'shopee_video',
      dateBasis: 'purchase_time',
      accountGroup: 'all',
    });
    assert.equal(overviewMixed.kpis.gmvMicro, 120_000_000, 'Cancelled order inside mixed checkout must not inflate GMV');
    const valMs = service.getValidations({
      period: '7d',
      trafficScope: 'shopee_video',
      dateBasis: 'purchase_time',
      accountGroup: 'all',
      offset: 0,
      limit: 50,
    });
    assert.equal(valMs.total, 1, 'Millisecond validation timestamps must normalize to Unix seconds');

    // Clean mixed test rows before verifying the idempotent transition test below
    db.prepare("DELETE FROM affiliate_order_items WHERE checkout_id = 'chk-mixed-cancel'").run();
    db.prepare("DELETE FROM affiliate_orders WHERE checkout_id = 'chk-mixed-cancel'").run();
    db.prepare("DELETE FROM affiliate_checkouts WHERE checkout_id = 'chk-mixed-cancel'").run();

    // Re-sync transitioning PENDING -> COMPLETED idempotently
    const completeSec = Math.floor(Date.parse('2026-11-21T02:00:00+07:00') / 1000);
    const checkoutCompleted: NormalizedCheckoutRecord = {
      ...checkoutPending,
      checkoutStatus: 'COMPLETED',
      conversionStatus: 2,
      checkoutCompleteTime: completeSec,
      completeLocalDate: '2026-11-21',
      orders: checkoutPending.orders.map(o => ({
        ...o,
        orderStatus: 'COMPLETED',
        completeTime: completeSec,
        completeLocalDate: '2026-11-21',
      })),
    };
    store.commitAccountSync({
      runId: 'run-2',
      operationId: 'op-2',
      affiliateAccountId: 'v2:channel-01',
      triggerKind: 'manual',
      rangeFrom: '2026-11-15',
      rangeTo: '2026-11-21',
      startedAt: '2026-11-21T03:05:00.000Z',
      finishedAt: '2026-11-21T03:05:10.000Z',
      checkoutCapMicro: 5_000_000,
      checkouts: [checkoutCompleted],
      dailyClicks: [],
      validations: [],
    });

    // Still exactly 1 checkout, 1 order, 2 items — zero duplication
    assert.equal((db.prepare('SELECT COUNT(*) c FROM affiliate_checkouts').get() as { c: number }).c, 1);
    assert.equal((db.prepare('SELECT COUNT(*) c FROM affiliate_orders').get() as { c: number }).c, 1);
    assert.equal((db.prepare('SELECT COUNT(*) c FROM affiliate_order_items').get() as { c: number }).c, 2);

    const overview2 = service.getOverview({
      period: '7d',
      trafficScope: 'shopee_video',
      dateBasis: 'complete_time',
      accountGroup: 'all',
    });
    assert.equal(overview2.kpis.completedCommissionMicro, 2_500_000);
    assert.equal(overview2.kpis.pendingCommissionMicro, 0);

    // Deleting cookie metadata preserves historical rows & channel links
    store.clearCookieMetadata('v2:channel-01', 2, '2026-11-21T03:10:00.000Z');
    assert.equal(store.account('v2:channel-01')?.cookieConfigured, false);
    assert.equal(store.linksForAccount('v2:channel-01').length, 1);
    assert.equal((db.prepare('SELECT COUNT(*) c FROM affiliate_checkouts').get() as { c: number }).c, 1);

    // Archiving V2 channel frees partial unique index on shopee_affiliate_id while preserving links
    store.upsertV2ChannelAccount({
      affiliateAccountId: 'v2:channel-01',
      channelId: 'channel-01',
      displayLabel: 'ช่องหลัก 01 (เก่า)',
      archived: true,
      nowIso: '2026-11-21T03:12:00.000Z',
    });
    assert.equal(store.linksForAccount('v2:channel-01').length, 1);
    assert.equal(store.findActiveByShopeeAffiliateId('aff-1001'), undefined);

    // Another active external account binds aff-1001; unarchiving channel-01 must not crash with UNIQUE constraint
    store.createExternalAccount('ext:rebind', 'External Rebound', '2026-11-21T03:13:00.000Z');
    store.recordCookieVerified({
      affiliateAccountId: 'ext:rebind',
      expectedRevision: 1,
      shopeeAffiliateId: 'aff-1001',
      shopeeUserId: 'u-1001',
      verifiedUsername: 'shop_one',
      cookieSha256Prefix: 'fedcba654321',
      checkoutCapMicro: null,
      nowIso: '2026-11-21T03:13:00.000Z',
    });
    const unarchivedV2 = store.upsertV2ChannelAccount({
      affiliateAccountId: 'v2:channel-01',
      channelId: 'channel-01',
      displayLabel: 'ช่องหลัก 01 (กลับมา)',
      archived: false,
      nowIso: '2026-11-21T03:14:00.000Z',
    });
    assert.equal(unarchivedV2.archived, false);
    assert.equal(unarchivedV2.shopeeAffiliateId, null);
    assert.equal((db.prepare('SELECT COUNT(*) c FROM affiliate_checkouts').get() as { c: number }).c, 1);

    // Unarchiving an external account whose shopee_affiliate_id is active elsewhere throws 409 DUPLICATE_AFFILIATE_ACCOUNT
    store.updateAccountMeta('ext:rebind', 2, { archived: true }, '2026-11-21T03:15:00.000Z');
    store.createExternalAccount('ext:rebind-2', 'External Active', '2026-11-21T03:16:00.000Z');
    store.recordCookieVerified({
      affiliateAccountId: 'ext:rebind-2',
      expectedRevision: 1,
      shopeeAffiliateId: 'aff-1001',
      shopeeUserId: 'u-1001',
      verifiedUsername: 'shop_one',
      cookieSha256Prefix: 'fedcba654321',
      checkoutCapMicro: null,
      nowIso: '2026-11-21T03:16:00.000Z',
    });
    assert.throws(
      () => store.updateAccountMeta('ext:rebind', 3, { archived: false }, '2026-11-21T03:17:00.000Z'),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'DUPLICATE_AFFILIATE_ACCOUNT',
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
