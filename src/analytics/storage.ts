import {projectStorageScope} from './storage-scope.js';
import type {SqliteDatabase} from '../storage/database.js';
import type {ReportDescriptor} from './contracts.js';
import type {StorageSnapshot} from './storage-sampler.js';
import {interval} from './overview.js';
export interface StorageReport {descriptor:ReportDescriptor;volume:{capturedAt:string;freeBytes:number|null;capacityBytes:number|null}|null;scoped:boolean;current:StorageSnapshot|null;stale:boolean;history:Array<{dimensionVersion:number|null;capturedAt:string;logicalClips:number|null;presentFiles:number|null;managedBytes:number|null;freeBytes:number|null;available:boolean;reason:string}>;historyTruncated:boolean;removed:{files:number;bytes:number}|null;reason:string}
export function storageReport(db:SqliteDatabase|undefined,d:ReportDescriptor):StorageReport{
 const report:StorageReport={descriptor:d,volume:null,scoped:Object.keys(d.filters).length>0,current:null,stale:true,history:[],historyTruncated:false,removed:null,reason:'รายงานใช้ผลวัดที่ตัวทำงานบันทึกไว้ ไม่สแกนหรือลบไฟล์เมื่อเปิดหน้า; ประวัติพื้นที่ก่อนเริ่มวัดไม่ทราบ การคาดการณ์พื้นที่เต็มต้องมีช่วงรายวันครบ7ช่วงที่ขอบเขตเทียบกันได้; จำนวนคลิปรอบเก่าอาจไม่รวมทุกตัวตนที่ใช้ไฟล์เดียวกัน จึงไม่เปรียบเทียบการเติบโตข้ามรุ่นโดยอัตโนมัติ'};
 if(!db)return report;
 try{return db.transaction(()=>{
  const current=db.prepare('SELECT json FROM analytics_storage_current WHERE id=1').get() as {json:string}|undefined;
  if(current){const raw=JSON.parse(current.json) as StorageSnapshot,time=Date.parse(raw.capturedAt);if(!Number.isFinite(time)||!raw.capturedAt.endsWith('Z')||new Date(time).toISOString().slice(0,10)!==raw.capturedAt.slice(0,10)||time>Date.parse(d.asOf)){report.reason+=' · เวลาในผลวัดล่าสุดไม่ถูกต้องหรืออยู่อนาคต จึงไม่ใช้ผลวัดนั้น';}else{report.volume={capturedAt:raw.capturedAt,freeBytes:raw.freeBytes,capacityBytes:raw.capacityBytes};report.stale=Date.parse(d.asOf)-Date.parse(raw.capturedAt)>3*60000;report.current=report.scoped?projectStorageScope(raw,d.filters):raw;if(report.current){const {scope:internalScope,...publicSnapshot}=report.current;report.current=publicSnapshot;}}}else report.reason+=' · ยังไม่พบรอบวัดจากตัวทำงาน';
  const rows=db.prepare('SELECT json FROM analytics_storage_samples WHERE julianday(at)>=julianday(@start) AND julianday(at)<julianday(@end) AND julianday(at)<=julianday(@asOf) ORDER BY at DESC LIMIT 367').all(interval(d)) as {json:string}[];
  report.historyTruncated=rows.length>366;report.history=rows.slice(0,366).map(r=>{const raw=JSON.parse(r.json) as StorageSnapshot,point=report.scoped?projectStorageScope(raw,d.filters):raw;return {dimensionVersion:raw.scope?.version===1?1:null,capturedAt:raw.capturedAt,logicalClips:point?.logicalClips??null,presentFiles:point?.presentFiles??null,managedBytes:point?.managedBytes??null,freeBytes:point?.freeBytes??null,available:point?.available??false,reason:point?.reason??'รอบวัดเก่าไม่มีมิติที่เลือก ไม่สร้างตัวตนย้อนหลัง'};});
  report.removed=db.prepare("SELECT count(*) files,coalesce(sum(json_extract(json,'$.bytes')),0) bytes FROM analytics_events WHERE kind='storage.file_removed' AND julianday(at)>=julianday(@start) AND julianday(at)<julianday(@end) AND julianday(at)<=julianday(@asOf)").get(interval(d)) as {files:number;bytes:number};
  if(report.scoped)report.reason+=' · ตัวกรองใช้เฉพาะมิติที่ตัวทำงานบันทึกไว้ ผลวัดเก่าที่ไม่มีมิติคือไม่ทราบ; พื้นที่ว่างไดรฟ์และยอดล้างยังรวมทั้งระบบ ไม่ได้กรองตามเครื่อง/ช่อง/ร้าน';
  report.reason+=' · ยอดล้างนับเฉพาะไฟล์ที่มีหลักฐานว่าลบสำเร็จเท่านั้น ไม่กระจายยอดสะสมเก่ามาเป็นรายวัน';return report;
 })();}catch{return {...report,current:null,volume:null,history:[],removed:null,stale:true,reason:'อ่านผลการวัดพื้นที่ไม่สำเร็จ กรุณาอ่านใหม่'};}
}
