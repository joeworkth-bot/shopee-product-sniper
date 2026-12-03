import {failUploadPermanently} from '../content/permanent-failure.js';
import {isPermanentlyFailed} from '../content/permanent-failure.js';
import {captureCapacityChange} from '../analytics/capacity-history.js';
import {beginUploadCycle,captureUploadState,cancelUploadCycle,captureAdmissionPause,setAnalyticsPause,captureChannelPause} from '../analytics/events.js';
import {isolatedProduct} from '../content/recovery.js';
import {isProductRetired} from '../content/product-retirement.js';
import {UploadRecovery,isInterruptedBeforePost} from './recovery.js';
import {disableBetweenUploads} from './engagement-policy.js';
import {createHash,randomUUID,randomInt} from 'node:crypto';
import {z} from 'zod';
import {identifier} from '../content/contracts.js';
import type {ContentStore} from '../content/database.js';
import type {PublicationReceipt,SubmissionReceipt} from '../content/delivery.js';
import {bangkokDate} from '../core/use-events.js';
import {channelControl,managedChannels,setChannelControl} from '../content/lifecycle.js';
import type {AccountProof} from './accounts.js';
import {androidPolicySchema,bindingSchema,candidateSchema,deviceSchema,DEFAULT_ANDROID_POLICY,inPublishingWindow,validTime,uploadOrderSchema,
 type AndroidBinding,type AndroidDevice,type AndroidLease,type AndroidPolicy,type QueueCandidate,type QueueItem} from './contracts.js';

type Versioned<T>={revision:number;value:T};
export const testWindowInputSchema=z.object({packageIds:z.array(identifier).min(1).max(6).refine(ids=>new Set(ids).size===ids.length,'Duplicate test package'),expiresAt:z.iso.datetime()}).strict();
const testWindowGrantSchema=testWindowInputSchema.extend({createdAt:z.iso.datetime(),localDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).strict();
const testWindowRecordSchema=z.object({revision:z.number().int().positive(),value:testWindowGrantSchema.nullable()}).strict();
export const completionWindowInputSchema=z.object({localDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),packageIds:z.array(identifier).min(1).max(1000).refine(ids=>new Set(ids).size===ids.length,'Duplicate completion package')}).strict();
const completionWindowRecordSchema=z.object({revision:z.number().int().positive(),value:completionWindowInputSchema.extend({createdAt:z.iso.datetime(),expiresAt:z.iso.datetime()}).strict().nullable()}).strict();

type DeviceState={serial:string;currentChannel:string|null;rotationDate:string|null;nextEligibleAt:string|null;lease:AndroidLease|null;cooldownToken:string|null;cooldownSeconds:number|null;uploadOrderRevision?:number;uploadTurnId?:string;completedInTurn?:number};
const sum=(s:string)=>createHash('sha256').update(s).digest('hex');
const product=(p:QueueCandidate)=>p.shopId+':'+p.itemId;

