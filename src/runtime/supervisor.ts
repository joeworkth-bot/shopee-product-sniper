import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { acquireLock, verifiedOwnerPid } from '../files.js';
import { RestartLedger, watchdogBudget } from './watchdog-state.js';
import { fenceManagedChildren } from './windows-process.js';

export interface SupervisorOptions {
  stateDir: string;
  hostPath: string;
  hostArgs: string[];
  maxRestarts?: number;
  restartWindowMs?: number;
  childFactory?: () => ChildProcess;
  onReady?: (child: ChildProcess) => void;
  beforeHost?: () => Promise<void>;
  heartbeatTimeoutMs?: number;
  startupGraceMs?: number;
  resumeGraceMs?: number;
  pollMs?: number;
  shutdownGraceMs?: number;
  restartDelayMs?: number;
  fenceChildren?: () => Promise<void>;
}

export function stopRequested(stateDir: string): boolean {
  return ['.runtime-stop', '.runtime-maintenance.json', '.runtime-restore-request.json', '.runtime-restore-request.claimed.json']
    .some(file => existsSync(join(stateDir, file)));
}

const runtimeEventSchema = {
  kind: ['host-started', 'host-stop-requested', 'host-forced-stop', 'host-closed', 'host-error', 'readiness-failed'],
  reason: ['intentional-stop', 'host-heartbeat-timeout', 'identity-mismatch', 'readiness-required'],
} as const;
type RuntimeEvent = { kind: typeof runtimeEventSchema.kind[number]; reason?: typeof runtimeEventSchema.reason[number];
  hostPid?: number | undefined; code?: number | null; signal?: NodeJS.Signals | null; heartbeatAt?: string | null };

/** Bounded best-effort diagnostics, never a restart/ownership authority. No raw errors or IPC payloads. */
function recordRuntimeEvent(stateDir: string, event: RuntimeEvent): void {
  const path = join(stateDir, 'runtime-events.local.json');
  try {
    let prior: unknown = [];
    try { if (statSync(path).size <= 64_000) prior = JSON.parse(readFileSync(path, 'utf8')); } catch { /* First use or partial previous write. */ }
    const sanitize = (value: unknown): Record<string, unknown> | null => {
      if (!value || typeof value !== 'object') return null;
      const e = value as Record<string, unknown>;
      if (!runtimeEventSchema.kind.includes(e.kind as RuntimeEvent['kind'])) return null;
      const clean: Record<string, unknown> = {kind:e.kind};
      for (const field of ['at','heartbeatAt']) if (typeof e[field] === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e[field])) clean[field]=e[field];
      for (const field of ['supervisorPid','hostPid','code']) if (typeof e[field] === 'number' && Number.isSafeInteger(e[field])) clean[field]=e[field];
      if (e.code === null) clean.code=null;
      if (typeof e.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(e.signal)) clean.signal=e.signal;
      if (runtimeEventSchema.reason.includes(e.reason as NonNullable<RuntimeEvent['reason']>)) clean.reason=e.reason;
      return clean;
    };
    const events = (Array.isArray(prior) ? prior.slice(-31) : []).map(sanitize).filter(e=>e!==null);
    events.push(sanitize({...event,at:new Date().toISOString(),supervisorPid:process.pid})!);
    writeFileSync(path, JSON.stringify(events)+'\n');
  } catch { /* A diagnostic failure must never change the watchdog decision. */ }
}

const HOST_STDERR_MAX_BYTES = 32_768;

