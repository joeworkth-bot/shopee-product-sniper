import type {ExtensionTransport} from '../src/extension-transport.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { configSchema } from '../src/contracts.js';
import type { CollectorEvent } from '../src/contracts.js';
import { legacyResultSchema, strictResultSchema } from '../src/extension-protocol.js';
import type { LegacyResult, StrictResult } from '../src/extension-protocol.js';
import { ExtensionAdapter } from '../src/extension-adapter.js';
import { collectStore } from '../src/scanner.js';
import { CollectorTrace } from '../src/collector-diagnostics.js';
import { eventSchema } from '../src/contracts.js';

const config = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'pose', name: 'POSE',
  url: 'https://shopee.co.th/poseehome.th', shopId: '1', limit: 2 }] });
const store = config.stores[0]!;

function result(pageIndex: number, itemId: string, endEvidence: boolean): LegacyResult {
  return legacyResultSchema.parse({ version: 1, lease: randomUUID(), requestId: randomUUID(),
    storeKey: store.key, pageIndex, capturedAt: new Date().toISOString(), renderComplete: true,
    snapshot: { url: store.url, access: null, empty: false, endEvidence, sortConfirmed: true,
      cards: [{ href: `https://shopee.co.th/product/1/${itemId}`, title: 'Shoe',
        text: 'ExtraCOMM ขายแล้ว 7 ชิ้น', images: [], structured: null }] } });
}

function strictChunkResult(pageIndex: number, itemIds: string[], allowance = 30): StrictResult {
  const capturedAt = new Date().toISOString();
  return strictResultSchema.parse({
    version: 2,
    lease: randomUUID(),
    requestId: randomUUID(),
    storeKey: store.key,
    requestedShop: { key: store.key, shopId: store.shopId, url: store.url },
    requestedPage: pageIndex,
    observedContext: {
      shop: { origin: 'https://shopee.co.th', pathname: '/poseehome.th', shopId: store.shopId },
      shopTab: 'all-products',
      sort: 'latest',
      sortConfirmed: true,
      listingFound: true,
      pageIndex,
      url: store.url,
    },
    cursor: {
      in: { pageIndex, cardOffset: 0 },
      out: { pageIndex, cardOffset: itemIds.length, lastItemId: itemIds[itemIds.length - 1] },
    },
    allowance,
    cards: itemIds.map(id => ({
      href: `https://shopee.co.th/product/1/${id}`,
      title: `Shoe ${id}`,
      text: 'ขายแล้ว 10 ชิ้น',
      images: [],
      structured: { shopId: '1', itemId: id, ctime: null, historicalSold: null, periodSold: null, source: 'react' as const, capturedAt },
    })),
    observedAt: capturedAt,
    capturedAt,
    extent: { hasMoreOnPage: itemIds.length >= 30, pageExhausted: itemIds.length < 30, catalogEnd: false, empty: itemIds.length === 0 },
    access: null,
    error: 'none',
  });
}

test('extension adapter feeds two bounded DOM pages through the existing scanner contract', async () => {
  const results = [result(0, '1', false), result(1, '2', true)];
  const calls: { index: number; url: string }[] = [];
  const adapter = new ExtensionAdapter({ async request(key, index, url) {
    assert.equal(key, store.key); calls.push({ index, url });
    return results[index]!;
  } });
  const events: CollectorEvent[] = [];
  const paused = await collectStore(store, config, adapter, async event => { events.push(event); });
  assert.equal(paused, false);
  assert.deepEqual(calls.map(call => call.index), [0, 1]);
  assert.ok(calls.every(call => call.url.includes('sortBy=ctime')));
  const pages = events.filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page');
  assert.deepEqual(pages.map(page => page.observations.map(item => item.itemId)), [['1'], ['2']]);
  assert.ok(pages.every(page => page.screenshot === null && page.observations[0]!.sales.metric === 'displayed'));
  const end = events.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>;
  assert.deepEqual([end.count, end.pages, end.reason, end.status], [2, 2, 'limit-reached', 'complete']);
});

