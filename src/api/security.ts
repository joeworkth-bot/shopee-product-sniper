import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

function scopedSecret(apiToken: string): Buffer {
  return createHmac('sha256', apiToken).update('v2-scoped-token-v1').digest();
}

export function createScopedToken(apiToken: string, scope: string, ttlSeconds = 300): { token: string; expiresAt: string } {
  const exp = Math.floor(Date.now() / 1000) + Math.max(10, Math.floor(ttlSeconds));
  const payload = Buffer.from(JSON.stringify({ scope, exp })).toString('base64url');
  const sig = createHmac('sha256', scopedSecret(apiToken)).update(payload).digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt: new Date(exp * 1000).toISOString() };
}

export function verifyScopedToken(apiToken: string, expectedScope: string, token: string | undefined): boolean {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return false;
  const payload = token.slice(0, dot), sig = token.slice(dot + 1);
  const expectedSig = createHmac('sha256', scopedSecret(apiToken)).update(payload).digest();
  let suppliedSig: Buffer;
  try { suppliedSig = Buffer.from(sig, 'base64url'); } catch { return false; }
  if (suppliedSig.length !== expectedSig.length || !timingSafeEqual(suppliedSig, expectedSig)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { scope?: unknown; exp?: unknown };
    return parsed.scope === expectedScope && typeof parsed.exp === 'number' && parsed.exp >= Math.floor(Date.now() / 1000);
  } catch { return false; }
}

export function assertLoopback(host: string): void {
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('API must bind to loopback');
}

function matchesToken(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function installSecurity(api: FastifyInstance, token: string, allowedOrigins: string[]): void {
  if (token.length < 32) throw new Error('API token must be at least 32 characters');
  const origins = new Set(allowedOrigins);
  api.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host;
    if (host && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host)) {
      reply.code(403).send({ error: 'forbidden' }); return;
    }
    const address = request.raw.socket.remoteAddress;
    if (address && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) {
      reply.code(403).send({ error: 'forbidden' }); return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && !origins.has(origin)) {
      reply.code(403).send({ error: 'forbidden' }); return;
    }
    if (origin) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, Range');
      reply.header('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, Content-Length, ETag');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      if (request.method === 'OPTIONS') { reply.header('Access-Control-Max-Age', '300'); reply.code(204).send(); return; }
    }
    if (matchesToken(request.headers.authorization, token)) return;
    if (request.method === 'GET') {
      const reqUrl = new URL(request.url, 'http://127.0.0.1');
      const mediaMatch = /^\/api\/v1\/content\/assets\/([^/]+)\/media$/.exec(reqUrl.pathname);
      if (mediaMatch && verifyScopedToken(token, 'media:' + decodeURIComponent(mediaMatch[1]!), reqUrl.searchParams.get('mt') ?? undefined)) return;
      if (reqUrl.pathname === '/api/v1/events/versions' && verifyScopedToken(token, 'events:versions', reqUrl.searchParams.get('et') ?? undefined)) return;
    }
    reply.code(401).send({ error: 'unauthorized' });
  });
}
