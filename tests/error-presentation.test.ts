import test from 'node:test';import assert from 'node:assert/strict';
import {presentError,redactDiagnostic} from '../ui/src/error-presentation.js';
test('ambiguous response preserves uncertainty and does not invite a duplicate mutation',()=>{
 const raw='POST timed out; result unknown',value=presentError(raw);
 assert.match(value.message,/ยังยืนยันผล/);assert.match(value.next,/ห้ามส่งคำสั่งซ้ำ/);assert.equal(raw,'POST timed out; result unknown');
 const readTimeout=presentError('The operation was aborted due to timeout');
 assert.equal(readTimeout.message,'การเชื่อมต่อโหลดข้อมูลหมดเวลา');assert.match(readTimeout.next,/ไม่ได้ส่งคำสั่ง/);
});
test('diagnostics hide secrets and query parameters while keeping useful classification',()=>{
 const detail=redactDiagnostic('token=secret datr=abc ecto_1_sess="private value"\nCookie: cookievalue; xs=secondvalue\nAuthorization: Basic confidential\nhttps://alice:supersecret@example.test/path?token=urlsecret#secret\n{"token":"jsonsecret", "password":"jsonpassword"}');
 for(const secret of ['secret','abc','private value','cookievalue','confidential','urlsecret','secondvalue','alice','jsonpassword'])assert.equal(detail.includes(secret),false,detail);
 assert.match(detail,/example.test\/path/);
 const escaped=redactDiagnostic(JSON.stringify({password:'prefix"remainsecret',token:'prefix\\"othertail'}));
 assert.doesNotMatch(escaped,/remainsecret|othertail/);
});
test('unrecognized English error has a Thai fallback, mapped errors explain next action',()=>{
 assert.match(presentError('Managed Appium owner still active').message,/[ก-๙]/);
 assert.match(presentError('origin forbidden (403)').next,/รหัสเชื่อมต่อ/);
 assert.match(presentError('409 conflict').next,/ผลคำสั่งเดิม/);
 assert.equal(presentError('ข้อมูลยังไม่พร้อม').message,'ข้อมูลยังไม่พร้อม');
 assert.equal(presentError('ชื่อสินค้าและภาพขัดแย้ง: [INPUT_CONFLICT] รูปไม่ตรง').message,'ชื่อสินค้าและภาพขัดแย้ง: [INPUT_CONFLICT] รูปไม่ตรง');
});
test('known pre-Post phone failures explain the exact safe operator action in Thai',()=>{
 const expired=presentError('Expired session recovery is not eligible');assert.match(expired.message,/เซสชันควบคุมโทรศัพท์หมดอายุ/);assert.match(expired.next,/ตรวจบัญชี.*นำคลิปกลับเข้าคิว/);
 const invalid=presentError('Appium command failed (invalid session id); inspect owned device before retry');assert.match(invalid.message,/เซสชันควบคุมโทรศัพท์หมดอายุ/);assert.match(invalid.next,/ตรวจสถานะรายการเดิม.*ห้ามส่งซ้ำ/);
 const uncertain=presentError('Appium command failed (invalid session id); result uncertain');assert.match(uncertain.message,/ยังยืนยันผล/);assert.match(uncertain.next,/ห้ามส่งคำสั่งซ้ำ/);assert.doesNotMatch(uncertain.next,/นำคลิปกลับเข้าคิว/);
 const rejected=presentError('นำเข้าสินค้าแล้วไม่พบรายการ · Phone did not reach verified screen');assert.match(rejected.message,/Shopee.*ไม่พบสินค้า/);assert.match(rejected.next,/นำงานออกจากคิว/);
 const navigation=presentError('Native navigation transition incomplete');assert.match(navigation.message,/หน้าเมนู Shopee/);assert.match(navigation.next,/Video หรือ Live/);
});
