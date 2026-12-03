import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { windowsRpc, windowsShell, nativeGuardianPath, launchWindowsSupervisor, collectWindowsJson } from '../src/runtime/windows-process.js';
import { prepareAutostartInstallation, refreshAutostartInstallation, type AutostartSettings } from '../src/runtime/autostart.js';
import { RestartLedger, readWatchdogState } from '../src/runtime/watchdog-state.js';
import { runtimeCommand, computeRuntimeSourceHash } from '../src/runtime/launcher.js';
import { ownerPid, publishRuntimeStatus } from '../src/runtime/supervisor.js';
import { configSchema } from '../src/contracts.js';
import { CANDIDATE_ID, computeExtensionBuildHash, hashConfig, hashPolicy } from '../src/host.js';
import { currentSlotAfterWake } from '../src/runtime/scheduler.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { backupFixture } from './backup-fixture.js';
import { createServer } from 'node:net';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean, timeout = 20_000): Promise<void> {
  const end = Date.now() + timeout; while (!check()) { if (Date.now() > end) throw new Error('Native fixture timeout'); await delay(50); }
}
const psString = (value: string) => "'" + value.replaceAll("'", "''") + "'";
/** An uncertain snapshot is still occupied; drain must later prove every owner absent. */
function ownersDrained(dir:string,files:string[]):boolean {
  try{return files.every(file=>!ownerPid(dir,file));}
  catch(e){if(e instanceof Error&&e.message.startsWith('Unreadable owner lock:'))return false;throw e;}
}

test('held native heartbeat reader permits publication and transient publication failures are nonfatal',
  { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-heartbeat-share-'));
  const status = join(dir, 'autostart-status.local.json'), held = join(dir, 'held'), release = join(dir, 'release');
  const result = join(dir, 'read.json'), script = join(dir, 'read.ps1');
  assert.equal(publishRuntimeStatus(dir, { generation: 1 }), true);
  writeFileSync(script, `$ErrorActionPreference='Stop'
    [Reflection.Assembly]::LoadFile(${psString(nativeGuardianPath())}) | Out-Null
    $stream=[V2Native]::OpenHeartbeat(${psString(status)})
    try {
      [IO.File]::WriteAllText(${psString(held)},'ready')
      $deadline=[DateTime]::UtcNow.AddSeconds(15)
      while(-not [IO.File]::Exists(${psString(release)})) {
        if([DateTime]::UtcNow -gt $deadline){throw 'Fixture release timeout'}
        Start-Sleep -Milliseconds 20
      }
      $reader=New-Object IO.StreamReader($stream)
      [IO.File]::WriteAllText(${psString(result)},$reader.ReadToEnd())
    } finally {$stream.Dispose()}`);
  const reader = spawn(windowsShell(), ['-NoProfile', '-NonInteractive', '-File', script],
    { windowsHide: true, stdio: 'ignore' });
  try {
    await until(() => existsSync(held));
    for (let generation = 2; generation <= 25; generation++) assert.equal(publishRuntimeStatus(dir, { generation }), true);
    writeFileSync(release, 'release'); await until(() => reader.exitCode !== null);
    assert.equal(reader.exitCode, 0);
    assert.deepEqual(JSON.parse(readFileSync(result, 'utf8')), { generation: 25 });
    assert.deepEqual(JSON.parse(readFileSync(status, 'utf8')), { generation: 25 });
    assert.equal(publishRuntimeStatus(join(dir, 'absent-directory'), { generation: 26 }), false);
  } finally { reader.kill(); await delay(200); rmSync(dir, { recursive: true, force: true }); }
});

