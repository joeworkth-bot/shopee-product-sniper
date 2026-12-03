import {createHash,randomUUID} from 'node:crypto';
import type {SqliteDatabase} from '../storage/database.js';
import type {ScanEventRecord} from '../storage/repositories.js';
import type {ReportDescriptor} from './contracts.js';
const opened='analytics-pause-opened-v1',closed='analytics-pause-closed-v1';
const failureCodes=new Set(['captcha-required','login-required','access-denied','protocol-rejected','protocol-incomplete','dispatch-rejected','worker-failed','worker-timeout','worker-exit','setup-required','dom-changed','navigation-failed','network','timeout','all-scouts-exhausted']);
const utc=(v:string)=>/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
/** Called only after a newly committed source command row within its owner transaction. */
export function captureCollectorPause(db:SqliteDatabase,event:ScanEventRecord):void {
 if(event.code!=='account-pause')return;
 if(!(db.prepare("SELECT 1 FROM rounds WHERE round_id=? AND purpose='normal'").get(event.roundId)))return;
 if(db.prepare("SELECT 1 FROM runtime_scan_events o WHERE o.round_id=? AND o.code=? AND o.phase='admission' AND NOT EXISTS(SELECT 1 FROM runtime_scan_events c WHERE c.code=? AND c.phase=o.event_id) LIMIT 1").get(event.roundId,opened,closed))return;
 const cause=event.detail==='operator-pause'?'operator':failureCodes.has(event.detail)?'known-failure':'unknown';
 db.prepare('INSERT INTO runtime_scan_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),event.roundId,null,null,new Date().toISOString(),'info',opened,'admission',null,cause);
}
export function closeCollectorPause(db:SqliteDatabase,roundId:string):void {
 const rows=db.prepare("SELECT o.event_id FROM runtime_scan_events o WHERE o.round_id=? AND o.code=? AND o.phase='admission' AND NOT EXISTS(SELECT 1 FROM runtime_scan_events c WHERE c.code=? AND c.phase=o.event_id)").all(roundId,opened,closed) as {event_id:string}[];
 for(const row of rows)db.prepare('INSERT OR IGNORE INTO runtime_scan_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(createHash('sha256').update('collector-close:'+row.event_id).digest('hex'),roundId,null,null,new Date().toISOString(),'info',closed,row.event_id,null,'checked-resume');
}
export interface CollectorPause {id:string;roundId:string;start:string;end:string;minutes:number;open:boolean;cause:'operator'|'known-failure'|'unknown'}
export interface CollectorPauseReport {available:boolean;firstEvidenceAt:string|null;minutes:number|null;operatorMinutes:number|null;failureMinutes:number|null;unknownMinutes:number|null;openIntervals:number|null;invalid:number;truncated:boolean;detailsTruncated:boolean;items:CollectorPause[];reason:string}
function union(rows:CollectorPause[]):number {
 const points=rows.map(r=>[Date.parse(r.start),Date.parse(r.end)]).sort((a,b)=>a[0]!-b[0]!);let total=0,start:number|undefined,end=0;
 for(const [a,b] of points){if(start===undefined){start=a!;end=b!;}else if(a!>end){total+=end-start;start=a!;end=b!;}else end=Math.max(end,b!);}return (total+(start===undefined?0:end-start))/60000;
}
export function collectorPauseReport(db:SqliteDatabase|undefined,d:ReportDescriptor):CollectorPauseReport {
 const empty:CollectorPauseReport={available:false,firstEvidenceAt:null,minutes:null,operatorMinutes:null,failureMinutes:null,unknownMinutes:null,openIntervals:null,invalid:0,truncated:false,detailsTruncated:false,items:[],reason:'เฉพาะคำสั่งพักคิวสแกนปกติที่เก็บรุ่นv1 เริ่มเมื่อบันทึกจริง ปิดหลัง checked Resume; เป็นการหยุดรับงาน ไม่ยืนยัน Worker เดิมหยุดแล้ว ก่อนเริ่มเก็บและช่วงไม่มีเหตุเป็นไม่ทราบ; หมวดสาเหตุอาจซ้อนกัน ห้ามบวกรวม'};
 if(!db)return empty;
 try{return db.transaction(()=>{
  const first=db.prepare('SELECT min(at) at FROM runtime_scan_events WHERE code=?').get(opened) as {at:string|null};
  if(!first.at)return empty;
  const next=new Date(d.to+'T00:00:00Z');next.setUTCDate(next.getUTCDate()+1);const end=new Date(Math.min(Date.parse(next.toISOString().slice(0,10)+'T00:00:00+07:00'),Date.parse(d.asOf))).toISOString(),start=d.from?new Date(d.from+'T00:00:00+07:00').toISOString():first.at;
  const rows=db.prepare("SELECT o.event_id,o.round_id,o.at,o.detail FROM runtime_scan_events o JOIN rounds r ON r.round_id=o.round_id WHERE o.code=? AND r.purpose='normal' AND (julianday(o.at)<=julianday(?) OR julianday(o.at) IS NULL) ORDER BY o.rowid LIMIT 5001").all(opened,end) as {event_id:string;round_id:string;at:string;detail:string}[];
  const items:CollectorPause[]=[],lookup=db.prepare('SELECT round_id,at,phase,code FROM runtime_scan_events WHERE event_id=?');let invalid=0;
  for(const row of rows.slice(0,5000)){
   const close=lookup.get(createHash('sha256').update('collector-close:'+row.event_id).digest('hex')) as {round_id:string;at:string;phase:string;code:string}|undefined;
   if(!utc(row.at)||!['operator','known-failure','unknown'].includes(row.detail)||(close&&(!utc(close.at)||close.at<row.at||close.phase!==row.event_id||close.round_id!==row.round_id||close.code!==closed))){invalid++;continue;}
   const open=!close||close.at>d.asOf,a=row.at>start?row.at:start,b=close&&!open&&close.at<end?close.at:end;if(b<=a)continue;
   items.push({id:row.event_id,roundId:row.round_id,start:a,end:b,minutes:(Date.parse(b)-Date.parse(a))/60000,open,cause:row.detail as CollectorPause['cause']});
  }
  return {...empty,available:true,firstEvidenceAt:first.at,minutes:rows.length>5000?null:union(items),operatorMinutes:rows.length>5000?null:union(items.filter(i=>i.cause==='operator')),failureMinutes:rows.length>5000?null:union(items.filter(i=>i.cause==='known-failure')),unknownMinutes:rows.length>5000?null:union(items.filter(i=>i.cause==='unknown')),openIntervals:rows.length>5000?null:items.filter(i=>i.open).length,invalid,truncated:rows.length>5000,detailsTruncated:items.length>100,items:items.slice(-100).reverse()};
 })();}catch{return {...empty,reason:'อ่านประวัติพัก Collector ไม่ได้ ไม่ใช้สถานะ Content แทน'};}
}


/** Actual applied controls write; a control stop is independent of a fenced round pause. */
export function captureCollectorControls(db:SqliteDatabase,value:Record<string,unknown>,before?:Record<string,unknown>):void {
 const read=(v:Record<string,unknown>|undefined)=>v?.state==='applied'&&v.desired&&typeof v.desired==='object'&&typeof (v.desired as {scan?:unknown}).scan==='boolean'?(v.desired as {scan:boolean}).scan:null;
 const stateKey='analytics:collector-scan-applied-v1',saved=db.prepare('SELECT value_json FROM settings WHERE setting_key=?').get(stateKey) as {value_json:string}|undefined;
 let prior=read(before);if(prior===null&&saved){try{const last=JSON.parse(saved.value_json);if(typeof last.scan==='boolean')prior=last.scan;}catch{}}
 if(prior===null&&before===undefined)prior=true;
 const remember=(scan:boolean)=>db.prepare('INSERT INTO settings(setting_key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at').run(stateKey,JSON.stringify({scan}),new Date().toISOString());
 if(value.state==='applying'){if(prior!==null)remember(prior);return;}

 if(value.state!=='applied'||!value.desired||typeof value.desired!=='object'||typeof (value.desired as {scan?:unknown}).scan!=='boolean')return;
 const enabled=(value.desired as {scan:boolean}).scan;remember(enabled);
 if(prior===enabled||prior===null)return;
 const rows=db.prepare("SELECT o.event_id,o.round_id FROM runtime_scan_events o WHERE o.code=? AND o.phase='control' AND NOT EXISTS(SELECT 1 FROM runtime_scan_events c WHERE c.code=? AND c.phase=o.event_id)").all(opened,closed) as {event_id:string;round_id:string}[];
 if(enabled){for(const r of rows)db.prepare('INSERT OR IGNORE INTO runtime_scan_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(createHash('sha256').update('collector-close:'+r.event_id).digest('hex'),r.round_id,null,null,new Date().toISOString(),'info',closed,r.event_id,null,'control-applied');return;}
 if(rows.length)return;
 const round=db.prepare("SELECT round_id FROM rounds WHERE purpose='normal' ORDER BY rowid DESC LIMIT 1").get() as {round_id:string}|undefined;if(!round)return;
 db.prepare('INSERT INTO runtime_scan_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),round.round_id,null,null,new Date().toISOString(),'info',opened,'control',null,value.controlActor==='human'?'operator':'unknown');
}
