import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiServer } from '../src/api/server.js';
import { createShortlistService } from '../src/core/shortlist.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';

test('shortlist persists across rounds/days, reports latest evidence without an age gate, and API actions create no use event', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'v2-shortlist-'));
  const db = openDatabase(path.join(directory, 'business.db'));
  const repos = createRepositories(db);
  repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 50, traits: [] });
  const at = new Date().toISOString();
  for (const roundId of ['r1', 'r2']) repos.rounds.create({ roundId, slot: roundId, purpose: 'normal', status: 'complete',
    startedAt: at, finishedAt: at, configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null,
    accountRef: null, profileRef: null, sessionEpoch: null });
  const observation: ObservationRecord = { observationId: 'o1', roundId: 'r1', storeKey: 's', shopId: '1', itemId: '2', title: 'Item',
    imageUrl: null, productUrl: 'https://shopee.co.th/item-i.1.2', observedAt: at, postedAt: null, price: null, rating: null,
    salesValue: null, salesRaw: null, salesPrecision: 'unknown', salesMetric: 'unknown', salesSource: 'none', extraComm: true,
    identityEvidence: 'configured-shop', adapterVersion: 'v4', pageIndex: 0, cardText: 'Item', badge: 'ExtraCOMM',
    evidenceSource: 'react', rawCtime: null, historicalSold: null, periodSold: null, dateStatus: 'missing', dateSource: 'none',
    dateCandidates: [], dateIncomplete: false };
  repos.observations.insert(observation);
  repos.observations.insert({ ...observation, observationId: 'o2', roundId: 'r2' });
  const token = 'l'.repeat(64);
  const api = createApiServer({ db, repos, token, allowedOrigins: [], commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
  try {
    const shortlist = createShortlistService(db, repos);
    const first = shortlist.save('o1', 'watch');
    assert.equal(shortlist.save('o2', 'watch again').shortlistId, first.shortlistId);
    const listed = shortlist.list()[0];
    assert.equal(listed?.latestObservationId, 'o2');
    assert.equal(listed?.lastSeenAt, at);
    assert.equal(Object.hasOwn(listed!, 'fresh'), false);
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await api.inject({ method: 'POST', url: '/api/v1/shortlist', headers,
      payload: { observationId: 'o1', note: 'still watching' } })).statusCode, 201);
    assert.equal((await api.inject({ method: 'GET', url: '/api/v1/shortlist', headers })).json().items.length, 1);
    const daily = (await api.inject({ method: 'POST', url: '/api/v1/daily/refresh', headers })).json();
    assert.equal(daily.selectedCount, 1);
    assert.equal((await api.inject({ method: 'GET', url: '/api/v1/daily', headers })).statusCode, 200);
    const copied = (await api.inject({ method: 'GET', url: `/api/v1/daily/items/${daily.items[0].dailyItemId}/copy`, headers })).json();
    assert.equal(copied.text, observation.productUrl);
    const csv = await api.inject({ method: 'GET', url: '/api/v1/daily/export.csv', headers });
    assert.equal(csv.statusCode, 200); assert.match(csv.body, /product_url/); assert.match(csv.body, /item-i\.1\.2/);
    const withdrawn = (await api.inject({ method: 'POST', url: `/api/v1/daily/items/${daily.items[0].dailyItemId}/withdraw`, headers,
      payload: { kind: 'extra-comm-disappeared', verifiedAt: at, reference: 'manual-check:badge-absent' } })).json();
    assert.equal(withdrawn.selectedCount, 0);
    assert.equal(withdrawn.items[0].status, 'removed');
    assert.equal(repos.useEvents.listForProduct('1', '2').length, 0);
  } finally { await api.close(); db.close(); rmSync(directory, { recursive: true, force: true }); }
});
