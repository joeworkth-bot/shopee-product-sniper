import {existsSync} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {settingsSchema} from './contracts.js';
export interface ConnectionCheck {checkedAt:string;python:{fileExists:boolean};meta:{credentialsStored:boolean;liveVerified:false}}
export async function localPythonFileExists(file:string):Promise<boolean> {if(!isAbsolute(file)||/^[\\/]{2}/.test(file)||(process.platform==='win32'&&!/^[a-z]:[\\/]/i.test(file)))return false;let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([lstat(file).then(v=>v.isFile(),()=>false),new Promise<boolean>(r=>{timer=setTimeout(()=>r(false),1000);})]);}finally{if(timer)clearTimeout(timer);}}
/** Local preflight only; it neither submits a prompt nor claims live readiness. */
export async function checkConnection(raw:unknown,root:string):Promise<ConnectionCheck> {const settings=settingsSchema.parse(raw);return {checkedAt:new Date().toISOString(),python:{fileExists:await localPythonFileExists(settings.pythonPath)},meta:{credentialsStored:existsSync(join(root,'private','meta-main.bin')),liveVerified:false}};}
