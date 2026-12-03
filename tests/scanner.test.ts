import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { configSchema } from '../src/contracts.js';
import type { CollectorEvent } from '../src/contracts.js';
import { CaptureError, InterStorePacer, NavigationPacer, collectStore, pageUrl } from '../src/scanner.js';
import type { CapturedPage, PageAdapter } from '../src/scanner.js';
import type { ListingCursor, StrictResult } from '../src/extension-protocol.js';

const config = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'test', name: 'Test', url: 'https://shopee.co.th/test', shopId: '1', limit: 2 }] });
const store = config.stores[0]!;
function page(ids: number[], extra = true): CapturedPage {
  return {
    url: store.url, access: null, empty: false, endEvidence: false, sortConfirmed: true,
    facts: new Map(), capturedAt: '2026-09-21T01:00:00.000Z', resolvedShop: '1', screenshot: null, renderComplete: true,
    cards: ids.map(id => ({ href: `https://shopee.co.th/product/1/${id}`, title: 'shoe', text: extra ? 'ExtraCOMM' : 'regular', images: [], structured: null })),
  };
}
function adapter(pages: (CapturedPage | Error)[]): PageAdapter & { calls: number; waits: number[]; loadTimes: number[]; advance(ms: number): void } {
  let now = Date.parse('2026-09-21T01:00:00Z');
  return {
    calls: 0, waits: [], loadTimes: [], now: () => now, advance(ms) { now += ms; },
    async load() { this.loadTimes.push(now); const item = pages[this.calls++]; if (item instanceof Error) throw item; if (!item) throw new Error('Unexpected load'); return item; },
    async delay(ms) { this.waits.push(ms); now += ms; }, async failureEvidence() { return null; },
  };
}
async function scan(a: PageAdapter, options = config, targetStore = options.stores[0] ?? store) {
  const events: CollectorEvent[] = [];
  const paused = await collectStore(targetStore, options, a, async event => { events.push(event); });
  return { paused, events, end: events.at(-1) as Extract<CollectorEvent, { type: 'store-end' }> };
}
test('limit counts eligible unique products across pages, not all cards', async () => {
  const a = adapter([page([1, 2], false), page([3]), page([3, 4, 5])]);
  const result = await scan(a);
  assert.equal(result.end.count, 2); assert.equal(result.end.pages, 3); assert.equal(result.end.reason, 'limit-reached');
});
test('repeated page preserves acknowledged partial observations without false completion', async () => {
  const result = await scan(adapter([page([1]), page([1])]));
  assert.equal(result.end.count, 1); assert.equal(result.end.status, 'partial'); assert.equal(result.end.reason, 'repeated-page');
});
test('login pauses and preserves page results, no retry of auth failures', async () => {
  const a = adapter([page([1]), { ...page([]), access: 'login-required' }]);
  const result = await scan(a);
  assert.equal(result.paused, true); assert.equal(result.end.count, 1); assert.deepEqual(a.waits, []);
});
test('access pauses retain the diagnostic route without URL secrets or challenge retries', async () => {
  for (const access of ['setup-required', 'login-required', 'captcha-required', 'access-denied'] as const) {
    const a = adapter([{ ...page([]), access, url: 'https://user:private@shopee.co.th/verify/captcha?token=secret#private-fragment' }]);
    const result = await scan(a);
    assert.equal(result.paused, true);
    assert.equal(result.end.status, 'paused');
    assert.equal(result.end.reason, access);
    assert.match(result.end.detail, /https:\/\/shopee\.co\.th\/verify\/captcha/);
    assert.doesNotMatch(result.end.detail, /user|private|token|secret|\?|#/);
    assert.equal(a.calls, 1);
    assert.deepEqual(a.waits, []);
  }
});
test('zero eligible products is complete only with positive end evidence', async () => {
  const result = await scan(adapter([{ ...page([1], false), endEvidence: true }]));
  assert.equal(result.end.status, 'complete'); assert.equal(result.end.count, 0);
  const empty = await scan(adapter([page([])]));
  assert.equal(empty.end.status, 'failed');
});
test('page budget does not discard partial results', async () => {
  const result = await scan(adapter([page([1])]), { ...config, maxPages: 1 });
  assert.equal(result.end.reason, 'page-budget'); assert.equal(result.end.count, 1);
});
test('unknown sort order cannot claim newest-first completion', async () => {
  const result = await scan(adapter([{ ...page([1, 2]), sortConfirmed: false }]));
  assert.equal(result.end.reason, 'sort-unverified'); assert.equal(result.end.status, 'partial');
});
test('at most two transient retries share the store time budget', async () => {
  const failure = new CaptureError('navigation-failed', 'timeout', true);
  const a = adapter([failure, failure, failure]);
  const result = await scan(a);
  assert.equal(a.calls, 3); assert.deepEqual(a.waits, [30000, 120000]); assert.equal(result.end.reason, 'navigation-failed');
  const short = adapter([failure]);
  const bounded = await scan(short, { ...config, storeBudgetMs: 1000 });
  assert.equal(bounded.end.reason, 'time-budget'); assert.deepEqual(short.waits, []);
});
test('cross-store contamination fails instead of selecting a different seller', async () => {
  const wrong = page([1]); wrong.cards[0]!.href = 'https://shopee.co.th/product/9/1';
  const result = await scan(adapter([wrong]));
  assert.equal(result.end.reason, 'identity-mismatch'); assert.equal(result.end.count, 0);
});
test('host acknowledgement is awaited before requesting another page', async () => {
  const a = adapter([page([1]), page([2])]);
  let released = false;
  await assert.rejects(collectStore(store, config, a, async event => {
    if (event.type === 'page') { assert.equal(a.calls, 1); released = true; throw new Error('Disk full'); }
  }), /Disk full/);
  assert.equal(released, true); assert.equal(a.calls, 1);
});

test('mixed cards across pages keep unique eligible order and capture timestamps', async () => {
  const first = page([1, 2]);
  first.cards[1]!.text = 'regular';
  const second = page([1, 3]);
  second.capturedAt = '2026-09-21T01:01:00.000Z';
  const result = await scan(adapter([first, second]));
  const pages = result.events.filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page');
  assert.deepEqual(pages.map(event => event.observations.map(item => item.itemId)), [['1'], ['3']]);
  assert.deepEqual(pages.map(event => event.observations[0]!.observedAt), [first.capturedAt, second.capturedAt]);
  assert.equal(result.end.count, 2);
  assert.equal(result.end.reason, 'limit-reached');
  assert.equal(result.end.status, 'complete');
});

test('reordered repeated page and failed next page preserve committed observations', async () => {
  const target = { ...store, limit: 3 };
  const repeated = adapter([page([1, 2]), page([2, 1])]);
  const repeatedEvents: CollectorEvent[] = [];
  await collectStore(target, config, repeated, async event => { repeatedEvents.push(event); });
  const repeatedEnd = repeatedEvents.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>;
  assert.equal(repeated.calls, 2);
  assert.equal(repeatedEvents.filter(event => event.type === 'page').length, 1);
  assert.deepEqual([repeatedEnd.count, repeatedEnd.pages, repeatedEnd.reason, repeatedEnd.status], [2, 1, 'repeated-page', 'partial']);

  const failed = adapter([page([1]), new CaptureError('navigation-failed', 'second page failed')]);
  const result = await scan(failed);
  assert.equal(result.events.filter(event => event.type === 'page').length, 1);
  assert.deepEqual([result.end.count, result.end.pages, result.end.reason, result.end.status], [1, 1, 'navigation-failed', 'partial']);
});

test('twenty-page and five-minute budgets stop without dropping committed pages', async () => {
  const target = { ...store, limit: 50 };
  const twenty = adapter(Array.from({ length: 20 }, (_, index) => page([index + 1])));
  const events: CollectorEvent[] = [];
  await collectStore(target, config, twenty, async event => { events.push(event); });
  const end = events.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>;
  assert.deepEqual([twenty.calls, end.pages, end.count, end.reason, end.status], [20, 20, 20, 'page-budget', 'partial']);

  const timed = adapter([page([1])]);
  const timedEvents: CollectorEvent[] = [];
  await collectStore(target, config, timed, async event => {
    timedEvents.push(event);
    if (event.type === 'page') timed.advance(config.storeBudgetMs);
  });
  const timedEnd = timedEvents.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>;
  assert.deepEqual([timed.calls, timedEnd.pages, timedEnd.count, timedEnd.reason, timedEnd.status], [1, 1, 1, 'time-budget', 'partial']);
});

test('auth, setup and CAPTCHA never retry even if adapter marks error retryable', async () => {
  for (const reason of ['login-required', 'setup-required', 'captcha-required', 'access-denied'] as const) {
    const a = adapter([new CaptureError(reason, reason, true)]);
    const result = await scan(a);
    assert.deepEqual([a.calls, a.waits, result.paused, result.end.reason, result.end.status], [1, [], true, reason, 'paused']);
  }
});

test('page ACK must resolve before the next load; rejected ACK leaves prior pages intact', async () => {
  const a = adapter([page([1]), page([2])]);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events: CollectorEvent[] = [];
  const pending = collectStore(store, config, a, async event => {
    events.push(event);
    if (event.type === 'page' && event.pageIndex === 0) await gate;
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(a.calls, 1);
  release();
  await pending;
  assert.deepEqual(events.filter(event => event.type === 'page').map(event => event.pageIndex), [0, 1]);
  assert.equal(a.calls, 2);
});

test('one pacer spaces navigation across pages and stores after capture completes', async () => {
  const a = adapter([page([1]), page([2]), page([3])]);
  const pacer = new NavigationPacer(15_000);
  const events: CollectorEvent[] = [];
  await collectStore(store, config, a, async event => { events.push(event); }, pacer);
  await collectStore({ ...store, key: 'other', limit: 1 }, config, a, async event => { events.push(event); }, pacer);
  assert.deepEqual(a.loadTimes.map(at => at - a.loadTimes[0]!), [0, 15_000, 30_000]);
  assert.deepEqual(a.waits, [15_000, 15_000]);
  assert.equal(events.filter(event => event.type === 'page').length, 3);
});

test('inter-store pacer waits a fixed five minutes only after a completed store', async () => {
  const a = adapter([]);
  const pacer = new InterStorePacer(300_000);
  await pacer.waitBeforeNext(a);
  assert.deepEqual(a.waits, []);
  pacer.completedStore();
  await pacer.waitBeforeNext(a);
  assert.deepEqual(a.waits, [300_000]);
  pacer.completedStore();
  await pacer.waitBeforeNext(a);
  assert.deepEqual(a.waits, [300_000, 300_000]);
});

test('pacing consumes budget before load and an access pause never starts another navigation', async () => {
  const a = adapter([page([1]), page([2])]);
  const pacer = new NavigationPacer(15_000);
  const firstEvents: CollectorEvent[] = [];
  await collectStore(store, { ...config, maxPages: 1 }, a, async event => { firstEvents.push(event); }, pacer);
  assert.equal(firstEvents.at(-1)?.type, 'store-end');
  // The next store has a shorter budget than the remaining gap.
  const events: CollectorEvent[] = [];
  await collectStore({ ...store, key: 'other' }, { ...config, storeBudgetMs: 10_000 }, a, async event => { events.push(event); }, pacer);
  assert.equal(a.calls, 1);
  assert.equal((events.at(-1) as Extract<CollectorEvent, { type: 'store-end' }>).reason, 'time-budget');

  const blocked = adapter([{ ...page([]), access: 'captcha-required' }, page([3])]);
  const blockedEvents: CollectorEvent[] = [];
  const paused = await collectStore(store, config, blocked, async event => { blockedEvents.push(event); }, new NavigationPacer(15_000));
  assert.equal(paused, true);
  assert.equal(blocked.calls, 1);
  assert.deepEqual(blocked.waits, []);
});

function mockStrictChunk(options: {
  pageIndex: number;
  itemIds: string[];
  allowance: number;
  cursorIn?: ListingCursor | null;
  cursorOut?: ListingCursor | null;
  hasMoreOnPage?: boolean;
  pageExhausted?: boolean;
  catalogEnd?: boolean;
  empty?: boolean;
  capturedAt?: string;
  shopId?: string;
  extra?: boolean;
}): StrictResult {
  const shopId = options.shopId ?? '1';
  const capturedAt = options.capturedAt ?? '2026-09-24T00:00:00.000Z';
  const extra = options.extra ?? true;
  return {
    version: 2,
    lease: randomUUID(),
    requestId: randomUUID(),
    storeKey: 'test',
    requestedPage: options.pageIndex,
    observedAt: capturedAt,
    capturedAt,
    allowance: options.allowance,
    requestedShop: { key: 'test', url: 'https://shopee.co.th/test', shopId },
    observedContext: {
      url: 'https://shopee.co.th/test',
      pageIndex: options.pageIndex,
      listingFound: true,
      sort: 'latest' as const,
      sortConfirmed: true,
      shopTab: 'all-products',
      shop: { origin: 'https://shopee.co.th', pathname: '/test', shopId },
    },
    cards: options.itemIds.map(id => ({
      href: `https://shopee.co.th/product/${shopId}/${id}`,
      title: `Item ${id}`,
      text: extra ? 'ExtraCOMM\nขายแล้ว 10 ชิ้น' : 'regular\nขายแล้ว 10 ชิ้น',
      images: [{ src: 'https://cf.shopee.co.th/file/img', alt: 'item', title: 'item' }],
      structured: { shopId, itemId: id, ctime: 1700000000, historicalSold: null, periodSold: null, source: 'react', capturedAt },
    })),
    extent: {
      hasMoreOnPage: options.hasMoreOnPage ?? false,
      pageExhausted: options.pageExhausted ?? true,
      catalogEnd: options.catalogEnd ?? false,
      empty: options.empty ?? (options.catalogEnd === true && options.itemIds.length === 0),
    },
    cursor: {
      in: options.cursorIn ?? null,
      out: options.cursorOut ?? null,
    },
    access: null,
    error: 'none',
  };
}

function chunkAdapter(chunks: (StrictResult | Error)[]): PageAdapter & {
  calls: { pageIndex: number; allowance: number; cursor: ListingCursor | null }[];
  advance(ms: number): void;
} {
  let now = Date.parse('2026-09-24T00:00:00Z');
  return {
    calls: [],
    now: () => now,
    advance(ms) { now += ms; },
    async delay(ms) { now += ms; },
    async failureEvidence() { return null; },
    async load() { throw new Error('load should not be called in chunk mode'); },
    async loadChunk(_store, pageIndex, allowance, cursor) {
      const callIndex = this.calls.length;
      this.calls.push({ pageIndex, allowance, cursor });
      const item = chunks[callIndex];
      if (!item) throw new Error(`Unexpected loadChunk call ${callIndex + 1}`);
      if (item instanceof Error) throw item;
      return item;
    },
  };
}

test('strict zero-card failures preserve their specific reason without navigation retries', async () => {
  const chunk = mockStrictChunk({ pageIndex: 0, itemIds: [], allowance: 2 });
  chunk.error = 'sort-unverified';
  const a = chunkAdapter([chunk]);
  const result = await scan(a);
  assert.equal(result.end.reason, 'sort-unverified');
  assert.match(result.end.detail, /sort-unverified/);
  assert.equal(a.calls.length, 1);
  assert.equal(result.end.count, 0);
});

test('A1: Worker quota ownership: allowance = min(30, remaining) across N=1, 29, 30, 31, 50 and zero remaining stops immediately', async () => {
  // 1. N = 1: requests allowance = 1, stops immediately
  const a1 = chunkAdapter([mockStrictChunk({ pageIndex: 0, itemIds: ['101'], allowance: 1 })]);
  const s1 = { ...store, limit: 1 };
  const res1 = await scan(a1, { ...config, stores: [s1] });
  assert.equal(a1.calls.length, 1);
  assert.equal(a1.calls[0]!.allowance, 1);
  assert.equal(res1.end.count, 1);
  assert.equal(res1.end.status, 'complete');
  assert.equal(res1.end.reason, 'limit-reached');

  // 2. N = 29: requests allowance = 29
  const items29 = Array.from({ length: 29 }, (_, i) => String(200 + i));
  const a29 = chunkAdapter([mockStrictChunk({ pageIndex: 0, itemIds: items29, allowance: 29 })]);
  const s29 = { ...store, limit: 29 };
  const res29 = await scan(a29, { ...config, stores: [s29] });
  assert.equal(a29.calls.length, 1);
  assert.equal(a29.calls[0]!.allowance, 29);
  assert.equal(res29.end.count, 29);

  // 3. N = 30: requests allowance = 30
  const items30 = Array.from({ length: 30 }, (_, i) => String(300 + i));
  const a30 = chunkAdapter([mockStrictChunk({ pageIndex: 0, itemIds: items30, allowance: 30 })]);
  const s30 = { ...store, limit: 30 };
  const res30 = await scan(a30, { ...config, stores: [s30] });
  assert.equal(a30.calls.length, 1);
  assert.equal(a30.calls[0]!.allowance, 30);
  assert.equal(res30.end.count, 30);

  // 4. N = 31: chunk 1 allowance 30, chunk 2 allowance 1, stops immediately
  const cursor1 = { pageIndex: 0, cardOffset: 30, lastItemId: '329' };
  const a31 = chunkAdapter([
    mockStrictChunk({
      pageIndex: 0,
      itemIds: items30,
      allowance: 30,
      hasMoreOnPage: true,
      pageExhausted: false,
      cursorOut: cursor1,
    }),
    mockStrictChunk({
      pageIndex: 0,
      itemIds: ['330'],
      allowance: 1,
      cursorIn: cursor1,
      hasMoreOnPage: false,
      pageExhausted: true,
    }),
  ]);
  const s31 = { ...store, limit: 31 };
  const res31 = await scan(a31, { ...config, stores: [s31] });
  assert.equal(a31.calls.length, 2);
  assert.equal(a31.calls[0]!.allowance, 30);
  assert.equal(a31.calls[1]!.allowance, 1);
  assert.deepEqual(a31.calls[1]!.cursor, cursor1);
  assert.equal(res31.end.count, 31);
  assert.equal(res31.end.status, 'complete');
  assert.equal(res31.end.reason, 'limit-reached');

  // 5. N = 50 on 60-card page: chunk 1 allowance 30, chunk 2 allowance 20
  const items20 = Array.from({ length: 20 }, (_, i) => String(400 + i));
  const a50 = chunkAdapter([
    mockStrictChunk({
      pageIndex: 0,
      itemIds: items30,
      allowance: 30,
      hasMoreOnPage: true,
      pageExhausted: false,
      cursorOut: cursor1,
    }),
    mockStrictChunk({
      pageIndex: 0,
      itemIds: items20,
      allowance: 20,
      cursorIn: cursor1,
      hasMoreOnPage: true,
      pageExhausted: false,
    }),
  ]);
  const s50 = { ...store, limit: 50 };
  const res50 = await scan(a50, { ...config, stores: [s50] });
  assert.equal(a50.calls.length, 2);
  assert.equal(a50.calls[0]!.allowance, 30);
  assert.equal(a50.calls[1]!.allowance, 20);
  assert.equal(res50.end.count, 50);
  assert.equal(res50.end.reason, 'limit-reached');
});

test('A1: Mid-chunk quota limit stop immediately without reading beyond N', async () => {
  const items15 = Array.from({ length: 15 }, (_, i) => String(500 + i));
  const a = chunkAdapter([
    mockStrictChunk({ pageIndex: 0, itemIds: items15, allowance: 15, hasMoreOnPage: true, pageExhausted: false }),
  ]);
  const res = await scan(a, { ...config, stores: [{ ...store, limit: 15 }] });
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0]!.allowance, 15);
  assert.equal(res.end.count, 15);
  assert.equal(res.end.reason, 'limit-reached');
});

test('A2: 60-card page reads incrementally via cursor, emitting single page event and preserving distinct capturedAt timestamps', async () => {
  const t1 = '2026-09-24T00:00:00.000Z';
  const t2 = '2026-09-24T00:00:45.000Z';
  const itemsChunk1 = Array.from({ length: 30 }, (_, i) => String(600 + i));
  const itemsChunk2 = Array.from({ length: 30 }, (_, i) => String(630 + i));
  const cursor1 = { pageIndex: 0, cardOffset: 30, lastItemId: '629' };
  const a = chunkAdapter([
    mockStrictChunk({
      pageIndex: 0,
      itemIds: itemsChunk1,
      allowance: 30,
      capturedAt: t1,
      hasMoreOnPage: true,
      pageExhausted: false,
      cursorOut: cursor1,
    }),
    mockStrictChunk({
      pageIndex: 0,
      itemIds: itemsChunk2,
      allowance: 30,
      capturedAt: t2,
      cursorIn: cursor1,
      hasMoreOnPage: false,
      pageExhausted: true,
    }),
  ]);
  const res = await scan(a, { ...config, stores: [{ ...store, limit: 60 }] });
  assert.equal(a.calls.length, 2);
  assert.equal(res.end.count, 60);

  // Exactly one page event emitted for page 0
  const pageEvents = res.events.filter((e): e is Extract<CollectorEvent, { type: 'page' }> => e.type === 'page');
  assert.equal(pageEvents.length, 1);
  assert.equal(pageEvents[0]!.pageIndex, 0);
  assert.equal(pageEvents[0]!.cardCount, 60);
  assert.equal(pageEvents[0]!.observations.length, 60);

  // First 30 observations preserve t1; next 30 preserve t2
  for (let i = 0; i < 30; i++) {
    assert.equal(pageEvents[0]!.observations[i]!.observedAt, t1);
  }
  for (let i = 30; i < 60; i++) {
    assert.equal(pageEvents[0]!.observations[i]!.observedAt, t2);
  }
});

test('A2: Deduplication across chunks on same page and subsequent pages', async () => {
  const chunk1Items = ['1', '2', '3'];
  const chunk2Items = ['3', '4', '5']; // '3' is duplicate
  const cursor1 = { pageIndex: 0, cardOffset: 3, lastItemId: '3' };
  const a = chunkAdapter([
    mockStrictChunk({ pageIndex: 0, itemIds: chunk1Items, allowance: 10, hasMoreOnPage: true, pageExhausted: false, cursorOut: cursor1 }),
    mockStrictChunk({ pageIndex: 0, itemIds: chunk2Items, allowance: 7, cursorIn: cursor1, hasMoreOnPage: false, pageExhausted: true, catalogEnd: true }),
  ]);
  const res = await scan(a, { ...config, stores: [{ ...store, limit: 10 }] });
  assert.equal(res.end.count, 5); // 1, 2, 3, 4, 5
  const pageEvents = res.events.filter((e): e is Extract<CollectorEvent, { type: 'page' }> => e.type === 'page');
  assert.equal(pageEvents.length, 1);
  assert.deepEqual(pageEvents[0]!.observations.map(o => o.itemId), ['1', '2', '3', '4', '5']);
});

test('A3: Distinct completion concepts: targetMet, catalogExhausted, and runComplete', async () => {
  // Case 1: Target boundary reached -> runComplete=true, targetMet=true, catalogExhausted='unknown'
  const aTarget = chunkAdapter([mockStrictChunk({ pageIndex: 0, itemIds: ['1', '2'], allowance: 2 })]);
  const resTarget = await scan(aTarget, { ...config, stores: [{ ...store, limit: 2 }] });
  assert.equal(resTarget.end.status, 'complete');
  assert.equal(resTarget.end.reason, 'limit-reached');
  assert.equal(resTarget.end.runComplete, true);
  assert.equal(resTarget.end.targetMet, true);
  assert.equal(resTarget.end.catalogExhausted, 'unknown');
  const targetPage = resTarget.events.find((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page');
  assert.ok(targetPage);
  assert.equal(targetPage.captureExtent, 'target-boundary');
  assert.ok(Date.parse(targetPage.finishedAt!) >= Date.parse(targetPage.startedAt!));
  assert.deepEqual(targetPage.chunkReads?.map(read => [read.allowance, read.cardCount, read.acceptedCount]), [[2, 2, 2]]);
  assert.equal(aTarget.calls.length, 1, 'reaching N must not request another detailed read');

  // Case 2: Catalog exhausted early (e.g. 1/5, end-of-results) -> runComplete=true, targetMet=false, catalogExhausted=true
  const aExhausted = chunkAdapter([mockStrictChunk({ pageIndex: 0, itemIds: ['1'], allowance: 5, catalogEnd: true, hasMoreOnPage: false })]);
  const resExhausted = await scan(aExhausted, { ...config, stores: [{ ...store, limit: 5 }] });
  assert.equal(resExhausted.end.status, 'complete');
  assert.equal(resExhausted.end.reason, 'end-of-results');
  assert.equal(resExhausted.end.runComplete, true);
  assert.equal(resExhausted.end.targetMet, false);
  assert.equal(resExhausted.end.catalogExhausted, true);

  // Case 3: Access barrier -> runComplete=false, targetMet=false, catalogExhausted='unknown'
  const accessChunk = { ...mockStrictChunk({ pageIndex: 0, itemIds: [], allowance: 5 }), access: 'captcha-required' as const };
  const aAccess = chunkAdapter([accessChunk]);
  const resAccess = await scan(aAccess, { ...config, stores: [{ ...store, limit: 5 }] });
  assert.equal(resAccess.end.status, 'paused');
  assert.equal(resAccess.end.reason, 'captcha-required');
  assert.equal(resAccess.end.runComplete, false);
  assert.equal(resAccess.end.targetMet, false);
  assert.equal(resAccess.end.catalogExhausted, 'unknown');

  // Case 4: Sort unverified after partial collection -> runComplete=false, targetMet=false, catalogExhausted='unknown'
  const cursor1 = { pageIndex: 0, cardOffset: 1, lastItemId: '1' };
  const chunk1 = mockStrictChunk({ pageIndex: 0, itemIds: ['1'], allowance: 2, hasMoreOnPage: true, pageExhausted: false, cursorOut: cursor1 });
  const chunk2Unverified = mockStrictChunk({ pageIndex: 0, itemIds: ['2'], allowance: 1, cursorIn: cursor1 });
  chunk2Unverified.observedContext.sortConfirmed = false;
  const aUnverified = chunkAdapter([chunk1, chunk2Unverified]);
  const resUnverified = await scan(aUnverified, { ...config, stores: [{ ...store, limit: 2 }] });
  assert.equal(resUnverified.end.count, 1);
  assert.equal(resUnverified.end.status, 'partial');
  assert.equal(resUnverified.end.reason, 'sort-unverified');
  assert.equal(resUnverified.end.runComplete, false);
  assert.equal(resUnverified.end.targetMet, false);
  assert.equal(resUnverified.end.catalogExhausted, 'unknown');
});

test('A3: empty strict result cannot prove exhaustion without listing, All Products and Latest context', async () => {
  const forgedEmpty = mockStrictChunk({ pageIndex: 0, itemIds: [], allowance: 5, empty: true, catalogEnd: true });
  forgedEmpty.observedContext.shopTab = 'home';
  forgedEmpty.observedContext.listingFound = false;
  forgedEmpty.observedContext.sortConfirmed = false;
  const result = await scan(chunkAdapter([forgedEmpty]), { ...config, stores: [{ ...store, limit: 5 }] });
  assert.equal(result.end.status, 'failed');
  assert.equal(result.end.reason, 'dom-changed');
  assert.equal(result.end.count, 0);
  assert.equal(result.end.runComplete, false);
});

test('A3: Incomplete rendering does not elevate to success even when count reaches N', async () => {
  // Legacy mode: renderComplete=false with count >= limit results in dom-changed and runComplete=false
  const incompletePage = page([1, 2]);
  incompletePage.renderComplete = false;
  const legacyScan = await scan(adapter([incompletePage]), { ...config, stores: [{ ...store, limit: 2 }] });
  assert.equal(legacyScan.end.status, 'partial');
  assert.equal(legacyScan.end.reason, 'dom-changed');
  assert.equal(legacyScan.end.runComplete, false);
  assert.equal(legacyScan.end.targetMet, false);
  assert.equal(legacyScan.end.catalogExhausted, 'unknown');

  // Chunk mode: chunk error (e.g. reordered-cards) results in dom-changed and runComplete=false
  const errChunk = mockStrictChunk({ pageIndex: 0, itemIds: ['10', '11'], allowance: 2 });
  errChunk.error = 'reordered-cards';
  const chunkScan = await scan(chunkAdapter([errChunk]), { ...config, stores: [{ ...store, limit: 2 }] });
  assert.equal(chunkScan.end.status, 'failed');
  assert.equal(chunkScan.end.reason, 'dom-changed');
  assert.equal(chunkScan.end.runComplete, false);
  assert.equal(chunkScan.end.targetMet, false);
  assert.equal(chunkScan.end.catalogExhausted, 'unknown');
});

test('A1: Trust boundary rejects over-allowance, discontinuous cursor, wrong page, and wrong tab', async () => {
  // 1. Over-allowance: 3 cards returned when allowance was 2
  const overAllowanceChunk = mockStrictChunk({ pageIndex: 0, itemIds: ['1', '2', '3'], allowance: 2 });
  const aOver = chunkAdapter([overAllowanceChunk]);
  const resOver = await scan(aOver, { ...config, stores: [{ ...store, limit: 2 }] });
  assert.equal(resOver.end.status, 'failed');
  assert.equal(resOver.end.reason, 'dom-changed');
  assert.match(resOver.end.detail, /exceeds allowance/);

  // 2. Discontinuous cursor: chunk 2 returns cursor.in mismatch
  const cursor1 = { pageIndex: 0, cardOffset: 1, lastItemId: '1' };
  const badCursorChunk = mockStrictChunk({ pageIndex: 0, itemIds: ['2'], allowance: 1, cursorIn: { pageIndex: 0, cardOffset: 99 } });
  const aCursor = chunkAdapter([
    mockStrictChunk({ pageIndex: 0, itemIds: ['1'], allowance: 2, hasMoreOnPage: true, pageExhausted: false, cursorOut: cursor1 }),
    badCursorChunk,
  ]);
  const resCursor = await scan(aCursor, { ...config, stores: [{ ...store, limit: 2 }] });
  assert.equal(resCursor.end.status, 'partial');
  assert.equal(resCursor.end.reason, 'dom-changed');
  assert.match(resCursor.end.detail, /cursor/i);

  // 3. Wrong page index returned
  const wrongPageChunk = mockStrictChunk({ pageIndex: 1, itemIds: ['1'], allowance: 1 });
  const aWrongPage = chunkAdapter([wrongPageChunk]);
  const resWrongPage = await scan(aWrongPage, { ...config, stores: [{ ...store, limit: 1 }] });
  assert.equal(resWrongPage.end.status, 'failed');
  assert.equal(resWrongPage.end.reason, 'dom-changed');
  assert.match(resWrongPage.end.detail, /Observed page/);

  // 4. Wrong shopTab (e.g. 'home' instead of 'all-products')
  const wrongTabChunk = mockStrictChunk({ pageIndex: 0, itemIds: ['1'], allowance: 1 });
  wrongTabChunk.observedContext.shopTab = 'home';
  const aWrongTab = chunkAdapter([wrongTabChunk]);
  const resWrongTab = await scan(aWrongTab, { ...config, stores: [{ ...store, limit: 1 }] });
  assert.equal(resWrongTab.end.status, 'failed');
  assert.equal(resWrongTab.end.reason, 'dom-changed');
  assert.match(resWrongTab.end.detail, /all-products/);
});

test('A1: Mixed ExtraCOMM / non-ExtraCOMM and rounded sales / missing ctime count toward quota without being dropped', async () => {
  const mixedChunk = mockStrictChunk({ pageIndex: 0, itemIds: ['1', '2', '3', '4'], allowance: 4, catalogEnd: true });
  // item 2 is non-ExtraCOMM
  mixedChunk.cards[1]!.text = 'regular\nขายแล้ว 50 ชิ้น';
  // item 3 has rounded sales
  mixedChunk.cards[2]!.text = 'ExtraCOMM\nขายแล้ว 1.2พัน ชิ้น';
  // item 4 has missing ctime
  mixedChunk.cards[3]!.structured!.ctime = null;

  const a = chunkAdapter([mixedChunk]);
  const res = await scan(a, { ...config, stores: [{ ...store, limit: 4 }] });
  assert.equal(res.end.count, 3); // items 1, 3, 4 are ExtraCOMM and count toward quota
  assert.equal(res.end.status, 'complete');
  assert.equal(res.end.targetMet, false); // limit was 4, collected 3

  const pageEvents = res.events.filter((e): e is Extract<CollectorEvent, { type: 'page' }> => e.type === 'page');
  assert.equal(pageEvents.length, 1);
  assert.deepEqual(pageEvents[0]!.observations.map(o => o.itemId), ['1', '3', '4']);
  assert.equal(pageEvents[0]!.observations[1]!.sales.precision, 'rounded');
  assert.equal(pageEvents[0]!.observations[2]!.evidence.rawCtime, null);
});


test('navigation URLs normalize every store link to query-only direct listing without stale query or hash', () => {
  for (const url of ['https://shopee.co.th/poseehome.th', 'https://shopee.co.th/poseehome.th/#product_list', 'https://shopee.co.th/poseehome.th?page=8&sortBy=sales&tab=1&tracking=old#product_list']) {
    const store = { key: 'pose', name: 'POSE', url, limit: 50, traits: [] };
    assert.equal(pageUrl(store, 0), 'https://shopee.co.th/poseehome.th?page=0&sortBy=ctime&tab=0');
    assert.equal(pageUrl(store, 1), 'https://shopee.co.th/poseehome.th?page=1&sortBy=ctime&tab=0');
  }
});