/** Durable state only. External UI actions must hold the native serial lock as well as this fenced lease. */
export class AndroidQueue {
 constructor(readonly store:ContentStore,readonly sampleDelay:(min:number,max:number)=>number=(min,max)=>randomInt(min,max+1),readonly admissionBlocked:()=>boolean=()=>false,projectionOnly=false){
  if(projectionOnly)return;
  store.db.exec('CREATE TABLE IF NOT EXISTS android_binding_revisions(channel_id TEXT NOT NULL,revision INTEGER NOT NULL,json TEXT NOT NULL,PRIMARY KEY(channel_id,revision));');
  store.db.exec(`CREATE TABLE IF NOT EXISTS android_policy(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,json TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS android_devices(serial TEXT PRIMARY KEY,system_port INTEGER NOT NULL UNIQUE,revision INTEGER NOT NULL,json TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS android_bindings(channel_id TEXT PRIMARY KEY,account_id TEXT NOT NULL UNIQUE,serial TEXT NOT NULL REFERENCES android_devices(serial),revision INTEGER NOT NULL,json TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS android_device_state(serial TEXT PRIMARY KEY REFERENCES android_devices(serial),json TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS android_queue(package_id TEXT PRIMARY KEY,account_id TEXT NOT NULL,daily_set_id TEXT NOT NULL,product_id TEXT NOT NULL,channel_id TEXT NOT NULL,serial TEXT NOT NULL,state TEXT NOT NULL,json TEXT NOT NULL,UNIQUE(account_id,daily_set_id,product_id));
   CREATE INDEX IF NOT EXISTS android_queue_device ON android_queue(serial,state);
   CREATE INDEX IF NOT EXISTS android_queue_state_serial ON android_queue(state,serial,json_extract(json,'$.updatedAt'),package_id,coalesce(json_extract(json,'$.admission.localDate'),json_extract(json,'$.localDate')),json_extract(json,'$.cleanup'));
   CREATE TABLE IF NOT EXISTS android_suppressions(daily_set_id TEXT NOT NULL,product_id TEXT NOT NULL,channel_id TEXT NOT NULL,json TEXT NOT NULL,PRIMARY KEY(daily_set_id,product_id,channel_id));
   CREATE TABLE IF NOT EXISTS android_events(id TEXT PRIMARY KEY,json TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS android_events_pkg_kind ON android_events(json_extract(json,'$.packageId'),COALESCE(json_extract(json,'$.kind'),'')) WHERE COALESCE(json_extract(json,'$.kind'),'')<>'revalidated';`);
  store.db.prepare('INSERT OR IGNORE INTO android_policy VALUES(1,1,?)').run(JSON.stringify(DEFAULT_ANDROID_POLICY));
  captureCapacityChange(store.db,'baseline');
 }
 private read<T>(sql:string,...args:(string|number)[]):T|undefined {const r=this.store.db.prepare(sql).get(...args) as {json:string}|undefined;return r?JSON.parse(r.json) as T:undefined;}
 private tx<T>(fn:()=>T):T{return this.store.db.transaction(fn).immediate();}
 policy():Versioned<AndroidPolicy>{const r=this.store.db.prepare('SELECT revision,json FROM android_policy WHERE id=1').get() as {revision:number;json:string};return {revision:r.revision,value:androidPolicySchema.parse(JSON.parse(r.json))};}
 uploadOrder(){const record=this.store.cached<{revision:number;value:unknown}>('android-upload-order')??{revision:1,value:{batchSize:null}};return {revision:z.number().int().positive().parse(record.revision),value:uploadOrderSchema.parse(record.value)};}
 setUploadOrder(expected:number,raw:unknown){const value=uploadOrderSchema.parse(raw);return this.tx(()=>{if(this.uploadOrder().revision!==expected)throw Error('Upload order revision conflict');const next={revision:expected+1,value};this.store.cache('android-upload-order',next);return next;});}
 testWindow(){return testWindowRecordSchema.parse(this.store.cached('android-test-window')??{revision:1,value:null});}
 setTestWindow(expected:number,raw:unknown,at=new Date().toISOString()){
  validTime(at);const value=raw===null?null:testWindowInputSchema.parse(raw);return this.tx(()=>{
   if(this.testWindow().revision!==expected)throw Error('Test window revision conflict');
   if(this.policy().value.publishingEnabled)throw Error('Stop upload before changing test window');
   if(value){
    if(this.devices().some(d=>this.deviceState(d.value.serial).lease))throw Error('Drain devices before issuing test window');
    const duration=validTime(value.expiresAt)-validTime(at);if(duration<=0||duration>2*3600000)throw Error('Test window expiry must be within two hours');
    const items=value.packageIds.map(id=>{const p=this.item(id);if(!p||!['READY','BLOCKED'].includes(p.state)||p.attemptId||this.publishedFor(p))throw Error('Test window requires untouched unsent packages');this.assertBinding(p);if((p.admission?.localDate??p.localDate)!==bangkokDate(at))throw Error('Test window requires current-day admission');return p;});
    const first=items[0]!;if(items.some(p=>p.dailySetId!==first.dailySetId||product(p)!==product(first)))throw Error('Test window requires one cohort and product');
   }
   const next={revision:expected+1,value:value?{...value,createdAt:at,localDate:bangkokDate(at)}:null};this.store.cache('android-test-window',next);return next;
  });
 }
 private activeTestWindow(at:string,revision?:number){
  const parsed=testWindowRecordSchema.safeParse(this.store.cached('android-test-window'));if(!parsed.success)return null;
  const grant=parsed.data.value;return grant&&(revision===undefined||parsed.data.revision===revision)&&grant.localDate===bangkokDate(at)&&Date.parse(grant.createdAt)<=validTime(at)&&validTime(at)<Date.parse(grant.expiresAt)&&Date.parse(grant.expiresAt)-Date.parse(grant.createdAt)<=2*3600000?grant:null;
 }
 private testWindowAllows(p:QueueItem,at:string,revision?:number,grant=this.activeTestWindow(at,revision)):boolean{
  return !!grant&&grant.packageIds.includes(p.packageId)&&(p.admission?.localDate??p.localDate)===grant.localDate;
 }
 completionWindow(){return completionWindowRecordSchema.parse(this.store.cached('android-completion-window')??{revision:1,value:null});}
 setCompletionWindow(expected:number,raw:unknown,at=new Date().toISOString()){
  validTime(at);const value=raw===null?null:completionWindowInputSchema.parse(raw);return this.tx(()=>{
   if(this.completionWindow().revision!==expected)throw Error('Completion window revision conflict');
   if(value){if(value.localDate!==bangkokDate(at))throw Error('Completion window requires today only');
    for(const id of value.packageIds){const p=this.item(id);if(!p||!['READY','IN_PROGRESS'].includes(p.state)||p.attemptId||this.publishedFor(p))throw Error('Completion window requires known unsent queued packages');if(p.localDate!==value.localDate||(p.admission?.localDate??p.localDate)!==value.localDate)throw Error('Completion window requires current-day admission');this.assertBinding(p,true);}
   }
   const next={revision:expected+1,value:value?{...value,createdAt:at,expiresAt:new Date(Date.parse(value.localDate+'T17:00:00.000Z')).toISOString()}:null};this.store.cache('android-completion-window',next);return next;
  });
 }
 private activeCompletionWindow(at:string){const parsed=completionWindowRecordSchema.safeParse(this.store.cached('android-completion-window'));if(!parsed.success)return null;const g=parsed.data.value;return g&&g.localDate===bangkokDate(at)&&validTime(g.createdAt)<=validTime(at)&&validTime(at)<validTime(g.expiresAt)&&g.expiresAt===new Date(Date.parse(g.localDate+'T17:00:00.000Z')).toISOString()?parsed.data:null;}
 private completionAllows(p:QueueItem,at:string,revision?:number,g=this.activeCompletionWindow(at)){return !!g?.value&&(revision===undefined||g.revision===revision)&&g.value.packageIds.includes(p.packageId)&&p.localDate===g.value.localDate&&(p.admission?.localDate??p.localDate)===g.value.localDate;}
 setWorkDelay(expected:number,minDelaySeconds:number,maxDelaySeconds:number):Versioned<AndroidPolicy>{return this.tx(()=>{
  const current=this.policy();if(current.revision!==expected)throw Error('Android policy revision conflict');
  if(this.store.db.prepare("SELECT 1 FROM android_queue WHERE state IN ('IN_PROGRESS','UNCERTAIN','VERIFIED') AND json_extract(json,'$.cooldownSeconds') IS NULL LIMIT 1").get())throw Error('รอให้งานเดิมบันทึกเวลาพักก่อน');
  const value=androidPolicySchema.parse({...current.value,minDelaySeconds,maxDelaySeconds});this.store.db.prepare('UPDATE android_policy SET revision=?,json=? WHERE id=1').run(expected+1,JSON.stringify(value));if(value.minDelaySeconds===0&&value.maxDelaySeconds===0)disableBetweenUploads(this.store);captureCapacityChange(this.store.db,'policy');return this.policy();
 });}
 private assertSample(p:QueueItem):void{if(p.cooldownSeconds!==null&&(!Number.isSafeInteger(p.cooldownSeconds)||p.cooldownSeconds!==0&&(p.cooldownSeconds<60||p.cooldownSeconds>900)))throw Error('Invalid cooldown sample');}
 setPolicy(expected:number,raw:unknown,actor:'human'|'unknown'='unknown'):Versioned<AndroidPolicy>{const value=androidPolicySchema.parse(raw);return this.tx(()=>{const previous=this.policy();if(previous.revision!==expected)throw Error('Android policy revision conflict');if(!managedChannels(this.store))for(const c of this.store.channels())setChannelControl(this.store,c.id,0,c.deviceId&&c.publishingAccountId?'ACTIVE':'DRAFT');this.store.db.prepare('UPDATE android_policy SET revision=?,json=? WHERE id=1').run(expected+1,JSON.stringify(value));if(value.minDelaySeconds===0&&value.maxDelaySeconds===0)disableBetweenUploads(this.store);captureAdmissionPause(this.store.db,previous.value,value,actor);captureCapacityChange(this.store.db,'policy');return this.policy();});}
 devices():Versioned<AndroidDevice>[] {return (this.store.db.prepare('SELECT revision,json FROM android_devices ORDER BY rowid').all() as {revision:number;json:string}[]).map(r=>({revision:r.revision,value:deviceSchema.parse(JSON.parse(r.json))}));}
 bindings():Versioned<AndroidBinding>[] {return (this.store.db.prepare('SELECT revision,json FROM android_bindings ORDER BY rowid').all() as {revision:number;json:string}[]).map(r=>({revision:r.revision,value:bindingSchema.parse(JSON.parse(r.json))}));}
 putDevice(expected:number,raw:unknown,actor:'human'|'unknown'='unknown'):Versioned<AndroidDevice>{const value=deviceSchema.parse(raw);return this.tx(()=>{
  const prior=this.devices().find(d=>d.value.serial===value.serial);if((prior?.revision??0)!==expected)throw Error('Device revision conflict');
  if(prior&&prior.value.systemPort!==value.systemPort&&this.deviceState(value.serial).lease)throw Error('Drain device before changing its port');
  this.store.db.prepare('INSERT INTO android_devices VALUES(?,?,?,?) ON CONFLICT(serial) DO UPDATE SET system_port=excluded.system_port,revision=excluded.revision,json=excluded.json').run(value.serial,value.systemPort,expected+1,JSON.stringify(value));
  this.store.db.prepare('INSERT OR IGNORE INTO android_device_state VALUES(?,?)').run(value.serial,JSON.stringify({serial:value.serial,currentChannel:null,rotationDate:null,nextEligibleAt:null,lease:null,cooldownToken:null,cooldownSeconds:null} satisfies DeviceState));
  if(prior&&prior.value.paused!==value.paused)setAnalyticsPause(this.store.db,'upload','admission',value.paused,actor==='human'?'operator':'unknown',value.serial);
  captureCapacityChange(this.store.db,'device');return {revision:expected+1,value};
 });}
 putBinding(expected:number,raw:unknown,actor:'human'|'unknown'='unknown'):Versioned<AndroidBinding>{const value=bindingSchema.parse(raw);return this.tx(()=>{
  const prior=this.bindings().find(b=>b.value.channelId===value.channelId);if((prior?.revision??0)!==expected)throw Error('Binding revision conflict');
  const c=this.store.channel(value.channelId);if(!c||(!prior&&c.revision!==value.channelRevision)||c.deviceId!==value.serial||c.publishingAccountId!==value.accountId)throw Error('Current channel/account/serial conflict');
  if(!this.devices().some(d=>d.value.serial===value.serial))throw Error('Register device first');
  if(prior&&(prior.value.serial!==value.serial||prior.value.accountId!==value.accountId)
   &&this.items().some(p=>p.channelId===value.channelId&&(['IN_PROGRESS','UNCERTAIN'].includes(p.state)||['VERIFIED','SENT'].includes(p.state)&&p.cleanup==='PENDING')))throw Error('Resolve active or uncertain binding before remapping');
  if(this.bindings().some(b=>b.value.channelId!==value.channelId&&b.value.serial===value.serial&&b.value.order===value.order&&channelControl(this.store,b.value.channelId).state!=='ARCHIVED'))throw Error('Device account order conflict');
  this.store.db.prepare('INSERT INTO android_bindings VALUES(?,?,?,?,?) ON CONFLICT(channel_id) DO UPDATE SET account_id=excluded.account_id,serial=excluded.serial,revision=excluded.revision,json=excluded.json').run(value.channelId,value.accountId,value.serial,expected+1,JSON.stringify(value));this.store.db.prepare('INSERT INTO android_binding_revisions VALUES(?,?,?)').run(value.channelId,expected+1,JSON.stringify(value));if(prior&&(prior.value.enabled&&!prior.value.paused)!==(value.enabled&&!value.paused))captureChannelPause(this.store.db,value.channelId,'binding',!value.enabled||value.paused,{serial:prior.value.serial,accountId:prior.value.accountId},actor);captureCapacityChange(this.store.db,'binding');return {revision:expected+1,value};
 });}
 deviceState(serial:string):DeviceState {const state=this.read<DeviceState>('SELECT json FROM android_device_state WHERE serial=?',serial);if(!state)throw Error('Device is not registered');return state;}
 private saveDevice(state:DeviceState):void {this.store.db.prepare('UPDATE android_device_state SET json=? WHERE serial=?').run(JSON.stringify(state),state.serial);}
 items():QueueItem[]{return (this.store.db.prepare('SELECT json FROM android_queue ORDER BY rowid').all() as {json:string}[]).map(r=>JSON.parse(r.json) as QueueItem);} private activeItems():QueueItem[]{return (this.store.db.prepare("SELECT json FROM android_queue WHERE state IN ('READY','IN_PROGRESS','UNCERTAIN') ORDER BY rowid").all() as {json:string}[]).map(r=>JSON.parse(r.json) as QueueItem);} deviceItems(serial:string,...states:QueueItem['state'][]):QueueItem[]{return states.length?(this.store.db.prepare(`SELECT json FROM android_queue WHERE serial=? AND state IN (${states.map(()=>'?').join(',')}) ORDER BY rowid`).all(serial,...states) as {json:string}[]).map(r=>JSON.parse(r.json) as QueueItem):[];}
 item(id:string):QueueItem|undefined{return this.read('SELECT json FROM android_queue WHERE package_id=?',id);}
 private save(p:QueueItem):void {this.store.db.transaction(()=>{this.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(p.state,JSON.stringify(p),p.packageId);})();}
 suppressed(dailySetId:string,productId:string,channelId:string):boolean{return isPermanentlyFailed(this.store,channelId,productId)||isolatedProduct({store:this.store},productId)||isProductRetired(this.store,productId)||!!this.store.db.prepare('SELECT 1 FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(dailySetId,productId,channelId);}
 private assertBinding(p:QueueCandidate,enabled=false,reconcile=false,allowPausedDevice=false):AndroidBinding {
  const b=this.bindings().find(b=>b.value.channelId===p.channelId)?.value,c=this.store.channel(p.channelId);
  if(!b||!c||!reconcile&&b.channelRevision!==p.channelRevision||b.serial!==p.serial||c.deviceId!==p.serial||b.accountId!==p.accountId||c.publishingAccountId!==p.accountId)throw Error('Queued binding is no longer current');
  if(enabled&&managedChannels(this.store)&&channelControl(this.store,p.channelId).state!=='ACTIVE')throw Error('Channel is paused or archived');
  if(enabled&&(!b.enabled||b.paused||!allowPausedDevice&&this.devices().find(d=>d.value.serial===p.serial)?.value.paused!==false))throw Error('Device or account is paused');return b;
 }
 enqueue(raw:unknown,at=new Date().toISOString()):QueueItem {const value=candidateSchema.parse(raw);validTime(at);return this.tx(()=>{
  this.assertBinding(value);if(Date.parse(value.readyAt)>Date.parse(at))throw Error('Invalid queue candidate');
  const prior=this.item(value.packageId);if(prior){for(const k of Object.keys(value) as (keyof QueueCandidate)[])if(prior[k]!==value[k])throw Error('Queue candidate identity conflict');return prior;}
  if(this.suppressed(value.dailySetId,product(value),value.channelId))throw Error('Library-cleared pair is suppressed');
  if(this.publishedFor(value))throw Error('Account/product already published in this cohort');
  const item:QueueItem={...value,state:'READY',attemptId:null,cooldownSeconds:null,error:null,cleanup:'NONE',updatedAt:at};
  this.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(value.packageId,value.accountId,value.dailySetId,product(value),value.channelId,value.serial,item.state,JSON.stringify(item));beginUploadCycle(this.store.db,item,false,at);return item;
 });}
 private publishedFor(p:QueueCandidate):boolean {
  // Read the committed fence afresh without hydrating every retained package for
  // every receipt. Forecast and claim use this same account/product/cohort check.
  return !!this.store.db.prepare(`SELECT 1 FROM publication_receipts r
   JOIN packages pkg ON pkg.id=json_extract(r.json,'$.packageId')
   WHERE r.kind IN ('published','submitted')
   AND json_extract(r.json,'$.accountId')=? AND json_extract(r.json,'$.shopId')=?
   AND json_extract(r.json,'$.itemId')=? AND json_extract(pkg.json,'$.lineage.dailySetId')=?
   LIMIT 1`).get(p.accountId,p.shopId,p.itemId,p.dailySetId);
 }
 /** Unknown attempts retain their budget reservation across days until reconciled. */
 dailyUsage(accountId:string,at:string):number {
  return this.dailyUsageByAccount(at,accountId).get(accountId)??0;
 }
 /** Same quota union for all accounts in one retained-history pass; projection only. */
 dailyUsageByAccount(at:string,onlyAccount?:string):Map<string,number> {
  validTime(at);const day=bangkokDate(at);
  const dayStartMs=Date.parse(day+'T00:00:00.000Z'),lo=new Date(dayStartMs-48*3600000).toISOString(),hi=new Date(dayStartMs+72*3600000).toISOString();
  const hasSentIdx=!!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='publication_receipt_sent_day'").get();
  const hasVerifiedIdx=!!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='publication_receipt_verified_day'").get();
  const sentIdx=hasSentIdx?'INDEXED BY publication_receipt_sent_day':'';
  const verifiedIdx=hasVerifiedIdx?'INDEXED BY publication_receipt_verified_day':'';
  const published=this.store.db.prepare(`SELECT json_extract(CASE WHEN json_valid(json) THEN json END,'$.accountId') accountId,json_extract(CASE WHEN json_valid(json) THEN json END,'$.packageId') packageId,json_extract(CASE WHEN json_valid(json) THEN json END,'$.verifiedAt') verifiedAt FROM publication_receipts ${verifiedIdx} WHERE kind='published' AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.verifiedAt')>=? AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.verifiedAt')<?`).all(lo,hi) as {accountId:string;packageId:string;verifiedAt:string}[];
  const submitted=this.store.db.prepare(`SELECT json_extract(CASE WHEN json_valid(json) THEN json END,'$.accountId') accountId,json_extract(CASE WHEN json_valid(json) THEN json END,'$.packageId') packageId,json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt') sentAt FROM publication_receipts ${sentIdx} WHERE kind='submitted' AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt')>=? AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt')<?`).all(lo,hi) as {accountId:string;packageId:string;sentAt:string}[];
  const inFlight=this.store.db.prepare("SELECT account_id accountId,package_id packageId FROM android_queue WHERE state IN ('IN_PROGRESS','UNCERTAIN')").all() as {accountId:string;packageId:string}[];
  const key=(account:string,id:string)=>account+'\0'+id;
  const accounts=new Map<string,Set<string>>();
  const add=(account:string,id:string)=>{let ids=accounts.get(account);if(!ids){ids=new Set();accounts.set(account,ids);}ids.add(id);};
  const dayPublished=published.filter(r=>(onlyAccount===undefined||r.accountId===onlyAccount)&&bangkokDate(r.verifiedAt)===day);
  const pubPkgIds=[...new Set(dayPublished.map(r=>r.packageId))];
  const priorSubmitted=new Set<string>();
  for(const p of submitted)priorSubmitted.add(key(p.accountId,p.packageId));
  if(pubPkgIds.length){
   const marks=pubPkgIds.map(()=>'?').join(',');
   for(const r of this.store.db.prepare(`SELECT package_id packageId,json_extract(CASE WHEN json_valid(json) THEN json END,'$.accountId') accountId FROM publication_receipts WHERE kind='submitted' AND package_id IN (${marks})`).all(...pubPkgIds) as {packageId:string;accountId:string}[])priorSubmitted.add(key(r.accountId,r.packageId));
  }
  for(const receipt of dayPublished)if(!priorSubmitted.has(key(receipt.accountId,receipt.packageId)))add(receipt.accountId,receipt.packageId);
  for(const receipt of submitted)if((onlyAccount===undefined||receipt.accountId===onlyAccount)&&bangkokDate(receipt.sentAt)===day)add(receipt.accountId,receipt.packageId);
  const activeInFlight=inFlight.filter(item=>onlyAccount===undefined||item.accountId===onlyAccount);
  if(activeInFlight.length){
   const inFlightIds=[...new Set(activeInFlight.map(i=>i.packageId))],marks=inFlightIds.map(()=>'?').join(',');
   const publishedPackages=new Set((this.store.db.prepare(`SELECT DISTINCT package_id packageId FROM publication_receipts WHERE kind='published' AND package_id IN (${marks})`).all(...inFlightIds) as {packageId:string}[]).map(r=>r.packageId));
   for(const item of activeInFlight)if(!publishedPackages.has(item.packageId))add(item.accountId,item.packageId);
  }
  return new Map([...accounts].map(([account,ids])=>[account,ids.size]));
 }
 private newLease(p:QueueItem,state:DeviceState,at:string,reconcile:boolean):AndroidLease {
  const lease:AndroidLease={packageId:p.packageId,serial:p.serial,token:randomUUID(),startedAt:at,deadlineAt:new Date(validTime(at)+this.policy().value.operationSeconds*1000).toISOString(),reconcile,...(!reconcile&&!inPublishingWindow(at)?(this.completionAllows(p,at)?{completionWindowRevision:this.completionWindow().revision}:{testWindowRevision:this.testWindow().revision}):{})};state.lease=lease;if(!reconcile){state.currentChannel=p.channelId;state.rotationDate=bangkokDate(at);}this.saveDevice(state);return lease;
 }
 switchingReady(serial:string,currentVersion?:string|null):boolean {
  const all=this.bindings().map(b=>b.value),bindings=all.filter(b=>b.serial===serial&&b.enabled&&!b.paused&&(!managedChannels(this.store)||channelControl(this.store,b.channelId).state==='ACTIVE'));
  if(bindings.length<=1)return true;
  const version=currentVersion===undefined?this.store.cached<{inspection:{shopee:{version:string|null}}}>('device-inspection:'+serial)?.inspection?.shopee.version:currentVersion;if(!version)return false;
  const bindingHash=bindingFingerprint(all,serial);
  return bindings.every(b=>{const proof=this.store.cached<AccountProof>('account-proof:'+serial+':'+b.accountId),evidence=this.store.cached<SwitchingEvidence>('android-switch-capability:v2:'+serial+':'+b.accountId);return !!proof?.switchingVerified&&proof.serial===serial&&proof.accountId===b.accountId&&validSwitchEvidence(evidence,serial,b.accountId,bindingHash);});
 }
 /** Shared read-only selection for both preview and claim. It never creates a lease. */
 private selection(serial:string,at:string,forecast?:{state:DeviceState;items:QueueItem[];usage:Map<string,number>;dailyUsage:Map<string,number>;policy?:AndroidPolicy;order?:{revision:number;value:{batchSize:number|null}};bindings?:AndroidBinding[];eligible?:Map<string,string|null>}){
  validTime(at);const policy=forecast?.policy??this.policy().value,state={...(forecast?.state??this.deviceState(serial))},order=forecast?.order??this.uploadOrder(),date=bangkokDate(at);
  if(state.rotationDate!==date){state.currentChannel=null;state.rotationDate=date;state.completedInTurn=0;delete state.uploadTurnId;}
  if(state.uploadOrderRevision!==order.revision){state.completedInTurn=0;delete state.uploadTurnId;state.uploadOrderRevision=order.revision;}
  const bindings=forecast?.bindings??this.bindings().map(b=>b.value).filter(b=>b.serial===serial&&b.enabled&&!b.paused&&(!managedChannels(this.store)||channelControl(this.store,b.channelId).state==='ACTIVE')).sort((a,b)=>a.order-b.order||a.channelId.localeCompare(b.channelId)),items=forecast?.items??this.activeItems(),activeCompletion=this.activeCompletionWindow(at),activeTest=this.activeTestWindow(at),inWindow=inPublishingWindow(at);
  const currentIndex=bindings.findIndex(b=>b.channelId===state.currentChannel),advance=order.value.batchSize!==null&&(state.completedInTurn??0)>=order.value.batchSize;
  const index=bindings.length?(currentIndex<0?0:(currentIndex+(advance?1:0))%bindings.length):0,ordered=[...bindings.slice(index),...bindings.slice(0,index)],invalid:{item:QueueItem;error:string}[]=[];
  for(const b of ordered){
   if(items.some(p=>p.accountId===b.accountId&&p.state==='UNCERTAIN')||(forecast?forecast.dailyUsage.get(b.accountId)??0:this.dailyUsage(b.accountId,at))+(forecast?.usage.get(b.accountId)??0)>=policy.dailyLimit)continue;
   const candidates=items.filter(p=>p.serial===serial&&p.channelId===b.channelId&&p.state==='READY'&&(p.admission?.localDate??p.localDate)===date&&(!activeCompletion||this.completionAllows(p,at,undefined,activeCompletion))).sort((a,b)=>a.localDate.localeCompare(b.localDate)||a.rank-b.rank||a.readyAt.localeCompare(b.readyAt)||a.packageId.localeCompare(b.packageId));
   for(const p of candidates){
    if(!inWindow&&!this.testWindowAllows(p,at,undefined,activeTest)&&!this.completionAllows(p,at,undefined,activeCompletion))continue;if(forecast?.eligible?.has(p.packageId)){const cached=forecast.eligible.get(p.packageId)!;if(cached){invalid.push({item:p,error:cached});continue;}return {item:p,state,invalid,newTurn:advance||state.currentChannel!==b.channelId||!state.uploadTurnId};}
    try{this.assertBinding(p,true);if(this.suppressed(p.dailySetId,product(p),p.channelId)||this.publishedFor(p))throw Error('Suppressed or already published');forecast?.eligible?.set(p.packageId,null);}
    catch(error){const msg=error instanceof Error?error.message:'Invalid queue identity';forecast?.eligible?.set(p.packageId,msg);invalid.push({item:p,error:msg});continue;}
    return {item:p,state,invalid,newTurn:advance||state.currentChannel!==b.channelId||!state.uploadTurnId};
   }
  }
  return {item:null,state,invalid,newTurn:false};
 }
 /** Conditional future order using the exact claim selector, without leases or receipts. */
 forecast(at=new Date().toISOString()):QueueItem[]{
  return [...this.projectedQueue(at)];
 }
 /** Lazily project one phone for its next turn; no need to forecast every queued clip. */
 private *projectedQueue(at:string,serial?:string,shared?:{items:QueueItem[];dailyUsage:Map<string,number>;policy:AndroidPolicy;order:{revision:number;value:{batchSize:number|null}};bindingsBySerial:Map<string,AndroidBinding[]>;states:Map<string,DeviceState>;eligible:Map<string,string|null>}):Generator<QueueItem>{
  const items=structuredClone((shared?.items??this.activeItems()).filter(item=>!serial||item.serial===serial||item.state==='UNCERTAIN')),usage=new Map<string,number>(),states=shared?.states?structuredClone(shared.states):new Map(this.devices().filter(d=>!serial||d.value.serial===serial).map(d=>[d.value.serial,structuredClone(this.deviceState(d.value.serial))]));
  const dailyUsage=shared?.dailyUsage??(items.length?this.dailyUsageByAccount(at):new Map<string,number>()),policy=shared?.policy??this.policy().value,order=shared?.order??this.uploadOrder(),date=bangkokDate(at),eligible=shared?.eligible??new Map<string,string|null>();
  let bindingsBySerial=shared?.bindingsBySerial;
  if(!bindingsBySerial){const managed=managedChannels(this.store),allBindings=this.bindings().map(b=>b.value);bindingsBySerial=new Map<string,AndroidBinding[]>();for(const s of states.keys())bindingsBySerial.set(s,allBindings.filter(b=>b.serial===s&&b.enabled&&!b.paused&&(!managed||channelControl(this.store,b.channelId).state==='ACTIVE')).sort((a,b)=>a.order-b.order||a.channelId.localeCompare(b.channelId)));}
  const finish=(item:QueueItem,state:DeviceState)=>{if(state.rotationDate!==date||state.uploadOrderRevision!==order.revision){state.completedInTurn=0;state.currentChannel=null;}if(state.currentChannel!==item.channelId){state.currentChannel=item.channelId;state.completedInTurn=0;}state.rotationDate=date;state.uploadOrderRevision=order.revision;state.uploadTurnId='forecast-only';state.completedInTurn=(state.completedInTurn??0)+1;usage.set(item.accountId,(usage.get(item.accountId)??0)+1);item.state='SENT';};
  for(const item of items)if(item.state==='IN_PROGRESS'){const state=states.get(item.serial);if(state)finish(item,state);}
  for(let i=0;i<items.length;i++){let found=false;for(const [serial,state] of states){const selected=this.selection(serial,at,{state,items,usage,dailyUsage,policy,order,bindings:bindingsBySerial.get(serial)??[],eligible});if(!selected.item)continue;const item=structuredClone(selected.item);Object.assign(state,selected.state);finish(selected.item,state);found=true;yield item;}if(!found)break;}
 }
 uploadProgress(serial:string,at=new Date().toISOString()){
  const state=this.deviceState(serial),policy=this.policy().value,order=this.uploadOrder(),date=bangkokDate(at),sameDay=state.rotationDate===date,sameRevision=state.uploadOrderRevision===order.revision,recovery=new UploadRecovery(this.store),recoveryPolicy=recovery.policy().value;
  const items=this.activeItems().filter(item=>item.serial===serial||item.state==='UNCERTAIN'),dailyUsage=items.length?this.dailyUsageByAccount(at):new Map<string,number>(),managed=managedChannels(this.store),bindings=this.bindings().map(b=>b.value).filter(b=>b.serial===serial&&b.enabled&&!b.paused&&(!managed||channelControl(this.store,b.channelId).state==='ACTIVE')).sort((a,b)=>a.order-b.order||a.channelId.localeCompare(b.channelId)),eligible=new Map<string,string|null>();
  const selected=this.selection(serial,at,{state:structuredClone(state),items,usage:new Map(),dailyUsage,policy,order,bindings,eligible});
  const currentChannel=sameDay?state.currentChannel:null;
  let nextTurnChannel:string|null=null;
  for(const item of this.projectedQueue(at,serial,{items,dailyUsage,policy,order,bindingsBySerial:new Map([[serial,bindings]]),states:new Map([[serial,structuredClone(state)]]),eligible})){if(item.channelId!==currentChannel){nextTurnChannel=item.channelId;break;}}
  let noReadyReason='ไม่มีคลิปที่พร้อมส่ง';
  if(!selected.item){
   const ready=items.filter(p=>p.serial===serial&&p.state==='READY'&&(p.admission?.localDate??p.localDate)===date&&bindings.some(b=>b.channelId===p.channelId&&b.accountId===p.accountId));
   if(ready.some(p=>items.some(old=>old.accountId===p.accountId&&old.state==='UNCERTAIN')))noReadyReason='กำลังกู้คืนงานที่ไม่ทราบผล · ตรวจหลักฐานเดิมก่อนเดินคิวต่อ';
   else if(ready.length&&ready.every(p=>(dailyUsage.get(p.accountId)??0)>=policy.dailyLimit))noReadyReason=`ถึงเพดานวันนี้ · ${policy.dailyLimit} คลิปต่อบัญชี · รอคลิปจากช่องอื่น`;
  }
  const waiting=this.admissionBlocked()?'รอปรับใช้ค่าร่วม':!policy.enabled||!policy.publishingEnabled?'พักอัปโหลดอัตโนมัติ':this.devices().find(d=>d.value.serial===serial)?.value.paused?'พักเครื่อง':state.lease?'กำลังส่งอัปโหลด':state.nextEligibleAt&&Date.parse(state.nextEligibleAt)>Date.parse(at)?'รอช่วงพัก':!inPublishingWindow(at)&&(!selected.item||!this.testWindowAllows(selected.item,at)&&!this.completionAllows(selected.item,at))?'รอช่วงเวลาส่ง':!this.switchingReady(serial)?'รอตรวจการสลับบัญชี':!selected.item?noReadyReason:null;
  return {currentChannel,completedInTurn:sameDay&&sameRevision?state.completedInTurn??0:0,batchSize:order.value.batchSize,nextChannel:selected.item?.channelId??null,nextTurnChannel,nextPackageId:selected.item?.packageId??null,nextEligibleAt:state.nextEligibleAt,waiting,failedConsecutiveProducts:recovery.phone(serial).failedProducts.length,recoveryFailureLimit:recoveryPolicy.consecutiveProductFailureLimit};
 }
 /** Pure reservation; never starts a phone operation or marks Use. */
 claim(serial:string,at=new Date().toISOString()):AndroidLease|null {validTime(at);return this.tx(()=>{
  if(this.admissionBlocked()||new UploadRecovery(this.store).phone(serial).held)return null;
  const policy=this.policy().value,stored=this.deviceState(serial);if(!policy.enabled||!policy.publishingEnabled||stored.lease||stored.nextEligibleAt&&Date.parse(stored.nextEligibleAt)>Date.parse(at)||this.devices().find(d=>d.value.serial===serial)?.value.paused!==false||!this.switchingReady(serial))return null;
  const {item:p,state,invalid,newTurn}=this.selection(serial,at);
  for(const bad of invalid){bad.item.state='BLOCKED';bad.item.error=bad.error;bad.item.updatedAt=at;this.save(bad.item);this.event('blocked',bad.item,at);}
  if(!p){this.saveDevice(state);return null;}
  this.assertSample(p);
  if(newTurn){state.uploadTurnId=randomUUID();state.completedInTurn=0;}
  if(p.cooldownSeconds===null){const delay=this.sampleDelay(policy.minDelaySeconds,policy.maxDelaySeconds);if(!Number.isSafeInteger(delay)||delay<policy.minDelaySeconds||delay>policy.maxDelaySeconds)throw Error('Invalid cooldown sample');p.cooldownSeconds=delay;}
  p.uploadTurn={id:state.uploadTurnId!,revision:state.uploadOrderRevision!};p.state='IN_PROGRESS';p.updatedAt=at;this.save(p);return this.newLease(p,state,at,false);
 });}
 assertLease(lease:AndroidLease,at=new Date().toISOString(),allowExpired=false):QueueItem {
  validTime(at);const actual=this.deviceState(lease.serial).lease,p=this.item(lease.packageId);
  if(!actual||JSON.stringify(actual)!==JSON.stringify(lease)||!p||p.serial!==lease.serial||!(['IN_PROGRESS','UNCERTAIN','VERIFIED'].includes(p.state)||lease.reconcile&&p.state==='SENT'))throw Error('Stale Android worker fence');
  if(Date.parse(at)<Date.parse(actual.startedAt))throw Error('Android clock moved backwards');
  if(!allowExpired&&Date.parse(at)>=Date.parse(actual.deadlineAt))throw Error('Android operation deadline exceeded');return p;
 }
 /** The synchronous ledger guard participates in the same SQLite commit before the one external tap. */
 beginSubmission(lease:AndroidLease,attemptId:string,commitIntent:()=>boolean,at=new Date().toISOString(),cleanupAfterSubmission=false):void {
  if(!attemptId.trim()||attemptId.length>100)throw Error('Invalid attempt identity');this.tx(()=>{
   const p=this.assertLease(lease,at);this.assertSample(p);if(lease.reconcile||p.state!=='IN_PROGRESS'||p.attemptId)throw Error('Submission already reserved; reconcile only');
   // The admission switch fences claim(), not a lease that already owns the
   // phone and package. Let that exact in-flight attempt drain through the
   // commit-before-Post boundary while all remaining eligibility guards stay
   // live; otherwise Upload OFF strands the phone on compose with no receipt.
   const policy=this.policy().value;this.assertBinding(p,true);
   const windowEligible=lease.completionWindowRevision!==undefined?this.completionAllows(p,lease.startedAt,lease.completionWindowRevision)&&this.completionAllows(p,at,lease.completionWindowRevision):lease.testWindowRevision===undefined?inPublishingWindow(lease.startedAt):this.testWindowAllows(p,lease.startedAt,lease.testWindowRevision)&&this.testWindowAllows(p,at,lease.testWindowRevision);
   if(!windowEligible||this.suppressed(p.dailySetId,product(p),p.channelId)||this.publishedFor(p)||this.dailyUsage(p.accountId,at)>policy.dailyLimit)throw Error('Submission eligibility changed');
   if(commitIntent()!==true)throw Error('Publication ledger did not grant submission');
   p.state='UNCERTAIN';p.attemptId=attemptId;if(cleanupAfterSubmission)p.cleanupAfterSubmission=true;p.updatedAt=at;this.save(p);
  });
 }
 /** The user-defined success boundary is a committed submitted receipt. If the
  * Post command returns no receipt, retire only that unacknowledged intent so
  * the logical product can consume its configured retry budget. */
 rejectUnacknowledgedSubmission(lease:AndroidLease,message:string,at=new Date().toISOString()):QueueItem {return this.tx(()=>{
  const p=this.assertLease(lease,at,true),attemptId=p.attemptId;if(p.state!=='UNCERTAIN'||!attemptId)throw Error('Unacknowledged submission required');
  if(this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published')").get(p.packageId))throw Error('Upload success receipt already exists');
  const intent=this.store.db.prepare("SELECT id FROM publication_receipts WHERE package_id=? AND kind='uncertain' AND json_extract(json,'$.attemptId')=?").get(p.packageId,attemptId) as {id:string}|undefined;
  if(intent)this.store.db.prepare('DELETE FROM publication_receipts WHERE id=?').run(intent.id);
  p.state='IN_PROGRESS';p.attemptId=null;p.error=message.slice(0,1000);p.updatedAt=at;this.save(p);this.event('submission-unacknowledged',p,at);return p;
 });}
 private cooldown(state:DeviceState,p:QueueItem,at:string):void {
  if(!p.attemptId)throw Error('Cooldown requires a publication attempt');
  const policy=this.policy().value,sampled=p.cooldownSeconds!==null;
  const delay=sampled?p.cooldownSeconds!:this.sampleDelay(policy.minDelaySeconds,policy.maxDelaySeconds);
  if(!Number.isSafeInteger(delay)||delay!==0&&(delay<60||delay>900)||!sampled&&(delay<policy.minDelaySeconds||delay>policy.maxDelaySeconds))throw Error('Invalid cooldown sample');
  p.cooldownSeconds=delay;this.save(p);
  const deadline=validTime(at)+delay*1000;state.nextEligibleAt=new Date(Math.max(deadline,state.nextEligibleAt?Date.parse(state.nextEligibleAt):0)).toISOString();state.cooldownToken=p.attemptId;state.cooldownSeconds=delay;
 }
 private hasReceipt(p:QueueItem,proof:PublicationReceipt):boolean {
  return proof.packageId===p.packageId&&proof.accountId===p.accountId&&proof.channelId===p.channelId&&proof.shopId===p.shopId&&proof.itemId===p.itemId
   &&(this.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind IN ('published','submitted')").all(p.packageId) as {json:string}[]).some(r=>r.json===JSON.stringify(proof));
 }
 verified(lease:AndroidLease,proof:PublicationReceipt,at=new Date().toISOString(),cleanup=true):void {this.tx(()=>{
  const p=this.assertLease(lease,at,true);if(!this.hasReceipt(p,proof)||Date.parse(proof.verifiedAt)>validTime(at))throw Error('Committed matching post receipt required');
  if(p.state!=='UNCERTAIN'&&!['VERIFIED','SENT'].includes(p.state))throw Error('No submission intent');
  p.state='VERIFIED';p.cleanup=p.cleanup==='COMPLETE'?'COMPLETE':cleanup?'PENDING':'NONE';p.error=null;p.updatedAt=at;this.save(p);captureUploadState(this.store.db,p,proof);
  const state=this.deviceState(lease.serial);this.cooldown(state,p,proof.verifiedAt);state.lease=null;this.saveDevice(state);this.event('published',p,at);
 });}
 sent(receipt:SubmissionReceipt,at=new Date().toISOString()):void {this.tx(()=>{const p=this.item(receipt.packageId);validTime(at);if(!p||receipt.status!=='SENT'||!['UNCERTAIN','SENT'].includes(p.state)||p.attemptId!==receipt.attemptId||p.serial!==receipt.serial||p.accountId!==receipt.accountId||p.channelId!==receipt.channelId||p.shopId!==receipt.shopId||p.itemId!==receipt.itemId||!Number.isFinite(Date.parse(receipt.sentAt))||Date.parse(receipt.sentAt)>Date.parse(at)||!this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='submitted' AND json=?").get(p.packageId,JSON.stringify(receipt)))throw Error('Committed matching submission required');if(p.state==='SENT')return;const state=this.deviceState(p.serial);if(state.lease&&state.lease.packageId!==p.packageId)throw Error('Device owned by another job');if(p.uploadTurn&&p.uploadTurn.id===state.uploadTurnId&&p.uploadTurn.revision===state.uploadOrderRevision&&state.rotationDate===bangkokDate(receipt.sentAt))state.completedInTurn=(state.completedInTurn??0)+1;p.state='SENT';p.cleanup=p.cleanupAfterSubmission?'PENDING':'NONE';p.error=null;p.updatedAt=at;this.save(p);captureUploadState(this.store.db,p,receipt);this.cooldown(state,p,receipt.sentAt);state.lease=null;this.saveDevice(state);this.event('sent',p,at);});}
 /** Cleanup uses the acknowledged submission as requested; it never promotes it to a published proof. */
 hasSubmittedReceipt(receipt:SubmissionReceipt):boolean {
  const p=this.item(receipt.packageId);return !!p&&p.state==='SENT'&&receipt.status==='SENT'&&p.attemptId===receipt.attemptId&&p.serial===receipt.serial&&p.accountId===receipt.accountId&&p.channelId===receipt.channelId&&p.shopId===receipt.shopId&&p.itemId===receipt.itemId&&Number.isFinite(Date.parse(receipt.sentAt))&&Date.parse(receipt.sentAt)<=Date.now()&&!!this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='submitted' AND json=?").get(p.packageId,JSON.stringify(receipt));
 }
 submittedCleanupComplete(receipt:SubmissionReceipt):void {this.tx(()=>{const p=this.item(receipt.packageId);if(!p?.cleanupAfterSubmission||!this.hasSubmittedReceipt(receipt)||!['PENDING','COMPLETE'].includes(p.cleanup))throw Error('Acknowledged pending cleanup required');if(p.cleanup==='COMPLETE')return;p.cleanup='COMPLETE';p.error=null;p.updatedAt=new Date().toISOString();this.save(p);this.event('submission-cleanup-complete',p,p.updatedAt);});}
 deferSubmittedCleanup(receipt:SubmissionReceipt,error:string):void {this.tx(()=>{const p=this.item(receipt.packageId);if(!p?.cleanupAfterSubmission||p.cleanup!=='PENDING'||!this.hasSubmittedReceipt(receipt))throw Error('Acknowledged pending cleanup required');p.error=error.slice(0,1000);p.updatedAt=new Date().toISOString();this.save(p);this.event('submission-cleanup-pending',p,p.updatedAt);});}
 fail(lease:AndroidLease,message:string,at=new Date().toISOString()):void {this.tx(()=>{
  const p=this.assertLease(lease,at,true);p.error=message.slice(0,1000);p.updatedAt=at;
  if(p.state==='IN_PROGRESS')p.state='BLOCKED';else if(!['UNCERTAIN','SENT'].includes(p.state))throw Error('Cannot fail a verified post');this.save(p);
  const state=this.deviceState(lease.serial);if(p.state==='UNCERTAIN')this.cooldown(state,p,at);state.lease=null;this.saveDevice(state);this.event(p.state==='UNCERTAIN'?'uncertain':'blocked',p,at);
  if(p.state==='BLOCKED'&&new UploadRecovery(this.store).attempt(p.packageId)?.disposition==='skipped')failUploadPermanently(this.store,p,message,at);
 });}
 /** Close an abandoned local outcome without claiming that Shopee rejected it. */
 finalizeUnacknowledged(packageId:string,expectedUpdatedAt:string,reason:string,at=new Date().toISOString()):void {this.tx(()=>{
  validTime(at);const p=this.item(packageId);if(!p||p.updatedAt!==expectedUpdatedAt||p.state!=='UNCERTAIN'||!p.attemptId||!reason.trim()||this.deviceState(p.serial).lease)throw Error('Exact idle unacknowledged upload required');
  if(this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published')").get(packageId))throw Error('Upload success receipt already exists');
  if(!this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='uncertain' AND json_extract(json,'$.attemptId')=?").get(packageId,p.attemptId))throw Error('Matching uncertain receipt required');
  if(this.store.cached('permanent-failure:'+p.channelId+':'+product(p)))throw Error('Existing permanent failure requires inspection');
  this.store.cache('permanent-failure:'+p.channelId+':'+product(p),{packageId:p.packageId,channelId:p.channelId,productId:product(p),source:'upload',reason,at,previousState:p.state,providerOutcome:'unknown'});
  p.state='FAILED';p.error=reason.slice(0,1000);p.updatedAt=at;this.save(p);const recovery=new UploadRecovery(this.store);recovery.abandoned(p,at);const device=this.devices().find(d=>d.value.serial===p.serial);if(recovery.phone(p.serial).held&&device&&!device.value.paused){const paused=this.putDevice(device.revision,{...device.value,paused:true});recovery.markPause(p.serial,paused.revision);}this.event('unacknowledged-final',p,at);
 });}
 /** Suppress only the exact owned pre-Post item after Shopee returns its mapped empty import result. */
 suppressUnavailable(lease:AndroidLease,message:string,commandId:string,at=new Date().toISOString()):void {this.tx(()=>{
  validTime(at);if(!message.trim()||!commandId.trim())throw Error('Unavailable-product evidence is required');
  const p=this.assertLease(lease,at),hasIntent=this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','post-intent','submitted','published')").get(p.packageId);
  if(p.state!=='IN_PROGRESS'||p.attemptId||hasIntent)throw Error('Exact active known-unsent item required');
  this.store.db.prepare('INSERT OR IGNORE INTO android_suppressions VALUES(?,?,?,?)').run(p.dailySetId,product(p),p.channelId,JSON.stringify({commandId,at,reason:'product-unavailable'}));
  cancelUploadCycle(this.store.db,p,at);p.state='SUPPRESSED';p.error=message.slice(0,1000);p.updatedAt=at;this.save(p);
  const state=this.deviceState(lease.serial);state.lease=null;this.saveDevice(state);this.event('product-unavailable',p,at);
 });}
 /** Re-admit exactly one already-reserved pre-Post retry after a runtime restart. */
 resumeReservedRetry(serial:string,at=new Date().toISOString()):QueueItem|null{return this.tx(()=>{
  validTime(at);const recovery=new UploadRecovery(this.store),device=this.devices().find(d=>d.value.serial===serial),state=this.deviceState(serial);
  if(!recovery.policy().value.enabled||recovery.phone(serial).held||device?.value.paused!==false||state.lease)return null;
  const matches=this.deviceItems(serial,'BLOCKED').filter(p=>p.attemptId===null&&recovery.attempt(p.packageId)?.disposition==='retrying');
  if(matches.length!==1)return null;const p=matches[0]!;
  if(this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','post-intent','submitted','published')").get(p.packageId))return null;
  try{this.assertBinding(p,true);if(this.suppressed(p.dailySetId,product(p),p.channelId)||this.publishedFor(p))return null;}catch{return null;}
  p.state='READY';p.error=null;p.updatedAt=at;this.save(p);this.event('retry-resumed',p,at);return p;
 });}
 /** Caller has acquired the native process-generation serial lock, proving any predecessor is gone. */
 recoverOwnedDevice(serial:string,at=new Date().toISOString()):void {this.tx(()=>{
  validTime(at);const state=this.deviceState(serial);if(!state.lease)return;const p=this.assertLease(state.lease,at,true);
  if(p.state==='IN_PROGRESS'){const error='Interrupted before publish; requeue when the device is idle';new UploadRecovery(this.store).interrupted(p,at);p.state='BLOCKED';p.error=error;p.updatedAt=at;this.save(p);this.event('blocked',p,at);}
  if(p.state==='UNCERTAIN')this.cooldown(state,p,at);state.lease=null;this.saveDevice(state);
 });}
 holdForData(packageId:string,expectedUpdatedAt:string,reason:string,at=new Date().toISOString()):void {this.tx(()=>{const p=this.item(packageId);if(!p||p.updatedAt!==expectedUpdatedAt||!['READY','BLOCKED'].includes(p.state)||p.attemptId||this.deviceState(p.serial).lease||this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','published','submitted')").get(packageId))throw Error('Known idle unsent work required');if(p.state==='BLOCKED'&&p.error===reason)return;p.state='BLOCKED';p.error=reason;p.updatedAt=at;this.save(p);this.event('data-wait',p,at);});}
 refreshSubmissionData(lease:AndroidLease,observationId:string,freshnessAt:string,at=new Date().toISOString()):void {this.tx(()=>{const p=this.assertLease(lease,at);if(p.state!=='IN_PROGRESS'||p.attemptId)throw Error('Known unsent data required');this.assertBinding(p,true);p.freshnessAt=freshnessAt;p.admission={localDate:bangkokDate(at),observationId,verifiedAt:at};this.save(p);});}
 revalidate(packageId:string,expectedUpdatedAt:string,observationId:string,freshnessAt:string,at=new Date().toISOString(),allowPausedDevice=false):QueueItem{return this.tx(()=>{
  const p=this.item(packageId);if(!p||p.updatedAt!==expectedUpdatedAt)throw Error('Queue revision conflict');
  if(!['READY','BLOCKED','FAILED'].includes(p.state)||p.attemptId||this.deviceState(p.serial).lease||this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','published','submitted')").get(packageId))throw Error('Known unsent work required; inspect the existing result');
  this.assertBinding(p,true,false,allowPausedDevice);if(this.suppressed(p.dailySetId,product(p),p.channelId)||this.publishedFor(p))throw Error('Ineligible or suppressed work');
  p.freshnessAt=freshnessAt;p.admission={localDate:bangkokDate(at),observationId,verifiedAt:at};p.state='READY';p.error=null;p.updatedAt=at;this.save(p);this.event('revalidated',p,at);return p;
 });}
 claimReconciliation(packageId:string,at=new Date().toISOString()):AndroidLease {return this.tx(()=>{
  const p=this.item(packageId);if(!p||!['UNCERTAIN','SENT'].includes(p.state))throw Error('Submitted or uncertain package required');this.assertSample(p);this.assertBinding(p,false,true);const state=this.deviceState(p.serial);if(state.lease)throw Error('Device is busy');return this.newLease(p,state,at,true);
 });}
 cleanupComplete(packageId:string,proof:PublicationReceipt):void {this.tx(()=>{const p=this.item(packageId);if(!p||p.state!=='VERIFIED'||!this.hasReceipt(p,proof))throw Error('Verified cleanup receipt required');p.cleanup='COMPLETE';this.save(p);});}
 deferCleanup(lease:AndroidLease,error:string):void {this.tx(()=>{const p=this.assertLease(lease,new Date().toISOString(),true);if(p.state!=='VERIFIED'||p.cleanup!=='PENDING')throw Error('Verified pending cleanup required');p.error=error.slice(0,1000);p.updatedAt=new Date().toISOString();this.save(p);const state=this.deviceState(lease.serial);state.lease=null;this.saveDevice(state);this.event('cleanup-pending',p,p.updatedAt);});}
 suppress(dailySetId:string,productId:string,channelId:string,commandId:string,at=new Date().toISOString()):void {this.tx(()=>{
  validTime(at);if(this.items().some(p=>p.dailySetId===dailySetId&&product(p)===productId&&p.channelId===channelId&&['IN_PROGRESS','UNCERTAIN'].includes(p.state)))throw Error('Drain or reconcile before clear');
  this.store.db.prepare('INSERT OR IGNORE INTO android_suppressions VALUES(?,?,?,?)').run(dailySetId,productId,channelId,JSON.stringify({commandId,at}));
  for(const p of this.items())if(p.dailySetId===dailySetId&&product(p)===productId&&p.channelId===channelId&&!['VERIFIED','SENT','FAILED'].includes(p.state)){if(p.state==='BLOCKED'&&new UploadRecovery(this.store).attempt(p.packageId)?.disposition==='skipped'){failUploadPermanently(this.store,p,p.error??'อัปโหลดล้มเหลว',at);continue;}cancelUploadCycle(this.store.db,p,at);p.state='SUPPRESSED';p.updatedAt=at;this.save(p);}
 });}
 events():{id:string;kind:string;packageId:string;at:string;error:string|null}[]{return (this.store.db.prepare('SELECT json FROM android_events ORDER BY rowid DESC LIMIT 200').all() as {json:string}[]).map(r=>JSON.parse(r.json));}
 private event(kind:string,p:QueueItem,at:string):void {const id=sum([kind,p.packageId,p.attemptId??'',p.error??''].join(':'));this.store.db.prepare('INSERT OR IGNORE INTO android_events VALUES(?,?)').run(id,JSON.stringify({id,kind,packageId:p.packageId,at,error:p.error}));}
}
import {bindingFingerprint,validSwitchEvidence,type SwitchingEvidence} from './compatibility.js';
