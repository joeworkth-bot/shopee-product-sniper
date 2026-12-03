import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  extensionJobSchema,
  extensionResultSchema,
  legacyJobSchema,
  legacyResultSchema,
  extensionHandshakeSchema,
  extensionHandshakeAckSchema,
  requestSignature,
  strictJobSchema,
  strictResultSchema,
  validSignature,
} from '../src/extension-protocol.js';
import type { StrictResult } from '../src/extension-protocol.js';
import { CollectorTrace } from '../src/collector-diagnostics.js';

const lease = randomUUID();
const requestId = randomUUID();
const capturedAt = '2026-09-22T01:00:00.000Z';
const emptyResult = () => ({ version: 1 as const, lease, requestId, storeKey: 'pose', pageIndex: 0,
  capturedAt, renderComplete: true, snapshot: { url: 'https://shopee.co.th/poseehome.th', access: null,
    empty: true, endEvidence: true, sortConfirmed: true, cards: [] } });

function validStrictResult(): StrictResult {
  return {
    version: 2,
    lease,
    requestId,
    storeKey: 'pose',
    requestedShop: { key: 'pose', shopId: '100', url: 'https://shopee.co.th/poseehome.th' },
    requestedPage: 0,
    observedContext: {
      shop: { origin: 'https://shopee.co.th', pathname: '/poseehome.th', shopId: '100' },
      shopTab: 'all-products',
      sort: 'latest',
      sortConfirmed: true,
      listingFound: true,
      pageIndex: 0,
      url: 'https://shopee.co.th/poseehome.th',
    },
    cursor: {
      in: { pageIndex: 0, cardOffset: 0 },
      out: { pageIndex: 0, cardOffset: 2, lastItemId: '202' },
    },
    allowance: 30,
    cards: [
      {
        href: 'https://shopee.co.th/product/100/201',
        title: 'Product 1',
        text: 'ขายแล้ว 10 ชิ้น',
        images: [],
        structured: { shopId: '100', itemId: '201', ctime: null, historicalSold: null, periodSold: null, source: 'react', capturedAt },
      },
      {
        href: 'https://shopee.co.th/product/100/202',
        title: 'Product 2',
        text: 'ขายแล้ว 20 ชิ้น',
        images: [],
        structured: { shopId: '100', itemId: '202', ctime: null, historicalSold: null, periodSold: null, source: 'react', capturedAt },
      },
    ],
    observedAt: capturedAt,
    capturedAt,
    extent: { hasMoreOnPage: true, pageExhausted: false, catalogEnd: false, empty: false },
    access: null,
    error: 'none',
  };
}

test('jobs require a bounded Shopee sorted page with a matching request identity', () => {
  const valid = { version: 1 as const, lease, requestId, storeKey: 'pose', pageIndex: 0,
    minNavigationGapMs: 15000, url: 'https://shopee.co.th/poseehome.th?page=0&sortBy=ctime&tab=0', timeoutMs: 20000 };
  assert.equal(legacyJobSchema.parse(valid).pageIndex, 0);
  assert.equal(extensionJobSchema.safeParse({ ...valid, url: 'https://example.com/?page=0&sortBy=ctime' }).success, false);
  assert.equal(extensionJobSchema.safeParse({ ...valid, pageIndex: 100 }).success, false);
  assert.equal(extensionJobSchema.safeParse({ ...valid, timeoutMs: 130000 }).success, false);
  assert.equal(extensionJobSchema.parse({ ...valid, timeoutMs: 120000 }).timeoutMs, 120000);
  assert.equal(extensionJobSchema.safeParse({ ...valid, minNavigationGapMs: 60001 }).success, false);
});

test('strict job schema enforces version 2, allowance limits, and shop identity', () => {
  const validStrictJob = {
    version: 2 as const,
    lease,
    requestId,
    storeKey: 'pose',
    requestedShop: { key: 'pose', shopId: '100', url: 'https://shopee.co.th/poseehome.th' },
    requestedPage: 0,
    allowance: 30,
    cursor: { pageIndex: 0, cardOffset: 0 },
    minNavigationGapMs: 15000,
    url: 'https://shopee.co.th/poseehome.th?page=0&sortBy=ctime',
    timeoutMs: 30000,
  };
  assert.equal(strictJobSchema.parse(validStrictJob).allowance, 30);
  assert.equal(extensionJobSchema.parse(validStrictJob).version, 2);

  // Allowance > 30 rejected
  assert.equal(strictJobSchema.safeParse({ ...validStrictJob, allowance: 31 }).success, false);
  // Allowance < 0 rejected
  assert.equal(strictJobSchema.safeParse({ ...validStrictJob, allowance: -1 }).success, false);
  // Allowance = 0 valid
  assert.equal(strictJobSchema.parse({ ...validStrictJob, allowance: 0 }).allowance, 0);
});

