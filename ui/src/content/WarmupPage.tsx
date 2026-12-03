import {useMemo,useState} from 'react';
import type {LocalApi} from '../api';
import {useReadResource} from '../read-resources';
import {ContentApi} from './api';
import {PageHeading,PageSettingsStrip,PageSummary,WorkspaceDrawer} from '../components/WorkspaceChrome';
import {ThemeSwitch} from '../components/ThemeSwitch';
import {StudioButton,StudioError,errorText} from './StudioPrimitives';
import {displayDateTime} from '../display-time.js';
import type {WarmupActivityKey,WarmupChannelConfig,WarmupPolicy,WarmupSessionRecord,WarmupStatus} from '../../../src/android/warmup';
import './warmup.css';

const ACTIVITY_LABELS:Record<WarmupActivityKey,{label:string;desc:string}>={
 video:{label:'ดู Shopee Video',desc:'ไถฟีดดูคลิปวิดีโอสั้นในแท็บ Video อัตโนมัติแบบอ่านอย่างเดียว'},
 live:{label:'ดู Shopee Live',desc:'สุ่มเข้าดูห้องไลฟ์สดและสลับห้องตามจังหวะธรรมชาติ'},
 homeRecommend:{label:'สุ่มดูสินค้าแนะนำหน้าแรก',desc:'เลื่อนหน้าแรกและกดเปิดดูรายละเอียดสินค้าแนะนำ'},
 customCategory:{label:'ค้นหาตามหมวดหมู่ที่กำหนด',desc:'ค้นหาคำหมวดหมู่ของช่องนั้น (เช่น รองเท้า) แล้วสุ่มเปิดดูสินค้า'},
};

const CATEGORY_PRESETS=[
 {label:'หมวดรองเท้า',items:['รองเท้า','รองเท้าแตะ','รองเท้าผู้หญิง','รองเท้าผ้าใบ']},
 {label:'หมวดแฟชั่นเสื้อผ้า',items:['เสื้อยืด','เสื้อแฟชั่นผู้หญิง','กางเกงขายาว']},
 {label:'หมวดกระเป๋า',items:['กระเป๋าสะพายข้าง','กระเป๋าแฟชั่น','กระเป๋าสตางค์']},
 {label:'หมวดความงาม',items:['สกินแคร์','ครีมกันแดด','ลิปสติก']},
 {label:'หมวดของใช้ในบ้าน',items:['ของใช้ในบ้าน','กล่องจัดระเบียบ','แก้วเก็บความเย็น']},
];

const parseCategories=(raw:string)=>Array.from(new Set(raw.split(/[\n,]+/).map(s=>s.trim()).filter(Boolean))).slice(0,20);
const fmtTime=(at:string|null)=>at&&Number.isFinite(Date.parse(at))?displayDateTime(at,true):'—';

