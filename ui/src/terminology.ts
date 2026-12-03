/** Presentation vocabulary only. Never changes persisted state, units or policy. */
import {productionStatusLabels} from '../../src/content/production-status.js';
export const productionLabels=productionStatusLabels;
export const uploadLabels:Record<string,string>={RECEIVED:'คลิปที่เข้าคลัง',PREPARING:'กำลังเตรียมข้อมูล',READY:'พร้อมในคิว',IN_PROGRESS:'กำลังส่งอัปโหลด',SENT:'อัปโหลดสำเร็จ',VERIFIED:'ยืนยันเผยแพร่จากหลักฐานเดิม',NEEDS_FIX:'ต้องแก้ไขคลิป',BLOCKED:'ต้องจัดการ',UNCERTAIN:'ยังยืนยันผลการส่งไม่ได้ · ห้ามส่งซ้ำ',FAILED:'อัปโหลดล้มเหลวถาวร',SUPPRESSED:'นำออกจากคิวแล้ว'};
export function clearProgress(op:{state:'COMPLETE'|'WAITING';targets:unknown[];cleared:unknown[];pending:unknown[]}):string {
 const total=op.targets.length,done=op.cleared.length,waiting=op.pending.length;
 if(op.state==='COMPLETE')return `ลบไฟล์เสร็จแล้ว ${done} จาก ${total} งาน · เก็บประวัติการส่งไว้`;
 if(done===0&&waiting===0)return `รับคำสั่งแล้ว · กำลังตรวจและลบไฟล์ ${total} งาน · ยังไม่เสร็จ`;
 const unchecked=Math.max(0,total-done-waiting);
 return `ลบไฟล์แล้ว ${done} จาก ${total} งาน · ยังลบไม่ได้ ${waiting} งาน${unchecked?' · กำลังตรวจต่อ '+unchecked+' งาน':' · รอเงื่อนไขที่ปลอดภัย'}`;
}
