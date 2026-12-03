import { startSchema } from './contracts.js';
import type { CollectorEvent } from './contracts.js';
import { BrowserAdapter, openProfile } from './browser.js';
import { ExtensionAdapter } from './extension-adapter.js';
import { ExtensionTransport } from './extension-transport.js';
import { InterStorePacer, NavigationPacer, collectStore } from './scanner.js';
import type { PageAdapter } from './scanner.js';

let active = false;
let closing: (() => Promise<void>) | null = null;
let sequence = 0;
const waiting = new Map<number, { resolve: () => void; reject: (error: Error) => void; timers: NodeJS.Timeout[] }>();
process.on('disconnect', () => { void shutdown(1); });
process.on('SIGTERM', () => { void shutdown(1); });
process.on('SIGINT', () => { void shutdown(1); });
async function shutdown(code: number): Promise<void> {
  for (const pending of waiting.values()) { pending.timers.forEach(clearTimeout); pending.reject(new Error('Worker shutting down')); }
  waiting.clear();
  const close = closing;
  closing = null;
  const timer = setTimeout(() => process.exit(code), 5000);
  try { await close?.(); } finally { clearTimeout(timer); process.exit(code); }
}

process.on('message', (raw: unknown) => {
  const message = raw as { type?: string; token?: string; sequence?: number };
  if (message?.type === 'ack') return;
  if (active) return;
  const parsed = startSchema.safeParse(raw);
  if (!parsed.success) { process.stderr.write('Invalid worker start contract\n'); process.exitCode = 1; process.disconnect(); return; }
  active = true;
  const command = parsed.data;
  const onAck = (rawAck: unknown) => {
    const ack = rawAck as { type?: string; token?: string; sequence?: number };
    if (ack?.type !== 'ack' || ack.token !== command.token || !Number.isInteger(ack.sequence)) return;
    const pending = waiting.get(ack.sequence!);
    if (pending) { pending.timers.forEach(clearTimeout); waiting.delete(ack.sequence!); pending.resolve(); }
  };
  process.on('message', onAck);
  const emit = (event: CollectorEvent) => new Promise<void>((resolve, reject) => {
    const seq = ++sequence;
    const envelope = { type: 'event' as const, token: command.token, sequence: seq, event };
    const timers: NodeJS.Timeout[] = [];
    const send = () => process.send!(envelope, error => {
      if (error) {
        const pending = waiting.get(seq);
        if (pending) { pending.timers.forEach(clearTimeout); waiting.delete(seq); pending.reject(error); }
      }
    });
    timers.push(setTimeout(() => { waiting.delete(seq); reject(new Error('Host did not durably acknowledge observation')); }, 15000));
    timers.push(setTimeout(() => { if (waiting.has(seq)) send(); }, 4000));
    timers.push(setTimeout(() => { if (waiting.has(seq)) send(); }, 8000));
    waiting.set(seq, { resolve, reject, timers });
    send();
  });
  void (async () => {
    try {
      let adapter: PageAdapter;
      let closeControlledTab: (() => Promise<string>) | null = null;
      if ('collectorRoute' in command) {
        const transport = new ExtensionTransport(
          command.extensionId,
          command.secretHex,
          command.port,
          70_000,
          command.config.minNavigationGapMs ?? 15_000,
          command.expectedBuildHash,
          command.candidateId,
        );
        await transport.start();
        closing = () => transport.close();
        closeControlledTab = () => transport.requestControlledTabClose();
        const candidateMode = Boolean(command.expectedBuildHash || command.candidateId);
        adapter = new ExtensionAdapter(transport, candidateMode);
        if (candidateMode) {
          const handshake = await transport.waitForHandshake();
          await emit({ type: 'handshake', at: new Date().toISOString(), handshake });
        }
      } else {
        const profile = await openProfile(command.config, command.mode, command.profileDir);
        closing = profile.close;
        const page = profile.context.pages()[0] ?? await profile.context.newPage();
        adapter = new BrowserAdapter(page, command.mode, command.evidenceDir);
      }
      let paused = false;
      let incomplete = false;
      const pacer = new NavigationPacer(command.config.minNavigationGapMs ?? 15_000);
      const storePacer = new InterStorePacer('interStoreCooldownMs' in command ? command.interStoreCooldownMs ?? 0 : 0);
      for (const store of command.config.stores) {
        await storePacer.waitBeforeNext(adapter);
        paused = await collectStore(store, command.config, adapter, async event => {
          await emit(event);
          if (event.type === 'store-end' && event.status !== 'complete') incomplete = true;
        }, pacer);
        storePacer.completedStore();
        if (paused || incomplete) break;
      }
      await emit({ type: 'round-end', at: new Date().toISOString(), paused });
      if (!paused && !incomplete && closeControlledTab) {
        try {
          const outcome = await closeControlledTab();
          if (outcome === 'released') process.stderr.write('Collector tab was no longer on a Shopee page; left it open and released ownership\n');
        } catch (error) {
          process.stderr.write(`Collector tab close was not acknowledged: ${error instanceof Error ? error.message : String(error)}\n`);
        }
      }
      const close = closing;
      closing = null;
      await close?.();
      process.off('message', onAck);
      process.exit(paused ? 2 : 0);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : 'Worker failed'}\n`);
      await shutdown(1);
    }
  })();
});
