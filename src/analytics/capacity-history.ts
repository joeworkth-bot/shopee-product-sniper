import {submitted,interval,nextDay} from './overview.js';
import type {HistoricalCapacity,ReportDescriptor,ReportFilters} from './contracts.js';
import {z} from 'zod';
import type {SqliteDatabase} from '../storage/database.js';

const snapshotSchema=z.object({
 version:z.literal(1),
 policy:z.object({revision:z.number().int().positive(),dailyLimit:z.number().int().nonnegative(),enabled:z.boolean(),publishingEnabled:z.boolean()}).strict(),
 devices:z.array(z.object({serial:z.string(),revision:z.number().int().positive(),paused:z.boolean()}).strict()),
 channels:z.array(z.object({id:z.string(),revision:z.number().int().positive(),serial:z.string().nullable(),accountId:z.string().nullable(),state:z.enum(['DRAFT','ACTIVE','PAUSED','ARCHIVED']),controlRevision:z.number().int().nonnegative()}).strict()),
 bindings:z.array(z.object({channelId:z.string(),revision:z.number().int().positive(),channelRevision:z.number().int().positive(),serial:z.string(),accountId:z.string(),enabled:z.boolean(),paused:z.boolean(),order:z.number().int().nonnegative()}).strict())
}).strict();
export type CapacitySnapshot=z.infer<typeof snapshotSchema>;
export type CapacityChangeReason='baseline'|'policy'|'device'|'binding'|'channel'|'lifecycle';
export interface CapacityChange {sequence:number;effectiveAt:string;recordedAt:string;reason:CapacityChangeReason;clockRegressed:boolean;snapshot:CapacitySnapshot}
const exists=(db:SqliteDatabase,name:string)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

/** Existing source owner calls this in its write transaction; never invoked by report reads. */
const flag=(value:number)=>z.union([z.literal(0),z.literal(1)]).parse(value)===1;
export function captureCapacityChange(db:SqliteDatabase,reason:CapacityChangeReason):void {
 db.transaction(()=>{
 if(!['analytics_capacity_history','android_policy','android_devices','android_bindings','channels'].every(name=>exists(db,name)))return;
 const policy=db.prepare("SELECT revision,json_extract(json,'$.dailyLimit') dailyLimit,json_extract(json,'$.enabled') enabled,json_extract(json,'$.publishingEnabled') publishingEnabled FROM android_policy WHERE id=1").get() as {revision:number;dailyLimit:number;enabled:number;publishingEnabled:number}|undefined;
 if(!policy)return;
 const devices=(db.prepare("SELECT serial,revision,json_extract(json,'$.paused') paused FROM android_devices ORDER BY serial").all() as {serial:string;revision:number;paused:number}[]).map(row=>({...row,paused:flag(row.paused)}));
 const channels=db.prepare("SELECT id,revision,json_extract(json,'$.deviceId') serial,json_extract(json,'$.publishingAccountId') accountId FROM channels ORDER BY id").all() as {id:string;revision:number;serial:string|null;accountId:string|null}[];
 const controls=new Map((exists(db,'channel_controls')?db.prepare("SELECT channel_id id,revision,json_extract(json,'$.state') state FROM channel_controls").all() as {id:string;revision:number;state:string}[]:[]).map(row=>[row.id,row]));
 const bindings=(db.prepare("SELECT channel_id channelId,revision,json_extract(json,'$.channelRevision') channelRevision,serial,account_id accountId,json_extract(json,'$.enabled') enabled,json_extract(json,'$.paused') paused,json_extract(json,'$.order') 'order' FROM android_bindings ORDER BY channel_id").all() as {channelId:string;revision:number;channelRevision:number;serial:string;accountId:string;enabled:number;paused:number;order:number}[]).map(row=>({...row,enabled:flag(row.enabled),paused:flag(row.paused)}));
 const snapshot=snapshotSchema.parse({version:1,policy:{...policy,enabled:flag(policy.enabled),publishingEnabled:flag(policy.publishingEnabled)},devices,channels:channels.map(row=>({...row,state:controls.get(row.id)?.state??(row.serial&&row.accountId?'ACTIVE':'DRAFT'),controlRevision:controls.get(row.id)?.revision??0})),bindings});
 const json=JSON.stringify(snapshot),last=db.prepare('SELECT json FROM analytics_capacity_history ORDER BY sequence DESC LIMIT 1').get() as {json:string}|undefined;
 if(last?.json===json)return;
 const at=new Date().toISOString(),max=db.prepare('SELECT max(effective_at) at FROM analytics_capacity_history').get() as {at:string|null};
 db.prepare('INSERT INTO analytics_capacity_history(effective_at,recorded_at,reason,clock_regressed,json) VALUES(?,?,?,?,?)').run(at,at,last?reason:'baseline',max.at!==null&&at<max.at?1:0,json);
 })();
}

