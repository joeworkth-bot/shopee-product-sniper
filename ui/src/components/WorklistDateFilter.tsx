import {useEffect,useId,useRef,useState} from 'react';
import {bangkokToday,displayDate} from '../display-time';
import './worklist-date-filter.css';

const iso=(date:Date)=>date.toISOString().slice(0,10);
const valid=(value:string)=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&iso(new Date(value+'T00:00:00Z'))===value;
const monthName=new Intl.DateTimeFormat('th-TH-u-ca-gregory-nu-latn',{month:'long',year:'numeric',timeZone:'UTC'});
export function WorklistDateFilter({label,from,to,onChange,disabled=false}:{label:string;from:string;to:string;onChange:(from:string,to:string)=>void;disabled?:boolean}){
 const [open,setOpen]=useState(false),[start,setStart]=useState(from),[end,setEnd]=useState(to),[month,setMonth]=useState(from.slice(0,7)),[selectingEnd,setSelectingEnd]=useState(false);
 const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),firstInput=useRef<HTMLInputElement>(null),id=useId();
 const close=()=>{setOpen(false);trigger.current?.focus();};
 useEffect(()=>{
  if(!open)return;
  firstInput.current?.focus();
  const outside=(event:PointerEvent)=>{if(!root.current?.contains(event.target as Node))setOpen(false);};
  document.addEventListener('pointerdown',outside);return()=>document.removeEventListener('pointerdown',outside);
 },[open]);
 const show=()=>{if(open){close();return;}const today=bangkokToday(),a=valid(from)?from:today,b=valid(to)?to:a;setStart(a);setEnd(b);setMonth(a.slice(0,7));setSelectingEnd(false);setOpen(true);};
 const first=new Date(month+'-01T00:00:00Z'),count=new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,0)).getUTCDate(),offset=first.getUTCDay();
 const move=(direction:number)=>setMonth(iso(new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+direction,1))).slice(0,7));
 const select=(day:string)=>{if(!selectingEnd){setStart(day);setEnd(day);setSelectingEnd(true);}else{setStart(day<start?day:start);setEnd(day<start?start:day);setSelectingEnd(false);}};
 return <div className="worklist-date" ref={root} onKeyDown={event=>{if(open&&event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}}}>
  <span id={id+'-label'} className="worklist-date-label">{label}</span>
  <button ref={trigger} type="button" className="worklist-date-trigger" aria-labelledby={id+'-label '+id+'-value'} aria-expanded={open} aria-haspopup="dialog" disabled={disabled} onClick={show}>
   <span id={id+'-value'}>{disabled?'ประวัติของสินค้านี้':from===to?displayDate(from):displayDate(from)+' – '+displayDate(to)}</span>
   <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M5 4h14a2 2 0 0 1 2 2v14H3V6a2 2 0 0 1 2-2Zm-2 5h18M8 2v5m8-5v5"/></svg>
  </button>
  {open&&<div className="worklist-calendar" role="dialog" aria-label={label}>
   <div className="worklist-calendar-inputs">
    <label>ตั้งแต่วันที่<input ref={firstInput} type="date" value={start} onChange={event=>{setStart(event.target.value);if(valid(event.target.value))setMonth(event.target.value.slice(0,7));}}/></label>
    <label>ถึงวันที่<input type="date" value={end} min={start} onChange={event=>setEnd(event.target.value)}/></label>
   </div>
   <div className="worklist-calendar-month"><button type="button" aria-label="เดือนก่อน" onClick={()=>move(-1)}>‹</button><strong aria-live="polite">{monthName.format(first)}</strong><button type="button" aria-label="เดือนถัดไป" onClick={()=>move(1)}>›</button></div>
   <div className="worklist-calendar-grid" role="group" aria-label="เลือกวันที่เริ่มต้นและสิ้นสุด">
    {['อา','จ','อ','พ','พฤ','ศ','ส'].map(day=><span key={day} aria-hidden="true">{day}</span>)}
    {Array.from({length:offset},(_,i)=><span key={'blank-'+i}/>)}
    {Array.from({length:count},(_,i)=>{const day=month+'-'+String(i+1).padStart(2,'0');return <button type="button" key={day} aria-label={displayDate(day)} aria-pressed={day===start||day===end} aria-current={day===bangkokToday()?'date':undefined} data-in-range={day>start&&day<end} onClick={()=>select(day)}>{i+1}</button>;})}
   </div>
   <p role="status">{selectingEnd?'เลือกวันสิ้นสุด หรือใช้วันเดียวกันได้':'เลือกวันเดียว หรือกดวันเริ่มต้นและวันสิ้นสุด'}</p>
   {valid(start)&&valid(end)&&end<start&&<p role="alert">วันสิ้นสุดต้องไม่ก่อนวันเริ่มต้น</p>}
   <div className="worklist-calendar-actions"><button type="button" onClick={()=>{const today=bangkokToday();onChange(today,today);close();}}>วันนี้</button><button type="button" onClick={close}>ยกเลิก</button><button className="is-primary" type="button" disabled={!valid(start)||!valid(end)||end<start} onClick={()=>{onChange(start,end);close();}}>ใช้ช่วงวันที่</button></div>
  </div>}
 </div>;
}
