import type {SqliteDatabase} from '../storage/database.js';
import type {Repositories, StoreHybridConfig, StoreRecord} from '../storage/repositories.js';
import {createDiscoveryService} from './discovery.js';
import {bangkokDate} from './use-events.js';
import {scanRecoveryStatus} from '../runtime/scan-recovery.js';
import {planHybridWaves, type HybridWavePlan} from '../collector/hybrid-engine.js';
import {ScoutStore} from '../scout/database.js';

export type ScanCooldownMode='off'|'30-60'|'60-120'|'120-300';
export type ScanCoverageMode='legacy_rotation'|'all_waves';

export interface ScanPolicyConfig {
  maxStoresPerDay:number;
  cooldownMode:ScanCooldownMode;
  disabledStoreKeys:string[];
  rotationCursor:number;
  lastRotatedSlotId:string|null;
  coverageMode:ScanCoverageMode;
  maxRequestsPerScoutWave:number;
  waveCooldownMinutes:number;
  storefrontItemsPerPage:30|60;
}

const SCAN_POLICY_KEY='runtime:scan-policy';
const DEFAULT_MAX_STORES_PER_DAY=15;

export function readScanPolicy(repos:Repositories):ScanPolicyConfig {
  const raw=(repos.settings.get(SCAN_POLICY_KEY)?.value??{}) as Partial<ScanPolicyConfig>;
  const maxStoresPerDay=typeof raw.maxStoresPerDay==='number'&&Number.isFinite(raw.maxStoresPerDay)&&raw.maxStoresPerDay>=1
    ?Math.floor(raw.maxStoresPerDay)
    :DEFAULT_MAX_STORES_PER_DAY;
  const cooldownMode:ScanCooldownMode=raw.cooldownMode==='30-60'||raw.cooldownMode==='60-120'||raw.cooldownMode==='120-300'?raw.cooldownMode:'off';
  const disabledStoreKeys=Array.isArray(raw.disabledStoreKeys)?raw.disabledStoreKeys.filter((k):k is string=>typeof k==='string'):[];
  const rotationCursor=typeof raw.rotationCursor==='number'&&Number.isFinite(raw.rotationCursor)&&raw.rotationCursor>=0?Math.floor(raw.rotationCursor):0;
  const lastRotatedSlotId=typeof raw.lastRotatedSlotId==='string'?raw.lastRotatedSlotId:null;
  const coverageMode:ScanCoverageMode=raw.coverageMode==='all_waves'?'all_waves':'legacy_rotation';
  const maxRequestsPerScoutWave=typeof raw.maxRequestsPerScoutWave==='number'&&Number.isFinite(raw.maxRequestsPerScoutWave)&&raw.maxRequestsPerScoutWave>=5
    ?Math.min(50,Math.floor(raw.maxRequestsPerScoutWave))
    :20;
  const waveCooldownMinutes=typeof raw.waveCooldownMinutes==='number'&&Number.isFinite(raw.waveCooldownMinutes)&&raw.waveCooldownMinutes>=0
    ?Math.min(120,Math.floor(raw.waveCooldownMinutes))
    :15;
  const storefrontItemsPerPage:30|60=raw.storefrontItemsPerPage===60?60:30;
  return {maxStoresPerDay,cooldownMode,disabledStoreKeys,rotationCursor,lastRotatedSlotId,coverageMode,maxRequestsPerScoutWave,waveCooldownMinutes,storefrontItemsPerPage};
}

