import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {EngagementLedger, engagementChannelOrder, engagementCooldownWindows, engagementDwellSeconds,openEngagementPost,likeEngagementPost,commentEngagementPost,engagementCommentHistory,hasEngagementProductLink} from '../src/android/engagement.js';
import {postIdentity,type AndroidPublisher} from '../src/android/publisher.js';
import type {AppiumSession} from '../src/android/appium.js';
import {nodes} from '../src/android/screen.js';

function commentPanel(author:string,text:string,age:string){
 return `<node text="1 Comment" content-desc="show the sum of comments" bounds="[292,570][429,606]"/><node content-desc="click comment avatar" bounds="[32,646][96,710]"/><node content-desc="click comment avatar" bounds="[32,931][96,995]"/><node text="${author}" bounds="[116,937][310,973]"/><node text="${text}" bounds="[116,985][632,1023]"/><node text="${age}" bounds="[116,1035][269,1071]"/><node text="ไม่มีคอมเมนต์อื่น" bounds="[254,1134][467,1172]"/>`;
}
const emptyCommentPanel='<node text="0 Comment" content-desc="show the sum of comments"/><node content-desc="click comment avatar" bounds="[32,646][96,710]"/><node text="มาคอมเมนต์วิดีโอของฉันสิ"/><node content-desc="click to add a comment" bounds="[24,1416][608,1492]"/>';
const xmlEmoji=(value:string)=>Array.from(value).map(character=>'&#'+character.codePointAt(0)+';').join('');

test('fully visible comment history blocks same-day and ambiguous timestamps across Bangkok midnight',()=>{
 const panel=(author:string,age:string)=>nodes(commentPanel(author,'ข้อความ',age));
 assert.equal(engagementCommentHistory(panel('account.one','2 ชั่วโมงที่แล้ว'),'account.one','2026-11-06T16:00:00Z'),'today');
 assert.equal(engagementCommentHistory(panel('account.one','2 ชั่วโมงที่แล้ว'),'account.one','2026-11-06T17:30:00Z'),'clear');
 assert.equal(engagementCommentHistory(panel('account.one','30 นาทีที่แล้ว'),'account.one','2026-11-06T17:30:00Z'),'unknown');
 assert.equal(engagementCommentHistory(panel('other','2 ชั่วโมงที่แล้ว'),'account.one','2026-11-06T16:00:00Z'),'unknown');
 assert.equal(engagementCommentHistory(panel('account...','2 ชั่วโมงที่แล้ว'),'account.one','2026-11-06T16:00:00Z'),'unknown');
 assert.equal(engagementCommentHistory(nodes(commentPanel('account.one','ข้อความ','2 ชั่วโมงที่แล้ว').replace('ไม่มีคอมเมนต์อื่น','กำลังโหลด')),'account.one','2026-11-06T16:00:00Z'),'unknown');
 assert.equal(engagementCommentHistory(panel('account.one','999999999 วันที่แล้ว'),'account.one','2026-11-06T16:00:00Z'),'unknown');
 assert.equal(engagementCommentHistory(panel('account.one','ตอนนี้'),'account.one','2026-11-06T16:00:00Z'),'today');
 assert.equal(engagementCommentHistory(panel('account.one','ตอนนี้'),'account.one','2026-11-06T17:00:30Z'),'unknown');
});

test('emoji plus CTA length is checked before recording intent or tapping emoji',async()=>{
 const fixture=contentFixture();
 try{
  const ledger=new EngagementLedger(fixture.store),target={serial:'phone1',accountId:'account.one',channelId:'channel1'},postId='yYPnLAskCgB13ZhRAAAAAA==';
  let stage='video',taps=0,backs=0,copyCalls=0;
  const phone={device:{serial:'phone1'},snapshot:async()=>({xml:stage==='video'?'<node text="@account.one"/><node content-desc="click video comment_icon" bounds="[600,900][700,1100]"/><node text="0" bounds="[650,1050][670,1080]"/>':stage==='empty'?emptyCommentPanel:'<node max-text-length="512" content-desc="click to comment now" text="เพิ่มคอมเมนต์..."/>'+Array.from({length:8},(_,index)=>`<node content-desc="click emos now" clickable="true" bounds="[${index*80},800][${index*80+70},870]"/><node text="&#128525;" bounds="[${index*80+10},810][${index*80+60},860]"/>`).join(''),png:Buffer.alloc(0)}),tap:async()=>{taps++;stage='editor';},back:async()=>{backs++;}} as unknown as AppiumSession;
  const publisher={copyPostId:async()=>{copyCalls++;return {id:postId,url:'https://example.invalid'};}} as unknown as AndroidPublisher;
  await assert.rejects(commentEngagementPost(phone,publisher,target,postId,ledger,['ก'.repeat(510)],()=>{}),/exceed phone input/);
  assert.equal(taps,1);assert.equal(backs,0);assert.equal(copyCalls,0);
  assert.equal((fixture.store.db.prepare('SELECT count(*) n FROM android_engagement_comments').get() as {n:number}).n,0);
 }finally{fixture.close();}
});