test('access result pauses once and cannot claim a product or screenshot', async () => {
  const trace = new CollectorTrace({ requestId: randomUUID(), storeKey: store.key, pageIndex: 0 }, async () => {});
  await trace.record('observe', 'state', 'https://shopee.co.th/verify/captcha', { access: 'captcha-required' });
  await trace.finish('returned');
  const access = legacyResultSchema.parse({ ...result(0, '1', false),
    requestId: trace.value().requestId, diagnostics: trace.value(),
    snapshot: { url: 'https://shopee.co.th/verify/captcha', access: 'captcha-required',
      empty: false, endEvidence: false, sortConfirmed: false, cards: [] } });
  let calls = 0;
  const adapter = new ExtensionAdapter({ async request() { calls++; return access; } });
  const events: CollectorEvent[] = [];
  assert.equal(await collectStore(store, config, adapter, async event => { events.push(event); }), true);
  assert.equal(calls, 1);
  assert.deepEqual(events.map(event => event.type), ['store-start', 'diagnostic', 'store-end']);
  const diagnostic = eventSchema.parse(events[1]);
  assert.equal(diagnostic.type, 'diagnostic');
  if (diagnostic.type === 'diagnostic') assert.deepEqual(diagnostic.diagnostics, trace.value());
  assert.equal(events.filter(event => event.type === 'page').length, 0);
  const end = events.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>;
  assert.deepEqual([end.count, end.status, end.reason, end.screenshot], [0, 'paused', 'captcha-required', null]);
});

test('strict CAPTCHA result preserves its specific reason and sanitized diagnostic', async () => {
  const trace = new CollectorTrace({ requestId: randomUUID(), storeKey: store.key, pageIndex: 0 }, async () => {});
  await trace.record('observe', 'state', 'https://shopee.co.th/verify/captcha?token=secret', { access: 'captcha-required' });
  await trace.finish('returned');
  const base = strictChunkResult(0, ['1'], 2);
  const access = strictResultSchema.parse({ ...base,
    requestId: trace.value().requestId, diagnostics: trace.value(),
    observedContext: { shop: { origin: 'https://shopee.co.th', pathname: '/verify/captcha', shopId: null },
      shopTab: 'unknown', sort: 'unknown', sortConfirmed: false, listingFound: false,
      pageIndex: 0, url: 'https://shopee.co.th/verify/captcha' },
    cursor: { in: null, out: null }, cards: [],
    extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: false },
    access: 'captcha-required', error: 'access-denied',
  });
  const adapter = new ExtensionAdapter({ async request() { throw new Error('unused'); },
    async requestChunk() { return access; } }, true);
  const events: CollectorEvent[] = [];
  assert.equal(await collectStore(store, config, adapter, async event => { events.push(event); }), true);
  assert.deepEqual(events.map(event => event.type), ['store-start', 'diagnostic', 'store-end']);
  const diagnostic = events[1]!;
  assert.equal(diagnostic.type, 'diagnostic');
  if (diagnostic.type === 'diagnostic') assert.deepEqual(diagnostic.diagnostics, trace.value());
  assert.doesNotMatch(JSON.stringify(events), /token=secret/);
  const end = events.at(-1)!;
  assert.equal(end.type, 'store-end');
  if (end.type === 'store-end') assert.deepEqual([end.status, end.reason, end.count], ['paused', 'captcha-required', 0]);
});

