import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {AdbClient} from '../src/android/adb.js';
import {AndroidCoordinator,appiumReady} from '../src/android/coordinator.js';
import {EventEmitter} from 'node:events';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import type {ChildProcess,spawn} from 'node:child_process';
import {createApiServer} from '../src/api/server.js';

function fixtureTools(root:string){const tools=join(root,'fixture-tools'),entry=join(tools,'appium/node_modules/appium');mkdirSync(entry,{recursive:true});writeFileSync(join(entry,'index.js'),'');return tools;}
function fakeChild(pid:number|undefined){const events=new EventEmitter();const child=Object.assign(events,{pid,exitCode:null as number|null,signalCode:null as string|null,kills:0,kill(){this.kills++;this.exitCode=0;queueMicrotask(()=>events.emit('exit',0));return true;}});return child;}

test('Appium status rejects HTTP-only readiness, malformed, oversized, redirects and stalled responses',async()=>{
 let mode='ready';const server=createServer((_req,res)=>{if(mode==='stall')return;if(mode==='redirect'){res.writeHead(302,{Location:'/status'});res.end();return;}res.setHeader('Content-Type','application/json');res.end(mode==='ready'?JSON.stringify({value:{ready:true}}):mode==='false'?JSON.stringify({value:{ready:false}}):mode==='oversize'?' '.repeat(65537):'{}');});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const endpoint='http://127.0.0.1:'+(server.address() as {port:number}).port;
 try{assert.equal(await appiumReady(endpoint),true);for(mode of ['false','missing','oversize','redirect','stall'])assert.equal(await appiumReady(endpoint,100),false,mode);}
 finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});

test('paused registered phones warm services once concurrently without sessions or durable queue changes; foreign server survives stop',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),calls:string[]=[],adbCalls:unknown[]=[];q.putDevice(0,{serial:'REDMI01',name:'A',systemPort:8201,paused:true});
 const server=createServer((req,res)=>{calls.push(req.method+' '+req.url);res.end(JSON.stringify({value:{ready:true}}));});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 let release:()=>void=()=>{};const gate=new Promise<void>(r=>release=r),coordinator=new AndroidCoordinator(q,new AdbClient(async(args,budget)=>{adbCalls.push([args,budget]);await gate;return {stdout:'',stderr:''};}),f.root,'http://127.0.0.1:'+(server.address() as {port:number}).port);
 const before={devices:q.devices(),policy:q.policy(),items:q.items()};try{const first=coordinator.startServices(),second=coordinator.startServices();assert.equal(first,second);release();await first;assert.deepEqual(adbCalls,[[['start-server'],15000]]);assert.deepEqual(calls,['GET /status']);assert.deepEqual({devices:q.devices(),policy:q.policy(),items:q.items()},before);assert.equal(coordinator.isBusy('REDMI01'),false);await coordinator.stop();assert.equal(await appiumReady(coordinator.endpoint),true);await assert.rejects(coordinator.startServices(),/stopping/);}
 finally{release();await coordinator.stop();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));f.close();}
});

test('unregistered startup has no commands; ADB failure prevents Appium probing and preserves paused state',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store);let count=0;const coordinator=new AndroidCoordinator(q,new AdbClient(async()=>{count++;throw Error('ADB command failed (ENOENT)');}),f.root);
 try{await coordinator.startServices();assert.equal(count,0);q.putDevice(0,{serial:'REDMI01',name:'A',systemPort:8201,paused:true});await assert.rejects(coordinator.startServices(),/ENOENT/);assert.equal(count,1);assert.equal(q.devices()[0]!.value.paused,true);assert.equal(q.items().length,0);}
 finally{await coordinator.stop();f.close();}
});

test('stop drains in-flight service start and prevents Appium start after ADB returns',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store);q.putDevice(0,{serial:'REDMI01',name:'A',systemPort:8201,paused:true});let release:()=>void=()=>{};const gate=new Promise<void>(r=>release=r),coordinator=new AndroidCoordinator(q,new AdbClient(async()=>{await gate;return {stdout:'',stderr:''};}),f.root);
 try{const work=coordinator.startServices();const rejected=assert.rejects(work,/stopping/);let drained=false;const stop=coordinator.stop().then(()=>{drained=true;});await new Promise(r=>setTimeout(r,10));assert.equal(drained,false);release();await rejected;await stop;assert.equal(drained,true);assert.equal(q.devices()[0]!.value.paused,true);}
 finally{release();await coordinator.stop();f.close();}
});

