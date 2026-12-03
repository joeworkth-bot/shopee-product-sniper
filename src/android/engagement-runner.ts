import type {ContentService} from '../content/service.js';
import type {DeviceBinding} from '../content/delivery.js';
import type {AndroidQueue} from './queue.js';
import type {AndroidCoordinator} from './coordinator.js';
import type {AppiumSession} from './appium.js';
import type {AndroidPublisher} from './publisher.js';
import {inspectAccount,isVideoAccountProfile,reachAccountProfile} from './accounts.js';
import {requireSafeScreen} from './screen.js';
import {isWarmupSecurityError} from './warmup.js';
import {UploadRecovery} from './recovery.js';
import {channelControl,managedChannels} from '../content/lifecycle.js';
import {EngagementClipOpenTimeout,EngagementLedger,commentEngagementPost,engagementClipId,engagementDwellSeconds,likeEngagementPost,openEngagementPost} from './engagement.js';
import {readEngagementPolicy} from './engagement-policy.js';
import {EngagementSchedule,dailyUploadCompletion,engagementCycleDate,engagementWindow,uploadNeedsPhone} from './engagement-scheduler.js';
import {createHash} from 'node:crypto';
import {validTime} from './contracts.js';

type RunnerState='WAITING'|'RUNNING'|'COMPLETED'|'NEEDS_ACTION';
export interface EngagementRunnerStatus {serial:string;state:RunnerState;message:string;updatedAt:string}
export interface EngagementChannelProgress {
 channelId:string;
 name:string;
 accountId:string;
 order:number;
 status:'RUNNING'|'COMPLETED'|'WAITING'|'DEFERRED';
 clipsDone:number;
 clipsSkipped:number;
 targetClips:number|null;
 startedAt:string|null;
 remainingMinutes:number|null;
 lastPostId:string|null;
}
export interface EngagementDeviceStatus {
 serial:string;
 name:string;
 deviceRevision:number;
 paused:boolean;
 state:RunnerState;
 message:string;
 updatedAt:string|null;
 cooldownSeconds:number|null;
 completedChannels:number;
 totalChannels:number;
 totalClipsDone:number;
 activeChannel:EngagementChannelProgress|null;
 channels:EngagementChannelProgress[];
}
const statusKey=(serial:string)=>`android-engagement:runner:${serial}`;
const returnReserveMs=30000;
class EngagementYield extends Error {}
type BetweenCandidate=NonNullable<ReturnType<EngagementSchedule['betweenUpload']>>;

/** A back may dismiss the keyboard while leaving the comment editor open. */
export async function returnToEngagementVideo(phone:AppiumSession,accountId:string,check:()=>void):Promise<void>{
 const isVideo=(screen:ReturnType<typeof requireSafeScreen>)=>screen.some(node=>node.text==='@'+accountId)&&screen.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon');
 const isOverlay=(screen:ReturnType<typeof requireSafeScreen>)=>screen.some(node=>['show the sum of comments','click to comment now','click to add a comment','send comment now','close product panel'].includes(node.description));
 for(let step=0;step<=5;step++){
  check();let screen=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
  if(isVideo(screen)||(step>0&&isVideoAccountProfile(screen,accountId)))return;
  if(step>0&&(!isOverlay(screen)||step>=3)){
   for(let poll=0;poll<6;poll++){
    await new Promise(resolve=>setTimeout(resolve,250));
    check();screen=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
    if(isVideo(screen)||isVideoAccountProfile(screen,accountId))return;
    if(isOverlay(screen))break;
   }
  }
  if(!isOverlay(screen)||step===5)throw Error('กลับไปยังคลิปเดิมไม่ได้');
  check();await phone.back();await new Promise(resolve=>setTimeout(resolve,300));
 }
}

/** A single false scroll result can precede newly loaded cards; reaching the bottom ends the channel. */
export async function seekEngagementCard(phone:AppiumSession,publisher:AndroidPublisher,target:DeviceBinding,index:number,check:()=>void):Promise<boolean>{
 if(!Number.isSafeInteger(index)||index<0)throw Error('Invalid profile card index');
 check();await publisher.videoProfile(phone,target);let previous='',stable=0;
 for(let step=0;step<100;step++){
  check();const snapshot=await phone.snapshot(),screen=requireSafeScreen(snapshot);
  if(!isVideoAccountProfile(screen,target.accountId))throw Error('บัญชีในหน้าโปรไฟล์เปลี่ยนแล้ว');
  const cards=screen.filter(node=>/^click video \d+$/.test(node.description));
  const indices=cards.map(node=>Number(node.description.slice('click video '.length)));
  if(indices.some(value=>!Number.isSafeInteger(value))||new Set(indices).size!==indices.length)throw Error('ลำดับคลิปบนหน้าโปรไฟล์ไม่ชัดเจน');
  if(indices.includes(index))return true;
  if(index===0&&!cards.length&&screen.some(node=>['ไม่มีโพสต์','ยังไม่มีวิดีโอ','No posts yet'].includes(node.text)))return false;
  if(!cards.length){if(step<10&&!screen.some(node=>['ไม่มีโพสต์','ยังไม่มีวิดีโอ','No posts yet'].includes(node.text))){await new Promise(resolve=>setTimeout(resolve,400));continue;}throw Error('หน้าโปรไฟล์ยังโหลดคลิปไม่ครบ');}
  if(index>Math.max(...indices)&&typeof phone.scroll!=='function')return false;
  const signature=JSON.stringify(cards.map(node=>[node.description,node.bounds]));
  stable=signature===previous?stable+1:0;previous=signature;
  if(stable>=2&&index>Math.max(...indices))return false;
  if(stable>=6)throw Error('ยังยืนยันคลิปถัดไปหรือจุดสิ้นสุดของช่องไม่ได้');
  check();await phone.scroll(index<Math.min(...indices)?'up':'down');
  await new Promise(resolve=>setTimeout(resolve,300));
 }
 throw Error('ค้นหาคลิปเกินจำนวนหน้าที่ตรวจได้');
}

