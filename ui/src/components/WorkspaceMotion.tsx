import {createContext,useContext,useEffect,useMemo,useRef,useState,type Dispatch,type SetStateAction,type ReactNode,type ComponentPropsWithoutRef} from 'react';
import {useAnimate} from 'motion/react-mini';

const MotionPreference=createContext({reduced:true,visible:true});
export function useWorkspaceMotion(){return useContext(MotionPreference);}

export function WorkspaceMotion({reduced,children}:{reduced:boolean;children:ReactNode}){
 const [osReduced,setOsReduced]=useState(()=>window.matchMedia('(prefers-reduced-motion: reduce)').matches);
 const [visible,setVisible]=useState(()=>!document.hidden);
 useEffect(()=>{
  const media=window.matchMedia('(prefers-reduced-motion: reduce)');
  const sync=()=>setOsReduced(media.matches),visibility=()=>setVisible(!document.hidden);
  media.addEventListener('change',sync);document.addEventListener('visibilitychange',visibility);sync();visibility();
  return()=>{media.removeEventListener('change',sync);document.removeEventListener('visibilitychange',visibility);};
 },[]);
 const motionValue=useMemo(()=>({reduced:reduced||osReduced,visible}),[reduced,osReduced,visible]);
 return <MotionPreference.Provider value={motionValue}>{children}</MotionPreference.Provider>;
}

/** Animate the existing node, never re-key or duplicate its business subtree. */
export function MotionSurface({trigger='',active=true,direction='vertical',children,...props}:ComponentPropsWithoutRef<'div'>&{trigger?:string;active?:boolean;direction?:'vertical'|'horizontal'}){
 const {reduced,visible}=useContext(MotionPreference),[scope,animate]=useAnimate<HTMLDivElement>();
 useEffect(()=>{
  const node=scope.current;if(!node)return;
  if(!active||reduced||!visible){node.style.removeProperty('opacity');node.style.removeProperty('transform');return;}
  const playback=animate(node,{opacity:[0.65,1],transform:direction==='horizontal'?['translateX(12px)','translateX(0px)']:['translateY(5px)','translateY(0px)']},{duration:0.18,ease:[0.2,0,0,1]});
  return()=>{playback.cancel();const index=scope.animations.indexOf(playback);if(index>=0)scope.animations.splice(index,1);node.style.removeProperty('opacity');node.style.removeProperty('transform');};
 },[active,reduced,visible,trigger,direction,animate,scope]);
 return <div {...props} ref={scope}>{children}</div>;
}

/** Non-sensitive view context only. Never persist form drafts or credentials here. */
const viewDocumentId=crypto.randomUUID();
export function useViewState<T>(key:string,initial:T,resetOnReload:Array<keyof T>=[]):[T,Dispatch<SetStateAction<T>>]{
 const defaults=useRef(initial);
 const read=()=>{try{const saved=JSON.parse(sessionStorage.getItem('sniper-view:'+key)??'null');
  if(saved!==null&&typeof saved===typeof defaults.current){
   if(typeof saved==='object'&&!Array.isArray(saved)){
    const merged={...defaults.current,...Object.fromEntries(Object.entries(saved).filter(([k,v])=>k in (defaults.current as object)&&typeof v===typeof (defaults.current as Record<string,unknown>)[k]))} as T;
    if(saved.__viewDocument!==viewDocumentId)for(const field of resetOnReload)merged[field]=defaults.current[field];
    return merged;
   }
   if(typeof saved==='string'||typeof saved==='number'||Array.isArray(saved)&&Array.isArray(defaults.current)&&saved.every(x=>typeof x==='string'))return saved as T;
  }
 }catch{}return defaults.current;};
 const [value,setValue]=useState<T>(read);
 useEffect(()=>{try{sessionStorage.setItem('sniper-view:'+key,JSON.stringify(resetOnReload.length&&value&&typeof value==='object'?{...value,__viewDocument:viewDocumentId}:value));}catch{}},[key,value]);
 return [value,setValue];
}

export function confirmWorkspaceNavigation(preserveDrafts=false):boolean{
 return window.dispatchEvent(new CustomEvent('sniper-before-navigation',{cancelable:true,detail:{approved:null,preserveDrafts}}));
}

/** Drafts stay in memory; prompts only when a transition would discard one. */
export function useDraftGuard(dirty:boolean){
 useEffect(()=>{
  if(!dirty)return;
  const navigation=(event:Event)=>{
   if(event.defaultPrevented)return;
   const detail=(event as CustomEvent<{approved:boolean|null;preserveDrafts?:boolean}>).detail;
   if(detail.preserveDrafts)return;
   if(detail.approved===null)detail.approved=window.confirm('มีการแก้ไขที่ยังไม่บันทึก ต้องการทิ้งการแก้ไขและออกจากหน้านี้หรือไม่?');
   if(!detail.approved)event.preventDefault();
  };
  const unload=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue='';};
  window.addEventListener('sniper-before-navigation',navigation);window.addEventListener('beforeunload',unload);
  return()=>{window.removeEventListener('sniper-before-navigation',navigation);window.removeEventListener('beforeunload',unload);};
 },[dirty]);
}
