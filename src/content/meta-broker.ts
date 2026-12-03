import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createInterface} from 'node:readline';
import {resolve,join,dirname} from 'node:path';
import {appendFileSync,mkdirSync,readFileSync,renameSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {atomicJson} from '../files.js';
import {ProductDataPending} from './product-data.js';
import {ProductionSafetyError,type MetaCommand,type MetaEvent,type MetaRunner} from './meta-runner.js';

export interface MetaBrokerTransport {run(command:MetaCommand,commit:(event:MetaEvent)=>Promise<void>,signal:AbortSignal):Promise<MetaEvent>;close():Promise<void>}
export class PreAckCancellationUnconfirmed extends Error {}
/** The broker process or its pipe failed (exit, timeout, spawn error); the account itself is not known to be at fault, so a fresh process may be started. */
export class BrokerTransportFailure extends Error {}
const unsentFailures=new WeakSet<Error>();
/** True only when the account broker proves nothing was sent: the first send needs a durable, ACKed `sendAttempted` checkpoint and none was committed. Plain worker exceptions are never marked, so they stay uncertain. */
export function provenUnsent(error:unknown):boolean{return error instanceof Error&&unsentFailures.has(error);}
export interface BrokerTransportOptions {logPath?:string;maxLogBytes?:number}
interface Pending {command:MetaCommand;commit:(event:MetaEvent)=>Promise<void>;done:(e:MetaEvent)=>void;reject:(e:Error)=>void;remove:()=>void;bytes:number;rejection?:{token:string;pendingSha256:string;checkpoint:Record<string,unknown>};cancelled?:boolean}

/** One long-lived account process. A checkpoint line is ACKed only after its durable callback succeeds. */
export class PythonMetaBrokerTransport implements MetaBrokerTransport {
 private child:ChildProcessWithoutNullStreams|undefined;private pending:Pending|undefined;private closed=false;
 private configuration:string|undefined;
 constructor(private readonly scriptPath=resolve('scripts/content/meta_broker.py'),private readonly options:BrokerTransportOptions={}){}
 /** Best-effort, size-capped diagnostics: the broker's stderr and why it ended. Never throws. */
 private log(text:string):void{const path=this.options.logPath;if(!path)return;try{const max=this.options.maxLogBytes??1024*1024,line='['+new Date().toISOString()+'] '+text.slice(0,max).replace(/\s+$/,'')+String.fromCharCode(10);mkdirSync(dirname(path),{recursive:true});let size=0;try{size=statSync(path).size;}catch{}if(size+Buffer.byteLength(line)>max){try{renameSync(path,path+'.1');}catch{}}appendFileSync(path,line);}catch{}}
 async run(command:MetaCommand,commit:(event:MetaEvent)=>Promise<void>,signal:AbortSignal):Promise<MetaEvent>{
  if(this.closed||signal.aborted)throw new BrokerTransportFailure('Meta broker stopped');if(this.pending)throw Error('Broker transport already has an operation');
  const configuration=JSON.stringify([command.pythonPath,command.credentials,command.headed]);
  if(this.configuration&&this.configuration!==configuration)throw Error('Account session configuration changed; drain and restart the broker');
  if(!this.child){this.configuration=configuration;const child=spawn(command.pythonPath,['-u',this.scriptPath],{windowsHide:true,stdio:['pipe','pipe','pipe']});this.child=child;
   const lines=createInterface({input:child.stdout});let processing=Promise.resolve();
   lines.on('line',line=>{processing=processing.then(async()=>{const p=this.pending;if(!p)throw Error('Unsolicited broker response');p.bytes+=Buffer.byteLength(line);if(p.bytes>1024*1024)throw Error('Broker response exceeded protocol bound');const event=JSON.parse(line) as MetaEvent&{requestId?:string;jobId?:string;stage?:string;ack?:string};
    if(event.requestId!==p.command.requestId||event.jobId!==p.command.jobId||event.stage!==p.command.stage)throw Error('Broker envelope identity conflict');
    if(p.rejection&&(p.cancelled?event.type!=='operation_end':event.type!=='submission_cancelled'))throw Error('Invalid cancellation event sequence');
    if(event.type==='operation_end'){if(p.rejection&&!p.cancelled)throw Error('Cancellation receipt missing');p.remove();this.pending=undefined;p.done(event);return;}
    if(event.type==='submission_cancelled'){
     const cp=event.checkpoint,proof=cp?.submissionCancellation as {token?:string;pendingSha256?:string}|undefined,r=p.rejection;
     if(!r||p.cancelled||!event.ack||cp?.sendAttempted!==false||proof?.token!==r.token||proof.pendingSha256!==r.pendingSha256)throw Error('Unsolicited cancellation receipt');
     const base=join(p.command.output,p.command.stage),receipt=JSON.parse(readFileSync(base+'-cancellation-'+r.token+'.json','utf8')),archive=readFileSync(base+'-pending-'+r.token+'.json');
     const expected={...r.checkpoint,sendAttempted:false,submissionCancellation:{token:r.token,pendingSha256:r.pendingSha256}},intent=JSON.parse(readFileSync(base+'-rejection-'+r.token+'.json','utf8')),physical=JSON.parse(readFileSync(base+'-checkpoint.json','utf8'));
     if(JSON.stringify(cp)!==JSON.stringify(expected)||JSON.stringify(physical)!==JSON.stringify(expected)||JSON.stringify(intent)!==JSON.stringify({requestId:p.command.requestId,jobId:p.command.jobId,stage:p.command.stage,token:r.token,pendingSha256:r.pendingSha256,reason:'PRODUCT_DATA_WAIT'}))throw Error('Cancellation checkpoint or intent conflict');
     if(createHash('sha256').update(archive).digest('hex')!==r.pendingSha256||JSON.stringify(receipt.pendingCheckpoint)!==JSON.stringify(JSON.parse(archive.toString('utf8')))||JSON.stringify(receipt.checkpoint)!==JSON.stringify(cp)||receipt.requestId!==p.command.requestId||receipt.jobId!==p.command.jobId||receipt.stage!==p.command.stage||receipt.token!==r.token||receipt.pendingSha256!==r.pendingSha256||receipt.reason!=='PRODUCT_DATA_WAIT'||JSON.stringify(receipt.pendingCheckpoint)!==JSON.stringify(r.checkpoint))throw Error('Cancellation durable proof conflict');
    }
    try{await p.commit(event);}catch(error){
     if(!(error instanceof ProductDataPending||error instanceof ProductionSafetyError)||p.command.operation!=='generate'||event.type!=='submitting'||!event.ack||!/^[a-f0-9-]{36}$/i.test(event.ack)||p.rejection||p.command.checkpoint?.sendAttempted!==false)throw error;
     const raw=readFileSync(join(p.command.output,p.command.stage+'-checkpoint.json')),checkpoint=JSON.parse(raw.toString('utf8')) as Record<string,unknown>;
     if(JSON.stringify(checkpoint)!==JSON.stringify(event.checkpoint))throw Error('Pending physical checkpoint conflict');
     const pendingSha256=createHash('sha256').update(raw).digest('hex');p.rejection={token:event.ack,pendingSha256,checkpoint};
     atomicJson(join(p.command.output,p.command.stage+'-rejection-'+event.ack+'.json'),{requestId:p.command.requestId,jobId:p.command.jobId,stage:p.command.stage,token:event.ack,pendingSha256,reason:'PRODUCT_DATA_WAIT'});
     child.stdin.write(JSON.stringify({operation:'reject-before-submit',requestId:p.command.requestId,token:event.ack,pendingSha256,reason:'PRODUCT_DATA_WAIT'})+'\n');return;
    }
    if(event.type==='submission_cancelled')p.cancelled=true;
    if(event.ack){child.stdin.write(JSON.stringify({operation:'ack',requestId:p.command.requestId,token:event.ack})+'\n');}
   }).catch(error=>{this.fail(error instanceof Error?error:Error('Invalid broker protocol'));});});
   child.stderr.on('data',chunk=>this.log('stderr: '+String(chunk)));child.stdin.on('error',()=>{});child.once('error',error=>{this.log('spawn/pipe error: '+error.message);this.fail(new BrokerTransportFailure('Meta broker could not run: '+error.message));});child.once('close',(code,signal)=>{lines.close();this.log('broker closed: exit code='+code+' signal='+signal+(this.closed?' (expected)':''));if(!this.closed)this.fail(new BrokerTransportFailure('Meta broker ended; reconcile original requests before restarting'));});
  }
  return new Promise((done,reject)=>{const abort=()=>this.fail(new BrokerTransportFailure('Meta broker stopped; original requests must be reconciled'));const deadline=setTimeout(()=>{this.log('command timed out: '+command.operation+' '+command.requestId);this.fail(new BrokerTransportFailure('Meta broker command timed out; original request retained'));},(command.waitSeconds+120)*1000);
   signal.addEventListener('abort',abort,{once:true});this.pending={command,commit,done,reject,bytes:0,remove:()=>{clearTimeout(deadline);signal.removeEventListener('abort',abort);}};
   this.child!.stdin.write(JSON.stringify(command)+'\n');
  });
 }
 private fail(error:Error):void{this.log('operation failed: '+error.message);const p=this.pending;this.pending=undefined;p?.remove();p?.reject(p.rejection?new PreAckCancellationUnconfirmed('Pre-ACK cancellation incomplete; retain original request: '+error.message):error);this.closed=true;this.child?.kill();}
 async close():Promise<void>{this.closed=true;const child=this.child;const p=this.pending;this.pending=undefined;p?.remove();p?.reject(new BrokerTransportFailure('Meta broker stopped'));if(!child)return;await new Promise<void>(done=>{if(child.exitCode!==null||child.signalCode!==null){done();return;}child.once('close',()=>done());child.kill();});}
}

/** `capability` is accepted but ignored: how many requests may be in flight is the owner-chosen queue setting, enforced by the coordinator from the database. The broker still refuses a send while any sent request is unbound. */
export function createMetaBrokerRunner(options:{transport?:MetaBrokerTransport;capability?:unknown;logPath?:string}={}):MetaRunner & {close:()=>Promise<void>}{
 const transport=options.transport??new PythonMetaBrokerTransport(undefined,options.logPath?{logPath:options.logPath}:{});
 const requests=new Map<string,{command:MetaCommand;checkpoint:Record<string,unknown>|null;pending:boolean}>();let tail=Promise.resolve(),closed=false,fenced=false;
 const runner:MetaRunner=async(command,onEvent,signal)=>{
  const execute=async():Promise<MetaEvent>=>{try{return await attempt();}catch(error){if(error instanceof Error&&command.operation==='generate'&&!(error instanceof PreAckCancellationUnconfirmed)&&!command.checkpoint?.sendAttempted&&!requests.get(command.requestId)?.checkpoint?.sendAttempted)unsentFailures.add(error);throw error;}};
  const attempt=async():Promise<MetaEvent>=>{
   if(closed||signal.aborted)throw new BrokerTransportFailure('Meta broker stopped');if(fenced)throw Error('Meta account needs manual action before admission');
   const existing=requests.get(command.requestId);
   if(existing&&(existing.command.jobId!==command.jobId||existing.command.stage!==command.stage||existing.command.prompt!==command.prompt||existing.command.parentRequestId!==command.parentRequestId||existing.command.parentPrompt!==command.parentPrompt||JSON.stringify(existing.command.references)!==JSON.stringify(command.references)))throw Error('Request identity, prompt or references changed');
   if(command.operation==='generate'){
    if(existing?.checkpoint?.sendAttempted||command.checkpoint?.sendAttempted)throw Error('Request already submitted; recover without sending again');
    if([...requests.values()].some(r=>r.pending&&r.checkpoint?.sendAttempted&&(!validConversation(r.checkpoint.conversationUrl)||r.checkpoint.identityBound!==true)))throw Error('Unknown submission blocks new account admission');
   }else if(!command.checkpoint?.sendAttempted&&!existing?.checkpoint?.sendAttempted)throw Error('Resume requires an original submitted checkpoint');
   const record=existing??{command:structuredClone(command),checkpoint:command.checkpoint?structuredClone(command.checkpoint):null,pending:false};requests.set(command.requestId,record);
   let last:MetaEvent|undefined;
   const commit=async(event:MetaEvent)=>{
    const cp=event.checkpoint;
    if(cp&&Object.keys(cp).length){
     if(cp.requestId!==command.requestId||cp.jobId!==command.jobId||cp.stage!==command.stage)throw Error('Broker checkpoint identity conflict');
     if(command.parentRequestId&&(cp.parentRequestId!==command.parentRequestId||cp.conversationUrl!==command.conversationUrl))throw Error('Broker continuation identity conflict');
     if(cp.sendAttempted){
      if(cp.prompt!==command.prompt)throw Error('Broker full prompt identity conflict');
      const refs=cp.references as Array<{role?:unknown;path?:unknown;sha256?:unknown}>|undefined;
      if(!Array.isArray(refs)||refs.length!==command.references.length||refs.some((r,i)=>r.role!==command.references[i]!.role||r.sha256!==command.references[i]!.sha256||typeof r.path!=='string'||resolve(r.path)!==resolve(command.references[i]!.path)))throw Error('Broker reference identity conflict');
     }
     if(cp.conversationUrl!=null){if(!validConversation(cp.conversationUrl))throw Error('Invalid broker conversation identity');
      if(command.excludedConversationUrls?.includes(String(cp.conversationUrl))||[...requests].some(([id,r])=>id!==command.requestId&&r.command.jobId!==command.jobId&&r.checkpoint?.conversationUrl===cp.conversationUrl))throw Error('Conversation belongs to another request');
      if(record.checkpoint?.conversationUrl&&record.checkpoint.conversationUrl!==cp.conversationUrl)throw Error('Conversation changed for an existing request');
     }
    }
    if(['result','text','downloaded'].includes(event.type)&&(!cp?.completed||!validConversation(cp.conversationUrl)))throw Error('Result receipt identity incomplete');
    // The caller commits request + job before this Promise resolves and transport ACKs.
    onEvent(event);if(cp)record.checkpoint=structuredClone(cp);
    if(cp?.sendAttempted)record.pending=true;
    if(['result','text','downloaded','invalid'].includes(event.type)||event.beforeSubmission===true)record.pending=false;
    if(event.code==='META_LIMIT'||event.code==='META_SESSION')fenced=true;last=event;
   };
   try{const result=await transport.run(command,commit,signal);if(result.type!=='operation_end'&&result!==last)await commit(result);return result.type==='operation_end'?last??{type:'waiting',reason:'No broker receipt'}:result;}
   catch(error){fenced=true;await transport.close();throw error;}
  };
  const result=tail.then(execute);tail=result.then(()=>{},()=>{});return result;
 };
 runner.accountBroker=true;runner.close=async()=>{closed=true;await transport.close();await tail;};
 return runner as MetaRunner & {close:()=>Promise<void>};
}
function validConversation(url:unknown):url is string{return typeof url==='string'&&/^https:\/\/www\.meta\.ai\/prompt\/[A-Za-z0-9_-]+\/?$/.test(url);}
