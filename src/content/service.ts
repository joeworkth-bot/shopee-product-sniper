import {isShopeePromptStudio} from './shopee-prompt-studio.js';
import {isPermanentlyFailed,isUnknownProviderFailure,clearPermanentFailure,assertNotPermanentlyFailed} from './permanent-failure.js';
import {productionRetryWork} from '../analytics/events.js';
import {cleanFailedRequeue} from './failed-media.js';
import {isRestoredHistory,isProductRetired,syncRetiredProducts} from './product-retirement.js';
import {confirmedNoVideo} from './no-video-result.js';
import {confirmedExhaustedUnknownRetry,confirmedShopeeTurnDeadline,deferResult,isolatedProduct,identifiedMetaRequest,partialInterruptedSend,interruptedSendFingerprint,INTERRUPTED_SEND_HOLD,pendingRequest} from './recovery.js';
import {ProductionDrain} from './production-drain.js';
import {assertNoAccountLimit} from './account-limit.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Repositories } from '../storage/repositories.js';
import type { createSelectionService } from '../core/selection-service.js';
import { channelSchema, planSchema, type Asset, type Batch, type Channel, type ContentJob, type ContentSettings, type ProductSnapshot } from './contracts.js';
import { ContentStore, hydratePromptJson } from './database.js';
import { renderPlan } from './prompts.js';
import { configFor, configurationIssues, executionBlock, providerCapabilities } from './creative-config.js';
import { compilePlan, validateCompiled } from './compiler.js';
import { DEFAULT_INFERENCE } from './creative-plan.js';
import { buildPackage, contained, digest, fetchProductImage, saveImage, publishPackage, registerVideo } from './media.js';
import {copyReviewHash,sha256,duplicateCta} from './copy-review.js';
import {analysisKey} from './meta-planner.js';
import type {ContentRun,ContentPackage} from './contracts.js';
import {templateSettings,resolvePromptTemplates,renderTemplates,type PromptTemplates,promptOverridesSchema} from './prompt-templates.js';
import {bundleConflicts,buildPromptBundle,type PromptBundleOutput} from './prompt-bundle.js';
import {assertAccountAvailable,accountQuarantined} from './account-quarantine.js';
import {directProblems,captionCheck,directPeers} from './direct.js';
import {presetSnapshot,validateProductionPrompt,captionPolicyFor,upgradeDiscoveryTags,type ProductionPrompt} from './prompt-presets.js';
import {dataWaiting,knownUnsent,replacementObservation} from './product-data.js';
import {productionChannels,libraryCleared,channelControl} from './lifecycle.js';
import {renderProductionPrompt} from './prompt-render.js';
import {jobIndex,assignJobIndex} from './job-index.js';
import {acquireLock,atomicJson,verifiedOwnerPid} from '../files.js';
import {bangkokDate} from '../core/use-events.js';
import {AndroidQueue} from '../android/queue.js';
import {productionRetryReason,productionRetryLatestFingerprint,type ProductionRetryBody} from './production-retry.js';
import {ProductionRecovery} from './production-recovery.js';
import {ProductionQueue} from './production-queue.js';
import {isWorkspaceHidden} from './workspace-reset.js';

import {manualHoldSnapshot,previewFromSnapshot,manualHoldUnavailableReason,type ManualHoldPreview,type ManualHoldAvailability,type ManualHoldCommandLookup,type ManualHoldResult,type ManualHoldCommand} from './manual-hold.js';

