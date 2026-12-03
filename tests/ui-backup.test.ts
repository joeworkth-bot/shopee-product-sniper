import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { createApiServer } from '../src/api/server.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { createBackup } from '../src/backup/backup.js';
import { runRuntimeHost } from '../src/runtime/host.js';
import { configSchema } from '../src/contracts.js';
import type { RuntimeIdentity } from '../src/runtime/jobs.js';
import { runtimeCommand } from '../src/runtime/launcher.js';

test('backup UI creates and lists only validated backups, previews cleanup, and requests maintenance without auto-Resume', {timeout: 90_000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-ui-backup-')); const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db); repos.stores.create({key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 10, traits: []});
  const token = 'b'.repeat(64); let restored: string | null = null; let resumeCalls = 0;
  const api = createApiServer({db, repos, token, allowedOrigins: ['http://127.0.0.1:5175'], commands: {
    scan: () => 'queued', pause: () => 'paused', resume: () => {resumeCalls++; return 'resumed';},
    restore: backupId => {restored = backupId; return 'stopping-for-restore';},
  }});
  let vite: Awaited<ReturnType<typeof createServer>> | undefined; let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    mkdirSync(join(dir, 'backups', 'invalid-folder'), {recursive: true});
    mkdirSync(join(dir, 'diagnostics', 'logs'), {recursive: true}); const oldLog = join(dir, 'diagnostics', 'logs', 'old.log');
    writeFileSync(oldLog, 'old'); const old = new Date('2026-01-01T00:00:00Z'); (await import('node:fs')).utimesSync(oldLog, old, old);
    const address = await api.listen({host: '127.0.0.1', port: 0});
    vite = await createServer({configFile: resolve('ui/vite.config.ts'), logLevel: 'silent', server: {port: 5175, strictPort: true}}); await vite.listen();
    browser = await chromium.launch({headless: true}); const page = await browser.newPage(); await page.goto('http://127.0.0.1:5175/#settings/backup');
    await page.getByLabel('API URL').fill(address); await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token); await page.getByRole('button', {name: 'เชื่อมต่อ'}).click();
    const panel = page.getByLabel('สำรองและกู้คืนข้อมูลสแกนและคัดสินค้า',{exact:true}); await panel.getByRole('button', {name: 'สำรองข้อมูลตอนนี้'}).waitFor();
    await panel.getByRole('button', {name: 'สำรองข้อมูลตอนนี้'}).click();
    await panel.getByText(/สร้าง backup [0-9a-f-]+ แล้ว/).waitFor();
    await panel.getByText(/พบไฟล์ backup ที่ validation ไม่ผ่าน 1 รายการ/).waitFor();
    const backupId = (await panel.locator('.manifest-card code').innerText()).trim();
    assert.match(backupId, /^[0-9a-f-]{36}$/); assert.ok(existsSync(join(dir, 'backups', backupId, 'manifest.json')));
    await panel.getByLabel('ยืนยัน Backup ID').fill('wrong');
    assert.equal(await panel.getByRole('button', {name: 'หยุดระบบเพื่อแทนที่ข้อมูลสแกนจากชุดสำรอง'}).isDisabled(), true);
    await panel.getByLabel('ยืนยัน Backup ID').fill(backupId);
    await panel.getByRole('button', {name: 'หยุดระบบเพื่อแทนที่ข้อมูลสแกนจากชุดสำรอง'}).click();
    await panel.getByText('Host กำลังหยุดเพื่อ Restore').waitFor();
    assert.equal(restored, backupId); assert.equal(resumeCalls, 0);
    assert.match(await panel.innerText(), /ไม่ Resume หรือเริ่ม Host เอง/);
    assert.ok(existsSync(oldLog), 'restore request must not run diagnostic cleanup');
  } finally { await browser?.close(); await vite?.close(); await api.close(); db.close(); rmSync(dir, {recursive: true, force: true}); }
});

