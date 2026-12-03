import {displayTime} from '../display-time.js';
import {useEffect,useId,useRef,useState,type ReactNode} from 'react';
import type {ContentApi} from '../content/api';
import type {AndroidStatus} from '../content/android-status';
import {DeviceIcon} from '../content/DeviceAccountList';
import type {SetupDiagnostics} from '../../../src/android/setup-diagnostics';
import {phoneReadinessRows,phoneReadinessSummary} from './phone-readiness-model';
import './phone-readiness.css';
import {readResource,useReadResource} from '../read-resources';

export function PhoneReadinessStrip({client,status,statusError,refresh,renderPhones}:{client:ContentApi|null;status:AndroidStatus|null;statusError:string|null;refresh:()=>Promise<void>;renderPhones?:(chip:(serial:string)=>ReactNode,refreshButton:ReactNode)=>ReactNode}){
 const [diagnostics,setDiagnostics]=useState<{client:ContentApi;value:SetupDiagnostics}|null>(null),[diagnosticError,setDiagnosticError]=useState<string|null>(null),[checking,setChecking]=useState(false),[refreshing,setRefreshing]=useState(false),[selected,setSelected]=useState<string|null>(null);
 const selectedRef=useRef(selected);selectedRef.current=selected;
 const diagnosticRead=useReadResource<SetupDiagnostics>(client?.api??null,'/api/v1/content/android/system/diagnostics',{enabled:!!selected&&!!status?.devices.length});
 const readRef=useRef<((force?:boolean)=>Promise<void>)|null>(null),regionId=useId(),hasDevices=!!status?.devices.length;
 useEffect(()=>{setDiagnostics(client&&diagnosticRead.data?{client,value:diagnosticRead.data}:null);setDiagnosticError(diagnosticRead.error||null);setChecking(diagnosticRead.loading);},[client,diagnosticRead.data,diagnosticRead.error,diagnosticRead.loading]);
 readRef.current=async()=>{if(!client)return;const resource=readResource<SetupDiagnostics>(client.api,'/api/v1/content/android/system/diagnostics'),release=resource.subscribe(()=>{});try{await resource.refresh();const current=resource.snapshot();setDiagnostics(current.data?{client,value:current.data}:null);setDiagnosticError(current.error||null);}finally{release();}};
 const rows=phoneReadinessRows(status,diagnostics?.client===client?diagnostics.value:null,Date.now(),statusError,diagnosticError),summary=phoneReadinessSummary(rows,!!status,statusError),chosen=rows.find(r=>r.serial===selected);
 const checked=(at:string|null)=>at&&Number.isFinite(Date.parse(at))?displayTime(at, true):'ยังไม่มีผลตรวจ';
 async function recheck(){if(refreshing)return;setRefreshing(true);try{await Promise.allSettled([refresh(),readRef.current?.(true)??Promise.resolve()]);}finally{setRefreshing(false);}}
 const chip=(serial:string)=>{const row=rows.find(r=>r.serial===serial);if(!row)return null;return <button type="button" className={'phone-readiness-chip '+(selected===row.serial?'selected':'')} key={row.serial} aria-label={row.name+' · '+row.connection+' · '+row.readiness+' · ดูรายละเอียด'} aria-expanded={selected===row.serial} aria-controls={regionId} onClick={()=>{const opening=selected!==row.serial;setSelected(opening?row.serial:null);if(opening)void readRef.current?.();}}><strong>{row.name}</strong><span className={'phone-readiness-label '+row.connectionTone}><DeviceIcon name="usb"/>{row.connection}</span><span className={'phone-readiness-label '+row.readinessTone}><i aria-hidden="true"/>{row.readiness}</span><DeviceIcon name="down"/></button>;};
 const refreshButton=client&&<button type="button" className="phone-readiness-refresh" disabled={refreshing||checking} onClick={()=>void recheck()}>{refreshing?'กำลังอ่าน…':'อ่านสถานะใหม่'}</button>;
 return <section className={'phone-readiness-strip'+(renderPhones?' phone-readiness-integrated':'')} aria-label="สถานะโทรศัพท์">
  {renderPhones?renderPhones(chip,refreshButton):<div className="phone-readiness-row"><span className="phone-readiness-summary" role="status" aria-atomic="true"><DeviceIcon name="phone"/>{!client?'รอเชื่อมต่อ Local API':!status&&!statusError?'กำลังอ่านสถานะโทรศัพท์…':summary}</span>
   <div className="phone-readiness-phones">{rows.map(row=>chip(row.serial))}</div>
   {refreshButton}
  </div>}
  <div id={regionId} hidden={!chosen} className="phone-readiness-detail">{chosen&&<>
   <div className="phone-readiness-detail-heading"><h2>{chosen.name}</h2><button type="button" aria-label="ปิดรายละเอียดโทรศัพท์" onClick={()=>{setSelected(null);document.querySelector<HTMLButtonElement>('.phone-readiness-chip.selected')?.focus();}}><DeviceIcon name="close"/></button></div>
   <p className={'phone-readiness-reason '+chosen.readinessTone}>{chosen.reason}</p>
   <dl><div><dt>การเชื่อมต่อ USB</dt><dd>{chosen.connection}{chosen.connected===null&&chosen.lastConnection&&<> · ผลเดิม: {chosen.lastConnection}</>}</dd></div><div><dt>ตรวจ USB ล่าสุด</dt><dd>{checked(chosen.checkedAt)}{chosen.checkedAt?' ICT':''}</dd></div><div><dt>บริการควบคุม</dt><dd>{chosen.service}{diagnostics?.client===client&&<small>ตรวจ {checked(diagnostics.value.checkedAt)} ICT</small>}</dd></div><div><dt>บัญชีและช่อง</dt><dd>{chosen.accounts}</dd></div><div><dt>กฎรับงาน</dt><dd>{chosen.policy}</dd></div>{chosen.cooldown&&<div><dt>ครบเวลาพัก</dt><dd>{chosen.cooldown} ICT</dd></div>}</dl>
   <p className="phone-readiness-next"><DeviceIcon name="info"/>{chosen.next}</p><p className="phone-readiness-scope">ความพร้อมเครื่องตามผลตรวจล่าสุด · ระบบตรวจบัญชี คลิป สินค้า โควตา และกฎคิวก่อนส่งทุกครั้ง</p>
   <div className="phone-readiness-links"><a href="#devices">เปิดโทรศัพท์และช่อง →</a><a href="#settings/android">ตรวจบริการในตั้งค่าระบบ →</a></div>
  </>}</div>
 </section>;
}
