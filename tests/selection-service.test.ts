import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSelectionService } from '../src/core/selection-service.js';
import { createUseEventService } from '../src/core/use-events.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories, type ObservationRecord, type Repositories } from '../src/storage/repositories.js';
import {createDiscoveryService} from '../src/core/discovery.js';
import {createScorePolicyService,DEFAULT_POLICY} from '../src/core/score-policy.js';

function fixture(run: (repos: Repositories, db: ReturnType<typeof openDatabase>) => void): void {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'v2-selection-'));
  const db = openDatabase(path.join(directory, 'business.db'));
  try { const repos = createRepositories(db); repos.stores.create({ key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 100, traits: [] });
    run(repos, db); } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
}
function round(repos: Repositories, id: string, slot: string, observedAt: string): void {
  repos.rounds.create({ roundId: id, slot, purpose: 'normal', status: 'complete', startedAt: observedAt, finishedAt: observedAt,
    configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null, accountRef: null, profileRef: null, sessionEpoch: null });
}
function observation(repos: Repositories, roundId: string, itemId: string, observedAt: string, salesValue: number | null = null): ObservationRecord {
  const record: ObservationRecord = { observationId: `${roundId}-${itemId}`, roundId, storeKey: 's', shopId: '1', itemId, title: itemId,
    imageUrl: null, productUrl: `https://shopee.co.th/item-i.1.${itemId}`, observedAt, postedAt: '2026-09-20T00:00:00Z',
    price: null, rating: null, salesValue, salesRaw: salesValue === null ? null : String(salesValue),
    salesPrecision: salesValue === null ? 'unknown' : 'exact', salesMetric: 'displayed', salesSource: 'dom', extraComm: true,
    identityEvidence: 'configured-shop', adapterVersion: 'v4', pageIndex: 0, cardText: itemId, badge: 'ExtraCOMM', evidenceSource: 'react',
    rawCtime: 1, historicalSold: null, periodSold: null, dateStatus: 'valid', dateSource: 'react', dateCandidates: [], dateIncomplete: false };
  repos.observations.insert(record); return record;
}

test('optional daily mix reserves eligible high-score reuse slots and fills a short pool from eligible peers',()=>{
 for(const [percent,reuseAvailable,target,selectedNew] of [[80,true,5,4],[80,false,5,5],[0,true,1,0],[100,true,1,1]] as const)fixture((repos,db)=>{
  repos.settings.set({key:'api:daily-target',value:{count:target}});
  const times=['2026-09-22T00:00:00Z','2026-09-23T00:00:00Z','2026-09-24T00:00:00Z'];
  times.forEach((time,index)=>{
   round(repos,'r'+index,'2026-09-'+(22+index),time);
   for(let item=1;item<=10;item++)observation(repos,'r'+index,String(item),time,[1,2,4][index]!);
  });
  const uses=createUseEventService(db,repos);
  for(let item=1;item<=10;item++)uses.markUsed('r0-'+item,'mix-use-'+item,reuseAvailable&&item===1?'2026-09-21T00:00:00Z':'2026-09-23T12:00:00Z');
  for(let item=11;item<=17;item++)observation(repos,'r2',String(item),times[2]!);
  const policies=createScorePolicyService(db,repos),draft={weights:DEFAULT_POLICY.weights,cooldownHours:48,maxUseCycles:null,newProductPercent:percent};
  const scheduled=policies.save(draft,0,'mix-policy-80','2026-09-23T12:00:00Z');
  assert.equal(scheduled.pending?.effectiveLocalDate,'2026-09-24');
  const service=createSelectionService(db,repos),at='2026-09-24T01:00:00Z';
  repos.settings.set({key:'restored-product-day:2026-09-24:1:17',value:{restored:true}});
  const before=db.prepare('SELECT total_changes() n').get();
  const preview=createDiscoveryService(db,repos).preview({...DEFAULT_POLICY,...draft},at);
  assert.equal(preview.allocation.availableNew,6,'preview shares the restored-day fence');
  assert.equal(preview.allocation.availableReuse,reuseAvailable?1:0);
  assert.equal(preview.allocation.projectedNew,selectedNew);
  assert.deepEqual(db.prepare('SELECT total_changes() n').get(),before,'preview never persists score projections or selection');
  const daily=service.refresh(at);
  assert.equal(daily.selectedCount,target);
  assert.equal(daily.items.filter(i=>i.selectionGroup==='new').length,selectedNew);
  assert.equal(daily.items.some(i=>i.itemId==='1'),selectedNew<target);
  assert.equal(daily.items.some(i=>Number(i.itemId)>=2&&Number(i.itemId)<=10),false,'cooling items never fill a quota');
  assert.deepEqual(service.refresh(at),daily);
 });
});

