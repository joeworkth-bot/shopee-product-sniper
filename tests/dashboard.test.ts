import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import test from 'node:test';
import Database from 'better-sqlite3';
import { startDashboard } from '../src/runtime/dashboard.js';
import { supervise } from '../src/runtime/supervisor.js';
import { prepareRuntimeRound } from '../src/runtime/host.js';
import { systemHarness } from './helpers/system-harness.js';

const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms));
async function until(check: () => Promise<boolean>, timeout = 15000) { const end = Date.now() + timeout;
  while (!await check()) { if (Date.now() > end) throw new Error('Dashboard fixture timeout'); await pause(50); } }
async function port() { const server = createServer(); await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  const result = (server.address() as { port: number }).port; await new Promise<void>(ok => server.close(() => ok())); return result; }
function build(root: string) { mkdirSync(join(root, 'assets'), { recursive: true }); writeFileSync(join(root, 'index.html'), '<!doctype html><title>Prepared Dashboard</title>');
  writeFileSync(join(root, 'assets/app.js'), 'console.log("prepared")'); writeFileSync(join(root, 'secret.local.json'), 'NEVER PUBLIC'); }

test('prepared Dashboard serves loopback public assets only, refuses port conflicts and closes cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'v2-dashboard-')); build(root);
  const dashboard = await startDashboard({ root, port: 0 });
  try {
    assert.equal((await fetch(dashboard.address)).status, 200);
    assert.match(await (await fetch(dashboard.address + '/assets/app.js')).text(), /prepared/);
    for (const route of ['/secret.local.json', '/src/files.ts', '/assets/%2e%2e/secret.local.json', '/assets/app.js.map', '/api/v1/status'])
      assert.equal((await fetch(dashboard.address + route)).status, 404);
    assert.equal((await fetch(dashboard.address, { method: 'POST' })).status, 405);
    const foreignHostStatus = await new Promise<number | undefined>((ok, reject) => {
      request(dashboard.address, { headers: { Host: 'attacker.example' } }, response => { response.resume(); ok(response.statusCode); }).on('error', reject).end();
    });
    assert.equal(foreignHostStatus, 400);
    assert.equal((await fetch(dashboard.address, { method: 'HEAD' })).status, 200);
    await assert.rejects(startDashboard({ root, port: Number(new URL(dashboard.address).port) }), /EADDRINUSE/);
    dashboard.assertHealthy();
  } finally { await dashboard.close(); assert.throws(() => dashboard.assertHealthy(), /stopped/);
    assert.equal(dirname(resolve(root)), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); }
});

test('managed Host crash restores prepared UI and authenticated API together; Stop closes both without a new scan', async () => {
  const h = systemHarness(); const root = join(h.directory, 'ui'); build(root);
  const apiPort = await port(), uiPort = await port();
  const slot = { id: '2026-09-25-00', at: Date.parse('2026-09-24T17:00:00Z') };
  const round = prepareRuntimeRound(h.db, h.repos, slot, h.config, h.identity);
  for (const job of h.repos.jobs.listForRound(round.roundId)) h.repos.runtime.setJobStatus(job.jobId, 'complete', '2026-09-25T00:01:00Z');
  h.repos.runtime.setRoundStatus(round.roundId, 'complete', '2026-09-25T00:01:00Z'); h.db.close();
  const options = { stateDir: h.directory, databasePath: h.filename, config: h.config, identity: h.identity, extensionId: 'fixture', secretHex: '0'.repeat(64),
    profileOwnerDir: join(h.directory, 'profile'), legacyDataDir: join(h.directory, 'poc'), api: { port: apiPort, token: h.token, allowedOrigins: [`http://127.0.0.1:${uiPort}`] }, dashboard: { root, port: uiPort } };
  const script = h.writeWorker('dashboard-host.mjs', `import {runRuntimeHost} from ${JSON.stringify(pathToFileURL(resolve('dist/src/runtime/host.js')).href)};
    let stop=false;process.on('message',m=>{if(m?.type==='runtime-stop')stop=true;});
    await runRuntimeHost({...${JSON.stringify(options)},now:()=>new Date('2026-09-25T05:00:00Z')},()=>stop); process.disconnect();`);
  let stop = false; const children: ChildProcess[] = [];
  let childErrors = '';
  const running = supervise({ stateDir: h.directory, hostPath: script, hostArgs: [], maxRestarts: 2, restartDelayMs: 10,
    childFactory: () => { const child = fork(script, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
      child.stderr!.on('data', data => { childErrors += String(data); }); return child; },
    onReady: child => { children.push(child); } }, () => stop);
  void running.catch(() => {});
  const healthy = async () => { try { return (await fetch(`http://127.0.0.1:${uiPort}`)).status === 200 &&
    (await fetch(`http://127.0.0.1:${apiPort}/api/v1/status`, { headers: { authorization: 'Bearer ' + h.token } })).status === 200; } catch { return false; } };
  try {
    await until(healthy); assert.equal(children.length, 1); children[0]!.kill();
    await until(async () => children.length === 2 && await healthy());
    assert.equal((await fetch(`http://127.0.0.1:${apiPort}/api/v1/status`)).status, 401);
    stop = true; await running; assert.equal(children.length, 2);
    assert.equal(await healthy(), false);
    const db = new Database(h.filename, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(db.prepare('SELECT round_id, status FROM rounds').all(), [{ round_id: round.roundId, status: 'complete' }]);
      for (const table of ['attempts', 'observations']) assert.equal((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n, 0);
    } finally { db.close(); }
  } finally { stop = true; try { await running; } catch (error) { throw new Error(childErrors, { cause: error }); } finally { h.cleanup(); } }
});

test('only content-hashed prepared assets are immutable while entry and stable asset names stay fresh',async()=>{
 const root=mkdtempSync(join(tmpdir(),'v2-dashboard-cache-'));build(root);
 writeFileSync(join(root,'assets/index-Dq0ktGqe.js'),'console.log("hashed")');
 writeFileSync(join(root,'assets/index-BipeXY7p.css'),'body{}');
 writeFileSync(join(root,'assets/cyber-overview-v1.webp'),'stable image');
 const dashboard=await startDashboard({root,port:0});try{
  for(const path of ['/assets/index-Dq0ktGqe.js','/assets/index-BipeXY7p.css']){
   for(const method of ['GET','HEAD']){const r=await fetch(dashboard.address+path,{method});assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'public, max-age=31536000, immutable');}}
  for(const path of ['/','/index.html','/assets/app.js','/assets/cyber-overview-v1.webp'])assert.equal((await fetch(dashboard.address+path)).headers.get('cache-control'),'no-store');
 }finally{await dashboard.close();assert.equal(dirname(resolve(root)),resolve(tmpdir()));rmSync(root,{recursive:true,force:true});}
});
