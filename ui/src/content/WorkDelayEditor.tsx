import {useEffect,useRef,useState} from "react";
import type {ContentApi} from "./api";
import {StudioButton,StudioError,errorText} from "./StudioPrimitives";
import {useDraftGuard} from "../components/WorkspaceMotion";
import {useDrawerBusy} from "../components/WorkspaceChrome";
import {WORK_DELAY_PRESETS,type WorkDelayPreset} from "../../../src/android/work-delay";
import type {AndroidPolicy} from "../../../src/android/contracts";
export function WorkDelayEditor({client,policy,fresh=true,onSaved}:{client:ContentApi;policy:{revision:number;value:AndroidPolicy};fresh?:boolean;onSaved:(value:{revision:number;value:AndroidPolicy})=>void|Promise<void>}){
 const presetFor=(value:AndroidPolicy)=>Object.entries(WORK_DELAY_PRESETS).find(([,p])=>p.minDelaySeconds===value.minDelaySeconds&&p.maxDelaySeconds===value.maxDelaySeconds)?.[0]??'custom';
 const [preset,setPreset]=useState(()=>presetFor(policy.value)),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState(''),[dirty,setDirty]=useState(false);
 const revision=useRef(policy.revision),saving=useRef(false);const conflict=dirty&&revision.current!==policy.revision;
 useDraftGuard(dirty);useDrawerBusy(busy);
 useEffect(()=>{if(!dirty&&policy.revision>=revision.current){setPreset(presetFor(policy.value));revision.current=policy.revision;}},[policy.revision,dirty]);
 async function save(){if(saving.current||!fresh||conflict||preset==='custom')return;saving.current=true;setBusy(true);setError('');setMessage('');try{
  const saved=await client.patch<{revision:number;value:AndroidPolicy}>('/android/work-delay',{revision:revision.current,preset:preset as WorkDelayPreset},crypto.randomUUID());
  revision.current=saved.revision;setDirty(false);await onSaved(saved);setMessage('บันทึกเวลาพักแล้ว · ใช้กับงานถัดไป');
 }catch(e){setError(errorText(e));}finally{saving.current=false;setBusy(false);}}
 return <div className="work-delay-editor"><label>เวลาพักต่องาน<select aria-label="เวลาพักต่องาน" disabled={busy||!fresh} value={preset} onChange={e=>{setPreset(e.target.value);setDirty(true);setMessage('');}}>{preset==='custom'&&<option value="custom">ค่าปัจจุบัน {policy.value.minDelaySeconds/60}–{policy.value.maxDelaySeconds/60} นาที</option>}{Object.entries(WORK_DELAY_PRESETS).map(([id,p])=><option key={id} value={id}>{p.label}</option>)}</select></label><StudioButton disabled={busy||!fresh||!dirty||conflict||preset==='custom'} onClick={()=>void save()}>{busy?'กำลังบันทึก…':'บันทึกเวลาพัก'}</StudioButton>{conflict&&<span role="alert">ค่าต้นทางเปลี่ยนแล้ว <StudioButton disabled={busy} onClick={()=>{setDirty(false);revision.current=policy.revision;setPreset(presetFor(policy.value));}}>อ่านค่าล่าสุด</StudioButton></span>}<small>สุ่มพักแยกต่อเครื่อง · งานที่เริ่มพักแล้วใช้เวลาเดิม</small><StudioError message={error}/>{message&&<span role="status">{message}</span>}</div>;
}
