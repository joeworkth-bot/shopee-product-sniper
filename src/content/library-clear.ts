import {appendAnalyticsEvent} from '../analytics/events.js';
import {retentionAllows,libraryRetentionPolicy,noncanonicalVideoReferences} from './library-retention.js';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,existsSync,readFileSync,readdirSync,rmdirSync,statSync,lstatSync,realpathSync,unlinkSync} from 'node:fs';
import {lstat,readdir,realpath,rmdir,stat,unlink} from 'node:fs/promises';
import {join,relative,resolve} from 'node:path';
import type {ContentPackage} from './contracts.js';
import type {ContentService} from './service.js';
import {contained} from './media.js';
import {libraryCleared,ensureLifecycle} from './lifecycle.js';
import type {AndroidQueue} from '../android/queue.js';
export interface ClearScope {channelId?:string|undefined;publishedOnly?:boolean|undefined;jobId?:string|undefined;retention?:{revision:number;cutoff:string};removeChannel?:boolean}
export interface ClearOperation {id:string;kind:'library-clear';state:'COMPLETE'|'WAITING';scope:ClearScope;targets:{jobId:string;revision:number}[];cleared:string[];pending:{jobId:string;reason:string}[];bytes:number;createdAt:string}
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const IDLE_WAITING_BACKOFF_MS=[60_000,120_000,300_000] as const;
const opSnapshot=(op:ClearOperation)=>JSON.stringify({state:op.state,cleared:op.cleared,pending:op.pending,bytes:op.bytes,scope:op.scope});
async function digestAsync(file:string):Promise<string>{
 const h=createHash('sha256');
 for await(const chunk of createReadStream(file))h.update(chunk);
 return h.digest('hex');
}
export class LibraryClear {
 private processing:Promise<void>|undefined;private closing=false;
 private idleBackoff=new Map<string,{attempts:number;nextAt:number}>();
 constructor(readonly service:ContentService,readonly queue:AndroidQueue){
  ensureLifecycle(service.store);
  const waitSql="CREATE INDEX content_operations_clear_waiting ON content_operations(kind,json_extract(json,'$.state'),id)";
  const curWait=service.store.db.prepare("SELECT sql FROM sqlite_schema WHERE name='content_operations_clear_waiting'").get() as {sql:string}|undefined;
  if(!curWait||curWait.sql!==waitSql)service.store.db.exec(`DROP INDEX IF EXISTS content_operations_clear_waiting; ${waitSql}`);
 }
 private jobs(scope:ClearScope){
  const s=this.service,db=s.store.db,hasJobIdx=!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get(),hasAssetIdx=!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_asset_projection'").get();
  const where=['NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=j.id)'],args:string[]=[];
  if(scope.jobId){where.push('j.id=?');args.push(scope.jobId);}
  else if(!scope.removeChannel){where.push("(json_extract(j.json,'$.videoAssetId') IS NOT NULL OR j.state IN ('NEEDS_REVIEW','NEEDS_FIX','APPROVED'))");}
  if(scope.channelId){where.push('j.channel_id=?');args.push(scope.channelId);}
  if(scope.publishedOnly){where.push("EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=j.id AND r.kind IN ('published','submitted'))");}
  return db.prepare(`SELECT j.id,j.revision,j.state,json_extract(j.json,'$.videoAssetId') videoAssetId,
   json_extract(j.json,'$.checkpoint.sendAttempted') sendAttempted,
   json_extract(j.json,'$.checkpoint.downloadedPath') IS NOT NULL hasDownloaded,
   json_extract(j.json,'$.checkpoint.textPath') IS NOT NULL hasText,
   json_extract(j.json,'$.checkpoint.completedInvalid') completedInvalid,
   CASE WHEN json_extract(a.json,'$.jobId')=j.id THEN COALESCE(json_extract(a.json,'$.bytes'),0) ELSE 0 END+
   CASE WHEN json_extract(c.json,'$.jobId')=j.id THEN COALESCE(json_extract(c.json,'$.bytes'),0) ELSE 0 END assetBytes
   FROM jobs j ${hasJobIdx?'INDEXED BY content_job_library_projection':''} JOIN batches b ON b.id=j.batch_id
   LEFT JOIN assets a ${hasAssetIdx?'INDEXED BY content_asset_projection':''} ON a.id=json_extract(j.json,'$.videoAssetId')
   LEFT JOIN assets c ON c.id=CASE WHEN json_extract(j.json,'$.studio.captionPolicy')='shopee120-v1' THEN json_extract(j.json,'$.coverAssetId') END
   WHERE ${where.join(' AND ')} ORDER BY b.rowid,j.rowid`).all(...args) as Array<{id:string;revision:number;state:string;videoAssetId:string|null;sendAttempted:number|null;hasDownloaded:number;hasText:number;completedInvalid:number|null;assetBytes:number}>;
 }
 private blocked(id:string,row?:ReturnType<LibraryClear['jobs']>[number],pendingMeta?:ReadonlySet<string>){
  const s=this.service,item=this.queue.item(id);
  if(s.isJobBusy(id))return 'รอการเตรียมไฟล์หรือแก้คลิปถึงจุดปลอดภัย';
  if(item&&['IN_PROGRESS','UNCERTAIN'].includes(item.state))return 'รอจุดปลอดภัยหรือตรวจผลโพสต์เดิม';
  const state=row?.state??s.getJob(id).state;
  const unresolved=row?(pendingMeta?.has(id)||!!row.sendAttempted&&!row.hasDownloaded&&!row.hasText&&!row.completedInvalid&&s.unresolved(s.getJob(id))):s.unresolved(s.getJob(id));
  if(unresolved||['SUBMITTING','SUBMITTED','WAITING'].includes(state))return 'รอรับผลการผลิตเดิม';
  if(item?.cleanup==='PENDING')return 'รอลบสำเนามือถือหลังยืนยันโพสต์';return null;
 }
 preview(scope:ClearScope){
  this.idleBackoff.clear();
  const jobs=this.jobs(scope),pendingMeta=new Set((this.service.store.db.prepare("SELECT DISTINCT job_id FROM meta_requests WHERE status IN ('SUBMITTING','SUBMITTED','WAITING')").all() as {job_id:string}[]).map(r=>r.job_id));
  let bytes=0;const items=jobs.map(j=>{const reason=this.blocked(j.id,j,pendingMeta);if(!reason)bytes+=j.assetBytes;return {jobId:j.id,revision:j.revision,state:j.state,reason};});
  return {scope,count:jobs.length,clearable:items.filter(i=>!i.reason).length,pending:items.filter(i=>i.reason),bytes,token:hash({scope,items})};
 }
 execute(scope:ClearScope,token:string,commandId:string,defer=false):ClearOperation {
  const s=this.service,old=s.store.cached<{scope:ClearScope;token:string;id:string}>('clear-command:'+commandId);if(old){if(JSON.stringify(old.scope)!==JSON.stringify(scope)||old.token!==token)throw Error('Clear command conflict');const existing=this.operation(old.id);this.idleBackoff.delete(existing.id);return existing;}
  const jobs=this.jobs(scope),pendingMeta=new Set((s.store.db.prepare("SELECT DISTINCT job_id FROM meta_requests WHERE status IN ('SUBMITTING','SUBMITTED','WAITING')").all() as {job_id:string}[]).map(r=>r.job_id));
  const items=jobs.map(j=>({jobId:j.id,revision:j.revision,state:j.state,reason:this.blocked(j.id,j,pendingMeta)}));
  if(hash({scope,items})!==token)throw Error('คลังเปลี่ยน กรุณาดูรายการล้างใหม่');
  const op:ClearOperation={id:randomUUID(),kind:'library-clear',state:'WAITING',scope,targets:jobs.map(j=>({jobId:j.id,revision:j.revision})),cleared:[],pending:[],bytes:0,createdAt:new Date().toISOString()};
  s.store.db.transaction(()=>{s.store.cache('clear-command:'+commandId,{scope,token,id:op.id});this.save(op);})();return defer?op:this.process(op);
 }
 operation(id:string):ClearOperation{const row=this.service.store.db.prepare("SELECT json FROM content_operations WHERE id=? AND kind='library-clear'").get(id) as {json:string}|undefined;if(!row)throw Error('Clear operation missing');return JSON.parse(row.json) as ClearOperation;}
 private save(op:ClearOperation){this.service.store.db.prepare('INSERT INTO content_operations VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(op.id,'library-clear',JSON.stringify(op));}
 process(op:ClearOperation):ClearOperation {
  for(const _ of this.steps(op)){/* Synchronous single-job/fixture callers retain their contract. */}return op;
 }
 private *steps(op:ClearOperation):Generator<void,void> {
  const s=this.service,initialSnap=opSnapshot(op),clearedBefore=op.cleared.length,clearedSet=new Set(op.cleared);
  let lastSaved=initialSnap;
  const saveIfChanged=()=>{const snap=opSnapshot(op);if(snap!==lastSaved){this.save(op);lastSaved=snap;}};
  const nextPending:ClearOperation['pending']=[];
  const removeChannel=op.scope.removeChannel||!!s.store.db.prepare("SELECT 1 FROM meta_cache WHERE key>='remove-command:' AND key<'remove-command;' AND json_extract(json,'$.operationId')=? LIMIT 1").get(op.id);
  if(op.scope.retention){const current=libraryRetentionPolicy(s.store);if(current.value.enabled&&current.revision!==op.scope.retention.revision){op.scope={...op.scope,retention:{revision:current.revision,cutoff:op.scope.retention.cutoff}};}}
  for(const target of op.targets){if(clearedSet.has(target.jobId))continue;const j=s.getJob(target.jobId);if(j.revision!==target.revision){nextPending.push({jobId:j.id,reason:'รุ่นงานเปลี่ยน ต้องตรวจใหม่'});op.pending=nextPending;saveIfChanged();yield;continue;}
   if(!op.scope.jobId&&!removeChannel&&!j.videoAssetId&&!['NEEDS_REVIEW','NEEDS_FIX','APPROVED'].includes(j.state)){nextPending.push({jobId:j.id,reason:'งานผลิตยังไม่เข้าคลัง'});op.pending=nextPending;saveIfChanged();yield;continue;}
   const blocked=op.scope.retention&&!retentionAllows(s.store,j.id,op.scope.retention.revision,op.scope.retention.cutoff)?'นโยบายหรือหลักฐานการล้างอัตโนมัติเปลี่ยนแล้ว':this.blocked(j.id);if(blocked){nextPending.push({jobId:j.id,reason:blocked});op.pending=nextPending;saveIfChanged();yield;continue;}
   try{
    s.store.db.transaction(()=>{if(j.studio){const batch=s.store.db.prepare("SELECT json_extract(json,'$.dailySetId') dailySetId FROM batches WHERE id=?").get(j.batchId) as {dailySetId:string}|undefined;if(!batch?.dailySetId)throw Error('Batch not found');this.queue.suppress(batch.dailySetId,j.product.shopId+':'+j.product.itemId,j.channelId,op.id);}
     s.store.db.prepare('INSERT OR IGNORE INTO library_tombstones VALUES(?,?)').run(j.id,JSON.stringify({operationId:op.id,at:new Date().toISOString(),state:'PENDING_FILES'}));
     if(!['APPROVED','NEEDS_REVIEW','NEEDS_FIX','FAILED','CANCELLED'].includes(j.state)){j.state='CANCELLED';s.saveJob(j);}
    })();
    this.cleanupFiles(j.id,op);op.cleared.push(j.id);clearedSet.add(j.id);
    s.store.db.prepare('UPDATE library_tombstones SET json=? WHERE job_id=?').run(JSON.stringify({operationId:op.id,at:new Date().toISOString(),state:'COMPLETE'}),j.id);
   }catch(e){nextPending.push({jobId:j.id,reason:e instanceof Error?e.message:'Cleanup failed'});op.pending=nextPending;}
   saveIfChanged();yield;
  }
  // Tombstones preserve a file-cleanup intent after a crash without allowing regeneration.
  for(const row of s.store.db.prepare(`SELECT job_id,json FROM library_tombstones WHERE job_id IN (${op.targets.map(()=>'?').join(',')||"''"})`).all(...op.targets.map(t=>t.jobId)) as {job_id:string;json:string}[]){const t=JSON.parse(row.json) as {operationId:string;state:string};if(t.operationId!==op.id||t.state==='COMPLETE'||op.scope.retention&&!retentionAllows(s.store,row.job_id,op.scope.retention.revision,op.scope.retention.cutoff)||nextPending.some(p=>p.jobId===row.job_id))continue;try{this.cleanupFiles(row.job_id,op);s.store.db.prepare('UPDATE library_tombstones SET json=? WHERE job_id=?').run(JSON.stringify({...t,state:'COMPLETE'}),row.job_id);if(!clearedSet.has(row.job_id)){op.cleared.push(row.job_id);clearedSet.add(row.job_id);}}catch(e){nextPending.push({jobId:row.job_id,reason:e instanceof Error?e.message:'Cleanup failed'});op.pending=nextPending;}saveIfChanged();yield;}
  op.pending=nextPending;op.state=nextPending.length?'WAITING':'COMPLETE';saveIfChanged();
  this.updateBackoff(op,initialSnap,clearedBefore);
 }
 private updateBackoff(op:ClearOperation,initialSnap:string,clearedBefore:number):void{
  if(op.state==='COMPLETE'||op.cleared.length>clearedBefore||opSnapshot(op)!==initialSnap){this.idleBackoff.delete(op.id);return;}
  const prior=this.idleBackoff.get(op.id)?.attempts??0,attempts=Math.min(IDLE_WAITING_BACKOFF_MS.length-1,prior),nextDelay=IDLE_WAITING_BACKOFF_MS[attempts]!;
  this.idleBackoff.set(op.id,{attempts:attempts+1,nextAt:Date.now()+nextDelay});
 }
 private async stepsAsync(op:ClearOperation,yieldNext:()=>Promise<void>):Promise<void>{
  const s=this.service,initialSnap=opSnapshot(op),clearedBefore=op.cleared.length,clearedSet=new Set(op.cleared);
  let lastSaved=initialSnap;
  const saveIfChanged=()=>{const snap=opSnapshot(op);if(snap!==lastSaved){this.save(op);lastSaved=snap;}};
  const nextPending:ClearOperation['pending']=[];
  const removeChannel=op.scope.removeChannel||!!s.store.db.prepare("SELECT 1 FROM meta_cache WHERE key>='remove-command:' AND key<'remove-command;' AND json_extract(json,'$.operationId')=? LIMIT 1").get(op.id);
  if(op.scope.retention){const current=libraryRetentionPolicy(s.store);if(current.value.enabled&&current.revision!==op.scope.retention.revision){op.scope={...op.scope,retention:{revision:current.revision,cutoff:op.scope.retention.cutoff}};}}
  for(const target of op.targets){if(this.closing)return;if(clearedSet.has(target.jobId))continue;const j=s.getJob(target.jobId);if(j.revision!==target.revision){nextPending.push({jobId:j.id,reason:'รุ่นงานเปลี่ยน ต้องตรวจใหม่'});op.pending=nextPending;saveIfChanged();await yieldNext();continue;}
   if(!op.scope.jobId&&!removeChannel&&!j.videoAssetId&&!['NEEDS_REVIEW','NEEDS_FIX','APPROVED'].includes(j.state)){nextPending.push({jobId:j.id,reason:'งานผลิตยังไม่เข้าคลัง'});op.pending=nextPending;saveIfChanged();await yieldNext();continue;}
   const blocked=op.scope.retention&&!retentionAllows(s.store,j.id,op.scope.retention.revision,op.scope.retention.cutoff)?'นโยบายหรือหลักฐานการล้างอัตโนมัติเปลี่ยนแล้ว':this.blocked(j.id);if(blocked){nextPending.push({jobId:j.id,reason:blocked});op.pending=nextPending;saveIfChanged();await yieldNext();continue;}
   try{
    s.store.db.transaction(()=>{if(j.studio){const batch=s.store.db.prepare("SELECT json_extract(json,'$.dailySetId') dailySetId FROM batches WHERE id=?").get(j.batchId) as {dailySetId:string}|undefined;if(!batch?.dailySetId)throw Error('Batch not found');this.queue.suppress(batch.dailySetId,j.product.shopId+':'+j.product.itemId,j.channelId,op.id);}
     s.store.db.prepare('INSERT OR IGNORE INTO library_tombstones VALUES(?,?)').run(j.id,JSON.stringify({operationId:op.id,at:new Date().toISOString(),state:'PENDING_FILES'}));
     if(!['APPROVED','NEEDS_REVIEW','NEEDS_FIX','FAILED','CANCELLED'].includes(j.state)){j.state='CANCELLED';s.saveJob(j);}
    })();
    await this.cleanupFilesAsync(j.id,op);op.cleared.push(j.id);clearedSet.add(j.id);
    s.store.db.prepare('UPDATE library_tombstones SET json=? WHERE job_id=?').run(JSON.stringify({operationId:op.id,at:new Date().toISOString(),state:'COMPLETE'}),j.id);
   }catch(e){nextPending.push({jobId:j.id,reason:e instanceof Error?e.message:'Cleanup failed'});op.pending=nextPending;}
   saveIfChanged();await yieldNext();
  }
  for(const row of s.store.db.prepare(`SELECT job_id,json FROM library_tombstones WHERE job_id IN (${op.targets.map(()=>'?').join(',')||"''"})`).all(...op.targets.map(t=>t.jobId)) as {job_id:string;json:string}[]){if(this.closing)return;const t=JSON.parse(row.json) as {operationId:string;state:string};if(t.operationId!==op.id||t.state==='COMPLETE'||op.scope.retention&&!retentionAllows(s.store,row.job_id,op.scope.retention.revision,op.scope.retention.cutoff)||nextPending.some(p=>p.jobId===row.job_id))continue;try{await this.cleanupFilesAsync(row.job_id,op);s.store.db.prepare('UPDATE library_tombstones SET json=? WHERE job_id=?').run(JSON.stringify({...t,state:'COMPLETE'}),row.job_id);if(!clearedSet.has(row.job_id)){op.cleared.push(row.job_id);clearedSet.add(row.job_id);}}catch(e){nextPending.push({jobId:row.job_id,reason:e instanceof Error?e.message:'Cleanup failed'});op.pending=nextPending;}saveIfChanged();await yieldNext();}
  op.pending=nextPending;op.state=nextPending.length?'WAITING':'COMPLETE';saveIfChanged();
  this.updateBackoff(op,initialSnap,clearedBefore);
 }
 private referenced(id:string,file:string):boolean{
  const store=this.service.store;return !!store.db.prepare("SELECT 1 FROM assets a WHERE lower(replace(json_extract(a.json,'$.path'),char(92),'/'))=? AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.videoAssetId')=+a.id AND j.id<>?) LIMIT 1").get(file.replaceAll('\\','/').toLowerCase(),id)||!!store.db.prepare("SELECT 1 FROM packages WHERE job_id<>? AND lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.video.file'))=? LIMIT 1").get(id,relative(this.service.root,file).replaceAll('\\','/').replace(/^channels\//i,'').toLowerCase());
 }
 private cleanupFiles(id:string,op:ClearOperation){if(noncanonicalVideoReferences(this.service.store))throw Error('Shared media path requires reconciliation');const s=this.service,j=s.getJob(id),asset=j.videoAssetId?s.store.asset(j.videoAssetId):undefined;
  if(asset){if(asset.role!=='video'||asset.jobId!==id)throw Error('Video ownership conflict');
   const file=contained(s.root,asset.path),rel=relative(s.root,file).replaceAll('\\','/');if(!rel.startsWith('channels/')&&!rel.startsWith('assets/'))throw Error('Protected evidence or unknown media root');
   if(!this.referenced(id,file))this.remove(file,asset.sha256,op);
  }
  const rawPath=typeof j.checkpoint?.downloadedPath==='string'?j.checkpoint.downloadedPath:null;
  const rawSha=typeof j.checkpoint?.downloadedSha256==='string'?j.checkpoint.downloadedSha256:j.studio?.rawVideoSha256;
  if(rawPath&&rawSha){
   const rawFile=contained(s.root,rawPath),rawRel=relative(s.root,rawFile).replaceAll('\\','/');
   if(!rawRel.startsWith('channels/')&&!rawRel.startsWith('assets/'))throw Error('Protected evidence or unknown media root');
   const sharedCheckpoint=s.store.db.prepare("SELECT 1 FROM jobs WHERE id<>? AND lower(replace(json_extract(json,'$.checkpoint.downloadedPath'),char(92),'/'))=? LIMIT 1").get(id,rawFile.replaceAll('\\','/').toLowerCase());
   if(!this.referenced(id,rawFile)&&!sharedCheckpoint)this.remove(rawFile,rawSha,op);
  }
  const cover=j.coverAssetId?s.store.asset(j.coverAssetId):undefined;
  if(cover){
   if(cover.role!=='cover'||cover.jobId!==id)throw Error('Cover ownership conflict');
   const file=contained(s.root,cover.path),rel=relative(s.root,file).replaceAll('\\','/');
   if(!rel.startsWith('channels/')&&!rel.startsWith('assets/'))throw Error('Protected evidence or unknown media root');
   if(!this.referenced(id,file)&&!this.coverReferenced(id,file))this.remove(file,cover.sha256,op);
  }
  const row=s.store.db.prepare('SELECT json FROM packages WHERE job_id=?').get(id) as {json:string}|undefined,pkg=row?JSON.parse(row.json) as ContentPackage:undefined;
  if(pkg){const file=contained(s.root,join(s.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id,'video.mp4'));
   const sharedPackage=s.store.db.prepare("SELECT 1 FROM packages WHERE job_id<>? AND lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.video.file'))=? LIMIT 1").get(id,[pkg.channelId,pkg.localDate,'ready',pkg.id,'video.mp4'].join('/').toLowerCase());
   const pkgVideoReferenced=!!sharedPackage||this.referenced(id,file);
   if(!pkgVideoReferenced)this.remove(file,pkg.video.sha256,op);
   if(pkg.cover){
    if(!['cover.png','cover.jpg'].includes(pkg.cover.file))throw Error('Cover package identity conflict');
    const coverFile=contained(s.root,join(s.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id,pkg.cover.file));
    if(!this.referenced(id,coverFile)&&!this.coverReferenced(id,coverFile))this.remove(coverFile,pkg.cover.sha256,op);
   }
   if(!pkgVideoReferenced){
    const readyDir=contained(s.root,join(s.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id));
    for(const sidecar of ['caption.txt','product.json','package.json'])this.removeAuxiliary(contained(s.root,join(readyDir,sidecar)),op);
    this.removeEmptyDir(readyDir);
    this.removeEmptyDir(join(s.root,'channels',pkg.channelId,pkg.localDate,'staging',pkg.id));
    const qItem=this.queue.item(pkg.id);
    if(qItem&&['SENT','VERIFIED'].includes(qItem.state)&&qItem.cleanup!=='PENDING'){
     this.removeAuxiliary(contained(s.root,join(s.root,'state','android','handoffs',pkg.id+'.json')),op);
     const transferKey=createHash('sha256').update(JSON.stringify([pkg.id,pkg.channelId,qItem.serial,qItem.accountId])).digest('hex');
     this.removeAuxiliary(contained(s.root,join(s.root,'state','android','transfers',transferKey+'.json')),op);
     const evidenceDir=contained(s.root,join(s.root,'state','android','evidence',pkg.id));
     if(existsSync(evidenceDir)){
      if(lstatSync(evidenceDir).isSymbolicLink()||realpathSync(evidenceDir).toLowerCase()!==resolve(evidenceDir).toLowerCase()||!statSync(evidenceDir).isDirectory())throw Error('Cleanup file path conflict');
      for(const name of readdirSync(evidenceDir))this.removeAuxiliary(contained(s.root,join(evidenceDir,name)),op);
      this.removeEmptyDir(evidenceDir);
     }
    }
   }
  }
 }
 private coverReferenced(id:string,file:string):boolean{
  const store=this.service.store,relativeFile=relative(this.service.root,file).replaceAll('\\','/').replace(/^channels\//i,'').toLowerCase();
  return !!store.db.prepare(`SELECT 1 FROM assets a
   WHERE json_extract(a.json,'$.role')='cover' AND lower(replace(json_extract(a.json,'$.path'),char(92),'/'))=?
   AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.coverAssetId')=+a.id AND j.id<>?) LIMIT 1`).get(file.replaceAll('\\','/').toLowerCase(),id)
   ||!!store.db.prepare(`SELECT 1 FROM packages WHERE job_id<>? AND lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.cover.file'))=? LIMIT 1`).get(id,relativeFile);
 }
 private remove(file:string,expected:string,op:ClearOperation){if(!existsSync(file))return;if(lstatSync(file).isSymbolicLink()||realpathSync(file).toLowerCase()!==resolve(file).toLowerCase()||!statSync(file).isFile()||createHash('sha256').update(readFileSync(file)).digest('hex')!==expected)throw Error('Cleanup file hash conflict');const bytes=statSync(file).size;unlinkSync(file);appendAnalyticsEvent(this.service.store.db,op.id+':'+createHash('sha256').update(resolve(file).toLowerCase()).digest('hex'),'storage.file_removed','storage',op.id,op.id,{bytes,actor:op.scope.retention?'automatic':'human'});op.bytes+=bytes;}
 private removeAuxiliary(file:string,op:ClearOperation){if(!existsSync(file))return;if(lstatSync(file).isSymbolicLink()||realpathSync(file).toLowerCase()!==resolve(file).toLowerCase()||!statSync(file).isFile())throw Error('Cleanup file path conflict');const bytes=statSync(file).size;unlinkSync(file);appendAnalyticsEvent(this.service.store.db,op.id+':'+createHash('sha256').update(resolve(file).toLowerCase()).digest('hex'),'storage.file_removed','storage',op.id,op.id,{bytes,actor:op.scope.retention?'automatic':'human'});op.bytes+=bytes;}
 private async cleanupFilesAsync(id:string,op:ClearOperation){if(noncanonicalVideoReferences(this.service.store))throw Error('Shared media path requires reconciliation');const s=this.service,j=s.getJob(id),asset=j.videoAssetId?s.store.asset(j.videoAssetId):undefined;
  if(asset){if(asset.role!=='video'||asset.jobId!==id)throw Error('Video ownership conflict');
   const file=contained(s.root,asset.path),rel=relative(s.root,file).replaceAll('\\','/');if(!rel.startsWith('channels/')&&!rel.startsWith('assets/'))throw Error('Protected evidence or unknown media root');
   if(!this.referenced(id,file))await this.removeAsync(file,asset.sha256,op);
  }
  const rawPath=typeof j.checkpoint?.downloadedPath==='string'?j.checkpoint.downloadedPath:null;
  const rawSha=typeof j.checkpoint?.downloadedSha256==='string'?j.checkpoint.downloadedSha256:j.studio?.rawVideoSha256;
  if(rawPath&&rawSha){
   const rawFile=contained(s.root,rawPath),rawRel=relative(s.root,rawFile).replaceAll('\\','/');
   if(!rawRel.startsWith('channels/')&&!rawRel.startsWith('assets/'))throw Error('Protected evidence or unknown media root');
   const sharedCheckpoint=s.store.db.prepare("SELECT 1 FROM jobs WHERE id<>? AND lower(replace(json_extract(json,'$.checkpoint.downloadedPath'),char(92),'/'))=? LIMIT 1").get(id,rawFile.replaceAll('\\','/').toLowerCase());
   if(!this.referenced(id,rawFile)&&!sharedCheckpoint)await this.removeAsync(rawFile,rawSha,op);
  }
  const cover=j.coverAssetId?s.store.asset(j.coverAssetId):undefined;
  if(cover){
   if(cover.role!=='cover'||cover.jobId!==id)throw Error('Cover ownership conflict');
   const file=contained(s.root,cover.path),rel=relative(s.root,file).replaceAll('\\','/');
   if(!rel.startsWith('channels/')&&!rel.startsWith('assets/'))throw Error('Protected evidence or unknown media root');
   if(!this.referenced(id,file)&&!this.coverReferenced(id,file))await this.removeAsync(file,cover.sha256,op);
  }
  const row=s.store.db.prepare('SELECT json FROM packages WHERE job_id=?').get(id) as {json:string}|undefined,pkg=row?JSON.parse(row.json) as ContentPackage:undefined;
  if(pkg){const file=contained(s.root,join(s.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id,'video.mp4'));
   const sharedPackage=s.store.db.prepare("SELECT 1 FROM packages WHERE job_id<>? AND lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.video.file'))=? LIMIT 1").get(id,[pkg.channelId,pkg.localDate,'ready',pkg.id,'video.mp4'].join('/').toLowerCase());
   const pkgVideoReferenced=!!sharedPackage||this.referenced(id,file);
   if(!pkgVideoReferenced)await this.removeAsync(file,pkg.video.sha256,op);
   if(pkg.cover){
    if(!['cover.png','cover.jpg'].includes(pkg.cover.file))throw Error('Cover package identity conflict');
    const coverFile=contained(s.root,join(s.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id,pkg.cover.file));
    if(!this.referenced(id,coverFile)&&!this.coverReferenced(id,coverFile))await this.removeAsync(coverFile,pkg.cover.sha256,op);
   }
   if(!pkgVideoReferenced){
    const readyDir=contained(s.root,join(s.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id));
    for(const sidecar of ['caption.txt','product.json','package.json'])await this.removeAuxiliaryAsync(contained(s.root,join(readyDir,sidecar)),op);
    await this.removeEmptyDirAsync(readyDir);
    await this.removeEmptyDirAsync(join(s.root,'channels',pkg.channelId,pkg.localDate,'staging',pkg.id));
    const qItem=this.queue.item(pkg.id);
    if(qItem&&['SENT','VERIFIED'].includes(qItem.state)&&qItem.cleanup!=='PENDING'){
     await this.removeAuxiliaryAsync(contained(s.root,join(s.root,'state','android','handoffs',pkg.id+'.json')),op);
     const transferKey=createHash('sha256').update(JSON.stringify([pkg.id,pkg.channelId,qItem.serial,qItem.accountId])).digest('hex');
     await this.removeAuxiliaryAsync(contained(s.root,join(s.root,'state','android','transfers',transferKey+'.json')),op);
     const evidenceDir=contained(s.root,join(s.root,'state','android','evidence',pkg.id));
     if(existsSync(evidenceDir)){
      const lst=await lstat(evidenceDir),real=await realpath(evidenceDir),st=await stat(evidenceDir);
      if(lst.isSymbolicLink()||real.toLowerCase()!==resolve(evidenceDir).toLowerCase()||!st.isDirectory())throw Error('Cleanup file path conflict');
      for(const name of await readdir(evidenceDir))await this.removeAuxiliaryAsync(contained(s.root,join(evidenceDir,name)),op);
      await this.removeEmptyDirAsync(evidenceDir);
     }
    }
   }
  }
 }
 private async removeAsync(file:string,expected:string,op:ClearOperation){
  if(!existsSync(file))return;
  const lst=await lstat(file),real=await realpath(file),st=await stat(file);
  if(lst.isSymbolicLink()||real.toLowerCase()!==resolve(file).toLowerCase()||!st.isFile()||(await digestAsync(file))!==expected)throw Error('Cleanup file hash conflict');
  await unlink(file);
  appendAnalyticsEvent(this.service.store.db,op.id+':'+createHash('sha256').update(resolve(file).toLowerCase()).digest('hex'),'storage.file_removed','storage',op.id,op.id,{bytes:st.size,actor:op.scope.retention?'automatic':'human'});
  op.bytes+=st.size;
 }
 private async removeAuxiliaryAsync(file:string,op:ClearOperation){
  if(!existsSync(file))return;
  const lst=await lstat(file),real=await realpath(file),st=await stat(file);
  if(lst.isSymbolicLink()||real.toLowerCase()!==resolve(file).toLowerCase()||!st.isFile())throw Error('Cleanup file path conflict');
  await unlink(file);
  appendAnalyticsEvent(this.service.store.db,op.id+':'+createHash('sha256').update(resolve(file).toLowerCase()).digest('hex'),'storage.file_removed','storage',op.id,op.id,{bytes:st.size,actor:op.scope.retention?'automatic':'human'});
  op.bytes+=st.size;
 }
 private async removeEmptyDirAsync(dir:string){
  const safeDir=contained(this.service.root,dir);
  if(!existsSync(safeDir))return;
  const lst=await lstat(safeDir),real=await realpath(safeDir),st=await stat(safeDir);
  if(!lst.isSymbolicLink()&&real.toLowerCase()===resolve(safeDir).toLowerCase()&&st.isDirectory()&&(await readdir(safeDir)).length===0)await rmdir(safeDir);
 }
 private removeEmptyDir(dir:string){const safeDir=contained(this.service.root,dir);if(existsSync(safeDir)&&!lstatSync(safeDir).isSymbolicLink()&&realpathSync(safeDir).toLowerCase()===resolve(safeDir).toLowerCase()&&statSync(safeDir).isDirectory()&&readdirSync(safeDir).length===0)rmdirSync(safeDir);}
 resume(){for(const row of this.service.store.db.prepare("SELECT json FROM content_operations WHERE kind='library-clear' AND json_extract(json,'$.state')='WAITING' AND json_extract(json,'$.scope.retention') IS NULL").all() as {json:string}[])this.process(JSON.parse(row.json) as ClearOperation);}
 private createSliceYield(allowTimerDelay=false){
  let sliceStart=performance.now();
  return async()=>{
   if(allowTimerDelay&&performance.now()-sliceStart>=12){await new Promise<void>(resolve=>setTimeout(resolve,4));sliceStart=performance.now();}
   else{await new Promise<void>(resolve=>setImmediate(resolve));}
  };
 }
 /** A single runner yields after every durable target, keeping HTTP and heartbeats live. */
 resumeCooperatively(options:{background?:boolean}={}):Promise<void>{
  if(this.processing)return this.processing;if(this.closing)return Promise.resolve();
  this.processing=(async()=>{await new Promise<void>(resolve=>setImmediate(resolve));
   const rows=this.service.store.db.prepare("SELECT json FROM content_operations WHERE kind='library-clear' AND json_extract(json,'$.state')='WAITING' AND json_extract(json,'$.scope.retention') IS NULL").all() as {json:string}[];
   const yieldNext=this.createSliceYield(options.background===true),now=Date.now();
   for(const row of rows){
    if(this.closing)break;
    const op=JSON.parse(row.json) as ClearOperation;
    if(options.background&&(this.idleBackoff.get(op.id)?.nextAt??0)>now)continue;
    await this.stepsAsync(op,yieldNext);
   }
  })().finally(()=>{this.processing=undefined;});return this.processing;
 }
 async stop():Promise<void>{this.closing=true;await this.processing;}
 resumeAutomatic(){for(const _ of this.automaticSteps()){}}
 resumeAutomaticCooperatively(options:{background?:boolean}={}):Promise<void>{
  if(this.processing)return this.processing;if(this.closing)return Promise.resolve();
  this.processing=(async()=>{await new Promise<void>(resolve=>setImmediate(resolve));
   if(this.closing)return;
   const store=this.service.store,cursor=store.cached<number>('library-retention:pending-cursor')??0;
   const rows=store.db.prepare("SELECT rowid ordinal,json FROM content_operations WHERE rowid>? AND kind='library-clear' AND json_extract(json,'$.state')='WAITING' AND json_extract(json,'$.scope.retention') IS NOT NULL ORDER BY rowid LIMIT 10").all(cursor) as {ordinal:number;json:string}[];
   const yieldNext=this.createSliceYield(options.background===true),now=Date.now();
   for(const row of rows){
    if(this.closing)break;
    const op=JSON.parse(row.json) as ClearOperation;
    if(options.background&&(this.idleBackoff.get(op.id)?.nextAt??0)>now)continue;
    await this.stepsAsync(op,yieldNext);
   }
   store.cache('library-retention:pending-cursor',rows.length===10?rows.at(-1)!.ordinal:0);
  })().finally(()=>{this.processing=undefined;});return this.processing;
 }
 private *automaticSteps():Generator<void,void>{
  const store=this.service.store,cursor=store.cached<number>('library-retention:pending-cursor')??0;
  const rows=store.db.prepare("SELECT rowid ordinal,json FROM content_operations WHERE rowid>? AND kind='library-clear' AND json_extract(json,'$.state')='WAITING' AND json_extract(json,'$.scope.retention') IS NOT NULL ORDER BY rowid LIMIT 10").all(cursor) as {ordinal:number;json:string}[];
  for(const row of rows)yield* this.steps(JSON.parse(row.json) as ClearOperation);
  store.cache('library-retention:pending-cursor',rows.length===10?rows.at(-1)!.ordinal:0);
 }
}