test('comment panel without an add-comment input skips without recording an intent',async()=>{
 const fixture=contentFixture();
 try{
  const ledger=new EngagementLedger(fixture.store),target={serial:'phone1',accountId:'account.one',channelId:'channel1'},postId='yYPnLAskCgB13ZhRAAAAAA==';
  let stage='video',taps=0;
  const phone={device:{serial:'phone1'},snapshot:async()=>({xml:stage==='video'?'<node text="@account.one"/><node content-desc="click video comment_icon" bounds="[600,900][700,1100]"/><node text="1" bounds="[650,1050][670,1080]"/>':commentPanel('account.one','ข้อความเดิม','0 นาทีที่แล้ว'),png:Buffer.alloc(0)}),tap:async()=>{taps++;stage='prior';}} as unknown as AppiumSession;
  const publisher={copyPostId:async()=>({id:postId,url:'https://example.invalid'})} as unknown as AndroidPublisher;
  assert.equal(await commentEngagementPost(phone,publisher,target,postId,ledger,['กดสั่งได้เลย'],()=>{}),'skipped');
  assert.equal(taps,1);
  assert.equal((fixture.store.db.prepare('SELECT count(*) n FROM android_engagement_comments').get() as {n:number}).n,0);
 }finally{fixture.close();}
});

test('comment is confirmed when the comment panel shows the posted message without copying share links',async()=>{
 const fixture=contentFixture();
 try{
  const ledger=new EngagementLedger(fixture.store),target={serial:'phone1',accountId:'account.one',channelId:'channel1'},postId='yYPnLAskCgB13ZhRAAAAAA==';
  let stage='video',input='',backs=0,copyCalls=0;
  const emoji=['😍','👍','🔥','🙏','💖','😘','😄','👌'];
  const phone={device:{serial:'phone1'},snapshot:async()=>({xml:stage==='video'?'<node text="@account.one" bounds="[0,0][10,10]"/><node content-desc="click video comment_icon" bounds="[600,900][700,1100]"/><node text="0" bounds="[650,1050][670,1080]"/>':stage==='empty'?emptyCommentPanel:stage==='sent'?commentPanel('account.one',input,'ตอนนี้'):`<node max-text-length="512" content-desc="click to comment now" text="${input||'ส่งอีโมจิเพื่อรับเซอร์ไพรซ์'}" bounds="[50,900][500,950]"/><node content-desc="send comment now" bounds="[600,900][700,950]"/>`+emoji.map((value,index)=>`<node content-desc="click emos now" clickable="true" bounds="[${index*80},800][${index*80+70},870]"/><node text="${xmlEmoji(value)}" bounds="[${index*80+10},810][${index*80+60},860]"/>`).join(''),png:Buffer.alloc(0)}),tap:async(x:number)=>{
   if(stage==='video'){stage='editor';return;}
   if(stage==='empty'){stage='editor';return;}
   if(stage==='editor'){input=emoji[Math.floor(x/80)]!;stage='emoji';return;}
   stage='sent';
  },back:async()=>{backs++;},type:async(_selector:string,text:string)=>{input=text;}} as unknown as AppiumSession;
  const publisher={copyPostId:async()=>{copyCalls++;return {id:postId,url:'https://example.invalid'};}} as unknown as AndroidPublisher;
  assert.equal(await commentEngagementPost(phone,publisher,target,postId,ledger,['กดสั่งได้เลย'],()=>{}),'confirmed');
  assert.equal(backs,0);assert.equal(copyCalls,0);
  assert.equal((fixture.store.db.prepare('SELECT state FROM android_engagement_comments').get() as {state:string}).state,'SENT');
 }finally{fixture.close();}
});

