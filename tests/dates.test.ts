import assert from 'node:assert/strict';
import test from 'node:test';
import { readCtime, resolveDateEvidence } from '../src/dates.js';

const at = '2026-09-21T01:00:00.000Z';
const input = (raw: string | number | null, source: 'response' | 'react' = 'response') => ({ raw, source, capturedAt: at });

test('date readings keep seconds exact and reject missing, wrong units, invalid clocks and future dates', () => {
  for (const raw of [1700000000, '1700000000']) assert.deepEqual(readCtime(raw, at), { value: '2023-11-14T22:13:20.000Z', reason: 'valid' });
  assert.equal(readCtime(null, at).reason, 'missing');
  for (const raw of ['', 'new', '2026-09-20', '1700000000.5', 0, -1, 1.2, Infinity, NaN, Number.MAX_SAFE_INTEGER]) assert.equal(readCtime(raw, at).value, null);
  for (const raw of [1700000000000, 1900000000]) assert.equal(readCtime(raw, at).reason, 'future-or-wrong-unit');
  assert.equal(readCtime(1700000000, 'not-a-date').reason, 'invalid-capture-time');
  assert.equal(readCtime(1700000000, '2026-02-30T00:00:00Z').reason, 'invalid-capture-time');
});

test('date evidence records missing separately and never invents a first-seen date', () => {
  for (const inputs of [[], [input(null)]]) {
    const result = resolveDateEvidence(inputs, at);
    assert.equal(result.status, 'missing'); assert.equal(result.postedAt, null); assert.equal(result.source, 'none');
  }
  const invalid = resolveDateEvidence([input('unknown')], at);
  assert.equal(invalid.status, 'invalid'); assert.equal(invalid.candidates[0]!.raw, 'unknown');
});

test('a valid matching date survives an invalid source with both provenance records retained', () => {
  const result = resolveDateEvidence([input(1700000000000), input('1700000000', 'react')], at);
  assert.equal(result.status, 'valid'); assert.equal(result.source, 'react');
  assert.equal(result.postedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(result.candidates[0]!.reason, 'future-or-wrong-unit');
  assert.equal(result.candidates[1]!.raw, '1700000000'); assert.equal(result.candidates[1]!.capturedAt, at);
});

test('conflicting valid dates remain unknown; agreeing dates are not a conflict', () => {
  const conflict = resolveDateEvidence([input(1700000000), input(1700000100, 'react')], at);
  assert.equal(conflict.status, 'conflict'); assert.equal(conflict.postedAt, null); assert.equal(conflict.source, 'none');
  assert.equal(conflict.candidates.length, 2);
  const agree = resolveDateEvidence([input(1700000000), input('1700000000', 'react')], at);
  assert.equal(agree.status, 'valid'); assert.equal(agree.source, 'response');
});

test('a fact cannot claim a capture after the observation or a listing after its own capture', () => {
  const result = resolveDateEvidence([{ ...input(1700000000), capturedAt: '2026-09-22T00:00:00Z' }], at);
  assert.equal(result.status, 'invalid'); assert.equal(result.candidates[0]!.reason, 'invalid-capture-time');
  assert.equal(resolveDateEvidence([input(1700000000)], 'invalid').status, 'invalid');
  const earlier = { ...input(1700000000), capturedAt: '2023-11-14T22:00:00Z' };
  assert.equal(resolveDateEvidence([earlier], at).status, 'invalid');
});

test('same-source dates retain locations and conflict even when a network date agrees with one', () => {
  const react = { ...input(1700000000, 'react'), location: 'card.fiber[0].memoizedProps.item' };
  const other = { ...input(1700000100, 'react'), location: 'anchor.fiber[0].memoizedProps.item' };
  const result = resolveDateEvidence([input(1700000000), react, other], at);
  assert.equal(result.status, 'conflict');
  assert.equal(result.postedAt, null);
  assert.equal(result.candidates[2]!.location, other.location);
  const incomplete = resolveDateEvidence([input(1700000000), react], at, true);
  assert.equal(incomplete.status, 'invalid');
  assert.equal(incomplete.postedAt, null);
  assert.equal(incomplete.incomplete, true);
});
