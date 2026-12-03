import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { dateLocationSchema } from './dates.js';
import { collectorDiagnosticsSchema, idSchema, isoSchema, keySchema } from './contracts.js';
import { productIdentity } from './parsing.js';

export const EXTENSION_PORT = 17643;
export const EXTENSION_ORIGIN = `http://127.0.0.1:${EXTENSION_PORT}`;
export const PROTOCOL_VERSION = 1;
export const STRICT_PROTOCOL_VERSION = 2;
export const MAX_BODY_BYTES = 2_000_000;
export const MAX_CLOCK_SKEW_MS = 30_000;
const scalar = z.union([z.string().max(200), z.number().finite(), z.null()]);
const count = z.number().int().min(0).max(256);
const route = z.string().max(2000).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash;
  } catch { return false; }
}, 'Expected a sanitized HTTPS origin/path');
const shopeeRoute = route.refine(value => new URL(value).hostname === 'shopee.co.th');
const fact = z.object({ shopId: idSchema, itemId: idSchema, ctime: scalar,
  historicalSold: z.null(), periodSold: z.null(), source: z.literal('react'), capturedAt: isoSchema }).strict();
export const cardSchema = z.object({
  href: shopeeRoute.refine(value => productIdentity(value) !== null),
  title: z.string().max(500), text: z.string().max(6000),
  images: z.array(z.object({ src: z.union([route, z.literal('')]), alt: z.string().max(1000), title: z.string().max(1000) }).strict()).max(64),
  structured: fact.nullable(),
  reactProbe: z.object({
    version: z.literal(1), candidates: z.array(fact.extend({ location: dateLocationSchema })).max(8),
    missingShopId: count, mismatchedIdentity: count, unsupportedCtime: count, truncated: z.boolean(),
    diagnostics: z.object({
      nodes: z.number().int().min(0).max(64), fibers: count, objects: count,
      limits: z.array(z.enum(['nodes', 'fibers', 'ancestors', 'objects', 'wrappers', 'candidates', 'read-error'])).max(7),
      shapes: z.array(z.object({ location: dateLocationSchema,
        keys: z.array(z.string().max(40).regex(/^[a-zA-Z_]\w*$/).refine(key => /item|product|card|data|ctime|shop/i.test(key)
          && !/token|secret|password|cookie|account/i.test(key))).max(16),
      }).strict()).max(12),
    }).strict().optional(),
  }).strict().optional(),
}).strict();

export const listingCursorSchema = z.object({
  pageIndex: z.number().int().min(0).max(99),
  cardOffset: z.number().int().min(0).max(500),
  lastItemId: idSchema.optional(),
  pageFingerprint: z.string().max(128).optional(),
}).strict();
export type ListingCursor = z.infer<typeof listingCursorSchema>;

export const observedShopSchema = z.object({
  origin: z.string().max(200),
  pathname: z.string().max(500),
  shopId: idSchema.nullable(),
}).strict();
export type ObservedShop = z.infer<typeof observedShopSchema>;

export const observedContextSchema = z.object({
  shop: observedShopSchema,
  shopTab: z.enum(['home', 'all-products', 'unknown', 'not-shop']),
  sort: z.enum(['latest', 'other', 'unknown']),
  sortConfirmed: z.boolean(),
  listingFound: z.boolean(),
  pageIndex: z.number().int().min(0).max(99),
  url: shopeeRoute,
}).strict();
export type ObservedContext = z.infer<typeof observedContextSchema>;

export const captureExtentSchema = z.object({
  hasMoreOnPage: z.boolean(),
  pageExhausted: z.boolean(),
  catalogEnd: z.boolean(),
  empty: z.boolean(),
}).strict();
export type CaptureExtent = z.infer<typeof captureExtentSchema>;

export const legacyJobSchema = z.object({
  version: z.literal(1), lease: z.string().uuid(), requestId: z.string().uuid(),
  storeKey: keySchema, pageIndex: z.number().int().min(0).max(99),
  minNavigationGapMs: z.number().int().min(0).max(60000),
  url: z.string().url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'shopee.co.th' && !url.port && !url.username && !url.password
      && url.searchParams.get('sortBy') === 'ctime' && url.searchParams.get('page') !== null;
  }), timeoutMs: z.number().int().min(1).max(120000),
}).strict();
export type LegacyJob = z.infer<typeof legacyJobSchema>;

