import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {AndroidQueue} from '../src/android/queue.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {ProductionQueue} from '../src/content/production-queue.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {BrokerTransportFailure,PythonMetaBrokerTransport,createMetaBrokerRunner,type MetaBrokerTransport} from '../src/content/meta-broker.js';
import type {MetaCommand,MetaRunner} from '../src/content/meta-runner.js';

/** A transport/process failure must not leave the queue halted or the whole Meta runner permanently fenced. */
async function fixture(n=2){
 const f=contentFixture(),android=new AndroidQueue(f.store),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
 for(const [i,c] of f.store.channels().entries()){
  const serial=i===1?'PHONE2':'PHONE1';
  if(!android.devices().some(d=>d.value.serial===serial))android.putDevice(0,{serial,name:serial,systemPort:8270+i,paused:false});
  const next={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:serial,publishingAccountId:'fixture-account-'+i};
  f.store.putChannel(next);
  android.putBinding(0,{channelId:c.id,channelRevision:next.revision,serial,accountId:next.publishingAccountId!,order:i+1,enabled:true,paused:false});
  setChannelControl(f.store,c.id,0,'ACTIVE');
 }
 const policy=android.policy();android.setPolicy(policy.revision,{...policy.value,enabled:true,productionEnabled:true,publishingEnabled:false});
 const batch=startDaily(f.service,'resilience-fixture',new Date().toISOString(),['1:1','1:2','1:3']);
 for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}
 f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});
 mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture only');
 const queue=new ProductionQueue(f.store),s=queue.settings();
 if(n!==1)queue.setSettings(s.revision,{...s.value,concurrency:n},'cfi-res'+n);
 return {...f,batch,queue};
}
type Fx=Awaited<ReturnType<typeof fixture>>;
const cp=(c:MetaCommand,known=true)=>({jobId:c.jobId,requestId:c.requestId,stage:c.stage,prompt:c.prompt,references:c.references,sendAttempted:true,identityBound:known,conversationUrl:known?'https://www.meta.ai/prompt/'+c.requestId:null});
function boundTransport(calls:MetaCommand[]):MetaBrokerTransport{
 return {async run(c,emit){
  calls.push(c);const checkpoint=cp(c);
  if(c.operation==='generate'){
   await emit({type:'submitting',checkpoint:{...checkpoint,identityBound:false,conversationUrl:null}});
   await emit({type:'submitted',checkpoint:{...checkpoint,identityBound:false}});
   await emit({type:'checkpoint',checkpoint});
  }
  return {type:'waiting',checkpoint};
 },async close(){}};
}
/** Fails the first `fails` operations before anything is sent, as a dead broker process would. */
function dyingTransport(calls:MetaCommand[],fails:number,error:()=>Error=()=>new BrokerTransportFailure('Meta broker ended; reconcile original requests before restarting')):MetaBrokerTransport{
 let left=fails;const ok=boundTransport(calls);
 return {async run(c,emit,signal){if(left>0){left--;calls.push(c);throw error();}return ok.run(c,emit,signal);},async close(){}};
}
const gen=(calls:MetaCommand[])=>calls.filter(c=>c.operation==='generate');
const mkRunner=(calls:MetaCommand[],fails:number,error?:()=>Error)=>{const transport=dyingTransport(calls,fails,error);return createMetaBrokerRunner({transport});};
/** A factory that builds a brand-new runner (and transport) for every replacement, like the real broker. */
function factory(calls:MetaCommand[],failFirst:number,error?:()=>Error){let made=0;return {make:():MetaRunner=>{made++;return mkRunner(calls,made===1?failFirst:0,error);},count:()=>made};}