export function updateScanPolicy(
  repos:Repositories,
  patch:{
    maxStoresPerDay?:number|undefined;
    cooldownMode?:ScanCooldownMode|undefined;
    storeKey?:string|undefined;
    scanEnabled?:boolean|undefined;
    resetRotation?:boolean|undefined;
    coverageMode?:ScanCoverageMode|undefined;
    maxRequestsPerScoutWave?:number|undefined;
    waveCooldownMinutes?:number|undefined;
    storefrontItemsPerPage?:30|60|undefined;
  }
):ScanPolicyConfig {
  const current=readScanPolicy(repos);
  const disabled=new Set(current.disabledStoreKeys);
  if(patch.storeKey) {
    if(patch.scanEnabled===false) disabled.add(patch.storeKey);
    else if(patch.scanEnabled===true) disabled.delete(patch.storeKey);
  }
  const next:ScanPolicyConfig={
    maxStoresPerDay:typeof patch.maxStoresPerDay==='number'&&Number.isFinite(patch.maxStoresPerDay)&&patch.maxStoresPerDay>=1
      ?Math.floor(patch.maxStoresPerDay)
      :current.maxStoresPerDay,
    cooldownMode:patch.cooldownMode&&['off','30-60','60-120','120-300'].includes(patch.cooldownMode)
      ?patch.cooldownMode
      :current.cooldownMode,
    disabledStoreKeys:[...disabled],
    rotationCursor:patch.resetRotation?0:current.rotationCursor,
    lastRotatedSlotId:patch.resetRotation?null:current.lastRotatedSlotId,
    coverageMode:patch.coverageMode==='all_waves'||patch.coverageMode==='legacy_rotation'?patch.coverageMode:current.coverageMode,
    maxRequestsPerScoutWave:typeof patch.maxRequestsPerScoutWave==='number'&&Number.isFinite(patch.maxRequestsPerScoutWave)
      ?Math.max(5,Math.min(50,Math.floor(patch.maxRequestsPerScoutWave)))
      :current.maxRequestsPerScoutWave,
    waveCooldownMinutes:typeof patch.waveCooldownMinutes==='number'&&Number.isFinite(patch.waveCooldownMinutes)
      ?Math.max(0,Math.min(120,Math.floor(patch.waveCooldownMinutes)))
      :current.waveCooldownMinutes,
    storefrontItemsPerPage:patch.storefrontItemsPerPage===60||patch.storefrontItemsPerPage===30?patch.storefrontItemsPerPage:current.storefrontItemsPerPage,
  };
  repos.settings.set({key:SCAN_POLICY_KEY,value:next as unknown as Record<string,unknown>});
  return next;
}

export function sampleInterStoreCooldownMs(mode:ScanCooldownMode,randomFn:()=>number=Math.random):number {
  if(mode==='off') return 0;
  const [minSec,maxSec]=mode==='30-60'?[30,60]:mode==='60-120'?[60,120]:[120,300];
  const ratio=Math.max(0,Math.min(1,randomFn()));
  return Math.round((minSec+ratio*(maxSec-minSec))*1000);
}

export interface PlannedDailyStoreQueue {
  policy:ScanPolicyConfig;
  enabledStores:StoreRecord[];
  todayStores:StoreRecord[];
  waitingStores:StoreRecord[];
  todayOrderByKey:Map<string,number>;
  waitingOrderByKey:Map<string,number>;
  nextCursor:number;
}

export function planDailyStoreQueue(repos:Repositories):PlannedDailyStoreQueue {
  const policy=readScanPolicy(repos);
  const disabled=new Set(policy.disabledStoreKeys);
  const activeStores=repos.stores.list();
  const enabledStores=activeStores.filter((s)=>!disabled.has(s.key));
  const total=enabledStores.length;
  const cap=policy.coverageMode==='all_waves'?total:Math.max(1,policy.maxStoresPerDay);
  if(total===0) {
    return {
      policy,
      enabledStores:[],
      todayStores:[],
      waitingStores:[],
      todayOrderByKey:new Map(),
      waitingOrderByKey:new Map(),
      nextCursor:0
    };
  }
  const start=policy.rotationCursor%total;
  const count=Math.min(cap,total);
  const todayStores:StoreRecord[]=[];
  const todayOrderByKey=new Map<string,number>();
  for(let i=0;i<count;i+=1) {
    const store=enabledStores[(start+i)%total];
    if(!store) continue;
    todayStores.push(store);
    todayOrderByKey.set(store.key,i+1);
  }
  const waitingStores:StoreRecord[]=[];
  const waitingOrderByKey=new Map<string,number>();
  for(let i=count;i<total;i+=1) {
    const store=enabledStores[(start+i)%total];
    if(!store) continue;
    waitingStores.push(store);
    waitingOrderByKey.set(store.key,i-count+1);
  }
  const nextCursor=(start+count)%total;
  return {
    policy,
    enabledStores,
    todayStores,
    waitingStores,
    todayOrderByKey,
    waitingOrderByKey,
    nextCursor
  };
}

