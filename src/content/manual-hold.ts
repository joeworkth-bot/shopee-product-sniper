import {existsSync,readFileSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {bangkokDate} from '../core/use-events.js';
import {verifiedOwnerPid} from '../files.js';
import type {Asset,Batch,ContentJob,MetaRequest} from './contracts.js';
import {hydratePromptJson} from './database.js';
import {sha256} from './copy-review.js';
import {contained} from './media.js';
import {MAX_RECOVERY_CHECKS} from './recovery.js';
import type {ContentService} from './service.js';

export interface ManualHoldResult {outcome:'unknown';requestId:string;jobIds:string[];productId:string;dailySetId:string;at:string}
export interface ManualHoldCommand {hash:string;result:ManualHoldResult}
export interface ManualHoldPreview {fingerprint:string;requestId:string;outcome:'unknown';jobIds:string[];productId:string;dailySetId:string;title:string;localDate:string;channels:Array<{jobId:string;channelId:string;name:string}>}
export interface ManualHoldAvailability {available:boolean;reason:string|null;preview:ManualHoldPreview|null}
export interface ManualHoldCommandLookup {actionId:string;recorded:boolean;command:{requestHash:string;result:ManualHoldResult}|null}
export interface ManualHoldFileEvidence {path:string;sha256:string;bytes:number;kind:'checkpoint'|'reference';assetId?:string}

const knownResult=(cp:Record<string,unknown>|null)=>!!(cp&&(cp.conversationUrl||cp.identityBound===true||Array.isArray(cp.referenceIds)&&cp.referenceIds.length||cp.downloadedPath||cp.textPath||cp.videoPath||cp.result||cp.resultId||cp.completed||cp.completedInvalid));
const dormant=(r:MetaRequest)=>r.recovery?.scope==='job'&&r.recovery.checks===MAX_RECOVERY_CHECKS&&r.recovery.exhausted===true&&!r.recovery.manual&&!r.recovery.nextCheckAt;
const same=isDeepStrictEqual;
const pathKey=(p:string)=>process.platform==='win32'?resolve(p).toLowerCase():resolve(p);

// Only fixed guard text may leave the GET preview boundary. Parser/filesystem/SQL errors can contain private evidence.
const unavailableReasons=[
  "Job not found",
  "Batch not found",
  "Original request is already held",
  "An unidentified blocked or exhausted deferred original request is required",
  "รอตรวจคำขอเดิมให้ครบและพักรอบตรวจ ก่อนยืนยันผลไม่ทราบ",
  "พักคิวของวันนี้ก่อนยืนยัน · ชุดข้ามวันใช้คำสั่งนี้ไม่ได้",
  "Active run in progress; รอและพักการทำงานก่อน",
  "พักการผลิตและส่งก่อนยืนยัน",
  "Meta owner is busy; รอให้การทำงานจบก่อน",
  "Job operation in progress; รอการทำงานจบก่อน",
  "Known result/conversation or another pending request requires reconciliation",
  "Original request identity/prompt changed",
  "Original request/checkpoint/Prompt changed",
  "Original evidence file missing",
  "Original durable checkpoint missing",
  "Original durable checkpoint changed",
  "Original reference identity missing",
  "Original reference identity changed",
  "Original reference missing",
  "Original reference hash changed",
  "Another pending request requires reconciliation",
  "Known result package/media requires reconciliation",
  "Existing publication queue/result requires reconciliation",
  "พักโทรศัพท์และรอ lease จบก่อนยืนยัน",
  "รอการทำงานโทรศัพท์และ native owner จบก่อนยืนยัน"
];
export function manualHoldUnavailableReason(error:unknown):string {return error instanceof Error&&unavailableReasons.includes(error.message)?error.message:'ตรวจหลักฐานหรือเงื่อนไขไม่สำเร็จ · อ่านสถานะและตรวจไฟล์ก่อน';}

/** One synchronous read invocation. No reconciliation, locks, writes or reusable cache. */
export function manualHoldSnapshot(s:ContentService,id:string,owned=false,at=new Date().toISOString()){
  const db=s.store.db;
  const target=db.prepare('SELECT batch_id,product_id FROM jobs WHERE id=?').get(id) as {batch_id:string;product_id:string}|undefined;
  if(!target)throw Error('Job not found');
  const batchRow=db.prepare("SELECT id,daily_set_id,json_extract(json,'$.localDate') localDate,json_extract(json,'$.state') state FROM batches WHERE id=?").get(target.batch_id) as {id:string;daily_set_id:string;localDate:string;state:Batch['state']}|undefined;
  if(!batchRow)throw Error('Batch not found');
  const batch={id:batchRow.id,dailySetId:batchRow.daily_set_id,localDate:batchRow.localDate,state:batchRow.state};
  const cohort=(db.prepare(`SELECT j.json FROM jobs j WHERE j.batch_id=? AND j.product_id=? AND j.revision=(SELECT MAX(p.revision) FROM jobs p WHERE p.batch_id=j.batch_id AND p.channel_id=j.channel_id AND p.product_id=j.product_id) ORDER BY j.rowid`).all(target.batch_id,target.product_id) as {json:string}[]).map(r=>hydratePromptJson<ContentJob>(db,r.json)).sort((a,b)=>a.id.localeCompare(b.id));
  const job=cohort.find(j=>j.id===id),request=job?.operationId?s.store.request(job.operationId):undefined;
  if(s.store.cached('manual-hold-receipt:'+job?.operationId))throw Error('Original request is already held');
  if(!job?.studio||!request||request.jobId!==id||request.stage!==job.stage||!['SUBMITTING','SUBMITTED','WAITING'].includes(request.status)||!['BLOCKED','DEFERRED'].includes(job.state))throw Error('An unidentified blocked or exhausted deferred original request is required');
  const deferred=job.state==='DEFERRED';
  if(deferred&&(request.status!=='WAITING'||!dormant(request)||job.checkpoint?.sendAttempted!==true))throw Error('รอตรวจคำขอเดิมให้ครบและพักรอบตรวจ ก่อนยืนยันผลไม่ทราบ');
  if(batch.state!=='PAUSED'||batch.localDate!==bangkokDate(at))throw Error('พักคิวของวันนี้ก่อนยืนยัน · ชุดข้ามวันใช้คำสั่งนี้ไม่ได้');
  const runs=s.store.runs();
  if(s.preparing.size||runs.some(r=>r.state==='RUNNING'||r.state==='WAITING_RESULTS'))throw Error('Active run in progress; รอและพักการทำงานก่อน');
  const controls=s.repos.settings.get('workspace:controls')?.value;
  const policyRow=db.prepare('SELECT revision,json FROM android_policy WHERE id=1').get() as {revision:number;json:string}|undefined;
  const policy=policyRow?JSON.parse(policyRow.json) as {enabled:boolean;productionEnabled:boolean;publishingEnabled:boolean}:undefined;
  if(controls?.state==='applying'||controls?.desired&&(controls.desired as {production?:boolean;upload?:boolean}).production||controls?.desired&&(controls.desired as {upload?:boolean}).upload||policy?.enabled&&(policy.productionEnabled||policy.publishingEnabled)||!controls&&!policy)throw Error('พักการผลิตและส่งก่อนยืนยัน');
  if(!owned&&verifiedOwnerPid(join(s.root,'state'),'.meta-main-owner.json'))throw Error('Meta owner is busy; รอให้การทำงานจบก่อน');
  if(cohort.some(j=>!j.studio||s.isJobBusy(j.id)&&(!owned||j.id!==id))||s.preparing.has(batch.id))throw Error('Job operation in progress; รอการทำงานจบก่อน');
  if(cohort.some(j=>j.conversationUrl||j.videoAssetId||j.sceneAssetId||knownResult(j.checkpoint)||j.studio?.videoRequestId||j.studio?.videoReceivedAt||j.studio?.videoConversationUrl||j.studio?.caption.sourceRequestId||j.id!==id&&(j.operationId||j.submissions>0||j.checkpoint?.sendAttempted||!['DRAFT','PREPARING','READY','QUEUED','CANCELLED'].includes(j.state)))||knownResult(request.checkpoint))throw Error('Known result/conversation or another pending request requires reconciliation');
  if(job.checkpoint?.jobId!==id||job.checkpoint?.requestId!==request.id||job.checkpoint?.stage!==request.stage||typeof job.checkpoint?.prompt!=='string'||sha256(job.checkpoint.prompt)!==request.promptHash)throw Error('Original request identity/prompt changed');
  if(deferred&&(!same(job.checkpoint,request.checkpoint)||job.plan.videoPrompt!==job.checkpoint.prompt||job.studio.promptHash&&job.studio.promptHash!==request.promptHash))throw Error('Original request/checkpoint/Prompt changed');

  const files=new Map<string,{evidence:ManualHoldFileEvidence;bytes:Buffer}>(),assets=new Map<string,Asset>();
  const file=(path:string,kind:ManualHoldFileEvidence['kind'],assetId?:string)=>{
    const safe=contained(s.root,path),key=pathKey(safe),cached=files.get(key);
    if(cached)return cached;
    if(!statSync(safe).isFile())throw Error('Original evidence file missing');
    const bytes=readFileSync(safe),evidence:ManualHoldFileEvidence={path:safe,sha256:sha256(bytes),bytes:bytes.length,kind,...(assetId?{assetId}:{})},result={evidence,bytes};files.set(key,result);return result;
  };
  const checkpoint=(j:ContentJob,r:MetaRequest|undefined,required:boolean)=>{
    const path=join(s.root,'channels',j.channelId,batchDate(j.batchId),'jobs',j.id,'r'+j.revision,...(j.operationId?[j.operationId]:[]),j.stage+'-checkpoint.json');
    // contained() also rejects an existing linked parent when the leaf is missing.
    const safe=contained(s.root,path);
    if(!existsSync(safe)){if(required)throw Error('Original durable checkpoint missing');return;}
    const proof=file(safe,'checkpoint'),cp=JSON.parse(proof.bytes.toString('utf8')) as Record<string,unknown>;
    if(cp.jobId!==j.id||cp.requestId!==j.operationId||cp.stage!==j.stage||!same(cp,j.checkpoint)||r?.checkpoint&&!same(cp,r.checkpoint))throw Error('Original durable checkpoint changed');
    return proof.evidence;
  };
  const dates=new Map([[batch.id,batch.localDate]]);
  function batchDate(batchId:string):string {const known=dates.get(batchId);if(known)return known;const row=db.prepare("SELECT json_extract(json,'$.localDate') localDate FROM batches WHERE id=?").get(batchId) as {localDate:string}|undefined;if(!row)throw Error('Batch not found');dates.set(batchId,row.localDate);return row.localDate;}
  const references=(j:ContentJob,r:MetaRequest)=>{
    const refs=r.checkpoint?.references;
    if(!Array.isArray(refs)||refs.length!==2)throw Error('Original reference identity missing');
    const expected=[j.channel.presenterAssetId,j.product.productAssetId];
    for(let i=0;i<expected.length;i++){
      const assetId=expected[i],ref=refs[i] as Record<string,unknown>|null;
      if(!assetId||!ref||ref.role!==(i===0?'presenter':'product')||typeof ref.path!=='string'||typeof ref.sha256!=='string')throw Error('Original reference identity changed');
      const asset=assets.get(assetId)??s.store.asset(assetId);if(!asset)throw Error('Original reference missing');assets.set(assetId,asset);
      if(asset.role!==ref.role||pathKey(asset.path)!==pathKey(ref.path)||asset.sha256!==ref.sha256)throw Error('Original reference identity changed');
      const proof=file(asset.path,'reference',assetId).evidence,stored=i===0?j.studio?.presenterSha256:j.studio?.imageSha256;
      if(proof.sha256!==asset.sha256||proof.bytes!==asset.bytes||stored&&stored!==proof.sha256)throw Error('Original reference hash changed');
    }
  };
  for(const j of cohort)checkpoint(j,j.id===id?request:undefined,deferred&&j.id===id);
  if(deferred)references(job,request);

  const pending=(db.prepare("SELECT json FROM meta_requests WHERE id<>? AND status IN ('SUBMITTING','SUBMITTED','WAITING') ORDER BY rowid").all(request.id) as {json:string}[]).map(r=>hydratePromptJson<MetaRequest>(db,r.json));
  const historical: Array<{request:MetaRequest;job:ContentJob}>=[];
  const ids=pending.map(r=>r.jobId),related=ids.length?(db.prepare(`SELECT json FROM jobs WHERE id IN (${ids.map(()=>'?').join(',')}) ORDER BY rowid`).all(...ids) as {json:string}[]).map(r=>hydratePromptJson<ContentJob>(db,r.json)):[];
  const relatedById=new Map(related.map(j=>[j.id,j]));
  for(const r of pending){
    const cp=r.checkpoint,refs=cp?.referenceIds,j=relatedById.get(r.jobId);
    const legacy=r.status==='WAITING'&&dormant(r)&&!!cp&&!('identityBound' in cp)&&cp.jobId===r.jobId&&cp.requestId===r.id&&cp.stage===r.stage&&cp.sendAttempted===true&&typeof cp.conversationUrl==='string'&&/^https:\/\/www\.meta\.ai\/prompt\/[A-Za-z0-9_-]+\/?$/.test(cp.conversationUrl)&&Array.isArray(refs)&&refs.length===2&&refs.every(v=>typeof v==='string'&&/^\d+$/.test(v))&&new Set(refs).size===2&&typeof cp.prompt==='string'&&sha256(cp.prompt)===r.promptHash;
    if(!legacy||!j||j.state!=='DEFERRED'||!j.studio||j.operationId!==r.id||j.stage!==r.stage||s.isJobBusy(j.id)||!same(j.checkpoint,cp)||j.plan.videoPrompt!==cp!.prompt||j.studio.promptHash&&j.studio.promptHash!==r.promptHash||j.conversationUrl&&j.conversationUrl!==cp!.conversationUrl||j.videoAssetId||j.sceneAssetId||j.studio.videoRequestId||j.studio.videoReceivedAt||j.studio.caption.sourceRequestId||cp!.downloadedPath||cp!.textPath||cp!.videoPath||cp!.result||cp!.resultId||cp!.completed||cp!.completedInvalid)throw Error('Another pending request requires reconciliation');
    checkpoint(j,r,true);references(j,r);historical.push({request:r,job:j});
  }
  const productId=job.product.shopId+':'+job.product.itemId,jobIds=cohort.map(j=>j.id);
  if(db.prepare(`SELECT 1 FROM packages p JOIN jobs j ON j.id=p.job_id WHERE j.batch_id=? AND j.product_id=? LIMIT 1`).get(batch.id,productId)||db.prepare(`SELECT 1 FROM assets a JOIN jobs j ON j.id=json_extract(a.json,'$.jobId') WHERE j.batch_id=? AND j.product_id=? AND json_extract(a.json,'$.role') IN ('video','scene') LIMIT 1`).get(batch.id,productId))throw Error('Known result package/media requires reconciliation');
  if(db.prepare('SELECT 1 FROM android_queue WHERE daily_set_id=? AND product_id=? LIMIT 1').get(batch.dailySetId,productId)||db.prepare('SELECT 1 FROM product_publications WHERE identity=?').get(sha256([batch.dailySetId,job.product.shopId,job.product.itemId].join(':'))))throw Error('Existing publication queue/result requires reconciliation');
  const deviceRows=db.prepare('SELECT serial,revision,json FROM android_devices ORDER BY rowid').all() as Array<{serial:string;revision:number;json:string}>;
  const deviceStates=db.prepare('SELECT serial,json FROM android_device_state ORDER BY rowid').all() as Array<{serial:string;json:string}>;
  if(deviceRows.some(d=>(JSON.parse(d.json) as {paused:boolean}).paused!==true)||deviceStates.some(d=>(JSON.parse(d.json) as {lease:unknown}).lease))throw Error('พักโทรศัพท์และรอ lease จบก่อนยืนยัน');
  for(const d of deviceRows)if(verifiedOwnerPid(join(s.root,'state','android'),'native-'+sha256(d.serial)+'.owner.json')||verifiedOwnerPid(join(s.root,'state','android','transfers'),'usb-'+sha256(d.serial)+'.owner.json'))throw Error('รอการทำงานโทรศัพท์และ native owner จบก่อนยืนยัน');
  const evidence=[...files.values()].map(f=>f.evidence).sort((a,b)=>a.path.localeCompare(b.path));
  const fingerprint=sha256(JSON.stringify({job,request,cohort,runs,batch,controls,policy:policyRow,historical,deviceRows,deviceStates,files:evidence,day:bangkokDate(at)}));
  return {job,request,cohort,batch,productId,jobIds,fingerprint,evidence,historical};
}

export function previewFromSnapshot(p:ReturnType<typeof manualHoldSnapshot>):ManualHoldPreview {return {fingerprint:p.fingerprint,requestId:p.request.id,outcome:'unknown',jobIds:p.jobIds,productId:p.productId,dailySetId:p.batch.dailySetId,title:p.job.product.title,localDate:p.batch.localDate,channels:p.cohort.map(j=>({jobId:j.id,channelId:j.channelId,name:j.channel.name}))};}