test('a pre-send broker death retains the same queued request and retry slot through replacement',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[],fac=factory(calls,1),coordinator=new ContentCoordinator(f.service,fac.make(),{runnerFactory:fac.make});
 try{
  await coordinator.tick();
  const first=calls[0]!,job=f.service.getJob(first.jobId),request=f.store.requests().find(r=>r.jobId===first.jobId)!;
  assert.equal(job.state,'QUEUED');assert.equal(job.submissions,0);
  assert.equal(request.status,'RESERVED','a proven-unsent interruption retains the original request');
  const recovery=new ProductionRecovery(f.store,f.repos);assert.equal(recovery.knownFailure(job),false);assert.equal(recovery.chain(job.id)!.retriesUsed,0);assert.equal(recovery.chain(job.id)!.state,'active');assert.equal(recovery.status().consecutiveFailures,0);
  await coordinator.tick();
  assert.equal(calls[1]!.jobId,first.jobId);assert.equal(calls[1]!.requestId,first.requestId);assert.equal(f.service.getJob(job.id).revision,job.revision);assert.equal(f.service.getJob(job.id).submissions,1);assert.equal(f.store.requests().filter(r=>r.jobId===job.id).length,1);assert.deepEqual(recovery.chain(job.id)!.jobIds,[job.id]);assert.equal(recovery.chain(job.id)!.retriesUsed,0);assert.equal(recovery.status().issues.length,0);
 }finally{await coordinator.stop();f.close();}
});

test('the incident chain: a fenced runner refusing admission leaves nothing pending, so no unsent request halts the queue',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,mkRunner(calls,1));
 try{
  await coordinator.tick();await coordinator.tick();await coordinator.tick();
  const stuck=f.store.requests().filter(r=>['SUBMITTING','SUBMITTED','WAITING'].includes(r.status)&&!r.checkpoint?.sendAttempted);
  assert.deepEqual(stuck.map(r=>r.id),[],'no never-sent request stays pending');
 }finally{await coordinator.stop();f.close();}
});

test('an unsent request that an older build left WAITING is repaired by the next tick and the queue continues',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();const first=calls[0]!;
  // Reproduce the incident row: job NEEDS_FIX, never sent, request still WAITING, no durable send.
  const job=f.service.getJob(first.jobId),request=f.store.requests().find(r=>r.jobId===first.jobId)!;
  const unsent={jobId:job.id,requestId:request.id,stage:request.stage,sendAttempted:false,prompt:first.prompt};
  job.state='NEEDS_FIX';job.error='Meta broker ended; reconcile original requests before restarting';job.submissions=0;job.checkpoint=unsent;job.conversationUrl=null;f.service.saveJob(job);
  request.status='WAITING';request.checkpoint=unsent;delete request.recovery;f.store.putRequest(request);
  for(const p of [join(f.service.outputPath(job),job.stage+'-checkpoint.json')])if(existsSync(p))writeFileSync(p,JSON.stringify(unsent));
  const before=gen(calls).length;
  await coordinator.tick();
  assert.equal(f.store.request(request.id)!.status,'BLOCKED','the stale WAITING request is released');
  await coordinator.tick();
  assert.ok(gen(calls).length>before,'a later clip is admitted instead of the queue staying halted');
 }finally{await coordinator.stop();f.close();}
});

test('a request that really was sent is never released by the repair',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[],coordinator=new ContentCoordinator(f.service,createMetaBrokerRunner({transport:boundTransport(calls)}));
 try{
  await coordinator.tick();const first=calls[0]!,job=f.service.getJob(first.jobId);
  job.state='NEEDS_FIX';job.error='boom';f.service.saveJob(job);
  await coordinator.tick();await coordinator.tick();
  const request=f.store.requests().find(r=>r.jobId===first.jobId)!;
  assert.ok(['SUBMITTING','SUBMITTED','WAITING'].includes(request.status),'sent request stays pending: '+request.status);
  assert.equal(f.service.getJob(first.jobId).submissions,1);
 }finally{await coordinator.stop();f.close();}
});

test('a transport failure replaces the broker, so the next tick sends again instead of staying fenced',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[],fac=factory(calls,1),coordinator=new ContentCoordinator(f.service,fac.make(),{runnerFactory:fac.make});
 try{
  await coordinator.tick();assert.equal(fac.count(),2,'a second broker was built after the process died');
  await coordinator.tick();await coordinator.tick();
  assert.ok(gen(calls).length>=2,'a clip is actually sent after the replacement: '+calls.map(c=>c.operation).join());
  assert.ok(f.store.requests().some(r=>['SUBMITTING','SUBMITTED','WAITING'].includes(r.status)&&r.checkpoint?.sendAttempted),'a real send reached Meta');
 }finally{await coordinator.stop();f.close();}
});

