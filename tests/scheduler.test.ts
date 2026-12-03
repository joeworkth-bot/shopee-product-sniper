import assert from 'node:assert/strict';
import test from 'node:test';
import { currentBangkokMidnight, currentSlotAfterWake, delayUntilNextSlot } from '../src/runtime/scheduler.js';

test('Bangkok midnight slot is stable through the day and rolls once at midnight', () => {
  const before = currentBangkokMidnight(new Date('2026-09-24T16:59:59.000Z'));
  const after = currentBangkokMidnight(new Date('2026-09-24T17:00:00.000Z'));
  assert.equal(before.id, '2026-09-24-00');
  assert.equal(after.id, '2026-09-25-00');
  assert.equal(after.at, Date.parse('2026-09-24T17:00:00.000Z'));
  assert.equal(delayUntilNextSlot(new Date('2026-09-24T17:00:00.000Z')), 86_400_000);
});

test('sleep across several midnight slots only exposes the current slot', () => {
  const resumed = currentSlotAfterWake(new Date('2026-09-28T08:00:00.000Z'));
  assert.equal(resumed.id, '2026-09-28-00');
  assert.equal(resumed.nextAt, Date.parse('2026-09-28T17:00:00.000Z'));
});
