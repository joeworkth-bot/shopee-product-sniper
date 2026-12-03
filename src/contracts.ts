import { z } from 'zod';
import { dateEvidenceSchema, resolveDateEvidence } from './dates.js';

export const idSchema = z.string().regex(/^[1-9]\d*$/);
export const keySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
export const isoSchema = z.iso.datetime();
export const modeSchema = z.enum(['headless', 'background', 'foreground']);
export const purposeSchema = z.enum(['probe', 'normal', 'recovery']);
const pseudonymousRefSchema = z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const sessionLineageSchema = z.object({
  accountRef: pseudonymousRefSchema,
  profileRef: pseudonymousRefSchema,
  sessionEpoch: pseudonymousRefSchema,
}).strict();
export type SessionLineage = z.infer<typeof sessionLineageSchema>;
export type BrowserMode = z.infer<typeof modeSchema>;
export type Purpose = z.infer<typeof purposeSchema>;

export function storeUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'shopee.co.th' || url.port || url.username || url.password) {
    throw new Error('Use an HTTPS shopee.co.th store URL');
  }
  if (!/^\/(?:[\w.-]+|shop\/[1-9]\d*)\/?$/.test(url.pathname) || /\/(buyer|product|search|verify|login|m)\/?$/.test(url.pathname)) {
    throw new Error('Use the store homepage, not a product, login or search URL');
  }
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/$/, '');
  return url.toString();
}

export const storeSchema = z.object({
  key: keySchema,
  name: z.string().min(1).max(200),
  url: z.string().transform((value, ctx) => {
    try { return storeUrl(value); } catch (error) {
      ctx.addIssue({ code: 'custom', message: String(error) });
      return z.NEVER;
    }
  }),
  shopId: idSchema.optional(),
  limit: z.number().int().min(1).max(500).default(50),
  traits: z.array(z.enum(['many-extra', 'few-extra', 'multi-page', 'rounded-sales', 'exact-sales'])).default([]),
}).strict();
export type Store = z.infer<typeof storeSchema>;

export const configSchema = z.object({
  schemaVersion: z.literal(1),
  channel: z.enum(['chromium', 'chrome', 'msedge']).default('chromium'),
  scheduleHours: z.array(z.number().int().min(0).max(23)).min(1).max(2).default([0]),
  maxPages: z.number().int().min(1).max(100).default(20),
  storeBudgetMs: z.number().int().min(1000).max(300000).default(300000),
  pageTimeoutMs: z.number().int().min(500).max(120000).default(20000),
  // Optional to preserve the exact serialized shape/hash of historical manifests.
  minNavigationGapMs: z.number().int().min(5000).max(60000).optional(),
  stores: z.array(storeSchema).min(1).max(100),
}).strict().superRefine((config, ctx) => {
  if (config.scheduleHours.length === 2 && Math.abs(config.scheduleHours[0]! - config.scheduleHours[1]!) !== 12) {
    ctx.addIssue({ code: 'custom', message: 'Two daily rounds must be twelve hours apart' });
  }
  for (const [name, values] of [
    ['store keys', config.stores.map(s => s.key)],
    ['store URLs', config.stores.map(s => s.url)],
    ['schedule hours', config.scheduleHours],
  ] as const) {
    if (new Set<string | number>(values).size !== values.length) ctx.addIssue({ code: 'custom', message: `Duplicate ${name}` });
  }
});
export type Config = z.infer<typeof configSchema>;

export const readingSchema = z.object({
  value: z.number().nonnegative().finite().nullable(),
  raw: z.union([z.string(), z.number().finite(), z.null()]),
  precision: z.enum(['exact', 'rounded', 'unknown']),
  metric: z.enum(['lifetime', 'period', 'displayed', 'unknown']),
  source: z.enum(['response', 'react', 'dom', 'none']),
}).strict().superRefine((r, ctx) => {
  if ((r.value === null) !== (r.precision === 'unknown')) ctx.addIssue({ code: 'custom', message: 'Unknown value/precision must agree' });
  if (r.precision === 'exact' && !Number.isSafeInteger(r.value)) ctx.addIssue({ code: 'custom', message: 'Exact sales must be safe integers' });
});
export type SalesReading = z.infer<typeof readingSchema>;