export function WarmupPage({api}:{api:LocalApi}){
 const client=useMemo(()=>new ContentApi(api),[api]);
 const resource=useReadResource<WarmupStatus>(api,'/api/v1/content/android/warmup',{core:true,keepPrevious:true,active:value=>value.devices.some(d=>d.warming)});
 const status=resource.data;
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const [notice,setNotice]=useState('');
 const [drawer,setDrawer]=useState<'schedule'|'activities'|'categories'|{channelId:string}|null>(null);

 const [startDraft,setStartDraft]=useState('00:30');
 const [endDraft,setEndDraft]=useState('04:30');
 const [minMinDraft,setMinMinDraft]=useState(45);
 const [maxMinDraft,setMaxMinDraft]=useState(60);
 const [actDraft,setActDraft]=useState({video:true,live:true,homeRecommend:true,customCategory:true});
 const [defaultCatDraft,setDefaultCatDraft]=useState('');
 const [channelCatDraft,setChannelCatDraft]=useState('');
 const [channelEnabledDraft,setChannelEnabledDraft]=useState(true);

 const refresh=()=>resource.refresh();

 const savePolicy=async(patch:Partial<WarmupPolicy>,successText:string)=>{
  if(!status)return;
  setBusy(true);setError('');setNotice('');
  try{
   const nextValue:WarmupPolicy={...status.policy.value,...patch};
   await client.patch('/android/warmup/policy',{revision:status.policy.revision,value:nextValue},'warmup-policy-'+crypto.randomUUID());
   await refresh();
   setNotice(successText);
   setDrawer(null);
  }catch(e){
   setError(errorText(e));
  }finally{
   setBusy(false);
  }
 };

 const saveChannel=async(channelId:string,value:WarmupChannelConfig,successText:string)=>{
  if(!status)return;
  const row=status.channels.find(c=>c.channelId===channelId);
  if(!row)return;
  setBusy(true);setError('');setNotice('');
  try{
   await client.patch('/android/warmup/channels/'+encodeURIComponent(channelId),{revision:row.config.revision,value},'warmup-ch-'+crypto.randomUUID());
   await refresh();
   setNotice(successText);
   setDrawer(null);
  }catch(e){
   setError(errorText(e));
  }finally{
   setBusy(false);
  }
 };

 const triggerManual=async(opts:{serial?:string;channelId?:string}={})=>{
  setBusy(true);setError('');setNotice('');
  try{
   const started=await client.post<WarmupSessionRecord[]>('/android/warmup/start',opts,'warmup-start-'+crypto.randomUUID());
   await refresh();
   setNotice(started.length?`เริ่มวอร์มช่องแล้ว (${started.length} เครื่อง)`:'ไม่มีช่องที่พร้อมวอร์มในขณะนี้');
  }catch(e){
   setError(errorText(e));
  }finally{
   setBusy(false);
  }
 };

 const stopWarmup=async(serial?:string)=>{
  setBusy(true);setError('');setNotice('');
  try{
   await client.post('/android/warmup/stop',serial?{serial}:{},'warmup-stop-'+crypto.randomUUID());
   await refresh();
   setNotice('ส่งคำสั่งหยุดวอร์มและพากลับหน้า ฉัน แล้ว');
  }catch(e){
   setError(errorText(e));
  }finally{
   setBusy(false);
  }
 };

 const policy=status?.policy.value;
 const activePhones=status?.devices.filter(p=>p.warming&&p.activeSession)??[];
 const closeDrawer=()=>{setError('');setDrawer(null);};
 const openScheduleDrawer=()=>{
  if(!policy)return;
  setError('');
  setStartDraft(policy.startTime);
  setEndDraft(policy.endTime);
  setMinMinDraft(policy.minMinutes);
  setMaxMinDraft(policy.maxMinutes);
  setDrawer('schedule');
 };
 const openActivitiesDrawer=()=>{
  if(!policy)return;
  setError('');
  setActDraft({...policy.activities});
  setDrawer('activities');
 };
 const openCategoriesDrawer=()=>{
  if(!policy)return;
  setError('');
  setDefaultCatDraft(policy.defaultCategories.join(', '));
  setDrawer('categories');
 };
 const openChannelDrawer=(channelId:string)=>{
  const row=status?.channels.find(c=>c.channelId===channelId);
  if(!row)return;
  setError('');
  setChannelEnabledDraft(row.config.value.enabled);
  setChannelCatDraft(row.config.value.categories.join(', '));
  setDrawer({channelId});
 };

 const enabledActivitySummary=policy?(Object.keys(ACTIVITY_LABELS) as WarmupActivityKey[]).filter(k=>policy.activities[k]).map(k=>ACTIVITY_LABELS[k].label).join(' · '):'กำลังโหลด…';
 const activeChannelRow=typeof drawer==='object'&&drawer!==null?status?.channels.find(c=>c.channelId===drawer.channelId)??null:null;

 return (
  <div className="warmup-workspace">
   <PageHeading
    title="วอร์มช่อง"
    art="warmup"
    status={policy?`${policy.enabled?'เปิดวอร์มช่องอัตโนมัติ':'ปิดวอร์มช่องอัตโนมัติ'} · ช่วงเวลา ${policy.startTime}–${policy.endTime} น. · วอร์มรวดเดียว ${policy.minMinutes}–${policy.maxMinutes} นาที/ช่อง`:'กำลังโหลดสถานะวอร์มช่อง…'}
    action={
     <div className="warmup-heading-actions">
      <ThemeSwitch
       checked={policy?.enabled??false}
       label="เปิดวอร์มช่องอัตโนมัติ"
       disabled={!policy||busy}
       onClick={()=>{if(policy)void savePolicy({enabled:!policy.enabled},!policy.enabled?'เปิดวอร์มช่องอัตโนมัติแล้ว':'ปิดวอร์มช่องอัตโนมัติแล้ว');}}
      />
      <StudioButton primary disabled={!status||busy} onClick={()=>void triggerManual()}>
       ทดสอบวอร์มตอนนี้
      </StudioButton>
      {activePhones.length>0&&(
       <StudioButton disabled={busy} onClick={()=>void stopWarmup()}>
        หยุดวอร์มทันที ({activePhones.length})
       </StudioButton>
      )}
     </div>
    }
   />

   {(error||resource.error)&&!drawer&&<StudioError message={error||resource.error}/>}
   {notice&&<p role="status" className="cs-status-banner">{notice}</p>}

   <PageSummary
    scope="สรุปการวอร์มช่องคืนนี้"
    items={[
     {label:'ช่องที่เปิดวอร์ม',value:status?.summary.enabledChannels??'—',unit:'ช่อง'},
     {label:'กำลังวอร์มอยู่',value:status?.summary.runningNow??'—',unit:'เครื่อง',...((status?.summary.runningNow??0)>0?{tone:'active'}:{})},
     {label:'วอร์มครบแล้วคืนนี้',value:status?.summary.completedTonight??'—',unit:'ช่อง',...((status?.summary.completedTonight??0)>0?{tone:'ok'}:{})},
     {label:'ต้องจัดการ',value:status?.summary.needsAction??'—',unit:'รายการ',...((status?.summary.needsAction??0)>0?{tone:'danger'}:{})},
    ]}
   />

   <PageSettingsStrip
    label="ตั้งค่าการวอร์มช่อง"
    items={[
     {
      id:'schedule',
      label:'ช่วงเวลาและระยะเวลาวอร์ม (แบบรวดเดียว)',
      value:policy?`${policy.startTime}–${policy.endTime} น. · ช่องละ ${policy.minMinutes}–${policy.maxMinutes} นาที`:'—',
      onClick:openScheduleDrawer,
     },
     {
      id:'activities',
      label:'กิจกรรมวอร์มช่อง (4 รูปแบบ)',
      value:enabledActivitySummary,
      onClick:openActivitiesDrawer,
     },
     {
      id:'categories',
      label:'หมวดหมู่เริ่มต้นส่วนกลาง',
      value:policy?policy.defaultCategories.join(', '):'—',
      onClick:openCategoriesDrawer,
     },
    ]}
   />

   <section className="warmup-phones-section" aria-label="โทรศัพท์และการทำงานสด">
    <div className="warmup-section-header">
     <h3>โทรศัพท์และการทำงานสด</h3>
     <small>วอร์มรวดเดียวต่อช่องแล้วจอดพักที่หน้า ฉัน · คลิปที่ผลิตเสร็จระหว่างวอร์มจะเข้าคิวอัปโหลดทันทีแบบเรียลไทม์</small>
    </div>
    <div className="warmup-phone-grid">
     {(status?.devices??[]).map(phone=>{
      const sess=phone.activeSession;
      const targetSec=Math.max(60,(sess?.targetMinutes??policy?.minMinutes??45)*60);
      const pct=sess?Math.min(100,Math.round((sess.elapsedSeconds/targetSec)*100)):0;
      const tone=phone.warming?'active':phone.paused||phone.held?'danger':phone.uploadBusy||!phone.switchingReady?'warn':'ok';
      const badgeText=phone.warming?'กำลังวอร์มช่อง':phone.held?'ติดพักเครื่อง (ต้องตรวจ)':phone.paused?'พักเครื่องชั่วคราว':phone.uploadBusy?'กำลังอัปโหลดคลิป':!phone.switchingReady?'รอตรวจสลับบัญชี':'พร้อมวอร์มช่อง';
      return (
       <article key={phone.serial} className="warmup-phone-card" data-active={phone.warming}>
        <div className="warmup-phone-top">
         <div>
          <strong>{phone.name}</strong>
          <small>{phone.serial} · วอร์มคืนนี้ {phone.channelsCompletedTonight}/{phone.channelsTotal} ช่อง</small>
         </div>
         <span className="warmup-badge" data-tone={tone}><i aria-hidden="true"/>{badgeText}</span>
        </div>

        {sess?(
         <div className="warmup-live-box">
          <div className="warmup-live-meta">
           <span>ช่อง: <strong>{sess.channelName}</strong> (@{sess.accountId})</span>
           <span>{Math.floor(sess.elapsedSeconds/60)} / {sess.targetMinutes} นาที ({pct}%)</span>
          </div>
          <div className="warmup-live-meta">
           <span>กิจกรรมปัจจุบัน: <strong>{sess.currentActivity?ACTIVITY_LABELS[sess.currentActivity].label:'กำลังสลับบัญชี…'}</strong></span>
           {sess.currentKeyword&&<span>หมวดค้นหา: <strong>{sess.currentKeyword}</strong></span>}
          </div>
          <div className="warmup-progress-bar" aria-label="ความคืบหน้ารอบวอร์ม">
           <span style={{width:`${pct}%`}}/>
          </div>
         </div>
        ):(
         <small>{phone.switchingReady?'ไม่ได้กำลังวอร์มช่อง · เมื่อจบทุกกิจกรรมระบบจะพากลับไปจอดหน้า ฉัน เสมอ':'กรุณาตรวจสลับบัญชีของเครื่องในหน้า โทรศัพท์และช่อง ก่อนเริ่มวอร์ม'}</small>
        )}

        <div className="warmup-phone-footer">
         <small>{phone.warming?'คิวอัปโหลดยังรับคลิปใหม่เข้า READY ได้ตลอดเวลา':phone.switchingReady?'สามารถกดทดสอบวอร์มเครื่องนี้ได้ทันที':'รอความพร้อมของโทรศัพท์'}</small>
         {phone.warming?(
          <StudioButton disabled={busy} onClick={()=>void stopWarmup(phone.serial)}>
           หยุดวอร์มเครื่องนี้
          </StudioButton>
         ):(
          <StudioButton disabled={busy||phone.paused||phone.held||phone.uploadBusy||!phone.switchingReady||phone.channelsTotal===0} onClick={()=>void triggerManual({serial:phone.serial})}>
           ทดสอบวอร์มเครื่องนี้
          </StudioButton>
         )}
        </div>
       </article>
      );
     })}
     {status&&status.devices.length===0&&(
      <p>ยังไม่มีโทรศัพท์ที่ผูกในระบบ กรุณาเพิ่มโทรศัพท์ในหน้า โทรศัพท์และช่อง ก่อน</p>
     )}
    </div>
   </section>

   <section className="warmup-channels-section" aria-label="ตารางช่องและหมวดหมู่วอร์ม">
    <div className="warmup-section-header">
     <h3>ตารางช่องและหมวดหมู่วอร์มรายช่อง</h3>
     <small>กำหนดหมวดหมู่สินค้าเฉพาะของแต่ละช่อง (เช่น ช่องขายรองเท้า ตั้งเป็น รองเท้า, รองเท้าแตะ)</small>
    </div>
    <div className="warmup-table-wrap">
     <table className="warmup-channels-table">
      <thead>
       <tr>
        <th>ช่อง / บัญชี Shopee</th>
        <th>โทรศัพท์</th>
        <th>เปิดวอร์มช่องนี้</th>
        <th>หมวดหมู่วอร์มรายช่อง</th>
        <th>สถานะรอบวอร์มคืนนี้</th>
        <th>การจัดการ</th>
       </tr>
      </thead>
      <tbody>
       {(status?.channels??[]).map(row=>{
        const usingCustom=row.categorySource==='custom';
        const shownCategories=row.effectiveCategories;
        const sess=row.tonightSession;
        const parkedSuffix=sess?.parkedOnProfile?' · จอดหน้า ฉัน':'';
        const sessionLabel=sess
         ?sess.state==='RUNNING'
          ?`กำลังวอร์ม (${Math.floor(sess.elapsedSeconds/60)}/${sess.targetMinutes} นาที)`
          :sess.state==='COMPLETED'
           ?`วอร์มครบแล้ว (${sess.targetMinutes} นาที${parkedSuffix})`
           :sess.state==='SKIPPED'
            ?`${sess.error??'ข้ามหรือหยุดวอร์ม'}${parkedSuffix}`
            :`ต้องจัดการ: ${sess.error??'ไม่ทราบสาเหตุ'}`
         :!row.config.value.enabled
          ?'ปิดวอร์มช่องนี้'
          :row.missingReason??'รอเข้าวอร์มตามรอบเวลา';
        const sessionTone=sess?.state==='RUNNING'?'active':sess?.state==='COMPLETED'?'ok':sess?.state==='NEEDS_ACTION'?'danger':'warn';
        return (
         <tr key={row.channelId} data-channel-id={row.channelId}>
          <td>
           <strong>{row.channelName}</strong>
           <div><small>{row.accountId?'@'+row.accountId:'ยังไม่ผูกบัญชี'}</small></div>
          </td>
          <td>
           <span>{row.deviceName??'ยังไม่ผูกเครื่อง'}</span>
           {row.serial&&<div><small>{row.serial}</small></div>}
          </td>
          <td>
           <ThemeSwitch
            checked={row.config.value.enabled}
            label={`วอร์มช่อง ${row.channelName}`}
            disabled={busy}
            onClick={()=>void saveChannel(row.channelId,{enabled:!row.config.value.enabled,categories:row.config.value.categories},`อัปเดตสถานะวอร์มช่อง ${row.channelName} แล้ว`)}
           />
          </td>
          <td>
           <div className="warmup-category-chips">
            {shownCategories.map((cat:string)=>(
             <span key={cat} className="warmup-chip" data-fallback={!usingCustom}>
              {cat}
             </span>
            ))}
            {!usingCustom&&<small>(ค่าเริ่มต้นส่วนกลาง)</small>}
           </div>
          </td>
          <td>
           <span className="warmup-badge" data-tone={sessionTone}><i aria-hidden="true"/>{sessionLabel}</span>
           {sess?.finishedAt&&<div><small>ล่าสุด {fmtTime(sess.finishedAt)}</small></div>}
          </td>
          <td>
           <div className="warmup-row-actions">
            <StudioButton disabled={busy} onClick={()=>openChannelDrawer(row.channelId)}>
             ตั้งค่าหมวดหมู่
            </StudioButton>
            <StudioButton
             disabled={busy||!row.serial||!row.accountId||sess?.state==='RUNNING'||(!row.readyForWarmup&&row.missingReason!=='ปิดวอร์มช่องนี้ไว้')}
             onClick={()=>void triggerManual({channelId:row.channelId})}
            >
             วอร์มช่องนี้
            </StudioButton>
           </div>
          </td>
         </tr>
        );
       })}
      </tbody>
     </table>
    </div>
   </section>

   {drawer==='schedule'&&policy&&(
    <WorkspaceDrawer title="ตั้งค่าช่วงเวลาและระยะเวลาวอร์ม (แบบรวดเดียว)" busy={busy} onClose={closeDrawer}>
     <form
      className="warmup-drawer-form"
      onSubmit={e=>{
       e.preventDefault();
       void savePolicy({
        startTime:startDraft,
        endTime:endDraft,
        minMinutes:Number(minMinDraft),
        maxMinutes:Number(maxMinDraft),
       },'บันทึกช่วงเวลาและระยะเวลาวอร์มช่องแล้ว');
      }}
     >
      {error&&<StudioError message={error}/>}
      <p>ระบบใช้วิธี <strong>แบบที่ 1: วอร์มรวดเดียวต่อช่อง (45–60 นาที)</strong> เพื่อลดการสลับบัญชีไปมาบ่อย และต้องจบไม่เกิน 04:45 น. ก่อนรอบสแกนเช้ามืด 05:00 น.</p>
      <div className="warmup-field-grid">
       <label className="warmup-field">
        <span>เวลาเริ่มหน้าต่างวอร์ม (HH:MM)</span>
        <input type="text" value={startDraft} onChange={e=>setStartDraft(e.target.value)} placeholder="00:30"/>
       </label>
       <label className="warmup-field">
        <span>เวลาสิ้นสุดหน้าต่างวอร์ม (ไม่เกิน 04:45)</span>
        <input type="text" value={endDraft} onChange={e=>setEndDraft(e.target.value)} placeholder="04:30"/>
       </label>
       <label className="warmup-field">
        <span>เวลาวอร์มขั้นต่ำต่อช่อง (นาที)</span>
        <input type="number" min={5} max={90} value={minMinDraft} onChange={e=>setMinMinDraft(Number(e.target.value))}/>
       </label>
       <label className="warmup-field">
        <span>เวลาวอร์มสูงสุดต่อช่อง (นาที)</span>
        <input type="number" min={5} max={90} value={maxMinDraft} onChange={e=>setMaxMinDraft(Number(e.target.value))}/>
       </label>
      </div>
      <div className="warmup-row-actions">
       <StudioButton primary type="submit" disabled={busy}>บันทึกช่วงเวลาวอร์ม</StudioButton>
       <StudioButton disabled={busy} onClick={closeDrawer}>ยกเลิก</StudioButton>
      </div>
     </form>
    </WorkspaceDrawer>
   )}

   {drawer==='activities'&&policy&&(
    <WorkspaceDrawer title="ตั้งค่ากิจกรรมวอร์มช่อง (4 รูปแบบ)" busy={busy} onClose={closeDrawer}>
     <form
      className="warmup-drawer-form"
      onSubmit={e=>{
       e.preventDefault();
       void savePolicy({activities:actDraft},'บันทึกกิจกรรมวอร์มช่องแล้ว');
      }}
     >
      {error&&<StudioError message={error}/>}
      <p>เลือกรูปแบบกิจกรรมที่จะหมุนเวียนภายในรอบวอร์มรวดเดียวของแต่ละช่อง (ต้องเปิดอย่างน้อย 1 กิจกรรม และทุกกิจกรรมทำงานแบบอ่านอย่างเดียว 100%)</p>
      <div className="warmup-activity-checks">
       {(Object.keys(ACTIVITY_LABELS) as WarmupActivityKey[]).map(kind=>(
        <label key={kind} className="warmup-check-row" data-selected={actDraft[kind]}>
         <input
          type="checkbox"
          checked={actDraft[kind]}
          onChange={e=>setActDraft(prev=>({...prev,[kind]:e.target.checked}))}
         />
         <div>
          <strong>{ACTIVITY_LABELS[kind].label}</strong>
          <small>{ACTIVITY_LABELS[kind].desc}</small>
         </div>
        </label>
       ))}
      </div>
      <div className="warmup-row-actions">
       <StudioButton primary type="submit" disabled={busy}>บันทึกกิจกรรมวอร์ม</StudioButton>
       <StudioButton disabled={busy} onClick={closeDrawer}>ยกเลิก</StudioButton>
      </div>
     </form>
    </WorkspaceDrawer>
   )}

   {drawer==='categories'&&policy&&(
    <WorkspaceDrawer title="ตั้งค่าหมวดหมู่เริ่มต้นส่วนกลาง" busy={busy} onClose={closeDrawer}>
     <form
      className="warmup-drawer-form"
      onSubmit={e=>{
       e.preventDefault();
       void savePolicy({defaultCategories:parseCategories(defaultCatDraft)},'บันทึกหมวดหมู่เริ่มต้นส่วนกลางแล้ว');
      }}
     >
      {error&&<StudioError message={error}/>}
      <p>ใช้สำหรับช่องที่ยังไม่ได้ตั้งหมวดหมู่เฉพาะของตัวเอง คั่นแต่ละหมวดหมู่ด้วยเครื่องหมายจุลภาค (,)</p>
      <label className="warmup-field">
       <span>หมวดหมู่เริ่มต้นส่วนกลาง</span>
       <input
        type="text"
        value={defaultCatDraft}
        onChange={e=>setDefaultCatDraft(e.target.value)}
        placeholder="รองเท้า, เสื้อผ้าแฟชั่น, กระเป๋า"
       />
      </label>
      <div className="warmup-row-actions">
       <StudioButton primary type="submit" disabled={busy}>บันทึกหมวดหมู่เริ่มต้น</StudioButton>
       <StudioButton disabled={busy} onClick={closeDrawer}>ยกเลิก</StudioButton>
      </div>
     </form>
    </WorkspaceDrawer>
   )}

   {activeChannelRow&&(
    <WorkspaceDrawer title={`ตั้งค่าหมวดหมู่วอร์ม · ${activeChannelRow.channelName}`} busy={busy} onClose={closeDrawer}>
     <form
      className="warmup-drawer-form"
      onSubmit={e=>{
       e.preventDefault();
       void saveChannel(
        activeChannelRow.channelId,
        {enabled:channelEnabledDraft,categories:parseCategories(channelCatDraft)},
        `บันทึกหมวดหมู่วอร์มของช่อง ${activeChannelRow.channelName} แล้ว`,
       );
      }}
     >
      {error&&<StudioError message={error}/>}
      <p>กำหนดคำค้นหาหมวดหมู่เฉพาะของช่อง <strong>{activeChannelRow.channelName}</strong> (เช่น ช่องขายรองเท้า ตั้งเป็น <code>รองเท้า, รองเท้าแตะ, รองเท้าผู้หญิง</code>) หากเว้นว่างระบบจะใช้หมวดหมู่เริ่มต้นส่วนกลางแทน</p>
      <label className="warmup-check-row" data-selected={channelEnabledDraft}>
       <input
        type="checkbox"
        checked={channelEnabledDraft}
        onChange={e=>setChannelEnabledDraft(e.target.checked)}
       />
       <div>
        <strong>เปิดวอร์มช่องนี้ในรอบกลางคืน</strong>
        <small>หากปิด ช่องนี้จะถูกข้ามในรอบวอร์มอัตโนมัติ</small>
       </div>
      </label>
      <label className="warmup-field">
       <span>หมวดหมู่เฉพาะของช่องนี้ (คั่นด้วยเครื่องหมายจุลภาค ,)</span>
       <input
        type="text"
        aria-label="หมวดหมู่เฉพาะของช่องนี้"
        value={channelCatDraft}
        onChange={e=>setChannelCatDraft(e.target.value)}
        placeholder="เช่น รองเท้า, รองเท้าแตะ, รองเท้าผู้หญิง"
       />
      </label>
      <div>
       <small>ชุดหมวดหมู่แนะนำ (กดเพื่อเติมเร็ว):</small>
       <div className="warmup-category-chips" style={{marginTop:6}}>
        {CATEGORY_PRESETS.map(preset=>(
         <StudioButton
          key={preset.label}
          onClick={()=>setChannelCatDraft(preset.items.join(', '))}
         >
          + {preset.label}
         </StudioButton>
        ))}
        <StudioButton onClick={()=>setChannelCatDraft('')}>
         ล้างเพื่อใช้ค่าส่วนกลาง
        </StudioButton>
       </div>
      </div>
      <div className="warmup-row-actions">
       <StudioButton primary type="submit" disabled={busy}>บันทึกหมวดหมู่ช่องนี้</StudioButton>
       <StudioButton disabled={busy} onClick={closeDrawer}>ยกเลิก</StudioButton>
      </div>
     </form>
    </WorkspaceDrawer>
   )}
  </div>
 );
}
export default WarmupPage;
