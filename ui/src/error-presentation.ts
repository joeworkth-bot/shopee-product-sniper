export interface ErrorPresentation {message:string;next:string;detail:string}
export function redactDiagnostic(input:string):string {
 return input.replace(/\b(?:authorization|cookie|set-cookie)\s*:\s*[^\r\n]+/gi,'ข้อมูลรับรอง=[ปกปิด]')
  .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi,'ข้อมูลรับรอง [ปกปิด]')
  .replace(/["']?\b(token|authorization|cookie|password|datr|ecto_1_sess)\b["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;,}]+)/gi,'$1=[ปกปิด]')
  .replace(/https?:\/\/[^\s<>"']+/gi,value=>{try{const url=new URL(value);url.username='';url.password='';url.search='';url.hash='';return url.toString();}catch{return '[ที่อยู่ถูกปกปิด]';}}).slice(0,1000);
}
/** Display only: callers retain original typed codes for guards and receipt reconciliation. */
export function presentError(input:string):ErrorPresentation {
 const detail=redactDiagnostic(input);
 if(/^(The operation was aborted due to timeout|Request timed out|AbortError)$/i.test(input.trim()))return {message:'การเชื่อมต่อโหลดข้อมูลหมดเวลา',next:'ลองรีเฟรชหรือรอระบบตอบสนองสักครู่ · ยังไม่ได้ส่งคำสั่งเปลี่ยนแปลงข้อมูล',detail};
 if(/ผลคำสั่ง|ผลการส่ง|unknown|uncertain|timeout|timed out/i.test(input))return {message:'ยังยืนยันผลรายการไม่ได้',next:'ตรวจสถานะรายการเดิมก่อนทำต่อ · ห้ามส่งคำสั่งซ้ำเมื่อยังไม่ทราบผล',detail};
 if(/Expired session recovery is not eligible/i.test(input))return {message:'เซสชันควบคุมโทรศัพท์หมดอายุ',next:'ตรวจบัญชีบนโทรศัพท์ แล้วนำคลิปกลับเข้าคิวเมื่อเครื่องว่าง',detail};
 if(/Appium command failed \(invalid session id\)/i.test(input))return {message:'เซสชันควบคุมโทรศัพท์หมดอายุ',next:'เปิดจัดการเพื่อตรวจสถานะรายการเดิมก่อน · หากยังไม่ทราบผล ห้ามส่งซ้ำ',detail};
 if(/นำเข้าสินค้าแล้วไม่พบรายการ\s*·\s*Phone did not reach verified screen/i.test(input))return {message:'Shopee รับลิงก์แล้วแต่ไม่พบสินค้าที่นำเข้า',next:'ตรวจสินค้ากับบัญชีนี้ แล้วนำงานออกจากคิวหาก Shopee ยังไม่รองรับรายการ',detail};
 if(/Native navigation transition incomplete/i.test(input))return {message:'โทรศัพท์ยังกลับไม่ถึงหน้าเมนู Shopee ที่ตรวจสอบได้',next:'หากอยู่หน้า Video หรือ Live ให้กลับหน้าหลัก แล้วตรวจบัญชีอีกครั้ง',detail};
 if(/forbidden|origin|unauthorized|(?:^|\D)(401|403)(?:\D|$)/i.test(input))return {message:'เชื่อมต่อไม่ได้เนื่องจากสิทธิ์หรือที่อยู่หน้าเว็บ',next:'ตรวจรหัสเชื่อมต่อและที่อยู่ที่ระบบอนุญาต',detail};
 if(/(?<!input_)conflict|(?:^|\D)409(?:\D|$)/i.test(input))return {message:'ข้อมูลหรือเงื่อนไขเปลี่ยนระหว่างทำรายการ',next:'อ่านข้อมูลล่าสุดและตรวจผลคำสั่งเดิมก่อนทำรายการอีกครั้ง',detail};
 if(/not found|missing|(?:^|\D)404(?:\D|$)/i.test(input))return {message:'ไม่พบรายการหรือข้อมูลที่ต้องใช้',next:'กลับไปรายการและอ่านข้อมูลล่าสุด',detail};
 if(/network|fetch|offline|econn|abort/i.test(input))return {message:'ยังติดต่อระบบบนคอมพิวเตอร์ไม่ได้',next:'ตรวจการเชื่อมต่อ แล้วอ่านสถานะรายการเดิมก่อนสั่งทำงานใหม่',detail};
 if(/[ก-๙]/.test(detail))return {message:detail,next:'',detail:''};
 return {message:'ทำรายการไม่ได้ตามข้อมูลที่ได้รับ',next:'อ่านสถานะล่าสุดและตรวจรายละเอียดก่อนทำต่อ',detail};
}
