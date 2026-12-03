import assert from 'node:assert/strict';
import test from 'node:test';
import { configSchema, observationSchema, storeSchema } from '../src/contracts.js';
import { extraBadge, identifier, normalizeCard, postedAt, productIdentity, salesReading, shopIdentity, structuredItems } from '../src/parsing.js';
import type { RawCard } from '../src/parsing.js';

const now = '2026-09-21T01:00:00.000Z';
const store = storeSchema.parse({ key: 'test', name: 'Test', url: 'https://shopee.co.th/test', shopId: '1' });
const card: RawCard = { href: 'https://shopee.co.th/product/1/2', title: 'Shoe', text: 'ExtraCOMM\nขายแล้ว 1.2พัน\n฿199', images: [], structured: null };

test('keeps rounded Thai/English units and plus signs out of exact sales', () => {
  for (const [raw, value] of [['1.2พัน', 1200], ['12,345 หมื่น', 123450000], ['1.2k+', 1200], ['10+', 10], ['2 ล้าน', 2000000], ['0k', 0]] as const) {
    const result = salesReading(raw, 'displayed', 'dom');
    assert.equal(result.value, value); assert.equal(result.precision, 'rounded'); assert.equal(result.raw, raw);
  }
  assert.equal(salesReading('ขายแล้ว 12,345 ชิ้น', 'displayed', 'dom').precision, 'exact');
  assert.equal(salesReading(0, 'lifetime', 'response').value, 0);
  for (const raw of [null, undefined, '', '1,2', 'hello', -1, NaN, 0.5]) assert.equal(salesReading(raw, 'lifetime', 'response').value, null);
});
test('identity rejects external domains, unsafe numeric ids and non-product URLs', () => {
  assert.deepEqual(productIdentity('https://shopee.co.th/shoe-i.1.2'), { shopId: '1', itemId: '2' });
  assert.equal(productIdentity('https://shopee.co.th.evil.test/product/1/2'), null);
  assert.equal(productIdentity('https://shopee.co.th/product/1/2/anything'), null);
  assert.equal(identifier(Number.MAX_SAFE_INTEGER + 1), null);
  assert.equal(identifier('9007199254740993'), '9007199254740993');
});
test('only explicit ExtraCOMM text or known badge counts, never generic promotion', () => {
  assert.ok(extraBadge(card));
  assert.equal(extraBadge({ ...card, text: 'promotion-label', images: [{ src: 'https://cf.shopee.co.th/file/other', alt: 'promotion-label', title: '' }] }), null);
  assert.ok(extraBadge({ ...card, text: '', images: [{ src: 'https://cf.shopee.co.th/file/7r98q-lym849r9zstl4f', alt: '', title: '' }] }));
  assert.equal(extraBadge({ ...card, text: '', images: [{ src: 'https://evil.test/7r98q-lym849r9zstl4f', alt: '', title: '' }] }), null);
});
test('recognizes the observed full ExtraCOMM filename without accepting lookalike assets', () => {
  const filename = 'th-11134258-7r98q-lym849r9zstl4f';
  const observed = `https://down-th.img.susercontent.com/file/${filename}`;
  const withImage = (src: string): RawCard => ({ ...card, text: 'SYNTHETIC shoe', images: [{ src, alt: 'promotion-label', title: '' }] });
  assert.equal(extraBadge(withImage(observed)), observed);
  assert.equal(extraBadge(withImage(`https://cf.shopee.co.th/file/${filename}`)), `https://cf.shopee.co.th/file/${filename}`);
  for (const url of [
    `https://evil.test/file/${filename}`,
    `https://down-th.img.susercontent.com.evil.test/file/${filename}`,
    `http://down-th.img.susercontent.com/file/${filename}`,
    `https://down-th.img.susercontent.com/file/other-${filename}`,
    `https://down-th.img.susercontent.com/file/${filename}-other`,
    `https://down-th.img.susercontent.com/file/${filename}/other`,
    `https://down-th.img.susercontent.com/file/other?badge=${filename}`,
    `https://user@down-th.img.susercontent.com/file/${filename}`,
  ]) assert.equal(extraBadge(withImage(url)), null, url);
});
test('known resized ExtraCOMM badges match without treating generic promotions or lookalikes as badges', () => {
  const filename = 'th-11134258-7r98q-lym849r9zstl4f';
  const base = 'https://down-th.img.susercontent.com/file/';
  const withImage = (src: string): RawCard => ({ ...card, text: 'SYNTHETIC VIP promotion', images: [{ src, alt: 'promotion-label', title: '' }] });
  for (const width of [66, 132]) {
    const src = `${base}${filename}@resize_w${width}_nl.webp`;
    assert.equal(extraBadge(withImage(src)), src);
  }
  for (const src of [
    `${base}other@resize_w66_nl.webp`,
    `${base}other-${filename}@resize_w66_nl.webp`,
    `${base}${filename}-other@resize_w66_nl.webp`,
    `${base}${filename}@resize_w66_nl.webp-other`,
    `${base}${filename}@resize_w66_nl.webp/other`,
    `${base}${filename}@resize_w66_nl.webp@resize_w66_nl.webp`,
    `${base}${filename}@resize_w0_nl.webp`,
    `${base}${filename}@resize_w66_nl.webp.exe`,
    `${base}other?asset=${filename}@resize_w66_nl.webp`,
    `https://down-th.img.susercontent.com.evil.test/file/${filename}@resize_w66_nl.webp`,
    `http://down-th.img.susercontent.com/file/${filename}@resize_w66_nl.webp`,
    `https://user@down-th.img.susercontent.com/file/${filename}@resize_w66_nl.webp`,
    `https://down-th.img.susercontent.com:8443/file/${filename}@resize_w66_nl.webp`,
  ]) assert.equal(extraBadge(withImage(src)), null, src);
});