test('results reject URL secrets, foreign products, access cards and mismatched React identity', () => {
  assert.equal(extensionResultSchema.safeParse(emptyResult()).success, true);
  assert.equal(extensionResultSchema.safeParse({ ...emptyResult(), snapshot: { ...emptyResult().snapshot,
    url: 'https://shopee.co.th/poseehome.th?token=secret' } }).success, false);
  const card = { href: 'https://shopee.co.th/product/1/2', title: 'Shoe', text: 'ExtraCOMM', images: [],
    structured: { shopId: '9', itemId: '2', ctime: null, historicalSold: null, periodSold: null, source: 'react' as const, capturedAt } };
  assert.equal(extensionResultSchema.safeParse({ ...emptyResult(), snapshot: { ...emptyResult().snapshot,
    empty: false, cards: [card] } }).success, false);
  assert.equal(extensionResultSchema.safeParse({ ...emptyResult(), snapshot: { ...emptyResult().snapshot,
    access: 'captcha-required', cards: [{ ...card, structured: null }] } }).success, false);
});

test('A1: strict result schema rejects wrong observed shop, page, sort, cursor, count, and extent', () => {
  const base = validStrictResult();
  assert.equal(strictResultSchema.safeParse(base).success, true);
  assert.equal(extensionResultSchema.safeParse(base).success, true);

  // 1. Wrong observed shopId
  const wrongShop = {
    ...base,
    observedContext: { ...base.observedContext, shop: { ...base.observedContext.shop, shopId: '999' } },
  };
  assert.equal(strictResultSchema.safeParse(wrongShop).success, false);

  // 2. Wrong observed page
  const wrongPage = {
    ...base,
    observedContext: { ...base.observedContext, pageIndex: 1 },
  };
  assert.equal(strictResultSchema.safeParse(wrongPage).success, false);

  // 3. Unconfirmed sort
  const unconfirmedSort = {
    ...base,
    observedContext: { ...base.observedContext, sortConfirmed: false },
  };
  assert.equal(strictResultSchema.safeParse(unconfirmedSort).success, false);

  // 4. Missing listing
  const missingListing = {
    ...base,
    observedContext: { ...base.observedContext, listingFound: false },
  };
  assert.equal(strictResultSchema.safeParse(missingListing).success, false);

  // 5. Stale cursor (cursor out < cursor in)
  const staleCursor = {
    ...base,
    cursor: {
      in: { pageIndex: 0, cardOffset: 10 },
      out: { pageIndex: 0, cardOffset: 5 },
    },
  };
  assert.equal(strictResultSchema.safeParse(staleCursor).success, false);

  // 6. Excessive card count (cards > allowance)
  const excessiveCount = {
    ...base,
    allowance: 1, // base has 2 cards
  };
  assert.equal(strictResultSchema.safeParse(excessiveCount).success, false);

  // 7. Unproven completion: pageExhausted claimed while hasMoreOnPage is true
  const unprovenExhausted = {
    ...base,
    extent: { hasMoreOnPage: true, pageExhausted: true, catalogEnd: false, empty: false },
  };
  assert.equal(strictResultSchema.safeParse(unprovenExhausted).success, false);

  // 8. Unproven completion: catalogEnd claimed while hasMoreOnPage is true
  const unprovenCatalogEnd = {
    ...base,
    extent: { hasMoreOnPage: true, pageExhausted: false, catalogEnd: true, empty: false },
  };
  assert.equal(strictResultSchema.safeParse(unprovenCatalogEnd).success, false);

  const forgedEmpty = {
    ...base,
    cards: [],
    observedContext: { ...base.observedContext, shopTab: 'home', sort: 'unknown', sortConfirmed: false, listingFound: false },
    cursor: { in: null, out: null },
    extent: { hasMoreOnPage: false, pageExhausted: true, catalogEnd: true, empty: true },
  };
  assert.equal(strictResultSchema.safeParse(forgedEmpty).success, false,
    'empty results must not bypass listing, All Products, or Latest proof');

  // 9. Access barrier cannot contain product cards
  const accessWithCards = {
    ...base,
    access: 'captcha-required' as const,
  };
  assert.equal(strictResultSchema.safeParse(accessWithCards).success, false);

  // 10. Card shopId mismatch
  const cardShopMismatch = {
    ...base,
    cards: [{ ...base.cards[0]!, href: 'https://shopee.co.th/product/999/201' }],
  };
  assert.equal(strictResultSchema.safeParse(cardShopMismatch).success, false);

  // A missing configured ID cannot be used as an observation, and mixed card shops are invalid.
  const unknownRequest = { ...base, requestedShop: { ...base.requestedShop, shopId: null } };
  const missingObservedShop = {
    ...unknownRequest,
    observedContext: { ...base.observedContext, shop: { ...base.observedContext.shop, shopId: null } },
  };
  assert.equal(strictResultSchema.safeParse(missingObservedShop).success, false);
  const mixedCardShops = {
    ...missingObservedShop,
    observedContext: { ...missingObservedShop.observedContext,
      shop: { ...missingObservedShop.observedContext.shop, shopId: null } },
    cards: [base.cards[0]!, { ...base.cards[1]!, href: 'https://shopee.co.th/product/999/202' }],
  };
  assert.equal(strictResultSchema.safeParse(mixedCardShops).success, false);
});

