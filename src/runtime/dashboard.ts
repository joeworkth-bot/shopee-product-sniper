import { createServer, request as httpRequest, type Server } from 'node:http';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';

const contentTypes: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2' };
const COMPRESSIBLE_EXTENSIONS = new Set(['.html', '.js', '.css', '.svg']);
export interface DashboardOptions { root: string; port: number; apiPort?: number; onFailure?: () => void }
export interface Dashboard { address: string; server: Server; assertHealthy(): void; close(): Promise<void> }
export interface DashboardAsset { body: Buffer; type: string; br?: Buffer; gzip?: Buffer }

/** Serve only prepared public entry/assets, loaded once; never browse the repository. */
export function dashboardAssets(root: string): Map<string, DashboardAsset> {
  const base = resolve(root);
  const files = new Map<string, DashboardAsset>();
  let bytes = 0;
  if (!lstatSync(base).isDirectory() || lstatSync(base).isSymbolicLink()) throw new Error('Invalid Dashboard build root');
  const add = (relative: string, type: string, extension: string) => {
    const filename = join(base, relative);
    if (extension === '.png' && existsSync(filename.slice(0, -4) + '.webp')) return;
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) throw new Error('Invalid Dashboard build asset');
    const body = readFileSync(filename); bytes += body.length;
    if (bytes > 32 * 1024 * 1024) throw new Error('Dashboard build exceeds size limit');
    const entry: DashboardAsset = { body, type };
    if (COMPRESSIBLE_EXTENSIONS.has(extension) && body.length >= 512) {
      entry.br = brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } });
      entry.gzip = gzipSync(body, { level: 6 });
    }
    files.set('/' + relative.replaceAll('\\', '/'), entry);
  };
  add('index.html', 'text/html; charset=utf-8', '.html');
  const walk = (relative: string) => {
    const folder = join(base, relative);
    if (lstatSync(folder).isSymbolicLink()) throw new Error('Linked Dashboard assets rejected');
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('Linked Dashboard asset rejected');
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(entry.name)) throw new Error('Invalid Dashboard asset name');
      const child = relative + '/' + entry.name;
      if (entry.isDirectory()) walk(child);
      else {
        const dot = entry.name.lastIndexOf('.');
        const extension = dot >= 0 ? entry.name.slice(dot).toLowerCase() : '';
        if (contentTypes[extension]) add(child, contentTypes[extension], extension);
      }
    }
  };
  walk('assets');
  return files;
}

export async function startDashboard(options: DashboardOptions): Promise<Dashboard> {
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('Invalid Dashboard port');
  const assets = dashboardAssets(options.root);
  const apiPort = options.apiPort !== undefined && Number.isInteger(options.apiPort) && options.apiPort > 0 ? options.apiPort : undefined;
  let closing = false, failed = false;
  const server = createServer((request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    let pathname: string;
    try {
      const host = new URL('http://' + (request.headers.host ?? ''));
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname) || host.username || host.password) throw new Error('Host');
      pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname);
    } catch { response.writeHead(400).end(); return; }
    if (apiPort && (pathname === '/api' || pathname.startsWith('/api/'))) {
      const headers = { ...request.headers, host: `127.0.0.1:${apiPort}` };
      const proxyReq = httpRequest({ hostname: '127.0.0.1', port: apiPort, path: request.url ?? '/', method: request.method, headers }, proxyRes => {
        response.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(response);
      });
      proxyReq.setTimeout(0);
      proxyReq.on('error', () => { if (!response.headersSent) response.writeHead(502).end(); else response.destroy(); });
      response.on('close', () => { if (!proxyReq.destroyed) proxyReq.destroy(); });
      request.pipe(proxyReq);
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
    const asset = assets.get(pathname === '/' ? '/index.html' : pathname);
    if (!asset) { response.writeHead(404).end(); return; }
    const accept = String(request.headers['accept-encoding'] ?? '');
    let encodedBody = asset.body, encoding: 'br' | 'gzip' | undefined;
    if (asset.br && /\bbr\b/i.test(accept)) { encodedBody = asset.br; encoding = 'br'; }
    else if (asset.gzip && /\bgzip\b/i.test(accept)) { encodedBody = asset.gzip; encoding = 'gzip'; }
    const isHashedImmutable = /^\/assets\/.+-[A-Za-z0-9_-]{8}\.(?:js|css|webp|svg|woff2)$/.test(pathname);
    response.writeHead(200, {
      'Content-Type': asset.type,
      'Content-Length': encodedBody.length,
      ...(encoding ? { 'Content-Encoding': encoding } : {}),
      ...(asset.br || asset.gzip ? { Vary: 'Accept-Encoding' } : {}),
      'Cache-Control': isHashedImmutable ? 'public, max-age=31536000, immutable' : 'no-store',
    });
    response.end(request.method === 'HEAD' ? undefined : encodedBody);
  });
  server.on('error', () => { failed = true; if (!closing) options.onFailure?.(); });
  server.on('close', () => { if (!closing) { failed = true; options.onFailure?.(); } });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(options.port, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Dashboard listener unavailable');
  return { address: `http://127.0.0.1:${address.port}`, server,
    assertHealthy() { if (failed || !server.listening) throw new Error('Dashboard listener stopped'); },
    async close() {
      closing = true;
      if (!server.listening) return;
      await new Promise<void>((ok, fail) => { server.close(error => error ? fail(error) : ok()); server.closeAllConnections(); });
    } };
}
