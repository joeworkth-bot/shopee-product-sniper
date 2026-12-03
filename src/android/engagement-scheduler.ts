import {z} from 'zod';
import type {ContentStore} from '../content/database.js';
import type {ContentService} from '../content/service.js';
import {dailyProductSetPlan} from '../content/daily-product-set-plan.js';
import {channelControl,managedChannels} from '../content/lifecycle.js';
import type {PublicationReceipt,SubmissionReceipt} from '../content/delivery.js';
import {bangkokDate} from '../core/use-events.js';
import type {AndroidQueue} from './queue.js';
import {validTime} from './contracts.js';
import {engagementChannelOrder,engagementCooldownWindows} from './engagement.js';
import {readEngagementPolicy,type EngagementPolicy} from './engagement-policy.js';

const stateSchema=z.object({
 localDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
 serial:z.string().min(1),
 order:z.array(z.string().min(1)),
 completed:z.array(z.string().min(1)),
 started:z.record(z.string(),z.string()),
 nextCard:z.record(z.string(),z.number().int().nonnegative()).default({}),
 lastPost:z.record(z.string(),z.string().min(1).max(256)).default({}),
}).strict();
export type EngagementScheduleState=z.infer<typeof stateSchema>&{deferred:Record<string,string>;skipped:Record<string,number>};
const stateKey=(serial:string,day:string)=>`android-engagement:schedule:${serial}:${day}`;
const deferralsKey=(serial:string,day:string)=>`android-engagement:deferrals:${serial}:${day}`;
const skippedKey=(serial:string,day:string)=>`android-engagement:skipped:${serial}:${day}`;
const cooldownKey=(serial:string)=>`android-engagement:cooldown:${serial}`;
const ackUnknownKey=(serial:string,day:string)=>`android-engagement:unknown-ack:${serial}:${day}`;

export function acknowledgeEngagementUnknown(store:ContentStore,serial:string,day:string,at=new Date().toISOString()):void {
 store.cache(ackUnknownKey(serial,day),new Date(validTime(at)).toISOString());
}

/** Resolve the logical Bangkok cycle day; morning after-upload cutoffs (<= 12:00) span overnight from the prior day's uploads. */
export function engagementCycleDate(policy:EngagementPolicy,at:string):string {
 const now=validTime(at),day=bangkokDate(at);
 if(policy.mode==='scheduled'&&policy.startMode==='afterUpload'&&policy.endTime<='12:00'){
  const todayEnd=Date.parse(`${day}T${policy.endTime}:00+07:00`);
  if(Number.isFinite(todayEnd)&&now<todayEnd)return bangkokDate(new Date(todayEnd-86400000).toISOString());
 }
 return day;
}

/** Return the active Bangkok window; morning after-upload cutoffs (<= 12:00) run overnight until next-day endTime. */
export function engagementWindow(policy:EngagementPolicy,at:string):{start:number;end:number}|null {
 const now=validTime(at),day=bangkokDate(at);
 if(policy.mode!=='scheduled')return null;
 if(policy.startMode==='afterUpload'&&policy.endTime<='12:00'){
  const todayEnd=Date.parse(`${day}T${policy.endTime}:00+07:00`);
  if(!Number.isFinite(todayEnd))return null;
  if(now<todayEnd){
   const prevDay=bangkokDate(new Date(todayEnd-86400000).toISOString());
   return {start:Date.parse(`${prevDay}T${policy.endTime}:00+07:00`),end:todayEnd};
  }
  const nextDay=bangkokDate(new Date(todayEnd+93600000).toISOString());
  return {start:todayEnd,end:Date.parse(`${nextDay}T${policy.endTime}:00+07:00`)};
 }
 const start=Date.parse(`${day}T${policy.startMode==='fixed'?policy.startTime:'00:00'}:00+07:00`),end=Date.parse(`${day}T${policy.endTime}:00+07:00`);
 if(!Number.isFinite(start)||!Number.isFinite(end)||start>=end||now>=end)return null;
 if(policy.startMode==='fixed'&&now<start)return null;
 return {start,end};
}

