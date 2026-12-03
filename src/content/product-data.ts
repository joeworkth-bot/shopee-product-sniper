import type {Repositories,ObservationRecord} from '../storage/repositories.js';
import type {ContentJob} from './contracts.js';
import type {ContentService} from './service.js';
import {originalProductImageUrl} from './media.js';

/** Collapse whitespace/NBSP only; real wording or punctuation changes still trigger a safety block. */
export function normalizeProductTitle(value:string|null|undefined):string {
 return (value??'').replace(/[\u00A0\s]+/g,' ').trim();
}
/** Only known Shopee file identities may ignore CDN/resize/query differences. */
export function sameProductImage(a:string|null,b:string|null):boolean {
 if(a===b)return true;if(!a||!b)return false;
 const file=(value:string)=>{try{const u=new URL(originalProductImageUrl(value));if(!/(^|\.)(susercontent\.com|shopeemobile\.com)$|^cf\.shopee\.(co\.th|com|sg)$/.test(u.hostname))return null;return /^\/file\/([A-Za-z0-9_-]+)$/.exec(u.pathname)?.[1]??null;}catch{return null;}};
 const left=file(a);return left!==null&&left===file(b);
}
export type ProductDataCheck={status:'verified'|'waiting'|'changed';reason:string|null;roundId:string|null;observationId:string|null;checkedAt:string;sourceStamp?:string};
export type ProductDataOptions={allowCoverSwap?:boolean};
type Product=Pick<ContentJob['product'],'shopId'|'itemId'|'title'|'imageUrl'|'productUrl'|'claims'>;
type Source={observation:ObservationRecord|undefined;active:boolean};
export type ProductDataReader=((p:Product)=>ReturnType<typeof checkProductData>)&{stamp:(shopId:string,itemId:string)=>string};
const sourceStamp=(s:Source)=>JSON.stringify([s.observation?.observationId??null,s.observation?.observedAt??null,s.active]);
export function productDataReader(repos:Repositories,at=new Date().toISOString(),options?:ProductDataOptions):ProductDataReader {
 const sources=new Map<string,Source>(),results=new Map<string,ReturnType<typeof checkProductData>>();
 const get=(shopId:string,itemId:string)=>{const key=shopId+':'+itemId;let source=sources.get(key);if(!source){const observation=repos.observations.latestForProduct(shopId,itemId);source={observation,active:!!observation&&repos.stores.isActive(observation.storeKey)};sources.set(key,source);}return source;};
 const read=(p:Product)=>{const signature=JSON.stringify([p.shopId,p.itemId,p.title,options?.allowCoverSwap?null:p.imageUrl,p.productUrl,p.claims]);let result=results.get(signature);if(!result){result=checkProductData(repos,p,at,get(p.shopId,p.itemId),options);results.set(signature,result);}return result;};
 return Object.assign(read,{stamp:(shopId:string,itemId:string)=>sourceStamp(get(shopId,itemId))});
}
export function checkProductData(repos:Repositories,p:Product,at=new Date().toISOString(),source?:Source,options?:ProductDataOptions):{check:ProductDataCheck;observation?:ObservationRecord} {
 // A newer incomplete/failed global round is not evidence that a previously
 // qualified product vanished. Query the product's own latest normal evidence.
 const o=source?source.observation:repos.observations.latestForProduct(p.shopId,p.itemId),active=source?source.active:!!o&&repos.stores.isActive(o.storeKey),base={roundId:o?.roundId??null,observationId:null,checkedAt:at,sourceStamp:sourceStamp({observation:o,active})};
 const fail=(status:'waiting'|'changed',reason:string)=>({check:{...base,status,reason}});
 if(!o)return fail('waiting','รอข้อมูลสินค้า: ยังไม่มีผลสแกนปกติที่ยืนยันสินค้านี้');
 if(!active)return fail('changed','ข้อมูลสินค้าไม่ผ่าน: ร้านนี้ปิดใช้งานแล้ว');
 if(!o.extraComm)return fail('changed','ข้อมูลสินค้าไม่ผ่าน: ไม่ยืนยัน Extra Commission');
 const link=(value:string)=>{try{const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.port||!/(^|\.)shopee\.co\.th$/.test(u.hostname))return null;const m=/^\/product\/(\d+)\/(\d+)\/?$/.exec(u.pathname)??/-i\.(\d+)\.(\d+)\/?$/.exec(u.pathname);return m?m[1]+':'+m[2]:null;}catch{return null;}};
 const identity=p.shopId+':'+p.itemId;
 if(link(p.productUrl)!==identity||link(o.productUrl)!==identity)return fail('changed','ข้อมูลสินค้าไม่ผ่าน: ลิงก์ไม่ตรงกับรหัสสินค้า');
 if(normalizeProductTitle(o.title)!==normalizeProductTitle(p.title))return fail('changed','ข้อมูลสินค้าเปลี่ยน: ชื่อสินค้าไม่ตรงกับงานเดิม ต้องตรวจคลิป');
 if(!options?.allowCoverSwap&&!sameProductImage(o.imageUrl,p.imageUrl))return fail('changed','ข้อมูลสินค้าเปลี่ยน: ภาพอ้างอิงเป็นคนละไฟล์ ต้องตรวจคลิป');
 if(p.claims.length)return fail('changed','ข้อมูลสินค้าไม่ผ่าน: ต้องตรวจข้อความกล่าวอ้างก่อนใช้ข้อมูลใหม่');
 return {check:{...base,status:'verified',reason:null,observationId:o.observationId},observation:o};
}
export function dataWaiting(j:ContentJob):boolean{return !!j.studio?.dataCheck&&j.studio.dataCheck.status!=='verified';}
export class ProductDataPending extends Error {}
/** Known-unsent only; changed source data never authorizes another provider send. */
export function knownUnsent(s:ContentService,j:ContentJob):boolean {
 if(j.submissions||j.checkpoint?.sendAttempted||s.unresolved(j))return false;
 return !s.store.db.prepare("SELECT 1 FROM meta_requests WHERE job_id=? AND (COALESCE(json_extract(json,'$.checkpoint.sendAttempted'),0)=1 OR status NOT IN ('RESERVED','BLOCKED')) LIMIT 1").get(j.id);
}
/** Record new evidence separately; never rewrite the original product/media snapshot. */
export function refreshProductEvidence(s:ContentService,j:ContentJob,at=new Date().toISOString(),read?:ProductDataReader):boolean {
 if(!j.studio)return true;const result=read?read(j.product):checkProductData(s.repos,j.product,at),prior=j.studio.dataCheck;
 // An unchanged scan does not churn persisted waits on the 1.5s worker timer.
 if(!prior||prior.status!==result.check.status||prior.roundId!==result.check.roundId||prior.observationId!==result.check.observationId||prior.reason!==result.check.reason||prior.sourceStamp!==result.check.sourceStamp)j.studio.dataCheck=result.check;
 if(result.observation){j.studio.freshnessAt=result.observation.observedAt;j.studio.freshnessObservationId=result.observation.observationId;return true;}
 return false;
}
export function prepareProductData(s:ContentService,j:ContentJob,at=new Date().toISOString(),read?:ProductDataReader):boolean {
 if(!j.studio)return true;
 if(!knownUnsent(s,j))return true;
 const priorCheck=j.studio.dataCheck,priorFreshnessAt=j.studio.freshnessAt,priorFreshnessId=j.studio.freshnessObservationId,priorState=j.state,priorError=j.error,ok=refreshProductEvidence(s,j,at,read);
 if(!ok){j.state='BLOCKED';j.error=j.studio.dataCheck!.reason;}
 else if(j.state==='BLOCKED'){j.state=j.stage==='copy'?'PREPARING':'QUEUED';j.error=null;}
 if(j.studio.dataCheck!==priorCheck||j.studio.freshnessAt!==priorFreshnessAt||j.studio.freshnessObservationId!==priorFreshnessId||j.state!==priorState||j.error!==priorError)s.saveJob(j);return ok;
}

/** Explicit replacement only, never automatic generation for changed media. */
export function replacementObservation(s:ContentService,j:ContentJob):ObservationRecord|undefined {
 if(j.studio?.dataCheck?.status!=='changed'||!knownUnsent(s,j)||j.videoAssetId)return undefined;
 const o=s.repos.observations.latestForProduct(j.product.shopId,j.product.itemId);if(!o||!o.title||!o.imageUrl)return undefined;
 try{originalProductImageUrl(o.imageUrl);}catch{return undefined;}
 const candidate={...j.product,title:o.title,imageUrl:o.imageUrl,productUrl:o.productUrl,claims:[]};return checkProductData(s.repos,candidate).observation;
}
