import {uploadExecutionStarted,uploadRetryInvocation} from '../analytics/events.js';
import {diagnosticVersion} from "./compatibility.js";
import {clearPermanentFailure} from '../content/permanent-failure.js';
import {isProductRetired} from '../content/product-retirement.js';
import {UploadRecovery,ProductImportFailure,PrePostUploadFailure,type UploadRecoveryStage} from './recovery.js';
import {galleryPolicy} from './gallery.js';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join,basename,dirname} from 'node:path';
import type {ContentPackage} from '../content/contracts.js';
import type {DeviceBinding,DeliveryReceipt,PublicationReceipt,SubmissionReceipt} from '../content/delivery.js';
import type {AppiumSession,PhoneSnapshot} from './appium.js';
import {byId,byText,nodes,requireSafeScreen,oneNode,tapNode,type ScreenNode} from './screen.js';
import {screenshotPixels,dismissCaptionEditor,composeCaption,requireNativeControls} from './compose.js';
import {selectAccount,isVideoAccountProfile,waitVideoAccountProfile,profileSnapshot,PhoneNavigationError,type ProfilePromptBudget} from './accounts.js';
import {atomicJson} from '../files.js';
import {xpathLiteral,AppiumCommandError,AppiumTransportError,isExpiredAppiumSession} from './appium.js';
import type {ContentService} from '../content/service.js';
import type {SqliteDatabase} from '../storage/database.js';
import type {AndroidQueue} from './queue.js';
import type {AndroidCoordinator} from './coordinator.js';
import type {AndroidLease} from './contracts.js';
import {PackageHandoffs} from './handoff.js';
import {UsbTransport} from './transport.js';
import {PublicationLedger} from '../content/publication.js';
import {inspectAndroid} from './inspection.js';
import {checkProductData,productDataReader,ProductDataPending} from '../content/product-data.js';
import {digest,contained} from '../content/media.js';
import {bangkokDate} from '../core/use-events.js';
import {postIdentity} from './post-identity.js';
export {postIdentity} from './post-identity.js';
export type AutomaticAdmissionDeferralCode='DEVICE_BUSY';
/** A proven pre-queue condition that is safe to retry without changing package or publication state. */
export class AutomaticAdmissionDeferred extends Error {
 constructor(readonly code:AutomaticAdmissionDeferralCode,readonly serial:string,message:string){super(message);this.name='AutomaticAdmissionDeferred';}
}
export class PostSubmissionUncertainError extends Error {
 constructor(message:string,cause?:unknown){super(message,cause?{cause}:undefined);this.name='PostSubmissionUncertainError';}
}
function usbUnavailable(error:unknown):boolean {
 const message=error instanceof Error?error.message:String(error);
 return /device is not on usb|device (?:offline|unauthorized)|no devices?|usb (?:disconnected|unavailable)/i.test(message);
}
export function selectedVideoNext(n:ScreenNode[]):ScreenNode {return oneNode(n,v=>(v.id.endsWith('/tv_pick_next')||v.id.endsWith('/tv_pick_top_next'))&&/^ถัดไป\s*\(1\)$/.test(v.text));}
export function isAddProductLinkReady(n:ScreenNode[]):boolean {
 const aligned=n.some(v=>v.text==='เพิ่มสินค้า'&&v.bounds==='[79,90][641,134]')&&n.some(v=>v.description==='click to get back'&&v.bounds==='[31,88][79,136]')&&n.some(v=>!v.text&&!v.description&&v.bounds==='[641,88][689,136]')
  ||n.some(v=>v.text==='เพิ่มสินค้า'&&v.bounds==='[72,90][634,134]')&&n.some(v=>v.description==='click to get back'&&v.bounds==='[24,88][72,136]')&&n.some(v=>!v.text&&!v.description&&v.bounds==='[634,88][682,136]');
 return aligned&&n.some(v=>v.text==='ค้นหาสินค้า')&&(n.some(v=>v.text==='Affiliate')||n.some(v=>v.text==='ที่กดถูกใจ')&&n.some(v=>v.text==='ทั้งหมด'));
}
import {channelControl,libraryCleared} from '../content/lifecycle.js';
type PostBaseline={packageHash:string;serial:string;accountId:string;sessionId:string;postIds:string[];complete:true;preparedAt:string;intentAt:string|null;cleanupAttemptId?:string};
export function assertNewPost(postId:string,baseline:PostBaseline){if(!baseline.complete||!baseline.intentAt||baseline.postIds.includes(postId))throw Error('Existing post cannot confirm this publication attempt');}
export function assertProductIdentity(raw:string,shopId:string,itemId:string){const u=new URL(raw);if(u.protocol!=='https:'||!['shopee.co.th','www.shopee.co.th'].includes(u.hostname)||u.username||u.password||u.port)throw Error('Product URL origin conflict');const match=u.pathname.match(/^\/(?:product|opaanlp)\/(\d+)\/(\d+)\/?$/)??u.pathname.match(/-i\.(\d+)\.(\d+)\/?$/);if(!match||match[1]!==shopId||match[2]!==itemId)throw Error('Basket numeric product identity conflict');}
// Native titles may wrap or repeat whitespace; every non-whitespace character remains exact.
function phoneTitle(text:string):string{return text.replace(/\s+/gu,' ').trim();}
function phoneTitleEquals(actual:string,expected:string):boolean{const title=phoneTitle(expected);return title.length>0&&phoneTitle(actual)===title;}
export function assertCompose(snapshot:PhoneSnapshot,pkg:ContentPackage,version:string){const prefs=composePreferences(snapshot,version),n=requireSafeScreen(snapshot);if(composeCaption(snapshot)!==pkg.caption||n.filter(v=>v.id.endsWith('/rl_product_item')).length!==1||prefs.allow_reuse_toggle||prefs.save_device_toggle||!prefs.ai_generated_toggle||prefs.facebook||prefs.instagram)throw Error('Final compose preflight conflict');}
export interface NativeAttachmentProof {packageHash:string;serial:string;accountId:string;sessionId:string;version:string;binding:DeviceBinding;selectionOperation:string;sourceUrl:string;numericUrl:string;verifiedAt:string;evidence:string[]}
export function assertNativeAttachment(proof:NativeAttachmentProof|undefined,pkg:ContentPackage,target:DeviceBinding,serial:string,sessionId:string,version:string,at=Date.now()):asserts proof is NativeAttachmentProof {if(!proof||proof.packageHash!==hash(JSON.stringify(pkg))||proof.serial!==serial||serial!==target.serial||proof.accountId!==target.accountId||proof.sessionId!==sessionId||proof.version!==version||proof.binding.channelId!==target.channelId||target.channelId!==pkg.channelId||proof.binding.serial!==target.serial||proof.binding.accountId!==target.accountId||proof.sourceUrl!==pkg.product.url||!proof.selectionOperation||proof.evidence.length<6||!Number.isFinite(Date.parse(proof.verifiedAt))||at-Date.parse(proof.verifiedAt)<0||at-Date.parse(proof.verifiedAt)>900000)throw Error('Native product attachment proof missing, expired or changed');assertProductIdentity(proof.numericUrl,pkg.product.shopId,pkg.product.itemId);}

