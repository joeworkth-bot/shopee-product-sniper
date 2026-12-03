import {createHash,randomInt,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {identifier} from '../content/contracts.js';
import type {ContentStore} from '../content/database.js';
import {channelControl,managedChannels} from '../content/lifecycle.js';
import type {ContentService} from '../content/service.js';
import {bangkokDate} from '../core/use-events.js';
import {inspectAccount,reachAccountProfile,selectAccount,type ProfilePromptBudget} from './accounts.js';
import type {AppiumSession} from './appium.js';
import {inPublishingWindow,validTime} from './contracts.js';
import type {AndroidCoordinator} from './coordinator.js';
import {inspectAndroid} from './inspection.js';
import type {AndroidQueue} from './queue.js';
import { UploadRecovery } from './recovery.js';
import {byId,nodes,requireSafeScreen,tapNode,type ScreenNode} from './screen.js';

export const warmupActivitiesSchema=z.object({
 video:z.boolean(),
 live:z.boolean(),
 homeRecommend:z.boolean(),
 customCategory:z.boolean(),
}).strict().refine(v=>v.video||v.live||v.homeRecommend||v.customCategory,'ต้องเปิดอย่างน้อย 1 กิจกรรม');
export type WarmupActivities=z.infer<typeof warmupActivitiesSchema>;
export type WarmupActivityKey=keyof WarmupActivities;

export const WARMUP_ACTIVITY_LABELS:Readonly<Record<WarmupActivityKey,string>>=Object.freeze({
 video:'ดู Shopee Video',
 live:'ดู Shopee Live',
 homeRecommend:'สุ่มดูสินค้าแนะนำหน้าแรก',
 customCategory:'ค้นหาตามหมวดหมู่ที่กำหนด',
});

export const warmupCategoryKeywordSchema=z.string().trim().min(1,'คำค้นหมวดหมู่ต้องไม่ว่าง').max(60,'คำค้นหมวดหมู่ยาวเกิน 60 ตัวอักษร');
export const warmupCategoryListSchema=z.array(warmupCategoryKeywordSchema).max(20,'กำหนดหมวดหมู่ได้สูงสุด 20 คำค้น').transform(list=>[...new Set(list)]);
export const warmupTimeSchema=z.string().regex(/^0[0-4]:[0-5]\d$/,'เวลาต้องอยู่ในรูปแบบ HH:MM ช่วง 00:00–04:45 น.');

export function parseTimeMinutes(hhmm:string):number {
 warmupTimeSchema.parse(hhmm);
 const [h,m]=hhmm.split(':').map(Number);
 return h!*60+m!;
}

export const warmupPolicySchema=z.object({
 enabled:z.boolean(),
 timezone:z.literal('Asia/Bangkok'),
 startTime:warmupTimeSchema,
 endTime:warmupTimeSchema,
 minMinutes:z.number().int().min(5).max(90),
 maxMinutes:z.number().int().min(5).max(90),
 betweenChannelCooldownSeconds:z.number().int().min(0).max(900).default(60),
 activities:warmupActivitiesSchema,
 defaultCategories:warmupCategoryListSchema.refine(list=>list.length>=1,'ต้องมีคำค้นหมวดหมู่เริ่มต้นอย่างน้อย 1 คำ'),
}).strict()
 .refine(v=>v.minMinutes<=v.maxMinutes,'เวลาวอร์มขั้นต่ำต้องไม่เกินเวลาสูงสุด')
 .refine(v=>parseTimeMinutes(v.startTime)<parseTimeMinutes(v.endTime)&&parseTimeMinutes(v.endTime)<=4*60+45,'ช่วงเวลาวอร์มต้องอยู่ระหว่าง 00:00–04:45 น. และเว้นระยะก่อนเวลาโพสต์ 05:00 น.');

export type WarmupPolicy=z.infer<typeof warmupPolicySchema>;

export const DEFAULT_WARMUP_POLICY:Readonly<WarmupPolicy>=Object.freeze({
 enabled:false,
 timezone:'Asia/Bangkok',
 startTime:'00:30',
 endTime:'04:30',
 minMinutes:45,
 maxMinutes:60,
 betweenChannelCooldownSeconds:60,
 activities:{video:true,live:true,homeRecommend:true,customCategory:true},
 defaultCategories:['รองเท้า','รองเท้าแตะ','รองเท้าผู้หญิง'],
});

export const warmupChannelConfigSchema=z.object({
 enabled:z.boolean(),
 categories:warmupCategoryListSchema,
}).strict();
export type WarmupChannelConfig=z.infer<typeof warmupChannelConfigSchema>;

export const DEFAULT_WARMUP_CHANNEL_CONFIG:Readonly<WarmupChannelConfig>=Object.freeze({
 enabled:true,
 categories:[],
});

export type WarmupSessionState='WAITING'|'RUNNING'|'COMPLETED'|'SKIPPED'|'NEEDS_ACTION';
export interface WarmupSessionRecord {
 id:string;
 channelId:string;
 channelName:string;
 serial:string;
 accountId:string;
 localDate:string;
 mode:'scheduled'|'manual';
 state:WarmupSessionState;
 targetMinutes:number;
 elapsedSeconds:number;
 currentActivity:WarmupActivityKey|null;
 currentKeyword:string|null;
 completedActivities:WarmupActivityKey[];
 activityCounts:Record<WarmupActivityKey,number>;
 startedAt:string;
 updatedAt:string;
 finishedAt:string|null;
 parkedOnProfile:boolean;
 error:string|null;
}

export interface WarmupChannelStatus {
 channelId:string;
 channelName:string;
 accountId:string|null;
 serial:string|null;
 deviceName:string|null;
 order:number|null;
 channelActive:boolean;
 readyForWarmup:boolean;
 missingReason:string|null;
 config:{revision:number;value:WarmupChannelConfig};
 effectiveCategories:string[];
 categorySource:'custom'|'default';
 tonightSession:WarmupSessionRecord|null;
}

export interface WarmupDeviceStatus {
 serial:string;
 name:string;
 paused:boolean;
 held:boolean;
 warming:boolean;
 uploadBusy:boolean;
 switchingReady:boolean;
 nextEligibleAt:string|null;
 activeSession:WarmupSessionRecord|null;
 channelsTotal:number;
 channelsCompletedTonight:number;
}

export interface WarmupStatus {
 updatedAt:string;
 localDate:string;
 inWindow:boolean;
 policy:{revision:number;value:WarmupPolicy};
 summary:{
  enabledChannels:number;
  runningNow:number;
  completedTonight:number;
  needsAction:number;
 };
 devices:WarmupDeviceStatus[];
 channels:WarmupChannelStatus[];
 history:WarmupSessionRecord[];
}

export function inWarmupWindow(at:string,policy:WarmupPolicy=DEFAULT_WARMUP_POLICY):boolean {
 if(inPublishingWindow(at))return false;
 const local=new Date(validTime(at)+7*3600000);
 const minute=local.getUTCHours()*60+local.getUTCMinutes();
 return minute>=parseTimeMinutes(policy.startTime)&&minute<Math.min(4*60+45,parseTimeMinutes(policy.endTime));
}

export function warmupWindowDeadlineMs(at:string,policy:WarmupPolicy=DEFAULT_WARMUP_POLICY):number {
 const day=bangkokDate(at);
 const midnightBangkokMs=Date.parse(day+'T00:00:00.000+07:00');
 const endMinutes=Math.min(4*60+45,parseTimeMinutes(policy.endTime));
 return midnightBangkokMs+endMinutes*60000;
}

const FORBIDDEN_WARMUP_PATTERN=/ซื้อเลย|เพิ่มไปยังรถเข็น|ใส่ตะกร้า|รถเข็น|ชำระเงิน|สั่งซื้อ|buy\s*now|add\s*to\s*cart|checkout|ติดตาม|follow|ถูกใจ|กดไลก์|like|คอมเมนต์|ความคิดเห็น|comment|แชร์|share|แชท|พูดคุย|ทักแชท|chat|ส่งของขวัญ|รายงาน|บล็อก|โพสต์|สร้างวิดีโอ|click to post video|et_caption|btn_post|ออกจากระบบ|ลบบัญชี|เปลี่ยนบัญชี|ตั้งค่าบัญชี|tv_logout|tv_remove|btnSwitchAccount|buttonAccountSettings|อนุญาต|ลบทั้งหมด/i;

/** Strict read-only guard: warm-up must never tap commerce, social-mutation, compose, or account-destructive controls. */
export function isForbiddenWarmupTarget(node:ScreenNode):boolean {
 const combined=`${node.id} ${node.text} ${node.description}`.trim();
 return FORBIDDEN_WARMUP_PATTERN.test(combined);
}

function parseBounds(node:ScreenNode):[number,number,number,number]|null {
 const m=node.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
 if(!m)return null;
 return [Number(m[1]),Number(m[2]),Number(m[3]),Number(m[4])];
}

export function safeWarmupProductNodes(screenNodes:ScreenNode[]):ScreenNode[] {
 return screenNodes.filter(node=>{
  if(node.clickable!=='true'||isForbiddenWarmupTarget(node))return false;
  const combined=`${node.id} ${node.text} ${node.description}`;
  if(/(?:tab_bar_button|search_bar|search_input|search_edit|et_search|action_bar|toolbar|tab_layout)/i.test(combined))return false;
  const b=parseBounds(node);
  if(!b)return false;
  const [l,t,r,bottom]=b,w=r-l,h=bottom-t;
  if(w<140||w>960||h<140||h>1100||t<160||bottom>1440)return false;
  return Boolean(node.text.trim().length>=4||/product|item|card|฿/i.test(combined));
 });
}

export function isWarmupSecurityError(error:unknown):boolean {
 const msg=error instanceof Error?error.message:String(error);
 return /CAPTCHA|OTP|ล็อกอิน|เข้าสู่ระบบ|security verification|บัญชีบนโทรศัพท์ไม่ตรงกับช่อง|เลือกบัญชีที่ล็อกอินไว้บนโทรศัพท์ก่อน|ไม่ได้เป็นเจ้าของ/i.test(msg);
}

const policyKey='android-warmup:policy';
const channelConfigKey=(channelId:string)=>'android-warmup:channel:'+channelId;
const sessionKey=(localDate:string,channelId:string)=>'android-warmup:session:'+localDate+':'+channelId;
const deviceCooldownKey=(serial:string)=>'android-warmup:cooldown:'+serial;
const historyKey='android-warmup:history';

export class WarmupRuntime {
 private workers=new Map<string,Promise<void>>();
 private activeSessions=new Map<string,WarmupSessionRecord>();
 private abortSignals=new Set<string>();
 private closing=false;
 private readonly sleep:(ms:number)=>Promise<void>;
 private readonly sampleInt:(min:number,maxInclusive:number)=>number;
 private readonly stepDwellMs:number;

 constructor(
  readonly service:ContentService,
  readonly queue:AndroidQueue,
  readonly coordinator:AndroidCoordinator,
  readonly notify:(key:string,message:string)=>void,
  options:{sleep?:(ms:number)=>Promise<void>;sampleInt?:(min:number,maxInclusive:number)=>number;stepDwellMs?:number}={}
 ){
  this.sleep=options.sleep??(ms=>new Promise(resolve=>setTimeout(resolve,ms)));
  this.sampleInt=options.sampleInt??((min,max)=>min>=max?min:randomInt(min,max+1));
  this.stepDwellMs=options.stepDwellMs??15000;
 }

 private get store():ContentStore {return this.service.store;}

 policy():{revision:number;value:WarmupPolicy}{
  const raw=this.store.cached<{revision:number;value:unknown}>(policyKey);
  if(!raw)return {revision:1,value:structuredClone(DEFAULT_WARMUP_POLICY) as WarmupPolicy};
  const parsed=warmupPolicySchema.safeParse(raw.value);
  return {revision:raw.revision||1,value:parsed.success?parsed.data:structuredClone(DEFAULT_WARMUP_POLICY) as WarmupPolicy};
 }

 setPolicy(expectedRevision:number,raw:unknown):{revision:number;value:WarmupPolicy}{
  const value=warmupPolicySchema.parse(raw);
  return this.store.db.transaction(()=>{
   const current=this.policy();
   if(current.revision!==expectedRevision)throw Error('นโยบายวอร์มช่องเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');
   const next={revision:expectedRevision+1,value};
   this.store.cache(policyKey,next);
   if(!value.enabled){for(const serial of this.workers.keys())this.abortSignals.add(serial);}
   return next;
  }).immediate();
 }

 channelConfig(channelId:string):{revision:number;value:WarmupChannelConfig}{
  identifier.parse(channelId);
  const raw=this.store.cached<{revision:number;value:unknown}>(channelConfigKey(channelId));
  if(!raw)return {revision:1,value:{enabled:true,categories:[]}};
  const parsed=warmupChannelConfigSchema.safeParse(raw.value);
  return {revision:raw.revision||1,value:parsed.success?parsed.data:{enabled:true,categories:[]}};
 }

 setChannelConfig(channelId:string,expectedRevision:number,raw:unknown):{revision:number;value:WarmupChannelConfig}{
  identifier.parse(channelId);
  if(!this.store.channel(channelId))throw Error('ไม่พบช่องที่ระบุ');
  const value=warmupChannelConfigSchema.parse(raw);
  return this.store.db.transaction(()=>{
   const current=this.channelConfig(channelId);
   if(current.revision!==expectedRevision)throw Error('การตั้งค่าวอร์มของช่องเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');
   const next={revision:expectedRevision+1,value};
   this.store.cache(channelConfigKey(channelId),next);
   return next;
  }).immediate();
 }

 sessionFor(localDate:string,channelId:string):WarmupSessionRecord|null {
  for(const active of this.activeSessions.values()){
   if(active.channelId===channelId&&active.localDate===localDate)return active;
  }
  return this.store.cached<WarmupSessionRecord>(sessionKey(localDate,channelId))??null;
 }

 history():WarmupSessionRecord[] {
  return this.store.cached<WarmupSessionRecord[]>(historyKey)??[];
 }

 private saveSession(record:WarmupSessionRecord):void {
  record.updatedAt=new Date().toISOString();
  this.store.db.transaction(()=>{
   this.store.cache(sessionKey(record.localDate,record.channelId),record);
   const list=this.history().filter(item=>item.id!==record.id);
   list.unshift(record);
   this.store.cache(historyKey,list.slice(0,100));
  }).immediate();
 }

 status(at=new Date().toISOString()):WarmupStatus {
  const localDate=bangkokDate(at),policy=this.policy(),recovery=new UploadRecovery(this.store);
  const devices=this.queue.devices(),bindings=this.queue.bindings(),managed=managedChannels(this.store);
  const channelRows:WarmupChannelStatus[]=this.store.channels()
   .filter(c=>!managed||channelControl(this.store,c.id).state!=='ARCHIVED')
   .map(c=>{
    const control=channelControl(this.store,c.id),binding=bindings.find(b=>b.value.channelId===c.id)?.value??null;
    const device=binding?devices.find(d=>d.value.serial===binding.serial)?.value??null:null;
    const held=binding?recovery.phone(binding.serial).held:false;
    const switchingReady=binding?this.queue.switchingReady(binding.serial):false;
    const cfg=this.channelConfig(c.id);
    const custom=cfg.value.categories.length>0;
    const effectiveCategories=custom?cfg.value.categories:policy.value.defaultCategories;
    const channelActive=control.state==='ACTIVE'&&Boolean(binding?.enabled&&!binding.paused);
    let missingReason:string|null=null;
    if(!binding||!c.deviceId||!c.publishingAccountId)missingReason='ยังไม่ผูกโทรศัพท์และบัญชี';
    else if(control.state!=='ACTIVE'||!binding.enabled||binding.paused)missingReason='ช่องพักอยู่';
    else if(!cfg.value.enabled)missingReason='ปิดวอร์มช่องนี้ไว้';
    else if(device?.paused)missingReason='โทรศัพท์พักอยู่';
    else if(held)missingReason='โทรศัพท์พักจากเกณฑ์อัปโหลด';
    else if(!switchingReady)missingReason='รอตรวจสลับบัญชีบนโทรศัพท์';
    const tonightSession=this.sessionFor(localDate,c.id);
    return {
     channelId:c.id,
     channelName:c.name,
     accountId:binding?.accountId??c.publishingAccountId??null,
     serial:binding?.serial??c.deviceId??null,
     deviceName:device?.name??null,
     order:binding?.order??null,
     channelActive,
     readyForWarmup:missingReason===null,
     missingReason,
     config:cfg,
     effectiveCategories,
     categorySource:(custom?'custom':'default') as 'custom'|'default',
     tonightSession,
    };
   })
   .sort((a,b)=>(a.serial??'~').localeCompare(b.serial??'~')||(a.order??999)-(b.order??999)||a.channelName.localeCompare(b.channelName));

  const deviceRows:WarmupDeviceStatus[]=devices.map(d=>{
   const serial=d.value.serial,held=recovery.phone(serial).held;
   const devChannels=channelRows.filter(c=>c.serial===serial&&c.channelActive&&c.config.value.enabled);
   const completed=devChannels.filter(c=>c.tonightSession?.state==='COMPLETED').length;
   const cooldown=this.store.cached<{nextEligibleAt:string}>(deviceCooldownKey(serial));
   return {
    serial,
    name:d.value.name,
    paused:d.value.paused,
    held,
    warming:this.coordinator.isWarming?this.coordinator.isWarming(serial):this.workers.has(serial),
    uploadBusy:this.coordinator.isUploadBusy?this.coordinator.isUploadBusy(serial):this.coordinator.isBusy(serial),
    switchingReady:this.queue.switchingReady(serial),
    nextEligibleAt:cooldown?.nextEligibleAt??null,
    activeSession:this.activeSessions.get(serial)??null,
    channelsTotal:devChannels.length,
    channelsCompletedTonight:completed,
   };
  });

  const enabledChannels=channelRows.filter(c=>c.channelActive&&c.config.value.enabled).length;
  const runningNow=deviceRows.filter(d=>d.activeSession?.state==='RUNNING').length;
  const completedTonight=channelRows.filter(c=>c.tonightSession?.state==='COMPLETED').length;
  const needsAction=channelRows.filter(c=>c.tonightSession?.state==='NEEDS_ACTION').length;

  return {
   updatedAt:at,
   localDate,
   inWindow:inWarmupWindow(at,policy.value),
   policy,
   summary:{enabledChannels,runningNow,completedTonight,needsAction},
   devices:deviceRows,
   channels:channelRows,
   history:this.history().slice(0,30),
  };
 }

 private enabledActivities(policy:WarmupPolicy):WarmupActivityKey[] {
  const order:WarmupActivityKey[]=['video','live','homeRecommend','customCategory'];
  return order.filter(key=>policy.activities[key]);
 }

 /** Heartbeat dwell: never leaves Appium idle >= 10s so newCommandTimeout:180 never expires, and checks CAPTCHA every slice. */
 private async dwellWithHeartbeat(phone:AppiumSession,durationMs:number,fence:()=>void):Promise<ScreenNode[]> {
  const total=Math.max(0,durationMs);
  let remaining=total,latestNodes:ScreenNode[]=[];
  const chunkLimit=8000;
  do {
   fence();
   const slice=Math.min(remaining,chunkLimit);
   if(slice>0)await this.sleep(slice);
   remaining-=slice;
   fence();
   const xml=await phone.source();
   latestNodes=requireSafeScreen({xml,png:Buffer.alloc(0)});
  } while(remaining>0);
  return latestNodes;
 }

 private findSafeNavNode(screenNodes:ScreenNode[],matcher:(n:ScreenNode)=>boolean):ScreenNode|undefined {
  return screenNodes.find(n=>!isForbiddenWarmupTarget(n)&&matcher(n));
 }

 private hasMainTabBar(screenNodes:ScreenNode[]):boolean {
  return screenNodes.some(n=>n.description.startsWith('tab_bar_button_')||n.id.includes('tab_bar_button_'));
 }

 private async ensureMainTabBar(phone:AppiumSession,screenNodes:ScreenNode[]):Promise<ScreenNode[]> {
  let current=screenNodes;
  for(let i=0;i<2&&!this.hasMainTabBar(current);i++){
   await phone.back();
   current=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
  }
  return current;
 }

 private async runActivityStep(
  phone:AppiumSession,
  activity:WarmupActivityKey,
  categories:string[],
  stepIndex:number,
  dwellMs:number,
  session:WarmupSessionRecord,
  fence:()=>void
 ):Promise<void> {
  session.currentActivity=activity;
  session.currentKeyword=activity==='customCategory'?(categories[stepIndex%categories.length]??categories[0]??'รองเท้า'):null;
  this.saveSession(session);

  let screenNodes=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
  screenNodes=await this.ensureMainTabBar(phone,screenNodes);
  const halfDwell=Math.max(1,Math.floor(dwellMs/2));

  if(activity==='video'){
   const videoTab=this.findSafeNavNode(screenNodes,n=>n.description==='tab_bar_button_video'||n.id.endsWith('tab_bar_button_video')||['วิดีโอ','Video','Shopee Video'].includes(n.text.trim()));
   if(videoTab)await tapNode(phone,videoTab);
   await this.dwellWithHeartbeat(phone,halfDwell,fence);
   await phone.scroll('down');
   await this.dwellWithHeartbeat(phone,dwellMs-halfDwell,fence);
   return;
  }

  if(activity==='live'){
   const liveTab=this.findSafeNavNode(screenNodes,n=>n.description==='tab_bar_button_live'||n.id.endsWith('tab_bar_button_live')||['Live','Shopee Live','ไลฟ์'].includes(n.text.trim()));
   if(liveTab)await tapNode(phone,liveTab);
   await this.dwellWithHeartbeat(phone,halfDwell,fence);
   await phone.scroll('down');
   screenNodes=await this.dwellWithHeartbeat(phone,dwellMs-halfDwell,fence);
   await this.ensureMainTabBar(phone,screenNodes);
   return;
  }

  if(activity==='homeRecommend'){
   const homeTab=this.findSafeNavNode(screenNodes,n=>n.description==='tab_bar_button_home'||n.id.endsWith('tab_bar_button_home')||['หน้าแรก','Home'].includes(n.text.trim()));
   if(homeTab)await tapNode(phone,homeTab);
   await phone.scroll('down');
   screenNodes=await this.dwellWithHeartbeat(phone,halfDwell,fence);
   const products=safeWarmupProductNodes(screenNodes);
   if(products.length>0){
    const chosen=products[this.sampleInt(0,products.length-1)]!;
    if(!isForbiddenWarmupTarget(chosen)){
     await tapNode(phone,chosen);
     screenNodes=await this.dwellWithHeartbeat(phone,dwellMs-halfDwell,fence);
     await phone.back();
     return;
    }
   }
   await phone.scroll('down');
   await this.dwellWithHeartbeat(phone,dwellMs-halfDwell,fence);
   return;
  }

  // activity === 'customCategory'
  const keyword=session.currentKeyword??'รองเท้า';
  const homeTab=this.findSafeNavNode(screenNodes,n=>n.description==='tab_bar_button_home'||n.id.endsWith('tab_bar_button_home')||['หน้าแรก','Home'].includes(n.text.trim()));
  if(homeTab){
   await tapNode(phone,homeTab);
   screenNodes=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
  }
  let typed=false;
  const searchInput=this.findSafeNavNode(screenNodes,n=>/search_bar|search_edit|et_search|search_input/i.test(n.id));
  if(searchInput&&searchInput.id){
   const suffix=searchInput.id.split('/').pop()!;
   try{
    await phone.type(byId(suffix),keyword);
    typed=true;
   }catch{
    await tapNode(phone,searchInput);
   }
  }else{
   const searchEntry=this.findSafeNavNode(screenNodes,n=>/ค้นหา|search/i.test(`${n.id} ${n.text} ${n.description}`)&&n.clickable==='true');
   if(searchEntry)await tapNode(phone,searchEntry);
  }
  if(!typed){
   screenNodes=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
   const secondaryInput=this.findSafeNavNode(screenNodes,n=>/search_bar|search_edit|et_search|search_input/i.test(n.id));
   if(secondaryInput?.id){
    try{await phone.type(byId(secondaryInput.id.split('/').pop()!),keyword);typed=true;}catch{}
   }
  }
  if(typed){
   screenNodes=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
   const submitBtn=this.findSafeNavNode(screenNodes,n=>n.clickable==='true'&&(/btn_search|tv_search|search_btn/i.test(n.id)||(['ค้นหา','Search'].includes(n.text.trim())&&!/search_bar|search_edit|et_search|search_input/i.test(n.id))));
   if(submitBtn)await tapNode(phone,submitBtn);
  }
  await phone.scroll('down');
  screenNodes=await this.dwellWithHeartbeat(phone,halfDwell,fence);
  const products=safeWarmupProductNodes(screenNodes);
  if(products.length>0){
   const chosen=products[this.sampleInt(0,products.length-1)]!;
   if(!isForbiddenWarmupTarget(chosen)){
    await tapNode(phone,chosen);
    await this.dwellWithHeartbeat(phone,dwellMs-halfDwell,fence);
    await phone.back();
   }
  }else{
   await this.dwellWithHeartbeat(phone,dwellMs-halfDwell,fence);
  }
  screenNodes=requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
  await this.ensureMainTabBar(phone,screenNodes);
 }

 private async executeChannelSession(
  serial:string,
  channelId:string,
  channelName:string,
  accountId:string,
  localDate:string,
  mode:'scheduled'|'manual',
  targetMinutes:number,
  maxDurationMs:number,
  at=new Date().toISOString()
 ):Promise<WarmupSessionRecord> {
  const policy=this.policy().value,cfg=this.channelConfig(channelId).value;
  const categories=cfg.categories.length?cfg.categories:policy.defaultCategories;
  const activities=this.enabledActivities(policy);
  const startedAt=new Date().toISOString();
  const session:WarmupSessionRecord={
   id:randomUUID(),
   channelId,
   channelName,
   serial,
   accountId,
   localDate,
   mode,
   state:'RUNNING',
   targetMinutes,
   elapsedSeconds:0,
   currentActivity:activities[0]??'video',
   currentKeyword:null,
   completedActivities:[],
   activityCounts:{video:0,live:0,homeRecommend:0,customCategory:0},
   startedAt,
   updatedAt:startedAt,
   finishedAt:null,
   parkedOnProfile:false,
   error:null,
  };
  this.activeSessions.set(serial,session);
  this.saveSession(session);

  const sessionDurationMs=Math.min(targetMinutes*60000,Math.max(1000,maxDurationMs));
  const hardDeadlineMs=Date.now()+sessionDurationMs;
  const timeoutMs=Math.max(120000,sessionDurationMs+180000);
  let securityFailed=false;

  try{
   await this.coordinator.withPhone(serial,async phone=>{
    const startedMs=Date.now();
    const fence=()=>{
     if(this.closing||this.abortSignals.has(serial))throw Error('WARMUP_ABORTED');
     if(mode==='scheduled'&&!this.policy().value.enabled)throw Error('WARMUP_ABORTED');
     const dev=this.queue.devices().find(d=>d.value.serial===serial);
     if(!dev||dev.value.paused||new UploadRecovery(this.store).phone(serial).held)throw Error('WARMUP_ABORTED');
     if(this.queue.deviceState(serial).lease)throw Error('WARMUP_ABORTED');
    };

    try{
     fence();
     const inspection=await inspectAndroid(this.coordinator.adb,serial);
     if(!inspection.shopee.version)throw Error('Shopee version unavailable');
     if(!this.queue.switchingReady(serial,inspection.shopee.version))throw Error('ทดสอบสลับบัญชีจริงบน Shopee เวอร์ชันปัจจุบันก่อนวอร์มช่อง');
     const budget:ProfilePromptBudget={dismissed:false};
     // Continuous single-session warmup switches into the channel's account once per night.
     await selectAccount(phone,accountId,budget);

     let step=0,consecutiveStepErrors=0,lastStepError:unknown=null;
     while(Date.now()<hardDeadlineMs){
      fence();
      const remainingMs=hardDeadlineMs-Date.now();
      if(remainingMs<=0)break;
      const activity=activities[step%activities.length]!;
      const sliceMs=Math.min(this.stepDwellMs,remainingMs);
      try{
       await this.runActivityStep(phone,activity,categories,step,sliceMs,session,fence);
       consecutiveStepErrors=0;
       session.activityCounts[activity]=(session.activityCounts[activity]??0)+1;
       if(!session.completedActivities.includes(activity))session.completedActivities.push(activity);
      }catch(stepError){
       if((stepError as Error)?.message==='WARMUP_ABORTED'||isWarmupSecurityError(stepError))throw stepError;
       consecutiveStepErrors++;
       lastStepError=stepError;
       if(consecutiveStepErrors>=3)throw stepError;
       // Tier-2 non-security UI hiccup: recover app cleanly without pausing phone or breaking morning uploads.
       await phone.restart();
       requireSafeScreen({xml:await phone.source(),png:Buffer.alloc(0)});
      }
      step++;
      session.elapsedSeconds=Math.max(1,Math.round((Date.now()-startedMs)/1000));
      this.saveSession(session);
      if(this.stepDwellMs<=100&&step>=activities.length)break;
     }

     if(session.completedActivities.length===0){
      throw (lastStepError instanceof Error?lastStepError:Error('ไม่สามารถดำเนินกิจกรรมวอร์มช่องได้'));
     }

     session.elapsedSeconds=Math.max(session.elapsedSeconds,Math.round((Date.now()-startedMs)/1000));
     session.state='COMPLETED';
     session.currentActivity=null;
     session.currentKeyword=null;
     session.finishedAt=new Date().toISOString();
    }catch(innerError){
     if(isWarmupSecurityError(innerError))securityFailed=true;
     throw innerError;
    }finally{
     // Mandatory safe parking on 'ฉัน' (labelUserName) before releasing the phone, unless stopped or blocked by CAPTCHA/security.
     if(!securityFailed&&!this.closing){
      try{
       await reachAccountProfile(phone,accountId,{dismissed:false});
       await inspectAccount(phone,accountId,{dismissed:false});
       session.parkedOnProfile=true;
      }catch(parkError){
       if(isWarmupSecurityError(parkError)){securityFailed=true;throw parkError;}
       try{
        await phone.restart();
        await reachAccountProfile(phone,accountId,{dismissed:false});
        session.parkedOnProfile=true;
       }catch(secondError){
        if(isWarmupSecurityError(secondError)){securityFailed=true;throw secondError;}
       }
      }
     }
    }
   },undefined,undefined,{timeoutMs,warmup:true});
  }catch(error){
   const message=error instanceof Error?error.message:String(error);
   session.currentActivity=null;
   session.currentKeyword=null;
   session.finishedAt=new Date().toISOString();
   if(message==='WARMUP_ABORTED'){
    session.state='SKIPPED';
    session.error='หยุดวอร์มช่องตามคำสั่งแล้ว · โทรศัพท์พร้อมรับงานถัดไป';
   }else if(isWarmupSecurityError(error)){
    securityFailed=true;
    session.state='NEEDS_ACTION';
    session.error=message;
    const current=this.queue.devices().find(d=>d.value.serial===serial);
    if(current&&!current.value.paused){
     this.queue.putDevice(current.revision,{...current.value,paused:true});
    }
    this.notify('warmup-security-'+serial+'-'+session.id,'พักโทรศัพท์ '+serial+' ระหว่างวอร์มช่อง '+channelName+' · '+message);
   }else{
    // Tier-2 non-security failure: never pause the device so 05:00 AM uploads run normally.
    session.state='SKIPPED';
    session.error='ข้ามรอบวอร์มช่องชั่วคราว (ไม่กระทบคิวโพสต์เช้า) · '+message;
   }
  }finally{
   this.activeSessions.delete(serial);
   this.abortSignals.delete(serial);
   this.saveSession(session);
   const cooldownSec=this.policy().value.betweenChannelCooldownSeconds;
   if(cooldownSec>0&&session.state==='COMPLETED'){
    const baseMs=validTime(at)+session.elapsedSeconds*1000;
    this.store.cache(deviceCooldownKey(serial),{nextEligibleAt:new Date(baseMs+cooldownSec*1000).toISOString()});
   }
  }
  return session;
 }

 private nextScheduledCandidate(serial:string,at:string):{channelId:string;channelName:string;accountId:string;targetMinutes:number;maxDurationMs:number}|null {
  const policy=this.policy().value;
  if(!policy.enabled||!inWarmupWindow(at,policy))return null;
  const device=this.queue.devices().find(d=>d.value.serial===serial);
  if(!device||device.value.paused||new UploadRecovery(this.store).phone(serial).held)return null;
  if(this.queue.deviceState(serial).lease||this.coordinator.isBusy(serial)||this.workers.has(serial))return null;
  if(!this.queue.switchingReady(serial))return null;

  const cooldown=this.store.cached<{nextEligibleAt:string}>(deviceCooldownKey(serial));
  const cooldownUntil=cooldown?Date.parse(cooldown.nextEligibleAt):0;
  if(cooldownUntil>validTime(at)&&cooldownUntil-validTime(at)<=(policy.betweenChannelCooldownSeconds+60)*1000)return null;

  const deadlineMs=warmupWindowDeadlineMs(at,policy);
  const remainingWindowMs=Math.max(0,deadlineMs-validTime(at));
  const remainingMinutes=Math.floor(remainingWindowMs/60000);
  if(remainingMinutes<5)return null;

  const localDate=bangkokDate(at),managed=managedChannels(this.store);
  const bindings=this.queue.bindings()
   .map(b=>b.value)
   .filter(b=>b.serial===serial&&b.enabled&&!b.paused&&(!managed||channelControl(this.store,b.channelId).state==='ACTIVE'))
   .sort((a,b)=>a.order-b.order||a.channelId.localeCompare(b.channelId));

  for(const b of bindings){
   const channel=this.store.channel(b.channelId);
   if(!channel||channel.deviceId!==serial||channel.publishingAccountId!==b.accountId)continue;
   const cfg=this.channelConfig(b.channelId).value;
   if(!cfg.enabled)continue;
   const prior=this.sessionFor(localDate,b.channelId);
   if(prior&&['COMPLETED','SKIPPED','NEEDS_ACTION','RUNNING'].includes(prior.state))continue;
   const sampled=this.sampleInt(policy.minMinutes,policy.maxMinutes);
   const targetMinutes=Math.max(5,Math.min(sampled,remainingMinutes));
   return {channelId:b.channelId,channelName:channel.name,accountId:b.accountId,targetMinutes,maxDurationMs:remainingWindowMs};
  }
  return null;
 }

 tick(at=new Date().toISOString()):void {
  if(this.closing)return;
  for(const device of this.queue.devices()){
   const serial=device.value.serial;
   const candidate=this.nextScheduledCandidate(serial,at);
   if(!candidate)continue;
   const localDate=bangkokDate(at);
   const work=this.executeChannelSession(serial,candidate.channelId,candidate.channelName,candidate.accountId,localDate,'scheduled',candidate.targetMinutes,candidate.maxDurationMs,at)
    .then(()=>{})
    .finally(()=>this.workers.delete(serial));
   this.workers.set(serial,work);
  }
 }

 startManual(commandId:string,raw:unknown,at=new Date().toISOString()):WarmupSessionRecord[] {
  identifier.parse(commandId);
  const input=z.object({
   channelId:identifier.optional(),
   serial:z.string().min(1).max(100).optional(),
   durationMinutes:z.number().int().min(1).max(90).optional(),
  }).strict().parse(raw??{});
  const hash=createHash('sha256').update(JSON.stringify(['warmup-start',input])).digest('hex');
  const prior=this.store.cached<{hash:string;sessions:WarmupSessionRecord[]}>('android-warmup:cmd:'+commandId);
  if(prior){
   if(prior.hash!==hash)throw Error('Idempotency command conflict');
   return prior.sessions;
  }

  const policy=this.policy().value,localDate=bangkokDate(at),recovery=new UploadRecovery(this.store);
  const targetMinutes=input.durationMinutes??this.sampleInt(policy.minMinutes,policy.maxMinutes);
  const status=this.status(at);
  const candidates=status.channels.filter(c=>{
   if(input.channelId&&c.channelId!==input.channelId)return false;
   if(input.serial&&c.serial!==input.serial)return false;
   if(!input.channelId&&!c.config.value.enabled)return false;
   return Boolean(c.serial&&c.accountId&&c.channelActive);
  });
  if(!candidates.length)throw Error('ไม่พบช่องที่พร้อมเริ่มวอร์ม');

  const bySerial=new Map<string,WarmupChannelStatus>();
  for(const c of candidates){
   const existing=bySerial.get(c.serial!);
   if(!existing||(existing.tonightSession?.state==='COMPLETED'&&c.tonightSession?.state!=='COMPLETED')){
    bySerial.set(c.serial!,c);
   }
  }

  const started:WarmupSessionRecord[]=[];
  for(const [serial,c] of bySerial){
   const dev=this.queue.devices().find(d=>d.value.serial===serial);
   if(!dev||dev.value.paused||recovery.phone(serial).held)throw Error(`โทรศัพท์ ${c.deviceName??serial} พักอยู่ กรุณาปลดพักก่อนวอร์มช่อง`);
   if(this.queue.deviceState(serial).lease||this.coordinator.isBusy(serial)||this.workers.has(serial))throw Error(`โทรศัพท์ ${c.deviceName??serial} กำลังทำงานอื่นอยู่`);
   if(!this.queue.switchingReady(serial))throw Error(`ตรวจการสลับบัญชีบน ${c.deviceName??serial} ก่อนเริ่มวอร์มช่อง`);
   const maxDurationMs=targetMinutes*60000+60000;
   const work=this.executeChannelSession(serial,c.channelId,c.channelName,c.accountId!,localDate,'manual',targetMinutes,maxDurationMs,at)
    .then(()=>{})
    .finally(()=>this.workers.delete(serial));
   this.workers.set(serial,work);
   const active=this.activeSessions.get(serial);
   if(active)started.push(active);
  }
  this.store.cache('android-warmup:cmd:'+commandId,{hash,sessions:started});
  return started;
 }

 stopActive(serial?:string):{stoppedSerials:string[]}{
  const targetSerials=serial?[serial]:[...this.workers.keys()];
  for(const s of targetSerials){
   if(this.workers.has(s))this.abortSignals.add(s);
  }
  return {stoppedSerials:targetSerials};
 }

 async waitForIdle():Promise<void> {
  await Promise.allSettled([...this.workers.values()]);
 }

 async stop():Promise<void> {
  this.closing=true;
  for(const serial of this.workers.keys())this.abortSignals.add(serial);
  await Promise.allSettled([...this.workers.values()]);
 }
}