/** Swipe up in the video feed to advance to the next clip, or fall back to profile card selection. */
export async function advanceEngagementPost(phone:AppiumSession,publisher:AndroidPublisher,target:DeviceBinding,nextCardIndex:number,expectedPostId:string|null,check:()=>void):Promise<string|null>{
 if(phone.device.serial!==target.serial||!Number.isSafeInteger(nextCardIndex)||nextCardIndex<0)throw Error('Engagement target conflict');
 check();const before=requireSafeScreen(await phone.snapshot());
 if(before.some(node=>node.text==='@'+target.accountId)&&before.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon')&&typeof phone.scroll==='function'){
  const beforeId=engagementClipId(before,target.accountId,0);
  check();await phone.scroll('down');check();
  await new Promise(resolve=>setTimeout(resolve,450));
  const after=requireSafeScreen(await phone.snapshot());
  if(after.some(node=>node.text==='@'+target.accountId)&&after.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon')){
   const afterId=engagementClipId(after,target.accountId,0);
   if(afterId!==beforeId)return expectedPostId??engagementClipId(after,target.accountId,nextCardIndex);
  }
  if(after.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon')){
   check();await phone.back();
   for(let attempt=0;attempt<8;attempt++){
    check();const current=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
    if(!current.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon'))break;
    if(attempt<7)await new Promise(resolve=>setTimeout(resolve,200));
   }
  }
 }
 if(!await seekEngagementCard(phone,publisher,target,nextCardIndex,check))return null;
 return openEngagementPost(phone,publisher,target,nextCardIndex,expectedPostId,check);
}

/** Owns phone sessions only after the scheduler and native coordinator both admit them. */
export class EngagementRunner {
 private readonly schedule:EngagementSchedule;
 private readonly ledger:EngagementLedger;
 private readonly workers=new Map<string,Promise<void>>();
 private readonly activeChannelBySerial=new Map<string,string>();
 private closing=false;
 constructor(private readonly service:ContentService,private readonly queue:AndroidQueue,private readonly coordinator:AndroidCoordinator,private readonly publisher:AndroidPublisher,private readonly notify:(key:string,message:string)=>void){
  this.schedule=new EngagementSchedule(service,queue);
  this.ledger=new EngagementLedger(service.store);
 }

 status(serial:string):EngagementRunnerStatus|null{return this.service.store.cached<EngagementRunnerStatus>(statusKey(serial))??null;}
 requiresInspection(serial:string,at:string):boolean {
  return this.status(serial)?.state==='NEEDS_ACTION'||readEngagementPolicy(this.service.store).value.mode==='scheduled'&&Object.keys(this.schedule.read(serial,at)?.deferred??{}).length>0;
 }
 devices(at=new Date().toISOString()):EngagementDeviceStatus[]{
  const policy=readEngagementPolicy(this.service.store).value,today=engagementCycleDate(policy,at),nowMs=validTime(at);
  const channelNames=new Map(this.service.store.channels().map(ch=>[ch.id,ch.name]));
  const enrich=(base:{serial:string;name:string;deviceRevision:number;paused:boolean;state:RunnerState;message:string;updatedAt:string|null;cooldownSeconds:number|null}):EngagementDeviceStatus=>{
   const eligible=this.bindings(base.serial);
   const sched=this.schedule.read(base.serial,at);
   const sortedEligible=[...eligible].sort((a,b)=>b.order-a.order);
   const orderedBindings=sched
    ?[
      ...sched.order.map(id=>eligible.find(b=>b.channelId===id)).filter((b):b is NonNullable<typeof b>=>!!b),
      ...sortedEligible.filter(b=>!sched.order.includes(b.channelId)),
     ]
    :sortedEligible;
   const inMemoryChannelId=this.activeChannelBySerial.get(base.serial);
   const activeInMemory=inMemoryChannelId&&(policy.mode!=='scheduled'||!sched?.completed.includes(inMemoryChannelId))?inMemoryChannelId:undefined;
   const liveChannelId=activeInMemory
    ??(base.state==='RUNNING'?orderedBindings.find(b=>base.message.includes(b.accountId))?.channelId:undefined)
    ??(base.state==='RUNNING'?orderedBindings.find(b=>!sched?.completed.includes(b.channelId)&&!!sched?.started[b.channelId])?.channelId:undefined)
    ??(base.state==='RUNNING'?orderedBindings.find(b=>!sched?.completed.includes(b.channelId))?.channelId:undefined)
    ??null;
   const limitMode=policy.channelLimitMode??'minutes';
   const channels:EngagementChannelProgress[]=orderedBindings.map((b,idx)=>{
    const isCompleted=policy.mode==='scheduled'&&!!sched?.completed.includes(b.channelId);
    const status:EngagementChannelProgress['status']=isCompleted?'COMPLETED':policy.mode==='scheduled'&&sched?.deferred[b.channelId]?'DEFERRED':base.state==='RUNNING'&&b.channelId===liveChannelId?'RUNNING':'WAITING';
    const clipsSkipped=sched?.skipped[b.channelId]??0;
    const clipsDone=(sched?.nextCard[b.channelId]??0)-clipsSkipped;
    const targetClips=policy.mode==='betweenUploads'?2:policy.mode==='scheduled'?this.schedule.channelClipLimit(policy,b.accountId,at):null;
    const startedAt=sched?.started[b.channelId]??null;
    const deadline=policy.mode==='scheduled'&&limitMode==='minutes'&&sched&&startedAt&&!isCompleted
     ?this.schedule.channelDeadline(sched,b.channelId,policy,at)
     :null;
    const remainingMinutes=policy.mode==='scheduled'&&limitMode==='minutes'&&startedAt!==null
     ?(isCompleted?0:Math.max(0,Math.ceil(((deadline??(validTime(startedAt)+policy.channelMinutes*60000))-nowMs)/60000)))
     :null;
    const lastPostId=sched?.lastPost[b.channelId]??null;
    return {
     channelId:b.channelId,
     name:channelNames.get(b.channelId)??b.channelId,
     accountId:b.accountId,
     order:idx+1,
     status,
     clipsDone,
     clipsSkipped,
     targetClips,
     startedAt,
     remainingMinutes,
     lastPostId,
    };
   });
   const activeChannel=channels.find(c=>c.status==='RUNNING')
    ??channels.find(c=>c.startedAt!==null&&c.status!=='COMPLETED')
    ??channels.find(c=>c.status==='WAITING')
    ??channels[channels.length-1]
    ??null;
   const completedChannels=channels.filter(c=>c.status==='COMPLETED').length;
   const totalChannels=channels.length;
   const totalClipsDone=channels.reduce((sum,c)=>sum+c.clipsDone,0);
   return {...base,completedChannels,totalChannels,totalClipsDone,activeChannel,channels};
  };
  return this.queue.devices().map(entry=>{
   const serial=entry.value.serial,rawSaved=this.status(serial),saved=rawSaved&&(rawSaved.state==='NEEDS_ACTION'||engagementCycleDate(policy,rawSaved.updatedAt)===today)?rawSaved:null,qState=this.queue.deviceState(serial),cooldownSeconds=qState.cooldownSeconds??null;
   if(saved?.state==='NEEDS_ACTION'||(!this.workers.has(serial)&&this.hasUnboundPending(serial)))return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:entry.value.paused,state:'NEEDS_ACTION',message:saved?.state==='NEEDS_ACTION'?saved.message:'ผลการกดหัวใจหรือคอมเมนต์ยังไม่แน่ชัด ต้องตรวจบนโทรศัพท์',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   if(this.workers.has(serial))return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:entry.value.paused,state:'RUNNING',message:saved?.state==='RUNNING'?saved.message:'กำลังทำงานบนโทรศัพท์',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   if(policy.mode==='off')return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:entry.value.paused,state:'WAITING',message:'สถานะปิด',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   if(new UploadRecovery(this.service.store).phone(serial).held)return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:entry.value.paused,state:'WAITING',message:'พักเครื่องรอตรวจอัปโหลด',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   if(entry.value.paused)return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:true,state:'WAITING',message:'พักเครื่องไว้',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   const eligible=this.bindings(serial);
   if(!eligible.length)return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:false,state:'WAITING',message:'ไม่มีช่องพร้อมใช้งาน',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   if(policy.mode==='betweenUploads'){
    if(uploadNeedsPhone(this.queue,serial,at))return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:false,state:'WAITING',message:'คิวอัปโหลดแทรก · รออัปโหลด',updatedAt:saved?.updatedAt??null,cooldownSeconds});
    const msg=(saved?.state==='WAITING'?saved.message:'')||(cooldownSeconds?`ใช้เวลาพักที่สุ่มได้จริง ${cooldownSeconds} วินาที`:'รออัปโหลดรอบถัดไป');
    return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:false,state:'WAITING',message:msg,updatedAt:saved?.updatedAt??null,cooldownSeconds});
   }
   const sched=this.schedule.read(serial,at);
   if(sched&&eligible.every(b=>sched.completed.includes(b.channelId)))return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:false,state:'COMPLETED',message:'ครบช่องที่กำหนดแล้ว (หมดเวลาช่องหรือครบคลิป)',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   if(!engagementWindow(policy,at))return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:false,state:'WAITING',message:policy.startMode==='fixed'?`รอช่วงเวลา ${policy.startTime}–${policy.endTime} น.`:`อยู่นอกช่วงเวลา (สิ้นสุด ${policy.endTime} น.)`,updatedAt:saved?.updatedAt??null,cooldownSeconds});
   if(policy.startMode==='afterUpload'){
    const comp=dailyUploadCompletion(this.service,this.queue,serial,at,today);
    if(!comp.complete)return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:false,state:'WAITING',message:comp.reason??'รออัปโหลดประจำวันเสร็จ',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   }
   if(uploadNeedsPhone(this.queue,serial,at))return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:false,state:'WAITING',message:'คิวอัปโหลดแทรก',updatedAt:saved?.updatedAt??null,cooldownSeconds});
   return enrich({serial,name:entry.value.name,deviceRevision:entry.revision,paused:false,state:'WAITING',message:saved?.state==='WAITING'?saved.message:'พร้อมทำงานตามกำหนดเวลา',updatedAt:saved?.updatedAt??null,cooldownSeconds});
  });
 }
 private save(serial:string,state:RunnerState,message:string){this.service.store.cache(statusKey(serial),{serial,state,message,updatedAt:new Date().toISOString()} satisfies EngagementRunnerStatus);}
 private bindings(serial:string){const managed=managedChannels(this.service.store);return this.queue.bindings().map(item=>item.value).filter(binding=>binding.serial===serial&&binding.enabled&&!binding.paused&&(!managed||channelControl(this.service.store,binding.channelId).state==='ACTIVE'));}
 private hasUnboundPending(serial:string):boolean {
  const accounts=this.queue.bindings().map(item=>item.value).filter(binding=>binding.serial===serial).map(binding=>binding.accountId.toLowerCase());
  const hearts=this.service.store.db.prepare("SELECT 1 FROM meta_cache WHERE key LIKE 'android-engagement:heart:%' AND json_extract(json,'$.accountId')=? AND json_extract(json,'$.state')='PENDING' AND (json_type(json,'$.postId') IS NOT 'text' OR trim(json_extract(json,'$.postId'))='') LIMIT 1");
  const comments=this.service.store.db.prepare("SELECT 1 FROM android_engagement_comments WHERE account_id=? AND state='PENDING' AND coalesce(json_extract(json,'$.draft'),0)=0 AND trim(post_id)='' LIMIT 1");
  return accounts.some(accountId=>!!hearts.get(accountId)||!!comments.get(accountId));
 }

 private pausePhone(serial:string):void {
  const device=this.queue.devices().find(item=>item.value.serial===serial);
  if(device&&!device.value.paused)this.queue.putDevice(device.revision,{...device.value,paused:true});
 }

 private async park(phone:AppiumSession,accountId:string|undefined,check:()=>void):Promise<void>{
  check();let screen=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
  if(screen.some(node=>['show the sum of comments','click to comment now','click to add a comment','send comment now','close product panel'].includes(node.description))){
   if(!accountId)throw Error('ไม่พบบัญชีสำหรับตรวจหน้าคอมเมนต์ก่อนคืนเครื่อง');
   await returnToEngagementVideo(phone,accountId,check);
   screen=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
  }
  if(screen.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon')&&typeof phone.back==='function'){
   check();await phone.back();
   for(let attempt=0;attempt<8;attempt++){
    check();const current=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
    if(!current.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon'))break;
    if(attempt<7)await new Promise(resolve=>setTimeout(resolve,200));
   }
  }
  await reachAccountProfile(phone,accountId);
  await inspectAccount(phone,accountId);
 }

 /** usbProof must come from the current server-side USB inventory, not the request body. */
 resume(serial:string,deviceRevision:number,usbProof:{connected:boolean;checkedAt:string},at=new Date().toISOString()):void {
  this.service.store.db.transaction(()=>{
  const now=validTime(at),current=this.status(serial),device=this.queue.devices().find(item=>item.value.serial===serial);
  if(current&&current.serial!==serial||!this.requiresInspection(serial,at)||!device||device.revision!==deviceRevision||device.value.paused)throw Error('สถานะเครื่องเปลี่ยนแล้ว กรุณาตรวจใหม่');
  if(this.coordinator.isBusy(serial)||this.queue.deviceState(serial).lease||this.queue.deviceItems(serial,'IN_PROGRESS','UNCERTAIN').length||this.hasUnboundPending(serial))throw Error('ตรวจผลการกดหัวใจ คอมเมนต์ และอัปโหลดที่ค้างก่อนทำต่อ');
  const usbTime=validTime(usbProof.checkedAt);
  if(!usbProof.connected||usbTime>now||now-usbTime>15000)throw Error('ตรวจ USB ใหม่ก่อนทำต่อ');
  const checked=this.service.store.cached<{inspection?:{shopee?:{version?:string|null}};proof?:{serial?:string;accountId?:string;username?:string;verifiedAt?:string}}>('device-inspection:'+serial),proof=checked?.proof;
  const proofTime=proof?.verifiedAt?validTime(proof.verifiedAt):0;
  if(!checked?.inspection?.shopee?.version||!proof?.accountId||proof.serial!==serial||proof.username!==proof.accountId||current&&proofTime<validTime(current.updatedAt)||proofTime>now||now-proofTime>300000||!this.queue.bindings().some(binding=>binding.value.serial===serial&&binding.value.accountId===proof.accountId&&binding.value.enabled&&!binding.value.paused)||!this.queue.switchingReady(serial))throw Error('ตรวจบัญชีบนเครื่องใหม่ก่อนทำต่อ');
  this.schedule.clearDeferrals(serial,at);
  this.save(serial,'WAITING','ตรวจเครื่องแล้ว รอรอบถัดไป');
  }).immediate();
 }

 tick(at=new Date().toISOString()):void {
  if(this.closing)return;
  const policy=readEngagementPolicy(this.service.store).value;
  if(policy.mode==='off')return;
  for(const entry of this.queue.devices()){
   const serial=entry.value.serial;
   if(entry.value.paused||this.coordinator.isBusy(serial)||this.workers.has(serial)||new UploadRecovery(this.service.store).phone(serial).held)continue;
   const status=this.status(serial);
   if(status?.state==='NEEDS_ACTION'&&!['Engagement heart result is uncertain','ผลคอมเมนต์ยังไม่แน่ชัด ต้องตรวจบนโทรศัพท์ก่อนทำต่อ'].includes(status.message))continue;
   if(this.hasUnboundPending(serial)){this.save(serial,'NEEDS_ACTION','ผลการกดหัวใจหรือคอมเมนต์ยังไม่แน่ชัด ต้องตรวจบนโทรศัพท์');continue;}
   const dropDraft=this.service.store.db.prepare("DELETE FROM android_engagement_comments WHERE account_id=? AND state='PENDING' AND json_extract(json,'$.draft')=1");
   for(const binding of this.bindings(serial))dropDraft.run(binding.accountId.toLowerCase());
   if(policy.mode==='betweenUploads'){
    const candidate=this.schedule.betweenUpload(serial,at,returnReserveMs);
    if(!candidate)continue;
    const work=this.runBetween(serial,candidate).finally(()=>this.workers.delete(serial));
    this.workers.set(serial,work);
    continue;
   }
   const window=engagementWindow(policy,at);
   if(!window||this.schedule.shouldStop(serial,at))continue;
   const previous=this.schedule.read(serial,at);
   const eligible=this.bindings(serial);
   if(!eligible.length)continue;
   if(previous&&eligible.every(binding=>previous.completed.includes(binding.channelId)))continue;
   if(previous&&eligible.every(binding=>previous.completed.includes(binding.channelId)||previous.deferred[binding.channelId])){
    this.save(serial,'NEEDS_ACTION',eligible.map(binding=>previous.deferred[binding.channelId]).filter(Boolean).join(' · '));
    continue;
   }
   const remaining=Math.floor((window.end-returnReserveMs-Date.now())/1000);
   if(engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,remaining)===null)continue;
   const work=this.runScheduled(serial,window.end).finally(()=>this.workers.delete(serial));
   this.workers.set(serial,work);
  }
 }

 private async actOnClip(phone:AppiumSession,target:DeviceBinding,postId:string,comments:string[],check:()=>void):Promise<boolean>{
  const accountId=target.accountId.toLowerCase();
  const heartKey='android-engagement:heart:'+createHash('sha256').update(accountId+'\0'+postId).digest('hex');
  // The generated clip ID can change with caption rendering. Fence its slot too while an intent is pending.
  const slot=postId.match(/^clip_(\d+)_/)?.[0];
  check();
  const stored=this.service.store.db.prepare(`SELECT json_extract(json,'$.postId') FROM meta_cache
   WHERE key LIKE 'android-engagement:heart:%' AND json_extract(json,'$.accountId')=? AND json_extract(json,'$.state')='PENDING'
   UNION SELECT post_id FROM android_engagement_comments WHERE account_id=? AND state='PENDING' AND coalesce(json_extract(json,'$.draft'),0)=0`).pluck().all(accountId,accountId);
  const pending=stored.filter((id):id is string=>typeof id==='string'&&id.trim()!=='');
  if(pending.length!==stored.length)throw Error('ตรวจผลการกดที่ยังไม่ผูกคลิปก่อนทำต่อ');
  if(pending.some(id=>id===postId||slot&&id.startsWith(slot)))return false;
  const priorSlots=pending.map(id=>id.match(/^clip_(\d{1,15})_[a-f0-9]{24}$/)?.[1]).filter(id=>id!==undefined);
  if(priorSlots.length){
   const screen=requireSafeScreen(await phone.snapshot());
   if(!screen.some(node=>node.text==='@'+target.accountId))throw Error('Engagement video account conflict');
   if(priorSlots.some(index=>pending.includes(engagementClipId(screen,accountId,Number(index)))))return false;
  }
  try{
   await likeEngagementPost(phone,this.publisher,target,postId,check,()=>{
    this.service.store.db.transaction(()=>{
     const prior=this.service.store.cached<{state:string}>(heartKey);
     if(prior?.state==='PENDING')throw Error('ผลการกดหัวใจยังไม่แน่ชัด ต้องตรวจบนโทรศัพท์');
     this.service.store.cache(heartKey,{accountId:target.accountId.toLowerCase(),postId,state:'PENDING'});
    }).immediate();
   });
   this.service.store.cache(heartKey,{accountId:target.accountId.toLowerCase(),postId,state:'CONFIRMED'});
  }catch(error){
   if(error instanceof Error&&error.message==='Engagement heart result is uncertain')return false;
   if(!(error instanceof Error&&['Engagement video tap is obstructed','Engagement heart state unmapped'].includes(error.message)))throw error;
  }
  const result=await commentEngagementPost(phone,this.publisher,target,postId,this.ledger,comments,check);
  await returnToEngagementVideo(phone,target.accountId,check);
  return result!=='uncertain';
 }

 private async runBetween(serial:string,candidate:BetweenCandidate):Promise<void>{
  const publication=candidate.publication,previous=candidate.previousPublication;
  const receipt=candidate.receipt,hardEnd=candidate.secondUntil+returnReserveMs;
  let returning=false,security=false,clipDeadline=candidate.firstUntil,visitedSecond=false;
  const check=()=>{
   const now=Date.now();if(now>=hardEnd)throw new EngagementYield('หมดเวลาพักระหว่างงาน');
   if(returning)return;
   const policy=readEngagementPolicy(this.service.store).value,delay=this.queue.policy().value,state=this.queue.deviceState(serial);
   if(this.closing||policy.mode!=='betweenUploads'||!delay.enabled||!delay.publishingEnabled||delay.minDelaySeconds===0&&delay.maxDelaySeconds===0||state.lease||state.cooldownToken!==receipt.attemptId||!this.bindings(serial).some(binding=>binding.channelId===receipt.channelId&&binding.accountId===receipt.accountId)||this.queue.devices().find(item=>item.value.serial===serial)?.value.paused!==false||new UploadRecovery(this.service.store).phone(serial).held||now>=clipDeadline)throw new EngagementYield('คืนเครื่องให้งานอัปโหลด');
  };
  this.activeChannelBySerial.set(serial,receipt.channelId);
  this.save(serial,'RUNNING','กำลังตรวจคลิปที่เพิ่งอัปโหลด');
  try{
   await this.coordinator.withPhone(serial,async phone=>{
    try{
     const binding=this.bindings(serial).find(item=>item.channelId===receipt.channelId&&item.accountId===receipt.accountId);
     if(!binding||!this.schedule.claimBetween(serial,receipt.attemptId,new Date().toISOString(),returnReserveMs))throw new EngagementYield('คิวอัปโหลดเปลี่ยนแล้ว');
     const target:DeviceBinding={serial,channelId:binding.channelId,accountId:binding.accountId};
     const postId=await openEngagementPost(phone,this.publisher,target,0,publication?.postId??null,check);
     clipDeadline=candidate.secondUntil;
     const firstProcessed=await this.actOnClip(phone,target,postId,readEngagementPolicy(this.service.store).value.comments,check);
     while(firstProcessed&&Date.now()<candidate.firstUntil){
      const remaining=candidate.firstUntil-Date.now();await new Promise(resolve=>setTimeout(resolve,Math.min(3000,remaining)));
      if(Date.now()>=candidate.firstUntil)break;
      check();requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
     }
     if(!publication||previous){
      this.save(serial,'RUNNING','กำลังตรวจคลิปก่อนหน้า');
      const prevId=await advanceEngagementPost(phone,this.publisher,target,1,previous?.postId??null,check);
      if(prevId!==null){
       visitedSecond=true;
       clipDeadline=hardEnd;
       const secondProcessed=await this.actOnClip(phone,target,prevId,readEngagementPolicy(this.service.store).value.comments,check);
       while(secondProcessed&&Date.now()<candidate.secondUntil){
        const remaining=candidate.secondUntil-Date.now();await new Promise(resolve=>setTimeout(resolve,Math.min(3000,remaining)));
        if(Date.now()>=candidate.secondUntil)break;
        check();requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
       }
      }
     }
    }catch(error){security=isWarmupSecurityError(error);throw error;}
    finally{
     returning=true;
     if(security)this.pausePhone(serial);
     else try{await this.park(phone,receipt.accountId,check);}catch(error){security=isWarmupSecurityError(error);this.pausePhone(serial);throw error;}
    }
   },undefined,undefined,{engagement:true,timeoutMs:Math.max(1,hardEnd-Date.now()),check});
   this.save(serial,'WAITING',visitedSecond?'ตรวจคลิปใหม่และคลิปก่อนหน้าแล้ว รออัปโหลดรอบถัดไป':'ข้ามคลิปก่อนหน้าเพราะยังไม่มีคลิปถัดไป');
  }catch(error){this.handleError(serial,error,security);}
  finally{this.activeChannelBySerial.delete(serial);}
 }

 private handleError(serial:string,error:unknown,security:boolean):void{
  if(error instanceof EngagementYield){
   if(!this.hasUnboundPending(serial)){this.save(serial,'WAITING',error.message);return;}
   this.save(serial,'NEEDS_ACTION','ผลการกดหัวใจหรือคอมเมนต์ยังไม่แน่ชัด ต้องตรวจบนโทรศัพท์ก่อนทำต่อ');
   this.notify('engagement-'+serial,'ผลการกดหัวใจหรือคอมเมนต์ยังไม่แน่ชัด ต้องตรวจบนโทรศัพท์ก่อนทำต่อ');return;
  }
  const message=error instanceof Error?error.message:'ตรวจการทำงานบนโทรศัพท์';
  if(!security&&!this.hasUnboundPending(serial)&&/Android device (?:disconnected|offline)|Device is not on USB/i.test(message)){
   this.save(serial,'WAITING','รอเชื่อมต่อ USB ของโทรศัพท์');return;
  }
  this.save(serial,'NEEDS_ACTION',message);
  if(security||isWarmupSecurityError(error)){
    this.pausePhone(serial);
  }
  this.notify('engagement-'+serial,message);
 }

 private async runScheduled(serial:string,end:number):Promise<void>{
  let returning=false,inClip=false,account:string|undefined,security=false;
  const check=()=>{
   const now=Date.now();
   if(now>=end)throw new EngagementYield('หมดเวลาการทำงาน');
   if(returning)return;
   if(this.closing||(!inClip&&now>=end-returnReserveMs)||this.schedule.shouldStop(serial,new Date(now).toISOString())||account!==undefined&&!this.bindings(serial).some(binding=>binding.accountId===account))throw new EngagementYield('คืนเครื่องให้งานอัปโหลด');
  };
  this.save(serial,'RUNNING','กำลังตรวจบัญชีบนโทรศัพท์');
  try{
   await this.coordinator.withPhone(serial,async phone=>{
    try{
     const active=await inspectAccount(phone);check();
     let state=this.schedule.begin(serial,active.accountId,new Date().toISOString());
     const bindings=this.bindings(serial);
     for(const channelId of state.order){
      const binding=bindings.find(value=>value.channelId===channelId);
      if(!binding||state.completed.includes(channelId)||state.deferred[channelId])continue;
      const policy=readEngagementPolicy(this.service.store).value;
      const clipLimit=this.schedule.channelClipLimit(policy,binding.accountId,new Date().toISOString());
      const priorStarted=state.started[channelId];
      if(clipLimit!==null&&priorStarted&&(state.nextCard[channelId]??0)>=clipLimit){
       state=this.schedule.finishChannel(serial,channelId,new Date().toISOString());continue;
      }
      if(clipLimit===null&&priorStarted&&engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,Math.floor((validTime(priorStarted)+policy.channelMinutes*60000-Date.now())/1000))===null){
       state=this.schedule.finishChannel(serial,channelId,new Date().toISOString());continue;
      }
      if(engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,Math.floor((end-returnReserveMs-Date.now())/1000))===null)break;
      check();
      if(clipLimit!==null&&(state.nextCard[channelId]??0)>=clipLimit){
       if(!priorStarted)state=this.schedule.startChannel(serial,channelId,new Date().toISOString());
       state=this.schedule.finishChannel(serial,channelId,new Date().toISOString());continue;
      }
      account=binding.accountId;
      this.activeChannelBySerial.set(serial,channelId);
      state=this.schedule.startChannel(serial,channelId,new Date().toISOString());
      const target:DeviceBinding={channelId,accountId:binding.accountId,serial};
      const channelEnd=this.schedule.channelDeadline(state,channelId,policy,new Date().toISOString());
      if(channelEnd===null)throw new EngagementYield('หมดช่วงเวลาของช่อง');
      const channelBudgetEnd=clipLimit===null?validTime(state.started[channelId]!)+policy.channelMinutes*60000:null;
      if(channelBudgetEnd!==null&&engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,Math.floor((channelBudgetEnd-Date.now())/1000))===null){
       state=this.schedule.finishChannel(serial,channelId,new Date().toISOString());continue;
      }
      let next=state.nextCard[channelId]??0;
      if(engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,Math.floor((Math.min(channelEnd,end-returnReserveMs)-Date.now())/1000))===null)break;
      const leaveChannelIfBudgetSpent=async():Promise<boolean>=>{
       const exhausted=clipLimit!==null?next>=clipLimit:channelBudgetEnd!==null&&engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,Math.floor((channelBudgetEnd-Date.now())/1000))===null;
       if(!exhausted)return false;
       state=this.schedule.finishChannel(serial,channelId,new Date().toISOString());
       this.activeChannelBySerial.delete(serial);
       if(engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,Math.floor((end-returnReserveMs-Date.now())/1000))!==null&&typeof phone.back==='function'){
        check();await phone.back();
        for(let attempt=0;attempt<8;attempt++){
         check();const current=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
         if(!current.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon'))break;
         if(attempt<7)await new Promise(resolve=>setTimeout(resolve,200));
        }
       }
       return true;
      };
      this.save(serial,'RUNNING',`กำลังตรวจคลิปที่ ${next+1} ของ @${binding.accountId}`);
      if(!await seekEngagementCard(phone,this.publisher,target,next,check)){
       state=this.schedule.finishChannel(serial,channelId,new Date().toISOString());
       this.activeChannelBySerial.delete(serial);
       continue;
      }
      const navigate=async(open:()=>Promise<string|null>):Promise<string|null>=>{
       try{return await open();}catch(error){
        if(!(error instanceof EngagementClipOpenTimeout)||this.hasUnboundPending(serial))throw error;
        state=this.schedule.deferChannel(serial,channelId,error.message,new Date().toISOString());
        this.activeChannelBySerial.delete(serial);
        return null;
       }
      };
      let postId=await navigate(()=>openEngagementPost(phone,this.publisher,target,next,null,check));
      while(postId!==null){
       if(await leaveChannelIfBudgetSpent())break;
       const nextClipSeconds=engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,Math.floor((Math.min(channelEnd,end-returnReserveMs)-Date.now())/1000));
       if(nextClipSeconds===null)break;
       const currentClipEnd=Math.min(channelEnd,end-returnReserveMs,Date.now()+nextClipSeconds*1000);
       inClip=true;
       try{
        const processed=await this.actOnClip(phone,target,postId,policy.comments,check);
        while(processed&&Date.now()<currentClipEnd){
         const remainingMs=currentClipEnd-Date.now();await new Promise(resolve=>setTimeout(resolve,Math.min(3000,remainingMs)));
         if(Date.now()>=currentClipEnd)break;
         check();requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
        }
        state=this.schedule.finishClip(serial,channelId,next,postId,new Date().toISOString(),!processed);
       }finally{inClip=false;}
       next=state.nextCard[channelId]??next+1;
       if(await leaveChannelIfBudgetSpent())break;
       if(engagementDwellSeconds(policy.minSeconds,policy.maxSeconds,Math.floor((Math.min(channelEnd,end-returnReserveMs)-Date.now())/1000))===null)break;
       this.save(serial,'RUNNING',`กำลังตรวจคลิปที่ ${next+1} ของ @${binding.accountId}`);
       postId=await navigate(()=>advanceEngagementPost(phone,this.publisher,target,next,null,check));
       if(postId===null&&!state.deferred[channelId]){
        state=this.schedule.finishChannel(serial,channelId,new Date().toISOString());
        this.activeChannelBySerial.delete(serial);
        break;
       }
      }
     }
     if(bindings.every(binding=>state.completed.includes(binding.channelId)))this.save(serial,'COMPLETED','ครบช่องที่กำหนดแล้ว');
     else if(bindings.every(binding=>state.completed.includes(binding.channelId)||state.deferred[binding.channelId])){
      const message=bindings.map(binding=>state.deferred[binding.channelId]).filter(Boolean).join(' · ');
      this.save(serial,'NEEDS_ACTION',message);
      this.notify('engagement-'+serial,message);
     }
    }catch(error){security=isWarmupSecurityError(error);throw error;}
    finally{
     returning=true;
     if(security)this.pausePhone(serial);
     else try{await this.park(phone,account,check);}catch(error){security=isWarmupSecurityError(error);this.pausePhone(serial);throw error;}
    }
   },undefined,undefined,{engagement:true,timeoutMs:Math.max(1,end-Date.now()),check});
   if(this.status(serial)?.state==='RUNNING')this.save(serial,'WAITING','รอรอบถัดไป');
  }catch(error){this.handleError(serial,error,security);}
  finally{this.activeChannelBySerial.delete(serial);}
 }

 async stop():Promise<void>{this.closing=true;await Promise.allSettled([...this.workers.values()]);}
}
