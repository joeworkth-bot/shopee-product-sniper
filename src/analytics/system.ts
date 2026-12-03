import {periodComparison,type PeriodComparison} from './comparison.js';
import {scheduleReport,type ScheduleReport} from './health.js';
import {collectorPauseReport,type CollectorPauseReport} from './collector-pauses.js';
import {createHash} from 'node:crypto';
import type {SqliteDatabase} from '../storage/database.js';
import type {ReportDescriptor} from './contracts.js';
import type {HealthSample} from './health.js';
import {interval} from './overview.js';
export interface SystemReport {
 descriptor:ReportDescriptor;comparison:PeriodComparison;schedule:ScheduleReport;collectorPauses:CollectorPauseReport;safety:SafetyReport;available:boolean;captureStart:string|null;windowStart:string|null;windowEnd:string;
 observedMinutes:number;contentReadyMinutes:number;contentUnreadyMinutes:number;unobservedMinutes:number|null;
 observationCoverage:number|null;contentReadyRate:number|null;truncated:boolean;latest:HealthSample|null;
 sources:Array<{name:string;start:string|null;reason:string}>;reason:string;
}
export function systemReport(db:SqliteDatabase|undefined,d:ReportDescriptor,collector?:SqliteDatabase):SystemReport {
 const report:SystemReport={descriptor:d,comparison:periodComparison(db,d),schedule:scheduleReport(db,d),collectorPauses:collectorPauseReport(collector,d),safety:safetyReport(db,d),available:false,captureStart:null,windowStart:null,windowEnd:d.asOf,observedMinutes:0,contentReadyMinutes:0,contentUnreadyMinutes:0,unobservedMinutes:null,observationCoverage:null,contentReadyRate:null,truncated:false,latest:null,sources:[],reason:'ช่องว่างระหว่างการสังเกตเป็นไม่ทราบ ไม่ได้แปลว่าระบบทำงานหรือหยุด; วัดเฉพาะ Host และความพร้อมกู้คืนคอนเทนต์ ไม่ใช่ความพร้อมโทรศัพท์/Meta/โอกาสอัปโหลดสำเร็จ'};
 if(!db)return report;
 try{return db.transaction(()=>{
  const args=interval(d),first=db.prepare('SELECT min(at) start FROM analytics_health_samples').get() as {start:string|null};report.captureStart=first.start;
  const start=d.from?args.start:first.start;report.windowStart=start;
  const end=new Date(Math.min(Date.parse(args.end),Date.parse(d.asOf))).toISOString();report.windowEnd=end;
  const rows=db.prepare('SELECT json FROM analytics_health_samples WHERE julianday(at)>=julianday(@start) AND julianday(at)<=julianday(@end) ORDER BY at DESC LIMIT 45001').all({start:start??end,end}) as {json:string}[];
  report.truncated=rows.length>45000;const samples:HealthSample[]=rows.slice(0,45000).map(r=>JSON.parse(r.json)).reverse();report.latest=samples.at(-1)??null;
  for(let i=1;i<samples.length;i++){const a=samples[i-1]!,b=samples[i]!,gap=(Date.parse(b.at)-Date.parse(a.at))/60000;if(gap<=0||gap>1.5)continue;report.observedMinutes+=gap;if(a.contentReady&&b.contentReady)report.contentReadyMinutes+=gap;else report.contentUnreadyMinutes+=gap;}
  const window=start?Math.max(0,(Date.parse(end)-Date.parse(start))/60000):null;report.unobservedMinutes=window===null?null:Math.max(0,window-report.observedMinutes);report.observationCoverage=window?report.observedMinutes/window*100:null;report.contentReadyRate=report.observedMinutes?report.contentReadyMinutes/report.observedMinutes*100:null;report.available=true;
  const captured=db.prepare('SELECT started_at start FROM analytics_capture WHERE id=1').get() as {start:string}|undefined;
  const storage=db.prepare('SELECT min(at) start FROM analytics_storage_samples').get() as {start:string|null};
  report.sources=[{name:'รอบผลิตและกู้คืน',start:captured?.start??null,reason:'เก็บเหตุการณ์ตั้งแต่เปิดใช้; รอบเดิมที่หลักฐานไม่ครบอยู่นอกตัวหาร'},{name:'การวัดพื้นที่',start:storage.start,reason:'เฉพาะวิดีโอที่ทะเบียนอ้างถึง; ไม่มีประวัติการวัดแปลว่าไม่ทราบ'},{name:'การสังเกต Host',start:first.start,reason:'ช่วงที่ไม่มีตัวอย่างต่อเนื่องเป็นไม่ทราบ'}];return report;
 })();}catch{return {...report,available:false,observedMinutes:0,contentReadyMinutes:0,contentUnreadyMinutes:0,unobservedMinutes:null,observationCoverage:null,contentReadyRate:null,latest:null,sources:[],reason:'ยังไม่มีหรืออ่านหลักฐานสังเกตระบบไม่ได้ กรุณาอ่านใหม่'};}
}

