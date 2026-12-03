import {useEffect,useRef,useState,type ButtonHTMLAttributes} from 'react';
import type {LocalApi} from '../api';
import {ApiError} from '../api';
import {presentError} from '../error-presentation';
import type {ContentJob} from './api';
export const errorText=(error:unknown)=>error instanceof ApiError?error.code:error instanceof Error?error.message:'ดำเนินการไม่สำเร็จ';
export function StudioButton({primary=false,className='',...props}:ButtonHTMLAttributes<HTMLButtonElement>&{primary?:boolean}){return <button type="button" className={'cs-button '+(primary?'cs-button-primary ':'')+className} {...props}/>;}
export function StudioError({message}:{message:string}){if(!message)return null;const value=presentError(message);return <div className="cs-error" role="alert"><p>{value.message}</p>{value.next&&<p>{value.next}</p>}{value.detail&&<details><summary>รายละเอียดทางเทคนิค</summary><pre>{value.detail}</pre></details>}</div>;}
export function jobLabel(job:ContentJob):string{if(job.studio){if(['QUEUED','PREPARING','SUBMITTING','SUBMITTED'].includes(job.state))return job.stage==='caption'?'กำลังแก้แคปชั่น':job.state==='PREPARING'?'เตรียมภาพอ้างอิง':job.state==='QUEUED'?'รอเริ่มผลิต':job.state==='SUBMITTED'?'รอผล Meta':'กำลังส่งคำขอผลิต';if(job.state==='APPROVED')return 'ผลิตผ่านเข้าคลังแล้ว';}if(job.state==='DRAFT')return job.creativeDraft?'ร่างต้องแก้':job.plan.grounding?'รอตรวจบท':'ร่าง';return ({PREPARING:'กำลังเตรียมบท',READY:'พร้อมผลิต',QUEUED:'อยู่ในคิว',SUBMITTING:'กำลังส่ง',SUBMITTED:'กำลังรอ Meta',WAITING:'รอรับผลต่อ',DEFERRED:'รอตรวจผลคำขอเดิม',DOWNLOADED:'รับไฟล์แล้ว',NEEDS_REVIEW:'กำลังเตรียมชุดคลิป',NEEDS_FIX:'ต้องแก้ไข',APPROVED:'พร้อมส่งต่อ',BLOCKED:'ต้องจัดการ',CANCELLED:'ยกเลิก'} as Record<string,string>)[job.state]??job.state;}
export const stageLabels={analysis:'วิเคราะห์ภาพ',copy:'เขียนบท',image:'สร้างภาพ',cover:'สร้างภาพหน้าปก',video:'สร้างวิดีโอ',ugc:'สร้างคลิปพร้อมแคปชั่น',caption:'แก้เฉพาะแคปชั่น'};
export function StudioStatus({job}:{job:ContentJob}){return <span className={'cs-job-status cs-status-'+job.state.toLowerCase()}>{jobLabel(job)}</span>;}
interface ImageEntry {id:string;promise:Promise<string>;resolve:(url:string)=>void;reject:(error:unknown)=>void;refs:number;url:string;controller:AbortController;state:'queued'|'active'|'ready'|'failed'}
interface MediaPool {entries:Map<string,ImageEntry>;lru:Map<string,ImageEntry>;queue:ImageEntry[];active:number;concurrency:number;timeoutMs:number;maxReady:number}
const imagePools=new WeakMap<LocalApi,MediaPool>(),videoPools=new WeakMap<LocalApi,MediaPool>();
const poolMapFor=(video:boolean)=>video?videoPools:imagePools;
function evictReadyLru(pool:MediaPool){
 if(!pool.maxReady||pool.lru.size<=pool.maxReady)return;
 for(const [key,candidate] of pool.lru){
  if(pool.lru.size<=pool.maxReady)break;
  if(candidate.refs>0)continue;
  pool.lru.delete(key);
  if(pool.entries.get(key)===candidate)pool.entries.delete(key);
  if(candidate.url){URL.revokeObjectURL(candidate.url);candidate.url='';}
 }
}
function pump(api:LocalApi,pool:MediaPool){
 while(pool.active<pool.concurrency&&pool.queue.length){const entry=pool.queue.shift()!;if(!entry.refs||entry.controller.signal.aborted)continue;entry.state='active';pool.active++;
  void api.blob('/api/v1/content/assets/'+encodeURIComponent(entry.id)+'/media',{signal:entry.controller.signal},pool.timeoutMs).then(blob=>{
   if(!entry.refs||entry.controller.signal.aborted)throw new DOMException('Media subscriber released','AbortError');entry.url=URL.createObjectURL(blob);entry.state='ready';if(pool.maxReady>0){pool.lru.delete(entry.id);pool.lru.set(entry.id,entry);evictReadyLru(pool);}entry.resolve(entry.url);
  }).catch(error=>{entry.state='failed';pool.lru.delete(entry.id);if(pool.entries.get(entry.id)===entry)pool.entries.delete(entry.id);entry.reject(error);}).finally(()=>{pool.active--;pump(api,pool);});
 }
}
function acquireMedia(api:LocalApi,id:string,video=false){
 const pools=poolMapFor(video);
 let pool=pools.get(api);if(!pool){pool={entries:new Map(),lru:new Map(),queue:[],active:0,concurrency:video?2:3,timeoutMs:video?30000:20000,maxReady:video?0:30};pools.set(api,pool);}let entry=pool.entries.get(id);
 if(!entry){let resolve:(value:string)=>void=()=>{},reject:(error:unknown)=>void=()=>{};const promise=new Promise<string>((yes,no)=>{resolve=yes;reject=no;});entry={id,promise,resolve,reject,refs:0,url:'',controller:new AbortController(),state:'queued'};pool.entries.set(id,entry);pool.queue.push(entry);}
 else if(entry.state==='ready'&&pool.maxReady>0){pool.lru.delete(id);pool.lru.set(id,entry);}
 entry.refs++;pump(api,pool);const current=entry,currentPool=pool;
 return {entry:current,release:()=>{current.refs--;queueMicrotask(()=>{if(current.refs)return;if(current.state==='ready'&&currentPool.maxReady>0){currentPool.lru.delete(id);currentPool.lru.set(id,current);evictReadyLru(currentPool);return;}currentPool.lru.delete(id);if(currentPool.entries.get(id)===current)currentPool.entries.delete(id);current.controller.abort();if(current.state==='queued'){currentPool.queue=currentPool.queue.filter(value=>value!==current);current.reject(new DOMException('Media subscriber released','AbortError'));}if(current.url){URL.revokeObjectURL(current.url);current.url='';}pump(api,currentPool);});}};
}
export function StudioMedia({api,id,video=false,thumbnail=false,lazy=false,autoPlay=false,fallback=null,label='ภาพอ้างอิง'}:{api:LocalApi;id:string|null;video?:boolean;thumbnail?:boolean;lazy?:boolean;autoPlay?:boolean;fallback?:string|null;label?:string}){
 const [primaryBroken,setPrimaryBroken]=useState(false),[fallbackBroken,setFallbackBroken]=useState(false);
 const [url,setUrl]=useState(''),[streamUrl,setStreamUrl]=useState(''),[blobFallback,setBlobFallback]=useState(false),[visible,setVisible]=useState(!lazy),[failed,setFailed]=useState(false),[retry,setRetry]=useState(0),frame=useRef<HTMLDivElement>(null);
 useEffect(()=>{if(!lazy||typeof IntersectionObserver==='undefined'){setVisible(true);return;}const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)){setVisible(true);observer.disconnect();}},{rootMargin:'100px'});if(frame.current)observer.observe(frame.current);return()=>observer.disconnect();},[lazy]);
 useEffect(()=>{setBlobFallback(false);},[api,id,video,retry]);
 useEffect(()=>{
  if(!video||blobFallback){setStreamUrl('');return;}
  let alive=true;setStreamUrl('');setUrl('');setFailed(false);setPrimaryBroken(false);setFallbackBroken(false);
  if(!id||!visible)return;
  const controller=new AbortController();
  void api.request<{token:string}>('/api/v1/content/assets/'+encodeURIComponent(id)+'/media-token',{signal:controller.signal}).then(({token})=>{
   if(alive)setStreamUrl(`${api.base}/api/v1/content/assets/${encodeURIComponent(id)}/media?mt=${encodeURIComponent(token)}`);
  }).catch(error=>{
   if(!alive||controller.signal.aborted)return;
   if(error instanceof ApiError&&error.status===404){setFailed(true);return;}
   setBlobFallback(true);
  });
  return()=>{alive=false;controller.abort();};
 },[api,id,video,visible,retry,blobFallback]);
 useEffect(()=>{
  if(video&&!blobFallback)return;
  let alive=true;setUrl('');setFailed(false);setPrimaryBroken(false);setFallbackBroken(false);if(!id||!visible)return;const lease=acquireMedia(api,id,video);void lease.entry.promise.then(value=>{if(alive)setUrl(value);}).catch(()=>{if(alive)setFailed(true);});return()=>{alive=false;lease.release();};
 },[api,id,video,visible,retry,blobFallback]);
 const safeFallback=(()=>{if(!fallback||video)return '';try{const u=new URL(fallback);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&/(^|\.)(shopee\.(co\.th|com|sg)|susercontent\.com|shopeemobile\.com)$/.test(u.hostname)?u.href:'';}catch{return '';}})();
 const activeMedia=!primaryBroken?(video&&!blobFallback?streamUrl:url):'';
 const source=activeMedia||(!video&&(!id||failed||primaryBroken)&&!fallbackBroken?safeFallback:'');return <div ref={frame} className={'cs-media-frame '+(thumbnail?'cs-thumbnail':video?'cs-video-frame':'')}>{source?video?<video src={source} controls playsInline preload="metadata" autoPlay={autoPlay} aria-label={label} onError={()=>{if(streamUrl&&!blobFallback){setStreamUrl('');setBlobFallback(true);}else setPrimaryBroken(true);}}/>:<img src={source} alt={label} referrerPolicy="no-referrer" onError={()=>{if(source===safeFallback)setFallbackBroken(true);else setPrimaryBroken(true);}} loading={thumbnail?'lazy':'eager'}/>:failed||primaryBroken||fallbackBroken?<button type="button" className="cs-media-retry" onClick={()=>{if(id)poolMapFor(video).get(api)?.entries.delete(id);setBlobFallback(false);setRetry(n=>n+1);}}>โหลดไฟล์ไม่สำเร็จ · ลองอีกครั้ง</button>:<span className="cs-media-empty">{id&&video?'กำลังโหลดวิดีโอ…':thumbnail?'—':video?'ยังไม่มีวิดีโอ':'ยังไม่มีรูป'}</span>}</div>;
}
