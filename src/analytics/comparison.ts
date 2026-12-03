import type {SqliteDatabase} from '../storage/database.js';
import type {ReportDescriptor} from './contracts.js';
export interface ComparisonRow {id:string;label:string;unit:'นาที'|'%'|'จำนวน';available:boolean;current:number|null;prior:number|null;difference:number|null;differenceUnit:string;changePercent:number|null;reason:string}
export interface PeriodComparison {available:boolean;definition:'health-readiness-v1';currentStart:string|null;currentEnd:string;priorStart:string|null;priorEnd:string|null;matchedMinutes:number|null;commonCoveragePercent:number|null;truncated:boolean;detailsTruncated:boolean;invalidSamples:number;rows:ComparisonRow[];segments:Array<{currentStart:string;currentEnd:string;priorStart:string;priorEnd:string;minutes:number}>;reason:string}
interface Segment {start:number;end:number;ready:boolean}
const utc=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
function evidence(db:SqliteDatabase,start:number,end:number){
 const rows=db.prepare('SELECT at,json FROM analytics_health_samples WHERE julianday(at)>=julianday(?) AND julianday(at)<=julianday(?) ORDER BY at LIMIT 45001').all(new Date(start-90000).toISOString(),new Date(end).toISOString()) as {at:string;json:string}[];
 let previous:{at:number;ready:boolean}|null=null,invalid=0;const segments:Segment[]=[];
 for(const row of rows.slice(0,45000)){
  let data:unknown;try{data=JSON.parse(row.json);}catch{invalid++;previous=null;continue;}
  const sample=data as {at?:unknown;readinessDefinition?:unknown;contentReady?:unknown}|null;
  if(!sample||!utc(row.at)||sample.at!==row.at||sample.readinessDefinition!=='content-recovery-ready-v1'||typeof sample.contentReady!=='boolean'){invalid++;previous=null;continue;}
  const current={at:Date.parse(row.at),ready:sample.contentReady};
  if(previous&&current.at>previous.at&&current.at-previous.at<=90000){const from=Math.max(start,previous.at),to=Math.min(end,current.at);if(to>from)segments.push({start:from-start,end:to-start,ready:previous.ready&&current.ready});}
  previous=current;
 }
 return {segments,invalid,truncated:rows.length>45000};
}
/** Compare only the intersection of equally elapsed, version-matched observation intervals. */
export function periodComparison(db:SqliteDatabase|undefined,d:ReportDescriptor):PeriodComparison {
 const rows:ComparisonRow[]=[['U01','รับคำสั่งส่ง'],['P02','ผลิตผ่านเข้าคลัง'],['S01','สินค้าพบใหม่'],['P05','อัตราผลิตผ่าน'],['U08','อัตราอัปโหลดสำเร็จ']].map(([id,label])=>({id:id!,label:label!,unit:id==='P05'||id==='U08'?'%':'จำนวน',available:false,current:null,prior:null,difference:null,differenceUnit:'',changePercent:null,reason:'ยังไม่มีหลักฐานความต่อเนื่องและประชากร/รุ่นนิยามที่เทียบได้ครบสองช่วง ไม่ใช้เริ่ม ledger หรือความพร้อม Host แทนความครบของยอดธุรกิจ'}));
 const empty:PeriodComparison={available:false,definition:'health-readiness-v1',currentStart:null,currentEnd:d.asOf,priorStart:null,priorEnd:null,matchedMinutes:null,commonCoveragePercent:null,truncated:false,detailsTruncated:false,invalidSamples:0,rows,segments:[],reason:'เทียบเฉพาะคู่ช่วงสังเกตที่มี elapsed offset ตรงกัน เขตเวลาไทยและนิยามความพร้อมคอนเทนต์รุ่นเดียวกัน; ไม่ใช่ยอดทั้งช่วงหรือหลักฐานเหตุและผล ช่องว่างไม่นับเป็น0'};
 if(!d.from)return {...empty,reason:'ประวัติทั้งหมดไม่มีช่วงก่อนหน้าที่มีระยะเวลาแน่นอน กรุณาเลือกวันนี้หรือช่วงวัน'};
 const from=Date.parse(d.from+'T00:00:00+07:00'),last=Date.parse(d.to+'T00:00:00+07:00'),days=Math.round((last-from)/86400000)+1,end=Math.min(last+86400000,Date.parse(d.asOf)),shift=days*86400000;
 const base={...empty,currentStart:new Date(from).toISOString(),currentEnd:new Date(end).toISOString(),priorStart:new Date(from-shift).toISOString(),priorEnd:new Date(end-shift).toISOString()};
 if(Object.keys(d.filters).length)return {...base,reason:'การสังเกตความพร้อม Host ไม่รองรับการแบ่งเครื่อง/ช่อง/ร้าน จึงไม่เทียบด้วยประชากรคนละขอบเขต'};
 if(!db||end<=from)return {...base,reason:'ไม่มีแหล่งสังเกตหรือช่วงเวลายังไม่มีระยะให้เทียบ'};
 try{return db.transaction(():PeriodComparison=>{
  const current=evidence(db,from,end),prior=evidence(db,from-shift,end-shift),invalidSamples=current.invalid+prior.invalid;
  if(current.truncated||prior.truncated)return {...base,truncated:true,invalidSamples,reason:'เกิน45,000ตัวอย่างต่อช่วง ยังไม่เทียบจากประชากรบางส่วน'};
  let i=0,j=0,total=0,currentReady=0,priorReady=0;const segments:PeriodComparison['segments']=[];
  while(i<current.segments.length&&j<prior.segments.length){const a=current.segments[i]!,b=prior.segments[j]!,start=Math.max(a.start,b.start),finish=Math.min(a.end,b.end);if(finish>start){const minutes=(finish-start)/60000;total+=minutes;if(a.ready)currentReady+=minutes;if(b.ready)priorReady+=minutes;segments.push({currentStart:new Date(from+start).toISOString(),currentEnd:new Date(from+finish).toISOString(),priorStart:new Date(from-shift+start).toISOString(),priorEnd:new Date(from-shift+finish).toISOString(),minutes});}if(a.end<=b.end)i++;else j++;}
  const note='ใช้ตัวหารนาทีสังเกตร่วม '+total.toFixed(2)+' นาทีเท่านั้น; ช่วงที่ไม่มีคู่เป็นไม่ทราบ ไม่ใช่ผลรวมทั้งช่วง';
  if(total<=0)return {...base,invalidSamples,reason:'ยังไม่มีคู่ช่วงสังเกตรุ่นเดียวกันที่มี elapsed offset ตรงกัน จึงไม่คำนวณการเปลี่ยนแปลง'};
  const currentRate=currentReady/total*100,priorRate=priorReady/total*100;
  return {...base,available:true,invalidSamples,matchedMinutes:total,commonCoveragePercent:total/((end-from)/60000)*100,detailsTruncated:segments.length>100,segments:segments.slice(0,100),rows:[...rows,{id:'content-ready-minutes',label:'คอนเทนต์พร้อมกู้คืนในช่วงสังเกตร่วม',unit:'นาที',available:true,current:currentReady,prior:priorReady,difference:currentReady-priorReady,differenceUnit:'นาที',changePercent:priorReady>0?(currentReady-priorReady)/priorReady*100:null,reason:note+(priorReady===0?' · ไม่มีฐานเปรียบเทียบเปอร์เซ็นต์ เพราะช่วงก่อน0นาที':'')},{id:'content-ready-rate',label:'สัดส่วนพร้อมกู้คืนในช่วงสังเกตร่วม',unit:'%',available:true,current:currentRate,prior:priorRate,difference:currentRate-priorRate,differenceUnit:'จุดเปอร์เซ็นต์',changePercent:null,reason:note}],reason:base.reason+' · '+note};
 })();}catch{return {...base,reason:'อ่านหลักฐานเทียบช่วงก่อนไม่ได้ ไม่ใช้ค่าปัจจุบันแทน'};}
}
