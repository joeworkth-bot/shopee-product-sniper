import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentFixture } from './content-fixtures.js';
import { AffiliateStore, openAffiliateDatabase } from '../src/affiliate/database.js';
import { AffiliateCookieVault, type DpapiBackend } from '../src/affiliate/dpapi.js';
import { ShopeeAffiliateClient, ShopeeClientError, assertAllowedShopeeUrl } from '../src/affiliate/client.js';
import { AffiliateSyncCoordinator } from '../src/affiliate/sync.js';

function memoryVaultBackend(): DpapiBackend {
  const files = new Map<string, Buffer>();
  return {
    async encryptToFile(path, plaintext) { files.set(path, Buffer.from(plaintext)); },
    async decryptFromFile(path) { return files.get(path) ?? null; },
    async deleteFile(path) { files.delete(path); },
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  });
}

test('assertAllowedShopeeUrl enforces strict read-only affiliate.shopee.co.th allowlist', () => {
  const isDisallowed = (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'DISALLOWED_UPSTREAM_URL';
  assert.doesNotThrow(() => assertAllowedShopeeUrl('https://affiliate.shopee.co.th/api/v3/user/profile'));
  assert.doesNotThrow(() => assertAllowedShopeeUrl('https://affiliate.shopee.co.th/api/v3/report/list?version=1'));
  assert.throws(() => assertAllowedShopeeUrl('https://affiliate.shopee.co.th/api/v3/dashboard/detail'), isDisallowed);
  assert.throws(() => assertAllowedShopeeUrl('https://affiliate.shopee.co.th/api/v3/gql'), isDisallowed);
  assert.throws(() => assertAllowedShopeeUrl('https://shopee.co.th/api/v3/user/profile'), isDisallowed);
  assert.throws(() => assertAllowedShopeeUrl('http://affiliate.shopee.co.th/api/v3/user/profile'), isDisallowed);
  assert.throws(() => assertAllowedShopeeUrl('https://user:pass@affiliate.shopee.co.th/api/v3/user/profile'), isDisallowed);
});

test('ShopeeAffiliateClient fails closed with 0 retries on EXPIRED (30001/30002/401) and CAPTCHA (403/90309999) and caps high-traffic clicks truthfully', async () => {
  for (const scenario of [
    { name: 'code 30001', response: () => jsonResponse({ code: 30001, msg: 'not login' }), kind: 'EXPIRED' },
    { name: 'code 30002', response: () => jsonResponse({ code: 30002, msg: 'expired' }), kind: 'EXPIRED' },
    { name: 'HTTP 401', response: () => jsonResponse({ error: 'unauthorized' }, 401), kind: 'EXPIRED' },
    { name: 'HTTP 403 SAP', response: () => jsonResponse({ error: 90309999 }, 403), kind: 'CAPTCHA' },
    { name: 'captcha redirect', response: () => new Response(null, { status: 302, headers: { location: 'https://shopee.co.th/verify/captcha' } }), kind: 'CAPTCHA' },
  ]) {
    let calls = 0;
    const client = new ShopeeAffiliateClient({
      fetchImpl: async () => { calls++; return scenario.response(); },
      pageDelayMs: () => 0,
    });
    await assert.rejects(
      () => client.fetchProfile('SPC_EC=a; SPC_ST=b'),
      (err: unknown) => err instanceof ShopeeClientError && err.kind === scenario.kind,
      scenario.name,
    );
    assert.equal(calls, 1, `${scenario.name} must perform 0 retries`);
  }

  // Click report pagination optimization + partial flag when exceeding maxClickPagesPerDay
  let clickCalls = 0;
  const clickClient = new ShopeeAffiliateClient({
    maxClickPagesPerDay: 2,
    pageDelayMs: () => 0,
    fetchImpl: async (input) => {
      clickCalls++;
      const url = new URL(String(input));
      const page = Number(url.searchParams.get('page_num'));
      const start = Number(url.searchParams.get('click_time_s'));
      // Day 1 has only 2 clicks (1 request total)
      if (start < Date.parse('2026-11-21T00:00:00+07:00') / 1000) {
        return jsonResponse({
          code: 0,
          data: {
            total_count: 2,
            list: [
              { internal_source: 'Shopeevideo-Shopee', click_time: start + 10 },
              { internal_source: 'Facebook', click_time: start + 20 },
            ],
          },
        });
      }
      // Day 2 has 350 clicks (exceeds 2 pages * 100 = 200 -> partial=true for shopee_video, exact 350 for all_affiliate)
      const list = Array.from({ length: 100 }, (_, idx) => ({
        internal_source: idx < 60 ? 'Shopeevideo-Shopee' : 'Other',
        click_time: start + page * 100 + idx,
      }));
      return jsonResponse({ code: 0, data: { total_count: 350, list } });
    },
  });

  const dailyClicks = await clickClient.fetchDailyClicks('SPC_EC=a; SPC_ST=b', ['2026-11-20', '2026-11-21']);
  assert.equal(clickCalls, 3, 'Day 1 takes 1 request, Day 2 stops at maxClickPagesPerDay=2');
  const d1All = dailyClicks.find(c => c.localDate === '2026-11-20' && c.trafficScope === 'all_affiliate')!;
  const d1Vid = dailyClicks.find(c => c.localDate === '2026-11-20' && c.trafficScope === 'shopee_video')!;
  assert.equal(d1All.clicksCount, 2);
  assert.equal(d1All.partial, false);
  assert.equal(d1Vid.clicksCount, 1);
  assert.equal(d1Vid.partial, false);

  const d2All = dailyClicks.find(c => c.localDate === '2026-11-21' && c.trafficScope === 'all_affiliate')!;
  const d2Vid = dailyClicks.find(c => c.localDate === '2026-11-21' && c.trafficScope === 'shopee_video')!;
  assert.equal(d2All.clicksCount, 350);
  assert.equal(d2All.partial, false);
  assert.equal(d2Vid.clicksCount, 120);
  assert.equal(d2Vid.partial, true);
});

test('AffiliateSyncCoordinator enforces @username mismatch, duplicate affiliate_id, serial jittered sync, lookback policy, and scheduler guards', async () => {
  const f = contentFixture();
  const db = openAffiliateDatabase(f.root);
  try {
    // Bind channel-01 to publishingAccountId 'alpha_shop', leave channel-02 unbound
    const ch1 = f.store.channel('channel-01')!;
    f.store.putChannel({ ...ch1, publishingAccountId: 'alpha_shop', revision: ch1.revision + 1 });

    const store = new AffiliateStore(db);
    const vault = new AffiliateCookieVault(f.root, { backend: memoryVaultBackend() });

    const events: string[] = [];
    let currentClock = new Date('2026-11-21T07:00:00+07:00');
    let scanBusy = false;
    let jitterCalls = 0;

    const profilesByCookie: Record<string, { affiliate_id: string; user_id: string; shopee_user_name: string }> = {
      'alpha-ec': { affiliate_id: 'aff-alpha', user_id: 'u-1', shopee_user_name: 'Alpha_Shop' },
      'wrong-ec': { affiliate_id: 'aff-wrong', user_id: 'u-9', shopee_user_name: 'someone_else' },
      'beta-ec': { affiliate_id: 'aff-beta', user_id: 'u-2', shopee_user_name: 'beta_shop' },
    };

    const recordedRanges: Array<{ cookie: string; days: number }> = [];

    const client = new ShopeeAffiliateClient({
      pageDelayMs: () => 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const cookie = new Headers(init?.headers).get('cookie') ?? '';
        const ecMatch = /SPC_EC=([^;]+)/.exec(cookie);
        const ec = ecMatch?.[1] ?? '';
        const profile = profilesByCookie[ec];
        if (!profile) return jsonResponse({ code: 30001, msg: 'expired' });

        if (url.pathname === '/api/v3/user/profile') {
          events.push(`start:${ec}`);
          // Simulate brief async work to verify serial non-overlap
          await new Promise(r => setTimeout(r, 15));
          return jsonResponse({ code: 0, data: profile });
        }
        if (url.pathname === '/api/v1/affiliates/checkout/cap') {
          return jsonResponse({ code: 0, data: { checkout_cap: 5_000_000 } });
        }
        if (url.pathname === '/api/v3/report/list') {
          const s = Number(url.searchParams.get('purchase_time_s'));
          const e = Number(url.searchParams.get('purchase_time_e'));
          const days = Math.round((e - s + 1) / 86400);
          recordedRanges.push({ cookie: ec, days });
          return jsonResponse({ code: 0, data: { total_count: 0, list: [] } });
        }
        if (url.pathname === '/api/v1/click_report/list') {
          return jsonResponse({ code: 0, data: { total_count: 0, list: [] } });
        }
        if (url.pathname === '/api/v3/report/validation_detail/v2') {
          events.push(`end:${ec}`);
          return jsonResponse({ code: 0, data: { total_count: 0, list: [] } });
        }
        throw new Error(`Unexpected path: ${url.pathname}`);
      },
    });

    const coordinator = new AffiliateSyncCoordinator({
      store,
      vault,
      client,
      contentStore: f.store,
      scanState: () => ({ busy: scanBusy }),
      now: () => currentClock,
      accountJitterMs: () => { jitterCalls++; return 0; },
    });

    coordinator.syncV2ChannelsFromContentStore();

    // 1. Hard-reject @username mismatch on V2 channel with publishingAccountId
    await assert.rejects(
      () => coordinator.saveCookieForAccount('v2:channel-01', { cookieInput: 'SPC_EC=wrong-ec; SPC_ST=s1', revision: 1 }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'ACCOUNT_MISMATCH',
    );
    assert.equal(await vault.readCookie('v2:channel-01'), null, 'Mismatched cookie must never be written to vault');

    // 2. Accept exact case-insensitive username match on channel-01
    const saved1 = await coordinator.saveCookieForAccount('v2:channel-01', { cookieInput: 'SPC_EC=alpha-ec; SPC_ST=s1', revision: 1 });
    assert.equal(saved1.account.sessionStatus, 'connected');
    assert.equal(saved1.account.verifiedUsername, 'Alpha_Shop');

    // 2b. Bad draft cookie on an ALREADY connected account preserves 'connected' status & untouched vault cookie
    await assert.rejects(
      () => coordinator.saveCookieForAccount('v2:channel-01', { cookieInput: 'SPC_EC=wrong-ec; SPC_ST=s1', revision: 2 }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'ACCOUNT_MISMATCH',
    );
    assert.equal(store.account('v2:channel-01')?.sessionStatus, 'connected', 'Bad draft cookie must not clobber valid saved session status');
    assert.equal(await vault.readCookie('v2:channel-01'), 'SPC_EC=alpha-ec; SPC_ST=s1');

    // 2c. Concurrent revision conflict on save/delete rolls back / preserves valid vault cookie
    await assert.rejects(
      () => coordinator.deleteCookieForAccount('v2:channel-01', 999),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'REVISION_CONFLICT',
    );
    assert.equal(await vault.readCookie('v2:channel-01'), 'SPC_EC=alpha-ec; SPC_ST=s1', 'Stale-revision delete must never erase vault blob');

    // 3. Reject duplicate shopee_affiliate_id on channel-02 (even with confirmUsername)
    await assert.rejects(
      () => coordinator.saveCookieForAccount('v2:channel-02', { cookieInput: 'SPC_EC=alpha-ec; SPC_ST=s1', revision: 1, confirmUsername: 'alpha_shop' }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'DUPLICATE_AFFILIATE_ACCOUNT',
    );

    // 4. Require confirmUsername for unbound V2 channel-02, then accept on confirmation
    await assert.rejects(
      () => coordinator.saveCookieForAccount('v2:channel-02', { cookieInput: 'SPC_EC=beta-ec; SPC_ST=s2', revision: 1 }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'USERNAME_CONFIRMATION_REQUIRED',
    );
    const saved2 = await coordinator.saveCookieForAccount('v2:channel-02', { cookieInput: 'SPC_EC=beta-ec; SPC_ST=s2', revision: 1, confirmUsername: '@beta_shop' });
    assert.equal(saved2.account.sessionStatus, 'connected');

    // 5. Serial multi-account sync: initial sync pulls 30 days & never overlaps accounts
    events.length = 0;
    recordedRanges.length = 0;
    const op1 = coordinator.startSync();
    assert.equal(op1.status, 'RUNNING');
    assert.throws(() => coordinator.startSync(), /SYNC_ALREADY_RUNNING|กำลังซิงก์/);
    await coordinator.waitForIdle();
    const done1 = coordinator.getOperation(op1.operationId)!;
    assert.equal(done1.status, 'COMPLETED');
    assert.equal(jitterCalls, 1, 'Jitter runs strictly between account 1 and account 2');
    assert.deepEqual(events, ['start:alpha-ec', 'end:alpha-ec', 'start:beta-ec', 'end:beta-ec'], 'Accounts must sync strictly serially without overlap');
    assert.deepEqual(recordedRanges.map(r => r.days), [30, 30], 'First sync must pull 30 days');

    // 6. Routine second sync pulls 14 days
    recordedRanges.length = 0;
    coordinator.startSync();
    await coordinator.waitForIdle();
    assert.deepEqual(recordedRanges.map(r => r.days), [14, 14], 'Routine refresh must pull 14 days');

    // 6b. Mid-sync EXPIRED on account 1 stops account 1 with 0 retries AND still completes account 2
    delete profilesByCookie['alpha-ec'];
    events.length = 0;
    const partialOp = coordinator.startSync({ lookbackDays: 7 });
    await coordinator.waitForIdle();
    const partialDone = coordinator.getOperation(partialOp.operationId)!;
    assert.equal(partialDone.status, 'COMPLETED_WITH_ERRORS');
    assert.equal(partialDone.accounts.find(a => a.affiliateAccountId === 'v2:channel-01')?.state, 'EXPIRED');
    assert.equal(partialDone.accounts.find(a => a.affiliateAccountId === 'v2:channel-02')?.state, 'DONE');
    assert.equal(store.account('v2:channel-01')?.sessionStatus, 'expired');
    assert.equal(store.account('v2:channel-02')?.sessionStatus, 'connected');
    assert.deepEqual(events, ['start:beta-ec', 'end:beta-ec']);
    profilesByCookie['alpha-ec'] = { affiliate_id: 'aff-alpha', user_id: 'u-1', shopee_user_name: 'Alpha_Shop' };

    // 7. Scheduler guards: default OFF, 00:00-00:30 block, scanState.busy deferral, once-per-Bangkok-day
    assert.equal(coordinator.evaluateScheduledTick().reason, 'disabled');
    store.putSettings(1, { autoSyncEnabled: true, autoSyncTimeIct: '06:30' });

    currentClock = new Date('2026-11-21T00:15:00+07:00');
    assert.equal(coordinator.evaluateScheduledTick().reason, 'collector-scan-window');

    currentClock = new Date('2026-11-21T06:00:00+07:00');
    assert.equal(coordinator.evaluateScheduledTick().reason, 'before-scheduled-time');

    currentClock = new Date('2026-11-21T06:35:00+07:00');
    scanBusy = true;
    assert.equal(coordinator.evaluateScheduledTick().reason, 'scan-busy');

    scanBusy = false;
    const tick = coordinator.evaluateScheduledTick();
    assert.equal(tick.triggered, true);
    await coordinator.waitForIdle();
    assert.equal(coordinator.evaluateScheduledTick().reason, 'already-ran-today');

    coordinator.stopScheduler();
  } finally {
    db.close();
    f.close();
  }
});

test('saveCookieForAccount rolls back encrypted vault blob on concurrent DB revision conflict', async () => {
  const f = contentFixture();
  const db = openAffiliateDatabase(f.root);
  try {
    const ch1 = f.store.channel('channel-01')!;
    f.store.putChannel({ ...ch1, publishingAccountId: 'race_user', revision: ch1.revision + 1 });
    const store = new AffiliateStore(db);
    const vault = new AffiliateCookieVault(f.root, { backend: memoryVaultBackend() });
    const nowIso = '2026-11-21T05:00:00.000Z';
    store.upsertV2ChannelAccount({ affiliateAccountId: 'v2:channel-01', channelId: 'channel-01', displayLabel: 'Race Ch', archived: false, nowIso });
    await vault.saveCookie('v2:channel-01', 'SPC_EC=original-valid; SPC_ST=original-valid');
    store.recordCookieVerified({
      affiliateAccountId: 'v2:channel-01', expectedRevision: 1, shopeeAffiliateId: 'aff-race', shopeeUserId: 'u-r',
      verifiedUsername: 'race_user', cookieSha256Prefix: '1234567890ab', checkoutCapMicro: null, nowIso,
    });

    const client = new ShopeeAffiliateClient({
      pageDelayMs: () => 0,
      fetchImpl: async () => {
        // Simulate concurrent writer bumping revision while Shopee profile check is in flight
        if (store.account('v2:channel-01')?.revision === 2) {
          store.db.prepare('UPDATE affiliate_accounts SET revision = 3 WHERE affiliate_account_id = ?').run('v2:channel-01');
        }
        return jsonResponse({ code: 0, data: { affiliate_id: 'aff-race', user_id: 'u-r', shopee_user_name: 'race_user' } });
      },
    });
    const coordinator = new AffiliateSyncCoordinator({ store, vault, client, contentStore: f.store, accountJitterMs: () => 0 });
    await assert.rejects(
      () => coordinator.saveCookieForAccount('v2:channel-01', { cookieInput: 'SPC_EC=conflicting-new; SPC_ST=conflicting-new', revision: 2 }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'REVISION_CONFLICT',
    );
    assert.equal(await vault.readCookie('v2:channel-01'), 'SPC_EC=original-valid; SPC_ST=original-valid', 'Vault blob must roll back to prior valid cookie on DB conflict');
  } finally {
    db.close();
    f.close();
  }
});
