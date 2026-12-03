import {randomUUID,createHash} from 'node:crypto';
import {inTransaction,type SqliteDatabase} from '../storage/database.js';
import type {Repositories,RoundRecord,StoreRecord} from '../storage/repositories.js';
import {storeUrl} from '../contracts.js';
import {extractStoreLinks,resolveStoreLink,StoreLinkError,type ShopLink} from './link-resolver.js';
import {manualResume} from '../runtime/jobs.js';
import {bangkokDate} from '../core/use-events.js';

export type OnboardingState='QUEUED'|'RESOLVING'|'VERIFYING'|'SCANNING'|'COMPLETE'|'PARTIAL'|'PAUSED'|'FAILED';
export interface StoreOnboarding {id:string;input:string;state:OnboardingState;step:'resolve'|'verify'|'save'|'scan';createdAt:string;updatedAt:string;storeKey:string|null;url:string|null;roundId:string|null;reason:string|null;existing:boolean;count:number|null}
export interface OnboardingLastError {id:string;storeKey:string;storeName:string;url:string;reason:string;message:string;at:string}
export interface OnboardingDependencies {resolve?:(input:string,signal:AbortSignal)=>Promise<ShopLink>;verify:(link:ShopLink,signal:AbortSignal)=>Promise<{shopId:string;name:string;url:string}>;scan:(store:StoreRecord,operation:StoreOnboarding,signal:AbortSignal)=>Promise<{roundId:string;state:'complete'|'partial'|'paused'|'failed';count:number;reason:string|null}>}
const prefix='store-onboarding:',hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sessionKey='runtime:onboarding-session-pause',lastErrorKey='runtime:onboarding-last-error',sessionReasons=new Set(['captcha','captcha-required','login-required','access-denied']);
export function createStoreOnboarding(db:SqliteDatabase,repos:Repositories){
 const get=(id:string)=>repos.settings.get(prefix+id)?.value.record as unknown as StoreOnboarding|undefined;
 const list=()=> (db.prepare("SELECT setting_key AS key FROM settings WHERE setting_key LIKE 'store-onboarding:%' ORDER BY updated_at DESC,setting_key").all() as {key:string}[]).map(r=>get(r.key.slice(prefix.length))!).filter(Boolean);
 const save=(record:StoreOnboarding)=>{record.updatedAt=new Date().toISOString();repos.settings.set({key:prefix+record.id,value:{record:JSON.parse(JSON.stringify(record))}});return record;};
 const sessionPause=()=>repos.settings.get(sessionKey)?.value.reason as string|undefined;
 const lastError=()=>repos.settings.get(lastErrorKey)?.value as unknown as OnboardingLastError|undefined;
 const clearLastError=()=>repos.settings.remove(lastErrorKey);
 /** Upgrade a same-day successful preview with one fresh normal scan; the preview remains recovery history. */
 const queueDailySupplement=(anchor:RoundRecord,at:string)=>inTransaction(db,()=>{
  const day=bangkokDate(at);
  if(anchor.purpose!=='normal'||anchor.status!=='complete'||anchor.slot!==day+'-00'||sessionPause()||repos.settings.get('runtime:scan-fence')?.value.reason)return;
  const operations=list(),covered=new Set([...repos.jobs.listForRound(anchor.roundId),...repos.rounds.dailySupplementJobs(anchor.roundId)].map(j=>j.storeKey));
  if(operations.some(op=>['QUEUED','RESOLVING','VERIFYING','SCANNING'].includes(op.state)))return;
  for(const op of operations){
   if(op.state!=='COMPLETE'||op.existing||!op.roundId||!op.storeKey||covered.has(op.storeKey)||!repos.stores.isActive(op.storeKey))continue;
   const round=repos.rounds.get(op.roundId),id='daily-store-'+hash([anchor.roundId,op.storeKey]);
   if(get(id)||round?.purpose!=='recovery'||round.status!=='complete'||!round.finishedAt||bangkokDate(round.finishedAt)!==day)continue;
   const end=db.prepare(`SELECT e.count,e.run_complete,e.status FROM jobs j JOIN runtime_store_ends e ON e.job_id=j.job_id
     WHERE j.round_id=? AND j.store_key=? AND j.status='complete' ORDER BY e.generation DESC LIMIT 1`).get(round.roundId,op.storeKey) as {count:number;run_complete:number;status:string}|undefined;
   if(end?.status!=='complete'||end.run_complete!==1||end.count!==op.count||end.count!==repos.runtime.observationCount(round.roundId,op.storeKey))continue;
   return save({...op,id,createdAt:at,state:'QUEUED',step:'scan',roundId:null,reason:null,count:null});
  }
 });
 const queue=(input:string,id:string=randomUUID())=>inTransaction(db,()=>{
  if(!/^[a-zA-Z0-9_-]{8,128}$/.test(id)||id.startsWith('daily-store-')||input.length>8192)throw new StoreLinkError('invalid-link');
  const old=get(id);if(old){if(old.input!==input.trim())throw new StoreLinkError('idempotency-conflict');return old;}
  const links=extractStoreLinks(input);if(links.length!==1)throw new StoreLinkError(links.length?'choose-one-link':'invalid-link');
  const duplicate=list().find(r=>r.input===input.trim()&&!['COMPLETE','FAILED','PARTIAL'].includes(r.state));if(duplicate)return duplicate;
  if(list().filter(r=>['QUEUED','RESOLVING','VERIFYING','SCANNING'].includes(r.state)).length>=100)throw new StoreLinkError('queue-limit');
  clearLastError();
  return save({id,input:input.trim(),state:'QUEUED',step:'resolve',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),storeKey:null,url:null,roundId:null,reason:null,existing:false,count:null});
 });
 const resume=(id:string)=>inTransaction(db,()=>{const op=get(id);if(!op)throw new StoreLinkError('not-found');if(!['PAUSED','FAILED','PARTIAL'].includes(op.state))return op;
  if(op.storeKey&&!repos.stores.isActive(op.storeKey))throw new StoreLinkError('store-archived');
  const pause=repos.settings.get(sessionKey),fence=repos.settings.get('runtime:scan-fence');
  if(pause?.value.reason&&pause.value.operationId!==id)throw new StoreLinkError('setup-required');
  if(fence?.value.reason){const round=op.roundId?repos.rounds.get(op.roundId):undefined;if(!round||(round.purpose!=='recovery'&&!repos.rounds.dailySupplementJobs(String(repos.settings.get('runtime:daily-supplement:'+round.roundId)?.value.anchorRoundId??'')).some(j=>j.roundId===round.roundId&&j.storeKey===op.storeKey))||!round.sessionEpoch||!round.accountRef||!round.profileRef||fence.value.roundId!==round.roundId)throw new StoreLinkError('setup-required');manualResume(db,repos,round.roundId,round.sessionEpoch,round.accountRef,round.profileRef);}
  if(pause?.value.reason)repos.settings.set({key:sessionKey,value:{reason:null,operationId:null}});
  return save({...op,state:'QUEUED',reason:null});});
 let active=false;
 const recoverInterrupted=()=>{for(const op of list())if(['RESOLVING','VERIFYING','SCANNING'].includes(op.state)){const fence=repos.settings.get('runtime:scan-fence')?.value,ownsFence=!!fence?.reason&&fence.roundId===op.roundId,complete=op.roundId&&repos.rounds.get(op.roundId)?.status==='complete'&&!ownsFence;save({...op,state:complete?'COMPLETE':'PAUSED',reason:complete?null:ownsFence?String(fence.reason):'interrupted',count:complete?repos.observations.listForRound(op.roundId!).length:op.count});}};
 const runNext=async(deps:OnboardingDependencies,signal:AbortSignal,scanEnabled=true)=>{
  if(active||sessionPause()||repos.settings.get('runtime:scan-fence')?.value.reason)return false;
  const operations=list(),day=bangkokDate(new Date().toISOString());
  for(const r of operations)if(r.state==='QUEUED'&&r.id.startsWith('daily-store-')&&bangkokDate(r.createdAt)!==day)save({...r,state:'FAILED',reason:'day-expired'});
  const op=operations.reverse().find(r=>r.state==='QUEUED'&&(!r.id.startsWith('daily-store-')||scanEnabled&&bangkokDate(r.createdAt)===day));if(!op)return false;active=true;
  let createdStoreKey:string|null=null,restoredStoreKey:string|null=null;
  try{
   if(signal.aborted)throw new StoreLinkError('interrupted');
   let store=op.storeKey?repos.stores.get(op.storeKey):undefined;
   if(store&&!repos.stores.isActive(store.key))throw new StoreLinkError('store-archived');
   if(!store){
    save({...op,state:'RESOLVING',step:'resolve'});const link=await (deps.resolve?deps.resolve(op.input,signal):resolveStoreLink(op.input,undefined,signal));
    Object.assign(op,{url:link.url,state:'VERIFYING',step:'verify'});save(op);const proof=await deps.verify(link,signal);
    if(signal.aborted)throw new StoreLinkError('interrupted');
    if(!/^[1-9]\d*$/.test(proof.shopId)||!proof.name.trim()||proof.name.length>200||link.shopId&&proof.shopId!==link.shopId)throw new StoreLinkError('identity-unverified');
    const verifiedUrl=storeUrl(proof.url);if(verifiedUrl!==link.url)throw new StoreLinkError('identity-conflict');
    store=inTransaction(db,()=>{
     let bound=repos.stores.list(true).find(s=>s.shopId===proof.shopId||s.url===proof.url);
     if(bound){if(bound.shopId!==proof.shopId)throw new StoreLinkError('identity-conflict');op.existing=repos.stores.isActive(bound.key);const row=db.prepare('SELECT updated_at AS at FROM stores WHERE store_key=?').get(bound.key) as {at:string};if(!op.existing&&row.at>op.createdAt)throw new StoreLinkError('store-archived');if(!op.existing){if(repos.stores.list().length>=100)throw new StoreLinkError('store-limit');repos.stores.restore(bound.key);restoredStoreKey=bound.key;}}
     else{if(repos.stores.list().length>=100)throw new StoreLinkError('store-limit');const key='shop-'+proof.shopId;
      if(repos.stores.get(key))throw new StoreLinkError('identity-conflict');const created={key,name:proof.name.trim(),url:proof.url,shopId:proof.shopId,limit:50,traits:[]};repos.stores.create(created);createdStoreKey=key;bound=repos.stores.get(key)!;}
     save({...op,storeKey:bound.key,url:bound.url,state:op.existing?'COMPLETE':'SCANNING',step:'save',reason:op.existing?'already-tracked':null});return bound;
    });Object.assign(op,{storeKey:store.key,url:store.url,state:'SCANNING',step:'save'});
    if(op.existing){save({...op,state:'COMPLETE',reason:'already-tracked'});return true;}
   }
   Object.assign(op,{state:'SCANNING',step:'scan'});save(op);const result=await deps.scan(store,op,signal);
   inTransaction(db,()=>{
    if(result.reason==='no-extra-comm'){
     const roundIds=new Set<string>();
     if(result.roundId)roundIds.add(result.roundId);
     if(op.roundId)roundIds.add(op.roundId);
     if(!op.existing&&!op.id.startsWith('daily-store-')){
      for(const r of db.prepare('SELECT DISTINCT round_id FROM jobs WHERE store_key=?').all(store!.key) as {round_id:string}[])roundIds.add(r.round_id);
     }
     for(const rid of roundIds){
      db.prepare('DELETE FROM runtime_scan_events WHERE round_id=?').run(rid);
      db.prepare('DELETE FROM runtime_observation_origin WHERE observation_id IN (SELECT observation_id FROM observations WHERE round_id=?)').run(rid);
      db.prepare('DELETE FROM observations WHERE round_id=?').run(rid);
      db.prepare('DELETE FROM runtime_store_ends WHERE job_id IN (SELECT job_id FROM jobs WHERE round_id=?)').run(rid);
      db.prepare('DELETE FROM runtime_ingest_receipts WHERE job_id IN (SELECT job_id FROM jobs WHERE round_id=?)').run(rid);
      db.prepare('DELETE FROM runtime_ingest_state WHERE job_id IN (SELECT job_id FROM jobs WHERE round_id=?)').run(rid);
      db.prepare('DELETE FROM attempts WHERE job_id IN (SELECT job_id FROM jobs WHERE round_id=?)').run(rid);
      for(const j of repos.jobs.listForRound(rid)){repos.settings.remove(`scan-ledger:${j.jobId}`);repos.settings.remove(`runtime-resume-attempt:${j.jobId}`);}
      db.prepare('DELETE FROM jobs WHERE round_id=?').run(rid);
      db.prepare('DELETE FROM rounds WHERE round_id=?').run(rid);
      repos.settings.remove(`runtime:round-config:${rid}`);
      repos.settings.remove(`runtime:daily-supplement:${rid}`);
     }
     if(createdStoreKey||(!op.existing&&!op.id.startsWith('daily-store-')&&!repos.stores.hasHistory(store!.key)))db.prepare('DELETE FROM stores WHERE store_key=?').run(store!.key);
     else if(restoredStoreKey)repos.stores.remove(restoredStoreKey);
     repos.settings.remove(prefix+op.id);
     repos.settings.set({key:lastErrorKey,value:{id:op.id,storeKey:store!.key,storeName:store!.name,url:store!.url,reason:'no-extra-comm',message:`เพิ่มร้านไม่สำเร็จ (${store!.name}): สแกนครบ 5 หน้าแรกแล้วไม่พบสินค้าที่มี ExtraComm ระบบได้ล้างรายการและข้อมูลชั่วคราวออกแล้ว`,at:new Date().toISOString()}});
     return;
    }
    if(result.reason&&sessionReasons.has(result.reason))repos.settings.set({key:sessionKey,value:{reason:result.reason,operationId:op.id}});
    save({...op,roundId:result.roundId,count:result.count,state:result.state==='complete'?'COMPLETE':result.state==='paused'?'PAUSED':result.state==='failed'?'FAILED':'PARTIAL',reason:result.reason});
   });
  }catch(error){const reason=error instanceof StoreLinkError?error.code:signal.aborted?'interrupted':'setup-required';inTransaction(db,()=>{if(sessionReasons.has(reason))repos.settings.set({key:sessionKey,value:{reason,operationId:op.id}});save({...op,...get(op.id),state:['interrupted','setup-required','login-required','captcha','captcha-required','access-denied','identity-unverified','store-archived'].includes(reason)?'PAUSED':'FAILED',reason});});}
  finally{active=false;}return true;
 };
 const setRound=(id:string,roundId:string)=>{const op=get(id);if(!op)throw new StoreLinkError('not-found');save({...op,roundId});};
 const removalPreview=(key:string)=>{const store=repos.stores.get(key);if(!store)throw new StoreLinkError('not-found');const active=repos.stores.isActive(key),counts={observations:(db.prepare('SELECT count(*) AS n FROM observations WHERE store_key=?').get(key) as {n:number}).n,scanJobs:(db.prepare('SELECT count(*) AS n FROM jobs WHERE store_key=?').get(key) as {n:number}).n};return {store,active,counts,token:hash({store,active})};};
 const archive=(key:string,token?:string)=>inTransaction(db,()=>{const preview=removalPreview(key);if(token!==undefined&&token!==preview.token)throw new StoreLinkError('preview-changed');repos.stores.remove(key);for(const op of list())if(op.storeKey===key&&op.state==='QUEUED')save({...op,state:'PAUSED',reason:'store-archived'});return {...preview,active:false};});
 return {get,list,queue,queueDailySupplement,resume,runNext,setRound,recoverInterrupted,sessionPause,lastError,clearLastError,removalPreview,archive,restore:(key:string)=>{const store=repos.stores.get(key);if(!store)throw new StoreLinkError('not-found');if(!repos.stores.isActive(key)&&repos.stores.list().length>=100)throw new StoreLinkError('store-limit');repos.stores.restore(key);return store;}};
}
