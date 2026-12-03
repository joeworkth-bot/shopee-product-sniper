import type {AppiumSession,PhoneSnapshot} from './appium.js';
import {ACCOUNT_PROFILE,ACCOUNT_RULES_HASH,type SwitchingCapability} from './compatibility.js';
import {byId,requireSafeScreen,oneNode,tapNode,type ScreenNode} from './screen.js';
import {screenshotPixels} from './compose.js';
const DISPLAY_NAME_TITLE='ตั้งชื่อที่จะแสดงใน Shopee Video';
const REWARD_TITLE='ใหม่! กิจกรรมดูวิดีโอและ Check-in รายวันเพื่อรับรางวัล';
/** The observed reward invitation consumes an outside tap before exposing the ordinary profile icon. */
export function rewardsPromptPresent(snapshot:PhoneSnapshot):boolean{
 const n=requireSafeScreen(snapshot);if(!n.some(v=>v.text===REWARD_TITLE))return false;
 const title=oneNode(n,v=>v.text===REWARD_TITLE),cta=oneNode(n,v=>v.text==='ตกลง');if(title.bounds!=='[135,733][586,896]'||cta.bounds!=='[324,952][397,989]'||title.clickable==='true'||cta.clickable==='true')throw Error('Reward invitation labels unmapped');
 const clickBounds=['[0,0][720,1506]','[77,445][643,1061]','[132,927][588,1013]'];for(const bounds of clickBounds)oneNode(n,v=>v.bounds===bounds&&v.clickable==='true');
 if(n.some(v=>v.text&&v.text!==REWARD_TITLE&&v.text!=='ตกลง'||v.description||v.id&&v.id!=='android:id/content'||v.clickable==='true'&&!clickBounds.includes(v.bounds)))throw Error('Reward invitation layout unmapped');
 const image=screenshotPixels(snapshot.png);if(image.width!==720||image.height!==1600)throw Error('Reward invitation viewport unmapped');
 const tags=[...snapshot.xml.matchAll(/<[^!?/][^>]*>/g)].map(m=>m[0]);for(const label of [title,cta]){const mapped=tags.filter(t=>t.includes('bounds="'+label.bounds+'"')&&t.includes('text="'+label.text+'"'));if(mapped.length!==1||!['package="com.shopee.th"','class="android.widget.TextView"','displayed="true"','enabled="true"'].every(a=>mapped[0]!.includes(a)))throw Error('Reward invitation labels unmapped');}for(const bounds of clickBounds){const mapped=tags.filter(t=>t.includes('bounds="'+bounds+'"')&&t.includes('clickable="true"'));if(mapped.length!==1||!['package="com.shopee.th"','class="android.view.ViewGroup"','displayed="true"','enabled="true"'].every(a=>mapped[0]!.includes(a)))throw Error('Reward invitation mask unmapped');}
 return true;
}
/** Only the observed Shopee Video invitation has an unlabelled, mapped X. */
export function displayNamePromptClose(snapshot:PhoneSnapshot):ScreenNode|null {
 const n=requireSafeScreen(snapshot);if(!n.some(v=>v.text===DISPLAY_NAME_TITLE))return null;
 oneNode(n,v=>v.text===DISPLAY_NAME_TITLE);
 oneNode(n,v=>v.text==='คุณสามารถตั้งค่าชื่อที่จะแสดงเฉพาะใน Shopee Video และแก้ไขได้ตลอดเวลา');
 oneNode(n,v=>v.text==='ตั้งค่าตอนนี้');
 oneNode(n,v=>v.id==='modal close mask'&&v.clickable==='true'&&v.bounds==='[0,68][720,1506]');
 const image=screenshotPixels(snapshot.png);if(image.width!==720||image.height!==1600)throw Error('Display-name prompt viewport unmapped');
 const close=oneNode(n,v=>v.bounds==='[656,750][704,798]'&&!v.text&&!v.description&&!v.id);
 const tags=[...snapshot.xml.matchAll(/<[^!?/][^>]*>/g)].map(m=>m[0]);
 const mapped=tags.filter(t=>t.includes('bounds="[656,750][704,798]"'));
 if(mapped.length!==1||!['class="android.widget.ImageView"','package="com.shopee.th"','displayed="true"','enabled="true"'].every(a=>mapped[0]!.includes(a)))throw Error('Display-name prompt close control unmapped');
 return close;
}
export async function dismissVideoDisplayNamePrompt(session:AppiumSession,snapshot:PhoneSnapshot):Promise<PhoneSnapshot>{
 const close=displayNamePromptClose(snapshot);if(!close)return snapshot;await tapNode(session,close);
 for(let i=0;i<12;i++){const next=await session.snapshot(),n=requireSafeScreen(next);if(!n.some(v=>v.text===DISPLAY_NAME_TITLE))return next;if(i<11)await new Promise(r=>setTimeout(r,200));}
 throw Error('Display-name prompt did not close; no repeated tap');
}
export interface ProfilePromptBudget {dismissed:boolean;rewardsDismissed?:boolean}
export async function profileSnapshot(session:AppiumSession,s:PhoneSnapshot,budget:ProfilePromptBudget){
 if(rewardsPromptPresent(s)){if(budget.rewardsDismissed)throw Error('Reward invitation reappeared');budget.rewardsDismissed=true;await session.tap(52,126);let closed=false;for(let i=0;i<12;i++){s=await session.snapshot();if(!rewardsPromptPresent(s)){closed=true;break;}if(i<11)await new Promise(r=>setTimeout(r,200));}if(!closed)throw Error('Reward invitation did not close; no repeated tap');}
 if(!displayNamePromptClose(s))return s;if(budget.dismissed)throw Error('Display-name prompt reappeared');budget.dismissed=true;return dismissVideoDisplayNamePrompt(session,s);
}
const validUsername=(name:string)=>/^[A-Za-z0-9_.-]{1,100}$/.test(name);
const videoProfileHeader=(n:ScreenNode[])=>['click to get back','click to share','click to see more options','click to post video'].every(d=>n.some(v=>v.description===d));
export function scrolledVideoProfileUsername(n:ScreenNode[]):string|null{
 if(!videoProfileHeader(n))return null;
 const matches=n.filter(v=>/^\[\d+,90\]\[\d+,134\]$/.test(v.bounds)&&validUsername(v.text.trim()));
 return matches.length===1?matches[0]!.text.trim():null;
}
export async function waitVideoAccountProfile(session:AppiumSession,expected:string,budget:ProfilePromptBudget={dismissed:false}):Promise<ScreenNode[]>{
 for(let i=0;i<40;i++){const s=await profileSnapshot(session,await session.snapshot(),budget),n=requireSafeScreen(s);
  if(isVideoAccountProfile(n,expected))return n;
  const username=n.find(v=>v.text.startsWith('ชื่อผู้ใช้: '))?.text.slice('ชื่อผู้ใช้: '.length).trim()??scrolledVideoProfileUsername(n);if(username&&username!==expected)throw Error('Video profile account conflict');
  if(i<39)await new Promise(r=>setTimeout(r,400));
 }throw Error('Video account profile transition incomplete');
}
export function isVideoAccountProfile(n:ScreenNode[],account:string){return n.some(v=>v.text==='ชื่อผู้ใช้: '+account)||scrolledVideoProfileUsername(n)===account;}
export interface AccountProof {serial:string;accountId:string;username:string;verifiedAt:string;avatar:string|null;accounts:string[];switchingVerified:boolean;capability?:SwitchingCapability}
const nativeId=(suffix:string)=>'com.shopee.th:id/'+suffix;
export class PhoneNavigationError extends Error {
 constructor(message:string,readonly snapshot:PhoneSnapshot|undefined){super(message);this.name='PhoneNavigationError';}
}
/** Navigation is issued once; only safe snapshots are polled during its transition. */
async function waitScreen(session:AppiumSession,ready:(n:ScreenNode[])=>boolean,message:string,budget?:ProfilePromptBudget){
 let last:PhoneSnapshot|undefined;
 for(let i=0;i<16;i++){let s=await session.snapshot();if(budget)s=await profileSnapshot(session,s,budget);last=s;const n=requireSafeScreen(s);if(ready(n))return n;if(i<15)await new Promise(r=>setTimeout(r,150));}
 throw new PhoneNavigationError(message,last);
}
function rectangle(node:ScreenNode){const b=node.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);if(!b)throw Error('Account menu bounds unavailable');return b.slice(1).map(Number) as [number,number,number,number];}
function contains(parent:ScreenNode,child:ScreenNode){const [l,t,r,b]=rectangle(parent),[cl,ct,cr,cb]=rectangle(child);return r>l&&b>t&&cr>cl&&cb>ct&&cl>=l&&ct>=t&&cr<=r&&cb<=b;}
/** The current badge must belong to exactly one complete native username row. */
export function accountSwitchMenu(n:ScreenNode[]){
 oneNode(n,x=>x.id===nativeId('title_text')&&['เปลี่ยนบัญชีผู้ใช้','Switch Account'].includes(x.text));
 const list=oneNode(n,x=>x.id===nativeId('rv_account_list'));
 const rows=n.filter(x=>x.id===nativeId('container_layout')&&x.clickable==='true'&&contains(list,x));
 const names=n.filter(x=>x.id===nativeId('tv_name'));
 const current=oneNode(n,x=>x.id===nativeId('tv_current')&&['บัญชีที่ใช้อยู่','Current Account'].includes(x.text));
 if(!rows.length||rows.length>100||names.length!==rows.length)throw Error('Account switch menu incomplete');
 const accounts=rows.map(row=>{const name=oneNode(names,x=>contains(row,x)).text.trim();if(!validUsername(name))throw Error('Account switch username incomplete');return name;});
 if(new Set(accounts).size!==accounts.length)throw Error('Account switch menu identity ambiguous');
 const activeRow=oneNode(rows,row=>contains(row,current));
 return {accounts,current:accounts[rows.indexOf(activeRow)]!,names};
}
const menuReady=(n:ScreenNode[])=>n.some(x=>x.id===nativeId('rv_account_list'))&&n.some(x=>x.id===nativeId('tv_name'))&&n.some(x=>x.id===nativeId('tv_current'));
async function leaveAccountMenu(session:AppiumSession){
 await session.back();await waitScreen(session,n=>n.some(x=>x.id===nativeId('btnSwitchAccount')),'Account settings transition incomplete');
 await session.back();await waitScreen(session,n=>n.some(x=>x.id.endsWith('labelUserName')||x.description==='tab_bar_button_me'),'Account profile transition incomplete');
}
export async function reachAccountProfile(session:AppiumSession,expected?:string,budget:ProfilePromptBudget={dismissed:false}){await session.activate();let last:PhoneSnapshot|undefined;for(let i=0;i<6;i++){const snapshot=await profileSnapshot(session,await session.snapshot(),budget),n=requireSafeScreen(snapshot);last=snapshot;if(n.some(v=>v.id.endsWith('labelUserName')||v.text.startsWith('ชื่อผู้ใช้: '))||(expected?isVideoAccountProfile(n,expected):scrolledVideoProfileUsername(n)!==null)||scrolledVideoProfileUsername(n)!==null)return;
 if(menuReady(n)){accountSwitchMenu(n);await leaveAccountMenu(session);continue;}
 const me=n.find(v=>v.description==='tab_bar_button_me'),videoMe=n.find(v=>v.description==='click me page icon');if(me){await tapNode(session,me);await waitScreen(session,n=>n.some(x=>x.id.endsWith('labelUserName')),'Account profile transition incomplete');continue;}if(videoMe){await tapNode(session,videoMe);await waitScreen(session,n=>n.some(x=>x.text.startsWith('ชื่อผู้ใช้: '))||(expected?isVideoAccountProfile(n,expected):scrolledVideoProfileUsername(n)!==null)||scrolledVideoProfileUsername(n)!==null,'Video account profile transition incomplete',budget);continue;}
 if(n.some(v=>v.id.endsWith('/et_caption')))throw Error('หน้าสร้างโพสต์เดิมยังเปิดอยู่ ระบบต้องปิดและเปิด Shopee ใหม่ก่อนรับงานถัดไป');
 if(videoProfileHeader(n)){await session.scroll('up');continue;}
 if(n.some(v=>v.id.endsWith('/tv_pick_title'))&&n.some(v=>v.id.endsWith('/tv_pick_next')&&v.text==='ถัดไป')&&n.some(v=>v.id.endsWith('/lyt_close'))){await session.click(byId('lyt_close'));continue;}
 if(n.some(v=>v.id.endsWith('/ll_gallery_entrance'))&&n.some(v=>v.id.endsWith('/iv_back'))){await session.click(byId('iv_back'));continue;}
 if(n.some(v=>v.id.endsWith('/action_share')||v.description==='share'||v.description==='click video share icon'||v.text==='คัดลอกลิงก์'||v.id==='list item panel')){await session.back();continue;}await new Promise(r=>setTimeout(r,400));}
 throw new PhoneNavigationError('Phone entry screen is not mapped; open account profile manually',last);}
