import {join} from 'node:path';
import {localPythonFileExists} from '../content/connection.js';
import {readAdbTransportInventory} from './adb.js';

export interface SetupCheck {state:'available'|'missing'|'unknown';detail:string}
export interface SetupDiagnostics {
 checkedAt:string;liveVerified:false;
 checks:{python:SetupCheck;adb:SetupCheck;appium:SetupCheck;credentials:SetupCheck;usb:SetupCheck};
 devices:Array<{serial:string;state:string;connection:'USB'|'SOCKET'|'UNKNOWN'}>;
}
/** A bounded local preflight: no shell, provider, Appium session or durable writes. */
export async function setupDiagnostics(root:string,pythonPath:string,tools:{adbPath:string;appiumEndpoint:string}):Promise<SetupDiagnostics>{
 const [python,adb,credentials]=await Promise.all([localPythonFileExists(pythonPath),localPythonFileExists(tools.adbPath),localPythonFileExists(join(root,'private','meta-main.bin'))]);
 let devices:SetupDiagnostics['devices']=[],usb:SetupCheck={state:'unknown',detail:'ยังไม่ได้ตรวจ USB'},appium:SetupCheck={state:'unknown',detail:'ยังไม่ได้ตรวจ Appium'};
 const inventory=async()=>{if(!adb){usb={state:'unknown',detail:'ตรวจ USB ไม่ได้ เพราะยังไม่พบ ADB'};return;}try{devices=await readAdbTransportInventory();usb=devices.some(d=>d.connection==='USB'&&d.state==='DEVICE')?{state:'available',detail:'พบโทรศัพท์ผ่าน USB · ยังไม่ใช่ผลตรวจบัญชี'}:devices.some(d=>d.state==='UNAUTHORIZED')?{state:'missing',detail:'ปลดล็อกโทรศัพท์แล้วกดอนุญาตคอมพิวเตอร์นี้'}:{state:'missing',detail:'ยังไม่พบโทรศัพท์ USB ที่พร้อมเชื่อมต่อ'};}catch{usb={state:'unknown',detail:'อ่าน USB ไม่ได้ · ตรวจสายและบริการ ADB แล้วกดตรวจใหม่'};}};
 const server=async()=>{try{const u=new URL(tools.appiumEndpoint);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||u.username||u.password||u.search||u.hash||u.pathname!=='/')throw Error('endpoint');const r=await fetch(new URL('status',u),{redirect:'error',signal:AbortSignal.timeout(3000)});if(!r.body)throw Error('empty');const reader=r.body.getReader(),chunks:Uint8Array[]=[];let size=0;try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>65536)throw Error('limit');chunks.push(part.value);}}catch(e){await reader.cancel().catch(()=>{});throw e;}finally{reader.releaseLock();}const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));appium=r.ok&&body?.value?.ready===true?{state:'available',detail:'Appium ตอบรับบนเครื่องนี้ · ยังไม่ได้ตรวจบัญชี'}:{state:'missing',detail:'Appium ยังไม่พร้อม · ตรวจบริการบนเครื่องนี้'};}catch{appium={state:'unknown',detail:'ติดต่อ Appium ไม่ได้ · ตรวจบริการและพอร์ตในตั้งค่าขั้นสูง'};}};
 await Promise.all([inventory(),server()]);
 return {checkedAt:new Date().toISOString(),liveVerified:false,checks:{python:{state:python?'available':'missing',detail:python?'พบไฟล์ Python ตามพาธที่บันทึก':'ไม่พบไฟล์ Python · เลือกพาธในตั้งค่าขั้นสูง'},adb:{state:adb?'available':'missing',detail:adb?'พบไฟล์ ADB ตามพาธที่บันทึก':'ไม่พบไฟล์ ADB · ตรวจพาธในตั้งค่าขั้นสูง'},credentials:{state:credentials?'available':'missing',detail:credentials?'พบข้อมูลบัญชี Meta ที่บันทึกแบบเข้ารหัส':'ยังไม่ได้บันทึกบัญชี Meta'},appium,usb},devices};
}
