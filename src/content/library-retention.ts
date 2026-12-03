import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {ContentStore} from './database.js';
import type {LibraryClear} from './library-clear.js';

export const retentionPolicySchema=z.object({enabled:z.boolean(),keepDays:z.number().int().min(1).max(90)}).strict();
export interface LibraryRetentionPolicy {revision:number;value:z.infer<typeof retentionPolicySchema>}
const policyKey='library-retention:policy';
/** Legacy dot-segment references need reconciliation before string-based reference checks. */
export function noncanonicalVideoReferences(store:ContentStore):boolean{
 return !!store.db.prepare(`SELECT 1 FROM assets a
  WHERE json_extract(a.json,'$.role') IN ('video','cover') AND (
   replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '%/../%'
   OR replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '%/./%'
   OR replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '%//%'
   OR NOT (replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '_:/%' OR replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '/%'))
  AND ((json_extract(a.json,'$.role')='video' AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.videoAssetId')=+a.id))
   OR (json_extract(a.json,'$.role')='cover' AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.coverAssetId')=+a.id))) LIMIT 1`).get();
}
export function libraryRetentionPolicy(store:ContentStore):LibraryRetentionPolicy{return store.cached<LibraryRetentionPolicy>(policyKey)??{revision:1,value:{enabled:false,keepDays:7}};}
export function setLibraryRetentionPolicy(store:ContentStore,raw:unknown,key:string):LibraryRetentionPolicy{
 const body=z.object({revision:z.number().int().positive(),value:retentionPolicySchema}).strict().parse(raw);
 if(!/^[A-Za-z0-9_-]{1,128}$/.test(key))throw Error('Invalid retention command');
 const hash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 return store.db.transaction(()=>{
  const prior=store.cached<{hash:string;result:LibraryRetentionPolicy}>('library-retention:command:'+key);
  if(prior){if(prior.hash!==hash)throw Error('Retention command conflict');return prior.result;}
  if(libraryRetentionPolicy(store).revision!==body.revision)throw Error('ค่าการล้างเปลี่ยนแล้ว · อ่านค่าล่าสุดก่อนบันทึก');
  const result={revision:body.revision+1,value:body.value};store.cache(policyKey,result);store.cache('library-retention:command:'+key,{hash,result});return result;
 }).immediate();
}
/** Automatic expiry uses the latest matching committed receipt and a terminal queue state. */
export function retentionAllows(store:ContentStore,id:string,revision:number,cutoff:string,at=new Date().toISOString()):boolean{
 const policy=libraryRetentionPolicy(store),deadline=Date.parse(cutoff),now=Date.parse(at);
 if(!policy.value.enabled||policy.revision!==revision||!Number.isFinite(now)||!Number.isFinite(deadline)||deadline>now-policy.value.keepDays*86400000)return false;
 const row=store.db.prepare('SELECT json FROM packages WHERE job_id=?').get(id) as {json:string}|undefined;if(!row)return false;
 const pkg=JSON.parse(row.json),queue=store.db.prepare('SELECT state,json FROM android_queue WHERE package_id=?').get(pkg.id) as {state:string;json:string}|undefined;
 if(!queue||!['SENT','VERIFIED'].includes(queue.state))return false;
 const item=JSON.parse(queue.json);if(item.cleanup==='PENDING')return false;
 const receipts=store.db.prepare("SELECT kind,json FROM publication_receipts WHERE package_id=? AND kind IN ('submitted','published')").all(pkg.id) as {kind:string;json:string}[];
 if(!receipts.length)return false;
 const expired=receipts.every(row=>{try{const r=JSON.parse(row.json),time=Date.parse(row.kind==='submitted'?r.sentAt:r.verifiedAt);
  return r.packageId===pkg.id&&r.channelId===pkg.channelId&&r.publicationKey===pkg.publicationKey&&r.accountId===pkg.target?.accountId&&r.shopId===pkg.product.shopId&&r.itemId===pkg.product.itemId&&Number.isFinite(time)&&time<=deadline;
 }catch{return false;}});
 // Most candidates are still young. Reject them before global reference scans,
 // but retain every deletion guard for eligible clips (including execution rechecks).
 if(!expired||noncanonicalVideoReferences(store))return false;
 const job=store.job(id),asset=job?.videoAssetId?store.asset(job.videoAssetId):undefined;
 if(asset&&store.db.prepare("SELECT 1 FROM assets a WHERE lower(replace(json_extract(a.json,'$.path'),char(92),'/'))=? AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.videoAssetId')=+a.id AND j.id<>?) LIMIT 1").get(asset.path.replaceAll('\\','/').toLowerCase(),id))return false;
 const cover=job?.coverAssetId?store.asset(job.coverAssetId):undefined;
 if(cover&&store.db.prepare(`SELECT 1 FROM assets a
  WHERE json_extract(a.json,'$.role')='cover' AND lower(replace(json_extract(a.json,'$.path'),char(92),'/'))=?
  AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.coverAssetId')=+a.id AND j.id<>?) LIMIT 1`).get(cover.path.replaceAll('\\','/').toLowerCase(),id))return false;
 return true;
}
export class LibraryRetention {
 private processing:Promise<void>|undefined;private closing=false;
 constructor(readonly store:ContentStore,readonly clear:LibraryClear){}
 tick(at=new Date().toISOString()){
  if(!libraryRetentionPolicy(this.store).value.enabled)return;
  this.clear.resumeAutomatic();for(const _ of this.steps(at)){}
 }
 tickCooperatively(at=new Date().toISOString()):Promise<void>{
  if(this.processing)return this.processing;if(this.closing)return Promise.resolve();
  this.processing=(async()=>{await new Promise<void>(resolve=>setImmediate(resolve));
   if(this.closing||!libraryRetentionPolicy(this.store).value.enabled)return;
   await this.clear.resumeAutomaticCooperatively({background:true});
   if(this.closing)return;
   await this.stepsAsync(at);
  })().finally(()=>{this.processing=undefined;});return this.processing;
 }
 async stop(){this.closing=true;await this.clear.stop();await this.processing;}
 private async stepsAsync(at:string):Promise<void>{
  const policy=libraryRetentionPolicy(this.store);if(!policy.value.enabled)return;
  const cutoff=new Date(Date.parse(at)-policy.value.keepDays*86400000).toISOString();
  const cursor=this.store.cached<number>('library-retention:cursor')??0;
  const rows=this.store.db.prepare(`SELECT p.rowid ordinal,p.job_id id FROM packages p JOIN android_queue q ON q.package_id=p.id
   WHERE p.rowid>? AND q.state IN ('SENT','VERIFIED') AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=p.job_id)
   ORDER BY p.rowid LIMIT 10`).all(cursor) as {ordinal:number;id:string}[];
  for(const row of rows){
   await new Promise<void>(resolve=>setImmediate(resolve));if(this.closing)break;
   if(!retentionAllows(this.store,row.id,policy.revision,cutoff,at))continue;
   const scope={jobId:row.id,publishedOnly:true,retention:{revision:policy.revision,cutoff}};
   if(this.store.cached('clear-command:retention-'+row.id+'-'+policy.revision))continue;
   const preview=this.clear.preview(scope);if(!preview.clearable)continue;
   const created=this.clear.execute(scope,preview.token,'retention-'+row.id+'-'+policy.revision,true);
   await this.clear.resumeAutomaticCooperatively({background:false});
   const op=this.clear.operation(created.id);
   this.store.cache('library-retention:last-run',{at,operationId:op.id,cleared:op.cleared.length,bytes:op.bytes,pending:op.pending.length});
  }
  this.store.cache('library-retention:cursor',rows.length===10?rows.at(-1)!.ordinal:0);
 }
 private *steps(at:string):Generator<void,void>{
  const policy=libraryRetentionPolicy(this.store);if(!policy.value.enabled)return;
  const cutoff=new Date(Date.parse(at)-policy.value.keepDays*86400000).toISOString();
  // Indexed terminal receipts only, with a bounded cursor over retained history.
  const cursor=this.store.cached<number>('library-retention:cursor')??0;
  const rows=this.store.db.prepare(`SELECT p.rowid ordinal,p.job_id id FROM packages p JOIN android_queue q ON q.package_id=p.id
   WHERE p.rowid>? AND q.state IN ('SENT','VERIFIED') AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=p.job_id)
   ORDER BY p.rowid LIMIT 10`).all(cursor) as {ordinal:number;id:string}[];
  for(const row of rows){
   yield;
   if(!retentionAllows(this.store,row.id,policy.revision,cutoff,at))continue;
   const scope={jobId:row.id,publishedOnly:true,retention:{revision:policy.revision,cutoff}};
   if(this.store.cached('clear-command:retention-'+row.id+'-'+policy.revision))continue;
   const preview=this.clear.preview(scope);if(!preview.clearable)continue;
   const op=this.clear.execute(scope,preview.token,'retention-'+row.id+'-'+policy.revision);
   this.store.cache('library-retention:last-run',{at,operationId:op.id,cleared:op.cleared.length,bytes:op.bytes,pending:op.pending.length});
  }
  this.store.cache('library-retention:cursor',rows.length===10?rows.at(-1)!.ordinal:0);
 }
}
