import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiServer } from '../src/api/server.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { contentFixture } from './content-fixtures.js';
import type { DpapiBackend } from '../src/affiliate/dpapi.js';

function memoryDpapi(): { backend: DpapiBackend; store: Map<string, Buffer> } {
  const store = new Map<string, Buffer>();
  return {
    store,
    backend: {
      async encryptToFile(path, plaintext) { store.set(path, Buffer.from(plaintext)); },
      async decryptFromFile(path) { return store.get(path) ?? null; },
      async deleteFile(path) { store.delete(path); },
    },
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('Shopee Dashboard API: 256KiB cookie upload, 202 sync, strict V2-only baht/clip, Direct/Spillover/Halo + score_version, formula-safe CSV, delete preserves history', async () => {
  const f = contentFixture();
  const token = 'affiliate-api-fixture-token-'.repeat(2);
  const auth = { authorization: `Bearer ${token}` };
  const fixedNow = new Date('2026-11-21T10:00:00+07:00');

  // Prepare V2 channel-01 with publishingAccountId, 2 SENT receipts in range, 1 package for direct hit, and Sniper scores
  const ch1 = f.store.channel('channel-01')!;
  f.store.putChannel({ ...ch1, name: 'ช่องแฟชั่นหลัก', publishingAccountId: 'v2_fashion', revision: ch1.revision + 1 });

  // Package & SENT receipt for direct hit (shop 1, item 1) + second SENT clip (shop 1, item 2)
  f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run(
    'pkg-1',
    'job-1',
    JSON.stringify({ id: 'pkg-1', jobId: 'job-1', channelId: 'channel-01', localDate: '2026-11-20', product: { shopId: '1', itemId: '1', title: 'Product 1' } }),
  );
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(
    'rcpt-1',
    'pkg-1',
    'submitted',
    JSON.stringify({ packageId: 'pkg-1', channelId: 'channel-01', shopId: '1', itemId: '1', sentAt: '2026-11-20T05:00:00.000Z' }),
  );
  // Duplicate receipt for same package should deduplicate
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(
    'rcpt-1-dup',
    'pkg-1',
    'submitted',
    JSON.stringify({ packageId: 'pkg-1', channelId: 'channel-01', shopId: '1', itemId: '1', sentAt: '2026-11-20T05:01:00.000Z' }),
  );
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(
    'rcpt-2',
    'pkg-2',
    'submitted',
    JSON.stringify({ packageId: 'pkg-2', channelId: 'channel-01', shopId: '1', itemId: '2', sentAt: '2026-11-20T06:00:00.000Z' }),
  );
  // Unsynced V2 channel-02 has 6 SENT clips — MUST NOT distort channel-01's bahtPerSentClip (unknown commission != 0)!
  for (let i = 1; i <= 6; i++) {
    f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(
      `rcpt-unsynced-${i}`,
      `pkg-unsynced-${i}`,
      'submitted',
      JSON.stringify({ packageId: `pkg-unsynced-${i}`, channelId: 'channel-02', shopId: '1', itemId: '1', sentAt: '2026-11-20T07:00:00.000Z' }),
    );
  }
  // Unsent draft package for shop 1, item 99 — MUST NOT promote item 99 from same_shop_spillover to direct_hit!
  f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run(
    'pkg-draft-99',
    'job-draft-99',
    JSON.stringify({ id: 'pkg-draft-99', jobId: 'job-draft-99', channelId: 'channel-01', status: 'DRAFT', localDate: '2026-11-20', product: { shopId: '1', itemId: '99', title: 'Unsent Draft' } }),
  );

  // Add Sniper score projections: item 1 = measured (88.5, v2.1), item 2 = policy100 (100, v2.1)
  f.repos.scoreVersions.create({ scoreVersionId: 'sv-21', version: 'sniper-v2.1', rules: {} });
  f.repos.scoreProjections.replace({
    projectionId: 'proj-1',
    observationId: 'r-1',
    scoreVersionId: 'sv-21',
    score: 88.5,
    components: { complete: true },
    quality: { fresh: true },
    scoredAt: '2026-11-20T01:00:00.000Z',
  });
  f.repos.scoreProjections.replace({
    projectionId: 'proj-2',
    observationId: 'r-2',
    scoreVersionId: 'sv-21',
    score: 100,
    components: { complete: true },
    quality: { policy: 'never-used', fresh: true },
    scoredAt: '2026-11-20T01:00:00.000Z',
  });
  f.contentDb.close();

  const dpapi = memoryDpapi();
  const buySec = Math.floor(Date.parse('2026-11-20T14:00:00+07:00') / 1000);
  const doneSec = Math.floor(Date.parse('2026-11-21T08:00:00+07:00') / 1000);

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const cookie = new Headers(init?.headers).get('cookie') ?? '';
    const isV2 = cookie.includes('SPC_EC=v2-secret-token');
    const isExt = cookie.includes('SPC_EC=ext-secret-token');

    if (url.pathname === '/api/v3/user/profile') {
      if (isV2) return jsonRes({ code: 0, data: { affiliate_id: 'aff-v2-1', user_id: '101', shopee_user_name: 'v2_fashion', region: 'TH' } });
      if (isExt) return jsonRes({ code: 0, data: { affiliate_id: 'aff-ext-1', user_id: '202', shopee_user_name: 'external_page', region: 'TH' } });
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
                // Multi-item Shopee Video checkout: ฿40.00 total (฿25 base + ฿15 xtra)
                checkout_id: 'chk-v2-video',
                purchase_time: buySec,
                checkout_complete_time: doneSec,
                checkout_status: 'COMPLETED',
                conversion_status: 2,
                internal_source: 'Shopeevideo-Shopee',
                attribution_type: 1,
                estimated_total_commission: 4_000_000,
                affiliate_net_commission: 4_000_000,
                total_brand_commission: 1_500_000,
                estimated_validation_month: '2026-12',
                orders: [{
                  order_id: 'ord-v2-1',
                  order_sn: '261120V2001',
                  order_status: 'COMPLETED',
                  complete_time: doneSec,
                  items: [
                    {
                      // Direct Hit (shop 1, item 1 — has V2 package + measured score 88.5)
                      shop_id: '1', shop_name: '=StoreFormula', item_id: '1', item_name: '+Direct Shoes',
                      model_id: 'm1', qty: 1, item_price: 50_000_000, actual_amount: 50_000_000,
                      item_commission: 1_500_000, capped_brand_commission: 1_000_000, attribution_type: 1,
                    },
                    {
                      // Same-Shop Spillover (shop 1 is tracked in V2 stores, item 99 was NOT posted in V2)
                      shop_id: '1', shop_name: '=StoreFormula', item_id: '99', item_name: 'Spillover Socks',
                      model_id: 'm2', qty: 2, item_price: 10_000_000, actual_amount: 20_000_000,
                      item_commission: 1_000_000, capped_brand_commission: 500_000, attribution_type: 1,
                    },
                  ],
                }],
              },
              {
                // Non-video Affiliate checkout: ฿10.00 (Cross-shop halo shop 999)
                checkout_id: 'chk-v2-other',
                purchase_time: buySec,
                checkout_status: 'PENDING',
                conversion_status: 1,
                internal_source: 'Facebook',
                attribution_type: 2,
                estimated_total_commission: 1_000_000,
                affiliate_net_commission: 1_000_000,
                total_brand_commission: 0,
                orders: [{
                  order_id: 'ord-v2-2',
                  order_sn: '261120V2002',
                  order_status: 'PENDING',
                  items: [{
                    shop_id: '999', shop_name: 'External Shop', item_id: '888', item_name: 'Cross-Shop Halo Bag',
                    model_id: '0', qty: 1, item_price: 30_000_000, actual_amount: 30_000_000,
                    item_commission: 1_000_000, capped_brand_commission: 0, attribution_type: 2,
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
              // External account earns ฿100.00 on Shopee Video — must be included in total KPI, EXCLUDED from V2 baht/clip!
              checkout_id: 'chk-ext-1',
              purchase_time: buySec,
              checkout_complete_time: doneSec,
              checkout_status: 'COMPLETED',
              conversion_status: 2,
              internal_source: 'Shopeevideo-Shopee',
              attribution_type: 2,
              estimated_total_commission: 10_000_000,
              affiliate_net_commission: 10_000_000,
              total_brand_commission: 2_000_000,
              orders: [{
                order_id: 'ord-ext-1',
                order_sn: '261120EXT01',
                order_status: 'COMPLETED',
                complete_time: doneSec,
                items: [{
                  shop_id: '1', shop_name: 'Store', item_id: '2', item_name: 'Policy100 Item',
                  model_id: '0', qty: 1, item_price: 200_000_000, actual_amount: 200_000_000,
                  item_commission: 8_000_000, capped_brand_commission: 2_000_000, attribution_type: 2,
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
      const isNov20 = start === Math.floor(Date.parse('2026-11-20T00:00:00+07:00') / 1000);
      if (!isNov20) return jsonRes({ code: 0, data: { total_count: 0, list: [] } });
      return jsonRes({
        code: 0,
        data: {
          total_count: 10,
          list: Array.from({ length: 10 }, (_, idx) => ({
            internal_source: idx < 8 ? 'Shopeevideo-Shopee' : 'Facebook',
            click_time: start + idx * 60,
          })),
        },
      });
    }
    if (url.pathname === '/api/v3/report/validation_detail/v2') {
      return jsonRes({
        code: 0,
        data: {
          total_count: 1,
          list: [{
            checkout_id: isV2 ? 'chk-v2-video' : 'chk-ext-1',
            purchase_time: buySec,
            checkout_complete_time: doneSec,
            checkout_status: 'COMPLETED',
            conversion_status: 2,
            internal_source: 'Shopeevideo-Shopee',
            estimated_validation_month: '2026-12',
            estimated_total_commission: isV2 ? 4_000_000 : 10_000_000,
            affiliate_net_commission: isV2 ? 4_000_000 : 10_000_000,
            total_brand_commission: isV2 ? 1_500_000 : 2_000_000,
            orders: [{ order_sn: isV2 ? '261120V2001' : '261120EXT01' }],
          }],
        },
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const api = createApiServer({
    db: f.db,
    repos: f.repos,
    token,
    allowedOrigins: ['http://127.0.0.1:5173'],
    contentRoot: f.root,
    commands: { scan: () => '', pause: () => '', resume: () => '' },
    affiliate: {
      fetchImpl: mockFetch,
      accountJitterMs: () => 0,
      pageDelayMs: () => 0,
      now: () => fixedNow,
      dpapiBackend: dpapi.backend,
      disableScheduler: true,
    },
  });

  try {
    // 1. Before any sync, overview KPIs are truthfully null (never 0)
    const emptyOverview = await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/overview', headers: auth });
    assert.equal(emptyOverview.statusCode, 200);
    assert.equal(emptyOverview.json().kpis.estimatedCommissionMicro, null);
    assert.equal(emptyOverview.json().coverage.coveredAccounts, 0);

    // 2. Add external account + idempotent replay
    const extRes = await api.inject({
      method: 'POST',
      url: '/api/v1/shopee-dashboard/accounts/external',
      headers: { ...auth, 'idempotency-key': 'create-ext-key-0001' },
      payload: { displayLabel: 'บัญชีเพจภายนอก' },
    });
    assert.equal(extRes.statusCode, 201);
    const extAccountId = extRes.json().account.affiliateAccountId as string;
    const extReplay = await api.inject({
      method: 'POST',
      url: '/api/v1/shopee-dashboard/accounts/external',
      headers: { ...auth, 'idempotency-key': 'create-ext-key-0001' },
      payload: { displayLabel: 'บัญชีเพจภายนอก' },
    });
    assert.equal(extReplay.json().account.affiliateAccountId, extAccountId);

    // Rename external account
    const renameRes = await api.inject({
      method: 'PATCH',
      url: `/api/v1/shopee-dashboard/accounts/${encodeURIComponent(extAccountId)}`,
      headers: { ...auth, 'idempotency-key': 'rename-ext-key-0001' },
      payload: { revision: 1, displayLabel: 'บัญชีภายนอกหลัก' },
    });
    assert.equal(renameRes.statusCode, 200);
    assert.equal(renameRes.json().account.displayLabel, 'บัญชีภายนอกหลัก');

    // 3. Save a LARGE (~95 KiB) Cookie-Editor JSON payload on V2 channel-01 (tests 256 KiB bodyLimit!)
    const paddedCookies = [
      { name: 'SPC_EC', value: 'v2-secret-token', domain: '.shopee.co.th' },
      { name: 'SPC_ST', value: 'v2-st-token', domain: '.shopee.co.th' },
      ...Array.from({ length: 120 }, (_, i) => ({
        name: `_ga_noise_${i}`,
        value: 'x'.repeat(700),
        domain: '.shopee.co.th',
      })),
    ];
    const largeCookiePayload = JSON.stringify(paddedCookies);
    assert.ok(Buffer.byteLength(largeCookiePayload, 'utf8') > 80 * 1024, 'Payload must exceed default 32 KiB Fastify bodyLimit');
    const saveV2 = await api.inject({
      method: 'POST',
      url: '/api/v1/shopee-dashboard/connections/v2%3Achannel-01/cookie',
      headers: { ...auth, 'idempotency-key': 'save-v2-cookie-0001' },
      payload: { revision: 1, cookieInput: largeCookiePayload },
    });
    assert.equal(saveV2.statusCode, 200, saveV2.body);
    assert.equal(saveV2.json().strippedCount, 120);
    assert.equal(saveV2.body.includes('v2-secret-token'), false, 'Response must never echo cookie plaintext');

    // Save external account cookie
    const saveExt = await api.inject({
      method: 'POST',
      url: `/api/v1/shopee-dashboard/connections/${encodeURIComponent(extAccountId)}/cookie`,
      headers: { ...auth, 'idempotency-key': 'save-ext-cookie-0001' },
      payload: { revision: 2, cookieInput: 'SPC_EC=ext-secret-token; SPC_ST=ext-st-token' },
    });
    assert.equal(saveExt.statusCode, 200, saveExt.body);

    // Verify GET /connections never exposes cookies
    const connRes = await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/connections', headers: auth });
    assert.equal(connRes.statusCode, 200);
    assert.equal(connRes.body.includes('v2-secret-token'), false);
    assert.equal(connRes.body.includes('ext-secret-token'), false);

    // 4. Trigger async serial sync (returns 202 immediately) and poll to completion
    const syncStart = await api.inject({ method: 'POST', url: '/api/v1/shopee-dashboard/sync', headers: auth, payload: { lookbackDays: 7 } });
    assert.equal(syncStart.statusCode, 202);
    const opId = syncStart.json().operationId as string;

    let statusBody = syncStart.json();
    for (let i = 0; i < 60 && statusBody.status === 'RUNNING'; i++) {
      await new Promise(r => setTimeout(r, 25));
      statusBody = (await api.inject({ method: 'GET', url: `/api/v1/shopee-dashboard/sync/${opId}`, headers: auth })).json();
    }
    assert.equal(statusBody.status, 'COMPLETED');

    // 5. Overview default: 7d, all accounts, Shopee Video, purchase_time
    const ovAll = (await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/overview', headers: auth })).json();
    // V2 video (฿40) + External video (฿100) = ฿140 (14,000,000 micro-baht)
    assert.equal(ovAll.kpis.estimatedCommissionMicro, 14_000_000);
    assert.equal(ovAll.kpis.ordersCount, 2);
    // STRICT V2-ONLY bahtPerSentClip: V2 video comm (฿40) / 2 V2 SENT clips = ฿20.00 (NOT ฿140/2 = ฿70!)
    assert.equal(ovAll.kpis.v2SentClips, 2);
    assert.equal(ovAll.kpis.v2CommissionMicro, 4_000_000);
    assert.equal(ovAll.kpis.bahtPerSentClip, 20);

    // Toggle to all_affiliate includes the ฿10 Facebook checkout on V2 -> ฿150 total, V2 baht/clip = ฿50/2 = ฿25
    const ovAffiliate = (await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/overview?trafficScope=all_affiliate', headers: auth })).json();
    assert.equal(ovAffiliate.kpis.estimatedCommissionMicro, 15_000_000);
    assert.equal(ovAffiliate.kpis.bahtPerSentClip, 25);

    // External-only filter returns bahtPerSentClip = null
    const ovExt = (await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/overview?accountGroup=external', headers: auth })).json();
    assert.equal(ovExt.kpis.estimatedCommissionMicro, 10_000_000);
    assert.equal(ovExt.kpis.bahtPerSentClip, null);
    assert.equal(ovExt.kpis.v2SentClips, null);

    // 6. Orders endpoint: nested items + matchedV2Clip proof
    const ordersRes = (await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/orders?trafficScope=all_affiliate', headers: auth })).json();
    assert.equal(ordersRes.total, 3);
    const v2VideoCheckout = ordersRes.rows.find((r: { checkoutId: string }) => r.checkoutId === 'chk-v2-video');
    assert.equal(v2VideoCheckout.orders[0].items.length, 2);
    assert.equal(v2VideoCheckout.orders[0].items[0].matchedV2Clip.proofLabel, 'ตรงช่อง + สินค้า');
    assert.equal(v2VideoCheckout.orders[0].items[1].matchedV2Clip, null);

    // 7. Formula-safe CSV export + no checkout double counting
    const csvRes = await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/orders/export.csv?trafficScope=shopee_video', headers: auth });
    assert.equal(csvRes.statusCode, 200);
    assert.ok(csvRes.body.startsWith('\uFEFF'), 'CSV must start with UTF-8 BOM');
    assert.ok(csvRes.body.includes('"\'=StoreFormula"'), 'Formula starting with = must be neutralized');
    assert.ok(csvRes.body.includes('"\'+Direct Shoes"'), 'Formula starting with + must be neutralized');
    assert.equal(csvRes.body.includes('v2-secret-token'), false);
    const csvLines = csvRes.body.slice(1).trim().split('\r\n');
    // Header + 2 items for chk-v2-video + 1 item for chk-ext-1 = 4 lines
    assert.equal(csvLines.length, 4);
    const v2Item2Line = csvLines.find(l => l.includes('Spillover Socks'))!;
    assert.ok(v2Item2Line.endsWith('"",2'), 'Second item of same checkout leaves checkout_net_comm_thb blank to prevent Excel SUM double-counting');

    // 8. Products endpoint: Direct Hit, Same-Shop Spillover, Cross-Shop Halo + score_version & policy100 separation
    const prodRes = (await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/products?trafficScope=all_affiliate', headers: auth })).json();
    const directItem = prodRes.products.find((p: { itemId: string }) => p.itemId === '1');
    const policyItem = prodRes.products.find((p: { itemId: string }) => p.itemId === '2');
    const spilloverItem = prodRes.products.find((p: { itemId: string }) => p.itemId === '99');
    const haloItem = prodRes.products.find((p: { itemId: string }) => p.itemId === '888');
    assert.equal(directItem.classification, 'direct_hit');
    assert.equal(directItem.scoreKind, 'measured');
    assert.equal(directItem.scoreVersion, 'sniper-v2.1');
    assert.equal(directItem.sniperScore, 88.5);
    assert.equal(policyItem.scoreKind, 'policy');
    assert.equal(policyItem.sniperScore, 100);
    assert.equal(spilloverItem.classification, 'same_shop_spillover', 'Unsent draft package must never be promoted to direct_hit');
    assert.equal(haloItem.classification, 'cross_shop_halo');
    // Top Stores view: shop 1 had ord-v2-1 (2 items) + ord-ext-1 (1 item) = 2 distinct orders (NOT 3!)
    const storeRes = (await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/products?trafficScope=all_affiliate&view=stores', headers: auth })).json();
    const shop1Store = storeRes.stores.find((s: { shopId: string }) => s.shopId === '1');
    assert.equal(shop1Store.ordersCount, 2, 'Store ordersCount must deduplicate multi-item orders');

    // 9. Validations endpoint
    const valRes = (await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/validations', headers: auth })).json();
    assert.equal(valRes.months.length, 1);
    assert.equal(valRes.months[0].estimatedValidationMonth, '2026-12');
    assert.equal(valRes.months[0].affiliateNetCommissionMicro, 14_000_000);
    assert.match(valRes.disclosure, /validation_detail\/v2/);

    // 10. Settings: reject 00:00-00:30 ICT, accept 07:00
    const badSettings = await api.inject({
      method: 'PATCH',
      url: '/api/v1/shopee-dashboard/settings',
      headers: { ...auth, 'idempotency-key': 'bad-settings-0001' },
      payload: { revision: 1, autoSyncEnabled: true, autoSyncTimeIct: '00:15' },
    });
    assert.equal(badSettings.statusCode, 400);

    const goodSettings = await api.inject({
      method: 'PATCH',
      url: '/api/v1/shopee-dashboard/settings',
      headers: { ...auth, 'idempotency-key': 'good-settings-0001' },
      payload: { revision: 1, autoSyncEnabled: true, autoSyncTimeIct: '07:00' },
    });
    assert.equal(goodSettings.statusCode, 200);
    assert.equal(goodSettings.json().syncSettings.autoSyncEnabled, true);
    assert.equal(goodSettings.json().syncSettings.revision, 2);

    // 11. DELETE cookie with stale revision returns 409 without erasing cookie; valid revision removes blob & preserves history
    const staleDel = await api.inject({
      method: 'DELETE',
      url: `/api/v1/shopee-dashboard/connections/${encodeURIComponent(extAccountId)}/cookie?revision=999`,
      headers: { ...auth, 'idempotency-key': 'delete-ext-cookie-stale-0001' },
    });
    assert.equal(staleDel.statusCode, 409);
    assert.equal(dpapi.store.size, 2, 'Stale-revision delete must not erase encrypted cookie blob');

    const delRes = await api.inject({
      method: 'DELETE',
      url: `/api/v1/shopee-dashboard/connections/${encodeURIComponent(extAccountId)}/cookie?revision=3`,
      headers: { ...auth, 'idempotency-key': 'delete-ext-cookie-0001' },
    });
    assert.equal(delRes.statusCode, 200, delRes.body);
    assert.equal(delRes.json().account.cookieConfigured, false);
    assert.equal(delRes.json().historyPreserved, true);
    assert.equal(dpapi.store.size, 1, 'Valid delete removes encrypted cookie blob from vault');

    // Unarchiving an external account whose shopee_affiliate_id is active elsewhere returns 409 DUPLICATE_AFFILIATE_ACCOUNT (not 500)
    const archExt = await api.inject({
      method: 'PATCH',
      url: `/api/v1/shopee-dashboard/accounts/${encodeURIComponent(extAccountId)}`,
      headers: { ...auth, 'idempotency-key': 'archive-ext-0001' },
      payload: { revision: 4, archived: true },
    });
    assert.equal(archExt.statusCode, 200);
    const ext2Res = await api.inject({
      method: 'POST',
      url: '/api/v1/shopee-dashboard/accounts/external',
      headers: { ...auth, 'idempotency-key': 'create-ext-key-0002' },
      payload: { displayLabel: 'บัญชีภายนอกใหม่' },
    });
    assert.equal(ext2Res.statusCode, 201);
    const ext2Id = ext2Res.json().account.affiliateAccountId as string;
    const bindExt2 = await api.inject({
      method: 'POST',
      url: `/api/v1/shopee-dashboard/connections/${encodeURIComponent(ext2Id)}/cookie`,
      headers: { ...auth, 'idempotency-key': 'save-ext2-cookie-0001' },
      payload: { revision: 1, cookieInput: 'SPC_EC=ext-secret-token; SPC_ST=ext-st-token' },
    });
    assert.equal(bindExt2.statusCode, 200, bindExt2.body);
    const unarchiveConflict = await api.inject({
      method: 'PATCH',
      url: `/api/v1/shopee-dashboard/accounts/${encodeURIComponent(extAccountId)}`,
      headers: { ...auth, 'idempotency-key': 'unarchive-conflict-0001' },
      payload: { revision: 5, archived: false },
    });
    assert.equal(unarchiveConflict.statusCode, 409);
    assert.equal(unarchiveConflict.json().error, 'DUPLICATE_AFFILIATE_ACCOUNT');

    const ovAfterDelete = (await api.inject({ method: 'GET', url: '/api/v1/shopee-dashboard/overview', headers: auth })).json();
    assert.equal(ovAfterDelete.kpis.estimatedCommissionMicro, 14_000_000, 'Deleting cookie must preserve historical commission totals');
  } finally {
    await api.close();
    f.close();
  }
});

test('createApiServer without contentRoot exposes clean 503 fallback on Shopee Dashboard routes', async () => {
  const db = openDatabase(':memory:');
  const repos = createRepositories(db);
  const token = 'standalone-no-content-root-token-'.repeat(2);
  const api = createApiServer({
    db,
    repos,
    token,
    allowedOrigins: ['http://127.0.0.1:5173'],
    commands: { scan: () => '', pause: () => '', resume: () => '' },
  });
  try {
    const res = await api.inject({
      method: 'GET',
      url: '/api/v1/shopee-dashboard/overview',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error, 'affiliate-storage-unavailable');
  } finally {
    await api.close();
    db.close();
  }
});
