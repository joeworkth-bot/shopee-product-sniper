import { z } from 'zod';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configSchema, storeSchema, type CollectorEvent, type ObservedHandshake } from '../contracts.js';
import { ExtensionTransport } from '../extension-transport.js';
import { ExtensionAdapter } from '../extension-adapter.js';
import { NavigationPacer, collectStore } from '../scanner.js';
import { parseRuntimeAck } from './worker-protocol.js';
import { acquireLock } from '../files.js';
import { assertNotRestoring } from './maintenance.js';
import { waitForCollectorProfile } from './autostart.js';

export const runtimeStartSchema = z.object({
  type: z.literal('start'), schemaVersion: z.literal(1),
  roundId: z.string().min(1), jobId: z.string().min(1), attemptId: z.string().uuid(),
  generation: z.number().int().positive(), token: z.string().uuid(), config: configSchema,
  store: storeSchema, extensionId: z.string().regex(/^[a-p]{32}$/),
  secretHex: z.string().regex(/^[a-fA-F0-9]{64}$/),
  expectedBuildHash: z.string().regex(/^[a-fA-F0-9]{64}$/), candidateId: z.string().min(1),
  knownItemIds: z.array(z.string().regex(/^[1-9]\d*$/)),
}).strict();
export type RuntimeStart = z.infer<typeof runtimeStartSchema>;
export class RuntimeSetupError extends Error {}
export const ACK_TIMEOUT_MS = 60_000;
export const ACK_RETRY_MS = 10_000;

export function cumulativeStoreEnd(event: Extract<CollectorEvent, { type: 'store-end' }>,
  prior: ReadonlySet<string>, seen: ReadonlySet<string>): Extract<CollectorEvent, { type: 'store-end' }> {
  if (event.status !== 'complete') return event;
  if ([...prior].some(id => !seen.has(id))) return { ...event, status: 'partial', reason: 'dom-changed',
    detail: 'Restart scan did not reobserve every previously committed item', runComplete: false };
  return { ...event, count: new Set([...prior, ...seen]).size };
}

export async function runRuntimeCollector(command: RuntimeStart, emit: (event: CollectorEvent) => Promise<void>,
  makeTransport = (input: RuntimeStart) => new ExtensionTransport(input.extensionId, input.secretHex,
    undefined, 70_000, input.config.minNavigationGapMs ?? 15_000, input.expectedBuildHash, input.candidateId),
  connect: (transport: ExtensionTransport) => Promise<ObservedHandshake> = transport => transport.waitForHandshake()):
  Promise<'complete' | 'partial' | 'paused' | 'failed'> {
  if (command.config.stores.length !== 1 || command.config.stores[0]!.key !== command.store.key)
    throw new Error('Runtime worker accepts exactly one configured store');
  const transport = makeTransport(command);
  let handshake: ObservedHandshake;
  try {
    await transport.start();
    handshake = await connect(transport);
  } catch (error) {
    await transport.close();
    throw new RuntimeSetupError('Extension setup or signed handshake unavailable', {cause:error});
  }
  try {
    await emit({ type: 'handshake', at: new Date().toISOString(), handshake });
    const seen = new Set<string>();
    const result: { outcome: 'complete' | 'partial' | 'paused' | 'failed' } = { outcome: 'failed' };
    let ended = false;
    const prior = new Set(command.knownItemIds);
    const adapter = new ExtensionAdapter(transport, true);
    const paused = await collectStore(command.store, command.config, adapter, async event => {
      if (event.type === 'page') for (const item of event.observations) seen.add(item.itemId);
      if (event.type === 'store-end') {
        ended = true;
        const end = cumulativeStoreEnd(event, prior, seen);
        result.outcome = end.status;
        await emit(end);
      } else await emit(event);
    }, new NavigationPacer(command.config.minNavigationGapMs ?? 15_000));
    if (!ended) throw new Error('Collector ended without store-end');
    await emit({ type: 'round-end', at: new Date().toISOString(), paused: paused || result.outcome === 'paused' });
    if (result.outcome === 'complete') await transport.requestControlledTabClose();
    return result.outcome;
  } finally { await transport.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stateDir = process.argv[2];
  if (!stateDir) throw new Error('Worker requires runtime state directory');
  assertNotRestoring(stateDir);
  const releaseOwner = acquireLock(stateDir, '.runtime-worker-owner.json');
  process.on('exit', releaseOwner);
  assertNotRestoring(stateDir);
  let active = false;
  process.on('disconnect', () => process.exit(1));
  process.on('SIGTERM', () => process.exit(1));
  process.on('message', raw => {
    if (active) return;
    const parsed = runtimeStartSchema.safeParse(raw);
    if (!parsed.success) { process.stderr.write('Invalid runtime worker start\n'); process.exit(1); }
    active = true;
    const command = parsed.data;
    let sequence = 0;
    const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
    process.on('message', ackRaw => {
      try {
        const ack = parseRuntimeAck(ackRaw);
        if (ack.jobId !== command.jobId || ack.attemptId !== command.attemptId || ack.generation !== command.generation) return;
        const waiting = pending.get(ack.sequence);
        if (waiting) { clearTimeout(waiting.timer); pending.delete(ack.sequence); waiting.resolve(); }
      } catch { /* Start and unrelated IPC are ignored. */ }
    });
    const emit = (event: CollectorEvent): Promise<void> => new Promise((resolve, reject) => {
      const seq = ++sequence;
      const envelope = { type: 'event', schemaVersion: 1, roundId: command.roundId, jobId: command.jobId,
        attemptId: command.attemptId, generation: command.generation, token: command.token, sequence: seq, event };
      const timer = setTimeout(() => { pending.delete(seq); reject(new Error('Host ACK timeout')); }, ACK_TIMEOUT_MS);
      pending.set(seq, { resolve, reject, timer });
      const send = () => { if (pending.has(seq) && process.connected) process.send?.(envelope, () => {}); };
      send();
      setTimeout(send, ACK_RETRY_MS).unref();
      setTimeout(send, ACK_RETRY_MS * 2).unref();
    });
    void runRuntimeCollector(command, emit, undefined, transport => waitForCollectorProfile(transport, stateDir)).then(outcome => process.exit(outcome === 'paused' ? 2 : 0),
      error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(error instanceof RuntimeSetupError ? 3 : 1); });
  });
}