test('a transport failure during a result check does not consume one of the three checks',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[];
 let phase:'ok'|'die'='ok';
 const ok=boundTransport(calls);
 const transport:MetaBrokerTransport={async run(c,emit,signal){if(phase==='die'&&c.operation==='resume'){calls.push(c);throw new BrokerTransportFailure('Meta broker ended; reconcile original requests before restarting');}return ok.run(c,emit,signal);},async close(){}};
 let made=0;const make=():MetaRunner=>{made++;return createMetaBrokerRunner({transport});};
 const coordinator=new ContentCoordinator(f.service,make(),{runnerFactory:make});
 try{
  await coordinator.tick();const first=calls[0]!;
  const request=()=>f.store.requests().find(r=>r.jobId===first.jobId)!;
  const r=request();r.recovery={...r.recovery!,checks:1,nextCheckAt:'2000-01-01T00:00:00.000Z',exhausted:false,scope:'job',reason:'waiting'};f.store.putRequest(r);
  phase='die';
  await coordinator.tick();
  assert.ok(calls.some(c=>c.operation==='resume'),'the check was attempted');
  assert.equal(request().recovery!.checks,1,'the failed attempt did not count as a Meta check');
  assert.equal(request().recovery!.exhausted,false);
  assert.ok(made>=2,'the broker was replaced');
 }finally{await coordinator.stop();f.close();}
});

test('a Meta session or limit fence is NOT replaced automatically',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[];
 const transport:MetaBrokerTransport={async run(c,emit){calls.push(c);const checkpoint=cp(c);await emit({type:'blocked',code:'META_SESSION',reason:'captcha fixture',checkpoint:{...checkpoint,sendAttempted:false,identityBound:false,conversationUrl:null}});return {type:'blocked',code:'META_SESSION',reason:'captcha fixture',beforeSubmission:true,checkpoint:{...checkpoint,sendAttempted:false,identityBound:false,conversationUrl:null}};},async close(){}};
 let made=0;const make=():MetaRunner=>{made++;return createMetaBrokerRunner({transport});};
 const coordinator=new ContentCoordinator(f.service,make(),{runnerFactory:make});
 try{await coordinator.tick();await coordinator.tick();assert.equal(made,1,'an account fence stays manual');}
 finally{await coordinator.stop();f.close();}
});

test('broker replacement is budgeted: repeated failures stop replacing and stay fenced',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[];let made=0;
 const make=():MetaRunner=>{made++;return mkRunner(calls,99);};
 const coordinator=new ContentCoordinator(f.service,make(),{runnerFactory:make});
 try{
  for(let i=0;i<12;i++)await coordinator.tick();
  assert.ok(made>=2&&made<=4,'replaced a bounded number of times (made='+made+')');
  const recovery=new ProductionRecovery(f.store,f.repos);
  assert.equal(recovery.status().issues.length,0,'closed broker cooldown must not fail queued jobs');
  assert.ok(f.store.jobs(f.batch.id).every(j=>['DRAFT','QUEUED','PREPARING'].includes(j.state)),'jobs remain runnable after cooldown');
 }finally{await coordinator.stop();f.close();}
});

