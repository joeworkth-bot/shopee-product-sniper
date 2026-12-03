import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiServer } from '../src/api/server.js';
import { createDiscoveryService } from '../src/core/discovery.js';
import { createScoreService } from '../src/core/score-service.js';
import { createSelectionService } from '../src/core/selection-service.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';
import {contentFixture} from './content-fixtures.js';

test('history survives runtime-only source changes but retains collector and provenance fences',()=>{
 const f=contentFixture();try{
  const current=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!,hash='a'.repeat(64),other='b'.repeat(64);
  f.db.prepare('UPDATE rounds SET source_hash=?,build_hash=? WHERE round_id=?').run(hash,hash,'r');
  f.repos.rounds.create({...round,roundId:'prior',sourceHash:other,buildHash:hash});
  f.repos.observations.insert({...current,observationId:'prior-1',roundId:'prior',observedAt:new Date(Date.parse(current.observedAt)-86400000).toISOString()});
  const history=()=>f.repos.observations.scoreHistory('1','1',current.observedAt,'r').map(x=>x.observationId);
  assert.deepEqual(history(),['r-1','prior-1']);
  const peer=f.repos.observations.get('r-2')!;
  f.repos.observations.insert({...peer,observationId:'prior-2',roundId:'prior',adapterVersion:'different'});
  assert.equal(createScoreService(f.db,f.repos).createReadContext().livePeers('r','prior','s').length,1,'incompatible adapter peers cannot supply baseline');
  f.db.prepare("UPDATE observations SET adapter_version=? WHERE observation_id='prior-2'").run(peer.adapterVersion);
  assert.equal(createScoreService(f.db,f.repos).createReadContext().livePeers('r','prior','s').length,2);
  f.db.prepare("UPDATE observations SET adapter_version='' WHERE observation_id IN ('r-2','prior-2')").run();
  assert.equal(createScoreService(f.db,f.repos).createReadContext().livePeers('r','prior','s').length,1,'unknown peer adapters do not prove compatibility');
  f.db.prepare("UPDATE rounds SET source_hash=? WHERE round_id='prior'").run(hash);
  assert.equal(createScoreService(f.db,f.repos).createReadContext().livePeers('r','prior','s').length,2,'same source retains legacy peer behavior');
  f.db.prepare("UPDATE rounds SET source_hash=? WHERE round_id='prior'").run(other);
  f.db.prepare("UPDATE observations SET adapter_version=? WHERE observation_id IN ('r-2','prior-2')").run(peer.adapterVersion);
  f.repos.cohorts.create({cohortId:other,candidateId:'test',sourceHash:null,buildHash:null,configHash:null,policyHash:null,route:null,adapterVersion:null,accountRef:null,profileRef:null,sessionEpoch:null});
  for(const column of ['build_hash','config_hash','policy_hash','account_ref','profile_ref','session_epoch','cohort_id','candidate_id']){
   const original=f.db.prepare(`SELECT ${column} v FROM rounds WHERE round_id='prior'`).get() as {v:string|null};
   f.db.prepare(`UPDATE rounds SET ${column}=? WHERE round_id='prior'`).run(other);
   assert.deepEqual(history(),['r-1'],column);
   f.db.prepare(`UPDATE rounds SET ${column}=? WHERE round_id='prior'`).run(original.v);
  }
  f.db.prepare("UPDATE observations SET adapter_version='different' WHERE observation_id='prior-1'").run();
  assert.deepEqual(history(),['r-1'],'changed adapter');
  f.db.prepare("UPDATE observations SET adapter_version=? WHERE observation_id='prior-1'").run(current.adapterVersion);
  for(const invalid of ['short','z'.repeat(64)]){
   f.db.prepare("UPDATE rounds SET source_hash=? WHERE round_id='prior'").run(invalid);
   assert.deepEqual(history(),['r-1'],'malformed source identity');
   f.db.prepare("UPDATE rounds SET source_hash=? WHERE round_id='prior'").run(other);
   f.db.prepare("UPDATE rounds SET build_hash=? WHERE round_id IN ('r','prior')").run(invalid);
   assert.deepEqual(history(),['r-1'],'malformed shared collector build');
   f.db.prepare("UPDATE rounds SET build_hash=? WHERE round_id IN ('r','prior')").run(hash);
  }
  f.db.prepare("UPDATE observations SET adapter_version='' WHERE observation_id IN ('r-1','prior-1')").run();
  assert.deepEqual(history(),['r-1'],'unknown shared adapter');
  f.db.prepare("UPDATE observations SET adapter_version=? WHERE observation_id IN ('r-1','prior-1')").run(current.adapterVersion);
  f.db.prepare("UPDATE rounds SET build_hash=NULL WHERE round_id IN ('r','prior')").run();
  assert.deepEqual(history(),['r-1'],'unknown build cannot bridge source changes');
  assert.deepEqual(f.repos.observations.get('r-1'),current);
 }finally{f.close();}
});

