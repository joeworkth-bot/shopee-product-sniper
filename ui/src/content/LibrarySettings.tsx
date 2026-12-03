import {clearProgress} from '../terminology';
import './settings.css';
import {ComputerStorageSettings} from './ComputerStorageSettings';
import {useEffect,useRef,useState} from 'react';
import {WorkspaceDrawer} from '../components/WorkspaceChrome';
import {useDraftGuard} from '../components/WorkspaceMotion';
import type {AndroidPolicy,UploadOrder} from '../../../src/android/contracts';
import type {ClearOperation,ClearScope} from '../../../src/content/library-clear';
import type {AndroidStatus} from './android-status';
import type {ContentApi} from './api';
import type {LibraryRun} from './LibraryUploadDetail';
import {StudioButton,StudioError,errorText} from './StudioPrimitives';
import {WorkDelayEditor} from './WorkDelayEditor';
import {RecoverySettings} from './RecoverySettings';
import {PhoneStorageSettings} from './PhoneStorageSettings';

export type LibrarySettingsSection='upload'|'recovery'|'storage'|'cleanup';
export interface LibrarySettingsData {
 uploadOrder:{revision:number;value:UploadOrder};
 policy:{revision:number;value:AndroidPolicy};
}
export function LibrarySettings({section,client,data,android,fresh,androidFresh,channel,run,busy,refresh,onClose}:{
 section:LibrarySettingsSection;client:ContentApi;data:LibrarySettingsData|null;android:AndroidStatus|null;
 fresh:boolean;androidFresh:boolean;channel:string;run:LibraryRun;busy:boolean;refresh:()=>Promise<void>;onClose:()=>void;
}){
 const titles={upload:'ตั้งค่าการอัปโหลด',recovery:'กู้คืนการอัปโหลด',storage:'จัดการคลังในโทรศัพท์',cleanup:'จัดการคลังในคอมพิวเตอร์'};
 return <WorkspaceDrawer title={titles[section]} onClose={onClose} busy={busy}><div className="library-settings-content">
  {section==='upload'&&(data?<><section className="settings-section"><h3>เวลาและเพดานส่งคลิป</h3><p>{String(data.policy.value.startHour).padStart(2,'0')}:00–{String(data.policy.value.endHour).padStart(2,'0')}:00 · Asia/Bangkok</p><p>สูงสุด {data.policy.value.dailyLimit} คลิปต่อบัญชีต่อวัน (เพดาน Shopee ไม่เกิน 50 คลิป/บัญชี/วัน) · ใช้เป้าร่วมกับการคัดสินค้า</p><a href="#scan/settings/selection">ปรับเป้าคัดสินค้ารายวันและเพดานส่งต่อบัญชี →</a></section><UploadOrderSettings client={client} current={data.uploadOrder} fresh={fresh} busy={busy} run={run} refresh={refresh}/><section className="settings-section"><h3>เวลาพักระหว่างงาน</h3><WorkDelayEditor client={client} policy={data.policy} fresh={fresh&&!busy} onSaved={refresh}/></section></>:<p role="status">ยังอ่านการตั้งค่าอัปโหลดไม่ได้ · ลองอ่านสถานะล่าสุดก่อนบันทึก</p>)}
  {section==='recovery'&&<RecoverySettings client={client} android={android} fresh={androidFresh} refresh={refresh}/>}
  {section==='storage'&&<PhoneStorageSettings client={client} android={android} fresh={androidFresh} refresh={refresh}/>}
  {section==='cleanup'&&<ComputerStorageSettings client={client} externalBusy={busy}><LibraryCleanup client={client} channel={channel} run={run} busy={busy||!fresh} refresh={refresh}/></ComputerStorageSettings>}
 </div></WorkspaceDrawer>;
}

