import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { configSchema } from '../src/contracts.js';
import { createExtensionCapture } from '../src/extension-capture.js';
import type { ExtensionCapture } from '../src/extension-capture.js';
import { importExtensionProbe } from '../src/extension-probe.js';
import { acquireLock, readJournal } from '../src/files.js';
import { coverageReport, loadRounds, storeObservations } from '../src/report.js';

const at = '2026-09-21T12:00:00.000Z';
const config = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1', limit: 50 }] });
function capture(): ExtensionCapture {
  return {
    schemaVersion: 1, source: 'extension-manual-v1', purpose: 'probe', capturedAt: at, pageIndex: 0,
    snapshot: {
      url: 'https://shopee.co.th/fixture', access: null, empty: false, endEvidence: false, sortConfirmed: true,
      cards: [{ href: 'https://shopee.co.th/product/1/2', title: 'SYNTHETIC shoe', text: 'ExtraCOMM\nขายแล้ว 1.2พัน', images: [],
        structured: { shopId: '1', itemId: '2', ctime: 1700000000, historicalSold: 0, periodSold: 9, source: 'react', capturedAt: at } }],
    },
  };
}
async function withData(run: (data: string) => Promise<void>) {
  const data = mkdtempSync(join(tmpdir(), 'sniper-extension-'));
  try { await run(data); }
  finally { assert.equal(dirname(resolve(data)), resolve(tmpdir())); rmSync(data, { recursive: true, force: true }); }
}

function withCandidates(): ExtensionCapture {
  const raw = capture();
  const card = raw.snapshot.cards[0]!;
  const fact = card.structured!;
  card.structured = null;
  card.reactProbe = { version: 1, missingShopId: 0, mismatchedIdentity: 0, unsupportedCtime: 0, truncated: false,
    candidates: [
      { ...fact, ctime: 'bad-date', location: 'card.fiber[0].memoizedProps.item' },
      { ...fact, ctime: '1700000000', location: 'anchor.fiber[1].memoizedProps.item_basic' },
    ] };
  return raw;
}

test('new candidate export strips hidden facts and retains date locations, raw strings and timestamps', () => {
  const raw = withCandidates();
  const result = createExtensionCapture(raw.snapshot, raw.capturedAt);
  const probe = result.snapshot.cards[0]!.reactProbe!;
  assert.deepEqual(probe.candidates.map(fact => fact.ctime), ['bad-date', '1700000000']);
  assert.deepEqual(probe.candidates.map(fact => fact.location), raw.snapshot.cards[0]!.reactProbe!.candidates.map(fact => fact.location));
  assert.ok(probe.candidates.every(fact => fact.historicalSold === null && fact.periodSold === null && fact.capturedAt === at));
});

test('candidate imports keep same-source fallback, conflicts and incomplete evidence durably', async () => withData(async data => {
  for (const mode of ['fallback', 'conflict', 'incomplete'] as const) {
    const raw = withCandidates();
    const probe = raw.snapshot.cards[0]!.reactProbe!;
    if (mode === 'conflict') probe.candidates[0]!.ctime = 1700000100;
    if (mode === 'incomplete') probe.truncated = true;
    const result = await importExtensionProbe(createExtensionCapture(raw.snapshot, at), config, 'fixture', data);
    const round = loadRounds(data).find(round => result.directory.endsWith(round.manifest.roundId))!;
    const observation = storeObservations(round, 'fixture')[0]!;
    assert.equal(observation.evidence.date!.status, mode === 'fallback' ? 'valid' : mode === 'conflict' ? 'conflict' : 'invalid');
    assert.equal(observation.postedAt, mode === 'fallback' ? '2023-11-14T22:13:20.000Z' : null);
    assert.equal(observation.evidence.rawCtime, mode === 'fallback' ? '1700000000' : null);
    assert.equal(observation.evidence.date!.candidates.length, 2);
    assert.equal(round.complete, false);
  }
  assert.equal(coverageReport(loadRounds(data), [], config, 'foreground').normalSlots.length, 0);
}));

