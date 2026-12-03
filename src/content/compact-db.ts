import Database from 'better-sqlite3';
import { existsSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { dehydratePromptJson, hydratePromptJson } from './database.js';

export interface CompactionTableResult {
  scanned: number;
  compacted: number;
  parityVerified: number;
}

export interface CompactionResult {
  dbPath: string;
  beforeBytes: number;
  beforeWalBytes: number;
  afterBytes: number;
  afterWalBytes: number;
  savedBytes: number;
  uniqueBlobs: number;
  totalBlobBytes: number;
  archivedClaims: number;
  tables: Record<'jobs' | 'meta_requests' | 'channels' | 'channel_revisions' | 'meta_cache', CompactionTableResult>;
  integrity: string;
}

const ARCHIVE_AGE_MS = 7 * 86400000;

export function compactContentDatabase(dbPath: string, nowMs = Date.now()): CompactionResult {
  const beforeBytes = statSync(dbPath).size;
  const walPath = dbPath + '-wal';
  const beforeWalBytes = existsSync(walPath) ? statSync(walPath).size : 0;

  const db = new Database(dbPath);
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('temp_store = MEMORY');
    db.pragma('cache_size = -131072');
    db.exec(`
      CREATE TABLE IF NOT EXISTS prompt_blobs (sha256 TEXT PRIMARY KEY, text TEXT NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS production_queue_claims_archive (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, job_id TEXT NOT NULL, settled_at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS production_queue_claims_archive_settled ON production_queue_claims_archive(settled_at DESC);
    `);

    const compactSingleKeyTable = (table: 'jobs' | 'meta_requests' | 'channels' | 'meta_cache', pkCol: string): CompactionTableResult => {
      const keys = (db.prepare(`SELECT ${pkCol} pk FROM ${table} ORDER BY rowid`).all() as { pk: string }[]).map(r => r.pk);
      const select = db.prepare(`SELECT json FROM ${table} WHERE ${pkCol}=?`);
      const update = db.prepare(`UPDATE ${table} SET json=? WHERE ${pkCol}=?`);
      let compacted = 0, parityVerified = 0;
      for (let i = 0; i < keys.length; i += 200) {
        const slice = keys.slice(i, i + 200);
        db.transaction(() => {
          for (const pk of slice) {
            const row = select.get(pk) as { json: string } | undefined;
            if (!row) continue;
            const original = hydratePromptJson<unknown>(db, row.json);
            const dehydrated = dehydratePromptJson(db, original);
            if (dehydrated !== row.json) {
              update.run(dehydrated, pk);
              compacted++;
            }
            const roundTrip = hydratePromptJson<unknown>(db, dehydrated);
            if (!isDeepStrictEqual(roundTrip, original)) {
              throw new Error(`Lossless parity check failed for ${table}:${pk}`);
            }
            parityVerified++;
          }
        })();
      }
      return { scanned: keys.length, compacted, parityVerified };
    };

    const compactChannelRevisions = (): CompactionTableResult => {
      const keys = db.prepare('SELECT id, revision FROM channel_revisions ORDER BY rowid').all() as { id: string; revision: number }[];
      const select = db.prepare('SELECT json FROM channel_revisions WHERE id=? AND revision=?');
      const update = db.prepare('UPDATE channel_revisions SET json=? WHERE id=? AND revision=?');
      let compacted = 0, parityVerified = 0;
      for (let i = 0; i < keys.length; i += 200) {
        const slice = keys.slice(i, i + 200);
        db.transaction(() => {
          for (const { id, revision } of slice) {
            const row = select.get(id, revision) as { json: string } | undefined;
            if (!row) continue;
            const original = hydratePromptJson<unknown>(db, row.json);
            const dehydrated = dehydratePromptJson(db, original);
            if (dehydrated !== row.json) {
              update.run(dehydrated, id, revision);
              compacted++;
            }
            const roundTrip = hydratePromptJson<unknown>(db, dehydrated);
            if (!isDeepStrictEqual(roundTrip, original)) {
              throw new Error(`Lossless parity check failed for channel_revisions:${id}:${revision}`);
            }
            parityVerified++;
          }
        })();
      }
      return { scanned: keys.length, compacted, parityVerified };
    };

    const tables: CompactionResult['tables'] = {
      jobs: compactSingleKeyTable('jobs', 'id'),
      meta_requests: compactSingleKeyTable('meta_requests', 'id'),
      channels: compactSingleKeyTable('channels', 'id'),
      channel_revisions: compactChannelRevisions(),
      meta_cache: compactSingleKeyTable('meta_cache', 'key'),
    };

    let archivedClaims = 0;
    const queueRow = db.prepare("SELECT json FROM meta_cache WHERE key='production-queue-state'").get() as { json: string } | undefined;
    if (queueRow) {
      type Claim = { jobId: string; deviceId: string; batchId: string; turnId: string; counted: boolean; createdAt: string; releasedAt?: string };
      type QueueState = { lastDeviceId: string | null; turns: Record<string, { id: string; batchId: string | null }>; claims: Claim[] };
      const state = JSON.parse(queueRow.json) as QueueState;
      if (Array.isArray(state.claims) && state.claims.length > 200) {
        const cutoff = nowMs - ARCHIVE_AGE_MS;
        const activeTurnIds = new Set(Object.values(state.turns ?? {}).map(t => t.id));
        const activeBatchIds = new Set(Object.values(state.turns ?? {}).map(t => t.batchId).filter((b): b is string => !!b));
        const keep: Claim[] = [];
        const toArchive: Claim[] = [];
        for (const c of state.claims) {
          const settledAt = c.releasedAt ?? c.createdAt;
          const settledMs = Date.parse(settledAt);
          if ((c.counted || !!c.releasedAt) && Number.isFinite(settledMs) && settledMs < cutoff && !activeTurnIds.has(c.turnId) && !activeBatchIds.has(c.batchId)) {
            toArchive.push(c);
          } else {
            keep.push(c);
          }
        }
        if (toArchive.length > 0) {
          db.transaction(() => {
            const ins = db.prepare('INSERT OR IGNORE INTO production_queue_claims_archive(id,device_id,job_id,settled_at,json) VALUES(?,?,?,?,?)');
            for (const c of toArchive) {
              const res = ins.run(c.jobId + ':' + c.createdAt, c.deviceId, c.jobId, c.releasedAt ?? c.createdAt, JSON.stringify(c));
              archivedClaims += res.changes;
            }
            state.claims = keep;
            db.prepare("UPDATE meta_cache SET json=? WHERE key='production-queue-state'").run(JSON.stringify(state));
          })();
        }
      }
    }

    const preVacuumIntegrity = String(db.pragma('integrity_check', { simple: true }));
    if (preVacuumIntegrity !== 'ok') {
      throw new Error(`Pre-VACUUM integrity check failed: ${preVacuumIntegrity}`);
    }

    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    db.exec('ANALYZE');
    db.pragma('wal_checkpoint(TRUNCATE)');

    const postVacuumIntegrity = String(db.pragma('integrity_check', { simple: true }));
    if (postVacuumIntegrity !== 'ok') {
      throw new Error(`Post-VACUUM integrity check failed: ${postVacuumIntegrity}`);
    }

    const blobStats = db.prepare('SELECT count(*) n, coalesce(sum(bytes),0) b FROM prompt_blobs').get() as { n: number; b: number };
    db.close();

    const afterBytes = statSync(dbPath).size;
    const afterWalBytes = existsSync(walPath) ? statSync(walPath).size : 0;
    return {
      dbPath,
      beforeBytes,
      beforeWalBytes,
      afterBytes,
      afterWalBytes,
      savedBytes: beforeBytes + beforeWalBytes - (afterBytes + afterWalBytes),
      uniqueBlobs: blobStats.n,
      totalBlobBytes: blobStats.b,
      archivedClaims,
      tables,
      integrity: postVacuumIntegrity,
    };
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}
