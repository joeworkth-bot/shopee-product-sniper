import Database from 'better-sqlite3';
import { PassThrough, type Readable } from 'node:stream';
import { parentPort, workerData, Worker } from 'node:worker_threads';
import { openDatabase, type SqliteDatabase } from '../storage/database.js';
import type { ReportQuery } from './contracts.js';
import { AnalyticsExports, cycleCsv, type ReportKind } from './exports.js';
import type { LiteAnalyticsReport, LiteQuery } from './lite-types.js';
import { liteAnalyticsCsv, readLiteAnalytics } from './lite.js';
import type { ProductView } from './products.js';
import { AnalyticsError, AnalyticsService } from './service.js';

type WorkerRequest =
  | { id: number; op: 'call'; target: 'service' | 'exports' | 'lite'; method: string; args: unknown[] }
  | { id: number; op: 'stream'; kind: 'export' | 'cycle'; args: unknown[] }
  | { id: number; op: 'close' };

type WorkerResponse =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; analyticsStatus?: number; analyticsCode?: string; message: string }
  | { id: number; stream: 'open' }
  | { id: number; stream: 'chunk'; chunk: string }
  | { id: number; stream: 'end' }
  | { id: number; stream: 'error'; analyticsStatus?: number; analyticsCode?: string; message: string };

const DEFAULT_LITE_IDLE_MS = 2 * 60_000;
// Legacy stateful report UUIDs expire after 10 minutes; stay alive comfortably past expiry.
const DEFAULT_STATEFUL_IDLE_MS = 16 * 60_000;

export interface AnalyticsWorkerOptions {
  idleTimeoutMs?: number;
  statefulIdleTimeoutMs?: number;
}

