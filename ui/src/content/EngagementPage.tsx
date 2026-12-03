import {useEffect,useMemo,useState,type FormEvent} from 'react';
import type {LocalApi} from '../api';
import {useReadResource} from '../read-resources';
import {PageHeading,PageSummary} from '../components/WorkspaceChrome';
import {useDraftGuard} from '../components/WorkspaceMotion';
import {ContentApi,type EngagementPolicy} from './api';
import {StudioButton,StudioError,errorText} from './StudioPrimitives';
import './engagement.css';

type EngagementChannelProgress={
 channelId:string;
 name:string;
 accountId:string;
 order:number;
 status:'RUNNING'|'COMPLETED'|'WAITING'|'DEFERRED';
 clipsDone:number;
 clipsSkipped?:number;
 targetClips:number|null;
 startedAt:string|null;
 remainingMinutes:number|null;
 lastPostId:string|null;
};
type EngagementDevice={
 serial:string;
 name:string;
 deviceRevision:number;
 paused:boolean;
 state:'WAITING'|'RUNNING'|'COMPLETED'|'NEEDS_ACTION';
 message:string;
 updatedAt:string|null;
 cooldownSeconds:number|null;
 completedChannels?:number;
 totalChannels?:number;
 totalClipsDone?:number;
 activeChannel?:EngagementChannelProgress|null;
 channels?:EngagementChannelProgress[];
};
type EngagementStatus={policy:{revision:number;value:EngagementPolicy};workDelay:{minDelaySeconds:number;maxDelaySeconds:number};executionReady:boolean;devices?:EngagementDevice[]};
const modeLabels:Record<EngagementPolicy['mode'],string>={off:'ปิด',betweenUploads:'ระหว่างอัปโหลด',scheduled:'ตามกำหนดเวลา'};
const stateLabels:Record<EngagementDevice['state'],string>={WAITING:'รอจังหวะ',RUNNING:'กำลังทำงาน',COMPLETED:'เสร็จวันนี้',NEEDS_ACTION:'ต้องตรวจเครื่อง'};
const channelStatusLabels:Record<EngagementChannelProgress['status'],string>={RUNNING:'กำลังทำ',COMPLETED:'เสร็จแล้ว',WAITING:'รอคิว',DEFERRED:'พักคลิปที่เปิดไม่ได้'};
type AccountInspection={id:string;state:'RUNNING'|'COMPLETE'|'NEEDS_ACTION';error?:string|null};

function computePhoneProgressPct(device:EngagementDevice,policyMinutes:number):number{
 const total=device.totalChannels??device.channels?.length??0;
 if(total<=0)return device.state==='COMPLETED'?100:0;
 const done=device.completedChannels??device.channels?.filter(c=>c.status==='COMPLETED').length??0;
 if(done>=total||device.state==='COMPLETED')return 100;
 const active=device.activeChannel;
 let partial=0;
 if(active&&active.status!=='COMPLETED'){
  if(active.targetClips!==null&&active.targetClips>0){
   partial=Math.min(0.95,active.clipsDone/active.targetClips);
  }else if(active.startedAt&&active.remainingMinutes!==null&&policyMinutes>0){
   partial=Math.min(0.95,Math.max(0.1,1-active.remainingMinutes/policyMinutes));
  }else if(active.status==='RUNNING'){
   partial=Math.min(0.9,Math.max(0.15,active.clipsDone/20));
  }
 }
 return Math.min(100,Math.round(((done+partial)/total)*100));
}

