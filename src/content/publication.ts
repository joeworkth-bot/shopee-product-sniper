import {isolatedProduct} from './recovery.js';
import {isRestoredHistory,isProductRetired} from './product-retirement.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ContentStore } from './database.js';
import type { Repositories } from '../storage/repositories.js';
import type { SqliteDatabase } from '../storage/database.js';
import { createUseEventService } from '../core/use-events.js';
import { assertDelivery, type DeviceBinding, type DeliveryReceipt } from './delivery.js';
import type {SubmissionReceipt} from './delivery.js';
import {checkProductData} from './product-data.js';

const receiptSchema=z.object({publicationKey:z.string().min(1),packageId:z.string().min(1),channelId:z.string().min(1),accountId:z.string().min(1),shopId:z.string().min(1),itemId:z.string().min(1),postId:z.string().min(1),postUrl:z.url(),evidence:z.array(z.string().min(1)).min(1),verifiedAt:z.iso.datetime()}).strict();
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');

/** Internal verified-adapter boundary. Deliberately no phone/publish HTTP command in phase one. */
export class PublicationLedger {
  constructor(readonly store:ContentStore,readonly collector:SqliteDatabase,readonly repos:Repositories){}
  /** Future publisher must claim before external submission. False means reconcile, never resend. */
  beginPublishing(packageId:string,attemptId:string):boolean {
    return this.store.db.transaction(()=>{if(!this.mayPublish(packageId))return false;this.uncertain(packageId,attemptId);return true;})();
  }
  uncertain(packageId:string,attemptId:string):void {
    const pkg=this.store.package(packageId);if(!attemptId||!pkg||pkg.status!=='READY')throw new Error('Unknown package or attempt');
    this.store.db.prepare('INSERT OR IGNORE INTO publication_receipts VALUES(?,?,?,?)').run('uncertain-'+hash(attemptId),packageId,'uncertain',JSON.stringify({packageId,attemptId}));
  }
  mayPublish(packageId:string):boolean {
    const pkg=this.store.package(packageId);if(!pkg||pkg.status!=='READY')return false;
    const job=this.store.job(pkg.jobId);if(!job||isolatedProduct({store:this.store},job.product.shopId+':'+job.product.itemId)||isRestoredHistory(this.store,job.id)||isProductRetired(this.store,job.product.shopId+':'+job.product.itemId))return false;
    if(!checkProductData(this.repos,job.product,undefined,undefined,{allowCoverSwap:true}).observation)return false;
    return !this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE (package_id=? AND kind='uncertain') OR (kind IN ('published','submitted') AND json_extract(json,'$.publicationKey')=?)").get(packageId,pkg.publicationKey);
  }
  delivered(binding:DeviceBinding,receipt:DeliveryReceipt):void {
    const pkg=this.store.package(receipt.packageId);if(!pkg)throw new Error('Package missing');assertDelivery(pkg,binding,receipt);
    if(pkg.target.accountId!==binding.accountId||pkg.target.deviceId!==binding.serial||!receipt.remotePath||!Number.isFinite(Date.parse(receipt.verifiedAt))||Date.parse(receipt.verifiedAt)>Date.now())throw new Error('Delivery target or proof conflict');
    this.store.db.prepare('INSERT OR IGNORE INTO publication_receipts VALUES(?,?,?,?)').run('delivery-'+hash(JSON.stringify(receipt)),pkg.id,'delivered',JSON.stringify(receipt));
  }
  published(raw:unknown):void {
    const receipt=receiptSchema.parse(raw),id='post-'+hash(receipt.accountId+':'+receipt.postId);
    if(Date.parse(receipt.verifiedAt)>Date.now())throw new Error('Future post proof');
    this.store.db.transaction(()=>{
      const prior=this.store.db.prepare('SELECT json FROM publication_receipts WHERE id=?').get(id) as {json:string}|undefined;
      if(prior){if(prior.json!==JSON.stringify(receipt))throw new Error('Publication receipt conflict');return;}
      const pkg=this.store.package(receipt.packageId),job=pkg?this.store.job(pkg.jobId):undefined;
      if(!pkg||!job||!pkg.lineage||pkg.status!=='READY'||pkg.publicationKey!==receipt.publicationKey||pkg.channelId!==receipt.channelId||pkg.target.accountId!==receipt.accountId||pkg.product.shopId!==receipt.shopId||pkg.product.itemId!==receipt.itemId)throw new Error('Publication identity conflict');
      if(this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE kind='published' AND json_extract(json,'$.publicationKey')=?").get(pkg.publicationKey))throw new Error('Reconcile existing publication before another post');
      this.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(id,pkg.id,'published',JSON.stringify(receipt));
      const identity=hash([pkg.lineage.dailySetId,receipt.shopId,receipt.itemId].join(':'));
      this.store.db.prepare('INSERT OR IGNORE INTO product_publications VALUES(?,?,?)').run(identity,pkg.id,JSON.stringify({observationId:pkg.lineage.observationId,dailySetId:pkg.lineage.dailySetId,at:receipt.verifiedAt,applied:false}));
    })();
    this.reconcile();
  }
  submitted(receipt:SubmissionReceipt):void {
    const parsed=z.object({publicationKey:z.string().min(1),packageId:z.string().min(1),channelId:z.string().min(1),accountId:z.string().min(1),serial:z.string().min(1),shopId:z.string().min(1),itemId:z.string().min(1),attemptId:z.string().min(1),status:z.literal('SENT'),sentAt:z.iso.datetime(),evidence:z.array(z.string().min(1)).min(1)}).strict().parse(receipt);
    if(Date.parse(parsed.sentAt)>Date.now())throw Error('Future submission');
    this.store.db.transaction(()=>{const id='sent-'+hash(parsed.packageId),prior=this.store.db.prepare('SELECT json FROM publication_receipts WHERE id=?').get(id) as {json:string}|undefined;if(prior){if(prior.json!==JSON.stringify(parsed))throw Error('Submission receipt conflict');return;}const pkg=this.store.package(parsed.packageId),intent=this.store.db.prepare("SELECT json FROM publication_receipts WHERE package_id=? AND kind='uncertain'").all(parsed.packageId) as {json:string}[];if(!pkg?.lineage||pkg.publicationKey!==parsed.publicationKey||pkg.channelId!==parsed.channelId||pkg.target.deviceId!==parsed.serial||pkg.target.accountId!==parsed.accountId||pkg.product.shopId!==parsed.shopId||pkg.product.itemId!==parsed.itemId||!intent.some(r=>JSON.parse(r.json).attemptId===parsed.attemptId))throw Error('Submission identity or intent conflict');this.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(id,pkg.id,'submitted',JSON.stringify(parsed));const identity=hash([pkg.lineage.dailySetId,parsed.shopId,parsed.itemId].join(':'));this.store.db.prepare('INSERT OR IGNORE INTO product_publications VALUES(?,?,?)').run(identity,pkg.id,JSON.stringify({observationId:pkg.lineage.observationId,at:parsed.sentAt,applied:false,kind:'submitted'}));})();this.reconcile();
  }
  /** Safe across a crash between the two SQLite commits: Collector also deduplicates this action. */
  reconcile():void {
    const use=createUseEventService(this.collector,this.repos);
    for(const row of this.store.db.prepare('SELECT identity,package_id,json FROM product_publications').all() as {identity:string;package_id:string;json:string}[]){
      const fact=JSON.parse(row.json) as {observationId:string;dailySetId?:string;at:string;applied:boolean};if(fact.applied)continue;
      const pkg=this.store.db.prepare('SELECT json FROM packages WHERE id=?').get(row.package_id) as {json:string}|undefined;
      const cohort=fact.dailySetId??(pkg?JSON.parse(pkg.json).lineage?.dailySetId:undefined);
      use.markUsed(fact.observationId,'studio-'+row.identity,fact.at,cohort);
      this.store.db.prepare('UPDATE product_publications SET json=? WHERE identity=?').run(JSON.stringify({...fact,applied:true}),row.identity);
    }
  }
}
