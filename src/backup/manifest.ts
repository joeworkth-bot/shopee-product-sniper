import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { z } from 'zod';
import { MIGRATION_V1_UP, MIGRATION_V2_UP, MIGRATION_V3_UP, MIGRATION_V4_UP, MIGRATION_V5_UP,MIGRATION_V6_UP,MIGRATION_V7_UP,MIGRATION_V8_UP, RUNTIME_PERF_INDEXES_SQL, SCHEMA_VERSION } from '../storage/schema.js';

export const APP_VERSION = '0.1.0';
export const manifestSchema = z.object({
  formatVersion: z.literal(1), appVersion: z.literal(APP_VERSION),
  backupId: z.string().uuid(), createdAt: z.iso.datetime(),
  kind: z.enum(['manual', 'migration-safety', 'restore-safety']),
  database: z.literal('snapshot.sqlite'), schemaVersion: z.number().int().min(1).max(SCHEMA_VERSION),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().positive(),
  integrity: z.literal('ok'), foreignKeys: z.literal('ok'),
  counts: z.record(z.string(), z.number().int().nonnegative()), durationMs: z.number().nonnegative(),
}).strict();
export type BackupManifest = z.infer<typeof manifestSchema>;

export async function checksum(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

function shape(db: Database.Database): unknown[] {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
}

/** Only the known business schema is accepted; no injected tables, triggers or views. */
export function inspectDatabase(filename: string): { schemaVersion: number; counts: Record<string, number> } {
  const db = new Database(filename, { readonly: true, fileMustExist: true });
  const expected = new Database(':memory:');
  try {
    const version = Number(db.pragma('user_version', { simple: true }));
    if (version < 1 || version > SCHEMA_VERSION) throw new Error('Incompatible backup schema');
    if (JSON.stringify(db.pragma('integrity_check')) !== JSON.stringify([{ integrity_check: 'ok' }])) throw new Error('Backup integrity failed');
    if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('Backup foreign keys failed');
    expected.exec(MIGRATION_V1_UP);
    if (version >= 2) expected.exec(MIGRATION_V2_UP);
    if (version >= 3) expected.exec(MIGRATION_V3_UP);
    if (version >= 4) expected.exec(MIGRATION_V4_UP);
    if (version >= 5) expected.exec(MIGRATION_V5_UP);
    if (version >= 6) expected.exec(MIGRATION_V6_UP);
    if (version >= 7) expected.exec(MIGRATION_V7_UP);
    if (version >= 8) expected.exec(MIGRATION_V8_UP);
    const actualShape = JSON.stringify(shape(db));
    if (actualShape !== JSON.stringify(shape(expected))) {
      expected.exec(RUNTIME_PERF_INDEXES_SQL);
      if (actualShape !== JSON.stringify(shape(expected))) throw new Error('Incompatible backup schema shape');
    }
    const counts: Record<string, number> = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]) {
      counts[name] = (db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n;
    }
    return { schemaVersion: version, counts };
  } finally { db.close(); expected.close(); }
}

interface Inspection { schemaVersion: number; counts: Record<string, number> }
type InspectionReply = { ok: true; value: Inspection } | { ok: false; error: string };

/** Full SQLite integrity/foreign-key/schema inspection is CPU-bound and synchronous.
 * Run it on a separate thread so the sole Host event loop can continue serving status/ACK. */
export function inspectDatabaseAsync(filename: string): Promise<Inspection> {
  return new Promise((resolveInspection, rejectInspection) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { operation: 'inspect-database', filename }, execArgv: [],
    });
    let settled = false;
    const fail = (error: Error) => { if (!settled) { settled = true; rejectInspection(error); } };
    worker.once('message', (reply: InspectionReply) => {
      if (settled) return;
      settled = true;
      if (reply.ok) resolveInspection(reply.value);
      else rejectInspection(new Error(reply.error));
    });
    worker.once('error', fail);
    worker.once('exit', code => fail(new Error(`Database inspection worker exited ${code} without a result`)));
  });
}

if (!isMainThread && workerData?.operation === 'inspect-database') {
  try { parentPort?.postMessage({ ok: true, value: inspectDatabase(workerData.filename as string) } satisfies InspectionReply); }
  catch (error) { parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies InspectionReply); }
}

export async function validateBackup(directory: string): Promise<BackupManifest> {
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')));
  const filename = join(directory, manifest.database);
  const stat = lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== manifest.bytes
    || existsSync(`${filename}-wal`) || existsSync(`${filename}-shm`)
    || existsSync(`${filename}-journal`)) throw new Error('Incomplete backup or sidecar present');
  if (await checksum(filename) !== manifest.sha256) throw new Error('Backup checksum mismatch');
  const actual = await inspectDatabaseAsync(filename);
  if (actual.schemaVersion !== manifest.schemaVersion || JSON.stringify(actual.counts) !== JSON.stringify(manifest.counts))
    throw new Error('Backup manifest does not match database');
  return manifest;
}