test('strict transition failure journals its trace before stopping without a page or retry', async () => {
  const trace = new CollectorTrace({ requestId: randomUUID(), storeKey: store.key, pageIndex: 0 }, async () => {});
  await trace.record('all-products', 'after', 'https://shopee.co.th/poseehome.th#product_list');
  await trace.record('observe', 'state', 'https://shopee.co.th/poseehome.th#product_list',
    { shopTab: 'home', sortConfirmed: false, cardCount: 24 });
  await trace.finish('returned');
  const base = strictChunkResult(0, ['1'], 2);
  const failed = strictResultSchema.parse({ ...base,
    requestId: trace.value().requestId, diagnostics: trace.value(),
    observedContext: { shop: { origin: 'https://shopee.co.th', pathname: '/poseehome.th', shopId: null },
      shopTab: 'home', sort: 'other', sortConfirmed: false, listingFound: false,
      pageIndex: 0, url: 'https://shopee.co.th/poseehome.th' },
    cursor: { in: null, out: null }, cards: [],
    extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: false },
    access: null, error: 'missing-listing',
  });
  let calls = 0;
  const adapter = new ExtensionAdapter({ async request() { throw new Error('unused'); },
    async requestChunk() { calls++; return failed; } }, true);
  const events: CollectorEvent[] = [];
  assert.equal(await collectStore(store, config, adapter, async event => { events.push(event); }), false);
  assert.equal(calls, 1);
  assert.deepEqual(events.map(event => event.type), ['store-start', 'diagnostic', 'store-end']);
  assert.equal(events[1]?.type, 'diagnostic');
  if (events[1]?.type === 'diagnostic') assert.deepEqual(events[1].diagnostics, trace.value());
  const end = events.at(-1)!;
  assert.equal(end.type, 'store-end');
  if (end.type === 'store-end') assert.deepEqual([end.status, end.reason, end.count, end.pages],
    ['failed', 'dom-changed', 0, 0]);
  const pageAdapter = new ExtensionAdapter({ async request() { return failed; } });
  await assert.rejects(pageAdapter.load(store, 0, 1000), /Chunk reader reported error: missing-listing/);

  const foreign = { ...failed, observedContext: { ...failed.observedContext,
    shop: { origin: 'https://shopee.co.th', pathname: '/other', shopId: null },
    url: 'https://shopee.co.th/other' } };
  const foreignAdapter = new ExtensionAdapter({ async request() { throw new Error('unused'); },
    async requestChunk() { return foreign; } }, true);
  await assert.rejects(foreignAdapter.loadChunk(store, 0, 2, null, 1000), /different store route/);
  assert.doesNotMatch(JSON.stringify(events), /product\/1\/1|#product_list/);
});

test('adapter rejects a different store route and configured shop mismatch', async () => {
  const foreignRoute = legacyResultSchema.parse({ ...result(0, '1', true),
    snapshot: { ...result(0, '1', true).snapshot, url: 'https://shopee.co.th/other' } });
  const routeAdapter = new ExtensionAdapter({ async request() { return foreignRoute; } });
  await assert.rejects(routeAdapter.load(store, 0, 1000), /different store route/);
  const otherShop = legacyResultSchema.parse({ ...result(0, '1', true),
    snapshot: { ...result(0, '1', true).snapshot,
      cards: [{ href: 'https://shopee.co.th/product/9/1', title: 'Shoe', text: 'ExtraCOMM', images: [], structured: null }] } });
  const shopAdapter = new ExtensionAdapter({ async request() { return otherShop; } });
  await assert.rejects(shopAdapter.load(store, 0, 1000), /different shop identity/);
});

