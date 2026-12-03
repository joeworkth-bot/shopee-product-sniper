import {isPermanentlyFailed,isUnknownProviderFailure,clearPermanentFailure,permanentFailureMessage} from '../content/permanent-failure.js';
import {isProductRetired} from '../content/product-retirement.js';
import {beginUploadCycle} from '../analytics/events.js';
import {z} from 'zod';
import type {ContentStore} from '../content/database.js';
import type {QueueItem} from './contracts.js';
import {AppiumTransportError} from './appium.js';
import type {AndroidQueue} from './queue.js';
const message=(error:unknown)=>error instanceof Error?error.message:String(error);
// Exact failures that occur before the account menu/Post boundary and are safe to
// restart only while the durable queue still proves the package is known-unsent.
const interruptedBeforePost=new Set(['Phone operation stopped or expired','Interrupted before publish; requeue when the device is idle','Native navigation transition incomplete']);
export const isInterruptedBeforePost=(error:unknown)=>interruptedBeforePost.has(message(error));
export type UploadRecoveryStage='account-entry'|'media-transfer'|'compose'|'product-attachment'|'pre-post'|'screen-recovery';

/** A failure raised by a known pre-Post stage while the queue still proves no submission began. */
export class PrePostUploadFailure extends Error {
 constructor(readonly packageId:string,readonly serial:string,readonly stage:UploadRecoveryStage,cause:unknown){super(message(cause),{cause});this.name='PrePostUploadFailure';}
}

/** Raised only by the mapped import stage, never by a generic screen timeout. */
export class ProductImportFailure extends Error {
 constructor(readonly packageId:string,readonly serial:string,readonly kind:'empty'|'pending',cause:unknown){super((kind==='empty'?'นำเข้าสินค้าแล้วไม่พบรายการ':'นำเข้าสินค้ายังไม่เสร็จ')+' · '+message(cause),{cause});this.name='ProductImportFailure';}
}

