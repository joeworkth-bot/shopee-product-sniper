import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { createBackup, syncFile, writeExclusiveJson } from './backup.js';
import { checksum, inspectDatabase, validateBackup } from './manifest.js';
import { SCHEMA_VERSION } from '../storage/schema.js';
import { createRepositories } from '../storage/repositories.js';
import { manualResume, pauseQueue } from '../runtime/jobs.js';
import { MAINTENANCE_FILE, assertNotRestoring, lockStoppedRuntime, runtimePaths, waitForStoppedRuntime } from '../runtime/maintenance.js';

const uuid = z.string().uuid();
const markerSchema = z.object({ operationId: uuid, backupId: uuid }).strict();
const readySchema = z.object({ originalSha256: z.string().regex(/^[a-f0-9]{64}$/),
  targetSha256: z.string().regex(/^[a-f0-9]{64}$/), safetyId: uuid }).strict();
const completionSchema = z.object({ outcome: z.enum(['restored', 'rolled-back']), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type RestorePoint = 'stopped' | 'safety' | 'staged' | 'original-moved' | 'swapped' | 'validated';
export interface RestoreOptions {
  checkpoint?: (point: RestorePoint) => void;
  recordCheckpoint?: (name: string, pending: string) => void;
  stopTimeoutMs?: number;
}

/** Native hard-link publication is atomic and exclusive on NTFS: readers see
 * either no record or the fully flushed record. Unsupported filesystems fail
 * closed. Incomplete precursor files remain unreferenced and are never read. */
function publishRecord(filename: string, value: unknown, checkpoint?: RestoreOptions['recordCheckpoint']): void {
  const pending = `${filename}.${randomUUID()}.pending`;
  writeExclusiveJson(pending, value);
  checkpoint?.(filename, pending);
  linkSync(pending, filename);
  syncFile(filename);
}

function regularDirectory(directory: string): void {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Restore directory must not be a link');
}
function operation(stateDir: string) {
  const paths = runtimePaths(stateDir);
  const marker = markerSchema.parse(JSON.parse(readFileSync(join(paths.root, MAINTENANCE_FILE), 'utf8')));
  const dir = join(paths.operations, marker.operationId);
  regularDirectory(paths.operations); regularDirectory(dir);
  return { ...paths, ...marker, dir };
}
function cloneExclusive(source: string, target: string): void {
  copyFileSync(source, target, constants.COPYFILE_EXCL); syncFile(target);
}
function rejectSidecars(database: string): void {
  if (['-wal', '-shm', '-journal'].some(suffix => existsSync(database + suffix)))
    throw new Error('Unexpected active database sidecar; maintenance retained');
}
async function checkStandalone(database: string, expected?: string): Promise<string> {
  rejectSidecars(database);
  inspectDatabase(database);
  const actual = await checksum(database);
  if (expected && actual !== expected) throw new Error('Restore database checksum mismatch');
  return actual;
}
function preserveActive(database: string, dir: string): void {
  const rejected = join(dir, `displaced-${randomUUID()}.sqlite`);
  if (existsSync(database)) renameSync(database, rejected);
  for (const suffix of ['-wal', '-shm', '-journal'])
    if (existsSync(database + suffix)) renameSync(database + suffix, rejected + suffix);
}

/** Idempotent rollback: original bytes stay archived, even if recovery itself is interrupted. */
async function recoverLocked(stateDir: string, options: RestoreOptions = {}): Promise<void> {
  const op = operation(stateDir);
  const rolledBack = join(op.dir, 'rolled-back.json');
  if (existsSync(rolledBack)) {
    const done = completionSchema.parse(JSON.parse(readFileSync(rolledBack, 'utf8')));
    try { await checkStandalone(op.database, done.sha256); return; }
    catch { /* Interrupted Resume or damaged active DB: use preserved original below. */ }
  }
  const original = existsSync(join(op.dir, 'original.sqlite')) ? join(op.dir, 'original.sqlite') : join(op.dir, 'resume-original.sqlite');
  if (existsSync(original)) {
    const expected = original.endsWith('resume-original.sqlite')
      ? completionSchema.parse(JSON.parse(readFileSync(rolledBack, 'utf8'))).sha256
      : readySchema.parse(JSON.parse(readFileSync(join(op.dir, 'ready.json'), 'utf8'))).originalSha256;
    await checkStandalone(original, expected);
    const recovery = join(op.dir, `recovery-${randomUUID()}.sqlite`);
    cloneExclusive(original, recovery);
    await checkStandalone(recovery, expected);
    preserveActive(op.database, op.dir);
    renameSync(recovery, op.database); syncFile(op.database);
    await checkStandalone(op.database, expected);
  } else {
    // Before original-moved, the live database has not been replaced. Normalize WAL
    // only after all runtime owners are fenced; this also recovers pre-swap crashes.
    const current = new Database(op.database, { fileMustExist: true });
    try { current.pragma('wal_checkpoint(TRUNCATE)'); current.pragma('journal_mode = DELETE'); }
    finally { current.close(); }
    if (existsSync(join(op.dir, 'ready.json'))) {
      const ready = readySchema.parse(JSON.parse(readFileSync(join(op.dir, 'ready.json'), 'utf8')));
      await checkStandalone(op.database, ready.originalSha256);
    }
  }
  const restoredHash = await checkStandalone(op.database);
  if (!existsSync(rolledBack)) publishRecord(rolledBack, { outcome: 'rolled-back', sha256: restoredHash }, options.recordCheckpoint);
  else {
    const done = completionSchema.parse(JSON.parse(readFileSync(rolledBack, 'utf8')));
    if (done.sha256 !== restoredHash) throw new Error('Recovered state conflicts with rollback record');
  }
}

export async function restoreRuntime(stateDir: string, backupId: string, options: RestoreOptions = {}) {
  const paths = runtimePaths(stateDir);
  assertNotRestoring(paths.root); uuid.parse(backupId);
  regularDirectory(paths.backups);
  const backup = join(paths.backups, backupId); regularDirectory(backup);
  const manifest = await validateBackup(backup);
  if (manifest.backupId !== backupId || manifest.schemaVersion !== SCHEMA_VERSION) throw new Error('Incompatible restore schema or backup identity');
  if (!existsSync(paths.database)) throw new Error('Runtime database missing');
  mkdirSync(paths.operations, { recursive: true }); regularDirectory(paths.operations);
  const operationId = randomUUID(); const dir = join(paths.operations, operationId); mkdirSync(dir);
  // A persistent marker stops watchdog and Host, including all subsequent launches.
  publishRecord(join(paths.root, MAINTENANCE_FILE), { operationId, backupId }, options.recordCheckpoint);
  let release: (() => void) | undefined;
  try {
    release = await waitForStoppedRuntime(paths.root, options.stopTimeoutMs);
    options.checkpoint?.('stopped');
    const current = new Database(paths.database, { fileMustExist: true });
    let safetyId: string;
    try {
      current.pragma('busy_timeout = 5000'); current.pragma('synchronous = FULL');
      const safety = await createBackup(current, paths.backups, { kind: 'restore-safety' });
      safetyId = safety.manifest.backupId;
      current.pragma('wal_checkpoint(TRUNCATE)'); current.pragma('journal_mode = DELETE');
    } finally { current.close(); }
    options.checkpoint?.('safety');
    const originalSha256 = await checkStandalone(paths.database);
    const staged = join(dir, 'staged.sqlite');
    cloneExclusive(join(backup, manifest.database), staged);
    await checkStandalone(staged, manifest.sha256); // detects source changes during copy
    options.checkpoint?.('staged');
    publishRecord(join(dir, 'ready.json'), { originalSha256, targetSha256: manifest.sha256, safetyId }, options.recordCheckpoint);
    renameSync(paths.database, join(dir, 'original.sqlite')); syncFile(join(dir, 'original.sqlite'));
    options.checkpoint?.('original-moved');
    renameSync(staged, paths.database); syncFile(paths.database);
    options.checkpoint?.('swapped');
    await checkStandalone(paths.database, manifest.sha256);
    options.checkpoint?.('validated');
    publishRecord(join(dir, 'complete.json'), { outcome: 'restored', sha256: manifest.sha256 }, options.recordCheckpoint);
    return { operationId, backupId, safetyId, state: 'maintenance' as const };
  } catch (error) {
    if (release) {
      try { await recoverLocked(paths.root, options); }
      catch (recoveryError) { throw new AggregateError([error, recoveryError], 'Restore failed; recovery required, maintenance retained'); }
    }
    throw error;
  } finally { release?.(); }
}

export async function recoverRestore(stateDir: string, options: RestoreOptions = {}): Promise<void> {
  const op = operation(stateDir);
  const release = await waitForStoppedRuntime(op.root);
  try { await recoverLocked(op.root, options); } finally { release(); }
}

export interface CheckedSession { roundId: string; sessionEpoch: string; accountRef: string; profileRef: string }
export async function resumeAfterRestore(stateDir: string, session?: CheckedSession,
  checkpoint?: (point: 'resume-committed') => void): Promise<void> {
  const op = operation(stateDir);
  const release = lockStoppedRuntime(op.root);
  try {
    const donePath = existsSync(join(op.dir, 'rolled-back.json')) ? join(op.dir, 'rolled-back.json') : join(op.dir, 'complete.json');
    const done = completionSchema.parse(JSON.parse(readFileSync(donePath, 'utf8')));
    await checkStandalone(op.database, done.sha256);
    // Even a restore aborted before swap needs a preserved pre-Resume database.
    const resumeOriginal = join(op.dir, 'resume-original.sqlite');
    if (existsSync(resumeOriginal) && await checksum(resumeOriginal) !== done.sha256)
      renameSync(resumeOriginal, join(op.dir, `prior-resume-${randomUUID()}.sqlite`));
    if (!existsSync(resumeOriginal)) {
      const pending = join(op.dir, `resume-${randomUUID()}.partial`);
      cloneExclusive(op.database, pending); await checkStandalone(pending, done.sha256);
      renameSync(pending, resumeOriginal); syncFile(resumeOriginal);
    } else await checkStandalone(resumeOriginal, done.sha256);
    const db = new Database(op.database, { fileMustExist: true });
    try {
      db.pragma('foreign_keys = ON'); db.pragma('synchronous = FULL');
      const repos = createRepositories(db); const latest = repos.rounds.latestNormal();
      if (latest && latest.status !== 'complete') {
        if (!session || session.roundId !== latest.roundId || session.sessionEpoch !== latest.sessionEpoch
          || session.accountRef !== latest.accountRef || session.profileRef !== latest.profileRef)
          throw new Error('Manual session check required after restore');
        db.transaction(() => {
          if (latest.status === 'running' || latest.status === 'queued') pauseQueue(db, repos, latest.roundId, 'restore-maintenance');
          manualResume(db, repos, session.roundId, session.sessionEpoch, session.accountRef, session.profileRef);
        })();
      }
    } finally { db.close(); }
    checkpoint?.('resume-committed');
    // Resume authorizes scheduling but still requires a separate explicit start.
    // A stop marker prevents any existing launcher from interpreting this as start.
    const stop = join(op.root, '.runtime-stop');
    if (!existsSync(stop)) publishRecord(stop, { reason: 'restore-resume-awaiting-start' });
    unlinkSync(join(op.root, MAINTENANCE_FILE));
  } finally { release(); }
}
