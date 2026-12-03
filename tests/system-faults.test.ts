import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { runRuntimeHost, runWorkerAttempt, WorkerProcessFault, type HostOptions } from '../src/runtime/host.js';
import { ensureCurrentRound, reconcileInterruptedJobs } from '../src/runtime/jobs.js';
import { restoreRuntime } from '../src/backup/restore.js';
import { maintenanceRequested } from '../src/runtime/maintenance.js';
import { stopRequested, supervise } from '../src/runtime/supervisor.js';
import { watchdogBudget } from '../src/runtime/watchdog-state.js';
import { pathToFileURL } from 'node:url';
import { runtimeCommand } from '../src/runtime/launcher.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { systemHarness, workerProgram } from './helpers/system-harness.js';

async function until(check: () => Promise<boolean>, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
  throw new Error('System fixture did not reach expected state');
}

test('real worker crashes after committed ACK; next generation replays once and completes', {timeout: 20_000}, async () => {
  const h = systemHarness();
  try {
    const workerPath = h.writeWorker('crash-worker.mjs', workerProgram('crash-then-complete'));
    const round = ensureCurrentRound(h.db, h.repos, {id: 'fault-fixture-00', at: Date.now()}, ['fixture-store'], h.identity);
    const jobId = `${round.roundId}:fixture-store`;
    const options: HostOptions = {stateDir: h.directory, databasePath: h.filename, config: h.config, identity: h.identity,
      extensionId: 'a'.repeat(32), secretHex: 'a'.repeat(64), profileOwnerDir: join(h.directory, 'profile'),
      legacyDataDir: join(h.directory, 'poc'), workerPath};
    assert.equal(await runWorkerAttempt(h.db, h.repos, options, round.roundId, jobId),'partial');
    assert.equal(h.repos.runtime.get(jobId)?.lastSequence, 2, 'page committed before child exit');
    reconcileInterruptedJobs(h.db, h.repos, round.roundId);
    assert.equal(h.repos.jobs.get(jobId)?.failureReason, 'worker-exit');
    assert.equal(h.repos.scanEvents.page(round.roundId).some(e=>e.detail==='worker-exit'),true);
    assert.equal(await runWorkerAttempt(h.db, h.repos, options, round.roundId, jobId), 'complete');
    assert.equal(h.repos.observations.listForRound(round.roundId).length, 1);
    assert.equal(h.repos.runtime.get(jobId)?.generation, 2);
    assert.equal(h.repos.rounds.get(round.roundId)?.status, 'complete');
    h.db.close(); const reopened = openDatabase(h.filename);
    try { assert.equal(createRepositories(reopened).observations.listForRound(round.roundId).length, 1); }
    finally { reopened.close(); }
  } finally { h.cleanup(); }
});