export const recoveryPolicySchema=z.object({enabled:z.boolean(),maxRetries:z.number().int().min(1).max(5),consecutiveProductFailureLimit:z.number().int().min(1).max(20)}).strict();
export type RecoveryPolicy=z.infer<typeof recoveryPolicySchema>;
export interface RecoveryPhone {schemaVersion:1;serial:string;revision:number;failedProducts:string[];failedJobs:string[];held:boolean;reason:string|null;pauseRevision:number|null;updatedAt:string|null;lastPackageId?:string}
export interface RecoveryAttempt {schemaVersion:1;packageId:string;serial:string;policyRevision:number;retries:number;maxRetries:number;disposition:'retrying'|'skipped'|'complete'|'manual';error:string|null;updatedAt:string;stage?:UploadRecoveryStage;causeCode?:string;recoveryError?:string|null;resumePending?:boolean}
/** Typed category at the failure boundary; never derive Analytics causes from private error text. */
function causeCode(raw:unknown):string {
 if(raw instanceof ProductImportFailure)return 'upload-import-'+raw.kind;
 if(raw instanceof AppiumTransportError)return 'upload-session-transport';
 if(raw instanceof PrePostUploadFailure)return 'upload-'+raw.stage;
 return 'unknown';
}
const defaults:RecoveryPolicy={enabled:false,maxRetries:1,consecutiveProductFailureLimit:3};
const phoneKey=(serial:string)=>'android-recovery:phone:'+serial,attemptKey=(id:string)=>'android-recovery:attempt:'+id;
/** Additive durable namespace in the existing Content cache. No job or receipt snapshot is rewritten. */
export class UploadRecovery {
 constructor(readonly store:ContentStore){}
 policy():{revision:number;value:RecoveryPolicy}{return this.store.cached('android-recovery:policy')??{revision:1,value:{...defaults}};}
 setPolicy(revision:number,raw:unknown){const value=recoveryPolicySchema.parse(raw);return this.store.db.transaction(()=>{const current=this.policy();if(current.revision!==revision)throw Error('นโยบายเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');const next={revision:revision+1,value};this.store.cache('android-recovery:policy',next);return next;}).immediate();}
 phone(serial:string):RecoveryPhone{return this.store.cached(phoneKey(serial))??{schemaVersion:1,serial,revision:1,failedProducts:[],failedJobs:[],held:false,reason:null,pauseRevision:null,updatedAt:null};}
 phones():RecoveryPhone[]{return (this.store.db.prepare("SELECT json FROM meta_cache WHERE key>='android-recovery:phone:' AND key<'android-recovery:phone;'").all() as {json:string}[]).map(r=>JSON.parse(r.json) as RecoveryPhone);}
 /** Upload recovery is isolated per phone and must never stop Content production. */
 productionHeld():boolean{return false;}
 attempt(id:string):RecoveryAttempt|null{return this.store.cached<RecoveryAttempt>(attemptKey(id))??null;}
 knownUnsent(item:QueueItem):boolean{return item.state==='IN_PROGRESS'&&item.attemptId===null&&!this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published','uncertain','post-intent')").get(item.packageId);}
 requeueEligibility(item:QueueItem|null):{allowed:boolean;reason:string|null}{
  if(!item)return {allowed:false,reason:'ไม่พบงานในคิว'};
  const productId=item.shopId+':'+item.itemId;if(isUnknownProviderFailure(this.store,item.channelId,productId))return {allowed:false,reason:'งานมีหลักฐานการส่งหรือผลยังไม่แน่ชัด'};if(isProductRetired(this.store,productId))return {allowed:false,reason:'สินค้านี้พักใช้ทุกช่องอยู่'};
  if(!['READY','BLOCKED','FAILED'].includes(item.state))return {allowed:false,reason:['IN_PROGRESS'].includes(item.state)?'โทรศัพท์กำลังทำงาน':'งานไม่อยู่ในสถานะที่นำกลับคิวได้'};
  if(item.attemptId)return {allowed:false,reason:'งานเริ่มส่งแล้ว · ตรวจผลเดิมก่อน'};
  if(this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published','uncertain','post-intent')").get(item.packageId)||this.store.db.prepare("SELECT 1 FROM publication_receipts r JOIN packages pkg ON pkg.id=json_extract(r.json,'$.packageId') WHERE r.kind IN ('published','submitted') AND json_extract(r.json,'$.accountId')=? AND json_extract(r.json,'$.shopId')=? AND json_extract(r.json,'$.itemId')=? AND json_extract(pkg.json,'$.lineage.dailySetId')=? LIMIT 1").get(item.accountId,item.shopId,item.itemId,item.dailySetId))return {allowed:false,reason:'งานมีหลักฐานการส่งหรือผลยังไม่แน่ชัด'};
  return {allowed:true,reason:null};
 }
 /** Every started logical upload without a committed success receipt follows
  * the same configured retry/final-failure flow. */
 recoverable(item:QueueItem,raw:unknown):boolean{
  if(raw instanceof ProductImportFailure)return this.knownUnsent(item)&&raw.packageId===item.packageId&&raw.serial===item.serial;
  if(raw instanceof PrePostUploadFailure)return this.knownUnsent(item)&&raw.packageId===item.packageId&&raw.serial===item.serial;
  return this.knownUnsent(item);
 }
 /** Only a proved runtime stop/crash calls this; an error message alone cannot replenish a retry. */
 interrupted(item:QueueItem,at=new Date().toISOString()):boolean{return this.store.db.transaction(()=>{
  const policy=this.policy(),old=this.attempt(item.packageId);if(!policy.value.enabled||!this.knownUnsent(item)||old&&old.disposition!=='retrying')return false;
  this.store.cache(attemptKey(item.packageId),{...(old??{schemaVersion:1,packageId:item.packageId,serial:item.serial,policyRevision:policy.revision,retries:0,maxRetries:policy.value.maxRetries,disposition:'retrying',error:null}),resumePending:true,updatedAt:at});return true;
 }).immediate();}
 resumed(item:QueueItem):void{const old=this.attempt(item.packageId);if(old?.resumePending&&this.knownUnsent(item))this.store.cache(attemptKey(item.packageId),{...old,resumePending:false,updatedAt:new Date().toISOString()});}
 reserveRetry(item:QueueItem,raw:unknown,at=new Date().toISOString()):RecoveryAttempt|null{const error=message(raw);
  return this.store.db.transaction(()=>{const policy=this.policy(),old=this.attempt(item.packageId);if(!policy.value.enabled||this.phone(item.serial).held||!this.recoverable(item,raw)||old&&old.disposition!=='retrying')return null;
   const maxRetries=old?.maxRetries??policy.value.maxRetries,retries=old?.retries??0;if(retries>=maxRetries)return null;
   const next:RecoveryAttempt={schemaVersion:1,packageId:item.packageId,serial:item.serial,policyRevision:old?.policyRevision??policy.revision,retries:retries+1,maxRetries,disposition:'retrying',causeCode:causeCode(raw),error,updatedAt:at,...(raw instanceof PrePostUploadFailure?{stage:raw.stage}:{}),recoveryError:null};this.store.cache(attemptKey(item.packageId),next);const phone=this.phone(item.serial);this.store.cache(phoneKey(item.serial),{...phone,revision:phone.revision+1,lastPackageId:item.packageId,updatedAt:at});return next;
  }).immediate();
 }
 canSkip(item:QueueItem,raw:unknown):boolean{const old=this.attempt(item.packageId);return this.policy().value.enabled&&this.recoverable(item,raw)&&!!old&&old.retries>=old.maxRetries&&['retrying','skipped'].includes(old.disposition);}
 canSuppressUnavailable(item:QueueItem,raw:unknown):raw is ProductImportFailure{return raw instanceof ProductImportFailure&&raw.kind==='empty'&&raw.packageId===item.packageId&&raw.serial===item.serial&&this.knownUnsent(item);}
 unavailable(item:QueueItem,raw:unknown,at=new Date().toISOString()):{attempt:RecoveryAttempt;phone:RecoveryPhone;newHold:boolean} {
  return this.store.db.transaction(()=>{if(!this.canSuppressUnavailable(item,raw))throw Error('Exact known-unsent empty import required');const policy=this.policy(),old=this.attempt(item.packageId);if(old&&old.disposition!=='retrying')throw Error('Recovery outcome is already final');
   const next:RecoveryAttempt={schemaVersion:1,packageId:item.packageId,serial:item.serial,policyRevision:old?.policyRevision??policy.revision,retries:old?.retries??0,maxRetries:old?.maxRetries??policy.value.maxRetries,disposition:'skipped',causeCode:'upload-import-empty',error:message(raw),updatedAt:at,stage:'product-attachment',recoveryError:null};this.store.cache(attemptKey(item.packageId),next);
   let phone=this.phone(item.serial);const product=item.shopId+':'+item.itemId,newProduct=!phone.failedProducts.includes(product),newHold=!phone.held&&newProduct&&phone.failedProducts.length+1>=policy.value.consecutiveProductFailureLimit;
   phone={...phone,revision:phone.revision+1,lastPackageId:item.packageId,failedProducts:newProduct?[...phone.failedProducts,product]:phone.failedProducts,failedJobs:[...new Set([...phone.failedJobs,item.packageId])],held:phone.held||newHold,reason:newHold?'สินค้าผิดพลาดติดต่อกัน '+policy.value.consecutiveProductFailureLimit+' ชิ้น · พักเฉพาะโทรศัพท์เครื่องนี้':phone.reason,updatedAt:at};this.store.cache(phoneKey(item.serial),phone);return {attempt:next,phone,newHold};
  }).immediate();
 }
 exhausted(item:QueueItem,raw:unknown,at=new Date().toISOString()):{skip:boolean;phone:RecoveryPhone;newHold:boolean}{const error=message(raw);
  return this.store.db.transaction(()=>{const policy=this.policy(),old=this.attempt(item.packageId);let phone=this.phone(item.serial);
   if(!policy.value.enabled||!this.recoverable(item,raw))return {skip:false,phone,newHold:false};
   // Reservation is durable BEFORE restart. A crash/duplicate worker cannot replenish this budget.
   if(!old||old.retries<old.maxRetries||!['retrying','skipped'].includes(old.disposition))return {skip:false,phone,newHold:false};
   if(old.disposition==='skipped')return {skip:true,phone,newHold:false};
   this.store.cache(attemptKey(item.packageId),{...old,disposition:'skipped',error,updatedAt:at});
   const product=item.shopId+':'+item.itemId,newProduct=!phone.failedProducts.includes(product),newHold=!phone.held&&newProduct&&phone.failedProducts.length+1>=policy.value.consecutiveProductFailureLimit;
   phone={...phone,revision:phone.revision+1,lastPackageId:item.packageId,failedProducts:newProduct?[...phone.failedProducts,product]:phone.failedProducts,failedJobs:[...new Set([...phone.failedJobs,item.packageId])],held:phone.held||newHold,reason:newHold?'สินค้าผิดพลาดติดต่อกัน '+policy.value.consecutiveProductFailureLimit+' ชิ้น · พักเฉพาะโทรศัพท์เครื่องนี้':phone.reason,updatedAt:at};this.store.cache(phoneKey(item.serial),phone);return {skip:true,phone,newHold};
  }).immediate();
 }
 /** Finalize an exhausted legacy row that the former generic safety catch
  * stranded as manual. Receipt evidence, not the error wording, is the fence. */
 finalizeBlockedExhausted(item:QueueItem,at=new Date().toISOString()):{phone:RecoveryPhone;newHold:boolean}{
  return this.store.db.transaction(()=>{const policy=this.policy(),old=this.attempt(item.packageId),hasIntent=this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','post-intent','submitted','published')").get(item.packageId);
   if(!policy.value.enabled||item.state!=='BLOCKED'||item.attemptId||hasIntent||!old||old.serial!==item.serial||old.retries<old.maxRetries||old.disposition!=='manual')throw Error('Exact exhausted known-unsent blocked item required');
   this.store.cache(attemptKey(item.packageId),{...old,disposition:'skipped',error:item.error??old.error,updatedAt:at});
   let phone=this.phone(item.serial);const product=item.shopId+':'+item.itemId,newProduct=!phone.failedProducts.includes(product),newHold=!phone.held&&newProduct&&phone.failedProducts.length+1>=policy.value.consecutiveProductFailureLimit;
   phone={...phone,revision:phone.revision+1,lastPackageId:item.packageId,failedProducts:newProduct?[...phone.failedProducts,product]:phone.failedProducts,failedJobs:[...new Set([...phone.failedJobs,item.packageId])],held:phone.held||newHold,reason:newHold?'สินค้าผิดพลาดติดต่อกัน '+policy.value.consecutiveProductFailureLimit+' ชิ้น · พักเฉพาะโทรศัพท์เครื่องนี้':phone.reason,updatedAt:at};this.store.cache(phoneKey(item.serial),phone);return {phone,newHold};
  }).immediate();
 }
 manual(item:QueueItem,raw:unknown,at=new Date().toISOString()){const old=this.attempt(item.packageId);if(!old||old.disposition!=='retrying'||!this.knownUnsent(item))return;this.store.cache(attemptKey(item.packageId),{...old,disposition:'manual',error:old.recoveryError?old.error:message(raw),updatedAt:at});}
 noteRecoveryFailure(item:QueueItem,raw:unknown,at=new Date().toISOString()){const old=this.attempt(item.packageId);if(old?.disposition==='retrying')this.store.cache(attemptKey(item.packageId),{...old,recoveryError:message(raw),updatedAt:at});}
 /** Explicit operator requeue starts a fresh budget while retaining the immutable previous attempt. */
 resetForManualRequeue(item:QueueItem,at=new Date().toISOString()){
  const eligibility=this.requeueEligibility(item);if(!eligibility.allowed)throw Error(eligibility.reason!);const productId=item.shopId+':'+item.itemId;clearPermanentFailure(this.store,item.channelId,productId,at);if(!isProductRetired(this.store,productId)&&this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_suppressions'").get())this.store.db.prepare('DELETE FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').run(item.dailySetId,productId,item.channelId);
  beginUploadCycle(this.store.db,item,true,at);
  const old=this.attempt(item.packageId);if(old)this.store.cache('android-recovery:history:'+item.packageId+':'+old.updatedAt,{...old,archivedAt:at});
  this.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(attemptKey(item.packageId));
  const phone=this.phone(item.serial);if(phone.failedProducts.length||phone.failedJobs.length||phone.held)this.store.cache(phoneKey(item.serial),{...phone,revision:phone.revision+1,failedProducts:[],failedJobs:[],held:false,reason:null,pauseRevision:null,lastPackageId:item.packageId,updatedAt:at});
 }
 /** Unknown provider results are terminal locally, never a fresh retry. */
 abandoned(item:QueueItem,at=new Date().toISOString()):void {
  const phone=this.phone(item.serial);if(phone.failedJobs.includes(item.packageId))return;
  const old=this.attempt(item.packageId),policy=this.policy();this.store.cache(attemptKey(item.packageId),{...(old??{schemaVersion:1,packageId:item.packageId,serial:item.serial,policyRevision:policy.revision,retries:0,maxRetries:policy.value.maxRetries}),disposition:'skipped',error:item.error,causeCode:'unknown',updatedAt:at});
  const product=item.shopId+':'+item.itemId,products=[...new Set([...phone.failedProducts,product])],held=phone.held||products.length>=this.policy().value.consecutiveProductFailureLimit;
  this.store.cache(phoneKey(item.serial),{...phone,revision:phone.revision+1,failedProducts:products,failedJobs:[...phone.failedJobs,item.packageId],held,reason:held?'สินค้าผิดพลาดติดต่อกัน '+this.policy().value.consecutiveProductFailureLimit+' ชิ้น · พักเฉพาะโทรศัพท์เครื่องนี้':phone.reason,lastPackageId:item.packageId,updatedAt:at});
 }
 markPause(serial:string,revision:number){const p=this.phone(serial);if(!p.held)return;this.store.cache(phoneKey(serial),{...p,pauseRevision:revision});}
 succeeded(item:QueueItem,at=new Date().toISOString()){
  // Success means a durable, matching submission receipt, never a UI tap or a delivery receipt.
  if(item.state!=='SENT'||!item.attemptId||!this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='submitted' AND json_extract(json,'$.attemptId')=? AND json_extract(json,'$.serial')=? AND json_extract(json,'$.channelId')=? AND json_extract(json,'$.accountId')=? AND json_extract(json,'$.shopId')=? AND json_extract(json,'$.itemId')=?").get(item.packageId,item.attemptId,item.serial,item.channelId,item.accountId,item.shopId,item.itemId))return;
  const p=this.phone(item.serial),a=this.attempt(item.packageId);if(!a&&!p.failedProducts.length)return;
  this.store.db.transaction(()=>{if(a)this.store.cache(attemptKey(item.packageId),{...a,disposition:'complete',error:null,updatedAt:at});this.store.cache(phoneKey(item.serial),{...p,revision:p.revision+1,lastPackageId:item.packageId,failedProducts:[],failedJobs:[],held:false,reason:null,pauseRevision:null,updatedAt:at});}).immediate();
 }
 clearHold(serial:string,revision:number,at=new Date().toISOString()){return this.store.db.transaction(()=>{const current=this.phone(serial);if(!current.held||current.revision!==revision)throw Error('สถานะพักเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');const next={...current,revision:current.revision+1,held:false,reason:null,pauseRevision:null,failedProducts:[],failedJobs:[],updatedAt:at};this.store.cache(phoneKey(serial),next);return next;}).immediate();}
 resume(queue:AndroidQueue,serial:string,revision:number,deviceRevision:number){return this.store.db.transaction(()=>{const current=this.phone(serial),device=queue.devices().find(d=>d.value.serial===serial);if(!device||device.revision!==deviceRevision)throw Error('สถานะเครื่องเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');const ownedPause=device.value.paused&&current.pauseRevision===device.revision,next=this.clearHold(serial,revision);if(ownedPause)queue.putDevice(device.revision,{...device.value,paused:false});return {...next,deviceResumed:ownedPause};}).immediate();}
 status(serials:string[]=[]){const saved=new Map(this.phones().map(p=>[p.serial,p]));for(const serial of serials)if(!saved.has(serial))saved.set(serial,this.phone(serial));const phones:(RecoveryPhone&{attempt?:RecoveryAttempt|null})[]=[...saved.values()].map(p=>({...p,attempt:p.lastPackageId?this.attempt(p.lastPackageId):null}));return {policy:this.policy(),phones,productionHeld:false};}
}