export const observationSchema = z.object({
  shopId: idSchema,
  itemId: idSchema,
  title: z.string().nullable(),
  imageUrl: z.string().url().nullable(),
  productUrl: z.string().url(),
  observedAt: isoSchema,
  postedAt: isoSchema.nullable(),
  price: z.number().nonnegative().finite().nullable(),
  rating: z.number().min(0).max(5).nullable(),
  sales: readingSchema,
  extraComm: z.literal(true),
  identityEvidence: z.enum(['configured-shop', 'shop-response', 'card-only']),
  evidence: z.object({
    adapterVersion: z.enum(['shopee-v2-poc-1', 'shopee-v2-poc-2-displayed-sales', 'shopee-v2-poc-3-date-evidence', 'shopee-v2-poc-4-react-dates', 'shopee-v2-hybrid-json-v1']),
    pageIndex: z.number().int().nonnegative(),
    cardText: z.string().max(6000),
    badge: z.string().max(2000),
    source: z.enum(['response', 'react', 'dom']),
    rawCtime: z.union([z.number().finite(), z.string(), z.null()]),
    date: dateEvidenceSchema.optional(), // Absent in immutable legacy observations.
    historicalSold: z.union([z.number().finite(), z.string(), z.null()]),
    periodSold: z.union([z.number().finite(), z.string(), z.null()]),
  }).strict(),
}).strict().superRefine((observation, ctx) => {
  const date = observation.evidence.date;
  if (!date) {
    if (['shopee-v2-poc-3-date-evidence', 'shopee-v2-poc-4-react-dates', 'shopee-v2-hybrid-json-v1'].includes(observation.evidence.adapterVersion)) ctx.addIssue({ code: 'custom', message: 'Date evidence is required for adapter v3/v4/hybrid' });
    return;
  }
  const expected = resolveDateEvidence(date.candidates, observation.observedAt, date.incomplete);
  const chosen = expected.candidates.find(candidate => candidate.source === expected.source && candidate.reason === 'valid');
  const isV4 = observation.evidence.adapterVersion === 'shopee-v2-poc-4-react-dates';
  if (new Set(date.candidates.map(c => `${c.source}:${c.location ?? ''}`)).size !== date.candidates.length
    || (!isV4 && (date.candidates.length > 2 || date.incomplete || date.candidates.some(c => c.location)))
    || (isV4 && date.candidates.some(c => c.source === 'react' ? !c.location : Boolean(c.location)))
    || date.status !== expected.status || date.source !== expected.source || date.postedAt !== expected.postedAt
    || observation.postedAt !== expected.postedAt
    || observation.evidence.rawCtime !== (chosen?.raw ?? null)
    || observation.evidence.source !== (expected.source === 'none' ? 'dom' : expected.source)
    || date.candidates.some((candidate, index) => candidate.value !== expected.candidates[index]!.value || candidate.reason !== expected.candidates[index]!.reason)) {
    ctx.addIssue({ code: 'custom', message: 'Date evidence, source, raw value and postedAt must agree with validated candidates' });
  }
});
export type Observation = z.infer<typeof observationSchema>;

export const stopReasonSchema = z.enum([
  'limit-reached', 'end-of-results', 'page-budget', 'time-budget', 'no-extra-comm',
  'repeated-page', 'identity-mismatch', 'sort-unverified', 'dom-changed',
  'setup-required', 'login-required', 'captcha-required', 'access-denied', 'navigation-failed',
  'browser-closed', 'worker-failed',
]);
export type StopReason = z.infer<typeof stopReasonSchema>;
export const storeStatusSchema = z.enum(['complete', 'partial', 'paused', 'failed']);

export const collectorDiagnosticsSchema = z.object({
  version: z.literal(1), requestId: z.string().uuid(), storeKey: keySchema,
  pageIndex: z.number().int().min(0).max(99),
  status: z.enum(['running', 'returned', 'capture-error']), dropped: z.number().int().nonnegative(), storageWriteFailed: z.boolean(),
  entries: z.array(z.object({
    sequence: z.number().int().positive(), at: isoSchema, elapsedMs: z.number().int().nonnegative(),
    action: z.enum(['job', 'reuse-tab', 'open-url', 'focus-window', 'all-products', 'latest', 'page', 'refresh', 'observe', 'scroll', 'finish']),
    phase: z.enum(['before', 'after', 'skipped', 'state', 'error']),
    route: z.string().max(2000).refine(value => {
      try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'shopee.co.th'
        && !url.port && !url.username && !url.password && !url.search && !url.hash; } catch { return false; }
    }).nullable(),
    pageIndex: z.number().int().min(0).max(99).nullable(), latestRequested: z.boolean(), tabIndex: z.number().int().min(0).max(99).nullable(),
    access: z.enum(['setup-required', 'login-required', 'captcha-required', 'access-denied']).nullable().optional(),
    shopTab: z.enum(['home', 'all-products', 'unknown', 'not-shop']).optional(), sortConfirmed: z.boolean().optional(),
    cardCount: z.number().int().min(0).max(500).optional(), readyState: z.enum(['loading', 'interactive', 'complete']).optional(),
    windowFocused: z.boolean().optional(), visibilityState: z.enum(['visible', 'hidden', 'prerender']).optional(),
    documentFocused: z.boolean().optional(),
    latestSkipReason: z.enum(['listing-missing', 'option-missing', 'option-unavailable', 'deadline-exhausted', 'script-no-result']).optional(),
  }).strict()).min(1).max(128),
}).strict().superRefine((trace, ctx) => {
  if (trace.entries.some((entry, i, entries) => i > 0 && (entry.sequence <= entries[i - 1]!.sequence
    || entry.elapsedMs < entries[i - 1]!.elapsedMs))) ctx.addIssue({ code: 'custom', message: 'Unordered diagnostic trace' });
});

