import {createHash} from 'node:crypto';
import {readFileSync,lstatSync,readdirSync} from 'node:fs';
import {resolve,relative,isAbsolute,join,sep,dirname} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {ContentService} from './service.js';
import type {ContentStore} from './database.js';
import type {ContentJob,MetaRequest} from './contracts.js';
import {resultBudgetExhausted,MAX_RECOVERY_CHECKS,identifiedMetaRequest,isolatedRestoredRequest,isolatedInterruptedRequest} from './recovery.js';
import {assertNoAccountLimit} from './account-limit.js';
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fileHash=(p:string)=>createHash('sha256').update(readFileSync(p)).digest('hex');
const receiptKey=(id:string)=>'meta-no-video-receipt:'+id;
const commandKey=(id:string)=>'meta-no-video-command:'+id;
export const noVideoBody=z.object({fingerprint:z.string().regex(/^[a-f0-9]{64}$/),expectedUpdatedAt:z.iso.datetime(),conversationUrl:z.string().url(),operatorConfirmedNoVideo:z.literal(true),note:z.string().trim().min(1).max(1000)}).strict();
export type NoVideoBody=z.infer<typeof noVideoBody>;
export interface NoVideoResult {outcome:'operator-confirmed-no-video'|'result-checks-exhausted-no-video';jobId:string;requestId:string;at:string}
interface Receipt {resolution?:MetaRequest['resolution'];schemaVersion:1;outputFolder:string;actionId:string;basis:'operator-inspected-original-conversation'|'result-check-budget-exhausted';evidenceHash:string;files:Array<{path:string;sha256:string}>;originalRequest:unknown;originalJob:unknown;note:string;result:NoVideoResult}
function immutable(store:ContentStore,j:ContentJob){const r=j.operationId?store.request(j.operationId):undefined;return {jobId:j.id,requestId:j.operationId,stage:j.stage,submissions:j.submissions,product:j.product,channel:j.channel,plan:j.plan,checkpoint:j.checkpoint,promptHash:r?.promptHash,requestCheckpoint:r?.checkpoint};}
function noPublishedResult(store:ContentStore,j:ContentJob){if(j.videoAssetId||j.sceneAssetId||j.checkpoint?.completed||j.checkpoint?.completedInvalid||j.checkpoint?.downloadedPath||j.checkpoint?.textPath)throw Error('Original result already exists');const assetIdx=store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_asset_projection'").get()?'INDEXED BY content_asset_projection':'';if(store.db.prepare(`SELECT 1 FROM assets ${assetIdx} WHERE json_extract(json,'$.jobId')=? AND json_extract(json,'$.role') IN ('video','scene') LIMIT 1`).get(j.id)||store.db.prepare('SELECT 1 FROM packages WHERE job_id=? LIMIT 1').get(j.id))throw Error('Original result/package already exists');if(store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? OR package_id IN (SELECT id FROM packages WHERE job_id=?) LIMIT 1").get(j.id,j.id)||store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_queue'").get()&&store.db.prepare("SELECT 1 FROM android_queue WHERE package_id=? OR package_id IN (SELECT id FROM packages WHERE job_id=?) LIMIT 1").get(j.id,j.id))throw Error('Publication evidence requires reconciliation');}
function originalFile(root:string,p:string){const base=resolve(root),target=resolve(p),rel=relative(base,target);if(isAbsolute(rel)||rel.startsWith('..'+sep)||rel==='..')throw Error('Original evidence outside content root');let cursor=base;for(const part of rel.split(sep)){cursor=join(cursor,part);if(lstatSync(cursor).isSymbolicLink())throw Error('Linked original evidence');}if(!lstatSync(target).isFile())throw Error('Original evidence is not a file');return target;}
function noResultFiles(folder:string){for(const entry of readdirSync(folder,{withFileTypes:true})){const p=join(folder,entry.name);if(entry.isSymbolicLink())throw Error('Linked original output');if(entry.isDirectory())noResultFiles(p);else if(/(?:^|[._-])(video|scene|response|result|download)(?:[._-]|$)|\.(?:mp4|webm|mov|m4v|avi|partial|part|tmp)$/i.test(entry.name))throw Error('Physical original result requires reconciliation');}}
/** A FAILED label or a timeout alone can never authorize another send. */
export function confirmedNoVideo(store:ContentStore,j:ContentJob):boolean {try{const r=j.operationId?store.request(j.operationId):undefined,proof=r?store.cached<Receipt>(receiptKey(r.id)):undefined;if(!r||r.status!=='FAILED'||!proof||proof.schemaVersion!==1||!['operator-inspected-original-conversation','result-check-budget-exhausted'].includes(proof.basis)||proof.result.jobId!==j.id||proof.result.requestId!==r.id||proof.evidenceHash!==digest(immutable(store,j))||!identifiedMetaRequest(r)||!isDeepStrictEqual(j.checkpoint,r.checkpoint))return false;if(!isDeepStrictEqual(r.resolution,proof.resolution))return false;noPublishedResult(store,j);noResultFiles(proof.outputFolder);return proof.files.length===3&&proof.files.every(f=>fileHash(f.path)===f.sha256);}catch{return false;}}
export function noVideoCommand(store:ContentStore,jobId:string,actionId:string){const command=store.cached<{hash:string;result:NoVideoResult}>(commandKey(actionId));if(command&&command.result.jobId!==jobId)throw Error('No-video command conflict');return {actionId,recorded:!!command,command:command??null};}
/** Read-only current evidence; it does not classify absent media as a failure. */
export function noVideoSnapshot(s:ContentService,id:string,owned=false){
 assertNoAccountLimit(s.store);if(s.accountQuarantined())throw Error('Meta session requires inspection');if(!owned&&s.isJobBusy(id))throw Error('Job operation in progress');
 const j=s.getJob(id),r=j.operationId?s.store.request(j.operationId):undefined;
 if(!j.studio||j.state!=='DEFERRED'||j.stage!=='ugc'||j.submissions!==1||!r||r.jobId!==j.id||r.stage!==j.stage||r.status!=='WAITING'||r.recovery?.scope!=='job'||!identifiedMetaRequest(r))throw Error('An identified original video request is required');
 if(r.checkpoint?.blockedCode||!isDeepStrictEqual(j.checkpoint,r.checkpoint)||j.checkpoint?.jobId!==j.id||j.checkpoint.requestId!==r.id||j.checkpoint.stage!=='ugc'||typeof j.checkpoint.prompt!=='string'||createHash('sha256').update(j.checkpoint.prompt).digest('hex')!==r.promptHash||j.plan.videoPrompt!==j.checkpoint.prompt||j.conversationUrl!==j.checkpoint.conversationUrl)throw Error('Original request identity changed');
 const pending=s.store.db.prepare("SELECT id FROM meta_requests WHERE status IN ('SUBMITTING','SUBMITTED','WAITING')").all() as {id:string}[];if(!pending.some(x=>x.id===r.id)||pending.some(x=>{const peer=s.store.request(x.id);return x.id!==r.id&&!identifiedMetaRequest(peer)&&(!peer||(!isolatedRestoredRequest(s,peer)&&!isolatedInterruptedRequest(s,peer)));}))throw Error('Another original request requires reconciliation');
 const latest=s.store.db.prepare('SELECT id FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? ORDER BY revision DESC LIMIT 1').get(j.batchId,j.channelId,j.product.shopId+':'+j.product.itemId) as {id:string}|undefined;if(latest?.id!==j.id||s.generationSuppressed(j))throw Error('Original job superseded or held');
 const current=s.store.channel(j.channelId);if(!current||current.deviceId!==j.channel.deviceId||current.publishingAccountId!==j.channel.publishingAccountId)throw Error('Original account binding changed');
 const chainId=s.store.cached<string>('production-recovery:job:'+j.id),chain=chainId?s.store.cached<{activeJobId:string;state:string;maxRetries:number;retriesUsed:number}>('production-recovery:chain:'+chainId):undefined;if(!chain||chain.activeJobId!==j.id||chain.state!=='active')throw Error('Original production retry chain unavailable');
 noPublishedResult(s.store,j);
 const cp=originalFile(s.root,join(s.outputPath(j),'ugc-checkpoint.json'));noResultFiles(dirname(cp));if(!isDeepStrictEqual(JSON.parse(readFileSync(cp,'utf8')),j.checkpoint))throw Error('Physical original checkpoint changed');
 const refs=j.checkpoint.references as Array<{role:string;path:string;sha256:string}>|undefined;if(!refs||!isDeepStrictEqual(refs.map(x=>x.role),['presenter','product']))throw Error('Original references missing');
 const files=[{path:cp,sha256:fileHash(cp)}];for(const [index,ref]of refs.entries()){const id=index===0?j.channel.presenterAssetId:j.product.productAssetId,a=id?s.store.asset(id):undefined;if(!a||resolve(ref.path)!==resolve(a.path)||ref.sha256!==a.sha256||ref.role!==a.role)throw Error('Original reference identity changed');const p=originalFile(s.root,ref.path);if(fileHash(p)!==ref.sha256)throw Error('Original reference bytes changed');files.push({path:p,sha256:ref.sha256});}
 return {job:j,request:r,files,chain,fingerprint:digest({job:j,request:r,files,chain}),expectedUpdatedAt:j.updatedAt,conversationUrl:j.conversationUrl!};
}
export function validateNoVideo(s:ContentService,id:string,raw:unknown,owned=false){const body=noVideoBody.parse(raw),snapshot=noVideoSnapshot(s,id,owned);if(body.fingerprint!==snapshot.fingerprint||body.expectedUpdatedAt!==snapshot.expectedUpdatedAt||body.conversationUrl!==snapshot.conversationUrl)throw Error('Original evidence changed; read a fresh preview');return {body,snapshot};}
/** Observation is evidence of an empty received result, never proof of provider failure. */
export function deadlineObservation(r:MetaRequest):'no_response'|'no_video'|'response_in_progress'|null {
 if(r.recovery?.observation==='response_in_progress')return r.stage==='ugc'&&r.checkpoint?.videoOnly===true&&typeof r.checkpoint.parentRequestId==='string'&&!r.checkpoint.videoSaved&&!r.checkpoint.downloadedPath&&resultBudgetExhausted(r)?'response_in_progress':null;
 if(r.recovery?.observation!==undefined)return r.recovery.observation==='no_response'||r.recovery.observation==='no_video'?r.recovery.observation:null;
 if(r.recovery?.reason==='ยังไม่พบวิดีโอในคำตอบของ Meta')return 'no_video';
 const match=/^ยังไม่พบคำตอบจาก Meta ในแชทนี้ \(พบ (\d+) ข้อความ ต้องมากกว่า (\d+)\)$/.exec(r.recovery?.reason??'');
 if(!match)return null;const count=Number(match[1]),baseline=Number(match[2]);
 return Number.isSafeInteger(count)&&Number.isSafeInteger(baseline)&&count<=baseline&&r.checkpoint?.responseCount===baseline?'no_response':null;
}
/** Read-only automatic deadline proof. Unknown sends and any physical/received result stay fenced. */
export function exhaustedNoVideoSnapshot(s:ContentService,id:string,owned=false){
 const snapshot=noVideoSnapshot(s,id,owned),r=snapshot.request;
 if(!r.recovery?.exhausted||r.recovery.manual||!resultBudgetExhausted(r)||r.recovery.nextCheckAt!==null)throw Error('Original result checks are not exhausted');
 if(!deadlineObservation(r))throw Error('Original result is unreadable or unclassified; replacement requires a readable result');
 return snapshot;
}
function commitSnapshot(s:ContentService,id:string,actionId:string,snapshot:ReturnType<typeof noVideoSnapshot>,basis:Receipt['basis'],note:string,commandHash:string){
 const j=snapshot.job,r=snapshot.request,at=new Date().toISOString(),automatic=basis==='result-check-budget-exhausted';
 const result:NoVideoResult={outcome:automatic?'result-checks-exhausted-no-video':'operator-confirmed-no-video',jobId:id,requestId:r.id,at};
 const originalJob=structuredClone(j),originalRequest=structuredClone(r);
 const reason=automatic&&deadlineObservation(r)==='no_response'?'ไม่ได้รับคำตอบจาก Meta ภายในเวลารับผลที่กำหนด':automatic?(r.recovery?.windowDeadline?'ไม่พบวิดีโอภายในเวลารับผลที่ตั้งไว้':'ไม่พบวิดีโอหลังตรวจผลครบ '+MAX_RECOVERY_CHECKS+' รอบ'):'Operator confirmed no video in original Meta response';
 if(automatic){const observation=deadlineObservation(r);if(!observation)throw Error('Deadline observation unavailable');r.resolution={kind:'result_deadline',observation,providerOutcome:'unknown',receiptId:actionId,at};}
 r.status='FAILED';r.recovery={...r.recovery!,exhausted:true,nextCheckAt:null,manual:false,reason};r.updatedAt=at;
 j.state='NEEDS_FIX';j.error=reason;s.store.putRequest(r);s.saveJob(j);
 const receipt:Receipt={schemaVersion:1,...(r.resolution?{resolution:r.resolution}:{}),outputFolder:dirname(snapshot.files[0]!.path),actionId,basis,evidenceHash:digest(immutable(s.store,j)),files:snapshot.files,originalJob,originalRequest,note,result};
 s.store.cache(receiptKey(r.id),receipt);s.store.cache(commandKey(actionId),{hash:commandHash,result});s.refreshRuns();return result;
}
/** Called by the coordinator only after its one original broker has closed. */
export function commitNoVideo(s:ContentService,id:string,actionId:string,raw:unknown){
 const body=noVideoBody.parse(raw);if(!/^[A-Za-z0-9_-]{8,128}$/.test(actionId))throw Error('Invalid no-video command');const commandHash=digest([id,body]);
 return s.store.db.transaction(()=>{const prior=s.store.cached<{hash:string;result:NoVideoResult}>(commandKey(actionId));if(prior){if(prior.hash!==commandHash)throw Error('No-video command conflict');return prior.result;}
 const {snapshot}=validateNoVideo(s,id,body,true);return commitSnapshot(s,id,actionId,snapshot,'operator-inspected-original-conversation',body.note,commandHash);
 }).immediate();
}
/** User-approved deadline policy, not a claim that the provider never generated media. */
export function commitExhaustedNoVideo(s:ContentService,id:string){
 return s.store.db.transaction(()=>{const job=s.getJob(id),actionId='auto-no-video-'+job.operationId,prior=s.store.cached<{hash:string;result:NoVideoResult}>(commandKey(actionId));if(prior){if(!confirmedNoVideo(s.store,job)||prior.hash!==digest([id,job.operationId,'result-check-budget-exhausted']))throw Error('Deadline receipt changed');return prior.result;}const snapshot=exhaustedNoVideoSnapshot(s,id,true);
 return commitSnapshot(s,id,actionId,snapshot,'result-check-budget-exhausted','Configured original-result check budget exhausted without received media',digest([id,snapshot.request.id,'result-check-budget-exhausted']));
 }).immediate();
}