/** Recheck this at every safe point while holding the native owner. */
export function uploadNeedsPhone(queue:AndroidQueue,serial:string,at:string):boolean {
 const now=validTime(at),device=queue.devices().find(item=>item.value.serial===serial);
 if(!device||device.value.paused)return true;
 const state=queue.deviceState(serial);
 if(state.lease||queue.deviceItems(serial,'IN_PROGRESS','UNCERTAIN').length)return true;
 const policy=queue.policy().value;
 if(!policy.enabled||!policy.publishingEnabled||queue.admissionBlocked())return false;
 if(state.nextEligibleAt&&validTime(state.nextEligibleAt)>now)return false;
 return queue.uploadProgress(serial,at).nextPackageId!==null;
}

/** Require exact, terminal evidence for the phone's known planned work. */
export function dailyUploadCompletion(service:ContentService,queue:AndroidQueue,serial:string,at:string,day=bangkokDate(at)):{complete:boolean;reason:string|null} {
 validTime(at);
 const cycleAt=day===bangkokDate(at)?at:new Date(Date.parse(`${day}T23:59:59.999+07:00`)).toISOString();
 const device=queue.devices().find(item=>item.value.serial===serial);
 if(!device||device.value.paused)return {complete:false,reason:'พักเครื่องหรือไม่พบเครื่อง'};
 const managed=managedChannels(service.store);
 const bindings=queue.bindings().map(item=>item.value).filter(binding=>binding.serial===serial&&binding.enabled&&!binding.paused&&(!managed||channelControl(service.store,binding.channelId).state==='ACTIVE'));
 if(!bindings.length)return {complete:false,reason:'ไม่มีช่องพร้อมใช้งาน'};
 if(queue.deviceState(serial).lease||queue.deviceItems(serial,'IN_PROGRESS','UNCERTAIN').length)return {complete:false,reason:'มีงานอัปโหลดที่กำลังทำหรือยังไม่รู้ผล'};
 const unresolved=service.store.db.prepare("SELECT 1 FROM android_queue WHERE account_id=? AND state IN ('IN_PROGRESS','UNCERTAIN') LIMIT 1");
 const unknownToday=service.store.db.prepare(`SELECT json_extract(f.json,'$.at') failedAt FROM android_queue q JOIN meta_cache f ON f.key='permanent-failure:'||q.channel_id||':'||q.product_id
  WHERE q.channel_id=? AND q.account_id=? AND q.state='FAILED' AND coalesce(json_extract(q.json,'$.admission.localDate'),json_extract(q.json,'$.localDate'))=? AND json_extract(f.json,'$.providerOutcome')='unknown'`);
 const failedToday=service.store.db.prepare(`SELECT count(*) n FROM android_queue q
  WHERE q.channel_id=? AND q.account_id=? AND q.state='FAILED' AND coalesce(json_extract(q.json,'$.admission.localDate'),json_extract(q.json,'$.localDate'))=?`);
 const pending=queue.deviceItems(serial,'READY','BLOCKED');
 const limit=queue.policy().value.dailyLimit,usage=queue.dailyUsageByAccount(cycleAt);
 const ackAt=service.store.cached<string>(ackUnknownKey(serial,day));
 const ackMs=ackAt?validTime(ackAt):null;
 const isUnackedUnknown=(failedAt?:string|null)=>{
  if(ackMs===null)return true;
  const failedMs=failedAt?Date.parse(failedAt):0;
  return Number.isFinite(failedMs)&&failedMs>ackMs;
 };
 for(const binding of bindings){
  if(unresolved.get(binding.accountId))return {complete:false,reason:'มีผลอัปโหลดที่ยังไม่ทราบ'};
  if((usage.get(binding.accountId)??0)<limit){
   const unknownRows=unknownToday.all(binding.channelId,binding.accountId,day) as {failedAt?:string|null}[];
   if(unknownRows.some(row=>isUnackedUnknown(row.failedAt)))return {complete:false,reason:'มีผลอัปโหลดที่ยังไม่ทราบ'};
  }
 }
 if(pending.some(item=>bindings.some(binding=>binding.channelId===item.channelId&&binding.accountId===item.accountId)&&(item.admission?.localDate??item.localDate)===day&&(item.state==='BLOCKED'||(usage.get(item.accountId)??0)<limit)))return {complete:false,reason:'มีงานอัปโหลดของวันนี้ค้างอยู่'};
 const plan=dailyProductSetPlan(service,cycleAt,bindings.map(binding=>binding.channelId));
 if(!plan.dailySetId||!plan.frozenCarryover)return {complete:false,reason:'ยังไม่มีแผนอัปโหลดวันนี้'};
 const store=service.store;
 const latest=store.db.prepare(`SELECT j.id,j.state,p.id packageId,q.state queueState,q.account_id accountId,q.serial serial,q.json queueJson
  FROM jobs j JOIN batches b ON b.id=j.batch_id LEFT JOIN packages p ON p.job_id=j.id
  LEFT JOIN android_queue q ON q.package_id=p.id
  WHERE j.channel_id=? AND j.product_id=? AND ((?=1 AND (json_extract(b.json,'$.localDate')<? OR (json_extract(b.json,'$.localDate')=? AND json_extract(b.json,'$.purpose')='rollover'))) OR (?=0 AND b.daily_set_id=?))
  ORDER BY json_extract(b.json,'$.localDate') DESC,b.rowid DESC,j.revision DESC LIMIT 1`);
 const receipt=store.db.prepare(`SELECT json FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published')`);
 let planned=0;
 for(const binding of bindings){
  const channel=plan.channels.find(value=>value.channelId===binding.channelId);
  if(!channel||!channel.ready)return {complete:false,reason:'ช่องยังไม่มีแผนที่พร้อม'};
  const products=[...channel.carryoverProducts.map(product=>({product,carryover:1})),...channel.refillProducts.map(product=>({product,carryover:0}))];
  planned+=products.length;
  const settled=(usage.get(binding.accountId)??0)+((failedToday.get(binding.channelId,binding.accountId,day) as {n:number}|undefined)?.n??0);
  if(settled>=limit)continue;
  for(const {product,carryover} of products){
   const row=latest.get(binding.channelId,product,carryover,day,day,carryover,plan.dailySetId) as {id:string;state:string;packageId:string|null;queueState:string|null;accountId:string|null;serial:string|null;queueJson:string|null}|undefined;
   if(!row)return {complete:false,reason:'ยังรอสร้างงานตามแผน'};
   const failure=store.cached<{providerOutcome?:string;at?:string}>(`permanent-failure:${binding.channelId}:${product}`);
   if(failure?.providerOutcome==='unknown'&&isUnackedUnknown(failure.at))return {complete:false,reason:'มีผลอัปโหลดที่ยังไม่ทราบ'};
   if(row.state==='FAILED'&&!row.packageId)continue;
   if(!row.packageId||row.accountId!==binding.accountId||row.serial!==serial)return {complete:false,reason:'ยังรอคลิปหรือบัญชีที่ตรงแผน'};
   const item=row.queueJson?JSON.parse(row.queueJson) as {admission?:{localDate?:string};localDate?:string}:null;
   if((item?.admission?.localDate??item?.localDate)!==day)return {complete:false,reason:'คลิปยังไม่ได้รับเข้าคิวของวันนี้'};
   if(row.queueState==='FAILED')continue;
   const [shopId,itemId]=product.split(':');
   const confirmed=(receipt.all(row.packageId) as {json:string}[]).some(value=>{
    const proof=JSON.parse(value.json) as {packageId?:string;accountId?:string;channelId?:string;shopId?:string;itemId?:string;sentAt?:string;verifiedAt?:string};
    const stamp=proof.sentAt??proof.verifiedAt;
    return proof.packageId===row.packageId&&proof.accountId===binding.accountId&&proof.channelId===binding.channelId&&proof.shopId===shopId&&proof.itemId===itemId&&!!stamp&&bangkokDate(stamp)===day&&validTime(stamp)<=validTime(at);
   });
   if(!confirmed)return {complete:false,reason:'รอผลอัปโหลดของงานตามแผน'};
  }
 }
 return planned?{complete:true,reason:null}:{complete:false,reason:'ยังไม่มีงานในแผนอัปโหลดวันนี้'};
}

