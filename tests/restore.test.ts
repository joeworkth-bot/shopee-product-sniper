import assert from 'node:assert/strict';
import { spawn, fork } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createBackup } from '../src/backup/backup.js';
import { checksum, validateBackup } from '../src/backup/manifest.js';
import { recoverRestore, restoreRuntime, resumeAfterRestore, type RestorePoint } from '../src/backup/restore.js';
import { acquireLock } from '../src/files.js';
import { maintenanceRequested, MAINTENANCE_FILE } from '../src/runtime/maintenance.js';
import { ownerPid, stopRequested, supervise } from '../src/runtime/supervisor.js';
import { runRuntimeHost, runMaintenanceApi, type HostOptions, type MaintenanceApiOptions } from '../src/runtime/host.js';
import { runtimeCommand } from '../src/runtime/launcher.js';
import { allRows, backupFixture } from './backup-fixture.js';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check: () => boolean): Promise<void> {
  const until = Date.now() + 6000;
  while (!check()) { if (Date.now() > until) throw Error('Fixture timed out'); await pause(25); }
}
function readRows(filename: string) {
  const db = new Database(filename, { readonly: true, fileMustExist: true });
  try { return allRows(db); } finally { db.close(); }
}
const points: RestorePoint[] = ['stopped', 'safety', 'staged', 'original-moved', 'swapped', 'validated'];

test('restore returns every business row and keeps safety/original state; watchdog waits for manual Resume', async () => {
  const f = backupFixture();
  try {
    f.repos.scanEvents.append({ eventId: 'restore-incident', roundId: 'r', jobId: null, attemptId: null,
      at: '2026-09-25T01:00:00Z', level: 'warning', code: 'store-deferred', phase: 'first-pass',
      storeKey: 's', detail: 'dom-changed' });
    const expected = allRows(f.db); const backup = await createBackup(f.db, join(f.directory, 'backups'));
    assert.equal(backup.manifest.schemaVersion, 8);
    assert.equal(backup.manifest.counts.runtime_scan_events, 1);
    f.repos.settings.set({ key: 'newer', value: { keep: true } }); const current = allRows(f.db); f.db.close();
    const result = await restoreRuntime(f.directory, backup.manifest.backupId);
    assert.deepEqual(readRows(f.filename), expected);
    assert.deepEqual(readRows(join(f.directory, 'restore-operations', result.operationId, 'original.sqlite')), current);
    const safety = await validateBackup(join(f.directory, 'backups', result.safetyId));
    assert.equal(safety.kind, 'restore-safety');
    assert.deepEqual(readRows(join(f.directory, 'backups', result.safetyId, safety.database)), current);
    assert.equal(maintenanceRequested(f.directory), true);
    assert.equal(stopRequested(f.directory), true);
    await supervise({ stateDir: f.directory, hostPath: 'unused', hostArgs: [], childFactory: () => { throw Error('must not start'); } });
    await assert.rejects(runRuntimeHost({ stateDir: f.directory } as HostOptions), /maintenance/);
    await assert.rejects(runMaintenanceApi({ stateDir: f.directory } as MaintenanceApiOptions), /maintenance/);
    await assert.rejects(runtimeCommand(['start', f.directory, 'unused-config', 'unused-identity']), /maintenance/);
    await resumeAfterRestore(f.directory);
    assert.equal(maintenanceRequested(f.directory), false); assert.equal(stopRequested(f.directory), true);
    await supervise({ stateDir: f.directory, hostPath: 'unused', hostArgs: [], childFactory: () => { throw Error('must not start'); } });
    assert.deepEqual(readRows(f.filename), expected);
  } finally { f.cleanup(); }
});

