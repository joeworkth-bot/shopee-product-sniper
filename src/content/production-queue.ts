import {isPermanentlyFailed} from './permanent-failure.js';
import {isWorkspaceHidden} from './workspace-reset.js';
import {isRestoredHistory,isProductRetired} from './product-retirement.js';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {z} from 'zod';
import type {ContentStore} from './database.js';
import type {ContentJob} from './contracts.js';
import {identifier} from './contracts.js';
import type {AndroidBinding,AndroidDevice} from '../android/contracts.js';
import {dataWaiting} from './product-data.js';
import {ProductionRecovery} from './production-recovery.js';
import {classifySlot,type MetaSlotState} from './meta-inflight.js';
import {identifiedMetaRequest,isolatedProduct,isolatedRestoredRequest,isolatedInterruptedRequest} from './recovery.js';

export const productionQueueSettingsSchema=z.object({concurrency:z.number().int().min(1).max(5),batchSize:z.union([z.literal(5),z.literal(10),z.literal(15),z.literal(20),z.literal(25),z.literal(30),z.literal(35),z.null()]),deviceOrder:z.array(identifier).max(100).default([]),channelOrder:z.record(identifier,z.array(identifier).max(100)).default({})}).strict();
export type ProductionQueueSettings=z.infer<typeof productionQueueSettingsSchema>;
export interface ProductionClaim {jobId:string;deviceId:string;channelId:string;productKey:string;batchId:string;turnId:string;settingsRevision:number;counted:boolean;createdAt:string;releasedAt?:string;retryOfJobId?:string;logicalSequence?:number}
interface ReconciliationOptions {supersededUnsent?:(job:ContentJob)=>boolean;isBusy?:(id:string)=>boolean;held?:(job:ContentJob)=>boolean;productionRecovery?:boolean}
export interface ProductionPreview {jobId:string;deviceId:string;channelId:string;productTitle:string;channelName:string;deviceName:string}
interface Turn {id:string;channelId:string|null;batchId:string|null;products:string[];batchSize:number|null}
interface QueueState {lastDeviceId:string|null;turns:Record<string,Turn>;claims:ProductionClaim[]}
interface Scope {devices:AndroidDevice[];bindings:AndroidBinding[]}
interface PreviewReads {scope:Scope;retries:Set<string>;suppression:Map<string,boolean>;batches:Map<string,boolean>;runs:Map<string,Set<string>>;unreleased?:Set<string>;countedPairs?:Set<string>;turnFirst?:Map<string,string>}
const checksum=(value:string)=>createHash('sha256').update(value).digest('hex');
const empty=():QueueState=>({lastDeviceId:null,turns:{},claims:[]});
const queueStateCache=new WeakMap<object,{stamp:string;state:QueueState}>();
const CLAIMS_ARCHIVE_AGE_MS=7*86400000;
const terminal=new Set(['APPROVED','NEEDS_REVIEW','NEEDS_FIX','CANCELLED','FAILED']);
const unique=(values:string[])=>new Set(values).size===values.length;
/** Proof is scoped to the queue, identity adapter and provider transport source, never a UI flag. */
export function productionSourceHash(root=process.cwd()):string {return checksum(['src/content/product-retirement.ts','src/content/product-data.ts','src/content/production-queue.ts','src/content/production-drain.ts','src/content/direct.ts','src/content/production-recovery.ts','src/content/coordinator.ts','src/content/meta-runner.ts','src/content/meta-broker.ts','scripts/content/meta_worker.py','scripts/content/meta_broker.py'].map(p=>p+':'+(existsSync(resolve(root,p))?checksum(readFileSync(resolve(root,p),'utf8')):'missing')).join('\n'));}
const processFingerprints=new Map<string,string>();
function processSourceHash(){const root=resolve(process.cwd());if(!processFingerprints.has(root))processFingerprints.set(root,productionSourceHash(root));return processFingerprints.get(root)!;}