test('broker replacement budget with a pending WAITING request closes the runner without burning checks, and manual resume clears deadline block',async()=>{
 const f=await fixture(2),calls:MetaCommand[]=[];
 let phase:'ok'|'die'='ok';
 const ok=boundTransport(calls);
 const transport:MetaBrokerTransport={async run(c,emit,signal){if(phase==='die'){calls.push(c);throw new BrokerTransportFailure('Meta broker ended; reconcile original requests before restarting');}return ok.run(c,emit,signal);},async close(){}};
 let made=0;const make=():MetaRunner=>{made++;return createMetaBrokerRunner({transport});};
 const coordinator=new ContentCoordinator(f.service,make(),{runnerFactory:make});
 try{
  await coordinator.tick();const first=calls[0]!;
  const request=()=>f.store.requests().find(r=>r.jobId===first.jobId)!;
  phase='die';
  for(let i=0;i<8;i++){
   const r=request();r.recovery={...r.recovery!,nextCheckAt:'2000-01-01T00:00:00.000Z',exhausted:false,scope:'job',reason:'waiting'};f.store.putRequest(r);
   await coordinator.tick();
  }
  assert.equal(made,4,'initial runner + 3 replacements');
  assert.equal(request().recovery!.checks,0,'cooldown never invokes fenced runner to burn checks');
  assert.equal(request().recovery!.exhausted,false,'pending request is not exhausted by cooldown');
  const others=f.store.jobs(f.batch.id).filter(j=>j.id!==first.jobId);
  assert.ok(others.every(j=>['DRAFT','QUEUED','PREPARING'].includes(j.state)&&j.error===null),'other jobs are not left failed: '+JSON.stringify(others.map(j=>[j.id,j.state,j.error])));
  const blocked=request();blocked.recovery={...blocked.recovery!,windowStartedAt:'2026-01-01T00:00:00.000Z',windowDeadline:'2026-01-01T00:10:00.000Z',checks:3,exhausted:true,manual:false,nextCheckAt:null,reason:'Meta account needs manual action before admission',originalRead:{state:'exhausted',attempts:3,maxAttempts:3,startedAt:'2026-01-01T00:10:00.000Z',deadline:'2026-01-01T00:25:00.000Z'}};f.store.putRequest(blocked);
  f.store.cache('production-deadline-blocked:'+first.jobId,{jobId:first.jobId,blockedAt:'2026-01-01T00:00:00.000Z',reason:'Meta account needs manual action before admission'});
  await coordinator.resume(first.jobId);
  assert.equal(f.store.cached('production-deadline-blocked:'+first.jobId),undefined,'resume clears deadline block');
  assert.equal(request().recovery!.exhausted,false,'resume clears exhausted even when windowDeadline is in the past');
  assert.equal(request().recovery!.manual,true,'resume marks manual check');
  assert.equal(request().recovery!.originalRead,undefined,'resume resets exhausted originalRead');
  phase='ok';
  await coordinator.tick();
  assert.equal(made,5,'resume allows a fresh runner to open after cooldown');
  assert.equal(request().recovery!.checks,4,'manual resume check increments adaptive check count');
 }finally{await coordinator.stop();f.close();}
});

const fakePython=(root:string,body:string)=>{const p=join(root,'fake_broker.py');writeFileSync(p,body);return p;};
const python=process.platform==='win32'?'python':'python3';
test('broker stderr and the failure reason are written to a capped diagnostics log',async()=>{
 const f=contentFixture();
 try{
  const script=fakePython(f.root,"import sys\nsys.stdin.readline()\nsys.stderr.write('Traceback: fixture crash\\n')\nsys.stderr.flush()\nsys.exit(3)\n");
  const logPath=join(f.root,'diagnostics','meta-broker.log');
  const transport=new PythonMetaBrokerTransport(script,{logPath});
  const command:MetaCommand={operation:'generate',jobId:'j1',requestId:'r1',stage:'ugc',prompt:'p',references:[],checkpoint:null,conversationUrl:null,credentials:f.root,output:join(f.root,'out'),headed:false,waitSeconds:5,pythonPath:python};
  await assert.rejects(transport.run(command,async()=>{},new AbortController().signal),(error:unknown)=>error instanceof BrokerTransportFailure);
  await transport.close();
  assert.ok(existsSync(logPath),'diagnostics log exists');
  const text=readFileSync(logPath,'utf8');
  assert.match(text,/Traceback: fixture crash/);assert.match(text,/Meta broker ended/);assert.match(text,/exit(?:ed)? code 3|code=3/i);
 }finally{f.close();}
});

test('the diagnostics log is capped',async()=>{
 const f=contentFixture();
 try{
  const script=fakePython(f.root,"import sys\nsys.stdin.readline()\nfor i in range(3000):\n    sys.stderr.write('x'*1000+'\\n')\nsys.stderr.flush()\nsys.exit(1)\n");
  const logPath=join(f.root,'diagnostics','meta-broker.log');
  const transport=new PythonMetaBrokerTransport(script,{logPath,maxLogBytes:200_000});
  const command:MetaCommand={operation:'generate',jobId:'j1',requestId:'r1',stage:'ugc',prompt:'p',references:[],checkpoint:null,conversationUrl:null,credentials:f.root,output:join(f.root,'out'),headed:false,waitSeconds:5,pythonPath:python};
  await assert.rejects(transport.run(command,async()=>{},new AbortController().signal));
  await transport.close();
  const size=Buffer.byteLength(readFileSync(logPath,'utf8'))+(existsSync(logPath+'.1')?Buffer.byteLength(readFileSync(logPath+'.1','utf8')):0);
  assert.ok(size<=450_000,'bounded total log size: '+size);
 }finally{f.close();}
});
