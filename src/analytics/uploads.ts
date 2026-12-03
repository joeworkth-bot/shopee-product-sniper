import type {SqliteDatabase} from '../storage/database.js';
import {ContentStore} from '../content/database.js';
import {AndroidQueue} from '../android/queue.js';
import type {QueueItem} from '../android/contracts.js';
import {z} from 'zod';
import type {ReportFilters,UploadReport,CurrentCapacityItem,CurrentTarget,NoReadyReason,NoReadyItem} from './contracts.js';

/** projectionOnly bypasses queue initialization; every method below is a SELECT. */
export function currentCapacity(db:SqliteDatabase|undefined,at:string,filters:ReportFilters):UploadReport['capacity'] {
  const base={asOf:at,localDate:new Date(Date.parse(at)+7*3600000).toISOString().slice(0,10),summary:{configuredChannels:null,qualifiedChannels:null,configuredUploadCap:null},noReady:{count:null,eligibleChannels:null,excludedChannels:null,items:[],groups:[],truncated:false}};
  if(!db)return {...base,available:false,reason:'คลังคอนเทนต์ไม่พร้อม',items:[],truncated:false};
  try {
    return db.transaction(()=>{
      const store=new ContentStore(db),q=new AndroidQueue(store,undefined,undefined,true);
      const devices=new Map(q.devices().map(device=>[device.value.serial,device.value]));
      const channels=new Map(store.channels().map(channel=>[channel.id,channel]));
      const policy=q.policy().value,queue=q.items(),usage=q.dailyUsageByAccount(at);
      const byAccount=new Map<string,QueueItem[]>();for(const item of queue){const group=byAccount.get(item.accountId)??[];group.push(item);byAccount.set(item.accountId,group);}
      const lifecycle=new Map<string,CurrentCapacityItem['channelState']>();
      if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='channel_controls'").get())
        for(const row of db.prepare("SELECT channel_id,json_extract(json,'$.state') state FROM channel_controls").all() as {channel_id:string;state:unknown}[])
          lifecycle.set(row.channel_id,z.enum(['DRAFT','ACTIVE','PAUSED','ARCHIVED']).parse(row.state));
      const published=new Set((db.prepare("SELECT package_id FROM publication_receipts WHERE kind='published'").all() as {package_id:string}[]).map(row=>row.package_id));
      const items:CurrentCapacityItem[]=[],noReady:NoReadyItem[]=[];
      let qualifiedChannels=0,eligibleChannels=0;
      const labels:Record<NoReadyReason,string>={'awaiting-result':'มีงานที่ยังไม่ทราบผลส่ง','in-progress':'มีงานกำลังอัปโหลด','blocked':'มีงานติดขัดในคิว','no-queued-clips':'ไม่พบคลิปที่รอส่งในคิวปัจจุบัน'};
      const counts=new Map<NoReadyReason,number>();
      const bindings=q.bindings().filter(({value:b})=>lifecycle.get(b.channelId)!=='ARCHIVED'&&(filters.serial===undefined||b.serial===filters.serial)&&(filters.channelId===undefined||b.channelId===filters.channelId)&&(filters.accountId===undefined||b.accountId===filters.accountId));
      for(const {value:binding} of bindings) {
        const device=devices.get(binding.serial),channel=channels.get(binding.channelId),accountStock=byAccount.get(binding.accountId)??[],stock=accountStock.filter(p=>p.channelId===binding.channelId&&p.serial===binding.serial&&p.channelRevision===binding.channelRevision);
        const channelState=lifecycle.get(binding.channelId)??(channel?.deviceId&&channel.publishingAccountId?'ACTIVE':'DRAFT');
        const quotaUsed=usage.get(binding.accountId)??0;
        const reserved=new Set(accountStock.filter(item=>['IN_PROGRESS','UNCERTAIN'].includes(item.state)&&!published.has(item.packageId)).map(item=>item.packageId)).size;
        const bindingCurrent=!!channel&&channel.deviceId===binding.serial&&channel.publishingAccountId===binding.accountId&&!!device;
        const qualified=bindingCurrent&&channelState==='ACTIVE'&&binding.enabled&&!binding.paused&&!device!.paused;
        if(qualified)qualifiedChannels++;
        const eligible=qualified&&policy.enabled&&policy.publishingEnabled;if(eligible)eligibleChannels++;
        const ready=stock.filter(item=>item.state==='READY'&&(item.admission?.localDate??item.localDate)===base.localDate).length,inProgress=stock.filter(item=>item.state==='IN_PROGRESS').length,uncertain=stock.filter(item=>item.state==='UNCERTAIN').length,blocked=stock.filter(item=>item.state==='BLOCKED').length,remaining=Math.max(0,policy.dailyLimit-quotaUsed);
        if(eligible&&remaining>0&&ready===0){
          const reason:NoReadyReason=uncertain?'awaiting-result':inProgress?'in-progress':blocked?'blocked':'no-queued-clips';counts.set(reason,(counts.get(reason)??0)+1);
          noReady.push({serial:binding.serial,channelId:binding.channelId,channelName:channel!.name,accountId:binding.accountId,remaining,reason,label:labels[reason]});
        }
        items.push({bindingCurrent,channelState,serial:binding.serial,deviceName:device?.name??binding.serial,channelId:binding.channelId,channelName:channel?.name??binding.channelId,accountId:binding.accountId,cap:policy.dailyLimit,quotaUsed,reserved,remaining,ready,inProgress,uncertain,blocked,enabled:binding.enabled,paused:binding.paused,devicePaused:device?.paused??true});
      }
      return {...base,available:true,reason:null,items:items.slice(0,100),truncated:bindings.length>100,summary:{configuredChannels:bindings.length,qualifiedChannels,configuredUploadCap:bindings.length*policy.dailyLimit},noReady:{count:noReady.length,eligibleChannels,excludedChannels:bindings.length-eligibleChannels,items:noReady.slice(0,100),groups:[...counts].sort(([a],[b])=>a.localeCompare(b)).map(([reason,count])=>({reason,label:labels[reason],count})),truncated:noReady.length>100}};
    })();
  } catch {return {...base,available:false,reason:'อ่านโควตาหรือคิวปัจจุบันไม่ได้ ยังแสดงประวัติรับคำสั่งส่งที่อ่านได้',items:[],truncated:false};}
}

