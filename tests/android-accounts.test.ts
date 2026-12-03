import test from 'node:test';
import assert from 'node:assert/strict';
import {accountSwitchMenu,listAccounts,selectAccount,inspectAccount,reachAccountProfile,displayNamePromptClose,dismissVideoDisplayNamePrompt,waitVideoAccountProfile,rewardsPromptPresent,profileSnapshot} from '../src/android/accounts.js';
import {deflateSync} from 'node:zlib';
import {nodes,requireSafeScreen} from '../src/android/screen.js';
import type {AppiumSession} from '../src/android/appium.js';
const id=(suffix:string)=>'com.shopee.th:id/'+suffix;
const REWARD_TITLE='ใหม่! กิจกรรมดูวิดีโอและ Check-in รายวันเพื่อรับรางวัล';
function rewardPrompt(){const node=(bounds:string,text='',clickable=false)=>`<node package="com.shopee.th" class="${text?'android.widget.TextView':'android.view.ViewGroup'}" enabled="true" displayed="true" text="${text}" bounds="${bounds}" clickable="${clickable}"/>`;return {xml:'<hierarchy>'+node('[0,0][720,1506]','',true)+node('[77,445][643,1061]','',true)+node('[135,733][586,896]',REWARD_TITLE)+node('[132,927][588,1013]','',true)+node('[324,952][397,989]','ตกลง')+'</hierarchy>',png:promptPng()};}
test('reward mapping rejects changed geometry, foreign mask, extra controls and challenges before any tap',async()=>{const s=rewardPrompt(),alterLabel=(from:string,to:string)=>s.xml.replace(new RegExp('<node[^>]*text="'+REWARD_TITLE+'"[^>]*>'),tag=>tag.replace(from,to));const alterCta=(from:string,to:string)=>s.xml.replace(/<node[^>]*text="ตกลง"[^>]*>/,tag=>tag.replace(from,to));assert.equal(rewardsPromptPresent(s),true);assert.equal(rewardsPromptPresent({...s,xml:s.xml.replace(REWARD_TITLE,'Other invitation')}),false);for(const xml of [alterCta('package="com.shopee.th"','package="foreign"'),alterCta('displayed="true"','displayed="false"'),alterCta('enabled="true"','enabled="false"'),alterLabel('package="com.shopee.th"','package="foreign"'),alterLabel('displayed="true"','displayed="false"'),alterLabel('enabled="true"','enabled="false"'),s.xml.replace('[77,445][643,1061]','[77,444][643,1061]'),s.xml.replace('package="com.shopee.th"','package="foreign"'),s.xml.replace('</hierarchy>','<node text="unknown"/></hierarchy>'),s.xml.replace('</hierarchy>','<node clickable="true" bounds="[1,1][10,10]"/></hierarchy>'),s.xml.replace('</hierarchy>','<node text="CAPTCHA"/></hierarchy>'),s.xml.replace('text="ตกลง"','text="subscribe"')]){let taps=0;const phone={tap:async()=>{taps++;}} as unknown as AppiumSession;await assert.rejects(profileSnapshot(phone,{...s,xml},{dismissed:false}));assert.equal(taps,0);}assert.throws(()=>rewardsPromptPresent({...s,png:promptPng(721)}),/viewport/);});
test('shared profile budget rejects a reappearing reward invitation before a second dismissal',async()=>{const s=rewardPrompt(),feed={xml:'<hierarchy><node content-desc="click me page icon" bounds="[28,102][76,150]"/></hierarchy>',png:promptPng()},budget={dismissed:false},calls:number[]=[],phone={snapshot:async()=>feed,tap:async(x:number,y:number)=>{assert.equal(x,52);assert.equal(y,126);calls.push(y);}} as unknown as AppiumSession;assert.equal((await profileSnapshot(phone,s,budget)).xml,feed.xml);await assert.rejects(profileSnapshot(phone,s,budget),/reappeared/);assert.equal(calls.length,1);});
test('unsettled rewards invitation is not tapped repeatedly',async()=>{const s=rewardPrompt();let taps=0;const phone={snapshot:async()=>s,tap:async()=>{taps++;}} as unknown as AppiumSession;await assert.rejects(profileSnapshot(phone,s,{dismissed:false}),/did not close/);assert.equal(taps,1);});
test('observed rewards invitation dismisses once at user-directed top-left then enters the exact bound profile',async()=>{let stage='reward';const calls:string[]=[],reward=rewardPrompt(),feed={xml:'<hierarchy><node content-desc="click me page icon" bounds="[28,102][76,150]" clickable="true"/></hierarchy>',png:promptPng()},profile={xml:'<hierarchy><node text="ชื่อผู้ใช้: account.one"/></hierarchy>',png:promptPng()},session={device:{serial:'REDMI01'},activate:async()=>{},snapshot:async()=>stage==='reward'?reward:stage==='feed'?feed:profile,tap:async(x:number,y:number)=>{calls.push(x+':'+y);assert.equal(x,52);assert.equal(y,126);stage=stage==='reward'?'feed':'profile';}} as unknown as AppiumSession;const proof=await inspectAccount(session,'account.one');assert.equal(proof.accountId,'account.one');assert.deepEqual(calls,['52:126','52:126']);});
function promptPng(width=720){const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(1600,4);header[8]=8;header[9]=2;const chunk=(type:string,body:Buffer)=>{const data=Buffer.concat([Buffer.from(type),body]);let crc=0xffffffff;for(const byte of data){crc^=byte;for(let i=0;i<8;i++)crc=crc&1?0xedb88320^(crc>>>1):crc>>>1;}const out=Buffer.alloc(body.length+12);out.writeUInt32BE(body.length);data.copy(out,4);out.writeUInt32BE((crc^0xffffffff)>>>0,out.length-4);return out;};return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc((width*3+1)*1600))),chunk('IEND',Buffer.alloc(0))]);}
const promptXml='<hierarchy><node text="ตั้งชื่อที่จะแสดงใน Shopee Video"/><node text="คุณสามารถตั้งค่าชื่อที่จะแสดงเฉพาะใน Shopee Video และแก้ไขได้ตลอดเวลา"/><node text="ตั้งค่าตอนนี้"/><node resource-id="modal close mask" clickable="true" bounds="[0,68][720,1506]"/><node class="android.widget.ImageView" package="com.shopee.th" displayed="true" enabled="true" bounds="[656,750][704,798]"/></hierarchy>';
const prompt={xml:promptXml,png:promptPng()};
test('display-name invitation maps only its observed X and rejects partial, duplicate, foreign and challenge screens',()=>{assert.equal(displayNamePromptClose(prompt)?.bounds,'[656,750][704,798]');assert.equal(displayNamePromptClose({xml:'<node text="other popup"/>',png:Buffer.alloc(0)}),null);for(const xml of [promptXml.replace('ตั้งค่าตอนนี้','unknown'),promptXml.replace('คุณสามารถตั้งค่าชื่อที่จะแสดงเฉพาะใน Shopee Video และแก้ไขได้ตลอดเวลา','other'),promptXml.replace('[656,750][704,798]','[650,750][698,798]'),promptXml.replace('com.shopee.th','foreign.app'),promptXml.replace('displayed="true"','displayed="false"'),promptXml.replace('</hierarchy>','<node bounds="[656,750][704,798]"/></hierarchy>'),promptXml.replace('</hierarchy>','<node text="CAPTCHA"/></hierarchy>')])assert.throws(()=>displayNamePromptClose({xml,png:prompt.png}));assert.throws(()=>displayNamePromptClose({...prompt,png:promptPng(721)}),/viewport/);});
test('profile prompt closes exactly once before verifying expected username; wrong identity stops',async()=>{for(const actual of ['account.two','account.other']){let closed=false,taps=0;const phone={snapshot:async()=>closed?{xml:'<node text="ชื่อผู้ใช้: '+actual+'"/>',png:Buffer.alloc(0)}:prompt,tap:async(x:number,y:number)=>{assert.deepEqual([x,y],[680,774]);taps++;closed=true;}} as unknown as AppiumSession;if(actual==='account.two')assert.ok((await waitVideoAccountProfile(phone,'account.two')).some(n=>n.text==='ชื่อผู้ใช้: account.two'));else await assert.rejects(waitVideoAccountProfile(phone,'account.two'),/account conflict/);assert.equal(taps,1);}});
test('failed display-name dismissal never retries the close tap',async()=>{let taps=0;const phone={snapshot:async()=>prompt,tap:async()=>{taps++;}} as unknown as AppiumSession;await assert.rejects(dismissVideoDisplayNamePrompt(phone,prompt),/no repeated tap/);assert.equal(taps,1);});
test('display-name prompt reappearing during transition stops after one close',async()=>{let snapshots=0,taps=0;const phone={snapshot:async()=>++snapshots===2?{xml:'<node text="loading"/>',png:Buffer.alloc(0)}:prompt,tap:async()=>{taps++;}} as unknown as AppiumSession;await assert.rejects(waitVideoAccountProfile(phone,'account.two'),/reappeared/);assert.equal(taps,1);});
test('nested video profile navigation shares one dismissal budget through selection',async()=>{let reads=0,closes=0;const phone={device:{serial:'FIXTURE01'},activate:async()=>{},snapshot:async()=>{reads++;if(reads<=2)return {xml:'<node content-desc="click me page icon" bounds="[10,100][90,200]"/>',png:Buffer.alloc(0)};if(reads===3||reads>=6)return prompt;return {xml:'<node text="ชื่อผู้ใช้: account.two"/>',png:Buffer.alloc(0)};},tap:async(x:number)=>{if(x===680)closes++;}} as unknown as AppiumSession;await assert.rejects(selectAccount(phone,'account.two'),/reappeared/);assert.equal(closes,1);});
test('identity inspection shares the dismissal budget with its profile navigation',async()=>{let reads=0,closes=0;const phone={activate:async()=>{},snapshot:async()=>++reads===2?{xml:'<node resource-id="labelUserName" text="account.two"/>',png:Buffer.alloc(0)}:prompt,tap:async()=>{closes++;}} as unknown as AppiumSession;await assert.rejects(inspectAccount(phone,'account.two'),/reappeared/);assert.equal(closes,1);});
test('account-menu nested inspection cannot spend a second dismissal after the initial video profile',async()=>{let stage='prompt',closes=0;const phone={device:{serial:'FIXTURE01'},activate:async()=>{},snapshot:async()=>stage==='prompt'||stage==='reappeared'?prompt:{xml:stage==='video'?'<node text="ชื่อผู้ใช้: account.two"/><node content-desc="click to get back" bounds="[10,100][90,200]"/>':'<node content-desc="tab_bar_button_me" bounds="[110,100][190,200]"/>',png:Buffer.alloc(0)},tap:async(x:number)=>{if(x===680){closes++;stage='video';}else if(x===50)stage='home';else stage='reappeared';}} as unknown as AppiumSession;await assert.rejects(listAccounts(phone),/reappeared/);assert.equal(closes,1);});
test('account inspection leaves an observed video feed with one bounded Back before entering the native profile',async()=>{
 let stage='video',current='account.one';const commands:string[]=[];
 const phone={device:{serial:'FIXTURE01'},async activate(){commands.push('activate');},async snapshot(){
  const xml=stage==='video'?'<node text="ชื่อผู้ใช้: account.one"/><node content-desc="click to get back" bounds="[10,100][90,200]"/>':stage==='feed'?'<node content-desc="click me page icon" bounds="[28,102][76,150]"/>':stage==='home'?'<node content-desc="tab_bar_button_me" bounds="[110,100][190,200]"/>':stage==='profile'?'<node resource-id="labelUserName" text="'+current+'"/><node resource-id="buttonAccountSettings"/>':stage==='settings'?tag('title_text','ตั้งค่าบัญชี')+tag('btnSwitchAccount'):menu(current);
  return {xml,png:Buffer.alloc(0)};
 },async tap(){commands.push('tap:'+stage);if(stage==='video')stage='feed';else if(stage==='home')stage='profile';else throw Error('Unexpected tap');},async back(){commands.push('back:'+stage);if(stage==='feed')stage='home';else if(stage==='menu')stage='settings';else if(stage==='settings')stage='profile';else throw Error('Unexpected back');},async click(xpath:string){if(xpath.includes('buttonAccountSettings')){commands.push('settings');stage='settings';}else if(xpath.includes('btnSwitchAccount')){commands.push('menu');stage='menu';}else throw Error('Unexpected click');},async scroll(){throw Error('Unexpected scroll');}} as unknown as AppiumSession;
 const proof=await listAccounts(phone);assert.equal(proof.accountId,'account.one');assert.deepEqual(proof.accounts,['account.one','account.two','account.three']);assert.deepEqual(commands.filter(c=>c==='back:feed'),['back:feed']);assert.equal(commands.filter(c=>c.startsWith('tap:')).length,2);assert.ok(!commands.some(c=>c.includes('logout')));
});
const tag=(suffix:string,text='',bounds='[0,0][720,1600]',extra='')=>`<node resource-id="${id(suffix)}" text="${text}" bounds="${bounds}" ${extra}/>`;
function menu(current='account.one'){
 return tag('title_text','เปลี่ยนบัญชีผู้ใช้')+tag('rv_account_list','','[0,304][720,1506]')+['account.one','account.two','account.three'].map((name,i)=>{
 const y=328+i*128;return tag('container_layout','',`[0,${y}][720,${y+128}]`,'clickable="true"')+tag('tv_name',name,`[128,${y+20}][400,${y+58}]`)+(name===current?tag('tv_current','บัญชีที่ใช้อยู่',`[128,${y+70}][249,${y+100}]`):'')+tag('tv_logout','ออกจากระบบ',`[534,${y+30}][720,${y+96}]`,'clickable="true"');
 }).join('');
}
function fixture(options:{initialMenu?:boolean;menuCurrent?:string;challenge?:boolean;wrongSelection?:boolean;overlap?:boolean;qualifiedProfile?:boolean;relayoutBeforeSelection?:boolean;accountsChangeBeforeSelection?:boolean}={}){
 let stage=options.initialMenu?'menu':'profile',current='account.one',pending=0,menuReads=0;const commands:string[]=[];
 const session={device:{serial:'FIXTURE01'},async activate(){commands.push('activate');},async snapshot(){
  if(pending-->0)return {xml:'<node text="loading"/>',png:Buffer.alloc(0)};
  let xml=stage==='profile'?tag('labelUserName',current)+tag('buttonAccountSettings'):stage==='settings'?tag('title_text','ตั้งค่าบัญชี')+tag('btnSwitchAccount'):options.challenge?'<node text="CAPTCHA"/>':menu(options.menuCurrent??current);
  if(stage==='menu'&&menuReads++>0&&options.relayoutBeforeSelection)xml=xml.replace('[128,476][400,514]','[128,482][400,520]');
  if(stage==='menu'&&menuReads>1&&options.accountsChangeBeforeSelection)xml=xml.replace('account.three','account.four');
  if(stage==='profile'&&!options.qualifiedProfile)xml=xml.replace(id('labelUserName'),'labelUserName').replace(id('buttonAccountSettings'),'buttonAccountSettings');
  if(options.overlap&&stage==='menu')xml=xml.replace('[128,476][400,514]','[500,501][700,539]');
  return {xml,png:Buffer.alloc(0)};
 },async click(xpath:string){if(xpath.includes('buttonAccountSettings')){commands.push('settings');stage='settings';pending=1;}else if(xpath.includes('btnSwitchAccount')){commands.push('menu');stage='menu';pending=1;}else throw Error('Unexpected click');},async back(){commands.push('back');stage=stage==='menu'?'settings':'profile';pending=1;},async tap(x:number,y:number){commands.push(`tap:${x}:${y}`);assert.ok(x<534,'Never tap logout');assert.ok(y>456&&y<584,'Only selected native username row');current=options.wrongSelection?'account.three':'account.two';stage='profile';pending=1;},async scroll(){throw Error('Unexpected scroll');}} as unknown as AppiumSession;
 return {session,commands,get current(){return current;}};
}
test('mapped switch menu reads complete usernames and current row rather than first row',()=>{
 const parsed=accountSwitchMenu(nodes(menu('account.two')));assert.deepEqual(parsed.accounts,['account.one','account.two','account.three']);assert.equal(parsed.current,'account.two');
});
test('menu identity rejects missing, duplicate, outside-row and truncated names',()=>{
 const source=menu();for(const bad of [source.replace('บัญชีที่ใช้อยู่','unknown'),source.replace('account.two','account.one'),source.replace('[128,398][249,428]','[128,100][249,130]'),source.replace('account.three','account…'),source.replace('เปลี่ยนบัญชีผู้ใช้','Feed'),source+tag('tv_name','account.four')])assert.throws(()=>accountSwitchMenu(nodes(bad)));
 assert.throws(()=>requireSafeScreen({xml:source+'<node text="CAPTCHA"/>',png:Buffer.alloc(0)}));
});
test('delayed transitions list three accounts with one command per navigation and final current recheck',async()=>{
 const f=fixture(),proof=await listAccounts(f.session);assert.deepEqual(proof.accounts,['account.one','account.two','account.three']);assert.equal(proof.accountId,'account.one');assert.equal(proof.switchingVerified,false);assert.equal(f.current,'account.one');assert.equal(f.commands.filter(c=>c==='settings').length,1);assert.equal(f.commands.filter(c=>c==='menu').length,1);assert.equal(f.commands.filter(c=>c==='back').length,2);assert.ok(!f.commands.some(c=>c.startsWith('tap')));
});
test('own mapped menu can be exited without selecting, logging out or deleting a saved account',async()=>{
 const f=fixture({initialMenu:true}),proof=await listAccounts(f.session);assert.equal(proof.accountId,'account.one');assert.equal(f.commands.filter(c=>c==='back').length,4);assert.ok(!f.commands.some(c=>c.startsWith('tap')));
});
test('mismatched active identity and challenges fail before account selection',async()=>{
 for(const options of [{menuCurrent:'account.two'},{challenge:true}]){const f=fixture(options);await assert.rejects(listAccounts(f.session));assert.equal(f.commands.filter(c=>c==='menu').length,1);assert.equal(f.commands.filter(c=>c==='back').length,0);assert.ok(!f.commands.some(c=>c.startsWith('tap')));}
});
test('selection uses the exact native username row once and proves the resulting profile',async()=>{
 const f=fixture(),proof=await selectAccount(f.session,'account.two');assert.equal(proof.accountId,'account.two');assert.equal(proof.switchingVerified,true);assert.equal(f.commands.filter(c=>c.startsWith('tap')).length,1);assert.equal(f.commands.filter(c=>c==='menu').length,1);
 const missing=fixture();await assert.rejects(selectAccount(missing.session,'account.other'));assert.ok(!missing.commands.some(c=>c.startsWith('tap')));
});
test('selection re-resolves a safe username after a geometry-only menu relayout',async()=>{
 const f=fixture({relayoutBeforeSelection:true}),proof=await selectAccount(f.session,'account.two');assert.equal(proof.accountId,'account.two');assert.equal(proof.switchingVerified,true);assert.deepEqual(f.commands.filter(c=>c.startsWith('tap')),['tap:264:501']);
});
test('selection still stops when menu membership changes before the one tap',async()=>{
 const f=fixture({accountsChangeBeforeSelection:true});await assert.rejects(selectAccount(f.session,'account.two'),/Account switch menu changed before selection/);assert.equal(f.commands.filter(c=>c.startsWith('tap')).length,0);
});
test('wrong account after the one selection command stops without repeating its mutation',async()=>{
 const f=fixture({wrongSelection:true});await assert.rejects(selectAccount(f.session,'account.two'),/Selected account profile transition incomplete/);assert.equal(f.commands.filter(c=>c.startsWith('tap')).length,1);
});
test('a username hitbox overlapping logout fails before issuing any selection tap',async()=>{
 const f=fixture({overlap:true});await assert.rejects(selectAccount(f.session,'account.two'),/overlaps a destructive control/);assert.equal(f.commands.filter(c=>c.startsWith('tap')).length,0);
});
test('fully qualified profile entry remains compatible with the observed bare React Native entry',async()=>{
 const f=fixture({qualifiedProfile:true});const proof=await listAccounts(f.session);assert.equal(proof.accountId,'account.one');assert.equal(proof.accounts.length,3);assert.equal(f.commands.filter(c=>c==='settings').length,1);
});
test('scrolled Shopee Video profile header satisfies reachAccountProfile, inspectAccount, listAccounts, and selectAccount and rejects mismatched expected account',async()=>{
 const scrolledXml='<hierarchy><node text="account.one" bounds="[229,90][490,134]"/><node content-desc="click to get back" bounds="[32,88][80,136]"/><node content-desc="click to share" bounds="[560,88][608,136]"/><node content-desc="click to see more options" bounds="[640,88][688,136]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 9" bounds="[0,156][239,351]"/></hierarchy>';
 let stage='scrolled',current='account.one';const commands:string[]=[];
 const phone={device:{serial:'FIXTURE01'},async activate(){commands.push('activate');},async snapshot(){
  const xml=stage==='scrolled'?scrolledXml:stage==='headerOnly'?scrolledXml.replace('<node text="account.one" bounds="[229,90][490,134]"/>',''):stage==='feed'?'<node content-desc="click me page icon" bounds="[28,102][76,150]"/>':stage==='home'?'<node content-desc="tab_bar_button_me" bounds="[110,100][190,200]"/>':stage==='profile'?'<node resource-id="labelUserName" text="'+current+'"/><node resource-id="buttonAccountSettings"/>':stage==='settings'?tag('title_text','ตั้งค่าบัญชี')+tag('btnSwitchAccount'):menu(current);
  return {xml,png:Buffer.alloc(0)};
 },async tap(x:number,y:number){commands.push('tap:'+stage);if(stage==='scrolled')stage='feed';else if(stage==='feed')stage='scrolled';else if(stage==='home')stage='profile';else if(stage==='menu'){assert.ok(x<534);assert.ok(y>456&&y<584);current='account.two';stage='profile';}else throw Error('Unexpected tap');},async back(){commands.push('back:'+stage);if(stage==='feed')stage='home';else if(stage==='menu')stage='settings';else if(stage==='settings')stage='profile';else throw Error('Unexpected back');},async click(xpath:string){if(xpath.includes('buttonAccountSettings')){commands.push('settings');stage='settings';}else if(xpath.includes('btnSwitchAccount')){commands.push('menu');stage='menu';}else throw Error('Unexpected click');},async scroll(dir:string){commands.push('scroll:'+dir);if(stage==='headerOnly'&&dir==='up')stage='scrolled';else throw Error('Unexpected scroll');}} as unknown as AppiumSession;
 await reachAccountProfile(phone,'account.one');
 const direct=await inspectAccount(phone,'account.one');
 assert.equal(direct.accountId,'account.one');
 await assert.rejects(inspectAccount(phone,'account.two'),/บัญชีบนโทรศัพท์ไม่ตรงกับช่อง/);
 stage='feed';
 await assert.rejects(inspectAccount(phone,'account.two'),/บัญชีบนโทรศัพท์ไม่ตรงกับช่อง/);
 stage='headerOnly';
 await reachAccountProfile(phone,'account.one');
 assert.ok(commands.includes('scroll:up'));
 stage='scrolled';
 const listed=await listAccounts(phone);
 assert.equal(listed.accountId,'account.one');
 assert.deepEqual(listed.accounts,['account.one','account.two','account.three']);
 stage='scrolled';
 const switched=await selectAccount(phone,'account.two');
 assert.equal(switched.accountId,'account.two');
 assert.equal(switched.switchingVerified,true);
});