test('worker hang before or after committed ACK reaches deadline, exits, then a fenced generation preserves facts', async () => {
  for (const committed of [false, true]) {
    const h = systemHarness();
    try {
      const pidPath = join(h.directory, 'worker-pid.txt');
      let program = committed ? workerProgram('crash-then-complete').replace(
        "if(!event)process.exit(mode==='crash-then-complete'&&command.generation===1?1:0);",
        'if(!event) { setInterval(()=>{},1000); return; }') : "process.on('message',()=>{}); setInterval(()=>{},1000);";
      program = "import {writeFileSync} from 'node:fs';writeFileSync(" + JSON.stringify(pidPath) + ",String(process.pid));\n" + program;
      const workerPath = h.writeWorker('hanging-worker.mjs', program);
      const round = ensureCurrentRound(h.db, h.repos, {id: 'deadline-fixture-00', at: Date.now()}, ['fixture-store'], h.identity);
      const jobId = `${round.roundId}:fixture-store`;
      const options: HostOptions = {stateDir: h.directory, databasePath: h.filename, config: h.config, identity: h.identity,
        extensionId: 'a'.repeat(32), secretHex: 'a'.repeat(64), profileOwnerDir: join(h.directory, 'profile'),
        legacyDataDir: join(h.directory, 'poc'), workerPath, workerDeadlineMs: 600};
      assert.equal(await runWorkerAttempt(h.db, h.repos, options, round.roundId, jobId),'partial');
      assert.equal(h.repos.jobs.get(jobId)?.failureReason,'worker-timeout');
      const pid = Number(readFileSync(pidPath, 'utf8')); assert.throws(() => process.kill(pid, 0));
      assert.equal(h.repos.observations.listForRound(round.roundId).length, committed ? 1 : 0);
      reconcileInterruptedJobs(h.db, h.repos, round.roundId);
      const recovery = h.writeWorker('recovered-worker.mjs', workerProgram('complete'));
      assert.equal(await runWorkerAttempt(h.db, h.repos, {...options, workerPath: recovery, workerDeadlineMs: 5000}, round.roundId, jobId), 'complete');
      assert.equal(h.repos.observations.listForRound(round.roundId).length, 1);
      assert.equal(h.repos.runtime.get(jobId)?.generation, 2);
    } finally { h.cleanup(); }
  }
});
test('ordinary Worker exit before or after page ACK uses one store recovery without restarting Host', async () => {
  for (const committed of [false, true]) {
    const h = systemHarness();
    let running: Promise<void> | undefined;
    try {
      const worker = workerProgram('crash-then-complete').replace(
        "if(!event)process.exit(mode==='crash-then-complete'&&command.generation===1?1:0);", 'if(!event)process.exit(0);');
      const workerPath = h.writeWorker('zero-worker.mjs', committed ? worker : worker.replace(
        "if(message.type==='start'){command=message;send();}", "if(message.type==='start'){command=message;if(command.generation===1)process.exit(0);send();}"));
      const options: HostOptions = { stateDir: h.directory, databasePath: h.filename, config: h.config, identity: h.identity,
        extensionId: 'a'.repeat(32), secretHex: 'a'.repeat(64), profileOwnerDir: join(h.directory, 'profile'),
        legacyDataDir: join(h.directory, 'poc'), workerPath };
      const hostModule = pathToFileURL(resolve('dist/src/runtime/host.js')).href;
      const hostPath = h.writeWorker('zero-host.mjs', `import{runRuntimeHost}from ${JSON.stringify(hostModule)};
        let stopped=false;process.on('message',raw=>{if(raw.type==='runtime-stop')stopped=true;});
        try{await runRuntimeHost(${JSON.stringify(options)},()=>stopped);}finally{if(process.connected)process.disconnect();}`);
      running = supervise({ stateDir: h.directory, hostPath, hostArgs: [], restartDelayMs: 0 });
      await until(async () => h.repos.rounds.latestNormal()?.status === 'complete');
      assert.equal(watchdogBudget(h.directory).used, 0);
      assert.equal(h.repos.runtime.attemptCount(h.repos.rounds.latestNormal()!.roundId+':fixture-store'),2);
      assert.equal(h.repos.observations.listForRound(h.repos.rounds.latestNormal()!.roundId).length, 1);
      await runtimeCommand(['stop', h.directory]); await running; running = undefined;
      assert.equal(watchdogBudget(h.directory).used, 0, 'intentional drain must not consume a restart');
    } finally { await runtimeCommand(['stop', h.directory]); await running; h.cleanup(); }
  }
});
test('Worker exit zero after store-end without round-end is a process fault; intentional abort remains partial', async () => {
  for (const intentional of [false, true]) {
    const h = systemHarness();
    try {
      const round = ensureCurrentRound(h.db, h.repos, { id: 'protocol-end-fixture', at: Date.now() }, ['fixture-store'], h.identity);
      const jobId = `${round.roundId}:fixture-store`;
      const workerPath = h.writeWorker('incomplete-protocol.mjs', intentional ? "process.on('message',()=>{});setInterval(()=>{},1000);"
        : workerProgram('complete').replace("{type:'round-end',at,paused:false}", '').replace("screenshot:null},\n    ];", 'screenshot:null}];'));
      const options: HostOptions = { stateDir: h.directory, databasePath: h.filename, config: h.config, identity: h.identity,
        extensionId: 'a'.repeat(32), secretHex: 'a'.repeat(64), profileOwnerDir: join(h.directory, 'profile'), legacyDataDir: join(h.directory, 'poc'), workerPath };
      const controller = new AbortController(); if (intentional) setTimeout(() => controller.abort(), 300);
      const attempt = runWorkerAttempt(h.db, h.repos, options, round.roundId, jobId, controller.signal);
      if (intentional) assert.equal(await attempt, 'partial'); else await assert.rejects(attempt, WorkerProcessFault);
    } finally { h.cleanup(); }
  }
});
test('operator Pause is durable before Worker drain and a new Host preserves pause and committed ACK data', async () => {
  const h = systemHarness(); h.db.close();
  const pidPath = join(h.directory, 'pause-worker-pid.txt');
  const workerPath = h.writeWorker('pause-worker.mjs', "import{writeFileSync}from'node:fs';writeFileSync(" + JSON.stringify(pidPath) + ",String(process.pid));\n"
    + workerProgram('crash-then-complete').replace("if(!event)process.exit(mode==='crash-then-complete'&&command.generation===1?1:0);",
      'if(!event){setInterval(()=>{},1000);return;}'));
  const options: HostOptions = { stateDir: h.directory, databasePath: h.filename, config: h.config, identity: h.identity,
    extensionId: 'a'.repeat(32), secretHex: 'a'.repeat(64), profileOwnerDir: join(h.directory, 'profile'),
    legacyDataDir: join(h.directory, 'poc'), workerPath, api: { token: h.token, port: 0, allowedOrigins: [] } };
  let stop = false, host: Promise<void> | undefined;
  const launch = async () => {
    let announce!: (value: string) => void; const listening = new Promise<string>(ok => { announce = ok; });
    host = runRuntimeHost({ ...options, onApiListening: announce }, () => stop); return listening;
  };
  const headers = { authorization: 'Bearer ' + h.token };
  try {
    const address = await launch();
    await until(async () => {
      const db = openDatabase(h.filename, { readonly: true });
      try { const repos = createRepositories(db); const round = repos.rounds.latestNormal();
        return Boolean(round && repos.runtime.get(round.roundId + ':fixture-store')?.lastSequence === 2); }
      finally { db.close(); }
    });
    assert.equal((await fetch(address + '/api/v1/pause', { method: 'POST', headers })).status, 202);
    const db = openDatabase(h.filename, { readonly: true });
    try {
      const repos = createRepositories(db), round = repos.rounds.latestNormal()!;
      assert.equal(round.status, 'paused'); assert.equal(repos.jobs.listForRound(round.roundId)[0]?.failureReason, 'operator-pause');
      assert.equal(repos.observations.listForRound(round.roundId).length, 1);
    } finally { db.close(); }
    const pid = Number(readFileSync(pidPath, 'utf8'));
    await until(async () => { try { process.kill(pid, 0); return false; } catch { return true; } });
    stop = true; await host; host = undefined; stop = false;
    const reopenedAddress = await launch(); await new Promise(ok => setTimeout(ok, 300));
    const status = await fetch(reopenedAddress + '/api/v1/status', { headers }); assert.equal((await status.json()).round.status, 'paused');
    assert.equal(Number(readFileSync(pidPath, 'utf8')), pid, 'new Host must not launch another Worker');
    assert.equal(watchdogBudget(h.directory).used, 0);
  } finally { stop = true; await host; h.cleanup(); }
});