/** Read the collector's authoritative settings without constructing the mutating target adapter. */
export function currentTarget(collector:SqliteDatabase,capacity:UploadReport['capacity']):CurrentTarget {
 const base:CurrentTarget={asOf:capacity.asOf,available:false,state:'unavailable',unit:'products/day',productTarget:null,source:null,revision:null,qualifiedChannels:capacity.summary.qualifiedChannels,potentialClipPairs:null,configuredUploadCap:capacity.summary.configuredUploadCap,reason:'อ่านเป้ารายวันไม่ได้; เพดานอัปโหลดเป็นข้อมูลแยกต่างหาก'};
 try{return collector.transaction(()=>{
  const read=(key:string)=>collector.prepare('SELECT value_json FROM settings WHERE setting_key=?').get(key) as {value_json:string}|undefined;
  const setting=read('api:daily-target'),journal=read('workspace:target');
  const count=setting?z.object({count:z.number().int().min(1).max(1000)}).parse(JSON.parse(setting.value_json)).count:20;
  const status=journal?z.object({revision:z.number().int().min(0),state:z.enum(['applied','applying'])}).parse(JSON.parse(journal.value_json)):{revision:0,state:'applied' as const};
  return {...base,available:true,productTarget:count,state:status.state,revision:status.revision,source:setting?'configured' as const:'default' as const,potentialClipPairs:status.state==='applied'&&capacity.summary.qualifiedChannels!==null?count*capacity.summary.qualifiedChannels:null,
   reason:(status.state==='applying'?'กำลังปรับใช้เป้าหมาย ยังไม่สรุปแผนคู่งาน · ':'')+'ค่าปัจจุบัน: สินค้าต่อวัน × ช่องที่ ACTIVE ผูกตรง เปิดใช้งานและเครื่องไม่พัก เป็นเพียงเพดานคู่งานตามการตั้งค่า; ยังไม่หักสินค้าที่ใช้แล้ว งานค้าง สิทธิ์สินค้า หรือการหยุดผลิต ไม่ใช่จำนวนคลิปที่ผลิตแล้วหรือเป้าหมายย้อนหลัง'};
 })();}catch{return base;}
}