export function advanceScanRotation(repos:Repositories,slotId:string,nextCursor:number):void {
  const current=readScanPolicy(repos);
  if(current.lastRotatedSlotId===slotId) return;
  const next:ScanPolicyConfig={
    ...current,
    rotationCursor:nextCursor,
    lastRotatedSlotId:slotId
  };
  repos.settings.set({key:SCAN_POLICY_KEY,value:next as unknown as Record<string,unknown>});
}

/** Read-only view of the normal scan cohort; first-store previews stay separate. */
export function createStoreWorkspace(db:SqliteDatabase,repos:Repositories,discovery=createDiscoveryService(db,repos)){
 let lastNormalStmt:ReturnType<SqliteDatabase['prepare']>|undefined;
 const queryLastNormal=()=>{if(Object.hasOwn(db,'prepare'))return db.prepare("SELECT o.store_key AS storeKey,max(o.observed_at) AS observedAt FROM observations o JOIN rounds r ON r.round_id=o.round_id WHERE r.purpose='normal' GROUP BY o.store_key");return lastNormalStmt??(lastNormalStmt=db.prepare("SELECT o.store_key AS storeKey,max(o.observed_at) AS observedAt FROM observations o JOIN rounds r ON r.round_id=o.round_id WHERE r.purpose='normal' GROUP BY o.store_key"));};
 return {read:(at=new Date().toISOString())=>{
  const localDate=bangkokDate(at),round=repos.rounds.latestNormal(),jobs=round?[...repos.jobs.listForRound(round.roundId),...repos.rounds.dailySupplementJobs(round.roundId)]:[],products=discovery.storeSummary(at);
  const lastNormal=queryLastNormal().all() as {storeKey:string;observedAt:string}[];
  const latest=new Map(lastNormal.map(row=>[row.storeKey,row.observedAt]));
  const plan=planDailyStoreQueue(repos);
  const disabled=new Set(plan.policy.disabledStoreKeys);
  const recovery=round?scanRecoveryStatus(repos,round.roundId):null;
  const latestDiscoveries=repos.discoveries.latestByStore();
  const configs=new Map<string,StoreHybridConfig>();
  for(const s of repos.stores.list(true)){const c=repos.stores.config(s.key);if(c)configs.set(s.key,c);}
  const readyScoutIds=new ScoutStore(db).listSelectable(at).map(s=>s.scoutId);
  const wavePlan:HybridWavePlan=planHybridWaves({
    stores:plan.enabledStores,
    configs,
    readyScoutIds,
    maxRequestsPerScoutWave:plan.policy.maxRequestsPerScoutWave,
    waveCooldownMinutes:plan.policy.waveCooldownMinutes,
    itemsPerPage:plan.policy.storefrontItemsPerPage,
  });
  const stores=repos.stores.list(true).map(store=>{
   const job=jobs.find(job=>job.storeKey===store.key),counts=products.stores.find(value=>value.storeKey===store.key);
   const active=repos.stores.isActive(store.key);
   const scanEnabled=active&&!disabled.has(store.key);
   const queueOrder=plan.todayOrderByKey.get(store.key)??null;
   const nextRoundOrder=plan.waitingOrderByKey.get(store.key)??null;
   const cfg=configs.get(store.key);
   const disc=latestDiscoveries.get(store.key);
   return {
    ...store,
    active,
    scanEnabled,
    inTodayQueue:queueOrder!==null,
    queueOrder,
    nextRoundOrder,
    hybridConfig:cfg??null,
    discovery:disc?{
      roundId:disc.roundId,
      isBaselineScan:disc.isBaselineScan,
      newFirstSeenCount:disc.isBaselineScan?0:disc.newFirstSeenCount,
      newlyPosted24hCount:disc.newlyPosted24hCount,
      newExtraCommCount:disc.isBaselineScan?0:disc.newExtraCommCount,
      newItemIds:disc.isBaselineScan?[]:disc.newItemIds,
      createdAt:disc.createdAt,
    }:null,
    scan:{status:job?.status??null,observationCount:job?repos.runtime.observationCount(job.roundId,store.key):null,reason:job?.failureReason??null,startedAt:job?.startedAt??null,finishedAt:job?.finishedAt??null,lastNormalAt:latest.get(store.key)??null},
    products:{scanned:counts?.scanned??0,eligible:counts?.eligible??0,selected:counts?.selected??0,waiting:counts?.waiting??0}
   };
  });
  const usedToday=(db.prepare("SELECT count(DISTINCT u.shop_id||':'||u.item_id) AS n FROM use_events u WHERE u.event_kind='use' AND date(u.occurred_at,'+7 hours')=? AND NOT EXISTS(SELECT 1 FROM use_events r WHERE r.reverses_event_id=u.use_event_id)").get(localDate) as {n:number}).n;
  const selectedUsedToday=(db.prepare("SELECT count(DISTINCT i.shop_id||':'||i.item_id) AS n FROM daily_items i JOIN daily_sets d ON d.daily_set_id=i.daily_set_id WHERE d.local_date=? AND d.kind='daily' AND i.included=1 AND i.status!='removed' AND EXISTS(SELECT 1 FROM use_events u WHERE u.shop_id=i.shop_id AND u.item_id=i.item_id AND u.event_kind='use' AND date(u.occurred_at,'+7 hours')=? AND NOT EXISTS(SELECT 1 FROM use_events r WHERE r.reverses_event_id=u.use_event_id))").get(localDate,localDate) as {n:number}).n;
  const eligibleAvailable=Math.max(0,products.summary.scanned-products.summary.selected-products.summary.waiting);
  const waitingUnselected=products.summary.waiting;
  return {
   localDate,
   round:round?{roundId:round.roundId,slot:round.slot,purpose:round.purpose,status:round.status,startedAt:round.startedAt,finishedAt:round.finishedAt??null,failureReason:round.failureReason??null}:null,
   summary:{...products.summary,usedToday,selectedUsedToday,eligibleAvailable,waitingUnselected,tracked:stores.filter(store=>store.active).length,completedStores:jobs.filter(job=>job.status==='complete').length,totalStores:jobs.length,attentionStores:jobs.filter(job=>['partial','paused','failed'].includes(job.status)&&job.failureReason!=='no-extra-comm').length},
   stores,
   scanPolicy:{
    maxStoresPerDay:plan.policy.maxStoresPerDay,
    cooldownMode:plan.policy.cooldownMode,
    rotationCursor:plan.policy.rotationCursor,
    coverageMode:plan.policy.coverageMode,
    maxRequestsPerScoutWave:plan.policy.maxRequestsPerScoutWave,
    waveCooldownMinutes:plan.policy.waveCooldownMinutes,
    storefrontItemsPerPage:plan.policy.storefrontItemsPerPage,
    enabledCount:plan.enabledStores.length,
    todayQueueCount:plan.todayStores.length,
    waitingCount:plan.waitingStores.length
   },
   wavePlan:{
    totalStores:wavePlan.totalStores,
    totalRequests:wavePlan.totalRequests,
    waveCount:wavePlan.waves.length,
    maxRequestsPerScoutWave:wavePlan.maxRequestsPerScoutWave,
    waveCooldownMinutes:wavePlan.waveCooldownMinutes,
    itemsPerPage:wavePlan.itemsPerPage,
   },
   skippedStores:stores.filter(s=>s.scan.reason==='no-extra-comm'&&(recovery?.skippedStoreKeys??[]).includes(s.key)),
   updatedAt:at
  };
 }};
}
