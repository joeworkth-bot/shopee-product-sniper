import {rolloverDailyProduction} from './daily-rollover.js';
import {dailyProductSetPlan} from './daily-product-set-plan.js';
import {isPermanentlyFailed,permanentFailureSql} from './permanent-failure.js';
import {isProductRetired} from './product-retirement.js';
import { randomUUID } from 'node:crypto';
import type { ContentService } from './service.js';
import type { Batch, ContentJob } from './contracts.js';
import type { ContentInventory } from '../android/inventory.js';
import {refreshProductEvidence,knownUnsent} from './product-data.js';
import {presetSnapshot} from './prompt-presets.js';
import { bangkokDate } from '../core/use-events.js';
import {isWorkspaceHidden} from './workspace-reset.js';
import {productionChannels,managedChannels,channelControl,libraryCleared} from './lifecycle.js';

export function refreshJobData(s:ContentService,id:string,at=new Date().toISOString()):ContentJob {
  const j=s.getJob(id);if(!j.studio||s.unresolved(j)||!['BLOCKED','NEEDS_REVIEW'].includes(j.state))throw new Error('Job cannot refresh data in this state');
  if(!knownUnsent(s,j))throw new Error('ตรวจผลคำขอเดิมก่อนปรับข้อมูล');
  if(!refreshProductEvidence(s,j,at))throw new Error(j.studio.dataCheck!.reason!);
  if(j.state==='BLOCKED'&&knownUnsent(s,j)){j.state=j.stage==='copy'?'PREPARING':'QUEUED';j.error=null;}
  s.saveJob(j);return j;
}
export function dailyBacklogRows(s:ContentService,at:string):{id:string;batchId:string;channelId:string;shopId:string;itemId:string}[]{
  // Filter historical rows before loading their frozen prompts/reference payloads.
  // The same batch/channel/product revision identity is used by latestJobs.
  const idx=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
  const rows=s.store.db.prepare(`SELECT j.id,j.batch_id batchId,j.channel_id channelId,json_extract(j.json,'$.product.shopId') shopId,json_extract(j.json,'$.product.itemId') itemId FROM jobs j ${idx} JOIN batches b ON b.id=j.batch_id
    WHERE json_extract(b.json,'$.localDate')<? AND j.state NOT IN ('CANCELLED','FAILED') AND NOT ${permanentFailureSql('j')}
    AND (j.state<>'DRAFT' OR (json_extract(j.json,'$.studio') IS NOT NULL)=0)
    AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision)
    AND NOT EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=j.id AND r.kind IN ('published','submitted'))
    ORDER BY b.rowid,j.rowid`).all(bangkokDate(at)) as {id:string;batchId:string;channelId:string;shopId:string;itemId:string}[];
  return rows.filter(r=>!s.generationSuppressed({id:r.id,batchId:r.batchId,channelId:r.channelId,product:{shopId:r.shopId,itemId:r.itemId}}));
}
/** Background admission needs product membership, not every current job's plan. */
export function dailyBacklog(s:ContentService,at:string):ContentJob[]{return dailyBacklogRows(s,at).map(r=>s.getJob(r.id));}
export function dailyCarriedProducts(s:ContentService,daily:ReturnType<ContentService['selection']['read']>,at=new Date().toISOString(),backlog?:ContentJob[]):string[]{
  const entries=backlog?backlog.map(j=>({shopId:j.product.shopId,itemId:j.product.itemId})):dailyBacklogRows(s,at);
  const carried=new Set(entries.map(j=>`${j.shopId}:${j.itemId}`));
  const idx=s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
  const rolled=s.store.db.prepare(`SELECT j.id,j.batch_id batchId,j.channel_id channelId,j.product_id FROM jobs j ${idx} JOIN batches b ON b.id=j.batch_id WHERE json_extract(b.json,'$.purpose')='rollover' AND json_extract(b.json,'$.localDate')=? AND j.state NOT IN ('CANCELLED','FAILED') AND NOT ${permanentFailureSql('j')} AND NOT EXISTS(SELECT 1 FROM meta_cache retired WHERE retired.key='product-retirement:'||j.product_id) AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision)`).all(bangkokDate(at)) as {id:string;batchId:string;channelId:string;product_id:string}[];
  for(const row of rolled){const [shopId='',itemId='']=row.product_id.split(':');if(!s.generationSuppressed({id:row.id,batchId:row.batchId,channelId:row.channelId,product:{shopId,itemId}})||s.store.db.prepare("SELECT 1 FROM publication_receipts r WHERE (r.package_id=? OR r.package_id IN (SELECT p.id FROM packages p WHERE p.job_id=?)) AND r.kind IN ('published','submitted')").get(row.id,row.id))carried.add(row.product_id);}
  return daily.items.filter(i=>carried.has(`${i.shopId}:${i.itemId}`)).map(i=>`${i.shopId}:${i.itemId}`);
}
export function dailyStatus(s: ContentService, at = new Date().toISOString()) {
  const daily=s.selection.read(at),backlog=dailyBacklog(s,at);
  const jobs=s.store.allBatches().filter(b=>b.dailySetId===daily.dailySetId).flatMap(b=>s.latestJobs({...b,jobs:s.store.jobs(b.id)}));
  return {daily,products:daily.items.map(i=>{const o=s.repos.observations.get(i.observationId);return {dailyItemId:i.dailyItemId,title:o?.title??`${i.shopId}:${i.itemId}`,imageUrl:o?.imageUrl??null};}),jobs:jobs.filter(j=>!isWorkspaceHidden(s.store,j.id)),backlog:backlog.filter(j=>!isWorkspaceHidden(s.store,j.id)),
    carriedProducts:dailyCarriedProducts(s,daily,at,backlog)};
}

