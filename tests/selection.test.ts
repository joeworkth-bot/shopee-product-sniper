import assert from 'node:assert/strict';
import test from 'node:test';
import { eligibleUsed, rankCandidates, type SelectionCandidate } from '../src/core/selection.js';
import type { ObservationRecord } from '../src/storage/repositories.js';

function candidate(itemId: string, overrides: Partial<SelectionCandidate> = {}, postedAt: string | null = '2026-09-24T00:00:00Z'): SelectionCandidate {
  return { observation: { shopId: '1', itemId, postedAt } as ObservationRecord, firstSeenAt: '2026-09-23T00:00:00Z',
    lastEffectiveUseAt: null, score: 100, scoreComplete: true, storePeerCount: 9, livePeerCount: 9,
    beforePreviousAt: '2026-09-22T00:00:00Z', previousDelta: 5, currentDelta: 10, hot: false, ...overrides };
}

test('never-used precedes even higher-scored used; posted date and first-seen are separate sort keys', () => {
  const at = '2026-09-25T00:00:00Z';
  const old = candidate('2', {}, '2026-09-22T00:00:00Z');
  const newer = candidate('1', {}, '2026-09-24T00:00:00Z');
  const missing = candidate('3', { firstSeenAt: '2026-09-25T00:00:00Z' }, null);
  const used = candidate('4', { lastEffectiveUseAt: '2026-09-20T00:00:00Z', score: 999, beforePreviousAt: '2026-09-22T00:00:00Z' });
  assert.deepEqual(rankCandidates([missing, used, old, newer], at).map(item => item.candidate.observation.itemId), ['1', '2', '3', '4']);
  assert.deepEqual(rankCandidates([candidate('10'), candidate('2')], at).map(item => item.candidate.observation.itemId), ['10', '2']);
});

test('used eligibility enforces inclusive 48h cooldown, both intervals after use, ten including self and latest positive delta', () => {
  const at = '2026-09-25T00:00:00Z';
  const eligible = candidate('1', { lastEffectiveUseAt: '2026-09-23T00:00:00Z',
    beforePreviousAt: '2026-09-23T00:00:00Z', score: 0 });
  assert.equal(eligibleUsed(eligible, at), true);
  assert.equal(eligibleUsed({ ...eligible, lastEffectiveUseAt: '2026-09-23T00:00:00.001Z' }, at), false);
  assert.equal(eligibleUsed({ ...eligible, beforePreviousAt: '2026-09-22T23:59:59Z' }, at), false);
  assert.equal(eligibleUsed({ ...eligible, storePeerCount: 8 }, at), false);
  assert.equal(eligibleUsed({ ...eligible, livePeerCount: 8 }, at), false);
  assert.equal(eligibleUsed({ ...eligible, currentDelta: 0 }, at), false);
  assert.equal(eligibleUsed({ ...eligible, scoreComplete: false }, at), false);
  assert.equal(rankCandidates([eligible], at).length, 1);
});