test('committed complete ACK survives teardown hang; a rejected extra frame still fences the next slot',{timeout:15000},async()=>{
 for(const corrupt of [false,true]){const h=systemHarness();try{
  const round=ensureCurrentRound(h.db,h.repos,{id:'final-ack-fixture',at:Date.now()},['fixture-store'],h.identity),jobId=round.roundId+':fixture-store';
  const tail=corrupt?"if(!event){process.send({invalid:'frame'});setInterval(()=>{},1000);return;}":"if(!event){setInterval(()=>{},1000);return;}";
  const worker=h.writeWorker('tail-worker.mjs',workerProgram('complete').replace("if(!event)process.exit(mode==='crash-then-complete'&&command.generation===1?1:0);",tail));
  const options:HostOptions={stateDir:h.directory,databasePath:h.filename,config:h.config,identity:h.identity,extensionId:'a'.repeat(32),secretHex:'a'.repeat(64),profileOwnerDir:join(h.directory,'profile'),legacyDataDir:join(h.directory,'poc'),workerPath:worker,workerDeadlineMs:600};
  if(corrupt){await assert.rejects(runWorkerAttempt(h.db,h.repos,options,round.roundId,jobId),WorkerProcessFault);assert.equal(h.repos.settings.get('runtime:scan-fence')?.value.reason,'protocol-rejected');}
  else{assert.equal(await runWorkerAttempt(h.db,h.repos,options,round.roundId,jobId),'complete');assert.equal(h.repos.scanEvents.page(round.roundId).some(e=>e.code==='worker-drain-fault'),true);}
  assert.equal(h.repos.jobs.get(jobId)?.status,'complete');assert.equal(h.repos.rounds.get(round.roundId)?.status,'complete');assert.equal(h.repos.observations.listForRound(round.roundId).length,1);
 }finally{h.cleanup();}}
});

