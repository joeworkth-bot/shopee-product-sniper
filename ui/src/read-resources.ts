import {useCallback,useMemo,useRef,useSyncExternalStore} from 'react';
import type {LocalApi} from './api.js';

export interface ReadSnapshot<T> {data:T|null;error:string;loading:boolean;updatedAt:number|null;stale:boolean}
export interface ReadPolicy<T> {core?:boolean;active?:(data:T)=>boolean}
const DATA_LRU_LIMIT=40;
interface ApiScope {
 refs:Map<string,WeakRef<ReadResource<unknown>>>;
 lru:Map<ReadResource<unknown>,true>;
 sse?:{source:EventSource|null;closed:boolean;connecting:boolean;reconnectTimer:ReturnType<typeof setTimeout>|null;closeTimer:ReturnType<typeof setTimeout>|null;lastVersions:string|null;connected:boolean};
}
const scopes=new WeakMap<LocalApi,ApiScope>();
const refRegistry=typeof FinalizationRegistry!=='undefined'?new FinalizationRegistry<{refs:Map<string,WeakRef<ReadResource<unknown>>>;key:string;ref:WeakRef<ReadResource<unknown>>}>(({refs,key,ref})=>{if(refs.get(key)===ref)refs.delete(key);}):null;
function getScope(api:LocalApi){let scope=scopes.get(api);if(!scope){scope={refs:new Map(),lru:new Map()};scopes.set(api,scope);}return scope;}
function touchLru(scope:ApiScope,resource:ReadResource<unknown>){
 scope.lru.delete(resource);scope.lru.set(resource,true);
 if(scope.lru.size<=DATA_LRU_LIMIT)return;
 for(const candidate of scope.lru.keys()){
  if(scope.lru.size<=DATA_LRU_LIMIT)break;
  if(!candidate.subscribed){scope.lru.delete(candidate);candidate.evictData();}
 }
}
function hasSubscribers(scope:ApiScope){for(const ref of scope.refs.values()){if(ref.deref()?.subscribed)return true;}return false;}
function closeSse(scope:ApiScope){
 const s=scope.sse;if(!s)return;
 if(s.closeTimer!==null){clearTimeout(s.closeTimer);s.closeTimer=null;}
 if(s.reconnectTimer!==null){clearTimeout(s.reconnectTimer);s.reconnectTimer=null;}
 s.source?.close();s.source=null;s.connected=false;s.connecting=false;s.closed=true;s.lastVersions=null;
}
function syncSse(api:LocalApi,scope:ApiScope){
 if(typeof EventSource==='undefined'||typeof window==='undefined')return;
 const hidden=typeof document!=='undefined'&&document.hidden;
 if(hidden){closeSse(scope);return;}
 if(!hasSubscribers(scope)){
  const s=scope.sse;if(!s||s.closed||s.closeTimer!==null)return;
  s.closeTimer=setTimeout(()=>{s.closeTimer=null;if((typeof document!=='undefined'&&document.hidden)||!hasSubscribers(scope))closeSse(scope);},150);
  return;
 }
 if(!scope.sse)scope.sse={source:null,closed:false,connecting:false,reconnectTimer:null,closeTimer:null,lastVersions:null,connected:false};
 const s=scope.sse;s.closed=false;
 if(s.closeTimer!==null){clearTimeout(s.closeTimer);s.closeTimer=null;}
 if(s.source||s.connecting)return;
 s.connecting=true;
 void api.request<{token:string}>('/api/v1/events/token').then(({token})=>{
  s.connecting=false;
  if(s.closed||(typeof document!=='undefined'&&document.hidden)||!hasSubscribers(scope))return;
  const es=new EventSource(`${api.base}/api/v1/events/versions?et=${encodeURIComponent(token)}`);
  s.source=es;s.lastVersions=null;
  es.addEventListener('versions',event=>{
   const payload=(event as MessageEvent<string>).data;
   if(s.lastVersions===null){s.lastVersions=payload;s.connected=true;return;}
   if(payload===s.lastVersions)return;
   s.lastVersions=payload;s.connected=true;
   for(const ref of scope.refs.values()){const r=ref.deref();if(r?.subscribed)r.nudgeFromEvent();}
  });
  es.onopen=()=>{s.connected=true;};
  es.onerror=()=>{
   es.close();if(s.source===es)s.source=null;s.connected=false;
   if(!s.closed&&hasSubscribers(scope)&&!(typeof document!=='undefined'&&document.hidden)&&s.reconnectTimer===null){
    s.reconnectTimer=setTimeout(()=>{if(scope.sse)scope.sse.reconnectTimer=null;syncSse(api,scope);},5000);
   }
  };
 }).catch(()=>{
  s.connecting=false;
  if(!s.closed&&hasSubscribers(scope)&&!(typeof document!=='undefined'&&document.hidden)&&s.reconnectTimer===null){
   s.reconnectTimer=setTimeout(()=>{if(scope.sse)scope.sse.reconnectTimer=null;syncSse(api,scope);},10000);
  }
 });
}
export function normalizeReadPath(path:string){
 const url=new URL(path,'http://local.invalid'),pairs=Array.from(url.searchParams.entries()).sort(([a,av],[b,bv])=>a.localeCompare(b)||av.localeCompare(bv));
 const query=new URLSearchParams(pairs).toString();return url.pathname+(query?'?'+query:'');
}
export function readDelay(failures:number,core:boolean,active:boolean){return failures?Math.min(60000,15000*2**Math.min(2,failures-1)):core&&active?5000:15000;}
function readError(error:unknown){return error instanceof Error&&error.name==='TimeoutError'?'อ่านข้อมูลช้า · กำลังตรวจอีกครั้ง':error instanceof Error?error.message:'อ่านสถานะไม่สำเร็จ';}

