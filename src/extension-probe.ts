import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { idSchema, isoSchema, manifestSchema } from './contracts.js';
import type { CollectorEvent, Config } from './contracts.js';
import { acquireLock, atomicJson } from './files.js';
import { CommitReceiver, hashConfig, hashJson } from './host.js';
import { productIdentity } from './parsing.js';
import { dateLocationSchema } from './dates.js';
import { collectStore } from './scanner.js';
import type { PageAdapter } from './scanner.js';

const scalar = z.union([z.string().max(200), z.number().finite(), z.null()]);
const reactFact = z.object({ shopId: idSchema, itemId: idSchema, ctime: scalar, historicalSold: scalar, periodSold: scalar,
  source: z.literal('react'), capturedAt: isoSchema }).strict();
const count = z.number().int().min(0).max(256);
const route = z.string().max(2000).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash;
  } catch { return false; }
}, 'Expected a sanitized HTTPS origin/path');
const captureSchema = z.object({
  schemaVersion: z.literal(1), source: z.literal('extension-manual-v1'), purpose: z.literal('probe'),
  capturedAt: isoSchema, pageIndex: z.literal(0),
  snapshot: z.object({
    url: route.refine(value => new URL(value).hostname === 'shopee.co.th'),
    access: z.enum(['setup-required', 'login-required', 'captcha-required', 'access-denied']).nullable(),
    empty: z.boolean(), endEvidence: z.boolean(), sortConfirmed: z.boolean(),
    cards: z.array(z.object({
      href: route.refine(value => productIdentity(value) !== null), title: z.string().max(500), text: z.string().max(6000),
      images: z.array(z.object({ src: z.union([route, z.literal('')]), alt: z.string().max(1000), title: z.string().max(1000) }).strict()).max(64),
      structured: reactFact.nullable(),
      reactProbe: z.object({
        version: z.literal(1), candidates: z.array(reactFact.extend({ location: dateLocationSchema })).max(8),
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
    }).strict()).max(500),
  }).strict(),
}).strict();

/** File-based feasibility only. No browser ownership or normal-round option exists here. */
export async function importExtensionProbe(raw: unknown, config: Config, storeKey: string, dataDir: string): Promise<{ directory: string; paused: boolean }> {
  const capture = captureSchema.parse(raw);
  const store = config.stores.find(s => s.key === storeKey);
  if (!store) throw new Error('Unknown configured store');
  const snapshot = capture.snapshot;
  if (!snapshot.access && new URL(snapshot.url).pathname.replace(/\/$/, '') !== new URL(store.url).pathname) throw new Error('Capture is from a different store');
  if (snapshot.access && snapshot.cards.length) throw new Error('Access-page capture must not contain product cards');
  if (Date.parse(capture.capturedAt) > Date.now() + 300000) throw new Error('Capture timestamp is in the future');
  for (const card of snapshot.cards) {
    const identity = productIdentity(card.href)!;
    if (store.shopId && identity.shopId !== store.shopId) throw new Error('Product belongs to a different store');
    const facts = [...(card.structured ? [card.structured] : []), ...(card.reactProbe?.candidates ?? [])];
    for (const fact of facts) {
      const ageMs = Date.parse(capture.capturedAt) - Date.parse(fact.capturedAt);
      if (fact.shopId !== identity.shopId || fact.itemId !== identity.itemId
        || ageMs < 0 || ageMs > 30000) throw new Error('React identity/timestamp does not match the captured card');
    }
    if (card.reactProbe && new Set(card.reactProbe.candidates.map(fact => fact.location)).size !== card.reactProbe.candidates.length) {
      throw new Error('Duplicate React candidate location');
    }
    if (card.reactProbe?.diagnostics?.limits.length && !card.reactProbe.truncated) {
      throw new Error('Traversal limits must mark React evidence incomplete');
    }
    if (card.reactProbe && card.structured) {
      const only = card.reactProbe.candidates[0];
      if (card.reactProbe.truncated || card.reactProbe.unsupportedCtime || card.reactProbe.candidates.length !== 1
        || only?.ctime !== card.structured.ctime || only.capturedAt !== card.structured.capturedAt) {
        throw new Error('Legacy React view contradicts the candidate evidence');
      }
    }
  }
  const release = acquireLock(dataDir, '.host-owner.json');
  const roundId = `probe-extension-${randomUUID()}`;
  const directory = join(dataDir, 'rounds', roundId);
  try {
    const probeConfig: Config = { ...config, stores: [store], maxPages: 1 };
    const manifest = manifestSchema.parse({
      schemaVersion: 1, roundId, startedAt: new Date().toISOString(), mode: 'foreground', purpose: 'probe', slot: null,
      config: probeConfig, configHash: hashConfig(probeConfig), environment: { node: process.version, platform: process.platform },
    });
    atomicJson(join(directory, 'manifest.json'), manifest);
    atomicJson(join(directory, 'extension-capture.json'), capture);
    const token = randomUUID();
    const receiver = new CommitReceiver(token, join(directory, 'events.jsonl'));
    let sequence = 0;
    const emit = async (event: CollectorEvent) => {
      receiver.accept({ type: 'event', token, sequence: ++sequence, event });
      // Resolves only after the existing journal receiver has fsynced the event.
    };
    let loaded = false;
    const adapter: PageAdapter = {
      now: () => Date.now(),
      async load() {
        if (loaded) throw new Error('A manual probe cannot navigate to another page');
        loaded = true;
        return { ...snapshot, capturedAt: capture.capturedAt, facts: new Map(), resolvedShop: null, screenshot: null, renderComplete: false };
      },
      async delay() { throw new Error('A manual probe cannot retry'); },
      async failureEvidence() { return null; },
    };
    const paused = await collectStore(store, probeConfig, adapter, emit);
    await emit({ type: 'round-end', at: new Date().toISOString(), paused });
    atomicJson(join(directory, 'outcome.json'), {
      finishedAt: new Date().toISOString(), exitCode: paused ? 2 : 0, complete: false, paused, failure: null,
      source: capture.source, captureHash: hashJson(capture),
      limitation: 'Manual one-page feasibility sample; rendering completeness and unattended collection are not proven.',
    });
    return { directory, paused };
  } finally { release(); }
}