test('committed CAPTCHA and unknown outcomes survive Worker teardown timeout without another dispatch',{timeout:15000},async()=>{
 for(const [status,reason] of [['paused','captcha-required'],['partial','repeated-page']] as const){
  const h=systemHarness();try{
   const round=ensureCurrentRound(h.db,h.repos,{id:'terminal-tail-fixture',at:Date.now()},['fixture-store'],h.identity),jobId=round.roundId+':fixture-store';
   const program=workerProgram('complete')
    .replace("status:'complete',reason:'end-of-results'",`status:'${status}',reason:'${reason}'`)
    .replace('runComplete:true','runComplete:false')
    .replace("else if(message.type==='ack'&&message.sequence===sequence){step++;send();}","else if(message.type==='ack'&&message.sequence===sequence){step++;if(step===3){setInterval(()=>{},1000);return;}send();}");
   const worker=h.writeWorker('terminal-tail-worker.mjs',program);
   const result=await runWorkerAttempt(h.db,h.repos,{stateDir:h.directory,databasePath:h.filename,config:h.config,identity:h.identity,extensionId:'a'.repeat(32),secretHex:'a'.repeat(64),profileOwnerDir:join(h.directory,'profile'),legacyDataDir:join(h.directory,'poc'),workerPath:worker,workerDeadlineMs:600},round.roundId,jobId);
   assert.equal(result,status);assert.equal(h.repos.jobs.get(jobId)?.failureReason,reason);
   reconcileInterruptedJobs(h.db,h.repos,round.roundId);
   assert.equal(h.repos.rounds.get(round.roundId)?.status,'paused');
   assert.equal(h.repos.runtime.attemptCount(jobId),1);
   assert.equal(h.repos.scanEvents.page(round.roundId).some(e=>e.code==='worker-drain-fault'),true);
  }finally{h.cleanup();}
 }
});

test('Bangkok rollover drains a real old Worker before dispatching only the current slot',{timeout:15000},async()=>{
 const h=systemHarness();h.db.close();let now=new Date('2026-10-09T16:59:59Z'),stop=false,host:Promise<void>|undefined;
 const pidBase=join(h.directory,'rollover-pid'),oldId='normal-2026-10-09-00',newId='normal-2026-10-10-00',violation=join(h.directory,'concurrent-worker');
 const program="import{writeFileSync,readFileSync,existsSync}from'node:fs';\n"+workerProgram('complete')
  .replace("return mode==='crash-then-complete' && command.generation===1 ? first",`return command.roundId===${JSON.stringify(oldId)} ? first`)
  .replace("if(!event)process.exit(mode==='crash-then-complete'&&command.generation===1?1:0);",`if(!event){if(command.roundId===${JSON.stringify(oldId)}){setInterval(()=>{},1000);return;}process.exit(0);}`)
  .replace("if(message.type==='start'){command=message;send();}",`if(message.type==='start'){command=message;if(command.roundId===${JSON.stringify(newId)}&&existsSync(${JSON.stringify(pidBase+'.'+oldId)})){let alive=false;try{process.kill(Number(readFileSync(${JSON.stringify(pidBase+'.'+oldId)},'utf8')),0);alive=true;}catch{}if(alive)writeFileSync(${JSON.stringify(violation)},'old-worker-alive');}writeFileSync(${JSON.stringify(pidBase)}+'.'+command.roundId,String(process.pid));send();}`);
 const worker=h.writeWorker('rollover-worker.mjs',program);
 try{
  host=runRuntimeHost({stateDir:h.directory,databasePath:h.filename,config:h.config,identity:h.identity,extensionId:'a'.repeat(32),secretHex:'a'.repeat(64),profileOwnerDir:join(h.directory,'profile'),legacyDataDir:join(h.directory,'poc'),workerPath:worker,now:()=>now},()=>stop);
  await until(async()=>{const db=openDatabase(h.filename,{readonly:true});try{return createRepositories(db).runtime.get(oldId+':fixture-store')?.lastSequence===2;}finally{db.close();}});
  const oldPid=Number(readFileSync(pidBase+'.'+oldId,'utf8'));now=new Date('2026-10-09T17:00:00Z');
  await until(async()=>{const db=openDatabase(h.filename,{readonly:true});try{return createRepositories(db).rounds.get(newId)?.status==='complete';}finally{db.close();}});
  assert.throws(()=>process.kill(oldPid,0));assert.equal(existsSync(violation),false);
  const db=openDatabase(h.filename,{readonly:true});try{const r=createRepositories(db);assert.equal(r.observations.listForRound(oldId).length,1);assert.equal(r.observations.listForRound(newId).length,1);assert.equal(r.runtime.attemptCount(oldId+':fixture-store'),1);assert.equal(r.scanEvents.page(oldId).filter(e=>e.code==='new-slot').length,1);}finally{db.close();}
 }finally{stop=true;await host;h.cleanup();}
});

