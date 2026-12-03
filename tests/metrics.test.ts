import assert from 'node:assert/strict';
import test from 'node:test';
import { acceleration, comparableWindow, exactDelta, freshnessPoints, percentile } from '../src/core/metrics.js';
import type { ScoreObservation } from '../src/core/score-types.js';

const row = (overrides: Partial<ScoreObservation> = {}): ScoreObservation => ({ observationId: 'a', roundId: 'r', storeKey: 's', shopId: '1', itemId: '1',
  observedAt: '2026-09-25T00:00:00Z', postedAt: '2026-09-24T00:00:00Z', dateStatus: 'valid', dateIncomplete: false,
  salesValue: 10, salesPrecision: 'exact', salesMetric: 'displayed', salesSource: 'dom', extraComm: true, ...overrides });

test('percentile handles ties, zero, and missing peers', () => {
  assert.equal(percentile(2, [1, 2, 2, 3]), 50);
  assert.equal(percentile(0, [0, 1]), 0);
  assert.equal(percentile(4, []), null);
});
test('freshness and default/different cadence interval boundaries', () => {
  assert.equal(freshnessPoints('2026-09-24T00:00:00Z', '2026-09-25T00:00:00Z', 'valid', false), 10);
  assert.equal(freshnessPoints('2026-09-22T00:00:00Z', '2026-09-25T00:00:00Z', 'valid', false), 8);
  assert.equal(freshnessPoints(null, '2026-09-25T00:00:00Z', 'missing', false), null);
  assert.equal(comparableWindow(12), true); assert.equal(comparableWindow(30), true);
  assert.equal(comparableWindow(11.99), false); assert.equal(comparableWindow(30.01), false);
  assert.equal(comparableWindow(3, 6), true); assert.equal(comparableWindow(12, 6), true);
});
test('exact delta excludes rounded, period, reset and invalid intervals', () => {
  const previous = row({ observedAt: '2026-09-24T00:00:00Z', salesValue: 10 });
  assert.deepEqual(exactDelta(previous, row({ salesValue: 15 })), { delta: 5, days: 1 });
  for (const candidate of [row({ salesPrecision: 'rounded' }), row({ salesMetric: 'period' }), row({ salesValue: 9 }), row({ observedAt: '2026-09-24T05:00:00Z' })])
    assert.equal(exactDelta(previous, candidate), null);
});
test('acceleration scales small bases and avoids infinity', () => {
  assert.equal(acceleration({ delta: 1, days: 1 }, { delta: 3, days: 1 }).points, 4);
  assert.equal(acceleration({ delta: 5, days: 1 }, { delta: 15, days: 1 }).points, 20);
  assert.deepEqual(acceleration({ delta: 0, days: 1 }, { delta: 5, days: 1 }), { points: 0, ratio: null, started: true });
});
