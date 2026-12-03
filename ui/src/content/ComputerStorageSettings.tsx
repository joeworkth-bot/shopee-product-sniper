import {useEffect,useRef,useState,type ReactNode} from 'react';
import type {LibraryRetentionPolicy} from '../../../src/content/library-retention';
import type {ContentApi} from './api';
import {useReadResource} from '../read-resources';
import {useDraftGuard} from '../components/WorkspaceMotion';
import {useDrawerBusy} from '../components/WorkspaceChrome';
import {ThemeSwitch} from '../components/ThemeSwitch';
import {StudioButton,StudioError,errorText} from './StudioPrimitives';

export function ComputerStorageSettings({client,children,externalBusy=false}:{client:ContentApi;children:ReactNode;externalBusy?:boolean}){
 const read=useReadResource<LibraryRetentionPolicy>(client.api,'/api/v1/content/library/retention-policy'),current=read.data;
 const [enabled,setEnabled]=useState(false),[days,setDays]=useState('7'),[dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const revision=useRef(0),pending=useRef(false),alive=useRef(true),command=useRef({body:'',key:''});
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 useEffect(()=>{if(current&&!dirty){revision.current=current.revision;setEnabled(current.value.enabled);setDays(String(current.value.keepDays));}},[current,dirty]);
 useDraftGuard(dirty);useDrawerBusy(busy);
 const locked=busy||externalBusy;
 const conflict=dirty&&!!current&&current.revision!==revision.current,valid=/^\d+$/.test(days)&&Number(days)>=1&&Number(days)<=90;
 async function save(){
  if(pending.current||externalBusy||!read.ready||!current||!dirty||!valid||conflict)return;
  pending.current=true;setBusy(true);setError('');setNotice('');
  const body={revision:revision.current,value:{enabled,keepDays:Number(days)}},encoded=JSON.stringify(body);
  if(command.current.body!==encoded)command.current={body:encoded,key:crypto.randomUUID()};
  try{const result=await client.patch<LibraryRetentionPolicy>('/library/retention-policy',body,command.current.key);
   if(alive.current){revision.current=result.revision;read.setData(result);setDirty(false);setNotice(result.value.enabled?'บันทึกแล้ว · ระบบจะล้างคลิปที่ครบอายุในรอบตรวจถัดไป':'บันทึกแล้ว · ปิดการล้างคลิปอัตโนมัติ');}
  }catch(e){if(alive.current){setError(errorText(e));void read.refresh();}}finally{pending.current=false;if(alive.current)setBusy(false);}
 }
 return <section className="settings-section phone-storage-settings computer-storage-settings" aria-label="คลังในคอมพิวเตอร์">
  <h3>คลังในคอมพิวเตอร์</h3>
  <label className="settings-toggle-row"><div><strong>ลบไฟล์ในคอมพิวเตอร์เมื่อครบวันที่กำหนดหลังรับคำสั่งส่ง</strong><span>เก็บคลิปไว้ตามจำนวนวันที่กำหนด แล้วล้างไฟล์ต้นทางและสำเนาพร้อมส่ง · เก็บประวัติและทะเบียนกันซ้ำ</span></div><ThemeSwitch label="ลบไฟล์ในคอมพิวเตอร์เมื่อครบวันที่กำหนดหลังรับคำสั่งส่ง" checked={current?enabled:undefined} disabled={!read.ready||locked} onClick={()=>{setEnabled(!enabled);setDirty(true);setNotice('');}}/></label>
  <label>เก็บไฟล์หลังรับคำสั่งส่ง (วัน)<input type="number" min="1" max="90" step="1" value={days} disabled={!read.ready||busy} onChange={e=>{setDays(e.target.value);setDirty(true);setNotice('');}}/></label>
  {!valid&&<p role="alert">ระบุจำนวนเต็ม 1–90 วัน</p>}
  <p className="settings-muted">ใช้กับคลิปที่ส่งแล้วทั้งเก่าและใหม่หลังเปิดและบันทึก · ตรวจทุก 1 นาที · คลิปรอส่ง งานไม่ทราบผล และงานรอล้างสำเนามือถือจะยังเก็บไว้</p>
  {conflict&&<p role="alert">มีการตั้งค่าฉบับใหม่ · ข้อความที่กำลังแก้ยังอยู่ <StudioButton disabled={locked} onClick={()=>{if(current){revision.current=current.revision;setEnabled(current.value.enabled);setDays(String(current.value.keepDays));}setDirty(false);setError('');}}>อ่านค่าล่าสุดแทนฟอร์มนี้</StudioButton></p>}
  <StudioError message={error||read.error}/>{!read.ready&&<StudioButton disabled={read.loading||locked} onClick={()=>void read.refresh()}>อ่านการตั้งค่าคลังใหม่</StudioButton>}
  <StudioButton disabled={locked||!read.ready||!dirty||!valid||!!conflict} onClick={()=>void save()}>บันทึกการล้างคลิปอัตโนมัติ</StudioButton>
  {notice&&<p role="status">{notice}</p>}
  <div className="phone-gallery-clear"><h4>ลบไฟล์วิดีโอในคอมพิวเตอร์ด้วยตนเอง</h4><p>ตรวจรายการก่อนยืนยันล้าง · ลบไฟล์แล้วเรียกคืนผ่านระบบนี้ไม่ได้</p><fieldset className="computer-storage-manual" disabled={busy}>{children}</fieldset></div>
 </section>;
}
