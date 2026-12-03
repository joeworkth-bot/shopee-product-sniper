import test from 'node:test';import assert from 'node:assert/strict';
import {clearProgress,productionLabels,uploadLabels} from '../ui/src/terminology.js';
test('deferred clear receipt is not completion; partial and protected jobs remain visible',()=>{
 const op={state:'WAITING' as const,targets:[1,2,3],cleared:[] as number[],pending:[] as number[]};
 assert.match(clearProgress(op),/รับคำสั่งแล้ว.*ยังไม่เสร็จ/);
 assert.match(clearProgress({...op,cleared:[1],pending:[2]}),/1 จาก 3.*ยังลบไม่ได้ 1.*กำลังตรวจต่อ 1/);
 assert.match(clearProgress({...op,cleared:[1,2],pending:[3]}),/รอเงื่อนไขที่ปลอดภัย/);
 assert.match(clearProgress({...op,state:'COMPLETE',cleared:[1,2,3]}),/เสร็จแล้ว 3 จาก 3/);
});
import {resolve} from 'node:path';
import {createServer} from 'vite';
import {productionStatusLabels} from '../src/content/production-status.js';
test('approval, queue readiness, acknowledgment, public evidence and unknown remain distinct',()=>{
 assert.deepEqual(productionLabels,productionStatusLabels);
 assert.notEqual(productionLabels.SENT_TO_LIBRARY,uploadLabels.READY);
 assert.notEqual(uploadLabels.SENT,uploadLabels.VERIFIED);
 assert.match(uploadLabels.UNCERTAIN!,/ยังยืนยันผล.*ห้ามส่งซ้ำ/);
 assert.equal(uploadLabels.SENT,'อัปโหลดสำเร็จ');
 assert.doesNotMatch(uploadLabels.SENT!,/เผยแพร่/);
 assert.match(uploadLabels.VERIFIED!,/เผยแพร่/);
});
test('workspaceCounts received matches overview released/approved contract instead of raw videoAssetId',async()=>{
 const vite=await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{middlewareMode:true}});
 try{
  const {emptySnapshot,workspaceCounts}=await vite.ssrLoadModule('/src/workspace-model.ts') as {emptySnapshot:Record<string,null>;workspaceCounts:(s:unknown,day?:string)=>{received:number|null;planned:number|null}};
  const counts=workspaceCounts({...emptySnapshot,production:{jobs:[
   {id:'j0',state:'APPROVED',videoAssetId:'a0',technical:null},
   {id:'j1',state:'NEEDS_REVIEW',videoAssetId:'a1',publicStatus:'CHECKING'},
   {id:'j2',state:'APPROVED',videoAssetId:'a2',technical:{technicalPass:false,sha256:'x',duration:10}},
   {id:'j3',state:'APPROVED',videoAssetId:'a3',technical:{technicalPass:true,sha256:'y',duration:10},publicStatus:'SENT_TO_LIBRARY'}
  ]}});
  assert.equal(counts.received,1);
  assert.equal(counts.planned,4);
 }finally{await vite.close();}
});