test('ctime never falls back to first seen and rejects milliseconds/future', () => {
  assert.equal(postedAt(null, now), null);
  assert.equal(postedAt(1800000000000, now), null);
  assert.equal(postedAt(1900000000, now), null);
  assert.equal(postedAt(1700000000, now), '2023-11-14T22:13:20.000Z');
});
test('structured extraction keeps dates and identity but omits hidden sales', () => {
  const facts = structuredItems({ data: { items: [{ item_basic: { shopid: 1, itemid: 2, sold: 9, historical_sold: 0, ctime: 1700000000 } }] } }, now);
  assert.equal(facts[0]!.historicalSold, null);
  assert.equal(facts[0]!.periodSold, null);
  const product = normalizeCard(card, store, now, 0, facts[0], null)!;
  observationSchema.parse(product);
  assert.equal(product.sales.value, 1200); assert.equal(product.sales.metric, 'displayed');
  assert.equal(product.sales.precision, 'rounded'); assert.equal(product.sales.source, 'dom');
  assert.equal(product.postedAt, '2023-11-14T22:13:20.000Z');
});
test('visible sales preserve the label, Thai rounded values, zero and explicit periods', () => {
  for (const [label, value, precision, metric] of [
    ['ขายแล้ว 682 ชิ้น', 682, 'exact', 'displayed'],
    ['ขายแล้ว 547 ชิ้น', 547, 'exact', 'displayed'],
    ['ขายแล้ว 10พัน+ ชิ้น', 10000, 'rounded', 'displayed'],
    ['ขายแล้ว 40พัน+ ชิ้น', 40000, 'rounded', 'displayed'],
    ['ขายแล้ว 100พัน+ ชิ้น', 100000, 'rounded', 'displayed'],
    ['ขายแล้ว 3 ชิ้น', 3, 'exact', 'displayed'],
    ['ขายแล้ว 0 ชิ้น', 0, 'exact', 'displayed'],
    ['ขายได้ 649 ชิ้น/เดือน', 649, 'exact', 'period'],
    ['ขายแล้ว 20 ชิ้น/เดือน', 20, 'exact', 'period'],
  ] as const) {
    const observation = normalizeCard({ ...card, text: `ExtraCOMM\n${label}` }, store, now, 0, undefined, null)!;
    assert.deepEqual(observation.sales, { value, raw: label, precision, metric, source: 'dom' });
  }
});
test('hidden sales cannot replace a visible count or fill a missing visible count', () => {
  const hidden = { shopId: '1', itemId: '2', ctime: 1700000000, historicalSold: 999, periodSold: 888, source: 'response' as const, capturedAt: '2026-09-21T00:59:59.000Z' };
  for (const text of ['ExtraCOMM\nขายแล้ว 682 ชิ้น', 'ExtraCOMM\n4.9 คะแนน']) {
    const result = normalizeCard({ ...card, text, structured: { ...hidden, source: 'react' } }, store, now, 0, hidden, null)!;
    assert.equal(result.sales.value, text.includes('ขายแล้ว') ? 682 : null);
    assert.equal(result.sales.source, 'dom'); assert.equal(result.sales.metric, 'displayed');
    assert.equal(result.observedAt, now);
    assert.equal(result.evidence.historicalSold, null); assert.equal(result.evidence.periodSold, null);
    assert.equal(result.evidence.adapterVersion, 'shopee-v2-poc-3-date-evidence');
    observationSchema.parse({ ...result, evidence: { ...result.evidence, adapterVersion: 'shopee-v2-poc-1' } });
  }
});
test('response facts and shop mapping require full identity matches', () => {
  const wrong = structuredItems({ shopid: 3, itemid: 2, historical_sold: 99 }, now)[0];
  assert.equal(normalizeCard(card, store, now, 0, wrong, null)!.sales.metric, 'displayed');
  assert.equal(normalizeCard({ ...card, href: 'https://shopee.co.th/product/3/2' }, store, now, 0, undefined, null), null);
  assert.equal(shopIdentity({ data: { shopid: 1, account: { username: 'test' } } }, store), '1');
  assert.equal(shopIdentity({ data: { shopid: 3, account: { username: 'other' } } }, store), null);
});
test('configuration rejects unsafe URLs and ambiguous duplicate stores', () => {
  for (const url of ['http://shopee.co.th/test', 'https://example.com/test', 'https://shopee.co.th/product/1/2']) {
    assert.equal(storeSchema.safeParse({ ...store, url }).success, false);
  }
  assert.equal(configSchema.safeParse({ schemaVersion: 1, stores: [store, store] }).success, false);
  assert.equal(storeSchema.parse({ ...store, url: 'https://shopee.co.th/test?page=2' }).url, store.url);
});
test('matched React may supply a missing date but cannot override visible sales', () => {
  const network = { shopId: '1', itemId: '2', source: 'response' as const, capturedAt: now, historicalSold: null, periodSold: 3, ctime: null };
  const react = { ...network, source: 'react' as const, historicalSold: 90, ctime: 1700000000 };
  const observation = normalizeCard({ ...card, structured: react }, store, now, 0, network, null)!;
  assert.equal(observation.sales.value, 1200); assert.equal(observation.sales.source, 'dom');
  assert.equal(observation.postedAt, '2023-11-14T22:13:20.000Z');
});

