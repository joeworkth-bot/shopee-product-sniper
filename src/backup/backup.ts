import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_VERSION, checksum, inspectDatabaseAsync, validateBackup, type BackupManifest } from './manifest.js';

export function syncFile(filename: string): void {
  const fd = openSync(filename, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function writeExclusiveJson(filename: string, value: unknown): void {
  const fd = openSync(filename, 'wx');
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}

export interface BackupOptions {
  kind?: BackupManifest['kind'];
  progress?: (progress: Database.BackupMetadata) => number | void;
  checkpoint?: (point: 'snapshot' | 'validated' | 'manifest') => void;
}

/** Every attempt owns a fresh directory. Failed attempts remain unpublished for diagnosis. */
export async function createBackup(db: Database.Database, root: string, options: BackupOptions = {}) {
  if (db.inTransaction) throw new Error('Backup requires committed state outside a transaction');
  const started = performance.now();
  const backupId = randomUUID();
  mkdirSync(root, { recursive: true });
  const directory = join(root, backupId);
  mkdirSync(directory);
  const partial = join(directory, 'snapshot.sqlite.partial');
  await db.backup(partial, options.progress ? { progress: info => options.progress!(info) ?? 100 } : undefined);
  // Make the snapshot standalone before hashing; source WAL is never copied directly.
  const snapshot = new Database(partial, { fileMustExist: true });
  try { snapshot.pragma('wal_checkpoint(TRUNCATE)'); snapshot.pragma('journal_mode = DELETE'); }
  finally { snapshot.close(); }
  syncFile(partial);
  options.checkpoint?.('snapshot');
  const state = await inspectDatabaseAsync(partial);
  const manifest: BackupManifest = { formatVersion: 1, appVersion: APP_VERSION, backupId,
    createdAt: new Date().toISOString(), kind: options.kind ?? 'manual', database: 'snapshot.sqlite',
    ...state, sha256: await checksum(partial), bytes: statSync(partial).size,
    integrity: 'ok', foreignKeys: 'ok', durationMs: performance.now() - started };
  options.checkpoint?.('validated');
  renameSync(partial, join(directory, manifest.database));
  syncFile(join(directory, manifest.database));
  options.checkpoint?.('manifest');
  // Flush at the published names. A torn exclusive manifest write is invalid JSON;
  // no success is acknowledged before both file contents and validation complete.
  writeExclusiveJson(join(directory, 'manifest.json'), manifest);
  await validateBackup(directory);
  return { directory, manifest };
}

// The synchronous migration entrypoint waits for this read-only native Backup API helper.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, root] = process.argv.slice(2);
  if (!source || !root) throw new Error('Expected source database and backup root');
  const db = new Database(source, { readonly: true, fileMustExist: true });
  try { const result = await createBackup(db, root, { kind: 'migration-safety' }); process.stdout.write(JSON.stringify(result)); }
  finally { db.close(); }
}