test('comment can be sent on a clip that already has prior comments',async()=>{
 const fixture=contentFixture();
 try{
  const ledger=new EngagementLedger(fixture.store),target={serial:'phone1',accountId:'account.one',channelId:'channel1'},postId='yYPnLAskCgB13ZhRAAAAAA==';
  let stage='video',input='';
  const emoji=['😍','👍','🔥','🙏','💖','😘','😄','👌'];
  const prior=commentPanel('account.one','ข้อความเก่า','2000 วันที่แล้ว')+'<node content-desc="click to add a comment" bounds="[24,1416][608,1492]"/>';
  const confirmed=()=>'<node text="2 Comments" content-desc="show the sum of comments"/><node content-desc="click comment avatar" bounds="[32,400][96,460]"/><node content-desc="click comment avatar" bounds="[32,600][96,660]"/><node text="account.one" bounds="[116,606][310,640]"/><node text="ข้อความเก่า" bounds="[116,650][632,680]"/><node content-desc="click comment avatar" bounds="[32,800][96,860]"/><node text="account.one" bounds="[116,806][310,840]"/><node text="'+input+'" bounds="[116,850][632,880]"/><node text="ไม่มีคอมเมนต์อื่น"/>';
  const phone={device:{serial:'phone1'},snapshot:async()=>({xml:stage==='video'?'<node text="@account.one"/><node content-desc="click video comment_icon" bounds="[600,900][700,1100]"/><node text="1" bounds="[650,1050][670,1080]"/>':stage==='prior'?prior:stage==='sent'?confirmed():`<node max-text-length="512" content-desc="click to comment now" text="${input||'ส่งอีโมจิเพื่อรับเซอร์ไพรซ์'}"/><node content-desc="send comment now" bounds="[600,900][700,950]"/>`+emoji.map((value,index)=>`<node content-desc="click emos now" clickable="true" bounds="[${index*80},800][${index*80+70},870]"/><node text="${xmlEmoji(value)}" bounds="[${index*80+10},810][${index*80+60},860]"/>`).join(''),png:Buffer.alloc(0)}),tap:async(x:number)=>{
   if(stage==='video'){stage='prior';return;}
   if(stage==='prior'){stage='editor';return;}
   if(stage==='editor'){input=emoji[Math.floor(x/80)]!;stage='emoji';return;}
   stage='sent';
  },type:async(_selector:string,text:string)=>{input=text;}} as unknown as AppiumSession;
  const publisher={copyPostId:async()=>({id:postId,url:'https://example.invalid'})} as unknown as AndroidPublisher;
  assert.equal(await commentEngagementPost(phone,publisher,target,postId,ledger,['กดสั่งได้เลย'],()=>{}),'confirmed');
  assert.equal((fixture.store.db.prepare('SELECT state FROM android_engagement_comments').get() as {state:string}).state,'SENT');
 }finally{fixture.close();}
});

