import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {atomicJson,acquireLock} from '../files.js';
import {ContentStore} from '../content/database.js';
import {identifier,type ContentPackage} from '../content/contracts.js';
import {contained} from '../content/media.js';
import type {DeviceBinding} from '../content/delivery.js';
import {assertUsbSerial} from './adb.js';

const bindingSchema=z.object({channelId:identifier,serial:z.string().min(1).max(100),accountId:z.string().min(1).max(100)}).strict();
const recordSchema=z.object({version:z.literal(1),sourceHash:z.string().regex(/^[a-f0-9]{64}$/),channelRevision:z.number().int().positive(),binding:bindingSchema,createdAt:z.iso.datetime(),package:z.unknown()}).strict();
export interface PackageHandoff {version:1;sourceHash:string;channelRevision:number;binding:DeviceBinding;createdAt:string;package:ContentPackage}
function canonical(value:unknown):string {
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 if(value!==null&&typeof value==='object')return '{'+Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',')+'}';
 return JSON.stringify(value);
}
const fingerprint=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');

/** Internal immutable handoff; original package/job snapshots are never rewritten. */
export class PackageHandoffs {
 constructor(readonly store:ContentStore,readonly root:string){}
 private file(id:string):string{return contained(this.root,join(this.root,identifier.parse(id)+'.json'));}
 private source(id:string):ContentPackage {
  const row=this.store.db.prepare('SELECT json FROM packages WHERE id=?').get(identifier.parse(id)) as {json:string}|undefined;
  const pkg=row?JSON.parse(row.json) as ContentPackage:undefined;if(!pkg||pkg.id!==id||pkg.status!=='READY'||!pkg.lineage)throw Error('Ready source package and lineage required');
  const job=this.store.job(pkg.jobId),batch=job?this.store.db.prepare("SELECT json_extract(json,'$.dailySetId') dailySetId FROM batches WHERE id=?").get(job.batchId) as {dailySetId:string}|undefined:undefined;
  if(!job||!batch||job.state!=='APPROVED'||job.id!==pkg.jobId||job.revision!==pkg.revision||job.batchId!==pkg.batchId||job.channelId!==pkg.channelId
   ||job.plan.caption!==pkg.caption||job.product.shopId!==pkg.product.shopId||job.product.itemId!==pkg.product.itemId||job.product.title!==pkg.product.title||job.product.productUrl!==pkg.product.url
   ||job.product.observationId!==pkg.lineage.observationId||job.product.dailyItemId!==pkg.lineage.dailyItemId||batch.dailySetId!==pkg.lineage.dailySetId)throw Error('Source package/job identity conflict');
  const video=job.videoAssetId?this.store.asset(job.videoAssetId):undefined;
  if(!video||video.role!=='video'||video.jobId!==job.id||video.sha256!==pkg.video.sha256||job.technical?.technicalPass!==true||job.technical.sha256!==pkg.video.sha256||job.technical.duration!==pkg.video.duration)throw Error('Source video identity conflict');
  if(job.studio&&job.studio.sourceRoundId!==pkg.lineage.sourceRoundId)throw Error('Source round identity conflict');
  const revIdx=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_canonical_revision'").get()?'INDEXED BY content_job_canonical_revision':'';
  if(this.store.db.prepare('SELECT 1 FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? AND revision>? LIMIT 1').get(job.batchId,job.channelId,`${job.product.shopId}:${job.product.itemId}`,job.revision)
   ||this.store.db.prepare(`SELECT 1 FROM jobs ${revIdx} WHERE batch_id=? AND json_extract(json,'$.channelId')=? AND json_extract(json,'$.product.shopId')=? AND json_extract(json,'$.product.itemId')=? AND json_extract(json,'$.revision')>? LIMIT 1`).get(job.batchId,job.channelId,job.product.shopId,job.product.itemId,job.revision))throw Error('Source job is no longer latest; superseded');
  if(pkg.platform!=='shopee_video'||pkg.schemaVersion!==1||!/^\d{4}-\d{2}-\d{2}$/.test(pkg.localDate)||pkg.publicationKey!==`${pkg.localDate}:${pkg.channelId}:${pkg.product.shopId}:${pkg.product.itemId}`
   ||!/^\d+$/.test(pkg.product.shopId)||!/^\d+$/.test(pkg.product.itemId)||pkg.product.url!==`https://shopee.co.th/product/${pkg.product.shopId}/${pkg.product.itemId}`||!/^([a-f0-9]{64})$/.test(pkg.video.sha256))throw Error('Source package identity invalid');
  if(!pkg.caption.trim()||pkg.caption.length>150)throw Error('Shopee caption exceeds 150 UTF-16 units or is empty');
  return structuredClone(pkg);
 }
 private assertBinding(source:ContentPackage,target:DeviceBinding,revision:number,reconcile=false):void {
  bindingSchema.parse(target);assertUsbSerial(target.serial);
  const c=this.store.channel(source.channelId);
  const managed=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='android_bindings'").get();
  const row=managed?this.store.db.prepare('SELECT json FROM android_bindings WHERE channel_id=?').get(source.channelId) as {json:string}|undefined:undefined;
  const binding=row?JSON.parse(row.json) as {channelRevision:number;serial:string;accountId:string}:undefined;
  if(!c||!reconcile&&(binding?binding.channelRevision!==revision:c.revision!==revision)||binding&&(binding.serial!==target.serial||binding.accountId!==target.accountId)||source.channelId!==target.channelId||c.deviceId!==target.serial||c.publishingAccountId!==target.accountId)throw Error('Current channel revision or binding conflict');
  if((source.target.deviceId!==null&&source.target.deviceId!==target.serial)||(source.target.accountId!==null&&source.target.accountId!==target.accountId))throw Error('Existing source target binding conflict');
 }
 prepare(id:string,target:DeviceBinding,revision:number,revalidatedFreshness?:string):PackageHandoff {
  target=structuredClone(target);const release=acquireLock(this.root,'.handoff-owner');try{
   const source=this.source(id);this.assertBinding(source,target,revision);
   void revalidatedFreshness;
   const file=this.file(id);if(existsSync(file))return this.read(id);
   const handoff:PackageHandoff={version:1,sourceHash:fingerprint(source),channelRevision:revision,binding:target,createdAt:new Date().toISOString(),package:{...source,target:{deviceId:target.serial,accountId:target.accountId}}};
   atomicJson(file,handoff);return structuredClone(handoff);
  }finally{release();}
 }
 read(id:string):PackageHandoff {return this.readValidated(id,false);}
 /** An existing submission may be inspected after a metadata edit, but never moved to another account/device. */
 readForReconciliation(id:string):PackageHandoff {
  if(!this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','published')").get(id))throw Error('Existing publication intent required for reconciliation');
  return this.readValidated(id,true);
 }
 private readValidated(id:string,reconcile:boolean):PackageHandoff {
  const record=recordSchema.parse(JSON.parse(readFileSync(this.file(id),'utf8'))),source=this.source(id);
  this.assertBinding(source,record.binding,record.channelRevision,reconcile);
  if(record.sourceHash!==fingerprint(source))throw Error('Handoff source snapshot identity changed');
  const expected={...source,target:{deviceId:record.binding.serial,accountId:record.binding.accountId}};
  if(canonical(record.package)!==canonical(expected))throw Error('Handoff package identity conflict');
  if(Date.parse(record.createdAt)>Date.now())throw Error('Future handoff identity');
  return {...record,package:expected};
 }
 /** Existing ledger commits normal receipts/Use through this validated target overlay. */
 publicationStore(id:string):ContentStore {
  this.read(id);const handoffs=this;
  return new class extends ContentStore {
   override package(packageId:string):ContentPackage|undefined{return packageId===id?handoffs.read(id).package:super.package(packageId);}
   override packages():ContentPackage[]{return super.packages().map(p=>p.id===id?handoffs.read(id).package:p);}
  }(this.store.db);
 }
 publicationStoreForReconciliation(id:string):ContentStore {
  this.readForReconciliation(id);const handoffs=this;
  return new class extends ContentStore {
   override package(packageId:string):ContentPackage|undefined{return packageId===id?handoffs.readForReconciliation(id).package:super.package(packageId);}
   override packages():ContentPackage[]{return super.packages().map(p=>p.id===id?handoffs.readForReconciliation(id).package:p);}
  }(this.store.db);
 }
}
