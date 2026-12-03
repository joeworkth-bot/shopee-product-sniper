import {xpathLiteral,type AppiumSession,type PhoneSnapshot} from './appium.js';
export interface ScreenNode {text:string;id:string;description:string;bounds:string;checked:string;selected:string;clickable:string}
const decode=(s:string)=>s.replace(/&(?:quot|apos|lt|gt|amp|#\d+|#x[\da-fA-F]+);/g,entity=>{
 const named:Record<string,string>={'&quot;':'"','&apos;':"'",'&lt;':'<','&gt;':'>','&amp;':'&'};
 if(entity in named)return named[entity]!;
 const hex=entity.startsWith('&#x'),value=Number.parseInt(entity.slice(hex?3:2,-1),hex?16:10);
 if(!Number.isSafeInteger(value)||!(value===9||value===10||value===13||value>=0x20&&value<=0xd7ff||value>=0xe000&&value<=0xfffd||value>=0x10000&&value<=0x10ffff))throw Error('Unsupported phone XML character reference');
 return String.fromCodePoint(value);
});
export function nodes(xml:string):ScreenNode[]{
 if(xml.length>4*1024*1024||/<!DOCTYPE|<!ENTITY/i.test(xml))throw Error('Unsupported phone XML');
 return [...xml.matchAll(/<[^!?/][^>]*>/g)].map(m=>{const a=Object.fromEntries([...m[0].matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)].map(x=>[x[1],decode(x[2]??x[3]!)]));return {text:a.text??'',id:a['resource-id']??'',description:a['content-desc']??'',bounds:a.bounds??'',checked:a.checked??'',selected:a.selected??'',clickable:a.clickable??''};}).filter(n=>!!n.bounds||!!n.id||!!n.text||!!n.description);
}
export function requireSafeScreen(snapshot:PhoneSnapshot):ScreenNode[]{const n=nodes(snapshot.xml);if(!n.length)throw Error('Phone screen hierarchy unavailable');if(n.some(v=>/captcha|ยืนยันรหัส|one.time.password|enter.*otp|เข้าสู่ระบบเพื่อ|security verification/i.test(v.text+' '+v.description)))throw Error('ต้องจัดการ CAPTCHA/OTP/ล็อกอินบนโทรศัพท์');return n;}
export const byId=(suffix:string)=>'//*[substring(@resource-id, string-length(@resource-id) - '+(suffix.length-1)+')='+xpathLiteral(suffix)+']';
export const byText=(text:string)=>'//*[@text='+xpathLiteral(text)+']';
export function oneNode(n:ScreenNode[],predicate:(x:ScreenNode)=>boolean):ScreenNode {const found=n.filter(predicate);if(found.length!==1)throw Error('Phone layout unknown or ambiguous');return found[0]!;}
export async function tapNode(session:AppiumSession,node:ScreenNode):Promise<void>{const b=node.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);if(!b)throw Error('Phone element bounds unavailable');await session.tap(Math.floor((Number(b[1])+Number(b[3]))/2),Math.floor((Number(b[2])+Number(b[4]))/2));}