test('Host restore request durably stops API/worker before dispatch and cannot auto-relaunch', {timeout: 20_000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-host-restore-ui-')); const databasePath = join(dir, 'runtime.sqlite');
  const seed = openDatabase(databasePath); const repos = createRepositories(seed);
  const config = configSchema.parse({schemaVersion: 1, scheduleHours: [0], stores: [{key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 1, traits: []}]});
  repos.stores.create({...config.stores[0]!, shopId: config.stores[0]!.shopId ?? null});
  const backup = await createBackup(seed, join(dir, 'backups')); seed.close();
  const worker = join(dir, 'worker.mjs'); writeFileSync(worker, `process.on('message',()=>{});setInterval(()=>{},1000);`);
  const identity: RuntimeIdentity = {configHash: 'config', candidateId: 'candidate', sourceHash: 'source', buildHash: 'build', policyHash: 'policy', accountRef: 'account', profileRef: 'profile', sessionEpoch: 'epoch'};
  const token = 'r'.repeat(64); let address = ''; let launched = ''; let announce!: (value: string) => void;
  const listening = new Promise<string>(resolvePromise => {announce = resolvePromise;});
  const host = runRuntimeHost({stateDir: dir, databasePath, config, identity, extensionId: 'fixture', secretHex: '0'.repeat(64),
    profileOwnerDir: join(dir, 'profile'), legacyDataDir: join(dir, 'poc'), workerPath: worker,
    api: {token, port: 0, allowedOrigins: []}, onApiListening: value => {address = value; announce(value);}, launchRestore: id => {launched = id;} });
  try {
    await listening; const response = await fetch(`${address}/api/v1/restores`, {method: 'POST', headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
      body: JSON.stringify({backupId: backup.manifest.backupId, confirmation: backup.manifest.backupId})});
    assert.equal(response.status, 202); assert.deepEqual(await response.json(), {state: 'stopping-for-restore', backupId: backup.manifest.backupId, maintenance: true, autoResume: false});
    await host; assert.equal(launched, backup.manifest.backupId);
    assert.ok(existsSync(join(dir, '.runtime-stop'))); assert.ok(existsSync(join(dir, '.runtime-restore-request.json')));
    assert.equal(existsSync(join(dir, '.runtime-host-owner.json')), false); assert.equal(existsSync(join(dir, '.runtime-worker-owner.json')), false);
    await assert.rejects(fetch(`${address}/api/v1/status`, {headers: {authorization: `Bearer ${token}`}}));
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('pending restore request fences explicit start before config or identity loading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-pending-restore-'));
  try {
    const backupId = '11111111-1111-4111-8111-111111111111';
    writeFileSync(join(dir, '.runtime-restore-request.json'), JSON.stringify({backupId}));
    writeFileSync(join(dir, '.runtime-stop'), 'stop');
    await assert.rejects(runtimeCommand(['start', dir, join(dir, 'missing-config.json'), join(dir, 'missing-identity.json')]), /Pending restore request/);
    assert.ok(existsSync(join(dir, '.runtime-stop'))); assert.ok(existsSync(join(dir, '.runtime-restore-request.json')));
    await assert.rejects(runtimeCommand(['restore-cancel', dir, backupId, '22222222-2222-4222-8222-222222222222']), /exact backup UUID twice/);
    assert.match(await runtimeCommand(['restore-cancel', dir, backupId, backupId]), /cancelled/);
    assert.equal(existsSync(join(dir, '.runtime-restore-request.json')), false); assert.ok(existsSync(join(dir, '.runtime-stop')));
    writeFileSync(join(dir, '.runtime-restore-request.json'), JSON.stringify({backupId}));
    renameSync(join(dir, '.runtime-restore-request.json'), join(dir, '.runtime-restore-request.claimed.json'));
    await assert.rejects(runtimeCommand(['restore-cancel', dir, backupId, backupId]), /claimed/);
    await assert.rejects(runtimeCommand(['start', dir, join(dir, 'missing-config.json'), join(dir, 'missing-identity.json')]), /Pending restore request/);
    const exited = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'});
    assert.equal(exited.status, 0); const helperOwner = join(dir, '.runtime-restore-helper-owner.json');
    writeFileSync(helperOwner, JSON.stringify({pid: Number(exited.stdout), token: 'dead-helper'}));
    const old = new Date(Date.now() - 5000); utimesSync(helperOwner, old, old);
    assert.match(await runtimeCommand(['restore-claim-recover', dir, backupId, backupId]), /returned to pending/);
    assert.ok(existsSync(join(dir, '.runtime-restore-request.json'))); assert.equal(existsSync(join(dir, '.runtime-restore-request.claimed.json')), false);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('restore request does bounded metadata checks and defers full checksum validation until owners stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-restore-deferred-validation-')); const db = openDatabase(join(dir, 'runtime.sqlite'));
  const repos = createRepositories(db); const token = 'd'.repeat(64); let requested = '';
  const api = createApiServer({db, repos, token, allowedOrigins: [], commands: {
    scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed', restore: id => {requested = id; return 'stopping-for-restore';},
  }});
  try {
    const backup = await createBackup(db, join(dir, 'backups')); const snapshot = join(backup.directory, backup.manifest.database);
    const bytes = readFileSync(snapshot); bytes[100] = (bytes[100]! + 1) % 256; writeFileSync(snapshot, bytes);
    const address = await api.listen({host: '127.0.0.1', port: 0});
    const response = await fetch(`${address}/api/v1/restores`, {method: 'POST', headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
      body: JSON.stringify({backupId: backup.manifest.backupId, confirmation: backup.manifest.backupId})});
    assert.equal(response.status, 202); assert.equal(requested, backup.manifest.backupId);
  } finally { await api.close(); db.close(); rmSync(dir, {recursive: true, force: true}); }
});

test('Windows operations guide uses current executable commands and names every recovery boundary', () => {
  const guide = readFileSync(resolve('docs/OPERATIONS.md'), 'utf8');
  for (const command of ['runtime/launcher.js start', 'runtime/launcher.js stop', 'runtime/launcher.js status',
    'runtime/launcher.js resume', 'runtime/launcher.js restore ', 'runtime/launcher.js restore-recover',
    'runtime/launcher.js restore-resume', 'runtime/launcher.js restore-cancel', 'runtime/launcher.js restore-claim-recover',
    '/api/v1/backups', '/api/v1/restores', '/api/v1/diagnostics/retention'])
    assert.ok(guide.includes(command), `missing operating command: ${command}`);
  for (const required of ['C:\\Users\\PC Studio\\Documents\\ChatGPT\\Shopee Product Sniper\\v2',
    'V2_API_TOKEN', 'V2_EXTENSION_ID', 'V2_EXTENSION_SECRET_HEX', 'V2_PROFILE_OWNER_DIR', 'V2_POC_DATA_DIR',
    'ไม่ Resume และไม่ start เอง', 'restore-operations', '14 วัน', '1 GB', 'V2_FULL_TRACE']) assert.ok(guide.includes(required), required);
  assert.doesNotMatch(guide, /<(?:STATE|BACKUP|TOKEN|PATH|TODO)[^>]*>/i);
});