/** One GET per API/auth scope and normalized resource, with independent subscriber leases. */
export class ReadResource<T> {
 private state:ReadSnapshot<T>={data:null,error:'',loading:false,updatedAt:null,stale:false};
 private leases=new Map<symbol,{listener:()=>void;policy:ReadPolicy<T>}>();
 private timer:ReturnType<typeof setTimeout>|null=null;
 private flight:{controller:AbortController;epoch:number;promise:Promise<T|null>}|null=null;
 private epoch=0;private failures=0;
 constructor(readonly api:LocalApi,readonly path:string,private readonly scope?:ApiScope){}
 snapshot=()=>this.state;
 get subscribed(){return this.leases.size>0;}
 evictData(){if(!this.leases.size&&this.state.data!==null)this.state={data:null,error:'',loading:false,updatedAt:null,stale:false};}
 private publish(next:Partial<ReadSnapshot<T>>){this.state={...this.state,...next};if(this.state.data!==null&&this.scope)touchLru(this.scope,this as ReadResource<unknown>);for(const lease of this.leases.values())lease.listener();}
 private visible=()=>typeof document==='undefined'||!document.hidden;
 private clearTimer(){if(this.timer!==null)clearTimeout(this.timer);this.timer=null;}
 private cancel(){this.epoch++;this.flight?.controller.abort();this.flight=null;this.clearTimer();if(this.state.loading)this.publish({loading:false});}
 private wake=()=>{if(!this.visible()){this.cancel();if(this.scope)syncSse(this.api,this.scope);return;}if(this.scope)syncSse(this.api,this.scope);void this.refresh();};
 private older(data:T){const revision=(value:unknown)=>value&&typeof value==='object'&&'revision' in value&&typeof value.revision==='number'?value.revision:null;const before=revision(this.state.data),after=revision(data);return before!==null&&after!==null&&after<before;}
 subscribe=(listener:()=>void,policy:ReadPolicy<T>={}):(()=>void)=>{
  const token=Symbol();this.leases.set(token,{listener,policy});
  if(this.state.data!==null&&this.scope)touchLru(this.scope,this as ReadResource<unknown>);
  if(this.leases.size===1){if(typeof document!=='undefined')document.addEventListener('visibilitychange',this.wake);if(typeof window!=='undefined')window.addEventListener('online',this.wake);if(this.scope)syncSse(this.api,this.scope);if(this.state.data!==null&&!this.state.stale&&this.state.updatedAt!==null&&Date.now()-this.state.updatedAt<1000)this.schedule();else void this.refresh();}
  return()=>{this.leases.delete(token);if(!this.leases.size){this.cancel();if(typeof document!=='undefined')document.removeEventListener('visibilitychange',this.wake);if(typeof window!=='undefined')window.removeEventListener('online',this.wake);if(this.scope)syncSse(this.api,this.scope);}};
 };
 private schedule(){
  this.clearTimer();if(!this.leases.size||!this.visible())return;
  let core=false,active=false;for(const {policy} of this.leases.values()){core||=policy.core===true;if(policy.core&&this.state.data!==null&&policy.active?.(this.state.data))active=true;}
  const delay=readDelay(this.failures,core,active);
  this.timer=setTimeout(()=>void this.refresh(),delay);
 }
 nudgeFromEvent=()=>{
  if(!this.leases.size||!this.visible()||this.flight)return;
  if(this.state.updatedAt!==null&&Date.now()-this.state.updatedAt<350)return;
  void this.refresh();
 };
 refresh=():Promise<T|null>=>{
  this.clearTimer();if(!this.leases.size||!this.visible())return Promise.resolve(this.state.data);if(this.flight)return this.flight.promise;
  const controller=new AbortController(),epoch=this.epoch;this.publish({loading:true});
  const promise=(async()=>{
   try{
    const data=await this.api.request<T>(this.path,{signal:controller.signal});
    if(epoch!==this.epoch||controller.signal.aborted||!this.leases.size)return this.state.data;
    if(this.older(data)){this.failures++;this.publish({error:'อ่านสถานะรุ่นเก่ากว่าข้อมูลที่ยืนยันแล้ว',stale:true,loading:false});return this.state.data;}
    this.failures=0;this.publish({data,error:'',loading:false,updatedAt:Date.now(),stale:false});return data;
   }catch(error){
    if(epoch===this.epoch&&!controller.signal.aborted&&this.leases.size){this.failures++;this.publish({error:readError(error),stale:true,loading:false});}
    return this.state.data;
   }finally{if(this.flight?.controller===controller){this.flight=null;this.schedule();}}
  })();this.flight={controller,epoch,promise};return promise;
 };
 invalidate=(refresh=true)=>{this.cancel();this.publish({stale:this.state.data!==null});if(refresh)void this.refresh();else this.schedule();};
 accept=(data:T)=>{if(this.older(data))return;this.cancel();this.failures=0;this.publish({data,error:'',loading:false,updatedAt:Date.now(),stale:false});this.schedule();};
}
export function readResource<T>(api:LocalApi,path:string):ReadResource<T>{
 const scope=getScope(api),normalized=normalizeReadPath(path),key=api.readGeneration+':'+normalized;
 // Retained hooks/controllers keep exact identity while WeakRef+LRU bound inactive memory.
 let resource=scope.refs.get(key)?.deref();
 if(!resource){
  resource=new ReadResource<unknown>(api,normalized,scope);
  const ref=new WeakRef(resource);
  scope.refs.set(key,ref);
  refRegistry?.register(resource,{refs:scope.refs,key,ref});
 }
 return resource as ReadResource<T>;
}
export function invalidateApiReads(api:LocalApi,refresh=true){
 const scope=scopes.get(api);if(!scope)return;
 for(const ref of scope.refs.values())ref.deref()?.invalidate(refresh);
}