test('an invalid network date cannot mask a valid matching React date', () => {
  const response = { shopId: '1', itemId: '2', source: 'response' as const, capturedAt: now, historicalSold: null, periodSold: null, ctime: 1700000000000 };
  const react = { ...response, source: 'react' as const, ctime: 1700000000 };
  const result = normalizeCard({ ...card, structured: react }, store, now, 0, response, null)!;
  assert.equal(result.postedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(result.evidence.source, 'react'); assert.equal(result.sales.value, 1200);
  observationSchema.parse(result);
});

test('conflicting dates are not silently resolved by source priority', () => {
  const response = { shopId: '1', itemId: '2', source: 'response' as const, capturedAt: now, historicalSold: null, periodSold: null, ctime: 1700000000 };
  const react = { ...response, source: 'react' as const, ctime: 1700000100 };
  assert.equal(normalizeCard({ ...card, structured: react }, store, now, 0, response, null)!.postedAt, null);
  // A foreign candidate is excluded before date selection, even if its date looks valid.
  assert.equal(normalizeCard({ ...card, structured: { ...react, shopId: '3' } }, store, now, 0, response, null)!.postedAt, '2023-11-14T22:13:20.000Z');
});

test('new date evidence is required and contradictory provenance is rejected before journaling', () => {
  const response = { shopId: '1', itemId: '2', source: 'response' as const, capturedAt: now, historicalSold: null, periodSold: null, ctime: 1700000000 };
  const result = normalizeCard(card, store, now, 0, response, null)!;
  observationSchema.parse(result);
  const changed = () => structuredClone(result);
  const missing = changed(); delete missing.evidence.date;
  assert.equal(observationSchema.safeParse(missing).success, false);
  const forged = changed(); forged.postedAt = now;
  assert.equal(observationSchema.safeParse(forged).success, false);
  const source = changed(); source.evidence.source = 'react';
  assert.equal(observationSchema.safeParse(source).success, false);
  const raw = changed(); raw.evidence.rawCtime = 1700000100;
  assert.equal(observationSchema.safeParse(raw).success, false);
  const candidate = changed(); candidate.evidence.date!.candidates[0]!.reason = 'missing';
  assert.equal(observationSchema.safeParse(candidate).success, false);
  const duplicate = changed(); duplicate.evidence.date!.candidates.push(duplicate.evidence.date!.candidates[0]!);
  assert.equal(observationSchema.safeParse(duplicate).success, false);
});

test('legacy date observations remain readable without adding or changing historical fields', () => {
  const result = normalizeCard(card, store, now, 0, undefined, null)!;
  delete result.evidence.date;
  for (const adapterVersion of ['shopee-v2-poc-1', 'shopee-v2-poc-2-displayed-sales'] as const) {
    const legacy = { ...result, evidence: { ...result.evidence, adapterVersion } };
    const parsed = observationSchema.parse(legacy);
    assert.deepEqual(parsed, legacy); assert.equal(parsed.evidence.date, undefined);
  }
});