test('browser closes while real Host stays up; use retry stays idempotent and restore stops Host for manual Resume',
  {timeout: 75_000}, async () => {
    const h = systemHarness(); h.db.close();
    const workerPath = h.writeWorker('complete-worker.mjs', workerProgram('complete'));
    const vite = await createServer({configFile: resolve('ui/vite.config.ts'), logLevel: 'silent',
      server: {port: 0, strictPort: true}});
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let stopped = false; let dispatched = '';
    let announce!: (address: string) => void;
    const listening = new Promise<string>(resolvePromise => {announce = resolvePromise;});
    let host: Promise<void> | undefined;
    try {
      await vite.listen();
      const port = (vite.httpServer!.address() as AddressInfo).port;
      const uiOrigin = `http://127.0.0.1:${port}`;
      host = runRuntimeHost({stateDir: h.directory, databasePath: h.filename, config: h.config, identity: h.identity,
        extensionId: 'a'.repeat(32), secretHex: 'a'.repeat(64), profileOwnerDir: join(h.directory, 'profile'),
        legacyDataDir: join(h.directory, 'poc'), workerPath, api: {token: h.token, port: 0, allowedOrigins: [uiOrigin]},
        onApiListening: announce, launchRestore: id => {dispatched = id;}}, () => stopped);
      const address = await listening; const headers = {authorization: `Bearer ${h.token}`};
      await until(async () => {
        const response = await fetch(`${address}/api/v1/status`, {headers});
        return response.ok && (await response.json()).round?.status === 'complete';
      });
      browser = await chromium.launch({headless: true}); const page = await browser.newPage();
      await page.goto(uiOrigin+'/#scan'); await page.getByLabel('API URL').fill(address);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(h.token); await page.getByRole('button', {name: 'เชื่อมต่อ'}).click();
      await page.getByText('System worker item', {exact: true}).waitFor();
      await page.close(); await browser.close(); browser = undefined;
      assert.equal((await fetch(`${address}/api/v1/status`, {headers})).status, 200, 'closing UI must leave Host alive');
      const refresh = await fetch(`${address}/api/v1/daily/refresh`, {method: 'POST', headers});
      assert.equal(refresh.status, 200); const daily = await refresh.json();
      assert.equal(daily.items.length, 1);
      const observationId = daily.items[0].observationId;
      const jsonPost = async (path: string, body: Record<string, unknown>) => {
        const response = await fetch(`${address}${path}`, {method: 'POST', headers: {...headers, 'content-type': 'application/json'},
          body: JSON.stringify(body)});
        if (response.status !== 201) assert.fail(`${path}: ${response.status} ${await response.text()}`);
        return response.json();
      };
      const first = (await jsonPost('/api/v1/use-events', {observationId, actionId: 'system_host_use_0001'})).event;
      const retried = (await jsonPost('/api/v1/use-events', {observationId, actionId: 'system_host_use_0001'})).event;
      assert.equal(retried.useEventId, first.useEventId);
      const backupResponse = await fetch(`${address}/api/v1/backups`, {method: 'POST', headers});
      assert.equal(backupResponse.status, 201); const backupId = (await backupResponse.json()).manifest.backupId as string;
      const restoreResponse = await fetch(`${address}/api/v1/restores`, {method: 'POST',
        headers: {...headers, 'content-type': 'application/json'}, body: JSON.stringify({backupId, confirmation: backupId})});
      assert.equal(restoreResponse.status, 202);
      assert.deepEqual(await restoreResponse.json(), {state: 'stopping-for-restore', backupId, maintenance: true, autoResume: false});
      await host; host = undefined;
      assert.equal(dispatched, backupId); assert.equal(existsSync(join(h.directory, '.runtime-host-owner.json')), false);
      assert.equal(stopRequested(h.directory), true);
      const restored = await restoreRuntime(h.directory, backupId);
      assert.ok(restored.operationId); assert.equal(maintenanceRequested(h.directory), true);
      await assert.rejects(runRuntimeHost({stateDir: h.directory} as HostOptions), /maintenance/);
      assert.equal(stopRequested(h.directory), true, 'restore must not relaunch Host');
      await runtimeCommand(['restore-resume', h.directory]);
      assert.equal(maintenanceRequested(h.directory), false);
      assert.equal(stopRequested(h.directory), true, 'manual start is still required');
      const db = openDatabase(h.filename);
      try { assert.equal(createRepositories(db).useEvents.listForProduct('123', '42').length, 1); }
      finally { db.close(); }
    } finally {
      stopped = true; await browser?.close(); await host; await vite.close(); h.cleanup();
    }
  });
