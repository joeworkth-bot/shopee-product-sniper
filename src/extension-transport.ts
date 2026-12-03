import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EXTENSION_PORT, MAX_BODY_BYTES, MAX_CLOCK_SKEW_MS, bodyHash, extensionCloseAckSchema, extensionCloseCommandSchema,
  extensionHandshakeAckSchema, extensionHandshakeSchema,
  extensionJobSchema, extensionResultSchema, requestSignature, strictJobSchema, validSignature } from './extension-protocol.js';
import type { ExtensionCloseCommand, ExtensionCloseOutcome, ExtensionHandshakeAck, ExtensionJob, ExtensionResult, LegacyResult, ListingCursor, StrictResult } from './extension-protocol.js';
import { pageUrl } from './scanner.js';
import type { ObservedHandshake, Store } from './contracts.js';

interface PendingJob {
  job: ExtensionJob;
  deliveries: number;
  resolve: (result: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingClose {
  command: ExtensionCloseCommand;
  resolve: (outcome: ExtensionCloseOutcome) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingHandshake {
  resolve: (handshake: ObservedHandshake) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class ExtensionHandshakeTimeout extends Error {}

export class ExtensionTransport {
  readonly lease = randomUUID();
  private readonly server: Server;
  private readonly nonces = new Map<string, number>();
  private pending: PendingJob | null = null;
  private pendingClose: PendingClose | null = null;
  private pendingHandshake: PendingHandshake | null = null;
  private observedHandshake: ObservedHandshake | null = null;
  private rejectedHandshake: string | null = null;
  get handshakeRejection(): string | null { return this.rejectedHandshake; }
  private readonly results = new Map<string, string>();
  private readonly closeResults = new Map<string, string>();
  private started = false;
  get boundPort(): number { return (this.server.address() as AddressInfo | null)?.port ?? this.port; }
  get handshake(): ObservedHandshake | null { return this.observedHandshake; }
  constructor(readonly extensionId: string, private readonly secretHex: string, readonly port = EXTENSION_PORT,
    private readonly pollWaitMs = 70_000, private readonly minNavigationGapMs = 15_000,
    readonly expectedBuildHash?: string, readonly expectedCandidateId?: string) {
    if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('Invalid extension ID');
    if (!/^[a-f0-9]{64}$/i.test(secretHex)) throw new Error('Invalid pairing secret');
    this.server = createServer((req, res) => { void this.handle(req, res); });
  }

  async start(): Promise<void> {
    if (this.started) throw new Error('Transport already started');
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error) => { this.server.off('listening', ready); reject(error); };
      const ready = () => { this.server.off('error', fail); resolve(); };
      this.server.once('error', fail);
      this.server.once('listening', ready);
      this.server.listen(this.port, '127.0.0.1');
    });
    this.started = true;
  }

  waitForHandshake(timeoutMs = 15_000): Promise<ObservedHandshake> {
    if (this.observedHandshake) return Promise.resolve(this.observedHandshake);
    if (!this.started) throw new Error('Extension transport is not listening');
    if (this.pendingHandshake) throw new Error('Handshake is already pending');
    return new Promise<ObservedHandshake>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingHandshake) {
          this.pendingHandshake = null;
          reject(new ExtensionHandshakeTimeout('Extension did not handshake before deadline'));
        }
      }, timeoutMs);
      this.pendingHandshake = { resolve, reject, timer };
    });
  }

  async close(): Promise<void> {
    const pendingHandshake = this.pendingHandshake;
    this.pendingHandshake = null;
    if (pendingHandshake) { clearTimeout(pendingHandshake.timer); pendingHandshake.reject(new Error('Extension transport closed')); }
    const pending = this.pending;
    this.pending = null;
    if (pending) { clearTimeout(pending.timer); pending.reject(new Error('Extension transport closed')); }
    const pendingClose = this.pendingClose;
    this.pendingClose = null;
    if (pendingClose) { clearTimeout(pendingClose.timer); pendingClose.reject(new Error('Extension transport closed')); }
    if (!this.started) return;
    this.started = false;
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  request(storeKey: string, pageIndex: number, url: string, timeoutMs: number): Promise<LegacyResult> {
    if (!this.started) throw new Error('Extension transport is not listening');
    if (this.pending) throw new Error('Only one extension page request may be active');
    if (this.pendingClose) throw new Error('Cannot request a page while terminal tab closure is pending');
    const job = extensionJobSchema.parse({ version: 1, lease: this.lease, requestId: randomUUID(), storeKey,
      pageIndex, minNavigationGapMs: this.minNavigationGapMs, url, timeoutMs });
    return new Promise<LegacyResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.job.requestId === job.requestId) this.pending = null;
        reject(new Error('Extension did not poll for job before deadline'));
      }, this.pollWaitMs);
      this.pending = { job, deliveries: 0, resolve: resolve as (r: any) => void, reject, timer };
    });
  }

  requestChunk(
    store: Store | { key: string; url: string; shopId?: string | null },
    pageIndex: number,
    allowance: number,
    cursor: ListingCursor | null,
    timeoutMs: number
  ): Promise<StrictResult> {
    if (!this.started) throw new Error('Extension transport is not listening');
    if (this.pending) throw new Error('Only one extension page request may be active');
    if (this.pendingClose) throw new Error('Cannot request a page while terminal tab closure is pending');
    if (allowance < 0 || allowance > 30) throw new Error('Allowance must be between 0 and 30');
    const url = pageUrl(store as Store, pageIndex);
    const job = strictJobSchema.parse({
      version: 2,
      lease: this.lease,
      requestId: randomUUID(),
      storeKey: store.key,
      requestedShop: {
        key: store.key,
        shopId: store.shopId ?? null,
        url: store.url,
      },
      requestedPage: pageIndex,
      allowance,
      cursor: cursor ?? null,
      minNavigationGapMs: this.minNavigationGapMs,
      url,
      timeoutMs,
    });
    return new Promise<StrictResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.job.requestId === job.requestId) this.pending = null;
        reject(new Error('Extension did not poll for job before deadline'));
      }, this.pollWaitMs);
      this.pending = { job, deliveries: 0, resolve: resolve as (r: ExtensionResult) => void, reject, timer };
    });
  }

  requestControlledTabClose(timeoutMs = 5_000): Promise<ExtensionCloseOutcome> {
    if (!this.started) throw new Error('Extension transport is not listening');
    if (this.pending) throw new Error('Cannot close the tab while a page request is active');
    if (this.pendingClose) throw new Error('Terminal tab closure is already pending');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('Invalid tab-close acknowledgement timeout');
    const command = extensionCloseCommandSchema.parse({ version: 1, type: 'close-tab', lease: this.lease, requestId: randomUUID() });
    return new Promise<ExtensionCloseOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingClose?.command.requestId === command.requestId) this.pendingClose = null;
        reject(new Error('Extension did not acknowledge controlled tab closure'));
      }, timeoutMs);
      this.pendingClose = { command, resolve, reject, timer };
    });
  }

  private send(res: ServerResponse, path: string, status: number, body: string): void {
    const timestamp = String(Date.now());
    const nonce = randomUUID();
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      'access-control-allow-origin': `chrome-extension://${this.extensionId}`,
      'access-control-expose-headers': 'x-v2-timestamp, x-v2-nonce, x-v2-signature',
      'vary': 'Origin',
      'x-v2-timestamp': timestamp,
      'x-v2-nonce': nonce,
      'x-v2-signature': requestSignature(this.secretHex, 'RESPONSE', path, timestamp, nonce, body),
    });
    res.end(body);
  }

  private async body(req: IncomingMessage): Promise<string> {
    let total = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += bytes.length;
      if (total > MAX_BODY_BYTES) throw new Error('Request body exceeds size cap');
      chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? '';
    try {
      const origin = `chrome-extension://${this.extensionId}`;
      const preflight = req.method === 'OPTIONS';
      if (!this.started || req.headers.host !== `127.0.0.1:${this.boundPort}`
        || !['/v1/job', '/v1/result', '/v1/close-ack', '/v1/handshake'].includes(path)
        || (preflight ? req.headers.origin !== origin
          : req.headers['x-v2-extension-id'] !== this.extensionId || (req.headers.origin !== undefined && req.headers.origin !== origin))) {
        this.send(res, path, 403, '{}'); return;
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': `chrome-extension://${this.extensionId}`,
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'x-v2-extension-id, x-v2-timestamp, x-v2-nonce, x-v2-signature, content-type',
          'access-control-max-age': '600', 'cache-control': 'no-store', 'vary': 'Origin' });
        res.end(); return;
      }
      if (!((req.method === 'GET' && path === '/v1/job') || (req.method === 'POST' && (path === '/v1/result' || path === '/v1/close-ack' || path === '/v1/handshake')))) {
        this.send(res, path, 403, '{}'); return;
      }
      const length = Number(req.headers['content-length'] ?? 0);
      if (!Number.isFinite(length) || length > MAX_BODY_BYTES) { this.send(res, path, 413, '{}'); return; }
      const raw = await this.body(req);
      const timestamp = String(req.headers['x-v2-timestamp'] ?? '');
      const nonce = String(req.headers['x-v2-nonce'] ?? '');
      const signature = String(req.headers['x-v2-signature'] ?? '');
      const at = Number(timestamp);
      if (!/^\d{13}$/.test(timestamp) || !/^[0-9a-f-]{36}$/i.test(nonce) || !Number.isSafeInteger(at)
        || Math.abs(Date.now() - at) > MAX_CLOCK_SKEW_MS
        || !validSignature(this.secretHex, signature, req.method!, path, timestamp, nonce, raw)) {
        this.send(res, path, 401, '{}'); return;
      }
      for (const [seen, time] of this.nonces) if (Date.now() - time > MAX_CLOCK_SKEW_MS * 2) this.nonces.delete(seen);
      if (this.nonces.has(nonce)) { this.send(res, path, 409, '{}'); return; }
      this.nonces.set(nonce, at);
      if (req.method === 'GET') {
        if ((this.expectedBuildHash || this.expectedCandidateId) && !this.observedHandshake) {
          this.send(res, path, 428, JSON.stringify({ error: 'handshake-required' }));
          return;
        }
        if (this.pending) {
          if (this.pending.deliveries++ === 0) {
            const pending = this.pending;
            clearTimeout(pending.timer);
            pending.timer = setTimeout(() => {
              if (this.pending?.job.requestId === pending.job.requestId) this.pending = null;
              pending.reject(new Error('Extension page request timed out'));
            }, pending.job.timeoutMs + 1500);
          }
          this.send(res, path, 200, JSON.stringify(this.pending.job));
          return;
        }
        if (this.pendingClose) { this.send(res, path, 200, JSON.stringify(this.pendingClose.command)); return; }
        this.send(res, path, 204, '');
        return;
      }
      if (path === '/v1/handshake') {
        const handshake = extensionHandshakeSchema.parse(JSON.parse(raw) as unknown);
        if (handshake.extensionId !== this.extensionId) {
          this.send(res, path, 403, '{}'); return;
        }
        if (this.expectedBuildHash && handshake.buildHash.toLowerCase() !== this.expectedBuildHash.toLowerCase()) {
          this.rejectedHandshake = 'Extension build mismatch; reload the prepared extension manually';
          this.send(res, path, 409, JSON.stringify({ error: 'build-mismatch', expected: this.expectedBuildHash, actual: handshake.buildHash }));
          return;
        }
        if (this.expectedCandidateId && handshake.candidateId !== this.expectedCandidateId) {
          this.rejectedHandshake = 'Extension candidate mismatch; verify the prepared profile manually';
          this.send(res, path, 409, JSON.stringify({ error: 'candidate-mismatch', expected: this.expectedCandidateId, actual: handshake.candidateId }));
          return;
        }
        this.rejectedHandshake = null;
        this.observedHandshake = {
          extensionId: handshake.extensionId,
          buildHash: handshake.buildHash,
          candidateId: handshake.candidateId,
          receivedAt: new Date().toISOString(),
        };
        if (this.pendingHandshake) {
          clearTimeout(this.pendingHandshake.timer);
          this.pendingHandshake.resolve(this.observedHandshake);
          this.pendingHandshake = null;
        }
        const ack: ExtensionHandshakeAck = {
          version: 1,
          status: 'accepted',
          lease: this.lease,
          acceptedAt: new Date().toISOString(),
          expectedBuildHash: this.expectedBuildHash ?? handshake.buildHash,
        };
        this.send(res, path, 200, JSON.stringify(ack));
        return;
      }
      if (path === '/v1/close-ack') {
        const ack = extensionCloseAckSchema.parse(JSON.parse(raw) as unknown);
        if (ack.lease !== this.lease) { this.send(res, path, 409, '{}'); return; }
        const accepted = this.closeResults.get(ack.requestId);
        if (accepted !== undefined) {
          this.send(res, path, accepted === bodyHash(raw) ? 200 : 409, '{}'); return;
        }
        const pendingClose = this.pendingClose;
        if (!pendingClose || ack.requestId !== pendingClose.command.requestId || ack.lease !== pendingClose.command.lease) {
          this.send(res, path, 409, '{}'); return;
        }
        this.pendingClose = null;
        this.closeResults.set(ack.requestId, bodyHash(raw));
        clearTimeout(pendingClose.timer);
        pendingClose.resolve(ack.outcome);
        this.send(res, path, 200, '{}');
        return;
      }
      const result = extensionResultSchema.parse(JSON.parse(raw) as unknown);
      if (result.lease !== this.lease) { this.send(res, path, 409, '{}'); return; }
      const accepted = this.results.get(result.requestId);
      if (accepted !== undefined) {
        this.send(res, path, accepted === bodyHash(raw) ? 200 : 409, '{}'); return;
      }
      const pending = this.pending;
      const jobPage = pending?.job.version === 2 ? pending.job.requestedPage : pending?.job.pageIndex;
      const resultPage = result.version === 2 ? result.requestedPage : result.pageIndex;
      if (!pending || pending.deliveries < 1 || result.requestId !== pending.job.requestId
        || result.storeKey !== pending.job.storeKey || resultPage !== jobPage
        || result.version !== pending.job.version
        || Date.parse(result.capturedAt) > Date.now() + MAX_CLOCK_SKEW_MS) {
        this.send(res, path, 409, '{}'); return;
      }
      this.pending = null;
      this.results.set(result.requestId, bodyHash(raw));
      clearTimeout(pending.timer);
      pending.resolve(result);
      this.send(res, path, 200, '{}');
    } catch {
      if (!res.headersSent) this.send(res, path, 400, '{}');
    }
  }
}