test('comment intent precedes emoji and a single send; ambiguous result remains fenced',async()=>{
 const fixture=contentFixture();
 try{
  const ledger=new EngagementLedger(fixture.store),target={serial:'phone1',accountId:'account.one',channelId:'channel1'},postId='yYPnLAskCgB13ZhRAAAAAA==';
  let stage='video',input='',tapCount=0,intentBeforeEmoji=false,backs=0;
  const emoji=['😍','👍','🔥','🙏','💖','😘','😄','👌'];
  const phone={device:{serial:'phone1'},snapshot:async()=>({xml:stage==='video'?'<node text="@account.one" bounds="[0,0][10,10]"/><node content-desc="click video comment_icon" bounds="[600,900][700,1100]"/><node text="0" bounds="[650,1050][670,1080]"/>':stage==='empty'?emptyCommentPanel:`<node max-text-length="512" content-desc="click to comment now" text="${input||'ส่งอีโมจิเพื่อรับเซอร์ไพรซ์'}" bounds="[50,900][500,950]"/><node content-desc="send comment now" bounds="[600,900][700,950]"/>`+emoji.map((value,index)=>`<node content-desc="click emos now" clickable="true" bounds="[${index*80},800][${index*80+70},870]"/><node text="${value}" bounds="[${index*80+10},810][${index*80+60},860]"/>`).join(''),png:Buffer.alloc(0)}),tap:async(x:number)=>{
   tapCount++;
   if(stage==='video'){stage='editor';return;}
   if(stage==='empty'){stage='editor';return;}
   if(stage==='editor'){intentBeforeEmoji=!!fixture.store.db.prepare("SELECT 1 FROM android_engagement_comments WHERE state='PENDING'").get();input=emoji[Math.floor(x/80)]!;stage='emoji';return;}
   stage='sent';
  },back:async()=>{backs++;},type:async(_selector:string,text:string)=>{input=text;}} as unknown as AppiumSession;
  const publisher={copyPostId:async()=>({id:postId,url:'https://example.invalid'})} as unknown as AndroidPublisher;
  assert.equal(await commentEngagementPost(phone,publisher,target,postId,ledger,['กดสั่งได้เลย'],()=>{}),'uncertain');
  assert.equal(intentBeforeEmoji,true);assert.equal(stage,'sent');assert.equal(tapCount,3);assert.equal(backs,0);
  assert.throws(()=>ledger.beginComment(target.accountId,postId,'another'),/awaiting confirmation/);
 }finally{fixture.close();}
});

test('heart action verifies video account without copying share links and only double taps the mapped unliked screen once',async()=>{
 let state='like vide',taps=0,intents=0,copyCalls=0,obstructed=false,unsupported=false;
 const postId='yYPnLAskCgB13ZhRAAAAAA==';
 const phone={device:{serial:'phone1'},snapshot:async()=>({xml:unsupported?'<node text="unsupported screen" bounds="[0,0][720,1408]"/>':`<node text="@account.one" bounds="[0,0][10,10]"/><node bounds="[0,0][720,1408]" clickable="true"/><node resource-id="like btn" content-desc="${state}" bounds="[602,880][718,996]"/>${obstructed?'<node bounds="[300,650][400,750]" clickable="true"/>':''}`,png:Buffer.alloc(0)}),doubleTap:async()=>{taps++;state='unlike vide';}} as unknown as AppiumSession;
 const publisher={copyPostId:async()=>{copyCalls++;return {id:postId,url:'https://example.invalid'};}} as unknown as AndroidPublisher;
 const target={serial:'phone1',accountId:'account.one',channelId:'channel1'},expected=postId;
 const beforeTap=()=>{intents++;};
 assert.equal(await likeEngagementPost(phone,publisher,target,expected,()=>{},beforeTap),'liked');
 assert.equal(await likeEngagementPost(phone,publisher,target,expected,()=>{},beforeTap),'already-liked');
 assert.equal(taps,1);assert.equal(intents,1);assert.equal(copyCalls,0);
 state='like vide';obstructed=true;await assert.rejects(likeEngagementPost(phone,publisher,target,expected,()=>{},beforeTap),/obstructed/);assert.equal(taps,1);assert.equal(intents,1);
 obstructed=false;await assert.rejects(likeEngagementPost(phone,publisher,target,expected,()=>{},()=>{throw Error('intent failed');}),/intent failed/);assert.equal(taps,1);assert.equal(intents,1);
 unsupported=true;await assert.rejects(likeEngagementPost(phone,publisher,target,expected,()=>{},beforeTap),/account conflict/);assert.equal(taps,1);assert.equal(intents,1);assert.equal(copyCalls,0);
});

