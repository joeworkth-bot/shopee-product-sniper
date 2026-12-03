import test from 'node:test';
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {captionDismissPoint,composeCaption,dismissCaptionEditor,screenshotPixels,uiNodes} from '../src/android/compose.js';

function chunk(type:string,body:Buffer):Buffer {const t=Buffer.from(type),data=Buffer.concat([t,body]);let c=0xffffffff;for(const b of data){c^=b;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;}const bytes=Buffer.alloc(body.length+12);bytes.writeUInt32BE(body.length,0);data.copy(bytes,4);bytes.writeUInt32BE((c^0xffffffff)>>>0,body.length+8);return bytes;}
function png(width=720,height=1600,dim=true,channels=3,filter=0):Buffer {
 const stride=width*channels,raw=Buffer.alloc((stride+1)*height),pixel=(y:number)=>dim&&y>=489?153:255;
 for(let y=0;y<height;y++){raw[y*(stride+1)]=filter;for(let x=0;x<stride;x++){
  const value=channels===4&&x%4===3?255:pixel(y),left=x>=channels?(channels===4&&x%4===3?255:pixel(y)):0,up=y?(channels===4&&x%4===3?255:pixel(y-1)):0,corner=y&&x>=channels?(channels===4&&x%4===3?255:pixel(y-1)):0;
  const p=left+up-corner,pa=Math.abs(p-left),pb=Math.abs(p-up),pc=Math.abs(p-corner),prediction=filter===0?0:filter===1?left:filter===2?up:filter===3?Math.floor((left+up)/2):pa<=pb&&pa<=pc?left:pb<=pc?up:corner;
  raw[y*(stride+1)+1+x]=(value-prediction+256)&255;
 }}
 const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=channels===3?2:6;
 return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
const prefix='com.shopee.th.dfpluginshopee16:id/';
const node=(id:string,text='',clickable=false,bounds='[256,189][720,383]')=>`<android.widget.FrameLayout package="com.shopee.th" resource-id="${prefix+id}" text="${text}" enabled="true" displayed="true" clickable="${clickable}" bounds="${bounds}" />`;
const xml=(dim:boolean,caption='ทดสอบ 👟',extra='')=>`<?xml version="1.0"?><hierarchy rotation="0">${node('et_caption',caption,true)}${node('btn_post','โพสต์',true,'[138,1390][688,1483]')}${dim?node('rl_overlay','',true,'[0,489][720,1506]'):''}${extra}</hierarchy>`;
const dim={xml:xml(true),png:png()},normal={xml:xml(false),png:png(720,1600,false)};

test('known dim caption overlay yields the observed blank tap; normal compose requires no tap',()=>{
 assert.deepEqual(captionDismissPoint(dim,'3.83.31'),{x:347,y:1250});assert.deepEqual(captionDismissPoint(dim,'3.82.58'),{x:347,y:1250});
 assert.equal(captionDismissPoint(normal,'3.83.31'),null);assert.equal(composeCaption(dim),'ทดสอบ 👟');
});
test('caption dismissal taps once and verifies full exact caption and normal screen; no Back operation exists',async()=>{
 let taps=0,snapshots=0;const after=await dismissCaptionEditor({async snapshot(){return snapshots++?normal:dim;},async tap(x,y){assert.deepEqual({x,y},{x:347,y:1250});taps++;}},'3.83.31','ทดสอบ 👟');
 assert.equal(taps,1);assert.equal(snapshots,2);assert.deepEqual(after,normal);
});
test('already normal compose is idempotent; incorrect caption stops before tap',async()=>{
 let taps=0;const phone={async snapshot(){return normal;},async tap(){taps++;}};
 await dismissCaptionEditor(phone,'3.83.31','ทดสอบ 👟');assert.equal(taps,0);
 await assert.rejects(dismissCaptionEditor(phone,'3.83.31','wrong'),/Caption differs/);assert.equal(taps,0);
});
test('known structure across new versions; unknown resolution, dim tone, overlay, discard dialog and obstructed point stop without guessing',()=>{
 assert.deepEqual(captionDismissPoint(dim,'new-version'),{x:347,y:1250});
 assert.throws(()=>captionDismissPoint(dim,''),/version unavailable/);
 assert.throws(()=>captionDismissPoint({...dim,png:png(700,1600)},'3.83.31'),/viewport/);
 assert.throws(()=>captionDismissPoint({...dim,xml:xml(false)},'3.83.31'),/overlay/);
 assert.throws(()=>captionDismissPoint({...normal,xml:xml(true)},'3.83.31'),/overlay/);
 assert.throws(()=>captionDismissPoint({...dim,xml:xml(true,'ทดสอบ 👟',node('dialog','Discard'))},'3.83.31'),/compose/);
 assert.throws(()=>captionDismissPoint({...dim,xml:xml(true,'ทดสอบ 👟',node('foreign','',true,'[300,1200][400,1300]'))},'3.83.31'),/overlaps/);
 assert.throws(()=>captionDismissPoint({...dim,xml:xml(true).replace('[0,489][720,1506]','[0,450][720,1506]')},'3.83.31'),/Unmapped/);
});
test('failed dismissal or changed text is never followed by a second tap or Back',async()=>{
 let taps=0;await assert.rejects(dismissCaptionEditor({async snapshot(){return dim;},async tap(){taps++;}},'3.83.31','ทดสอบ 👟'),/did not dismiss/);assert.equal(taps,1);
 let count=0;await assert.rejects(dismissCaptionEditor({async snapshot(){return count++?{...normal,xml:xml(false,'changed')}:dim;},async tap(){taps++;}},'3.83.31','ทดสอบ 👟'),/did not dismiss/);assert.equal(taps,2);
});
test('XML literals decode exactly; duplicate attributes, entity declarations and missing/duplicate compose controls fail closed',()=>{
 assert.equal(composeCaption({xml:xml(false,'A &amp; B &quot;C&quot; &#x1F45F;'),png:normal.png}),'A & B "C" 👟');
 assert.throws(()=>uiNodes('<!DOCTYPE bad><hierarchy />'),/hierarchy/);
 assert.throws(()=>uiNodes('<hierarchy><node text="a" text="b" /></hierarchy>'),/Duplicate/);
 assert.throws(()=>composeCaption({xml:xml(false).replace('et_caption','unknown'),png:normal.png}),/compose/);
 assert.throws(()=>composeCaption({xml:xml(false,'',node('btn_post','โพสต์')),png:normal.png}),/compose/);
});
test('RGB/RGBA screenshot reader handles all five PNG filters and checks bounds/checksum/truncation/format',()=>{
 for(const channels of [3,4])for(let filter=0;filter<=4;filter++){
  const image=screenshotPixels(png(4,4,false,channels,filter));assert.deepEqual(image.pixel(0,0),[255,255,255,255]);assert.deepEqual(image.pixel(3,3),[255,255,255,255]);assert.throws(()=>image.pixel(4,0),/outside/);
 }
 const corrupted=Buffer.from(normal.png);corrupted[20]=corrupted[20]!^1;assert.throws(()=>screenshotPixels(corrupted),/checksum/);
 assert.throws(()=>screenshotPixels(normal.png.subarray(0,normal.png.length-4)),/Truncated|bounds/);
 assert.throws(()=>screenshotPixels(Buffer.from('not a PNG')),/Invalid/);
 assert.throws(()=>screenshotPixels(png(2161,1)),/Unsupported/);
});
