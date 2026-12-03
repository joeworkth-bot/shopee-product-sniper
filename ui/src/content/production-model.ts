import {displayDateTime} from '../display-time.js';
import {productionPublicStatus,type ProductionPublicStatus} from '../../../src/content/production-status';
import type {ProductionRow} from '../../../src/content/production-workspace';
import {productionLabels as productionStatusLabels} from '../terminology';
export {productionStatusLabels};
export function productionRowStatus(row:Pick<ProductionRow,'state'|'error'|'publicStatus'>):ProductionPublicStatus {
 return row.publicStatus??productionPublicStatus(row);
}
export function productionStatusLabel(row:Pick<ProductionRow,'state'|'error'|'publicStatus'|'resultWait'|'recovery'>):string {
 const status=productionRowStatus(row);if(row.resultWait?.originalRead&&['scheduled','checking'].includes(row.resultWait.originalRead.state)&&status==='WAITING_META')return 'กู้คืนการอ่านผล Meta';if(status==='ATTENTION'&&row.resultWait?.originalRead?.state==='exhausted')return 'อ่านผล Meta ไม่สำเร็จ · ต้องจัดการ';if(status==='ATTENTION'&&row.resultWait?.exhausted)return 'หมดเวลารับผล · ต้องจัดการ';
 if(row.recovery?.retryPending&&['QUEUED','PRODUCING','WAITING_META'].includes(status))return (status==='QUEUED'?'รอลองใหม่ ':status==='WAITING_META'?'ลองใหม่ · รอผล Meta ':'กำลังลองใหม่ ')+row.recovery.retriesUsed+'/'+row.recovery.maxRetries;
 return productionStatusLabels[status];
}
export function productionTime(at?:string):string {return displayDateTime(at);}

/** These are recovery decisions, not connection exceptions; generic error heuristics must not reclassify them. */
export function productionResultWaitReason(reason:string):string {
 const labels:Record<string,string>={
 'Original result already exists':'พบไฟล์วิดีโอหรือผลลัพธ์ของคำขอเดิมแล้ว ต้องตรวจรับผลเดิมก่อนผลิตใหม่',
 'Original result/package already exists':'มีผลลัพธ์หรือชุดคลิปของงานเดิมแล้ว ต้องตรวจงานเดิมก่อนผลิตใหม่',
 'Physical original result requires reconciliation':'พบไฟล์ผลลัพธ์เดิมหรือไฟล์ที่ยังรับไม่ครบ ต้องตรวจรับผลเดิมก่อนผลิตใหม่',
 'Another original request requires reconciliation':'มีคำขอ Meta เดิมที่ยังยืนยันตัวตนไม่ได้ ต้องตรวจคำขอนั้นก่อน',
 'Original result is unreadable or unclassified; replacement requires a readable result':'ยังอ่านผลคำขอเดิมไม่ได้ จึงยังผลิตซ้ำไม่ได้ · ตรวจสถานะกู้คืนการอ่านแชทเดิม',
 'Original result checks are not exhausted':'ยังไม่ครบเงื่อนไขปิดรอบรับผล หรือยังไม่มีหลักฐานให้ลองใหม่',
 'Original job superseded or held':'งานนี้มีรุ่นใหม่แล้วหรือถูกพักไว้ ต้องตรวจงานปัจจุบันก่อน',
 'An identified original video request is required':'ยังยืนยันแชทและคำขอวิดีโอเดิมไม่ได้ ต้องตรวจคำขอเดิมก่อน',
 'Original references missing':'ภาพอ้างอิงเดิมไม่ครบ ต้องตรวจภาพอ้างอิงก่อนลองใหม่'
 };return labels[reason]??reason;
}
