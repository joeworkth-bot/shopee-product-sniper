import {useEffect,useRef,useState} from 'react';
import type {ContentApi} from './api';
import {useReadResource} from '../read-resources';
import {useDraftGuard} from '../components/WorkspaceMotion';
import {useDrawerBusy} from '../components/WorkspaceChrome';
import {StudioButton,StudioError,errorText} from './StudioPrimitives';
import {productionTime} from './production-model';
import type {ProductionRecovery} from '../../../src/content/production-recovery';

interface PolicyValue {maxRetries:number;failureLimit:number}
type RecoveryStatus=ReturnType<ProductionRecovery['status']>;
export function ProductionRecoverySettings({client,fresh,onSaved,onBusy}:{client:ContentApi;fresh:boolean;onSaved:()=>Promise<void>;onBusy:(busy:boolean)=>void}){
 const resource=useReadResource<RecoveryStatus>(client.api,'/api/v1/content/production-recovery-policy',{core:true}),current=resource.data;
 const [draft,setDraft]=useState<PolicyValue>({maxRetries:1,failureLimit:3}),[dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const revision=useRef<number|null>(null),pending=useRef(false),alive=useRef(true),command=useRef({body:'',key:''});
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 useEffect(()=>{if(current&&!dirty&&(revision.current===null||current.policy.revision>=revision.current)){setDraft({...current.policy.value});revision.current=current.policy.revision;}},[current?.policy.revision,dirty]);
 useEffect(()=>{onBusy(busy);return()=>onBusy(false);},[busy,onBusy]);
 useDraftGuard(dirty);useDrawerBusy(busy);
 const conflict=!!current&&dirty&&revision.current!==current.policy.revision,retriesValid=Number.isInteger(draft.maxRetries)&&draft.maxRetries>=0&&draft.maxRetries<=5,failuresValid=Number.isInteger(draft.failureLimit)&&draft.failureLimit>=1&&draft.failureLimit<=20,valid=retriesValid&&failuresValid,ready=fresh&&resource.ready&&!resource.queryChanged;
 function edit(next:PolicyValue){setDraft(next);setDirty(true);setError('');setMessage('');}
 async function save(){if(pending.current||!current||!ready||!dirty||conflict||!valid)return;pending.current=true;setBusy(true);setError('');setMessage('');const body=JSON.stringify({revision:revision.current,value:draft});if(command.current.body!==body)command.current={body,key:crypto.randomUUID()};
  try{const saved=await client.api.request<RecoveryStatus>('/api/v1/content/production-recovery-policy',{method:'PATCH',body,headers:{'idempotency-key':command.current.key},signal:AbortSignal.timeout(10000)});if(!alive.current)return;resource.setData(saved);revision.current=saved.policy.revision;setDraft({...saved.policy.value});setDirty(false);setMessage('บันทึกแล้ว · ใช้กับงานผลิตถัดไป');await onSaved();}
  catch(e){if(alive.current)setError(errorText(e));}finally{pending.current=false;if(alive.current)setBusy(false);}
 }
 return <section className="settings-section production-recovery-settings" aria-label="ลองผลิตใหม่เมื่องานล้มเหลว"><h3>2. เมื่อครบเวลาแล้วยังไม่ได้ผล</h3><p>เมื่อครบ 10 นาทีแล้วยังไม่พบผลหรือหลักฐาน ระบบจะเก็บคำขอเดิมว่า “ยังไม่ทราบผล” แล้วลองผลิตใหม่ตามจำนวนที่ตั้ง แต่ละครั้งเริ่มรอบตรวจผล 10 นาทีของตัวเอง</p><StudioError message={error||resource.error}/>{!ready&&<p role="status">ยังอ่านนโยบายล่าสุดไม่ได้ · รอข้อมูลก่อนบันทึก</p>}
 <div className="production-recovery-inputs"><label>ลองใหม่ต่อหนึ่งงาน (ครั้ง)<input aria-label="ลองผลิตใหม่สูงสุด (ครั้ง)" type="number" min="0" max="5" step="1" value={Number.isNaN(draft.maxRetries)?'':draft.maxRetries} disabled={!current||busy} aria-invalid={!retriesValid} onChange={e=>edit({...draft,maxRetries:e.target.value===''?Number.NaN:Number(e.target.value)})}/><small>{retriesValid?'เพิ่มจากครั้งแรก · 0 คือไม่ลองใหม่':'กรอกจำนวนเต็ม 0–5'}</small></label><label>หยุดผลิตเมื่อพลาดติดกัน (งาน)<input aria-label="งานผลิตล้มเหลวติดต่อกัน (งาน)" type="number" min="1" max="20" step="1" value={Number.isNaN(draft.failureLimit)?'':draft.failureLimit} disabled={!current||busy} aria-invalid={!failuresValid} onChange={e=>edit({...draft,failureLimit:e.target.value===''?Number.NaN:Number(e.target.value)})}/><small>{failuresValid?'นับรวมทุกโทรศัพท์และช่องตามลำดับคิว':'กรอกจำนวนเต็ม 1–20'}</small></label></div>
 <ol className="production-recovery-rules"><li><strong>ไม่พบผลหรือหลักฐานหลังตรวจครบ</strong><span>ลองผลิตใหม่ตามจำนวนที่ตั้ง โดยสร้าง attempt ใหม่และไม่ส่งคำขอเดิมซ้ำ</span></li><li><strong>ลองใหม่ครบแล้วยังไม่สำเร็จ</strong><span>ข้ามงาน แจ้งใน “งานที่ต้องจัดการ” แล้วผลิตสินค้าถัดไป</span></li><li><strong>ล้มเหลวติดกันครบเกณฑ์</strong><span>ปิดการผลิตอัตโนมัติ รอคุณตรวจสอบ</span></li></ol>
 <div className="production-recovery-notice"><span>ลองใหม่สำเร็จ → ส่งเข้าคลัง ไม่แจ้งเตือน</span><a href="#issues">เปิดงานที่ต้องจัดการ →</a></div>
 <details className="production-recovery-extra"><summary>วิธีนับและรายละเอียดแจ้งเตือน</summary><p>แจ้งวันที่ เวลา ชุดสินค้า โทรศัพท์ บัญชี และสาเหตุ เมื่อข้ามงาน</p><p>การตรวจคำขอเดิมไม่นับเป็นการลองผลิตใหม่ เมื่อครบเวลารอแล้วยังไม่มีผลหรือหลักฐานจึงใช้สิทธิ์ลองใหม่ตามจำนวนที่ตั้ง ผลของ attempt เดิมยังเป็น “ไม่ทราบ” และถูกเก็บตรวจสอบย้อนหลัง ทุก attempt ใหม่ต้องผ่านรอบรอและตรวจผลของตัวเองก่อน หากใช้สิทธิ์ลองใหม่ครบแล้วยังไม่สำเร็จจึงนับหนึ่งงานล้มเหลว การแก้แคปชั่นใช้สิทธิ์ชุดเดียวกันและเก็บวิดีโอเดิม คิวผลิตและลำดับอัปโหลดใช้ค่าที่ตั้งไว้</p></details>
 {current&&<p className="production-recovery-streak">ล้มเหลวติดต่อกัน <strong>{current.consecutiveFailures}</strong> งาน</p>}{current?.stop&&<div className="production-recovery-stop" role="status"><strong>ปิดผลิตคอนเทนต์อัตโนมัติเพื่อรอตรวจสอบ</strong><p>{current.stop.reason}</p>{current.stop.at&&<time dateTime={current.stop.at}>{productionTime(current.stop.at)}</time>}<a href="#issues">ตรวจงานที่ต้องจัดการ →</a></div>}
 {conflict&&<p role="alert">นโยบายเปลี่ยนจากที่อื่น · ฟอร์มยังอยู่ <StudioButton disabled={busy} onClick={()=>{setDraft({...current!.policy.value});revision.current=current!.policy.revision;setDirty(false);}}>อ่านค่าล่าสุด</StudioButton></p>}
 <StudioButton primary disabled={!current||!ready||busy||!dirty||conflict||!valid} onClick={()=>void save()}>{busy?'กำลังบันทึก…':'บันทึกการลองผลิตใหม่เมื่องานล้มเหลว'}</StudioButton>{message&&<p role="status">{message}</p>}</section>;
}