export const strictJobSchema = z.object({
  version: z.literal(STRICT_PROTOCOL_VERSION), lease: z.string().uuid(), requestId: z.string().uuid(),
  storeKey: keySchema,
  requestedShop: z.object({
    key: keySchema,
    shopId: idSchema.nullable().optional(),
    url: z.string().url(),
  }).strict(),
  requestedPage: z.number().int().min(0).max(99),
  allowance: z.number().int().min(0).max(30),
  cursor: listingCursorSchema.nullable().optional(),
  minNavigationGapMs: z.number().int().min(0).max(60000),
  url: z.string().url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'shopee.co.th' && !url.port && !url.username && !url.password
      && url.searchParams.get('sortBy') === 'ctime' && url.searchParams.get('page') !== null;
  }), timeoutMs: z.number().int().min(1).max(120000),
}).strict();
export type StrictJob = z.infer<typeof strictJobSchema>;

export const extensionJobSchema = z.discriminatedUnion('version', [legacyJobSchema, strictJobSchema]);
export type ExtensionJob = z.infer<typeof extensionJobSchema>;

export const extensionCloseCommandSchema = z.object({
  version: z.literal(PROTOCOL_VERSION), type: z.literal('close-tab'), lease: z.string().uuid(), requestId: z.string().uuid(),
}).strict();
export type ExtensionCloseCommand = z.infer<typeof extensionCloseCommandSchema>;

export const extensionCloseAckSchema = z.object({
  version: z.literal(PROTOCOL_VERSION), type: z.literal('close-ack'), lease: z.string().uuid(), requestId: z.string().uuid(),
  outcome: z.enum(['closed', 'already-closed', 'released']),
}).strict();
export type ExtensionCloseOutcome = z.infer<typeof extensionCloseAckSchema>['outcome'];
export type ExtensionCloseAck = z.infer<typeof extensionCloseAckSchema>;

export const extensionHandshakeSchema = z.object({
  version: z.literal(PROTOCOL_VERSION),
  extensionId: z.string().regex(/^[a-p]{32}$/),
  buildHash: z.string().regex(/^[a-f0-9]{64}$/i),
  candidateId: z.string().min(1).max(100),
  timestamp: isoSchema,
}).strict();
export type ExtensionHandshake = z.infer<typeof extensionHandshakeSchema>;

export const extensionHandshakeAckSchema = z.object({
  version: z.literal(PROTOCOL_VERSION),
  status: z.literal('accepted'),
  lease: z.string().uuid(),
  acceptedAt: isoSchema,
  expectedBuildHash: z.string().regex(/^[a-f0-9]{64}$/i),
}).strict();
export type ExtensionHandshakeAck = z.infer<typeof extensionHandshakeAckSchema>;

