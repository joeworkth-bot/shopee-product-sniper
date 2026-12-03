import {ErrorNotice} from './ErrorNotice';
import {displayDateTime} from './display-time.js';
import {RetiredProducts} from './components/RetiredProducts';
import {useReadResource} from './read-resources';
import {useViewState} from './components/WorkspaceMotion';
import {useCallback,useEffect,useRef,useState} from 'react';
import {
  LocalApi,
  type Daily,
  type Round,
  type Job,
  type ScanRecoveryState,
  type ProductReadPage,
  type ShortlistItem,
  type StoreWorkspace,
  type ActiveScanCooldown,
  type ScoutPoolSummary,
  type NewTodaySummary,
  type PromptCategory,
  type PromptCategoryMeta,
} from './api';
import {DiscoveryProductList} from './components/ProductList';
import {ScanProgress,useCooldownSeconds} from './components/ScanProgress';
import {ScanRecovery} from './components/ScanRecovery';
import {StoreSettings} from './components/StoreSettings';
import {ProductInsight,InsightDialog} from './components/ProductInsight';
import {ScorePolicyEditor,DailyTargetEditor} from './components/ScorePolicyEditor';
import {AutomationControls} from './components/AutomationControls';
import {PageHeading,PageSummary,PageSettingsStrip} from './components/WorkspaceChrome';
import {MarketplaceRadar} from './components/MarketplaceRadar';
import {ScoutPoolManager} from './components/ScoutPoolManager';
import {ThemeSwitch} from './components/ThemeSwitch';
import './components/scan-workspace.css';

type ScanSection='products'|'marketplace'|'stores'|'scouts'|'retired';

const stateNames:Record<string,string>={queued:'รอคิว',running:'กำลังสแกน',complete:'สแกนครบทุกร้านในชุดนี้',partial:'สแกนได้บางส่วน',paused:'รอให้คุณจัดการ',failed:'สแกนไม่สำเร็จ'};
const scanReason=(reason:string|null)=>reason?({'no-extra-comm':'ข้ามร้านอัตโนมัติ (ไม่พบ ExtraComm ใน 5 หน้าแรก)','dom-changed':'หน้าร้านเปลี่ยนรูปแบบ','captcha-required':'รอยืนยัน CAPTCHA ด้วยตนเอง','login-required':'รอเข้าสู่ระบบ Shopee','access-denied':'Shopee ปฏิเสธการเข้าถึง','setup-required':'ตรวจตัวสแกนและเซสชัน','time-budget':'หมดเวลาสแกนร้าน','operator-pause':'พักตามคำสั่งผู้ใช้','all-scouts-exhausted':'บัญชีสแกนทั้งหมดติด CAPTCHA หรือหมดโควต้า'}[reason]??'เปิดรายละเอียดเพื่อดูสาเหตุ'):null;
const cooldownLabels:Record<string,string>={'off':'ปิดเวลาพัก','30-60':'พัก 30–60 วินาที','60-120':'พัก 1–2 นาที','120-300':'พัก 2–5 นาที'};
const when=(at:string|null)=>at?displayDateTime(at):'ยังไม่มีข้อมูล';

const FALLBACK_CATEGORIES:PromptCategoryMeta[]=[
  {id:'FASHION_FOOTWEAR',label:'รองเท้า',shortLabel:'รองเท้า',icon:'footwear'},
  {id:'FASHION_APPAREL_BAGS',label:'เสื้อผ้า / กระเป๋า / แฟชั่น',shortLabel:'เสื้อผ้า/กระเป๋า',icon:'apparel'},
  {id:'BEAUTY_CARE',label:'บิวตี้ / สกินแคร์',shortLabel:'บิวตี้',icon:'beauty'},
  {id:'GADGET_TECH',label:'แกดเจ็ต / ไอที',shortLabel:'แกดเจ็ต',icon:'gadget'},
  {id:'HOME_LIVING',label:'ของใช้ / แต่งบ้าน',shortLabel:'ของใช้บ้าน',icon:'home'},
  {id:'FOOD_CONSUMABLE',label:'อาหาร / เครื่องดื่ม',shortLabel:'อาหาร',icon:'food'},
  {id:'GENERAL',label:'ทั่วไป',shortLabel:'ทั่วไป',icon:'general'},
];

const ALL_FILTER_KEYS=['search','store','status','group','quality','from','to','category','source','newness','minCommPct','minEstCommThb','minPrice','maxPrice','shopType','inStockOnly','hasAffiliateSales'] as const;
const ADVANCED_FILTER_KEYS=['source','newness','minCommPct','minEstCommThb','minPrice','maxPrice','shopType','inStockOnly','hasAffiliateSales'] as const;

function scoutTone(status:string){
  if(status==='READY')return 'ready';
  if(status==='ACTIVE')return 'active';
  if(status==='COOLDOWN')return 'cooldown';
  if(status==='CAPTCHA_REQUIRED'||status==='EXPIRED')return 'danger';
  return 'muted';
}

