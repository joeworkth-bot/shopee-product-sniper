import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {contentFixture} from './content-fixtures.js';
import {AndroidQueue} from '../src/android/queue.js';
import {AndroidCoordinator} from '../src/android/coordinator.js';
import {AdbClient} from '../src/android/adb.js';
import {AppiumSession,AppiumCommandError,type AppiumFetch} from '../src/android/appium.js';
import {UploadRecovery} from '../src/android/recovery.js';
import {DEFAULT_ANDROID_POLICY,type AndroidLease,type QueueItem} from '../src/android/contracts.js';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';

test('engagement allows admission while fencing phone use and closes after a yield',async()=>{
 const f=contentFixture(),q=new AndroidQueue(f.store),serial='PHONE01',calls:string[]=[];
 q.putDevice(0,{serial,name:'A',systemPort:8201,paused:false});
 const server=createServer(async(req,res)=>{calls.push(req.method+' '+req.url);let raw='';for await(const part of req)raw+=part;res.setHeader('content-type','application/json');let value:unknown=null;
  if(req.url==='/status')value={ready:true};else if(req.url==='/appium/sessions')value=[];
  else if(req.method==='POST'&&req.url==='/session')value={sessionId:'engagement-session',capabilities:JSON.parse(raw).capabilities.alwaysMatch};
  else if(req.url?.endsWith('/source'))value='<node text="ok"/>';
  res.end(JSON.stringify({value}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=(server.address() as {port:number}).port,adb=new AdbClient(async args=>({stdout:args[0]==='devices'?'List of devices attached\nPHONE01 device\n':args.includes('get-devpath')?'usb:fixture':'',stderr:''}));
 const coordinator=new AndroidCoordinator(q,adb,f.root,'http://127.0.0.1:'+port);let yieldPhone=false;
 try{
  await coordinator.withPhone(serial,async phone=>{
   assert.equal(coordinator.isBusy(serial),true);
   assert.equal(coordinator.isUploadBusy(serial),false);
   await phone.source();yieldPhone=true;
   await assert.rejects(()=>phone.source(),/yield/);
  },undefined,undefined,{engagement:true,check:()=>{if(yieldPhone)throw Error('yield');}});
  assert.equal(coordinator.isBusy(serial),false);
  assert.equal(calls.filter(call=>call==='DELETE /session/engagement-session').length,1);
 }finally{await coordinator.stop();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.close();}
});

test('expired renewal stays under one native owner and lease; receipt/OFF/foreign sessions and repeats refuse replacement',async()=>{
 for(const mode of ['safe','receipt','off','foreign','no-lease','stale'] as const){
  const f=contentFixture(),q=new AndroidQueue(f.store),serial='REDMI01',calls:string[]=[];let created=0,foreign=false,stale=false;
  q.putDevice(0,{serial,name:'A',systemPort:8201,paused:false});q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true});new UploadRecovery(f.store).setPolicy(1,{enabled:true,maxRetries:1,consecutiveProductFailureLimit:3});
  const item={packageId:'fixture-job',serial,state:'IN_PROGRESS',attemptId:null} as QueueItem;
  q.item=()=>item;q.assertLease=()=>{if(stale)throw Error('stale lease');return item;};
  const server=createServer(async(req,res)=>{calls.push(req.method+' '+req.url);let raw='';for await(const part of req)raw+=part;res.setHeader('content-type','application/json');let value:unknown=null;
   if(req.url==='/status')value={ready:true};else if(req.url==='/appium/sessions')value=foreign?[{id:'foreign',capabilities:{'appium:udid':serial}}]:[];
   else if(req.method==='POST'&&req.url==='/session')value={sessionId:'owned-'+(++created),capabilities:JSON.parse(raw).capabilities.alwaysMatch};
   else if(req.url?.endsWith('/source'))value='<node text="ok"/>';else if(req.url?.endsWith('/screenshot'))value='';
   res.end(JSON.stringify({value}));
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const port=(server.address() as {port:number}).port;
  const adb=new AdbClient(async args=>({stdout:args[0]==='devices'?'List of devices attached\nREDMI01 device\n':args.includes('get-devpath')?'usb:fixture':'',stderr:''})),a=new AndroidCoordinator(q,adb,f.root,'http://127.0.0.1:'+port),other=new AndroidCoordinator(q,adb,f.root,a.endpoint);
  const lease={serial,packageId:item.packageId,token:'lease'} as unknown as AndroidLease;
  try{await a.withPhone(serial,async(phone,renew)=>{
   const expired=new AppiumCommandError('invalid session id',404,'GET /session/:id/source',1);
   if(mode==='receipt')f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('receipt',item.packageId,'post-intent','{}');
   if(mode==='off'){const p=q.policy();q.setPolicy(p.revision,{...p.value,publishingEnabled:false});}
   if(mode==='foreign')foreign=true;if(mode==='stale')stale=true;
   if(mode!=='safe'){await assert.rejects(renew(expired));assert.equal(created,1);assert.equal(calls.includes('DELETE /session/foreign'),false);return;}
   const replacement=await renew(expired);assert.notEqual(replacement.id,phone.id);assert.equal(created,2);assert.equal(a.isBusy(serial),true);
   await assert.rejects(other.withPhone(serial,async()=>null));assert.equal(created,2);
   const intentPath=readdirSync(join(f.root,'state','android')).find(n=>n.startsWith('session-'))!;
   assert.equal(JSON.parse(readFileSync(join(f.root,'state','android',intentPath),'utf8')).sessionId,replacement.id);
   await assert.rejects(renew(expired));assert.equal(created,2);
   // The replacement reuses the normal lease fence once open, so committing Post intent does not break its send command.
   item.state='UNCERTAIN';item.attemptId='committed';await replacement.snapshot();
  },mode==='no-lease'?undefined:lease);assert.equal(a.isBusy(serial),false);
  }finally{await a.stop();await other.stop();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));f.close();}
 }
});
test('session recovery deletes only a recorded owned ID and refuses foreign serial sessions',async()=>{const calls:string[]=[];let sessions:{id:string;capabilities:Record<string,string>}[]=[{id:'owned-1',capabilities:{'appium:udid':'REDMI01'}}];const fetcher:AppiumFetch=async(input,init)=>{const url=String(input);calls.push((init?.method??'GET')+' '+url);if(init?.method==='DELETE'){sessions=[];return Response.json({value:null});}return Response.json({value:sessions});};await AppiumSession.reconcileOwned('http://127.0.0.1:4731','REDMI01','owned-1',()=>{},fetcher);assert.equal(calls.filter(s=>s.startsWith('DELETE')).length,1);sessions=[{id:'foreign-1',capabilities:{udid:'REDMI01'}}];calls.length=0;await assert.rejects(()=>AppiumSession.reconcileOwned('http://127.0.0.1:4731','REDMI01','owned-1',()=>{},fetcher),/เจ้าของ/);assert.equal(calls.filter(s=>s.startsWith('DELETE')).length,0);});
test('native serial ownership spans session lifetime; stop drains and closes the owned session',async()=>{const f=contentFixture(),q=new AndroidQueue(f.store),calls:string[]=[];q.putDevice(0,{serial:'REDMI01',name:'A',systemPort:8201,paused:true});const server=createServer(async(req,res)=>{calls.push(req.method+' '+req.url);let raw='';for await(const chunk of req)raw+=chunk;res.setHeader('Content-Type','application/json');let value:unknown=null;if(req.url==='/status')value={ready:true};else if(req.url==='/appium/sessions')value=[];else if(req.method==='POST'&&req.url==='/session')value={sessionId:'fixture-session',capabilities:JSON.parse(raw).capabilities.alwaysMatch};res.end(JSON.stringify({value}));});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address() as {port:number},adb=new AdbClient(async args=>({stdout:args[0]==='devices'?'List of devices attached\nREDMI01 device\n':args.includes('get-devpath')?'usb:fixture':'',stderr:''})),a=new AndroidCoordinator(q,adb,f.root,'http://127.0.0.1:'+address.port),b=new AndroidCoordinator(q,adb,f.root,a.endpoint);let finish:()=>void=()=>{},entered:()=>void=()=>{};const started=new Promise<void>(r=>entered=r),end=new Promise<void>(r=>finish=r);try{const active=a.withPhone('REDMI01',async()=>{entered();await end;return 'done';});await started;await assert.rejects(()=>b.withPhone('REDMI01',async()=>null));assert.equal(a.isBusy('REDMI01'),true);const stopping=a.stop();finish();assert.equal(await active,'done');await stopping;assert.equal(a.isBusy('REDMI01'),false);assert.equal(calls.filter(c=>c==='DELETE /session/fixture-session').length,1);await assert.rejects(()=>a.withPhone('REDMI01',async()=>null),/ปลอดภัย/);}finally{finish();await a.stop();await b.stop();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.close();}});


test('pre-session transfer overlaps opening and is drained under native ownership on session failure',async()=>{
 for(const fail of [false,true]){
  const f=contentFixture(),q=new AndroidQueue(f.store),serial='REDMI01';q.putDevice(0,{serial,name:'A',systemPort:8201,paused:false});
  let opened!:()=>void,finishSession!:()=>void,finishTransfer!:()=>void,transferStarted!:()=>void;
  const sessionSeen=new Promise<void>(r=>opened=r),sessionGate=new Promise<void>(r=>finishSession=r),transferSeen=new Promise<void>(r=>transferStarted=r),transferGate=new Promise<void>(r=>finishTransfer=r);
  const server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;res.setHeader('content-type','application/json');let value:unknown=null;if(req.url==='/status')value={ready:true};else if(req.url==='/appium/sessions')value=[];else if(req.method==='POST'&&req.url==='/session'){opened();await sessionGate;if(fail){res.statusCode=500;value={error:'session not created'};}else value={sessionId:'fixture-session',capabilities:JSON.parse(raw).capabilities.alwaysMatch};}res.end(JSON.stringify({value}));});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const port=(server.address() as {port:number}).port,adb=new AdbClient(async args=>({stdout:args[0]==='devices'?'List of devices attached\nREDMI01 device\n':args.includes('get-devpath')?'usb:fixture':'',stderr:''})),a=new AndroidCoordinator(q,adb,f.root,'http://127.0.0.1:'+port),b=new AndroidCoordinator(q,adb,f.root,a.endpoint);let callback=false,settled=false;
  try{const operation=a.withPhone(serial,async()=>{callback=true;return 'done';},undefined,async()=>{transferStarted();await transferGate;});void operation.then(()=>{settled=true;},()=>{settled=true;});await Promise.all([sessionSeen,transferSeen]);assert.equal(a.isBusy(serial),true);finishSession();if(fail){await new Promise(r=>setTimeout(r,30));assert.equal(settled,false);assert.equal(callback,false);}await assert.rejects(()=>b.withPhone(serial,async()=>null));finishTransfer();if(fail)await assert.rejects(operation);else assert.equal(await operation,'done');assert.equal(a.isBusy(serial),false);}
  finally{finishSession();finishTransfer();await a.stop();await b.stop();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));f.close();}
 }
});
