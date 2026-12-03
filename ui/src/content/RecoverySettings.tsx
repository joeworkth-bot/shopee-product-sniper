import {ErrorNotice} from '../ErrorNotice';
import {useDrawerBusy} from '../components/WorkspaceChrome';
import {useEffect,useRef,useState} from 'react';
import type {RecoveryPolicy} from '../../../src/android/recovery';
import type {AndroidStatus} from './android-status';
import type {ContentApi} from './api';
import {ThemeSwitch} from '../components/ThemeSwitch';
import {useDraftGuard} from '../components/WorkspaceMotion';
import {StudioButton,StudioError,errorText} from './StudioPrimitives';

const flow=[
 ['ตรวจความพร้อม','ตรวจเครื่อง บัญชี คลิป และคิวก่อนเริ่มทุกครั้ง'],
 ['สั่งอัปโหลด','เมื่อมีหลักฐานรับคำสั่งแล้ว นับเป็นอัปโหลดสำเร็จ'],
 ['ตรวจหลักฐาน','ถ้ายังไม่มีสถานะอัปโหลดสำเร็จ ให้ถือว่าครั้งนี้ล้มเหลว'],
 ['รายงานและเริ่มแอปใหม่','เก็บหลักฐานหน้าจอที่ค้าง แล้วปิดและเปิด Shopee ใหม่โดยไม่เก็บงานค้างในแอป'],
 ['ลองใหม่','ใช้จำนวนครั้งที่ตั้ง และตรวจความพร้อมใหม่ทุกครั้ง'],
 ['ไปงานถัดไป','ครบแล้วยังไม่สำเร็จ จึงนับสินค้าล้มเหลวและเดินคิวต่อ'],
 ['พักเฉพาะเครื่อง','ล้มเหลวติดต่อกันครบเกณฑ์ จึงพักโทรศัพท์เครื่องนั้น'],
] as const;

