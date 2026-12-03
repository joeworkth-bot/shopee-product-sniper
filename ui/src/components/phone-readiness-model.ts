import {displayTime} from '../display-time.js';
import type {AndroidPolicy} from '../../../src/android/contracts.js';
import type {SetupDiagnostics} from '../../../src/android/setup-diagnostics.js';
import type {DeviceEntry,ChannelEntry} from '../content/device-account-model.js';

export const PHONE_STATUS_MAX_AGE=45000;
export interface PhoneStatusData {
 devices:Array<DeviceEntry&{queueState:{nextEligibleAt:string|null;lease:unknown}}>;
 channels:ChannelEntry[];
 policy:{value:AndroidPolicy};
}
export type PhoneTone='cyan'|'green'|'amber'|'red'|'neutral';
export interface PhoneReadiness {
 serial:string;name:string;connection:string;connectionTone:PhoneTone;connected:boolean|null;
 readiness:string;readinessTone:PhoneTone;ready:boolean|null;reason:string;next:string;
 checkedAt:string|null;lastConnection:string|null;service:string;accounts:string;policy:string;cooldown:string|null;
}
export function phoneEvidenceFresh(at:string|null|undefined,now:number){
 const value=at?Date.parse(at):NaN;return Number.isFinite(value)&&now>=value&&now-value<PHONE_STATUS_MAX_AGE;
}
const usbNames:Record<string,string>={CONNECTED:'เชื่อมต่อ',DISCONNECTED:'ไม่เชื่อมต่อ',UNAUTHORIZED:'รออนุญาต USB',UNKNOWN:'ยังไม่ทราบ'};
const time=(at:string)=>displayTime(at, true);
export function phoneReadinessRows(status:PhoneStatusData|null,diagnostics:SetupDiagnostics|null,now:number,statusError:string|null=null,diagnosticError:string|null=null):PhoneReadiness[]{
 if(!status)return [];
 return status.devices.map(d=>{
  const usb=d.usb,policy=status.policy.value,bindings=status.channels.filter(c=>c.binding?.value.serial===d.value.serial&&c.control.state!=='ARCHIVED');
  const eligible=bindings.filter(c=>c.ready&&c.control.state==='ACTIVE'&&c.binding?.value.enabled&&!c.binding.value.paused&&c.binding.value.channelRevision===c.channel.revision&&c.channel.deviceId===d.value.serial&&c.channel.publishingAccountId===c.binding.value.accountId);
  const serviceFresh=phoneEvidenceFresh(diagnostics?.checkedAt,now)&&!diagnosticError;
  const adb=serviceFresh?diagnostics!.checks.adb:null,appium=serviceFresh?diagnostics!.checks.appium:null,usbService=serviceFresh?diagnostics!.checks.usb:null;
  const service=diagnosticError?'อ่านสถานะบริการไม่ได้':!diagnostics?'รอผลตรวจบริการ':!serviceFresh?'ผลตรวจบริการเก่า · ต้องตรวจใหม่':adb?.state==='available'&&appium?.state==='available'?'พบไฟล์ ADB · บริการควบคุมตอบรับ':adb?.state==='missing'?adb.detail:appium?.state==='missing'?appium.detail:adb?.state==='unknown'?adb.detail:appium?.detail??'ยังตรวจบริการไม่ได้';
  const nextAt=d.queueState.nextEligibleAt,validNext=nextAt&&Number.isFinite(Date.parse(nextAt))?nextAt:null;
  const cooldown=validNext&&Date.parse(validNext)>now?time(validNext):null;
  const hour=new Date(now+7*3600000).getUTCHours();
  const result:PhoneReadiness={serial:d.value.serial,name:d.value.name,connection:'ยังไม่ทราบ',connectionTone:'neutral',connected:null,readiness:'ยังไม่ทราบ',readinessTone:'neutral',ready:null,reason:'รอผลตรวจการเชื่อมต่อ',next:'ตรวจสถานะอีกครั้ง',checkedAt:usb?.checkedAt??null,lastConnection:usb?usbNames[usb.state]??'ยังไม่ทราบ':null,service,accounts:bindings.length?eligible.length+' ช่องตั้งค่าพร้อม / '+bindings.length+' ช่อง · ยืนยันบัญชีจริงก่อนส่ง':'ยังไม่มีช่องผูกกับเครื่อง',policy:d.value.paused?'พักเครื่อง':!policy.enabled||!policy.publishingEnabled?'พักระบบอัปโหลด':hour<policy.startHour||hour>=policy.endHour?'รอช่วง '+policy.startHour+':00–'+policy.endHour+':00':'เปิดรับงานในช่วงเวลา',cooldown};
  const work=(label:string,tone:PhoneTone,ready:boolean|null,reason:string,next:string)=>Object.assign(result,{readiness:label,readinessTone:tone,ready,reason,next});
  if(statusError){work('ยังไม่ทราบ','neutral',null,'อ่านสถานะโทรศัพท์ไม่ได้ · ผลเดิมยังไม่ใช่สถานะปัจจุบัน','ตรวจการเชื่อมต่อ Local API แล้วอ่านสถานะใหม่');return result;}
  if(!usb||usb.error||usb.state==='UNKNOWN'||!usbNames[usb.state]){work('ยังไม่ทราบ','neutral',null,usb?.error??'ยังไม่มีผลตรวจ USB ที่ยืนยันได้','ตรวจบริการ USB และอ่านสถานะใหม่');return result;}
  if(!phoneEvidenceFresh(usb.checkedAt,now)){result.connection='ข้อมูลเก่า';result.connectionTone='amber';work('รอตรวจใหม่','amber',null,'ผลตรวจ USB ไม่เป็นปัจจุบัน · ยังยืนยันการเชื่อมต่อไม่ได้','อ่านสถานะใหม่ก่อนรับงาน');return result;}
  result.connection=usbNames[usb.state]!;
  if(usb.state==='DISCONNECTED'){result.connected=false;result.connectionTone='red';work('รับงานไม่ได้','neutral',false,'ไม่พบโทรศัพท์ USB ในการตรวจล่าสุด','ตรวจสายและพอร์ต USB แล้วอ่านสถานะใหม่');return result;}
  if(usb.state==='UNAUTHORIZED'){result.connected=false;result.connectionTone='amber';work('รออนุญาต','amber',false,'พบโทรศัพท์แล้ว · ยังไม่ได้อนุญาตการเชื่อมต่อ','ปลดล็อกโทรศัพท์แล้วกดอนุญาต USB debugging');return result;}
  result.connected=true;result.connectionTone='cyan';
  if(d.busy||d.queueState.lease){work('กำลังทำงาน','cyan',false,'ระบบกำลังใช้งานเครื่องนี้ · ไม่รับงานซ้อน','รอให้งานปัจจุบันเสร็จ');return result;}
  if(!serviceFresh||adb?.state==='unknown'||appium?.state==='unknown'||usbService?.state==='unknown'){work('ยังตรวจบริการไม่ได้','amber',null,usbService?.state==='unknown'?usbService.detail:service,'ดูสถานะบริการในตั้งค่าระบบแล้วอ่านสถานะใหม่');return result;}
  if(adb?.state!=='available'||appium?.state!=='available'||usbService?.state!=='available'){work('บริการไม่พร้อม','amber',false,usbService?.state==='missing'?usbService.detail:service,'ตรวจพาธ ADB และบริการควบคุมในตั้งค่าระบบ');return result;}
  if(d.value.paused){work('พักรับงานอัปโหลดบนเครื่องนี้','neutral',false,'โทรศัพท์เชื่อมต่อแล้ว · พักการรับงานไว้','ทำต่อเครื่องในหน้าโทรศัพท์เมื่อพร้อมรับงาน');return result;}
  if(!policy.enabled||!policy.publishingEnabled){work('พักอัปโหลด','neutral',false,'เครื่องเชื่อมต่อและบริการตอบรับ · ระบบอัปโหลดพักอยู่','ดูการควบคุมการทำงานในตั้งค่าระบบ');return result;}
  if(hour<policy.startHour||hour>=policy.endHour){work('รอช่วงเวลา','neutral',false,'รับงานตามเวลาปกติ '+policy.startHour+':00–'+policy.endHour+':00 Asia/Bangkok','รอช่วงเวลาส่งอัปโหลดตามกฎระบบ');return result;}
  if(cooldown){work('พักระหว่างคลิป','neutral',false,'เครื่องทำต่อได้ '+cooldown+' ICT','รอครบเวลาพักตามกฎระบบ');return result;}
  if(nextAt!==null&&!validNext){work('ยังไม่ทราบ','amber',null,'เวลาเริ่มงานถัดไปไม่ถูกต้อง · ยังยืนยันความพร้อมไม่ได้','อ่านสถานะคิวใหม่ก่อนรับงาน');return result;}
  if(!eligible.length){work('รอตั้งค่าช่อง','amber',false,'ยังไม่มีช่องที่เปิดและตั้งค่าครบสำหรับเครื่องนี้','ดูบัญชีและการตั้งค่าช่องในหน้าโทรศัพท์');return result;}
  work('เครื่องพร้อมตามผลตรวจล่าสุด','green',true,'USB และบริการตอบรับ · เครื่องและช่องเปิดรับงานตามการตั้งค่า','ระบบตรวจบัญชี คลิป สินค้า และกฎคิวอีกครั้งก่อนส่ง');return result;
 });
}
export function phoneReadinessSummary(rows:PhoneReadiness[],loaded:boolean,statusError:string|null=null){
 if(!loaded||(!rows.length&&statusError))return 'ยังอ่านสถานะโทรศัพท์ไม่ได้';
 if(!rows.length)return 'ยังไม่ได้ลงทะเบียนโทรศัพท์';
 const connected=rows.filter(r=>r.connected===true).length,unknown=rows.filter(r=>r.connected===null).length,ready=rows.filter(r=>r.ready===true).length,readinessUnknown=rows.filter(r=>r.ready===null).length;
 return (unknown?'ยืนยันเชื่อมต่อ '+connected+' · รอตรวจ '+unknown:'เชื่อมต่อ '+connected+'/'+rows.length)+(readinessUnknown?' · ยืนยันพร้อม '+ready+' · รอตรวจความพร้อม '+readinessUnknown:' · พร้อม '+ready+'/'+rows.length);
}
