import {registerAnalyticsRoutes} from '../analytics/routes.js';
import {jobSummary} from '../content/job-summary.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { dirname, join } from 'node:path';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { createBackup } from '../backup/backup.js';
import { manifestSchema } from '../backup/manifest.js';
import { applyDiagnosticRetention } from '../runtime/diagnostics.js';
import { ZodError,z } from 'zod';
import {randomUUID} from 'node:crypto';
import {createScorePolicyService,normalizePolicyDraft,policyDraftSchema} from '../core/score-policy.js';
import {PROMPT_CATEGORY_META,classifyProductCategory,promptCategorySchema} from '../core/categories.js';
import {createDailyTargetService} from '../core/daily-target.js';
import {createDiscoveryService} from '../core/discovery.js';
import {createStoreWorkspace} from '../core/store-workspace.js';
import {targetAdapter,selectionLockAdapter} from '../content/discovery.js';
import {hydratePromptJson} from '../content/database.js';
import {createScopedToken} from './security.js';
import {AndroidQueue} from '../android/queue.js';
import {actionableIssues} from '../core/workspace-summary.js';
import {ScoutStore} from '../scout/database.js';
import {ScoutAlertDispatcher} from '../core/notifications.js';
import {importantAndroidIssues,closedHeldJobSql,closedRecoveryIssue} from '../core/important-issues.js';
import {workTotals} from '../content/work-queue-display.js';
import {ProductionRecovery} from '../content/production-recovery.js';
import {rolloverBlockReason} from '../content/daily-rollover.js';
import {productionAdmissionReason} from '../content/recovery.js';
import {ProductionDrain} from '../content/production-drain.js';
import {visibleContentJobSql} from '../content/workspace-reset.js';
import {releasedProductionJobSql,originalResultCheckPendingSql} from '../content/production-status.js';
import {bangkokDate} from '../core/use-events.js';
import {accountLimit} from '../content/account-limit.js';
import type {ContentJob} from '../content/contracts.js';
import type {QueueItem} from '../android/contracts.js';
import { storeSchema } from '../contracts.js';
import { inTransaction } from '../storage/database.js';
import { createScoreService } from '../core/score-service.js';
import { createUseEventService } from '../core/use-events.js';
import { createSelectionService } from '../core/selection-service.js';
import { createShortlistService } from '../core/shortlist.js';
import type { ApiServerOptions } from './server.js';
import {scanRecoveryStatus,scanFenceReason} from '../runtime/scan-recovery.js';
import type {ScanSessionResume} from '../runtime/scan-recovery.js';
import {scanSessionResumeSchema} from './contracts.js';
import { apiStoreSchema, backupIdSchema, dailyItemIdSchema, diagnosticRetentionSchema, observationIdSchema, pageSchema,
  restoreCommandSchema, resumeSchema, scanRetrySchema, settingsUpdateSchema,
  shortlistCommandSchema, shortlistQuerySchema, storeKeySchema, storeUpdateSchema, undoCommandSchema, useCommandSchema,
  useEventIdSchema, useHistorySchema, withdrawalSchema, type ResumeCommand } from './contracts.js';

export interface ApiCommands {
  resumeScanSession?(body:ScanSessionResume):{actionId:string;roundId:string;accepted:boolean};
  retry?(body:{roundId:string;storeKeys:string[];actionId:string}):{actionId:string;roundId:string;accepted:boolean};
  scan(): string;
  pause(): string;
  resume(body: ResumeCommand): string;
  restore?(backupId: string): string;
}
const MAX_BACKUP_MANIFEST_BYTES = 64 * 1024;

function readBoundedBackupManifest(directory: string) {
  const path = join(directory, 'manifest.json'); const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 2 || stat.size > MAX_BACKUP_MANIFEST_BYTES)
    throw new Error('Invalid backup manifest');
  return manifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

function publicRound(round: ReturnType<ApiServerOptions['repos']['rounds']['latestNormal']>) {
  if (!round) return null;
  const { roundId, slot, purpose, status, startedAt, finishedAt, failureReason } = round;
  return { roundId, slot, purpose, status, startedAt, finishedAt: finishedAt ?? null, failureReason: failureReason ?? null };
}

function bad(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ZodError) return reply.code(400).send({ error: 'invalid-input', details: error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) });
  if (error instanceof Error && error.message === 'Invalid cursor') return reply.code(400).send({ error: 'invalid-input' });
  if (error instanceof Error && (/UNIQUE constraint|FOREIGN KEY constraint|identity|conflict|session check|round state mismatch|reversal|already reversed|complete normal observation|not removable|withdrawal evidence/i).test(error.message))
    return reply.code(409).send({ error: 'conflict' });
  return reply.code(500).send({ error: 'internal-error' });
}