export function ScanPage({api}:{api:LocalApi}){
 const storeResource=useReadResource<StoreWorkspace>(api,'/api/v1/discovery/stores');
 const progressResource=useReadResource<{round:Round|null;stores:Job[];recovery?:ScanRecoveryState|null;cooldown?:ActiveScanCooldown|null}>(api,'/api/v1/progress',{core:true,active:value=>!!value.round&&['running','scanning','collecting'].includes(value.round.status.toLowerCase())||!!value.cooldown});
 const dailyResource=useReadResource<Daily>(api,'/api/v1/daily');
 const scoutsResource=useReadResource<ScoutPoolSummary>(api,'/api/v1/scouts');
 const newTodayResource=useReadResource<NewTodaySummary>(api,'/api/v1/discovery/new-today');
 const categoriesResource=useReadResource<{categories:PromptCategoryMeta[]}>(api,'/api/v1/categories');

 const storeData=storeResource.data,stores=storeData?.stores.filter(store=>store.active)??[],round=progressResource.data?.round??null,jobs=progressResource.data?.stores??[],recovery=progressResource.data?.recovery??null,cooldown=progressResource.data?.cooldown??null,daily=dailyResource.data;
 const scoutPool=scoutsResource.data,newToday=newTodayResource.data,categories=categoriesResource.data?.categories?.length?categoriesResource.data.categories:FALLBACK_CATEGORIES;
 const cooldownRemaining=useCooldownSeconds(cooldown);

 const [section,setSection]=useViewState<ScanSection>('scan:'+api.base+':section','products');
 const [rawQuery,setQuery]=useViewState<Record<string,string>>('scan:'+api.base+':query',{view:'today',sort:'priority',limit:'25',search:'',store:'',status:'',group:'',quality:'',from:'',to:''});
 const [search,setSearch]=useViewState('scan:'+api.base+':search','');
 const [cursors,setCursors]=useViewState<string[]>('scan:'+api.base+':cursors',['']);
 const [page,setPage]=useViewState('scan:'+api.base+':page',0);
 const [actionErrors,setErrors]=useState<Record<string,string>>({});
 const [manualBusy,setManualBusy]=useState(false);
 const [storeBusyKey,setStoreBusyKey]=useState<string|null>(null);
 const [ackBusyId,setAckBusyId]=useState<string|null>(null);
 const [reload,setReload]=useState(0);
 const [panel,setPanel]=useState<string|null>(null);
 const [product,setProduct]=useState<{shopId:string;itemId:string}|null>(null);
 const query:Record<string,string>=rawQuery.view==='reserve'||rawQuery.status==='reserve'?{...rawQuery,...(rawQuery.view==='reserve'?{view:'today'}:{}),...(rawQuery.status==='reserve'?{status:''}:{})}:rawQuery;
 useEffect(()=>{if(rawQuery.view==='reserve'||rawQuery.status==='reserve'){setQuery(query);setPage(0);setCursors(['']);}},[rawQuery.view,rawQuery.status]);
 const manualBusyRef=useRef(false);
 const [storeSearch,setStoreSearch]=useViewState('scan:'+api.base+':store-search',''),[storeFilter,setStoreFilter]=useViewState('scan:'+api.base+':store-filter','active');
 const [shortlistOpen,setShortlistOpen]=useState(false);

 const products=useReadResource<ProductReadPage>(api,'/api/v1/discovery/products?'+new URLSearchParams({...Object.fromEntries(Object.entries(query).filter(([,value])=>value)),compact:'1',...(cursors[page]?{cursor:cursors[page]!}:{})}),{core:true,keepPrevious:true,enabled:section==='products'&&!shortlistOpen,active:()=>!!round&&['running','scanning','collecting'].includes(round.status.toLowerCase())});
 const data=products.data,loading=products.loading||!products.hasCurrent&&!products.error;
 const saved=useReadResource<{items:ShortlistItem[]}>(api,'/api/v1/shortlist?limit=50',{enabled:shortlistOpen&&section==='products'}),shortlist=saved.data?.items??null,shortlistError=saved.error;

 // Deliberately exclude optional scouts/new-today/categories reads from top error banner so fixtures without contentRoot stay clean.
 const errors:Record<string,string>={...actionErrors,...Object.fromEntries([['ร้าน',storeResource.error],['สแกน',progressResource.error],['ชุดวันนี้',dailyResource.error],['สินค้า',section==='products'&&!shortlistOpen?products.error:'']].filter(([,error])=>!!error))};

 const refresh=useCallback(async()=>{await Promise.allSettled([storeResource.refresh(),progressResource.refresh(),dailyResource.refresh(),scoutsResource.refresh(),newTodayResource.refresh()]);},[storeResource.refresh,progressResource.refresh,dailyResource.refresh,scoutsResource.refresh,newTodayResource.refresh]);
 useEffect(()=>{if(reload)void (shortlistOpen?saved.refresh():products.refresh());},[reload]);
 useEffect(()=>{
  const sync=()=>{
   if(location.hash==='#scan/retired')setSection('retired');
   else if(location.hash==='#scan/scouts')setSection('scouts');
   else if(location.hash==='#scan/marketplace')setSection('marketplace');
   const match=location.hash.match(/^#scan\/product\/(\d+)\/(\d+)/);
   setProduct(match?{shopId:match[1]!,itemId:match[2]!}:null);
   const setting=location.hash.match(/^#scan\/settings\/(selection|rules|stores|status)$/);
   if(setting)setPanel(({selection:'target',rules:'score',stores:'stores',status:'status'} as Record<string,string>)[setting[1]!]!);
   else if(!location.hash.startsWith('#scan/store/'))setPanel(null);
  };
  sync();
  window.addEventListener('hashchange',sync);
  return()=>window.removeEventListener('hashchange',sync);
 },[]);
 useEffect(()=>{const timer=setTimeout(()=>{if((query.search??'')!==search.trim()){setQuery(previous=>({...previous,search:search.trim()}));setPage(0);setCursors(['']);}},250);return()=>clearTimeout(timer);},[search]);

 const hasFilters=ALL_FILTER_KEYS.some(key=>Boolean(query[key]));
 const advancedActiveCount=ADVANCED_FILTER_KEYS.filter(key=>Boolean(query[key])).length;

 function clearFilters(){
  setSearch('');
  setQuery(previous=>({view:previous.view&&previous.view!=='reserve'?previous.view:'today',sort:previous.sort??'priority',limit:previous.limit??'25'}));
  setPage(0);
  setCursors(['']);
 }

 const emptyReason=products.error?'ยังอ่านรายการสินค้าไม่ได้':loading?'กำลังอ่านสินค้า…':data?.summary.scanned===0&&query.view==='today'?(progressResource.error||!progressResource.hasCurrent?'ยังยืนยันข้อมูลรอบสแกนไม่ได้':!round?'ยังไม่มีรอบสแกนปกติ':'ยังไม่มีข้อมูลสินค้าจากรอบสแกนปกติวันนี้'):hasFilters?'ไม่พบสินค้าตามตัวกรองนี้':query.view==='selected'?'ยังไม่มีสินค้าในชุดที่เลือกวันนี้':query.view==='history'?'ยังไม่มีประวัติสินค้าในมุมมองนี้':'ยังไม่มีสินค้าในมุมมองนี้';

 function filter(key:string,value:string){
  setQuery(previous=>{
   const next={...previous};
   if(value)next[key]=value;else delete next[key];
   if(key==='status'&&value&&value!=='selected'&&next.view==='selected')next.view='today';
   return next;
  });
  setPage(0);
  setCursors(['']);
 }

 function drillDownNewProducts(storeKey?:string){
  setSection('products');
  setShortlistOpen(false);
  setSearch('');
  setQuery(previous=>{
   const next:Record<string,string>={view:'today',sort:previous.sort??'priority',limit:previous.limit??'25',newness:'new_today',source:'tracked_store'};
   if(storeKey)next.store=storeKey;
   return next;
  });
  setPage(0);
  setCursors(['']);
 }

 async function changed(){setErrors(previous=>{const {manual:_,storeCfg:__,...rest}=previous;return rest;});await refresh();setReload(value=>value+1);}
 function openPanel(value:string){setPanel(value);if(!value.startsWith('store:'))location.hash='scan/settings/'+(({target:'selection',score:'rules'} as Record<string,string>)[value]??value);}

 async function updateStoreInline(storeKey:string,fn:()=>Promise<void>){
  if(storeBusyKey)return;
  setStoreBusyKey(storeKey);
  setErrors(previous=>{const {storeCfg:_,...rest}=previous;return rest;});
  try{
   await fn();
   await storeResource.refresh();
   setReload(value=>value+1);
  }catch(e){
   setErrors(previous=>({...previous,storeCfg:e instanceof Error?e.message:String(e)}));
  }finally{
   setStoreBusyKey(null);
  }
 }

 async function acknowledgeAlert(alertId:string){
  if(ackBusyId)return;
  setAckBusyId(alertId);
  try{
   await api.ackScoutAlert(alertId);
   await scoutsResource.refresh();
  }catch(e){
   setErrors(previous=>({...previous,scoutAlert:e instanceof Error?e.message:String(e)}));
  }finally{
   setAckBusyId(null);
  }
 }

 const status=Object.keys(errors).length?'ข้อมูลบางส่วนยังไม่อัปเดต · แสดงผลล่าสุดที่อ่านได้':!progressResource.hasCurrent?'กำลังอ่านสถานะสแกน':round?stateNames[round.status]??'กำลังตรวจสถานะ':'ยังไม่มีรอบสแกนปกติ';
 const manageStore=panel?.startsWith('store:')?panel.slice(6):undefined,selectedStore=storeData?.stores.find(store=>store.key===manageStore);
 const visibleStores=storeData?.stores.filter(store=>(storeFilter==='all'||store.active===(storeFilter==='active'))&&(!storeSearch.trim()||(store.name+' '+(store.shopId??'')).toLocaleLowerCase().includes(storeSearch.trim().toLocaleLowerCase())))??[];
 const skippedStores=storeData?.skippedStores?.length?storeData.skippedStores:jobs.filter(j=>j.failureReason==='no-extra-comm').map(j=>({key:j.storeKey,name:storeData?.stores.find(s=>s.key===j.storeKey)?.name??j.storeKey}));
 const scanPassReady=daily?.readiness?.state==='ready'||daily?.readiness?.state==='partial-ready';
 const selectedToday=daily?.selectedCount??storeData?.summary.selected??0,eligibleExtra=storeData?.summary.eligibleAvailable??Math.max(0,(storeData?.summary.eligible??0)-selectedToday),waitingRest=storeData?.summary.waitingUnselected??storeData?.summary.waiting??0,postedInSets=storeData?.summary.selectedUsedToday??0;
 const summaryScope='สินค้าในรอบปกติวันนี้ · '+(storeData?.localDate??'เวลาไทย')+(storeData?` · สแกนพบ ${storeData.summary.scanned} = ชุดหลัก ${selectedToday} + พร้อมคัดเพิ่ม ${eligibleExtra} + ยังไม่เข้าเกณฑ์ ${waitingRest}${(storeData.summary.usedToday??0)>0?` (โพสต์วันนี้ ${storeData.summary.usedToday} สินค้า${postedInSets>0?` · ติดพักในชุดวันนี้ ${postedInSets} รายการ`:''})`:''}`:'');

 const urgentAlerts=scoutPool?.activeAlerts.filter(a=>!a.acknowledged&&!a.acknowledgedAt&&(a.severity==='urgent'||a.severity==='warning'))??[];
 const scoutAttentionCount=scoutPool?(scoutPool.summary.captchaCount+scoutPool.summary.expiredCount):0;

 return <div className="scan-page scan-workspace">
  <PageHeading art="scan" status={status} updatedAt={storeData?.updatedAt??null} action={<AutomationControls api={api} stage="scan" compact/>}>
   <p>สแกนตามตารางทุกวัน 00:00 น. เวลาไทย · ร้านสำเร็จ {storeData?storeData.summary.completedStores+' / '+storeData.summary.totalStores:'—'} · {scanPassReady?'สแกนครบพร้อมล็อกคิวผลิต':'รอสแกนครบทุกร้านก่อนล็อกคิวผลิต'}</p>
   {round&&<p className="scan-latest-round">รอบล่าสุด {round.slot??round.roundId} · เริ่ม {when(round.startedAt)}</p>}
   <small>ปิดสแกนอัตโนมัติเพื่อพักงานถัดไป ร้านที่กำลังสแกนยังทำต่อจนจบ</small>
  </PageHeading>

  {(scoutPool||(newToday&&newToday.totalNewProducts>0))&&<section className="scout-health-strip" aria-label="สถานะบัญชีสแกนและสินค้าใหม่วันนี้">
   {scoutPool&&<button type="button" className="scout-health-trigger" onClick={()=>{setSection('scouts');location.hash='scan/scouts';}}>
    <span className="scout-health-label">Scout Pool</span>
    <span className="scout-health-chips">
     {scoutPool.scouts.length===0?<span className="scout-mini-chip muted">ยังไม่มีบัญชีรอง</span>:scoutPool.scouts.slice(0,5).map(s=><span key={s.scoutId} className={`scout-mini-chip ${scoutTone(s.status)}`}><i className={`scout-dot ${scoutTone(s.status)}`} aria-hidden="true"/>{s.label}</span>)}
    </span>
    <small className="scout-health-counts">พร้อม {scoutPool.summary.readyCount}/{scoutPool.summary.total}{scoutAttentionCount>0?` · ต้องแก้ ${scoutAttentionCount}`:''}</small>
   </button>}
   {storeData?.wavePlan&&storeData.wavePlan.totalStores>0&&<span className="wave-plan-pill">แผนสแกน {storeData.wavePlan.waveCount} คลื่น · {storeData.wavePlan.totalRequests} คำขอ ({storeData.wavePlan.itemsPerPage} ชิ้น/หน้า)</span>}
   {newToday&&newToday.totalNewProducts>0&&<button type="button" className="new-today-pill" onClick={()=>drillDownNewProducts()}>
    +{newToday.totalNewProducts} สินค้าใหม่จาก {newToday.storesWithNewCount} ร้าน
   </button>}
  </section>}

  {urgentAlerts.length>0&&<section className="scout-failover-banner" role="region" aria-label="แจ้งเตือนบัญชีสแกนเร่งด่วน">
   <div>
    <strong>{urgentAlerts[0]!.title}</strong>
    <p>{urgentAlerts[0]!.message}{urgentAlerts.length>1?` (+อีก ${urgentAlerts.length-1} รายการ)`:''}</p>
   </div>
   <div className="discovery-row-actions">
    <button type="button" className="workspace-primary" onClick={()=>{setSection('scouts');location.hash='scan/scouts';}}>เปิดจัดการบัญชีสแกน</button>
    <button type="button" disabled={ackBusyId===urgentAlerts[0]!.alertId} onClick={()=>void acknowledgeAlert(urgentAlerts[0]!.alertId)}>รับทราบ</button>
   </div>
  </section>}

  <PageSummary scope={summaryScope} items={[
   {label:'ร้านที่ติดตาม',value:storeData?.summary.tracked??'—',unit:'ร้าน',selected:section==='stores'&&storeFilter==='active',onClick:()=>{setSection('stores');setStoreFilter('active');}},
   {label:'สแกนพบ',value:storeData?.summary.scanned??'—',unit:'สินค้า',selected:section==='products'&&!shortlistOpen&&query.view==='today'&&!query.status&&!query.group,onClick:()=>{setSection('products');setShortlistOpen(false);setQuery(previous=>{const {status:_,group:__,...rest}=previous;return {...rest,view:'today'};});setPage(0);setCursors(['']);}},
   {label:'ผ่านเงื่อนไขคัดเลือก',value:storeData?.summary.eligible??'—',unit:'สินค้า',selected:section==='products'&&!shortlistOpen&&query.status==='eligible',onClick:()=>{setSection('products');setShortlistOpen(false);filter('status',query.status==='eligible'?'':'eligible');}},
   {label:'เลือกแล้ว / เป้า',value:daily?daily.selectedCount+' / '+daily.targetCount:'—',selected:section==='products'&&!shortlistOpen&&(query.view==='selected'||query.status==='selected'),onClick:()=>{setSection('products');setShortlistOpen(false);setQuery(previous=>{const {status:_,...rest}=previous;return {...rest,view:'selected'};});setPage(0);setCursors(['']);}},
   {label:'ยังไม่เข้าเกณฑ์',value:storeData?.summary.waiting??'—',unit:'สินค้า',selected:section==='products'&&!shortlistOpen&&query.status==='waiting',onClick:()=>{setSection('products');setShortlistOpen(false);filter('status',query.status==='waiting'?'':'waiting');}},
   {label:'ร้านที่ต้องจัดการ',value:storeData?.summary.attentionStores??'—',unit:'ร้าน',tone:'attention',selected:section==='stores'&&storeFilter==='all',onClick:()=>{setSection('stores');setStoreFilter('all');}}
  ]}/>

  <PageSettingsStrip label="ตั้งค่าการสแกนและคัดสินค้า" items={[
   {id:'target',label:'เป้าสินค้าต่อวัน',value:daily?String(daily.targetCount):'—',onClick:()=>openPanel('target')},
   {id:'score',label:'กฎคัดสินค้า',onClick:()=>openPanel('score')},
   {id:'stores',label:'เพิ่มร้าน',onClick:()=>openPanel('stores')},
   {id:'scan-status',label:'สถานะการสแกน',value:round?stateNames[round.status]??round.status:'ยังไม่มีรอบ',onClick:()=>openPanel('status')}
  ]}/>

  {cooldown&&<div className="status" role="status"><strong>กำลังพักสแกนระหว่างร้าน ({Math.round(cooldown.totalMs/1000)} วินาที · เหลืออีก {cooldownRemaining??0} วินาที)</strong> · รอเริ่มร้าน {storeData?.stores.find(s=>s.key===cooldown.nextStoreKey)?.name??cooldown.nextStoreKey} เวลา {displayDateTime(cooldown.endsAt,true)}</div>}
  {skippedStores.length>0&&<div className="alert" role="status"><strong>ข้ามร้านอัตโนมัติ ({skippedStores.length} ร้าน):</strong> {skippedStores.map(s=>s.name).join(', ')} — สแกนครบ 5 หน้าแรกแล้วไม่พบสินค้าที่มี ExtraComm จึงข้ามไปสแกนร้านถัดไปทันที</div>}
  {Object.keys(errors).length>0&&<div className="alert" role="alert"><strong>ข้อมูลบางส่วนยังไม่อัปเดต · แสดงผลล่าสุดที่อ่านได้ · แสดงข้อมูลที่อ่านสำเร็จล่าสุด</strong><details><summary>ส่วนที่อ่านข้อมูลไม่สำเร็จ {Object.keys(errors).length} รายการ</summary>{Object.entries(errors).map(([source,error])=><p key={source}>{source}: <ErrorNotice message={error}/></p>)}</details><button onClick={()=>void changed()}>ลองอ่านใหม่</button></div>}

  <section className="panel listing">
   <div className="scan-view-heading">
    <div className="tabs" aria-label="สินค้าและร้านค้า">
     <button aria-pressed={section==='products'} onClick={()=>{setSection('products');if(location.hash!=='#scan')location.hash='scan';}}>สินค้า</button>
     <button aria-pressed={section==='marketplace'} onClick={()=>{setSection('marketplace');location.hash='scan/marketplace';}}>ตลาด ExtraComm</button>
     <button aria-pressed={section==='stores'} onClick={()=>{setSection('stores');if(location.hash!=='#scan')location.hash='scan';}}>ร้านค้า</button>
     <button aria-label="บัญชีสแกน" aria-pressed={section==='scouts'} onClick={()=>{setSection('scouts');location.hash='scan/scouts';}}>บัญชีสแกน{scoutAttentionCount>0&&<b className="tab-badge">{scoutAttentionCount}</b>}</button>
     <button aria-pressed={section==='retired'} onClick={()=>{setSection('retired');location.hash='scan/retired';}}>สินค้าที่ถูกพักใช้</button>
    </div>
    {section==='products'&&<div className="scan-products-subnav">
     <div className="tabs" aria-label="มุมมองสินค้า">
      {[['today','สแกนวันนี้'],['selected','ชุดที่เลือกวันนี้'],['history','ประวัติสินค้า']].map(([id,label])=><button key={id} aria-pressed={!shortlistOpen&&query.view===id} onClick={()=>{setShortlistOpen(false);filter('view',id!);}}>{label}</button>)}
      <button aria-pressed={shortlistOpen} onClick={()=>setShortlistOpen(true)}>บันทึกไว้</button>
     </div>
     {query.view==='selected'&&!shortlistOpen&&<button onClick={()=>void api.exportCsv().then(csv=>{const blob=new Blob([csv],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),anchor=document.createElement('a');anchor.href=url;anchor.download='sniper-'+(daily?.localDate??'today')+'.csv';anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}).catch(error=>setErrors(previous=>({...previous,export:String(error)})))}>ส่งออก CSV</button>}
    </div>}
    <button className="scan-refresh-btn" onClick={()=>void changed()}>อ่านข้อมูลล่าสุด</button>
   </div>

   {section==='retired'?<RetiredProducts api={api}/>
   :section==='marketplace'?<MarketplaceRadar api={api} categories={categories} onDetail={item=>{location.hash='scan/product/'+item.product.shopId+'/'+item.product.itemId;}} onChanged={changed}/>
   :section==='scouts'?<ScoutPoolManager api={api} onChanged={changed}/>
   :section==='stores'?<>
    <div className="scan-store-filters">
     <label>ค้นหาร้าน<input type="search" value={storeSearch} onChange={event=>setStoreSearch(event.target.value)} placeholder="ชื่อร้านหรือรหัสร้าน"/></label>
     <label>การติดตาม<select value={storeFilter} onChange={event=>setStoreFilter(event.target.value)}><option value="active">ร้านที่ติดตาม</option><option value="archived">ร้านที่เลิกติดตาม</option><option value="all">ทุกร้าน</option></select></label>
    </div>
    <p className="muted">
     จำนวนสินค้าจากรอบปกติวันนี้ทั้งร้าน · สถานะสแกนแสดงรอบปกติล่าสุด
     {storeData?.scanPolicy?` · โหมด ${storeData.scanPolicy.coverageMode==='all_waves'?'สแกนครบ 100% แบบแบ่งคลื่น':'โควต้าสูงสุด '+storeData.scanPolicy.maxStoresPerDay+' ร้าน/วัน'} (คิววันนี้ ${storeData.scanPolicy.todayQueueCount}/${storeData.scanPolicy.enabledCount} ร้าน · ${cooldownLabels[storeData.scanPolicy.cooldownMode]??storeData.scanPolicy.cooldownMode})`:''}
     {storeData?.wavePlan?` · ${storeData.wavePlan.waveCount} คลื่น (${storeData.wavePlan.totalRequests} คำขอ · งบ ${storeData.wavePlan.maxRequestsPerScoutWave} คำขอ/คลื่น)`:''}
    </p>
    {!storeData?<p role="status">{storeResource.error?'ยังอ่านร้านค้าไม่ได้':'กำลังอ่านร้านค้า…'}</p>
    :!visibleStores.length?<p className="workspace-empty">ไม่พบร้านในมุมมองนี้ · เพิ่มร้านจากแถบตั้งค่าด้านบน</p>
    :<div className="workspace-table-scroll">
     <table className="workspace-table scan-store-table">
      <thead>
       <tr>
        <th>ร้านค้า</th>
        <th>สแกนล่าสุด</th>
        <th>สินค้าในวันนี้</th>
        <th>หมวดประจำร้าน / งบหน้า</th>
        <th>เฝ้าดู VIP</th>
        <th>ข้อมูลล่าสุด</th>
        <th>การจัดการ</th>
       </tr>
      </thead>
      <tbody>
       {visibleStores.map(store=>{
        const cfg=store.hybridConfig;
        const disc=store.discovery;
        const busyThis=storeBusyKey===store.key;
        return <tr key={store.key}>
         <td>
          <strong>{store.name}</strong>
          <small>{!store.active?'เลิกติดตามแล้ว':store.scanEnabled===false?'กำลังติดตาม · ปิดสแกนรายวัน':store.queueOrder?`กำลังติดตาม · คิววันนี้ #${store.queueOrder}`:store.nextRoundOrder?`กำลังติดตาม · รอรอบถัดไป #${store.nextRoundOrder}`:'กำลังติดตาม'}</small>
          <div className="store-discovery-pills">
           {disc&&disc.newFirstSeenCount>0&&<button type="button" className="store-new-pill" aria-label={'ดูสินค้าใหม่วันนี้ของ '+store.name} onClick={()=>drillDownNewProducts(store.key)}>+{disc.newFirstSeenCount} ใหม่</button>}
           {disc&&disc.newlyPosted24hCount>0&&<span className="meta-pill fresh">ลงขาย 24 ชม. {disc.newlyPosted24hCount}</span>}
          </div>
         </td>
         <td>
          <span className={'insight-badge '+(store.scan.status==='complete'?'selected':'waiting')}>{store.scan.reason==='no-extra-comm'?'ข้ามร้าน (ไม่มี ExtraComm)':store.scan.status?stateNames[store.scan.status]??store.scan.status:'ยังไม่มีรอบสแกน'}</span>
          <small>{scanReason(store.scan.reason)}</small>
          <small>{cfg?.baselineCompletedAt?'Baseline ครบแล้ว':'รอสแกน Baseline 2 หน้า'}</small>
         </td>
         <td>
          <strong>{store.products.scanned}</strong>
          <small>พร้อมคัด {store.products.eligible} / เลือกแล้ว {store.products.selected}</small>
          <small>ยังไม่เข้าเกณฑ์ {store.products.waiting}</small>
         </td>
         <td>
          <div className="store-inline-controls">
           <select
            aria-label={'หมวดประจำร้าน '+store.name}
            disabled={busyThis||!store.active}
            value={cfg?.defaultPromptCategory??''}
            onChange={e=>{
             const val=e.target.value;
             void updateStoreInline(store.key,async()=>{await api.setStoreCategory(store.key,val?(val as PromptCategory):null);});
            }}
           >
            <option value="">หมวดอัตโนมัติ</option>
            {categories.map(c=><option key={c.id} value={c.id}>{c.shortLabel}</option>)}
           </select>
           <select
            aria-label={'งบหน้าต่อวัน '+store.name}
            disabled={busyThis||!store.active}
            value={String(cfg?.dailyPages??1)}
            onChange={e=>{
             const pages=Number(e.target.value);
             void updateStoreInline(store.key,async()=>{await api.updateStoreScanConfig(store.key,{dailyPages:pages});});
            }}
           >
            <option value="1">สแกน 1 หน้า/วัน</option>
            <option value="2">สแกน 2 หน้า/วัน</option>
           </select>
          </div>
         </td>
         <td>
          <div className="store-vip-cell">
           <ThemeSwitch
            label={'เฝ้าดูระหว่างวัน (VIP) '+store.name}
            disabled={busyThis||!store.active}
            checked={Boolean(cfg?.watchIntraday)}
            onClick={()=>{void updateStoreInline(store.key,async()=>{await api.updateStoreScanConfig(store.key,{watchIntraday:!cfg?.watchIntraday});});}}
           />
           <small>{cfg?.watchIntraday?'เปิดอยู่':'ปิด'}</small>
          </div>
         </td>
         <td>{when(store.scan.lastNormalAt)}</td>
         <td><button aria-label={'จัดการร้าน '+store.name} onClick={()=>setPanel('store:'+store.key)}>จัดการ</button></td>
        </tr>;
       })}
      </tbody>
     </table>
    </div>}</>
   :<>
    {shortlistOpen?<section aria-label="สินค้าที่บันทึกไว้">
     <h2>บันทึกไว้</h2>
     {shortlistError&&<p role="alert"><ErrorNotice message={shortlistError}/></p>}
     {shortlist===null&&!shortlistError&&<p role="status">กำลังอ่านรายการที่บันทึกไว้…</p>}
     {shortlist?.length===0&&<p>ยังไม่มีสินค้าที่บันทึกไว้ · เปิดจัดการสินค้าแล้วกดบันทึกไว้</p>}
     {!!shortlist?.length&&<div className="workspace-table-scroll"><table className="workspace-table"><thead><tr><th>สินค้า</th><th>ข้อมูลล่าสุด</th><th>หมายเหตุ</th><th>การจัดการ</th></tr></thead><tbody>{shortlist.map(item=><tr key={item.shortlistId}><td><strong>{item.title??'ไม่มีชื่อสินค้า'}</strong><small>{item.storeName??'ไม่ทราบร้าน'}</small></td><td>{item.lastSeenAt?'ผลสแกนล่าสุด':'ยังไม่มีผลสแกน'}<small>{when(item.lastSeenAt)}</small></td><td>{item.note??'—'}</td><td><button onClick={()=>{location.hash='scan/product/'+item.shopId+'/'+item.itemId;}}>จัดการ</button></td></tr>)}</tbody></table></div>}
    </section>
    :<>
     <div className="discovery-filters">
      <label>ค้นหาทั้งชุด<input type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="สินค้า ร้าน หรือรหัสสินค้า"/></label>
      <label>ร้าน<select aria-label="ร้าน" value={query.store??''} onChange={event=>filter('store',event.target.value)}><option value="">ทุกร้าน</option>{stores.map(store=><option key={store.key} value={store.key}>{store.name}</option>)}</select></label>
      <label>การคัด<select aria-label="การคัด" value={query.status??''} onChange={event=>filter('status',event.target.value)}><option value="">ทุกสถานะ</option><option value="selected">เลือกแล้ว (ชุดหลัก)</option><option value="eligible">ผ่านเงื่อนไขคัดเลือก</option><option value="waiting">ยังไม่เข้าเกณฑ์</option></select></label>
      <label>การใช้<select aria-label="การใช้" value={query.group??''} onChange={event=>filter('group',event.target.value)}><option value="">ทุกกลุ่ม</option><option value="new">ยังไม่เคยใช้</option><option value="used">ใช้ซ้ำ</option></select></label>
      <label>คุณภาพข้อมูล<select aria-label="คุณภาพข้อมูล" value={query.quality??''} onChange={event=>filter('quality',event.target.value)}><option value="">ทั้งหมด</option><option value="fresh">ข้อมูลสด</option><option value="incomplete">ข้อมูลยังไม่ครบ / เก่า</option><option value="exact">ยอดที่แสดงเป็นตัวเลขไม่ปัดเศษ</option><option value="rounded">ยอดปัดเศษ</option><option value="unknown">ยอดไม่ทราบ</option><option value="missing-date">วันลงสินค้าไม่ทราบ</option></select></label>
      <label>เรียงเพื่อดู<select aria-label="เรียงเพื่อดู" value={query.sort} onChange={event=>filter('sort',event.target.value)}>
       <option value="priority">ลำดับการคัดเลือก</option>
       <option value="score_v2">คะแนน Sniper v2 สูงสุด</option>
       <option value="est_comm_thb">ค่าคอม ฿/ออเดอร์ สูงสุด</option>
       <option value="comm_rate">% ค่าคอม สูงสุด</option>
       <option value="velocity_24h">ยอดพุ่ง 24 ชม. สูงสุด</option>
       <option value="sold_30d">ยอดขาย 30 วัน สูงสุด</option>
       <option value="newest_posted">ลงขายล่าสุดก่อน</option>
       <option value="newest_discovered">พบใหม่ล่าสุดก่อน</option>
       <option value="price">ราคาสูงสุดก่อน</option>
       <option value="score">คะแนนสูงก่อน</option>
       <option value="title">ชื่อสินค้า</option>
       <option value="recent">ข้อมูลล่าสุด</option>
       <option value="uses">จำนวนชุดงานที่ใช้มากก่อน</option>
      </select></label>
      {query.view==='history'&&<><label>จากวันที่<input type="date" value={query.from??''} onChange={event=>filter('from',event.target.value)}/></label><label>ถึงวันที่<input type="date" value={query.to??''} onChange={event=>filter('to',event.target.value)}/></label></>}
     </div>
     <button disabled={!hasFilters&&!search} onClick={clearFilters}>ล้างตัวกรอง</button>

     <div className="category-chip-bar" role="group" aria-label="กรองตามหมวดสินค้า">
      <button type="button" className="category-chip" aria-pressed={!query.category} onClick={()=>filter('category','')}>ทุกหมวด</button>
      {categories.map(c=><button key={c.id} type="button" className="category-chip" aria-pressed={query.category===c.id} onClick={()=>filter('category',query.category===c.id?'':c.id)}>{c.shortLabel}</button>)}
     </div>

     <details className="discovery-advanced-filters" open={advancedActiveCount>0?true:undefined}>
      <summary>ตัวกรองเชิงพาณิชย์เพิ่มเติม{advancedActiveCount>0?` (ใช้งาน ${advancedActiveCount})`:''}</summary>
      <div className="discovery-advanced-grid">
       <label>แหล่งที่มา<select aria-label="แหล่งที่มา" value={query.source??''} onChange={e=>filter('source',e.target.value)}><option value="">ทุกแหล่ง</option><option value="tracked_store">ร้านที่ติดตาม</option><option value="affiliate_marketplace">ตลาด ExtraComm</option><option value="intraday_watch">เฝ้าระวังระหว่างวัน</option></select></label>
       <label>ความสดใหม่<select aria-label="ความสดใหม่" value={query.newness??''} onChange={e=>filter('newness',e.target.value)}><option value="">ทั้งหมด</option><option value="new_today">พบใหม่วันนี้ (หลัง Baseline)</option><option value="posted_24h">ลงขายใน 24 ชม.</option><option value="posted_7d">ลงขายใน 7 วัน</option><option value="never_used">ยังไม่เคยใช้</option></select></label>
       <label>คอมขั้นต่ำ (%)<input aria-label="คอมขั้นต่ำ (%)" type="number" min={0} max={100} step={0.5} placeholder="เช่น 5" value={query.minCommPct??''} onChange={e=>filter('minCommPct',e.target.value)}/></label>
       <label>฿/ออเดอร์ ขั้นต่ำ<input aria-label="฿/ออเดอร์ ขั้นต่ำ" type="number" min={0} step={1} placeholder="เช่น 20" value={query.minEstCommThb??''} onChange={e=>filter('minEstCommThb',e.target.value)}/></label>
       <label>ราคาต่ำสุด (฿)<input aria-label="ราคาต่ำสุด" type="number" min={0} step={10} placeholder="ไม่จำกัด" value={query.minPrice??''} onChange={e=>filter('minPrice',e.target.value)}/></label>
       <label>ราคาสูงสุด (฿)<input aria-label="ราคาสูงสุด" type="number" min={0} step={10} placeholder="ไม่จำกัด" value={query.maxPrice??''} onChange={e=>filter('maxPrice',e.target.value)}/></label>
       <label>ประเภทร้าน<select aria-label="ประเภทร้าน" value={query.shopType??''} onChange={e=>filter('shopType',e.target.value)}><option value="">ทุกประเภท</option><option value="mall">Shopee Mall</option><option value="preferred_plus">ร้านแนะนำ+</option><option value="preferred">ร้านแนะนำ</option><option value="standard">ร้านทั่วไป</option></select></label>
       <label className="advanced-check"><input type="checkbox" checked={query.inStockOnly==='1'} onChange={e=>filter('inStockOnly',e.target.checked?'1':'')}/> เฉพาะที่มีสต็อก</label>
       <label className="advanced-check"><input type="checkbox" checked={query.hasAffiliateSales==='1'} onChange={e=>filter('hasAffiliateSales',e.target.checked?'1':'')}/> เฉพาะที่เคยปิดออเดอร์จริง</label>
      </div>
     </details>

     <p className="muted scan-query-status">{products.queryChanged||search.trim()!==(query.search??'')?'กำลังอ่านตัวกรองใหม่ · ตารางยังเป็นผลก่อนหน้า · ':products.error?'ข้อมูลที่อ่านสำเร็จล่าสุด · ':''}{data?'พบ '+data.total+' รายการจากทั้งชุด · ชุดหลัก '+(daily?.selectedCount??0)+'/'+(daily?.targetCount??'—')+(daily?.status==='fixed'?' (ล็อกลำดับแล้ว)':scanPassReady?' (พร้อมล็อก)':' (รอสแกนครบทุกร้าน)')+' · โพสต์วันนี้ '+(storeData?.summary.usedToday??0)+' รายการ · ข้อมูลเมื่อ '+when(data.updatedAt):'กำลังอ่านสินค้า…'} · การเรียงตารางไม่เปลี่ยนชุดที่คัดไว้</p>
     {loading&&<p role="status">กำลังโหลดสินค้า…</p>}
     {!data&&products.error&&<p role="status">ยังอ่านรายการสินค้าไม่ได้ · ลองอ่านใหม่จากข้อความด้านบน</p>}
     {data&&!data.contentAvailable&&<p role="status">ยังอ่านประวัติคอนเทนต์ไม่ได้ · ข้อมูลสินค้าและคะแนนยังแสดงได้</p>}
     {data&&data.items.length===0&&!loading&&<section className="workspace-empty" aria-label="สถานะรายการสินค้า"><p role="status">{emptyReason}</p>{!products.error&&query.view==='today'&&data.summary.scanned===0&&<><button onClick={()=>openPanel('status')}>ตรวจสถานะรอบสแกน</button><button onClick={()=>filter('view','history')}>เปิดประวัติสินค้า</button></>}</section>}
     {data&&data.items.length>0&&<DiscoveryProductList items={data.items} manualBusy={manualBusy} lockedKeys={daily?.lockedKeys} pinnedKeys={daily?.pinnedKeys} productionLockedKeys={daily?.productionLockedKeys} onManualSelect={(item,action)=>{if(manualBusyRef.current)return;manualBusyRef.current=true;setManualBusy(true);setErrors(previous=>{const {manual:_,...rest}=previous;return rest;});void api.manualDailySelect({shopId:item.product.shopId,itemId:item.product.itemId,action}).then(async()=>{await refresh();await products.refresh();}).catch(error=>setErrors(previous=>({...previous,manual:error instanceof Error?error.message:String(error)}))).finally(()=>{manualBusyRef.current=false;setManualBusy(false);});}} onDetail={item=>{location.hash='scan/product/'+item.product.shopId+'/'+item.product.itemId;}}/>}
     <div className="pager"><button disabled={page===0||loading} onClick={()=>setPage(value=>value-1)}>ก่อนหน้า</button><span>หน้า {page+1} · {data?.items.length??0} / {data?.total??'—'} รายการ</span><button disabled={!data?.nextCursor||loading} onClick={()=>{setCursors(previous=>[...previous.slice(0,page+1),data!.nextCursor!]);setPage(value=>value+1);}}>ถัดไป</button></div>
    </>}
   </>}
  </section>

  {panel&&<InsightDialog title={panel==='score'?'กฎคัดสินค้า':panel==='target'?'เป้าสินค้าต่อวัน':panel==='status'?'สถานะการสแกน':manageStore?'จัดการร้าน '+(selectedStore?.name??''):'เพิ่มร้าน'} onClose={()=>{setPanel(null);location.hash='scan';}}>
   {panel==='score'?<ScorePolicyEditor api={api} onSaved={()=>void changed()}/>
   :panel==='target'?<DailyTargetEditor api={api} onSaved={()=>void changed()}/>
   :panel==='status'?<><button onClick={()=>void changed()}>อ่านข้อมูลล่าสุด</button>{progressResource.error?<p role="status">ยังอ่านสถานะรอบสแกนไม่ได้ · ลองอ่านใหม่</p>:!progressResource.hasCurrent?<p role="status">กำลังอ่านสถานะรอบสแกน…</p>:<ScanProgress round={round} jobs={jobs} stores={storeData?.stores??stores} cooldown={cooldown}/>}<ScanRecovery api={api} round={round} recovery={recovery} stores={storeData?.stores??stores} onChanged={changed}/>{recovery?.fence&&<p className="muted">หลังล็อกอินใน Chrome โปรไฟล์ที่ระบบใช้ ให้ยืนยันและกดทำต่อด้านบน การเปิดสแกนอัตโนมัติอย่างเดียวไม่ปลดเหตุที่พักอยู่</p>}</>
   :<StoreSettings api={api} stores={stores} round={round} onChanged={changed} hideTarget {...(manageStore?{storeKey:manageStore}:{})} addOnly={!manageStore}/>}
  </InsightDialog>}

  {product&&<ProductInsight api={api} {...product} daily={daily} onChanged={changed} onClose={()=>{location.hash='scan';setProduct(null);}}/>}
 </div>;
}
