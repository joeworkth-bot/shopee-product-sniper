import assert from 'node:assert/strict';
import test from 'node:test';
import { CollectorTrace } from '../src/collector-diagnostics.js';
import { collectorDiagnosticsSchema } from '../src/contracts.js';

const job = { requestId: '11111111-1111-4111-8111-111111111111', storeKey: 'pose', pageIndex: 0 };

test('trace strips secrets, bounds history while retaining first/latest events, and marks lost entries', async () => {
  const saved: unknown[] = [];
  const trace = new CollectorTrace(job, async value => { saved.push(structuredClone(value)); });
  await trace.record('job', 'before', 'https://user:password@shopee.co.th/pose?page=2&sortBy=ctime&tab=0&token=secret#private');
  for (let index = 0; index < 140; index++) await trace.record('scroll', 'after', 'https://shopee.co.th/pose?token=secret');
  await trace.finish('returned');
  const result = collectorDiagnosticsSchema.parse(trace.value());
  assert.equal(result.entries.length, 128);
  assert.equal(result.dropped, 14);
  assert.equal(result.entries[0]!.action, 'job');
  assert.equal(result.entries[0]!.route, 'https://shopee.co.th/pose');
  assert.equal(result.entries[0]!.pageIndex, 2);
  assert.equal(result.entries[0]!.latestRequested, true);
  assert.equal(result.entries.at(-1)!.action, 'finish');
  assert.equal(result.status, 'returned');
  assert.doesNotMatch(JSON.stringify(saved), /user|password|token|secret|private|\?|#/);
  assert.ok(result.entries.every((entry, i, entries) => i === 0 || entry.sequence > entries[i - 1]!.sequence));
});

test('trace stores only allowlisted state and retains capture-error without a raw error message', async () => {
  let saved: unknown;
  const trace = new CollectorTrace(job, async value => { saved = value; });
  await trace.record('observe', 'state', 'https://elsewhere.invalid/?token=secret', {
    access: 'captcha-required', shopTab: 'unknown', sortConfirmed: false, cardCount: 0,
    ...{ cookies: 'secret', title: 'private' },
  });
  await trace.finish('capture-error');
  const result = collectorDiagnosticsSchema.parse(saved);
  assert.equal(result.status, 'capture-error');
  assert.equal(result.entries[0]!.route, null);
  assert.equal(result.entries[0]!.access, 'captcha-required');
  assert.doesNotMatch(JSON.stringify(saved), /elsewhere|secret|private|cookies|title/);
});

test('diagnostic storage failure does not fail capture and is reported explicitly', async () => {
  const trace = new CollectorTrace(job, async () => { throw new Error('storage unavailable'); });
  await trace.record('job', 'before');
  await trace.finish('returned');
  assert.equal(trace.value().storageWriteFailed, true);
  assert.equal(collectorDiagnosticsSchema.safeParse(trace.value()).success, true);
});

test('wire diagnostics reject secrets, unbounded entries, duplicate sequence and arbitrary state', async () => {
  const trace = new CollectorTrace(job, async () => {});
  await trace.record('job', 'before', 'https://shopee.co.th/pose');
  const good = trace.value();
  const entry = good.entries[0]!;
  for (const entries of [
    [{ ...entry, route: 'https://shopee.co.th/pose?token=secret' }],
    [{ ...entry, cookies: 'secret' }],
    [{ ...entry, action: 'arbitrary' }],
    [entry, entry],
    Array(129).fill(entry),
  ]) assert.equal(collectorDiagnosticsSchema.safeParse({ ...good, entries }).success, false);
});

test('focus and visibility facts are allowlisted without admitting arbitrary DOM strings', async () => {
  const trace = new CollectorTrace(job, async () => {});
  await trace.record('focus-window', 'after', 'https://shopee.co.th/pose', {
    windowFocused: true, visibilityState: 'visible', documentFocused: true,
    latestSkipReason: 'option-missing', ...{ title: 'private', text: 'secret' },
  });
  const parsed = collectorDiagnosticsSchema.parse(trace.value());
  const entry = parsed.entries[0]!;
  assert.equal(entry.action, 'focus-window');
  assert.equal(entry.windowFocused, true);
  assert.equal(entry.visibilityState, 'visible');
  assert.equal(entry.documentFocused, true);
  assert.equal(entry.latestSkipReason, 'option-missing');
  assert.doesNotMatch(JSON.stringify(parsed), /private|secret|title|text/);
  assert.equal(collectorDiagnosticsSchema.safeParse({ ...parsed, entries: [{ ...entry, latestSkipReason: 'secret' }] }).success, false);
});
