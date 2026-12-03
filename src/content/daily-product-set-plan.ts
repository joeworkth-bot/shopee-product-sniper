import {createHash} from 'node:crypto';
import {bangkokDate} from '../core/use-events.js';
import type {ContentService} from './service.js';
import {dailyBacklogRows,dailyEligibleItems} from './daily.js';
import {libraryCleared,productionChannels} from './lifecycle.js';
import {isPermanentlyFailed} from './permanent-failure.js';
import {isProductRetired} from './product-retirement.js';

interface DailyCarryoverSnapshot {
  schemaVersion: 1;
  localDate: string;
  cutoffAt: string;
  productsByChannel: Record<string,string[]>;
}

export interface DailyProductSetChannelPlan {
  channelId: string;
  channelName: string;
  ready: boolean;
  carryoverProducts: string[];
  carryoverCount: number;
  refillRequired: number;
  refillProducts: string[];
  refillCount: number;
  refillShortage: number;
  plannedTotal: number;
  overCap: number;
}

export interface DailyProductSetPlan {
  localDate: string;
  dailySetId: string|null;
  configuredProductSetSize: number;
  configuredChannelClipCap: number;
  effectiveChannelPlanningCeiling: number;
  enabledChannelCount: number;
  readyChannelCount: number;
  startingClipPlan: number;
  cutoffAt: string|null;
  frozenCarryover: boolean;
  maximumChannelCarryover: number;
  refillRequired: number;
  refillProducts: string[];
  shortage: number;
  plannedNewClips: number;
  carryoverTotal: number;
  plannedTotal: number;
  channels: DailyProductSetChannelPlan[];
  fingerprint: string;
}

const snapshotKey=(localDate:string)=>`daily-product-set-carryover:${localDate}`;
const productKey=(job:ReturnType<typeof dailyBacklogRows>[number])=>`${job.shopId}:${job.itemId}`;
const hasTable=(s:ContentService,name:string)=>!!s.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

function calculateCarryover(s:ContentService,at:string):DailyCarryoverSnapshot {
  const localDate=bangkokDate(at),productsByChannel:Record<string,string[]>={};
  for(const channel of s.store.channels())productsByChannel[channel.id]=[];
  for(const job of dailyBacklogRows(s,at)){
    const products=new Set(productsByChannel[job.channelId]??[]);
    products.add(productKey(job));
    productsByChannel[job.channelId]=[...products].sort();
  }
  return {schemaVersion:1,localDate,cutoffAt:at,productsByChannel};
}

function savedSnapshot(s:ContentService,localDate:string):DailyCarryoverSnapshot|null {
  const value=s.store.cached<DailyCarryoverSnapshot>(snapshotKey(localDate));
  return value?.schemaVersion===1&&value.localDate===localDate?value:null;
}

/** Freeze once from the scheduler path. Read endpoints must use dailyProductSetPlan without calling this command. */
export function freezeDailyProductSetCarryover(s:ContentService,at=new Date().toISOString()):DailyCarryoverSnapshot {
  const localDate=bangkokDate(at),prior=savedSnapshot(s,localDate);
  if(prior)return prior;
  const snapshot=calculateCarryover(s,at);
  s.store.cache(snapshotKey(localDate),snapshot);
  return snapshot;
}

const planMemo=new WeakMap<ContentService,Map<string,{stamp:string;plan:DailyProductSetPlan}>>();