function UploadOrderSettings({client,current,fresh,busy,run,refresh}:{client:ContentApi;current:{revision:number;value:UploadOrder};fresh:boolean;busy:boolean;run:LibraryRun;refresh:()=>Promise<void>}){
 const [draft,setDraft]=useState(current.value.batchSize===null?'drain':String(current.value.batchSize)),[dirty,setDirty]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const revision=useRef(current.revision),pending=useRef(false),command=useRef({body:'',key:''});
 useEffect(()=>{if(!dirty&&current.revision>=revision.current){setDraft(current.value.batchSize===null?'drain':String(current.value.batchSize));revision.current=current.revision;}},[current.revision,current.value.batchSize,dirty]);
 useDraftGuard(dirty);const conflict=dirty&&revision.current!==current.revision;
 async function save(){if(pending.current||!fresh||busy||!dirty||conflict)return;pending.current=true;setError('');setMessage('');const body={revision:revision.current,value:{batchSize:draft==='drain'?null:Number(draft)}};const encoded=JSON.stringify(body);if(command.current.body!==encoded)command.current={body:encoded,key:crypto.randomUUID()};try{await run(async()=>{const result=await client.patch<typeof current>('/android/upload-order',body,command.current.key);revision.current=result.revision;setDirty(false);setMessage('บันทึกลำดับแล้ว · ใช้กับงานถัดไป');await refresh();});}catch(e){setError(errorText(e));}finally{pending.current=false;}}
 return <section className="settings-section"><h3>ลำดับการอัปโหลด</h3><label>รูปแบบอัปโหลด<select aria-label="รูปแบบอัปโหลด" disabled={busy||!fresh} value={draft} onChange={e=>{setDraft(e.target.value);setDirty(true);setMessage('');}}><option value="drain">หมดช่องแล้วเปลี่ยน</option>{[5,10,15,20,25,30,35,40,45,50].map(n=><option key={n} value={n}>ช่องละ {n} คลิปแล้วเปลี่ยน</option>)}</select></label><p className="settings-muted">เปลี่ยนเฉพาะงานถัดไป งานที่เริ่มแล้วและสวิตช์อัตโนมัติใช้ค่าเดิม</p>{conflict&&<p role="alert">มีการตั้งค่าฉบับใหม่ · ข้อความที่กำลังแก้ยังอยู่ <StudioButton onClick={()=>{revision.current=current.revision;setDraft(current.value.batchSize===null?'drain':String(current.value.batchSize));setDirty(false);}}>อ่านค่าล่าสุดแทนฟอร์มนี้</StudioButton></p>}<StudioButton primary disabled={busy||!fresh||!dirty||conflict} onClick={()=>void save()}>บันทึกลำดับอัปโหลด</StudioButton><StudioError message={error}/>{message&&<p role="status">{message}</p>}</section>;
}

function LibraryCleanup({client,channel,run,busy,refresh}:{client:ContentApi;channel:string;run:LibraryRun;busy:boolean;refresh:()=>Promise<void>}){
 const [scope,setScope]=useState('published'),[preview,setPreview]=useState<{scope:ClearScope;token:string;count:number;clearable:number;bytes:number;pending:unknown[]}|null>(null),[operation,setOperation]=useState<ClearOperation|null>(null);
 useEffect(()=>setPreview(null),[channel,scope]);
 return <section className="library-cleanup" aria-label="ลบไฟล์คลิปที่ไม่ใช้แล้ว"><p>ลบไฟล์ต้นทางและสำเนาที่ผ่านเงื่อนไข · เรียกคืนผ่านระบบนี้ไม่ได้ · เก็บประวัติและทะเบียนกันซ้ำ · งานกำลังส่งและงานที่ยังไม่ทราบผลต้องรอตรวจ</p><label>ขอบเขต<select value={scope} disabled={busy} onChange={e=>setScope(e.target.value)}><option value="published">ไฟล์คลิปที่มีหลักฐานรับคำสั่งส่งหรือเผยแพร่แล้ว</option><option value="channel">ช่องที่เลือก</option><option value="all">ไฟล์คลิปทุกสถานะที่ผ่านเงื่อนไขลบได้</option></select></label><StudioButton disabled={busy||scope==='channel'&&!channel} onClick={()=>void run(async()=>setPreview(await client.post('/library/clear-preview',scope==='published'?{publishedOnly:true}:scope==='channel'?{channelId:channel}:{})))}>ตรวจรายการก่อนลบไฟล์</StudioButton>{preview&&<div role="region" aria-label="รายการไฟล์ที่จะลบ"><p>{preview.count} งาน · ลบไฟล์ได้ {preview.clearable} งาน · รอ {preview.pending.length} · ขนาดไฟล์ต้นทางประมาณ {(preview.bytes/1024/1024).toFixed(1)} MB (ไม่รวมสำเนาทั้งหมด)</p><div className="cs-actions"><StudioButton disabled={busy} onClick={()=>setPreview(null)}>ยกเลิก</StudioButton><StudioButton disabled={busy||preview.clearable===0} onClick={()=>void run(async()=>{setOperation(await client.post('/library/clear',{scope:preview.scope,token:preview.token},crypto.randomUUID()));setPreview(null);await refresh();})}>ยืนยันลบไฟล์ที่ลบได้</StudioButton></div></div>}{operation&&<p role="status">{clearProgress(operation)} <StudioButton disabled={busy} onClick={()=>void run(async()=>{setOperation(await client.get('/library/clear-operations/'+operation.id));await refresh();})}>อ่านความคืบหน้า</StudioButton></p>}</section>;
}
