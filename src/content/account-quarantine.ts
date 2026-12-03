import {z} from 'zod';
import {readFileSync,lstatSync,existsSync,mkdirSync,writeFileSync,openSync,fsyncSync,closeSync,renameSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {acquireLock} from '../files.js';
import {sha256} from './copy-review.js';
import {MAX_PRODUCTION_PROMPT_CODE_POINTS} from './prompt-presets.js';
export const quarantineRequestSchema=z.object({requestId:z.string().min(1).max(100),jobId:z.string().min(1).max(100),stage:z.enum(['analysis','copy','image','video','ugc','caption']),promptHash:z.string().regex(/^[a-f0-9]{64}$/),accountRef:z.literal('meta-main'),sendAttempted:z.boolean(),state:z.literal('unknown'),createdAt:z.iso.datetime()}).strict();
export const accountQuarantineSchema=z.object({version:z.literal(1),accountRef:z.literal('meta-main'),createdAt:z.iso.datetime(),requests:z.array(quarantineRequestSchema).max(1000)}).strict();
export type AccountQuarantine=z.infer<typeof accountQuarantineSchema>;
export function quarantinePath(root:string):string{return join(root,'private','meta-account-quarantine.json');}
export function assertPrivatePath(root:string):void{for(const path of [root,join(root,'private'),quarantinePath(root)])if(existsSync(path)&&lstatSync(path).isSymbolicLink())throw new Error('Linked quarantine path rejected');}
export function readAccountQuarantine(root:string):AccountQuarantine|null{assertPrivatePath(root);const path=quarantinePath(root);if(!existsSync(path))return null;const value=accountQuarantineSchema.parse(JSON.parse(readFileSync(path,'utf8')));return value.requests.length?value:null;}
export function accountQuarantined(root:string):boolean{try{return !!readAccountQuarantine(root);}catch{return true;}}
export function assertAccountAvailable(root:string):void{if(accountQuarantined(root))throw new Error('บัญชี Meta อยู่ใน quarantine: ตรวจและจัดการคำขอเดิมก่อนเตรียมหรือผลิต');}
export function accountQuarantineState(root:string){const quarantine=readAccountQuarantine(root);return {quarantine,hash:sha256(JSON.stringify(quarantine))};}
function writeAtomicQuarantine(root:string,value:AccountQuarantine):void{const pending=join(root,'private','.meta-quarantine-'+randomUUID()+'.pending');try{const fd=openSync(pending,'wx',0o600);try{writeFileSync(fd,JSON.stringify(value,null,2));fsyncSync(fd);}finally{closeSync(fd);}assertPrivatePath(root);renameSync(pending,quarantinePath(root));}finally{if(existsSync(pending))unlinkSync(pending);}}
export const quarantineProofSchema=z.object({expectedHash:z.string().regex(/^[a-f0-9]{64}$/),requestId:z.string().min(1).max(100),capturedPrompt:z.string().min(1).refine(value=>Array.from(value).length<=MAX_PRODUCTION_PROMPT_CODE_POINTS,'Prompt เกิน 60,000 ตัวอักษร'),conversationUrl:z.url().max(2000).refine(value=>{const url=new URL(value);return url.protocol==='https:'&&['meta.ai','www.meta.ai'].includes(url.hostname)&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&/^\/prompt\/[a-zA-Z0-9_-]+$/.test(url.pathname);},'Use the exact existing Meta conversation URL'),completed:z.literal(true)}).strict();
export async function resolveAccountQuarantine(root:string,raw:unknown):Promise<{resolved:boolean;remaining:number}>{
 const proof=quarantineProofSchema.parse(raw);assertPrivatePath(root);const release=acquireLock(join(root,'private'),'.meta-quarantine-owner.json');
 try{const current=accountQuarantineState(root);if(current.hash!==proof.expectedHash||!current.quarantine)throw new Error('Quarantine state changed');const request=current.quarantine.requests.find(r=>r.requestId===proof.requestId);if(!request||sha256(proof.capturedPrompt)!==request.promptHash)throw new Error('Original request identity/prompt proof mismatch');
 const audit=join(root,'private','meta-quarantine-resolutions.jsonl');if(existsSync(audit)&&lstatSync(audit).isSymbolicLink())throw new Error('Linked resolution audit rejected');
 const fd=openSync(audit,'a',0o600);try{writeFileSync(fd,JSON.stringify({requestId:request.requestId,promptHash:request.promptHash,accountRef:request.accountRef,conversationUrl:proof.conversationUrl,completedConfirmedBy:'human',at:new Date().toISOString()})+'\n');fsyncSync(fd);}finally{closeSync(fd);}
 const requests=current.quarantine.requests.filter(r=>r.requestId!==request.requestId);writeAtomicQuarantine(root,{...current.quarantine,requests});if(!requests.length)unlinkSync(quarantinePath(root));return {resolved:true,remaining:requests.length};
 }finally{release();}
}
export async function persistAccountQuarantine(root:string,records:unknown[]):Promise<void>{
 assertPrivatePath(root);const incoming=z.array(quarantineRequestSchema).max(1000).parse(records);mkdirSync(join(root,'private'),{recursive:true});
 const release=acquireLock(join(root,'private'),'.meta-quarantine-owner.json');
 try{const previous=readAccountQuarantine(root),requests=new Map(previous?.requests.map(r=>[r.requestId,r])??[]);for(const request of incoming){const old=requests.get(request.requestId);if(old&&JSON.stringify(old)!==JSON.stringify(request))throw new Error('Quarantine request identity changed');requests.set(request.requestId,request);}
 if(previous&&requests.size===previous.requests.length||!requests.size)return;
 const value=accountQuarantineSchema.parse({version:1,accountRef:'meta-main',createdAt:previous?.createdAt??new Date().toISOString(),requests:[...requests.values()]});
 writeAtomicQuarantine(root,value);
 }finally{release();}
}
