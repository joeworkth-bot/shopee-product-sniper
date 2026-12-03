import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreProduct } from '../src/core/score.js';
import type { ScoreObservation } from '../src/core/score-types.js';

const row = (id: string, salesValue: number | null, observedAt: string, overrides: Partial<ScoreObservation> = {}): ScoreObservation => ({
  observationId: id, roundId: id, storeKey: 's', shopId: '1', itemId: '1', observedAt, postedAt: '2026-09-23T00:00:00Z',
  dateStatus: 'valid', dateIncomplete: false, salesValue, salesPrecision: salesValue === null ? 'unknown' : 'exact',
  salesMetric: 'displayed', salesSource: 'dom', extraComm: true, ...overrides });

test('never-used policy 100 does not confer hot', () => {
  const current = row('c', null, '2026-09-25T00:00:00Z');
  const result = scoreProduct({ current, storePeers: [], livePeers: [], used: false, now: current.observedAt });
  assert.equal(result.score, 100); assert.equal(result.hot, false); assert.equal(result.reasons[0], 'ยังไม่เคยใช้');
});
test('used unknown parts remain null and score is not renormalized', () => {
  const current = row('c', null, '2026-09-25T00:00:00Z', { postedAt: null, dateStatus: 'missing' });
  const result = scoreProduct({ current, storePeers: [], livePeers: [], used: true, now: current.observedAt });
  assert.deepEqual(result.components, { store: null, live: null, acceleration: null, freshness: null });
  assert.equal(result.score, 0); assert.equal(result.complete, false);
});
test('store and live cohorts are distinct, with separate peer denominators', () => {
  const previous = row('p', 10, '2026-09-24T00:00:00Z');
  const current = row('c', 20, '2026-09-25T00:00:00Z');
  const other = row('o', 30, current.observedAt, { shopId: '2', itemId: '2', roundId: 'c' });
  const result = scoreProduct({ current, previous, storePeers: [current, other], livePeers: [], used: true, now: current.observedAt });
  assert.equal(result.quality.storePeerCount, 1); assert.equal(result.quality.livePeerCount, 0);
  assert.equal(result.components.live, null); assert.equal(result.hot, false);
});
test('hot needs fresh three exact snapshots, percentile and both deltas at least five', () => {
  const first = row('a', 10, '2026-09-23T00:00:00Z');
  const previous = row('b', 15, '2026-09-24T00:00:00Z');
  const current = row('c', 25, '2026-09-25T00:00:00Z');
  const peer = row('peer', 2, current.observedAt, { shopId: '2', itemId: '2', roundId: 'c' });
  const peerPrevious = row('peer-prev', 1, previous.observedAt, { shopId: '2', itemId: '2', roundId: 'b' });
  const input = { current, previous, beforePrevious: first, storePeers: [current, peer],
    livePeers: [{ current, previous }, { current: peer, previous: peerPrevious }], used: true, now: current.observedAt };
  assert.equal(scoreProduct(input).hot, true);
  assert.equal(scoreProduct({ ...input, now: '2026-09-26T07:00:00Z' }).hot, false);
  assert.equal(scoreProduct({ ...input, beforePrevious: row('a', 12, first.observedAt) }).hot, false);
});