test('engagement opens the bound profile card and verifies account without copying share links',async()=>{
 let inVideo=false,taps=0,copyCalls=0;
 const copied='yYPnLAskCgB13ZhRAAAAAA==';
 const profile='<node text="ชื่อผู้ใช้: account.one" bounds="[0,0][10,10]"/><node content-desc="click video 0" bounds="[20,100][120,200]"/>';
 const video='<node text="@account.one" bounds="[0,0][10,10]"/><node content-desc="click video share icon" bounds="[600,1100][700,1200]"/>';
 const phone={device:{serial:'phone1'},snapshot:async()=>({xml:inVideo?video:profile,png:Buffer.alloc(0)}),tap:async()=>{taps++;inVideo=true;}} as unknown as AppiumSession;
 const publisher={videoProfile:async()=>{inVideo=false;},copyPostId:async()=>{copyCalls++;return {id:copied,url:'https://example.invalid'};}} as unknown as AndroidPublisher;
 const target={serial:'phone1',accountId:'account.one',channelId:'channel1'};
 assert.equal(await openEngagementPost(phone,publisher,target,0,copied,()=>{}),copied);
 const derived=await openEngagementPost(phone,publisher,target,0,null,()=>{});
 assert.match(derived,/^clip_0_[0-9a-f]{24}$/);
 assert.equal(copyCalls,0);
 const previousTaps=taps;await assert.rejects(openEngagementPost(phone,publisher,{...target,serial:'phone2'},0,null,()=>{}),/target conflict/);assert.equal(taps,previousTaps);
 await assert.rejects(openEngagementPost(phone,publisher,target,0,null,()=>{throw Error('yield');}),/yield/);assert.equal(taps,previousTaps);
});

test('opening a stalled profile card retries the same index once and rejects a different account immediately',async(context)=>{
 context.mock.timers.enable({apis:['setTimeout']});
 const target={serial:'phone1',accountId:'account.one',channelId:'channel1'};
 const profile='<node text="ชื่อผู้ใช้: account.one"/><node content-desc="click video 9" bounds="[20,100][120,200]"/>';
 const actions:Array<[number,number]>=[];
 let visits=0, tapped=true, owner=target.accountId;
 const phone={device:{serial:'phone1'},snapshot:async()=>({xml:!tapped?profile:visits<2?'<hierarchy/>':`<node text="@${owner}"/><node content-desc="click video share icon"/>`,png:Buffer.alloc(0)}),tap:async(x:number,y:number)=>{actions.push([x,y]);tapped=true;}} as unknown as AppiumSession;
 const publisher={videoProfile:async()=>{visits++;tapped=false;}} as unknown as AndroidPublisher;
 const result=assert.doesNotReject(async()=>assert.match(await openEngagementPost(phone,publisher,target,9,null,()=>{}),/^clip_9_/));
 for(let i=0;i<15;i++){await new Promise(resolve=>setImmediate(resolve));context.mock.timers.tick(300);}
 await result;
 assert.equal(visits,2);
 assert.equal(actions.length,2);
 owner='different.account';
 await assert.rejects(openEngagementPost(phone,publisher,target,9,null,()=>{}),/account conflict/);
 assert.equal(visits,3);
 assert.equal(actions.length,3);
});

test('uses the exact native card from the already verified profile without reopening its viewport',async()=>{
 const target={serial:'poco-fixture',accountId:'account.one',channelId:'channel1'};
 const profile='<node text="ชื่อผู้ใช้: account.one"/><node content-desc="click video 9" bounds="[0,410][239,727]" clickable="true"/>';
 const video='<node text="@account.one"/><node content-desc="click video share icon"/>';
 let opened=false;
 const phone={device:{serial:target.serial},snapshot:async()=>({xml:opened?video:profile,png:Buffer.alloc(0)}),
  click:async(selector:string)=>{assert.equal(selector,'//*[@content-desc="click video 9"]');opened=true;},
  tap:async()=>{assert.fail('the profile card must use its accessibility element');}} as unknown as AppiumSession;
 const publisher={videoProfile:async()=>{assert.fail('verified profile must retain its current viewport');}} as unknown as AndroidPublisher;
 assert.match(await openEngagementPost(phone,publisher,target,9,null,()=>{}),/^clip_9_/);
});