export function registerRoutes(api: FastifyInstance, options:ApiServerOptions): void {
  registerAnalyticsRoutes(api,options);
  const {db,repos,commands,scanState,workspace}=options;
  const summaryHandler=(req:any)=>{
    const compact=req.routeOptions.url==='/api/v1/workspace/overview';
    const includeRecent=(req.query as {recent?:string}).recent!=='0';
    const at=new Date().toISOString(),day=bangkokDate(at),round=repos.rounds.latestNormal(),daily=createSelectionService(db,repos).read(at),store=workspace?.store;
    const runtime={scanned:round?(db.prepare('SELECT count(*) AS n FROM observations WHERE round_id=?').get(round.roundId) as {n:number}).n:null,selected:daily.selectedCount,target:daily.targetCount};
    const scouts=new ScoutStore(db).list(),scoutAlerts=new ScoutAlertDispatcher(db,repos).activeUrgentAlerts();
    let content:{received:number;planned:number;ready:number;sent:number;historicalVerified:number}|null=null,issues=actionableIssues({scan:round??null,scouts,scoutAlerts}),recent:unknown[]=[],contentError:string|null=null,contentUpdatedAt:string|null=null,work:ReturnType<typeof workTotals>|null=null;
    if(store)try{
      const jobIdx=store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
      contentUpdatedAt=(store.db.prepare("SELECT max(json_extract(json,'$.updatedAt')) at FROM jobs "+jobIdx).get() as {at:string|null}).at;
      const latest="NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.product_id=j.product_id AND n.channel_id=j.channel_id AND n.revision>j.revision) AND "+visibleContentJobSql()+" AND NOT EXISTS(SELECT 1 FROM meta_cache retired WHERE retired.key='product-retirement:'||j.product_id) AND NOT EXISTS(SELECT 1 FROM meta_cache restored WHERE restored.key='product-restored-job:'||j.id)";
      const rows=(sql:string,...args:string[])=>(store.db.prepare(sql).all(...args) as {json:string}[]).map(r=>hydratePromptJson<ContentJob>(store.db,r.json));
      work=workTotals(store);const recovery=new ProductionRecovery(store),recoveryStatus=recovery.status();
      const jobs=rows("SELECT json_object('id',j.id,'state',j.state,'error',json_extract(j.json,'$.error'),'product',json_object('title',json_extract(j.json,'$.product.title')),'channel',json_object('name',json_extract(j.json,'$.channel.name')),'operationId',json_extract(j.json,'$.operationId'),'resultCheckPending',"+originalResultCheckPendingSql()+") json FROM jobs j "+jobIdx+" WHERE (j.state IN ('NEEDS_FIX','BLOCKED','WAITING','DEFERRED') OR EXISTS(SELECT 1 FROM meta_cache m JOIN meta_cache c ON c.key='production-recovery:chain:'||json_extract(m.json,'$') WHERE m.key='production-recovery:job:'||j.id AND json_extract(c.json,'$.holdReason') IS NOT NULL)) AND NOT ("+closedHeldJobSql('j')+") AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=j.id) AND "+latest);
      const recoveryAttempts=recovery.attempts(jobs.map(j=>j.id));
      const totals=store.db.prepare("SELECT count(*) AS planned,sum(CASE WHEN json_extract(j.json,'$.videoAssetId') IS NOT NULL THEN 1 ELSE 0 END) AS received FROM jobs j "+jobIdx+" JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND "+latest).get(day) as {planned:number;received:number|null};
      const count=(sql:string)=>(store.db.prepare(sql).get(day) as {n:number}).n;
      const released=count("SELECT count(*) AS n FROM jobs j "+jobIdx+" JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND j.state IN ('APPROVED','FAILED','CANCELLED') AND "+releasedProductionJobSql()+" AND "+latest+" AND NOT EXISTS(SELECT 1 FROM meta_cache m JOIN meta_cache c ON c.key='production-recovery:chain:'||json_extract(m.json,'$') WHERE m.key='production-recovery:job:'||j.id AND json_extract(c.json,'$.state') IN ('active','retry_reserved','failed','cancelled'))");
      content={received:released,planned:totals.planned,ready:count("SELECT count(*) AS n FROM android_queue WHERE state='READY' AND coalesce(json_extract(json,'$.admission.localDate'),json_extract(json,'$.localDate'))=?"),sent:count("SELECT count(DISTINCT package_id) AS n FROM publication_receipts WHERE kind='submitted' AND date(json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt'),'+7 hours')=?"),historicalVerified:count("SELECT count(DISTINCT package_id) AS n FROM publication_receipts WHERE kind='published' AND date(json_extract(CASE WHEN json_valid(json) THEN json END,'$.verifiedAt'),'+7 hours')=?")};
      const androidIssues=importantAndroidIssues(store),stoppedIds=new Set(recoveryStatus.stop?.failedJobIds??[]);
      issues=actionableIssues({scan:round??null,scouts,scoutAlerts,jobs:jobs.filter(j=>{const a=recoveryAttempts[j.id];return !!a?.holdReason||!a||!['active','retry_reserved'].includes(a.state);}).map(j=>({...j,held:!!recoveryAttempts[j.id]?.holdReason})),productionFailures:recoveryStatus.issues.filter(issue=>!closedRecoveryIssue(store,issue.jobId,stoppedIds)&&!!store.db.prepare("SELECT 1 FROM jobs j "+jobIdx+" WHERE j.id=? AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=j.id) AND "+latest).get(issue.jobId)).map(issue=>({...issue,deviceName:issue.deviceId?(store.db.prepare("SELECT json_extract(json,'$.name') name FROM android_devices WHERE serial=?").get(issue.deviceId) as {name:string}|undefined)?.name??null:null})),productionStop:recoveryStatus.stop,notices:jobs.flatMap(j=>{const row=j.operationId?store.db.prepare("SELECT json_extract(json,'$.recovery') json FROM meta_requests WHERE id=?").get(j.operationId) as {json:string|null}|undefined:undefined;const r=row?.json?{recovery:JSON.parse(row.json)}:undefined;return ['DEFERRED','WAITING'].includes(j.state)&&r?.recovery?[{jobId:j.id,title:j.product.title,reason:r.recovery.reason,exhausted:r.recovery.exhausted,scope:r.recovery.scope,nextCheckAt:r.recovery.nextCheckAt}]:[];}),android:androidIssues.notices,currentIssues:androidIssues.issues,recoveryError:workspace!.recoveryError?.()??(workspace!.service.accountQuarantined()&&!jobs.some(j=>j.operationId&&store.request(j.operationId)?.recovery?.scope==='account')?'บัญชี Meta รอตรวจคำขอเดิม':accountLimit(store)?.active?'บัญชี Meta ติดข้อจำกัด':null)});if(includeRecent)recent=rows(compact?"SELECT json_object('id',j.id,'revision',j.revision,'state',j.state,'stage',json_extract(j.json,'$.stage'),'updatedAt',json_extract(j.json,'$.updatedAt'),'error',json_extract(j.json,'$.error'),'product',json_object('shopId',json_extract(j.json,'$.product.shopId'),'itemId',json_extract(j.json,'$.product.itemId'),'title',json_extract(j.json,'$.product.title')),'channelId',j.channel_id,'channel',json_object('name',json_extract(j.json,'$.channel.name'),'deviceId',json_extract(j.json,'$.channel.deviceId'),'publishingAccountId',json_extract(j.json,'$.channel.publishingAccountId')),'studio',CASE WHEN json_extract(j.json,'$.studio') IS NOT NULL THEN json_object('presetId',json_extract(j.json,'$.studio.presetId'),'videoReceivedAt',json_extract(j.json,'$.studio.videoReceivedAt')) ELSE NULL END,'videoAssetId',json_extract(j.json,'$.videoAssetId'),'_released',"+releasedProductionJobSql()+",'_resultCheckPending',CASE WHEN j.state IN ('DEFERRED','WAITING') THEN "+originalResultCheckPendingSql()+" ELSE 0 END) json FROM jobs j "+jobIdx+" JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND "+latest+" ORDER BY j.rowid DESC LIMIT 8":"SELECT j.json FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.localDate')=? AND "+latest+" ORDER BY j.rowid DESC LIMIT 8",day);
    }catch{contentError='อ่านสรุปคอนเทนต์ไม่ได้';}
    let devices:ReturnType<AndroidQueue['devices']>=[];try{if(store)devices=(workspace?.queue??new AndroidQueue(store,undefined,undefined,true)).devices();}catch{contentError='อ่านข้อมูลเครื่องไม่ได้';}
    if(compact){const claims=store?.cached<{claims:Array<{jobId:string;counted:boolean;releasedAt?:string}>}>('production-queue-state')?.claims??[],attempts=store?new ProductionRecovery(store).attempts((recent as ContentJob[]).map(j=>j.id)):{};recent=(recent as Array<ContentJob&{_released?:number;_resultCheckPending?:number}>).map(job=>jobSummary(job,{activeClaim:claims.some(c=>c.jobId===job.id&&!c.counted&&!c.releasedAt),retryPending:attempts[job.id]?.retryPending??false,releasePending:['active','retry_reserved'].includes(attempts[job.id]?.state??''),held:!!attempts[job.id]?.holdReason,failureFinal:attempts[job.id]?.state==='failed',released:!!job._released,resultCheckPending:!!job._resultCheckPending}));}
    return {devices,counts:{...runtime,workTotal:content?work?.workTotal??null:null,workPending:content?work?.workPending??null:null,productionPending:content?work?.productionPending??null:null,uploadPending:content?work?.uploadPending??null:null,received:content?.received??null,planned:content?.planned??null,ready:content?.ready??null,sent:content?.sent??null,historicalVerified:content?.historicalVerified??null},issues,recent,sources:{runtime:{available:true,updatedAt:round?.finishedAt??round?.startedAt??null},content:{available:content!==null,updatedAt:content?contentUpdatedAt:null,error:contentError??(!store?'คลังคอนเทนต์ไม่พร้อม':null)}},updatedAt:at};
  };
  api.get('/api/v1/workspace/summary',summaryHandler);
  api.get('/api/v1/workspace/overview',summaryHandler);
  const policies=createScorePolicyService(db,repos),target=createDailyTargetService(db,repos,workspace?targetAdapter(workspace.store,workspace.service):undefined),discovery=createDiscoveryService(db,repos,workspace?.store,options.contentRoot),storeWorkspace=createStoreWorkspace(db,repos,discovery);
  const workspaceHandler=(fn:(req:any)=>unknown)=>async(req:any,reply:FastifyReply)=>{try{return await fn(req);}catch(e){return reply.code(e instanceof ZodError?400:409).send({error:e instanceof Error?e.message:'อ่านข้อมูลไม่สำเร็จ'});}};
  const action=z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),expected=z.number().int().nonnegative();
  api.get('/api/v1/categories',()=>({categories:PROMPT_CATEGORY_META}));
  api.get('/api/v1/score-policy',()=>policies.read());
  api.patch('/api/v1/score-policy',workspaceHandler(req=>{const b=z.object({draft:policyDraftSchema,revision:expected,actionId:action,applyNow:z.boolean().optional()}).strict().parse(req.body);const at=new Date().toISOString(),saved=policies.save(b.draft,b.revision,b.actionId,at,b.applyNow===true);if(b.applyNow===true)createSelectionService(db,repos,workspace?selectionLockAdapter(workspace.store,workspace.service):undefined,options.contentRoot).reapplyPolicy(at);return saved;}));
  api.post('/api/v1/score-policy/cancel',workspaceHandler(req=>{const b=z.object({revision:expected,actionId:action}).strict().parse(req.body);return policies.cancel(b.revision,b.actionId);}));
  api.post('/api/v1/score-policy/preview',workspaceHandler(req=>{const draft=policyDraftSchema.parse(req.body),at=new Date().toISOString(),active=policies.active(at),preview=normalizePolicyDraft(draft,active.revision,bangkokDate(at));return discovery.preview({...preview,policyId:active.policyId},at);}));
  const productQuery=z.object({view:z.enum(['today','selected','history']).optional(),search:z.string().max(200).optional(),store:z.string().max(128).optional(),status:z.enum(['selected','eligible','waiting']).optional(),group:z.enum(['new','used']).optional(),quality:z.enum(['fresh','incomplete','exact','rounded','unknown','missing-date']).optional(),from:z.iso.date().optional(),to:z.iso.date().optional(),sort:z.enum(['priority','score','title','recent','uses','score_v2','est_comm_thb','comm_rate','velocity_24h','sold_30d','newest_posted','newest_discovered','price']).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().max(1024).optional(),compact:z.enum(['1','true','0','false']).optional(),source:z.enum(['tracked_store','affiliate_marketplace','intraday_watch']).optional(),category:promptCategorySchema.optional(),newness:z.enum(['new_today','posted_24h','posted_7d','never_used']).optional(),minCommPct:z.coerce.number().min(0).max(100).optional(),minEstCommThb:z.coerce.number().min(0).max(100000).optional(),minPrice:z.coerce.number().min(0).max(1000000).optional(),maxPrice:z.coerce.number().min(0).max(1000000).optional(),minRating:z.coerce.number().min(0).max(5).optional(),shopType:z.enum(['mall','preferred_plus','preferred','standard']).optional(),inStockOnly:z.enum(['1','true','0','false']).optional(),hasAffiliateSales:z.enum(['1','true','0','false']).optional()}).strict();
  api.get('/api/v1/discovery/products',workspaceHandler(req=>discovery.list(productQuery.parse(req.query) as import('../core/discovery.js').ProductQuery)));
  api.get('/api/v1/discovery/stores',workspaceHandler(()=>storeWorkspace.read()));
  api.get('/api/v1/discovery/products/:shopId/:itemId',workspaceHandler(req=>{const p=z.object({shopId:z.string().regex(/^\d+$/),itemId:z.string().regex(/^\d+$/)}).parse(req.params),q=z.object({cursor:z.coerce.number().int().min(0).optional(),section:z.enum(['all','score','sales','usage','jobs']).optional()}).parse(req.query);return discovery.detail(p.shopId,p.itemId,q.cursor??0,new Date().toISOString(),q.section??'all');}));
  api.patch('/api/v1/products/:shopId/:itemId/category',async(req,reply)=>{try{const p=z.object({shopId:z.string().regex(/^\d+$/),itemId:z.string().regex(/^\d+$/)}).parse(req.params),b=z.object({category:promptCategorySchema.nullable()}).strict().parse(req.body);if(!repos.catalog.setManualCategory(p.shopId,p.itemId,b.category))return reply.code(404).send({error:'not-found'});const cat=repos.catalog.get(p.shopId,p.itemId),storeCfg=cat?repos.stores.config(cat.storeKey):undefined;return {shopId:p.shopId,itemId:p.itemId,category:classifyProductCategory({title:cat?.title,shopeeCatId:cat?.shopeeCatId,categoryPath:cat?.categoryPath,storeDefaultCategory:storeCfg?.defaultPromptCategory??null,manualCategory:cat?.promptCategorySource==='manual'?cat.promptCategory:null})};}catch(e){return reply.code(e instanceof ZodError?400:409).send({error:e instanceof Error?e.message:'อัปเดตหมวดสินค้าไม่สำเร็จ'});}});
  api.get('/api/v1/daily-target',()=>target.read());
  const assertContent=()=>{if(options.contentRoot&&!workspace)throw Error('คลังคอนเทนต์ไม่พร้อม รอเชื่อมต่อก่อนปรับเป้าหมาย');};
  api.post('/api/v1/daily-target/preview',workspaceHandler(req=>{assertContent();return target.preview(z.object({count:z.number().int().min(1).max(50)}).strict().parse(req.body).count);}));
  api.patch('/api/v1/daily-target',workspaceHandler(req=>{assertContent();const b=z.object({count:z.number().int().min(1).max(50),revision:expected,fingerprint:z.string().regex(/^[a-f0-9]{64}$/),actionId:action}).strict().parse(req.body);return target.apply(b.count,b.revision,b.fingerprint,b.actionId);}));
  api.addHook('onReady',async()=>{try{target.reconcile();}catch{/* durable applying state blocks admission until Content recovers */}});
  const controls=async()=>{const saved=repos.settings.get('workspace:controls')?.value,policy=workspace?(workspace.queue??new AndroidQueue(workspace.store,undefined,undefined,true)).policy().value:null;
    const desired=(saved?.desired as {scan:boolean;production:boolean;upload:boolean}|undefined)??{scan:true,production:!!policy?.enabled&&!!policy.productionEnabled,upload:!!policy?.enabled&&!!policy.publishingEnabled};
    const round=repos.rounds.latestNormal(),blocked=round&&['paused','failed'].includes(round.status)?'รอบสแกนต้องตรวจ session หรือสาเหตุที่หยุด':null,at=new Date().toISOString();
    type Disposition='waiting'|'action_required'|'unknown'|'applying';
    type Explanation={reason:string;disposition:Disposition};
    const explain=(reason:string|null|undefined,disposition:Disposition='action_required'):Explanation|null=>reason==null?null:{reason,disposition};
    let productionExplanation:Explanation|null=null,uploadExplanation:Explanation|null=null;
    const applying=saved?.state==='applying'||target.read().state==='applying';let productionReason:string|null=null,uploadReason:string|null=null,productionRunning=false,uploadRunning=false;
    if(!workspace){productionReason=uploadReason='คลังคอนเทนต์ไม่พร้อม';productionExplanation=uploadExplanation=explain(productionReason,'unknown');}else if(applying){productionReason=uploadReason='กำลังปรับใช้ค่าร่วม';productionExplanation=uploadExplanation=explain(productionReason,'applying');}else{
      const store=workspace.store,q=workspace.queue??new AndroidQueue(store,undefined,undefined,true),recovery=workspace.recoveryError?.(),ready=workspace.readiness?.();
      productionRunning=workspace.service.preparing.size>0||workspace.service.hasBusyJob();
      const jobIdx=store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_overview'").get()?'INDEXED BY content_job_overview':'';
      const pausedProduction=!!store.db.prepare(`SELECT 1 FROM jobs j ${jobIdx} JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.state')='PAUSED' AND j.state IN ('QUEUED','PREPARING','SUBMITTING','SUBMITTED','WAITING','DEFERRED','BLOCKED') AND `+visibleContentJobSql('j')+" LIMIT 1").get();
      uploadRunning=!!store.db.prepare("SELECT 1 FROM android_queue WHERE state='IN_PROGRESS' LIMIT 1").get();
      productionExplanation=explain(new ProductionRecovery(store).status().stop?.reason)??explain(recovery)??explain(rolloverBlockReason(workspace.service))??explain(productionAdmissionReason(workspace.service))??explain(pausedProduction&&!workspace.service.accountQuarantined()&&!accountLimit(store)?.active?'คิวผลิตพักอยู่ · ตรวจคำขอเดิมในจัดการงานผลิต':null)??(!existsSync(join(workspace.service.root,'private','meta-main.bin'))||!existsSync(workspace.service.settings().pythonPath)?explain('ตั้งค่าบัญชี Meta และ Python ก่อนเริ่ม'):workspace.service.accountQuarantined()?explain('บัญชี Meta รอตรวจคำขอเดิม'):accountLimit(store)?.active?explain('บัญชี Meta ติดข้อจำกัด'):ready&&!ready.some(c=>c.ready)?explain('ยังไม่มีช่องที่พร้อมผลิต'):dailyEmpty()?explain('รอสินค้าที่คัดวันนี้','waiting'):null);
      productionReason=productionExplanation?.reason??null;
      const drain=new ProductionDrain(store,repos).status(at);if(drain.state==='draining'){productionRunning=true;productionReason=drain.reason;productionExplanation=explain(drain.reason,'waiting');}else if(!desired.production&&drain.manual){productionReason=drain.reason;productionExplanation=explain(drain.reason);}
      const hour=new Date(Date.parse(at)+7*3600000).getUTCHours(),devices=q.devices().filter(d=>!d.value.paused),bindings=q.bindings().filter(b=>b.value.enabled&&!b.value.paused&&devices.some(d=>d.value.serial===b.value.serial));
      const usb=await workspace.usb?.();
      const candidates=(store.db.prepare("SELECT json FROM android_queue WHERE state='READY' AND coalesce(json_extract(json,'$.admission.localDate'),json_extract(json,'$.localDate'))=? ORDER BY json_extract(json,'$.rank'),json_extract(json,'$.readyAt'),package_id").all(bangkokDate(at)) as {json:string}[]).map(r=>JSON.parse(r.json) as QueueItem);
      const usage=new Map<string,number>();
      const candidateReason=(p:QueueItem):Explanation|null=>{
        const b=bindings.find(b=>b.value.channelId===p.channelId&&b.value.serial===p.serial&&b.value.accountId===p.accountId&&b.value.channelRevision===p.channelRevision),channel=store.channel(p.channelId);
        if(!b||channel?.deviceId!==p.serial||channel.publishingAccountId!==p.accountId)return explain('บัญชีหรือเครื่องปลายทางของคลิปไม่พร้อม','action_required');
        if(!ready)return explain('ยังอ่านความพร้อมของช่องไม่ได้','unknown');if(!ready.some(c=>c.id===p.channelId&&c.ready))return explain('รอตรวจบัญชีหรือเปิดช่องปลายทาง','action_required');
        if(!usb)return explain('ยังอ่านสถานะ USB ไม่ได้','unknown');if(!usb.some(u=>u.serial===p.serial&&u.connected))return explain('รอการเชื่อมต่อ USB ของเครื่องปลายทาง','action_required');
        const device=q.deviceState(p.serial);if(device.lease)return explain('เครื่องปลายทางกำลังทำงาน','waiting');if(device.nextEligibleAt&&Date.parse(device.nextEligibleAt)>Date.parse(at))return explain('โทรศัพท์ปลายทางยังอยู่ในช่วงพัก','waiting');
        if(!q.switchingReady(p.serial))return explain('รอหลักฐานสลับบัญชีของเครื่องปลายทาง','action_required');
        if(store.db.prepare("SELECT 1 FROM android_queue WHERE account_id=? AND state='UNCERTAIN'").get(p.accountId))return explain('รอตรวจผลไม่ทราบของบัญชีปลายทาง · ห้ามส่งซ้ำ','action_required');
        if(!usage.has(p.accountId))usage.set(p.accountId,q.dailyUsage(p.accountId,at));if(usage.get(p.accountId)!>=(policy?.dailyLimit??20))return explain('บัญชีปลายทางถึงเพดานวันนี้','waiting');
        if(q.suppressed(p.dailySetId,p.shopId+':'+p.itemId,p.channelId))return explain('คลิปถูกพักจากการล้างคลัง','action_required');
        if(store.db.prepare("SELECT 1 FROM publication_receipts r JOIN packages k ON r.package_id=k.id WHERE r.kind IN ('submitted','published') AND json_extract(r.json,'$.accountId')=? AND json_extract(r.json,'$.shopId')=? AND json_extract(r.json,'$.itemId')=? AND json_extract(k.json,'$.lineage.dailySetId')=?").get(p.accountId,p.shopId,p.itemId,p.dailySetId))return explain('บัญชีนี้ส่งสินค้าจากชุดนี้แล้ว','action_required');
        return null;
      };
      let firstReason:Explanation|null=null,hasReadyCandidate=false;for(const p of candidates){const r=candidateReason(p);if(r===null){hasReadyCandidate=true;break;}firstReason??=r;}
      uploadExplanation=explain(recovery)??(hour<(policy?.startHour??5)||hour>=(policy?.endHour??23)?explain('รอช่วงส่ง '+(policy?.startHour??5)+':00–'+(policy?.endHour??23)+':00 Bangkok','waiting'):!devices.length?explain('โทรศัพท์ทุกเครื่องพักอยู่'):!bindings.length?explain('ยังไม่มีบัญชีที่พร้อมส่ง'):!candidates.length?explain('รอคลิปที่ตรวจแล้วและเข้าคิววันนี้','waiting'):hasReadyCandidate?null:firstReason??explain('ยังไม่มีคลิปที่พร้อมส่ง','waiting'));
      uploadReason=uploadExplanation?.reason??null;
    }
    function dailyEmpty(){return createSelectionService(db,repos).read(at).selectedCount===0;}
    const actual=(enabled:boolean,running:boolean,reason:string|null,explanation:Explanation|null)=>({state:running?'running':!enabled?'paused':reason?'blocked':'ready',reason,disposition:running?'running':!enabled?'paused':reason?(explanation?.disposition??'action_required'):'ready'});
    return {revision:Number(saved?.revision??0),desired,state:saved?.state??'applied',actual:{scan:actual(desired.scan,!!scanState?.().busy,blocked,explain(blocked)),production:actual(desired.production,productionRunning,productionReason,productionExplanation),upload:actual(desired.upload,uploadRunning,uploadReason,uploadExplanation)},updatedAt:at};};
  const reconcileControls=()=>{
    const saved=repos.settings.get('workspace:controls')?.value;if(saved?.state!=='applying')return;if(!workspace)throw Error('คลังคอนเทนต์ไม่พร้อม');if(target.read().state==='applying')target.reconcile();
    let resolved=saved,desired=saved.desired as {scan:boolean;production:boolean;upload:boolean};
    const resume=saved.productionResume as {actionId:string;checkpoint:ReturnType<ProductionRecovery['resumeCheckpoint']>}|undefined;
    if(desired.production&&resume){const recovery=new ProductionRecovery(workspace.store,repos),receipt=recovery.acknowledgeResume(resume.actionId,resume.checkpoint);if(receipt.outcome==='superseded'||recovery.status().stop){desired={...desired,production:false};resolved={...saved,desired};}}
    // Durable applying intent fences admission across a crash before Content captures the cohort.
    if(!desired.production&&typeof saved.productionDrainId==='string'&&typeof saved.productionDrainAt==='string')new ProductionDrain(workspace.store,repos).begin('operator',saved.productionDrainId,saved.productionDrainAt,Number(saved.revision));
    const q=new AndroidQueue(workspace.store),p=q.policy(),value={...p.value,...(saved.legacyPolicy as object??{}),dailyLimit:target.read().count,enabled:desired.production||desired.upload,productionEnabled:desired.production,publishingEnabled:desired.upload};
    if(JSON.stringify(value)!==JSON.stringify(p.value))q.setPolicy(p.revision,value,saved.controlActor==='human'?'human':'unknown');repos.settings.set({key:'workspace:controls',value:{...resolved,state:'applied'}});new ProductionRecovery(workspace.store,repos).reconcileStop();
  };
  api.addHook('onReady',async()=>{try{reconcileControls();}catch{/* retain durable blocker */}});
  api.get('/api/v1/runtime-controls',()=>controls());
  api.get('/api/v1/runtime-controls/commands/:actionId',workspaceHandler(req=>{
    const actionId=action.parse(req.params.actionId);
    const record=repos.settings.get('controls-command:'+actionId)?.value.command;
    // A receipt proves this exact command was recorded, not that its desired
    // value is still current. This GET never reconciles or mutates controls.
    const parsed=z.object({stage:z.enum(['scan','production','upload']),enabled:z.boolean(),revision:expected,actionId:action}).strict().safeParse(record);
    const command=parsed.success&&parsed.data.actionId===actionId?parsed.data:null;
    return {actionId,recorded:command!==null,command};
  }));
  api.patch('/api/v1/runtime-controls',workspaceHandler(async(req)=>{

    const b=z.object({stage:z.enum(['scan','production','upload']),enabled:z.boolean(),revision:expected,actionId:action}).strict().parse(req.body),key='controls-command:'+b.actionId;
    reconcileControls();if(target.read().state==='applying')throw Error('กำลังปรับใช้เป้ารายวัน');
    db.transaction(()=>{
      const prior=repos.settings.get(key)?.value;if(prior){if(JSON.stringify(prior.command)!==JSON.stringify(b))throw Error('Control action conflict');return;}
      const saved=repos.settings.get('workspace:controls')?.value;if(Number(saved?.revision??0)!==b.revision)throw Error('Control revision conflict');
      if(b.stage!=='scan'&&!workspace)throw Error('คลังคอนเทนต์ไม่พร้อม');
      const p=workspace?new AndroidQueue(workspace.store).policy().value:null,desired=(saved?.desired as {scan:boolean;production:boolean;upload:boolean}|undefined)??{scan:true,production:!!p?.enabled&&!!p.productionEnabled,upload:!!p?.enabled&&!!p.publishingEnabled};
      const productionResume=b.stage==='production'&&b.enabled&&workspace?{actionId:b.actionId,checkpoint:new ProductionRecovery(workspace.store,repos).resumeCheckpoint()}:undefined;
      const productionDrainId=b.stage==='production'?(b.enabled?null:b.actionId):saved?.productionDrainId??null,productionDrainAt=b.stage==='production'?new Date().toISOString():saved?.productionDrainAt;
      const productionDrainPreviousId=b.stage==='production'?(desired.production?null:saved?.productionDrainId??null):saved?.productionDrainPreviousId??null;
      repos.settings.set({key:'workspace:controls',value:{revision:b.revision+1,desired:{...desired,[b.stage]:b.enabled},state:workspace?'applying':'applied',controlActor:'human',...(productionDrainId?{productionDrainId,productionDrainAt,productionDrainPreviousId}:{}),...(productionResume?{productionResume}:{})}});repos.settings.set({key,value:{command:b,...(productionResume?{productionResume}:{})}});
    })();reconcileControls();return controls();
  }));
  const stateDir = db.name === ':memory:' ? null : dirname(db.name);
  let backupActive = false;
  api.post('/api/v1/backups', async (_request, reply) => {
    if (backupActive || db.name === ':memory:') return reply.code(409).send({ error: 'backup-unavailable' });
    backupActive = true;
    try {
      const result = await createBackup(db, join(dirname(db.name), 'backups'));
      return reply.code(201).send({ manifest: result.manifest });
    } catch (error) { return bad(reply, error); }
    finally { backupActive = false; }
  });
  api.get('/api/v1/backups', async () => {
    if (!stateDir) return { backups: [], invalidCount: 0, maintenance: false };
    const root = join(stateDir, 'backups');
    if (!existsSync(root)) return { backups: [], invalidCount: 0, maintenance: false };
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error('Invalid backup root');
    const names = readdirSync(root).sort();
    if (names.length > 1000) throw new Error('Backup entry limit exceeded');
    const backups = []; let invalidCount = 0;
    for (const name of names) {
      const directory = join(root, name);
      try {
        if (!backupIdSchema.safeParse(name).success || !lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error('invalid');
        const manifest = readBoundedBackupManifest(directory);
        const snapshot = join(directory, manifest.database);
        const stat = lstatSync(snapshot);
        if (manifest.backupId !== name || !stat.isFile() || stat.isSymbolicLink() || stat.size !== manifest.bytes
          || existsSync(`${snapshot}-wal`) || existsSync(`${snapshot}-shm`)) throw new Error('invalid');
        backups.push(manifest);
      } catch { invalidCount++; }
    }
    backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { backups, invalidCount, maintenance: false };
  });
  api.post('/api/v1/restores', async (request, reply) => {
    try {
      if (!stateDir || !commands.restore) return reply.code(409).send({ error: 'restore-unavailable' });
      const command = restoreCommandSchema.parse(request.body);
      const root = join(stateDir, 'backups'); const directory = join(root, command.backupId);
      if (!existsSync(root) || !lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()
        || !existsSync(directory) || !lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink())
        return reply.code(409).send({ error: 'backup-unavailable' });
      const manifest = readBoundedBackupManifest(directory);
      const snapshot = join(directory, manifest.database);
      if (manifest.backupId !== command.backupId || !existsSync(snapshot)) return reply.code(409).send({ error: 'backup-mismatch' });
      const stat = lstatSync(snapshot);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== manifest.bytes
        || existsSync(`${snapshot}-wal`) || existsSync(`${snapshot}-shm`)) return reply.code(409).send({ error: 'backup-unavailable' });
      return reply.code(202).send({ state: commands.restore(command.backupId), backupId: command.backupId,
        maintenance: true, autoResume: false });
    } catch (error) { return bad(reply, error); }
  });
  api.get('/api/v1/diagnostics/retention', async (_request, reply) => {
    try { return stateDir ? applyDiagnosticRetention(stateDir, { dryRun: true }) : reply.code(409).send({ error: 'diagnostics-unavailable' }); }
    catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/diagnostics/retention', async (request, reply) => {
    try { const { dryRun } = diagnosticRetentionSchema.parse(request.body);
      return stateDir ? applyDiagnosticRetention(stateDir, { dryRun }) : reply.code(409).send({ error: 'diagnostics-unavailable' }); }
    catch (error) { return bad(reply, error); }
  });
  const scores = createScoreService(db, repos);
  const uses = createUseEventService(db, repos);
  const selection = createSelectionService(db, repos, workspace ? selectionLockAdapter(workspace.store, workspace.service) : undefined);
  const shortlist = createShortlistService(db, repos);
  api.get('/api/v1/daily/revisions', async () => { const current = selection.read(new Date().toISOString()); return {revisions: current.dailySetId ? repos.dailySets.revisions(current.dailySetId) : []}; });
  api.get('/api/v1/daily', async () => { const current = selection.read(new Date().toISOString()), pinnedKeys = selection.pinnedKeys(current.dailySetId), productionLockedKeys = selection.productionLockedKeys(current.dailySetId, current.items); return { ...current, lockedKeys: [...new Set([...productionLockedKeys, ...pinnedKeys])].sort(), pinnedKeys, excludedKeys: selection.excludedKeys(current.dailySetId), productionLockedKeys }; });
  api.post('/api/v1/daily/items/manual', workspaceHandler(req => { const body = z.object({ shopId: z.string().regex(/^\d+$/), itemId: z.string().regex(/^\d+$/), action: z.enum(['pin','unpin','include','exclude']) }).strict().parse(req.body); const updated = selection.manualSelect(body, new Date().toISOString()), pinnedKeys = selection.pinnedKeys(updated.dailySetId), productionLockedKeys = selection.productionLockedKeys(updated.dailySetId, updated.items); return { ...updated, lockedKeys: [...new Set([...productionLockedKeys, ...pinnedKeys])].sort(), pinnedKeys, excludedKeys: selection.excludedKeys(updated.dailySetId), productionLockedKeys }; }));
  api.get('/api/v1/daily/export.csv', async (_request, reply) => {
    const daily = selection.read(new Date().toISOString());
    const cell = (value: string) => { const normalized = value.replace(/[\r\n]/g, ' ');
      return `"${(/^[=+\-@]/.test(normalized) ? "'" : '') + normalized.replaceAll('"', '""')}"`; };
    const rows = daily.items.filter(item => item.status !== 'removed').map(item => {
      const observation = repos.observations.get(item.observationId);
      return [String(item.rank), item.shopId, item.itemId, observation?.title ?? '', observation?.productUrl ?? '', item.status,
        item.selectionGroup, observation?.salesRaw === null || observation?.salesRaw === undefined ? '' : String(observation.salesRaw),
        observation?.salesPrecision ?? 'unknown', observation?.dateStatus ?? 'missing', observation?.postedAt ?? '',
        observation ? repos.observations.firstSeenAt(item.shopId, item.itemId) ?? '' : '', observation?.observedAt ?? '']
        .map(cell).join(',');
    });
    return reply.header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="sniper-${daily.localDate}.csv"`)
      .send('\uFEFF' + ['rank,shop_id,item_id,title,product_url,status,selection_group,sales_raw,sales_precision,date_status,posted_at,first_seen_at,observed_at', ...rows].join('\r\n') + '\r\n');
  });
  api.get('/api/v1/daily/items/:dailyItemId/copy', async (request, reply) => {
    try { const { dailyItemId } = dailyItemIdSchema.parse(request.params);
      const item = selection.read(new Date().toISOString()).items.find(candidate => candidate.dailyItemId === dailyItemId && candidate.status !== 'removed');
      if (!item) return reply.code(404).send({ error: 'not-found' });
      const observation = repos.observations.get(item.observationId);
      return observation ? { text: observation.productUrl } : reply.code(404).send({ error: 'not-found' });
    } catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/daily/refresh', async (_request, reply) => {
    try {
      const at = new Date().toISOString();
      const before = selection.read(at);
      const result = selection.refresh(at, undefined, { allowPartialPass: !scanFenceReason(repos) });
      const beforeIds = new Set(before.items.map(i => i.dailyItemId));
      const addedCount = result.items.filter(i => !beforeIds.has(i.dailyItemId)).length;
      return { ...result, refresh: { outcome: addedCount > 0 ? 'updated'
        : result.status === 'closed' || result.status === 'fixed' && result.selectedCount >= result.targetCount ? 'unchanged'
        : result.readiness.state !== 'ready' ? 'blocked' : 'unchanged', addedCount } };
    } catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/daily/items/:dailyItemId/withdraw', async (request, reply) => {
    try { const { dailyItemId } = dailyItemIdSchema.parse(request.params); const proof = withdrawalSchema.parse(request.body);
      return selection.withdraw(dailyItemId, proof); } catch (error) { return bad(reply, error); }
  });
  api.get('/api/v1/shortlist', async (request, reply) => {
    try { const { limit } = shortlistQuerySchema.parse(request.query); return { items: shortlist.list(limit).map(item=>{const saved=repos.observations.get(item.observationId);return {...item,title:saved?.title??null,storeName:saved?repos.stores.get(saved.storeKey)?.name??saved.storeKey:null};}) }; }
    catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/shortlist', async (request, reply) => {
    try { const command = shortlistCommandSchema.parse(request.body);
      return reply.code(201).send({ item: shortlist.save(command.observationId, command.note ?? null) }); }
    catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/use-events', async (request, reply) => {
    try { const command = useCommandSchema.parse(request.body); return reply.code(201).send({ event: uses.markUsed(command.observationId, command.actionId) }); }
    catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/use-events/:eventId/undo', async (request, reply) => {
    try { const { eventId } = useEventIdSchema.parse(request.params); const command = undoCommandSchema.parse(request.body);
      return reply.code(201).send({ event: uses.undo(eventId, command.actionId, command.reason ?? null) }); }
    catch (error) { return bad(reply, error); }
  });
  api.get('/api/v1/use-events', async (request, reply) => {
    try { const query = useHistorySchema.parse(request.query); const history = uses.history(query.shopId, query.itemId, query.limit);
      return { ...history, cooldownUntil: history.lastEffectiveUse
        ? new Date(Date.parse(history.lastEffectiveUse.occurredAt) + 48 * 3_600_000).toISOString() : null }; }
    catch (error) { return bad(reply, error); }
  });
  api.get('/api/v1/scores/:observationId', async (request, reply) => {
    try { const { observationId } = observationIdSchema.parse(request.params);
      const observation = repos.observations.get(observationId);
      const round = observation ? repos.rounds.get(observation.roundId) : undefined;
      // Scan ingestion stores immutable facts; score reads materialize the
      // current derived projection, including effective Use/Undo history.
      const projection = observation && repos.observations.isQualified(observation.observationId)
        ? scores.recompute(observationId) : scores.read(observationId);
      return projection ? { projection } : reply.code(404).send({ error: 'not-found' }); } catch (error) { return bad(reply, error); }
  });
  const publicProduct = (item: NonNullable<ReturnType<typeof repos.observations.get>>) => ({
    observationId: item.observationId, roundId: item.roundId, storeKey: item.storeKey,
    shopId: item.shopId, itemId: item.itemId, title: item.title, imageUrl: item.imageUrl,
    productUrl: item.productUrl, observedAt: item.observedAt, postedAt: item.postedAt,
    firstSeenAt: repos.observations.firstSeenAt(item.shopId, item.itemId),
    salesValue: item.salesValue, salesRaw: item.salesRaw, salesPrecision: item.salesPrecision,
    salesMetric: item.salesMetric, salesSource: item.salesSource, dateStatus: item.dateStatus,
    price: item.price, rating: item.rating,
  });
  api.get('/api/v1/observations/:observationId', async (request, reply) => {
    try { const { observationId } = observationIdSchema.parse(request.params);
      const item = repos.observations.get(observationId);
      return item ? { item: publicProduct(item) } : reply.code(404).send({ error: 'not-found' });
    } catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/scores/:observationId/recompute', async (request, reply) => {
    try { const { observationId } = observationIdSchema.parse(request.params); return { projection: scores.recompute(observationId) }; }
    catch (error) { return bad(reply, error); }
  });
  api.get('/api/v1/status', async () => {
    const round = repos.rounds.latestNormal();
    return { now: new Date().toISOString(), round: publicRound(round), jobs: round ? repos.jobs.listForRound(round.roundId) : [] };
  });
  api.get('/api/v1/progress', async () => {
    const round = repos.rounds.latestNormal();
    const state=scanState?.();
    return { round: publicRound(round), recovery: round?scanRecoveryStatus(repos,round.roundId,state?.now,state?.busy||!commands.retry):null, cooldown: state?.cooldown ?? null,
      stores: round ? repos.jobs.listForRound(round.roundId).map(job => ({ ...job, observationCount: repos.runtime.observationCount(round.roundId, job.storeKey) })) : [] };
  });
  api.get('/api/v1/scan/logs',async(request,reply)=>{
    try {const {roundId,cursor,limit}=pageSchema.parse(request.query),items=repos.scanEvents.page(roundId,limit+1,cursor);
      return {items:items.slice(0,limit),nextCursor:items.length>limit?items[limit-1]!.eventId:null};
    }catch(error){return bad(reply,error);}
  });
  api.post('/api/v1/scan/session-resume',async(request,reply)=>{
    try{const body=scanSessionResumeSchema.parse(request.body);if(!commands.resumeScanSession)throw Error('Resume conflict: runtime inactive');return reply.code(202).send(commands.resumeScanSession(body));}catch(error){return bad(reply,error);}
  });
  api.post('/api/v1/scan/retry',async(request,reply)=>{
    try {const body=scanRetrySchema.parse(request.body);if(!commands.retry)throw Error('Retry conflict: runtime inactive');
      return reply.code(202).send(commands.retry(body));
    }catch(error){return bad(reply,error);}
  });
  api.post('/api/v1/scan', async (_request, reply) => {
    try { return reply.code(202).send({ state: commands.scan() }); } catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/pause', async (_request, reply) => {
    try { return reply.code(202).send({ state: commands.pause() }); } catch (error) { return bad(reply, error); }
  });
  api.post('/api/v1/resume', async (request, reply) => {
    try { return reply.code(202).send({ state: commands.resume(resumeSchema.parse(request.body)) }); } catch (error) { return bad(reply, error); }
  });
  api.get('/api/v1/stores', async () => ({ stores: repos.stores.list() }));
  api.post('/api/v1/stores', async (request, reply) => {
    try {
      const store = apiStoreSchema.parse(request.body);
      if (repos.stores.get(store.key)) return reply.code(409).send({ error: 'conflict' });
      if (repos.stores.list().length >= 100) return reply.code(400).send({ error: 'store-limit' });
      repos.stores.create({ ...store, shopId: store.shopId ?? null });
      return reply.code(201).send({ store: repos.stores.get(store.key) });
    } catch (error) { return bad(reply, error); }
  });
  api.patch('/api/v1/stores/:key', async (request, reply) => {
    try {
      const { key } = storeKeySchema.parse(request.params);
      const current = repos.stores.get(key);
      if (!current) return reply.code(404).send({ error: 'not-found' });
      const changes = storeUpdateSchema.parse(request.body);
      const next = storeSchema.parse({ ...current, ...changes, shopId: changes.shopId ?? current.shopId ?? undefined });
      if (next.key !== key) return reply.code(400).send({ error: 'invalid-input' });
      if (repos.stores.hasHistory(key) && (next.url !== current.url || (next.shopId ?? null) !== current.shopId))
        return reply.code(409).send({ error: 'conflict' });
      repos.stores.update({ ...next, shopId: next.shopId ?? null });
      return { store: repos.stores.get(key) };
    } catch (error) { return bad(reply, error); }
  });
  api.delete('/api/v1/stores/:key', async (request, reply) => {
    try {
      const { key } = storeKeySchema.parse(request.params);
      if (!repos.stores.get(key)) return reply.code(404).send({ error: 'not-found' });
      repos.stores.remove(key);
      return reply.code(204).send();
    } catch (error) { return bad(reply, error); }
  });
  api.get('/api/v1/settings', async () => ({ dailyTarget: repos.settings.get('api:daily-target')?.value.count ?? 20, scheduleHours: [0] }));
  api.patch('/api/v1/settings', async (request, reply) => {
    try {
      const update = settingsUpdateSchema.parse(request.body);
      if(update.dailyTarget!==undefined){assertContent();const p=target.preview(update.dailyTarget);target.apply(update.dailyTarget,p.revision,p.fingerprint,randomUUID());}
      return { dailyTarget: repos.settings.get('api:daily-target')?.value.count ?? 20, scheduleHours: [0] };
    } catch (error) { return bad(reply, error); }
  });
  for (const route of ['observations', 'products'] as const) api.get(`/api/v1/${route}`, async (request, reply) => {
    try {
      const { roundId, limit, cursor } = pageSchema.parse(request.query);
      const items = repos.observations.pageForRound(roundId, limit + 1, cursor);
      const visible = items.slice(0, limit);
      return { items: route === 'products' ? visible.map(publicProduct) : visible,
        nextCursor: items.length > limit ? visible.at(-1)?.observationId ?? null : null };
    } catch (error) { return bad(reply, error); }
  });

  const sseClosers = new Set<() => void>();
  api.addHook('preClose', async () => { for (const close of [...sseClosers]) close(); });
  api.addHook('onClose', async () => { for (const close of [...sseClosers]) close(); });
  const eventsTokenHandler = async (_req: unknown, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    return createScopedToken(options.token, 'events:versions', 600);
  };
  api.get('/api/v1/events/token', eventsTokenHandler);
  api.post('/api/v1/events/token', eventsTokenHandler);
  api.get('/api/v1/events/versions', (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
      ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    });
    const readVersions = () => {
      const runtime = `${db.pragma('data_version', { simple: true })}:${(db.prepare('SELECT total_changes() c').get() as { c: number }).c}`;
      const cdb = options.workspace?.store.db;
      const content = cdb ? `${cdb.pragma('data_version', { simple: true })}:${(cdb.prepare('SELECT total_changes() c').get() as { c: number }).c}` : '';
      return { runtime, content };
    };
    let last = readVersions();
    let lastWriteAt = Date.now();
    res.write(`event: versions\ndata: ${JSON.stringify(last)}\n\n`);
    let timer: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      if (timer) { clearInterval(timer); timer = undefined; }
      sseClosers.delete(cleanup);
      if (!res.writableEnded) try { res.end(); } catch { /* closed */ }
      if (!res.destroyed) try { res.destroy(); } catch { /* closed */ }
    };
    sseClosers.add(cleanup);
    timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) { cleanup(); return; }
      try {
        const next = readVersions();
        if (next.runtime !== last.runtime || next.content !== last.content) {
          last = next;
          lastWriteAt = Date.now();
          res.write(`event: versions\ndata: ${JSON.stringify(next)}\n\n`);
        } else if (Date.now() - lastWriteAt >= 25000) {
          lastWriteAt = Date.now();
          res.write(': keepalive\n\n');
        }
      } catch { cleanup(); }
    }, 1500);
    timer.unref();
    request.raw.on('close', cleanup);
    res.on('close', cleanup);
  });
}
