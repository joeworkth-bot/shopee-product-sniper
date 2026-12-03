import {z} from 'zod';
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import type {ContentService} from '../content/service.js';
import type {ContentPackage} from '../content/contracts.js';
import {bangkokDate} from '../core/use-events.js';
import {isWorkspaceHidden,visibleContentJobSql} from '../content/workspace-reset.js';
import {productDataReader} from '../content/product-data.js';
import {channelControl,libraryCleared} from '../content/lifecycle.js';
import {contained} from '../content/media.js';
import type {AndroidQueue} from './queue.js';
import {AutomaticAdmissionDeferred,type AndroidPublishingRuntime} from './publisher.js';

export const inventoryPolicySchema=z.object({carryover:z.enum(['automatic','manual'])}).strict();
export type InventoryPolicy=z.infer<typeof inventoryPolicySchema>;
export const DEFAULT_INVENTORY_POLICY:InventoryPolicy={carryover:'automatic'};
export interface InventoryAccount {channelId:string;name:string;accountId:string;active:boolean;dailyLimit:number;used:number;remaining:number;ready:number;today:number;inFlight:number;needToday:number;needProduction:number;waiting:number;attention:number}
export interface InventoryResponse {updatedAt:string;localDate:string;policy:{revision:number;value:InventoryPolicy};source:{roundId:string|null;ready:boolean};accounts:InventoryAccount[];summary:{sentToday:number;today:number;waiting:number;attention:number};productionEnabled:boolean;uploadEnabled:boolean}
type Candidate={package:ContentPackage;reason:string|null;pristine:boolean;admitted:boolean;suppressed?:boolean;inProgress?:boolean};
export type InventoryBucket='today'|'waiting'|'attention'|'history';
export interface AdmissionRetry {schemaVersion:1;code:'DEVICE_BUSY';message:string;serial:string;firstAt:string;lastAttemptAt:string;nextRetryAt:string;attempts:number}
export interface InventoryClip {bucket:InventoryBucket;reason:string|null;originalDate:string;admissionRetry?:AdmissionRetry}
const LEGACY_BUSY_MESSAGE='รอให้งานปัจจุบันบนเครื่องเสร็จก่อนนำกลับเข้าคิว';
const retryKey=(id:string)=>'inventory-admission-retry:'+id,errorKey=(id:string)=>'inventory-admission-error:'+id;
/** One shared inventory calculation. Reads never admit work, start a phone, or change a provider request. */
export class ContentInventory {
 constructor(readonly service:ContentService,readonly queue:AndroidQueue,readonly publisher?:AndroidPublishingRuntime,readonly notify?:(key:string,message:string)=>void){}
 policy(){const value=this.service.store.cached<{revision:number;value:{carryover?:unknown}}>('inventory-policy');return value?{revision:value.revision,value:inventoryPolicySchema.parse({carryover:value.value?.carryover==='manual'?'manual':'automatic'})}:{revision:1,value:{...DEFAULT_INVENTORY_POLICY}};}
 setPolicy(expected:number,raw:unknown){const value=inventoryPolicySchema.parse(raw);return this.service.store.db.transaction(()=>{if(this.policy().revision!==expected)throw Error('นโยบายสต็อกเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');const next={revision:expected+1,value};this.service.store.cache('inventory-policy',next);return next;}).immediate();}
 pristine(id:string):boolean {
  const s=this.service.store,q=this.queue.item(id);
  if(q&&(q.state!=='READY'||q.attemptId))return false;
  if(s.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=?").get(id))return false;
  if(s.db.prepare("SELECT 1 FROM android_events WHERE json_extract(json,'$.packageId')=? AND COALESCE(json_extract(json,'$.kind'),'')<>'revalidated'").get(id))return false;
  const packageRow=s.db.prepare('SELECT json FROM packages WHERE id=?').get(id) as {json:string}|undefined,pkg=packageRow?JSON.parse(packageRow.json) as ContentPackage:null,binding=pkg?this.queue.bindings().find(b=>b.value.channelId===pkg.channelId)?.value:null;
  if(binding){const key=createHash('sha256').update(JSON.stringify([id,binding.channelId,binding.serial,binding.accountId])).digest('hex');if(existsSync(join(this.service.root,'state','android','transfers',key+'.json')))return false;}
  if(s.cached('android-recovery:attempt:'+id))return false;
  if(existsSync(join(this.service.root,'state','android','evidence',id)))return false;
  // The ledger is authoritative for committed delivery; any active lease stops admission later.
  return true;
 }
 candidates(at=new Date().toISOString()):Candidate[]{
  const s=this.service,store=s.store,date=bangkokDate(at),round=s.repos.rounds.latestNormal();
  const current=round&&round.purpose==='normal'&&(/^\d{4}-\d{2}-\d{2}/.exec(round.slot??'')?.[0]??(round.startedAt?bangkokDate(round.startedAt):null))===date;
  const readProduct=productDataReader(s.repos,at,{allowCoverSwap:true}),carryoverAuto=this.policy().value.carryover==='automatic';
  const bindings=new Map(this.queue.bindings().map(b=>[b.value.channelId,b.value]));
  const channels=new Map(store.channels().map(c=>[c.id,c])),controls=new Map([...channels.keys()].map(id=>[id,channelControl(store,id).state]));
  const eventPackageIds=new Set((store.db.prepare("SELECT DISTINCT json_extract(json,'$.packageId') id FROM android_events WHERE COALESCE(json_extract(json,'$.kind'),'')<>'revalidated'").all() as {id:string|null}[]).flatMap(r=>r.id?[r.id]:[]));
  const transferFiles=new Set<string>(),evidenceDirs=new Set<string>();
  try{for(const name of readdirSync(join(s.root,'state','android','transfers')))transferFiles.add(name);}catch{/* no transfers dir */}
  try{for(const name of readdirSync(join(s.root,'state','android','evidence')))evidenceDirs.add(name);}catch{/* no evidence dir */}
  const recoveryAttempts=new Set((store.db.prepare("SELECT key FROM meta_cache WHERE key>='android-recovery:attempt:' AND key<'android-recovery:attempt;'").all() as {key:string}[]).map(r=>r.key.slice('android-recovery:attempt:'.length)));
  const admErrors=new Map<string,{at:string;message?:string}>((store.db.prepare("SELECT key,json FROM meta_cache WHERE key>='inventory-admission-error:' AND key<'inventory-admission-error;'").all() as {key:string;json:string}[]).map(r=>[r.key.slice('inventory-admission-error:'.length),JSON.parse(r.json) as {at:string;message?:string}]));
  const hasSuppressions=!!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='android_suppressions'").get();
  const suppressions=new Set<string>(hasSuppressions?(store.db.prepare('SELECT daily_set_id,product_id,channel_id FROM android_suppressions').all() as {daily_set_id:string;product_id:string;channel_id:string}[]).map(r=>`${r.daily_set_id}\0${r.product_id}\0${r.channel_id}`):[]);
  const exists=(name:string)=>!!store.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
  const jobIndex=exists('content_job_library_projection')?'INDEXED BY content_job_library_projection':'',assetIndex=exists('content_asset_projection')?'INDEXED BY content_asset_projection':'',pkgIndex=exists('content_package_projection')?'INDEXED BY content_package_projection':'';
  const raw=store.db.prepare(`SELECT p.json package_json,q.json queue_json,EXISTS(SELECT 1 FROM publication_receipts r2 WHERE r2.package_id=p.id) has_receipt,
   EXISTS(SELECT 1 FROM publication_receipts r3 WHERE r3.package_id=p.id AND r3.kind IN ('uncertain','post-intent','submitted','published')) has_intent_receipt,
   json_extract(j.json,'$.product.imageUrl') image_url,json_extract(j.json,'$.product.claims') claims,
   j.state job_state,json_extract(j.json,'$.videoAssetId') video_id,json_extract(j.json,'$.technical.technicalPass') technical_pass,
   json_extract(j.json,'$.technical.sha256') technical_sha,json_extract(j.json,'$.plan.caption') caption,
   json_extract(a.json,'$.path') video_path,json_extract(a.json,'$.sha256') asset_sha
   FROM packages p ${pkgIndex} JOIN jobs j ${jobIndex} ON j.id=p.job_id LEFT JOIN assets a ${assetIndex} ON a.id=json_extract(j.json,'$.videoAssetId') LEFT JOIN android_queue q ON q.package_id=p.id
   WHERE json_extract(p.json,'$.status')='READY' AND NOT EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=p.id AND r.kind IN ('uncertain','submitted','published'))
   AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=j.id) AND ${visibleContentJobSql()}`).all() as Array<{package_json:string;queue_json:string|null;has_receipt:number;has_intent_receipt:number;image_url:string|null;claims:string|null;job_state:string;video_id:string|null;technical_pass:number|null;technical_sha:string|null;caption:string|null;video_path:string|null;asset_sha:string|null}>;
  return raw.map(row=>{
   const pkg=JSON.parse(row.package_json) as ContentPackage,q=row.queue_json?JSON.parse(row.queue_json) as ReturnType<AndroidQueue['item']>:undefined,binding=bindings.get(pkg.channelId),channel=channels.get(pkg.channelId)??store.channel(pkg.channelId),controlState=controls.get(pkg.channelId)??channelControl(store,pkg.channelId).state,admitted=!!q&&(q.admission?.localDate??q.localDate)===date;
   const hasRecoveryAttempt=recoveryAttempts.has(pkg.id);
   const transferKey=binding?createHash('sha256').update(JSON.stringify([pkg.id,binding.channelId,binding.serial,binding.accountId])).digest('hex')+'.json':'';
   const pristine=(!q||(q.state==='READY'&&!q.attemptId))&&!row.has_receipt&&!eventPackageIds.has(pkg.id)&&(!binding||!transferFiles.has(transferKey))&&!hasRecoveryAttempt&&!evidenceDirs.has(pkg.id);
   const staleReadyRollover=carryoverAuto&&q?.state==='READY'&&!q.attemptId&&(q.admission?.localDate??q.localDate)<date&&!row.has_intent_receipt&&!hasRecoveryAttempt;
   const suppressed=suppressions.has(`${pkg.lineage?.dailySetId??''}\0${pkg.product.shopId}:${pkg.product.itemId}\0${pkg.channelId}`);
   const checked=readProduct({shopId:pkg.product.shopId,itemId:pkg.product.itemId,title:pkg.product.title,imageUrl:row.image_url,productUrl:pkg.product.url,claims:row.claims?JSON.parse(row.claims):[]}),o=checked.observation;
   const admErr=admErrors.get(pkg.id);
   let reason:string|null=null;
   if(!current&&!admitted)reason='รอข้อมูลสินค้าจากรอบสแกนปกติของวันนี้';
   else if(!o)reason=checked.check.reason;
   else if(!binding||controlState!=='ACTIVE'||binding.accountId!==channel?.publishingAccountId||binding.serial!==channel?.deviceId||(pkg.target.accountId!==null&&pkg.target.accountId!==binding.accountId)||(pkg.target.deviceId!==null&&pkg.target.deviceId!==binding.serial))reason='รอตรวจบัญชีหรือช่องปลายทาง';
   else if(q&&['BLOCKED','UNCERTAIN'].includes(q.state)||!admitted&&!pristine&&!staleReadyRollover)reason='ต้องตรวจผลหรืองานเดิมก่อน';
   else if(admErr?.message!=='ข้อมูลสินค้าเปลี่ยน: ภาพอ้างอิงเป็นคนละไฟล์ ต้องตรวจคลิป'&&(admErr?.at??'')>=(o?.observedAt??''))reason='ตรวจข้อมูลหรือไฟล์ไม่ผ่าน ต้องจัดการ';
   else if(row.job_state!=='APPROVED'||!row.video_id||row.technical_pass!==1||row.technical_sha!==pkg.video.sha256||row.asset_sha!==pkg.video.sha256||row.caption!==pkg.caption)reason='ไฟล์หรือข้อมูลคลิปยังไม่ผ่าน';
   else if(suppressed)reason='นำออกจากคิวแล้ว';
   else{try{const file=row.video_path?contained(s.root,row.video_path):null;if(!file||!existsSync(file)||!lstatSync(file).isFile())reason='ไม่มีไฟล์คลิปต้นทาง';}catch{reason='ตรวจไฟล์คลิปไม่ได้';}}
   return {package:pkg,reason,pristine,admitted,suppressed,inProgress:q?.state==='IN_PROGRESS'};
  }).sort((a,b)=>a.package.localDate.localeCompare(b.package.localDate)||a.package.release.at.localeCompare(b.package.release.at)||a.package.id.localeCompare(b.package.id));
 }
 read(at=new Date().toISOString()):InventoryResponse {
  return this.readCandidates(this.candidates(at),at);
 }
 // The caller shares these candidates only inside one synchronous read. Admission
 // and its asynchronous file checks always calculate/revalidate current state.
 private readCandidates(items:Candidate[],at:string):InventoryResponse {
  const s=this.service,localDate=bangkokDate(at),policy=this.policy(),posting=this.queue.policy().value,usage=this.queue.dailyUsageByAccount(at);
  const uncertainCount=(s.store.db.prepare("SELECT count(*) n FROM android_queue WHERE state='UNCERTAIN'").get() as {n:number}).n;
  const channels=new Map(s.store.channels().map(c=>[c.id,c]));
  const jobIndex=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
  const inFlight=s.store.db.prepare(`SELECT channel_id,count(*) n FROM jobs j ${jobIndex} WHERE state IN ('PREPARING','READY','QUEUED','SUBMITTING','SUBMITTED','WAITING','DEFERRED','DOWNLOADED','NEEDS_REVIEW')
   AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=j.id)
   AND NOT EXISTS(SELECT 1 FROM meta_cache retired WHERE retired.key='product-retirement:'||j.product_id)
   AND NOT EXISTS(SELECT 1 FROM meta_cache restored WHERE restored.key='product-restored-job:'||j.id)
   AND NOT EXISTS(SELECT 1 FROM jobs newer WHERE newer.batch_id=j.batch_id AND newer.channel_id=j.channel_id AND newer.product_id=j.product_id AND newer.revision>j.revision)
   AND NOT EXISTS(SELECT 1 FROM channel_controls control WHERE control.channel_id=j.channel_id AND json_extract(control.json,'$.state')='ARCHIVED')
   AND ${visibleContentJobSql()} GROUP BY channel_id`).all() as {channel_id:string;n:number}[];
  const accounts=this.queue.bindings().map(b=>{const v=b.value,c=channels.get(v.channelId)??s.store.channel(v.channelId),active=!!c&&channelControl(s.store,v.channelId).state==='ACTIVE'&&v.enabled&&!v.paused;
   const own=items.filter(i=>i.package.channelId===v.channelId&&!(i.suppressed??this.queue.suppressed(i.package.lineage?.dailySetId??'',i.package.product.shopId+':'+i.package.product.itemId,i.package.channelId))),ready=own.filter(i=>!i.reason&&!(i.inProgress??(this.queue.item(i.package.id)?.state==='IN_PROGRESS'))).length,used=usage.get(v.accountId)??0,remaining=Math.max(0,posting.dailyLimit-used),today=Math.min(remaining,ready),pending=inFlight.find(i=>i.channel_id===v.channelId)?.n??0;
   return {channelId:v.channelId,name:c?.name??v.channelId,accountId:v.accountId,active,dailyLimit:posting.dailyLimit,used,remaining,ready,today,inFlight:pending,needToday:Math.max(0,remaining-ready-pending),needProduction:active?Math.max(0,remaining-ready-pending):0,waiting:own.filter(i=>i.reason?.startsWith('รอข้อมูล')).length,attention:own.filter(i=>!!i.reason&&!i.reason.startsWith('รอข้อมูล')).length};
  });
  const active=accounts.filter(a=>a.active),sum=(key:'today'|'waiting'|'attention')=>active.reduce((n,a)=>n+a[key],0);
  const dayStartMs=Date.parse(localDate+'T00:00:00.000Z'),lo=new Date(dayStartMs-48*3600000).toISOString(),hi=new Date(dayStartMs+72*3600000).toISOString();
  const hasSentIdx=!!s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='publication_receipt_sent_day'").get(),sentIdx=hasSentIdx?'INDEXED BY publication_receipt_sent_day':'';
  const receipts=s.store.db.prepare(`SELECT json_extract(CASE WHEN json_valid(json) THEN json END,'$.packageId') packageId,json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt') sentAt FROM publication_receipts ${sentIdx} WHERE kind='submitted' AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt')>=? AND json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt')<?`).all(lo,hi) as {packageId:string;sentAt:string}[],sentToday=new Set(receipts.filter(r=>r.sentAt&&bangkokDate(r.sentAt)===localDate).map(r=>r.packageId)).size;
  const round=s.repos.rounds.latestNormal();return {updatedAt:at,localDate,policy,source:{roundId:round?.roundId??null,ready:items.some(i=>!i.reason)||(!!round&&(/^\d{4}-\d{2}-\d{2}/.exec(round.slot??'')?.[0]??(round.startedAt?bangkokDate(round.startedAt):null))===localDate&&s.repos.observations.listForRound(round.roundId).some(o=>s.repos.observations.isQualified(o.observationId)))},accounts,summary:{sentToday,today:sum('today'),waiting:sum('waiting'),attention:sum('attention')+uncertainCount},productionEnabled:posting.enabled&&posting.productionEnabled,uploadEnabled:posting.enabled&&posting.publishingEnabled};
 }
 clips(at=new Date().toISOString()):Record<string,InventoryClip>{
  const items=this.candidates(at),result:Record<string,InventoryClip>={},limit=this.queue.policy().value.dailyLimit,usage=this.queue.dailyUsageByAccount(at),remaining=new Map(this.queue.bindings().map(b=>[b.value.channelId,Math.max(0,limit-(usage.get(b.value.accountId)??0))]));
  const admissionRetries=new Map<string,AdmissionRetry>((this.service.store.db.prepare("SELECT key,json FROM meta_cache WHERE key>='inventory-admission-retry:' AND key<'inventory-admission-retry;'").all() as {key:string;json:string}[]).map(r=>[r.key.slice('inventory-admission-retry:'.length),JSON.parse(r.json) as AdmissionRetry]));
  for(const c of items){const p=c.package,left=remaining.get(p.channelId)??0,active=c.inProgress??(this.queue.item(p.id)?.state==='IN_PROGRESS'),suppressed=c.suppressed??this.queue.suppressed(p.lineage?.dailySetId??'',p.product.shopId+':'+p.product.itemId,p.channelId);
   if(suppressed){result[p.id]={bucket:'history',reason:'นำออกจากคิวแล้ว',originalDate:p.localDate};continue;}
   const bucket:InventoryBucket=c.reason?(c.reason.startsWith('รอข้อมูล')?'waiting':'attention'):active||left>0?'today':'waiting';
   const admissionRetry=admissionRetries.get(p.id);
   if(!c.reason&&!active&&left>0)remaining.set(p.channelId,left-1);result[p.id]={bucket,reason:c.reason??(admissionRetry?.message??(bucket==='waiting'?'ครบโควตาส่งวันนี้ · รอส่งรอบวันถัดไป':!c.admitted?'ตรวจผ่าน · ระบบจะรับเข้าคิวอัตโนมัติ':null)),originalDate:p.localDate,...(admissionRetry?{admissionRetry}:{})};
  }
  for(const row of this.service.store.db.prepare("SELECT json FROM android_queue WHERE state IN ('UNCERTAIN','BLOCKED','SUPPRESSED','FAILED') ORDER BY rowid").all() as {json:string}[]){const item=JSON.parse(row.json);result[item.packageId]=['SUPPRESSED','FAILED'].includes(item.state)?{bucket:'history',reason:'นำออกจากคิวแล้ว',originalDate:item.localDate}:{bucket:item.state==='BLOCKED'&&item.error?.startsWith('รอข้อมูลสินค้า')?'waiting':'attention',reason:item.state==='UNCERTAIN'?'ไม่ทราบผล · ตรวจคำสั่งเดิม ห้ามส่งซ้ำ':item.error??'ต้องตรวจงานเดิม',originalDate:item.localDate};}
  return result;
 }
 /** Single-clip inventory classification for `/library-workspace/clip/:id` without computing the whole inventory. */
 clipInventory(id:string,at=new Date().toISOString()):Record<string,InventoryClip>{
  const s=this.service.store,qRow=s.db.prepare('SELECT json FROM android_queue WHERE package_id=?').get(id) as {json:string}|undefined;
  const q=qRow?JSON.parse(qRow.json) as NonNullable<ReturnType<AndroidQueue['item']>>:undefined;
  if(q&&['UNCERTAIN','BLOCKED','SUPPRESSED','FAILED'].includes(q.state)){
   return {[id]:['SUPPRESSED','FAILED'].includes(q.state)?{bucket:'history',reason:'นำออกจากคิวแล้ว',originalDate:q.localDate}:{bucket:q.state==='BLOCKED'&&q.error?.startsWith('รอข้อมูลสินค้า')?'waiting':'attention',reason:q.state==='UNCERTAIN'?'ไม่ทราบผล · ตรวจคำสั่งเดิม ห้ามส่งซ้ำ':q.error??'ต้องตรวจงานเดิม',originalDate:q.localDate}};
  }
  const pkgRow=s.db.prepare('SELECT json FROM packages WHERE id=? OR job_id=? LIMIT 1').get(id,id) as {json:string}|undefined;
  if(!pkgRow)return {};
  const pkg=JSON.parse(pkgRow.json) as ContentPackage,allClips=this.clips(at);
  return pkg.id in allClips?{[pkg.id]:allClips[pkg.id]!}:id in allClips?{[id]:allClips[id]!}:{};
 }
 private recoverLegacyBusyErrors(at:string):string[]{
  const s=this.service.store,rows=s.db.prepare("SELECT key,json FROM meta_cache WHERE key>='inventory-admission-error:' AND key<'inventory-admission-error;' AND json_extract(json,'$.message')=?").all(LEGACY_BUSY_MESSAGE) as {key:string;json:string}[],recovered:string[]=[];
  if(!rows.length)return recovered;
  const bindings=new Map(this.queue.bindings().map(b=>[b.value.channelId,b.value]));
  s.db.transaction(()=>{for(const row of rows){const id=row.key.slice('inventory-admission-error:'.length),pkgRow=s.db.prepare('SELECT json FROM packages WHERE id=?').get(id) as {json:string}|undefined,pkg=pkgRow?JSON.parse(pkgRow.json) as ContentPackage:undefined,binding=pkg?bindings.get(pkg.channelId):undefined,old=JSON.parse(row.json) as {at?:string};if(!pkg||pkg.status!=='READY'||this.queue.item(id)||!this.pristine(id)||!binding)continue;const firstAt=Number.isFinite(Date.parse(old.at??''))?old.at!:at,retry:AdmissionRetry={schemaVersion:1,code:'DEVICE_BUSY',message:'รอเข้าคิว · โทรศัพท์กำลังทำงาน ระบบจะลองใหม่อัตโนมัติ',serial:binding.serial,firstAt,lastAttemptAt:firstAt,nextRetryAt:at,attempts:0};s.db.prepare('DELETE FROM meta_cache WHERE key=?').run(row.key);s.cache(retryKey(id),retry);s.cache('inventory-admission-recovery-v1:'+id,{schemaVersion:1,from:'legacy-phone-busy-error',at,originalAt:firstAt});recovered.push(id);}})();return recovered;
 }
 private rememberRetry(id:string,error:AutomaticAdmissionDeferred,at:string):AdmissionRetry {
  const s=this.service.store,prior=s.cached<AdmissionRetry>(retryKey(id)),attempts=(prior?.code===error.code?prior.attempts:0)+1,delay=Math.min(60,5*2**Math.min(attempts-1,4)),retry:AdmissionRetry={schemaVersion:1,code:error.code,message:'รอเข้าคิว · '+error.message,serial:error.serial,firstAt:prior?.firstAt??at,lastAttemptAt:at,nextRetryAt:new Date(Date.parse(at)+delay*1000).toISOString(),attempts};s.cache(retryKey(id),retry);return retry;
 }
 private clearRetry(id:string):void {this.service.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(retryKey(id));}
 private detectStall(at:string,precomputedItems?:Candidate[],precomputedStatus?:InventoryResponse):void {
  if(!this.notify)return;const policy=this.queue.policy().value;if(!policy.enabled||!policy.publishingEnabled||this.service.store.db.prepare("SELECT 1 FROM android_queue WHERE state IN ('READY','IN_PROGRESS') LIMIT 1").get())return;
  const items=precomputedItems??this.candidates(at),status=precomputedStatus??this.readCandidates(items,at),remaining=new Map(status.accounts.filter(a=>a.active&&a.remaining>0).map(a=>[a.channelId,a.remaining])),stalled=items.filter(item=>!item.reason&&item.pristine&&!item.admitted&&(remaining.get(item.package.channelId)??0)>0&&Date.parse(at)-Date.parse(item.package.release.at)>=600000).filter(item=>{const binding=this.queue.bindings().find(b=>b.value.channelId===item.package.channelId)?.value,device=binding?this.queue.devices().find(d=>d.value.serial===binding.serial):undefined;return !!binding&&!!device&&!device.value.paused&&!this.publisher?.admissionDeviceBusy(binding.serial);});
  if(stalled.length)this.notify('inventory-admission-stalled:'+bangkokDate(at),'Upload เปิดและโทรศัพท์ว่าง แต่มี '+stalled.length+' คลิปรอเข้าคิวเกิน 10 นาที · ระบบจะลองใหม่อัตโนมัติ');
 }
 async admit(at=new Date().toISOString()):Promise<InventoryResponse|undefined>{
  if(!this.publisher)return undefined;const publishing=this.queue.policy().value;if(publishing.enabled&&publishing.publishingEnabled)this.recoverLegacyBusyErrors(at);if(publishing.enabled&&(publishing.productionEnabled||publishing.publishingEnabled)&&!this.queue.admissionBlocked())this.publisher.rolloverStaleReady?.(at);const settings=this.policy(),items=this.candidates(at),status=this.readCandidates(items,at),readyByChannel=new Map((this.service.store.db.prepare("SELECT channel_id,count(*) n FROM android_queue WHERE state='READY' AND coalesce(json_extract(json,'$.admission.localDate'),json_extract(json,'$.localDate'))=? GROUP BY channel_id").all(status.localDate) as {channel_id:string;n:number}[]).map(r=>[r.channel_id,r.n])),slots=new Map(status.accounts.filter(a=>a.active).map(a=>[a.channelId,Math.max(0,a.remaining-(readyByChannel.get(a.channelId)??0))]));
  let checked=0,admittedCount=0;for(const candidate of items){
   const p=candidate.package;if(candidate.reason||!candidate.pristine||candidate.admitted||(slots.get(p.channelId)??0)<=0)continue;
   if(settings.value.carryover==='manual'&&p.localDate!==status.localDate)continue;
   const retry=this.service.store.cached<AdmissionRetry>(retryKey(p.id));if(retry&&Date.parse(retry.nextRetryAt)>Date.parse(at))continue;
   if(++checked>20)break;
   const binding=this.queue.bindings().find(b=>b.value.channelId===p.channelId)?.value;
   if(!binding||this.queue.devices().find(d=>d.value.serial===binding.serial)?.value.paused||this.queue.deviceState(binding.serial).lease)continue;
   try{await this.publisher.admitAutomatic(p.id,this.queue.item(p.id)?.updatedAt??null,settings.revision,at);this.clearRetry(p.id);this.service.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(errorKey(p.id));slots.set(p.channelId,slots.get(p.channelId)!-1);admittedCount++;}catch(error){if(error instanceof AutomaticAdmissionDeferred){this.rememberRetry(p.id,error,at);continue;}if(error instanceof Error&&/busy|paused|พัก|รอจุด|quota|fence|scope changed/i.test(error.message))continue;this.clearRetry(p.id);this.service.store.cache(errorKey(p.id),{message:error instanceof Error?error.message:'ตรวจงานไม่ได้',at});}
  }
  const finalStatus=admittedCount?this.read(at):status;this.detectStall(at,admittedCount?undefined:items,finalStatus);return finalStatus;
 }
}