export async function inspectAccount(session:AppiumSession,expected?:string,budget:ProfilePromptBudget={dismissed:false}):Promise<AccountProof>{
 await reachAccountProfile(session,expected,budget);let snapshot=await profileSnapshot(session,await session.snapshot(),budget),n=requireSafeScreen(snapshot);
 const videoUsername=n.find(x=>x.text.startsWith('ชื่อผู้ใช้: '))?.text.slice('ชื่อผู้ใช้: '.length).trim()??scrolledVideoProfileUsername(n);
 if(videoUsername!==null){if(!validUsername(videoUsername)||expected&&videoUsername!==expected)throw Error('บัญชีบนโทรศัพท์ไม่ตรงกับช่อง');return {serial:session.device.serial,accountId:videoUsername,username:videoUsername,verifiedAt:new Date().toISOString(),avatar:null,accounts:[videoUsername],switchingVerified:false};}
 if(!n.some(x=>x.id.endsWith('labelUserName'))){
  const me=n.filter(x=>['ฉัน','Me'].includes(x.text)||x.description==='ฉัน');
  if(me.length!==1)throw Error('เปิดหน้าโปรไฟล์ Shopee บนโทรศัพท์แล้วตรวจใหม่');await tapNode(session,me[0]!);n=await waitScreen(session,n=>n.some(x=>x.id.endsWith('labelUserName')),'Account profile transition incomplete');
 }
 const label=oneNode(n,x=>x.id.endsWith('labelUserName')),username=label.text.trim();
 if(!validUsername(username))throw Error('ไม่พบ username เต็มที่ตรวจสอบได้');
 if(expected&&username!==expected)throw Error('บัญชีบนโทรศัพท์ไม่ตรงกับช่อง');
 return {serial:session.device.serial,accountId:username,username,verifiedAt:new Date().toISOString(),avatar:null,accounts:[username],switchingVerified:false};
}
async function openAccountMenu(session:AppiumSession,proof:AccountProof,budget:ProfilePromptBudget){
 let n=requireSafeScreen(await session.snapshot());if(n.some(v=>v.text.startsWith('ชื่อผู้ใช้: '))||isVideoAccountProfile(n,proof.accountId)){
  await tapNode(session,oneNode(n,v=>v.description==='click to get back'));
  n=await waitScreen(session,n=>n.some(v=>v.description==='tab_bar_button_me'||v.description==='click me page icon'),'Native navigation transition incomplete',budget);
  if(!n.some(v=>v.description==='tab_bar_button_me')){
   oneNode(n,v=>v.description==='click me page icon');await session.back();
   n=await waitScreen(session,n=>n.some(v=>v.description==='tab_bar_button_me'),'Native navigation transition incomplete',budget);
  }
  await tapNode(session,oneNode(n,v=>v.description==='tab_bar_button_me'));await inspectAccount(session,proof.accountId,budget);
 }
 await waitScreen(session,n=>n.some(x=>x.id==='buttonAccountSettings'||x.id===nativeId('buttonAccountSettings')),'Account settings entry unavailable');await session.click(byId('buttonAccountSettings'));
 n=await waitScreen(session,n=>n.some(x=>x.id===nativeId('btnSwitchAccount'))||n.some(x=>x.id===nativeId('title_text')&&['ตั้งค่าบัญชี','การตั้งค่าบัญชี','Account Settings'].includes(x.text)),'Account settings transition incomplete');
 for(let i=0;i<2&&!n.some(x=>x.id===nativeId('btnSwitchAccount'));i++){await session.scroll('down');n=requireSafeScreen(await session.snapshot());}
 oneNode(n,x=>x.id===nativeId('btnSwitchAccount'));await session.click(byId('btnSwitchAccount'));
 n=await waitScreen(session,menuReady,'Account switch menu transition incomplete');const menu=accountSwitchMenu(n);
 if(menu.current!==proof.username)throw Error('Account switch menu identity mismatch');return menu;
}
export async function listAccounts(session:AppiumSession):Promise<AccountProof>{
 const budget={dismissed:false},proof=await inspectAccount(session,undefined,budget),menu=await openAccountMenu(session,proof,budget);
 await leaveAccountMenu(session);const verified=await inspectAccount(session,proof.accountId,budget);return {...verified,accounts:menu.accounts};
}
export async function selectAccount(session:AppiumSession,expected:string,budget:ProfilePromptBudget={dismissed:false}):Promise<AccountProof>{
 if(!/^[A-Za-z0-9_.-]{1,100}$/.test(expected))throw Error('Invalid account');const current=requireSafeScreen(await session.snapshot());if(isVideoAccountProfile(current,expected))return {serial:session.device.serial,accountId:expected,username:expected,verifiedAt:new Date().toISOString(),avatar:null,accounts:[expected],switchingVerified:false};
 await reachAccountProfile(session,expected,budget);
 let n=requireSafeScreen(await session.snapshot());
 if(isVideoAccountProfile(n,expected))return {serial:session.device.serial,accountId:expected,username:expected,verifiedAt:new Date().toISOString(),avatar:null,accounts:[expected],switchingVerified:false};
 const proof=await inspectAccount(session,undefined,budget);if(proof.accountId===expected)return proof;
 const menu=await openAccountMenu(session,proof,budget);if(!menu.accounts.includes(expected))throw Error('เลือกบัญชีที่ล็อกอินไว้บนโทรศัพท์ก่อน');
 const visible=requireSafeScreen(await session.snapshot()),settled=accountSwitchMenu(visible);
 if(settled.current!==proof.username||JSON.stringify(settled.accounts)!==JSON.stringify(menu.accounts))throw Error('Account switch menu changed before selection');
 const target=oneNode(settled.names,x=>x.text.trim()===expected),[l,t,r,b]=rectangle(target),x=Math.floor((l+r)/2),y=Math.floor((t+b)/2);
 const destructive=visible.filter(v=>[nativeId('tv_logout'),nativeId('tv_remove')].includes(v.id));
 if(!destructive.length||destructive.some(v=>{const [dl,dt,dr,db]=rectangle(v);return x>=dl&&x<=dr&&y>=dt&&y<=db;}))throw Error('Account username tap overlaps a destructive control');
 await tapNode(session,target);
 await waitScreen(session,n=>n.some(x=>x.id.endsWith('labelUserName')&&x.text.trim()===expected),'Selected account profile transition incomplete');
 const verified=await inspectAccount(session,expected,budget);return {...verified,accounts:menu.accounts,switchingVerified:true,capability:{profile:ACCOUNT_PROFILE,rulesHash:ACCOUNT_RULES_HASH,fromAccount:proof.accountId,menuAccounts:menu.accounts}};
}