/** Redact tokens, secrets, cookies and query strings while retaining stack locations. */
export function sanitizeHostStderr(raw: string): string {
  return (raw.length > 16_384 ? raw.slice(-16_384) : raw)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?\b/g, '[JWT_REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(authorization|cookie|set-cookie|token|secret|password|apikey|api_key|passphrase)\s*([:=])\s*([^\r\n,;]+)/gi, '$1$2[REDACTED]')
    .replace(/\?[^\s"'<>#]+/g, '?[REDACTED]')
    .replace(/\b[a-fA-F0-9]{32,}\b/g, '[HEX_REDACTED]');
}

/** Size-bounded best-effort Host stderr log, isolated from runtime-events.local.json and watchdog decisions. */
function recordHostStderr(stateDir: string, hostPid: number | undefined, chunk: Buffer | string): void {
  const path = join(stateDir, 'host-stderr.local.log');
  try {
    const clean = sanitizeHostStderr(typeof chunk === 'string' ? chunk : chunk.toString('utf8')).trimEnd();
    if (!clean) return;
    const prefix = `[${new Date().toISOString()} hostPid=${hostPid ?? 'unknown'}] `;
    const addition = clean.split(/\r?\n/).map(line => prefix + line).join('\n') + '\n';
    let existing = '';
    try { existing = readFileSync(path, 'utf8'); } catch { /* First log or rotated. */ }
    let combined = existing + addition;
    if (Buffer.byteLength(combined, 'utf8') > HOST_STDERR_MAX_BYTES) {
      let buf = Buffer.from(combined, 'utf8').subarray(-HOST_STDERR_MAX_BYTES);
      const nl = buf.indexOf(10);
      if (nl >= 0 && nl + 1 < buf.length) buf = buf.subarray(nl + 1);
      combined = buf.toString('utf8');
    }
    writeFileSync(path, combined, 'utf8');
  } catch { /* A diagnostic failure must never change the watchdog decision. */ }
}

/** Ephemeral liveness only. Durable state continues to use atomicJson/SQLite.
 * Windows replacement can fail while the native reader holds the destination.
 * Partial reads are bounded by the guardian's existing heartbeat timeout. */
export function publishRuntimeStatus(stateDir: string, value: Record<string, unknown>): boolean {
  try {
    writeFileSync(join(stateDir, 'autostart-status.local.json'), JSON.stringify(value) + '\n');
    return true;
  } catch {
    // A transient diagnostic write must not crash the owner. Persistent failure
    // leaves an unreadable/stale heartbeat, which the native guardian fences.
    return false;
  }
}

/** Monotonic liveness; a machine-wide timer gap grants fresh readiness time. */
export class HeartbeatClock {
  last: number; tick: number; graceUntil: number;
  constructor(readonly timeout = 60_000, readonly resumeGrace = 120_000, startupGrace = 120_000, at = performance.now()) {
    this.last = at; this.tick = at; this.graceUntil = at + startupGrace;
  }
  received(at = performance.now()): void { this.last = at; }
  expired(at = performance.now()): boolean {
    if (at - this.tick > 10_000) this.graceUntil = at + this.resumeGrace;
    this.tick = at;
    return at > this.graceUntil && at - this.last > this.timeout;
  }
}

/** The native guardian owns the Job handle; it drains descendants if this process dies. */
export async function supervise(options: SupervisorOptions, shouldStop: () => boolean = () => false): Promise<void> {
  const release = acquireLock(options.stateDir, '.runtime-supervisor-owner.json');
  let child: ChildProcess | null = null;
  let ledger: RestartLedger | undefined;
  let heartbeatAt: string | null = null;
  let pauseReason: string | null = null;
  let childState = 'starting';
  let stopping = false;
  const signal = () => { stopping = true; };
  process.on('SIGTERM', signal);
  process.on('SIGINT', signal);
  const status = () => publishRuntimeStatus(options.stateDir, {
    version: 1, supervisorPid: process.pid, hostPid: child?.pid ?? null,
    supervisorHeartbeatAt: new Date().toISOString(), hostHeartbeatAt: heartbeatAt,
    state: stopping || stopRequested(options.stateDir) ? 'stopping' : childState,
    pauseReason, restartBudget: watchdogBudget(options.stateDir),
  });
  const monitor = setInterval(status, 5000);
  const fence = options.fenceChildren ?? fenceManagedChildren;
  try {
    if (stopRequested(options.stateDir) || shouldStop()) return;
    ledger = new RestartLedger(options.stateDir, options.maxRestarts ?? 3, options.restartWindowMs ?? 3_600_000);
    ledger.begin(); status();
    while (!stopping && !shouldStop() && !stopRequested(options.stateDir)) {
      try { await options.beforeHost?.(); }
      catch (error) {
        recordRuntimeEvent(options.stateDir, {kind:'readiness-failed',reason:error instanceof Error && error.message==='Runtime source, policy or extension build identity mismatch'?'identity-mismatch':'readiness-required'});
        pauseReason = 'readiness-required'; childState = 'paused'; ledger.finish(pauseReason); status(); return;
      }
      if (stopping || shouldStop() || stopRequested(options.stateDir)) break;
      const nonce = randomUUID();
      child = options.childFactory?.() ?? fork(options.hostPath, options.hostArgs,
        { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
          env: { ...process.env, V2_HEARTBEAT_TOKEN: nonce } });
      const active = child;
      active.stderr?.on('data', chunk => recordHostStderr(options.stateDir, active.pid, chunk));
      const clock = new HeartbeatClock(options.heartbeatTimeoutMs, options.resumeGraceMs, options.startupGraceMs);
      let stopAt: number | undefined;
      let termination: Promise<void> | undefined;
      childState = 'starting'; heartbeatAt = null; status();
      recordRuntimeEvent(options.stateDir, {kind:'host-started',hostPid:active.pid});
      active.on('message', raw => {
        const message = raw as { type?: unknown; pid?: unknown; token?: unknown; state?: unknown; reason?: unknown } | null;
        if (!message || message.type !== 'runtime-heartbeat' || message.pid !== active.pid || message.token !== nonce) return;
        clock.received(); heartbeatAt = new Date().toISOString();
        childState = ['idle', 'worker', 'paused'].includes(String(message.state)) ? String(message.state) : 'running';
        pauseReason = typeof message.reason === 'string' && /^[a-z-]{1,80}$/.test(message.reason) ? message.reason : null;
      });
      const exited = new Promise<number | null>(resolve => {
        active.once('close', (code, signal) => { recordRuntimeEvent(options.stateDir, {kind:'host-closed',hostPid:active.pid,code,signal,heartbeatAt}); resolve(code); });
        active.once('error', () => { recordRuntimeEvent(options.stateDir, {kind:'host-error',hostPid:active.pid}); if (active.pid && active.exitCode === null && !active.killed) active.kill(); });
      });
      options.onReady?.(child);
      const watcher = setInterval(() => {
        const intentional = stopping || shouldStop() || stopRequested(options.stateDir);
        if (!intentional && !clock.expired()) return;
        if (stopAt === undefined) {
          stopAt = performance.now();
          if (!intentional) pauseReason = 'host-heartbeat-timeout';
          recordRuntimeEvent(options.stateDir, {kind:'host-stop-requested',hostPid:active.pid,reason:intentional?'intentional-stop':'host-heartbeat-timeout',heartbeatAt});
          if (active.connected) active.send({ type: 'runtime-stop' }, () => {});
        }
        if (performance.now() - stopAt > (options.shutdownGraceMs ?? 10_000) && !termination) {
          // Only a held child handle / our native Job is eligible for termination.
          recordRuntimeEvent(options.stateDir, {kind:'host-forced-stop',hostPid:active.pid,heartbeatAt});
          termination = (async () => { if (process.env.V2_RUNTIME_JOB || options.fenceChildren) await fence(); else active.kill(); })();
          termination.catch(() => { stopping = true; active.kill(); });
        }
      }, options.pollMs ?? 200);
      try { await exited; } finally { clearInterval(watcher); }
      await termination;
      await fence(); // Dead Host's descendants must be gone before a new attempt generation.
      child = null;
      if (stopping || shouldStop() || stopRequested(options.stateDir)) break;
      // Exit 0 without a durable intentional state is still a fault.
      ledger.consume(); childState = 'recovering'; status();
      await new Promise(resolve => setTimeout(resolve, options.restartDelayMs ?? 1000));
    }
    ledger.finish();
  } finally {
    clearInterval(monitor);
    if (child) { await fence(); child.kill(); }
    process.off('SIGTERM', signal);
    process.off('SIGINT', signal);
    release();
  }
}

export function ownerPid(stateDir: string, filename: string): number | null {
  return verifiedOwnerPid(stateDir, filename);
}