test('daily readiness explains missing, previous-day and failed scans without admitting their observations', () => fixture((repos, db) => {
  const service = createSelectionService(db, repos);
  const at = '2026-10-09T01:00:00Z';
  assert.equal(service.refresh(at).readiness.state, 'no-source');
  round(repos, 'yesterday', '2026-10-08-00', '2026-10-07T17:00:00Z');
  observation(repos, 'yesterday', '1', '2026-10-07T17:00:00Z');
  assert.equal(service.refresh(at).readiness.state, 'wrong-day');
  round(repos, 'today', '2026-10-09-00', '2026-10-08T17:00:00Z');
  repos.jobs.create({ jobId: 'failed-shop', roundId: 'today', storeKey: 's', status: 'failed',
    scheduledAt: null, failureReason: 'dom-changed' });
  observation(repos, 'today', '2', '2026-10-08T17:00:00Z');
  repos.runtime.setRoundStatus('today', 'failed', at);
  const blocked = service.refresh(at);
  assert.equal(blocked.readiness.state, 'scan-incomplete');
  assert.equal(blocked.readiness.sourceDate, '2026-10-09');
  assert.deepEqual(blocked.readiness.pendingStores, [{storeKey:'s',name:'Store',status:'failed',reason:'dom-changed'}]);
  assert.equal(blocked.selectedCount, 0);
  assert.equal(repos.dailySets.getByDate('2026-10-09'), undefined);
  assert.equal(repos.observations.listForRound('today').length, 1);
}));

test('readiness follows pinned fixed input even when another round fails; quota and items stay frozen', () => fixture((repos, db) => {
  const at = '2026-10-09T01:00:00Z';
  repos.settings.set({key:'api:daily-target',value:{count:1}});
  round(repos, 'first', '2026-10-09-00', '2026-10-08T17:00:00Z');
  observation(repos, 'first', '1', '2026-10-08T17:00:00Z');
  const service = createSelectionService(db, repos), first = service.refresh(at);
  round(repos, 'later', '2026-10-09-01', '2026-10-08T18:00:00Z');
  repos.runtime.setRoundStatus('later','failed',at);
  assert.deepEqual(service.refresh(at), first);
  assert.equal(service.read(at).readiness.sourceRoundId, 'first');
  assert.equal(service.read(at).readiness.state, 'ready');
}));