const empty:ReadSnapshot<never>={data:null,error:'',loading:false,updatedAt:null,stale:false},emptySnapshot=()=>empty,noSubscribe=()=>()=>{};
export function useReadResource<T>(api:LocalApi|null,path:string,policy:ReadPolicy<T>&{enabled?:boolean;keepPrevious?:boolean}={}){
 const resource=useMemo(()=>api?readResource<T>(api,path):null,[api,path]),latestPolicy=useRef(policy);latestPolicy.current=policy;
 const enabled=policy.enabled!==false;
 const subscribe=useCallback((listener:()=>void)=>resource&&enabled?resource.subscribe(listener,{core:latestPolicy.current.core===true,active:data=>latestPolicy.current.active?.(data)??false}):noSubscribe(),[resource,enabled]);
 const state=useSyncExternalStore(subscribe,resource?.snapshot??emptySnapshot,resource?.snapshot??emptySnapshot) as ReadSnapshot<T>;
 const previous=useRef<{api:LocalApi;path:string;data:T}|null>(null);if(api&&state.data!==null)previous.current={api,path:resource!.path,data:state.data};if(previous.current?.api!==api)previous.current=null;
 const queryChanged=state.data===null&&!!previous.current&&previous.current.path!==resource?.path;
 const data=state.data??(policy.keepPrevious?previous.current?.data??null:null);
 // LocalApi mutations already fence previous generations. Multiple consumers
 // refreshing after the same acknowledgment join that generation's GET.
 const refresh=useCallback(async()=>resource?.refresh()??null,[resource]);
 return {...state,data,queryChanged,hasCurrent:state.data!==null,ready:state.data!==null&&!state.error&&!state.stale&&!!state.updatedAt&&Date.now()-state.updatedAt<=45000,refresh,getSnapshot:resource?.snapshot??emptySnapshot,setData:resource?.accept??((_data:T)=>{})};
}
