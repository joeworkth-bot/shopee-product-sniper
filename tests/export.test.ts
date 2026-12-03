import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApiServer } from '../src/api/server.js';
import { bangkokDate } from '../src/core/use-events.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';

test('UTF-8 CSV escapes formulas, quotes and newlines, preserves precision and normal links without use events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-ui-csv-')); const db = openDatabase(join(dir, 'data.sqlite'));
  const repos = createRepositories(db); const token = 'c'.repeat(64);
  const api = createApiServer({db, repos, token, allowedOrigins: [], commands: {scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed'}});
  try {
    repos.stores.create({key: 's', name: 'ร้านทดสอบ', url: 'https://shopee.co.th/shop', shopId: '1', limit: 5, traits: []});
    repos.rounds.create({roundId: 'r', slot: 'fixture', purpose: 'normal', status: 'complete', startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(), configHash: null, candidateId: null, sourceHash: null, buildHash: null,
      policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null});
    const date = bangkokDate(new Date().toISOString());
    repos.dailySets.create({dailySetId: 'd', localDate: date, targetCount: 3, status: 'fixed'});
    for (let index = 1; index <= 3; index++) {
      const record: ObservationRecord = {observationId: `o${index}`, roundId: 'r', storeKey: 's', shopId: '1', itemId: String(index),
        title: index === 1 ? '=สูตร,"ไทย"\r\nบรรทัดใหม่' : `สินค้า ${index}`, imageUrl: null,
        productUrl: `https://shopee.co.th/product-i.1.${index}`, observedAt: new Date().toISOString(), postedAt: index === 3 ? null : '2026-09-20T00:00:00Z',
        price: null, rating: null, salesValue: index === 3 ? null : index, salesRaw: index === 1 ? '1k+' : index === 3 ? null : '2',
        salesPrecision: index === 1 ? 'rounded' : index === 3 ? 'unknown' : 'exact', salesMetric: 'displayed', salesSource: 'dom', extraComm: true,
        identityEvidence: 'configured-shop', adapterVersion: 'fixture', pageIndex: 0, cardText: 'fixture', badge: 'ExtraCOMM', evidenceSource: 'react',
        rawCtime: null, historicalSold: null, periodSold: null, dateStatus: index === 3 ? 'missing' : 'valid',
        dateSource: index === 3 ? 'none' : 'react', dateCandidates: [], dateIncomplete: false};
      repos.observations.insert(record);
      repos.dailyItems.create({dailyItemId: `d${index}`, dailySetId: 'd', observationId: record.observationId, shopId: '1', itemId: String(index),
        rank: index, selectionGroup: 'new', status: 'selected'});
    }
    const response = await api.inject({method: 'GET', url: '/api/v1/daily/export.csv', headers: {authorization: `Bearer ${token}`}});
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-type'] as string, /text\/csv; charset=utf-8/);
    const csv = response.body;
    assert.ok(csv.startsWith('\uFEFFrank,'));
    assert.equal(csv.trimEnd().split('\r\n').length, 4);
    assert.match(csv, /"'=สูตร,""ไทย""  บรรทัดใหม่"/);
    assert.match(csv, /"rounded"/); assert.match(csv, /"unknown"/);
    assert.match(csv, /"https:\/\/shopee\.co\.th\/product-i\.1\.3"/);
    assert.equal(repos.useEvents.listForProduct('1', '1', 50).length, 0);
  } finally { await api.close(); db.close(); rmSync(dir, {recursive: true, force: true}); }
});