test('comment ledger accepts existing numeric and opaque Shopee post identities without folding token case', () => {
 const fixture = contentFixture();
 try {
  const ledger = new EngagementLedger(fixture.store);
  const token = postIdentity('https://sv.shopee.co.th/share-video/yYPnLAskCgB13ZhRAAAAAA==?c=share_web');
  const at = '2026-11-06T10:00:00.000Z';
  const comment = ledger.beginComment('account.one', token, 'ข้อความ', at);
  assert.equal(comment.postId, token);
  assert.throws(() => ledger.beginComment('ACCOUNT.ONE', token, 'ข้อความ', at), /already sent/);
  assert.doesNotThrow(() => ledger.beginComment('account.one', token.toLowerCase(), 'ข้อความ', at));
  assert.doesNotThrow(() => ledger.beginComment('account.one', postIdentity('https://shopee.co.th/video?contentId=12345'), 'ข้อความ', at));
  for (const invalid of ['', 'abc', '../other', 'bad token!']) {
   assert.throws(() => ledger.beginComment('account.one', invalid, 'ข้อความ', at));
  }
 } finally { fixture.close(); }
});

test('comment intent survives restart and blocks a second send until verified, including across Bangkok midnight', () => {
 const fixture = contentFixture();
 try {
  const ledger = new EngagementLedger(fixture.store);
  const intent = ledger.beginComment('Account.One', '123', 'ข้อความ', '2026-11-06T16:59:00.000Z');
  const restarted = new EngagementLedger(fixture.store);
  assert.throws(() => restarted.beginComment('account.one', '123', 'ข้อความอื่น', '2026-11-06T17:01:00.000Z'), /awaiting confirmation/);
  assert.throws(() => restarted.confirmComment(intent.id, 'account.one', '124', 'ข้อความ', '2026-11-06T17:02:00.000Z'), /mismatch/);
  assert.throws(() => restarted.confirmComment(intent.id, 'account.one', '123', 'ข้อความอื่น', '2026-11-06T17:02:00.000Z'), /mismatch/);
  assert.equal(restarted.confirmComment(intent.id, 'account.one', '123', 'ข้อความ', '2026-11-06T17:02:00.000Z').state, 'SENT');
  assert.throws(() => restarted.beginComment('account.one', '123', 'ข้อความอื่น', '2026-11-06T17:03:00.000Z'), /sent today/);
  assert.equal(restarted.beginComment('account.one', '123', 'ข้อความ', '2026-11-07T17:01:00.000Z').state, 'PENDING');
  assert.equal(restarted.beginComment('account.one', '456', 'ข้อความ', '2026-11-06T17:03:00.000Z').state, 'PENDING');
 } finally { fixture.close(); }
});

test('account ordering starts with the observed binding then descends without duplicates', () => {
 const bindings = [{accountId:'one',order:1}, {accountId:'two',order:2}, {accountId:'three',order:3}];
 assert.deepEqual(engagementChannelOrder(bindings, 'TWO').map(item => item.accountId), ['two','three','one']);
 assert.throws(() => engagementChannelOrder(bindings, 'unknown'), /not an eligible/);
 assert.throws(() => engagementChannelOrder([...bindings, bindings[0]!], 'one'), /Duplicate/);
});

test('cooldown windows use the sampled duration and preserve return time', () => {
 const start = '2026-11-06T10:00:00.000Z';
 const windows = engagementCooldownWindows(start, 180, '2026-11-06T10:03:00.000Z', 10000)!;
 assert.equal(windows.firstUntil, Date.parse(start) + 90000);
 assert.equal(windows.secondUntil, Date.parse(start) + 170000);
 assert.equal(engagementCooldownWindows(start, 0, start, 0), null);
 assert.equal(engagementCooldownWindows(start, 180, '2026-11-06T10:03:00.000Z', 100000), null);
});

test('scheduled dwell respects the remaining budget and refuses bad samples', () => {
 assert.equal(engagementDwellSeconds(60, 120, 80, (_min, max) => max), 80);
 assert.equal(engagementDwellSeconds(60, 120, 59), null);
 assert.equal(engagementDwellSeconds(60, 120, 0), null);
 assert.equal(engagementDwellSeconds(60, 120, -1), null);
 assert.equal(engagementDwellSeconds(60, 120, -13), null);
 assert.throws(() => engagementDwellSeconds(0, 120, 80), /Invalid engagement duration/);
 assert.throws(() => engagementDwellSeconds(60, 30, 80), /Invalid engagement duration/);
 assert.throws(() => engagementDwellSeconds(60, 120, Number.NaN), /Invalid engagement duration/);
 assert.throws(() => engagementDwellSeconds(60, 120, 80, () => 81), /Invalid engagement sample/);
});