export class EngagementSchedule {
 constructor(private readonly service:ContentService,private readonly queue:AndroidQueue){}

 shouldStop(serial:string,at:string):boolean {
  const policy=readEngagementPolicy(this.service.store).value,day=engagementCycleDate(policy,at);
  return !engagementWindow(policy,at)||uploadNeedsPhone(this.queue,serial,at)||policy.startMode==='afterUpload'&&!dailyUploadCompletion(this.service,this.queue,serial,at,day).complete;
 }

 /** One attempt per committed upload receipt; an uncertain cooldown is never a trigger. */
 betweenUpload(serial:string,at:string,returnReserveMs:number){
  const now=validTime(at),policy=readEngagementPolicy(this.service.store).value,delay=this.queue.policy().value;
  if(policy.mode!=='betweenUploads'||delay.minDelaySeconds===0&&delay.maxDelaySeconds===0)return null;
  const device=this.queue.devices().find(item=>item.value.serial===serial);
  if(!device||device.value.paused)return null;
  const state=this.queue.deviceState(serial);
  if(state.lease||!state.cooldownToken||!state.cooldownSeconds||!state.nextEligibleAt)return null;
  if(this.service.store.cached<string>(cooldownKey(serial))===state.cooldownToken)return null;
  const row=this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE kind='submitted' AND json_extract(json,'$.attemptId')=? AND json_extract(json,'$.serial')=?").get(state.cooldownToken,serial) as {json:string}|undefined;
  if(!row)return null;
  const receipt=JSON.parse(row.json) as SubmissionReceipt,item=this.queue.item(receipt.packageId);
  if(!item||item.cleanup==='PENDING'||item.cooldownSeconds!==state.cooldownSeconds)return null;
  let startAt=receipt.sentAt,publication:PublicationReceipt|undefined,previousPublication:PublicationReceipt|undefined;
  if(item.state==='VERIFIED'){
   if(receipt.status!=='SENT'||receipt.attemptId!==item.attemptId||receipt.serial!==item.serial||receipt.accountId!==item.accountId||receipt.channelId!==item.channelId||receipt.shopId!==item.shopId||receipt.itemId!==item.itemId||validTime(receipt.sentAt)>now)return null;
   const proofs=this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind='published'").all(item.packageId) as {json:string}[];
   publication=proofs.map(proof=>JSON.parse(proof.json) as PublicationReceipt).find(proof=>proof.packageId===item.packageId&&proof.publicationKey===receipt.publicationKey&&proof.channelId===item.channelId&&proof.accountId===item.accountId&&proof.shopId===item.shopId&&proof.itemId===item.itemId&&!!proof.postId&&Array.isArray(proof.evidence)&&proof.evidence.length>0&&validTime(proof.verifiedAt)<=now);
   if(!publication)return null;
   startAt=publication.verifiedAt;
   previousPublication=this.previousPublication(receipt,publication);
  }else if(!this.queue.hasSubmittedReceipt(receipt))return null;
  const windows=engagementCooldownWindows(startAt,state.cooldownSeconds,state.nextEligibleAt,returnReserveMs);
  if(!windows||now>=windows.firstUntil)return null;
  return {receipt,publication,previousPublication,...windows};
 }

