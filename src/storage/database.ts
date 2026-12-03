import Database from 'better-sqlite3';
import { integrityCheck, migrateTo, readSchemaVersion } from './migrations.js';
import { RUNTIME_PERF_INDEXES_SQL, SCHEMA_VERSION } from './schema.js';

export type SqliteDatabase = Database.Database;

export interface OpenDatabaseOptions {
  readonly?: boolean;
  migrate?: boolean;
  fileMustExist?: boolean;
}

export function openDatabase(filename: string, options: OpenDatabaseOptions = {}): SqliteDatabase {
  const db = new Database(filename, {
    readonly: options.readonly ?? false,
    fileMustExist: options.fileMustExist ?? options.readonly ?? false,
  });
  try {
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
  db.pragma('cache_size = -65536');
  db.pragma('mmap_size = 134217728');
  if (!options.readonly) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    if (options.migrate ?? true) migrateTo(db, SCHEMA_VERSION);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='observations'").get()) {
      db.exec(RUNTIME_PERF_INDEXES_SQL);
    }
  }
  return db;
  } catch (error) { db.close(); throw error; }
}

export function schemaVersion(db: SqliteDatabase): number {
  return readSchemaVersion(db);
}

export function rollbackTo(db: SqliteDatabase, targetVersion: number): void {
  migrateTo(db, targetVersion);
}

export function inTransaction<T>(db: SqliteDatabase, work: () => T): T {
  return db.transaction(work)();
}

export function verifyIntegrity(db: SqliteDatabase): void {
  const result = integrityCheck(db);
  if (result !== 'ok') throw new Error(`SQLite integrity check failed: ${result}`);
}