test('score reads work after a fresh normal scan and follow Use/Undo without seeding projections', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'v2-api-score-read-'));
  const db = openDatabase(path.join(directory, 'test.db'));
  const repos = createRepositories(db);
  const token = 'q'.repeat(64);
  const api = createApiServer({ db, repos, token, allowedOrigins: [],
    commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
  const at = new Date().toISOString();
  try {
    repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 50, traits: [] });
    for (const [roundId, purpose, status] of [['normal', 'normal', 'complete'], ['probe', 'probe', 'complete'], ['partial', 'normal', 'partial']] as const)
      repos.rounds.create({ roundId, slot: roundId, purpose, status, startedAt: at, finishedAt: at,
        configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null,
        accountRef: null, profileRef: null, sessionEpoch: null });
    const observation: ObservationRecord = { observationId: 'fresh', roundId: 'normal', storeKey: 's', shopId: '1', itemId: '2',
      title: 'Fresh', imageUrl: null, productUrl: 'https://shopee.co.th/item-i.1.2', observedAt: at, postedAt: null,
      price: null, rating: null, salesValue: null, salesRaw: null, salesPrecision: 'unknown', salesMetric: 'unknown', salesSource: 'none',
      extraComm: true, identityEvidence: 'configured-shop', adapterVersion: 'fixture', pageIndex: 0, cardText: 'Fresh', badge: 'ExtraCOMM',
      evidenceSource: 'dom', rawCtime: null, historicalSold: null, periodSold: null, dateStatus: 'missing', dateSource: 'none',
      dateCandidates: [], dateIncomplete: false };
    repos.observations.insert(observation);
    repos.observations.insert({ ...observation, observationId: 'probe-observation', roundId: 'probe', itemId: '3' });
    repos.observations.insert({ ...observation, observationId: 'partial-observation', roundId: 'partial', itemId: '4' });
    const headers = { authorization: `Bearer ${token}` };
    const read = (id: string) => api.inject({ method: 'GET', url: `/api/v1/scores/${id}`, headers });
    assert.equal(createScoreService(db, repos).read('fresh'), undefined);
    const first = await read('fresh');
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().projection.score, 100);
    assert.equal(first.json().projection.quality.policy, 'never-used');
    assert.deepEqual(first.json().projection.components.reasons, ['ยังไม่เคยใช้']);
    assert.equal((await read('probe-observation')).statusCode, 404);
    assert.equal((await read('partial-observation')).statusCode, 404);
    assert.equal(createScoreService(db, repos).read('probe-observation'), undefined);
    assert.equal(createScoreService(db, repos).read('partial-observation'), undefined);
    const use = await api.inject({ method: 'POST', url: '/api/v1/use-events', headers,
      payload: { observationId: 'fresh', actionId: 'fixture_use_01' } });
    assert.equal(use.statusCode, 201, use.body);
    const used = await read('fresh');
    assert.equal(used.statusCode, 200, used.body);
    assert.equal(used.json().projection.quality.policy, undefined);
    assert.equal(used.json().projection.components.complete, false);
    assert.notEqual(used.json().projection.score, 100);
    assert.equal(used.json().projection.projectionId, first.json().projection.projectionId);
    const undo = await api.inject({ method: 'POST', url: `/api/v1/use-events/${use.json().event.useEventId}/undo`, headers,
      payload: { actionId: 'fixture_undo_01', reason: 'fixture correction' } });
    assert.equal(undo.statusCode, 201, undo.body);
    const reversed = await read('fresh');
    assert.equal(reversed.json().projection.quality.policy, 'never-used');
    assert.equal(reversed.json().projection.score, 100);
    repos.runtime.setRoundStatus('normal', 'paused', at);
    const cached = await read('fresh');
    assert.equal(cached.statusCode, 200, cached.body);
    assert.equal(cached.json().projection.scoredAt, reversed.json().projection.scoredAt);
    assert.deepEqual(repos.observations.get('fresh'), observation);
    assert.equal(repos.useEvents.listForProduct('1', '2', 100).length, 2);
  } finally {
    await api.close(); db.close();
    assert.ok(directory.startsWith(path.join(os.tmpdir(), 'v2-api-score-read-')));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('recomputes a versioned projection through service and authenticated API without changing observations', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'score-service-'));
  const db = openDatabase(path.join(directory, 'test.db'));
  try {
    const repos = createRepositories(db);
    repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 50, traits: [] });
    repos.rounds.create({ roundId: 'r', slot: '2026-09-25', purpose: 'normal', status: 'complete', startedAt: '2026-09-25T00:00:00Z', finishedAt: '2026-09-25T00:01:00Z',
      configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null });
    const observation: ObservationRecord = { observationId: 'o', roundId: 'r', storeKey: 's', shopId: '1', itemId: '2', title: 'Item', imageUrl: null,
      productUrl: 'https://shopee.co.th/item-i.1.2', observedAt: '2026-09-25T00:00:00Z', postedAt: '2026-09-24T00:00:00Z', price: null, rating: null,
      salesValue: 5, salesRaw: '5', salesPrecision: 'exact', salesMetric: 'displayed', salesSource: 'dom', extraComm: true,
      identityEvidence: 'configured-shop', adapterVersion: 'v4', pageIndex: 0, cardText: 'Item', badge: 'ExtraCOMM', evidenceSource: 'react',
      rawCtime: 1, historicalSold: null, periodSold: null, dateStatus: 'valid', dateSource: 'react', dateCandidates: [], dateIncomplete: false };
    repos.observations.insert(observation);
    const service = createScoreService(db, repos);
    assert.equal(service.read('o'), undefined);
    const first = service.recompute('o', '2026-09-25T00:00:00Z');
    assert.equal(first.score, 100);
    assert.equal(service.read('o')?.projectionId, first.projectionId);
    assert.equal(service.recompute('o', '2026-09-25T01:00:00Z').projectionId, first.projectionId);
    assert.deepEqual(repos.observations.get('o'), observation);
    repos.rounds.create({ roundId: 'r2', slot: '2026-09-26', purpose: 'normal', status: 'complete', startedAt: '2026-09-26T00:00:00Z',
      finishedAt: '2026-09-26T00:01:00Z', configHash: null, candidateId: null, sourceHash: null, buildHash: null,
      policyHash: 'different', accountRef: null, profileRef: null, sessionEpoch: null });
    repos.observations.insert({ ...observation, observationId: 'o2', roundId: 'r2', observedAt: '2026-09-26T00:00:00Z' });
    assert.deepEqual(repos.observations.scoreHistory('1', '2', '2026-09-26T00:00:00Z', 'r2').map(row => row.observationId), ['o2']);
    const token = 's'.repeat(64);
    const api = createApiServer({ db, repos, token, allowedOrigins: [], commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
    try {
      const headers = { authorization: `Bearer ${token}` };
      assert.equal((await api.inject({ method: 'GET', url: '/api/v1/scores/o', headers })).json().projection.score, 100);
      assert.equal((await api.inject({ method: 'POST', url: '/api/v1/scores/o/recompute', headers })).statusCode, 200);
      assert.equal((await api.inject({ method: 'GET', url: '/api/v1/scores/missing', headers })).statusCode, 404);
    } finally { await api.close(); }
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('history, live peers, and reuse velocity recover across rotated config_hash rounds while preserving provenance and sales semantics', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'score-config-rotation-'));
  const db = openDatabase(path.join(directory, 'test.db'));
  try {
    const repos = createRepositories(db);
    repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 50, traits: [] });
    const buildHash = 'c'.repeat(64);
    const policyHash = 'd'.repeat(64);
    const srcA = 'a'.repeat(64);
    const srcB = 'b'.repeat(64);
    const cfg1 = '1'.repeat(64);
    const cfg2 = '2'.repeat(64);
    const cfg3 = '3'.repeat(64);
    const day1 = '2026-11-20T00:00:00.000Z';
    const day2 = '2026-11-21T00:00:00.000Z';
    const day3 = '2026-11-22T00:00:00.000Z';
    const posted = '2026-11-10T00:00:00.000Z';
    const baseRound = {
      purpose: 'normal' as const,
      status: 'complete' as const,
      candidateId: 'shopee-v2-poc-candidate',
      buildHash,
      policyHash,
      accountRef: 'account-v2-collector-pseudonymous',
      profileRef: 'profile-v2-dedicated',
      sessionEpoch: 'session-epoch-5',
    };
    repos.rounds.create({ ...baseRound, roundId: 'r1', slot: '2026-11-20-00', startedAt: day1, finishedAt: day1, sourceHash: srcA, configHash: cfg1 });
    repos.rounds.create({ ...baseRound, roundId: 'r2', slot: '2026-11-21-00', startedAt: day2, finishedAt: day2, sourceHash: srcA, configHash: cfg2 });
    repos.rounds.create({ ...baseRound, roundId: 'r3', slot: '2026-11-22-00', startedAt: day3, finishedAt: day3, sourceHash: srcB, configHash: cfg3 });

    const insertObs = (roundId: string, itemNum: number, observedAt: string, salesValue: number) => {
      const itemId = String(itemNum);
      repos.observations.insert({
        observationId: `${roundId}-${itemId}`,
        roundId,
        storeKey: 's',
        shopId: '1',
        itemId,
        title: `Item ${itemId}`,
        imageUrl: null,
        productUrl: `https://shopee.co.th/product/1/${itemId}`,
        observedAt,
        postedAt: posted,
        price: 250,
        rating: 4.9,
        salesValue,
        salesRaw: `ขายแล้ว ${salesValue} ชิ้น`,
        salesPrecision: 'exact',
        salesMetric: 'displayed',
        salesSource: 'dom',
        extraComm: true,
        identityEvidence: 'configured-shop',
        adapterVersion: 'shopee-v2-poc-4-react-dates',
        pageIndex: 0,
        cardText: `Item ${itemId}`,
        badge: 'ExtraCOMM',
        evidenceSource: 'react',
        rawCtime: Math.floor(Date.parse(posted) / 1000),
        historicalSold: null,
        periodSold: null,
        dateStatus: 'valid',
        dateSource: 'react',
        dateCandidates: [],
        dateIncomplete: false,
      });
    };

    for (let i = 1; i <= 12; i++) {
      // Item 1 accelerates strongly (10 -> 15 -> 30, delta 5 -> 15, ratio 3x); peers grow modestly.
      const v1 = i === 1 ? 10 : 10 + i;
      const v2 = i === 1 ? 15 : 11 + i;
      const v3 = i === 1 ? 30 : 12 + i;
      insertObs('r1', i, day1, v1);
      insertObs('r2', i, day2, v2);
      insertObs('r3', i, day3, v3);
    }

    repos.useEvents.create({
      useEventId: 'use-item-1',
      observationId: null,
      shopId: '1',
      itemId: '1',
      eventKind: 'use',
      idempotencyKey: 'rotated-use-1',
      reversesEventId: null,
      reason: null,
      occurredAt: '2026-11-15T00:00:00.000Z',
    });

    const history3 = () => repos.observations.scoreHistory('1', '1', day3, 'r3', 3).map(row => row.observationId);
    assert.deepEqual(history3(), ['r3-1', 'r2-1', 'r1-1']);
    assert.deepEqual(repos.observations.scoreHistory('1', '1', day2, 'r2', 3).map(row => row.observationId), ['r2-1', 'r1-1']);

    const scoreService = createScoreService(db, repos);
    const evaluated = scoreService.evaluate('r3-1', day3);
    assert.equal(evaluated.complete, true);
    assert.equal(evaluated.hot, true);
    assert.deepEqual(evaluated.deltas, { previous: 5, current: 15 });
    assert.equal(evaluated.quality.livePeerCount, 11);
    assert.ok(evaluated.score > 0);

    const detail = createDiscoveryService(db, repos).detail('1', '1', 0, day3, 'sales');
    assert.equal(detail.observations.find(o => o.observationId === 'r3-1')?.salesDelta, 15);
    assert.equal(detail.observations.find(o => o.observationId === 'r2-1')?.salesDelta, 5);

    const ranked = createSelectionService(db, repos).ranked('r3', day3, undefined, true, false);
    const rankedItem1 = ranked.find(r => r.candidate.observation.observationId === 'r3-1');
    assert.equal(rankedItem1?.group, 'accelerating');
    assert.equal(rankedItem1?.candidate.hot, true);
    assert.equal(rankedItem1?.candidate.currentDelta, 15);
    assert.equal(rankedItem1?.candidate.previousDelta, 5);

    // Same-source + different-config_hash livePeers must still enforce non-empty adapter + compatible sales semantics.
    assert.equal(scoreService.createReadContext().livePeers('r2', 'r1', 's').length, 12);
    db.prepare("UPDATE observations SET adapter_version='' WHERE observation_id IN ('r2-2','r1-2')").run();
    assert.equal(scoreService.createReadContext().livePeers('r2', 'r1', 's').length, 11, 'empty adapter cannot supply rotated-config peer baseline');
    db.prepare("UPDATE observations SET adapter_version='shopee-v2-poc-4-react-dates' WHERE observation_id IN ('r2-2','r1-2')").run();
    db.prepare("UPDATE observations SET sales_metric='period' WHERE observation_id='r1-2'").run();
    assert.equal(scoreService.createReadContext().livePeers('r2', 'r1', 's').length, 11, 'mismatched sales_metric cannot supply rotated-config peer baseline');
    db.prepare("UPDATE observations SET sales_metric='displayed' WHERE observation_id='r1-2'").run();
    db.prepare("UPDATE observations SET sales_source='response' WHERE observation_id='r1-2'").run();
    assert.equal(scoreService.createReadContext().livePeers('r2', 'r1', 's').length, 11, 'mismatched sales_source cannot supply rotated-config peer baseline');
    db.prepare("UPDATE observations SET sales_source='dom' WHERE observation_id='r1-2'").run();

    // Non-config provenance fences remain strictly enforced across rotated config_hash rounds.
    const alt = 'f'.repeat(64);
    repos.cohorts.create({ cohortId: alt, candidateId: 'test', sourceHash: null, buildHash: null, configHash: null, policyHash: null, route: null, adapterVersion: null, accountRef: null, profileRef: null, sessionEpoch: null });
    for (const column of ['build_hash', 'policy_hash', 'account_ref', 'profile_ref', 'session_epoch', 'cohort_id', 'candidate_id']) {
      const original = db.prepare(`SELECT ${column} v FROM rounds WHERE round_id='r2'`).get() as { v: string | null };
      db.prepare(`UPDATE rounds SET ${column}=? WHERE round_id='r2'`).run(alt);
      assert.deepEqual(history3(), ['r3-1', 'r1-1'], `changed ${column} must remain blocked`);
      db.prepare(`UPDATE rounds SET ${column}=? WHERE round_id='r2'`).run(original.v);
    }

    // Malformed or NULL config_hash / build_hash cannot bridge across config_hash changes.
    for (const badHash of ['short', 'z'.repeat(64), 'A'.repeat(64), null]) {
      db.prepare("UPDATE rounds SET config_hash=? WHERE round_id='r2'").run(badHash);
      assert.deepEqual(history3(), ['r3-1', 'r1-1'], `invalid config_hash ${String(badHash)} must not bridge`);
      db.prepare("UPDATE rounds SET config_hash=? WHERE round_id='r2'").run(cfg2);
    }
    db.prepare("UPDATE rounds SET build_hash=NULL WHERE round_id IN ('r1','r2','r3')").run();
    assert.deepEqual(history3(), ['r3-1'], 'null build_hash cannot bridge config_hash changes');
    db.prepare("UPDATE rounds SET build_hash=? WHERE round_id IN ('r1','r2','r3')").run(buildHash);

    // Incompatible or empty adapter_version is blocked by scoreHistory across rotated config_hash.
    db.prepare("UPDATE observations SET adapter_version='other-adapter' WHERE observation_id='r2-1'").run();
    assert.deepEqual(history3(), ['r3-1', 'r1-1'], 'mismatched adapter_version blocked');
    db.prepare("UPDATE observations SET adapter_version='' WHERE observation_id IN ('r3-1','r2-1')").run();
    assert.deepEqual(history3(), ['r3-1'], 'empty adapter_version blocked across config_hash');
    db.prepare("UPDATE observations SET adapter_version='shopee-v2-poc-4-react-dates' WHERE observation_id IN ('r3-1','r2-1')").run();

    // Intervening incompatible sales_metric / sales_source / sales_precision observation (12h between r2 and r3,
    // while r2->r3 is 24h inside comparableWindow) MUST remain in chronological history (never skipped!) and yield null deltas.
    const dayMid = '2026-11-21T12:00:00.000Z';
    repos.rounds.create({ ...baseRound, roundId: 'r_mid', slot: '2026-11-21-12', startedAt: dayMid, finishedAt: dayMid, sourceHash: srcA, configHash: '4'.repeat(64) });
    insertObs('r_mid', 1, dayMid, 20);
    const incompatibleCases: Array<{ label: string; source: string; metric: string; precision: string; value: number | null }> = [
      { label: 'dom/period/exact', source: 'dom', metric: 'period', precision: 'exact', value: 5 },
      { label: 'dom/lifetime/exact', source: 'dom', metric: 'lifetime', precision: 'exact', value: 20 },
      { label: 'none/unknown/unknown', source: 'none', metric: 'unknown', precision: 'unknown', value: null },
      { label: 'response/displayed/exact', source: 'response', metric: 'displayed', precision: 'exact', value: 20 },
      { label: 'react/displayed/exact', source: 'react', metric: 'displayed', precision: 'exact', value: 20 },
      { label: 'dom/displayed/rounded', source: 'dom', metric: 'displayed', precision: 'rounded', value: 1000 },
      { label: 'dom/displayed/unknown', source: 'dom', metric: 'displayed', precision: 'unknown', value: null },
    ];
    for (const c of incompatibleCases) {
      db.prepare("UPDATE observations SET sales_source=?, sales_metric=?, sales_precision=?, sales_value=? WHERE observation_id='r_mid-1'")
        .run(c.source, c.metric, c.precision, c.value);
      assert.deepEqual(history3(), ['r3-1', 'r_mid-1', 'r2-1'], `${c.label} must remain in chronological history and never be skipped`);
      const degraded = scoreService.evaluate('r3-1', day3);
      assert.equal(degraded.complete, false, `${c.label} must not score complete`);
      assert.equal(degraded.hot, false, `${c.label} must not confer hot`);
      assert.equal(degraded.deltas.current, null, `${c.label} must yield null current delta`);
      assert.equal(degraded.deltas.previous, null, `${c.label} must yield null previous delta`);
      assert.equal(degraded.components.live, null, `${c.label} must yield null live component`);
      assert.equal(degraded.components.acceleration, null, `${c.label} must yield null acceleration component`);
      const degradedDetail = createDiscoveryService(db, repos).detail('1', '1', 0, day3, 'sales');
      assert.equal(degradedDetail.observations.find(o => o.observationId === 'r3-1')?.salesDelta, null, `${c.label} must yield null detail delta`);
    }

    // Even when two consecutive rounds both carry matching non-displayed sales_metric ('period'), exactDelta still rejects them.
    db.prepare("DELETE FROM observations WHERE observation_id='r_mid-1'").run();
    db.prepare("UPDATE observations SET sales_metric='period' WHERE observation_id IN ('r3-1','r2-1')").run();
    assert.deepEqual(history3(), ['r3-1', 'r2-1', 'r1-1']);
    const bothPeriod = scoreService.evaluate('r3-1', day3);
    assert.equal(bothPeriod.complete, false);
    assert.equal(bothPeriod.deltas.current, null);
    assert.equal(bothPeriod.deltas.previous, null);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