export interface SafetyInterval {id:string;scope:'production'|'upload'|'runtime'|'channel';serial:string|null;channelId:string|null;accountId:string|null;start:string;end:string;open:boolean;minutes:number;basis:'safety'|'admission'|'runtime';attribution:'automatic'|'operator'|'maintenance'|'unknown'}
export interface SafetyGroup {basis:SafetyInterval['basis'];scope:'production'|'upload'|'runtime'|'channel';serial:string|null;channelId:string|null;accountId:string|null;minutes:number;automaticMinutes:number;operatorMinutes:number;maintenanceMinutes:number;unknownMinutes:number;intervals:number;openIntervals:number}
export interface SafetyReport {available:boolean;captureStart:string|null;windowStart:string|null;windowEnd:string;preCaptureMinutes:number|null;capturedOpenings:number|null;invalidIntervals:number|null;groups:SafetyGroup[];details:SafetyInterval[];truncated:boolean;groupsTruncated:boolean;detailsTruncated:boolean;reason:string}
function unionMinutes(rows:SafetyInterval[]):number {
 const sorted=rows.map(r=>[Date.parse(r.start),Date.parse(r.end)] as const).sort((a,b)=>a[0]-b[0]);if(!sorted.length)return 0;let total=0,start=sorted[0]![0],end=sorted[0]![1];
 for(const [a,b] of sorted.slice(1)){if(a>end){total+=end-start;start=a;end=b;}else end=Math.max(end,b);}return (total+end-start)/60000;
}
function utc(value:string):number|null {const n=Date.parse(value);return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)&&Number.isFinite(n)&&new Date(n).toISOString()===value?n:null;}
function safetyReport(db:SqliteDatabase|undefined,d:ReportDescriptor):SafetyReport {
 const args=interval(d),end=Math.min(Date.parse(args.end),Date.parse(d.asOf));
 const report:SafetyReport={available:false,captureStart:null,windowStart:d.from?args.start:null,windowEnd:new Date(end).toISOString(),preCaptureMinutes:null,capturedOpenings:null,invalidIntervals:null,groups:[],details:[],truncated:false,groupsTruncated:false,detailsTruncated:false,reason:'เหตุหยุดอัตโนมัติและหยุดรับงานใหม่แยกฐานเวลา; admission เป็นนโยบายรับงาน ไม่ยืนยันงานเดิมหยุดแล้ว ส่วน runtime เริ่มหลัง Content workers ระบายเสร็จและปิดเมื่อ recovery พร้อม ไม่ใช่เวลาหยุดโทรศัพท์หรือทั้งแอป รวมช่วงซ้อนเฉพาะขอบเขตและฐานเดียวกัน ห้ามบวกข้ามฐานหรือเครื่อง; ก่อนเริ่มเก็บและการหยุดฉับพลันยังไม่ทราบ ตารางเวลายังไม่ใช่เหตุหยุดที่สังเกตจริง'};
 if(!db)return report;
 try{return db.transaction(()=>{
  const capture=db.prepare('SELECT started_at start FROM analytics_capture WHERE id=1').get() as {start:string}|undefined;report.captureStart=capture?.start??null;
  const start=d.from?Date.parse(args.start):capture&&utc(capture.start)!==null?Date.parse(capture.start):null;
  report.windowStart=start===null?null:new Date(start).toISOString();if(start===null||!capture||utc(capture.start)===null||start>end)return report;report.preCaptureMinutes=Math.max(0,Math.min(end,Date.parse(capture.start))-start)/60000;
  const rows=db.prepare("SELECT id,kind,scope,entity_id,json,at FROM analytics_events WHERE kind IN ('production.stop_applied','upload.hold_applied','pause.opened') AND (julianday(at)<julianday(?) OR julianday(at) IS NULL) ORDER BY at,id LIMIT 5001").all(report.windowEnd) as {id:string;kind:string;scope:string;entity_id:string;json:string;at:string}[];
  report.truncated=rows.length>5000;report.capturedOpenings=Math.min(rows.length,5000);report.invalidIntervals=0;
  const close=db.prepare('SELECT kind,scope,entity_id,at FROM analytics_events WHERE id=?'),groups=new Map<string,SafetyInterval[]>(),details:SafetyInterval[]=[];
  for(const row of rows.slice(0,5000)){
   const pause=row.kind==='pause.opened',scope=pause?row.scope:row.kind==='production.stop_applied'?'production':'upload',expected=pause?'pause.closed':scope==='production'?'production.stop_cleared':'upload.hold_cleared';
   const key=pause?row.id:scope==='production'?row.entity_id:row.id,id=createHash('sha256').update(expected+':'+key).digest('hex');
   const closed=close.get(id) as {kind:string;scope:string;entity_id:string;at:string}|undefined;
   const a=utc(row.at),b=closed?utc(closed.at):null;
   if(a===null||!['production','upload','runtime','channel'].includes(scope)||row.scope!==scope||!row.entity_id.trim()||(closed&&(b===null||b<a||closed.kind!==expected||closed.scope!==scope||closed.entity_id!==(pause?row.id:row.entity_id)))){report.invalidIntervals++;continue;}
   const open=b===null||b>Date.parse(d.asOf),finish=open?end:b!;
   const from=Math.max(start,a),to=Math.min(end,finish);if(to<=from)continue;
   let data:{actor?:unknown;stage?:unknown;causeCode?:unknown;serial?:unknown;channelId?:unknown;accountId?:unknown}={};try{data=JSON.parse(row.json);}catch{}
   if(pause&&scope==='channel'&&(typeof data.channelId!=='string'||!data.channelId.trim())){report.invalidIntervals++;continue;}
   if(pause&&(!['admission','runtime'].includes(String(data.stage))||!['operator','maintenance','unknown'].includes(String(data.causeCode)))){report.invalidIntervals++;continue;}
   const item:SafetyInterval={id:row.id,scope:scope as SafetyInterval['scope'],channelId:scope==='channel'&&typeof data.channelId==='string'?data.channelId:null,accountId:scope==='channel'&&typeof data.accountId==='string'?data.accountId:null,serial:(scope==='upload'||scope==='channel')?(pause?(typeof data.serial==='string'?data.serial:null):row.entity_id):null,start:new Date(from).toISOString(),end:new Date(to).toISOString(),open,minutes:(to-from)/60000,basis:pause?data.stage as 'admission'|'runtime':'safety',attribution:pause?data.causeCode as 'operator'|'maintenance'|'unknown':data.actor==='automatic'?'automatic':'unknown'};
   details.push(item);const groupKey=JSON.stringify([scope,item.serial,item.basis,item.channelId,item.accountId]),list=groups.get(groupKey)??[];list.push(item);groups.set(groupKey,list);
  }
  const all=[...groups.values()].map(items=>({basis:items[0]!.basis,scope:items[0]!.scope,serial:items[0]!.serial,channelId:items[0]!.channelId,accountId:items[0]!.accountId,minutes:unionMinutes(items),automaticMinutes:unionMinutes(items.filter(i=>i.attribution==='automatic')),operatorMinutes:unionMinutes(items.filter(i=>i.attribution==='operator')),maintenanceMinutes:unionMinutes(items.filter(i=>i.attribution==='maintenance')),unknownMinutes:unionMinutes(items.filter(i=>i.attribution==='unknown')),intervals:items.length,openIntervals:items.filter(i=>i.open).length})).sort((a,b)=>b.minutes-a.minutes||a.scope.localeCompare(b.scope)||(a.serial??'').localeCompare(b.serial??''));
  report.groups=all.slice(0,100);report.groupsTruncated=all.length>100;report.details=details.sort((a,b)=>b.start.localeCompare(a.start)||a.id.localeCompare(b.id)).slice(0,100);report.detailsTruncated=details.length>100;report.available=true;return report;
 })();}catch{return {...report,available:false,preCaptureMinutes:null,capturedOpenings:null,invalidIntervals:null,groups:[],details:[]};}
}
