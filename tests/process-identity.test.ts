import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { acquireLock, verifiedOwnerPid } from '../src/files.js';
import { changeWindowsOwner, ownerState, processIdentity } from '../src/process-identity.js';

const clean = (dir: string) => { assert.equal(dirname(resolve(dir)), resolve(tmpdir())); rmSync(dir, { recursive: true, force: true }); };
const age = (file: string) => utimesSync(file, new Date(0), new Date(0));
test('creation identity distinguishes recycled PID and legacy records, and unknown/malformed identity stays occupied', () => {
  const record = { pid: 123, processGeneration: '638000000000000001' };
  assert.equal(ownerState(record, () => ({ state: 'alive', generation: '638000000000000002' })), 'stale');
  assert.equal(ownerState(record, () => ({ state: 'unknown' })), 'unknown');
  assert.equal(ownerState({ ...record, processGeneration: '' }, () => ({ state: 'alive', generation: '638000000000000002' })), 'unknown');
  assert.equal(ownerState({ pid: 123, createdAt: '2026-09-27T00:00:00Z' }, () => ({ state: 'alive', generation: '638000000000000002', startedAt: '2026-09-30T00:00:00Z' })), 'stale');
  assert.equal(ownerState({ pid: 123 }, () => ({ state: 'alive', generation: '638000000000000002' })), 'live');
});

test('native ownership reclaims a proven recycled legacy PID, preserves malformed/live records and exact release token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-generation-')); const file = join(dir, 'owner.json');
  try {
    assert.equal(processIdentity(process.pid).state, 'alive');
    writeFileSync(file, JSON.stringify({ pid: process.pid, createdAt: '2000-01-01T00:00:00Z', token: 'legacy' })); age(file);
    if (process.platform === 'win32') {
      assert.equal(verifiedOwnerPid(dir, 'owner.json'), null);
      const release = acquireLock(dir, 'owner.json');
      const owner = JSON.parse(readFileSync(file, 'utf8'));
      assert.ok(owner.processGeneration); assert.equal(verifiedOwnerPid(dir, 'owner.json'), process.pid);
      age(file); assert.throws(() => acquireLock(dir, 'owner.json'), /owned/);
      writeFileSync(file, JSON.stringify({ ...owner, token: 'replacement' })); release();
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, 'replacement');
    }
    writeFileSync(file, JSON.stringify({ pid: process.pid, token: 'valid', processGeneration: '' })); age(file);
    const before = readFileSync(file, 'utf8'); assert.throws(() => acquireLock(dir, 'owner.json'), /owned|identity/);
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally { clean(dir); }
});

test('concurrent reclaimers have one owner and a killed owner can be reclaimed without a stranded mutex', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-reclaim-race-')); const script = join(dir, 'child.mjs');
  const module = pathToFileURL(resolve('dist/src/files.js')).href;
  writeFileSync(script, `import {acquireLock} from ${JSON.stringify(module)};
    process.on('message', m=>{if(m==='go'){try{const release=acquireLock(process.argv[2],'owner.json');process.send({won:true,pid:process.pid});
      process.on('message',m=>{if(m==='release'){release();process.exit(0);}});
    }catch{process.send({won:false});process.exit(0);}}});process.send({ready:true});`);
  const children: ChildProcess[] = [];
  try {
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: 2147483647, createdAt: '2000-01-01T00:00:00Z' })); age(join(dir, 'owner.json'));
    const ready: Promise<void>[] = [], outcomes: Promise<{ won: boolean; pid?: number }>[] = [];
    for (let i = 0; i < 8; i++) {
      const child = fork(script, [dir], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); children.push(child);
      ready.push(new Promise(ok => child.on('message', (m: { ready?: boolean }) => { if (m.ready) ok(); })));
      outcomes.push(new Promise((ok, fail) => { const timer = setTimeout(() => fail(new Error('Race fixture timeout')), 10000);
        child.on('message', (m: { won?: boolean; pid?: number }) => { if (m.won !== undefined) { clearTimeout(timer); ok(m as { won: boolean; pid?: number }); } }); }));
    }
    await Promise.all(ready); children.forEach(child => child.send('go'));
    const results = await Promise.all(outcomes); const winners = results.filter(result => result.won);
    assert.equal(winners.length, 1); assert.equal(verifiedOwnerPid(dir, 'owner.json'), winners[0]!.pid);
    const winner = children.find(child => child.pid === winners[0]!.pid)!;
    const exited = new Promise<void>(ok => winner.once('close', () => ok())); winner.kill(); await exited;
    age(join(dir, 'owner.json')); const release = acquireLock(dir, 'owner.json'); release();
    assert.equal(verifiedOwnerPid(dir, 'owner.json'), null);
  } finally { await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() :
    new Promise<void>(ok => { child.once('close', () => ok()); child.kill(); }))); clean(dir); }
});

test('changeWindowsOwner rolls back its own token on acquire timeout/error but never on occupied', () => {
  const calls: Array<{ action: string; path: string; pid: number; token: string }> = [];
  const fakeTimeout = ((_cmd: unknown, _args: unknown, opts: { input?: string }) => {
    const req = JSON.parse(String(opts?.input ?? '{}')) as { action: string; path: string; pid: number; token: string };
    calls.push(req);
    return req.action === 'acquire'
      ? { status: null, error: new Error('ETIMEDOUT'), stdout: '' }
      : { status: 0, error: undefined, stdout: '{"ok":true}' };
  }) as unknown as typeof import('node:child_process').spawnSync;
  assert.throws(() => changeWindowsOwner('acquire', 'C:\\tmp\\a.owner.json', 'tok-1', fakeTimeout), /Owner identity\/transaction unavailable/);
  assert.deepEqual(calls.map(c => [c.action, c.token]), [['acquire', 'tok-1'], ['release', 'tok-1']]);

  calls.length = 0;
  const fakeOccupied = ((_cmd: unknown, _args: unknown, opts: { input?: string }) => {
    calls.push(JSON.parse(String(opts?.input ?? '{}')));
    return { status: 0, error: undefined, stdout: '{"ok":false,"reason":"occupied"}' };
  }) as unknown as typeof import('node:child_process').spawnSync;
  assert.throws(() => changeWindowsOwner('acquire', 'C:\\tmp\\a.owner.json', 'tok-2', fakeOccupied), /Already owned by live or unverified process/);
  assert.deepEqual(calls.map(c => [c.action, c.token]), [['acquire', 'tok-2']]);
});