test('confirmed sidecar comment evidence imports idempotently and reconciles a pending row without duplicate send', () => {
 const fixture = contentFixture();
 try {
  const ledger = new EngagementLedger(fixture.store);
  const sidecar = {
   id: '048e162a-3e3f-4b6e-93c2-fcb927cf9524',
   accountId: 'quantumbuyhub',
   postId: 'qIOhkxVKCgB13ZhRAAAAAA==',
   localDate: '2026-11-07',
   text: '💖 ถ้าเห็นในคลิปแล้วคิดว่าแบบนี้แหละ แตะพิกัดไปสั่งได้เลย',
   createdAt: '2026-11-07T06:41:47.256Z',
   confirmedAt: '2026-11-07T06:42:43.641Z',
  };
  const imported = ledger.importConfirmed(sidecar);
  assert.equal(imported.state, 'SENT');
  assert.equal(ledger.importConfirmed(sidecar).id, sidecar.id);
  assert.throws(() => ledger.beginComment('quantumbuyhub', sidecar.postId, 'อีกข้อความ', '2026-11-07T10:00:00.000Z'), /sent today/);
  const pending = ledger.beginComment('quickcartdeals', 'b0STkxVKCgC_aThRAAAAAA==', '🔥 กดดูในตะกร้าได้เลย', '2026-11-07T07:00:00.000Z');
  const reconciled = ledger.importConfirmed({id: pending.id, accountId: 'quickcartdeals', postId: pending.postId, localDate: '2026-11-07', text: pending.text, createdAt: pending.createdAt, confirmedAt: '2026-11-07T07:01:00.000Z'});
  assert.equal(reconciled.state, 'SENT');
  assert.throws(() => ledger.importConfirmed({...sidecar, text: 'ข้อความไม่ตรง'}), /mismatch/);
 } finally { fixture.close(); }
});

test('basket and coordinate CTAs require a visible product link on the video screen', async () => {
 assert.equal(hasEngagementProductLink(nodes('<node text="@account.one"/><node content-desc="click video comment_icon"/>')), false);
 assert.equal(hasEngagementProductLink(nodes('<node text="@account.one"/><node resource-id="anchor button" content-desc="click video product icon"/>')), true);
 assert.equal(hasEngagementProductLink(nodes('<node text="@account.one"/><node resource-id="product tip panel"/>')), true);
 const fixture = contentFixture();
 try {
  const ledger = new EngagementLedger(fixture.store), target = {serial: 'phone1', accountId: 'account.one', channelId: 'channel1'}, postId = 'yYPnLAskCgB13ZhRAAAAAA==';
  let stage = 'video', input = '', taps = 0, backs = 0, linked = false;
  const emoji = ['😍', '👍', '🔥', '🙏', '💖', '😘', '😄', '👌'];
  const videoXml = () => `<node text="@account.one" bounds="[0,0][10,10]"/>${linked ? '<node resource-id="anchor button" content-desc="click video product icon" bounds="[24,1148][634,1212]"/>' : ''}<node content-desc="click video comment_icon" bounds="[600,900][700,1100]"/><node text="0" bounds="[650,1050][670,1080]"/>`;
  const phone = {device: {serial: 'phone1'}, snapshot: async () => ({xml: stage === 'video' ? videoXml() : stage === 'empty' ? emptyCommentPanel : stage === 'sent' ? commentPanel('account.one', input, 'ตอนนี้') : `<node max-text-length="512" content-desc="click to comment now" text="${input || 'ส่งอีโมจิเพื่อรับเซอร์ไพรซ์'}" bounds="[50,900][500,950]"/><node content-desc="send comment now" bounds="[600,900][700,950]"/>` + emoji.map((value, index) => `<node content-desc="click emos now" clickable="true" bounds="[${index * 80},800][${index * 80 + 70},870]"/><node text="${xmlEmoji(value)}" bounds="[${index * 80 + 10},810][${index * 80 + 60},860]"/>`).join(''), png: Buffer.alloc(0)}), tap: async (x: number) => {
   taps++;
   if (stage === 'video') { stage = 'editor'; return; }
   if (stage === 'empty') { stage = 'editor'; return; }
   if (stage === 'editor') { input = emoji[Math.floor(x / 80)]!; stage = 'emoji'; return; }
   stage = 'sent';
  }, back: async () => { if (++backs === 2) stage = 'empty'; }, type: async (_selector: string, text: string) => { input = text; }} as unknown as AppiumSession;
  const publisher = {copyPostId: async () => ({id: postId, url: 'https://example.invalid'})} as unknown as AndroidPublisher;
  assert.equal(await commentEngagementPost(phone, publisher, target, postId, ledger, ['สนใจกดตะกร้าได้เลย', 'แตะพิกัดในคลิปได้เลย'], () => {}), 'skipped');
  assert.equal(taps, 0);
  assert.equal(await commentEngagementPost(phone, publisher, target, postId, ledger, ['สนใจกดตะกร้าได้เลย', 'แตะพิกัดในคลิปได้เลย', 'ของจริงดูดีมาก'], () => {}), 'confirmed');
  assert.match(input, /ของจริงดูดีมาก$/);
  stage = 'video'; input = ''; taps = 0; backs = 0; linked = true;
  const secondPostId = 'qIOhkxVKCgB13ZhRAAAAAA==';
  const secondPublisher = {copyPostId: async () => ({id: secondPostId, url: 'https://example.invalid'})} as unknown as AndroidPublisher;
  assert.equal(await commentEngagementPost(phone, secondPublisher, target, secondPostId, ledger, ['สนใจกดตะกร้าได้เลย'], () => {}), 'confirmed');
  assert.match(input, /สนใจกดตะกร้าได้เลย$/);
 } finally { fixture.close(); }
});