export const legacyResultSchema = z.object({
  version: z.literal(1), lease: z.string().uuid(), requestId: z.string().uuid(),
  storeKey: keySchema, pageIndex: z.number().int().min(0).max(99),
  capturedAt: isoSchema, renderComplete: z.boolean(),
  diagnostics: collectorDiagnosticsSchema.optional(),
  snapshot: z.object({
    url: shopeeRoute,
    access: z.enum(['setup-required', 'login-required', 'captcha-required', 'access-denied']).nullable(),
    empty: z.boolean(), endEvidence: z.boolean(), sortConfirmed: z.boolean(),
    shopTab: z.enum(['home', 'all-products', 'unknown', 'not-shop']).optional(),
    cards: z.array(cardSchema).max(500),
  }).strict(),
}).strict().superRefine((result, ctx) => {
  if (result.diagnostics && (result.diagnostics.requestId !== result.requestId || result.diagnostics.storeKey !== result.storeKey
    || result.diagnostics.pageIndex !== result.pageIndex || result.diagnostics.status !== 'returned')) {
    ctx.addIssue({ code: 'custom', message: 'Diagnostic job/status mismatch' });
  }
  if (result.snapshot.access && result.snapshot.cards.length) ctx.addIssue({ code: 'custom', message: 'Access page cannot contain product cards' });
  for (const card of result.snapshot.cards) {
    const identity = productIdentity(card.href);
    const facts = [...(card.structured ? [card.structured] : []), ...(card.reactProbe?.candidates ?? [])];
    for (const item of facts) {
      const age = Date.parse(result.capturedAt) - Date.parse(item.capturedAt);
      if (!identity || item.shopId !== identity.shopId || item.itemId !== identity.itemId || age < 0 || age > 30000) {
        ctx.addIssue({ code: 'custom', message: 'React identity/timestamp mismatch' });
      }
    }
    if (card.reactProbe && new Set(card.reactProbe.candidates.map(item => item.location)).size !== card.reactProbe.candidates.length) {
      ctx.addIssue({ code: 'custom', message: 'Duplicate React candidate location' });
    }
    if (card.reactProbe?.diagnostics?.limits.length && !card.reactProbe.truncated) {
      ctx.addIssue({ code: 'custom', message: 'Traversal limit must mark React evidence incomplete' });
    }
  }
});
export type LegacyResult = z.infer<typeof legacyResultSchema>;

