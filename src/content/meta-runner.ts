import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {resolve} from 'node:path';
import type {Asset,MetaStage,ResultObservation} from './contracts.js';
export interface MetaCommand {operation:'generate'|'resume';parentPrompt?:string;parentRequestId?:string;analysisRepair?:boolean;nativePlan?:boolean;jobId:string;requestId:string;stage:MetaStage;prompt:string;references:Asset[];conversationUrl:string|null;checkpoint:Record<string,unknown>|null;credentials:string;output:string;headed:boolean;waitSeconds:number;pythonPath:string;excludedConversationUrls?:string[];requireReferenceIdentity?:boolean;videoOnly?:boolean}
export class ProductionSafetyError extends Error {}
export interface MetaEvent {observation?:ResultObservation;type:string;checkpoint?:Record<string,unknown>;path?:string;reason?:string;beforeSubmission?:boolean;code?:'META_LIMIT'|'META_SESSION'|'META_INPUT'}
export type MetaRunner=((command:MetaCommand,onEvent:(event:MetaEvent)=>void,signal:AbortSignal)=>Promise<MetaEvent>) & {accountBroker?:boolean;close?:()=>Promise<void>};
/** JSONL is bounded and checkpoint delivery is synchronous before accepting a result. */
export const runMetaWorker:MetaRunner=(command,onEvent,signal)=>new Promise((done,reject)=>{
 if(signal.aborted){reject(new Error('Worker stopped'));return;}
 const child=spawn(command.pythonPath,['-u',resolve('scripts/content/meta_worker.py')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 let final:MetaEvent|undefined,bytes=0,protocolError=false;
 const lines=createInterface({input:child.stdout}),abort=()=>child.kill();signal.addEventListener('abort',abort,{once:true});
 lines.on('line',line=>{bytes+=Buffer.byteLength(line);if(bytes>1024*1024){protocolError=true;child.kill();return;}try{const event=JSON.parse(line) as MetaEvent;if(!event||typeof event.type!=='string')throw Error();onEvent(event);final=event;}catch{protocolError=true;child.kill();}});
 child.stderr.on('data',()=>{});child.once('error',reject);
 const deadline=setTimeout(()=>child.kill(),(command.waitSeconds+120)*1000);
 child.once('close',()=>{clearTimeout(deadline);signal.removeEventListener('abort',abort);lines.close();protocolError?reject(new Error('Invalid worker protocol')):done(final??{type:'waiting',reason:'Worker ended before a result was received'});});
 child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(command)+'\n');
});