const timestamp=()=>new Date().toISOString();
export class ContentService {
  preparing = new Set<string>();
  accountQuarantined():boolean{return accountQuarantined(this.root);}
  readonly shutdown = new AbortController();
  private operations = new Set<string>();
  isJobBusy(id:string):boolean{return this.operations.has(id);}
  hasBusyJob():boolean{return this.operations.size>0;}
  activeOperationCount():number{return this.operations.size;}
  claimJobOperation(id:string):()=>void{return this.guard(id);}
  private guard(id: string): () => void {if(this.operations.has(id))throw new Error('Job operation in progress');this.operations.add(id);return()=>{this.operations.delete(id);};}
  constructor(readonly root: string, readonly store: ContentStore, readonly repos: Repositories,
    readonly selection: ReturnType<typeof createSelectionService>) {
    syncRetiredProducts(store,repos);
    if(!store.settings()) store.putSettings({pythonPath:'C:\\Data\\ShopeeSniper\\python-venv\\Scripts\\python.exe',waitSeconds:600,headed:false});
    if(!store.channels().length) for(let i=1;i<=3;i++) store.putChannel({...channelSchema.parse({name:`ช่อง ${i}`,subtitles:false}),id:`channel-0${i}`,revision:1,updatedAt:timestamp()});
  }
  settings(): ContentSettings {const s=this.store.settings()!;return {...s,resultCheckDelaySeconds:s.resultCheckDelaySeconds??180,promptTemplates:templateSettings(s.promptTemplates)};}
  sharedProductionPrompt():ProductionPrompt|undefined{const s=this.store.cached<ProductionPrompt>('production-prompt:shared');return s?{...s,text:upgradeDiscoveryTags(s.text)}:undefined;}
  effectiveProductionChannel(channel:Channel):Channel {const prompt=this.sharedProductionPrompt();return prompt?{...channel,productionPrompt:prompt}:channel;}
  promptFrozen(job:ContentJob):boolean{return !!(job.operationId||job.submissions||job.checkpoint?.sendAttempted||job.videoAssetId||job.studio?.videoRequestId||job.studio?.caption.sourceRequestId||this.store.db.prepare("SELECT 1 FROM meta_requests WHERE job_id=? AND stage IN ('analysis','cover','ugc')").get(job.id));}
  jobPrompt(job:ContentJob):{text:string;kind:'request'|'preview'|'original';error:string|null}{
    if(this.promptFrozen(job)||!job.studio?.presetId)return {text:job.plan.videoPrompt,kind:'request',error:null};
    const retry=this.store.cached<{promptSource:string;originalJobId:string}>('production-retry:'+job.id);
    if(retry?.promptSource==='original'){const original=job.plan.videoPrompt||this.store.job(retry.originalJobId)?.plan.videoPrompt;if(original)return {text:original,kind:'original',error:null};}
    const prompt=retry?.promptSource==='original'?job.studio.template:this.sharedProductionPrompt()?.text??job.studio.template;
    try{return {text:renderProductionPrompt(job.product.title,prompt,jobIndex(this.store.db,job.id)),kind:'preview',error:null};}catch(e){return {text:'',kind:'preview',error:e instanceof Error?e.message:'Prompt ไม่พร้อม'};}
  }
  private shareProductionPrompt(prompt:ProductionPrompt,except:string):void {
    const rows=this.store.db.prepare('SELECT id,json FROM channels').all() as {id:string;json:string}[];
    for(const row of rows){if(row.id===except||channelControl(this.store,row.id).state==='ARCHIVED')continue;const original=hydratePromptJson<Channel>(this.store.db,row.json);
      if(JSON.stringify(original.productionPrompt)===JSON.stringify(prompt))continue;
      this.store.putChannel({...original,productionPrompt:{...prompt},revision:original.revision+1,updatedAt:timestamp()});
    }
    this.store.cache('production-prompt:shared',{...prompt});
  }
  updateTemplates(expectedRevision:number,templates:PromptTemplates){const current=this.settings();if(current.promptTemplates!.revision!==expectedRevision)throw new Error('Template revision conflict');const next={version:1 as const,revision:expectedRevision+1,templates};this.store.putSettings({...current,promptTemplates:next});return next;}
  previewTemplates(channelId:string,productName:string,productUrl:string,templates?:PromptTemplates,promptOverrides?:Partial<PromptTemplates>){const saved=this.store.channel(channelId);if(!saved)throw new Error('Channel not found');const channel=promptOverrides?{...saved,promptOverrides:promptOverridesSchema.parse(promptOverrides)}:saved,settings=this.settings(),snapshot=resolvePromptTemplates(templates?{...settings,promptTemplates:{...settings.promptTemplates!,templates}}:settings,channel);const rendered=renderTemplates(snapshot,{product_name:productName,product_url:productUrl,product_analysis:'ยังไม่ได้วิเคราะห์ภาพ',channel_name:channel.name,channel_style:channel.style,duration_seconds:String(channel.duration)});return {snapshot,rendered,constraints:{platform:'shopee_video',category:'shoes',aspectRatio:'9:16',duration:channel.duration,captionCharacters:[140,150],disjointChannelTags:true},references:{product:'แนบรูปสินค้าจริง',presenter:channel.presenterAssetId}};}
  updateProductionPrompt(id:string,revision:number,productionPrompt:ProductionPrompt):Channel {
    const current=this.store.channel(id);if(!current||current.revision!==revision)throw new Error('Channel revision conflict');
    validateProductionPrompt(productionPrompt.text);
    // Read the stored snapshot directly: the general channel read adapter adds
    // legacy defaults that must not become unrelated edits in a prompt-only save.
    const row=this.store.db.prepare('SELECT json FROM channels WHERE id=?').get(id) as {json:string};
    const original=hydratePromptJson<Channel>(this.store.db,row.json);
    if(channelControl(this.store,id).state==='ARCHIVED')throw Error('Archived channel Prompt is historical');
    return this.store.db.transaction(()=>{const next={...original,productionPrompt:{...productionPrompt},revision:revision+1,updatedAt:timestamp()};this.store.putChannel(next);this.shareProductionPrompt(productionPrompt,id);return next;}).immediate();
  }
  updateChannel(id: string, revision: number, raw: unknown): Channel {
    const current=this.store.channel(id);if(!current || current.revision!==revision) throw new Error('Channel revision conflict');
    const config=channelSchema.parse(raw);
    if((config.deviceId!==current.deviceId||config.publishingAccountId!==current.publishingAccountId)&&this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_bindings'").get()&&this.store.db.prepare('SELECT 1 FROM android_bindings WHERE channel_id=?').get(id))throw Error('ย้ายบัญชีหรือเครื่องผ่านขั้นตอนตรวจ binding เท่านั้น');
    if(config.productionPrompt){validateProductionPrompt(config.productionPrompt.text);config.duration=10;config.language='ไทย';config.audio=true;config.imageFirst=true;config.subtitles=false;delete config.creative;}
    const creative=configFor(config),creativeIssues=configurationIssues(creative,config.duration,config.language);
    if(creativeIssues.length)throw new Error(creativeIssues.join('; '));
    config.creative=creative;config.audio=creative.voice!=='none';config.imageFirst=true;
    for(const [assetId,role] of [[config.presenterAssetId,'presenter'],[config.avatarAssetId,'avatar']] as const) if(assetId && this.store.asset(assetId)?.role!==role) throw new Error('Image role mismatch');
    const next={...config,id,revision:revision+1,updatedAt:timestamp()};return this.store.db.transaction(()=>{this.store.putChannel(next);if(config.productionPrompt&&JSON.stringify(config.productionPrompt)!==JSON.stringify(current.productionPrompt)&&channelControl(this.store,id).state!=='ARCHIVED')this.shareProductionPrompt(config.productionPrompt,id);return next;}).immediate();
  }
  createBatch(commandId: string): Batch {
    const daily=this.selection.read(timestamp());
    if(!daily.dailySetId || daily.selectedCount!==daily.targetCount) throw new Error('A complete configured daily product set is required');
    const command=this.store.db.prepare('SELECT * FROM commands WHERE id=?').get(commandId) as {operation:string;result_id:string}|undefined;
    if(command) {if(command.operation!=='create-batch') throw new Error('Command conflict');return this.getBatch(command.result_id);}
    const existing=this.store.byDailySet(daily.dailySetId);if(existing && existing.selectionRevisionId===daily.selectionRevisionId) return existing;
    if(existing && this.store.db.prepare("SELECT 1 FROM commands WHERE operation='start-batch' AND result_id=?").get(existing.id))throw new Error('Existing batch already started; preserve it and reconcile selection');
    if(existing?.jobs.some(j=>j.submissions>0))throw new Error('Existing batch already submitted; preserve it and reconcile selection');
    const channels=productionChannels(this.store);if(!channels.length)throw new Error('No active channels');
    const batch:Batch={id:randomUUID(),dailySetId:daily.dailySetId,selectionRevisionId:daily.selectionRevisionId!,localDate:daily.localDate,state:'DRAFT',createdAt:timestamp(),jobs:[]};
    for(const item of daily.items.filter(i=>i.status!=='removed')) {
      const observation=this.repos.observations.get(item.observationId);
      if(!observation || !this.repos.observations.isQualified(observation.observationId))throw new Error('Missing complete source observation');
      const product:ProductSnapshot={observationId:item.observationId,dailyItemId:item.dailyItemId,shopId:item.shopId,itemId:item.itemId,rank:item.rank,title:observation.title ?? '',productUrl:observation.productUrl,imageUrl:observation.imageUrl,observedAt:observation.observedAt,productAssetId:null,claims:[]};
      for(const channel of channels.filter(c=>!isPermanentlyFailed(this.store,c.id,item.shopId+':'+item.itemId))) batch.jobs.push({id:randomUUID(),batchId:batch.id,channelId:channel.id,revision:1,state:'DRAFT',stage:channel.imageFirst?'image':'video',
        product:{...product},channel,promptTemplates:resolvePromptTemplates(this.settings(),channel),plan:renderPlan(product,channel),planLocked:false,conversationUrl:null,sceneAssetId:null,videoAssetId:null,error:null,technical:null,review:null,createdAt:timestamp(),updatedAt:timestamp(),submissions:0,checkpoint:null});
    }
    this.store.db.transaction(()=>{this.store.putBatch(batch);for(const job of batch.jobs)this.store.putJob(job);this.store.db.prepare('INSERT INTO commands VALUES(?,?,?)').run(commandId,'create-batch',batch.id);})();
    return batch;
  }
  getBatch(id: string): Batch {const b=this.store.batch(id);if(!b)throw new Error('Batch not found');return b;}
  getBatchState(id:string):Batch['state'] {const row=this.store.db.prepare("SELECT json_extract(json,'$.state') state FROM batches WHERE id=?").get(id) as {state:Batch['state']}|undefined;if(!row)throw new Error('Batch not found');return row.state;}
  getJob(id: string): ContentJob {const job=this.store.job(id);if(!job)throw new Error('Job not found');return job;}
  private manualHoldSnapshot(id:string,owned=false){return manualHoldSnapshot(this,id,owned);}
  manualHoldPreview(id:string):ManualHoldPreview{return previewFromSnapshot(this.manualHoldSnapshot(id));}
  manualHoldAvailability(id:string):ManualHoldAvailability{try{return {available:true,reason:null,preview:this.manualHoldPreview(id)};}catch(error){return {available:false,reason:manualHoldUnavailableReason(error),preview:null};}}
  manualHoldCommand(id:string,actionId:string):ManualHoldCommandLookup {
    let command:ManualHoldCommand|undefined;
    try{command=this.store.cached<ManualHoldCommand>('manual-hold-command:'+actionId);}catch{throw Error('Manual hold command record unavailable');}
    if(!command)return {actionId,recorded:false,command:null};
    const value=command.result;
    if(typeof command.hash!=='string'||!/^[a-f0-9]{64}$/.test(command.hash)||!value||value.outcome!=='unknown'||!Array.isArray(value.jobIds)||!value.jobIds.every(v=>typeof v==='string')||![value.requestId,value.productId,value.dailySetId,value.at].every(v=>typeof v==='string'))throw Error('Manual hold command record unavailable');
    const result:ManualHoldResult={outcome:'unknown',requestId:value.requestId,productId:value.productId,dailySetId:value.dailySetId,jobIds:[...value.jobIds],at:value.at};
    const original=this.store.db.prepare('SELECT job_id FROM meta_requests WHERE id=?').get(result.requestId) as {job_id:string}|undefined;
    if(!original||original.job_id!==id)throw Error('Manual hold command target conflict');
    return {actionId,recorded:true,command:{requestHash:command.hash,result}};
  }
  manualHold(id:string,commandId:string,body:{fingerprint:string;operatorNotFound:boolean;acknowledgeUnknown:boolean}):ManualHoldResult {
    if(body.operatorNotFound!==true||body.acknowledgeUnknown!==true)throw Error('ยืนยันผลตรวจด้วยมือและยอมรับว่าผลจริงยังไม่ทราบ');
    if(!/^[A-Za-z0-9_-]{8,128}$/.test(commandId)||!/^[a-f0-9]{64}$/.test(body.fingerprint))throw Error('Invalid manual hold command');
    const key='manual-hold-command:'+commandId,hash=sha256(JSON.stringify([id,body])),prior=this.store.cached<ManualHoldCommand>(key);
    if(prior){if(prior.hash!==hash)throw Error('Manual hold command conflict');return prior.result;}
    this.manualHoldSnapshot(id);
    const releaseAccount=acquireLock(join(this.root,'state'),'.meta-main-owner.json');let releaseJob:(()=>void)|undefined;
    try{releaseJob=this.guard(id);return this.store.db.transaction(()=>{
      const p=this.manualHoldSnapshot(id,true);if(p.fingerprint!==body.fingerprint)throw Error('Manual hold preview conflict; ตรวจรายการใหม่');
      const at=timestamp();if(p.batch.localDate!==bangkokDate(at))throw Error('ชุดข้ามวันแล้ว · อ่านเงื่อนไขใหม่ก่อนยืนยัน');
      const result:ManualHoldResult={outcome:'unknown',requestId:p.request.id,jobIds:p.jobIds,productId:p.productId,dailySetId:p.batch.dailySetId,at};
      this.store.cache('manual-hold-receipt:'+p.request.id,{...result,operatorInspection:'not_found',confirmedBy:'human',originalRequest:structuredClone(p.request),originalJobs:structuredClone(p.cohort),files:structuredClone(p.evidence),historicalHolds:p.historical.map(h=>({requestId:h.request.id,jobId:h.job.id,requestHash:sha256(JSON.stringify(h.request)),jobHash:sha256(JSON.stringify(h.job))}))});
      this.store.putRequest({...p.request,status:'BLOCKED',updatedAt:at});
      const queue=new AndroidQueue(this.store);
      for(const job of p.cohort){queue.suppress(p.batch.dailySetId,p.productId,job.channelId,commandId,at);job.state='CANCELLED';job.error='พักด้วยมือหลังตรวจ Meta ไม่พบ · ผลคำขอเดิมยังไม่ทราบ · ไม่ส่งซ้ำ';this.saveJob(job);}
      this.store.cache(key,{hash,result});this.refreshRuns();return result;
    }).immediate();}finally{releaseJob?.();releaseAccount();}
  }
  saveJob(job: ContentJob): void {job.updatedAt=timestamp();this.store.putJob(job);}
  latestJobs(batch: Pick<Batch,'jobs'>): ContentJob[] {const key=(j:ContentJob)=>JSON.stringify([j.channelId,j.product.shopId,j.product.itemId]),max=new Map<string,number>();for(const job of batch.jobs)max.set(key(job),Math.max(max.get(key(job))??-Infinity,job.revision));return batch.jobs.filter(job=>job.revision===max.get(key(job)));}
  copyConflicts(job:ContentJob,plan=job.plan):string[]{
    const peers=this.latestJobs(this.getBatch(job.batchId)).filter(j=>j.id!==job.id&&j.product.shopId===job.product.shopId&&j.product.itemId===job.product.itemId&&j.plan.grounding&&!j.creativeDraft);
    const errors:string[]=[];
    if(plan.promptBundle)for(const peer of peers)errors.push(...bundleConflicts(plan,peer.plan));
    if(peers.some(j=>plan.script.trim()&&j.plan.script===plan.script||j.plan.caption===plan.caption))errors.push('บทหรือแคปชันซ้ำระหว่างช่อง แก้ถ้อยคำก่อนผลิต');
    if(plan.grounding?.copyPolicy&&peers.some(j=>duplicateCta(plan,j.plan)))errors.push('ปิดคลิป / CTA ซ้ำระหว่างช่อง ต้องเปลี่ยนคำเชิญชวนมากกว่าคำลงท้าย');
    return errors;
  }
  problems(job: ContentJob): string[] {
    if(job.studio)return directProblems(this,job,true);
    const errors:string[]=[];
    if(job.promptDraft)errors.push('ผล Meta ยังไม่ผ่าน: แก้และบันทึกชุด Prompt');
    if(job.plan.promptBundle&&JSON.stringify(job.promptTemplates)!==JSON.stringify(job.plan.promptBundle.templates))errors.push('Template snapshot changed');
    if(job.creativeDraft)errors.push('ร่าง Meta ยังไม่ผ่าน: แก้และบันทึกบทก่อนตรวจ');
    if(!job.plan.grounding)errors.push('เตรียมบทด้วย Meta และตรวจบทก่อนผลิต');
    try{validateCompiled(job.plan,job.product,job.channel);}catch(e){errors.push(e instanceof Error?e.message:'Invalid creative plan');}
    if(job.plan.grounding){
      errors.push(...this.copyConflicts(job));
      if(job.plan.grounding.review.state!=='approved'||job.plan.grounding.review.hash!==copyReviewHash(job.plan))errors.push('ตรวจบท ภาพสินค้า และค่าช่องก่อนยอมรับแผน AI');
      if(job.plan.grounding.analysis.conflicts.length)errors.push('ภาพ/ชื่อสินค้าขัดแย้ง ต้องแก้ข้อมูลหรือรูปก่อนเตรียมใหม่');
      try{const a=job.product.productAssetId?this.store.asset(job.product.productAssetId):undefined;if(!a||a.role!=='product'||a.sha256!==job.plan.grounding.binding.imageSha256||statSync(contained(this.root,a.path)).size>12*1024*1024||sha256(readFileSync(contained(this.root,a.path)))!==a.sha256)errors.push('ภาพวิเคราะห์เปลี่ยน ต้องเตรียมใหม่');}catch{errors.push('ภาพวิเคราะห์ไม่พร้อม ต้องเตรียมใหม่');}
    }
    const config=configFor(job.channel),block=executionBlock(providerCapabilities(config.provider),job.channel.duration);
    if(block)errors.push(block);
    if(job.plan.creative?.metadata.fallback&&!job.planLocked)errors.push('แผนยังไม่ผ่าน: เตรียมบทด้วย Meta ใหม่');
    if(!job.product.title.trim())errors.push('ไม่มีชื่อสินค้า');
    for(const id of [job.product.productAssetId,...(config.presentation==='product_only'?[]:[job.channel.presenterAssetId])]) {const a=id?this.store.asset(id):undefined;if(!a || !existsSync(a.path))errors.push(id?'ไม่พบไฟล์รูปอ้างอิง':'ยังไม่ตั้งรูปสินค้าหรือพิธีกร');}
    if(config.voice!=='none' && !job.plan.script.trim())errors.push('ยังไม่มีบทพูด');
    if(!job.plan.videoPrompt.trim() || (job.channel.imageFirst && !job.plan.imagePrompt.trim()))errors.push('Prompt ไม่ครบ');
    return errors;
  }
  editJob(id: string, raw: unknown): ContentJob {
    const job=this.getJob(id);if(!['DRAFT','READY','BLOCKED'].includes(job.state) || job.submissions || this.unresolved(job))throw new Error('Submitted jobs require a new revision');
    if(job.creativeDraft)throw new Error('แก้ร่าง AI ผ่านแผนครีเอทีฟก่อน');
    const submitted=planSchema.parse(raw);
    if(JSON.stringify(submitted.grounding)!==JSON.stringify(job.plan.grounding))throw new Error('grounding: client cannot replace analysis or review');
    validateCompiled(submitted,job.product,job.channel);
    if(submitted.grounding)throw new Error('grounding: edit the semantic plan and review it again');
    job.plan=submitted;job.planLocked=true;job.state=this.problems(job).length?'DRAFT':'READY';job.error=null;this.saveJob(job);return job;
  }
  editCreative(id:string,raw:unknown):ContentJob {
    const job=this.getJob(id);if(!['DRAFT','READY','BLOCKED'].includes(job.state)||job.submissions||this.unresolved(job))throw new Error('Submitted jobs require a new revision');
    if(!job.plan.creative)throw new Error('Legacy prompt: create a new revision');
    const source=job.creativeDraft?.grounding??job.plan.grounding;
    const grounding=source?{...source,review:{state:'pending' as const,hash:null,at:null}}:undefined;
    const metadata=job.creativeDraft?{attempts:1,failures:[],fallback:false,inference:job.creativeDraft.inference}:job.plan.creative.metadata;
    const compiled=compilePlan(raw,job.product,job.channel,grounding?'Meta.ai':job.plan.model,metadata,grounding);
    this.store.db.prepare('INSERT INTO plan_history VALUES(?,?,?,?)').run(randomUUID(),job.id,JSON.stringify(job),timestamp());job.plan=compiled;
    delete job.creativeDraft;job.planLocked=!grounding;job.state=this.problems(job).length?'DRAFT':'READY';job.error=null;this.saveJob(job);return job;
  }
  editPromptBundle(id:string,expectedHash:string,output:PromptBundleOutput):ContentJob{
    const job=this.getJob(id);if(!job.promptTemplates||!job.analysis||job.submissions||this.unresolved(job)||!['DRAFT','READY','BLOCKED'].includes(job.state))throw new Error('Prompt bundle edit unavailable');
    if(copyReviewHash(job.plan)!==expectedHash)throw new Error('Prompt revision changed; reload before editing');
    const requestId=job.promptDraft?.requestId??job.plan.grounding?.requestId;if(!requestId)throw new Error('Prepare with Meta before editing');
    const next=buildPromptBundle(output,job,requestId);if(job.plan.promptBundle)next.promptBundle!.metaResultHash=job.plan.promptBundle.metaResultHash;else if(job.promptDraft)next.promptBundle!.metaResultHash=sha256(JSON.stringify(job.promptDraft.output));
    const conflicts=this.copyConflicts(job,next);if(conflicts.length)throw new Error(conflicts.join('; '));
    this.store.db.prepare('INSERT INTO plan_history VALUES(?,?,?,?)').run(randomUUID(),job.id,JSON.stringify(job),timestamp());job.plan=next;delete job.promptDraft;delete job.creativeDraft;job.planLocked=false;job.state='DRAFT';job.error=null;this.saveJob(job);return job;
  }
  approveCopy(id:string,expectedHash:string,checks:Record<string,boolean>):ContentJob {
    const job=this.getJob(id);if(job.creativeDraft||job.promptDraft||job.submissions||this.unresolved(job)||!['DRAFT','READY','BLOCKED'].includes(job.state)||!job.plan.grounding)throw new Error('Copy review unavailable');
    if(copyReviewHash(job.plan)!==expectedHash)throw new Error('บทหรือข้อมูลเปลี่ยน โหลดใหม่และตรวจอีกครั้ง');
    if(!checks.image||!checks.claims||!checks.config)throw new Error('ตรวจภาพ ข้ออ้าง และค่าช่องให้ครบ');
    validateCompiled(job.plan,job.product,job.channel);if(job.plan.grounding.analysis.conflicts.length)throw new Error('แก้ภาพ/ชื่อที่ขัดแย้งก่อนยอมรับ');
    const conflicts=this.copyConflicts(job);if(conflicts.length)throw new Error(conflicts.join('; '));
    job.plan.grounding.review={state:'approved',hash:expectedHash,at:timestamp()};job.planLocked=true;job.state=this.problems(job).length?'DRAFT':'READY';job.error=null;this.saveJob(job);return job;
  }
  updateProduct(id: string, claims: ProductSnapshot['claims'], productAssetId: string | null): ContentJob {
    const job=this.getJob(id);if(!['DRAFT','READY','BLOCKED'].includes(job.state) || job.submissions || this.unresolved(job))throw new Error('Product is frozen');
    if(job.studio)throw new Error('Daily product snapshot is frozen; refresh its source evidence or create a new revision');
    if(productAssetId && this.store.asset(productAssetId)?.role!=='product')throw new Error('Product image role mismatch');
    this.store.db.prepare('INSERT INTO plan_history VALUES(?,?,?,?)').run(randomUUID(),job.id,JSON.stringify(job),timestamp());job.product={...job.product,claims,productAssetId};job.plan=renderPlan(job.product,job.channel);delete job.creativeDraft;delete job.promptDraft;delete job.analysis;job.planLocked=false;job.state='DRAFT';this.saveJob(job);return job;
  }
  unresolved(job:ContentJob):boolean {return !!job.checkpoint?.sendAttempted && !job.checkpoint?.downloadedPath && !job.checkpoint?.textPath && !job.checkpoint?.completedInvalid && !confirmedNoVideo(this.store,job) && !confirmedExhaustedUnknownRetry(this.store,job) && !confirmedShopeeTurnDeadline(this.store,job) || !!this.store.db.prepare("SELECT 1 FROM meta_requests WHERE job_id=? AND status IN ('SUBMITTING','SUBMITTED','WAITING') LIMIT 1").get(job.id);}
  hasUnresolvedJobs():boolean {if(this.store.db.prepare("SELECT 1 FROM meta_requests r JOIN jobs j ON j.id=r.job_id WHERE r.status IN ('SUBMITTING','SUBMITTED','WAITING') LIMIT 1").get())return true;const idx=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';return (this.store.db.prepare(`SELECT id FROM jobs ${idx} WHERE json_extract(json,'$.checkpoint.sendAttempted')=1 AND (json_extract(json,'$.checkpoint.downloadedPath') IS NOT NULL)=0 AND (json_extract(json,'$.checkpoint.textPath') IS NOT NULL)=0 AND coalesce(json_extract(json,'$.checkpoint.completedInvalid'),0)=0`).all() as {id:string}[]).some(r=>this.unresolved(this.getJob(r.id)));}
  selectedJobs(id:string,ids:string[]):ContentJob[] {
    const latest=this.latestJobs(this.getBatch(id));if(!Array.isArray(ids)||!ids.length||ids.length>10000||new Set(ids).size!==ids.length)throw new Error('Select1-10000unique jobs');
    const jobs=ids.map(jobId=>latest.find(j=>j.id===jobId));if(jobs.some(j=>!j))throw new Error('Selected job is outside this batch or superseded');return (jobs as ContentJob[]).sort((a,b)=>a.product.rank-b.product.rank||a.channelId.localeCompare(b.channelId));
  }
  commandRun(id:string,ids:string[],commandId:string,kind:ContentRun['kind']):ContentRun|undefined {
    const prior=this.store.run(commandId);if(prior){if(prior.batchId!==id||prior.kind!==kind||JSON.stringify([...prior.jobIds].sort())!==JSON.stringify([...ids].sort()))throw new Error('Command conflict');return prior;}
    if(this.store.db.prepare('SELECT 1 FROM commands WHERE id=?').get(commandId))throw new Error('Command conflict');return undefined;
  }
  async prepare(id:string,jobIds:string[],commandId:string):Promise<void> {
    assertAccountAvailable(this.root);assertNoAccountLimit(this.store);
    if(this.commandRun(id,jobIds,commandId,'prepare'))return;
    const batch=this.getBatch(id),jobs=this.selectedJobs(id,jobIds);
    if(this.preparing.has(id)||jobs.some(j=>j.submissions||j.planLocked||!['DRAFT','READY','BLOCKED'].includes(j.state)||this.unresolved(j)))throw new Error('Selected preparation is already active, approved or unresolved');
    this.preparing.add(id);for(const job of jobs){job.state='PREPARING';this.saveJob(job);}const previousState=batch.state;if(batch.state!=='RUNNING'){batch.state='PREPARING';this.store.putBatch(batch);}
    const images=new Map<string,Asset>();
    try{
      for(const job of jobs){
        if(this.shutdown.signal.aborted||this.getBatchState(id)==='PAUSED')throw new Error('Preparation paused');
        if(!job.product.productAssetId&&job.product.imageUrl){const key=JSON.stringify([job.product.shopId,job.product.itemId,job.product.imageUrl]);let image=images.get(key);if(!image){image=await saveImage(this.root,this.store,await fetchProductImage(job.product.imageUrl),'product');images.set(key,image);}job.product.productAssetId=image.id;}
        const image=job.product.productAssetId?this.store.asset(job.product.productAssetId):undefined;if(!image||image.role!=='product'||image.bytes>12*1024*1024||sha256(readFileSync(contained(this.root,image.path)))!==image.sha256)throw new Error('ต้องมีภาพสินค้าจริงที่ตรวจแฮชแล้วก่อนเตรียมบท');
        this.store.db.prepare('INSERT INTO plan_history VALUES(?,?,?,?)').run(randomUUID(),job.id,JSON.stringify(this.getJob(job.id)),timestamp());
        if(job.promptTemplates)job.promptTemplates=resolvePromptTemplates(this.settings(),job.channel);
        const cached=this.store.cached<NonNullable<ContentJob['analysis']>>(analysisKey(job,image.sha256));if(cached)job.analysis=cached;else delete job.analysis;job.stage=job.analysis?'copy':'analysis';job.runId=commandId;delete job.operationId;job.corrections={};job.checkpoint=null;job.conversationUrl=null;job.planLocked=false;job.error=null;delete job.creativeDraft;delete job.promptDraft;job.plan=renderPlan(job.product,job.channel);
      }
      if(this.shutdown.signal.aborted||this.getBatchState(id)==='PAUSED')throw new Error('Preparation paused');
      this.store.db.transaction(()=>{for(const job of jobs)this.saveJob(job);this.store.putRun({id:commandId,batchId:id,kind:'prepare',jobIds:jobs.map(j=>j.id),state:'RUNNING',createdAt:timestamp()});this.store.db.prepare('INSERT INTO commands VALUES(?,?,?)').run(commandId,'prepare-batch',id);})();
    }catch(e){for(const initial of jobs){const job=this.getJob(initial.id);job.state='DRAFT';job.error=e instanceof Error?e.message:'Preparation unavailable';this.saveJob(job);}batch.state=this.getBatchState(id)==='PAUSED'?'PAUSED':previousState;this.store.putBatch(batch);throw e;}
    finally{this.preparing.delete(id);}
  }
  start(id:string,commandId:string,jobIds?:string[]):Batch {
    assertAccountAvailable(this.root);assertNoAccountLimit(this.store);
    const batch=this.getBatch(id),ids=jobIds??this.store.run(commandId)?.jobIds??this.latestJobs(batch).filter(j=>j.state==='READY').map(j=>j.id);if(this.commandRun(id,ids,commandId,'produce'))return this.getBatch(id);
    const jobs=this.selectedJobs(id,ids);
    if(this.preparing.has(id)||jobs.some(j=>j.state!=='READY'||this.problems(j).length||this.unresolved(j)))throw new Error('Prepare and approve every selected job before starting');
    const hasStarted=!!this.store.db.prepare("SELECT 1 FROM commands WHERE operation='start-batch' AND result_id=?").get(id),daily=this.selection.read(timestamp());
    if(!hasStarted&&(daily.dailySetId!==batch.dailySetId||daily.selectionRevisionId!==batch.selectionRevisionId))throw new Error('Daily selection changed; create a replacement batch');
    this.store.db.transaction(()=>{for(const j of jobs){j.state='QUEUED';j.stage='image';j.runId=commandId;delete j.operationId;j.checkpoint=null;j.conversationUrl=null;this.saveJob(j);}this.store.putRun({id:commandId,batchId:id,kind:'produce',jobIds:jobs.map(j=>j.id),state:'RUNNING',createdAt:timestamp()});batch.state='RUNNING';this.store.putBatch(batch);this.store.db.prepare('INSERT INTO commands VALUES(?,?,?)').run(commandId,'start-batch',id);})();return this.getBatch(id);
  }
  refreshRuns():void {
    // Job plans/reference payloads are not needed to derive run or batch state.
    // Read only scalar metadata, scoped to this synchronous refresh.
    const hasJobIdx=!!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get();
    const hasReqIdx=!!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='meta_request_projection'").get();
    const rows=this.store.db.prepare(`SELECT j.id,j.batch_id,j.channel_id,j.product_id,j.revision,j.state,
      CASE WHEN j.state='NEEDS_FIX' THEN json_extract(j.json,'$.studio') IS NOT NULL ELSE 0 END studio,json_extract(r.json,'$.recovery.exhausted') exhausted
      FROM jobs j ${hasJobIdx?'INDEXED BY content_job_library_projection':''} LEFT JOIN meta_requests r ${hasReqIdx?'INDEXED BY meta_request_projection':''} ON r.id=CASE WHEN j.state='DEFERRED' THEN json_extract(j.json,'$.operationId') END`).all() as Array<{id:string;batch_id:string;channel_id:string;product_id:string;revision:number;state:ContentJob['state'];studio:number;exhausted:number|null}>;
    const byId=new Map(rows.map(j=>[j.id,j])),latest=new Map<string,typeof rows>(),maximum=new Map<string,number>();
    for(const j of rows){const key=j.batch_id+'\0'+j.channel_id+'\0'+j.product_id;maximum.set(key,Math.max(maximum.get(key)??-Infinity,j.revision));}
    for(const j of rows)if(j.revision===maximum.get(j.batch_id+'\0'+j.channel_id+'\0'+j.product_id)){const jobs=latest.get(j.batch_id)??[];jobs.push(j);latest.set(j.batch_id,jobs);}
    const runs=this.store.runs();
    for(const run of runs){if(['COMPLETE','COMPLETE_WITH_ISSUES'].includes(run.state))continue;const jobs=run.jobIds.map(id=>{const j=byId.get(id);if(!j)throw Error('Job not found');return j;});if(run.state==='PAUSED'&&!jobs.every(j=>['NEEDS_REVIEW','NEEDS_FIX','APPROVED','CANCELLED','FAILED'].includes(j.state)))continue;
      const previous=run.state;
      const deferred=jobs.filter(j=>j.state==='DEFERRED'),active=jobs.some(j=>['PREPARING','QUEUED','SUBMITTING','SUBMITTED','WAITING','DOWNLOADED'].includes(j.state));
      if(run.kind==='produce'&&deferred.length&&!active)run.state=deferred.every(j=>!!j.exhausted)?'COMPLETE_WITH_ISSUES':'WAITING_RESULTS';
      else{const finished=run.kind==='prepare'?jobs.every(j=>!['PREPARING','SUBMITTING','SUBMITTED','WAITING','BLOCKED'].includes(j.state)):jobs.every(j=>['NEEDS_REVIEW','NEEDS_FIX','APPROVED','CANCELLED','FAILED'].includes(j.state));if(finished)run.state=jobs.some(j=>j.state==='FAILED'||j.studio&&j.state==='NEEDS_FIX')?'COMPLETE_WITH_ISSUES':'COMPLETE';else if(run.state==='WAITING_RESULTS'&&active)run.state='RUNNING';}
      if(run.state!==previous)this.store.putRun(run);
    }
    for(const batch of this.store.allBatches()){if(this.preparing.has(batch.id))continue;const own=runs.filter(r=>r.batchId===batch.id),active=own.filter(r=>r.state==='RUNNING'),state=active.some(r=>r.kind==='produce')?'RUNNING':active.length?'PREPARING':own.some(r=>r.state==='WAITING_RESULTS')?'WAITING_RESULTS':own.some(r=>r.state==='PAUSED')?'PAUSED':own.some(r=>r.state==='COMPLETE_WITH_ISSUES')?'COMPLETE_WITH_ISSUES':(latest.get(batch.id)??[]).every(j=>['NEEDS_REVIEW','NEEDS_FIX','APPROVED','CANCELLED','FAILED'].includes(j.state))?'COMPLETE':'DRAFT';if(batch.state!==state){batch.state=state;this.store.putBatch(batch);}}
  }
  pause(id:string):Batch {const batch=this.getBatch(id);this.store.db.transaction(()=>{for(const run of this.store.runs(id))if(['RUNNING','WAITING_RESULTS'].includes(run.state)){run.state='PAUSED';this.store.putRun(run);}batch.state='PAUSED';this.store.putBatch(batch);})();return batch;}
  resumeBatch(id:string):Batch {assertNoAccountLimit(this.store);const b=this.getBatch(id),runs=this.store.runs(id).filter(r=>r.state==='PAUSED');if(b.state!=='PAUSED'||!runs.length)throw new Error('Batch has not been started or has no paused run');if(runs.some(r=>r.jobIds.some(id=>['WAITING','SUBMITTED','SUBMITTING'].includes(this.getJob(id).state)||(this.getJob(id).state==='BLOCKED'&&(!this.getJob(id).studio||!!this.getJob(id).operationId)&&!(dataWaiting(this.getJob(id))&&knownUnsent(this,this.getJob(id)))))))throw new Error('Resolve the existing blocked/waiting job first');for(const run of runs){run.state='RUNNING';this.store.putRun(run);}this.refreshRuns();return this.getBatch(id);}
  generationSuppressed(job:Pick<ContentJob,'id'|'batchId'|'channelId'>&{product:Pick<ContentJob['product'],'shopId'|'itemId'>},ignorePermanentFailure=false):boolean {
    const productId=job.product.shopId+':'+job.product.itemId;
    if(isUnknownProviderFailure(this.store,job.channelId,productId)||!ignorePermanentFailure&&isPermanentlyFailed(this.store,job.channelId,productId))return true;
    if(isolatedProduct(this,productId))return true;
    if(isRestoredHistory(this.store,job.id))return true;
    if(isProductRetired(this.store,productId))return true;
    if(isWorkspaceHidden(this.store,job.id)||libraryCleared(this.store,job.id))return true;
    if(ignorePermanentFailure||!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_suppressions'").get())return false;
    const row=this.store.db.prepare('SELECT daily_set_id FROM batches WHERE id=?').get(job.batchId) as {daily_set_id:string}|undefined,setId=row?.daily_set_id;
    return !!setId&&!!this.store.db.prepare('SELECT 1 FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(setId,productId,job.channelId);
  }
  async newRevision(id: string,options?:ProductionRetryBody&{commandId:string;commandHash:string;recoveryMode?:'automatic'|'requeue'}): Promise<ContentJob> {
    if(options?.recoveryMode!=='requeue')assertNotPermanentlyFailed(this.store,id);
    if(options){const prior=this.store.cached<{hash:string;jobId:string}>('production-retry-command:'+options.commandId);if(prior){if(prior.hash!==options.commandHash)throw Error('Retry command conflict');return this.getJob(prior.jobId);}}
    assertNoAccountLimit(this.store);
    const release=this.guard(id);try {
    const job=this.getJob(id),batchRow=this.store.db.prepare('SELECT json FROM batches WHERE id=?').get(job.batchId) as {json:string}|undefined;if(!batchRow)throw new Error('Batch not found');const batch={...(JSON.parse(batchRow.json) as Batch),jobs:[]};
    if(options){if(job.updatedAt!==options.expectedUpdatedAt)throw Error('Job changed; reload before retry');if(options.promptSource==='latest'&&(!options.latestFingerprint||productionRetryLatestFingerprint(this,job)!==options.latestFingerprint))throw Error('Latest snapshot changed; reload preview before retry');const reason=productionRetryReason(this,job,true,true,options.recoveryMode==='requeue');if(reason)throw Error(reason);}
    if(this.generationSuppressed(job,options?.recoveryMode==='requeue'))throw Error('Product/account pair is held or suppressed; no new generation');
    const clean=options?.recoveryMode==='requeue'&&cleanFailedRequeue(this,job);
    if(!clean&&this.unresolved(job)||(!job.studio&&['RUNNING','PREPARING'].includes(batch.state)) || ['PREPARING','QUEUED','SUBMITTING','SUBMITTED','WAITING','DOWNLOADED'].includes(job.state) || (job.submissions>0 && job.state==='BLOCKED'))throw new Error('Resolve existing submission before creating a new revision');
    if(this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind='uncertain'").get(job.id))throw new Error('Reconcile existing post before editing this clip');
    const latest=this.store.db.prepare("SELECT id,json_extract(json,'$.revision') revision FROM jobs INDEXED BY content_job_canonical_revision WHERE batch_id=? AND json_extract(json,'$.channelId')=? AND json_extract(json,'$.product.shopId')=? AND json_extract(json,'$.product.itemId')=? ORDER BY json_extract(json,'$.revision') DESC,rowid DESC LIMIT 1").get(job.batchId,job.channelId,job.product.shopId,job.product.itemId) as {id:string;revision:number}|undefined;
    if(!latest||latest.id!==id)throw new Error('Job revision was superseded');
    const replacement=replacementObservation(this,job);if(replacement&&options?.promptSource!=='latest')throw Error('ข้อมูลสินค้าเปลี่ยน ต้องเลือกข้อมูลและ Preset ล่าสุดจาก Preview ก่อนสร้างรุ่นใหม่');
    const channel=options?.promptSource==='original'?structuredClone(job.channel):this.effectiveProductionChannel(this.store.channel(job.channelId)!);
    const next:ContentJob={...job,id:randomUUID(),revision:latest.revision+1,channel,promptTemplates:resolvePromptTemplates(this.settings(),channel),state:'DRAFT',stage:channel.imageFirst?'image':'video',plan:renderPlan(job.product,channel),planLocked:false,conversationUrl:null,sceneAssetId:null,videoAssetId:null,coverAssetId:null,technical:null,review:null,error:null,checkpoint:null,submissions:0,createdAt:timestamp(),updatedAt:timestamp()};
    delete next.creativeDraft;delete next.promptDraft;delete next.analysis;delete next.operationId;delete next.runId;delete next.corrections;
    if(job.studio){if(!options&&job.product.imageUrl&&job.product.productAssetId&&this.store.asset(job.product.productAssetId)?.sourceUrl)next.product={...job.product,productAssetId:null};next.channel={...channel,duration:10,language:'ไทย',audio:true,imageFirst:true,subtitles:false};next.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:job.studio.sourceRoundId,...presetSnapshot(channel),caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};if(options?.promptSource==='original'){if(job.studio.presetName)next.studio.presetName=job.studio.presetName;else delete next.studio.presetName;next.studio.template=job.studio.template;next.studio.templateRevision=job.studio.templateRevision;if(job.studio.presetId)next.studio.presetId=job.studio.presetId;else delete next.studio.presetId;if(job.studio.captionPolicy)next.studio.captionPolicy=job.studio.captionPolicy;else delete next.studio.captionPolicy;if(job.studio.archetype)next.studio.archetype=job.studio.archetype;if(job.studio.presentationMode)next.studio.presentationMode=job.studio.presentationMode;if(job.studio.hookText!==undefined)next.studio.hookText=job.studio.hookText;if(job.studio.plannedCaption!==undefined)next.studio.plannedCaption=job.studio.plannedCaption;if(job.studio.planCacheKey)next.studio.planCacheKey=job.studio.planCacheKey;if(job.studio.planCacheKey?.startsWith('autopilot-plan-v2:')||job.studio.nativePlan){next.studio.caption={...job.studio.caption};if(job.studio.nativePlan){next.studio.nativePlan=structuredClone(job.studio.nativePlan);if(job.studio.nativePlanRequestId)next.studio.nativePlanRequestId=job.studio.nativePlanRequestId;if(job.studio.nativePostText)next.studio.nativePostText=job.studio.nativePostText;}}if(job.studio.variantSlot)next.studio.variantSlot=job.studio.variantSlot;}next.stage='ugc';next.state='PREPARING';next.runId=randomUUID();next.plan=options?.promptSource==='original'?structuredClone(job.plan):{script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''};delete next.promptTemplates;if(isShopeePromptStudio(next.studio.template)){next.stage='analysis';next.plan={script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''};delete next.studio.plannedCaption;delete next.studio.archetype;delete next.studio.variationSeed;}}
    if(replacement&&next.studio){next.product={...job.product,observationId:replacement.observationId,title:replacement.title!,imageUrl:replacement.imageUrl,productUrl:replacement.productUrl,observedAt:replacement.observedAt,productAssetId:null,claims:[]};next.studio.sourceRoundId=replacement.roundId;next.studio.freshnessAt=replacement.observedAt;next.studio.freshnessObservationId=replacement.observationId;}
    if(clean){next.plan.caption='';next.plan.script='';next.plan.subtitles=[];}
    this.store.db.transaction(()=>{if(options?.promptSource==='latest'&&productionRetryLatestFingerprint(this,job)!==options.latestFingerprint)throw Error('Latest snapshot changed; reload preview before retry');if(!options&&job.state==='BLOCKED'){job.state='CANCELLED';this.saveJob(job);}if(next.studio)assignJobIndex(this.store.db,next.id,job.id);this.store.putJob(next);if(options){this.store.cache('production-retry:'+next.id,{originalJobId:job.id,promptSource:options.promptSource,createdAt:next.createdAt});this.store.cache('production-retry-command:'+options.commandId,{hash:options.commandHash,jobId:next.id});if(options.recoveryMode==='automatic'){new ProductionRecovery(this.store,this.repos).attachRetry(job.id,next.id,options.commandId);new ProductionQueue(this.store).transferRetry(job.id,next.id);new ProductionDrain(this.store,this.repos).transferRetry(job,next);}else{const productId=job.product.shopId+':'+job.product.itemId;clearPermanentFailure(this.store,job.channelId,productId);if(!isProductRetired(this.store,productId)&&this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_suppressions'").get())this.store.db.prepare('DELETE FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').run(batch.dailySetId,productId,job.channelId);new ProductionRecovery(this.store,this.repos).requeue(job.id,next.id);new ProductionQueue(this.store).settle(job.id);}}if(next.studio)this.store.putRun({id:next.runId!,batchId:batch.id,kind:'produce',jobIds:[next.id],state:'RUNNING',createdAt:timestamp()});batch.state=next.studio?'RUNNING':'DRAFT';this.store.putBatch(batch);
      for(const row of this.store.db.prepare("SELECT json FROM packages WHERE json_extract(json,'$.publicationKey')=? AND json_extract(json,'$.status')='READY' ORDER BY rowid DESC").all(`${batch.localDate}:${job.channelId}:${job.product.shopId}:${job.product.itemId}`) as {json:string}[]) {const pkg=JSON.parse(row.json) as ContentPackage;pkg.status='SUPERSEDED';this.store.putPackage(pkg);this.store.db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run(randomUUID(),'content.package_superseded',pkg.id,JSON.stringify(pkg),timestamp());}
    }).immediate();
    for(const row of this.store.db.prepare("SELECT json FROM packages WHERE json_extract(json,'$.channelId')=? AND json_extract(json,'$.product.shopId')=? AND json_extract(json,'$.product.itemId')=? AND json_extract(json,'$.status')='SUPERSEDED' ORDER BY rowid DESC").all(job.channelId,job.product.shopId,job.product.itemId) as {json:string}[]) {const pkg=JSON.parse(row.json) as ContentPackage;
      const old=contained(this.root,join(this.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id));
      if(existsSync(old)){const archive=contained(this.root,join(this.root,'channels',pkg.channelId,pkg.localDate,'jobs',pkg.jobId,'superseded-package'));await mkdir(join(archive,'..'),{recursive:true});await writeFile(join(old,'package.json'),JSON.stringify(pkg,null,2));if(!existsSync(archive))await rename(old,archive);}
    }
    return next;
    }finally{release();}
  }
  private automaticRetry = new Map<string,number>();
  async releaseCompleted(onlyJobId?:string):Promise<void> {
    await this.reconcilePackages();
    const pending=this.store.db.prepare(`SELECT j.id FROM jobs j WHERE j.state='NEEDS_REVIEW' AND json_extract(j.json,'$.studio') IS NOT NULL ${onlyJobId?'AND j.id=?':''}
      AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision)
      ORDER BY (SELECT b.rowid FROM batches b WHERE b.id=j.batch_id),j.rowid`).all(...(onlyJobId?[onlyJobId]:[])) as {id:string}[];
    for(const row of pending){const candidate=this.getJob(row.id);
        if(this.generationSuppressed(candidate)||isWorkspaceHidden(this.store,candidate.id)||libraryCleared(this.store,candidate.id)||!candidate.studio||candidate.state!=='NEEDS_REVIEW'||this.unresolved(candidate)||this.operations.has(candidate.id)||(this.automaticRetry.get(candidate.id)??0)>Date.now()||!new ProductionRecovery(this.store,this.repos).releaseAllowed(candidate.id))continue;
      const release=this.guard(candidate.id);
      try{
        const job=this.getJob(candidate.id);
        if(this.store.db.prepare('SELECT 1 FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=? AND revision>?').get(job.batchId,job.channelId,job.product.shopId+':'+job.product.itemId,job.revision))continue;
        const batchRow=this.store.db.prepare('SELECT json FROM batches WHERE id=?').get(job.batchId) as {json:string}|undefined;if(!batchRow)throw Error('Batch not found');const batch=JSON.parse(batchRow.json) as Batch;
        // Invalid captions belong to the caption-only recovery path. A finished valid
        // caption with deterministic release violations must not retain a queue slot forever.
        if(job.studio!.caption.status!=='valid')continue;
        const recovery=new ProductionRecovery(this.store,this.repos),managed=!!recovery.chain(job.id),rejectRelease=(reason:string)=>{if(managed){job.error='ส่งไปคลังไม่ได้: '+reason;this.saveJob(job);recovery.hold(job,job.error);}return managed;};
        if(job.technical?.technicalPass!==true){rejectRelease('ไฟล์วิดีโอไม่ผ่านการตรวจ');continue;}
        for(const id of [job.channel.presenterAssetId,job.product.productAssetId]){const reference=id?this.store.asset(id):undefined;if(reference)try{statSync(contained(this.root,reference.path));}catch(error){if(['EBUSY','EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code??''))throw error;}}
        const problems=directProblems(this,job,true);if(problems.length){rejectRelease(problems.join('; '));continue;}
        let url:URL;try{url=new URL(job.product.productUrl);}catch{rejectRelease('ลิงก์สินค้าไม่ถูกต้อง');continue;}if(url.protocol!=='https:'||url.username||url.password){rejectRelease('ลิงก์สินค้าต้องเป็น HTTPS และไม่มีข้อมูลเข้าสู่ระบบ');continue;}
        const asset=job.videoAssetId?this.store.asset(job.videoAssetId):undefined;
        if(!asset||asset.role!=='video'||asset.mime!=='video/mp4'||asset.jobId!==job.id||job.technical.sha256!==asset.sha256){rejectRelease('วิดีโอเดิมหายหรือไม่ตรงกับงานและผลตรวจ');continue;}
        let file:string;try{file=contained(this.root,asset.path);}catch{rejectRelease('พาธวิดีโอไม่ตรงกับพื้นที่ของงาน');continue;}
        try{if(statSync(file).size!==asset.bytes||await digest(file)!==asset.sha256){rejectRelease('วิดีโอเดิมเปลี่ยนไปจากผลตรวจ');continue;}}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){rejectRelease('ไฟล์วิดีโอเดิมหาย');continue;}throw error;}
        if(batch.localDate<bangkokDate(timestamp()))continue;
        productionRetryWork(this.store.db,job,'release');
        const pkg=await buildPackage(this.root,job,asset,batch.localDate,{dailySetId:batch.dailySetId,sourceRoundId:job.studio!.sourceRoundId,observationId:job.product.observationId,dailyItemId:job.product.dailyItemId},'automatic',job.coverAssetId?this.store.asset(job.coverAssetId):undefined);
        if(batch.localDate<bangkokDate(timestamp()))continue;
        // The per-job guard spans file staging and the durable release transaction.
        this.store.db.transaction(()=>{job.state='APPROVED';job.review=null;job.error=null;this.saveJob(job);this.store.putPackage(pkg);this.store.db.prepare('INSERT OR IGNORE INTO outbox VALUES(?,?,?,?,?)').run(pkg.id,'content.package_ready',pkg.id,JSON.stringify(pkg),timestamp());})();
        await publishPackage(this.root,pkg);this.automaticRetry.delete(job.id);new ProductionRecovery(this.store,this.repos).succeeded(job);
      }catch(error){this.automaticRetry.set(candidate.id,Date.now()+30000);const job=this.getJob(candidate.id);job.error='เตรียมชุดคลิปไม่สำเร็จ: '+(error instanceof Error?error.message:'ลองใหม่ภายหลัง');this.saveJob(job);new ProductionRecovery(this.store,this.repos).releaseFailed(job,job.error,error);}
      finally{release();}
    }
  }
  async approve(id: string, checks: Record<string,boolean>, expectedCaptionRevision?:number): Promise<unknown> {
    assertNotPermanentlyFailed(this.store,id);
    const release=this.guard(id);try {
    const job=this.getJob(id);
    if(job.studio&&job.studio.caption.revision!==expectedCaptionRevision)throw new Error('Caption revision changed; reload and review');
    if(!['product','presenter','speech','subtitles','motion','claims'].every(k=>checks[k]===true))throw new Error('Complete every content review check');
    const latest=this.latestJobs(this.getBatch(job.batchId));if(!latest.some(j=>j.id===id))throw new Error('Job revision was superseded');
    if(job.state==='APPROVED'){const prior=this.store.packageByJob(id);if(!prior)throw new Error('Approved package missing');await publishPackage(this.root,prior);return prior;}
    if(this.unresolved(job)||this.problems(job).length)throw new Error('Approved copy/provenance is required before release');

    const video=job.videoAssetId?this.store.asset(job.videoAssetId):undefined;if(!video)throw new Error('Video missing');
    const batch=this.getBatch(job.batchId),pkg=await buildPackage(this.root,job,video,batch.localDate,job.studio?{dailySetId:batch.dailySetId,sourceRoundId:job.studio.sourceRoundId,observationId:job.product.observationId,dailyItemId:job.product.dailyItemId}:undefined,'human',job.coverAssetId?this.store.asset(job.coverAssetId):undefined);
    this.store.db.transaction(()=>{job.review={...checks,approvedAt:timestamp(),kind:'human'};job.state='APPROVED';this.saveJob(job);this.store.putPackage(pkg);this.store.db.prepare('INSERT OR IGNORE INTO outbox VALUES(?,?,?,?,?)').run(pkg.id,'content.package_ready',pkg.id,JSON.stringify(pkg),timestamp());})();await publishPackage(this.root,pkg);return pkg;
    }finally{release();}
  }
  async editCaption(id:string,expectedRevision:number,text:string):Promise<ContentJob>{
    assertNotPermanentlyFailed(this.store,id);
    const release=this.guard(id);try{
      const old=this.getJob(id);
      if(!old.studio||!old.videoAssetId||!['NEEDS_REVIEW','NEEDS_FIX','APPROVED'].includes(old.state)||this.unresolved(old))throw new Error('Caption editing unavailable');
      if(old.studio.caption.revision!==expectedRevision||!this.latestJobs(this.getBatch(old.batchId)).some(j=>j.id===id))throw new Error('Caption revision changed; reload');
      if(this.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','published')").get(id))throw new Error('Reconcile publication before editing');
      const result=captionCheck(text,directPeers(this,old).map(p=>p.studio?.caption.text??p.plan.caption),captionPolicyFor(old),old.studio.archetype);
      const job=structuredClone(old);
      if(old.state==='APPROVED'||existsSync(join(this.root,'channels',old.channelId,this.getBatch(old.batchId).localDate,'staging',old.id,'package.json'))){
        job.id=randomUUID();job.revision++;job.createdAt=timestamp();
        const video=this.store.asset(old.videoAssetId)!;job.videoAssetId=(await registerVideo(this.root,this.store,video.path,job.id)).id;
        if(old.coverAssetId){const cover=this.store.asset(old.coverAssetId);if(!cover||cover.role!=='cover'||cover.jobId!==old.id||await digest(contained(this.root,cover.path))!==cover.sha256)throw Error('Cover identity changed');const copy={...cover,id:randomUUID(),jobId:job.id};this.store.putAsset(copy);job.coverAssetId=copy.id;}
        delete job.operationId;delete job.runId;job.checkpoint=null;
      }
      job.studio!.caption={...old.studio.caption,...result,revision:expectedRevision+1};job.plan.caption=result.text;job.review=null;if(isShopeePromptStudio(job.studio!.template))job.studio!.nativePostText='[POST_TEXT]'+result.text+'[/POST_TEXT]';
      job.state=job.technical?.technicalPass===true&&!job.studio!.conflict?'NEEDS_REVIEW':'NEEDS_FIX';job.error=job.studio!.conflict??result.error;
      this.store.db.transaction(()=>{if(job.id!==old.id)assignJobIndex(this.store.db,job.id,old.id);this.saveJob(job);if(old.state==='APPROVED'){const pkg=this.store.packageByJob(old.id);if(pkg&&pkg.status==='READY'){pkg.status='SUPERSEDED';this.store.putPackage(pkg);this.store.db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run(randomUUID(),'content.package_superseded',pkg.id,JSON.stringify(pkg),timestamp());}}})();
      await this.reconcilePackagesWithGuard(id);return job;
    }finally{release();}
  }
  async reconcilePackages():Promise<void>{await this.reconcilePackagesWithGuard();}
  private async reconcilePackagesWithGuard(guardedJobId?:string):Promise<void>{
    if(guardedJobId&&!this.operations.has(guardedJobId))throw new Error('Package reconciliation requires the job guard');
    const recovery=new ProductionRecovery(this.store,this.repos),activeChainJobs=new Set<string>();
    for(const c of recovery.chains(['active']))for(const id of c.jobIds??[])activeChainJobs.add(id);
    const readyDirs=new Map<string,Set<string>>(),hasReady=(channelId:string,localDate:string,id:string)=>{const key=channelId+'\0'+localDate;let entries=readyDirs.get(key);if(!entries){try{entries=new Set(readdirSync(contained(this.root,join(this.root,'channels',channelId,localDate,'ready'))));}catch{entries=new Set();}readyDirs.set(key,entries);}return entries.has(id);};
      const hasTombstones=!!this.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='library_tombstones'").get();
      const packageQuery=hasTombstones?"SELECT id,job_id jobId,json_extract(json,'$.channelId') channelId,json_extract(json,'$.localDate') localDate,json_extract(json,'$.status') status FROM packages WHERE NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=packages.job_id) ORDER BY rowid DESC":"SELECT id,job_id jobId,json_extract(json,'$.channelId') channelId,json_extract(json,'$.localDate') localDate,json_extract(json,'$.status') status FROM packages ORDER BY rowid DESC";
      for(const snapshot of this.store.db.prepare(packageQuery).all() as {id:string;jobId:string;channelId:string;localDate:string;status:ContentPackage['status']}[]){
        const readyExists=hasReady(snapshot.channelId,snapshot.localDate,snapshot.id);
        if(snapshot.status==='SUPERSEDED'&&!readyExists||snapshot.status==='READY'&&readyExists&&(!activeChainJobs.has(snapshot.jobId)||recovery.chain(snapshot.jobId)?.state!=='active'))continue;
        if(isWorkspaceHidden(this.store,snapshot.jobId)||libraryCleared(this.store,snapshot.jobId)||!recovery.releaseAllowed(snapshot.jobId))continue;
      if(this.operations.has(snapshot.jobId)&&snapshot.jobId!==guardedJobId)continue;
      const release=snapshot.jobId===guardedJobId?()=>{}:this.guard(snapshot.jobId);
      try{
        const row=this.store.db.prepare('SELECT json FROM packages WHERE id=?').get(snapshot.id) as {json:string}|undefined;if(!row)continue;const pkg=JSON.parse(row.json) as ContentPackage;
        const base=join(this.root,'channels',pkg.channelId,pkg.localDate),ready=contained(this.root,join(base,'ready',pkg.id));
        // Existing released packages do not need their large historical job plans.
        // Keep a single guarded snapshot when a repair/recovery branch needs it.
        let job:ContentJob|undefined;const readJob=()=>job??=this.getJob(pkg.jobId);
        if(pkg.status==='READY'&&!existsSync(ready)){
          const job=readJob();
          if(!this.latestJobs(this.getBatch(job.batchId)).some(j=>j.id===job.id))continue;
          await publishPackage(this.root,pkg);
          if(job.error?.startsWith('เตรียมชุดคลิปไม่สำเร็จ:')){job.error=null;this.saveJob(job);}
        }
        if(pkg.status==='READY'&&existsSync(ready)&&recovery.chain(pkg.jobId)?.state==='active'){const job=readJob();await publishPackage(this.root,pkg);recovery.succeeded(job);}
        if(pkg.status==='SUPERSEDED'&&existsSync(ready)){const archive=contained(this.root,join(base,'jobs',pkg.jobId,'superseded-package'));await mkdir(join(archive,'..'),{recursive:true});await writeFile(join(ready,'package.json'),JSON.stringify(pkg,null,2));if(!existsSync(archive))await rename(ready,archive);}
      }catch(error){const job=this.store.job(snapshot.jobId);if(job){const message='เตรียมชุดคลิปไม่สำเร็จ: '+(error instanceof Error?error.message:'ลองใหม่ภายหลัง');if(job.error!==message){job.error=message;this.saveJob(job);}recovery.releaseFailed(job,message,error);}}
      finally{release();}
    }
  }

  reject(id: string, reason: string): void {const release=this.guard(id);try{const j=this.getJob(id);if(j.state!=='NEEDS_REVIEW')throw new Error('Job is not awaiting review');j.state='NEEDS_FIX';j.review={reason,kind:'human',at:timestamp()};this.saveJob(j);}finally{release();}}
  hydrateCheckpoint(job: ContentJob): void {
    const path=join(this.outputPath(job),`${job.stage}-checkpoint.json`);if(!existsSync(path))return;
    const checkpoint=JSON.parse(readFileSync(contained(this.root,path),'utf8')) as Record<string,unknown>;
    if(checkpoint.jobId!==job.id || checkpoint.stage!==job.stage || (job.operationId&&checkpoint.requestId!==job.operationId))throw new Error('Worker checkpoint identity conflict');
    if(job.studio&&isShopeePromptStudio(job.studio.template)&&checkpoint.parentRequestId!==(job.stage==='caption'?undefined:job.studio.shopeeParentRequestId))throw Error('Worker continuation checkpoint identity conflict');
    if(checkpoint.submissionCancellation){const request=job.operationId?this.store.request(job.operationId):undefined;if(!request||request.status!=='RESERVED'||JSON.stringify(request.checkpoint)!==JSON.stringify(checkpoint)||JSON.stringify(job.checkpoint)!==JSON.stringify(checkpoint))throw Error('Uncommitted pre-ACK cancellation requires inspection');}
    job.checkpoint=checkpoint;if(checkpoint.sendAttempted&&['image','video','ugc'].includes(job.stage))job.submissions=Math.max(1,job.submissions);
    if(typeof checkpoint.conversationUrl==='string')job.conversationUrl=checkpoint.conversationUrl;
  }
  recoverInterrupted():void {
    const hasJobIdx=!!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_overview'").get();
    const prodRecovery=new ProductionRecovery(this.store,this.repos),jobDirs=new Map<string,Set<string>>();
    const hasJobDir=(channelId:string,localDate:string,jobId:string)=>{const key=channelId+'\0'+localDate;let dirs=jobDirs.get(key);if(!dirs){try{dirs=new Set(readdirSync(contained(this.root,join(this.root,'channels',channelId,localDate,'jobs'))));}catch{dirs=new Set();}jobDirs.set(key,dirs);}return dirs.has(jobId);};
    for(const b of this.store.db.prepare("SELECT id,json_extract(json,'$.state') state,json_extract(json,'$.localDate') localDate FROM batches b WHERE EXISTS(SELECT 1 FROM jobs j WHERE j.batch_id=b.id AND j.state IN ('SUBMITTING','SUBMITTED','WAITING','DOWNLOADED','BLOCKED','PREPARING','DEFERRED')) ORDER BY rowid DESC").all() as {id:string;state:Batch['state'];localDate:string}[]){let pause=false;for(const row of this.store.db.prepare(`SELECT id,channel_id channelId,revision,state,json_extract(json,'$.stage') stage,json_extract(json,'$.operationId') operationId,json_extract(json,'$.checkpoint') IS NOT NULL hasCheckpoint FROM jobs ${hasJobIdx?'INDEXED BY content_job_overview':''} WHERE batch_id=? AND state IN ('SUBMITTING','SUBMITTED','WAITING','DOWNLOADED','BLOCKED','PREPARING','DEFERRED')`).all(b.id) as {id:string;channelId:string;revision:number;state:ContentJob['state'];stage:string;operationId:string|null;hasCheckpoint:number}[]){
      const chain=prodRecovery.chain(row.id);if(chain&&(chain.holdReason&&chain.holdReason!==INTERRUPTED_SEND_HOLD||!['active','retry_reserved'].includes(chain.state)))continue;
      if((row.state==='PREPARING'||row.state==='BLOCKED')&&!row.operationId&&!row.hasCheckpoint&&(!hasJobDir(row.channelId,b.localDate,row.id)||!existsSync(join(this.root,'channels',row.channelId,b.localDate,'jobs',row.id,'r'+row.revision,`${row.stage}-checkpoint.json`))))continue;
      const j=this.getJob(row.id);
      if(['SUBMITTING','SUBMITTED','WAITING','DOWNLOADED','BLOCKED','PREPARING','DEFERRED'].includes(j.state)){try{this.hydrateCheckpoint(j);}catch{if(chain?.holdReason)continue;j.error='Checkpoint identity conflict';j.state='BLOCKED';this.saveJob(j);pause=true;continue;}
        if(!this.operations.has(j.id)&&!chain?.holdReason&&prodRecovery.recoverUnsent(j))continue;
        if(j.studio&&j.checkpoint?.blockedCode==='META_SESSION'){const r=j.operationId?this.store.request(j.operationId):undefined;if(r){r.recovery={...r.recovery,checks:r.recovery?.checks??0,nextCheckAt:null,exhausted:true,scope:'account',reason:'บัญชี Meta ต้องจัดการ session ก่อนทำต่อ'};this.store.putRequest(r);}j.state='BLOCKED';j.error='บัญชี Meta ต้องจัดการ session ก่อนทำต่อ';this.saveJob(j);pause=true;continue;}
        const expectedRefIds=j.stage==='analysis'&&j.checkpoint?.nativePlan!==true?[j.product.productAssetId]:[j.channel.presenterAssetId,j.product.productAssetId];
        const original=j.operationId?this.store.request(j.operationId):undefined,recovery=original?.recovery,ids=j.checkpoint?.referenceIds,validIds=Array.isArray(ids)&&ids.length===expectedRefIds.length&&ids.every((id:unknown)=>typeof id==='string'&&/^\d+$/.test(id))&&new Set(ids).size===expectedRefIds.length,timing=j.checkpoint?.timing as {checkStartedAt?:unknown}|undefined,origTiming=original?.checkpoint?.timing as {checkStartedAt?:unknown}|undefined,validTiming=!!timing&&isDeepStrictEqual(Object.keys(timing),['checkStartedAt'])&&Array.isArray(timing.checkStartedAt)&&timing.checkStartedAt.length>0&&timing.checkStartedAt.every((t:unknown)=>typeof t==='number'&&Number.isFinite(t))&&(!origTiming||isDeepStrictEqual(Object.keys(origTiming),['checkStartedAt'])&&Array.isArray(origTiming.checkStartedAt)&&origTiming.checkStartedAt.length<=timing.checkStartedAt.length&&origTiming.checkStartedAt.every((t:unknown,i:number)=>t===(timing.checkStartedAt as unknown[])[i])),nativeDiscovered=j.checkpoint?.conversationDiscovery==='exact-user-prompt/native-history'&&(original?.status==='SUBMITTED'&&original.checkpoint?.conversationDiscovery==='exact-user-prompt/native-history'||['SUBMITTING','WAITING'].includes(original?.status??'')&&original?.checkpoint?.conversationUrl===null&&typeof original.checkpoint?.submittedAt==='number'&&typeof original.checkpoint?.dispatchCompletedAt==='number'&&(validTiming||original.status==='WAITING'&&!('timing' in (j.checkpoint??{})))),expectedCp=original?.checkpoint?{...original.checkpoint,...(!('referenceIds' in original.checkpoint)&&validIds?{referenceIds:ids}:{}),...(nativeDiscovered&&['SUBMITTING','WAITING'].includes(original.status)?{conversationUrl:j.checkpoint?.conversationUrl,conversationDiscovery:'exact-user-prompt/native-history'}:{}),...(validTiming?{timing:j.checkpoint?.timing}:{}),...(j.checkpoint?.identityBound===true?{identityBound:true}:{})}:undefined;
        const followUpTurn=j.stage==='cover'||original?.checkpoint?.analysisRepair===true||typeof original?.checkpoint?.parentRequestId==='string';
        const allowFollowUpRefs=j.stage==='ugc'&&typeof original?.checkpoint?.parentRequestId==='string'&&validIds;
        if(j.studio&&original&&original.jobId===j.id&&original.stage===j.stage&&pendingRequest(original)&&!original.resolution&&!original.checkpoint?.blockedCode&&!original.checkpoint?.inputConflict&&!('identityBound' in (original.checkpoint??{}))&&(j.checkpoint?.identityBound===true||nativeDiscovered)&&isDeepStrictEqual(expectedCp,j.checkpoint)&&identifiedMetaRequest({...original,checkpoint:{...j.checkpoint,identityBound:true}})&&typeof j.checkpoint?.prompt==='string'&&sha256(j.checkpoint.prompt)===original.promptHash&&(!['analysis','cover','ugc'].includes(j.stage)||(followUpTurn?(allowFollowUpRefs||!('referenceIds' in (j.checkpoint??{})))&&typeof original.checkpoint?.conversationUrl==='string'&&j.checkpoint?.conversationUrl===original.checkpoint.conversationUrl:validIds||!('referenceIds' in (j.checkpoint??{}))&&nativeDiscovered)&&Array.isArray(original.checkpoint?.references)&&original.checkpoint.references.length===expectedRefIds.length&&expectedRefIds.every((aid,idx)=>{const a=aid?this.store.asset(aid):undefined,ref=(original.checkpoint!.references as Array<{id?:string;sha256?:string;path?:string;role?:string}>)[idx];return !!a&&!!ref&&(!('id' in ref)||ref.id===a.id)&&ref.sha256===a.sha256&&typeof ref.path==='string'&&ref.role===a.role;}))&&!this.store.requestPeers(j.id).some(r=>r.conversationUrl===j.checkpoint!.conversationUrl)&&!this.store.db.prepare("SELECT 1 FROM jobs WHERE id<>? AND (json_extract(json,'$.conversationUrl')=? OR json_extract(json,'$.checkpoint.conversationUrl')=?) LIMIT 1").get(j.id,j.checkpoint!.conversationUrl,j.checkpoint!.conversationUrl)){
          if(j.checkpoint.identityBound!==true){j.checkpoint={...j.checkpoint,identityBound:true};atomicJson(join(this.outputPath(j),`${j.stage}-checkpoint.json`),j.checkpoint);}
          if(original.status==='SUBMITTING')original.status='SUBMITTED';
          original.checkpoint=j.checkpoint;this.store.putRequest(original);
          if(chain?.holdReason===INTERRUPTED_SEND_HOLD){delete chain.holdReason;this.store.cache('production-recovery:chain:'+chain.id,chain);this.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('production-interrupted-send:'+j.id);}
        }
        if(chain?.holdReason)continue;
        const identified=!!original&&original.jobId===j.id&&original.stage===j.stage&&identifiedMetaRequest(original)&&j.checkpoint?.identityBound===true&&j.checkpoint.conversationUrl===original.checkpoint?.conversationUrl&&typeof j.checkpoint.prompt==='string'&&sha256(j.checkpoint.prompt)===original.promptHash;
        if(j.studio&&original&&identified&&!recovery&&j.checkpoint?.sendAttempted&&!j.checkpoint.completed){deferResult(this,j,'ตรวจรับผลคำขอเดิมต่อหลังเริ่มระบบใหม่');continue;}
        if(!this.operations.has(j.id)&&b.state!=='PAUSED'&&j.runId&&['RUNNING','WAITING_RESULTS','COMPLETE_WITH_ISSUES'].includes(this.store.run(j.runId)?.state??'')&&original&&chain?.state==='active'&&chain.activeJobId===j.id&&partialInterruptedSend(this,j,original)){
          this.store.db.transaction(()=>{prodRecovery.hold(j,INTERRUPTED_SEND_HOLD);this.store.cache('production-interrupted-send:'+j.id,{chainId:chain.id,requestId:original.id,fingerprint:interruptedSendFingerprint(j,original),at:timestamp()});}).immediate();continue;
        }
        if(j.studio&&recovery?.scope==='job'&&original?.status!=='INVALID'&&j.checkpoint?.sendAttempted&&!j.checkpoint.completed&&!j.checkpoint.completedInvalid){const reason=j.error&&j.error!==INTERRUPTED_SEND_HOLD?j.error:'ตรวจรับผลเดิมต่อหลังเริ่มระบบใหม่';if(!recovery.nextCheckAt&&!recovery.exhausted)deferResult(this,j,reason);else{if(original&&original.status!=='WAITING'){original.status='WAITING';this.store.putRequest(original);}j.state='DEFERRED';j.error=reason;this.saveJob(j);}continue;}
        if(j.studio && j.checkpoint?.completed && (j.checkpoint?.downloadedPath||j.checkpoint?.textPath) && j.operationId){
          const request=this.store.request(j.operationId);
          if(request&&request.jobId===j.id&&request.stage===j.stage){
            if(request.recovery?.scope==='account'||j.checkpoint.blockedCode||identifiedMetaRequest(request)&&!identified||typeof j.checkpoint.prompt!=='string'||sha256(j.checkpoint.prompt)!==request.promptHash||typeof j.checkpoint.conversationUrl==='string'&&this.store.requestPeers(j.id).some(r=>r.conversationUrl===j.checkpoint!.conversationUrl)){j.state='BLOCKED';j.error='Completed checkpoint identity or account conflict';this.saveJob(j);pause=true;continue;}
            this.store.db.transaction(()=>{request.status='RESERVED';request.checkpoint=j.checkpoint;this.store.putRequest(request);j.state='QUEUED';j.error=null;this.saveJob(j);}).immediate();continue;
          }
        }
        if(j.checkpoint?.sendAttempted||j.state==='DOWNLOADED'){j.state=j.conversationUrl||j.checkpoint?.downloadedPath||j.checkpoint?.textPath?'WAITING':'BLOCKED';j.error='Interrupted: recover the existing result before another send';this.saveJob(j);pause=true;}
        else if(['SUBMITTING','SUBMITTED','WAITING'].includes(j.state)){j.state='BLOCKED';j.error='Submission identity needs manual inspection';this.saveJob(j);pause=true;}
      }
    }if(pause)this.pause(b.id);}
  }
  outputPath(job:ContentJob):string {const batch=this.store.db.prepare("SELECT json_extract(json,'$.localDate') localDate FROM batches WHERE id=?").get(job.batchId) as {localDate:string}|undefined;if(!batch)throw new Error('Batch not found');const base=join(this.root,'channels',job.channelId,batch.localDate,'jobs',job.id,'r'+job.revision);return job.operationId?join(base,job.operationId):base;}

}
