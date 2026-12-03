import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { ownerPid, supervise } from '../src/runtime/supervisor.js';
import { runtimeCommand } from '../src/runtime/launcher.js';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for child process fixture');
    await pause(50);
  }
}

test('real child crash restarts within budget, intentional marker stops without relaunch', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v2-p03-supervisor-'));
  const childScript = path.join(dir, 'host-fixture.mjs');
  writeFileSync(childScript, `const fs = await import('node:fs'); const p = process.argv[2];
    fs.appendFileSync(p, String(process.pid) + '\\n'); setInterval(() => {}, 1000);`);
  const pidsPath = path.join(dir, 'pids.txt');
  let children = 0;
  let secondPid = 0;
  try {
    const promise = supervise({ stateDir: dir, hostPath: childScript, hostArgs: [pidsPath], maxRestarts: 2,
      childFactory: () => spawn(process.execPath, [childScript, pidsPath], { stdio: 'ignore', windowsHide: true }),
      onReady: child => {
        children++;
        if (children === 1) setTimeout(() => child.kill(), 150);
        if (children === 2) secondPid = child.pid ?? 0;
      } });
    await waitFor(() => secondPid > 0 && existsSync(pidsPath) && readFileSync(pidsPath, 'utf8').trim().split('\n').length === 2);
    assert.ok(ownerPid(dir, '.runtime-supervisor-owner.json'));
    writeFileSync(path.join(dir, '.runtime-stop'), 'intentional\n');
    process.kill(secondPid, 'SIGTERM');
    await promise;
    await pause(300);
    assert.equal(children, 2);
    assert.equal(ownerPid(dir, '.runtime-supervisor-owner.json'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('detached supervisor and Host fixture outlive the launcher process on Windows', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v2-p03-detached-'));
  const hostPath = path.join(dir, 'host.mjs');
  const supervisorPath = path.join(dir, 'supervisor.mjs');
  const launcherPath = path.join(dir, 'launcher.mjs');
  const heartbeat = path.join(dir, 'heartbeat.txt');
  const moduleUrl = pathToFileURL(path.resolve('dist/src/runtime/supervisor.js')).href;
  writeFileSync(hostPath, `import { appendFileSync } from 'node:fs';
    process.on('message', raw => { if(raw?.type === 'runtime-stop')process.exit(0); });
    setInterval(() => appendFileSync(${JSON.stringify(heartbeat)}, 'x'), 100);`);
  writeFileSync(supervisorPath, `import { supervise } from ${JSON.stringify(moduleUrl)};
    await supervise({ stateDir: ${JSON.stringify(dir)}, hostPath: ${JSON.stringify(hostPath)}, hostArgs: [] });`);
  writeFileSync(launcherPath, `import { spawn } from 'node:child_process';
    const child = spawn(process.execPath, [${JSON.stringify(supervisorPath)}],
      { detached: true, stdio: 'ignore', windowsHide: true }); child.unref();`);
  try {
    const launcher = spawn(process.execPath, [launcherPath], { stdio: 'ignore', windowsHide: true });
    await new Promise<void>(resolve => launcher.once('exit', () => resolve()));
    await waitFor(() => existsSync(heartbeat) && readFileSync(heartbeat).length >= 2);
    const before = readFileSync(heartbeat).length;
    await pause(250);
    assert.ok(readFileSync(heartbeat).length > before);
    const pid = ownerPid(dir, '.runtime-supervisor-owner.json');
    assert.ok(pid);
    await runtimeCommand(['stop', dir]);
    await waitFor(() => {
      try { return ownerPid(dir, '.runtime-supervisor-owner.json') === null; }
      catch (error) {
        // Removal can race the reader after existsSync; unreadable stays occupied.
        if (error instanceof Error && error.message === 'Unreadable owner lock: .runtime-supervisor-owner.json') return false;
        throw error;
      }
    });
    const stopped = readFileSync(heartbeat).length;
    await pause(300);
    assert.equal(readFileSync(heartbeat).length, stopped);
  } finally {
    const pid = ownerPid(dir, '.runtime-supervisor-owner.json');
    if (pid) process.kill(pid, 'SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stop marker never signals a PID found only in a possibly stale owner file', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v2-p03-stale-owner-'));
  try {
    writeFileSync(path.join(dir, '.runtime-supervisor-owner.json'), JSON.stringify({ pid: process.pid, token: 'stale' }));
    assert.equal(await runtimeCommand(['stop', dir]), 'Stop requested');
    assert.ok(existsSync(path.join(dir, '.runtime-stop')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stop and status reject missing state directory before writing a marker', async () => {
  await assert.rejects(runtimeCommand(['stop']), /exactly one state-dir/);
  await assert.rejects(runtimeCommand(['status']), /exactly one state-dir/);
});

test('exit zero without an intentional marker consumes durable budget and cannot loop through a new supervisor', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v2-zero-fault-'));
  const script = path.join(dir, 'exit-zero.mjs'); writeFileSync(script, 'process.exit(0);');
  let launches = 0;
  try {
    await assert.rejects(supervise({ stateDir: dir, hostPath: script, hostArgs: [], restartDelayMs: 0,
      onReady: () => { launches++; } }), /budget exhausted/);
    assert.equal(launches, 4, 'one initial run plus at most three automatic restarts');
    await assert.rejects(supervise({ stateDir: dir, hostPath: script, hostArgs: [], restartDelayMs: 0,
      onReady: () => { launches++; } }), /paused/);
    assert.equal(launches, 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
