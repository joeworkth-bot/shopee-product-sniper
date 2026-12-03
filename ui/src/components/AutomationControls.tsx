import {ErrorNotice} from '../ErrorNotice';
import {useEffect} from 'react';
import {type LocalApi,type RuntimeControls} from '../api';
import {ThemeSwitch} from './ThemeSwitch';
import {useRuntimeControls,type RuntimeStage} from './RuntimeControlContext';
import './automation-controls.css';
const labels={scan:'สแกนสินค้า',production:'ผลิตคอนเทนต์',upload:'อัปโหลดคลิป'};
const switchLabels={scan:'สแกนอัตโนมัติ',production:'ผลิตคอนเทนต์อัตโนมัติ',upload:'อัปโหลดอัตโนมัติ'};
const dispositions:Record<string,string>={running:'กำลังทำงาน',paused:'พักรับงานใหม่',waiting:'รอตามปกติ',action_required:'ต้องจัดการ',unknown:'ยังไม่ทราบความพร้อม',ready:'พร้อมรับงานเมื่อเงื่อนไขครบ',applying:'กำลังปรับใช้'};
const states:Record<string,string>={paused:'พักรับงานใหม่',running:'กำลังทำงาน',ready:'รอเงื่อนไขเริ่มงาน',blocked:'ต้องตรวจความพร้อม'};
export function AutomationControls({api,data:seed,onUpdated,stale=false,stage,compact=false}:{api:LocalApi;data?:RuntimeControls|null;onUpdated?:(value:RuntimeControls)=>void;stale?:boolean;stage?:RuntimeStage;compact?:boolean}){
 const {data,pending,unknown,error,stale:readStale,toggle,reread}=useRuntimeControls(api,seed);
 useEffect(()=>{if(data)onUpdated?.(data);},[data,onUpdated]);
 const stages:RuntimeStage[]=stage?[stage]:['scan','production','upload'];
 return <section aria-busy={!data&&!error||pending} className={'automation-controls'+(compact?' automation-controls-compact':' panel')} aria-label={stage?switchLabels[stage]:'ควบคุมขั้นตอนอัตโนมัติ'}>{!compact&&!stage&&<div className="section-head"><h2>ควบคุมงานอัตโนมัติ</h2><small>เปิดแต่ละขั้นแยกกัน</small></div>}<div className="automation-stages">{stages.map(item=><div key={item} data-stage={item} data-disposition={stale||readStale||unknown?'unknown':data?.actual[item].disposition??'unknown'}><div className="automation-stage-head"><strong>{compact?switchLabels[item]:labels[item]}</strong><ThemeSwitch checked={data?.desired[item]} label={switchLabels[item]} disabled={!data||pending||stale||readStale||unknown||data.state==='applying'} onClick={()=>void toggle(item)}/></div><small>{data?data.desired[item]?'เปิดรับงานใหม่':'ปิดรับงานใหม่':'กำลังอ่าน…'} · {stale||readStale||unknown?'ข้อมูลยังไม่ยืนยันล่าสุด':data?dispositions[data.actual[item].disposition??'']??states[data.actual[item].state]??data.actual[item].state:'—'}</small>{data?.actual[item].reason&&<p>{data.actual[item].reason}</p>}{data?.actual[item].state==='running'&&!data.desired[item]&&<p>งานที่เริ่มแล้วกำลังทำต่อ</p>}</div>)}</div>{error&&<p role="alert"><ErrorNotice message={error}/> <button type="button" onClick={()=>void reread()} disabled={pending}>อ่านสถานะใหม่</button></p>}{data?.state==='applying'&&<p role="status">กำลังปรับใช้การควบคุมงาน</p>}</section>;
}