/** Durable admission ordering. Preview/progress never reserve a job or modify business data. */
export class ProductionQueue {
 readonly sourceHash=processSourceHash();
 constructor(readonly store:ContentStore){}
 private table(name:string){return !!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);}
 private scope(all=false):Scope {
  const read=<T>(table:string):T[]=>this.table(table)?(this.store.db.prepare('SELECT json FROM '+table+' ORDER BY rowid').all() as {json:string}[]).map(r=>JSON.parse(r.json) as T):[];
  const devices=read<AndroidDevice>('android_devices');
  const channels=new Map(read<{channelId:string;state:string}>('channel_controls').map(c=>[c.channelId,c.state]));
  const current=new Map((this.store.db.prepare("SELECT id,json_extract(json,'$.deviceId','$.publishingAccountId') binding FROM channels").all() as {id:string;binding:string}[]).map(c=>[c.id,JSON.parse(c.binding) as [string|null,string|null]]));
  const bindings=read<AndroidBinding>('android_bindings').filter(b=>(all?(channels.get(b.channelId)??'ACTIVE')!=='ARCHIVED':b.enabled&&!b.paused&&(channels.get(b.channelId)??'ACTIVE')==='ACTIVE')&&current.get(b.channelId)?.[0]===b.serial&&current.get(b.channelId)?.[1]===b.accountId);
  return {devices:devices.filter(d=>(all||!d.paused)&&bindings.some(b=>b.serial===d.serial)),bindings};
 }
 settings(){const record=this.store.cached<{revision:number;value:unknown}>('production-queue-settings')??{revision:1,value:{concurrency:1,batchSize:null,deviceOrder:[],channelOrder:{}}};const stored=record.value as {concurrency?:unknown}|null,value=productionQueueSettingsSchema.parse(stored&&typeof stored.concurrency==='number'&&stored.concurrency>5?{...stored,concurrency:5}:record.value),scope=this.scope(true),ids=scope.devices.map(d=>d.serial);value.deviceOrder=[...value.deviceOrder.filter(id=>ids.includes(id)),...ids.filter(id=>!value.deviceOrder.includes(id))];for(const device of ids){const channels=scope.bindings.filter(b=>b.serial===device).sort((a,b)=>a.order-b.order).map(b=>b.channelId),saved=value.channelOrder[device]??[];value.channelOrder[device]=[...saved.filter(id=>channels.includes(id)),...channels.filter(id=>!saved.includes(id))];}for(const id of Object.keys(value.channelOrder))if(!ids.includes(id))delete value.channelOrder[id];return {revision:z.number().int().positive().parse(record.revision),value};}
 /** Meta requests in flight for display: sending and awaiting count toward the owner-chosen limit, stalled does not. */
 inFlightSummary(){const out={sending:0,awaiting:0,stalled:0};for(const c of this.activeClaims()){const state=this.slotOf(c);if(state==='sending'||state==='awaiting'||state==='stalled')out[state]++;}return {...out,inFlight:out.sending+out.awaiting,limit:this.settings().value.concurrency};}
 /** Slot state of the live claim of a job, or null when it has none. */
 slotForJob(jobId:string):MetaSlotState|null{const c=this.activeClaims().find(x=>x.jobId===jobId);return c?this.slotOf(c):null;}
 setSettings(revision:number,raw:unknown,key:string){
  const value=productionQueueSettingsSchema.parse(raw),hash=checksum(JSON.stringify({revision,value}));identifier.parse(key);
  return this.store.db.transaction(()=>{const old=this.store.cached<{hash:string;result:ReturnType<ProductionQueue['settings']>}>('production-queue-command:'+key);if(old){if(old.hash!==hash)throw Error('Production queue command conflict');return old.result;}if(this.settings().revision!==revision)throw Error('Production queue revision conflict');const {devices,bindings}=this.scope(true);if(!unique(value.deviceOrder)||value.deviceOrder.length>0&&value.deviceOrder.length!==devices.length||value.deviceOrder.some(id=>!devices.some(d=>d.serial===id)))throw Error('Production device order conflict');for(const [device,ids]of Object.entries(value.channelOrder))if(!devices.some(d=>d.serial===device)||!unique(ids)||ids.length>0&&ids.length!==bindings.filter(b=>b.serial===device).length||ids.some(id=>!bindings.some(b=>b.serial===device&&b.channelId===id)))throw Error('Production channel order conflict');const result={revision:revision+1,value};this.store.cache('production-queue-settings',result);this.store.cache('production-queue-command:'+key,{hash,result});return result;}).immediate();
 }
 managed():boolean{return this.table('android_devices')&&!!this.store.db.prepare('SELECT 1 FROM android_devices LIMIT 1').get()||this.table('android_bindings')&&!!this.store.db.prepare('SELECT 1 FROM android_bindings LIMIT 1').get();}
 bindingHeld(job:ContentJob,ignoreDevicePause=false):boolean {if(!this.managed())return false;const scope=this.scope(ignoreDevicePause);return !scope.devices.some(d=>d.serial===job.channel.deviceId)||!scope.bindings.some(b=>b.enabled&&!b.paused&&b.channelId===job.channelId&&b.serial===job.channel.deviceId&&b.accountId===job.channel.publishingAccountId);}
 /** Where a live claim stands against Meta, from durable job/request rows (see meta-inflight.ts). */
 private slotOf(c:ProductionClaim):MetaSlotState{const job=this.store.job(c.jobId),request=job?.operationId?this.store.request(job.operationId):undefined;if(!c.releasedAt&&request&&isolatedInterruptedRequest({store:this.store},request))return 'stalled';if(!c.releasedAt&&job?.state==='BLOCKED'&&request?.recovery?.scope!=='account'&&!!new ProductionRecovery(this.store).chain(job.id)?.holdReason&&(!request||!['SUBMITTING','SUBMITTED','WAITING'].includes(request.status)||identifiedMetaRequest(request)))return 'awaiting';return classifySlot({claim:c,job,request});}
 /** Products of a turn including live (not yet settled) claims, so waiting clips cannot overshoot batchSize. A retry of an already counted product adds nothing (same rule as finishClaim). */
 private turnCount(state:QueueState,turn:Turn,countedPairs?:Set<string>,liveClaims?:ProductionClaim[]):number{const counted=countedPairs??new Set(state.claims.filter(c=>c.counted).map(c=>`${c.batchId}:${c.channelId}:${c.productKey}`)),keys=new Set(turn.products);for(const c of liveClaims??state.claims)if(c.turnId===turn.id&&!c.counted&&!c.releasedAt&&!counted.has(`${c.batchId}:${c.channelId}:${c.productKey}`))keys.add(c.productKey);return keys.size;}
 private finishClaim(state:QueueState,claim:ProductionClaim,countedPairs?:Set<string>):void {const pairKey=`${claim.batchId}:${claim.channelId}:${claim.productKey}`;let prior=countedPairs?countedPairs.has(pairKey):state.claims.some(c=>c!==claim&&c.counted&&c.batchId===claim.batchId&&c.channelId===claim.channelId&&c.productKey===claim.productKey);if(!prior&&!countedPairs&&this.table('production_queue_claims_archive')){prior=!!this.store.db.prepare("SELECT 1 FROM production_queue_claims_archive WHERE json_extract(json,'$.batchId')=? AND json_extract(json,'$.channelId')=? AND json_extract(json,'$.productKey')=? AND json_extract(json,'$.counted')=1 LIMIT 1").get(claim.batchId,claim.channelId,claim.productKey);}claim.counted=true;countedPairs?.add(pairKey);const turn=state.turns[claim.deviceId];if(!prior&&turn?.id===claim.turnId&&!turn.products.includes(claim.productKey))turn.products.push(claim.productKey);}
 private stateReadOnly():QueueState {
  const stamp=`${this.store.db.pragma('data_version',{simple:true})}:${(this.store.db.prepare('SELECT total_changes() c').get() as {c:number}).c}`;
  const cached=queueStateCache.get(this.store.db);
  if(cached&&cached.stamp===stamp)return cached.state;
  const loaded=this.store.cached<QueueState>('production-queue-state')??empty();
  queueStateCache.set(this.store.db,{stamp,state:loaded});
  return loaded;
 }
 private state():QueueState {
  return structuredClone(this.stateReadOnly());
 }
 activeClaims():ProductionClaim[]{return this.stateReadOnly().claims.filter(c=>!c.counted&&!c.releasedAt);}
 private archiveSettledClaims(state:QueueState,nowMs=Date.now()):void {
  if(state.claims.length<=200||!this.table('production_queue_claims_archive'))return;
  const cutoff=nowMs-CLAIMS_ARCHIVE_AGE_MS;
  const activeTurnIds=new Set(Object.values(state.turns).map(t=>t.id));
  const activeBatchIds=new Set(Object.values(state.turns).map(t=>t.batchId).filter((b):b is string=>!!b));
  const keep:ProductionClaim[]=[];
  const insert=this.store.db.prepare('INSERT OR IGNORE INTO production_queue_claims_archive(id,device_id,job_id,settled_at,json) VALUES(?,?,?,?,?)');
  for(const claim of state.claims){
   const settledAt=claim.releasedAt??claim.createdAt,settledMs=Date.parse(settledAt);
   const settled=(claim.counted||!!claim.releasedAt)&&Number.isFinite(settledMs)&&settledMs<cutoff&&!activeTurnIds.has(claim.turnId)&&!activeBatchIds.has(claim.batchId);
   if(settled){insert.run(claim.jobId+':'+claim.createdAt,claim.deviceId,claim.jobId,settledAt,JSON.stringify(claim));continue;}
   keep.push(claim);
  }
  state.claims=keep;
 }
 private suppressed(j:ContentJob){if(isWorkspaceHidden(this.store,j.id)||isPermanentlyFailed(this.store,j.channelId,j.product.shopId+':'+j.product.itemId))return true;if(isolatedProduct({store:this.store},j.product.shopId+':'+j.product.itemId)||isRestoredHistory(this.store,j.id))return true;if(isProductRetired(this.store,j.product.shopId+':'+j.product.itemId))return true;if(this.table('library_tombstones')&&this.store.db.prepare('SELECT 1 FROM library_tombstones WHERE job_id=?').get(j.id))return true;const batch=this.store.db.prepare('SELECT daily_set_id FROM batches WHERE id=?').get(j.batchId) as {daily_set_id:string}|undefined;return !!batch&&this.table('android_suppressions')&&!!this.store.db.prepare('SELECT 1 FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(batch.daily_set_id,j.product.shopId+':'+j.product.itemId,j.channelId);}
 private retryJobs():Set<string>{return new Set(new ProductionRecovery(this.store).chains().filter(c=>c.state==='active'&&c.retriesUsed>0&&c.reservation?.kind==='video'&&c.reservation.state==='activated'&&c.activeJobId!==c.rootJobId).map(c=>c.activeJobId));}
 private choose(candidates:ContentJob[],state:QueueState,settings=this.settings(),reads?:PreviewReads):{job:ContentJob;device:AndroidDevice;turn:Turn;preserveCursor?:boolean}|null {
  const liveClaims=state.claims.filter(c=>!c.counted&&!c.releasedAt);
  if(liveClaims.filter(c=>['sending','awaiting'].includes(this.slotOf(c))).length>=settings.value.concurrency)return null;
  const unreleased=reads?.unreleased??new Set<string>(),countedPairs=reads?.countedPairs??new Set<string>();if(!reads?.unreleased||!reads?.countedPairs)for(const c of state.claims){if(!c.releasedAt)unreleased.add(c.jobId);if(c.counted)countedPairs.add(`${c.batchId}:${c.channelId}:${c.productKey}`);}
  const scope=reads?.scope??this.scope(),devices=[...scope.devices].sort((a,b)=>{const ia=settings.value.deviceOrder.indexOf(a.serial),ib=settings.value.deviceOrder.indexOf(b.serial);return (ia<0?1000:ia)-(ib<0?1000:ib);});
  const lanes=devices.map(device=>{const custom=settings.value.channelOrder[device.serial]??[];return scope.bindings.filter(b=>b.serial===device.serial).sort((a,b)=>custom.indexOf(a.channelId)-custom.indexOf(b.channelId)||a.order-b.order).map(binding=>({device,binding}));});
  const pairs=Array.from({length:Math.max(0,...lanes.map(lane=>lane.length))},(_,index)=>lanes.flatMap(lane=>lane[index]?[lane[index]!]:[])).flat();
  const previous=state.lastDeviceId?state.turns[state.lastDeviceId]:undefined;
  const cursor=pairs.findIndex(p=>p.device.serial===state.lastDeviceId&&p.binding.channelId===previous?.channelId);
  const exhausted=!!previous&&previous.batchSize!==null&&this.turnCount(state,previous,countedPairs,liveClaims)>=previous.batchSize;
  // Finish the logical products (including retries) before moving to another channel/phone.
  const pendingTurn=previous&&liveClaims.some(c=>c.turnId===previous.id&&this.slotOf(c)!=='stalled');
  if(exhausted&&pendingTurn)return null;
  const latest=new Map<string,ContentJob>();for(const j of candidates){const key=j.batchId+':'+j.channelId+':'+j.product.shopId+':'+j.product.itemId,old=latest.get(key);if(!old||j.revision>old.revision)latest.set(key,j);}
  const liveBatches=reads?.batches??new Map<string,boolean>(),liveRuns=reads?.runs??new Map<string,Set<string>>();
  const available=(j:ContentJob)=>{if(!liveBatches.has(j.batchId))liveBatches.set(j.batchId,!!this.store.db.prepare("SELECT 1 FROM batches WHERE id=? AND json_extract(json,'$.state')<>'PAUSED'").get(j.batchId));if(!j.runId)return false;if(!liveRuns.has(j.runId)){const run=this.store.run(j.runId);liveRuns.set(j.runId,new Set(run?.state==='RUNNING'?run.jobIds:[]));}return liveBatches.get(j.batchId)&&liveRuns.get(j.runId)?.has(j.id);};
  // Preview reads are synchronous and call-local; transactional admission always revalidates.
  const suppression=reads?.suppression,suppressed=(job:ContentJob)=>{if(!suppression)return this.suppressed(job);if(!suppression.has(job.id))suppression.set(job.id,this.suppressed(job));return suppression.get(job.id)!;};
  const jobs=[...latest.values()].filter(j=>['QUEUED','PREPARING'].includes(j.state)&&available(j)&&!unreleased.has(j.id)&&!suppressed(j));
  const durableTurnCandidate=({device,binding}:{device:AndroidDevice;binding:AndroidBinding},turn:Turn)=>{
   const idx=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_overview'").get()?'INDEXED BY content_job_overview':'';
   const rows=this.store.db.prepare(`SELECT id FROM jobs j ${idx} WHERE j.batch_id=? AND j.channel_id=? AND j.state IN ('QUEUED','PREPARING') AND NOT EXISTS(SELECT 1 FROM jobs newer WHERE newer.batch_id=j.batch_id AND newer.channel_id=j.channel_id AND newer.product_id=j.product_id AND newer.revision>j.revision) ORDER BY j.rowid`).all(turn.batchId,turn.channelId) as {id:string}[];
   return rows.some(({id})=>{if(unreleased.has(id))return false;const job=this.store.job(id);return !!job&&available(job)&&job.channel.deviceId===device.serial&&job.channel.publishingAccountId===binding.accountId&&!suppressed(job);});
  };
  // A verified same-chain video retry keeps its logical turn even if a phone
  // pause released its unsent claim. Admit it before the next ordinary job
  // once the original binding is safe again; terminal/stale chains get no rank.
  const retries=reads?.retries??this.retryJobs();
  const availableFor=({device,binding}:{device:AndroidDevice;binding:AndroidBinding},turn?:Turn)=>jobs.filter(j=>j.channelId===binding.channelId&&j.channel.deviceId===binding.serial&&j.channel.publishingAccountId===binding.accountId&&(!turn||j.batchId===turn.batchId)).sort((a,b)=>Number(retries.has(b.id))-Number(retries.has(a.id))||a.createdAt.localeCompare(b.createdAt)||a.product.rank-b.product.rank||a.id.localeCompare(b.id));
  const activeFor=({device,binding}:{device:AndroidDevice;binding:AndroidBinding})=>liveClaims.filter(c=>c.deviceId===device.serial&&c.channelId===binding.channelId&&this.slotOf(c)!=='stalled');
  // A later/recovered claim may have moved the global cursor while another
  // phone still owns an older partial turn. Finish that turn first, but keep
  // the furthest cursor so completing the repair does not replay later turns.
  const interrupted=pairs.flatMap((pair,index)=>{const turn=state.turns[pair.device.serial];if(!turn||turn.id===previous?.id||turn.channelId!==pair.binding.channelId||turn.batchSize===null)return [];const count=this.turnCount(state,turn,countedPairs,liveClaims);if(count<=0||count>=turn.batchSize)return [];const first=reads?.turnFirst?reads.turnFirst.get(turn.id)??'':state.claims.filter(c=>c.turnId===turn.id).map(c=>c.createdAt).sort()[0]??'';return [{pair,turn,index,first}];}).sort((a,b)=>a.first.localeCompare(b.first)||a.index-b.index);
  for(const {pair,turn} of interrupted){const job=availableFor(pair,turn)[0],active=activeFor(pair);if(!job){if(active.length)return null;continue;}if(active.some(c=>['sending','post-result'].includes(this.slotOf(c))))return null;return {job,device:pair.device,turn,preserveCursor:true};}
  // A finite turn is a barrier. A transient candidate/recovery snapshot must
  // wait here instead of silently admitting the next channel.
  if(previous&&cursor>=0&&previous.batchSize!==null&&!exhausted&&this.turnCount(state,previous,countedPairs,liveClaims)>0){const pair=pairs[cursor]!,job=availableFor(pair,previous)[0],active=activeFor(pair);if(job){if(active.some(c=>['sending','post-result'].includes(this.slotOf(c))))return null;return {job,device:pair.device,turn:previous};}if(active.length||durableTurnCandidate(pair,previous))return null;}
  const start=cursor<0?0:exhausted?cursor+1:cursor;
  const ordered=[...pairs.slice(start),...pairs.slice(0,start)];
  for(const {device,binding} of ordered){
   const id=binding.channelId,prior=state.turns[device.serial],done=!!prior&&prior.batchSize!==null&&this.turnCount(state,prior,countedPairs,liveClaims)>=prior.batchSize;
   const pair={device,binding},job=availableFor(pair)[0],active=activeFor(pair);
   if(!job){if(active.length)return null;continue;}
   if(active.some(c=>['sending','post-result'].includes(this.slotOf(c))))return null;
   let turn:Turn;
   if(prior&&prior.channelId===id&&prior.batchId===job.batchId&&!done)turn=prior;
   else turn={id:randomUUID(),channelId:id,batchId:job.batchId,products:[],batchSize:settings.value.batchSize};
   return {job,device,turn};
  }return null;
 }
 claim(candidates:ContentJob[],at=new Date().toISOString(),options:ReconciliationOptions={}):ProductionClaim|null {z.iso.datetime().parse(at);return this.store.db.transaction(()=>{this.reconcile(options);const state=this.state(),idx=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'',runnable=new Map((this.store.db.prepare(`SELECT id,revision,state FROM jobs ${idx} WHERE state IN ('QUEUED','PREPARING')`).all() as {id:string;revision:number;state:ContentJob['state']}[]).map(r=>[r.id,r])),pool=candidates.flatMap(j=>{const r=runnable.get(j.id);if(!r||options.isBusy?.(j.id))return [];const next=j.revision===r.revision&&j.state===r.state?j:{...j,revision:r.revision,state:r.state};return options.held?.(next)?[]:[next];});let selected=this.choose(pool,state);while(selected){const current=this.store.job(selected.job.id),pos=pool.findIndex(j=>j.id===selected!.job.id);if(current&&current.revision===selected.job.revision&&['QUEUED','PREPARING'].includes(current.state)&&current.channelId===selected.job.channelId&&current.channel.deviceId===selected.job.channel.deviceId&&current.channel.publishingAccountId===selected.job.channel.publishingAccountId&&!options.isBusy?.(current.id)&&!options.held?.(current)){selected={...selected,job:current};break;}if(pos>=0){if(current&&['QUEUED','PREPARING'].includes(current.state)&&!options.isBusy?.(current.id)&&!options.held?.(current))pool[pos]=current;else pool.splice(pos,1);}else break;selected=this.choose(pool,state);}if(!selected)return null;const {job,device,turn}=selected,settings=this.settings(),claim:ProductionClaim={jobId:job.id,deviceId:device.serial,channelId:job.channelId,productKey:job.product.shopId+':'+job.product.itemId,batchId:job.batchId,turnId:turn.id,settingsRevision:settings.revision,counted:false,createdAt:at};if(options.productionRecovery){const chain=new ProductionRecovery(this.store).admit(job,at);if(chain)claim.logicalSequence=chain.sequence;}if(!selected.preserveCursor)state.lastDeviceId=device.serial;state.turns[device.serial]=turn;state.claims.push(claim);this.store.cache('production-queue-state',state);return claim;}).immediate();}
 /** A retry continues the existing logical slot; no device/channel rotation or new quota. */
 transferRetry(fromJobId:string,nextJobId:string):void {this.store.db.transaction(()=>{const state=this.state();if(state.claims.some(c=>c.jobId===nextJobId&&!c.counted&&!c.releasedAt))return;const old=state.claims.find(c=>c.jobId===fromJobId&&!c.counted&&!c.releasedAt),from=this.store.job(fromJobId),job=this.store.job(nextJobId);if(!job||!from||job.batchId!==from.batchId||job.channelId!==from.channelId||job.product.shopId!==from.product.shopId||job.product.itemId!==from.product.itemId||job.channel.deviceId!==from.channel.deviceId)throw Error('Recovery slot transfer identity conflict');if(!old){const chain=new ProductionRecovery(this.store).chain(nextJobId);if(!chain||chain.activeJobId!==nextJobId||chain.reservation?.kind!=='video'||chain.reservation.state!=='activated')throw Error('Recovery slot transfer claim missing');return;}if(job.batchId!==old.batchId||job.channelId!==old.channelId||job.product.shopId+':'+job.product.itemId!==old.productKey||job.channel.deviceId!==old.deviceId)throw Error('Recovery slot transfer identity conflict');const next:ProductionClaim={...old,jobId:nextJobId,retryOfJobId:fromJobId};delete next.releasedAt;old.releasedAt=new Date().toISOString();state.claims.push(next);this.store.cache('production-queue-state',state);}).immediate();}
 settle(jobId:string):void {this.store.db.transaction(()=>{const state=this.state(),claim=state.claims.find(c=>c.jobId===jobId&&!c.counted&&!c.releasedAt);if(!claim)return;const job=this.store.job(jobId),recovery=new ProductionRecovery(this.store),chain=recovery.chain(jobId);if(job&&dataWaiting(job)&&job.state==='BLOCKED'&&!job.submissions&&!job.checkpoint?.sendAttempted&&recovery.parkData(job)){claim.releasedAt=new Date().toISOString();this.archiveSettledClaims(state);this.store.cache('production-queue-state',state);return;}if(job&&job.state==='BLOCKED'&&!job.submissions&&!job.checkpoint?.sendAttempted&&job.error==='Submission paused before Enter; original checkpoint retained'&&this.bindingHeld(job)){claim.releasedAt=new Date().toISOString();this.archiveSettledClaims(state);this.store.cache('production-queue-state',state);return;}if(chain){if(job?.state==='CANCELLED'&&!job.checkpoint?.sendAttempted){recovery.cancelled(jobId);}if(!['succeeded','failed','cancelled'].includes(recovery.chain(jobId)!.state))return;}else if(!job||!terminal.has(job.state)&&!(job.state==='BLOCKED'&&!job.operationId&&!job.checkpoint?.sendAttempted&&!job.submissions))return;this.finishClaim(state,claim);this.archiveSettledClaims(state);this.store.cache('production-queue-state',state);}).immediate();}
 reconcile(options:ReconciliationOptions={}):void {for(const c of this.activeClaims()){this.store.db.transaction(()=>{const job=this.store.job(c.jobId);if(options.isBusy?.(c.jobId))return;
   const request=job?.operationId?this.store.request(job.operationId):undefined;if(job&&request&&isolatedRestoredRequest({store:this.store},request)){const state=this.state(),claim=state.claims.find(v=>v.jobId===c.jobId&&!v.counted&&!v.releasedAt);if(claim){claim.releasedAt=new Date().toISOString();this.store.cache('production-queue-state',state);}return;}
   if(job&&(isProductRetired(this.store,job.product.shopId+':'+job.product.itemId)||isPermanentlyFailed(this.store,job.channelId,job.product.shopId+':'+job.product.itemId))){const state=this.state(),claim=state.claims.find(v=>v.jobId===c.jobId&&!v.counted&&!v.releasedAt);if(claim){this.finishClaim(state,claim);this.store.cache('production-queue-state',state);}return;}
   if(job&&options.supersededUnsent){const state=this.state(),claim=state.claims.find(v=>v.jobId===job.id&&!v.counted&&!v.releasedAt);if(claim&&claim.batchId===job.batchId&&claim.channelId===job.channelId&&claim.productKey===job.product.shopId+':'+job.product.itemId&&claim.deviceId===job.channel.deviceId&&options.supersededUnsent(job)){claim.releasedAt=new Date().toISOString();this.store.cache('production-queue-state',state);return;}}
   if(job&&['QUEUED','PREPARING'].includes(job.state)&&!job.operationId&&!job.checkpoint?.sendAttempted&&!job.submissions&&!this.store.db.prepare("SELECT 1 FROM meta_requests WHERE job_id=? AND (status IN ('SUBMITTING','SUBMITTED','WAITING') OR json_extract(json,'$.checkpoint.sendAttempted')=1) LIMIT 1").get(job.id)){
    if(!this.scope(true).bindings.some(b=>b.channelId===job.channelId&&b.serial===job.channel.deviceId&&b.accountId===job.channel.publishingAccountId)){job.state='NEEDS_FIX';job.error='การผูกโทรศัพท์หรือบัญชีเปลี่ยนก่อนส่ง Meta · ตรวจงานเดิมก่อนสร้างรุ่นใหม่';job.updatedAt=new Date().toISOString();this.store.putJob(job);}
    else if(this.bindingHeld(job)||this.suppressed(job)||options.held?.(job)||!this.store.db.prepare("SELECT 1 FROM batches WHERE id=? AND json_extract(json,'$.state')<>'PAUSED'").get(job.batchId)||!job.runId||this.store.run(job.runId)?.state!=='RUNNING'){
     const state=this.state(),claim=state.claims.find(claim=>claim.jobId===job.id&&!claim.counted&&!claim.releasedAt);if(claim){claim.releasedAt=new Date().toISOString();this.store.cache('production-queue-state',state);}
    }
   }this.settle(c.jobId);}).immediate();}}
 preview(candidates:ContentJob[],limit=12,raw?:unknown):ProductionPreview[]{
  const settings=raw===undefined?this.settings():{revision:this.settings().revision,value:productionQueueSettingsSchema.parse(raw)},state=this.state(),result:ProductionPreview[]=[];
  const all=candidates.map(j=>structuredClone(j));if(!all.length||!(limit>0))return result;
  const unreleased=new Set<string>(),countedPairs=new Set<string>(),turnFirst=new Map<string,string>();
  for(const c of state.claims){if(!c.releasedAt)unreleased.add(c.jobId);if(c.counted)countedPairs.add(`${c.batchId}:${c.channelId}:${c.productKey}`);const old=turnFirst.get(c.turnId);if(old===undefined||c.createdAt<old)turnFirst.set(c.turnId,c.createdAt);}
  const reads:PreviewReads={scope:this.scope(),retries:this.retryJobs(),suppression:new Map(),batches:new Map(),runs:new Map(),unreleased,countedPairs,turnFirst};
  for(const claim of state.claims.filter(c=>!c.counted&&!c.releasedAt)){this.finishClaim(state,claim,countedPairs);}
  for(let i=0;i<Math.min(all.length,Math.max(0,limit));i++){
   const selected=this.choose(all,state,settings,reads);if(!selected)break;const {job,device,turn}=selected;
   result.push({jobId:job.id,deviceId:device.serial,channelId:job.channelId,productTitle:job.product.title,channelName:job.channel.name,deviceName:device.name});
   if(!selected.preserveCursor)state.lastDeviceId=device.serial;state.turns[device.serial]=turn;
   const claim:ProductionClaim={jobId:job.id,deviceId:device.serial,channelId:job.channelId,productKey:job.product.shopId+':'+job.product.itemId,batchId:job.batchId,turnId:turn.id,settingsRevision:settings.revision,counted:false,createdAt:job.createdAt};
   state.claims.push(claim);unreleased.add(claim.jobId);const old=turnFirst.get(turn.id);if(old===undefined||claim.createdAt<old)turnFirst.set(turn.id,claim.createdAt);this.finishClaim(state,claim,countedPairs);
  }return result;
 }
 progress(){const state=this.state(),scope=this.scope(true),settings=this.settings();return scope.devices.map(d=>{const turn=state.turns[d.serial],live=state.claims.filter(c=>!c.counted&&!c.releasedAt&&c.deviceId===d.serial),active=live.find(c=>this.slotOf(c)!=='awaiting'&&this.slotOf(c)!=='stalled')??live[0],channel=turn?.channelId?this.store.channel(turn.channelId):undefined;return {id:d.serial,name:d.name,currentChannelId:turn?.channelId??null,currentChannelName:channel?.name??null,completedInTurn:turn?.products.length??0,batchSize:turn?.batchSize??settings.value.batchSize,activeJobId:active?.jobId??null,nextJobId:null as string|null,nextChannelName:null as string|null,waiting:active?'กำลังผลิต / รอผล':d.paused?'พักโทรศัพท์':'รอคิวผลิต'};});}
}