test('partial 54/70 pins its scan, never mixes later rounds, preserves withdrawal/use audit, and rolls over', () => fixture((repos, db) => {
  repos.settings.set({ key: 'api:daily-target', value: { count: 70 } });
  round(repos, 'r1', '2026-09-25-a', '2026-09-24T23:00:00Z');
  for (let i = 1; i <= 54; i++) observation(repos, 'r1', String(i), '2026-09-24T23:00:00Z');
  const service = createSelectionService(db, repos);
  const at = '2026-09-25T01:00:00Z';
  assert.equal(service.refresh(at).selectedCount, 54);
  assert.equal(service.read(at).status, 'draft');
  round(repos, 'r2', '2026-09-25-b', '2026-09-25T00:30:00Z');
  for (let i = 55; i <= 70; i++) observation(repos, 'r2', String(i), '2026-09-25T00:30:00Z');
  const fixed = service.refresh(at);
  assert.equal(fixed.selectedCount, 54); assert.equal(fixed.status, 'draft');assert.equal(fixed.sourceRoundId,'r1');
  assert.equal(fixed.items[0]?.observationId, 'r1-1');
  round(repos, 'r3', '2026-09-25-c', '2026-09-25T00:40:00Z');
  observation(repos, 'r3', '71', '2026-09-25T00:40:00Z');
  assert.equal(service.refresh(at).items.some(item => item.itemId === '71'), false);
  const first = fixed.items[0]!;
  assert.throws(() => service.withdraw(first.dailyItemId, { kind: 'product-removed', verifiedAt: at, reference: '' }, at), /evidence/);
  assert.throws(() => service.withdraw(first.dailyItemId,
    { kind: 'product-removed', verifiedAt: '2026-09-26T00:00:00Z', reference: 'future-check' }, at), /evidence/);
  assert.equal(service.refresh(at).selectedCount, 54); // disappearance from N is not a deletion
  const replaced = service.withdraw(first.dailyItemId, { kind: 'product-removed', verifiedAt: at, reference: 'manual-check:product-page-404' }, at);
  assert.equal(replaced.selectedCount, 53);
  assert.equal(replaced.items.find(item => item.itemId === '1')?.status, 'removed');
  assert.equal(replaced.items.find(item => item.itemId === '71'), undefined);
  round(repos, 'r3b', '2026-09-25-d', '2026-09-25T00:50:00Z');
  observation(repos, 'r3b', '72', '2026-09-25T00:50:00Z');
  const replacedAgain = service.withdraw(replaced.items.find(item => item.itemId === '3')!.dailyItemId,
    { kind: 'extra-comm-disappeared', verifiedAt: at, reference: 'manual-check:badge-absent' }, at);
  assert.equal(replacedAgain.selectedCount, 52);
  assert.equal(replacedAgain.items.find(item => item.itemId === '3')?.status, 'removed');
  assert.equal(replacedAgain.items.find(item => item.itemId === '72'), undefined);
  const uses = createUseEventService(db, repos);
  const used = uses.markUsed('r1-2', 'use_action_0001', at);
  assert.equal(service.refresh(at).selectedCount, 52);
  assert.equal(service.read(at).items.find(item => item.itemId === '2')?.status, 'used');
  assert.throws(() => service.withdraw(replaced.items.find(item => item.itemId === '2')!.dailyItemId,
    { kind: 'extra-comm-disappeared', verifiedAt: at, reference: 'manual-check' }, at), /not removable/);
  uses.undo(used.useEventId, 'undo_action_0001');
  assert.equal(service.refresh(at).selectedCount, 52);
  assert.equal(service.read(at).items.find(item => item.itemId === '2')?.status, 'used');
  round(repos, 'r4', '2026-09-26-a', '2026-09-26T00:00:00Z');
  observation(repos, 'r4', '71', '2026-09-26T00:00:00Z');
  const tomorrow = service.refresh('2026-09-26T01:00:00Z');
  assert.equal(tomorrow.localDate, '2026-09-26'); assert.equal(tomorrow.selectedCount, 1);
  assert.equal(service.read(at).selectedCount, 52);
}));

test('used item needs three comparable snapshots and ten peers including self before daily reuse', () => fixture((repos, db) => {
  repos.settings.set({ key: 'api:daily-target', value: { count: 1 } });
  const times = ['2026-09-22T00:00:00Z', '2026-09-23T00:00:00Z', '2026-09-24T00:00:00Z'];
  times.forEach((time, index) => { round(repos, `r${index}`, `2026-09-${22 + index}`, time);
    for (let item = 1; item <= 10; item++) observation(repos, `r${index}`, String(item), time, item === 1 ? [10, 15, 25][index]! : [1, 2, 3][index]!); });
  const uses = createUseEventService(db, repos);
  uses.markUsed('r0-1', 'old_use_00000001', '2026-09-21T00:00:00Z');
  for (let item = 2; item <= 10; item++) uses.markUsed(`r2-${item}`, `peer_use_${String(item).padStart(8, '0')}`, '2026-09-24T12:00:00Z');
  const service = createSelectionService(db, repos);
  const result = service.refresh('2026-09-24T12:00:00Z');
  assert.equal(result.selectedCount, 1);
  assert.equal(result.items[0]?.itemId, '1');
  assert.equal(result.items[0]?.selectionGroup, 'accelerating');
}));
