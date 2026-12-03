import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { openAffiliateDatabase } from '../src/affiliate/database.js';
import { createBackup } from '../src/backup/backup.js';
import { validateBackup } from '../src/backup/manifest.js';
import { ContentStore, openContentDatabase } from '../src/content/database.js';
import { ScoutAlertDispatcher } from '../src/core/notifications.js';
import { actionableIssues } from '../src/core/workspace-summary.js';
import { assertProfileMapping, readinessChromeArguments } from '../src/runtime/autostart.js';
import { ensureCurrentRound, manualResume } from '../src/runtime/jobs.js';
import { consumeScanDispatch, finishScanQueue, nextScanDispatch, scanFenceReason, scanRecoveryStatus } from '../src/runtime/scan-recovery.js';
import { openDatabase, schemaVersion } from '../src/storage/database.js';
import { migrateTo } from '../src/storage/migrations.js';
import { createRepositories } from '../src/storage/repositories.js';
import { ScoutError } from '../src/scout/contracts.js';
import { ScoutPoolManager } from '../src/scout/pool.js';
import { ScoutSecretVault } from '../src/scout/vault.js';
import { mkdirSync, writeFileSync } from 'node:fs';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'v2-scout-pool-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore EPERM */ }
    });
}

function makeMemoryVault(dir: string) {
  const mem = new Map<string, Buffer>();
  return new ScoutSecretVault(dir, {
    backend: {
      async encryptToFile(path, plaintext) { mem.set(path, Buffer.from(plaintext)); },
      async decryptFromFile(path) { return mem.get(path) ? Buffer.from(mem.get(path)!) : null; },
      async deleteFile(path) { mem.delete(path); },
    },
  });
}

test('Schema v6->v7->v6 migration round-trips cleanly and v7 backups pass manifest validation', async () => {
  await withTempDir(async dir => {
    const dbPath = join(dir, 'runtime.sqlite');
    const raw = new Database(dbPath);
    try {
      migrateTo(raw, 6);
      assert.equal(schemaVersion(raw), 6);
      migrateTo(raw, 7);
      assert.equal(schemaVersion(raw), 7);
      const cols = (raw.prepare('PRAGMA table_info(attempts)').all() as Array<{ name: string }>).map(c => c.name);
      assert.ok(cols.includes('scout_account_id'));
      assert.ok(cols.includes('session_epoch'));
      const backup = await createBackup(raw, join(dir, 'backups'));
      const manifest = await validateBackup(backup.directory);
      assert.equal(manifest.schemaVersion, 7);
      assert.equal(manifest.counts.scout_accounts, 0);
      assert.equal(manifest.counts.scout_alerts, 0);

      migrateTo(raw, 6);
      assert.equal(schemaVersion(raw), 6);
      assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scout_accounts'").get(), undefined);
    } finally {
      raw.close();
    }
  });
});