test('corrupt/incompatible/path-traversal backups reject before changing active database or creating maintenance', async () => {
  const f = backupFixture();
  try {
    const backup = await createBackup(f.db, join(f.directory, 'backups')); f.db.close();
    const before = await checksum(f.filename); const manifestFile = join(backup.directory, 'manifest.json');
    const original = readFileSync(manifestFile);
    for (const changes of [{ schemaVersion: 1 }, { schemaVersion: 99 }, { appVersion: 'future' }, { sha256: '0'.repeat(64) }]) {
      writeFileSync(manifestFile, JSON.stringify({ ...backup.manifest, ...changes }));
      await assert.rejects(restoreRuntime(f.directory, backup.manifest.backupId));
      assert.equal(await checksum(f.filename), before); assert.equal(maintenanceRequested(f.directory), false);
    }
    writeFileSync(manifestFile, original);
    await assert.rejects(restoreRuntime(f.directory, '../runtime.sqlite'));
    writeFileSync(join(backup.directory, 'snapshot.sqlite'), 'corrupt');
    await assert.rejects(restoreRuntime(f.directory, backup.manifest.backupId));
    assert.equal(await checksum(f.filename), before); assert.equal(maintenanceRequested(f.directory), false);
  } finally { f.cleanup(); }
});

test('every injected swap failure rolls back business state and leaves explicit maintenance', async t => {
  for (const point of points) await t.test(point, async () => {
    const f = backupFixture();
    try {
      const backup = await createBackup(f.db, join(f.directory, 'backups'));
      f.repos.settings.set({ key: 'current', value: { point } }); const before = allRows(f.db); f.db.close();
      await assert.rejects(restoreRuntime(f.directory, backup.manifest.backupId, {
        checkpoint: actual => { if (actual === point) throw Error('injected disk failure'); },
      }), /injected/);
      assert.deepEqual(readRows(f.filename), before); assert.equal(maintenanceRequested(f.directory), true);
      await recoverRestore(f.directory); // idempotent
      await resumeAfterRestore(f.directory);
      assert.equal(stopRequested(f.directory), true);
      await validateBackup(backup.directory);
    } finally { f.cleanup(); }
  });
});

test('real process termination at every restore checkpoint recovers without losing current business history', async t => {
  const moduleUrl = pathToFileURL(resolve('dist/src/backup/restore.js')).href;
  for (const point of points) await t.test(point, async () => {
    const f = backupFixture();
    try {
      const backup = await createBackup(f.db, join(f.directory, 'backups'));
      f.repos.settings.set({ key: 'before-crash', value: { point } }); const before = allRows(f.db); f.db.close();
      const script = join(f.directory, 'crash-fixture.mjs');
      writeFileSync(script, `import {restoreRuntime} from ${JSON.stringify(moduleUrl)};
        await restoreRuntime(process.argv[2],process.argv[3],{checkpoint: point => {if(point === process.argv[4]) process.exit(87);}});`);
      const child = spawn(process.execPath, [script, f.directory, backup.manifest.backupId, point], { windowsHide: true, stdio: 'pipe' });
      let errors = ''; child.stderr.on('data', data => { errors += String(data); });
      assert.equal(await new Promise(resolve => child.once('exit', resolve)), 87, errors);
      assert.equal(maintenanceRequested(f.directory), true);
      await recoverRestore(f.directory);
      assert.deepEqual(readRows(f.filename), before);
      await resumeAfterRestore(f.directory);
    } finally { f.cleanup(); }
  });
});

