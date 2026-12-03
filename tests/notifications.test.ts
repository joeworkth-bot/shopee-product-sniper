import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { parseProxyUrl, ScoutError } from '../src/scout/contracts.js';
import { ScoutSecretVault } from '../src/scout/vault.js';
import { ScoutAlertDispatcher, sendTelegramMessage } from '../src/core/notifications.js';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'v2-scout-notif-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore EPERM on Windows */ }
    });
}

test('parseProxyUrl validates supported schemes, masks credentials/IPv4, and rejects bad inputs', () => {
  const ipProxy = parseProxyUrl('socks5://user123:superSecretPass@203.0.113.42:1080');
  assert.equal(ipProxy.scheme, 'socks5');
  assert.equal(ipProxy.hostMasked, '203.0.113.***:1080');
  assert.equal(ipProxy.hostMasked.includes('superSecretPass'), false);
  assert.equal(ipProxy.hostMasked.includes('user123'), false);

  const hostProxy = parseProxyUrl('https://alice:pw@proxy.example.com:8443/');
  assert.equal(hostProxy.scheme, 'https');
  assert.equal(hostProxy.hostMasked, 'proxy.example.com:8443');

  assert.throws(() => parseProxyUrl('ftp://203.0.113.42:21'), (err: unknown) => err instanceof ScoutError && err.status === 400);
  assert.throws(() => parseProxyUrl('http://proxy.example.com:8080/evil'), (err: unknown) => err instanceof ScoutError && err.status === 400);
  assert.throws(() => parseProxyUrl('http://proxy.example.com\nX-Inject: 1'), (err: unknown) => err instanceof ScoutError && err.status === 400);
});

test('ScoutSecretVault encrypts Scout cookies, proxies, and Telegram tokens via real Windows DPAPI with atomic rollback', async () => {
  await withTempDir(async dir => {
    const vault = new ScoutSecretVault(dir);
    const cookieHeader = 'SPC_EC=scout-secret-ec-token; SPC_ST=scout-secret-st-token';
    const proxyUrl = 'socks5://scoutuser:proxyTopSecret99@198.51.100.25:1080';

    await vault.saveScoutSecretsWithCommit('scout-01', { cookieHeader, csrfToken: 'csrf-xyz', proxyUrl }, () => 'ok');
    const scoutBlob = vault.scoutBlobPath('scout-01');
    assert.equal(existsSync(scoutBlob), true);
    const rawOnDisk = readFileSync(scoutBlob).toString('utf8');
    assert.equal(rawOnDisk.includes('scout-secret-ec-token'), false);
    assert.equal(rawOnDisk.includes('proxyTopSecret99'), false);

    const decrypted = await vault.readScoutSecrets('scout-01');
    assert.deepEqual(decrypted, { cookieHeader, csrfToken: 'csrf-xyz', proxyUrl });

    // Rollback on DB commit failure restores prior encrypted blob cleanly.
    await assert.rejects(
      vault.saveScoutSecretsWithCommit('scout-01', { cookieHeader: 'SPC_EC=new-ec; SPC_ST=new-st' }, () => {
        throw new Error('simulated-db-conflict');
      }),
      /simulated-db-conflict/,
    );
    const afterRollback = await vault.readScoutSecrets('scout-01');
    assert.equal(afterRollback?.cookieHeader, cookieHeader);
    assert.equal(afterRollback?.proxyUrl, proxyUrl);

    // Telegram DPAPI round-trip + zero plaintext on disk.
    const tgToken = '123456789:ABCdefGHIjklMNOpqrsTUVwxyz12345';
    const tgChatId = '-1009876543210';
    await vault.saveTelegramSecretsWithCommit({ botToken: tgToken, chatId: tgChatId }, () => true);
    const tgDisk = readFileSync(vault.telegramBlobPath()).toString('utf8');
    assert.equal(tgDisk.includes(tgToken), false);
    assert.equal(tgDisk.includes(tgChatId), false);
    assert.deepEqual(await vault.readTelegramSecrets(), { botToken: tgToken, chatId: tgChatId });

    await vault.deleteTelegramSecretsWithCommit(() => true);
    assert.equal(vault.hasTelegramSecrets(), false);
    assert.equal(await vault.readTelegramSecrets(), null);
  });
});

test('ScoutAlertDispatcher sends Windows Toast and Telegram alerts, redacts bot tokens on error, and resolves alerts', async () => {
  await withTempDir(async dir => {
    const db = openDatabase(join(dir, 'runtime.sqlite'));
    try {
      const repos = createRepositories(db);
      const mem = new Map<string, Buffer>();
      const vault = new ScoutSecretVault(dir, {
        backend: {
          async encryptToFile(path, plaintext) { mem.set(path, Buffer.from(plaintext)); },
          async decryptFromFile(path) { return mem.get(path) ? Buffer.from(mem.get(path)!) : null; },
          async deleteFile(path) { mem.delete(path); },
        },
      });
      const toastMessages: string[] = [];
      const tgRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        tgRequests.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
      }) as typeof fetch;

      const dispatcher = new ScoutAlertDispatcher(db, repos, {
        vault,
        sendWindows: async msg => { toastMessages.push(msg); },
        fetchImpl: mockFetch,
      });

      const token = '987654321:SecretTelegramBotTokenValue123456';
      const saved = await dispatcher.saveTelegramConfig({ botToken: token, chatId: '5512349876' });
      assert.equal(saved.telegramConfigured, true);
      assert.equal(saved.telegramChatIdMasked, '***9876');
      assert.equal(JSON.stringify(saved).includes(token), false);

      const updated = dispatcher.updateSettings(saved.revision, {
        windowsToastEnabled: true,
        telegramEnabled: true,
        notifyOnScoutCaptcha: true,
        notifyOnAllExhausted: true,
        notifyOnNewProducts: true,
      });
      assert.equal(updated.telegramEnabled, true);

      const alert = await dispatcher.dispatch({
        kind: 'scout_captcha',
        severity: 'warning',
        scoutId: 'scout-01',
        title: 'บัญชีสแกน Scout-01 ติด CAPTCHA',
        message: 'สลับไปใช้ Scout-02 อัตโนมัติแล้ว',
      });
      assert.equal(alert.windowsStatus, 'SENT');
      assert.equal(alert.telegramStatus, 'SENT');
      assert.equal(toastMessages.length, 1);
      assert.equal(tgRequests.length, 1);
      assert.equal(tgRequests[0]!.url, `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`);
      assert.equal(tgRequests[0]!.body.chat_id, '5512349876');

      // Token redaction on Telegram error.
      await assert.rejects(
        sendTelegramMessage({
          botToken: token,
          chatId: '5512349876',
          text: 'test',
          fetchImpl: (async () => { throw new Error(`network fail calling https://api.telegram.org/bot${token}/sendMessage`); }) as typeof fetch,
        }),
        err => err instanceof Error && !err.message.includes(token) && err.message.includes('[REDACTED]'),
      );

      // Resolving scout alerts acknowledges active warning/urgent alerts for that scout.
      assert.equal(dispatcher.activeUrgentAlerts().length, 1);
      dispatcher.resolveScoutAlerts('scout-01');
      assert.equal(dispatcher.activeUrgentAlerts().length, 0);
    } finally {
      db.close();
    }
  });
});
