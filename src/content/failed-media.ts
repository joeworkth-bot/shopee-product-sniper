import {isPermanentlyFailed} from './permanent-failure.js';
import { hydratePromptJson } from './database.js';
import {existsSync,readFileSync,lstatSync,realpathSync,unlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {contained} from './media.js';
import type {ContentService} from './service.js';
import type {ContentJob,MetaRequest} from './contracts.js';
import {ProductionRecovery} from './production-recovery.js';
import {captionDeadlineRecorded} from './recovery.js';
interface Cleanup {jobId:string;requestId:string|null;at:string;completedAt:string|null;originalJob:ContentJob;files:Array<{assetId:string;path:string;sha256:string;bytes:number}>}
const key=(id:string)=>'failed-media-cleanup:'+id;
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function published(s:ContentService,j:ContentJob):boolean{if(s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_queue'").get()&&s.store.db.prepare("SELECT 1 FROM android_queue WHERE (package_id=? OR package_id IN (SELECT id FROM packages WHERE job_id=?)) AND state IN ('IN_PROGRESS','SENT','VERIFIED','UNCERTAIN') LIMIT 1").get(j.id,j.id))return true;return !!s.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('post-intent','submitted','uncertain','published') UNION ALL SELECT 1 FROM publication_receipts WHERE package_id IN (SELECT id FROM packages WHERE job_id=?) AND kind IN ('post-intent','submitted','uncertain','published') LIMIT 1").get(j.id,j.id)||!!s.store.db.prepare("SELECT 1 FROM packages WHERE job_id=? AND json_extract(json,'$.status')='READY' LIMIT 1").get(j.id);}
// Worker checks must not hydrate every historical provider checkpoint per failed job.
function jobRequests(s:ContentService,id:string):MetaRequest[]{return (s.store.db.prepare('SELECT json FROM meta_requests WHERE job_id=? ORDER BY rowid').all(id) as {json:string}[]).map(r=>hydratePromptJson<MetaRequest>(s.store.db,r.json));}
/** This receipt permits an explicit fresh revision; it never resolves or resends the historical provider operation. */
export function cleanFailedRequeue(s:ContentService,j:ContentJob):boolean{
 const receipt=s.store.cached<Cleanup>(key(j.id)),chain=new ProductionRecovery(s.store).chain(j.id);
 if(chain?.state!=='failed'||chain.activeJobId!==j.id||published(s,j))return false;
 const requests=jobRequests(s,j.id),pending=requests.filter(r=>['SUBMITTING','SUBMITTED','WAITING'].includes(r.status));
 if(receipt?.completedAt&&receipt.jobId===j.id&&receipt.requestId===(j.operationId??null)&&!j.videoAssetId){
  return pending.length===0||pending.every(r=>r.stage==='caption'&&!r.recovery?.manual&&r.id===j.operationId&&captionDeadlineRecorded(s,r))&&requests.some(r=>r.stage==='ugc'&&r.status==='COMPLETED'&&r.checkpoint?.completed&&r.checkpoint.downloadedSha256===(receipt.originalJob.studio?.rawVideoSha256??receipt.originalJob.technical?.sha256));
 }
 return j.state==='FAILED'&&(pending.length===0&&!s.unresolved(j)||pending.every(r=>r.stage==='caption'&&!r.recovery?.manual&&r.id===j.operationId&&captionDeadlineRecorded(s,r))&&requests.some(r=>r.stage==='ugc'&&r.status==='COMPLETED'&&r.checkpoint?.completed));
}
/** Delete only exact verified video files for terminal failed work, retaining durable metadata and history. */
export function cleanupFailedMedia(s:ContentService,id:string):boolean{
 const idx=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
 const row=s.store.db.prepare(`SELECT state,channel_id,product_id,json_extract(json,'$.operationId') operation_id FROM jobs ${idx} WHERE id=?`).get(id) as {state:string;channel_id:string;product_id:string;operation_id:string|null}|undefined;
 if(!row||row.state==='FAILED'||isPermanentlyFailed(s.store,row.channel_id,row.product_id)||s.isJobBusy(id))return false;
 const chain=new ProductionRecovery(s.store).chain(id);
 if(chain?.state!=='failed'||chain.activeJobId!==id||published(s,{id} as ContentJob))return false;
 const requests=jobRequests(s,id).filter(r=>['SUBMITTING','SUBMITTED','WAITING'].includes(r.status));
 if(requests.some(r=>r.stage!=='caption'||r.recovery?.manual||r.id!==row.operation_id||!captionDeadlineRecorded(s,r)))return false;
 let receipt=s.store.cached<Cleanup>(key(id));if(receipt?.completedAt)return true;
 const j=s.getJob(id),release=s.claimJobOperation(id);try{
  if(!receipt){const files=(s.store.db.prepare("SELECT json FROM assets WHERE json_extract(json,'$.jobId')=? AND json_extract(json,'$.role')='video'").all(id) as {json:string}[]).map(row=>{const v=JSON.parse(row.json);return {assetId:v.id,path:v.path,sha256:v.sha256,bytes:v.bytes};});receipt={jobId:id,requestId:j.operationId??null,at:new Date().toISOString(),completedAt:null,originalJob:structuredClone(j),files};
   // Verify the whole deletion set before publishing its durable intent.
   for(const f of files){const file=contained(s.root,f.path);if(!existsSync(file)||lstatSync(file).isSymbolicLink()||contained(s.root,realpathSync(file))!==realpathSync(file)||readFileSync(file).length!==f.bytes||hash(readFileSync(file))!==f.sha256)throw Error('Failed video missing or changed; cleanup refused');if(s.store.db.prepare("SELECT 1 FROM assets WHERE id<>? AND json_extract(json,'$.path')=? LIMIT 1").get(f.assetId,f.path))throw Error('Failed video is shared; cleanup refused');}
   s.store.cache(key(id),receipt);
  }
  // Resume revalidates every remaining file, sharing, and upload fences before any deletion.
  if(published(s,s.getJob(id)))throw Error('Publication appeared during cleanup');
  const otherAssets=(s.store.db.prepare("SELECT json FROM assets WHERE json_extract(json,'$.role')='video'").all() as {json:string}[]).map(row=>JSON.parse(row.json) as {id:string;path:string});
  for(const f of receipt.files){const file=contained(s.root,f.path);if(otherAssets.some(a=>a.id!==f.assetId&&contained(s.root,a.path).toLowerCase()===file.toLowerCase()))throw Error('Failed video is shared; cleanup refused');if(existsSync(file)&&(lstatSync(file).isSymbolicLink()||contained(s.root,realpathSync(file))!==realpathSync(file)||hash(readFileSync(file))!==f.sha256))throw Error('Failed video changed after cleanup intent');}
  for(const f of receipt.files){const file=contained(s.root,f.path);if(!existsSync(file))continue;if(lstatSync(file).isSymbolicLink()||contained(s.root,realpathSync(file))!==realpathSync(file)||hash(readFileSync(file))!==f.sha256)throw Error('Failed video changed after cleanup intent');unlinkSync(file);}
  s.store.db.transaction(()=>{const current=s.getJob(id);current.videoAssetId=null;current.technical=null;current.state='NEEDS_FIX';current.error=chain.issue?.reason??current.error;receipt!.completedAt=new Date().toISOString();s.store.cache(key(id),receipt!);s.saveJob(current);}).immediate();return true;
 }finally{release();}
}