export function dailyProductSetPlan(s:ContentService,at=new Date().toISOString(),readyChannelIds?:string[]):DailyProductSetPlan {
  const localDate=bangkokDate(at),daily=s.selection.read(at),saved=savedSnapshot(s,localDate);
  const key=`${localDate}\0${readyChannelIds?JSON.stringify(readyChannelIds):'*'}`;
  const stamp=JSON.stringify([
    daily.dailySetId??null,
    daily.selectionRevisionId??null,
    daily.targetCount,
    daily.selectedCount,
    daily.items.map(i=>`${i.dailyItemId}:${i.status}:${i.rank}:${s.repos.observations.isQualified(i.observationId)?1:0}`),
    saved?.cutoffAt??null,
    s.store.db.pragma('data_version',{simple:true}),
    (s.store.db.prepare('SELECT total_changes() c').get() as {c:number}).c,
    s.preparing.size,
    s.activeOperationCount(),
  ]);
  let map=planMemo.get(s);
  if(!map){map=new Map();planMemo.set(s,map);}
  const cached=map.get(key);
  if(cached&&cached.stamp===stamp)return structuredClone(cached.plan);
  const plan=computeDailyProductSetPlan(s,at,localDate,daily,saved,readyChannelIds);
  if(map.size>16)map.clear();
  map.set(key,{stamp,plan:structuredClone(plan)});
  return plan;
}