export function EngagementPage({api}:{api:LocalApi}){
 const client=useMemo(()=>new ContentApi(api),[api]);
 const resource=useReadResource<EngagementStatus>(api,'/api/v1/content/android/engagement',{core:true,keepPrevious:true,active:value=>value.devices?.some(d=>d.state==='RUNNING')??false});
 const status=resource.data,readError=resource.error;
 const [draft,setDraft]=useState<EngagementPolicy|null>(null);
 const [comments,setComments]=useState('');
 const [revision,setRevision]=useState(0);
 const [dirty,setDirty]=useState(false);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const [phoneError,setPhoneError]=useState('');
 const [notice,setNotice]=useState('');
 useDraftGuard(dirty);

 useEffect(()=>{
  if(!status||dirty)return;
  setDraft(status.policy.value);
  setComments(status.policy.value.comments.join('\n'));
  setRevision(status.policy.revision);
 },[status,dirty]);

 const continuous=!!status&&status.workDelay.minDelaySeconds===0&&status.workDelay.maxDelaySeconds===0;
 const conflict=!!status&&dirty&&status.policy.revision!==revision;
 const lines=useMemo(()=>comments.split(/\r?\n/).map(line=>line.trim()).filter(Boolean),[comments]);
 const channelLimitMode=draft?.channelLimitMode??'minutes';
 const timeOrderError=draft?.mode==='scheduled'&&((draft.startMode==='fixed'&&(!draft.startTime||!draft.endTime||draft.startTime>=draft.endTime))||(draft.startMode==='afterUpload'&&(!draft.endTime||draft.endTime<='00:00')))?'เวลาเริ่มต้องอยู่ก่อนเวลาสิ้นสุดภายในวันเดียวกัน':'';
 const minSecondsError=draft?.mode==='scheduled'&&(!Number.isInteger(draft.minSeconds)||draft.minSeconds<1||draft.minSeconds>86400)?'เวลาต่ำสุดต้องตั้งแต่ 1 วินาทีขึ้นไป':'';
 const maxSecondsError=draft?.mode==='scheduled'&&(!Number.isInteger(draft.maxSeconds)||draft.maxSeconds<draft.minSeconds||draft.maxSeconds>86400)?'ค่าสูงสุดต้องไม่น้อยกว่าค่าต่ำสุด':'';
 const channelMinutesError=draft?.mode==='scheduled'&&channelLimitMode==='minutes'&&(!Number.isInteger(draft.channelMinutes)||draft.channelMinutes<1||draft.channelMinutes>1440)?'เวลาต่อช่องต้องตั้งแต่ 1 นาทีขึ้นไป':'';
 const channelMaxClipsError=draft?.mode==='scheduled'&&channelLimitMode==='customClips'&&(!Number.isInteger(draft.channelMaxClips??10)||(draft.channelMaxClips??10)<1||(draft.channelMaxClips??10)>1000)?'จำนวนคลิปสูงสุดต่อช่องต้องตั้งแต่ 1–1,000 คลิป':'';
 const commentsError=draft?.mode!=='off'&&!lines.length?'กรุณากรอกข้อความอย่างน้อยหนึ่งประโยค':'';
 const devices=status?.devices??[];
 const runningCount=devices.filter(d=>d.state==='RUNNING').length;
 const completedCount=devices.filter(d=>d.state==='COMPLETED').length;
 const needsActionCount=devices.filter(d=>d.state==='NEEDS_ACTION').length;
 const totalClipsToday=devices.reduce((sum,d)=>sum+(d.totalClipsDone??0),0);
 const update=(patch:Partial<EngagementPolicy>)=>{setDraft(current=>current?{...current,...patch}:current);setDirty(true);setNotice('');setError('');};
 const reset=()=>{if(!status)return;setDraft(status.policy.value);setComments(status.policy.value.comments.join('\n'));setRevision(status.policy.revision);setDirty(false);setError('');};
 const save=async(event:FormEvent)=>{
  event.preventDefault();
  if(!status||!draft||busy||conflict||readError)return;
  if(commentsError){setError(commentsError);return;}
  if(draft.mode==='betweenUploads'&&continuous){setError('เลือกเวลาพักระหว่างงานก่อนเปิดโหมดนี้');return;}
  if(timeOrderError||minSecondsError||maxSecondsError||channelMinutesError||channelMaxClipsError){
   setError(timeOrderError||minSecondsError||maxSecondsError||channelMinutesError||channelMaxClipsError);return;
  }
  const base=status.policy.value;
  const payload:EngagementPolicy=draft.mode==='scheduled'
   ?{
    ...draft,
    channelLimitMode,
    channelMinutes:channelLimitMode==='minutes'?draft.channelMinutes:(Number.isInteger(draft.channelMinutes)&&draft.channelMinutes>=1&&draft.channelMinutes<=1440?draft.channelMinutes:base.channelMinutes),
    channelMaxClips:channelLimitMode==='customClips'?(draft.channelMaxClips??10):(Number.isInteger(draft.channelMaxClips)&&(draft.channelMaxClips??0)>=1&&(draft.channelMaxClips??0)<=1000?(draft.channelMaxClips??10):(base.channelMaxClips??10)),
    startTime:draft.startMode==='afterUpload'&&!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(draft.startTime)?base.startTime:draft.startTime,
    comments:lines,
   }
   :{...base,mode:draft.mode,comments:lines.length?lines:base.comments};
  setBusy(true);setError('');setNotice('');
  try{
   await client.patch('/android/engagement/policy',{revision,value:payload},'engagement-policy-'+crypto.randomUUID());
   const next=await client.get<EngagementStatus>('/android/engagement');
   resource.setData(next);setDraft(next.policy.value);setComments(next.policy.value.comments.join('\n'));setRevision(next.policy.revision);setDirty(false);
   setNotice('บันทึกการตั้งค่าแล้ว');
  }catch(e){setError(errorText(e));}finally{setBusy(false);}
 };
 const canTrigger=(d:EngagementDevice)=>d.state!=='RUNNING'&&(d.paused||d.state==='NEEDS_ACTION'||(d.state==='WAITING'&&status?.policy.value.mode!=='off'));
 const actionableDevices=devices.filter(canTrigger);
 const needsFreshInspection=(device:EngagementDevice)=>device.state==='NEEDS_ACTION'||device.channels?.some(channel=>channel.status==='DEFERRED');
 const inspectAndResume=async(device:EngagementDevice)=>{
  if(needsFreshInspection(device)){
   const serial=encodeURIComponent(device.serial),deadline=Date.now()+180000;
   let inspection=await client.post<AccountInspection>(`/android/devices/${serial}/inspect`,{},crypto.randomUUID());
   while(inspection.state==='RUNNING'&&Date.now()<deadline){
    await new Promise(resolve=>setTimeout(resolve,750));
    inspection=await client.get<AccountInspection>('/android/operations/'+encodeURIComponent(inspection.id));
   }
   if(inspection.state!=='COMPLETE')throw Error(inspection.error??'ยังตรวจบัญชีบนเครื่องไม่สำเร็จ');
  }
  return client.resumeEngagement(device.serial,device.deviceRevision);
 };
 const resumeDevice=async(device:EngagementDevice)=>{
  if(busy)return;
  setBusy(true);setError('');setPhoneError('');setNotice('');
  try{
   await inspectAndResume(device);
   const next=await client.get<EngagementStatus>('/android/engagement');
   resource.setData(next);
   const label=device.name||device.serial;
   setNotice(needsFreshInspection(device)?`ปลดพักการมีส่วนร่วมของ ${label} แล้ว`:device.paused?`เริ่มการทำงานของ ${label} แล้ว`:`กระตุ้นการทำงานของ ${label} แล้ว`);
  }catch(e){setPhoneError(errorText(e));}finally{setBusy(false);}
 };
 const triggerAllDevices=async()=>{
  if(busy||!actionableDevices.length)return;
  setBusy(true);setError('');setPhoneError('');setNotice('');
  const errors:string[]=[];
  let started=0,triggered=0;
  try{
   for(const d of actionableDevices){
    try{
     await inspectAndResume(d);
     if(d.paused)started++;else triggered++;
    }catch(e){
     errors.push(`${d.name||d.serial}: ${errorText(e)}`);
    }
   }
   const next=await client.get<EngagementStatus>('/android/engagement');
   resource.setData(next);
   if(errors.length)setPhoneError(errors.join(' · '));
   if(started+triggered>0)setNotice(started>0?'เริ่มการทำงานของโทรศัพท์ทุกเครื่องแล้ว':'กระตุ้นการทำงานของโทรศัพท์ทุกเครื่องแล้ว');
  }catch(e){
   setPhoneError(errorText(e));
  }finally{setBusy(false);}
 };

 return <div className="engagement-workspace">
  <PageHeading title="เพิ่มการมีส่วนร่วม" art="devices" status={status?'โหมดที่บันทึก · '+modeLabels[status.policy.value.mode]:'กำลังอ่านการตั้งค่า'}>
   <p>เลือกช่วงเวลาทำงานและจัดการข้อความสำหรับแต่ละคลิป (เวลาไทย Asia/Bangkok)</p>
  </PageHeading>
  <PageSummary
   scope="สรุปการมีส่วนร่วมวันนี้"
   items={[
    {label:'โหมดที่ใช้งาน',value:status?modeLabels[status.policy.value.mode]:'—',...(status&&status.policy.value.mode!=='off'?{tone:'processing'}:{})},
    {label:'กำลังทำงาน',value:status?runningCount:'—',unit:'เครื่อง',...(runningCount>0?{tone:'processing'}:{})},
    {label:'ทำแล้ววันนี้',value:status?totalClipsToday:'—',unit:'คลิป',...(totalClipsToday>0?{tone:'processing'}:{})},
    {label:'เสร็จวันนี้',value:status?completedCount:'—',unit:'เครื่อง',...(completedCount>0?{tone:'success'}:{})},
    {label:'ต้องตรวจเครื่อง',value:status?needsActionCount:'—',unit:'เครื่อง',...(needsActionCount>0?{tone:'warning'}:{})},
   ]}
  />
  {readError&&<div role="alert" className="engagement-alert">อ่านการตั้งค่าไม่สำเร็จ · {readError}</div>}
  {status&&!status.executionReady&&<div role="status" className="engagement-alert">ระบบกำลังพัฒนา ยังไม่เริ่มงานจริงบนโทรศัพท์</div>}
  {draft&&status&&<div className="engagement-layout">
   <form className="engagement-form" onSubmit={event=>void save(event)}>
    <fieldset className="engagement-section">
     <legend>โหมดการทำงาน</legend>
     <div className="engagement-mode-grid">
      <label className="engagement-choice" data-selected={draft.mode==='off'}>
       <input type="radio" name="engagement-mode" checked={draft.mode==='off'} onChange={()=>update({mode:'off'})}/>
       <span><strong>ปิด</strong><small>หยุดเพิ่มการมีส่วนร่วมและจอดพักหน้าโปรไฟล์</small></span>
      </label>
      <label className="engagement-choice" data-selected={draft.mode==='betweenUploads'} data-disabled={continuous||!status.executionReady}>
       <input type="radio" name="engagement-mode" disabled={continuous||!status.executionReady} checked={draft.mode==='betweenUploads'} onChange={()=>update({mode:'betweenUploads'})}/>
       <span><strong>ระหว่างอัปโหลด</strong><small>ใช้เวลาพักระหว่างงานแบ่งให้สองคลิป</small></span>
      </label>
      <label className="engagement-choice" data-selected={draft.mode==='scheduled'} data-disabled={!status.executionReady}>
       <input type="radio" name="engagement-mode" disabled={!status.executionReady} checked={draft.mode==='scheduled'} onChange={()=>update({mode:'scheduled'})}/>
       <span><strong>ตามกำหนดเวลา</strong><small>เริ่มตามเวลาหรือหลังอัปโหลดประจำวันเสร็จ</small></span>
      </label>
     </div>
     {continuous?<p className="engagement-help">เวลาพักตั้งเป็นทำต่อเนื่อง กรุณาเลือกช่วงพักระหว่างงานเพื่อใช้โหมดนี้</p>:<p className="engagement-help">ช่วงพักที่ตั้งไว้ {status.workDelay.minDelaySeconds}–{status.workDelay.maxDelaySeconds} วินาที · ใช้เวลาที่สุ่มได้จริงของแต่ละงาน</p>}
    </fieldset>

    {draft.mode==='off'&&<section className="engagement-section">
     <div className="engagement-section-header">
      <h2>สถานะปิด</h2>
      <span className="engagement-count-pill">ปลอดภัยต่อคิวอัปโหลด</span>
     </div>
     <div className="engagement-status-box">
      <p className="engagement-help">สถานะปิด · ระบบจะไม่เริ่มเปิดคลิป กดหัวใจ หรือส่งคอมเมนต์ใหม่ และคืนโทรศัพท์จากจุดพักที่ปลอดภัย</p>
     </div>
    </section>}

    {draft.mode==='betweenUploads'&&<section className="engagement-section">
     <div className="engagement-section-header">
      <h2>การจัดสรรเวลาพักระหว่างอัปโหลด</h2>
      <span className="engagement-count-pill">สำรองคืนเครื่อง 30 วินาที</span>
     </div>
     <p className="engagement-help">ช่วงเวลาพักระหว่างงานที่ตั้งไว้: {status.workDelay.minDelaySeconds}–{status.workDelay.maxDelaySeconds} วินาที</p>
     <p className="engagement-help">ตัวอย่างแบ่งเวลาให้ 2 คลิป: หากสุ่มเวลาพักได้ 180 วินาที จะมีงบสูงสุดคลิปละ 90 วินาที (รวมเวลาเปิดคลิป ตรวจตัวตน กดหัวใจ คอมเมนต์ และกลับหน้าโปรไฟล์)</p>
     <div className="engagement-split-grid">
      <div className="engagement-split-card">
       <strong>คลิปที่ 1 · คลิปที่เพิ่งอัปโหลด (50% แรก)</strong>
       <small>ตรวจหลักฐานโพสต์ใหม่ กดหัวใจ ส่งคอมเมนต์ และดูจนครบครึ่งแรกของเวลาพัก</small>
      </div>
      <div className="engagement-split-card">
       <strong>คลิปที่ 2 · คลิปก่อนหน้า (50% หลัง หักสำรอง 30 วินาที)</strong>
       <small>เปิดคลิปก่อนหน้าที่มีหลักฐานยืนยัน กดหัวใจ ส่งคอมเมนต์ และกลับหน้าโปรไฟล์ก่อนหมดเวลา</small>
      </div>
     </div>
     {devices.length>0&&<div className="engagement-device-list">
      {devices.map(d=><div key={d.serial} className="engagement-device-row">
       <strong>{d.name||d.serial}</strong>
       <span>เวลาที่สุ่มได้จริงสำหรับรอบปัจจุบัน: {d.cooldownSeconds?`${d.cooldownSeconds} วินาที (สูงสุดคลิปละ ${Math.floor(d.cooldownSeconds/2)} วินาที)`:'ยังไม่มีรอบพักที่กำลังนับ'}</span>
      </div>)}
     </div>}
    </section>}

    {draft.mode==='scheduled'&&<fieldset className="engagement-section">
     <legend>กำหนดเวลา (Asia/Bangkok)</legend>
     <div className="engagement-start-grid">
      <label className="engagement-choice" data-selected={draft.startMode==='fixed'}>
       <input type="radio" name="engagement-start" checked={draft.startMode==='fixed'} onChange={()=>update({startMode:'fixed'})}/>
       <span><strong>เริ่มตามเวลาที่กำหนด</strong><small>ทำงานเฉพาะในช่วงเวลาเริ่มถึงเวลาสิ้นสุด</small></span>
      </label>
      <label className="engagement-choice" data-selected={draft.startMode==='afterUpload'}>
       <input type="radio" name="engagement-start" checked={draft.startMode==='afterUpload'} onChange={()=>update({startMode:'afterUpload'})}/>
       <span><strong>เริ่มหลังอัปโหลดประจำวันของเครื่องเสร็จ</strong><small>รอจนงานอัปโหลดของวันนั้นครบทุกช่องบนเครื่อง</small></span>
      </label>
     </div>
     <div className="engagement-grid">
      {draft.startMode==='fixed'&&<div className="engagement-field">
       <label htmlFor="engagement-start-time">เวลาเริ่ม</label>
       <input id="engagement-start-time" type="time" required aria-invalid={!!timeOrderError} value={draft.startTime} onChange={event=>update({startTime:event.target.value})}/>
      </div>}
      <div className="engagement-field">
       <label htmlFor="engagement-end-time">เวลาสิ้นสุด</label>
       <input id="engagement-end-time" type="time" required aria-invalid={!!timeOrderError} value={draft.endTime} onChange={event=>update({endTime:event.target.value})}/>
       {timeOrderError&&<small role="alert" className="engagement-field-error">{timeOrderError}</small>}
      </div>
      <div className="engagement-field">
       <label htmlFor="engagement-min-seconds">เวลาต่ำสุดต่อคลิป (วินาที)</label>
       <input id="engagement-min-seconds" type="number" min="1" max="86400" step="1" required aria-invalid={!!minSecondsError} value={Number.isFinite(draft.minSeconds)?draft.minSeconds:''} onChange={event=>update({minSeconds:event.target.valueAsNumber})}/>
       {minSecondsError&&<small role="alert" className="engagement-field-error">{minSecondsError}</small>}
      </div>
      <div className="engagement-field">
       <label htmlFor="engagement-max-seconds">เวลาสูงสุดต่อคลิป (วินาที)</label>
       <input id="engagement-max-seconds" type="number" min="1" max="86400" step="1" required aria-invalid={!!maxSecondsError} value={Number.isFinite(draft.maxSeconds)?draft.maxSeconds:''} onChange={event=>update({maxSeconds:event.target.valueAsNumber})}/>
       {maxSecondsError&&<small role="alert" className="engagement-field-error">{maxSecondsError}</small>}
      </div>
     </div>
     <div className="engagement-subsection">
      <div className="engagement-subsection-head">
       <span className="engagement-subsection-title">ขอบเขตการทำงานต่อช่อง</span>
       <span className="engagement-count-pill">
        {channelLimitMode==='minutes'?`${draft.channelMinutes} นาที/ช่อง`:channelLimitMode==='dailyUploads'?'ตามยอดอัปโหลดวันนี้':`${draft.channelMaxClips??10} คลิป/ช่อง`}
       </span>
      </div>
      <div className="engagement-mode-grid">
       <label className="engagement-choice" data-selected={channelLimitMode==='minutes'}>
        <input type="radio" name="engagement-channel-limit" checked={channelLimitMode==='minutes'} onChange={()=>update({channelLimitMode:'minutes'})}/>
        <span><strong>เวลาต่อช่อง (นาที)</strong><small>จำกัดเวลาทำงานสูงสุดของแต่ละช่อง</small></span>
       </label>
       <label className="engagement-choice" data-selected={channelLimitMode==='dailyUploads'}>
        <input type="radio" name="engagement-channel-limit" checked={channelLimitMode==='dailyUploads'} onChange={()=>update({channelLimitMode:'dailyUploads'})}/>
        <span><strong>ตามจำนวนอัปโหลดสำเร็จในวันนี้</strong><small>ทำสูงสุดเท่าจำนวนคลิปที่ช่องนั้นอัปโหลดสำเร็จในวันนี้</small></span>
       </label>
       <label className="engagement-choice" data-selected={channelLimitMode==='customClips'}>
        <input type="radio" name="engagement-channel-limit" checked={channelLimitMode==='customClips'} onChange={()=>update({channelLimitMode:'customClips'})}/>
        <span><strong>กรอกจำนวนคลิปสูงสุดเอง</strong><small>กำหนดจำนวนคลิปสูงสุดต่อช่องด้วยตัวเอง</small></span>
       </label>
      </div>
     </div>
     {channelLimitMode==='minutes'&&<div className="engagement-grid">
      <div className="engagement-field">
       <label htmlFor="engagement-channel-minutes">เวลาต่อช่อง (นาที)</label>
       <input id="engagement-channel-minutes" type="number" min="1" max="1440" step="1" required aria-invalid={!!channelMinutesError} value={Number.isFinite(draft.channelMinutes)?draft.channelMinutes:''} onChange={event=>update({channelMinutes:event.target.valueAsNumber})}/>
       {channelMinutesError&&<small role="alert" className="engagement-field-error">{channelMinutesError}</small>}
      </div>
     </div>}
     {channelLimitMode==='dailyUploads'&&<div className="engagement-status-box">
      <p className="engagement-help">ระบบจะนับจำนวนคลิปที่อัปโหลดสำเร็จของแต่ละช่องในวันนี้เป็นเพดานสูงสุดต่อช่องอัตโนมัติ หากช่องใดยังไม่มีอัปโหลดสำเร็จในวันนี้จะข้ามไปช่องถัดไปทันที</p>
     </div>}
     {channelLimitMode==='customClips'&&<div className="engagement-grid">
      <div className="engagement-field">
       <label htmlFor="engagement-channel-max-clips">จำนวนคลิปสูงสุดต่อช่อง (คลิป)</label>
       <input id="engagement-channel-max-clips" type="number" min="1" max="1000" step="1" required aria-invalid={!!channelMaxClipsError} value={Number.isFinite(draft.channelMaxClips??10)?(draft.channelMaxClips??10):''} onChange={event=>update({channelMaxClips:event.target.valueAsNumber})}/>
       {channelMaxClipsError&&<small role="alert" className="engagement-field-error">{channelMaxClipsError}</small>}
      </div>
     </div>}
     <p className="engagement-help">เวลาไทย (Asia/Bangkok) · เวลาต่อคลิปรวมการดู กดหัวใจ และคอมเมนต์</p>
    </fieldset>}

    <section className="engagement-section">
     <div className="engagement-section-header">
      <h2>ข้อความคอมเมนต์</h2>
      <span className="engagement-count-pill">{lines.length} ประโยค · ระบบสุ่มข้อความซ้ำได้</span>
     </div>
     <p className="engagement-help">คัดกรองคำว่า "ตะกร้า/พิกัด" เฉพาะคลิปที่มีลิงก์สินค้า · ไม่เกิน 1 คอมเมนต์/บัญชี/โพสต์/วัน</p>
     <label htmlFor="engagement-comments">หนึ่งประโยคต่อบรรทัด</label>
     <textarea id="engagement-comments" rows={8} aria-invalid={!!commentsError} value={comments} onChange={event=>{setComments(event.target.value);setDirty(true);setNotice('');setError('');}}/>
     {commentsError&&<small role="alert" className="engagement-field-error">{commentsError}</small>}
     <div className="engagement-preview"><strong>ตัวอย่างก่อนบันทึก:</strong> <span>{lines[0]?`💖 ${lines[0]}`:'ยังไม่มีข้อความสำหรับแสดงตัวอย่าง'}</span></div>
    </section>

    {conflict&&<div className="engagement-alert" role="alert">การตั้งค่าเปลี่ยนจากอีกหน้าต่าง กรุณาอ่านค่าล่าสุดก่อนบันทึก <StudioButton onClick={reset}>อ่านค่าล่าสุด</StudioButton></div>}
    <StudioError message={error}/>
    {notice&&<p role="status" className="engagement-notice">{notice}</p>}
    <div className="engagement-actions">
     <span className="engagement-save-state" data-dirty={dirty}>{dirty?'มีการแก้ไขที่ยังไม่บันทึก':'การตั้งค่าเป็นปัจจุบันแล้ว'}</span>
     <div className="engagement-action-buttons">
      <StudioButton primary type="submit" disabled={busy||!dirty||conflict||!!readError}>{busy?'กำลังบันทึก…':'บันทึกการตั้งค่า'}</StudioButton>
      <StudioButton disabled={busy||!dirty} onClick={reset}>ยกเลิกการแก้ไข</StudioButton>
     </div>
    </div>
   </form>

   <section className="engagement-section engagement-phones-panel" aria-label="สถานะรายเครื่อง">
    <div className="engagement-section-header">
     <div>
      <h2>สถานะรายเครื่อง</h2>
      <small>แสดงเครื่องและช่องที่กำลังทำแบบเรียลไทม์ · งานอัปโหลดมีสิทธิ์แทรกและใช้เครื่องก่อนเสมอ</small>
     </div>
     {actionableDevices.length>0&&<StudioButton disabled={busy} onClick={()=>void triggerAllDevices()}>
      {actionableDevices.some(d=>d.paused)?'เริ่มการทำงานทุกเครื่อง':'กระตุ้นการทำงานทุกเครื่อง'}
     </StudioButton>}
    </div>
    <StudioError message={phoneError}/>
    {!devices.length?<p className="engagement-help">ยังไม่มีโทรศัพท์ที่ลงทะเบียน</p>:<div className="engagement-phone-grid">
     {devices.map(d=>{
      const channels=d.channels??[];
      const active=d.activeChannel??null;
      const doneCh=d.completedChannels??channels.filter(c=>c.status==='COMPLETED').length;
      const totalCh=d.totalChannels??channels.length;
      const clipsTotal=d.totalClipsDone??channels.reduce((sum,c)=>sum+c.clipsDone,0);
      const pct=computePhoneProgressPct(d,status.policy.value.channelMinutes);
      return <article key={d.serial} className="engagement-phone-card" data-state={d.state.toLowerCase()}>
       <div className="engagement-phone-top">
        <div className="engagement-phone-identity">
         <strong>{d.name||d.serial}</strong>
         <small>{d.serial}{d.paused?' · พักเครื่องไว้':''}</small>
        </div>
        <span className={`engagement-badge state-${d.state.toLowerCase()}`}>
         <i aria-hidden="true"/>
         {stateLabels[d.state]}
        </span>
       </div>

       <div className="engagement-telemetry-grid">
        <div className="engagement-telemetry-cell" data-active={active?.status==='RUNNING'}>
         <span className="engagement-meta-label">
          {active?.status==='RUNNING'?'ช่องปัจจุบัน · กำลังทำ':active?.status==='COMPLETED'?'ช่องปัจจุบัน · เสร็จแล้ว':'ช่องปัจจุบัน · รอคิวถัดไป'}
         </span>
         {active?<>
          <div className="engagement-active-channel">
           <strong>{active.name}</strong>
           <span className="engagement-account-tag">@{active.accountId}</span>
          </div>
          <small className="engagement-meta-sub">
           {active.targetClips===0
            ?'เป้าหมาย 0 คลิป (ยังไม่มีอัปโหลดวันนี้)'
            :active.status==='RUNNING'
            ?(active.targetClips!==null&&active.clipsDone>=active.targetClips
              ?`ทำครบ ${active.clipsDone}/${active.targetClips} คลิปแล้ว · กำลังสลับช่อง`
              :`กำลังทำคลิปที่ ${active.clipsDone+(active.clipsSkipped??0)+1}${active.targetClips!==null?` จากเป้า ${active.targetClips} คลิป`:active.remainingMinutes!==null?` · เหลือเวลาช่อง ~${active.remainingMinutes} นาที`:''}`)
            :active.status==='COMPLETED'
            ?`ทำครบแล้ววันนี้ · รวม ${active.clipsDone}${active.targetClips!==null?`/${active.targetClips}`:''} คลิป`
            :`ลำดับที่ ${active.order}/${totalCh} · ทำแล้ว ${active.clipsDone}${active.targetClips!==null?`/${active.targetClips}`:''} คลิป${active.remainingMinutes!==null?` · เหลือ ${active.remainingMinutes} นาที`:''}`}
          </small>
         </>:<>
          <strong className="engagement-empty-channel">ยังไม่มีช่องที่ผูกกับเครื่องนี้</strong>
          <small className="engagement-meta-sub">ตั้งค่าผูกช่องได้ที่หน้า โทรศัพท์และช่อง</small>
         </>}
        </div>

        <div className="engagement-telemetry-cell">
         <div className="engagement-progress-head">
          <span className="engagement-meta-label">ความคืบหน้าวันนี้</span>
          <b>เสร็จแล้ว {doneCh}/{totalCh} ช่อง · ทำแล้วรวม {clipsTotal} คลิป</b>
         </div>
         <div
          className={`engagement-progress-track${d.state==='RUNNING'?' is-active':''}`}
          role="progressbar"
          aria-label={`ความคืบหน้า ${d.name||d.serial}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
         >
          <span style={{width:`${pct}%`}}/>
          {d.state==='RUNNING'&&<i aria-hidden="true"/>}
         </div>
         <small className="engagement-meta-sub">
          {d.state==='RUNNING'&&active
           ?`กำลังทำงานช่องที่ ${active.order} จาก ${totalCh} ช่องบนเครื่องนี้`
           :totalCh>0&&doneCh>=totalCh
           ?'ครบทุกช่องของเครื่องนี้ในรอบวันนี้แล้ว'
           :totalCh>0
           ?`รอคิวอีก ${Math.max(0,totalCh-doneCh)} ช่อง`
           :'ยังไม่มีคิวช่อง'}
         </small>
        </div>
       </div>

       <div className="engagement-live-box">
        <div className="engagement-help">{d.message}</div>
        {d.cooldownSeconds!==null&&<span className="engagement-count-pill">เวลาพักรอบนี้ {d.cooldownSeconds} วินาที</span>}
       </div>

       {channels.length>0&&<div className="engagement-channel-list" aria-label={`ลำดับช่องของ ${d.name||d.serial}`}>
        <div className="engagement-channel-list-head">
         <span>ลำดับช่องบนเครื่อง ({channels.length} ช่อง)</span>
         <span>ผลงานวันนี้ / สถานะ</span>
        </div>
        {channels.map(ch=><div key={ch.channelId} className="engagement-channel-item" data-status={ch.status.toLowerCase()}>
         <div className="engagement-channel-ident">
          <span className="engagement-channel-order">#{ch.order}</span>
          <div>
           <strong>{ch.name}</strong>
           <small>@{ch.accountId}</small>
          </div>
         </div>
         <div className="engagement-channel-metrics">
          <span className="engagement-channel-clips">
           {ch.targetClips===0
            ?`${ch.clipsDone} / 0 คลิป (ไม่มีอัปโหลด)`
            :ch.targetClips!==null
            ?`${ch.clipsDone} / ${ch.targetClips} คลิป`
            :ch.remainingMinutes!==null&&ch.status!=='COMPLETED'
            ?`${ch.clipsDone} คลิป · เหลือ ${ch.remainingMinutes} นาที`
            :`${ch.clipsDone} คลิป`}
          </span>
          {!!ch.clipsSkipped&&<span className="engagement-channel-clips">ข้าม {ch.clipsSkipped} คลิป</span>}
          <span className={`engagement-ch-chip status-${ch.status.toLowerCase()}`}>
           <i aria-hidden="true"/>
           {channelStatusLabels[ch.status]}
          </span>
         </div>
        </div>)}
       </div>}

       {canTrigger(d)&&<div className="engagement-phone-footer">
        <StudioButton primary={d.paused} disabled={busy} onClick={()=>void resumeDevice(d)}>
         {needsFreshInspection(d)?'ทำต่อหลังตรวจเครื่อง':d.paused?'เริ่มการทำงาน':'กระตุ้นการทำงาน'}
        </StudioButton>
       </div>}
      </article>;
     })}
    </div>}
   </section>
  </div>}
 </div>;
}
