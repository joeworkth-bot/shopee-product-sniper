import {useRef,useState} from 'react';
import {WorkspaceDrawer} from '../components/WorkspaceChrome';
import {StudioButton,StudioError,errorText} from './StudioPrimitives';
import type {ContentApi} from './api';
import type {ProductionFilters} from './ProductionBoard';
import type {ProductionRequeuePreview,ProductionRequeueResult} from '../../../src/content/production-requeue';
export function ProductionRequeue({client,filters,disabled,onChanged}:{client:ContentApi;filters:ProductionFilters;disabled:boolean;onChanged:()=>void}){
 const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[preview,setPreview]=useState<ProductionRequeuePreview|null>(null),[result,setResult]=useState<ProductionRequeueResult|null>(null),[error,setError]=useState('');
 const pending=useRef(false),attempt=useRef<{key:string;body:unknown}|null>(null);
 async function inspect(){if(pending.current)return;pending.current=true;setBusy(true);setOpen(true);setPreview(null);setResult(null);setError('');attempt.current=null;try{const {page,dayEnd,...rest}=filters;const body={filters:{...Object.fromEntries(Object.entries(rest).filter(([,value])=>value!=='')),...(filters.day!=='all'?{dateFrom:filters.day,dateTo:dayEnd??filters.day}:{})}};setPreview(await client.post<ProductionRequeuePreview>('/production-workspace/requeue-preview',body));}catch(e){setError(errorText(e));}finally{pending.current=false;setBusy(false);}}
 async function confirm(){if(!preview||pending.current||result)return;pending.current=true;setBusy(true);setError('');attempt.current??={key:crypto.randomUUID(),body:{filters:preview.filters,token:preview.token,entries:preview.eligible}};try{setResult(await client.post<ProductionRequeueResult>('/production-workspace/requeue-all',attempt.current.body,attempt.current.key));onChanged();}catch(e){setError(errorText(e));}finally{pending.current=false;setBusy(false);}}
 const jobLink=(id:string,title:string)=><a href={'#production/job/'+encodeURIComponent(id)} onClick={()=>setOpen(false)}>{title}</a>;
 return <><StudioButton disabled={disabled||busy} onClick={()=>void inspect()}>ตรวจรายการที่นำกลับเข้าคิวได้</StudioButton>{open&&<WorkspaceDrawer title="ตรวจงานผลิตที่นำกลับเข้าคิวได้" busy={busy} onClose={()=>setOpen(false)}><div className="library-upload-detail">
 {busy&&!preview&&<p role="status">กำลังตรวจงานตามตัวกรองทุกหน้า…</p>}<StudioError message={error}/>
 {preview&&<><p role="status">ตรงตัวกรองทุกหน้า {preview.total} รายการ · นำกลับได้ {preview.eligible.length} · ทำไม่ได้ {preview.rejected.length}</p><p>สร้างงานผลิตรุ่นใหม่เฉพาะช่องเดิม ใช้ Prompt และรูปอ้างอิงของงานเดิม เก็บประวัติเดิม และเข้าคิวตามลำดับ</p>
 {preview.eligible.length>0&&<details open><summary>รายการที่นำกลับได้ ({preview.eligible.length})</summary><ul>{preview.eligible.map(entry=><li key={entry.jobId}>{jobLink(entry.jobId,entry.title)} · {entry.channelName}</li>)}</ul></details>}
 {preview.rejected.length>0&&<details open><summary>รายการที่ทำไม่ได้ ({preview.rejected.length})</summary><ul>{preview.rejected.map(entry=><li key={entry.jobId}>{jobLink(entry.jobId,entry.title)} · {entry.reason}</li>)}</ul></details>}
 {result?<><p role="status">นำกลับคิวแล้ว {result.succeeded.length} รายการ · ไม่สำเร็จ {result.rejected.length} รายการ</p>{!result.productionEnabled&&<p className="studio-notice">กลับเข้าคิวแล้ว · รอเปิดระบบผลิต</p>}{result.rejected.length>0&&<ul>{result.rejected.map(entry=><li key={entry.jobId}>{jobLink(entry.jobId,entry.title)} · {entry.reason}</li>)}</ul>}</>:<><p>ตรวจเงื่อนไขอีกครั้งก่อนนำกลับ หากสถานะเปลี่ยนจะไม่สร้างงานซ้ำ</p><StudioButton primary disabled={busy||!preview.eligible.length} onClick={()=>void confirm()}>{busy?'กำลังนำกลับเข้าคิว…':attempt.current?'ตรวจผลคำสั่งเดิมอีกครั้ง':'ยืนยันนำกลับเข้าคิว '+preview.eligible.length+' รายการ'}</StudioButton></>}
 </>}{!busy&&<StudioButton onClick={()=>void inspect()}>ตรวจรายการใหม่</StudioButton>}</div></WorkspaceDrawer>}</>;
}