/** Determine missing daily refill pairs per active channel from the frozen product-set plan. */
export function dailyProductionPairs(s:ContentService,inventory:ContentInventory,channelIds:string[],at=new Date().toISOString()):Record<string,string[]>{
  const daily=s.selection.read(at);if(!daily.dailySetId)return {};
  const plan=dailyProductSetPlan(s,at,channelIds);
  if(!plan.refillProducts.length||!plan.readyChannelCount)return {};
  return Object.fromEntries(plan.channels.filter(channel=>channel.ready).map(channel=>[channel.channelId,channel.refillProducts.filter(key=>{
    if(inventory.queue.suppressed(daily.dailySetId!,key,channel.channelId))return false;
    const latest=s.store.db.prepare(`SELECT j.id,j.state FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE b.daily_set_id=? AND j.product_id=? AND j.channel_id=? ORDER BY j.revision DESC LIMIT 1`).get(daily.dailySetId,key,channel.channelId) as {id:string;state:string}|undefined;
    const unclaimedCancelled=latest?.state==='CANCELLED'&&!isPermanentlyFailed(s.store,channel.channelId,key)&&!s.store.db.prepare('SELECT 1 FROM studio_claims WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(daily.dailySetId,key,channel.channelId);
    return !latest||unclaimedCancelled||latest.state==='DRAFT'&&!libraryCleared(s.store,latest.id);
  })]));
}

/** This command is shared by the UI and the future automatic start policy. No external I/O before commit. */
export interface CohortStart {daily:ReturnType<ContentService['selection']['read']>;purpose:'daily';pairs?:Record<string,string[]>;preservePause?:boolean}
export function startDaily(s: ContentService, commandId: string, at = new Date().toISOString(), productKeys?:string[],channelIds?:string[],cohort?:CohortStart): Batch {
  if(!rolloverDailyProduction(s,at))throw Error('รอจัดการงานค้างก่อนเติมคิว');
  if(s.repos.settings.get('workspace:target')?.value.state==='applying')throw Error('กำลังปรับใช้เป้ารายวัน');
  if(s.repos.settings.get('workspace:controls')?.value.state==='applying')throw Error('กำลังปรับใช้การควบคุมงาน');
  return s.store.db.transaction(() => {
    const scope=JSON.stringify(cohort?{cohort:cohort.daily.dailySetId,pairs:cohort.pairs??null,...(cohort.preservePause?{preservePause:true}:{})}:channelIds?{products:productKeys?[...productKeys].sort():null,channels:[...channelIds].sort()}:productKeys?[...productKeys].sort():null);
    const prior = s.store.db.prepare('SELECT operation,result_id FROM commands WHERE id=?').get(commandId) as {operation:string;result_id:string}|undefined;
    if (prior) { if (prior.operation !== 'daily-start'||s.store.cached<string>('daily-command:'+commandId)!==scope) throw new Error('Command conflict'); return s.getBatch(prior.result_id); }
    const daily=cohort?.daily??s.selection.read(at),carriedProducts=dailyCarriedProducts(s,daily,at);
    if (!daily.dailySetId || !daily.sourceRoundId) throw new Error('รอสแกนของวันนี้สำเร็จและจัดชุดประจำวัน');
    if(daily.status==='closed')throw new Error('ชุดประจำวันปิดแล้ว');
    const round = s.repos.rounds.get(daily.sourceRoundId);
    if (!round || round.purpose !== 'normal' || (round.status!=='complete'&&!daily.items.some(i=>s.repos.observations.isQualified(i.observationId))) || (round.slot?.slice(0,10).match(/^\d{4}-\d{2}-\d{2}$/)?.[0] ?? (round.startedAt?bangkokDate(round.startedAt):null)) !== daily.localDate) throw new Error('Source scan is not complete for today');
    let batch = s.store.byDailySet(daily.dailySetId);
    if (batch && !batch.sourceRoundId) throw new Error('Legacy batch needs explicit reconciliation');
    if(productKeys&&(!productKeys.length||new Set(productKeys).size!==productKeys.length||productKeys.some(key=>!daily.items.some(i=>`${i.shopId}:${i.itemId}`===key))))throw new Error('Choose test products from the daily set');
    const cohortItems=dailyEligibleItems(s,daily);
    const sourceIds=new Set([daily.sourceRoundId,...s.repos.rounds.dailySupplementJobs(daily.sourceRoundId).filter(j=>j.status==='complete').map(j=>j.roundId)]);
    const finish=(b:Batch)=>{
      const jobs=s.latestJobs(s.getBatch(b.id)).filter(j=>j.state==='DRAFT'&&!s.generationSuppressed(j)&&(!productKeys||productKeys.includes(`${j.product.shopId}:${j.product.itemId}`))&&(!channelIds||channelIds.includes(j.channelId))&&(!cohort?.pairs||cohort.pairs[j.channelId]?.includes(`${j.product.shopId}:${j.product.itemId}`))&&(!managedChannels(s.store)||channelControl(s.store,j.channelId).state==='ACTIVE')&&!libraryCleared(s.store,j.id));
      const eligible=new Set(cohortItems.map(i=>i.dailyItemId));
      for(const j of jobs){if(!eligible.has(j.product.dailyItemId)||carriedProducts.includes(`${j.product.shopId}:${j.product.itemId}`))throw new Error('สินค้าถูกถอน ใช้แล้ว หรือมีงานค้างจากรอบก่อน');j.state='PREPARING';j.runId=commandId;s.saveJob(j);}
      if(jobs.length){s.store.putRun({id:commandId,batchId:b.id,kind:'produce',jobIds:jobs.map(j=>j.id),state:cohort?.preservePause&&b.state==='PAUSED'?'PAUSED':'RUNNING',createdAt:at});if(!cohort?.preservePause||b.state!=='PAUSED')b.state='RUNNING';s.store.putBatch(b);}
      s.store.db.prepare('INSERT INTO commands VALUES(?,?,?)').run(commandId,'daily-start',b.id);s.store.cache('daily-command:'+commandId,scope);return s.getBatch(b.id);
    };
    const channels = productionChannels(s.store).filter(c=>!channelIds||channelIds.includes(c.id));
    if(channelIds&&channelIds.some(id=>!channels.some(c=>c.id===id)))throw Error('Selected channel is unavailable');
    if(!channels.length)throw Error('ไม่มีช่องที่เปิดใช้งาน');
    const items = cohortItems.filter(i => !carriedProducts.includes(`${i.shopId}:${i.itemId}`)&&(!productKeys||channelIds?.length!==1||productKeys.includes(`${i.shopId}:${i.itemId}`)));
    if (!batch && !items.length) throw new Error('ไม่มีงานใหม่สำหรับวันนี้');
    if (!batch) batch = {id:randomUUID(),dailySetId:daily.dailySetId,sourceRoundId:daily.sourceRoundId,selectionRevisionId:daily.selectionRevisionId!,localDate:daily.localDate,state:'RUNNING',createdAt:at,jobs:[],...(cohort?{purpose:cohort.purpose}:{})};
    s.store.putBatch(batch);
    const added: string[] = [];
    let stale = 0;
    for (const item of items) {
      const observation = s.repos.observations.get(item.observationId);
      // Keep the pinned source immutable. The production preflight revalidates
      // old observations per product before any admission/provider operation.
      if (!observation || !sourceIds.has(observation.roundId)) {stale++;continue;}
      for (const channel of channels) {
        const identity = `${item.shopId}:${item.itemId}`;
        if(isProductRetired(s.store,identity)||isPermanentlyFailed(s.store,channel.id,identity))continue;
        if(cohort?.pairs&&!cohort.pairs[channel.id]?.includes(identity))continue;
        if (s.store.db.prepare('SELECT 1 FROM studio_claims WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(daily.dailySetId,identity,channel.id)) continue;
        if(!s.repos.stores.isActive(observation.storeKey))continue;
        if (!channel.presenterAssetId || !s.store.asset(channel.presenterAssetId)) {if(managedChannels(s.store))continue;throw new Error('ตั้งค่ารูปตัวละครของช่องก่อนเริ่ม');}
        if(s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='android_suppressions'").get()&&s.store.db.prepare('SELECT 1 FROM android_suppressions WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(daily.dailySetId,identity,channel.id))continue;
        const nextRev=((s.store.db.prepare('SELECT MAX(revision) AS r FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=?').get(batch.id,channel.id,identity) as {r:number|null}|undefined)?.r??0)+1;
        const effective=s.effectiveProductionChannel(channel);const job: ContentJob = {id:randomUUID(),batchId:batch.id,channelId:channel.id,revision:nextRev,state:'DRAFT',stage:'ugc',
          studio:{version:2,workflow:'meta-direct-v1',sourceRoundId:observation.roundId,...presetSnapshot(effective),caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}},
          product:{observationId:item.observationId,dailyItemId:item.dailyItemId,shopId:item.shopId,itemId:item.itemId,rank:item.rank,title:observation.title??'',productUrl:observation.productUrl,imageUrl:observation.imageUrl,observedAt:observation.observedAt,productAssetId:null,claims:[]},
          channel:{...structuredClone(effective),duration:10,language:'ไทย',audio:true,imageFirst:true,subtitles:false},plan:{script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''},planLocked:false,
          conversationUrl:null,sceneAssetId:null,videoAssetId:null,error:null,technical:null,review:null,createdAt:at,updatedAt:at,submissions:0,checkpoint:null};
        s.store.putJob(job);
        s.store.db.prepare('INSERT INTO studio_claims VALUES(?,?,?,?)').run(daily.dailySetId,identity,channel.id,job.id);
        added.push(job.id);
      }
    }
    if (!added.length && stale) throw new Error('ข้อมูลสินค้าต้นทางไม่ครบ รอตรวจรอบสแกน');
    return finish(batch);
  })();
}

export function dailyEligibleItems(s:ContentService,daily:ReturnType<ContentService['selection']['read']>){
    const publishedPairs=new Set(daily.dailySetId&&daily.items.some(i=>i.status==='used')?(s.store.db.prepare("SELECT json_extract(p.json,'$.product.shopId')||':'||json_extract(p.json,'$.product.itemId') pair FROM publication_receipts r JOIN packages p ON p.id=r.package_id WHERE r.kind IN ('published','submitted') AND json_extract(p.json,'$.lineage.dailySetId')=?").all(daily.dailySetId) as {pair:string}[]).map(r=>r.pair):[]);
    return daily.items.filter(i=>!isProductRetired(s.store,i.shopId+':'+i.itemId)&&s.repos.observations.isQualified(i.observationId)&&(i.status==='selected'||i.status==='used'&&publishedPairs.has(i.shopId+':'+i.itemId)));
}
