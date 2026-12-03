import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RestartLedger, readWatchdogState, watchdogBudget } from '../src/runtime/watchdog-state.js';
import { HeartbeatClock, stopRequested } from '../src/runtime/supervisor.js';
import { assertExistingDatabase, assertProfileMapping, assertAutostartRefreshStopped } from '../src/runtime/autostart.js';
import { runtimeCommand } from '../src/runtime/launcher.js';
import { acquireLock } from '../src/files.js';
import { openDatabase } from '../src/storage/database.js';
import { runRuntimeHost, type HostOptions } from '../src/runtime/host.js';

test('prepared installation refresh requires Stop and drained owners and refuses every restore boundary without changing budget', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-auto-refresh-'));
  try {
    const ledger = new RestartLedger(dir); ledger.begin(); ledger.finish('restart-budget-exhausted');
    assert.throws(() => assertAutostartRefreshStopped(dir), /Explicit Stop/);
    writeFileSync(join(dir, '.runtime-stop'), 'preserve');
    for (const marker of ['.runtime-maintenance.json', '.runtime-restore-request.json', '.runtime-restore-request.claimed.json']) {
      writeFileSync(join(dir, marker), 'preserve');
      assert.throws(() => assertAutostartRefreshStopped(dir), /maintenance\/restore/);
      assert.equal(existsSync(join(dir, marker)), true); rmSync(join(dir, marker));
    }
    for (const name of ['.runtime-supervisor-owner.json', '.runtime-host-owner.json', '.runtime-worker-owner.json', '.runtime-restore-helper-owner.json']) {
      const release = acquireLock(dir, name);
      try { assert.throws(() => assertAutostartRefreshStopped(dir), /Drain/); } finally { release(); }
    }
    assertAutostartRefreshStopped(dir);
    assert.equal(existsSync(join(dir, '.runtime-stop')), true);
    assert.equal(readWatchdogState(dir).blockedReason, 'restart-budget-exhausted');
    assert.equal(existsSync(join(dir, 'runtime.sqlite')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('durable restart cap survives new supervisors, reboot simulation, elapsed hour; only checked Start resets exhaustion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-watchdog-ledger-')); let now = Date.now();
  try {
    const first = new RestartLedger(dir, 3, 3_600_000, () => now); first.begin();
    const restarted = new RestartLedger(dir, 3, 3_600_000, () => now); restarted.begin();
    assert.equal(restarted.state.restarts.length, 1);
    restarted.consume(); restarted.consume(); assert.throws(() => restarted.consume(), /budget exhausted/);
    now += 4_000_000;
    const reboot = new RestartLedger(dir, 3, 3_600_000, () => now);
    assert.throws(() => reboot.begin(), /paused/);
    assert.equal(reboot.state.exhausted, true);
    reboot.resetAfterCheckedStart(); reboot.begin(); assert.equal(reboot.state.restarts.length, 0); reboot.finish();
    assert.equal(readWatchdogState(dir).run?.active, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('malformed ledger and backwards clock fail closed rather than replenishing restart budget', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-watchdog-corrupt-'));
  try {
    writeFileSync(join(dir, 'watchdog-state.local.json'), '{truncated');
    assert.throws(() => new RestartLedger(dir), /Unreadable/); assert.equal(watchdogBudget(dir).exhausted, true);
    rmSync(join(dir, 'watchdog-state.local.json'));
    let now = Date.now(); const ledger = new RestartLedger(dir, 3, 3_600_000, () => now); ledger.begin();
    now -= 60_000; assert.throws(() => ledger.consume(), /clock-rollback/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('heartbeat ignores scheduled idle and grants startup and sleep/resume readiness grace', () => {
  const clock = new HeartbeatClock(60_000, 120_000, 120_000, 0);
  for (let at = 1000; at <= 120_000; at += 1000) assert.equal(clock.expired(at), false);
  assert.equal(clock.expired(121_000), true);
  assert.equal(clock.expired(300_000), false, 'sleep gap starts fresh grace');
  for (let at = 301_000; at <= 419_000; at += 1000) assert.equal(clock.expired(at), false);
  clock.received(419_000); assert.equal(clock.expired(420_001), false);
});
test('automatic entry preserves stop, maintenance and both restore states without opening a database or clearing auth state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-auto-markers-'));
  try {
    for (const marker of ['.runtime-stop', '.runtime-maintenance.json', '.runtime-restore-request.json', '.runtime-restore-request.claimed.json']) {
      writeFileSync(join(dir, marker), 'preserve'); assert.equal(stopRequested(dir), true);
      assert.match(await runtimeCommand(['serve-autostart', dir]), /intentional-stop/);
      assert.equal(existsSync(join(dir, marker)), true); assert.equal(existsSync(join(dir, 'runtime.sqlite')), false);
      rmSync(join(dir, marker));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('repeated automatic entry while another start owns gate neither starts nor faults the existing runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-auto-race-')); const release = acquireLock(dir, '.runtime-start-owner.json');
  try {
    assert.match(await runtimeCommand(['serve-autostart', dir]), /Another startup/);
    assert.equal(existsSync(join(dir, 'watchdog-state.local.json')), false);
  } finally { release(); rmSync(dir, { recursive: true, force: true }); }
});
test('database preflight refuses absent or unprepared database and profile mapping requires exact Profile 2 bundle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-auto-preflight-'));
  try {
    assert.throws(() => assertExistingDatabase(dir), /missing/); assert.equal(existsSync(join(dir, 'runtime.sqlite')), false);
    const db = openDatabase(join(dir, 'runtime.sqlite')); db.close(); assertExistingDatabase(dir);
    const extensionId = 'a'.repeat(32); const data = join(dir, 'chrome'); const bundle = join(dir, 'dist/collector-extension');
    mkdirSync(bundle, { recursive: true }); mkdirSync(join(data, 'Profile 2'), { recursive: true });
    const prefs = join(data, 'Profile 2/Secure Preferences');
    writeFileSync(prefs, JSON.stringify({ extensions: { settings: { [extensionId]: { path: bundle } } } }));
    assertProfileMapping({ chromeDataDir: data, extensionId, rootDir: dir });
    writeFileSync(prefs, JSON.stringify({ extensions: { settings: { [extensionId]: { path: dir } } } }));
    assert.throws(() => assertProfileMapping({ chromeDataDir: data, extensionId, rootDir: dir }), /mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('prepared Host refuses a database removed after preflight rather than creating or migrating a replacement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-auto-db-race-'));
  try {
    const path = join(dir, 'runtime.sqlite'); const db = openDatabase(path); db.close(); assertExistingDatabase(dir); rmSync(path);
    await assert.rejects(runRuntimeHost({ stateDir: dir, databasePath: path, profileOwnerDir: join(dir, 'profile'),
      legacyDataDir: join(dir, 'poc'), requirePreparedDatabase: true } as HostOptions), /exist|open|database/i);
    assert.equal(existsSync(path), false); assert.equal(existsSync(join(dir, '.runtime-host-owner.json')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