test('candidate identity, capture clocks, locations and limits are checked before any disk write', async () => withData(async data => {
  for (const mode of ['shop', 'item', 'clock', 'missing-shop', 'duplicate', 'private-path', 'oversized', 'contradictory'] as const) {
    const raw = withCandidates(); const card = raw.snapshot.cards[0]!; const probe = card.reactProbe!;
    const fact = probe.candidates[0]!;
    if (mode === 'shop') fact.shopId = '99';
    if (mode === 'item') fact.itemId = '99';
    if (mode === 'clock') fact.capturedAt = '2026-09-21T11:00:00Z';
    if (mode === 'missing-shop') fact.shopId = '';
    if (mode === 'duplicate') probe.candidates[1]!.location = fact.location;
    if (mode === 'private-path') fact.location = 'account.session.secret';
    if (mode === 'oversized') probe.candidates = Array.from({ length: 9 }, () => ({ ...fact }));
    if (mode === 'contradictory') card.structured = capture().snapshot.cards[0]!.structured;
    await assert.rejects(importExtensionProbe(raw, config, 'fixture', data), mode);
    assert.deepEqual(readdirSync(data), [], mode);
  }
}));

test('manual capture strips URL secrets and omits hidden lifetime/period facts', () => {
  const raw = capture().snapshot;
  raw.url += '?page=0&session=secret#private';
  raw.cards[0]!.href += '?tracking=secret';
  raw.cards[0]!.images = [{ src: 'https://cf.shopee.co.th/file/badge?token=secret#private', alt: 'ExtraCOMM', title: '' }];
  const result = createExtensionCapture(raw, at);
  assert.equal(result.snapshot.url, 'https://shopee.co.th/fixture');
  assert.equal(result.snapshot.cards[0]!.href, 'https://shopee.co.th/product/1/2');
  assert.equal(result.snapshot.cards[0]!.images[0]!.src, 'https://cf.shopee.co.th/file/badge');
  assert.doesNotMatch(JSON.stringify(result), /secret|private|tracking|token/);
  assert.equal(result.snapshot.cards[0]!.structured!.historicalSold, null);
  assert.equal(result.snapshot.cards[0]!.structured!.periodSold, null);
  assert.equal(result.purpose, 'probe');
});

test('manual capture on an access page exports only the guard and sanitized route', () => {
  for (const access of ['setup-required', 'captcha-required', 'login-required', 'access-denied'] as const) {
    const raw = { ...capture().snapshot, access, url: 'https://shopee.co.th/verify/captcha?token=secret' };
    const result = createExtensionCapture(raw, at);
    assert.equal(result.snapshot.access, access);
    assert.equal(result.snapshot.url, 'https://shopee.co.th/verify/captcha');
    assert.deepEqual(result.snapshot.cards, []);
  }
});

test('manual capture refuses later pages and foreign or credentialed page origins', () => {
  for (const url of ['https://shopee.co.th/fixture?page=2', 'https://other.example/fixture', 'https://user:private@shopee.co.th/fixture']) {
    assert.throws(() => createExtensionCapture({ ...capture().snapshot, url }, at));
  }
});

test('manual capture preserves the actual React reading timestamp', () => {
  const raw = capture().snapshot;
  const factAt = '2026-09-21T11:59:59.900Z';
  raw.cards[0]!.structured!.capturedAt = factAt;
  assert.equal(createExtensionCapture(raw, at).snapshot.cards[0]!.structured!.capturedAt, factAt);
});

test('visible sales observations use the page capture time rather than the React reading time', async () => withData(async data => {
  const raw = capture();
  raw.snapshot.cards[0]!.structured!.capturedAt = '2026-09-21T11:59:59.900Z';
  await importExtensionProbe(raw, config, 'fixture', data);
  assert.equal(storeObservations(loadRounds(data)[0]!, 'fixture')[0]!.observedAt, at);
}));

