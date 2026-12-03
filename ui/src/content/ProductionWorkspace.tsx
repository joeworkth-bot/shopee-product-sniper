import {ProductionRequeue} from './ProductionRequeue';
import {bangkokToday,displayDate} from '../display-time';
import {lazy,Suspense,useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import type {LocalApi,RuntimeControls} from '../api';
import {useReadResource} from '../read-resources';
import {ContentApi,type Channel} from './api';
import type {dailyStatus} from '../../../src/content/daily';
import type {AndroidStatus} from './android-status';
import {PageHeading,PageSummary,PageSettingsStrip} from '../components/WorkspaceChrome';
import {AutomationControls} from '../components/AutomationControls';
import type {ContentStatus} from '../workspace-model';
import {confirmWorkspaceNavigation,useViewState} from '../components/WorkspaceMotion';
import {CyberIcon} from '../components/CyberVisual';
import {ProductionBoard,type ProductionResponse,type ProductionFilters} from './ProductionBoard';
import type {ProductionSettingsTab} from './ProductionSettings';
const ProductionSettings=lazy(()=>import('./ProductionSettings').then(m=>({default:m.ProductionSettings})));
import {ProductionProgress} from './ProductionProgress';
import {ProductionJobDetail} from './ProductionJobDetail';
import {StudioButton,StudioError,errorText} from './StudioPrimitives';
import {productionStatusLabels} from './production-model';
import './production.css';

type Daily=ReturnType<typeof dailyStatus>;
export function ProductionWorkspace({api,android,controls,controlsReady=false,contentReady=false,status=null,refreshSettings,active,ready,busy,blockers,manualIds=[],children}:{api:LocalApi;daily:Daily|null;android:AndroidStatus|null;controls:RuntimeControls|null;controlsReady?:boolean;contentReady?:boolean;fresh?:boolean;status?:ContentStatus|null;refreshSettings?:()=>Promise<void>;active:Channel[];ready:boolean;busy:boolean;blockers:Array<{name:string;detail:string}>;manualIds?:string[];attentionIds?:string[];onStart?:()=>void;batchActions?:ReactNode;children?:ReactNode}){
 const client=useMemo(()=>new ContentApi(api),[api]),[paused,setPaused]=useState(document.hidden),[settings,setSettings]=useState<ProductionSettingsTab|null>(()=>routeSettings()),[reload,setReload]=useState(0),[focus,setFocus]=useState<string|null>(()=>routeJob());
 const [filters,setFilters]=useViewState<ProductionFilters>('production-flow:'+api.base,{search:'',day:bangkokToday(),dayEnd:bangkokToday(),device:'',channel:'',preset:'',state:'',page:0},['day','dayEnd','page']);
 const [cursors,setCursors]=useState<string[]>(['0']),[search,setSearch]=useState(filters.search);
 useEffect(()=>{const timer=setTimeout(()=>setSearch(filters.search),250);return()=>clearTimeout(timer);},[filters.search]);
 const query=new URLSearchParams({limit:'25',cursor:cursors[filters.page]??String(filters.page*25),day:filters.day,dateFrom:filters.day,dateTo:filters.dayEnd??filters.day});for(const name of ['device','channel','preset','state'] as const)if(filters[name])query.set(name,filters[name]);if(search)query.set('search',search);
 const resource=useReadResource<ProductionResponse>(api,'/api/v1/content/production-workspace?'+query,{core:true,keepPrevious:true,active:value=>controls?.actual.production.state==='running'||value.queue.devices.some(device=>!!device.activeJobId&&!manualIds.includes(device.activeJobId)&&value.rows.some(row=>row.id===device.activeJobId&&['PREPARING','SUBMITTING','SUBMITTED','DOWNLOADED'].includes(row.state)))}),{data,error}=resource;
 useEffect(()=>{const sync=()=>setPaused(document.hidden);document.addEventListener('visibilitychange',sync);return()=>document.removeEventListener('visibilitychange',sync);},[]);
 useEffect(()=>{if(reload)void resource.refresh();},[reload,resource.refresh]);
 useEffect(()=>{const sync=()=>{setFocus(routeJob());setSettings(routeSettings());};window.addEventListener('hashchange',sync);return()=>window.removeEventListener('hashchange',sync);},[]);
 const refresh=()=>setReload(n=>n+1),fresh=resource.ready&&!resource.queryChanged&&!paused;
 const filter=(next:Partial<ProductionFilters>)=>{setFilters(old=>({...old,...next,page:0}));setCursors(['0']);};
 const changePage=(direction:1|-1)=>{if(!resource.hasCurrent||resource.queryChanged)return;if(direction===1&&data?.nextCursor!==null&&data?.nextCursor!==undefined)setCursors(old=>{const next=[...old];next[filters.page+1]=String(data.nextCursor);return next;});setFilters(old=>({...old,page:Math.max(0,old.page+direction)}));};
 const openSettings=(tab:ProductionSettingsTab)=>{if(confirmWorkspaceNavigation(!!settings)){const hash='#production/settings/'+tab;window.dispatchEvent(new CustomEvent('sniper-navigation-committed',{detail:{hash}}));setSettings(tab);location.hash=hash;}};
 const flowCount=(...ids:string[])=>data?data.flow.filter(f=>ids.includes(f.id)).reduce((sum,f)=>sum+f.count,0):'—';
 const count=(id:string)=>data?.statuses?.find(s=>s.id===id)?.count??flowCount(...({QUEUED:['queue'],PRODUCING:['produce','prepare','submit'],WAITING_META:['wait'],CHECKING:['check'],SENT_TO_LIBRARY:['library'],ATTENTION:['attention']}[id]??[]));
 const metric=(label:string,value:ReactNode,state:string,tone?:string)=>({label,value,...(tone?{tone}:{}),onClick:()=>filter({state}),selected:filters.state===state,disabled:!resource.hasCurrent||resource.queryChanged});
 const metrics=[metric('งานทั้งหมด',data?.summary.total??'—',''),metric(productionStatusLabels.QUEUED,count('QUEUED'),'QUEUED'),metric(productionStatusLabels.PRODUCING,count('PRODUCING'),'PRODUCING','processing'),metric(productionStatusLabels.WAITING_META,count('WAITING_META'),'WAITING_META','processing'),metric(productionStatusLabels.CHECKING,count('CHECKING'),'CHECKING','processing'),metric(productionStatusLabels.SENT_TO_LIBRARY,data?.summary.completed??'—','SENT_TO_LIBRARY','success'),metric('ต้องจัดการ',data?.summary.attention??'—','ACTION_REQUIRED','warning')];
 useEffect(()=>{if(!data||resource.queryChanged)return;if(filters.channel&&!data.channels.some(c=>c.id===filters.channel))filter({channel:''});if(filters.state&&filters.state!=='ACTION_REQUIRED'&&!Object.hasOwn(productionStatusLabels,filters.state))filter({state:''});if(filters.day==='today')filter({day:data.localDate});if(filters.day==='previous')filter({day:'all'});},[data?.localDate,data?.channels,resource.queryChanged,filters.channel,filters.day,filters.state]);

 const hasProductionTurn=!!data?.queue.devices.some(device=>device.currentChannelId||device.activeJobId||device.activeJobs?.length),progress=<ProductionProgress queue={data?.queue??null} policy={data?.policy??null} stale={!fresh} onDetail={id=>{if(confirmWorkspaceNavigation()){setFocus(id);location.hash='production/job/'+encodeURIComponent(id);}}}/>;
 return <div className="production-workspace production-flow-workspace">
  <PageHeading status={paused?'พักอัปเดตขณะซ่อนแท็บ':resource.queryChanged||filters.search!==search?'กำลังอ่านตัวกรองใหม่ · แสดงผลก่อนหน้า':error?'ข้อมูลยังไม่อัปเดต':'งานทุกช่อง · อัปเดตอัตโนมัติ'} updatedAt={data?.updatedAt??null} action={<AutomationControls api={api} data={controls} stage="production" compact stale={!controlsReady}/>}/>
  <PageSummary items={metrics} scope={(data?.summaryScope??'ตามตัวกรอง · รวมทุกหน้า')+' · วันที่ชุดงานผลิต: '+(filters.day===filters.dayEnd?displayDate(filters.day):displayDate(filters.day)+' – '+displayDate(filters.dayEnd??filters.day))}/>
  <PageSettingsStrip label="ตั้งค่าการผลิต" items={[{id:'automation',label:'รับผลและลองใหม่',value:status?'ตรวจทุก 10–30 วินาที · รอรวม 10 นาที':'กำลังอ่าน',onClick:()=>openSettings('automation')},{id:'queue',label:'คิวผลิต',value:data?'สูงสุด '+data.queue.value.concurrency+' งานใน Meta · โปรไฟล์เดียว':'กำลังอ่าน',onClick:()=>openSettings('queue')},{id:'prompt',label:'คำสั่งผลิตวิดีโอร่วม',value:'ใช้ร่วมกันทุกช่อง',onClick:()=>openSettings('prompt')},{id:'meta',label:'Meta',value:status?.readiness.credentials?'บันทึกข้อมูลแล้ว':'รอตรวจ',onClick:()=>openSettings('meta')}]}/>
  {data?.rollover&&<aside className="production-active-scope" role="status" aria-label="การจัดงานค้างวันนี้"><span className="production-active-count">ยกมา {data.rollover.requeued} งาน</span><div><strong>จัดงานค้างเข้าคิวของวันนี้แล้ว</strong><p>คำขอเดิมที่ยังไม่ทราบผล {data.rollover.unknownAttempts} รายการ · เก็บหลักฐานเดิมไว้ในรายละเอียดงาน · คู่ที่ล้มเหลวถาวรไม่นำกลับมาผลิตซ้ำ · <a href="#issues">ดูงานล้มเหลวและงานต้องจัดการ</a></p></div></aside>}
  {hasProductionTurn&&progress}
  <ProductionBoard api={api} data={data} error={error} filters={filters} actions={<ProductionRequeue client={client} filters={filters} disabled={busy||!resource.hasCurrent||resource.queryChanged||filters.search!==search} onChanged={refresh}/>} notices={<>{children}<StudioError message={error}/>{error&&<StudioButton onClick={refresh}>อ่านข้อมูลล่าสุด</StudioButton>}{(!contentReady||!ready&&!controls?.actual.production.reason)&&<div className="production-readiness-note"><CyberIcon name="attention"/><span>{!contentReady?'ยังอ่านความพร้อมทั้งหมดไม่ได้':blockers.length?blockers.map(b=>b.name).join(' / '):'ตรวจช่องที่เปิดใช้งานก่อนเริ่มผลิต'}</span><StudioButton onClick={()=>openSettings('meta')}>ตรวจความพร้อม</StudioButton></div>}</>} onFilter={filter} onPage={changePage} onDetail={id=>{if(confirmWorkspaceNavigation()){setFocus(id);location.hash='production/job/'+encodeURIComponent(id);}}}/>
  {!hasProductionTurn&&progress}
  {data?.plan&&<DailyProductSetPlan plan={data.plan}/>}
  {settings&&<Suspense fallback={<p role="status">กำลังเปิดการตั้งค่า…</p>}><ProductionSettings client={client} tab={settings} queue={data?.queue??null} channels={data?.channels??[]} active={active} status={status} android={android} fresh={fresh&&!busy&&contentReady} onTab={openSettings} onSaved={async()=>{refresh();await refreshSettings?.();}} onClose={()=>{setSettings(null);location.hash='production';}}/></Suspense>}
  {focus&&<ProductionJobDetail key={focus} client={client} id={focus} row={data?.rows.find(r=>r.id===focus)??null} fresh={fresh} onChanged={refresh} onClose={()=>{setFocus(null);if(location.hash.startsWith('#production/job/'))location.hash='production';}}/>}
 </div>;
}
function DailyProductSetPlan({plan}:{plan:ProductionResponse['plan']}){
 const constrained=plan.configuredProductSetSize!==plan.effectiveChannelPlanningCeiling;
 return <section className="daily-product-plan" aria-label="แผนชุดสินค้าประจำวัน">
  <header><div><h2>แผนชุดสินค้าประจำวัน</h2><p>ระบบเติมตามจำนวนที่ขาดของแต่ละช่อง โดยไม่นับงานล้มเหลวถาวร</p></div><span>{plan.frozenCarryover?'ตรึงงานค้างของวันนี้แล้ว':'ตัวอย่างก่อนตรึงงานค้าง'}</span></header>
  <dl><div><dt>ขนาดชุดสินค้า</dt><dd>{plan.configuredProductSetSize} <small>สินค้า</small></dd></div><div><dt>เพดานคลิปรายช่อง</dt><dd>{plan.configuredChannelClipCap} <small>คลิป</small></dd></div><div><dt>แผนคลิปตั้งต้น</dt><dd>{plan.startingClipPlan} <small>คลิป</small></dd></div><div><dt>งานค้างสูงสุดต่อช่อง</dt><dd>{plan.maximumChannelCarryover} <small>สินค้า</small></dd></div><div><dt>สินค้าเติมใหม่</dt><dd>{plan.refillProducts.length} <small>สินค้า</small></dd></div><div><dt>งานผลิตใหม่ตามแผน</dt><dd>{plan.plannedNewClips} <small>คลิป</small></dd></div></dl>
  {(constrained||plan.shortage>0)&&<p className="daily-product-plan-note">{constrained&&<>ใช้เพดานวางแผนจริง {plan.effectiveChannelPlanningCeiling} สินค้า/ช่อง เพราะเพดานช่องต่ำกว่าขนาดชุดสินค้า</>}{constrained&&plan.shortage>0?' · ':''}{plan.shortage>0&&<>ยังขาดงานสินค้า×ช่อง {plan.shortage} งาน</>}</p>}
  <div className="daily-product-plan-table" role="region" aria-label="แผนรายช่อง" tabIndex={0}><table><thead><tr><th scope="col">ช่อง</th><th scope="col">งานค้างไม่ซ้ำ</th><th scope="col">สินค้าเติมของช่อง</th><th scope="col">รวมในช่อง</th></tr></thead><tbody>{plan.channels.map(channel=><tr key={channel.channelId}><td><strong>{channel.channelName}</strong><small>{channel.ready?'พร้อมรับงาน':'ยังไม่พร้อมรับงาน'}</small></td><td>{channel.carryoverCount}</td><td>{channel.refillCount}{channel.refillShortage>0&&<small>ขาดเฉพาะช่อง {channel.refillShortage}</small>}</td><td className={channel.overCap?'over-cap':''}>{channel.plannedTotal}{channel.overCap>0&&<small>เกินเพดาน {channel.overCap}</small>}</td></tr>)}</tbody></table></div>
 </section>;
}
function routeSettings():ProductionSettingsTab|null{const id=location.hash.match(/^#production\/settings\/([^/?]+)/)?.[1];if(id==='results'||id==='recovery'||id==='stock')return 'automation';return ['automation','queue','prompt','meta'].includes(id??'')?id as ProductionSettingsTab:null;}
function routeJob(){try{const id=location.hash.match(/^#production\/job\/([^/?]+)/)?.[1];return id?decodeURIComponent(id):null;}catch{return null;}}