function computeDailyProductSetPlan(
  s:ContentService,
  at:string,
  localDate:string,
  daily:ReturnType<ContentService['selection']['read']>,
  saved:DailyCarryoverSnapshot|null,
  readyChannelIds?:string[]
):DailyProductSetPlan {
  const carryover=saved??calculateCarryover(s,at);
  const channels=productionChannels(s.store),enabledIds=new Set(channels.map(channel=>channel.id));
  const bindings=hasTable(s,'android_bindings')?(s.store.db.prepare('SELECT json FROM android_bindings ORDER BY rowid').all() as {json:string}[]).map(row=>JSON.parse(row.json) as {channelId:string;serial:string;accountId:string;enabled:boolean;paused:boolean}).filter(binding=>binding.enabled&&!binding.paused):[];
  const configuredReady=channels.filter(channel=>!!channel.presenterAssetId&&!!s.store.asset(channel.presenterAssetId)&&(!bindings.length?!!channel.deviceId&&!!channel.publishingAccountId:bindings.some(binding=>binding.channelId===channel.id&&binding.serial===channel.deviceId&&binding.accountId===channel.publishingAccountId))).map(channel=>channel.id);
  const readyIds=new Set((readyChannelIds??configuredReady).filter(id=>enabledIds.has(id)));
  const productSetSize=daily.targetCount;
  const policyRow=hasTable(s,'android_policy')?s.store.db.prepare('SELECT json FROM android_policy WHERE id=1').get() as {json:string}|undefined:undefined;
  const channelClipCap=Number(policyRow?JSON.parse(policyRow.json).dailyLimit:productSetSize);
  if(!Number.isInteger(productSetSize)||productSetSize<1||!Number.isInteger(channelClipCap)||channelClipCap<1)throw Error('Daily product-set or channel cap is invalid');
  const effective=Math.min(productSetSize,channelClipCap);
  const suppressionTable=hasTable(s,'android_suppressions'),queueTable=hasTable(s,'android_queue'),deviceStateTable=hasTable(s,'android_device_state');
  const suppressionRows=suppressionTable?(s.store.db.prepare('SELECT daily_set_id setId,product_id productId,channel_id channelId FROM android_suppressions').all() as {setId:string;productId:string;channelId:string}[]):[];
  const suppressedSet=new Set(suppressionRows.map(r=>`${r.setId}\0${r.productId}\0${r.channelId}`)),suppressedPairs=new Set(suppressionRows.map(r=>`${r.channelId}\0${r.productId}`));
  const suppressed=(key:string,channelId:string)=>!!daily.dailySetId&&suppressedSet.has(`${daily.dailySetId}\0${key}\0${channelId}`);
  const carryoverReleased=(channelId:string,product:string):boolean=>{
    const retired=isProductRetired(s.store,product);
    if(!retired&&!suppressedPairs.has(`${channelId}\0${product}`))return false;
    const [shopId='',itemId='']=product.split(':');
    const baseJobs=s.store.db.prepare(`SELECT j.id,j.batch_id batchId,j.state,b.daily_set_id setId,(json_extract(j.json,'$.studio') IS NOT NULL) hasStudio FROM jobs j JOIN batches b ON b.id=j.batch_id
      WHERE j.channel_id=? AND j.product_id=?
      AND (json_extract(b.json,'$.localDate')<? OR (json_extract(b.json,'$.localDate')=? AND json_extract(b.json,'$.purpose')='rollover'))
      AND NOT EXISTS(SELECT 1 FROM jobs n WHERE n.batch_id=j.batch_id AND n.channel_id=j.channel_id AND n.product_id=j.product_id AND n.revision>j.revision)`).all(channelId,product,localDate,localDate) as {id:string;batchId:string;state:string;setId:string;hasStudio:number}[];
    const mergedJobIds=new Set<string>(),seenRollover=new Set<string>(),rolloverStack=baseJobs.map(j=>j.id);
    while(rolloverStack.length){
      const oldId=rolloverStack.pop()!;if(seenRollover.has(oldId))continue;seenRollover.add(oldId);
      const rolled=s.store.cached<{newJobId?:string}>('production-rollover:job:'+oldId);
      if(rolled?.newJobId&&!seenRollover.has(rolled.newJobId)){mergedJobIds.add(rolled.newJobId);rolloverStack.push(rolled.newJobId);}
    }
    const extraJobs=[...mergedJobIds].filter(id=>!baseJobs.some(j=>j.id===id)).flatMap(id=>{
      const row=s.store.db.prepare("SELECT j.id,j.batch_id batchId,j.state,b.daily_set_id setId,(json_extract(j.json,'$.studio') IS NOT NULL) hasStudio FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.id=?").get(id) as {id:string;batchId:string;state:string;setId:string;hasStudio:number}|undefined;
      if(!row)return [];
      const latest=s.store.db.prepare("SELECT j.id,j.batch_id batchId,j.state,b.daily_set_id setId,(json_extract(j.json,'$.studio') IS NOT NULL) hasStudio FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.batch_id=? AND j.channel_id=? AND j.product_id=? ORDER BY j.revision DESC LIMIT 1").get(row.batchId,channelId,product) as {id:string;batchId:string;state:string;setId:string;hasStudio:number}|undefined;
      return latest?[latest]:[row];
    });
    const originJobs=[...baseJobs,...extraJobs],originJobIdSet=new Set(originJobs.map(j=>j.id));
    const originPackages=(s.store.db.prepare(`SELECT p.id,p.job_id jobId,json_extract(p.json,'$.status') status,COALESCE(json_extract(p.json,'$.lineage.dailySetId'),b.daily_set_id,'') setId,json_extract(p.json,'$.localDate') pkgDate,json_extract(b.json,'$.localDate') batchDate,coalesce(json_extract(b.json,'$.purpose'),'daily') purpose
      FROM packages p LEFT JOIN jobs j ON j.id=p.job_id LEFT JOIN batches b ON b.id=COALESCE(j.batch_id,json_extract(p.json,'$.batchId'))
      WHERE json_extract(p.json,'$.channelId')=? AND (json_extract(p.json,'$.product.shopId')||':'||json_extract(p.json,'$.product.itemId'))=?`).all(channelId,product) as {id:string;jobId:string;status:string;setId:string;pkgDate:string|null;batchDate:string|null;purpose:string}[])
      .filter(p=>(p.pkgDate??'')<localDate||(p.batchDate??'')<localDate||(p.batchDate===localDate&&p.purpose==='rollover')||originJobIdSet.has(p.jobId));
    const originQueue=queueTable?(s.store.db.prepare("SELECT package_id id,state,daily_set_id setId,json_extract(json,'$.attemptId') attemptId FROM android_queue WHERE channel_id=? AND product_id=? AND json_extract(json,'$.localDate')<?").all(channelId,product,localDate) as {id:string;state:string;setId:string;attemptId:string|null}[]):[];
    if(!originJobs.length&&!originPackages.length&&!originQueue.length)return retired;
    const hasCompletedReceipt=(ids:string[])=>ids.some(id=>!!s.store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('published','submitted')").get(id));
    const triggered=originJobs.some(j=>(retired||suppressedSet.has(`${j.setId}\0${product}\0${channelId}`))&&!hasCompletedReceipt([j.id,...originPackages.filter(p=>p.jobId===j.id).map(p=>p.id)]))
      ||originPackages.some(p=>(retired||!!p.setId&&suppressedSet.has(`${p.setId}\0${product}\0${channelId}`))&&!hasCompletedReceipt([p.id]))
      ||originQueue.some(q=>(retired||!!q.setId&&suppressedSet.has(`${q.setId}\0${product}\0${channelId}`))&&!hasCompletedReceipt([q.id]));
    if(!triggered)return false;
    const allIds=[...new Set([...originJobs.map(j=>j.id),...originPackages.map(p=>p.id),...originQueue.map(q=>q.id)])],allIdSet=new Set(allIds);
    for(const id of allIds){
      const receipts=s.store.db.prepare("SELECT kind,json FROM publication_receipts WHERE package_id=? AND kind IN ('published','submitted','uncertain','post-intent')").all(id) as {kind:string;json:string}[];
      for(const r of receipts){
        if(r.kind==='published'||r.kind==='submitted'){
          const parsed=JSON.parse(r.json) as {sentAt?:string;verifiedAt?:string},ts=parsed.sentAt??parsed.verifiedAt;
          if(!ts||!Number.isFinite(Date.parse(ts))||bangkokDate(ts)>=localDate||(saved?.cutoffAt&&Date.parse(ts)>=Date.parse(saved.cutoffAt)))return false;
        }else{
          const qState=queueTable?(s.store.db.prepare('SELECT state FROM android_queue WHERE package_id=?').get(id) as {state:string}|undefined)?.state:undefined;
          if(qState!=='FAILED')return false;
        }
      }
    }
    // Ignore receipts on today's fresh replacement batch so a SENT refill clip never re-freezes released carryover.
    const channelReceipts=s.store.db.prepare("SELECT r.package_id packageId,r.json,COALESCE(json_extract(p.json,'$.lineage.dailySetId'),b.daily_set_id) setId FROM publication_receipts r LEFT JOIN packages p ON p.id=r.package_id LEFT JOIN jobs j ON j.id=COALESCE(p.job_id,r.package_id) LEFT JOIN batches b ON b.id=COALESCE(j.batch_id,json_extract(p.json,'$.batchId')) WHERE r.kind IN ('published','submitted') AND json_extract(r.json,'$.channelId')=? AND json_extract(r.json,'$.shopId')=? AND json_extract(r.json,'$.itemId')=?").all(channelId,shopId,itemId) as {packageId:string;json:string;setId:string|null}[];
    if(channelReceipts.some(r=>{if(!allIdSet.has(r.packageId)&&!!daily.dailySetId&&r.setId===daily.dailySetId)return false;const parsed=JSON.parse(r.json) as {sentAt?:string;verifiedAt?:string},ts=parsed.sentAt??parsed.verifiedAt;return !ts||!Number.isFinite(Date.parse(ts))||bangkokDate(ts)>=localDate||(saved?.cutoffAt&&Date.parse(ts)>=Date.parse(saved.cutoffAt));}))return false;
    for(const j of originJobs){
      if(j.state==='CANCELLED'||j.state==='FAILED'||(j.state==='DRAFT'&&j.hasStudio)||libraryCleared(s.store,j.id))continue;
      if(s.isJobBusy(j.id))return false;
      if(j.state==='APPROVED'&&originPackages.some(p=>p.jobId===j.id))continue;
      if(!s.generationSuppressed({id:j.id,batchId:j.batchId,channelId,product:{shopId,itemId}}))return false;
    }
    for(const p of originPackages){
      const q=queueTable?s.store.db.prepare("SELECT state,json_extract(json,'$.attemptId') attemptId FROM android_queue WHERE package_id=?").get(p.id) as {state:string;attemptId:string|null}|undefined:undefined;
      if(q&&(['IN_PROGRESS','UNCERTAIN'].includes(q.state)||!!q.attemptId))return false;
      if(deviceStateTable&&s.store.db.prepare("SELECT 1 FROM android_device_state WHERE json_extract(json,'$.lease.packageId')=?").get(p.id))return false;
      if(p.status!=='READY'||libraryCleared(s.store,p.jobId)||libraryCleared(s.store,p.id))continue;
      if(q&&['SUPPRESSED','FAILED'].includes(q.state))continue;
      if(!retired&&!(p.setId&&suppressedSet.has(`${p.setId}\0${product}\0${channelId}`)))return false;
    }
    for(const q of originQueue)if(['IN_PROGRESS','UNCERTAIN'].includes(q.state)||!!q.attemptId||(!['SUPPRESSED','FAILED'].includes(q.state)&&!retired&&!(q.setId&&suppressedSet.has(`${q.setId}\0${product}\0${channelId}`))))return false;
    return true;
  };
  const carryoverByChannel=channels.map(channel=>({channel,products:[...new Set(carryover.productsByChannel[channel.id]??[])].filter(product=>!isPermanentlyFailed(s.store,channel.id,product)&&!carryoverReleased(channel.id,product)).sort()}));
  const maximum=carryoverByChannel.reduce((value,row)=>Math.max(value,row.products.length),0);
  const carryoverUnion=new Set(carryoverByChannel.flatMap(row=>row.products));
  const eligible=dailyEligibleItems(s,daily).sort((a,b)=>a.rank-b.rank||a.dailyItemId.localeCompare(b.dailyItemId)).map(item=>`${item.shopId}:${item.itemId}`).filter(key=>!carryoverUnion.has(key));
  const channelPlans=carryoverByChannel.map(({channel,products})=>{
    const ready=readyIds.has(channel.id),refillRequired=Math.max(0,effective-products.length);
    const refillProducts=ready?eligible.filter(key=>!isPermanentlyFailed(s.store,channel.id,key)&&!suppressed(key,channel.id)).slice(0,refillRequired):[];
    const refillCount=refillProducts.length,refillShortage=ready?refillRequired-refillCount:0,plannedTotal=products.length+refillCount;
    return {channelId:channel.id,channelName:channel.name,ready,carryoverProducts:products,carryoverCount:products.length,refillRequired,refillProducts,refillCount,refillShortage,plannedTotal,overCap:Math.max(0,plannedTotal-effective)};
  });
  const refillRequired=channelPlans.reduce((max,channel)=>Math.max(max,channel.refillRequired),0);
  const refillProducts=[...new Set(channelPlans.flatMap(channel=>channel.refillProducts))];
  const carryoverTotal=channelPlans.reduce((sum,channel)=>sum+channel.carryoverCount,0),plannedNewClips=channelPlans.reduce((sum,channel)=>sum+channel.refillCount,0);
  const basis={localDate,dailySetId:daily.dailySetId??null,configuredProductSetSize:productSetSize,configuredChannelClipCap:channelClipCap,effectiveChannelPlanningCeiling:effective,enabledChannelCount:channels.length,readyChannelCount:readyIds.size,startingClipPlan:effective*channels.length,cutoffAt:saved?.cutoffAt??null,frozenCarryover:!!saved,maximumChannelCarryover:maximum,refillRequired,refillProducts,shortage:channelPlans.reduce((sum,channel)=>sum+channel.refillShortage,0),plannedNewClips,carryoverTotal,plannedTotal:carryoverTotal+plannedNewClips,channels:channelPlans};
  return {...basis,fingerprint:createHash('sha256').update(JSON.stringify(basis)).digest('hex')};
}