test('extension import durably records facts but can never become a normal acceptance round', async () => withData(async data => {
  const result = await importExtensionProbe(capture(), config, 'fixture', data);
  const rounds = loadRounds(data);
  assert.equal(rounds.length, 1);
  const round = rounds[0]!;
  assert.equal(round.manifest.purpose, 'probe');
  assert.equal(round.manifest.slot, null);
  assert.equal(round.complete, false);
  const journal = readJournal(join(result.directory, 'events.jsonl'));
  assert.equal(journal.truncated, false);
  assert.equal(journal.entries.length, 4);
  assert.deepEqual(round.events.map(e => e.type), ['store-start', 'page', 'store-end', 'round-end']);
  const observation = storeObservations(round, 'fixture')[0]!;
  assert.equal(observation.sales.value, 1200);
  assert.equal(observation.sales.metric, 'displayed');
  assert.equal(observation.sales.precision, 'rounded');
  assert.equal(observation.sales.source, 'dom');
  assert.equal(observation.evidence.historicalSold, null);
  assert.equal(observation.observedAt, at);
  assert.equal(observation.postedAt, '2023-11-14T22:13:20.000Z');
  const outcome = JSON.parse(readFileSync(join(result.directory, 'outcome.json'), 'utf8'));
  assert.equal(outcome.complete, false);
  assert.equal(outcome.source, 'extension-manual-v1');
  assert.equal(coverageReport(rounds, [], config, 'foreground').normalSlots.length, 0);
}));

test('extension import preserves rounded displayed sales and missing dates as uncertain', async () => withData(async data => {
  const raw = capture(); raw.snapshot.cards[0]!.structured = null;
  await importExtensionProbe(raw, config, 'fixture', data);
  const observation = storeObservations(loadRounds(data)[0]!, 'fixture')[0]!;
  assert.equal(observation.sales.metric, 'displayed');
  assert.equal(observation.sales.precision, 'rounded');
  assert.equal(observation.postedAt, null);
}));

test('observed full badge filename imports DOM-only products without inventing lifetime sales or dates', async () => withData(async data => {
  const raw = capture();
  const base = raw.snapshot.cards[0]!;
  raw.snapshot.cards = ['ขายแล้ว 20 ชิ้น', 'ขายแล้ว 3พัน+ ชิ้น', '4.9 คะแนน'].map((text, i) => ({
    ...base, href: `https://shopee.co.th/product/1/${i + 2}`, text, structured: null,
    images: [{ src: 'https://down-th.img.susercontent.com/file/th-11134258-7r98q-lym849r9zstl4f', alt: 'promotion-label', title: '' }],
  }));
  await importExtensionProbe(raw, config, 'fixture', data);
  const round = loadRounds(data)[0]!;
  const observations = storeObservations(round, 'fixture');
  assert.equal(observations.length, 3);
  assert.deepEqual(observations.map(o => [o.sales.metric, o.sales.precision, o.sales.value]), [
    ['displayed', 'exact', 20], ['displayed', 'rounded', 3000], ['displayed', 'unknown', null],
  ]);
  assert.ok(observations.every(o => o.postedAt === null && o.evidence.historicalSold === null && o.evidence.periodSold === null && o.observedAt === at));
  assert.equal(round.events.find(e => e.type === 'store-end')!.status, 'partial');
  assert.equal(round.complete, false);
  assert.equal(coverageReport([round], [], config, 'foreground').normalSlots.length, 0);
}));