/** Bounded append-only projection. No CREATE, migration, current-binding reconstruction or filesystem work. */
export function readCapacityChanges(db:SqliteDatabase|undefined,asOf:string,offset=0,limit=100) {
 const empty={available:false,reason:'ยังไม่มีประวัติค่าตั้งที่เก็บตามเวลาจริง',firstRecordedAt:null as string|null,total:null as number|null,items:[] as CapacityChange[],nextOffset:null as number|null};
 if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>1000||!z.iso.datetime().safeParse(asOf).success||new Date(asOf).toISOString()!==asOf)throw Error('Invalid capacity history query');
 if(!db||!exists(db,'analytics_capacity_history'))return empty;
 try{return db.transaction(()=>{
  const where='effective_at<=? AND recorded_at<=?',total=(db.prepare('SELECT count(*) n FROM analytics_capacity_history WHERE '+where).get(asOf,asOf) as {n:number}).n;
  if(!total)return empty;
  const first=db.prepare('SELECT recorded_at at FROM analytics_capacity_history WHERE '+where+' ORDER BY sequence LIMIT 1').get(asOf,asOf) as {at:string};
  const rows=db.prepare('SELECT sequence,effective_at,recorded_at,reason,clock_regressed,json FROM analytics_capacity_history WHERE '+where+' ORDER BY sequence LIMIT ? OFFSET ?').all(asOf,asOf,limit,offset) as {sequence:number;effective_at:string;recorded_at:string;reason:CapacityChangeReason;clock_regressed:number;json:string}[];
  const items=rows.map(row=>({sequence:row.sequence,effectiveAt:row.effective_at,recordedAt:row.recorded_at,reason:row.reason,clockRegressed:row.clock_regressed===1,snapshot:snapshotSchema.parse(JSON.parse(row.json))}));
  return {available:true,reason:'ประวัติตั้งแต่เริ่มเก็บจริงเท่านั้น; ก่อนหน้านั้นไม่ทราบ ไม่ใช่0; การเปลี่ยนกลางวันไม่ใช่เพดานหลายชุดให้บวกรวม',firstRecordedAt:first.at,total,items,nextOffset:offset+items.length<total?offset+items.length:null};
 })();}catch{return {...empty,reason:'อ่านประวัติค่าตั้งไม่ได้ ยังไม่คำนวณเพดานย้อนหลัง'};}
}