 private previousPublication(receipt:SubmissionReceipt,latest:PublicationReceipt):PublicationReceipt|undefined {
  const latestAt=validTime(latest.verifiedAt),sentAt=validTime(receipt.sentAt);
  const published=(this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE kind='published' AND json_extract(json,'$.accountId')=?").all(latest.accountId) as {json:string}[])
   .map(row=>JSON.parse(row.json) as PublicationReceipt)
   .filter(proof=>proof.packageId!==latest.packageId);
  if(published.some(proof=>!proof.postId||!Array.isArray(proof.evidence)||!proof.evidence.length||validTime(proof.verifiedAt)>=latestAt))return undefined;
  const priors=published.filter(proof=>proof.channelId===latest.channelId&&proof.accountId===latest.accountId&&proof.postId!==latest.postId&&validTime(proof.verifiedAt)<latestAt)
   .sort((a,b)=>validTime(b.verifiedAt)-validTime(a.verifiedAt));
  const candidate=priors[0];
  if(!candidate)return undefined;
  const candidateAt=validTime(candidate.verifiedAt);
  if(priors.length>1&&validTime(priors[1]!.verifiedAt)===candidateAt)return undefined;
  if(published.some(proof=>proof.packageId!==candidate.packageId&&validTime(proof.verifiedAt)>=candidateAt))return undefined;
  const publishedIds=new Set([latest.packageId,...published.map(proof=>proof.packageId)]);
  const submitted=(this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE kind='submitted' AND json_extract(json,'$.accountId')=?").all(latest.accountId) as {json:string}[])
   .map(row=>JSON.parse(row.json) as SubmissionReceipt);
  const candidateSub=submitted.find(sub=>sub.packageId===candidate.packageId);
  if(candidateSub&&validTime(candidateSub.sentAt)>=sentAt)return undefined;
  const candidateFloor=candidateSub?Math.min(candidateAt,validTime(candidateSub.sentAt)):candidateAt;
  if(submitted.some(sub=>sub.packageId!==latest.packageId&&sub.packageId!==candidate.packageId&&(!publishedIds.has(sub.packageId)||validTime(sub.sentAt)>=candidateFloor)))return undefined;
  if(this.service.store.db.prepare(`SELECT 1 FROM android_queue q WHERE q.account_id=? AND q.package_id NOT IN (?,?) AND (
   q.state IN ('IN_PROGRESS','UNCERTAIN','SENT')
   OR (NOT EXISTS (SELECT 1 FROM publication_receipts p WHERE p.package_id=q.package_id AND p.kind='published') AND (
    EXISTS (SELECT 1 FROM publication_receipts u WHERE u.package_id=q.package_id AND u.kind='uncertain')
    OR EXISTS (SELECT 1 FROM meta_cache f WHERE f.key='permanent-failure:'||q.channel_id||':'||q.product_id AND json_extract(f.json,'$.providerOutcome')='unknown')
   ))
  ) LIMIT 1`).get(latest.accountId,latest.packageId,candidate.packageId))return undefined;
  return candidate;
 }

 claimBetween(serial:string,attemptId:string,at:string,returnReserveMs:number):boolean {
  return this.service.store.db.transaction(()=>{
   const candidate=this.betweenUpload(serial,at,returnReserveMs);
   if(!candidate||candidate.receipt.attemptId!==attemptId)return false;
   this.service.store.cache(cooldownKey(serial),attemptId);return true;
  }).immediate();
 }

 read(serial:string,at:string):EngagementScheduleState|null {
  const day=engagementCycleDate(readEngagementPolicy(this.service.store).value,at),raw=this.service.store.cached<unknown>(stateKey(serial,day));
  return raw===undefined?null:{...stateSchema.parse(raw),deferred:this.service.store.cached<Record<string,string>>(deferralsKey(serial,day))??{},skipped:this.service.store.cached<Record<string,number>>(skippedKey(serial,day))??{}};
 }

 private save(state:EngagementScheduleState):void {
  const {deferred:_deferred,skipped:_skipped,...progress}=state;
  this.service.store.cache(stateKey(state.serial,state.localDate),progress);
 }

 /** The account must be freshly verified by the caller under the native phone owner. */
 begin(serial:string,activeAccount:string,at:string):EngagementScheduleState {
  const policy=readEngagementPolicy(this.service.store).value,window=engagementWindow(policy,at),day=engagementCycleDate(policy,at);
  if(!window||uploadNeedsPhone(this.queue,serial,at))throw Error('Engagement window unavailable');
  if(policy.startMode==='afterUpload'&&!dailyUploadCompletion(this.service,this.queue,serial,at,day).complete)throw Error('Daily uploads are not complete');
  const managed=managedChannels(this.service.store);
  const bindings=this.queue.bindings().map(item=>item.value).filter(binding=>binding.serial===serial&&binding.enabled&&!binding.paused&&(!managed||channelControl(this.service.store,binding.channelId).state==='ACTIVE'));
  const ordered=engagementChannelOrder(bindings,activeAccount).map(binding=>binding.channelId);
  return this.service.store.db.transaction(()=>{
   const prior=this.read(serial,at);
   const state=prior??{localDate:day,serial,order:ordered,completed:[],started:{},nextCard:{},lastPost:{},deferred:{},skipped:{}};
   for(const id of ordered)if(!state.order.includes(id))state.order.push(id);
   this.save(state);return state;
  }).immediate();
 }

 startChannel(serial:string,channelId:string,at:string):EngagementScheduleState {
  return this.service.store.db.transaction(()=>{
   const state=this.read(serial,at),policy=readEngagementPolicy(this.service.store).value;
   const eligible=new Set(this.queue.bindings().map(item=>item.value).filter(binding=>binding.serial===serial&&binding.enabled&&!binding.paused&&(!managedChannels(this.service.store)||channelControl(this.service.store,binding.channelId).state==='ACTIVE')).map(binding=>binding.channelId));
   if(!state||this.shouldStop(serial,at)||state.order.find(id=>eligible.has(id)&&!state.completed.includes(id)&&!state.deferred[id])!==channelId)throw Error('Channel is not eligible');
   if(!state.started[channelId])state.started[channelId]=at;
   this.save(state);return state;
  }).immediate();
 }

 finishChannel(serial:string,channelId:string,at:string):EngagementScheduleState {
  return this.service.store.db.transaction(()=>{
   const state=this.read(serial,at);
   if(!state||!state.started[channelId])throw Error('Channel has not started');
   if(!state.completed.includes(channelId))state.completed.push(channelId);
   this.save(state);return state;
  }).immediate();
 }

 deferChannel(serial:string,channelId:string,message:string,at:string):EngagementScheduleState {
  return this.service.store.db.transaction(()=>{
   const state=this.read(serial,at);
   if(!state||!state.started[channelId]||state.completed.includes(channelId))throw Error('Channel is not open');
   state.deferred[channelId]=message;
   this.service.store.cache(deferralsKey(serial,state.localDate),state.deferred);
   return state;
  }).immediate();
 }

 clearDeferrals(serial:string,at:string):void {
  const state=this.read(serial,at);
  if(!state||!Object.keys(state.deferred).length)return;
  this.service.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(deferralsKey(serial,state.localDate));
 }

 /** The caller records a clip only after its dwell and actions have ended. */
 finishClip(serial:string,channelId:string,index:number,postId:string,at:string,skipped=false):EngagementScheduleState {
  if(!Number.isSafeInteger(index)||index<0||!postId.trim()||postId.length>256)throw Error('Invalid clip checkpoint');
  return this.service.store.db.transaction(()=>{
   const state=this.read(serial,at);
   if(!state||!state.started[channelId]||state.completed.includes(channelId)||index!==(state.nextCard[channelId]??0))throw Error('Clip checkpoint changed');
   state.nextCard[channelId]=index+1;
   if(skipped){
    state.skipped[channelId]=(state.skipped[channelId]??0)+1;
    this.service.store.cache(skippedKey(serial,state.localDate),state.skipped);
   }else state.lastPost[channelId]=postId;
   this.save(state);return state;
  }).immediate();
 }

 channelDeadline(state:EngagementScheduleState,channelId:string,policy:EngagementPolicy,at:string):number|null {
  const window=engagementWindow(policy,at),started=state.started[channelId];
  if(!window||!started||state.localDate!==engagementCycleDate(policy,at)||state.completed.includes(channelId))return null;
  if(validTime(at)<validTime(started))throw Error('Engagement clock moved backwards');
  return (policy.channelLimitMode??'minutes')==='minutes'?Math.min(window.end,validTime(started)+policy.channelMinutes*60000):window.end;
 }

 channelClipLimit(policy:EngagementPolicy,accountId:string,at:string):number|null {
  const mode=policy.channelLimitMode??'minutes';
  if(mode==='minutes')return null;
  if(mode==='customClips')return policy.channelMaxClips??10;
  const day=engagementCycleDate(policy,at);
  const cycleAt=day===bangkokDate(at)?at:new Date(Date.parse(`${day}T23:59:59.999+07:00`)).toISOString();
  return this.queue.dailyUsageByAccount(cycleAt,accountId).get(accountId)??0;
 }
}