if (parentPort && workerData && typeof (workerData as { collectorPath?: unknown }).collectorPath === 'string') {
  const { collectorPath, contentPath } = workerData as { collectorPath: string; contentPath: string | null };
  const collector = openDatabase(collectorPath, { readonly: true, migrate: false, fileMustExist: true });
  collector.pragma('temp_store = MEMORY');
  collector.pragma('mmap_size = 0');
  collector.pragma('cache_size = -4096');
  let content: SqliteDatabase | undefined;
  if (contentPath) {
    content = new Database(contentPath, { readonly: true, fileMustExist: true });
    content.pragma('busy_timeout = 5000');
    content.pragma('temp_store = MEMORY');
    content.pragma('mmap_size = 0');
    content.pragma('cache_size = -8192');
  }
  let service: AnalyticsService | undefined;
  let exportsSvc: AnalyticsExports | undefined;
  const getService = () => (service ??= new AnalyticsService(collector, content));
  const getExports = () => (exportsSvc ??= new AnalyticsExports(collector, content));
  const liteSvc = {
    report: (query: LiteQuery) => readLiteAnalytics(collector, content, query),
    csv: (query: LiteQuery) => liteAnalyticsCsv(readLiteAnalytics(collector, content, query)),
  };
  const serializeError = (err: unknown) => {
    if (err instanceof AnalyticsError) return { analyticsStatus: err.status, analyticsCode: err.code, message: err.message };
    return { message: err instanceof Error ? err.message : 'Analytics worker failure' };
  };
  parentPort.on('message', (msg: WorkerRequest) => {
    if (msg.op === 'close') {
      try { content?.close(); } catch { /* ignore */ }
      try { collector.close(); } catch { /* ignore */ }
      parentPort?.postMessage({ id: msg.id, ok: true } satisfies WorkerResponse);
      return;
    }
    if (msg.op === 'call') {
      try {
        const host = msg.target === 'service'
          ? (getService() as unknown as Record<string, (...a: unknown[]) => unknown>)
          : msg.target === 'exports'
            ? (getExports() as unknown as Record<string, (...a: unknown[]) => unknown>)
            : (liteSvc as unknown as Record<string, (...a: unknown[]) => unknown>);
        const fn = host[msg.method];
        if (typeof fn !== 'function') throw new AnalyticsError(500, 'unsupported-worker-method');
        const result = fn.apply(host, msg.args);
        parentPort?.postMessage({ id: msg.id, ok: true, result } satisfies WorkerResponse);
      } catch (err) {
        parentPort?.postMessage({ id: msg.id, ok: false, ...serializeError(err) } satisfies WorkerResponse);
      }
      return;
    }
    if (msg.op === 'stream') {
      try {
        const readable: Readable = msg.kind === 'export'
          ? getExports().stream(msg.args[0] as string)
          : cycleCsv(getService(), msg.args[0] as string, msg.args[1] as 'production' | 'upload', msg.args[2] as string);
        parentPort?.postMessage({ id: msg.id, stream: 'open' } satisfies WorkerResponse);
        readable.on('data', chunk => {
          parentPort?.postMessage({ id: msg.id, stream: 'chunk', chunk: typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8') } satisfies WorkerResponse);
        });
        readable.on('end', () => {
          parentPort?.postMessage({ id: msg.id, stream: 'end' } satisfies WorkerResponse);
        });
        readable.on('error', err => {
          parentPort?.postMessage({ id: msg.id, stream: 'error', ...serializeError(err) } satisfies WorkerResponse);
        });
      } catch (err) {
        parentPort?.postMessage({ id: msg.id, stream: 'error', ...serializeError(err) } satisfies WorkerResponse);
      }
    }
  });
}

export class AnalyticsWorkerClient {
  private readonly worker: Worker;
  private readonly idleTimeoutMs: number;
  private readonly statefulIdleTimeoutMs: number;
  private nextId = 1;
  private closed = false;
  private exited = false;
  private hasStateful = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private closePromise: Promise<void> | undefined;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  private streams = new Map<number, { stream: PassThrough; opened: boolean; openResolve: (s: Readable) => void; openReject: (e: unknown) => void }>();

  get alive(): boolean {
    return !this.closed && !this.exited;
  }

  constructor(collectorPath: string, contentPath?: string, options?: AnalyticsWorkerOptions) {
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_LITE_IDLE_MS;
    this.statefulIdleTimeoutMs = options?.statefulIdleTimeoutMs ?? DEFAULT_STATEFUL_IDLE_MS;
    this.worker = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: { collectorPath, contentPath: contentPath ?? null },
    });
    this.worker.on('message', (msg: WorkerResponse) => {
      if ('stream' in msg) {
        const entry = this.streams.get(msg.id);
        if (!entry) return;
        if (msg.stream === 'open') {
          entry.opened = true;
          entry.openResolve(entry.stream);
        } else if (msg.stream === 'chunk') {
          if (!entry.stream.destroyed) entry.stream.write(msg.chunk);
        } else if (msg.stream === 'end') {
          this.streams.delete(msg.id);
          if (!entry.opened) { entry.opened = true; entry.openResolve(entry.stream); }
          if (!entry.stream.destroyed) entry.stream.end();
          this.scheduleIdleClose();
        } else {
          this.streams.delete(msg.id);
          const err = msg.analyticsStatus && msg.analyticsCode ? new AnalyticsError(msg.analyticsStatus, msg.analyticsCode) : new Error(msg.message);
          if (!entry.opened) {
            entry.opened = true;
            entry.openReject(err);
          } else {
            this.destroyStreamSafely(entry.stream, err);
          }
          this.scheduleIdleClose();
        }
        return;
      }
      const wait = this.pending.get(msg.id);
      if (!wait) return;
      this.pending.delete(msg.id);
      if (msg.ok) wait.resolve(msg.result);
      else if (msg.analyticsStatus && msg.analyticsCode) wait.reject(new AnalyticsError(msg.analyticsStatus, msg.analyticsCode));
      else wait.reject(new Error(msg.message));
      this.scheduleIdleClose();
    });
    const failAll = (err: unknown) => {
      this.exited = true;
      this.clearIdleTimer();
      const error = err instanceof Error ? err : new Error('Analytics worker terminated');
      for (const wait of this.pending.values()) wait.reject(error);
      this.pending.clear();
      for (const entry of this.streams.values()) {
        if (!entry.opened) { entry.opened = true; entry.openReject(error); }
        else this.destroyStreamSafely(entry.stream, error);
      }
      this.streams.clear();
    };
    this.worker.on('error', failAll);
    this.worker.on('exit', code => {
      this.exited = true;
      this.clearIdleTimer();
      if (!this.closed && (code !== 0 || this.pending.size > 0 || this.streams.size > 0)) {
        failAll(new Error(`Analytics worker exited with code ${code}`));
      }
    });
    this.scheduleIdleClose();
  }

  private destroyStreamSafely(stream: PassThrough, err: Error): void {
    if (stream.destroyed) return;
    if (stream.listenerCount('error') > 0) stream.destroy(err);
    else stream.destroy();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (this.closed || this.exited || this.pending.size > 0 || this.streams.size > 0) return;
    const delay = this.hasStateful ? Math.max(this.idleTimeoutMs, this.statefulIdleTimeoutMs) : this.idleTimeoutMs;
    if (!Number.isFinite(delay) || delay <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.closed && !this.exited && this.pending.size === 0 && this.streams.size === 0) {
        void this.close();
      }
    }, delay);
    this.idleTimer.unref();
  }

  private call<T>(target: 'service' | 'exports' | 'lite', method: string, ...args: unknown[]): Promise<T> {
    if (this.closed || this.exited) return Promise.reject(new AnalyticsError(503, 'report-source-unavailable'));
    this.clearIdleTimer();
    if (target !== 'lite') this.hasStateful = true;
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        this.worker.postMessage({ id, op: 'call', target, method, args } satisfies WorkerRequest);
      } catch (err) {
        this.pending.delete(id);
        this.scheduleIdleClose();
        reject(err);
      }
    });
  }

  private openStream(kind: 'export' | 'cycle', ...args: unknown[]): Promise<Readable> {
    if (this.closed || this.exited) return Promise.reject(new AnalyticsError(503, 'report-source-unavailable'));
    this.clearIdleTimer();
    this.hasStateful = true;
    const id = this.nextId++;
    const stream = new PassThrough();
    return new Promise<Readable>((openResolve, openReject) => {
      this.streams.set(id, { stream, opened: false, openResolve, openReject });
      try {
        this.worker.postMessage({ id, op: 'stream', kind, args } satisfies WorkerRequest);
      } catch (err) {
        this.streams.delete(id);
        this.scheduleIdleClose();
        openReject(err);
      }
    });
  }

  lite(query: LiteQuery) { return this.call<LiteAnalyticsReport>('lite', 'report', query); }
  liteCsv(query: LiteQuery) { return this.call<string>('lite', 'csv', query); }
  prepare(kind: ReportKind, query: ReportQuery, view?: ProductView, scoreVersion?: string) {
    return this.call<ReturnType<AnalyticsExports['prepare']>>('exports', 'prepare', kind, query, view, scoreVersion);
  }
  exportStream(report: string): Promise<Readable> { return this.openStream('export', report); }
  cycleCsv(report: string, scope: 'production' | 'upload', outcome: string): Promise<Readable> { return this.openStream('cycle', report, scope, outcome); }
  summary(query: ReportQuery) { return this.call<ReturnType<AnalyticsService['summary']>>('service', 'summary', query); }
  system(query: ReportQuery) { return this.call<ReturnType<AnalyticsService['system']>>('service', 'system', query); }
  storage(query: ReportQuery) { return this.call<ReturnType<AnalyticsService['storage']>>('service', 'storage', query); }
  products(query: ReportQuery, view: ProductView, offset: number, limit: number, id?: string, scoreVersion?: string, detailLimit = 100) {
    return this.call<ReturnType<AnalyticsService['products']>>('service', 'products', query, view, offset, limit, id, scoreVersion, detailLimit);
  }
  cycles(id: string, scope: 'production' | 'upload', outcome: string, offset: number, limit: number) {
    return this.call<ReturnType<AnalyticsService['cycles']>>('service', 'cycles', id, scope, outcome, offset, limit);
  }
  production(query: ReportQuery) { return this.call<ReturnType<AnalyticsService['production']>>('service', 'production', query); }
  uploads(query: ReportQuery) { return this.call<ReturnType<AnalyticsService['uploads']>>('service', 'uploads', query); }
  overview(query: ReportQuery) { return this.call<ReturnType<AnalyticsService['overview']>>('service', 'overview', query); }
  evidence(id: string, kind: 'releases' | 'discoveries', offset: number, limit: number) {
    return this.call<ReturnType<AnalyticsService['evidence']>>('service', 'evidence', id, kind, offset, limit);
  }
  publications(id: string, offset: number, limit: number) {
    return this.call<ReturnType<AnalyticsService['publications']>>('service', 'publications', id, offset, limit);
  }
  submissions(id: string, offset: number, limit: number) {
    return this.call<ReturnType<AnalyticsService['submissions']>>('service', 'submissions', id, offset, limit);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.clearIdleTimer();
    const abortErr = new AnalyticsError(503, 'report-source-unavailable');
    for (const wait of this.pending.values()) wait.reject(abortErr);
    this.pending.clear();
    for (const entry of this.streams.values()) {
      if (!entry.opened) { entry.opened = true; entry.openReject(abortErr); }
      else this.destroyStreamSafely(entry.stream, abortErr);
    }
    this.streams.clear();
    if (this.exited) {
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    this.closePromise = (async () => {
      const id = this.nextId++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          new Promise<void>(resolve => {
            this.pending.set(id, { resolve: () => resolve(), reject: () => resolve() });
            try { this.worker.postMessage({ id, op: 'close' } satisfies WorkerRequest); } catch { this.pending.delete(id); resolve(); }
          }),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, 1000);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        this.pending.delete(id);
      }
      await this.worker.terminate().catch(() => {});
    })();
    return this.closePromise;
  }
}
