import {z} from 'zod';
import type {ContentStore} from '../content/database.js';
import {DEFAULT_ENGAGEMENT_COMMENTS} from './engagement-defaults.js';

const timeSchema=z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const engagementChannelLimitModeSchema=z.enum(['minutes','dailyUploads','customClips']);
export type EngagementChannelLimitMode=z.infer<typeof engagementChannelLimitModeSchema>;
export const engagementPolicySchema=z.object({
 mode:z.enum(['off','betweenUploads','scheduled']),
 startMode:z.enum(['fixed','afterUpload']),
 startTime:timeSchema,
 endTime:timeSchema,
 minSeconds:z.number().int().min(1).max(86400),
 maxSeconds:z.number().int().min(1).max(86400),
 channelLimitMode:engagementChannelLimitModeSchema.default('minutes'),
 channelMinutes:z.number().int().min(1).max(1440),
 channelMaxClips:z.number().int().min(1).max(1000).default(10),
 comments:z.array(z.string().trim().min(1).max(2000)).max(1000),
}).strict()
 .refine(value=>value.minSeconds<=value.maxSeconds,'เวลาขั้นต่ำต้องไม่เกินเวลาสูงสุด')
 .refine(value=>value.startMode!=='fixed'||value.startTime<value.endTime,'เวลาเริ่มต้องอยู่ก่อนเวลาสิ้นสุด')
 .refine(value=>value.mode==='off'||value.comments.length>0,'ต้องมีข้อความคอมเมนต์อย่างน้อยหนึ่งข้อความ');

export type EngagementPolicy=z.infer<typeof engagementPolicySchema>;
export const DEFAULT_ENGAGEMENT_POLICY:Readonly<EngagementPolicy>={
 mode:'off',startMode:'fixed',startTime:'05:00',endTime:'23:00',
 minSeconds:60,maxSeconds:120,channelLimitMode:'minutes',channelMinutes:60,channelMaxClips:10,
 comments:[...DEFAULT_ENGAGEMENT_COMMENTS],
};

const policyKey='android-engagement:policy';
type PolicyRecord={revision:number;value:EngagementPolicy};

export function readEngagementPolicy(store:ContentStore):PolicyRecord {
 const record=store.cached<{revision:unknown;value:unknown}>(policyKey);
 if(!record)return {revision:1,value:engagementPolicySchema.parse(DEFAULT_ENGAGEMENT_POLICY)};
 return {revision:z.number().int().positive().parse(record.revision),value:engagementPolicySchema.parse(record.value)};
}

export function writeEngagementPolicy(store:ContentStore,expectedRevision:number,raw:unknown):PolicyRecord {
 const value=engagementPolicySchema.parse(raw);
 return store.db.transaction(()=>{
  const current=readEngagementPolicy(store);
  if(current.revision!==expectedRevision)throw Error('การตั้งค่าเพิ่มการมีส่วนร่วมเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');
  if(value.mode==='betweenUploads'){
   const row=store.db.prepare('SELECT json FROM android_policy WHERE id=1').get() as {json:string}|undefined;
   if(!row)throw Error('ยังไม่มีการตั้งค่าเวลาพักระหว่างงาน');
   const delay=z.object({minDelaySeconds:z.number(),maxDelaySeconds:z.number()}).parse(JSON.parse(row.json));
   if(delay.minDelaySeconds===0&&delay.maxDelaySeconds===0)throw Error('โหมดระหว่างอัปโหลดใช้ไม่ได้เมื่อเลือกทำต่อเนื่อง');
  }
  const next={revision:expectedRevision+1,value};
  store.cache(policyKey,next);
  if(current.value.channelLimitMode!==value.channelLimitMode||current.value.channelMinutes!==value.channelMinutes||current.value.channelMaxClips!==value.channelMaxClips){
   const resetStarted=current.value.channelLimitMode!=='minutes'&&value.channelLimitMode==='minutes';
   const rows=store.db.prepare("SELECT key,json FROM meta_cache WHERE key LIKE 'android-engagement:schedule:%'").all() as {key:string;json:string}[];
   for(const row of rows){
    const state=JSON.parse(row.json) as {completed?:string[];started?:Record<string,string>;nextCard?:Record<string,number>};
    if(Array.isArray(state.completed)&&state.completed.length){
     state.completed=[];
     if(state.started){
      if(resetStarted)state.started={};
      else for(const ch of Object.keys(state.started))if(!(state.nextCard?.[ch]))delete state.started[ch];
     }
     store.db.prepare('UPDATE meta_cache SET json=? WHERE key=?').run(JSON.stringify(state),row.key);
    }
   }
   store.db.prepare("DELETE FROM meta_cache WHERE key LIKE 'android-engagement:runner:%' AND json_extract(json,'$.state')='COMPLETED'").run();
  }
  return next;
 }).immediate();
}

/** Call within the upload policy transaction when continuous mode is selected. */
export function disableBetweenUploads(store:ContentStore):void {
 const current=readEngagementPolicy(store);
 if(current.value.mode!=='betweenUploads')return;
 store.cache(policyKey,{revision:current.revision+1,value:{...current.value,mode:'off'}});
}