test('ScoutPoolManager enforces 409 MONETIZATION_ACCOUNT_FORBIDDEN across content.sqlite and affiliate.sqlite and blocks duplicate scouts', async () => {
  await withTempDir(async dir => {
    const contentDb = openContentDatabase(dir);
    const contentStore = new ContentStore(contentDb);
    contentDb.prepare('INSERT INTO channels(id,revision,json) VALUES(?,1,?)').run(
      'channel-01',
      JSON.stringify({ id: 'channel-01', name: 'ช่อง 1', publishingAccountId: '@MoneyChannelOne', revision: 1 }),
    );

    const affDb = openAffiliateDatabase(dir);
    const nowIso = '2026-11-22T01:00:00.000Z';
    affDb.prepare(
      `INSERT INTO affiliate_accounts (
        affiliate_account_id, account_origin, shopee_affiliate_id, shopee_user_id, verified_username,
        display_label, cookie_configured, cookie_sha256_prefix, session_status, archived, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'ready', 0, 1, ?, ?)`,
    ).run('v2:channel-02', 'v2', '99887766', '55443322', 'money_v2_seller', 'ช่อง 2', 'aaaaaaaaaaaa', nowIso, nowIso);
    affDb.prepare(
      `INSERT INTO affiliate_accounts (
        affiliate_account_id, account_origin, shopee_affiliate_id, shopee_user_id, verified_username,
        display_label, cookie_configured, cookie_sha256_prefix, session_status, archived, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'ready', 0, 1, ?, ?)`,
    ).run('ext:1', 'external', '11112222', '33334444', 'external_only_user', 'External Test', 'bbbbbbbbbbbb', nowIso, nowIso);
    affDb.close();

    const runtimeDb = openDatabase(join(dir, 'runtime.sqlite'));
    try {
      const repos = createRepositories(runtimeDb);
      const vault = makeMemoryVault(dir);
      let nextProfile = { affiliateId: '7770001', userId: '8880001', shopeeUserName: 'moneychannelone', region: 'TH', accountType: 1 };
      const pool = new ScoutPoolManager(runtimeDb, repos, {
        contentRoot: dir,
        contentStore,
        vault,
        affiliateClient: { async fetchProfile() { return nextProfile; } },
      });

      const s1 = pool.createScout({ scoutId: 'scout-01', label: 'Scout 01', authMode: 'dpapi_cookie' });
      const cookie = 'SPC_EC=valid-ec-val; SPC_ST=valid-st-val';

      // 1. Blocked by content.sqlite publishingAccountId (case-insensitive, @ stripped).
      await assert.rejects(
        pool.saveScoutCookie(s1.scoutId, s1.revision, cookie),
        (err: unknown) => err instanceof ScoutError && err.status === 409 && err.code === 'MONETIZATION_ACCOUNT_FORBIDDEN',
      );
      assert.equal(await vault.readScoutSecrets(s1.scoutId), null);

      // 2. Blocked by affiliate.sqlite v2 shopee_affiliate_id.
      nextProfile = { affiliateId: '99887766', userId: '99999999', shopeeUserName: 'unrelated_name', region: 'TH', accountType: 1 };
      await assert.rejects(
        pool.saveScoutCookie(s1.scoutId, s1.revision, cookie),
        (err: unknown) => err instanceof ScoutError && err.status === 409 && err.code === 'MONETIZATION_ACCOUNT_FORBIDDEN',
      );

      // 3. Blocked by affiliate.sqlite v2 shopee_user_id.
      nextProfile = { affiliateId: '12345000', userId: '55443322', shopeeUserName: 'another_name', region: 'TH', accountType: 1 };
      await assert.rejects(
        pool.saveScoutCookie(s1.scoutId, s1.revision, cookie),
        (err: unknown) => err instanceof ScoutError && err.status === 409 && err.code === 'MONETIZATION_ACCOUNT_FORBIDDEN',
      );

      // 4. Genuine isolated secondary Scout succeeds!
      nextProfile = { affiliateId: '66001122', userId: '77001122', shopeeUserName: 'isolated_scout_01', region: 'TH', accountType: 1 };
      const saved1 = await pool.saveScoutCookie(s1.scoutId, s1.revision, cookie);
      assert.equal(saved1.status, 'READY');
      assert.equal(saved1.verifiedUsername, 'isolated_scout_01');
      assert.equal(saved1.cookieConfigured, true);

      // 5. Duplicate Scout identity across two Scouts blocked with 409 DUPLICATE_SCOUT_ACCOUNT.
      const s2 = pool.createScout({ scoutId: 'scout-02', label: 'Scout 02', authMode: 'dpapi_cookie' });
      await assert.rejects(
        pool.saveScoutCookie(s2.scoutId, s2.revision, cookie),
        (err: unknown) => err instanceof ScoutError && err.status === 409 && err.code === 'DUPLICATE_SCOUT_ACCOUNT',
      );
    } finally {
      runtimeDb.close();
      contentDb.close();
    }
  });
});