export function RecoverySettings({client,android,fresh,refresh}:{client:ContentApi;android:AndroidStatus|null;fresh:boolean;refresh:()=>Promise<void>}){
 const current=android?.recovery?.policy,[draft,setDraft]=useState<RecoveryPolicy>({enabled:false,maxRetries:1,consecutiveProductFailureLimit:3}),[dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const revision=useRef<number|null>(null),running=useRef(false),inspectionCommands=useRef(new Map<string,string>());
 useEffect(()=>{if(current&&!dirty&&(revision.current===null||current.revision>=revision.current)){setDraft({...current.value});revision.current=current.revision;}},[current?.revision,dirty]);
 useDraftGuard(dirty);const conflict=dirty&&current?.revision!==revision.current;
 const edit=(value:RecoveryPolicy)=>{setDraft(value);setDirty(true);setMessage('');};
 const retriesValid=Number.isInteger(draft.maxRetries)&&draft.maxRetries>=1&&draft.maxRetries<=5,failuresValid=Number.isInteger(draft.consecutiveProductFailureLimit)&&draft.consecutiveProductFailureLimit>=1&&draft.consecutiveProductFailureLimit<=20,valid=retriesValid&&failuresValid;
 async function save(){if(running.current||!current||!fresh||conflict||!valid)return;running.current=true;setBusy(true);setError('');setMessage('');
  try{const result=await client.patch<{revision:number;value:RecoveryPolicy}>('/android/recovery-policy',{revision:revision.current,value:draft},crypto.randomUUID());revision.current=result.revision;setDirty(false);setDraft(result.value);setMessage('บันทึกนโยบายแล้ว · ใช้กับการลองใหม่รอบถัดไป');try{await refresh();}catch{setError('บันทึกแล้ว แต่ยังอ่านสถานะล่าสุดไม่ได้');}}
  catch(e){setError(errorText(e));}finally{running.current=false;setBusy(false);}
 }
 async function resume(serial:string){if(running.current||!android||!fresh)return;const held=android.recovery?.phones.find(p=>p.serial===serial),device=android.devices.find(d=>d.value.serial===serial);if(!held||!device)return;
  running.current=true;setBusy(true);setError('');try{
   setMessage('กำลังตรวจเครื่องและบัญชีใหม่ก่อนอัปโหลดต่อ…');
   type Inspection={id:string;state:string;error:string|null};
   let commandId=inspectionCommands.current.get(serial);if(!commandId){commandId=crypto.randomUUID();inspectionCommands.current.set(serial,commandId);}
   let inspection=await client.post<Inspection>('/android/devices/'+encodeURIComponent(serial)+'/inspect',{resumeUpload:true},commandId);
   const deadline=Date.now()+120000;while(inspection.state==='RUNNING'&&Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,1000));inspection=await client.get<Inspection>('/android/operations/'+encodeURIComponent(inspection.id));}
   if(inspection.state==='NEEDS_ACTION'){inspectionCommands.current.delete(serial);throw Error(inspection.error??'ตรวจเครื่องไม่สำเร็จ');}
   if(inspection.state!=='COMPLETE')throw Error('ยังตรวจเครื่องไม่เสร็จ · กดอีกครั้งเพื่อตรวจคำสั่งเดิม');
   inspectionCommands.current.delete(serial);
   const latest=await client.get<AndroidStatus>('/android'),freshHeld=latest.recovery?.phones.find(p=>p.serial===serial),freshDevice=latest.devices.find(d=>d.value.serial===serial);
   if(!freshHeld?.held||!freshDevice)throw Error('สถานะพักเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');
   const result=await client.post<{deviceResumed:boolean}>('/android/recovery/'+encodeURIComponent(serial)+'/resume',{revision:freshHeld.revision,deviceRevision:freshDevice.revision,checked:true},crypto.randomUUID());setMessage(result.deviceResumed?'เปิดอัปโหลดต่อให้ '+device.value.name+' แล้ว · เครื่องจะรับคิวถัดไปอัตโนมัติ':'ล้างเกณฑ์ล้มเหลวแล้ว · เครื่องยังพักตามคำสั่งที่ตั้งด้วยตนเอง');await refresh();}catch(e){setError(errorText(e));}finally{running.current=false;setBusy(false);}
 }
 async function toggleDevice(serial:string){if(running.current||!android||!fresh)return;const device=android.devices.find(d=>d.value.serial===serial),held=android.recovery?.phones.find(p=>p.serial===serial&&p.held);if(!device)return;if(held){await resume(serial);return;}
  const blocked=device.value.paused?android.queue.filter(item=>item.serial===serial&&item.state==='BLOCKED'&&!item.attemptId):[];
  if(blocked.length>1){setMessage('');setError('มีงานรอตรวจมากกว่าหนึ่งงาน · เลือกงานที่ต้องการจากคลังอัปโหลดเพื่อป้องกันส่งซ้ำ');return;}
  running.current=true;setBusy(true);setError('');setMessage('');try{if(device.value.paused&&blocked.length===1){const item=blocked[0]!,result=await client.post<{resumedDevice?:boolean;uploadEnabled?:boolean}>('/android/queue/'+encodeURIComponent(item.packageId)+'/revalidate',{expectedUpdatedAt:item.updatedAt,resumeInterrupted:true},crypto.randomUUID());setMessage(result.resumedDevice?result.uploadEnabled?'ตรวจแล้ว · นำงานกลับเข้าคิวและให้ '+device.value.name+' ทำต่อแล้ว':'ตรวจแล้ว · นำงานกลับเข้าคิวและปลดพัก '+device.value.name+' แล้ว · รอเปิดระบบอัปโหลด':'นำงานกลับเข้าคิวแล้ว · เครื่องจะทำต่อเมื่อพร้อม');}else{const paused=!device.value.paused;await client.post('/android/devices',{revision:device.revision,device:{...device.value,paused}},crypto.randomUUID());setMessage(paused?'พัก '+device.value.name+' แล้ว · งานใหม่จะไม่เริ่มจนกว่าจะกดทำต่อ':'ให้ '+device.value.name+' ทำงานต่อแล้ว · ระบบจะรับคิวเอง');}await refresh();}catch(e){setError(errorText(e));}finally{running.current=false;setBusy(false);}
 }
 useDrawerBusy(busy);
 const limit=current?.value.consecutiveProductFailureLimit??draft.consecutiveProductFailureLimit;
 return <section className="settings-section recovery-settings" aria-label="กู้คืนการอัปโหลด">
  <div className="recovery-title"><div><h3>Flow กู้คืนอัตโนมัติ</h3><p>กฎเดียวสำหรับโทรศัพท์ทุกเครื่องที่มีอยู่และที่จะเพิ่มในอนาคต</p></div><ThemeSwitch label="เปิดระบบกู้คืนการอัปโหลด" checked={current?draft.enabled:undefined} disabled={!current||busy||!fresh} onClick={()=>edit({...draft,enabled:!draft.enabled})}/></div>
  <div className="recovery-success-rule"><strong>รับคำสั่งอัปโหลดแล้ว = อัปโหลดสำเร็จ</strong><span>เป็นหลักฐานสำเร็จของระบบอัปโหลด ไม่ใช่การยืนยันว่าเผยแพร่สู่สาธารณะแล้ว</span></div>
  <div className="settings-callout">{!current?'กำลังอ่านนโยบายกู้คืน…':draft.enabled?'เปิดอยู่ · ยังไม่ขึ้นอัปโหลดสำเร็จ = ล้มเหลวและเข้าสู่ Flow ลองใหม่':'ปิดอยู่ · พบปัญหาแล้วพักเครื่องเพื่อให้ตรวจสอบ'}</div>
  <ol className="recovery-flow" aria-label="ลำดับกู้คืน">{flow.map(([title,detail])=><li key={title}><strong>{title}</strong><span>{detail}</span></li>)}</ol>
  <div className="recovery-inputs"><div><label htmlFor="recovery-retries">ลองใหม่สูงสุด (ครั้ง)</label><input id="recovery-retries" type="number" min="1" max="5" step="1" value={draft.maxRetries} aria-invalid={!retriesValid} aria-describedby="recovery-retries-hint" disabled={!current||busy||!fresh} onChange={e=>edit({...draft,maxRetries:Number(e.target.value)})}/><small id="recovery-retries-hint" className={retriesValid?'field-hint':'field-hint field-error'} aria-live="polite">{retriesValid?'ลองเพิ่มจากครั้งแรก 1–5 ครั้ง สำหรับทุกงานที่ยังไม่มีหลักฐานอัปโหลดสำเร็จ':'กรอกจำนวนเต็มระหว่าง 1–5 ครั้ง'}</small></div><div><label htmlFor="recovery-failures">สินค้าอัปโหลดไม่สำเร็จติดต่อกันต่อเครื่อง (รายการ)</label><input id="recovery-failures" type="number" min="1" max="20" step="1" value={draft.consecutiveProductFailureLimit} aria-invalid={!failuresValid} aria-describedby="recovery-failures-hint" disabled={!current||busy||!fresh} onChange={e=>edit({...draft,consecutiveProductFailureLimit:Number(e.target.value)})}/><small id="recovery-failures-hint" className={failuresValid?'field-hint':'field-hint field-error'} aria-live="polite">{failuresValid?'จำนวนเต็ม 1–20 สินค้าที่ไม่ซ้ำต่อโทรศัพท์':'กรอกจำนวนเต็มระหว่าง 1–20 ชิ้น'}</small></div></div>
  <div className="recovery-device-grid" aria-label="ควบคุมการทำงานโทรศัพท์">{android?.devices.map(device=>{const state=android.recovery?.phones.find(p=>p.serial===device.value.serial),held=state?.held===true,resumeHeld=held,attempt=state?.attempt;return <article className={'recovery-device-card'+(held?' is-held':'')} key={device.value.serial}><div className="recovery-device-head"><div><strong>{device.value.name}</strong><small>{device.value.serial}</small></div><span className="recovery-device-state">{resumeHeld?'พักครบเกณฑ์':device.value.paused?'พักด้วยตนเอง':device.busy?'กำลังอัปโหลด':'พร้อมรับคิว'}</span></div><div role="status" aria-atomic="true" aria-label={'สถานะกู้คืน · '+device.value.name}>{attempt&&<p>ลองใหม่ {attempt.retries}/{attempt.maxRetries} ครั้ง · {attempt.disposition==='retrying'?'กำลังกู้คืนก่อนลองใหม่':attempt.disposition==='skipped'?'ข้ามงานนี้แล้ว · รอส่งงานถัดไปตามคิว':attempt.disposition==='complete'?'อัปโหลดสำเร็จ':'พักรับงานอัปโหลด · รอตรวจเครื่องนี้'}</p>}<p>ผิดพลาดสะสม {state?.failedProducts.length??0}/{limit} สินค้า{held?' · ครบเกณฑ์พักเครื่อง':''}</p>{attempt?.disposition==='manual'&&attempt.error&&<small><ErrorNotice message={attempt.error}/></small>}</div><StudioButton primary={resumeHeld} disabled={busy||!fresh||(device.value.paused||resumeHeld)&&device.busy} aria-label={(resumeHeld?'อัปโหลดต่อ ':device.value.paused?'ทำต่อ ':'พัก ')+device.value.name} onClick={()=>void toggleDevice(device.value.serial)}>{resumeHeld?'อัปโหลดต่อ':device.value.paused?'ตรวจแล้วทำต่อ':'พักเครื่อง'}</StudioButton></article>;})}</div>
  <small>เมื่อสินค้าสำเร็จจะรีเซ็ตจำนวนล้มเหลวของเครื่องนั้น · เครื่องอื่นและการผลิตไม่ถูกหยุดตาม</small>
  {conflict&&<div className="settings-callout warning" role="alert">มีการตั้งค่าฉบับใหม่ · ข้อความที่กำลังแก้ยังอยู่ <StudioButton onClick={()=>{setDirty(false);setDraft({...current!.value});revision.current=current!.revision;}}>อ่านค่าล่าสุดแทนฟอร์มนี้</StudioButton></div>}
  <div className="recovery-save"><small>ตั้งค่าล่วงหน้าได้ขณะปิดใช้งาน</small><StudioButton primary disabled={!current||!fresh||busy||!dirty||conflict||!valid} onClick={()=>void save()}>{busy?'กำลังบันทึก…':'บันทึกนโยบาย'}</StudioButton></div><StudioError message={error}/>{message&&<p role="status">{message}</p>}
 </section>;
}
