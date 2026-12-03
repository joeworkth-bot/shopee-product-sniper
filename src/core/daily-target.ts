import {createHash} from 'node:crypto';
import type {SqliteDatabase} from '../storage/database.js';
import type {Repositories} from '../storage/repositories.js';
import {createSelectionService} from './selection-service.js';
import {bangkokDate} from './use-events.js';
export interface TargetAdapter {currentCount?():number;protectedProducts(setId:string):string[];occupiedProducts?(setId?:string):string[];unstartedJobs(setId:string,products:string[]):number;apply(count:number,revision:number,held:string[],setId:string|null):void}
interface Journal {revision:number;count:number;held:string[];setId:string|null;state:'applying'|'applied';at:string}
export function createDailyTargetService(db:SqliteDatabase,repos:Repositories,adapter?:TargetAdapter){
 const selection=createSelectionService(db,repos,adapter?{lockedProducts:setId=>adapter.protectedProducts(setId),occupiedProducts:adapter.occupiedProducts?.bind(adapter)}:undefined),key='workspace:target';
 const read=()=>({count:Number(repos.settings.get('api:daily-target')?.value.count??20),revision:Number(repos.settings.get(key)?.value.revision??0),state:repos.settings.get(key)?.value.state??'applied'});
 if(adapter?.currentCount&&adapter.currentCount()!==read().count&&read().state!=='applying'){const old=repos.settings.get(key)?.value;repos.settings.set({key,value:{revision:read().revision+1,count:read().count,held:old?.held??[],setId:old?.setId??repos.dailySets.getByDate(bangkokDate(new Date().toISOString()))?.dailySetId??null,state:'applying',at:new Date().toISOString()}});}
 const validate=(n:number)=>{if(!Number.isInteger(n)||n<1||n>50)throw Error('เป้ารายวันต้องเป็นจำนวนเต็ม 1–50');};
 const plan=(count:number,at:string)=>{
  validate(count);const daily=selection.read(at),protectedKeys=new Set([...(daily.dailySetId?adapter?.protectedProducts(daily.dailySetId)??[]:[]),...daily.items.filter(i=>i.status==='used').map(i=>i.shopId+':'+i.itemId)]);
  const retained=daily.items.filter(i=>i.status!=='removed'&&protectedKeys.has(i.shopId+':'+i.itemId)),free=Math.max(0,count-retained.length);
  const optional=daily.items.filter(i=>i.status!=='removed'&&!protectedKeys.has(i.shopId+':'+i.itemId)).sort((a,b)=>a.rank-b.rank);
  const held=optional.slice(free).map(i=>i.shopId+':'+i.itemId);
  return {daily,retained,held};
 };
 const fingerprint=(at:string)=>createHash('sha256').update(JSON.stringify([read(),selection.read(at),selection.read(at).dailySetId?adapter?.protectedProducts(selection.read(at).dailySetId!):null])).digest('hex');
 const change=(count:number,at:string,held:string[])=>{
  repos.settings.set({key:'api:daily-target',value:{count}});const set=repos.dailySets.getByDate(bangkokDate(at));if(!set)return selection.refresh(at);
  db.prepare('UPDATE daily_sets SET target_count=?,status=CASE WHEN status=\'closed\' THEN status ELSE \'draft\' END WHERE daily_set_id=?').run(count,set.dailySetId);
  for(const identity of held){const [shop,item]=identity.split(':');db.prepare("UPDATE daily_items SET included=0 WHERE daily_set_id=? AND shop_id=? AND item_id=? AND status='selected'").run(set.dailySetId,shop,item);}
  const result=selection.refresh(at);repos.dailySets.recordRevision(set.dailySetId,'target-change',at);return result;
 };
 const preview=(count:number,at=new Date().toISOString())=>{
  const p=plan(count,at),stamp=fingerprint(at);let after:ReturnType<typeof selection.read>;
  db.exec('SAVEPOINT target_preview');try{after=change(count,at,p.held);}finally{db.exec('ROLLBACK TO target_preview');db.exec('RELEASE target_preview');}
  return {count,revision:read().revision,fingerprint:stamp,addProducts:Math.max(0,after!.selectedCount-(p.daily.selectedCount-p.held.length)),holdProducts:p.held.length,holdJobs:p.daily.dailySetId?adapter?.unstartedJobs(p.daily.dailySetId,p.held)??0:0,preserveProducts:p.retained.length,resultCount:after!.selectedCount};
 };
 const reconcile=()=>{const raw=repos.settings.get(key)?.value as unknown as Journal|undefined;if(!raw||raw.state==='applied')return read();if(!adapter)throw Error('กำลังปรับใช้เป้ารายวัน รอคลังคอนเทนต์พร้อม');adapter.apply(raw.count,raw.revision,raw.held,raw.setId);repos.settings.set({key,value:{...raw,state:'applied'}});return read();};
 return {read,preview,reconcile,apply:(count:number,expected:number,stamp:string,actionId:string,at=new Date().toISOString())=>{
  validate(count);if(!/^[A-Za-z0-9_-]{8,128}$/.test(actionId))throw Error('Invalid action id');
  if(repos.settings.get('workspace:controls')?.value.state==='applying')throw Error('กำลังปรับใช้ค่าควบคุม รอให้เสร็จก่อนปรับเป้ารายวัน');
  const cmd='target-command:'+actionId,hash=createHash('sha256').update(JSON.stringify([count,expected,stamp])).digest('hex'),prior=repos.settings.get(cmd)?.value;
  if(prior){if(prior.hash!==hash)throw Error('Target action conflict');reconcile();return {...read(),daily:selection.read(at)};}
  if(read().state==='applying')reconcile();if(read().revision!==expected||fingerprint(at)!==stamp)throw Error('Target preview conflict; ตรวจผลกระทบใหม่');
  const p=plan(count,at);db.transaction(()=>{const changed=change(count,at,p.held),setId=changed.dailySetId??null;const held=setId?(db.prepare("SELECT shop_id||':'||item_id AS identity FROM daily_items WHERE daily_set_id=? AND included=0 AND status='selected' ORDER BY rank").all(setId) as {identity:string}[]).map(r=>r.identity):[];repos.settings.set({key,value:{revision:expected+1,count,held,setId,state:adapter?'applying':'applied',at}});repos.settings.set({key:cmd,value:{hash,revision:expected+1}});})();
  reconcile();return {...read(),daily:selection.read(at)};
 }};
}