test('native heartbeat policy bounds unreadable snapshots and preserves owner, stale, startup and resume fencing',
  { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-heartbeat-policy-'));
  const status = join(dir, 'status.json'), script = join(dir, 'policy.ps1');
  writeFileSync(script, `$ErrorActionPreference='Stop'
    [Reflection.Assembly]::LoadFile(${psString(nativeGuardianPath())}) | Out-Null
    $path=${psString(status)}; $now=[DateTime]::UtcNow
    function Write-Heartbeat([int]$owner=17) {
      [IO.File]::WriteAllText($path,(@{supervisorPid=$owner;supervisorHeartbeatAt=$now.ToString('o')} | ConvertTo-Json -Compress))
    }
    function Warm-Watch {
      Write-Heartbeat
      $watch=New-Object 'V2Native+HeartbeatWatch' -ArgumentList ([uint32]17)
      for($tick=1000;$tick -le 121000;$tick+=1000){if($watch.Check($path,$tick,$now)){throw 'Healthy heartbeat rejected'}}
      return $watch
    }
    foreach($kind in @('missing','malformed')) {
      $watch=Warm-Watch
      if($kind -eq 'missing'){[IO.File]::Delete($path)}else{[IO.File]::WriteAllText($path,'{broken')}
      for($tick=122000;$tick -le 180000;$tick+=1000){if($watch.Check($path,$tick,$now)){throw 'Read grace shortened'}}
      if($watch.Check($path,181001,$now) -ne 'heartbeat-unreadable'){throw 'Unreadable deadline extended'}
    }
    $watch=Warm-Watch
    [IO.File]::WriteAllText($path,'{broken')
    if($watch.Check($path,122000,$now)){throw 'Transient malformed snapshot terminated runtime'}
    Write-Heartbeat
    if($watch.Check($path,123000,$now)){throw 'Recovered snapshot rejected'}
    Write-Heartbeat 18
    if($watch.Check($path,124000,$now) -ne 'heartbeat-owner-mismatch'){throw 'Wrong owner accepted'}
    $watch=Warm-Watch
    if($watch.Check($path,122000,$now.AddSeconds(61)) -ne 'heartbeat-timeout'){throw 'Stale heartbeat accepted'}
    $watch=Warm-Watch
    [IO.File]::Delete($path)
    if($watch.Check($path,300000,$now)){throw 'Sleep gap received no grace'}
    for($tick=301000;$tick -lt 420000;$tick+=1000){if($watch.Check($path,$tick,$now)){throw 'Resume grace shortened'}}
    if($watch.Check($path,420000,$now) -ne 'heartbeat-unreadable'){throw 'Resume deadline extended'}
    $watch=New-Object 'V2Native+HeartbeatWatch' -ArgumentList ([uint32]17)
    for($tick=1000;$tick -lt 120000;$tick+=1000){if($watch.Check($path,$tick,$now)){throw 'Startup grace shortened'}}
    if($watch.Check($path,120000,$now) -ne 'heartbeat-unreadable'){throw 'Startup deadline extended'}
    '{"allBoundaries":true}'`);
  const child = spawn(windowsShell(), ['-NoProfile', '-NonInteractive', '-File', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  try { assert.deepEqual(await collectWindowsJson(child, 'Native heartbeat policy'), { allBoundaries: true }); }
  finally { child.kill(); rmSync(dir, { recursive: true, force: true }); }
});

test('native guardian survives concurrent heartbeat publication and a transient corrupt snapshot beyond production grace',
  { skip: process.platform !== 'win32', timeout: 155_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-heartbeat-live-'));
  const entry = join(dir, 'writer.mjs'), failure = join(dir, 'write-error.json');
  const module = pathToFileURL(resolve('dist/src/runtime/supervisor.js')).href;
  writeFileSync(entry, `import fs from 'node:fs';import{publishRuntimeStatus}from${JSON.stringify(module)};
    const directory=${JSON.stringify(dir)};const start=Date.now();let writes=0;
    const timer=setInterval(()=>{try{const elapsed=Date.now()-start;
      if(elapsed>=123000&&elapsed<125000){publishRuntimeStatus(directory,{});return;}
      if(!publishRuntimeStatus(directory,{supervisorPid:process.pid,supervisorHeartbeatAt:new Date().toISOString(),pad:'x'.repeat(64000)}))throw new Error('Heartbeat publication failed');writes++;
    }catch(error){fs.writeFileSync(${JSON.stringify(failure)},JSON.stringify({code:error.code,writes}));process.exit(1)}},1);
    setTimeout(()=>{clearInterval(timer);process.exit(0)},130000);`);
  const guardian = launchWindowsSupervisor(process.execPath, [entry], dir);
  try {
    await until(() => guardian.exitCode !== null, 145_000);
    assert.equal(existsSync(failure), false, 'shared native reader must permit heartbeat publication');
    assert.equal(guardian.exitCode, 0, 'a temporary unreadable snapshot must recover within the existing timeout');
  } finally { guardian.kill(); await delay(300); rmSync(dir, { recursive: true, force: true }); }
});
test('RPC waits for close and decodes delayed split UTF-8 output completely', async () => {
  const child = spawn(process.execPath, ['-e', `const b=Buffer.from(JSON.stringify({text:'พร้อมใช้งาน',payload:'x'.repeat(100000)}));
    process.stdout.write(b.subarray(0,10));setTimeout(()=>process.stdout.end(b.subarray(10)),20);`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const result = await collectWindowsJson<{ text: string; payload: string }>(child, 'Synthetic RPC');
  assert.equal(result.text, 'พร้อมใช้งาน'); assert.equal(result.payload.length, 100000); assert.notEqual(child.exitCode, null);
});
test('interrupted owned installation resumes missing secret/Task and preserves enabled Task and ciphertext on retry',
  { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-install-repair-'));
  const settings: AutostartSettings = { version: 1, installationId: randomUUID(), taskName: 'ShopeeSniperV2-test-' + randomUUID(),
    userSid: (await windowsRpc<{ sid: string }>('autostart', { action: 'principal' })).sid,
    rootDir: process.cwd(), nodePath: process.execPath, entryPath: join(dir, 'unused.mjs'), stateDir: dir,
    configPath: join(dir, 'config.json'), identityPath: join(dir, 'identity.json'), secretPath: join(dir, 'secret.bin'),
    chromePath: process.execPath, chromeDataDir: dir, chromeProfile: 'Profile 2', extensionId: 'a'.repeat(32),
    sourceHash: 'b'.repeat(64), runtimeBuildHash: 'c'.repeat(64) };
  const payload = { taskName: settings.taskName, installationId: settings.installationId };
  const environment = { V2_API_TOKEN: 'synthetic-' + randomUUID() };
  writeFileSync(join(dir, 'autostart.local.json'), JSON.stringify(settings)); // Simulated power loss after durable intent.
  try {
    assert.equal((await prepareAutostartInstallation(settings, environment)).enabled, false);
    const sealed = readFileSync(settings.secretPath);
    await windowsRpc('autostart', { action: 'enable', ...payload });
    assert.equal((await prepareAutostartInstallation(settings, environment)).enabled, true);
    assert.deepEqual(readFileSync(settings.secretPath), sealed);
    assert.deepEqual(await windowsRpc('autostart', { action: 'unseal', path: settings.secretPath }), environment);
  } finally { await windowsRpc('autostart', { action: 'delete-fixture', ...payload }); rmSync(dir, { recursive: true, force: true }); }
});
test('actual CurrentUser DPAPI ciphertext uses private DACL and roundtrips without arguments', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-dpapi-')); const file = join(dir, 'sealed.bin');
  const environment = { V2_API_TOKEN: 'synthetic-test-token-' + randomUUID(), V2_EXTENSION_SECRET_HEX: '3'.repeat(64),
    V2_PROFILE_OWNER_DIR: join(dir, 'โปรไฟล์ทดสอบ') };
  try {
    await windowsRpc('autostart', { action: 'seal', path: file, environment });
    assert.equal(readFileSync(file).includes(Buffer.from(environment.V2_API_TOKEN)), false);
    assert.deepEqual(await windowsRpc('autostart', { action: 'unseal', path: file }), environment);
    assert.deepEqual(await windowsRpc('autostart', { action: 'acl', path: file }), { private: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refresh rejects wrong root, missing or enabled Task and failed candidate validation without mutating installation or latches',
  { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-refresh-task-'));
  const settings: AutostartSettings = { version: 1, installationId: randomUUID(), taskName: 'ShopeeSniperV2-test-' + randomUUID(),
    userSid: (await windowsRpc<{ sid: string }>('autostart', { action: 'principal' })).sid,
    rootDir: process.cwd(), nodePath: process.execPath, entryPath: join(dir, 'unused.mjs'), stateDir: dir,
    configPath: join(dir, 'absent-config.json'), identityPath: join(dir, 'identity.json'), secretPath: join(dir, 'secret.bin'),
    chromePath: process.execPath, chromeDataDir: dir, chromeProfile: 'Profile 2', extensionId: 'a'.repeat(32),
    sourceHash: 'b'.repeat(64), runtimeBuildHash: 'c'.repeat(64) };
  const payload = { taskName: settings.taskName, installationId: settings.installationId };
  writeFileSync(join(dir, 'autostart.local.json'), JSON.stringify(settings));
  writeFileSync(join(dir, '.runtime-stop'), 'operator-stop');
  new RestartLedger(dir).finish('restart-budget-exhausted');
  const protectedFiles = ['autostart.local.json', '.runtime-stop', 'watchdog-state.local.json'];
  const before = protectedFiles.map(name => readFileSync(join(dir, name)));
  const unchanged = () => protectedFiles.forEach((name, index) => assert.deepEqual(readFileSync(join(dir, name)), before[index]));
  let installed = false;
  try {
    await assert.rejects(refreshAutostartInstallation(dir, { ...settings, stateDir: join(dir, 'other') }), /directory mismatch/); unchanged();
    await assert.rejects(refreshAutostartInstallation(dir, settings), /Disable the installed Task/); unchanged();
    await prepareAutostartInstallation(settings, { V2_API_TOKEN: 'synthetic-' + randomUUID() }); installed = true;
    await windowsRpc('autostart', { action: 'enable', ...payload });
    await assert.rejects(refreshAutostartInstallation(dir, settings), /Disable the installed Task/); unchanged();
    await windowsRpc('autostart', { action: 'disable', ...payload });
    await assert.rejects(refreshAutostartInstallation(dir, settings), /ENOENT/); unchanged();
    assert.equal(existsSync(join(dir, '.runtime-start-owner.json')), false);
  } finally {
    if (installed) await windowsRpc('autostart', { action: 'delete-fixture', ...payload });
    rmSync(dir, { recursive: true, force: true });
  }
});
test('native Job closes managed Host/Worker on supervisor and guardian death while Chrome/restore fixtures survive',
  { skip: process.platform !== 'win32' }, async () => {
  for (const death of ['supervisor', 'guardian']) {
    const dir = mkdtempSync(join(tmpdir(), 'v2-job-' + death + '-')); const receipt = join(dir, 'pids.json');
    const loop = join(dir, 'loop.mjs'); const supervisor = join(dir, 'supervisor.mjs');
    const nativeModule = pathToFileURL(resolve('dist/src/runtime/windows-process.js')).href;
    writeFileSync(loop, "import {writeFileSync} from 'node:fs'; if(process.argv[2])writeFileSync(process.argv[2],String(process.pid)); setInterval(()=>{},1000);");
    writeFileSync(supervisor, `import {spawn} from 'node:child_process'; import {writeFileSync,existsSync,readFileSync} from 'node:fs';
      import {launchOutsideJobSync} from ${JSON.stringify(nativeModule)};
      const host=spawn(process.execPath,[${JSON.stringify(loop)}],{stdio:'ignore',windowsHide:true});
      const worker=spawn(process.execPath,[${JSON.stringify(loop)}],{stdio:'ignore',windowsHide:true});
      const chrome=launchOutsideJobSync(process.execPath,[${JSON.stringify(loop)}]);
      const restore=launchOutsideJobSync(process.execPath,[${JSON.stringify(loop)}]);
      writeFileSync(${JSON.stringify(receipt)},JSON.stringify({supervisor:process.pid,host:host.pid,worker:worker.pid,chrome,restore}));
      setInterval(()=>writeFileSync(${JSON.stringify(join(dir, 'autostart-status.local.json'))},JSON.stringify({supervisorPid:process.pid,supervisorHeartbeatAt:new Date().toISOString()})),200);`);
    const guardian = launchWindowsSupervisor(process.execPath, [supervisor], dir);
    let pids: Record<string, number> | undefined;
    try {
      await until(() => existsSync(receipt)); pids = JSON.parse(readFileSync(receipt, 'utf8')) as Record<string, number>;
      if (death === 'supervisor') process.kill(pids.supervisor!); else guardian.kill();
      await until(() => !alive(pids!.supervisor!) && !alive(pids!.host!) && !alive(pids!.worker!));
      assert.equal(alive(pids.chrome!), true); assert.equal(alive(pids.restore!), true);
    } finally {
      guardian.kill(); if (pids) for (const pid of Object.values(pids)) if (alive(pid)) process.kill(pid);
      await delay(300); rmSync(dir, { recursive: true, force: true });
    }
  }
});
test('actual current-user Task is disabled at install, indefinite, IgnoreNew and follows native supervisor lifetime',
  { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-task-')); const script = join(dir, 'entry.mjs');
  const taskName = 'ShopeeSniperV2-test-' + randomUUID(), installationId = randomUUID();
  const payload = { taskName, installationId };
  const marker = join(dir, 'starts.txt');
  writeFileSync(script, `import {appendFileSync,writeFileSync,existsSync} from 'node:fs';
    appendFileSync(${JSON.stringify(marker)},String(process.pid)+'\\n');
    setInterval(()=>{if(existsSync(${JSON.stringify(join(dir, '.runtime-stop'))}))process.exit(0);
      writeFileSync(${JSON.stringify(join(dir, 'autostart-status.local.json'))},JSON.stringify({supervisorPid:process.pid,supervisorHeartbeatAt:new Date().toISOString()}));},200);`);
  writeFileSync(join(dir, 'autostart.local.json'), JSON.stringify({ nodePath: process.execPath, entryPath: script, rootDir: process.cwd() }));
  const argumentsText = '--task "' + dir + '"';
  let installed = false;
  try {
    const status = await windowsRpc<Record<string, unknown>>('autostart', { action: 'install', ...payload, shellPath: nativeGuardianPath(), arguments: argumentsText, rootDir: process.cwd() });
    installed = true; assert.equal(status.enabled, false); assert.equal(status.executionTimeLimit, 'PT0S');
    assert.equal(status.multipleInstances, 2); assert.equal(status.logonType, 3); assert.equal(status.triggerCount, 3);
    assert.match(String(status.xml), /PT30S/); assert.match(String(status.xml), /PT5M/); assert.match(String(status.xml), /SessionUnlock/);
    await windowsRpc('autostart', { action: 'enable', ...payload });
    await windowsRpc('autostart', { action: 'run', ...payload }); await until(() => existsSync(marker));
    await windowsRpc('autostart', { action: 'run', ...payload });
    assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1);
    const running = await windowsRpc<Record<string, unknown>>('autostart', { action: 'status', ...payload }); assert.equal(running.state, 4);
    writeFileSync(join(dir, '.runtime-stop'), 'intentional');
    const pid = Number(readFileSync(marker, 'utf8').trim()); await until(() => !alive(pid));
  } finally {
    writeFileSync(join(dir, '.runtime-stop'), 'cleanup');
    if (installed) { await delay(1000); await windowsRpc('autostart', { action: 'delete-fixture', ...payload }); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native Host crash/hang fences its orphan Worker before starting the next Host',
  { skip: process.platform !== 'win32' }, async () => {
  for (const failure of ['crash', 'hang']) {
    const dir = mkdtempSync(join(tmpdir(), 'v2-host-' + failure + '-'));
    const marker = join(dir, 'recovered.json'); const workerPid = join(dir, 'worker.txt');
    const worker = join(dir, 'worker.mjs'), host = join(dir, 'host.mjs'), supervisor = join(dir, 'supervisor.mjs');
    writeFileSync(worker, `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(workerPid)},String(process.pid));setInterval(()=>{},1000);`);
    writeFileSync(host, `import {spawn} from 'node:child_process';import {existsSync,writeFileSync} from 'node:fs';
      const first=!existsSync(${JSON.stringify(join(dir, 'first.txt'))});
      if(first){writeFileSync(${JSON.stringify(join(dir, 'first.txt'))},'first');spawn(process.execPath,[${JSON.stringify(worker)}],{stdio:'ignore',windowsHide:true});
        if(${JSON.stringify(failure)}==='crash')setTimeout(()=>process.exit(1),300);}
      else {const beat=()=>process.send({type:'runtime-heartbeat',pid:process.pid,token:process.env.V2_HEARTBEAT_TOKEN,state:'idle'});beat();setInterval(beat,50);}
      process.on('message',raw=>{if(raw.type==='runtime-stop')process.exit(0);});setInterval(()=>{},1000);`);
    const module = pathToFileURL(resolve('dist/src/runtime/supervisor.js')).href;
    writeFileSync(supervisor, `import {supervise} from ${JSON.stringify(module)};import {readFileSync,writeFileSync}from'node:fs';
      let launches=0;await supervise({stateDir:${JSON.stringify(dir)},hostPath:${JSON.stringify(host)},hostArgs:[],
        startupGraceMs:1000,heartbeatTimeoutMs:200,shutdownGraceMs:100,pollMs:50,restartDelayMs:0,
        onReady:()=>{if(++launches===2){const pid=Number(readFileSync(${JSON.stringify(workerPid)},'utf8'));let orphanAlive=false;try{process.kill(pid,0);orphanAlive=true;}catch{}
          writeFileSync(${JSON.stringify(marker)},JSON.stringify({launches,orphanAlive}));setTimeout(()=>writeFileSync(${JSON.stringify(join(dir, '.runtime-stop'))},'intentional'),500);}}});`);
    const guardian = launchWindowsSupervisor(process.execPath, [supervisor], dir);
    try {
      await until(() => existsSync(marker)); const result = JSON.parse(readFileSync(marker, 'utf8'));
      assert.equal(result.launches, 2); assert.equal(result.orphanAlive, false);
      await until(() => guardian.exitCode !== null);
      assert.equal(guardian.exitCode, 0);
    } finally { guardian.kill(); await delay(300); rmSync(dir, { recursive: true, force: true }); }
  }
});
test('native guardian terminates a hung supervisor with production grace and the next native run charges durable budget',
  { skip: process.platform !== 'win32', timeout: 150_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-guardian-hang-'));
  const root = join(dir, 'hung.mjs'), worker = join(dir, 'worker.mjs'), workerPid = join(dir, 'worker.txt');
  const ledgerModule = pathToFileURL(resolve('dist/src/runtime/watchdog-state.js')).href;
  writeFileSync(worker, `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(workerPid)},String(process.pid));setInterval(()=>{},1000);`);
  writeFileSync(root, `import{RestartLedger}from ${JSON.stringify(ledgerModule)};import{writeFileSync}from'node:fs';import{spawn}from'node:child_process';
    new RestartLedger(${JSON.stringify(dir)}).begin();spawn(process.execPath,[${JSON.stringify(worker)}],{stdio:'ignore',windowsHide:true});
    writeFileSync(${JSON.stringify(join(dir, 'autostart-status.local.json'))},JSON.stringify({supervisorPid:process.pid,supervisorHeartbeatAt:new Date().toISOString()}));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);`);
  const guardian = launchWindowsSupervisor(process.execPath, [root], dir); const startedAt = Date.now();
  let recovery: ReturnType<typeof launchWindowsSupervisor> | undefined;
  try {
    await until(() => existsSync(workerPid)); const pid = Number(readFileSync(workerPid, 'utf8'));
    await until(() => guardian.exitCode !== null, 135_000);
    assert.ok(Date.now() - startedAt >= 120_000, 'production startup grace must be honored');
    assert.ok(Date.now() - startedAt < 8 * 60_000); assert.equal(alive(pid), false);
    assert.equal(readWatchdogState(dir).run?.active, true);
    writeFileSync(root, `import{RestartLedger}from ${JSON.stringify(ledgerModule)};const l=new RestartLedger(${JSON.stringify(dir)});l.begin();l.finish();`);
    recovery = launchWindowsSupervisor(process.execPath, [root], dir); await until(() => recovery!.exitCode !== null);
    assert.equal(recovery.exitCode, 0); assert.equal(readWatchdogState(dir).restarts.length, 1);
    assert.equal(readWatchdogState(dir).run?.active, false);
  } finally { guardian.kill(); recovery?.kill(); await delay(300); rmSync(dir, { recursive: true, force: true }); }
});
test('actual API restore helper breaks out of native runtime Job, survives drain, and leaves checked manual Resume required',
  { skip: process.platform !== 'win32', timeout: 45_000 }, async () => {
  const h = backupFixture();
  const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [0], stores: [
    { key: 's', name: 'Store', url: 'https://shopee.co.th/s', shopId: '1', limit: 50, traits: [] }] });
  const identity = { configHash: hashConfig(config), candidateId: CANDIDATE_ID, sourceHash: computeRuntimeSourceHash(),
    buildHash: computeExtensionBuildHash('dist/collector-extension'), policyHash: hashPolicy(),
    accountRef: 'fixture-account', profileRef: 'fixture-profile', sessionEpoch: 'fixture-epoch' };
  const configPath = join(h.directory, 'config.json'), identityPath = join(h.directory, 'identity.json');
  writeFileSync(configPath, JSON.stringify(config)); writeFileSync(identityPath, JSON.stringify(identity));
  const slot = currentSlotAfterWake(new Date()), at = new Date().toISOString();
  h.repos.rounds.create({ roundId: 'normal-' + slot.id, slot: slot.id, purpose: 'normal', status: 'complete',
    startedAt: at, finishedAt: at, ...identity });
  h.db.close();
  const server = createServer(); await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as { port: number }).port; await new Promise<void>(ok => server.close(() => ok()));
  const token = 'synthetic-restore-' + randomUUID();
  const environment = { V2_API_TOKEN: token, V2_API_PORT: String(port), V2_EXTENSION_ID: 'a'.repeat(32),
    V2_EXTENSION_SECRET_HEX: 'a'.repeat(64), V2_PROFILE_OWNER_DIR: join(h.directory, 'profile'),
    V2_POC_DATA_DIR: join(h.directory, 'poc'), V2_REQUIRE_PREPARED_DB: '1' };
  const saved = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  const headers = { authorization: 'Bearer ' + token }, address = 'http://127.0.0.1:' + port;
  try {
    Object.assign(process.env, environment);
    await runtimeCommand(['start', h.directory, configPath, identityPath]);
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const end = Date.now() + 15_000;
    while (true) {
      try { if ((await fetch(address + '/api/v1/status', { headers })).ok) break; } catch { /* Startup */ }
      if (Date.now() > end) throw new Error('Actual native Host did not expose fixture API'); await delay(100);
    }
    const backup = await fetch(address + '/api/v1/backups', { method: 'POST', headers }); assert.equal(backup.status, 201);
    const backupId = (await backup.json()).manifest.backupId as string;
    const restore = await fetch(address + '/api/v1/restores', { method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ backupId, confirmation: backupId }) });
    assert.equal(restore.status, 202);
    await until(() => existsSync(join(h.directory, '.runtime-maintenance.json'))
      && ownersDrained(h.directory,['.runtime-host-owner.json','.runtime-supervisor-owner.json','.runtime-restore-helper-owner.json']), 20_000);
    assert.equal(existsSync(join(h.directory, '.runtime-restore-request.claimed.json')), true);
    const maintenance = JSON.parse(readFileSync(join(h.directory, '.runtime-maintenance.json'), 'utf8')) as { operationId: string };
    assert.equal(existsSync(join(h.directory, 'restore-operations', maintenance.operationId, 'complete.json')), true,
      'helper must complete after the managed Job drains');
    const db = openDatabase(h.filename, { readonly: true });
    try { assert.equal(createRepositories(db).observations.get('o')?.itemId, '2'); } finally { db.close(); }
    assert.match(await runtimeCommand(['serve-autostart', h.directory]), /intentional-stop/);
    await runtimeCommand(['restore-resume', h.directory]);
    assert.equal(existsSync(join(h.directory, '.runtime-maintenance.json')), false);
    assert.equal(existsSync(join(h.directory, '.runtime-stop')), true);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await runtimeCommand(['stop', h.directory]);
    await until(() => ownersDrained(h.directory,['.runtime-host-owner.json','.runtime-supervisor-owner.json']));
    await delay(500);
    const maintenancePath = join(h.directory, '.runtime-maintenance.json');
    if (existsSync(maintenancePath)) console.error('Retained incomplete isolated restore fixture:', h.directory);
    else h.cleanup();
  }
});