test('HMAC binds method, path, time, nonce and body', () => {
  const secret = 'ab'.repeat(32);
  const at = '178?';
  const nonce = randomUUID();
  const body = JSON.stringify(emptyResult());
  const signature = requestSignature(secret, 'POST', '/v1/result', at, nonce, body);
  assert.equal(validSignature(secret, signature, 'POST', '/v1/result', at, nonce, body), true);
  for (const [method, path, time, id, payload] of [
    ['GET', '/v1/result', at, nonce, body], ['POST', '/v1/job', at, nonce, body],
    ['POST', '/v1/result', '179?', nonce, body], ['POST', '/v1/result', at, randomUUID(), body],
    ['POST', '/v1/result', at, nonce, body + ' '],
  ]) assert.equal(validSignature(secret, signature, method!, path!, time!, id!, payload!), false);
});

test('diagnostic results bind the trace to the exact job and terminal status, while legacy results remain valid', async () => {
  const trace = new CollectorTrace({ requestId, storeKey: 'pose', pageIndex: 0 }, async () => {});
  await trace.finish('returned');
  const diagnostics = trace.value();
  assert.equal(extensionResultSchema.safeParse({ ...emptyResult(), diagnostics }).success, true);
  for (const patch of [{ requestId: randomUUID() }, { storeKey: 'other' }, { pageIndex: 1 }, { status: 'running' }]) {
    assert.equal(extensionResultSchema.safeParse({ ...emptyResult(), diagnostics: { ...diagnostics, ...patch } }).success, false);
  }
  assert.equal(extensionResultSchema.safeParse(emptyResult()).success, true);
});

test('extension handshake and ack schemas enforce candidate identity and bundle hash', () => {
  const validHandshake = {
    version: 1,
    extensionId: 'a'.repeat(32),
    buildHash: 'f'.repeat(64),
    candidateId: 'shopee-v2-poc-candidate',
    timestamp: '2026-09-24T00:00:00.000Z',
  };
  assert.equal(extensionHandshakeSchema.safeParse(validHandshake).success, true);

  // Invalid extensionId
  assert.equal(extensionHandshakeSchema.safeParse({ ...validHandshake, extensionId: 'INVALID' }).success, false);
  // Invalid buildHash (wrong length / non-hex)
  assert.equal(extensionHandshakeSchema.safeParse({ ...validHandshake, buildHash: 'short' }).success, false);
  // Missing candidateId
  assert.equal(extensionHandshakeSchema.safeParse({ ...validHandshake, candidateId: '' }).success, false);

  const validAck = {
    version: 1,
    status: 'accepted',
    lease: randomUUID(),
    acceptedAt: '2026-09-24T00:00:01.000Z',
    expectedBuildHash: 'f'.repeat(64),
  };
  assert.equal(extensionHandshakeAckSchema.safeParse(validAck).success, true);
  assert.equal(extensionHandshakeAckSchema.safeParse({ ...validAck, status: 'rejected' }).success, false);
});
