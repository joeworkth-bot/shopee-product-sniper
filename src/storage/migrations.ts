import type Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIGRATION_V1_DOWN, MIGRATION_V1_UP, MIGRATION_V2_DOWN, MIGRATION_V2_UP, MIGRATION_V3_UP, MIGRATION_V3_DOWN, MIGRATION_V4_UP, MIGRATION_V4_DOWN, MIGRATION_V5_UP,MIGRATION_V5_DOWN,MIGRATION_V6_UP,MIGRATION_V6_DOWN,MIGRATION_V7_UP,MIGRATION_V7_DOWN,MIGRATION_V8_UP,MIGRATION_V8_DOWN, SCHEMA_VERSION } from './schema.js';

export interface Migration {
  version: number;
  name: string;
  up: string;
  down: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {version:8,name:'hybrid-catalog-and-store-discoveries',up:MIGRATION_V8_UP,down:MIGRATION_V8_DOWN},
  {version:7,name:'scout-pool-and-alerts',up:MIGRATION_V7_UP,down:MIGRATION_V7_DOWN},
  {version:6,name:'separate-rolling-reserve-cohort',up:MIGRATION_V6_UP,down:MIGRATION_V6_DOWN},
  {version:5,name:'score-policy-and-selection-evidence',up:MIGRATION_V5_UP,down:MIGRATION_V5_DOWN},
  { version: 1, name: 'business-foundation', up: MIGRATION_V1_UP, down: MIGRATION_V1_DOWN },
  { version: 2, name: 'runtime-ingest-fence', up: MIGRATION_V2_UP, down: MIGRATION_V2_DOWN },
  { version: 3, name: 'daily-selection-revisions', up: MIGRATION_V3_UP, down: MIGRATION_V3_DOWN },
  { version: 4, name: 'scan-incident-history', up: MIGRATION_V4_UP, down: MIGRATION_V4_DOWN },
];

function now(): string {
  return new Date().toISOString();
}

export function readSchemaVersion(db: Database.Database): number {
  return Number(db.pragma('user_version', { simple: true }));
}

function setSchemaVersion(db: Database.Database, version: number): void {
  db.pragma(`user_version = ${version}`);
}

function applyMigration(db:Database.Database,migration:Migration,up:boolean):void {
  const rebuild=migration.version===6,foreignKeys=Number(db.pragma('foreign_keys',{simple:true}));
  if(rebuild&&db.inTransaction)throw Error('Reserve migration requires committed state');
  if(rebuild&&!up&&db.prepare("SELECT 1 FROM daily_sets WHERE kind='reserve'").get())throw Error('Cannot downgrade while reserve cohorts exist');
  if(rebuild)db.pragma('foreign_keys=OFF');
  try{db.transaction(()=>{
    if(!up)db.prepare('DELETE FROM schema_migrations WHERE version=?').run(migration.version);
    db.exec(up?migration.up:migration.down);
    if(up)db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)').run(migration.version,migration.name,now());
    if(rebuild&&(db.pragma('foreign_key_check') as unknown[]).length)throw Error('Reserve migration foreign-key check failed');
    setSchemaVersion(db,up?migration.version:migration.version-1);
  })();}finally{if(rebuild)db.pragma('foreign_keys='+foreignKeys);}
}

export function migrateTo(db: Database.Database, targetVersion = SCHEMA_VERSION): number {
  if (!Number.isInteger(targetVersion) || targetVersion < 0 || targetVersion > SCHEMA_VERSION) {
    throw new RangeError(`Unsupported schema version: ${targetVersion}`);
  }
  let current = readSchemaVersion(db);
  if (current > SCHEMA_VERSION) throw new Error(`Database schema ${current} is newer than supported ${SCHEMA_VERSION}`);

  if (current !== targetVersion && current > 0 && db.name !== ':memory:') {
    if (db.inTransaction) throw new Error('Migration requires committed state outside a transaction');
    const safety = spawnSync(process.execPath, [fileURLToPath(new URL('../backup/backup.js', import.meta.url)),
      db.name, join(dirname(db.name), 'backups')], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
    if (safety.error || safety.status !== 0) throw new Error('Migration safety backup failed; schema unchanged', { cause: safety.error });
  }

  while (current < targetVersion) {
    const migration = MIGRATIONS.find(candidate => candidate.version === current + 1);
    if (!migration) throw new Error(`Missing migration ${current + 1}`);
    applyMigration(db,migration,true);
    current = migration.version;
  }

  while (current > targetVersion) {
    const migration = MIGRATIONS.find(candidate => candidate.version === current);
    if (!migration) throw new Error(`Missing migration ${current}`);
    applyMigration(db,migration,false);
    current = migration.version - 1;
  }

  return current;
}

export function integrityCheck(db: Database.Database): string {
  return String(db.pragma('integrity_check', { simple: true }));
}
