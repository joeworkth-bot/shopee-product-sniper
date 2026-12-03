import test from 'node:test';
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {join} from 'node:path';
import {readdirSync,readFileSync} from 'node:fs';
import {AndroidPublisher,importFailureKind} from '../src/android/publisher.js';
import {ProductImportFailure,UploadRecovery} from '../src/android/recovery.js';
import type {AppiumSession,PhoneSnapshot} from '../src/android/appium.js';
import {contentFixture} from './content-fixtures.js';
import type {QueueItem} from '../src/android/contracts.js';

const hint='รองรับเฉพาะลิงก์สินค้าใน Shopee อัปโหลดได้ไม่เกิน 50 ลิงก์โดยเว้นบรรทัดแต่ละลิงก์';
const empty='<node text="กรอกลิงก์สินค้า"/><node text="'+hint+'"/><node text="รายการสินค้า" bounds="[24,800][240,850]"/><node text="ไม่มีสินค้า"/><node text="สินค้าที่คุณนำเข้าสำเร็จแล้วจะแสดงในส่วนนี้"/><node text="เพิ่ม" bounds="[262,1339][680,1428]"/>';
function png(){const header=Buffer.alloc(13);header.writeUInt32BE(720);header.writeUInt32BE(1600,4);header[8]=8;header[9]=2;const raw=Buffer.alloc((720*3+1)*1600);const chunk=(type:string,body:Buffer)=>{const data=Buffer.concat([Buffer.from(type),body]);let crc=0xffffffff;for(const byte of data){crc^=byte;for(let i=0;i<8;i++)crc=crc&1?0xedb88320^(crc>>>1):crc>>>1;}const b=Buffer.alloc(body.length+12);b.writeUInt32BE(body.length);data.copy(b,4);b.writeUInt32BE((crc^0xffffffff)>>>0,b.length-4);return b;};return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);}
const image=png(),snapshot=(xml:string):PhoneSnapshot=>({xml:'<hierarchy>'+xml+'</hierarchy>',png:image});

test('a stuck upload screen is reported read-only before app restart and no native control is touched',async()=>{
 const f=contentFixture(),publisher=new AndroidPublisher(join(f.root,'failure-evidence')),calls:string[]=[];
 const current=snapshot('<node resource-id="com.shopee.th.dfpluginshopee16:id/et_caption" text="ไทย"/><node resource-id="com.shopee.th.dfpluginshopee16:id/btn_post" text="โพสต์"/>');
 const phone={snapshot:async()=>{calls.push('snapshot');return current;},click:async()=>{calls.push('click');},tap:async()=>{calls.push('tap');},back:async()=>{calls.push('back');}} as unknown as AppiumSession;
 try{await publisher.recordFailure(phone,'stuck-upload','compose',Error('stuck'));assert.deepEqual(calls,['snapshot']);const folder=join(publisher.evidenceRoot,'stuck-upload'),recordName=readdirSync(folder).find(name=>name.startsWith('failure-')&&name.endsWith('.json'));assert.ok(recordName);const record=JSON.parse(readFileSync(join(folder,recordName),'utf8'));assert.equal(record.stage,'compose');assert.equal(record.message,'stuck');assert.equal(record.evidence.length,2);assert.equal(readFileSync(record.evidence[1],'utf8'),current.xml);}finally{f.close();}
});

test('only mapped empty/pending imports receive a recovery kind; unrelated timeout, permissions and challenge do not',()=>{
 assert.equal(importFailureKind(snapshot(empty)),'empty');assert.equal(importFailureKind(snapshot(empty+'<node class="android.widget.ProgressBar"/>')),'pending');
 assert.equal(importFailureKind(snapshot('<node text="Other screen"/>')),null);
 assert.equal(importFailureKind(snapshot(empty.replace('<node text="ไม่มีสินค้า"/>',''))),null);
 assert.equal(importFailureKind(snapshot(empty+'<node text="Allow permission"/>')),null);
 assert.equal(importFailureKind(snapshot(empty+'<node clickable="true" bounds="[24,970][60,1006]"/>')),null);
 assert.throws(()=>importFailureKind(snapshot(empty+'<node text="CAPTCHA"/>')),/CAPTCHA/);
});

test('typed import error binds package/device while every other known-unsent failure uses the same retry flow',()=>{const f=contentFixture(),r=new UploadRecovery(f.store);try{r.setPolicy(1,{enabled:true,maxRetries:1,consecutiveProductFailureLimit:3});const p={packageId:'p',serial:'phone-A',state:'IN_PROGRESS',attemptId:null} as QueueItem;const error=new ProductImportFailure('p','phone-A','empty',Error('Phone did not reach verified screen'));assert.equal(r.recoverable(p,error),true);assert.equal(r.recoverable({...p,serial:'phone-B'},error),false);assert.equal(r.recoverable({...p,packageId:'other'},error),false);assert.equal(r.recoverable({...p,state:'UNCERTAIN',attemptId:'original'},error),false);assert.equal(r.recoverable(p,Error(error.message)),true);}finally{f.close();}});
