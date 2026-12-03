import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {join} from 'node:path';
import {systemHarness} from './helpers/system-harness.js';
import {prepareRuntimeRound,runRuntimeHost} from '../src/runtime/host.js';

test('heartbeat sends cached paused state without database reads and keeps its five-second cadence',async()=>{
 const f=systemHarness(),interval=globalThis.setInterval,prepare=Database.prototype.prepare;
 const connected=Object.getOwnPropertyDescriptor(process,'connected'),send=Object.getOwnPropertyDescriptor(process,'send'),token=process.env.V2_HEARTBEAT_TOKEN;
 let stop=false,inHeartbeat=false,pulse:(()=>void)|undefined;const messages:unknown[]=[];
 try{
  const round=prepareRuntimeRound(f.db,f.repos,{id:'2026-10-10-00',at:Date.parse('2026-10-09T17:00:00Z')},f.config,f.identity);
  f.repos.runtime.setRoundStatus(round.roundId,'paused',new Date().toISOString());
  const job=f.repos.jobs.listForRound(round.roundId)[0]!;f.repos.runtime.setJobStatus(job.jobId,'paused',new Date().toISOString(),'captcha-required');
  Object.defineProperty(process,'connected',{configurable:true,value:true});Object.defineProperty(process,'send',{configurable:true,value:(message:unknown)=>{messages.push(message);return true;}});process.env.V2_HEARTBEAT_TOKEN='fixture-heartbeat-only';
  globalThis.setInterval=((callback:()=>void,ms:number)=>{if(ms===5000)pulse=callback;return interval(()=>{},60000);}) as typeof setInterval;
  Database.prototype.prepare=(function(this:Database.Database,sql:string){assert.equal(inHeartbeat,false,'heartbeat must not query business state before IPC');return prepare.call(this,sql);}) as typeof prepare;
  await runRuntimeHost({stateDir:join(f.directory,'state'),databasePath:f.filename,config:f.config,identity:f.identity,extensionId:'fixture',secretHex:'0'.repeat(64),profileOwnerDir:join(f.directory,'profile'),legacyDataDir:join(f.directory,'poc'),now:()=>new Date('2026-10-10T03:00:00Z'),onIdle:async()=>{
   assert.ok(pulse);inHeartbeat=true;try{pulse();}finally{inHeartbeat=false;}stop=true;
  }},()=>stop);
  const last=messages.at(-1) as {state:string;reason:string};assert.equal(last.state,'paused');assert.equal(last.reason,'captcha-required');assert.ok(messages.length>=2);
 }finally{
  Database.prototype.prepare=prepare;globalThis.setInterval=interval;
  if(connected)Object.defineProperty(process,'connected',connected);else Reflect.deleteProperty(process,'connected');
  if(send)Object.defineProperty(process,'send',send);else Reflect.deleteProperty(process,'send');
  if(token===undefined)delete process.env.V2_HEARTBEAT_TOKEN;else process.env.V2_HEARTBEAT_TOKEN=token;f.cleanup();
 }
});
