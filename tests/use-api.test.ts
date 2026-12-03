import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiServer } from '../src/api/server.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';

test('authenticated use/Undo API keeps idempotent history and rejects stale action ids', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'v2-use-api-'));
  const db = openDatabase(path.join(directory, 'business.db'));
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
  const token = 'u'.repeat(64);
  const api = createApiServer({ db, repos, token, allowedOrigins: [], commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
  const headers = { authorization: `Bearer ${token}` };
  try {
    const post = (url: string, payload: Record<string, unknown>) => api.inject({ method: 'POST', url, headers, payload });
    assert.equal((await api.inject({ method: 'GET', url: '/api/v1/products?roundId=r', headers })).statusCode, 200);
    assert.equal(repos.useEvents.listForProduct('1', '2').length, 0);
    const first = (await post('/api/v1/use-events', { observationId: 'o', actionId: 'click_00000001' })).json().event;
    assert.equal((await post('/api/v1/use-events', { observationId: 'o', actionId: 'click_00000001' })).json().event.useEventId, first.useEventId);
    assert.equal((await post('/api/v1/use-events', { observationId: 'other', actionId: 'click_00000001' })).statusCode, 409);
    assert.equal((await post('/api/v1/use-events', { observationId: 'o', actionId: 'bad' })).statusCode, 400);
    const undoUrl = `/api/v1/use-events/${first.useEventId}/undo`;
    const undo = (await post(undoUrl, { actionId: 'undo_00000001' })).json().event;
    assert.equal((await post(undoUrl, { actionId: 'undo_00000001' })).json().event.useEventId, undo.useEventId);
    assert.equal((await post(undoUrl, { actionId: 'undo_00000002' })).statusCode, 409);
    const history = (await api.inject({ method: 'GET', url: '/api/v1/use-events?shopId=1&itemId=2', headers })).json();
    assert.equal(history.events.length, 2); assert.equal(history.lastEffectiveUse, null);
    assert.equal((await api.inject({ method: 'GET', url: '/api/v1/use-events?shopId=1&itemId=2' })).statusCode, 401);
  } finally { await api.close(); db.close(); rmSync(directory, { recursive: true, force: true }); }
});