export const ternaryStatusSchema = z.union([z.boolean(), z.literal('unknown')]);
export type TernaryStatus = z.infer<typeof ternaryStatusSchema>;

export const observedHandshakeSchema = z.object({
  extensionId: z.string().regex(/^[a-p]{32}$/),
  buildHash: z.string().regex(/^[a-f0-9]{64}$/i),
  candidateId: z.string().min(1).max(100),
  receivedAt: isoSchema,
}).strict();
export type ObservedHandshake = z.infer<typeof observedHandshakeSchema>;

export const eventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('handshake'), at: isoSchema, handshake: observedHandshakeSchema }).strict(),
  z.object({ type: z.literal('store-start'), storeKey: keySchema, at: isoSchema }).strict(),
  z.object({ type: z.literal('diagnostic'), storeKey: keySchema, at: isoSchema,
    pageIndex: z.number().int().min(0).max(99), diagnostics: collectorDiagnosticsSchema }).strict(),
  z.object({
    type: z.literal('page'), storeKey: keySchema, at: isoSchema,
    startedAt: isoSchema.optional(), finishedAt: isoSchema.optional(),
    pageIndex: z.number().int().nonnegative(), cardCount: z.number().int().nonnegative(),
    fingerprint: z.string(), sortConfirmed: z.boolean(), observations: z.array(observationSchema).max(500),
    roundedCards: z.number().int().nonnegative(), screenshot: z.string().nullable(),
    captureExtent: z.enum(['target-boundary', 'page-exhausted', 'catalog-end', 'partial', 'unverified']).optional(),
    chunkReads: z.array(z.object({
      requestId: z.string().uuid(), allowance: z.number().int().min(1).max(30),
      cardCount: z.number().int().min(0).max(30), acceptedCount: z.number().int().min(0).max(30),
      cursorInOffset: z.number().int().min(0).max(500).nullable(),
      cursorOutOffset: z.number().int().min(0).max(500).nullable(),
      hasMoreOnPage: z.boolean(), pageExhausted: z.boolean(), catalogEnd: z.boolean(), empty: z.boolean(),
    }).strict()).max(100).optional(),
  }).strict().superRefine((event, ctx) => {
    if ((event.startedAt === undefined) !== (event.finishedAt === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'Page capture needs both startedAt and finishedAt' });
    }
    if (event.startedAt && event.finishedAt && Date.parse(event.finishedAt) < Date.parse(event.startedAt)) {
      ctx.addIssue({ code: 'custom', message: 'Page capture cannot finish before it starts' });
    }
    if (event.captureExtent === 'target-boundary' && (!event.chunkReads?.length
      || event.chunkReads.at(-1)?.acceptedCount === 0)) {
      ctx.addIssue({ code: 'custom', message: 'Target boundary needs a final read proof with accepted cards' });
    }
  }),
  z.object({
    type: z.literal('store-end'), storeKey: keySchema, at: isoSchema,
    status: storeStatusSchema, reason: stopReasonSchema,
    count: z.number().int().nonnegative(), pages: z.number().int().nonnegative(),
    detail: z.string().max(2000), screenshot: z.string().nullable(),
    targetMet: ternaryStatusSchema.optional(),
    catalogExhausted: ternaryStatusSchema.optional(),
    runComplete: z.boolean().optional(),
  }).strict(),
  z.object({ type: z.literal('round-end'), at: isoSchema, paused: z.boolean() }).strict(),
]);
export type CollectorEvent = z.infer<typeof eventSchema>;

