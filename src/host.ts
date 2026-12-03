import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { configSchema, envelopeSchema, journalEntrySchema, manifestSchema } from './contracts.js';
import { sessionLineageSchema } from './contracts.js';
import type { BrowserMode, CollectorEvent, CollectorRoute, Config, Manifest, ObservedHandshake, Purpose, SessionLineage, StartCommand } from './contracts.js';
import { appendDurable, atomicJson } from './files.js';
import { EXTENSION_PORT, PROTOCOL_VERSION } from './extension-protocol.js';

export function hashJson(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
export function hashConfig(config: Config): string {
  // Descriptive annotations may be filled after inspecting the actual stores.
  return hashJson({ ...config, stores: config.stores.map(({ name: _name, traits: _traits, ...store }) => store) });
}

export const CANONICAL_SOURCE_FILES = [
  'experiments/collector-extension/build.mjs',
  'experiments/collector-extension/manifest.json',
  'experiments/collector-extension/service-worker.js',
  'experiments/collector-extension/window-lifecycle.js',
  'src/cli.ts',
  'src/contracts.ts',
  'src/dates.ts',
  'src/dom.ts',
  'src/extension-adapter.ts',
  'src/extension-protocol.ts',
  'src/extension-transport.ts',
  'src/files.ts',
  'src/process-identity.ts',
  'src/host.ts',
  'src/listing-reader.ts',
  'src/parsing.ts',
  'src/report.ts',
  'src/scanner.ts',
  'src/worker.ts',
];

export function computeSourceHash(rootDir = process.cwd()): string {
  const hashes = CANONICAL_SOURCE_FILES.map(file => {
    const fullPath = join(rootDir, file);
    if (!existsSync(fullPath)) return `${file}:missing`;
    const content = readFileSync(fullPath);
    return `${file}:${createHash('sha256').update(content).digest('hex')}`;
  });
  return createHash('sha256').update(hashes.join('\n')).digest('hex');
}

export const EXTENSION_BUNDLE_FILES = [
  'collector-diagnostics.js',
  'dom.js',
  'listing-reader.js',
  'manifest.json',
  'options.html',
  'options.js',
  'service-worker.js',
  'window-lifecycle.js',
];
export const CANDIDATE_ID = 'shopee-v2-poc-candidate';

export function computeExtensionBuildHash(extensionDir = join(process.cwd(), 'dist/collector-extension')): string {
  const fileHashes: Record<string, string> = {};
  const hashes = EXTENSION_BUNDLE_FILES.map(file => {
    const fullPath = join(extensionDir, file);
    if (!existsSync(fullPath)) throw new Error(`Extension bundle file missing: ${file}`);
    const content = readFileSync(fullPath);
    const hash = createHash('sha256').update(content).digest('hex');
    fileHashes[file] = hash;
    return `${file}:${hash}`;
  });
  const computed = createHash('sha256').update(hashes.join('\n')).digest('hex');
  const identityPath = join(extensionDir, 'build-identity.json');
  if (!existsSync(identityPath)) throw new Error('Extension build identity file missing: build-identity.json');
  let identity: { candidateId?: unknown; buildHash?: unknown; files?: unknown };
  try { identity = JSON.parse(readFileSync(identityPath, 'utf8')) as typeof identity; }
  catch { throw new Error('Extension build identity file is invalid JSON'); }
  if (identity.candidateId !== CANDIDATE_ID || typeof identity.buildHash !== 'string'
    || identity.buildHash.toLowerCase() !== computed || !identity.files || typeof identity.files !== 'object') {
    throw new Error('Extension build identity does not match the local candidate bundle');
  }
  const recordedFiles = identity.files as Record<string, unknown>;
  if (EXTENSION_BUNDLE_FILES.some(file => typeof recordedFiles[file] !== 'string'
    || (recordedFiles[file] as string).toLowerCase() !== fileHashes[file])) {
    throw new Error('Extension build identity file hashes do not match the local bundle');
  }
  return computed;
}

export const CANONICAL_POLICY = {
  candidateId: 'shopee-v2-poc-candidate',
  salesPolicy: 'displayed-only-v1',
  datePolicy: 'ctime-unix-seconds-v1',
  listingPolicy: 'all-products-latest-grid-v1',
  protocolVersion: 2,
  strictTransport: true,
  maxPagesPerStore: 20,
  storeBudgetMs: 300000,
  minNavigationGapMs: 15000,
  chunkAllowanceMax: 30,
};

export function hashPolicy(): string {
  return hashJson(CANONICAL_POLICY);
}

export const DEFAULT_PSEUDONYMOUS_ACCOUNT = 'account-v2-collector-pseudonymous';
export const DEFAULT_PSEUDONYMOUS_PROFILE = 'profile-v2-dedicated';
export const DEFAULT_LOGICAL_SESSION_EPOCH = 'session-epoch-1';
export const DEFAULT_SESSION_LINEAGE: SessionLineage = Object.freeze({
  accountRef: DEFAULT_PSEUDONYMOUS_ACCOUNT,
  profileRef: DEFAULT_PSEUDONYMOUS_PROFILE,
  sessionEpoch: DEFAULT_LOGICAL_SESSION_EPOCH,
});

export function latestSlot(now: Date, hours: number[]): { id: string; at: number; nextAt: number } {
  const shifted = new Date(now.getTime() + 7 * 3600000);
  const midnightUtc = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 7 * 3600000;
  const slots = [-1, 0, 1].flatMap(day => hours.map(hour => ({ at: midnightUtc + day * 86400000 + hour * 3600000, hour }))).sort((a, b) => a.at - b.at);
  const current = slots.filter(s => s.at <= now.getTime()).at(-1)!;
  const next = slots.find(s => s.at > now.getTime())!;
  const localDate = new Date(current.at + 7 * 3600000).toISOString().slice(0, 10);
  return { id: `${localDate}-${String(current.hour).padStart(2, '0')}`, at: current.at, nextAt: next.at };
}
export function withinSlotStartWindow(now: Date, hours: number[]): boolean {
  const slot = latestSlot(now, hours);
  return now.getTime() - slot.at <= 30 * 60000;
}

export class CommitReceiver {
  private sequence = 0;
  private hashes = new Map<number, string>();
  constructor(private readonly token: string, private readonly journalPath: string, private readonly persist = appendDurable) {}
  accept(raw: unknown): { sequence: number; event: CollectorEvent; duplicate: boolean } | null {
    const parsed = envelopeSchema.parse(raw);
    if (parsed.token !== this.token) return null;
    const hash = hashJson(parsed.event);
    if (parsed.sequence <= this.sequence) {
      if (this.hashes.get(parsed.sequence) !== hash) throw new Error('Conflicting duplicate result');
      return { sequence: parsed.sequence, event: parsed.event, duplicate: true };
    }
    if (parsed.sequence !== this.sequence + 1) throw new Error('Out-of-order worker result');
    const entry = journalEntrySchema.parse({ sequence: parsed.sequence, receivedAt: new Date().toISOString(), event: parsed.event });
    this.persist(this.journalPath, entry); // fsync before caller sends ACK
    this.sequence = parsed.sequence;
    this.hashes.set(parsed.sequence, hash);
    return { sequence: parsed.sequence, event: parsed.event, duplicate: false };
  }
}

export interface RoundResult { roundId: string; directory: string; exitCode: number; complete: boolean; paused: boolean }
export interface AcceleratedSlot { campaignId: string; ordinal: number; scheduledAt: string; intervalMinutes: 10 | 15; replacementFor?: 4; retryOf?: 5 | 6 | 7 | 8; storeCooldownMinutes?: 5 }
export const EXTENSION_INTER_STORE_COOLDOWN_MS = 300_000;

export async function runRound(config: Config, mode: BrowserMode, purpose: Purpose, dataDir: string,
  route: CollectorRoute = 'playwright-v1', extensionPort = EXTENSION_PORT, accelerated?: AcceleratedSlot,
  sessionLineage: SessionLineage = DEFAULT_SESSION_LINEAGE): Promise<RoundResult> {
  if (accelerated && purpose !== 'normal') throw new Error('Accelerated slot is only valid for a normal round');
  if (route === 'extension-loopback-v1' && mode !== 'foreground') throw new Error('Extension collector requires foreground mode');
  const lineage = sessionLineageSchema.parse(sessionLineage);
  let pairing: { extensionId: string; secretHex: string } | null = null;
  if (route === 'extension-loopback-v1') {
    const path = join(dataDir, 'extension-collector', 'pairing.json');
    if (!existsSync(path)) throw new Error('Automatic extension is not paired');
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { extensionId?: unknown; secretHex?: unknown };
    if (typeof raw.extensionId !== 'string' || !/^[a-p]{32}$/.test(raw.extensionId)
      || typeof raw.secretHex !== 'string' || !/^[a-f0-9]{64}$/i.test(raw.secretHex)) throw new Error('Invalid automatic extension pairing');
    pairing = { extensionId: raw.extensionId, secretHex: raw.secretHex };
  }
  const candidateMode = route === 'extension-loopback-v1';
  const expectedBuildHash = candidateMode ? computeExtensionBuildHash() : undefined;
  const startedAt = new Date().toISOString();
  const slot = accelerated ? `${accelerated.campaignId}-${accelerated.ordinal}`
    : purpose === 'normal' ? latestSlot(new Date(), config.scheduleHours).id : null;
  const roundId = `${purpose}-${route === 'extension-loopback-v1' ? 'extension-' : ''}${mode}-${slot ?? startedAt.replace(/[^0-9]/g, '')}-${randomUUID().slice(0, 8)}`;
  const directory = join(dataDir, 'rounds', roundId);
  mkdirSync(directory, { recursive: true });
  const manifest: Manifest = manifestSchema.parse({
    schemaVersion: route === 'extension-loopback-v1' ? 2 : 1, roundId, startedAt, mode, purpose, config, configHash: hashConfig(config), slot,
    ...(accelerated ? { accelerated } : {}),
    environment: { node: process.version, platform: process.platform },
    ...(route === 'extension-loopback-v1' ? {
      collectorRoute: route,
      adapterVersion: 'shopee-v2-poc-4-react-dates',
      transportVersion: PROTOCOL_VERSION,
      interStoreCooldownMs: EXTENSION_INTER_STORE_COOLDOWN_MS,
      ...(candidateMode ? {
        candidateId: CANDIDATE_ID,
        sourceHash: computeSourceHash(),
        policyHash: hashPolicy(),
        ...lineage,
      } : {}),
    } : {}),
  });
  atomicJson(join(directory, 'manifest.json'), manifest);
  const logger = pino({ level: 'info' }, pino.multistream([
    { stream: process.stdout },
    { stream: pino.destination({ dest: join(directory, 'host.log'), sync: true }) },
  ]));
  const token = randomUUID();
  const commit = new CommitReceiver(token, join(directory, 'events.jsonl'));
  const worker = fork(fileURLToPath(new URL('./worker.js', import.meta.url)), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  const outcomes = new Map<string, string>();
  let roundEnded = false;
  let paused = false;
  let failure: string | null = null;
  const stop = () => { failure ??= 'Interrupted by user'; worker.kill('SIGTERM'); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  worker.stdout?.on('data', () => { /* Protocol is exclusively IPC. */ });
  worker.stderr?.on('data', (chunk: Buffer) => { logger.error({ message: chunk.toString().slice(0, 3000) }, 'worker'); });
  worker.on('message', (raw: unknown) => {
    try {
      const accepted = commit.accept(raw);
      if (!accepted) return;
      const event = accepted.event;
      if (!accepted.duplicate) {
        if (event.type === 'handshake') {
          logger.info({ extensionId: event.handshake.extensionId, buildHash: event.handshake.buildHash }, 'observed handshake');
          if (manifest.schemaVersion === 2) {
            manifest.handshake = event.handshake;
            manifest.buildHash = event.handshake.buildHash;
            atomicJson(join(directory, 'manifest.json'), manifest);
          }
        }
        if (event.type === 'store-end') { outcomes.set(event.storeKey, event.status); logger.info({ store: event.storeKey, status: event.status, reason: event.reason, count: event.count }, 'store finished'); }
        if (event.type === 'store-start') logger.info({ store: event.storeKey }, 'scanning store');
        if (event.type === 'round-end') { roundEnded = true; paused = event.paused; }
      }
      worker.send({ type: 'ack', token, sequence: accepted.sequence }, error => {
        if (error) { failure ??= 'Worker disconnected before acknowledgement'; worker.kill(); }
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : 'Invalid worker result';
      logger.error({ message: failure }, 'commit failed; stopping worker');
      worker.kill('SIGTERM');
    }
  });
  const exit = new Promise<number>(resolve => {
    worker.once('error', error => { failure = error.message; resolve(1); });
    worker.once('exit', code => resolve(code ?? 1));
  });
  const cooldownBudget = route === 'extension-loopback-v1' ? Math.max(0, config.stores.length - 1) * EXTENSION_INTER_STORE_COOLDOWN_MS : 0;
  const watchdog = setTimeout(() => { failure = 'Worker exceeded round deadline'; worker.kill('SIGTERM'); },
    config.stores.length * config.storeBudgetMs + cooldownBudget + 60000);
  watchdog.unref();
  const command: StartCommand = route === 'extension-loopback-v1'
    ? { type: 'start', token, config, mode: 'foreground', purpose, collectorRoute: route,
      extensionId: pairing!.extensionId, secretHex: pairing!.secretHex, port: extensionPort,
      protocolVersion: PROTOCOL_VERSION, interStoreCooldownMs: EXTENSION_INTER_STORE_COOLDOWN_MS,
      ...(candidateMode ? {
        candidateId: CANDIDATE_ID,
        expectedBuildHash,
        ...lineage,
      } : {}),
    }
    : { type: 'start', token, config, mode, purpose, profileDir: join(dataDir, 'profile'), evidenceDir: join(directory, 'evidence') };
  worker.send(command, error => { if (error) { failure = error.message; worker.kill(); } });
  const exitCode = await exit;
  clearTimeout(watchdog);
  process.off('SIGINT', stop); process.off('SIGTERM', stop);
  const observedHandshake = manifest.schemaVersion === 2 ? manifest.handshake : undefined;
  const complete = !failure && exitCode === 0 && roundEnded
    && (!candidateMode || Boolean(observedHandshake && observedHandshake.buildHash === expectedBuildHash
      && observedHandshake.candidateId === CANDIDATE_ID))
    && config.stores.every(s => outcomes.get(s.key) === 'complete');
  atomicJson(join(directory, 'outcome.json'), { finishedAt: new Date().toISOString(), exitCode, complete, paused, failure });
  logger.info({ roundId, complete, paused, exitCode }, 'round recorded');
  return { roundId, directory, complete, paused, exitCode };
}

export function loadConfig(path: string): Config {
  if (!existsSync(path)) throw new Error(`Config not found: ${path}`);
  return configSchema.parse(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}