test('openEngagementPost scrolls up from a scrolled video profile to reach cardIndex 0 and scrolls down when a card is clipped', async () => {
 const target = {serial: 'phone1', accountId: 'account.one', channelId: 'channel1'}, postId = 'yYPnLAskCgB13ZhRAAAAAA==';
 const scrolledProfile = '<node content-desc="click to get back" bounds="[24,84][72,132]"/><node text="account.one" bounds="[229,90][490,134]"/><node content-desc="click to share" bounds="[576,84][624,132]"/><node content-desc="click to see more options" bounds="[648,84][696,132]"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 9" bounds="[0,255][238,573]" clickable="true"/>';
 const clippedProfile = '<node text="ชื่อผู้ใช้: account.one"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 0" bounds="[0,718][239,1035]" clickable="true"/><node content-desc="click video 1" bounds="[0,1492][239,1506]" clickable="true"/>';
 const topProfile = '<node text="ชื่อผู้ใช้: account.one"/><node content-desc="click to post video" bounds="[244,1380][476,1468]"/><node content-desc="click video 0" bounds="[0,100][200,400]" clickable="true"/><node content-desc="click video 1" bounds="[241,100][441,400]" clickable="true"/>';
 const videoScreen = '<node text="@account.one"/><node content-desc="click video share icon"/>';
 let stage: 'scrolled' | 'clipped' | 'top' | 'video' = 'scrolled';
 const directions: string[] = [];
 const phone = {
  device: {serial: 'phone1'},
  snapshot: async () => ({xml: stage === 'scrolled' ? scrolledProfile : stage === 'clipped' ? clippedProfile : stage === 'top' ? topProfile : videoScreen, png: Buffer.alloc(0)}),
  scroll: async (direction: 'up' | 'down') => { directions.push(direction); stage = 'top'; return true; },
  tap: async () => { stage = 'video'; },
 } as unknown as AppiumSession;
 let copyCalls = 0;
 const publisher = {videoProfile: async () => {}, copyPostId: async () => { copyCalls++; return {id: postId, url: 'https://example.invalid'}; }} as unknown as AndroidPublisher;
 assert.match(await openEngagementPost(phone, publisher, target, 0, null, () => {}), /^clip_0_[0-9a-f]{24}$/);
 assert.deepEqual(directions, ['up']);
 stage = 'clipped';
 assert.match(await openEngagementPost(phone, publisher, target, 1, null, () => {}), /^clip_1_[0-9a-f]{24}$/);
 assert.deepEqual(directions, ['up', 'down']);
 assert.equal(copyCalls, 0);
});

