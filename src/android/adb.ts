import {execFile} from 'node:child_process';
import {createConnection} from 'node:net';
export interface AdbDevice {serial:string;state:string;model:string|null;transportId:string|null}
export interface CommandResult {stdout:string;stderr:string}
export type AdbExecutor=(args:readonly string[],timeoutMs?:number)=>Promise<CommandResult>;
export interface AdbTransport {serial:string;state:string;connection:'USB'|'SOCKET'|'UNKNOWN'}
export function parseTransportInventory(text:string):AdbTransport[]{
  const blocks=[...text.matchAll(/device\s*\{([^{}]*)\}/g)];
  if(text.replace(/device\s*\{[^{}]*\}/g,'').trim())throw new Error('Invalid ADB transport inventory');
  const seen=new Set<string>();
  return blocks.map(m=>{
    const body=m[1]??'';const serial=body.match(/^\s*serial:\s*"([A-Za-z0-9_.:-]+)"\s*$/m)?.[1];
    const state=body.match(/^\s*state:\s*([A-Z]+)\s*$/m)?.[1];
    const connection=body.match(/^\s*connection_type:\s*(USB|SOCKET|UNKNOWN)\s*$/m)?.[1]??'UNKNOWN';
    if(!serial||!state||seen.has(serial)||(body.match(/\bserial:/g)?.length??0)!==1
      ||(body.match(/\bstate:/g)?.length??0)!==1
      ||(body.match(/\bconnection_type:/g)?.length??0)>1)throw new Error('Invalid or duplicate ADB transport');
    seen.add(serial);return {serial,state,connection:connection as AdbTransport['connection']};
  });
}
function readAdbSocketText(port:number,timeoutMs:number,command:string):Promise<string>{
  return new Promise((resolve,reject)=>{
    const socket=createConnection({host:'127.0.0.1',port});let bytes=Buffer.alloc(0);let done=false;
    const finish=(error?:Error,value?:string)=>{if(done)return;done=true;clearTimeout(deadline);socket.destroy();error?reject(error):resolve(value??'');};
    const deadline=setTimeout(()=>finish(new Error('ADB inventory timeout')),timeoutMs);
    socket.on('error',()=>finish(new Error('ADB inventory unavailable')));
    socket.on('end',()=>{if(!done)finish(new Error('Incomplete ADB inventory'));});
    socket.on('connect',()=>socket.write(command.length.toString(16).padStart(4,'0')+command));
    socket.on('data',chunk=>{
      bytes=Buffer.concat([bytes,chunk]);if(bytes.length>1024*1024){finish(new Error('ADB inventory output limit'));return;}
      if(bytes.length<8)return;
      const header=bytes.subarray(0,4).toString();const size=bytes.subarray(4,8).toString();
      if(header!=='OKAY'||!/^[0-9a-fA-F]{4}$/.test(size)){finish(new Error('ADB transport service rejected'));return;}
      const count=parseInt(size,16);if(bytes.length<8+count)return;
      finish(undefined,bytes.subarray(8,8+count).toString('utf8'));
    });
  });
}
/** Consume only the first bounded snapshot from the official ADB tracking service. */
export async function readAdbTransportInventory(port=5037,timeoutMs=5000):Promise<AdbTransport[]>{
  if(!Number.isInteger(port)||port<1||port>65535||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>5000)throw new Error('Invalid ADB inventory budget');
  const startedAt=Date.now();
  try{
    return parseTransportInventory(await readAdbSocketText(port,timeoutMs,'host:track-devices-proto-text'));
  }catch(error){
    if(!(error instanceof Error)||error.message!=='ADB transport service rejected')throw error;
    const remaining=timeoutMs-(Date.now()-startedAt);if(remaining<1)throw new Error('ADB inventory timeout');
    const text=await readAdbSocketText(port,remaining,'host:devices-l');
    const seen=new Set<string>();
    return [...text.matchAll(/^(\S+)\s+(device|offline|unauthorized)\b/gm)].map(m=>{
      const serial=m[1]!,state=m[2]!.toUpperCase();
      if(seen.has(serial))throw new Error('Invalid or duplicate ADB transport');
      seen.add(serial);
      const connection:AdbTransport['connection']=!serial.includes(':')&&!serial.startsWith('emulator-')&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(serial)?'USB':serial.includes(':')?'SOCKET':'UNKNOWN';
      return {serial,state,connection};
    });
  }
}
export function parseDevices(text:string):AdbDevice[]{
  const lines=text.replaceAll('\r','').split('\n').map(l=>l.trim()).filter(Boolean);
  if(lines.shift()!=='List of devices attached')throw new Error('Invalid ADB discovery header');
  const seen=new Set<string>();
  return lines.map(line=>{
    const [serial,state,...fields]=line.split(/\s+/);
    if(!serial||!state||!['device','offline','unauthorized','recovery','sideload','bootloader','no'].includes(state)
      ||fields.some(f=>!/^\S+:\S+$/.test(f)))throw new Error('Invalid ADB device row');
    if(seen.has(serial))throw new Error('Duplicate ADB serial');seen.add(serial);
    const value=(key:string)=>fields.find(f=>f.startsWith(key+':'))?.slice(key.length+1)??null;
    return {serial,state,model:value('model'),transportId:value('transport_id')};
  });
}
export function assertUsbSerial(serial:string):void{
  if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(serial)||serial.startsWith('emulator-'))throw new Error('A physical USB serial is required');
}
/** No shell, no argument echo in errors, and a hard cap on process lifetime/output. */
export async function executeFile(file:string,args:readonly string[],timeoutMs=30000):Promise<CommandResult>{
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)throw new Error('Invalid command timeout');
  return new Promise((resolve,reject)=>{
    execFile(file,[...args],{windowsHide:true,shell:false,timeout:timeoutMs,maxBuffer:2*1024*1024,encoding:'utf8'},(error,stdout,stderr)=>{
      if(error){const e=error as NodeJS.ErrnoException & {killed?:boolean};
        reject(new Error(e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'?'ADB command output limit exceeded':e.killed?'ADB command timeout':`ADB command failed (${e.code??'execution'})`));return;}
      resolve({stdout,stderr});
    });
  });
}
export class AdbClient {
  constructor(readonly executor:AdbExecutor,readonly inventory?:()=>Promise<AdbTransport[]>){}
  static executable(file:string):AdbClient{return new AdbClient((args,timeout)=>executeFile(file,args,timeout),()=>readAdbTransportInventory());}
  async devices():Promise<AdbDevice[]>{return parseDevices((await this.executor(['devices','-l'])).stdout);}
  async forDevice(serial:string,args:readonly string[],timeoutMs?:number):Promise<CommandResult>{
    assertUsbSerial(serial);return this.executor(['-s',serial,...args],timeoutMs);
  }
  async requireUsb(serial:string):Promise<void>{
    assertUsbSerial(serial);const found=(await this.devices()).find(d=>d.serial===serial);
    if(!found||found.state!=='device')throw new Error(`Android device ${found?.state??'disconnected'}`);
    if(this.inventory){const device=(await this.inventory()).find(d=>d.serial===serial);
      if(device?.state!=='DEVICE'||device.connection!=='USB')throw new Error('Device is not on USB');
    }else if(!(await this.forDevice(serial,['get-devpath'])).stdout.trim().startsWith('usb:'))throw new Error('Device is not on USB');
  }
}
