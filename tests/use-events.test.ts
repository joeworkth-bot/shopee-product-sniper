import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bangkokDate, createUseEventService } from '../src/core/use-events.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';

export function useFixture(run: (context: { db: ReturnType<typeof openDatabase>; repos: ReturnType<typeof createRepositories>; observation: ObservationRecord }) => void): void {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'v2-use-'));
  const db = openDatabase(path.join(directory, 'business.db'));
  try {
    const repos = createRepositories(db);
    repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 50, traits: [] });
    repos.rounds.create({ roundId: 'r', slot: '2026-09-25', purpose: 'normal', status: 'complete', startedAt: '2026-09-25T00:00:00Z',
      finishedAt: '2026-09-25T00:01:00Z', configHash: null, candidateId: null, sourceHash: null, buildHash: null,
      policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null });
    const observation: ObservationRecord = { observationId: 'o', roundId: 'r', storeKey: 's', shopId: '1', itemId: '2', title: 'Item',
      imageUrl: null, productUrl: 'https://shopee.co.th/item-i.1.2', observedAt: '2026-09-25T00:00:00Z', postedAt: null,
      price: null, rating: null, salesValue: null, salesRaw: null, salesPrecision: 'unknown', salesMetric: 'unknown', salesSource: 'none',
      extraComm: true, identityEvidence: 'configured-shop', adapterVersion: 'v4', pageIndex: 0, cardText: 'Item', badge: 'ExtraCOMM',
      evidenceSource: 'react', rawCtime: null, historicalSold: null, periodSold: null, dateStatus: 'missing', dateSource: 'none',
      dateCandidates: [], dateIncomplete: false };
    repos.observations.insert(observation);
    run({ db, repos, observation });
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
}

test('use action retries return one event while a later genuine action creates another', () => useFixture(({ db, repos }) => {
  const uses = createUseEventService(db, repos);
  const first = uses.markUsed('o', 'action_first_0001', '2026-09-25T01:00:00Z');
  assert.equal(uses.markUsed('o', 'action_first_0001', '2026-09-25T04:00:00Z').useEventId, first.useEventId);
  assert.throws(() => uses.markUsed('wrong', 'action_first_0001'), /conflict/);
  const second = uses.markUsed('o', 'action_second_0002', '2026-09-25T03:00:00Z');
  assert.notEqual(second.useEventId, first.useEventId);
  assert.equal(uses.history('1', '2').events.length, 2);
  assert.equal(uses.history('1', '2').lastEffectiveUse?.useEventId, second.useEventId);
}));

test('Undo reverses the selected event, retains audit, and recomputes last effective use', () => useFixture(({ db, repos }) => {
  const uses = createUseEventService(db, repos);
  const first = uses.markUsed('o', 'action_first_0001', '2026-09-25T01:00:00Z');
  const second = uses.markUsed('o', 'action_second_0002', '2026-09-25T03:00:00Z');
  const reversal = uses.undo(second.useEventId, 'undo_second_0001', 'mistake', '2026-09-25T04:00:00Z');
  assert.equal(uses.undo(second.useEventId, 'undo_second_0001').useEventId, reversal.useEventId);
  assert.equal(uses.history('1', '2').lastEffectiveUse?.useEventId, first.useEventId);
  assert.throws(() => uses.undo(second.useEventId, 'undo_second_0002'), /already reversed/);
  assert.throws(() => uses.undo(reversal.useEventId, 'undo_reversal_0001'), /Invalid reversal/);
  uses.undo(first.useEventId, 'undo_first_0001');
  assert.equal(uses.history('1', '2').lastEffectiveUse, null);
  assert.equal(uses.history('1', '2').events.length, 4);
}));

test('mark-used updates current daily history atomically; shortlist creates no use', () => useFixture(({ db, repos }) => {
  repos.dailySets.create({ dailySetId: 'd', localDate: '2026-09-25', targetCount: 70, status: 'draft' });
  repos.dailyItems.create({ dailyItemId: 'di', dailySetId: 'd', observationId: 'o', shopId: '1', itemId: '2', rank: 1,
    selectionGroup: 'new', status: 'selected' });
  repos.shortlists.create({ shortlistId: 'sl', observationId: 'o', shopId: '1', itemId: '2', note: null, status: 'active' });
  assert.equal(repos.useEvents.listForProduct('1', '2').length, 0);
  const uses = createUseEventService(db, repos);
  const event = uses.markUsed('o', 'action_first_0001', '2026-09-24T18:00:00Z');
  assert.equal(bangkokDate(event.occurredAt), '2026-09-25');
  assert.equal((db.prepare('SELECT status FROM daily_items WHERE daily_item_id = ?').get('di') as { status: string }).status, 'used');
  uses.undo(event.useEventId, 'undo_first_0001');
  assert.equal((db.prepare('SELECT status FROM daily_items WHERE daily_item_id = ?').get('di') as { status: string }).status, 'used');
}));


test('Bangkok calendar preserves midnight boundaries, explicit offsets and historical IANA rules across repeated calls',()=>{
 for(let i=0;i<2;i++){
  assert.equal(bangkokDate('2026-10-19T16:59:59.999Z'),'2026-10-19');
  assert.equal(bangkokDate('2026-10-19T17:00:00.000Z'),'2026-10-20');
  assert.equal(bangkokDate('2026-10-20T00:00:00+07:00'),'2026-10-20');
  assert.equal(bangkokDate('1900-01-01T17:10:00.000Z'),'1900-01-01');
  assert.throws(()=>bangkokDate('not-a-time'),/Invalid use time/);
 }
});