const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const bounds=(n:ScreenNode)=>{const b=n.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);if(!b)throw Error('Invalid control bounds');return b.slice(1).map(Number) as [number,number,number,number];};
/** Human-approved policy: choose the first result, independent of its display title. */
export function importedProductSelection(n:ScreenNode[],_title:string):ScreenNode {
 oneNode(n,v=>v.text==='กรอกลิงก์สินค้า');const list=oneNode(n,v=>v.text==='รายการสินค้า'),add=oneNode(n,v=>/^เพิ่ม(?:\s*\(\d+\))?$/.test(v.text));
 const [left,, ,top]=bounds(list),bottom=bounds(add)[1];
 const selectors=n.filter(v=>{if(v.clickable!=='true'||!v.bounds)return false;const[l,t,r,b]=bounds(v),width=r-l,height=b-t;
  return l>=0&&l<=left+80&&width>=16&&width<=80&&height>=16&&height<=80&&Math.abs(width-height)<=12&&t>=top&&b<=bottom;
 }).sort((a,b)=>bounds(a)[1]-bounds(b)[1]||bounds(a)[0]-bounds(b)[0]);
 if(!selectors.length)throw Error('Product import has no selectable result');return selectors[0]!;
}
export function importIsLoading(xml:string):boolean{return /class=(?:"android\.widget\.ProgressBar"|'android\.widget\.ProgressBar')|resource-id=(?:"[^"]*(?:loading|progress)[^"]*"|'[^']*(?:loading|progress)[^']*')/i.test(xml);}
const IMPORT_HINT='รองรับเฉพาะลิงก์สินค้าใน Shopee อัปโหลดได้ไม่เกิน 50 ลิงก์โดยเว้นบรรทัดแต่ละลิงก์';
export function assertProductImportForm(n:ScreenNode[],title:string,freshImport=false){oneNode(n,v=>v.text==='กรอกลิงก์สินค้า');oneNode(n,v=>v.text.trim()===IMPORT_HINT);oneNode(n,v=>v.text==='เพิ่ม');if(freshImport||n.some(v=>v.text==='ไม่มีสินค้า')&&n.some(v=>v.text==='สินค้าที่คุณนำเข้าสำเร็จแล้วจะแสดงในส่วนนี้'))return;importedProductSelection(n,title);}
/** Positive recognition of the known import form; generic/unknown layouts remain manual. */
export function importFailureKind(snapshot:PhoneSnapshot):'empty'|'pending'|null {
 const n=requireSafeScreen(snapshot);if(n.some(v=>/permission|unauthori|allow|บัญชี|สิทธิ์|ยืนยัน|อนุญาต|เข้าสู่ระบบ/i.test(v.text+' '+v.description)))return null;try{assertProductImportForm(n,'',true);const list=oneNode(n,v=>v.text==='รายการสินค้า'),add=oneNode(n,v=>v.text==='เพิ่ม');if(bounds(list)[3]>=bounds(add)[1])return null;
  if(importIsLoading(snapshot.xml))return 'pending';
  if(!n.some(v=>v.text==='ไม่มีสินค้า')||!n.some(v=>v.text==='สินค้าที่คุณนำเข้าสำเร็จแล้วจะแสดงในส่วนนี้'))return null;
  try{importedProductSelection(n,'');return null;}catch{return 'empty';}
 }catch{return null;}
}
export function postCardPoint(n:ScreenNode[],card:ScreenNode):[number,number]{const [l,t,r,b]=bounds(card);if(r-l<25||b-t<25)throw Error('Post card is not sufficiently visible');const blockers=n.filter(v=>v.description==='click to post video').map(bounds),xs=[Math.floor((l+r)/2),l+12,r-12],ys=[Math.floor((t+b)/2),t+12,b-12];for(const y of ys)for(const x of xs)if(!blockers.some(([ol,ot,or,ob])=>x>=ol-8&&x<=or+8&&y>=ot-8&&y<=ob+8))return [x,y];throw Error('Post card is covered by the compose shortcut');}
const rgb=(p:readonly number[],expected:readonly number[])=>p.every((v,i)=>Math.abs(v-expected[i]!)<=3);
export function composePreferences(snapshot:PhoneSnapshot,version:string){
 diagnosticVersion(version);const n=requireSafeScreen(snapshot),image=screenshotPixels(snapshot.png);
 if(image.width!==720||image.height!==1600)throw Error('Unmapped phone viewport');
 const splitReuse=n.some(v=>v.id.endsWith('/allow_duet_toggle')||v.id.endsWith('/allow_stitch_toggle'));
 const known=splitReuse?['allow_duet_toggle','allow_stitch_toggle','save_device_toggle','ai_generated_toggle']:['allow_reuse_toggle','save_device_toggle','ai_generated_toggle'],wrappers=['rl_device_toggle','tv_device_toggle'];
 requireNativeControls(snapshot,known);
 if(n.some(v=>/(toggle|switch)$/i.test(v.id)&&!known.concat(wrappers).some(s=>v.id.endsWith('/'+s))))throw Error('Unknown optional compose setting');
 if(!splitReuse){
  requireNativeControls(snapshot,['rl_share_container','tv_allow_reuse','tv_device_toggle','tv_ai_generated_title']);
  const container=oneNode(n,v=>v.id.endsWith('/rl_share_container')),[cl,ct,cr,cb]=bounds(container);
  if(cl!==0||cr!==720||ct<489||cb>1380||container.clickable!=='false')throw Error('Reuse compose container unknown');
  const allowed=['rl_share_container','rl_allow_reuse','tv_allow_reuse','tv_reuse_tips','allow_reuse_toggle','rl_device_toggle','tv_device_toggle','save_device_toggle','ai_generated_label_panel','ll_ai_generated_text','tv_ai_generated_title','tv_ai_generated_desc','ai_generated_toggle','rl_share_panel','tv_share_panel','share_panel_view','iv_facebook','iv_instagram'];
  for(const node of n){if(!node.bounds)continue;const[l,t,r,b]=bounds(node);if(l>=cl&&r<=cr&&t>=ct&&b<=cb&&(node.id&&!allowed.some(id=>node.id.endsWith('/'+id))||!node.id&&(node.clickable==='true'||!!node.text||!!node.description)))throw Error('Unknown reuse compose control');}
  for(const [id,label,text] of [['allow_reuse_toggle','tv_allow_reuse','อนุญาตให้นำเนื้อหาไปใช้ซ้ำหรือเผยแพร่ต่อ'],['save_device_toggle','tv_device_toggle','บันทึกลงในโทรศัพท์'],['ai_generated_toggle','tv_ai_generated_title','ครีเอเตอร์เพิ่มป้ายกำกับ AI ไปยังเนื้อหานี้']] as const){
   const toggle=bounds(oneNode(n,v=>v.id.endsWith('/'+id))),name=bounds(oneNode(n,v=>v.id.endsWith('/'+label)&&v.text===text));
   if(toggle[0]<name[2]+16||toggle[1]<ct||toggle[3]>cb||name[0]!==32||name[3]>toggle[3]||toggle[1]-name[1]<0||toggle[1]-name[1]>100)throw Error('Compose toggle role geometry unknown');
  }
 }
 if(splitReuse){
  
  const prefix='com.shopee.th.dfpluginshopee16:id/';
  const offset=bounds(oneNode(n,v=>v.id===prefix+'allow_duet_toggle'))[1]-821;
  if(offset>0||offset< -120)throw Error('Unmapped compact compose geometry');
  const shifted=(raw:string)=>raw.replace(/,(\d+)\]/g,(_,y:string)=>','+(Number(y)+offset)+']');
   for(const [id,text,rectangle] of [['tv_allow_duet','อนุญาตให้ Duet','[32,821][219,860]'],['tv_allow_stitch','อนุญาตให้ตัดต่อ','[32,933][226,972]'],['tv_device_toggle','บันทึกลงในโทรศัพท์','[32,1045][268,1084]'],['tv_ai_generated_title','ครีเอเตอร์เพิ่มป้ายกำกับ AI ไปยังเนื้อหานี้','[32,1157][572,1196]'],['btn_post','โพสต์','[138,1390][688,1483]']] as const)oneNode(n,v=>v.id===prefix+id&&v.text===text&&v.bounds===(id==='btn_post'?rectangle:shifted(rectangle)));
  for(const [id,rectangle] of [['allow_duet_toggle','[596,821][688,873]'],['allow_stitch_toggle','[596,933][688,985]'],['save_device_toggle','[596,1045][688,1097]'],['ai_generated_toggle','[596,1227][688,1279]']] as const)oneNode(n,v=>v.id===prefix+id&&v.bounds===shifted(rectangle));
  // This observed complete compact layout has no automatic social sharing controls.
  oneNode(n,v=>v.id===prefix+'rl_share_container'&&v.bounds===shifted('[0,791][720,1380]')&&v.clickable==='false');
  if(n.some(v=>v.id!==prefix+'rl_share_container'&&/share|facebook|instagram/i.test(v.id+' '+v.description)||v.text==='แชร์อัตโนมัติไปยัง'))throw Error('Unknown compact social sharing control');
  const mappedChildren=['rl_share_container','rl_allow_duet','tv_allow_duet','allow_duet_toggle','rl_allow_stitch','tv_allow_stitch','allow_stitch_toggle','rl_device_toggle','tv_device_toggle','save_device_toggle','ai_generated_label_panel','ll_ai_generated_text','tv_ai_generated_title','tv_ai_generated_desc','ai_generated_toggle'];
  for(const node of n){if(!node.bounds)continue;const [l,t,r,b]=bounds(node);if(l>=0&&r<=720&&t>=791+offset&&b<=1380+offset&&(node.id&&!mappedChildren.some(id=>node.id===prefix+id)||!node.id&&(node.clickable==='true'||!!node.text||!!node.description)))throw Error('Unknown compact compose control');}
 }
 const values:Record<string,boolean>={};for(const id of known){const node=oneNode(n,v=>v.id.endsWith('/'+id)),[l,t,r,b]=bounds(node),y=Math.floor((t+b)/2);
  if(r-l!==92||b-t!==52||l<0||t<0||r>image.width||b>image.height)throw Error('Unmapped toggle dimensions');const left=image.pixel(l+16,y),right=image.pixel(r-16,y),center=image.pixel(Math.floor((l+r)/2),y);
  if(rgb(left,[255,255,255,255])&&rgb(right,[224,224,224,255])&&rgb(center,[224,224,224,255]))values[id]=false;
  else if(rgb(left,[9,198,47,255])&&rgb(right,[255,255,255,255])&&rgb(center,[9,198,47,255]))values[id]=true;
  else throw Error('Toggle state unreadable');
 }
 if(splitReuse){values.allow_reuse_toggle=values.allow_duet_toggle!||values.allow_stitch_toggle!;values.facebook=false;values.instagram=false;return values;}
 const panel=oneNode(n,v=>v.id.endsWith('/rl_share_panel')),view=oneNode(n,v=>v.id.endsWith('/share_panel_view')),facebook=oneNode(n,v=>v.id.endsWith('/iv_facebook')),instagram=n.filter(v=>v.id.endsWith('/iv_instagram'));
 oneNode(n,v=>v.id.endsWith('/tv_share_panel')&&v.text==='แชร์อัตโนมัติไปยัง');if(instagram.length>1)throw Error('Instagram sharing control is ambiguous');
 const [pl,pt,pr,pb]=bounds(panel),[vl,vt,vr,vb]=bounds(view),social=[facebook,...instagram],allowed=['rl_share_panel','tv_share_panel','share_panel_view','iv_facebook','iv_instagram'];
 requireNativeControls(snapshot,['rl_share_panel','share_panel_view','tv_share_panel','iv_facebook',...(instagram.length?['iv_instagram']:[])]);
 const iconHeight=vb-vt;
 if(pl!==0||pr!==720||![45,60].includes(iconHeight)||pb-pt!==iconHeight+36||vr!==688||vl!==688-social.length*96||vt-pt!==18||pb-vb!==18||pt<0||pb>1380)throw Error('Social sharing panel layout unknown');
 for(const node of n){if(!node.bounds)continue;const [l,t,r,b]=bounds(node);if(l>=pl&&t>=pt&&r<=pr&&b<=pb&&(node.id&&!allowed.some(id=>node.id.endsWith('/'+id))||!node.id&&node.clickable==='true'&&!social.some(v=>v.bounds===node.bounds)))throw Error('Unknown social sharing control');}
 // Real 45/60-high containers retain the same native glyph mask; do not infer OFF from colour alone.
 for(const node of social){const [l,t,r,b]=bounds(node),isInstagram=node.id.endsWith('/iv_instagram');if(r-l!==60||b-t!==iconHeight||t!==vt||b!==vb||l!==(isInstagram?532:628))throw Error('Social sharing icon layout unknown');const mask=isInstagram?[[30,22,239],[22,18,189],[26,26,189],[18,30,189],[30,34,201]]:[[30,22,189]];if(mask.some(([x,y,gray])=>!rgb(image.pixel(l+x!,t+y!),[gray!,gray!,gray!,255])))throw Error((isInstagram?'Instagram':'Facebook')+' sharing state is enabled or unknown; turn it off manually');}
 values.facebook=false;values.instagram=false;return values;
}
export async function configureComposePreferences(phone:AppiumSession,snapshot:PhoneSnapshot,version:string):Promise<PhoneSnapshot>{
 let compose=snapshot;const initial=composePreferences(compose,version),reuseIds=initial.allow_duet_toggle===undefined?['allow_reuse_toggle']:['allow_duet_toggle','allow_stitch_toggle'];
 for(const id of [...reuseIds,'save_device_toggle','ai_generated_toggle']){const expected=id==='ai_generated_toggle',prefs=composePreferences(compose,version);if(prefs[id]===expected)continue;await tapNode(phone,oneNode(requireSafeScreen(compose),v=>v.id.endsWith('/'+id)));compose=await phone.snapshot();if(composePreferences(compose,version)[id]!==expected)throw Error('Compose preference did not change');}
 return compose;
}
/** All phone effects are behind one native serial owner and an immutable queue reservation. */
export class AndroidPublishingRuntime {
 private workers=new Map<string,Promise<void>>();private recovered=new Set<string>();private closing=false;
 readonly handoffs:PackageHandoffs;readonly transport:UsbTransport;readonly publisher:AndroidPublisher;
 constructor(readonly service:ContentService,readonly collector:SqliteDatabase,readonly queue:AndroidQueue,readonly coordinator:AndroidCoordinator,readonly notify:(key:string,message:string)=>void){
  this.handoffs=new PackageHandoffs(service.store,join(service.root,'state','android','handoffs'));
  this.transport=new UsbTransport(coordinator.adb,service.root,join(service.root,'state','android','transfers'),true);
  this.publisher=new AndroidPublisher(join(service.root,'state','android','evidence'));
 }
 private ledger(id:string,reconcile=false){return new PublicationLedger(reconcile?this.handoffs.publicationStoreForReconciliation(id):this.handoffs.publicationStore(id),this.collector,this.service.repos);}
 private committed(proof:PublicationReceipt){return (this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind='published'").all(proof.packageId) as {json:string}[]).some(r=>r.json===JSON.stringify(proof));}
 private batchJobRank(batchId:string,jobId:string){if(!this.service.store.db.prepare('SELECT 1 FROM batches WHERE id=?').get(batchId))throw new Error('Batch not found');const idx=this.service.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_overview'").get()?'INDEXED BY content_job_overview':'';return (this.service.store.db.prepare(`SELECT id FROM jobs ${idx} WHERE batch_id=? ORDER BY rowid`).all(batchId) as {id:string}[]).findIndex(x=>x.id===jobId);}
 enqueueToday(at=new Date().toISOString()){
  const today=bangkokDate(at),bindings=this.queue.bindings();
  for(const pkg of this.service.store.packages()){const b=bindings.find(b=>b.value.channelId===pkg.channelId);if(!b||pkg.status!=='READY'||pkg.localDate!==today||this.queue.item(pkg.id)||libraryCleared(this.service.store,pkg.jobId)||channelControl(this.service.store,pkg.channelId).state!=='ACTIVE'||this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('published','uncertain')").get(pkg.id))continue;const j=this.service.store.job(pkg.jobId);if(!j)continue;
   try{const checked=checkProductData(this.service.repos,j.product,at,undefined,{allowCoverSwap:true});if(!checked.observation)continue;const evidenceAt=checked.observation.observedAt;const handoff=this.handoffs.prepare(pkg.id,{channelId:pkg.channelId,serial:b.value.serial,accountId:b.value.accountId},b.value.channelRevision,evidenceAt);this.queue.enqueue({packageId:pkg.id,sourceHash:handoff.sourceHash,channelId:pkg.channelId,channelRevision:handoff.channelRevision,serial:b.value.serial,accountId:b.value.accountId,dailySetId:pkg.lineage!.dailySetId,localDate:pkg.localDate,shopId:pkg.product.shopId,itemId:pkg.product.itemId,videoSha256:pkg.video.sha256,freshnessAt:evidenceAt,readyAt:pkg.release.at,rank:this.batchJobRank(pkg.batchId,j.id)},at);}catch(e){this.notify('handoff-'+pkg.id,(e as Error).message);}
  }
 }
 async admitAutomatic(id:string,expectedUpdatedAt:string|null,policyRevision:number,at=new Date().toISOString()){
  const {ContentInventory}=await import('./inventory.js'),inventory=new ContentInventory(this.service,this.queue);
  const originalDay=bangkokDate(at);if(inventory.policy().revision!==policyRevision||!inventory.pristine(id))throw Error('Automatic admission scope changed');
  const pkg=this.service.store.package(id),job=pkg?this.service.store.job(pkg.jobId):null,asset=job?.videoAssetId?this.service.store.asset(job.videoAssetId):null;
  if(!pkg||!asset||asset.jobId!==job?.id||asset.sha256!==pkg.video.sha256||await digest(contained(this.service.root,asset.path))!==pkg.video.sha256)throw Error('Original video hash mismatch');
  const now=new Date().toISOString();if(bangkokDate(now)!==originalDay||inventory.policy().revision!==policyRevision||!inventory.pristine(id)||this.queue.admissionBlocked())throw Error('Automatic admission fence changed');
  const posting=this.queue.policy().value,binding=this.queue.bindings().find(b=>b.value.channelId===pkg.channelId)?.value;
  if(!posting.enabled||!posting.productionEnabled&&!posting.publishingEnabled||!binding)throw Error('Automatic admission is paused');
  const reserved=(this.service.store.db.prepare("SELECT count(*) n FROM android_queue WHERE account_id=? AND state='READY' AND coalesce(json_extract(json,'$.admission.localDate'),json_extract(json,'$.localDate'))=?").get(binding.accountId,originalDay) as {n:number}).n;
  if(reserved>=Math.max(0,posting.dailyLimit-this.queue.dailyUsage(binding.accountId,now)))throw Error('Today admission quota is already allocated');
  const round=this.service.repos.rounds.latestNormal();if(!round||(/^\d{4}-\d{2}-\d{2}/.exec(round.slot??'')?.[0]??(round.startedAt?bangkokDate(round.startedAt):null))!==originalDay)throw Error('Current-day normal scan required');
  return this.revalidate(id,expectedUpdatedAt,{localDate:originalDay,policyRevision});
 }
 revalidate(id:string,expectedUpdatedAt:string|null,automatic?:{localDate:string;policyRevision:number},resumeInterrupted=false,recoveryMode:'manual-requeue'|'preserve'='manual-requeue',atOverride?:string){
  const pkg=this.service.store.package(id),prior=this.queue.item(id),at=atOverride??new Date().toISOString();if(!pkg||pkg.status!=='READY'||!pkg.lineage)throw Error('Ready package required');
  if(automatic&&bangkokDate(at)!==automatic.localDate)throw Error('Automatic admission day fence changed');
  if((prior?.updatedAt??null)!==expectedUpdatedAt)throw Error('Queue revision conflict');if(prior&&(!(automatic||recoveryMode!=='manual-requeue'?['READY','BLOCKED']:['READY','BLOCKED','FAILED']).includes(prior.state)||prior.attemptId))throw Error('ตรวจผลเดิมของงานที่ส่งไปแล้ว');
  const job=this.service.getJob(pkg.jobId),binding=this.queue.bindings().find(b=>b.value.channelId===pkg.channelId),round=this.service.repos.rounds.latestNormal();
  if(!binding||channelControl(this.service.store,pkg.channelId).state!=='ACTIVE'||libraryCleared(this.service.store,job.id)||!round)throw Error('เปิดช่องและรอรอบสแกนปกติสำเร็จก่อน');
  const checked=checkProductData(this.service.repos,job.product,at,undefined,{allowCoverSwap:true}),observation=checked.observation;if(!observation)throw Error(checked.check.reason??'รอข้อมูลสินค้าใหม่');
  const recovery=new UploadRecovery(this.service.store),eligibility=recovery.requeueEligibility(prior??null),device=this.queue.devices().find(d=>d.value.serial===binding.value.serial),resume=resumeInterrupted&&device?.value.paused===true;
  const uploadBusy=this.coordinator.isUploadBusy?this.coordinator.isUploadBusy(binding.value.serial):this.coordinator.isBusy(binding.value.serial);
  if(this.queue.deviceState(binding.value.serial).lease||uploadBusy||(resume&&this.coordinator.isBusy(binding.value.serial)))throw new AutomaticAdmissionDeferred('DEVICE_BUSY',binding.value.serial,'โทรศัพท์กำลังทำงาน · ระบบจะลองนำคลิปเข้าคิวอีกครั้ง');
  if(this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','published','submitted')").get(id))throw Error('ตรวจโพสต์เดิม ห้ามนำงานที่ส่งแล้วกลับเข้าคิว');
  if(prior&&!eligibility.allowed)throw Error(eligibility.reason!);
  if(resume&&!this.queue.switchingReady(binding.value.serial))throw Error('ตรวจบัญชีของเครื่องก่อนปลดพัก');
  const h=this.handoffs.prepare(id,{channelId:pkg.channelId,serial:binding.value.serial,accountId:binding.value.accountId},binding.value.channelRevision,observation.observedAt);
  return this.service.store.db.transaction(()=>{
   if(automatic){const commitAt=new Date().toISOString(),source=this.service.repos.rounds.latestNormal(),policy=this.service.store.cached<{revision:number}>('inventory-policy')?.revision??1;
    if(bangkokDate(commitAt)!==automatic.localDate||policy!==automatic.policyRevision||source?.roundId!==round.roundId||(/^\d{4}-\d{2}-\d{2}/.exec(source?.slot??'')?.[0]??(source?.startedAt?bangkokDate(source.startedAt):null))!==automatic.localDate)throw Error('Automatic admission day/source fence changed');}
   if(!automatic&&recoveryMode==='manual-requeue'){if(prior)recovery.resetForManualRequeue(prior,at);else{const productId=pkg.product.shopId+':'+pkg.product.itemId;clearPermanentFailure(this.service.store,pkg.channelId,productId,at);if(!isProductRetired(this.service.store,productId)&&this.service.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_suppressions'").get())this.service.store.db.prepare('DELETE FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').run(pkg.lineage!.dailySetId,productId,pkg.channelId);}}
   let item=this.queue.item(id);if(!item)item=this.queue.enqueue({packageId:id,sourceHash:h.sourceHash,channelId:pkg.channelId,channelRevision:h.channelRevision,serial:h.binding.serial,accountId:h.binding.accountId,dailySetId:pkg.lineage!.dailySetId,localDate:pkg.localDate,shopId:pkg.product.shopId,itemId:pkg.product.itemId,videoSha256:pkg.video.sha256,freshnessAt:observation.observedAt,readyAt:at,rank:this.batchJobRank(pkg.batchId,pkg.jobId)},at);const admitted=this.queue.revalidate(id,item.updatedAt,observation.observationId,observation.observedAt,at,resume);if(!resume)return admitted;const current=this.queue.devices().find(d=>d.value.serial===binding.value.serial);if(!device||!current||current.revision!==device.revision||current.value.paused!==true)throw Error('Device pause revision conflict');const resumed=this.queue.putDevice(current.revision,{...current.value,paused:false});return {...admitted,resumedDevice:true,deviceRevision:resumed.revision,uploadEnabled:this.queue.policy().value.publishingEnabled};}).immediate();
 }
 admissionDeviceBusy(serial:string):boolean{return !!this.queue.deviceState(serial).lease||(this.coordinator.isUploadBusy?this.coordinator.isUploadBusy(serial):this.coordinator.isBusy(serial));}
 rolloverStaleReady(at=new Date().toISOString(),onlySerial?:string):number {
  const carryover=this.service.store.cached<{value:{carryover?:string}}>('inventory-policy')?.value.carryover??'automatic';
  if(carryover!=='automatic'||this.queue.admissionBlocked())return 0;
  const today=bangkokDate(at),where="coalesce(json_extract(json,'$.admission.localDate'),json_extract(json,'$.localDate'))<? AND (state='READY' OR (state='BLOCKED' AND (json_extract(json,'$.error') LIKE 'รอข้อมูลสินค้า%' OR json_extract(json,'$.error') LIKE 'ข้อมูลสินค้า%'))) ORDER BY json_extract(json,'$.localDate') ASC,coalesce(json_extract(json,'$.rank'),0) ASC,json_extract(json,'$.readyAt') ASC,package_id ASC";
  const rows=(onlySerial?this.service.store.db.prepare('SELECT json FROM android_queue WHERE serial=? AND '+where).all(onlySerial,today):this.service.store.db.prepare('SELECT json FROM android_queue WHERE '+where).all(today)) as {json:string}[];
  if(!rows.length)return 0;
  const read=productDataReader(this.service.repos,at,{allowCoverSwap:true}),recovery=new UploadRecovery(this.service.store),jobIdx=this.service.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
  const bindings=new Map(this.queue.bindings().map(b=>[b.value.channelId,b.value])),devices=new Map(this.queue.devices().map(d=>[d.value.serial,d.value]));
  const posting=this.queue.policy().value,usage=this.queue.dailyUsageByAccount(at),readyByAccount=new Map((this.service.store.db.prepare("SELECT account_id,count(*) n FROM android_queue WHERE state='READY' AND coalesce(json_extract(json,'$.admission.localDate'),json_extract(json,'$.localDate'))=? GROUP BY account_id").all(today) as {account_id:string;n:number}[]).map(r=>[r.account_id,r.n]));
  const round=this.service.repos.rounds.latestNormal(),currentRound=!!round&&round.purpose==='normal'&&(/^\d{4}-\d{2}-\d{2}/.exec(round.slot??'')?.[0]??(round.startedAt?bangkokDate(round.startedAt):null))===today;
  let changed=0;
  for(const row of rows){
   const item=JSON.parse(row.json) as NonNullable<ReturnType<AndroidQueue['item']>>;
   if(!item||!['READY','BLOCKED'].includes(item.state)||item.attemptId||this.queue.deviceState(item.serial).lease||recovery.attempt(item.packageId))continue;
   if(item.state==='BLOCKED'&&!/^(รอข้อมูลสินค้า|ข้อมูลสินค้า)/.test(item.error??''))continue;
   if(this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','post-intent','submitted','published')").get(item.packageId))continue;
   const pkgRow=this.service.store.db.prepare('SELECT json FROM packages WHERE id=?').get(item.packageId) as {json:string}|undefined,pkg=pkgRow?JSON.parse(pkgRow.json) as ContentPackage:undefined;
   const job=pkg?this.service.store.db.prepare(`SELECT id,json_extract(json,'$.product.shopId') shopId,json_extract(json,'$.product.itemId') itemId,json_extract(json,'$.product.title') title,json_extract(json,'$.product.imageUrl') imageUrl,json_extract(json,'$.product.productUrl') productUrl,json_extract(json,'$.product.claims') claims FROM jobs ${jobIdx} WHERE id=?`).get(pkg.jobId) as {id:string;shopId:string;itemId:string;title:string;imageUrl:string|null;productUrl:string|null;claims:string|null}|undefined:undefined;
   if(!pkg||pkg.status!=='READY'||!pkg.lineage||!job||libraryCleared(this.service.store,job.id)||channelControl(this.service.store,item.channelId).state==='ARCHIVED')continue;
   if(this.queue.suppressed(item.dailySetId,item.shopId+':'+item.itemId,item.channelId)||!recovery.requeueEligibility(item).allowed)continue;
   const checked=read({shopId:job.shopId,itemId:job.itemId,title:job.title,imageUrl:job.imageUrl,productUrl:job.productUrl??'',claims:job.claims?JSON.parse(job.claims):[]});
   if(!checked.observation){if(item.state!=='BLOCKED'||item.error!==checked.check.reason!){this.queue.holdForData(item.packageId,item.updatedAt,checked.check.reason!,at);changed++;}continue;}
   const binding=bindings.get(item.channelId),current=this.service.store.channel(item.channelId),device=devices.get(item.serial);
   if(!currentRound||!binding||!binding.enabled||binding.paused||binding.serial!==item.serial||binding.accountId!==item.accountId||current?.deviceId!==item.serial||current.publishingAccountId!==item.accountId||channelControl(this.service.store,item.channelId).state!=='ACTIVE'||!device||device.paused||this.admissionDeviceBusy(item.serial))continue;
   const used=usage.get(binding.accountId)??0,readyToday=readyByAccount.get(binding.accountId)??0;
   if(readyToday>=Math.max(0,posting.dailyLimit-used))continue;
   try{this.revalidate(item.packageId,item.updatedAt,undefined,false,'preserve',at);readyByAccount.set(binding.accountId,readyToday+1);changed++;}catch(error){if(error instanceof AutomaticAdmissionDeferred||error instanceof Error&&/busy|paused|พัก|รอจุด|เปิดช่อง|รอรอบสแกน|quota|fence|conflict|suppressed|ineligible|หลักฐานการส่ง/i.test(error.message))continue;const nextReason='ตรวจข้อมูลสินค้า: '+(error instanceof Error?error.message:'ตรวจชุดส่งไม่ได้'),latest=this.queue.item(item.packageId);if(latest?.updatedAt===item.updatedAt&&['READY','BLOCKED'].includes(latest.state)&&!latest.attemptId&&!this.queue.deviceState(item.serial).lease&&(latest.state!=='BLOCKED'||latest.error!==nextReason)){this.queue.holdForData(item.packageId,item.updatedAt,nextReason,at);changed++;}}
  }
  return changed;
 }
 tick(enqueue=true){if(this.closing)return;if(enqueue)this.enqueueToday();for(const device of this.queue.devices()){const serial=device.value.serial;if(device.value.paused||this.workers.has(serial)||this.coordinator.isBusy(serial))continue;const work=this.device(serial).catch(e=>{const current=this.queue.devices().find(d=>d.value.serial===serial);if(current&&!current.value.paused)this.queue.putDevice(current.revision,{...current.value,paused:true});this.notify('device-'+serial+'-'+(e as Error).message,(e as Error).message);}).finally(()=>this.workers.delete(serial));this.workers.set(serial,work);}}
 private refreshQueuedData(serial:string):void {
  const at=new Date().toISOString();if(this.queue.deviceState(serial).lease)return;this.rolloverStaleReady(at,serial);const read=productDataReader(this.service.repos,at,{allowCoverSwap:true}),jobIdx=this.service.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
  for(const item of this.queue.deviceItems(serial,'READY','BLOCKED')){
   if(item.attemptId||(item.admission?.localDate??item.localDate)!==bangkokDate(at))continue;
   if(item.state==='BLOCKED'&&!/^(รอข้อมูลสินค้า|ข้อมูลสินค้า)/.test(item.error??''))continue;
   if(this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','submitted','published')").get(item.packageId))continue;
   const row=this.service.store.db.prepare('SELECT json FROM packages WHERE id=?').get(item.packageId) as {json:string}|undefined,pkg=row?JSON.parse(row.json) as ContentPackage:undefined,job=pkg?this.service.store.db.prepare(`SELECT id,json_extract(json,'$.product.shopId') shopId,json_extract(json,'$.product.itemId') itemId,json_extract(json,'$.product.title') title,json_extract(json,'$.product.imageUrl') imageUrl,json_extract(json,'$.product.productUrl') productUrl,json_extract(json,'$.product.claims') claims FROM jobs ${jobIdx} WHERE id=?`).get(pkg.jobId) as {id:string;shopId:string;itemId:string;title:string;imageUrl:string|null;productUrl:string|null;claims:string|null}|undefined:undefined;if(!pkg||!job)continue;
   const binding=this.queue.bindings().find(b=>b.value.channelId===item.channelId)?.value,current=this.service.store.channel(item.channelId);
   if(!binding||!binding.enabled||binding.paused||binding.serial!==serial||binding.accountId!==item.accountId||current?.deviceId!==serial||current.publishingAccountId!==item.accountId||channelControl(this.service.store,item.channelId).state!=='ACTIVE'||libraryCleared(this.service.store,job.id))continue;
   const checked=read({shopId:job.shopId,itemId:job.itemId,title:job.title,imageUrl:job.imageUrl,productUrl:job.productUrl??'',claims:job.claims?JSON.parse(job.claims):[]});
   if(!checked.observation){this.queue.holdForData(item.packageId,item.updatedAt,checked.check.reason!,at);continue;}
   if(item.state==='READY'&&item.freshnessAt===checked.observation.observedAt)continue;
   try{this.revalidate(item.packageId,item.updatedAt,undefined,false,'preserve',at);}catch(error){if(error instanceof AutomaticAdmissionDeferred)continue;const latest=this.queue.item(item.packageId);if(latest?.updatedAt===item.updatedAt&&!latest.attemptId&&!this.queue.deviceState(serial).lease)this.queue.holdForData(item.packageId,item.updatedAt,'ตรวจข้อมูลสินค้า: '+(error instanceof Error?error.message:'ตรวจชุดส่งไม่ได้'),at);}
  }
 }
 private async device(serial:string){if(!this.recovered.has(serial)){if(this.queue.deviceState(serial).lease)await this.coordinator.recover(serial);this.recovered.add(serial);}this.queue.resumeReservedRetry(serial);
  const uncertain=this.queue.deviceItems(serial,'UNCERTAIN');
  const sent=uncertain.find(p=>this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='submitted'").get(p.packageId)&&!this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='published'").get(p.packageId));if(sent){this.ledger(sent.packageId,true).reconcile();const row=this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind='submitted'").get(sent.packageId) as {json:string};this.service.store.db.transaction(()=>{this.queue.sent(JSON.parse(row.json) as SubmissionReceipt);new UploadRecovery(this.service.store).succeeded(this.queue.item(sent.packageId)!);}).immediate();return;}
  const committed=uncertain.find(p=>this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='published'").get(p.packageId));if(committed){await this.reconcile(committed.packageId,true);return;}
  if(await this.finishUnacknowledged(serial))return;
  const pending=this.queue.deviceItems(serial,'VERIFIED').find(p=>p.cleanup==='PENDING'&&(!this.service.store.cached('android-gallery:auto-cleanup:'+p.packageId)||galleryPolicy(this.service.store).value.afterPost));if(pending){await this.cleanup(pending.packageId);return;}
  if(galleryPolicy(this.service.store).value.afterPost){const sent=this.queue.deviceItems(serial,'SENT').find(p=>p.cleanupAfterSubmission&&p.cleanup==='PENDING'&&!p.error);if(sent){await this.cleanupSubmitted(sent.packageId);return;}}
  if(this.queue.policy().value.enabled&&this.queue.policy().value.publishingEnabled&&!this.queue.admissionBlocked())this.refreshQueuedData(serial);
  const lease=this.queue.claim(serial);if(lease)await this.publish(lease);
 }
 /** Native ownership and a fresh app boundary precede abandonment of an old unknown outcome. */
 async finishUnacknowledged(serial:string,explicit=false):Promise<boolean>{
  const device=this.queue.devices().find(d=>d.value.serial===serial);let reconciled=false;
  if(this.closing||this.queue.admissionBlocked()||!device||this.queue.deviceState(serial).lease)return false;
  if(explicit)for(const accepted of this.queue.deviceItems(serial,'UNCERTAIN').filter(p=>this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published')").get(p.packageId))){
   if(this.closing||this.queue.admissionBlocked()||this.coordinator.isBusy(serial)||this.queue.deviceState(serial).lease||this.queue.devices().find(d=>d.value.serial===serial)?.revision!==device.revision)throw Error('Upload recovery state changed');
   // Keep the hold's pause provenance until fresh inspection and guarded resume.
   await this.reconcile(accepted.packageId);reconciled=true;
  }
  const policy=this.queue.policy().value;if(!policy.enabled||!policy.publishingEnabled||!explicit&&device.value.paused)return reconciled;
  const item=this.queue.deviceItems(serial,'UNCERTAIN').find(p=>!this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published')").get(p.packageId));if(!item||this.coordinator.isBusy(serial))return reconciled;
  const binding=this.queue.bindings().find(b=>b.value.serial===serial&&b.value.channelId===item.channelId&&b.value.accountId===item.accountId);if(!binding?.value.enabled||binding.value.paused||channelControl(this.service.store,item.channelId).state!=='ACTIVE')return false;
  await this.coordinator.withPhone(serial,async phone=>{
   const check=()=>{const current=this.queue.devices().find(d=>d.value.serial===serial),policy=this.queue.policy().value;if(this.closing||this.queue.admissionBlocked()||!policy.enabled||!policy.publishingEnabled||this.queue.bindings().find(b=>b.value.channelId===item.channelId)?.revision!==binding.revision||channelControl(this.service.store,item.channelId).state!=='ACTIVE'||current?.revision!==device.revision||this.queue.deviceState(serial).lease||this.queue.item(item.packageId)?.updatedAt!==item.updatedAt)throw Error('Upload recovery state changed');};check();
   const reason='อัปโหลดไม่สำเร็จ · ไม่พบหลักฐานรับคำสั่งหลังระบบหยุด · ผลบน Shopee ยังไม่ทราบ จึงปิดงานนี้โดยไม่ส่งซ้ำ';
   try{await this.publisher.recordFailure(phone,item.packageId,'screen-recovery',Error(reason));}catch{this.notify('upload-diagnostic-'+item.packageId,'ไม่สามารถบันทึกหน้าจอได้ · เก็บหลักฐานคำขอเดิมแล้ว');}
   check();await phone.restart();check();this.queue.finalizeUnacknowledged(item.packageId,item.updatedAt,reason);
  });return true;
 }
 private deferShutdown(lease:AndroidLease,error:string):boolean{
  if(!this.closing)return false;
  this.service.store.db.transaction(()=>{const item=this.queue.item(lease.packageId);
   if(item&&['IN_PROGRESS','UNCERTAIN'].includes(item.state)&&this.queue.deviceState(lease.serial).lease?.token===lease.token){
    new UploadRecovery(this.service.store).interrupted(item);this.queue.fail(lease,error);
   }
  }).immediate();return true;
 }
 private async publish(lease:AndroidLease){const recovery=new UploadRecovery(this.service.store);let prefetch:{handoff:ReturnType<PackageHandoffs['read']>;result:Promise<{receipt:DeliveryReceipt}|{error:unknown}>}|undefined;try{await this.coordinator.withPhone(lease.serial,async(phone,renewExpired)=>{
  let retrying=false,neutralRecovery=false,stage:UploadRecoveryStage='account-entry';const checkRetry=()=>{const policy=this.queue.policy().value,device=this.queue.devices().find(d=>d.value.serial===lease.serial);if(retrying&&((!neutralRecovery&&!recovery.policy().value.enabled)||!policy.enabled||!policy.publishingEnabled||device?.value.paused!==false||this.closing))throw Error('การลองซ้ำหยุดแล้ว · ตรวจสถานะก่อนทำต่อ');};
  for(;;){this.queue.assertLease(lease);checkRetry();try{
  if(recovery.attempt(lease.packageId)?.resumePending){stage='screen-recovery';await phone.restart();recovery.resumed(this.queue.item(lease.packageId)!);}
  stage='account-entry';uploadExecutionStarted(this.service.store.db,this.queue.item(lease.packageId)!);if(!neutralRecovery){const item=this.queue.item(lease.packageId)!,attempt=recovery.attempt(item.packageId);if(attempt?.disposition==='retrying'&&attempt.retries>0)uploadRetryInvocation(this.service.store.db,item,attempt.retries);}const profileBudget:ProfilePromptBudget={dismissed:false},handoff=this.handoffs.read(lease.packageId),pkg=handoff.package,target=handoff.binding,inspection=await inspectAndroid(this.coordinator.adb,lease.serial);if(!inspection.shopee.version)throw Error('Shopee version unavailable');if(!this.queue.switchingReady(lease.serial,inspection.shopee.version))throw Error('ทดสอบสลับบัญชีจริงบน Shopee เวอร์ชันปัจจุบันก่อนโพสต์');await selectAccount(phone,target.accountId,profileBudget);
  stage='media-transfer';let delivery:DeliveryReceipt;if(prefetch){const pending=prefetch;prefetch=undefined;const result=await pending.result;this.queue.assertLease(lease);if(JSON.stringify(pending.handoff)!==JSON.stringify(handoff))throw Error('Preloaded handoff changed');if('error' in result)throw result.error;delivery=result.receipt;}else delivery=await this.transport.transfer(pkg,target);this.ledger(pkg.id).delivered(target,delivery);await this.coordinator.adb.forDevice(target.serial,['shell','am','broadcast','-a','android.intent.action.MEDIA_SCANNER_SCAN_FILE','-d','file://'+delivery.remotePath]);
  stage='compose';await this.publisher.prepare(phone,pkg,delivery,target,inspection.shopee.version,profileBudget);
  stage='pre-post';const finalDelivery=await this.transport.reconcile(pkg.id,target);if(!finalDelivery||finalDelivery.sha256!==pkg.video.sha256)throw Error('Final phone video hash conflict');
  checkRetry();const receipt=await this.publisher.send(phone,pkg,target,inspection.shopee.version,()=>{checkRetry();const checked=checkProductData(this.service.repos,this.service.getJob(pkg.jobId).product,undefined,undefined,{allowCoverSwap:true});if(!checked.observation)throw new ProductDataPending(checked.check.reason!);this.queue.refreshSubmissionData(lease,checked.observation.observationId,checked.observation.observedAt);const attemptId=randomUUID();this.queue.beginSubmission(lease,attemptId,()=>this.ledger(pkg.id).beginPublishing(pkg.id,attemptId),new Date().toISOString(),galleryPolicy(this.service.store).value.afterPost);return attemptId;});
  this.ledger(pkg.id,true).submitted(receipt);this.service.store.db.transaction(()=>{this.queue.sent(receipt);recovery.succeeded(this.queue.item(pkg.id)!);}).immediate();await this.cleanupSubmitted(pkg.id,true);return;
  }catch(e){if(prefetch){await prefetch.result;prefetch=undefined;}const error=e instanceof Error?e.message:'Upload interrupted';let item=this.queue.item(lease.packageId);const policy=this.queue.policy().value,device=this.queue.devices().find(d=>d.value.serial===lease.serial);
   if(!item)throw e;
   if(this.deferShutdown(lease,error))return;
   if(!(e instanceof PostSubmissionUncertainError)&&item.state==='UNCERTAIN'&&!this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published')").get(item.packageId))item=this.queue.rejectUnacknowledgedSubmission(lease,error);
    try{await this.publisher.recordFailure(phone,item.packageId,stage,e);}catch{this.notify('upload-diagnostic-'+item.packageId,'ไม่สามารถบันทึกหลักฐานข้อผิดพลาดโทรศัพท์ได้');}
   const failure=e instanceof ProductImportFailure||e instanceof PrePostUploadFailure?e:new PrePostUploadFailure(item.packageId,item.serial,stage,e);
    const noteRecoveryFailure=async(cause:unknown)=>{recovery.noteRecoveryFailure(item,cause);try{await this.publisher.recordFailure(phone,item.packageId,'screen-recovery',cause);}catch{this.notify('upload-diagnostic-'+item.packageId,'ไม่สามารถบันทึกหลักฐานข้อผิดพลาดโทรศัพท์ได้');}};
    const restartAfterFailure=async(neutral=false)=>{retrying=true;neutralRecovery=neutral;stage='screen-recovery';const guard=()=>{this.queue.assertLease(lease);checkRetry();if(!recovery.knownUnsent(this.queue.item(lease.packageId)!))throw Error('งานอาจส่งแล้ว · ตรวจผลเดิมก่อนกู้คืน');};guard();
     try{await phone.restart();}catch(cause){if(!isExpiredAppiumSession(cause)||!renewExpired)throw cause;guard();phone=await renewExpired(cause);guard();await phone.restart();}guard();};
   if(!this.closing&&policy.enabled&&policy.publishingEnabled&&device?.value.paused===false&&recovery.reserveRetry(item,failure)){
     try{await restartAfterFailure();continue;}catch(cause){if(this.deferShutdown(lease,error))return;await noteRecoveryFailure(cause);if(this.deferShutdown(lease,error))return;const controls=this.queue.policy().value,current=this.queue.devices().find(d=>d.value.serial===lease.serial);if(!recovery.policy().value.enabled||!controls.enabled||!controls.publishingEnabled||current?.value.paused!==false){this.queue.fail(lease,error);return;}
     // A failed restart/screen recovery is still the configured retry for this
     // logical product. Finalize it through the same per-phone counter instead
     // of escaping to the generic safety catch and pausing the phone early.
     const result=this.service.store.db.transaction(()=>{const latest=this.queue.item(lease.packageId)!;const result=recovery.exhausted(latest,failure);if(!result.skip)throw Error('สถานะกู้คืนเปลี่ยนแล้ว · ตรวจเครื่องก่อนทำต่อ');this.queue.fail(lease,cause instanceof Error?cause.message:error);if(result.newHold){const latestDevice=this.queue.devices().find(d=>d.value.serial===lease.serial)!;const paused=this.queue.putDevice(latestDevice.revision,{...latestDevice.value,paused:true});recovery.markPause(lease.serial,paused.revision);}return result;}).immediate();
     this.notify('recovery-skip-'+item.packageId,'ลองอัปโหลด '+recovery.attempt(item.packageId)!.retries+'/'+recovery.attempt(item.packageId)!.maxRetries+' ครั้ง · ข้ามงานนี้แล้ว · '+error);if(result.newHold)this.notify('recovery-hold-'+lease.serial+'-'+recovery.phone(lease.serial).revision,'พักเฉพาะโทรศัพท์ '+device.value.name+' · สินค้าผิดพลาดติดต่อกันครบเกณฑ์ · เครื่องอื่นและการผลิตทำงานต่อ');return;
    }
   }
   if(!this.closing&&policy.enabled&&policy.publishingEnabled&&device?.value.paused===false&&recovery.canSkip(item,failure)){
     // The retry budget is exhausted. Record the stuck screen above, close and
     // reopen Shopee once, then finalize so the next package starts cleanly.
     try{await restartAfterFailure();}catch(cause){await noteRecoveryFailure(cause);}
    if(this.deferShutdown(lease,error))return;
    const result=this.service.store.db.transaction(()=>{const current=this.queue.item(lease.packageId)!;const result=recovery.exhausted(current,failure);if(!result.skip)throw Error('สถานะกู้คืนเปลี่ยนแล้ว · ตรวจเครื่องก่อนทำต่อ');this.queue.fail(lease,error);if(result.newHold){const latest=this.queue.devices().find(d=>d.value.serial===lease.serial)!;const paused=this.queue.putDevice(latest.revision,{...latest.value,paused:true});recovery.markPause(lease.serial,paused.revision);}return result;}).immediate();
    this.notify('recovery-skip-'+item.packageId,'ลองอัปโหลด '+recovery.attempt(item.packageId)!.retries+'/'+recovery.attempt(item.packageId)!.maxRetries+' ครั้ง · ข้ามงานนี้แล้ว · '+error);
    if(result.newHold)this.notify('recovery-hold-'+lease.serial+'-'+recovery.phone(lease.serial).revision,'พักเฉพาะโทรศัพท์ '+device.value.name+' · สินค้าผิดพลาดติดต่อกันครบเกณฑ์ · เครื่องอื่นและการผลิตทำงานต่อ');
    return;
   }
   throw e;
  }}

 },lease,async()=>{
  const item=this.queue.assertLease(lease),policy=this.queue.policy().value,device=this.queue.devices().find(d=>d.value.serial===lease.serial);
  if(this.closing||!policy.enabled||!policy.publishingEnabled||device?.value.paused!==false||!recovery.knownUnsent(item)||recovery.attempt(item.packageId)?.resumePending)return;
  let handoff:ReturnType<PackageHandoffs['read']>;try{handoff=this.handoffs.read(lease.packageId);}catch{return;}
  const result=this.transport.transfer(handoff.package,handoff.binding).then(receipt=>({receipt}),error=>({error}));prefetch={handoff,result};await result;
 });}catch(e){let item=this.queue.item(lease.packageId);const error=e instanceof Error?e.message:String(e),controls=this.queue.policy().value,device=this.queue.devices().find(d=>d.value.serial===lease.serial);
  if(this.deferShutdown(lease,error))return;
  if(!(e instanceof PostSubmissionUncertainError)&&item?.state==='UNCERTAIN'&&!this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published')").get(item.packageId)&&this.queue.deviceState(lease.serial).lease)item=this.queue.rejectUnacknowledgedSubmission(lease,error);
  if(item&&recovery.knownUnsent(item)&&recovery.policy().value.enabled&&controls.enabled&&controls.publishingEnabled&&device?.value.paused===false){const failure=new PrePostUploadFailure(item.packageId,item.serial,'account-entry',e);
   if(recovery.reserveRetry(item,failure)){this.queue.fail(lease,error);this.queue.resumeReservedRetry(lease.serial);return;}
   if(recovery.canSkip(item,failure)){const result=this.service.store.db.transaction(()=>{const current=this.queue.item(lease.packageId)!,result=recovery.exhausted(current,failure);if(!result.skip)throw Error('สถานะกู้คืนเปลี่ยนแล้ว · ตรวจเครื่องก่อนทำต่อ');this.queue.fail(lease,error);if(result.newHold){const latest=this.queue.devices().find(d=>d.value.serial===lease.serial)!;const paused=this.queue.putDevice(latest.revision,{...latest.value,paused:true});recovery.markPause(lease.serial,paused.revision);}return result;}).immediate();this.notify('recovery-skip-'+item.packageId,'ลองอัปโหลด '+recovery.attempt(item.packageId)!.retries+'/'+recovery.attempt(item.packageId)!.maxRetries+' ครั้ง · ข้ามงานนี้แล้ว · '+error);if(result.newHold)this.notify('recovery-hold-'+lease.serial+'-'+recovery.phone(lease.serial).revision,'พักเฉพาะโทรศัพท์ '+device.value.name+' · สินค้าผิดพลาดติดต่อกันครบเกณฑ์ · เครื่องอื่นและการผลิตทำงานต่อ');return;}
  }
  if(item)recovery.manual(item,e);if(item&&['IN_PROGRESS','UNCERTAIN'].includes(item.state)&&this.queue.deviceState(lease.serial).lease)this.queue.fail(lease,error);if(item?.state==='VERIFIED')this.notify('cleanup-'+item.packageId,'โพสต์ยืนยันแล้ว แต่ยังต้องลบสำเนามือถือ: '+error);else this.notify('post-'+lease.packageId,error);const d=this.queue.devices().find(d=>d.value.serial===lease.serial);if(d&&!d.value.paused)this.queue.putDevice(d.revision,{...d.value,paused:true});}
 }
 async reconcile(id:string,ownedWorker=false,automaticCleanup=false){const item=this.queue.item(id);if(!item)throw Error('Queue item missing');if(!ownedWorker&&this.workers.has(item.serial))throw Error('โทรศัพท์กำลังทำงาน');const submitted=this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind='submitted'").get(id) as {json:string}|undefined;if(submitted&&['SENT','UNCERTAIN'].includes(item.state)&&!this.service.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='published'").get(id)){const receipt=JSON.parse(submitted.json) as SubmissionReceipt;this.ledger(id,true).reconcile();this.queue.sent(receipt);await this.cleanupSubmitted(id);return;}const lease=this.queue.claimReconciliation(id);try{await this.coordinator.withPhone(item.serial,async phone=>{const h=this.handoffs.readForReconciliation(id);const row=this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind='published'").get(id) as {json:string}|undefined;let proof:PublicationReceipt;if(row){proof=JSON.parse(row.json) as PublicationReceipt;this.ledger(id,true).reconcile();}else{await selectAccount(phone,h.binding.accountId);proof=await this.publisher.verify(phone,h.package,h.binding);this.ledger(id,true).published(proof);}const cleanup=!automaticCleanup||galleryPolicy(this.service.store).value.afterPost;this.service.store.db.transaction(()=>{this.service.store.cache('android-gallery:auto-cleanup:'+id,automaticCleanup);this.queue.verified(lease,proof,new Date().toISOString(),cleanup);}).immediate();if(!cleanup)return;await this.transport.cleanupVerified(h.package,h.binding,proof,p=>this.committed(p),()=>!automaticCleanup||galleryPolicy(this.service.store).value.afterPost);this.queue.cleanupComplete(id,proof);},lease);}catch(e){if(this.queue.deviceState(item.serial).lease){if(this.queue.item(id)?.state==='VERIFIED')this.queue.deferCleanup(lease,(e as Error).message);else this.queue.fail(lease,(e as Error).message);}if(automaticCleanup&&!galleryPolicy(this.service.store).value.afterPost)return;throw e;}}
 private async cleanupSubmitted(id:string,phoneOwned=false):Promise<void>{
  const item=this.queue.item(id),enabled=()=>galleryPolicy(this.service.store).value.afterPost&&!this.closing&&this.queue.devices().find(d=>d.value.serial===item?.serial)?.value.paused===false;
  if(!item?.cleanupAfterSubmission||item.state!=='SENT'||item.cleanup!=='PENDING'||!enabled())return;
  let receipt:SubmissionReceipt|undefined;
  try{
   const row=this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind='submitted'").get(id) as {json:string}|undefined;if(!row)throw Error('Acknowledged submission receipt missing');receipt=JSON.parse(row.json) as SubmissionReceipt;
   const proof=receipt,h=this.handoffs.readForReconciliation(id),committed=(r:SubmissionReceipt)=>{const current=this.handoffs.readForReconciliation(id);const queued=this.queue.item(id);return queued?.cleanupAfterSubmission===true&&queued.cleanup==='PENDING'&&current.sourceHash===h.sourceHash&&JSON.stringify(current.binding)===JSON.stringify(h.binding)&&this.queue.hasSubmittedReceipt(r);};
   const cleanup=async()=>{await this.transport.cleanupSubmitted(h.package,h.binding,proof,committed,enabled);this.queue.submittedCleanupComplete(proof);};
   if(phoneOwned)await cleanup();else await this.coordinator.withPhone(item.serial,cleanup);
  }catch(e){
   // A completed Post must never fall back into the upload retry/pause path because copy deletion failed.
   if(!enabled())return;const error=e instanceof Error?e.message:'Phone copy cleanup interrupted';
   try{if(receipt&&this.queue.hasSubmittedReceipt(receipt))this.queue.deferSubmittedCleanup(receipt,error);this.notify('submission-cleanup-'+id,'ส่งอัปโหลดสำเร็จแล้ว แต่ยังต้องลบสำเนามือถือ: '+error);}catch{/* Keep the committed SENT receipt authoritative even if a cleanup notice fails. */}
  }
 }
 private async cleanup(id:string){const automatic=this.service.store.cached<boolean>('android-gallery:auto-cleanup:'+id)===true;if(automatic&&!galleryPolicy(this.service.store).value.afterPost)return;const proofRows=this.service.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind='published'").all(id) as {json:string}[],proof=proofRows[0]?JSON.parse(proofRows[0].json) as PublicationReceipt:null;if(!proof)throw Error('Cleanup receipt missing');const h=this.handoffs.readForReconciliation(id);await this.coordinator.withPhone(h.binding.serial,async()=>{await this.transport.cleanupVerified(h.package,h.binding,proof,p=>this.committed(p),()=>!automatic||galleryPolicy(this.service.store).value.afterPost);this.queue.cleanupComplete(id,proof);});}
 async stop(){this.closing=true;await Promise.allSettled([...this.workers.values()]);}
}
export async function resolveShopeeLink(raw:string,fetcher:typeof fetch=fetch):Promise<string>{let url=new URL(raw);const deadline=Date.now()+20000;
 for(let i=0;i<6;i++){if(url.protocol!=='https:'||url.username||url.password||url.port||!['shopee.co.th','www.shopee.co.th','s.shopee.co.th','sv.shopee.co.th','th.shp.ee','shopee.com','www.shopee.com'].includes(url.hostname))throw Error('Unknown Shopee share URL');
  if(Date.now()>=deadline)throw Error('Share URL verification timed out');let r:Response|undefined;for(let attempt=0;attempt<2;attempt++){try{r=await fetcher(url,{redirect:'manual',signal:AbortSignal.timeout(Math.max(1,Math.min(10000,deadline-Date.now())))});break;}catch(error){if(attempt||Date.now()>=deadline)throw error;}}if(!r)throw Error('Share URL unavailable');await r.body?.cancel();const location=r.headers.get('location');if(r.status>=300&&r.status<400&&location){url=new URL(location,url);continue;}if(!r.ok)throw Error('Share URL verification failed: '+r.status);return url.href;
 }throw Error('Share URL redirect limit');}

export class AndroidPublisher {
 private links=new Map<string,{id:string;url:string}>();
 private attachments=new Map<string,NativeAttachmentProof>();
 constructor(readonly evidenceRoot:string){}
 async recordFailure(phone:AppiumSession,id:string,stage:UploadRecoveryStage,error:unknown){
  let evidence:string[]=[];let screenError:string|null=null;
  if(error instanceof PhoneNavigationError&&error.snapshot)evidence=this.evidence(id,'navigation-failure',error.snapshot);
  else try{evidence=this.evidence(id,'failure-screen',await phone.snapshot());}catch(cause){screenError=cause instanceof Error?cause.message:String(cause);}
  const details=error instanceof AppiumCommandError||error instanceof AppiumTransportError?{message:error.message,code:error.code,...(error instanceof AppiumCommandError?{status:error.status}:{}),operation:error.operation,elapsedMs:error.elapsedMs,idleMs:error.idleMs}:{message:error instanceof Error?error.message:String(error)};
  atomicJson(join(this.evidenceRoot,id,'failure-'+Date.now()+'-'+randomUUID()+'.json'),{schemaVersion:1,at:new Date().toISOString(),stage,...details,evidence,screenError});
 }
 private baselineFile(pkg:ContentPackage){return join(this.evidenceRoot,pkg.id,'baseline.json');}
 private readBaseline(pkg:ContentPackage,target:DeviceBinding){const b=JSON.parse(readFileSync(this.baselineFile(pkg),'utf8')) as PostBaseline;if(b.packageHash!==hash(JSON.stringify(pkg))||b.serial!==target.serial||b.accountId!==target.accountId||b.complete!==true||!Array.isArray(b.postIds))throw Error('Publication baseline identity conflict');return b;}
 cleanupPrepared(packageId:string,attemptId:string|null):boolean{if(!attemptId||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(packageId))return false;try{const b=JSON.parse(readFileSync(join(this.evidenceRoot,packageId,'baseline.json'),'utf8')) as PostBaseline;return b.complete===true&&!!b.intentAt&&Number.isFinite(Date.parse(b.intentAt))&&b.cleanupAttemptId===attemptId;}catch{return false;}}
 async prepareCleanupBaseline(phone:AppiumSession,pkg:ContentPackage,target:DeviceBinding,budget:ProfilePromptBudget={dismissed:false}):Promise<void>{if(existsSync(this.baselineFile(pkg))&&this.readBaseline(pkg,target).intentAt)throw Error('Existing publication intent must be inspected');await this.videoProfile(phone,target,budget);await this.baseline(phone,pkg,target);}
 private evidence(id:string,phase:string,snapshot:PhoneSnapshot):string[]{const folder=join(this.evidenceRoot,id);mkdirSync(folder,{recursive:true});const key=phase+'-'+hash(Buffer.concat([snapshot.png,Buffer.from(snapshot.xml)])).slice(0,12),paths=[join(folder,key+'.png'),join(folder,key+'.xml')];for(const [index,bytes] of [snapshot.png,Buffer.from(snapshot.xml)].entries()){const path=paths[index]!;if(existsSync(path)){if(!readFileSync(path).equals(bytes))throw Error('Publication evidence changed');}else writeFileSync(path,bytes,{flag:'wx'});}return paths;}
 private async snapshot(phone:AppiumSession,observe?:(s:PhoneSnapshot)=>void){const s=await phone.snapshot();observe?.(s);requireSafeScreen(s);return s;}
 private async wait(phone:AppiumSession,predicate:(n:ScreenNode[])=>boolean,max=8,budget?:ProfilePromptBudget,observe?:(s:PhoneSnapshot)=>void):Promise<PhoneSnapshot>{for(let i=0;i<Math.ceil(max*400/300);i++){if(budget||observe){let s=await this.snapshot(phone,observe);if(budget)s=await profileSnapshot(phone,s,budget);if(predicate(requireSafeScreen(s)))return s;}else{const xml=await phone.source();if(predicate(requireSafeScreen({xml,png:Buffer.alloc(0)}))){const s=await this.snapshot(phone);if(predicate(requireSafeScreen(s)))return s;}}await new Promise(r=>setTimeout(r,300));}throw Error('Phone did not reach verified screen');}
 async videoProfile(phone:AppiumSession,target:DeviceBinding,budget:ProfilePromptBudget={dismissed:false}){await selectAccount(phone,target.accountId,budget);let n=requireSafeScreen(await this.snapshot(phone));
  if(!isVideoAccountProfile(n,target.accountId)){if(!n.some(v=>v.description==='tab_bar_button_video_and_live'||v.description==='click me page icon')){try{n=requireSafeScreen(await this.wait(phone,x=>isVideoAccountProfile(x,target.accountId)||x.some(v=>v.description==='tab_bar_button_video_and_live'||v.description==='click me page icon'),6,budget));}catch{}}if(!isVideoAccountProfile(n,target.accountId)){if(!n.some(v=>v.description==='click me page icon')){const video=n.find(v=>v.description==='tab_bar_button_video_and_live');if(!video)throw Error('Open Shopee video navigation before publishing');await tapNode(phone,video);n=requireSafeScreen(await this.wait(phone,x=>x.some(v=>v.description==='click me page icon'),8,budget));}await tapNode(phone,oneNode(n,v=>v.description==='click me page icon'));n=await waitVideoAccountProfile(phone,target.accountId,budget);}}
  if(!isVideoAccountProfile(n,target.accountId))throw Error('Video profile account conflict');
 }
 private async openProfilePost(phone:AppiumSession,target:DeviceBinding,budget:ProfilePromptBudget={dismissed:false}){await this.videoProfile(phone,target,budget);const n=requireSafeScreen(await this.snapshot(phone));if(!isVideoAccountProfile(n,target.accountId))throw Error('Open the bound account profile before + Post video');await tapNode(phone,oneNode(n,v=>v.description==='click to post video'));}
 async copyPostId(phone:AppiumSession){let n=requireSafeScreen(await this.snapshot(phone));await phone.setClipboard('sniper-pending-'+randomUUID());await tapNode(phone,oneNode(n,v=>v.description==='click video share icon'));n=requireSafeScreen(await this.wait(phone,x=>x.some(v=>v.text==='คัดลอกลิงก์')));await tapNode(phone,oneNode(n,v=>v.text==='คัดลอกลิงก์'));const raw=await phone.clipboard(),known=this.links.get(raw);if(known)return known;const url=await resolveShopeeLink(raw),id=postIdentity(url),result={id,url};if(this.links.size<10000)this.links.set(raw,result);return result;}
 private async baseline(phone:AppiumSession,pkg:ContentPackage,target:DeviceBinding){this.links.clear();const postIds=new Set<string>();let complete=false,finalViewport=false,bottomVotes=0,priorViewport='';
  const profile=(n:ScreenNode[])=>n.some(v=>v.text==='ชื่อผู้ใช้: '+target.accountId)||['click to get back','click to share','click to see more options'].every(desc=>n.some(v=>v.description===desc))&&n.some(v=>/^click video \d+$/.test(v.description))&&!n.some(v=>v.text==='@'+target.accountId);
  const deadline=Date.now()+840000;const withinBudget=()=>{if(Date.now()>=deadline)throw Error('ประวัติโพสต์ยังตรวจไม่ครบภายในเวลา ยังไม่อนุญาตให้โพสต์');};while(await phone.scroll('up'))withinBudget();
  if(!requireSafeScreen(await this.snapshot(phone)).some(v=>v.text==='ชื่อผู้ใช้: '+target.accountId))throw Error('Baseline account conflict');
  for(let page=0;;page++){withinBudget();if(finalViewport)await new Promise(r=>setTimeout(r,1500));const observed=await this.snapshot(phone),n=requireSafeScreen(observed);if(!profile(n))throw Error('Baseline profile screen conflict');if(finalViewport&&/class="android.widget.ProgressBar"|resource-id="[^"]*(?:loading|load_more|progress)[^"]*"/i.test(observed.xml))throw Error('ประวัติโพสต์ยังโหลดไม่เสร็จ ไม่อนุญาตให้โพสต์');const cards=n.filter(v=>/^click video \d+$/.test(v.description));
   const viewport=JSON.stringify(cards.map(c=>[c.description,c.bounds])),pageIds=new Set<string>(),priorCount=postIds.size;for(const card of cards){withinBudget();const current=requireSafeScreen(await this.snapshot(phone)),actual=oneNode(current,v=>v.description===card.description&&v.bounds===card.bounds);await phone.tap(...postCardPoint(current,actual));await this.wait(phone,x=>x.some(v=>v.text==='@'+target.accountId));const id=(await this.copyPostId(phone)).id;if(pageIds.has(id))throw Error('Post card or clipboard identity repeated in one viewport');pageIds.add(id);postIds.add(id);await phone.back();await this.wait(phone,profile);}if(page>0&&!finalViewport&&postIds.size===priorCount&&viewport===priorViewport)throw Error('Post history scroll position did not advance');priorViewport=viewport;
   if(!cards.length){if(!n.some(v=>['ไม่มีโพสต์','ยังไม่มีวิดีโอ','No posts yet'].includes(v.text)))throw Error('Post history viewport is empty or not loaded');complete=true;break;}
   if(finalViewport){const settled=requireSafeScreen(await this.snapshot(phone));if(!profile(settled))throw Error('Baseline final profile conflict');if(JSON.stringify(settled.filter(v=>/^click video \d+$/.test(v.description)).map(c=>[c.description,c.bounds]))!==viewport){bottomVotes=0;continue;}if(!await phone.scroll('down')){if(++bottomVotes>=3){complete=true;break;}continue;}bottomVotes=0;finalViewport=false;continue;}finalViewport=!await phone.scroll('down');
  }
  if(!complete)throw Error('Incomplete post history baseline');while(await phone.scroll('up'))withinBudget();
  const baseline:PostBaseline={packageHash:hash(JSON.stringify(pkg)),serial:target.serial,accountId:target.accountId,sessionId:phone.id,postIds:[...postIds],complete:true,preparedAt:new Date().toISOString(),intentAt:null};atomicJson(this.baselineFile(pkg),baseline);
 }
 private async productShare(phone:AppiumSession){let n=requireSafeScreen(await this.wait(phone,x=>x.some(v=>v.id.endsWith('/action_share')||v.description==='share'||v.text==='แชร์เพื่อสร้างรายได้')));if(n.some(v=>v.text==='คัดลอกลิงก์'))throw Error('Product share menu was already open');await phone.setClipboard('sniper-product-pending-'+randomUUID());await tapNode(phone,oneNode(n,v=>v.id.endsWith('/action_share')||v.description==='share'||v.text==='แชร์เพื่อสร้างรายได้'));n=requireSafeScreen(await this.wait(phone,x=>x.some(v=>v.text==='คัดลอกลิงก์')));await tapNode(phone,oneNode(n,v=>v.text==='คัดลอกลิงก์'));const raw=await phone.clipboard();for(let settled=0;settled<3;settled++){n=requireSafeScreen(await this.snapshot(phone));if(!n.some(v=>v.text==='คัดลอกลิงก์'))break;if(settled<2){await new Promise(r=>setTimeout(r,400));continue;}if(n.some(v=>v.text==='แชร์เพื่อรับค่าคอมมิชชั่น'))await tapNode(phone,oneNode(n,v=>v.id==='AN_ShareDrawer_ClosePng_Img'));else if(n.some(v=>v.id.endsWith('/action_share')||v.description==='share')&&!n.some(v=>v.text==='แชร์เพื่อสร้างรายได้'))await phone.back();else throw Error('Product share close control unmapped');await this.wait(phone,x=>!x.some(v=>v.text==='คัดลอกลิงก์')&&x.some(v=>v.id.endsWith('/action_share')||v.description==='share'||v.text==='แชร์เพื่อสร้างรายได้'));}return resolveShopeeLink(raw);}
 private async verifyAttachedProduct(phone:AppiumSession,pkg:ContentPackage,target:DeviceBinding,version:string){try{const proof=this.attachments.get(pkg.id);assertNativeAttachment(proof,pkg,target,phone.device.serial,phone.id,version);const compose=await this.snapshot(phone);assertCompose(compose,pkg,version);await tapNode(phone,oneNode(requireSafeScreen(compose),v=>v.id.endsWith('/rl_product_item')));const modal=await this.wait(phone,n=>n.some(v=>v.text==='แก้ไขข้อมูลสินค้า')),n=requireSafeScreen(modal);oneNode(n,v=>v.text==='เสร็จสิ้น');const evidence=this.evidence(pkg.id,'attached-original-title',modal);await phone.back();const restored=await this.wait(phone,n=>n.some(v=>v.id.endsWith('/btn_post')));assertCompose(restored,pkg,version);assertNativeAttachment(proof,pkg,target,phone.device.serial,phone.id,version);return [...proof.evidence,...evidence];}catch(error){this.attachments.delete(pkg.id);throw error;}}
 async prepare(phone:AppiumSession,pkg:ContentPackage,delivery:DeliveryReceipt,target:DeviceBinding,version:string,budget:ProfilePromptBudget={dismissed:false}):Promise<string[]>{
  this.attachments.delete(pkg.id);try{
   if(pkg.product.url!==`https://shopee.co.th/product/${pkg.product.shopId}/${pkg.product.itemId}`)throw Error('Product numeric URL conflict');await this.openProfilePost(phone,target,budget);let n:ScreenNode[];
  n=requireSafeScreen(await this.wait(phone,x=>x.some(v=>v.id.endsWith('/ll_gallery_entrance')||v.id.endsWith('/tv_pick_title'))));if(n.some(v=>v.id.endsWith('/ll_gallery_entrance'))){await new Promise(r=>setTimeout(r,400));n=requireSafeScreen(await this.snapshot(phone));await tapNode(phone,oneNode(n,v=>v.id.endsWith('/ll_gallery_entrance')));}
  n=requireSafeScreen(await this.wait(phone,x=>x.some(v=>v.id.endsWith('/tv_pick_title'))));await phone.click(byId('lyt_pick_title'));const album=basename(dirname(delivery.remotePath));
  for(let i=0;i<8;i++){n=requireSafeScreen(await this.snapshot(phone));if(n.some(v=>v.text===album&&v.id.endsWith('/tv_folder_name')))break;await phone.scroll('down');}
  await phone.click('//*[@text='+xpathLiteral(album)+']');
  n=requireSafeScreen(await this.wait(phone,x=>x.some(v=>v.id.endsWith('/tv_pick_title')&&v.text===album)));
  const choices=n.filter(v=>v.id.endsWith('/ll_check'));if(choices.length!==1)throw Error('Owned video album must contain exactly one file');
  if(oneNode(n,v=>v.id.endsWith('/tv_duration')).text!=='00:10')throw Error('Picked media duration conflict');await tapNode(phone,choices[0]!);
  n=requireSafeScreen(await this.snapshot(phone));await tapNode(phone,selectedVideoNext(n));
  await this.wait(phone,x=>x.some(v=>v.id.endsWith('/tv_compress')));await phone.click(byId('tv_compress'));
  await this.wait(phone,x=>x.some(v=>v.id.endsWith('/et_caption')));await phone.type(byId('et_caption'),pkg.caption);await dismissCaptionEditor(phone,version,pkg.caption);
  return await this.attachProduct(phone,pkg,target,version);
  }catch(error){this.attachments.delete(pkg.id);throw error;}
 }
 private async attachProduct(phone:AppiumSession,pkg:ContentPackage,target:DeviceBinding,version:string):Promise<string[]>{
  let n=requireSafeScreen(await this.snapshot(phone));if(composeCaption(await this.snapshot(phone))!==pkg.caption||n.some(v=>v.id.endsWith('/rl_product_item')))throw Error('Product attachment starting compose conflict');oneNode(n,v=>v.id.endsWith('/tv_add_product_title')&&v.text==='เพิ่มสินค้า');await tapNode(phone,oneNode(n,v=>v.id.endsWith('/ll_add_product_symbol')));
  let link=await this.wait(phone,isAddProductLinkReady);
  // This icon is not exposed by the app's accessibility tree. Guard the evidenced layout before its single tap.
  if(!isAddProductLinkReady(requireSafeScreen(link)))throw Error('Product link icon layout unmapped');await phone.tap(665,112);
  await this.wait(phone,x=>x.some(v=>v.text==='กรอกลิงก์สินค้า'));const imported=await this.importProductRow(phone,pkg);link=imported.snapshot;n=requireSafeScreen(link);const evidence=imported.evidence;await this.selectFirstImportedProduct(phone,n,pkg.product.title);n=requireSafeScreen(await this.wait(phone,x=>x.filter(v=>/^เพิ่ม\s*\(1\)$/.test(v.text)).length===1));await tapNode(phone,oneNode(n,v=>/^เพิ่ม\s*\(1\)$/.test(v.text)));const compose=await this.finishCompose(phone,pkg,version);return [...evidence,...this.evidence(pkg.id,'ready-to-send',compose)];
 }
 private async finishCompose(phone:AppiumSession,pkg:ContentPackage,version:string){const compose=await configureComposePreferences(phone,await this.wait(phone,x=>x.some(v=>v.id.endsWith('/btn_post'))),version);assertCompose(compose,pkg,version);return compose;}
 private simplePreflight(snapshot:PhoneSnapshot,pkg:ContentPackage,target:DeviceBinding,serial:string,version:string){if(serial!==target.serial||pkg.channelId!==target.channelId||pkg.target.deviceId!==target.serial||pkg.target.accountId!==target.accountId)throw Error('Submission target conflict');assertCompose(snapshot,pkg,version);}
 async send(phone:AppiumSession,pkg:ContentPackage,target:DeviceBinding,version:string,beforeSubmit:()=>string):Promise<SubmissionReceipt>{const snapshot=await this.snapshot(phone);this.simplePreflight(snapshot,pkg,target,phone.device.serial,version);const evidence=this.evidence(pkg.id,'post-command',snapshot),attemptId=beforeSubmit();if(!attemptId)throw Error('Submission intent missing');await phone.click(byId('btn_post'));for(let i=0;;i++){let post:PhoneSnapshot|undefined;try{post=await this.snapshot(phone);}catch(cause){if(i>=15)throw new PostSubmissionUncertainError('หน้าสร้างโพสต์ยังเปิดอยู่หลังกดโพสต์ · ผลบน Shopee ยังไม่ทราบ จึงไม่ส่งซ้ำ',cause);}if(post&&!nodes(post.xml).some(v=>v.id.endsWith('/et_caption')||v.id.endsWith('/btn_post')))break;if(i>=15)throw new PostSubmissionUncertainError('หน้าสร้างโพสต์ยังเปิดอยู่หลังกดโพสต์ · ผลบน Shopee ยังไม่ทราบ จึงไม่ส่งซ้ำ');await new Promise(r=>setTimeout(r,300));}return {publicationKey:pkg.publicationKey,packageId:pkg.id,channelId:pkg.channelId,accountId:target.accountId,serial:target.serial,shopId:pkg.product.shopId,itemId:pkg.product.itemId,attemptId,status:'SENT',sentAt:new Date().toISOString(),evidence};}
 private async selectFirstImportedProduct(phone:AppiumSession,n:ScreenNode[],title:string){const top=importedProductSelection(n,title);if(top.checked!=='true'&&top.selected!=='true')await tapNode(phone,top);}
 private async importProductRow(phone:AppiumSession,pkg:ContentPackage){
  let last:PhoneSnapshot|undefined;const observe=(s:PhoneSnapshot)=>{last=s;};
  try{
   let initial=await this.snapshot(phone,observe);const initialNodes=requireSafeScreen(initial);
   if(!initialNodes.some(v=>v.text.trim()===IMPORT_HINT)){
    // Shopee may retain the prior link; clear only its mapped input, never reuse its result.
    oneNode(initialNodes,v=>v.text==='กรอกลิงก์สินค้า');oneNode(initialNodes,v=>v.text==='เพิ่ม');
    const input=oneNode(initialNodes,v=>v.clickable==='true'&&/^https:\/\/(?:www\.)?shopee\.co\.th\/product\/\d+\/\d+\/?$/.test(v.text)),button=oneNode(initialNodes,v=>v.text==='นำเข้า'),list=oneNode(initialNodes,v=>v.text==='รายการสินค้า');
    oneNode(initialNodes,v=>v.text==='ลบทั้งหมด');if(bounds(input)[3]>=bounds(button)[1]||bounds(button)[3]>=bounds(list)[1])throw Error('Retained product link layout unmapped');
    await phone.click(byText('ลบทั้งหมด'));initial=await this.wait(phone,n=>n.some(v=>v.text.trim()===IMPORT_HINT),8,undefined,observe);
   }
   assertProductImportForm(requireSafeScreen(initial),pkg.product.title,true);
   await phone.type('//android.widget.EditText',pkg.product.url);const input=await this.snapshot(phone,observe);
   if(requireSafeScreen(input).filter(v=>v.text===pkg.product.url).length!==1)throw Error('Product URL input mismatch');
   const evidence=this.evidence(pkg.id,'numeric-source-input',input);await phone.click(byText('นำเข้า'));
   const result=await this.wait(phone,n=>!importIsLoading(last?.xml??'')&&n.some(v=>v.text.trim()===IMPORT_HINT)&&!n.some(v=>v.text===pkg.product.url)&&(()=>{try{importedProductSelection(n,pkg.product.title);return true;}catch{return false;}})(),20,undefined,observe);
   if(importIsLoading(result.xml))throw Error('Product import is not settled');
   importedProductSelection(requireSafeScreen(result),pkg.product.title);evidence.push(...this.evidence(pkg.id,'sole-imported-row',result));return {snapshot:result,evidence};
  }catch(original){
   let error=original;
   if(last&&original instanceof Error&&['Phone did not reach verified screen','Product import is not settled'].includes(original.message)){
    const kind=importFailureKind(last);if(kind&&phone.device?.serial)error=new ProductImportFailure(pkg.id,phone.device.serial,kind,original);
   }
   if(last){try{
    const snapshot=this.evidence(pkg.id,'import-failure',last);let predicates:unknown;
    try{const n=nodes(last.xml);let selectable=false;try{importedProductSelection(n,pkg.product.title);selectable=true;}catch{/* Diagnostic only. */}
     predicates={hintMatches:n.filter(v=>v.text.trim()===IMPORT_HINT).length,urlMatches:n.filter(v=>v.text===pkg.product.url).length,titleMatches:n.filter(v=>phoneTitleEquals(v.text,pkg.product.title)).length,selectableResult:selectable,recoveryKind:error instanceof ProductImportFailure?error.kind:null};
    }catch(classificationError){predicates={classificationError:classificationError instanceof Error?classificationError.message:String(classificationError)};}
    const record={schemaVersion:2,error:error instanceof Error?error.message:String(error),predicates,snapshot},file=snapshot[1]!.replace(/\.xml$/,'.diagnostic-v2.json'),bytes=JSON.stringify(record,null,2)+'\n';
    if(existsSync(file)){if(readFileSync(file,'utf8')!==bytes)throw Error('Import diagnostic evidence changed');}else writeFileSync(file,bytes,{flag:'wx'});
   }catch(evidenceError){throw new AggregateError([error,evidenceError],'Import failed and diagnostic evidence could not be preserved',{cause:error});}}
   throw error;
  }
 }

 private async finishImportedProduct(phone:AppiumSession,pkg:ContentPackage,target:DeviceBinding,version:string,proof:NativeAttachmentProof):Promise<string[]>{
  assertNativeAttachment(proof,pkg,target,phone.device.serial,phone.id,version);
  let n=requireSafeScreen(await this.snapshot(phone));await this.selectFirstImportedProduct(phone,n,pkg.product.title);
  n=requireSafeScreen(await this.snapshot(phone));const add=oneNode(n,v=>/^เพิ่ม\s*\(1\)$/.test(v.text));await tapNode(phone,add);
  const compose=await configureComposePreferences(phone,await this.wait(phone,x=>x.some(v=>v.id.endsWith('/btn_post'))),version);
  assertCompose(compose,pkg,version);proof.evidence.push(...this.evidence(pkg.id,'preflight',compose));this.attachments.set(pkg.id,proof);atomicJson(join(this.evidenceRoot,pkg.id,'attachment-'+proof.selectionOperation+'.json'),proof);
  return this.verifyAttachedProduct(phone,pkg,target,version);
 }
 async submit(phone:AppiumSession,pkg:ContentPackage,target:DeviceBinding,version:string,beforeSubmit:()=>void):Promise<PublicationReceipt>{
  try{await this.verifyAttachedProduct(phone,pkg,target,version);const snapshot=await this.snapshot(phone);assertCompose(snapshot,pkg,version);const baseline=this.readBaseline(pkg,target);if(baseline.sessionId!==phone.id||baseline.intentAt||Date.now()-Date.parse(baseline.preparedAt)>900000)throw Error('Publication session or baseline expired');beforeSubmit();atomicJson(this.baselineFile(pkg),{...baseline,intentAt:new Date().toISOString()});await phone.click(byId('btn_post'));return await this.verify(phone,pkg,target);}finally{this.attachments.delete(pkg.id);}
 }
 async verify(phone:AppiumSession,pkg:ContentPackage,target:DeviceBinding):Promise<PublicationReceipt>{
  const baseline=this.readBaseline(pkg,target);if(!baseline.intentAt)throw Error('No publication intent baseline');let initial=await this.snapshot(phone),first=requireSafeScreen(initial);if(first.some(v=>v.description==='click me page icon'))await tapNode(phone,oneNode(first,v=>v.description==='click me page icon'));
  let snapshot=await this.wait(phone,n=>n.some(v=>v.text==='ชื่อผู้ใช้: '+target.accountId),40),n=requireSafeScreen(snapshot);
  await tapNode(phone,oneNode(n,v=>v.description==='click video 0'));snapshot=await this.wait(phone,x=>x.some(v=>v.text==='@'+target.accountId));n=requireSafeScreen(snapshot);
  await tapNode(phone,oneNode(n,v=>v.description==='video caption content'));snapshot=await this.snapshot(phone);n=requireSafeScreen(snapshot);
  if(!n.some(v=>v.text===pkg.caption)||!n.some(v=>v.text==='@'+target.accountId)||!n.some(v=>v.text==='ครีเอเตอร์เพิ่มป้ายกำกับ AI'))throw Error('Published caption/account/AI proof unavailable');const evidence=this.evidence(pkg.id,'published',snapshot);
  const {id:postId,url:postUrl}=await this.copyPostId(phone);assertNewPost(postId,baseline);
  n=requireSafeScreen(await this.snapshot(phone));await tapNode(phone,oneNode(n,v=>v.description==='click video product icon'));snapshot=await this.wait(phone,x=>x.some(v=>v.text==='สินค้า (1)'));n=requireSafeScreen(snapshot);
  if(!n.some(v=>phoneTitle(v.text).endsWith(phoneTitle(pkg.product.title))))throw Error('Published basket product mismatch');evidence.push(...this.evidence(pkg.id,'basket',snapshot));
  await tapNode(phone,oneNode(n,v=>v.id==='list item panel'));n=requireSafeScreen(await this.wait(phone,x=>x.some(v=>v.id.endsWith('/action_share')||v.description==='share'||v.text==='แชร์เพื่อสร้างรายได้')));
  const productUrl=await this.productShare(phone);assertProductIdentity(productUrl,pkg.product.shopId,pkg.product.itemId);
  return {publicationKey:pkg.publicationKey,packageId:pkg.id,channelId:target.channelId,accountId:target.accountId,shopId:pkg.product.shopId,itemId:pkg.product.itemId,postId,postUrl,evidence,verifiedAt:new Date().toISOString()};
 }
}
