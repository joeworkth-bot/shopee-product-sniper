import {useEffect,useState} from 'react';
import './settings.css';
import type {ContentApi,Channel} from './api';
import type {ContentStatus} from '../workspace-model';
import type {AndroidStatus} from './android-status';
import type {ProductionQueue} from './ProductionBoard';
import {WorkspaceDrawer} from '../components/WorkspaceChrome';
import {ProductionQueueSettings} from './ProductionQueueSettings';
import {ProductionRecoverySettings} from './ProductionRecoverySettings';
import {SharedPromptSettings} from './SharedPromptSettings';
import {ConnectionWizards} from './ConnectionWizards';
import {RESULT_POLL_PHASES} from './production-policy';

export type ProductionSettingsTab='automation'|'queue'|'prompt'|'meta';
const sections=[{id:'automation',label:'รับผลและลองใหม่'},{id:'queue',label:'คิวผลิต'},{id:'prompt',label:'คำสั่งร่วมทุกช่อง'},{id:'meta',label:'เชื่อมต่อ Meta'}] as const;
export function ProductionSettings({client,tab,queue,channels,active,status,android,fresh,onTab,onSaved,onClose}:{client:ContentApi;tab:ProductionSettingsTab;queue:ProductionQueue|null;channels:Array<{id:string;name:string}>;active:Channel[];status:ContentStatus|null;android:AndroidStatus|null;fresh:boolean;onTab:(tab:ProductionSettingsTab)=>void;onSaved:()=>Promise<void>;onClose:()=>void}){
 const promptChannels=android?android.channels.filter(c=>c.control.state!=='ARCHIVED').toSorted((a,b)=>Number(b.control.state==='ACTIVE')-Number(a.control.state==='ACTIVE')||a.channel.id.localeCompare(b.channel.id)).map(c=>c.channel):active;
 const [busy,setBusy]=useState(false);
 const [visited,setVisited]=useState<ProductionSettingsTab[]>([tab]);useEffect(()=>setVisited(old=>old.includes(tab)?old:[...old,tab]),[tab]);
 return <WorkspaceDrawer title="ตั้งค่าการผลิต" onClose={onClose} busy={busy} wide><nav className="production-settings-tabs" aria-label="หมวดตั้งค่าการผลิต">{sections.map(s=><button type="button" key={s.id} aria-current={tab===s.id?'page':undefined} disabled={busy} onClick={()=>onTab(s.id)}>{s.label}</button>)}</nav>
 {sections.filter(s=>visited.includes(s.id)||s.id===tab).map(s=><section key={s.id} hidden={s.id!==tab} aria-label={s.label}>
  {s.id==='automation'&&<div className="production-automation-settings"><header className="production-automation-header"><span className="production-policy-eyebrow">รับผลจาก Meta</span><h2>ตรวจผลถี่ขึ้น พร้อมรับคลิปทันทีที่พร้อม</h2><p>ส่งคำขอหนึ่งครั้ง แล้วตรวจแชทเดิมอัตโนมัติ ภายในเวลารอรวม 10 นาที</p></header><ResultSettings/><ProductionRecoverySettings client={client} fresh={fresh} onSaved={onSaved} onBusy={setBusy}/></div>}

 {s.id==='queue'&&(queue?<ProductionQueueSettings embedded client={client} queue={queue} channels={channels} fresh={fresh} onClose={onClose} onSaved={()=>void onSaved()} onBusy={setBusy}/>:<p role="status">กำลังอ่านคิวผลิต…</p>)}
 {s.id==='prompt'&&<SharedPromptSettings client={client} channels={promptChannels} fresh={fresh} onSaved={onSaved} onBusy={setBusy}/>}
 {s.id==='meta'&&(status&&android?<ConnectionWizards mode="meta" inline settings={status.settings} credentials={status.readiness.credentials} android={android} client={client} refresh={onSaved} fresh={fresh}/>:<p role="status">ยังอ่านการเชื่อมต่อ Meta ไม่ได้</p>)}
 </section>)}</WorkspaceDrawer>;
}
function ResultSettings(){
 return <section className="settings-section production-result-settings" aria-label="การตรวจรับผล">
  <div className="production-policy-heading"><h3>1. ตรวจผลคำขอเดิม</h3><span className="production-policy-badge">อัตโนมัติ</span></div>
  <ol className="production-poll-timeline" aria-label="ตารางตรวจผล Meta">{RESULT_POLL_PHASES.map(phase=><li key={phase.from}><span>นาที {phase.from/60}–{phase.to/60}</span><strong>ทุก {phase.every} <small>วินาที</small></strong><p>{phase.from===0?'เริ่มตรวจหลังส่ง 10 วินาที':phase.from===180?'เว้นระยะเมื่อรอนานขึ้น':'ตรวจต่อจนถึงเส้นตาย'}</p></li>)}</ol>
  <div className="production-policy-deadline"><div><strong>รอรวมสูงสุด 10 นาที</strong><span>ต่อคำขอผลิตหนึ่งครั้ง · 600 วินาที</span></div><p>เมื่อพบวิดีโอและแคปชั่นที่พร้อม ระบบจะตรวจไฟล์และส่งเข้าคลังทันที</p></div>
  <p className="production-policy-footnote">ความถี่นี้เป็นเวลานัดตรวจ อาจช้าลงขณะระบบกำลังทำงานอื่น การตรวจผลแต่ละครั้งไม่ใช้สิทธิ์ลองผลิตใหม่</p>
  <details className="production-recovery-extra"><summary>งานที่เริ่มก่อนเปลี่ยนนโยบายและรายละเอียดการรอ</summary><p>คำขอใหม่ใช้ตารางนี้อัตโนมัติ งานที่เริ่มไปแล้วใช้เวลาที่บันทึกไว้เดิมจนจบ ดูรอบตรวจถัดไปและเส้นตายได้ใน “จัดการงานผลิต”</p><p>หลังได้รับวิดีโอ ระบบอาจรอแคปชั่นให้ครบช่วงสั้น ๆ จึงตรวจไฟล์และส่งเข้าคลัง เวลา 10 นาทีเป็นช่วงรับผล ไม่ใช่การรับประกันเวลาผลิตเสร็จ</p></details>
 </section>;
}
