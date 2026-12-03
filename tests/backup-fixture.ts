import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type SqliteDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { createSelectionService } from '../src/core/selection-service.js';
import { createShortlistService } from '../src/core/shortlist.js';
import { createUseEventService } from '../src/core/use-events.js';

export function backupFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'v2-backup-'));
  const filename = join(directory, 'runtime.sqlite');
  const db = openDatabase(filename);
  const repos = createRepositories(db);
  const at = '2026-09-25T00:00:00Z';
  repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 50, traits: [] });
  repos.rounds.create({ roundId: 'r', slot: '2026-09-25', purpose: 'normal', status: 'complete', startedAt: at,
    finishedAt: at, configHash: null, candidateId: null, sourceHash: null, buildHash: null,
    policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null });
  repos.observations.insert({ observationId: 'o', roundId: 'r', storeKey: 's', shopId: '1', itemId: '2', title: 'Item',
    imageUrl: null, productUrl: 'https://shopee.co.th/item-i.1.2', observedAt: at, postedAt: null,
    price: null, rating: null, salesValue: null, salesRaw: null, salesPrecision: 'unknown', salesMetric: 'unknown', salesSource: 'none',
    extraComm: true, identityEvidence: 'configured-shop', adapterVersion: 'v4', pageIndex: 0, cardText: 'Item', badge: 'ExtraCOMM',
    evidenceSource: 'react', rawCtime: null, historicalSold: null, periodSold: null, dateStatus: 'missing', dateSource: 'none',
    dateCandidates: [], dateIncomplete: false });
  repos.settings.set({ key: 'api:daily-target', value: { count: 1 } });
  createSelectionService(db, repos).refresh(at);
  createShortlistService(db, repos).save('o', 'keep');
  const uses = createUseEventService(db, repos);
  const used = uses.markUsed('o', 'backup_use_0001', at);
  uses.undo(used.useEventId, 'backup_undo_0001', 'correction');
  return { directory, filename, db, repos, cleanup: () => {
    if (db.open) db.close(); rmSync(directory, { recursive: true, force: true });
  } };
}

export function allRows(db: SqliteDatabase): Record<string, unknown[]> {
  return Object.fromEntries((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name: string}[])
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}
