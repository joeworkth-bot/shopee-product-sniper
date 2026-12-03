import {ErrorNotice} from '../ErrorNotice';
import {displayDateTime} from '../display-time.js';
import {useEffect,useRef,useState} from 'react';
import {ApiError,type LocalApi,type Round,type Store,type ScanEvent,type ScanRecoveryState} from '../api';
type SessionIntent={roundId:string;actionId:string;sessionChecked:true;expectedFence:string;expectedAttempts:number};
function SessionResume({api,round,recovery,onChanged}:{api:LocalApi;round:Round;recovery:ScanRecoveryState|null;onChanged:()=>Promise<void>}){
 const key='scan-session-resume:'+api.base+':'+round.roundId;
 const [intent,setIntent]=useState<SessionIntent|null>(null),[checked,setChecked]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const locked=useRef(false),epoch=useRef(0);
 useEffect(()=>{setChecked(false);},[recovery?.fence,recovery?.resumeAttempts]);
 useEffect(()=>{epoch.current++;setChecked(false);setMessage('');let saved:SessionIntent|null=null;try{const x=JSON.parse(sessionStorage.getItem(key)??'null');if(x?.roundId===round.roundId&&x.sessionChecked===true&&['login-required','captcha-required','access-denied'].includes(x.expectedFence)&&Number.isInteger(x.expectedAttempts)&&x.expectedAttempts>=0&&typeof x.actionId==='string'&&/^[A-Za-z0-9_-]{8,128}$/.test(x.actionId))saved=x;}catch{}setIntent(saved);return()=>{epoch.current++;};},[key]);
 async function resume(){if(locked.current||(!intent&&(!checked||!recovery?.canResume||!recovery.fence)))return;locked.current=true;setBusy(true);setMessage('');const ticket=epoch.current;
  const body:SessionIntent=intent??{roundId:round.roundId,actionId:crypto.randomUUID(),sessionChecked:true,expectedFence:recovery!.fence!,expectedAttempts:recovery!.resumeAttempts??0};
  try{sessionStorage.setItem(key,JSON.stringify(body));setIntent(body);await api.resumeScanSession(body);sessionStorage.removeItem(key);if(ticket!==epoch.current)return;setIntent(null);setChecked(false);setMessage('รับคำสั่งทำต่อแล้ว · ระบบจะตรวจการเข้าถึงขณะสแกน หากยังเข้าไม่ได้จะพักอีกครั้ง');await onChanged();}
  catch(error){if(ticket!==epoch.current)return;if(error instanceof ApiError&&[400,403,409].includes(error.status)){sessionStorage.removeItem(key);setIntent(null);setChecked(false);setMessage('ยังทำต่อไม่ได้ · สถานะอาจเปลี่ยนหรือมีงานกำลังทำ ตรวจสถานะล่าสุดแล้วลองใหม่');await onChanged();}else setMessage('ยังยืนยันผลคำสั่งไม่ได้ · กดตรวจผลคำสั่งทำต่อเดิมได้โดยไม่สร้างคำสั่งซ้ำ');}
  finally{locked.current=false;if(ticket===epoch.current)setBusy(false);}
 }
 if(!recovery?.fence&&!intent&&!message)return null;
 return <div className="scan-session-resume">
  {recovery?.fence&&<p role="alert">พักคิวสแกน: {recovery.fence} · ล็อกอินหรือแก้หน้าตรวจสอบใน Chrome โปรไฟล์ที่ระบบใช้ก่อน</p>}
  {recovery?.canResume&&!intent&&<label><input type="checkbox" checked={checked} disabled={busy} onChange={e=>setChecked(e.target.checked)}/> ล็อกอินแล้ว และไม่มี CAPTCHA หรือหน้าจำกัดการเข้าถึงค้างอยู่</label>}
  {(recovery?.canResume||intent)&&<button disabled={busy||(!intent&&!checked)} onClick={()=>void resume()}>{busy?'กำลังส่งคำสั่งทำต่อ…':intent?'ตรวจผลคำสั่งทำต่อเดิม':'ล็อกอินแล้ว ทำต่อร้านที่ยังไม่ครบ'}</button>}
  {recovery?.fence&&!recovery.canResume&&!intent&&<p className="muted">ยังทำต่อจากหน้านี้ไม่ได้ · รอ worker จบและตรวจว่ารอบเป็นของวันนี้ เหตุอื่นนอกเหนือจากการเข้าสู่ระบบต้องตรวจแก้ก่อน</p>}
  <p className="muted">เก็บร้านที่ผ่านและข้อมูลเดิมไว้ · ไม่ล็อกอินหรือวนลองซ้ำให้อัตโนมัติ</p>
  {message&&<p role="status">{message}</p>}
 </div>;
}
export function ScanRecovery({api,round,recovery,stores,onChanged}:{api:LocalApi;round:Round|null;recovery:ScanRecoveryState|null;stores:Store[];onChanged:()=>Promise<void>}){
 const [selected,setSelected]=useState<string[]>([]),[events,setEvents]=useState<ScanEvent[]>([]),[cursor,setCursor]=useState<string|null>(null),[error,setError]=useState<string|null>(null),[busy,setBusy]=useState(false),[pending,setPending]=useState(false);
 const intent=useRef<{roundId:string;storeKeys:string[];actionId:string}|null>(null),lock=useRef(false);
 const epoch=useRef(0);
 const logRequest=useRef(0);
 const key=round?'scan-retry:'+api.base+':'+round.roundId:null;
 useEffect(()=>{epoch.current++;let old=null;try{old=key?JSON.parse(sessionStorage.getItem(key)??'null'):null;}catch{}
  intent.current=old?.roundId===round?.roundId&&Array.isArray(old?.storeKeys)&&old.storeKeys.length&&old.storeKeys.every((s:unknown)=>typeof s==='string')&&typeof old?.actionId==='string'&&/^[A-Za-z0-9_-]{8,128}$/.test(old.actionId)?old:null;
  setPending(!!intent.current);setSelected(intent.current?.storeKeys??recovery?.retryStoreKeys??[]);setEvents([]);setCursor(null);setError(null);
  return()=>{epoch.current++;};
 },[round?.roundId,api]);
 useEffect(()=>{if(!intent.current)setSelected(prior=>{const eligible=recovery?.retryStoreKeys??[];return prior.length?prior.filter(k=>eligible.includes(k)):eligible;});},[recovery?.retryStoreKeys.join(',')]);
 async function logs(next=false){if(!round)return;const id=round.roundId,ticket=epoch.current,request=++logRequest.current;try{const result=await api.scanLogs(id,next?cursor??undefined:undefined);if(ticket!==epoch.current||request!==logRequest.current)return;setEvents(prior=>next?[...prior,...result.items]:result.items);setCursor(result.nextCursor);setError(null);}catch{if(ticket===epoch.current&&request===logRequest.current)setError('อ่าน Log ไม่สำเร็จ กดเปิดใหม่ได้');}}
 async function retry(){if(!round||lock.current)return;const ticket=epoch.current;lock.current=true;setBusy(true);setError(null);
  const body=intent.current??{roundId:round.roundId,storeKeys:[...selected].sort(),actionId:crypto.randomUUID()};intent.current=body;setPending(true);
  try{if(key)sessionStorage.setItem(key,JSON.stringify(body));await api.retryScan(body);if(key)sessionStorage.removeItem(key);if(ticket!==epoch.current)return;intent.current=null;setPending(false);await onChanged();if(ticket===epoch.current)await logs();}
  catch(cause){if(ticket!==epoch.current)return;if(cause instanceof ApiError&&[400,403,409].includes(cause.status)){intent.current=null;setPending(false);if(key)sessionStorage.removeItem(key);await onChanged();}if(ticket===epoch.current)setError(cause instanceof Error?cause.message:'ส่งคำขอไม่สำเร็จ');}
  finally{lock.current=false;setBusy(false);}
 }
 if(!round)return null;
 const phaseLabels:Record<string,string>={'first-pass':'สแกนรอบแรก','automatic-recovery':'ลองสแกนร้านที่ไม่ผ่านอัตโนมัติอีก 1 ครั้ง','manual-retry':'สแกนซ้ำร้านที่เลือก','waiting-manual':'รอเลือกสแกนร้านที่ไม่ผ่าน','complete':'สแกนเสร็จ','account-paused':'พักทั้งคิว'};
 const phaseName=recovery?.phase??'',phaseText=Object.hasOwn(phaseLabels,phaseName)?phaseLabels[phaseName]:'ยังไม่ทราบขั้นตอน';
 return <section className="panel scan-recovery" aria-label="การกู้คืนร้านและ Log"><div className="section-head"><div><span className="eyebrow">SCAN RECOVERY</span><h2>ร้านที่ค้างและ Log</h2></div><button onClick={()=>void logs()}>เปิด Log</button></div>
  <p>ร้านผ่าน {recovery?recovery.completedStores+' / '+recovery.totalStores:'—'} · {phaseText} · ลองอัตโนมัติเพิ่มได้ร้านละ 1 รอบ</p>
  <SessionResume api={api} round={round} recovery={recovery} onChanged={onChanged}/>
  <div className="scan-retry-stores">{recovery?.retryStoreKeys.map(k=><label key={k}><input type="checkbox" checked={selected.includes(k)} disabled={busy||pending||!recovery.canRetry} onChange={e=>setSelected(old=>e.target.checked?[...old,k]:old.filter(s=>s!==k))}/>{stores.find(s=>s.key===k)?.name??k}</label>)}</div>
  <button disabled={busy||!selected.length||(!pending&&!recovery?.canRetry)} onClick={()=>void retry()}>{busy?'กำลังส่งคำขอ…':pending?'ตรวจผลคำขอเดิม':'สแกนซ้ำเฉพาะร้านที่ไม่ผ่าน'}</button>
  {!recovery?.canRetry&&!pending&&<p className="muted">ปุ่มพร้อมเมื่อจบคิวในวันเดียวกัน และ runtime พร้อมทำงาน</p>}
  {error&&<p role="alert"><ErrorNotice message={error}/></p>}
  {events.length>0&&<div className="scan-log-list">{events.map(e=><div key={e.eventId}><time>{displayDateTime(e.at, true)}</time><strong>{e.storeKey??'ระบบ'} · {e.code}</strong><span>{e.phase} · {e.detail}</span></div>)}</div>}
  {cursor&&<button onClick={()=>void logs(true)}>Log ถัดไป</button>}
 </section>;
}
