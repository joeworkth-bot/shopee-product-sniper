import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApiServer } from '../src/api/server.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';

const TOKEN = 'scout-api-test-token-value-1234567890';
const AUTH = { authorization: `Bearer ${TOKEN}` };

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'v2-scout-api-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore EPERM */ }
    });
}

test('createApiServer without contentRoot exposes clean 503 fallback on /api/v1/scouts routes', async () => {
  const db = openDatabase(':memory:');
  const repos = createRepositories(db);
  const api = createApiServer({
    db,
    repos,
    token: TOKEN,
    allowedOrigins: [],
    commands: { scan: () => 'ok', pause: () => 'ok', resume: () => 'ok' },
  });
  try {
    await api.ready();
    const res = await api.inject({ method: 'GET', url: '/api/v1/scouts', headers: AUTH });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error, 'scout-storage-unavailable');

    const postRes = await api.inject({ method: 'POST', url: '/api/v1/scouts', headers: AUTH, payload: {} });
    assert.equal(postRes.statusCode, 503);
  } finally {
    await api.close();
    db.close();
  }
});

test('Scout API handles CRUD, reorder, encrypted proxy masking, 409 monetization block, 256KiB idempotent cookie upload, profile launch, Telegram alerts, and #issues readback', async () => {
  await withTempDir(async dir => {
    const db = openDatabase(join(dir, 'runtime.sqlite'));
    const repos = createRepositories(db);
    const mem = new Map<string, Buffer>();
    const toastCalls: string[] = [];
    const tgCalls: Array<{ chatId: string; text: string }> = [];
    const launched: string[][] = [];
    let profileUsername = 'monetization_vip_channel';

    const api = createApiServer({
      db,
      repos,
      contentRoot: dir,
      token: TOKEN,
      allowedOrigins: [],
      commands: { scan: () => 'ok', pause: () => 'ok', resume: () => 'ok' },
      scout: {
        dpapiBackend: {
          async encryptToFile(path, plaintext) { mem.set(path, Buffer.from(plaintext)); },
          async decryptFromFile(path) { return mem.get(path) ? Buffer.from(mem.get(path)!) : null; },
          async deleteFile(path) { mem.delete(path); },
        },
        monetizationIdentities: () => ({
          usernames: new Set(['monetization_vip_channel']),
          userIds: new Set(['10001']),
          affiliateIds: new Set(['20001']),
        }),
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('/api/v3/user/profile')) {
            return new Response(JSON.stringify({
              code: 0,
              data: {
                affiliate_id: profileUsername === 'monetization_vip_channel' ? '20001' : '55009911',
                user_id: profileUsername === 'monetization_vip_channel' ? '10001' : '66009911',
                shopee_user_name: profileUsername,
                region: 'TH',
              },
            }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
        sendWindows: async msg => { toastCalls.push(msg); },
        sendTelegram: async input => { tgCalls.push({ chatId: input.chatId, text: input.text }); },
        launchChrome: async (_exe, args) => { launched.push(args); return 7777; },
      },
    });

    try {
      await api.ready();

      // 1. Create two Scouts.
      const c1 = await api.inject({
        method: 'POST',
        url: '/api/v1/scouts',
        headers: AUTH,
        payload: { scoutId: 'scout-01', label: 'Scout Primary', authMode: 'dpapi_cookie' },
      });
      assert.equal(c1.statusCode, 201);
      const scout1 = c1.json().scout;

      const c2 = await api.inject({
        method: 'POST',
        url: '/api/v1/scouts',
        headers: AUTH,
        payload: { scoutId: 'scout-02', label: 'Scout Backup', authMode: 'browser_profile' },
      });
      assert.equal(c2.statusCode, 201);

      // 2. Reorder priority.
      const reorder = await api.inject({
        method: 'POST',
        url: '/api/v1/scouts/reorder',
        headers: AUTH,
        payload: { orderedIds: ['scout-02', 'scout-01'] },
      });
      assert.equal(reorder.statusCode, 200);
      assert.deepEqual(reorder.json().scouts.map((s: { scoutId: string }) => s.scoutId), ['scout-02', 'scout-01']);

      // 3. Save optional encrypted proxy -> raw password never returned or stored in SQLite.
      const latest1 = reorder.json().scouts.find((s: { scoutId: string }) => s.scoutId === 'scout-01');
      const proxyRes = await api.inject({
        method: 'PATCH',
        url: '/api/v1/scouts/scout-01',
        headers: AUTH,
        payload: { revision: latest1.revision, proxyUrl: 'socks5://myuser:topSecretProxyPW@203.0.113.88:1080' },
      });
      assert.equal(proxyRes.statusCode, 200);
      assert.equal(proxyRes.json().scout.proxyConfigured, true);
      assert.equal(proxyRes.json().scout.proxyScheme, 'socks5');
      assert.equal(proxyRes.json().scout.proxyHostMasked, '203.0.113.***:1080');
      assert.equal(proxyRes.body.includes('topSecretProxyPW'), false);
      const dbRaw = JSON.stringify(db.prepare('SELECT * FROM scout_accounts WHERE scout_id = ?').get('scout-01'));
      assert.equal(dbRaw.includes('topSecretProxyPW'), false);

      // 4. Attempting to upload monetization account cookie fails with 409 MONETIZATION_ACCOUNT_FORBIDDEN!
      const revForCookie = proxyRes.json().scout.revision;
      const blockedRes = await api.inject({
        method: 'POST',
        url: '/api/v1/scouts/scout-01/cookie',
        headers: { ...AUTH, 'idempotency-key': 'scout-cookie-blocked-1' },
        payload: { revision: revForCookie, cookieInput: 'SPC_EC=secret-ec-val; SPC_ST=secret-st-val' },
      });
      assert.equal(blockedRes.statusCode, 409);
      assert.equal(blockedRes.json().error, 'MONETIZATION_ACCOUNT_FORBIDDEN');

      // 5. Large valid secondary Scout cookie (~50 KiB JSON exceeding default 32 KiB body limit) succeeds & supports idempotent replay!
      profileUsername = 'clean_secondary_scout';
      const largeCookieJson = JSON.stringify([
        { name: 'SPC_EC', value: 'clean-ec-value', domain: '.shopee.co.th' },
        { name: 'SPC_ST', value: 'clean-st-value', domain: '.shopee.co.th' },
        ...Array.from({ length: 600 }, (_, i) => ({ name: `_ga_junk_${i}`, value: 'x'.repeat(50), domain: '.shopee.co.th' })),
      ]);
      assert.ok(Buffer.byteLength(largeCookieJson, 'utf8') > 40_000);
      const okCookieRes = await api.inject({
        method: 'POST',
        url: '/api/v1/scouts/scout-01/cookie',
        headers: { ...AUTH, 'idempotency-key': 'scout-cookie-save-1' },
        payload: { revision: revForCookie, cookieInput: largeCookieJson },
      });
      assert.equal(okCookieRes.statusCode, 200, okCookieRes.body);
      assert.equal(okCookieRes.json().scout.status, 'READY');
      assert.equal(okCookieRes.json().scout.verifiedUsername, 'clean_secondary_scout');
      assert.equal(okCookieRes.body.includes('clean-ec-value'), false);

      // Same idempotency key + same body replays cleanly.
      const replayRes = await api.inject({
        method: 'POST',
        url: '/api/v1/scouts/scout-01/cookie',
        headers: { ...AUTH, 'idempotency-key': 'scout-cookie-save-1' },
        payload: { revision: revForCookie, cookieInput: largeCookieJson },
      });
      assert.equal(replayRes.statusCode, 200);
      assert.equal(replayRes.json().scout.verifiedUsername, 'clean_secondary_scout');

      // 6. Open isolated Chrome profile endpoint.
      const openRes = await api.inject({ method: 'POST', url: '/api/v1/scouts/scout-02/open-profile', headers: AUTH });
      assert.equal(openRes.statusCode, 200);
      assert.equal(openRes.json().pid, 7777);
      assert.equal(launched.length, 1);

      // 7. Save Telegram config (encrypted) + enable + test send!
      const tgToken = '112233445:TestTelegramSecretTokenValue123456';
      const saveTg = await api.inject({
        method: 'POST',
        url: '/api/v1/scouts/notifications/telegram',
        headers: { ...AUTH, 'idempotency-key': 'save-telegram-1' },
        payload: { botToken: tgToken, chatId: '-100555666777' },
      });
      assert.equal(saveTg.statusCode, 200);
      assert.equal(saveTg.json().settings.telegramConfigured, true);
      assert.equal(saveTg.json().settings.telegramChatIdMasked, '***6777');
      assert.equal(saveTg.body.includes(tgToken), false);

      const patchNotif = await api.inject({
        method: 'PATCH',
        url: '/api/v1/scouts/notifications',
        headers: AUTH,
        payload: {
          revision: saveTg.json().settings.revision,
          windowsToastEnabled: true,
          telegramEnabled: true,
          notifyOnScoutCaptcha: true,
          notifyOnAllExhausted: true,
          notifyOnNewProducts: true,
        },
      });
      assert.equal(patchNotif.statusCode, 200);

      const testSend = await api.inject({ method: 'POST', url: '/api/v1/scouts/notifications/test', headers: AUTH });
      assert.equal(testSend.statusCode, 200);
      assert.equal(testSend.json().alert.windowsStatus, 'SENT');
      assert.equal(testSend.json().alert.telegramStatus, 'SENT');
      assert.equal(toastCalls.length, 1);
      assert.equal(tgCalls.length, 1);

      // 8. Delete Scout cookie preserves identity history & transitions to DISABLED.
      const delCookie = await api.inject({
        method: 'DELETE',
        url: '/api/v1/scouts/scout-01/cookie',
        headers: AUTH,
        payload: { revision: okCookieRes.json().scout.revision },
      });
      assert.equal(delCookie.statusCode, 200);
      assert.equal(delCookie.json().scout.cookieConfigured, false);
      assert.equal(delCookie.json().scout.status, 'DISABLED');
      assert.equal(delCookie.json().scout.verifiedUsername, 'clean_secondary_scout');

      // 9. Quarantined Scout appears immediately in /api/v1/workspace/summary (#issues).
      db.prepare("UPDATE scout_accounts SET status = 'CAPTCHA_REQUIRED', captcha_store_key = 'havaianas' WHERE scout_id = 'scout-02'").run();
      const summary = await api.inject({ method: 'GET', url: '/api/v1/workspace/summary', headers: AUTH });
      assert.equal(summary.statusCode, 200);
      const issues = summary.json().issues as Array<{ id: string; href: string; priority?: string }>;
      assert.ok(issues.some(i => i.id === 'scout:scout-02' && i.href === '#scan/scouts' && i.priority === 'urgent'));
    } finally {
      await api.close();
      db.close();
    }
  });
});