test('live Host/worker locks and unreadable owner locks prevent swapping; orphan worker is checked by actual PID', async () => {
  const f = backupFixture(); let child: ReturnType<typeof fork> | undefined;
  try {
    const backup = await createBackup(f.db, join(f.directory, 'backups')); const before = allRows(f.db); f.db.close();
    const release = acquireLock(f.directory, '.runtime-host-owner.json');
    try { await assert.rejects(restoreRuntime(f.directory, backup.manifest.backupId, { stopTimeoutMs: 100 }), /did not stop/); }
    finally { release(); }
    assert.deepEqual(readRows(f.filename), before);
    await recoverRestore(f.directory); await resumeAfterRestore(f.directory);
    // Wait for the real worker's module initialization to finish before reading its
    // owner file. Polling during publication can correctly see an unreadable lock.
    const workerPath = resolve('dist/src/runtime/collector-worker.js');
    const readyScript = join(f.directory, 'worker-ready.mjs');
    writeFileSync(readyScript, `process.argv[1]=${JSON.stringify(workerPath)};
      await import(${JSON.stringify(pathToFileURL(workerPath).href)});
      process.send({type:'fixture-ready'});`);
    let ready = false;
    child = fork(readyScript, [f.directory], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    child.on('message', raw => { if ((raw as {type?:string})?.type === 'fixture-ready') ready = true; });
    await waitFor(() => ready);
    assert.equal(ownerPid(f.directory, '.runtime-worker-owner.json'), child.pid);
    await assert.rejects(restoreRuntime(f.directory, backup.manifest.backupId, { stopTimeoutMs: 100 }), /did not stop/);
    assert.deepEqual(readRows(f.filename), before);
    const exited = new Promise(resolve => child!.once('exit', resolve)); child.disconnect(); await exited; child = undefined;
    await recoverRestore(f.directory); await resumeAfterRestore(f.directory);
    const lock = join(f.directory, '.runtime-host-owner.json'); writeFileSync(lock, '{'); utimesSync(lock, 0, 0);
    await assert.rejects(restoreRuntime(f.directory, backup.manifest.backupId), /Unreadable owner lock/);
    assert.deepEqual(readRows(f.filename), before);
  } finally {
    if(child && child.exitCode===null && child.signalCode===null){const closed=new Promise<void>(resolve=>child!.once('close',()=>resolve()));child.kill();await closed;}
    f.cleanup();
  }
});

test('restore requests supervisor shutdown, waits for sole Host writer to exit and never relaunches', async () => {
  const f = backupFixture(); let supervisor: Promise<void> | undefined;
  try {
    const backup = await createBackup(f.db, join(f.directory, 'backups')); f.db.close();
    const script = join(f.directory, 'host-fixture.mjs');
    const filesUrl = pathToFileURL(resolve('dist/src/files.js')).href;
    const databaseUrl = pathToFileURL(resolve('dist/src/storage/database.js')).href;
    writeFileSync(script, `import {acquireLock} from ${JSON.stringify(filesUrl)}; import {openDatabase} from ${JSON.stringify(databaseUrl)};
      const release=acquireLock(process.argv[2],'.runtime-host-owner.json');const db=openDatabase(process.argv[3]);
      process.on('exit',()=>{db.close();release();});
      process.on('message',raw=>{if(raw?.type==='runtime-stop')process.exit(0);});setInterval(()=>db.prepare('SELECT 1').get(),25);
      process.send({type:'fixture-ready'});`);
    let launches = 0, ready = false;
    supervisor = supervise({ stateDir: f.directory, hostPath: script, hostArgs: [f.directory, f.filename], onReady: child => {
      launches++; child.on('message', raw => { if ((raw as { type?: string })?.type === 'fixture-ready') ready = true; });
    } });
    await waitFor(() => ready);
    assert.notEqual(ownerPid(f.directory, '.runtime-host-owner.json'), null);
    await restoreRuntime(f.directory, backup.manifest.backupId);
    await supervisor;
    assert.equal(launches, 1); assert.equal(ownerPid(f.directory, '.runtime-host-owner.json'), null);
    assert.equal(ownerPid(f.directory, '.runtime-supervisor-owner.json'), null);
    assert.equal(maintenanceRequested(f.directory), true);
  } finally { if (supervisor) { writeFileSync(join(f.directory, '.runtime-stop'), 'stop'); await supervisor; } f.cleanup(); }
});

test('unfinished restored jobs require checked session Resume; unvalidated or altered restore cannot resume', async () => {
  const f = backupFixture();
  try {
    f.db.prepare("UPDATE rounds SET status='running',session_epoch='epoch',account_ref='account',profile_ref='profile' WHERE round_id='r'").run();
    const backup = await createBackup(f.db, join(f.directory, 'backups')); f.db.close();
    await restoreRuntime(f.directory, backup.manifest.backupId);
    await assert.rejects(resumeAfterRestore(f.directory), /session check/);
    await assert.rejects(resumeAfterRestore(f.directory, { roundId: 'r', sessionEpoch: 'wrong', accountRef: 'account', profileRef: 'profile' }), /session check/);
    assert.equal(maintenanceRequested(f.directory), true);
    await resumeAfterRestore(f.directory, { roundId: 'r', sessionEpoch: 'epoch', accountRef: 'account', profileRef: 'profile' });
    assert.equal(maintenanceRequested(f.directory), false);
    const restored = readRows(f.filename); assert.equal((restored.rounds![0] as {status: string}).status, 'partial');
    const result = await restoreRuntime(f.directory, backup.manifest.backupId);
    writeFileSync(f.filename, 'broken');
    await assert.rejects(resumeAfterRestore(f.directory));
    assert.equal(maintenanceRequested(f.directory), true);
    await recoverRestore(f.directory);
    assert.ok(readdirSync(join(f.directory, 'restore-operations', result.operationId)).some(name => name.startsWith('displaced-')));
    assert.ok(existsSync(join(f.directory, MAINTENANCE_FILE)));
  } finally { f.cleanup(); }
});

test('truncated unpublished journal records are ignored and can never strand recovery', async t => {
  for (const record of [MAINTENANCE_FILE, 'ready.json', 'complete.json', 'rolled-back.json']) await t.test(record, async () => {
    const f = backupFixture();
    try {
      const backup = await createBackup(f.db, join(f.directory, 'backups'));
      f.repos.settings.set({ key: 'original-state', value: { keep: true } }); const before = allRows(f.db); f.db.close();
      await assert.rejects(restoreRuntime(f.directory, backup.manifest.backupId, {
        checkpoint: point => { if (record === 'rolled-back.json' && point === 'swapped') throw Error('trigger rollback'); },
        recordCheckpoint: (name, pending) => { if (name.endsWith(record)) {
          writeFileSync(pending, '{'); throw Error('interrupted JSON write');
        } },
      }));
      if (maintenanceRequested(f.directory)) {
        await recoverRestore(f.directory);
        assert.deepEqual(readRows(f.filename), before);
        await resumeAfterRestore(f.directory);
      } else assert.deepEqual(readRows(f.filename), before); // marker never published => no restore began
    } finally { f.cleanup(); }
  });
});

test('Resume interruption after DB commit recovers and can be retried for both pre-swap and post-swap rollback', async t => {
  for (const point of ['stopped', 'swapped'] as const) await t.test(point, async () => {
    const f = backupFixture();
    try {
      f.db.prepare("UPDATE rounds SET status='running',session_epoch='epoch',account_ref='account',profile_ref='profile' WHERE round_id='r'").run();
      const backup = await createBackup(f.db, join(f.directory, 'backups'));
      f.repos.settings.set({ key: 'current-data', value: { keep: true } }); const before = allRows(f.db); f.db.close();
      await assert.rejects(restoreRuntime(f.directory, backup.manifest.backupId, { checkpoint: p => { if (p === point) throw Error('restore fault'); } }));
      const session = { roundId: 'r', sessionEpoch: 'epoch', accountRef: 'account', profileRef: 'profile' };
      const script = join(f.directory, 'resume-crash.mjs');
      writeFileSync(script, `import {resumeAfterRestore} from ${JSON.stringify(pathToFileURL(resolve('dist/src/backup/restore.js')).href)};
        await resumeAfterRestore(process.argv[2],${JSON.stringify(session)},()=>process.exit(88));`);
      const child = spawn(process.execPath, [script, f.directory], { windowsHide: true, stdio: 'ignore' });
      assert.equal(await new Promise(resolve => child.once('exit', resolve)), 88);
      await recoverRestore(f.directory);
      assert.deepEqual(readRows(f.filename), before);
      await resumeAfterRestore(f.directory, session);
      assert.equal(maintenanceRequested(f.directory), false);
    } finally { f.cleanup(); }
  });
});
