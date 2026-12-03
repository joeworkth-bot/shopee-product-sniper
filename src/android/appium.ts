import {z} from 'zod';
import {deviceSchema,type AndroidDevice} from './contracts.js';

const elementKey='element-6066-11e4-a52e-4f735466cecf';
const safeSession=z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const endpointSchema=z.string().transform(s=>new URL(s)).refine(u=>u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname)&&!u.username&&!u.password&&!u.search&&!u.hash&&['/','/wd/hub','/wd/hub/'].includes(u.pathname),'Loopback Appium endpoint required');
export type AppiumFetch=typeof fetch;
export interface PhoneSnapshot {xml:string;png:Buffer}
const safeErrorCodes=new Set(['invalid session id','invalid argument','no such element','stale element reference','timeout','unknown error','unsupported operation','unknown command','session not created']);
/** Retain diagnostic categories/timing, never the remote message, stack, caption or token. */
export class AppiumCommandError extends Error {
 readonly code:string;
 idleMs=0;
 constructor(code:unknown,readonly status:number,readonly operation:string,readonly elapsedMs:number){
  const safe=typeof code==='string'&&safeErrorCodes.has(code)?code:'unknown error';
  super('Appium command failed ('+safe+'); inspect owned device before retry');this.name='AppiumCommandError';this.code=safe;
 }
}
export const isExpiredAppiumSession=(error:unknown):error is AppiumCommandError=>error instanceof AppiumCommandError&&error.code==='invalid session id';
export class AppiumTransportError extends Error {
 readonly code:string;idleMs=0;
 constructor(cause:unknown,readonly operation='unknown',readonly elapsedMs=0){super('Appium transport timeout or disconnected',{cause});this.name='AppiumTransportError';
  const e=cause as {name?:string;code?:string;cause?:{code?:string}},code=e?.code??e?.cause?.code??'';
  this.code=e?.name==='TimeoutError'?'TIMEOUT':['ECONNRESET','ECONNREFUSED','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(code)?code:'UNKNOWN';
 }
}
function transportError(error:unknown,operation:string,elapsedMs:number):unknown {
 const e=error as {name?:string;code?:string;cause?:{code?:string}};
 return e?.name==='TimeoutError'||['ECONNRESET','ECONNREFUSED','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(e?.code??e?.cause?.code??'')?new AppiumTransportError(error,operation,elapsedMs):error;
}

/** No request retries: a timeout after a mutating request is an unknown result. */
export class AppiumSession {
 private closed=false;
 private lastCommandFinished=performance.now();
 private constructor(readonly endpoint:string,readonly id:string,readonly device:Readonly<AndroidDevice>,readonly fetcher:AppiumFetch,readonly fence:()=>void,readonly deadline:()=>number){}
 static async reconcileOwned(endpoint:string,serial:string,ownedId:string|null,fence:()=>void,fetcher:AppiumFetch=fetch){
  const base=endpointSchema.parse(endpoint).href.replace(/\/$/,''),deadline=()=>Date.now()+30000;
  const inventory=async()=>z.array(z.object({id:safeSession,capabilities:z.record(z.string(),z.unknown())})).max(100).parse(await AppiumSession.request(base,'/appium/sessions','GET',undefined,fetcher,fence,deadline,15000));
  const sessions=await inventory(),same=sessions.filter(s=>(s.capabilities['appium:udid']??s.capabilities.udid)===serial);
  if(same.some(s=>s.id!==ownedId))throw Error('โทรศัพท์มี Appium session ที่ระบบนี้ไม่ได้เป็นเจ้าของ');
  if(ownedId&&same.some(s=>s.id===ownedId)){await AppiumSession.request(base,'/session/'+safeSession.parse(ownedId),'DELETE',undefined,fetcher,fence,deadline,15000);if((await inventory()).some(s=>s.id===ownedId))throw Error('Owned session cleanup is uncertain');}
 }
 static async open(endpoint:string,rawDevice:AndroidDevice,fence:()=>void,deadline:()=>number,fetcher:AppiumFetch=fetch):Promise<AppiumSession>{
  const base=endpointSchema.parse(endpoint).href.replace(/\/$/,''),device=Object.freeze(deviceSchema.parse(rawDevice));
  const value=await AppiumSession.request(base,'/session','POST',{capabilities:{alwaysMatch:{platformName:'Android','appium:automationName':'UiAutomator2',
   'appium:udid':device.serial,'appium:systemPort':device.systemPort,'appium:noReset':true,'appium:fullReset':false,
   'appium:newCommandTimeout':180,'appium:suppressKillServer':true,'appium:skipLogcatCapture':true,'appium:uiautomator2ServerLaunchTimeout':60000,'appium:settings':{waitForIdleTimeout:500}}}},fetcher,fence,deadline,90000);
  const parsed=z.object({sessionId:safeSession,capabilities:z.record(z.string(),z.unknown())}).parse(value),caps=parsed.capabilities;
  if((caps['appium:udid']??caps.udid)!==device.serial||(caps['appium:systemPort']??caps.systemPort)!==device.systemPort
   ||(caps['appium:noReset']??caps.noReset)!==true||(caps['appium:fullReset']??caps.fullReset)!==false)throw Error('Appium returned conflicting device capabilities; inspect session ownership');
  return new AppiumSession(base,parsed.sessionId,device,fetcher,fence,deadline);
 }
 private static async request(base:string,path:string,method:string,body:unknown,fetcher:AppiumFetch,fence:()=>void,deadline:()=>number,timeout=45000):Promise<unknown>{
  const started=performance.now(),operation=method+' '+path.replace(/\/session\/[^/]+/,'/session/:id').replace(/\/element\/[^/]+/,'/element/:id');
  fence();const remaining=deadline()-Date.now();if(!Number.isFinite(remaining)||remaining<=0)throw Error('Phone operation deadline exceeded');
  const signal=AbortSignal.timeout(Math.max(1,Math.min(timeout,Math.floor(remaining))));
  let response:Response;try{response=await fetcher(base+path,{method,redirect:'error',signal,headers:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});}catch(error){throw transportError(error,operation,performance.now()-started);}
  if(!response.body)throw Error('Empty Appium response');const reader=response.body.getReader();let size=0;const chunks:Uint8Array[]=[];
  try{for(;;){signal.throwIfAborted();const next=await reader.read();if(next.done)break;size+=next.value.byteLength;if(size>16*1024*1024)throw Error('Appium response exceeds limit');chunks.push(next.value);}}
  catch(error){await reader.cancel().catch(()=>{});throw transportError(error,operation,performance.now()-started);}finally{reader.releaseLock();}
  signal.throwIfAborted();fence();
  const result=z.object({value:z.unknown()}).parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if(!response.ok||result.value&&typeof result.value==='object'&&'error' in result.value)throw new AppiumCommandError(result.value&&typeof result.value==='object'&&'error' in result.value?result.value.error:undefined,response.status,operation,performance.now()-started);
  return result.value;
 }
 private async command(path:string,method='GET',body?:unknown,timeout=45000):Promise<unknown>{
  if(this.closed)throw Error('Appium session is closed');const idleMs=Math.max(0,performance.now()-this.lastCommandFinished);
  try{return await AppiumSession.request(this.endpoint,'/session/'+this.id+path,method,body,this.fetcher,this.fence,this.deadline,timeout);}
  catch(error){if(error instanceof AppiumCommandError||error instanceof AppiumTransportError)error.idleMs=idleMs;throw error;}
  finally{this.lastCommandFinished=performance.now();}
 }
 async source():Promise<string>{return z.string().min(1).max(4*1024*1024).parse(await this.command('/source'));}
 async snapshot():Promise<PhoneSnapshot>{
  const xml=await this.source();
  const encoded=z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/).max(15*1024*1024).parse(await this.command('/screenshot'));
  return {xml,png:Buffer.from(encoded,'base64')};
 }
 async element(xpath:string):Promise<string>{
  if(!xpath||xpath.length>4096)throw Error('Invalid selector');const values=z.array(z.object({[elementKey]:safeSession})).parse(await this.command('/elements','POST',{using:'xpath',value:xpath}));
  if(values.length!==1)throw Error('Expected exactly one visible phone element');return values[0]![elementKey]!;
 }
 async click(xpath:string):Promise<void>{const id=await this.element(xpath);await this.command('/element/'+id+'/click','POST',{});}
 async type(xpath:string,text:string):Promise<void>{if(text.length>2000)throw Error('Phone input exceeds limit');const id=await this.element(xpath);await this.command('/element/'+id+'/value','POST',{text},90000);}
 async text(xpath:string):Promise<string>{const id=await this.element(xpath);return z.string().max(5000).parse(await this.command('/element/'+id+'/text'));}
 async tap(x:number,y:number):Promise<void>{if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||x<0||y<0||x>2160||y>3840)throw Error('Invalid phone point');await this.command('/execute/sync','POST',{script:'mobile: clickGesture',args:[{x,y}]});}
 async doubleTap(x:number,y:number):Promise<void>{if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||x<0||y<0||x>2160||y>3840)throw Error('Invalid phone point');await this.command('/execute/sync','POST',{script:'mobile: doubleClickGesture',args:[{x,y}]});}
 async restart():Promise<void>{await this.command('/execute/sync','POST',{script:'mobile: terminateApp',args:[{appId:'com.shopee.th'}]},15000);await this.activate();}
 async activate():Promise<void>{await this.command('/execute/sync','POST',{script:'mobile: activateApp',args:[{appId:'com.shopee.th'}]});}
 async scroll(direction:'up'|'down'):Promise<boolean>{return z.boolean().parse(await this.command('/execute/sync','POST',{script:'mobile: scrollGesture',args:[{left:24,top:240,width:672,height:1000,direction,percent:0.8}]}));}
 async back():Promise<void>{await this.command('/back','POST',{});}
 async clipboard():Promise<string>{const raw=z.string().max(16*1024).regex(/^[A-Za-z0-9+/]*={0,2}$/).parse(await this.command('/execute/sync','POST',{script:'mobile: getClipboard',args:[]}));return Buffer.from(raw,'base64').toString('utf8');}
 async setClipboard(text:string):Promise<void>{if(text.length>4096)throw Error('Clipboard input exceeds limit');await this.command('/execute/sync','POST',{script:'mobile: setClipboard',args:[{content:Buffer.from(text).toString('base64'),contentType:'plaintext'}]});}
 async close():Promise<void>{if(this.closed)return;try{await this.command('','DELETE');}catch(error){if(!isExpiredAppiumSession(error))throw error;}finally{this.closed=true;}}
}

/** XPath literals never interpolate caption/account/link text as XPath code. */
export function xpathLiteral(text:string):string {
 if(!text.includes("'"))return "'"+text+"'";if(!text.includes('"'))return '"'+text+'"';return 'concat('+text.split("'").map(s=>"'"+s+"'").join(',"\'",')+')';
}
