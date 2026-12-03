import { registerContentRoutes } from '../content/routes.js';
import { registerAffiliateRoutes, registerAffiliateUnavailableRoutes, type AffiliateServerHooks } from '../affiliate/routes.js';
import { registerScoutRoutes, registerScoutUnavailableRoutes, type ScoutServerHooks } from '../scout/routes.js';
import {registerStoreRoutes} from './store-routes.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { promisify } from 'node:util';
import { brotliCompress as brotliCompressCb, constants as zlibConstants, gzip as gzipCb } from 'node:zlib';

const brotliCompress = promisify(brotliCompressCb);
const gzipCompress = promisify(gzipCb);
import type { SqliteDatabase } from '../storage/database.js';
import type { Repositories } from '../storage/repositories.js';
import { registerRoutes, type ApiCommands } from './routes.js';
import { assertLoopback, installSecurity } from './security.js';
import type {ContentStore} from '../content/database.js';
import type {ContentService} from '../content/service.js';

export interface ApiServerOptions {
  /** Installed Hosts opt in; standalone/test APIs do not start native services. */
  warmAndroidServices?: boolean;
  /** Real Content owner shutdown cause, evaluated only after workers drain. */
  analyticsShutdownCause?:()=> 'operator'|'maintenance'|'unknown';
  storeWake?:()=>void;
  workspace?:{store:ContentStore;service:ContentService;queue?:import('../android/queue.js').AndroidQueue;recoveryError?:()=>string|null;readiness?:()=>Array<{id:string;ready:boolean;missing:string[]}>;usb?:()=>Promise<Array<{serial:string;connected:boolean}>>};
  contentRoot?: string;
  affiliate?: AffiliateServerHooks;
  scout?: ScoutServerHooks;
  db: SqliteDatabase;
  repos: Repositories;
  token: string;
  allowedOrigins: string[];
  commands: ApiCommands;
  scanState?:()=>{busy:boolean;now?:string;cooldown?:import('../runtime/host.js').ActiveScanCooldown|null};
}

export function createApiServer(options: ApiServerOptions): FastifyInstance {
  const api = Fastify({ logger: false, bodyLimit: 32 * 1024, trustProxy: false });
  installSecurity(api, options.token, options.allowedOrigins);
  api.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'HEAD' || reply.statusCode === 204 || reply.statusCode === 304) return payload;
    if (reply.getHeader('content-encoding')) return payload;
    const contentType = String(reply.getHeader('content-type') ?? '');
    if (contentType.includes('text/event-stream') || contentType.startsWith('video/') || contentType.startsWith('image/')) return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    if (buf.length < 1024) return payload;
    if (!contentType.includes('json') && !contentType.startsWith('text/') && !contentType.includes('javascript') && !contentType.includes('svg')) return payload;
    const accept = String(request.headers['accept-encoding'] ?? '');
    const vary = String(reply.getHeader('vary') ?? '');
    reply.header('Vary', vary && !vary.toLowerCase().includes('accept-encoding') ? `${vary}, Accept-Encoding` : vary || 'Accept-Encoding');
    if (/\bbr\b/i.test(accept)) {
      const out = await brotliCompress(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
      reply.header('Content-Encoding', 'br');
      reply.removeHeader('content-length');
      return out;
    }
    if (/\bgzip\b/i.test(accept)) {
      const out = await gzipCompress(buf, { level: 6 });
      reply.header('Content-Encoding', 'gzip');
      reply.removeHeader('content-length');
      return out;
    }
    return payload;
  });
  if(options.contentRoot) {
    registerContentRoutes(api, options, options.contentRoot);
    registerAffiliateRoutes(api, options, options.contentRoot);
    registerScoutRoutes(api, options, options.contentRoot);
  } else {
    registerAffiliateUnavailableRoutes(api);
    registerScoutUnavailableRoutes(api);
  }
  registerRoutes(api, options);
  registerStoreRoutes(api,options);
  return api;
}

export function listenApi(api: FastifyInstance, options: { host: string; port: number }): Promise<string> {
  assertLoopback(options.host);
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('Invalid API port');
  return api.listen(options);
}
