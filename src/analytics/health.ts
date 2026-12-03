import {createHash} from 'node:crypto';
import type {ReportDescriptor} from './contracts.js';
import type {SqliteDatabase} from '../storage/database.js';
export interface HealthSample {readinessDefinition?:'content-recovery-ready-v1';at:string;contentReady:boolean;scanEnabled:boolean|null;productionEnabled:boolean|null;uploadEnabled:boolean|null;uploadWindow?:{version:1;fingerprint:string;outside:boolean}|null}
const prunedHealthDay=new WeakMap<SqliteDatabase,string>();
/** Owner timer records observed state. It never probes provider/phone services. */
export function sampleHealth(db:SqliteDatabase,collector:SqliteDatabase,contentReady:boolean,at=new Date().toISOString()):void{
 if(!canonicalTime(at))throw Error('Invalid observation time');
 const row=collector.prepare("SELECT value_json FROM settings WHERE setting_key='workspace:controls'").get() as {value_json:string}|undefined;
 const saved=row?JSON.parse(row.value_json):{},controls=saved.state==='applied'?(saved.desired??{}):{},value:HealthSample={readinessDefinition:'content-recovery-ready-v1',at,contentReady,scanEnabled:typeof controls.scan==='boolean'?controls.scan:null,productionEnabled:typeof controls.production==='boolean'?controls.production:null,uploadEnabled:typeof controls.upload==='boolean'?controls.upload:null};
 value.uploadWindow=null;
 try{
  if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='android_policy'").get()){
   const policy=db.prepare('SELECT revision,json FROM android_policy WHERE id=1').get() as {revision:number;json:string}|undefined,p=policy?JSON.parse(policy.json):null;
   if(policy&&p&&p.enabled===true&&p.publishingEnabled===true&&Number.isInteger(p.startHour)&&Number.isInteger(p.endHour)&&p.startHour>=0&&p.endHour<=24&&p.startHour<p.endHour&&p.timezone==='Asia/Bangkok'){
    const hour=new Date(Date.parse(at)+7*3600000).getUTCHours();value.uploadWindow={version:1,fingerprint:createHash('sha256').update(JSON.stringify([policy.revision,p.startHour,p.endHour,p.timezone])).digest('hex'),outside:hour<p.startHour||hour>=p.endHour};
   }
  }
 }catch{/* current policy unproven; sample window remains unknown */}
 db.prepare('INSERT OR IGNORE INTO analytics_health_samples VALUES(?,?,?)').run(at,at,JSON.stringify(value));
 const day=at.slice(0,10);
 if(prunedHealthDay.get(db)!==day){
  prunedHealthDay.set(db,day);
  try{db.prepare("DELETE FROM analytics_health_samples WHERE julianday(at)<julianday(?,'-180 days')").run(at);}catch{/* retain prior samples on lock contention */}
 }
}
export function startHealthSampler(db:SqliteDatabase,collector:SqliteDatabase,ready:()=>boolean):()=>void{
 const tick=()=>{try{sampleHealth(db,collector,ready());}catch{/* missing observation stays unknown */}};
 const timer=setInterval(tick,60000);timer.unref();tick();return()=>clearInterval(timer);
}


function canonicalTime(at:string):boolean {return typeof at==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)&&Number.isFinite(Date.parse(at))&&new Date(at).toISOString()===at;}
export interface ScheduleReport {available:boolean;observedMinutes:number|null;outsideMinutes:number|null;invalidSamples:number;truncated:boolean;detailsTruncated:boolean;items:Array<{start:string;end:string;minutes:number;fingerprint:string}>;reason:string}
/** Observe configured admission exclusion, never infer stopped workers from the clock alone. */
export function scheduleReport(db:SqliteDatabase|undefined,d:ReportDescriptor):ScheduleReport {
 const empty:ScheduleReport={available:false,observedMinutes:null,outsideMinutes:null,invalidSamples:0,truncated:false,detailsTruncated:false,items:[],reason:'นาทีอยู่นอกเวลาอัปโหลดตามนโยบายที่สังเกตจริง ขณะเปิดอัปโหลด; ไม่ใช่เวลาที่งานเดิมหยุดหรือโทรศัพท์ไม่พร้อม ใช้คู่ตัวอย่างรุ่นv1ห่างไม่เกิน90วินาทีและนโยบายเดียวกัน ช่องว่าง/รุ่นเก่า/เปลี่ยนนโยบายเป็นไม่ทราบ ไม่ย้อนสร้างช่วงรอจากเวลาปัจจุบัน'};
 if(!db)return empty;
 try{return db.transaction(()=>{
  const endDay=new Date(d.to+'T00:00:00Z');endDay.setUTCDate(endDay.getUTCDate()+1);const end=Math.min(Date.parse(endDay.toISOString().slice(0,10)+'T00:00:00+07:00'),Date.parse(d.asOf)),start=d.from?Date.parse(d.from+'T00:00:00+07:00'):-Infinity;
  const rows=db.prepare('SELECT at,json FROM analytics_health_samples WHERE julianday(at)<=julianday(?) AND (julianday(at)>=julianday(?) OR ? IS NULL) ORDER BY at DESC LIMIT 45001').all(new Date(end).toISOString(),Number.isFinite(start)?new Date(start-90000).toISOString():null,Number.isFinite(start)?'bounded':null) as {at:string;json:string}[];
  let invalidSamples=0;const samples:Array<{at:string;fingerprint:string;outside:boolean}>=[];
  for(const row of rows.slice(0,45000).reverse()){
   let sample:HealthSample;try{sample=JSON.parse(row.json);}catch{invalidSamples++;samples.push({at:row.at,fingerprint:'',outside:false});continue;}
   const w=sample?.uploadWindow;if(!canonicalTime(row.at)||sample.at!==row.at||!w||w.version!==1||typeof w.fingerprint!=='string'||!/^([a-f0-9]{64})$/.test(w.fingerprint)||typeof w.outside!=='boolean'){invalidSamples++;samples.push({at:row.at,fingerprint:'',outside:false});continue;}
   samples.push({at:row.at,...w});
  }
  let observed=0,outside=0;const items:ScheduleReport['items']=[];
  for(let i=1;i<samples.length;i++){
   const a=samples[i-1]!,b=samples[i]!,gap=Date.parse(b.at)-Date.parse(a.at);if(!a.fingerprint||a.fingerprint!==b.fingerprint||!Number.isFinite(gap)||gap<=0||gap>90000||a.outside!==b.outside)continue;
   const from=Math.max(start,Date.parse(a.at)),to=Math.min(end,Date.parse(b.at));if(to<=from)continue;const minutes=(to-from)/60000;observed+=minutes;
   if(a.outside&&b.outside){outside+=minutes;items.push({start:new Date(from).toISOString(),end:new Date(to).toISOString(),minutes,fingerprint:a.fingerprint});}
  }
  return {...empty,available:observed>0,observedMinutes:rows.length>45000?null:observed>0?observed:null,outsideMinutes:rows.length>45000?null:observed>0?outside:null,invalidSamples,truncated:rows.length>45000,detailsTruncated:items.length>100,items:items.slice(-100).reverse()};
 })();}catch{return {...empty,reason:'อ่านหลักฐานสังเกตตารางเวลาไม่ได้ ไม่มีการใช้ค่าปัจจุบันแทนประวัติ'};}
}