test('a mixed grid with resized badges imports only eligible cards and their visible sales', async () => withData(async data => {
  const raw = capture();
  const base = raw.snapshot.cards[0]!;
  raw.snapshot.cards = Array.from({ length: 30 }, (_, index) => ({
    ...base, href: `https://shopee.co.th/product/1/${index + 1}`, structured: null,
    text: `SYNTHETIC shoe\nVIP Price\n${index < 7 ? 'ขายแล้ว 10พัน+ ชิ้น' : 'ขายแล้ว 685 ชิ้น'}`,
    images: [{ src: `https://down-th.img.susercontent.com/file/${index < 26 ? 'th-11134258-7r98q-lym849r9zstl4f' : 'other-promotion'}@resize_w66_nl.webp`, alt: 'promotion-label', title: '' }],
  }));
  await importExtensionProbe(raw, config, 'fixture', data);
  const round = loadRounds(data)[0]!;
  const observations = storeObservations(round, 'fixture');
  assert.equal(observations.length, 26);
  assert.deepEqual(observations.map(o => o.itemId), Array.from({ length: 26 }, (_, index) => String(index + 1)));
  assert.equal(observations.filter(o => o.sales.precision === 'rounded').length, 7);
  assert.equal(observations.filter(o => o.sales.precision === 'exact').length, 19);
  assert.ok(observations.every(o => o.sales.source === 'dom' && o.sales.metric === 'displayed' && o.postedAt === null));
  assert.equal(round.events.find(e => e.type === 'page')!.cardCount, 30);
  assert.equal(round.events.find(e => e.type === 'store-end')!.status, 'partial');
  assert.equal(round.manifest.purpose, 'probe');
  assert.equal(round.manifest.slot, null);
  assert.equal(round.complete, false);
  assert.equal(coverageReport([round], [], config, 'foreground').normalSlots.length, 0);
}));

test('extension import records one pause for CAPTCHA with no product events', async () => withData(async data => {
  const raw = capture(); raw.snapshot.access = 'captcha-required'; raw.snapshot.cards = [];
  raw.snapshot.url = 'https://shopee.co.th/verify/captcha';
  const result = await importExtensionProbe(raw, config, 'fixture', data);
  assert.equal(result.paused, true);
  const round = loadRounds(data)[0]!;
  assert.deepEqual(round.events.map(e => e.type), ['store-start', 'store-end', 'round-end']);
  const end = round.events.find(e => e.type === 'store-end')!;
  assert.equal(end.reason, 'captcha-required');
  assert.match(end.detail, /\/verify\/captcha/);
}));

test('invalid extension captures fail before writing any round', async () => withData(async data => {
  const base = capture();
  const invalid: unknown[] = [
    { ...base, purpose: 'normal' },
    { ...base, cookies: 'secret' },
    { ...base, pageIndex: 1 },
    { ...base, capturedAt: 'invalid' },
    { ...base, capturedAt: '2100-01-01T00:00:00.000Z' },
    { ...base, snapshot: { ...base.snapshot, url: 'https://shopee.co.th/different-store' } },
    { ...base, snapshot: { ...base.snapshot, url: 'https://evil.example/fixture' } },
    { ...base, snapshot: { ...base.snapshot, url: 'https://shopee.co.th/fixture?token=secret' } },
    { ...base, snapshot: { ...base.snapshot, cards: Array(501).fill(base.snapshot.cards[0]) } },
    { ...base, snapshot: { ...base.snapshot, cards: [{ ...base.snapshot.cards[0], href: 'https://shopee.co.th/product/99/2' }] } },
    { ...base, snapshot: { ...base.snapshot, cards: [{ ...base.snapshot.cards[0], structured: { ...base.snapshot.cards[0]!.structured, shopId: '99' } }] } },
    { ...base, snapshot: { ...base.snapshot, access: 'captcha-required' } },
  ];
  for (const raw of invalid) await assert.rejects(importExtensionProbe(raw, config, 'fixture', data));
  await assert.rejects(importExtensionProbe(base, config, 'unknown', data));
  assert.deepEqual(readdirSync(data), []);
}));

test('extension import respects an existing host owner and releases its lock after success', async () => withData(async data => {
  const release = acquireLock(data, '.host-owner.json');
  try { await assert.rejects(importExtensionProbe(capture(), config, 'fixture', data), /acquiring|owned/); }
  finally { release(); }
  await importExtensionProbe(capture(), config, 'fixture', data);
  const take = acquireLock(data, '.host-owner.json'); take();
}));