const localDay=(at:string)=>new Date(Date.parse(at)+7*3600000).toISOString().slice(0,10);
const dayStart=(day:string)=>new Date(day+'T00:00:00+07:00').toISOString();
const targetKey=(v:{serial:string|null;channelId:string|null;accountId:string|null})=>JSON.stringify([v.serial,v.channelId,v.accountId]);
function applicable(snapshot:CapacitySnapshot,filters:ReportFilters) {
 const devices=new Map(snapshot.devices.map(d=>[d.serial,d])),channels=new Map(snapshot.channels.map(c=>[c.id,c]));
 return snapshot.bindings.filter(b=>{
  const c=channels.get(b.channelId),d=devices.get(b.serial);
  return snapshot.policy.enabled&&snapshot.policy.publishingEnabled&&b.enabled&&!b.paused&&d&&!d.paused&&c?.state==='ACTIVE'&&c.serial===b.serial&&c.accountId===b.accountId&&
   (filters.serial===undefined||filters.serial===b.serial)&&(filters.channelId===undefined||filters.channelId===b.channelId)&&(filters.accountId===undefined||filters.accountId===b.accountId);
 });
}
/** One SQLite snapshot for retained U01 numerator and effective historical configuration. */
export function historicalCapacity(db:SqliteDatabase|undefined,descriptor:ReportDescriptor):HistoricalCapacity {
 const empty:HistoricalCapacity={available:false,reason:'ยังไม่มีประวัติเพดานตามเวลาจริง; ไม่ใช้ค่าปัจจุบันแทนอดีต',coverage:'unavailable',firstRecordedAt:null,totalCap:null,submitted:null,ratioPercent:null,totalDays:null,unknownDays:null,truncated:false,changesTruncated:false,days:[],items:[],changes:[]};
 if(!db||!exists(db,'analytics_capacity_history'))return empty;
 try{return db.transaction(():HistoricalCapacity=>{
  const rows=db.prepare('SELECT sequence,effective_at,recorded_at,reason,clock_regressed,json FROM analytics_capacity_history WHERE recorded_at<=? ORDER BY sequence LIMIT 10001').all(descriptor.asOf) as {sequence:number;effective_at:string;recorded_at:string;reason:CapacityChangeReason;clock_regressed:number;json:string}[];
  if(!rows.length)return empty;
  if(rows.length>10000)return {...empty,truncated:true,reason:'ประวัติค่าตั้งเกิน10,000รุ่น ยังไม่คำนวณยอดรวมจากข้อมูลบางส่วน'};
  const history=rows.map(r=>({sequence:r.sequence,effectiveAt:r.effective_at,recordedAt:r.recorded_at,reason:r.reason,clockRegressed:r.clock_regressed===1,snapshot:snapshotSchema.parse(JSON.parse(r.json))}));
  const validTime=(value:string)=>z.iso.datetime().safeParse(value).success&&new Date(value).toISOString()===value;
  if(history.some((r,i)=>!validTime(r.effectiveAt)||!validTime(r.recordedAt)||r.clockRegressed||r.effectiveAt>r.recordedAt||(i>0&&r.effectiveAt<history[i-1]!.effectiveAt)))return {...empty,firstRecordedAt:history[0]!.recordedAt,reason:'พบนาฬิกาย้อนกลับหรือเวลาประวัติผิดรูป ยังใช้เป็นหลักฐานเพดานรายวันไม่ได้'};
  const filters=descriptor.filters,params={...interval(descriptor),serial:filters.serial??null,channelId:filters.channelId??null,accountId:filters.accountId??null,serialEnabled:filters.serial===undefined?0:1,channelEnabled:filters.channelId===undefined?0:1,accountEnabled:filters.accountId===undefined?0:1};
  const selected=`julianday(sentAt)>=julianday(@start) AND julianday(sentAt)<julianday(@end) AND julianday(sentAt)<=julianday(@asOf) AND (@serialEnabled=0 OR serial IS @serial) AND (@channelEnabled=0 OR channelId IS @channelId) AND (@accountEnabled=0 OR accountId IS @accountId)`;
  const receipts=db.prepare(submitted+` SELECT date(sentAt,'+7 hours') day,serial,channelId,accountId,count(*) n FROM retained WHERE ${selected} GROUP BY day,serial,channelId,accountId ORDER BY day,serial,channelId,accountId LIMIT 10001`).all(params) as {day:string;serial:string|null;channelId:string|null;accountId:string|null;n:number}[];
  if(receipts.length>10000)return {...empty,truncated:true,firstRecordedAt:history[0]!.recordedAt,reason:'หลักฐานรับคำสั่งส่งเกิน10,000กลุ่ม ยังไม่คำนวณสัดส่วนจากประชากรบางส่วน'};
  const firstRecordedAt=history[0]!.recordedAt,baselineDay=localDay(firstRecordedAt),firstReceipt=receipts[0]?.day;
  const from=descriptor.from??(firstReceipt&&firstReceipt<baselineDay?firstReceipt:baselineDay);
  if(from>descriptor.to)return {...empty,firstRecordedAt,reason:'ช่วงที่เลือกอยู่ก่อนเริ่มเก็บประวัติเพดาน'};
  const totalDays=Math.round((Date.parse(descriptor.to)-Date.parse(from))/86400000)+1;
  const truncated=totalDays>366,start=truncated?nextDay(descriptor.to,-365):from;
  const days:HistoricalCapacity['days']=[],items:HistoricalCapacity['items']=[];
  let cursor=0,last:CapacityChange|undefined,unknownDays=0,totalCap=0,unmatched=0,itemsTruncated=false;
  const byDay=new Map<string,typeof receipts>();for(const receipt of receipts){const group=byDay.get(receipt.day)??[];group.push(receipt);byDay.set(receipt.day,group);}
  for(let day=start;day<=descriptor.to;day=nextDay(day)){
   const beginning=dayStart(day),end=dayStart(nextDay(day)),current=descriptor.asOf<end,cutoff=current?descriptor.asOf:end;
   while(cursor<history.length&&(current?history[cursor]!.effectiveAt<=cutoff:history[cursor]!.effectiveAt<cutoff)){last=history[cursor++]!;}
   const group=byDay.get(day)??[],sent=group.reduce((n,r)=>n+r.n,0),changes=history.filter(r=>r.effectiveAt>=beginning&&(current?r.effectiveAt<=cutoff:r.effectiveAt<cutoff)).length;
   const covered=firstRecordedAt<=beginning&&!!last;
   let cap:number|null=null,unmatchedSubmitted=0;
   if(covered){
    const targets=applicable(last!.snapshot,filters),keys=new Set(targets.map(targetKey));
    unmatchedSubmitted=group.filter(r=>!keys.has(targetKey(r))).reduce((n,r)=>n+r.n,0);
    cap=targets.length*last!.snapshot.policy.dailyLimit;totalCap+=cap;
    for(const binding of targets){if(items.length>=10000){itemsTruncated=true;break;}items.push({day,serial:binding.serial,channelId:binding.channelId,accountId:binding.accountId,cap:last!.snapshot.policy.dailyLimit,policyRevision:last!.snapshot.policy.revision,bindingRevision:binding.revision,effectiveAt:last!.effectiveAt});}
   }else unknownDays++;
   unmatched+=unmatchedSubmitted;
   days.push({day,cutoff,cap,submitted:sent,unmatchedSubmitted,changes,reason:!covered?'ไม่มีประวัติครอบคลุมตั้งแต่ต้นวัน':unmatchedSubmitted?'ยอดส่งบางส่วนไม่ตรงตัวตนช่องที่มีเพดาน ณ เวลาตัดยอด':null});
  }
  const allChanges=history.filter(r=>r.effectiveAt>=dayStart(start)&&r.effectiveAt<dayStart(nextDay(descriptor.to))&&r.effectiveAt<=descriptor.asOf);
  let targetBudget=10000;
  const changes=allChanges.slice(0,1000).map(r=>{
   const active=applicable(r.snapshot,filters),keys=new Set(active.map(targetKey));
   const bindings=r.snapshot.bindings.filter(b=>(filters.serial===undefined||b.serial===filters.serial)&&(filters.channelId===undefined||b.channelId===filters.channelId)&&(filters.accountId===undefined||b.accountId===filters.accountId));
   const targets=bindings.slice(0,targetBudget).map(b=>({serial:b.serial,channelId:b.channelId,accountId:b.accountId,applicable:keys.has(targetKey(b))}));targetBudget-=targets.length;
   return {sequence:r.sequence,effectiveAt:r.effectiveAt,reason:r.reason,policyRevision:r.snapshot.policy.revision,dailyLimit:r.snapshot.policy.dailyLimit,matchingTargets:active.length,targetsTruncated:bindings.length>targets.length,targets};
  });
  const incomplete=truncated||itemsTruncated||unknownDays>0,cap=incomplete?null:totalCap,sent=receipts.reduce((n,r)=>n+r.n,0),ratio=cap!==null&&cap>0&&unmatched===0?sent/cap*100:null;
  return {available:true,coverage:ratio===null?'unavailable':'partial',firstRecordedAt,totalCap:cap,submitted:sent,ratioPercent:ratio,totalDays,unknownDays:truncated?null:unknownDays,truncated:truncated||itemsTruncated,changesTruncated:allChanges.length>1000||changes.some(c=>c.targetsTruncated),days,items,changes,
   reason:'เพดานเชิงทฤษฎีต่อช่อง-วัน ใช้ค่าที่มีผล ณ สิ้นวันหรือข้อมูล ณ วันนี้; รวมแต่ละช่อง-วันครั้งเดียว ไม่รวมรุ่นนโยบายซ้ำ ไม่ใช่ความพร้อมส่งหรือโควตาที่ใช้ · ยอดส่งนับเฉพาะหลักฐานที่ยังเก็บไว้ สัดส่วนจึงเป็นบางส่วน ไม่ใช่โอกาสสำเร็จ'+(incomplete?' · มีวันขาดประวัติหรือจำกัดต้นทาง จึงไม่สรุปเพดานรวมและสัดส่วน':'')+(unmatched?' · ตัวตนยอดส่งไม่ตรงเพดานสิ้นวัน '+unmatched+' ชุดคลิป จึงไม่แสดงสัดส่วน':'')+(cap===0?' · เพดาน0 จึงไม่มีตัวหารคำนวณสัดส่วน':'')+(allChanges.length>1000?' · แสดงการเปลี่ยน1,000ครั้งแรก':'')};
 })();}catch{return {...empty,reason:'อ่านค่าตั้งหรือหลักฐานย้อนหลังไม่ได้ ไม่แทนด้วยเพดานปัจจุบัน'};}
}
