import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {acquireLock,atomicJson} from '../files.js';
import {existsSync,readdirSync,readFileSync,statSync,unlinkSync} from 'node:fs';
import type {ContentStore} from '../content/database.js';
import type {AndroidLease} from './contracts.js';
import {AndroidQueue} from './queue.js';
import {AppiumSession,isExpiredAppiumSession} from './appium.js';
import {UploadRecovery} from './recovery.js';
import type {AdbClient} from './adb.js';
import {spawn,type ChildProcess} from 'node:child_process';
import {homedir} from 'node:os';
type SessionIntent={serial:string;token:string;state:'OPENING'|'ACTIVE'|'CLOSED'|'UNKNOWN';sessionId:string|null;updatedAt:string};
/** Prune old Appium logs while retaining newest logs for post-mortem diagnosis. */
export function pruneAppiumLogs(dir:string,keep=5):number{
 try{
  if(!existsSync(dir))return 0;
  const files=readdirSync(dir).filter(name=>/^appium-.*\.log$/i.test(name)).map(name=>{
   const full=join(dir,name);
   try{return {full,mtimeMs:statSync(full).mtimeMs};}catch{return null;}
  }).filter((v):v is {full:string;mtimeMs:number}=>!!v).sort((a,b)=>b.mtimeMs-a.mtimeMs);
  let removed=0;
  for(const item of files.slice(Math.max(0,keep))){
   try{unlinkSync(item.full);removed++;}catch{/* active log file or locked */}
  }
  return removed;
 }catch{return 0;}
}
/** Only a bounded, ready W3C status is usable; HTTP 200 alone is insufficient. */
export async function appiumReady(endpoint:string,timeoutMs=5000):Promise<boolean>{
 try{const response=await fetch(new URL('status',endpoint),{redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
  if(!response.ok||!response.body){await response.body?.cancel();return false;}const reader=response.body.getReader();let size=0;const chunks:Uint8Array[]=[];
  try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>65536){await reader.cancel();return false;}chunks.push(part.value);}}
  finally{reader.releaseLock();}return JSON.parse(Buffer.concat(chunks).toString('utf8'))?.value?.ready===true;
 }catch{return false;}
}
/** Native serial ownership surrounds every inspection/publisher session, including durable session intent. */
export class AndroidCoordinator {
 private busy=new Set<string>();private warming=new Set<string>();private engaging=new Set<string>();private waiting=new Set<string>();private operations=new Set<Promise<unknown>>();private closing=false;
 private server:ChildProcess|undefined;private serverRelease:(()=>void)|undefined;private starting:Promise<void>|undefined;
 private serviceStarting:Promise<void>|undefined;
 constructor(readonly queue:AndroidQueue,readonly adb:AdbClient,readonly root:string,public endpoint='http://127.0.0.1:4731',private readonly serverRuntime:{toolsDir?:string;spawn?:typeof spawn}={}){}
 isBusy(serial:string):boolean{return this.busy.has(serial)||this.waiting.has(serial);}
 isWarming(serial:string):boolean{return this.warming.has(serial);}
 isUploadBusy(serial:string):boolean{return (this.busy.has(serial)&&!this.warming.has(serial)&&!this.engaging.has(serial))||this.waiting.has(serial);}
 private path(serial:string){return join(this.root,'state','android','session-'+createHash('sha256').update(serial).digest('hex')+'.json');}
 /** Warm local services only; never acquires a phone, opens a session or changes a queue. */
 startServices():Promise<void>{
  if(this.closing)return Promise.reject(Error('Android coordinator stopping'));if(this.serviceStarting)return this.serviceStarting;
  if(!this.queue.devices().length)return Promise.resolve();
  const work=(async()=>{await this.adb.executor(['start-server'],15000);if(this.closing)throw Error('Android coordinator stopping');await this.ensureServer();})();
  this.serviceStarting=work;this.operations.add(work);const done=()=>{this.operations.delete(work);this.serviceStarting=undefined;};void work.then(done,done);return work;
 }
 private async stopServer(){const child=this.server;if(child?.pid&&child.exitCode===null&&child.signalCode===null){const exited=new Promise<void>(resolve=>child.once('exit',()=>resolve()));child.kill();await Promise.race([exited,new Promise<void>(resolve=>setTimeout(resolve,3000))]);}
  if(!child?.pid||child.exitCode!==null||child.signalCode!==null){this.serverRelease?.();this.serverRelease=undefined;this.server=undefined;}}
 private async ensureServer(){if(this.starting)return this.starting;let acquired=false;this.starting=(async()=>{const url=new URL(this.endpoint);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.pathname!=='/'||!url.port||url.username||url.password||url.search||url.hash)throw Error('Managed Appium endpoint must be loopback root with an explicit port');if(await appiumReady(url.href))return;
  if(this.serverRelease)throw Error('Managed Appium owner still active; inspect service before retry');
  if(this.closing)throw Error('Android coordinator stopping');const tools=this.serverRuntime.toolsDir??join(homedir(),'AppData','Local','Shopee Product Sniper','tools'),entry=join(tools,'appium','node_modules','appium','index.js');if(!existsSync(entry))throw Error('ติดตั้ง Appium บนเครื่องนี้ก่อนตรวจโทรศัพท์');this.serverRelease=acquireLock(join(this.root,'state','android'),'appium-server.owner.json');acquired=true;const logDir=join(this.root,'state','android');pruneAppiumLogs(logDir,5);const log=join(logDir,'appium-'+Date.now()+'.log');this.server=(this.serverRuntime.spawn??spawn)(process.execPath,[entry,'--address','127.0.0.1','--port',url.port,'--allow-insecure','*:session_discovery','--log',log,'--log-no-colors'],{windowsHide:true,stdio:'ignore',env:{...process.env,APPIUM_HOME:join(tools,'appium-home'),ANDROID_HOME:join(tools,'android-sdk'),ANDROID_SDK_ROOT:join(tools,'android-sdk')}});let error:Error|undefined;this.server.once('error',e=>error=e);
  const startupDeadline=Date.now()+90000;while(Date.now()<startupDeadline){if(this.closing||error||this.server.exitCode!==null||this.server.signalCode!==null)throw error??Error('Managed Appium server stopped');if(await appiumReady(url.href,5000))return;await new Promise(r=>setTimeout(r,500));}throw Error('Managed Appium startup timed out');
 })();try{await this.starting;}catch(error){if(acquired)await this.stopServer();throw error;}finally{this.starting=undefined;}}
 async withPhone<T>(serial:string,fn:(phone:AppiumSession,renewExpired:(error:unknown)=>Promise<AppiumSession>)=>Promise<T>,lease?:AndroidLease,beforeSession?:()=>Promise<unknown>,options?:{timeoutMs?:number;warmup?:boolean;engagement?:boolean;check?:()=>void}):Promise<T>{
  if(this.closing||this.busy.has(serial))throw Error('โทรศัพท์กำลังทำงาน รอจุดปลอดภัยแล้วลองใหม่');
  const device=this.queue.devices().find(d=>d.value.serial===serial);if(!device)throw Error('Register device first');
  this.busy.add(serial);if(options?.warmup)this.warming.add(serial);if(options?.engagement)this.engaging.add(serial);const deadline=Date.now()+(options?.timeoutMs??900000);let release:(()=>void)|undefined,phone:AppiumSession|undefined,intent:SessionIntent|undefined;
  let closingSession=false,preparing:Promise<unknown>|undefined;const work=(async()=>{try{
   release=acquireLock(join(this.root,'state','android'),'native-'+createHash('sha256').update(serial).digest('hex')+'.owner.json');
   await this.ensureServer();
   const path=this.path(serial),prior=existsSync(path)?JSON.parse(readFileSync(path,'utf8')) as SessionIntent:null;
   await AppiumSession.reconcileOwned(this.endpoint,serial,prior?.state==='CLOSED'?null:prior?.sessionId??null,()=>{if(this.closing)throw Error('Phone coordinator stopping');});
   if(prior&&prior.state!=='CLOSED')atomicJson(path,{...prior,state:'CLOSED',updatedAt:new Date().toISOString()});
   if(!lease)this.queue.recoverOwnedDevice(serial);
   await this.adb.requireUsb(serial);
   intent={serial,token:randomUUID(),state:'OPENING',sessionId:null,updatedAt:new Date().toISOString()};atomicJson(path,intent);
   const fence=()=>{if(!closingSession&&this.closing||Date.now()>=deadline)throw Error('Phone operation stopped or expired');const current=JSON.parse(readFileSync(path,'utf8')) as SessionIntent;if(current.token!==intent!.token)throw Error('Native session fence changed');if(!closingSession)options?.check?.();if(lease&&!closingSession)this.queue.assertLease(lease,new Date().toISOString());};
   if(beforeSession){fence();preparing=Promise.resolve().then(beforeSession);void preparing.catch(()=>{});}
   phone=await AppiumSession.open(this.endpoint,device.value,fence,()=>deadline);intent={...intent,state:'ACTIVE',sessionId:phone.id};atomicJson(path,intent);
   let renewed=false;
   const renewExpired=async(error:unknown):Promise<AppiumSession>=>{
    if(!isExpiredAppiumSession(error)||renewed||!lease)throw Error('Expired session recovery is not eligible');
    const guard=()=>{
     fence();const item=this.queue.item(lease.packageId),policy=this.queue.policy().value,current=this.queue.devices().find(d=>d.value.serial===serial),recovery=new UploadRecovery(this.queue.store);
     if(!item||item.serial!==serial||!recovery.knownUnsent(item)||!recovery.policy().value.enabled||!policy.enabled||!policy.publishingEnabled||current?.value.paused!==false||current.value.systemPort!==device.value.systemPort)throw Error('Expired session recovery fence changed');
    };
    guard();renewed=true;
    // Same native lock and queue lease throughout. Never adopt or remove a foreign session.
    await AppiumSession.reconcileOwned(this.endpoint,serial,phone!.id,guard);guard();
    intent={...intent!,state:'OPENING',sessionId:null,updatedAt:new Date().toISOString()};atomicJson(path,intent);
    phone=undefined;
    await this.adb.requireUsb(serial);guard();
    let opening=true;const renewalFence=()=>{if(opening)guard();else fence();};
    phone=await AppiumSession.open(this.endpoint,device.value,renewalFence,()=>deadline);
    intent={...intent,state:'ACTIVE',sessionId:phone.id,updatedAt:new Date().toISOString()};atomicJson(path,intent);
    guard();opening=false;return phone;
   };
   return await fn(phone,renewExpired);
  }finally{
   if(preparing)await preparing.catch(()=>{});
   closingSession=true;if(intent){try{if(phone)await phone.close();intent={...intent,state:phone?'CLOSED':'UNKNOWN',updatedAt:new Date().toISOString()};}catch{intent={...intent,state:'UNKNOWN',updatedAt:new Date().toISOString()};}atomicJson(this.path(serial),intent);}
   release?.();this.warming.delete(serial);this.engaging.delete(serial);this.busy.delete(serial);
  }})();this.operations.add(work);try{return await work;}finally{this.operations.delete(work);}
 }
 async stop():Promise<void>{this.closing=true;await Promise.allSettled([...this.operations]);await this.stopServer();}
 async inspectPhone<T>(serial:string,fn:(phone:AppiumSession)=>Promise<T>):Promise<T>{if(this.closing||this.waiting.has(serial))throw Error('มีคำสั่งตรวจเครื่องนี้อยู่แล้ว');this.waiting.add(serial);const work=(async()=>{try{const deadline=Date.now()+900000;while(this.busy.has(serial)){if(this.closing||Date.now()>=deadline)throw Error('Waiting for phone stopped');await new Promise(r=>setTimeout(r,250));}return await this.withPhone(serial,fn);}finally{this.waiting.delete(serial);}})();this.operations.add(work);try{return await work;}finally{this.operations.delete(work);}}
 async recover(serial:string){if(this.closing||this.isBusy(serial))throw Error('Phone recovery is busy or stopped');this.busy.add(serial);const work=(async()=>{let release:(()=>void)|undefined;try{release=acquireLock(join(this.root,'state','android'),'native-'+createHash('sha256').update(serial).digest('hex')+'.owner.json');await this.ensureServer();const path=this.path(serial),prior=existsSync(path)?JSON.parse(readFileSync(path,'utf8')) as SessionIntent:null;await AppiumSession.reconcileOwned(this.endpoint,serial,prior?.state==='CLOSED'?null:prior?.sessionId??null,()=>{if(this.closing)throw Error('Coordinator stopping');});if(prior)atomicJson(path,{...prior,state:'CLOSED',updatedAt:new Date().toISOString()});this.queue.recoverOwnedDevice(serial);}finally{release?.();this.busy.delete(serial);}})();this.operations.add(work);try{await work;}finally{this.operations.delete(work);}}
}
