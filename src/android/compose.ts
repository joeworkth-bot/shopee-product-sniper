import {diagnosticVersion} from "./compatibility.js";
import {inflateSync} from 'node:zlib';
import type {PhoneSnapshot} from './appium.js';

interface PixelImage {width:number;height:number;pixel(x:number,y:number):readonly[number,number,number,number]}
const crcTable=Array.from({length:256},(_,i)=>{let c=i;for(let bit=0;bit<8;bit++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
function crc(data:Buffer):number {let c=0xffffffff;for(const byte of data)c=crcTable[(c^byte)&255]!^(c>>>8);return (c^0xffffffff)>>>0;}
function paeth(a:number,b:number,c:number):number {const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);return pa<=pb&&pa<=pc?a:pb<=pc?b:c;}
/** Bounded lossless screenshot reader, RGB/RGBA8 noninterlaced only; unsupported screenshots stop automation. */
export function screenshotPixels(png:Buffer):PixelImage {
 if(png.length>12*1024*1024||!png.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))throw Error('Invalid PNG screenshot');
 let offset=8,width=0,height=0,channels=0,ended=false,dataEnded=false;const data:Buffer[]=[];
 while(offset<png.length){
  if(offset+12>png.length)throw Error('Truncated PNG');const length=png.readUInt32BE(offset);if(length>12*1024*1024||offset+12+length>png.length)throw Error('PNG chunk exceeds bounds');
  const type=png.toString('ascii',offset+4,offset+8),chunk=png.subarray(offset+8,offset+8+length);
  if(crc(png.subarray(offset+4,offset+8+length))!==png.readUInt32BE(offset+8+length))throw Error('PNG checksum conflict');
  if(offset===8&&type!=='IHDR')throw Error('PNG header missing');
  if(type==='IHDR'){
   if(width||length!==13)throw Error('Invalid PNG header');width=chunk.readUInt32BE(0);height=chunk.readUInt32BE(4);channels=chunk[9]===2?3:chunk[9]===6?4:0;
   if(!width||!height||width>2160||height>3840||!channels||chunk[8]!==8||chunk[10]!==0||chunk[11]!==0||chunk[12]!==0)throw Error('Unsupported screenshot format');
  }else if(type==='IDAT'){if(dataEnded)throw Error('Noncontiguous PNG data');data.push(chunk);}
  else if(type==='IEND'){if(length||!data.length||offset+12!==png.length)throw Error('Invalid PNG end');ended=true;break;}
  else {if(data.length)dataEnded=true;if(type[0]===type[0]?.toUpperCase()&&type!=='PLTE')throw Error('Unsupported PNG critical chunk');}
  offset+=12+length;
 }
 if(!ended||!channels)throw Error('Incomplete PNG');const stride=width*channels,expected=(stride+1)*height;
 const raw=inflateSync(Buffer.concat(data),{maxOutputLength:expected});if(raw.length!==expected)throw Error('PNG pixel length conflict');const pixels=Buffer.alloc(stride*height);
 for(let y=0;y<height;y++){
  const filter=raw[y*(stride+1)]!;if(filter>4)throw Error('Unknown PNG filter');
  for(let x=0;x<stride;x++){const left=x>=channels?pixels[y*stride+x-channels]!:0,up=y?pixels[(y-1)*stride+x]!:0,upperLeft=y&&x>=channels?pixels[(y-1)*stride+x-channels]!:0;
   const prediction=filter===0?0:filter===1?left:filter===2?up:filter===3?Math.floor((left+up)/2):paeth(left,up,upperLeft);pixels[y*stride+x]=(raw[y*(stride+1)+1+x]!+prediction)&255;}
 }
 return {width,height,pixel(x,y){if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||x<0||y<0||x>=width||y>=height)throw Error('Pixel outside screenshot');const i=y*stride+x*channels;return [pixels[i]!,pixels[i+1]!,pixels[i+2]!,channels===4?pixels[i+3]!:255];}};
}
export interface UiNode {tag:string;attributes:Readonly<Record<string,string>>}
const unescapeXml=(s:string)=>s.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9A-Fa-f]+);/g,m=>{
 if(m.startsWith('&#')){const n=m.startsWith('&#x')?parseInt(m.slice(3,-1),16):Number(m.slice(2,-1));if(n>0x10ffff||n<0)throw Error('Invalid XML character');return String.fromCodePoint(n);}
 return ({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"} as Record<string,string>)[m]!;
});
export function uiNodes(xml:string):UiNode[]{
 if(xml.length>4*1024*1024||/<!DOCTYPE|<!ENTITY/.test(xml)||!xml.includes('<hierarchy'))throw Error('Unexpected phone hierarchy');
 return [...xml.matchAll(/<([A-Za-z_][\w.:-]*)\s+([^<>]*?)\/?\s*>/g)].map(m=>{
  const attributes:Record<string,string>={};for(const a of m[2]!.matchAll(/([\w:-]+)="([^"<>]*)"/g)){if(a[1]! in attributes)throw Error('Duplicate UI attribute');attributes[a[1]!]=unescapeXml(a[2]!);}return {tag:m[1]!,attributes};
 });
}
const prefix='com.shopee.th.dfpluginshopee16:id/';
const isId=(n:UiNode,id:string)=>n.attributes['resource-id']===prefix+id&&n.attributes.displayed==='true'&&n.attributes.package==='com.shopee.th';
export function requireNativeControls(snapshot:PhoneSnapshot,ids:readonly string[]):void {
 const nodes=uiNodes(snapshot.xml);
 for(const id of ids){const matches=nodes.filter(n=>n.attributes['resource-id']?.endsWith('/'+id));if(matches.length!==1)throw Error('Native compose control ambiguous');const a=matches[0]!.attributes;if(a.package!=='com.shopee.th'||a.displayed!=='true'||a.enabled!=='true'||![prefix+id,'com.shopee.th:id/'+id].includes(a['resource-id']??''))throw Error('Native compose control unavailable');}
}
export function composeCaption(snapshot:PhoneSnapshot):string {
 const nodes=uiNodes(snapshot.xml),caption=nodes.filter(n=>isId(n,'et_caption')),post=nodes.filter(n=>isId(n,'btn_post'));
 if(caption.length!==1||post.length!==1||nodes.filter(n=>n.attributes['resource-id']?.endsWith('/et_caption')).length!==1||nodes.filter(n=>n.attributes['resource-id']?.endsWith('/btn_post')).length!==1||caption[0]!.attributes.enabled!=='true'||post[0]!.attributes.enabled!=='true'||nodes.some(n=>n.attributes.text==='Discard'||n.attributes.text?.includes('หากคุณกดย้อนกลับ')))throw Error('Expected normal Shopee compose identity');
 return caption[0]!.attributes.text??'';
}
function patch(image:PixelImage,x:number,y:number,expected:number):boolean {
 for(let dy=-8;dy<=8;dy+=4)for(let dx=-8;dx<=8;dx+=4){const [r,g,b,a]=image.pixel(x+dx,y+dy);if(a!==255||Math.abs(r-expected)>3||Math.abs(g-expected)>3||Math.abs(b-expected)>3)return false;}return true;
}
/** Evidenced Thai caption overlay, with blank point derived from validated Post bounds. */
export function captionDismissPoint(snapshot:PhoneSnapshot,version:string):{x:number;y:number}|null {
 diagnosticVersion(version);composeCaption(snapshot);const image=screenshotPixels(snapshot.png);
 if(image.width!==720||image.height!==1600)throw Error('Unmapped phone viewport');
 const nodes=uiNodes(snapshot.xml),overlays=nodes.filter(n=>isId(n,'rl_overlay'));
 const rectangle=(node:UiNode)=>{const m=/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(node.attributes.bounds??'');if(!m)throw Error('Unknown compose bounds');const [l,t,r,b]=m.slice(1).map(Number) as [number,number,number,number];if(l<0||t<0||r>image.width||b>image.height||r<=l||b<=t)throw Error('Unknown compose bounds');return [l,t,r,b] as const;};
 const post=rectangle(nodes.find(n=>isId(n,'btn_post'))!),caption=rectangle(nodes.find(n=>isId(n,'et_caption'))!);
 if(post[0]!==138||post[2]!==688||post[3]-post[1]!==93||post[1]<1300||post[3]>1506||caption[3]>=post[1]-200)throw Error('Unmapped compose geometry');
 const x=347,y=post[1]-140;
 if(patch(image,x,y,255)){if(overlays.length)throw Error('Caption overlay still intercepts controls');return null;}
 if(!patch(image,x,y,153)||!patch(image,x,y+50,153)||!patch(image,x,y-50,153)||!patch(image,300,170,255))throw Error('Caption overlay or blank dark area is not verified');
 if(overlays.length!==1||overlays[0]!.attributes.clickable!=='true'||overlays[0]!.attributes.enabled!=='true')throw Error('Unmapped caption overlay');
 const overlay=rectangle(overlays[0]!);if(overlay[0]!==0||overlay[2]!==720||overlay[1]<caption[3]+80||overlay[1]>y-70||overlay[3]!==1506)throw Error('Unmapped caption overlay');
 // Do not tap a real control, even if its pixels happen to be grey.
 for(const node of nodes)if(node!==overlays[0]&&node.attributes.clickable==='true'&&node.attributes.displayed==='true'){
  const m=/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(node.attributes.bounds??'');if(!m)throw Error('Unknown clickable bounds');
  const [left,top,right,bottom]=m.slice(1).map(Number) as [number,number,number,number];if(left<=x&&x<right&&top<=y&&y<bottom)throw Error('Dismiss point overlaps a control');
 }
 return {x,y};
}
export interface ComposePhone {snapshot():Promise<PhoneSnapshot>;tap(x:number,y:number):Promise<void>}
export async function dismissCaptionEditor(phone:ComposePhone,version:string,expectedCaption:string):Promise<PhoneSnapshot>{
 const before=await phone.snapshot();if(composeCaption(before)!==expectedCaption)throw Error('Caption differs from bound package');const point=captionDismissPoint(before,version);
 if(!point)return before;await phone.tap(point.x,point.y);const after=await phone.snapshot();
 if(composeCaption(after)!==expectedCaption||captionDismissPoint(after,version)!==null)throw Error('Caption edit did not dismiss; inspect without pressing Back');return after;
}