test('Non-fencing auto-failover quarantines Scout #1 (0 retry), resumes round on Scout #2 without account-pause, pauses only on all-scouts-exhausted, and supports 1-click recovery', async () => {
  await withTempDir(async dir => {
    let clockMs = Date.parse('2026-11-22T01:00:00.000Z');
    const now = () => new Date(clockMs);
    const db = openDatabase(join(dir, 'runtime.sqlite'));
    try {
      const repos = createRepositories(db);
      const vault = makeMemoryVault(dir);
      const launchedProfiles: Array<{ chromePath: string; args: string[] }> = [];
      const toastLog: string[] = [];
      const alerts = new ScoutAlertDispatcher(db, repos, {
        vault,
        sendWindows: async msg => { toastLog.push(msg); },
        now,
      });
      const pool = new ScoutPoolManager(db, repos, {
        contentRoot: dir,
        vault,
        alerts,
        failoverCooldownMs: () => 45_000,
        launchChrome: async (chromePath, args) => { launchedProfiles.push({ chromePath, args }); return 4321; },
        affiliateClient: {
          async fetchProfile() {
            return { affiliateId: '66001122', userId: '77001122', shopeeUserName: 'isolated_scout_01', region: 'TH', accountType: 1 };
          },
        },
        now,
      });

      // Seed 2 stores & a normal round for today (Bangkok 2026-11-22).
      repos.stores.create({ key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas', shopId: '239503851', limit: 30, traits: [] });
      repos.stores.create({ key: 'mago', name: 'MAGO', url: 'https://shopee.co.th/mago', shopId: '311223344', limit: 30, traits: [] });
      const identity = {
        configHash: 'a'.repeat(64), candidateId: 'cand-1', sourceHash: 'b'.repeat(64),
        buildHash: 'c'.repeat(64), policyHash: 'd'.repeat(64),
        accountRef: 'scout-pool', profileRef: 'scout-pool', sessionEpoch: 'epoch-1',
      };
      const round = ensureCurrentRound(db, repos, { id: '2026-11-22-00', at: clockMs }, ['havaianas', 'mago'], identity);

      // Seed 2 READY Scouts.
      const s1 = pool.createScout({ scoutId: 'scout-01', label: 'Scout Alpha', authMode: 'dpapi_cookie' });
      const s2 = pool.createScout({ scoutId: 'scout-02', label: 'Scout Beta', authMode: 'browser_profile' });
      await pool.saveScoutCookie(s1.scoutId, s1.revision, 'SPC_EC=ec1; SPC_ST=st1');
      assert.equal(pool.store.get('scout-01')?.status, 'READY');
      assert.equal(pool.store.get('scout-02')?.status, 'READY');

      // Dispatch job 1 (havaianas) on Scout Alpha.
      const d1 = nextScanDispatch(repos, round.roundId);
      assert.equal(d1?.job.storeKey, 'havaianas');
      consumeScanDispatch(repos, round.roundId, d1!.job.jobId, now().toISOString());
      repos.attempts.create({
        attemptId: 'att-1',
        jobId: d1!.job.jobId,
        attemptNo: 1,
        status: 'running',
        startedAt: now().toISOString(),
        scoutAccountId: 'scout-01',
        accountRef: 'scout:scout-01',
        profileRef: 'dpapi_cookie',
        sessionEpoch: 'epoch-1',
      });

      // Scout Alpha hits CAPTCHA -> immediate quarantine (0 retries), non-fencing failover to Scout Beta!
      const failover = await pool.handleScoutFailure({
        roundId: round.roundId,
        jobId: d1!.job.jobId,
        attemptId: 'att-1',
        scoutId: 'scout-01',
        storeKey: 'havaianas',
        reason: 'captcha-required',
      });
      assert.equal(failover.outcome, 'failover');
      if (failover.outcome === 'failover') {
        assert.equal(failover.nextScoutId, 'scout-02');
        assert.equal(failover.cooldownMs, 45_000);
      }

      // Verify Scout #1 quarantined, attempt #1 recorded provenance & paused, job/round NOT fenced!
      assert.equal(pool.store.get('scout-01')?.status, 'CAPTCHA_REQUIRED');
      assert.equal(pool.store.get('scout-01')?.captchaStoreKey, 'havaianas');
      assert.equal(pool.store.get('scout-02')?.status, 'COOLDOWN');
      assert.equal(scanFenceReason(repos), null);
      assert.equal(repos.jobs.get(d1!.job.jobId)?.status, 'partial');
      assert.equal(repos.jobs.get(d1!.job.jobId)?.failureReason, 'scout-captcha-failover');
      assert.equal(repos.attempts.listForJob(d1!.job.jobId)[0]?.scoutAccountId, 'scout-01');
      assert.equal(repos.attempts.listForJob(d1!.job.jobId)[0]?.status, 'paused');
      assert.equal(toastLog.length, 1);

      // Advance clock past 45s cooldown -> Scout Beta becomes READY and nextScanDispatch picks up havaianas cleanly!
      clockMs += 46_000;
      const nextReady = pool.selectNextReadyScout();
      assert.equal(nextReady?.scoutId, 'scout-02');
      // Finish first-pass mago first or verify both stores dispatch cleanly without fence.
      const d2 = nextScanDispatch(repos, round.roundId);
      assert.equal(d2?.job.storeKey, 'mago');
      consumeScanDispatch(repos, round.roundId, d2!.job.jobId, now().toISOString());
      repos.runtime.setJobStatus(d2!.job.jobId, 'complete', now().toISOString());

      const d3 = nextScanDispatch(repos, round.roundId);
      assert.equal(d3?.job.storeKey, 'havaianas');
      assert.equal(d3?.phase, 'automatic-recovery');
      consumeScanDispatch(repos, round.roundId, d3!.job.jobId, now().toISOString());
      repos.attempts.create({
        attemptId: 'att-2',
        jobId: d3!.job.jobId,
        attemptNo: 2,
        status: 'running',
        startedAt: now().toISOString(),
        scoutAccountId: 'scout-02',
      });

      // Now Scout Beta ALSO hits EXPIRED (30001) with 0 scouts left -> all-scouts-exhausted fences cleanly!
      const exhausted = await pool.handleScoutFailure({
        roundId: round.roundId,
        jobId: d3!.job.jobId,
        attemptId: 'att-2',
        scoutId: 'scout-02',
        storeKey: 'havaianas',
        reason: 'SHOPEE_CODE_30001',
      });
      assert.equal(exhausted.outcome, 'exhausted');
      assert.equal(pool.store.get('scout-02')?.status, 'EXPIRED');
      assert.equal(scanFenceReason(repos), 'all-scouts-exhausted');
      assert.equal(repos.rounds.get(round.roundId)?.status, 'paused');
      assert.equal(scanRecoveryStatus(repos, round.roundId, now().toISOString()).canResume, true);

      // #issues surfaces both broken scouts and the all_scouts_exhausted urgent alert.
      const issues = actionableIssues({
        scan: repos.rounds.get(round.roundId)!,
        scouts: pool.store.list(),
        scoutAlerts: alerts.activeUrgentAlerts(),
      });
      assert.ok(issues.some(i => i.id === 'scout:scout-01' && i.href === '#scan/scouts' && i.priority === 'urgent'));
      assert.ok(issues.some(i => i.id === 'scout:scout-02' && i.href === '#scan/scouts' && i.priority === 'urgent'));
      assert.ok(issues.some(i => i.id.startsWith('scout-alert:') && i.priority === 'urgent'));

      // 1-Click Recovery: open isolated profile & verifyAndMarkReady restores READY and clears alerts!
      const launchRes = await pool.openScoutProfile('scout-02');
      assert.equal(launchRes.pid, 4321);
      assert.ok(launchedProfiles[0]!.args.some(a => a.includes(join('scout-profiles', 'scout-02'))));

      await assert.rejects(
        pool.verifyAndMarkReady('scout-02', { confirmManualCheck: false }),
        (err: unknown) => err instanceof ScoutError && err.code === 'CONFIRMATION_REQUIRED',
      );
      const recovered2 = await pool.verifyAndMarkReady('scout-02', { confirmManualCheck: true });
      assert.equal(recovered2.status, 'READY');
      assert.equal(recovered2.captchaReason, null);

      const recovered1 = await pool.verifyAndMarkReady('scout-01');
      assert.equal(recovered1.status, 'READY');
      assert.equal(alerts.activeUrgentAlerts().length, 0);

      // Completing havaianas after checked manualResume finishes the round cleanly!
      manualResume(db, repos, round.roundId, identity.sessionEpoch, identity.accountRef, identity.profileRef);
      repos.runtime.setJobStatus(d3!.job.jobId, 'complete', now().toISOString());
      finishScanQueue(repos, round.roundId, now().toISOString());
      assert.equal(repos.rounds.get(round.roundId)?.status, 'complete');
    } finally {
      db.close();
    }
  });
});

test('autostart profile helpers support both default Profile 2 and custom Scout profile directories', async () => {
  await withTempDir(dir => {
    assert.deepEqual(
      readinessChromeArguments('C:/ChromeData'),
      ['--user-data-dir=C:/ChromeData', '--profile-directory=Profile 2', '--no-startup-window'],
    );
    assert.deepEqual(
      readinessChromeArguments('C:/Data/ShopeeSniper/scout-profiles/scout-01', 'Default'),
      ['--user-data-dir=C:/Data/ShopeeSniper/scout-profiles/scout-01', '--profile-directory=Default', '--no-startup-window'],
    );
    const extensionId = 'b'.repeat(32);
    const bundle = join(dir, 'dist/collector-extension');
    const chromeDataDir = join(dir, 'scout-chrome');
    mkdirSync(bundle, { recursive: true });
    mkdirSync(join(chromeDataDir, 'Default'), { recursive: true });
    writeFileSync(
      join(chromeDataDir, 'Default', 'Secure Preferences'),
      JSON.stringify({ extensions: { settings: { [extensionId]: { path: bundle } } } }),
    );
    assertProfileMapping({ chromeDataDir, chromeProfile: 'Default', extensionId, rootDir: dir });
  });
});

test('handleScoutFailure falls back to a cooling Scout instead of falsely fencing all-scouts-exhausted', async () => {
  await withTempDir(async dir => {
    const clockMs = Date.parse('2026-11-22T02:00:00.000Z');
    const now = () => new Date(clockMs);
    const db = openDatabase(join(dir, 'runtime.sqlite'));
    try {
      const repos = createRepositories(db);
      const pool = new ScoutPoolManager(db, repos, {
        contentRoot: dir,
        vault: makeMemoryVault(dir),
        alerts: new ScoutAlertDispatcher(db, repos, { sendWindows: async () => {}, now }),
        failoverCooldownMs: () => 30_000,
        now,
      });
      repos.stores.create({ key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas', shopId: '239503851', limit: 30, traits: [] });
      const identity = {
        configHash: 'a'.repeat(64), candidateId: 'cand-1', sourceHash: 'b'.repeat(64),
        buildHash: 'c'.repeat(64), policyHash: 'd'.repeat(64),
        accountRef: 'scout-pool', profileRef: 'scout-pool', sessionEpoch: 'epoch-1',
      };
      const round = ensureCurrentRound(db, repos, { id: '2026-11-22-00', at: clockMs }, ['havaianas'], identity);
      const job = repos.jobs.listForRound(round.roundId)[0]!;
      pool.createScout({ scoutId: 'scout-01', label: 'Scout 1', authMode: 'browser_profile' });
      pool.createScout({ scoutId: 'scout-02', label: 'Scout 2', authMode: 'browser_profile' });
      // Put Scout 2 into a 50s cooldown (e.g., from wave rotation).
      pool.store.markCooldown('scout-02', new Date(clockMs + 50_000).toISOString(), now().toISOString());

      const res = await pool.handleScoutFailure({
        roundId: round.roundId,
        jobId: job.jobId,
        scoutId: 'scout-01',
        storeKey: 'havaianas',
        reason: 'captcha-required',
      });
      assert.equal(res.outcome, 'failover');
      if (res.outcome === 'failover') {
        assert.equal(res.nextScoutId, 'scout-02');
        assert.equal(res.cooldownMs, 50_000);
      }
      assert.equal(scanFenceReason(repos), null);
    } finally {
      db.close();
    }
  });
});