export const collectorRouteSchema = z.enum(['playwright-v1', 'extension-loopback-v1']);
export type CollectorRoute = z.infer<typeof collectorRouteSchema>;
const legacyStartSchema = z.object({
  type: z.literal('start'), token: z.string().uuid(), config: configSchema,
  mode: modeSchema, purpose: purposeSchema, profileDir: z.string(), evidenceDir: z.string(),
}).strict();
const extensionStartSchema = z.object({
  type: z.literal('start'), token: z.string().uuid(), config: configSchema,
  collectorRoute: z.literal('extension-loopback-v1'), mode: z.literal('foreground'), purpose: purposeSchema,
  extensionId: z.string().regex(/^[a-p]{32}$/), secretHex: z.string().regex(/^[a-f0-9]{64}$/i),
  port: z.number().int().min(1).max(65535), protocolVersion: z.literal(1),
  interStoreCooldownMs: z.number().int().min(0).max(600_000).optional(),
  candidateId: z.string().optional(),
  expectedBuildHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  accountRef: z.string().optional(),
  profileRef: z.string().optional(),
  sessionEpoch: z.string().optional(),
}).strict().superRefine((command, ctx) => {
  const candidateFields = [command.candidateId, command.expectedBuildHash, command.accountRef, command.profileRef, command.sessionEpoch];
  if (candidateFields.some(value => value !== undefined) && candidateFields.some(value => value === undefined)) {
    ctx.addIssue({ code: 'custom', message: 'Candidate extension start requires build and session lineage fields together' });
  }
});
export const startSchema = z.union([legacyStartSchema, extensionStartSchema]);
export type StartCommand = z.infer<typeof startSchema>;
export const envelopeSchema = z.object({
  type: z.literal('event'), token: z.string().uuid(), sequence: z.number().int().positive(), event: eventSchema,
}).strict();

export const journalEntrySchema = z.object({
  sequence: z.number().int().positive(), receivedAt: isoSchema, event: eventSchema,
}).strict();
const legacyManifestSchema = z.object({
  schemaVersion: z.literal(1), roundId: keySchema, startedAt: isoSchema,
  mode: modeSchema, purpose: purposeSchema, config: configSchema, configHash: z.string(),
  slot: z.string().nullable(), environment: z.object({ node: z.string(), platform: z.string() }).strict(),
  accelerated: z.object({ campaignId: keySchema, ordinal: z.number().int().min(1).max(9),
    scheduledAt: isoSchema, intervalMinutes: z.union([z.literal(10), z.literal(15)]),
    replacementFor: z.literal(4).optional(), retryOf: z.union([z.literal(5), z.literal(6), z.literal(7), z.literal(8)]).optional(),
    storeCooldownMinutes: z.literal(5).optional() }).strict()
    .superRefine((slot, ctx) => {
      if (slot.ordinal <= 4 && (slot.replacementFor !== undefined || slot.retryOf !== undefined)
        || slot.ordinal === 5 && (slot.replacementFor !== 4 || slot.retryOf !== undefined)
        || slot.ordinal === 6 && (slot.replacementFor !== 4 || slot.retryOf !== 5)
        || slot.ordinal === 7 && (slot.replacementFor !== 4 || slot.retryOf !== 6)
        || slot.ordinal === 8 && (slot.replacementFor !== 4 || slot.retryOf !== 7)
        || slot.ordinal === 9 && (slot.replacementFor !== 4 || slot.retryOf !== 8
          || slot.intervalMinutes !== 15 || slot.storeCooldownMinutes !== 5)) {
        ctx.addIssue({ code: 'custom', message: 'Supplement lineage must link ordinals 5 through 9 to incomplete ordinal 4' });
      }
    }).optional(),
}).strict();
const extensionManifestSchema = z.object({ ...legacyManifestSchema.shape,
  schemaVersion: z.literal(2), collectorRoute: z.literal('extension-loopback-v1'),
  adapterVersion: z.literal('shopee-v2-poc-4-react-dates'), transportVersion: z.literal(1),
  interStoreCooldownMs: z.number().int().min(0).max(600_000).optional(),
  candidateId: z.string().optional(),
  sourceHash: z.string().optional(),
  buildHash: z.string().optional(),
  policyHash: z.string().optional(),
  accountRef: z.string().optional(),
  profileRef: z.string().optional(),
  sessionEpoch: z.string().optional(),
  handshake: observedHandshakeSchema.optional(),
}).strict();
export const manifestSchema = z.discriminatedUnion('schemaVersion', [legacyManifestSchema, extensionManifestSchema]);
export type Manifest = z.infer<typeof manifestSchema>;