test('loadChunk validates strict results and rejects invalid contracts', async () => {
  // 1. Legacy payload rejected when strict chunk requested
  const legacyAdapter = new ExtensionAdapter({ async request() { return result(0, '1', false); } });
  await assert.rejects(legacyAdapter.loadChunk(store, 0, 30, null, 1000), /Legacy payload cannot be elevated to strict proof/);

  // 2. Valid strict result passes
  const validChunk = strictChunkResult(0, ['1', '2']);
  const validAdapter = new ExtensionAdapter({
    async request() { throw new Error('should not call request'); },
    async requestChunk() { return validChunk; },
  });
  const chunk = await validAdapter.loadChunk(store, 0, 30, null, 1000);
  assert.equal(chunk.cards.length, 2);
  assert.equal(chunk.requestedPage, 0);

  // 3. Foreign route rejected
  const foreignStrict = {
    ...validChunk,
    observedContext: { ...validChunk.observedContext, url: 'https://shopee.co.th/foreign' },
  };
  const foreignAdapter = new ExtensionAdapter({ async requestChunk() { return foreignStrict as any; }, async request() { throw new Error(); } });
  await assert.rejects(foreignAdapter.loadChunk(store, 0, 30, null, 1000), /different store route/);

  // 4. ShopId mismatch rejected
  const shopMismatch = {
    ...validChunk,
    observedContext: { ...validChunk.observedContext, shop: { ...validChunk.observedContext.shop, shopId: '999' } },
  };
  const shopMismatchAdapter = new ExtensionAdapter({ async requestChunk() { return shopMismatch as any; }, async request() { throw new Error(); } });
  await assert.rejects(shopMismatchAdapter.loadChunk(store, 0, 30, null, 1000), /Observed shopId does not match configured shop/);

  // 5. Card shopId mismatch rejected
  const cardMismatch = {
    ...validChunk,
    cards: [{ ...validChunk.cards[0]!, href: 'https://shopee.co.th/product/999/1' }],
  };
  const cardMismatchAdapter = new ExtensionAdapter({ async requestChunk() { return cardMismatch as any; }, async request() { throw new Error(); } });
  await assert.rejects(cardMismatchAdapter.loadChunk(store, 0, 30, null, 1000), /Card shopId does not match configured shop/);

  // 6. Page mismatch rejected
  const pageMismatch = {
    ...validChunk,
    observedContext: { ...validChunk.observedContext, pageIndex: 1 },
  };
  const pageMismatchAdapter = new ExtensionAdapter({ async requestChunk() { return pageMismatch as any; }, async request() { throw new Error(); } });
  await assert.rejects(pageMismatchAdapter.loadChunk(store, 0, 30, null, 1000), /Observed page index/);

  // 7. Sort unverified rejected
  const sortUnverified = {
    ...validChunk,
    observedContext: { ...validChunk.observedContext, sortConfirmed: false },
  };
  const sortUnverifiedAdapter = new ExtensionAdapter({ async requestChunk() { return sortUnverified as any; }, async request() { throw new Error(); } });
  await assert.rejects(sortUnverifiedAdapter.loadChunk(store, 0, 30, null, 1000), /Observed sort is not confirmed Latest/);

  // 8. Missing listing rejected
  const missingListing = {
    ...validChunk,
    observedContext: { ...validChunk.observedContext, listingFound: false },
  };
  const missingListingAdapter = new ExtensionAdapter({ async requestChunk() { return missingListing as any; }, async request() { throw new Error(); } });
  await assert.rejects(missingListingAdapter.loadChunk(store, 0, 30, null, 1000), /Listing root was not found/);
});
test('numeric shop redirect requires independent listing identity while named store route stays exact',()=>{
 const numeric={...store,url:'https://shopee.co.th/shop/1'},adapter=new ExtensionAdapter({} as ExtensionTransport,true),value=strictChunkResult(0,['2']);
 value.requestedShop.url=numeric.url;value.observedContext.url='https://shopee.co.th/verified_username';value.observedContext.shop.pathname='/verified_username';
 assert.equal(adapter.validateStrictResult(numeric,0,value),value);
 assert.throws(()=>adapter.validateStrictResult(store,0,value),/different store route/);
 const missing=structuredClone(value);missing.observedContext.shop.shopId=null;assert.throws(()=>adapter.validateStrictResult(numeric,0,missing),/different store route/);
 const wrong=structuredClone(value);wrong.observedContext.shop.shopId='999';assert.throws(()=>adapter.validateStrictResult(numeric,0,wrong),/different store route/);
});
