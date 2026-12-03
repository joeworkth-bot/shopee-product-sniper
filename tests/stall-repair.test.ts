import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {contentFixture} from './content-fixtures.js';
import {AndroidNotifications} from '../src/android/notifications.js';
import {supervise} from '../src/runtime/supervisor.js';
import {RestartLedger} from '../src/runtime/watchdog-state.js';

test('replaying existing notice keys does not repoll the history',async()=>{
 const f=contentFixture(),n=new AndroidNotifications(f.store,async()=>{});try{
  n.add('old','original');let polls=0;n.tick=()=>{polls++;};
  for(let i=0;i<100;i++)n.add('old','changed');
  assert.equal(polls,0);assert.equal(n.list()[0]!.message,'original');
 }finally{await n.stop();f.close();}
});
test('pending notice selection preserves order and skips disabled summaries',async()=>{
 const f=contentFixture(),sent:string[]=[],n=new AndroidNotifications(f.store,async m=>{sent.push(m);});try{
  f.store.cache('android-notification-settings',{revision:2,value:{enabled:true,dailySummary:false}});
  const put=f.store.db.prepare('INSERT INTO android_notices VALUES(?,?)');
  for(const [id,kind,state]of [['a','action','SENT'],['b','summary','PENDING'],['c','action','PENDING'],['d','action','PENDING']])put.run(id,JSON.stringify({id,message:id,kind,windows:state}));
  n.tick();await n.stop();assert.deepEqual(sent,['c']);
  assert.equal(JSON.parse((f.store.db.prepare('SELECT json FROM android_notices WHERE id=?').get('d') as {json:string}).json).windows,'PENDING');
 }finally{f.close();}
});
test('watchdog persists timeout and child close evidence without changing restart policy',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'sniper-stall-')),file=join(dir,'host.mjs');let stopped=false;
 writeFileSync(file,"process.on('message',m=>{if(m.type==='runtime-stop')process.exit(0)});setInterval(()=>{},1000);");
 try{
  await supervise({stateDir:dir,hostPath:file,hostArgs:[],heartbeatTimeoutMs:200,startupGraceMs:200,pollMs:20,restartDelayMs:0,onReady:child=>child.once('exit',()=>{stopped=true;})},()=>stopped);
  const events=JSON.parse(readFileSync(join(dir,'runtime-events.local.json'),'utf8')) as {kind:string;reason?:string;code?:number}[];
  assert.ok(events.some(e=>e.kind==='host-stop-requested'&&e.reason==='host-heartbeat-timeout'));
  assert.ok(events.some(e=>e.kind==='host-closed'&&e.code===0));
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('readiness evidence is bounded and strips raw errors and extra historical fields',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'sniper-stall-')),path=join(dir,'runtime-events.local.json');
 try{
  writeFileSync(path,JSON.stringify(Array.from({length:40},()=>({kind:'host-started',at:'2026-10-24T00:00:00.000Z',secret:'DO-NOT-LOG'}))));
  await supervise({stateDir:dir,hostPath:'unused',hostArgs:[],beforeHost:async()=>{throw Error('Runtime source, policy or extension build identity mismatch');}});
  const events=JSON.parse(readFileSync(path,'utf8'));assert.equal(events.length,32);
  assert.equal(events.at(-1).reason,'identity-mismatch');assert.ok(!JSON.stringify(events).includes('DO-NOT-LOG'));
  new RestartLedger(dir).resetAfterCheckedStart(); // Test fixture only: the previous readiness pause is intentionally durable.
  await supervise({stateDir:dir,hostPath:'unused',hostArgs:[],beforeHost:async()=>{throw Error('DO-NOT-LOG');}});
  const next=readFileSync(path,'utf8');assert.ok(!next.includes('DO-NOT-LOG'));assert.equal(JSON.parse(next).at(-1).reason,'readiness-required');
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('unwritable diagnostic history cannot turn a readiness pause into a restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'sniper-stall-'));let starts=0;
 try{
  mkdirSync(join(dir,'runtime-events.local.json'));
  await supervise({stateDir:dir,hostPath:'unused',hostArgs:[],onReady:()=>{starts++;},beforeHost:async()=>{throw Error('private');}});
  assert.equal(starts,0);const status=JSON.parse(readFileSync(join(dir,'autostart-status.local.json'),'utf8'));
  assert.equal(status.pauseReason,'readiness-required');assert.equal(status.state,'paused');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