test('failed status for a second phone never terminates the managed server used by the first phone',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store);for(const [serial,systemPort] of [['REDMI01',8201],['POCO02',8202]] as const)q.putDevice(0,{serial,name:serial,systemPort,paused:true});let ready=false;
 const server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;let value:unknown=null;if(req.url==='/status')value={ready};else if(req.url==='/appium/sessions')value=[];else if(req.method==='POST'&&req.url==='/session')value={sessionId:'owned-session',capabilities:JSON.parse(raw).capabilities.alwaysMatch};res.end(JSON.stringify({value}));});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const child=fakeChild(123),spawnFixture=(()=>{ready=true;return child as unknown as ChildProcess;}) as typeof spawn;
 const coordinator=new AndroidCoordinator(q,new AdbClient(async args=>({stdout:args[0]==='devices'?'List of devices attached\nREDMI01 device\nPOCO02 device\n':args.includes('get-devpath')?'usb:fixture':'',stderr:''})),f.root,'http://127.0.0.1:'+(server.address() as {port:number}).port,{toolsDir:fixtureTools(f.root),spawn:spawnFixture});let release:()=>void=()=>{},entered:()=>void=()=>{};const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
 try{await coordinator.startServices();const first=coordinator.withPhone('REDMI01',async()=>{entered();await gate;});await started;ready=false;await assert.rejects(coordinator.withPhone('POCO02',async()=>null),/owner still active/);assert.equal(child.kills,0);assert.equal(coordinator.isBusy('REDMI01'),true);ready=true;release();await first;await coordinator.stop();assert.equal(child.kills,1);}
 finally{release();await coordinator.stop();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));f.close();}
});

test('spawn failure with no child PID releases only its acquired server owner',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store);q.putDevice(0,{serial:'REDMI01',name:'A',systemPort:8201,paused:true});const server=createServer((_req,res)=>res.end(JSON.stringify({value:{ready:false}})));await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const child=fakeChild(undefined),spawnFixture=(()=>{queueMicrotask(()=>child.emit('error',Error('spawn failed fixture')));return child as unknown as ChildProcess;}) as typeof spawn;
 const coordinator=new AndroidCoordinator(q,new AdbClient(async()=>({stdout:'',stderr:''})),f.root,'http://127.0.0.1:'+(server.address() as {port:number}).port,{toolsDir:fixtureTools(f.root),spawn:spawnFixture});
 try{await assert.rejects(coordinator.startServices(),/spawn failed/);assert.equal(child.kills,0);assert.equal(existsSync(join(f.root,'state/android/appium-server.owner.json')),false);assert.equal(q.devices()[0]!.value.paused,true);}
 finally{await coordinator.stop();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));f.close();}
});

test('Host onReady attempts service startup for saved paused devices; a failure leaves API available and controls unchanged',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store);q.putDevice(0,{serial:'REDMI01',name:'A',systemPort:8201,paused:true});const before={devices:q.devices(),policy:q.policy(),items:q.items()},original=AndroidCoordinator.prototype.startServices;let attempts=0;
 AndroidCoordinator.prototype.startServices=async function(){attempts++;assert.equal(this.queue.devices()[0]!.value.paused,true);throw Error('fixture service unavailable');};f.contentDb.close();const token='fixture-service-token-at-least32characters',api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,warmAndroidServices:true,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{await api.ready();assert.equal(attempts,1);const response=await api.inject({url:'/api/v1/content/android',headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200);const status=response.json();assert.deepEqual(status.policy,before.policy);assert.deepEqual(status.devices.map((d:{revision:number;value:unknown})=>({revision:d.revision,value:d.value})),before.devices);assert.deepEqual(status.queue,[]);}
 finally{AndroidCoordinator.prototype.startServices=original;await api.close();f.close();}
});

test('generic API never starts native services; explicit Host startup stays responsive while warmup is pending',async()=>{
 const original=AndroidCoordinator.prototype.startServices;try{for(const enabled of [false,true]){
  const f=contentFixture(),q=new AndroidQueue(f.store);q.putDevice(0,{serial:'REDMI01',name:'A',systemPort:8201,paused:true});let calls=0,release:()=>void=()=>{};const gate=new Promise<void>(r=>release=r);AndroidCoordinator.prototype.startServices=function(){calls++;return gate;};f.contentDb.close();const token='fixture-pending-service-token-atleast32',api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,...(enabled?{warmAndroidServices:true}:{}),commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  try{await Promise.race([api.ready(),new Promise((_,reject)=>setTimeout(()=>reject(Error('API waited for service warmup')),1000))]);assert.equal(calls,enabled?1:0);const response=await api.inject({url:'/api/v1/content/android/test-window',headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200);}
  finally{release();await api.close();f.close();}
 }}finally{AndroidCoordinator.prototype.startServices=original;}
});
