import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync, statSync, copyFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createBackup } from '../src/backup/backup.js';
import { checksum, inspectDatabase, inspectDatabaseAsync, validateBackup } from '../src/backup/manifest.js';
import { migrateTo } from '../src/storage/migrations.js';
import { createApiServer } from '../src/api/server.js';
import { allRows, backupFixture } from './backup-fixture.js';

test('full backup inspection preserves integrity/count checks without blocking the Host event loop', async () => {
  const f = backupFixture();
  let ticks = 0; const timer = setInterval(() => { ticks++; }, 1);
  try {
    f.repos.settings.set({key: 'inspection-load', value: {padding: 'x'.repeat(8 * 1024 * 1024)}});
    const asyncState = await inspectDatabaseAsync(f.filename);
    assert.ok(ticks > 0, 'Host event loop must run while full inspection executes');
    assert.deepEqual(asyncState, inspectDatabase(f.filename), 'off-thread validation must keep the exact checks and counts');
  } finally { clearInterval(timer); f.cleanup(); }
});

test('WAL-active native backup captures complete coherent business state while writes continue', async t => {
  const f = backupFixture();
  try {
    f.db.pragma('wal_autocheckpoint = 0');
    f.repos.settings.set({ key: 'large', value: { padding: 'x'.repeat(1024 * 1024), generation: 0 } });
    assert.ok(statSync(`${f.filename}-wal`).size > 0);
    let writes = 0;
    const result = await createBackup(f.db, join(f.directory, 'backups'), { progress: () => {
      if (writes++ === 0) f.db.transaction(() => {
        f.repos.settings.set({ key: 'left', value: { generation: 1 } });
        f.repos.settings.set({ key: 'right', value: { generation: 1 } });
      })();
      return 16;
    } });
    assert.ok(writes > 0);
    const manifest = await validateBackup(result.directory);
    const temp = join(f.directory, 'restored-temp.sqlite');
    copyFileSync(join(result.directory, manifest.database), temp);
    const restored = new Database(temp, { readonly: true });
    try { assert.deepEqual(allRows(restored), allRows(f.db)); }
    finally { restored.close(); }
    assert.equal(manifest.counts.use_events, 2); assert.equal(manifest.counts.shortlists, 1);
    assert.equal(manifest.counts.daily_items, 1); assert.equal(manifest.counts.observations, 1);
    assert.deepEqual(readdirSync(result.directory).sort(), ['manifest.json', 'snapshot.sqlite']);
    t.diagnostic(JSON.stringify({ bytes: manifest.bytes, durationMs: manifest.durationMs, sha256: manifest.sha256, counts: manifest.counts }));
  } finally { f.cleanup(); }
});

test('validation rejects checksum, corrupt SQLite, schema/app incompatibility and incomplete publication', async () => {
  const f = backupFixture();
  try {
    const result = await createBackup(f.db, join(f.directory, 'backups'));
    const file = join(result.directory, 'snapshot.sqlite');
    const manifestPath = join(result.directory, 'manifest.json');
    const original = readFileSync(file); const manifest = readFileSync(manifestPath, 'utf8');
    writeFileSync(file, Buffer.alloc(original.length));
    await assert.rejects(validateBackup(result.directory), /checksum/);
    writeFileSync(manifestPath, JSON.stringify({ ...result.manifest, sha256: await checksum(file) }));
    await assert.rejects(validateBackup(result.directory), /database|integrity/);
    writeFileSync(file, original);
    for (const change of [{ schemaVersion: 99 }, { appVersion: '99.0.0' }, { counts: {} }]) {
      writeFileSync(manifestPath, JSON.stringify({ ...result.manifest, ...change }));
      await assert.rejects(validateBackup(result.directory));
    }
    writeFileSync(manifestPath, manifest);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      writeFileSync(`${file}${suffix}`, 'incomplete');
      await assert.rejects(validateBackup(result.directory), /sidecar/);
      unlinkSync(`${file}${suffix}`);
    }
  } finally { f.cleanup(); }
});

test('interruptions and disk failure never publish a valid backup or overwrite previous files', async () => {
  const f = backupFixture();
  try {
    const root = join(f.directory, 'backups');
    const good = await createBackup(f.db, root); const before = await checksum(f.filename);
    const goodHash = await checksum(join(good.directory, 'snapshot.sqlite'));
    for (const point of ['snapshot', 'validated', 'manifest'] as const) {
      await assert.rejects(createBackup(f.db, root, { checkpoint: p => { if (p === point) throw Error('ENOSPC injected'); } }), /ENOSPC/);
    }
    await assert.rejects(createBackup(f.db, root, { progress: () => { throw Error('interrupted native backup'); } }), /interrupted/);
    const invalidRoot = join(f.directory, 'not-directory'); writeFileSync(invalidRoot, 'existing');
    await assert.rejects(createBackup(f.db, invalidRoot));
    assert.equal(readFileSync(invalidRoot, 'utf8'), 'existing');
    for (const id of readdirSync(root).filter(id => id !== good.manifest.backupId)) {
      assert.equal(existsSync(join(root, id, 'manifest.json')), false);
      await assert.rejects(validateBackup(join(root, id)));
    }
    assert.equal(await checksum(f.filename), before);
    assert.equal(await checksum(join(good.directory, 'snapshot.sqlite')), goodHash);
    await validateBackup(good.directory);
  } finally { f.cleanup(); }
});

test('migration waits for validated native safety backup and fails closed when destination is unwritable', async () => {
  const f = backupFixture();
  try {
    migrateTo(f.db, 1);
    const root = join(f.directory, 'backups');
    const ids = readdirSync(root); assert.equal(ids.length, 1);
    const safety = await validateBackup(join(root, ids[0]!));
    assert.equal(safety.schemaVersion, 8); assert.equal(safety.kind, 'migration-safety');
    migrateTo(f.db, 2); assert.equal(readdirSync(root).length, 2);
    assert.throws(() => f.db.transaction(() => migrateTo(f.db, 1))(), /transaction/);
  } finally { f.cleanup(); }
  const failed = backupFixture();
  try {
    writeFileSync(join(failed.directory, 'backups'), 'occupied');
    const before = allRows(failed.db);
    assert.throws(() => migrateTo(failed.db, 1), /safety backup failed/);
    assert.equal(failed.db.pragma('user_version', { simple: true }), 8);
    assert.deepEqual(allRows(failed.db), before);
  } finally { failed.cleanup(); }
});

test('manual backup API requires authentication and derives destination without accepting user paths', async () => {
  const f = backupFixture(); const token = 't'.repeat(64);
  const api = createApiServer({ db: f.db, repos: f.repos, token, allowedOrigins: [],
    commands: { scan: () => '', pause: () => '', resume: () => '' } });
  try {
    assert.equal((await api.inject({ method: 'POST', url: '/api/v1/backups' })).statusCode, 401);
    const response = await api.inject({ method: 'POST', url: '/api/v1/backups', headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.statusCode, 201);
    const result = response.json();
    assert.equal(response.body.includes(token), false);
    await validateBackup(join(f.directory, 'backups', result.manifest.backupId));
  } finally { await api.close(); f.cleanup(); }
});