export const strictResultSchema = z.object({
  version: z.literal(STRICT_PROTOCOL_VERSION), lease: z.string().uuid(), requestId: z.string().uuid(),
  shopName:z.string().trim().min(1).max(200).optional(),
  storeKey: keySchema,
  requestedShop: z.object({
    key: keySchema,
    shopId: idSchema.nullable().optional(),
    url: z.string().url(),
  }).strict(),
  requestedPage: z.number().int().min(0).max(99),
  observedContext: observedContextSchema,
  cursor: z.object({
    in: listingCursorSchema.nullable(),
    out: listingCursorSchema.nullable(),
  }).strict(),
  allowance: z.number().int().min(0).max(30),
  cards: z.array(cardSchema).max(30),
  observedAt: isoSchema,
  capturedAt: isoSchema,
  extent: captureExtentSchema,
  access: z.enum(['setup-required', 'login-required', 'captcha-required', 'access-denied']).nullable(),
  error: z.enum([
    'none', 'wrong-shop', 'wrong-page', 'sort-unverified', 'stale-cursor',
    'missing-listing', 'ambiguous-listing', 'reordered-cards', 'deadline-exhausted', 'access-denied',
  ]).nullable(),
  diagnostics: collectorDiagnosticsSchema.optional(),
}).strict().superRefine((result, ctx) => {
  if (result.diagnostics && (result.diagnostics.requestId !== result.requestId || result.diagnostics.storeKey !== result.storeKey
    || result.diagnostics.status !== 'returned')) {
    ctx.addIssue({ code: 'custom', message: 'Diagnostic job/status mismatch' });
  }
  if (result.cards.length > result.allowance) {
    ctx.addIssue({ code: 'custom', message: `Card count (${result.cards.length}) exceeds requested allowance (${result.allowance})` });
  }
  if (result.access && result.cards.length > 0) {
    ctx.addIssue({ code: 'custom', message: 'Access page cannot contain product cards' });
  }
  if (!result.access && (!result.error || result.error === 'none')) {
    if (result.requestedShop.shopId && result.observedContext.shop.shopId && result.observedContext.shop.shopId !== result.requestedShop.shopId) {
      ctx.addIssue({ code: 'custom', message: 'Observed shopId does not match requested shopId' });
    }
    if (result.observedContext.pageIndex !== result.requestedPage) {
      ctx.addIssue({ code: 'custom', message: 'Observed pageIndex does not match requested pageIndex' });
    }
    if (!result.observedContext.sortConfirmed) {
      ctx.addIssue({ code: 'custom', message: 'Observed sort is not confirmed Latest' });
    }
    if (!result.observedContext.listingFound) {
      ctx.addIssue({ code: 'custom', message: 'Listing root was not found' });
    }
    if (result.observedContext.shopTab !== 'all-products') {
      ctx.addIssue({ code: 'custom', message: 'Observed shop tab is not All Products' });
    }
    if (result.extent.empty && (result.cards.length > 0 || !result.extent.catalogEnd || result.extent.hasMoreOnPage)) {
      ctx.addIssue({ code: 'custom', message: 'Empty result requires an empty, exhausted catalog extent' });
    }
  }
  if (result.cursor.in && result.cursor.in.pageIndex !== result.requestedPage) {
    ctx.addIssue({ code: 'custom', message: 'Input cursor pageIndex does not match requested page' });
  }
  if (result.cursor.in && result.cursor.out && result.cursor.in.cardOffset > result.cursor.out.cardOffset && (!result.error || result.error === 'none')) {
    ctx.addIssue({ code: 'custom', message: 'Output cursor cardOffset cannot be less than input cursor cardOffset' });
  }
  if (result.extent.catalogEnd && !result.extent.empty && result.extent.hasMoreOnPage) {
    ctx.addIssue({ code: 'custom', message: 'Catalog end cannot be claimed while page has more cards' });
  }
  if (result.extent.pageExhausted && result.extent.hasMoreOnPage) {
    ctx.addIssue({ code: 'custom', message: 'Page exhausted cannot be claimed while page has more cards' });
  }
  const observedCardShopIds = new Set<string>();
  for (const card of result.cards) {
    const identity = productIdentity(card.href);
    if (!identity) {
      ctx.addIssue({ code: 'custom', message: 'Invalid product identity in card href' });
      continue;
    }
    observedCardShopIds.add(identity.shopId);
    if (result.requestedShop.shopId && identity.shopId !== result.requestedShop.shopId) {
      ctx.addIssue({ code: 'custom', message: 'Card shopId does not match requested shopId' });
    }
    if (result.observedContext.shop.shopId && identity.shopId !== result.observedContext.shop.shopId) {
      ctx.addIssue({ code: 'custom', message: 'Card shopId does not match observed shopId' });
    }
    const facts = [...(card.structured ? [card.structured] : []), ...(card.reactProbe?.candidates ?? [])];
    for (const item of facts) {
      const age = Date.parse(result.capturedAt) - Date.parse(item.capturedAt);
      if (item.shopId !== identity.shopId || item.itemId !== identity.itemId || age < 0 || age > 30000) {
        ctx.addIssue({ code: 'custom', message: 'React identity/timestamp mismatch' });
      }
    }
    if (card.reactProbe && new Set(card.reactProbe.candidates.map(item => item.location)).size !== card.reactProbe.candidates.length) {
      ctx.addIssue({ code: 'custom', message: 'Duplicate React candidate location' });
    }
    if (card.reactProbe?.diagnostics?.limits.length && !card.reactProbe.truncated) {
      ctx.addIssue({ code: 'custom', message: 'Traversal limit must mark React evidence incomplete' });
    }
  }
  if (observedCardShopIds.size > 1) {
    ctx.addIssue({ code: 'custom', message: 'Product cards contain mixed shop identities' });
  }
  if (observedCardShopIds.size === 1 && result.observedContext.shop.shopId !== [...observedCardShopIds][0]) {
    ctx.addIssue({ code: 'custom', message: 'Observed shopId must match product card identity' });
  }
});
export type StrictResult = z.infer<typeof strictResultSchema>;

export const extensionResultSchema = z.discriminatedUnion('version', [legacyResultSchema, strictResultSchema]);
export type ExtensionResult = z.infer<typeof extensionResultSchema>;

export function bodyHash(body: string): string { return createHash('sha256').update(body).digest('hex'); }
export function requestSignature(secretHex: string, method: string, path: string, timestamp: string, nonce: string, body: string, version: number = PROTOCOL_VERSION): string {
  if (!/^[a-f0-9]{64}$/i.test(secretHex)) throw new Error('Invalid pairing secret');
  return createHmac('sha256', Buffer.from(secretHex, 'hex'))
    .update(`${version}\n${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash(body)}`).digest('hex');
}
export function validSignature(secretHex: string, signature: string, method: string, path: string, timestamp: string, nonce: string, body: string, version: number = PROTOCOL_VERSION): boolean {
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(requestSignature(secretHex, method, path, timestamp, nonce, body, version), 'hex');
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
