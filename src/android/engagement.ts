import {createHash, randomInt, randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {ContentStore} from '../content/database.js';
import {bangkokDate} from '../core/use-events.js';
import {accountUsername, validTime} from './contracts.js';
import {postIdentity} from './post-identity.js';
import type {AppiumSession} from './appium.js';
import type {DeviceBinding} from '../content/delivery.js';
import {isVideoAccountProfile,scrolledVideoProfileUsername} from './accounts.js';
import {oneNode,requireSafeScreen,tapNode,type ScreenNode} from './screen.js';
import {postCardPoint,type AndroidPublisher} from './publisher.js';

const postIdSchema = z.string().refine(id => {
 try {
  const url = /^\d+$/.test(id)
   ? 'https://shopee.co.th/video?contentId=' + id
   : 'https://sv.shopee.co.th/share-video/' + encodeURIComponent(id);
  return postIdentity(url) === id;
 } catch {
  return false;
 }
});
const commentSchema = z.string().trim().min(1).max(2000);

function videoContentSignature(screen:ScreenNode[],accountId:string):string {
 const ignored=new Set(['@'+accountId,'ค้นหา','อื่นๆ','ซื้อเลย','เพิ่มคอมเมนต์...','ช้อปปี้ถูกชัวร์','ครีเอเตอร์เพิ่มป้ายกำกับ AI']);
 return screen
  .filter(node=>['video caption content','click video product icon','click video product card buynow'].includes(node.description)||node.id==='anchor button'||node.id==='product tip panel'||(node.text.trim().length>0&&!ignored.has(node.text.trim())&&!/^\d+$/.test(node.text.trim())))
  .map(node=>`${node.id}:${node.description}:${node.text.trim()}`)
  .join('|');
}

export function engagementClipId(screen:ScreenNode[],accountId:string,cardIndex:number):string {
 const account=accountUsername.parse(accountId).toLowerCase();
 const digest=createHash('sha256').update(`${account}:${cardIndex}:${videoContentSignature(screen,accountId)}`).digest('hex').slice(0,24);
 return postIdSchema.parse(`clip_${cardIndex}_${digest}`);
}

/** Opens one profile card and proves its video account without tapping Share or copying links. */
export async function openEngagementPost(phone:AppiumSession,publisher:AndroidPublisher,target:DeviceBinding,cardIndex:number,expectedPostId:string|null,check:()=>void):Promise<string>{
 if(phone.device.serial!==target.serial||!Number.isSafeInteger(cardIndex)||cardIndex<0)throw Error('Engagement target conflict');
 if(expectedPostId!==null)postIdSchema.parse(expectedPostId);
 try{
  return await openProfileCard(phone,publisher,target,cardIndex,expectedPostId,check);
 }catch(error){
  if(!(error instanceof EngagementClipOpenTimeout))throw error;
  check();
  if(!error.onProfile&&typeof phone.back==='function'){await phone.back();check();}
  return openProfileCard(phone,publisher,target,cardIndex,expectedPostId,check,true);
 }
}

export class EngagementClipOpenTimeout extends Error {
 constructor(readonly onProfile:boolean,accountId:string,cardIndex:number){
  super(`เปิดคลิปที่ ${cardIndex+1} ของ @${accountId} ไม่สำเร็จหลังตรวจหน้าจอ`);
 }
}

async function openProfileCard(phone:AppiumSession,publisher:AndroidPublisher,target:DeviceBinding,cardIndex:number,expectedPostId:string|null,check:()=>void,retry=false):Promise<string>{
 check();
 let profile=await readOpeningScreen(phone);
 if(retry||!isVideoAccountProfile(profile,target.accountId)){
  await publisher.videoProfile(phone,target);check();
  profile=requireSafeScreen(await phone.snapshot());
 }
 const readyCard=(nodes:ScreenNode[])=>{
  const match=nodes.filter(node=>node.description==='click video '+cardIndex);
  if(match.length!==1)return null;
  try{return {card:match[0]!,point:postCardPoint(nodes,match[0]!)};}catch{return null;}
 };
 if(!isVideoAccountProfile(profile,target.accountId))throw Error('Engagement account profile conflict');
 for(let step=0;step<20&&!readyCard(profile);step++){
  const indices=profile.filter(node=>/^click video \d+$/.test(node.description)).map(node=>Number(node.description.slice('click video '.length)));
  if(!indices.length){if(step<10&&!profile.some(node=>['ไม่มีโพสต์','ยังไม่มีวิดีโอ','No posts yet'].includes(node.text))){await new Promise(resolve=>setTimeout(resolve,400));profile=requireSafeScreen(await phone.snapshot());continue;}break;}if(indices.some(value=>!Number.isSafeInteger(value))||new Set(indices).size!==indices.length||typeof phone.scroll!=='function')break;
  const targetNode=profile.find(node=>node.description==='click video '+cardIndex);
  const top=Number(targetNode?.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.[2]??0);
  const direction=targetNode?(top<300?'up':'down'):(cardIndex<Math.min(...indices)?'up':'down');
  check();await phone.scroll(direction);check();
  profile=requireSafeScreen(await phone.snapshot());
  if(!isVideoAccountProfile(profile,target.accountId))throw Error('Engagement account profile conflict');
 }
 const card=oneNode(profile,node=>node.description==='click video '+cardIndex);
 let point=postCardPoint(profile,card);
 if(retry&&point[1]<300&&typeof phone.scroll==='function'){
  check();await phone.scroll('up');check();
  const moved=requireSafeScreen(await phone.snapshot());
  if(!isVideoAccountProfile(moved,target.accountId))throw Error('Engagement account profile conflict');
  const visible=readyCard(moved);
  if(!visible)throw new EngagementClipOpenTimeout(true,target.accountId,cardIndex);
  point=visible.point;
 }
 // The native element stays bound to the card when sticky profile controls cover its center.
 check();
 if(typeof phone.click==='function')await phone.click(`//*[@content-desc="click video ${cardIndex}"]`);
 else await phone.tap(...point);
 let current:ScreenNode[]=[];
 let verified=false;
 for(let attempt=0;attempt<12;attempt++){
  check();current=await readOpeningScreen(phone);
  const profileName=current.find(node=>node.text.startsWith('ชื่อผู้ใช้: '))?.text.slice('ชื่อผู้ใช้: '.length).trim()??scrolledVideoProfileUsername(current);
  if(profileName&&profileName!==target.accountId)throw Error('Engagement account profile conflict');
  if(current.some(node=>node.description==='click video share icon'||node.description==='click video comment_icon')){
   if(current.some(node=>node.text==='@'+target.accountId)){verified=true;break;}
   if(current.some(node=>/^@[a-z0-9_.-]+$/i.test(node.text)))throw Error('Engagement video account conflict');
  }
  if(attempt<11)await new Promise(resolve=>setTimeout(resolve,300));
 }
 if(!verified)throw new EngagementClipOpenTimeout(isVideoAccountProfile(current,target.accountId),target.accountId,cardIndex);
 return expectedPostId!==null?postIdSchema.parse(expectedPostId):engagementClipId(current,target.accountId,cardIndex);
}

async function readOpeningScreen(phone:AppiumSession):Promise<ScreenNode[]>{
 const snapshot=await phone.snapshot();
 try{return requireSafeScreen(snapshot);}catch(error){
  if(!(error instanceof Error)||error.message!=='Phone screen hierarchy unavailable')throw error;
  return [];
 }
}

/** Verify the video account before changing a heart, then require its new state. */
export async function likeEngagementPost(phone:AppiumSession,_publisher:AndroidPublisher,target:DeviceBinding,postId:string,check:()=>void,beforeTap:()=>void):Promise<'liked'|'already-liked'>{
 if(phone.device.serial!==target.serial)throw Error('Engagement target conflict');
 postIdSchema.parse(postId);
 check();const screen=requireSafeScreen(await phone.snapshot());
 if(!screen.some(node=>node.text==='@'+target.accountId))throw Error('Engagement video account conflict');
 const heart=oneNode(screen,node=>node.id==='like btn');
 if(heart.description==='unlike vide')return 'already-liked';
 if(heart.description!=='like vide'||heart.bounds!=='[602,880][718,996]')throw Error('Engagement heart state unmapped');
 oneNode(screen,node=>node.bounds==='[0,0][720,1408]'&&node.clickable==='true'&&!node.id&&!node.description);
 const obstruction=screen.some(node=>{
  if(node.clickable!=='true'||node.bounds==='[0,0][720,1408]')return false;
  const match=node.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  return !!match&&Number(match[1])<=360&&Number(match[3])>=360&&Number(match[2])<=700&&Number(match[4])>=700;
 });
 if(obstruction)throw Error('Engagement video tap is obstructed');
 check();beforeTap();await phone.doubleTap(360,700);
 for(let attempt=0;attempt<12;attempt++){
  check();const current=requireSafeScreen(await phone.snapshot());
  if(!current.some(node=>node.text==='@'+target.accountId))throw Error('Engagement video account changed');
  if(oneNode(current,node=>node.id==='like btn').description==='unlike vide')return 'liked';
  if(attempt<11)await new Promise(resolve=>setTimeout(resolve,300));
 }
 throw Error('Engagement heart result is uncertain');
}

function containsNode(parent:ScreenNode,child:ScreenNode):boolean {
 const parse=(node:ScreenNode)=>node.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
 const a=parse(parent),b=parse(child);
 return !!a&&!!b&&b[0]!>=a[0]!&&b[1]!>=a[1]!&&b[2]!<=a[2]!&&b[3]!<=a[3]!;
}

type VisibleComment={accountId:string;texts:string[]};

function visibleComments(screen:ScreenNode[]):VisibleComment[]|null {
 const headings=screen.filter(node=>node.description==='show the sum of comments');
 if(headings.length!==1)return null;
 const count=headings[0]!.text.match(/^(\d+)\s+Comments?$/i);
 if(!count)return null;
 if(Number(count[1])===0){if(!screen.some(node=>node.text==='มาคอมเมนต์วิดีโอของฉันสิ'))return null;}
 else if(!screen.some(node=>node.text==='ไม่มีคอมเมนต์อื่น'))return null;
 const avatars=screen.filter(node=>node.description==='click comment avatar').map(node=>{
  const bounds=node.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  return bounds?{top:Number(bounds[2]),bottom:Number(bounds[4])}:null;
 });
 if(avatars.some(avatar=>avatar===null)||avatars.length!==Number(count[1])+1)return null;
 const rows=avatars.filter((avatar):avatar is {top:number;bottom:number}=>avatar!==null).sort((a,b)=>a.top-b.top);
 const result:VisibleComment[]=[];
 for(let index=1;index<rows.length;index++){
  const row=rows[index]!,end=rows[index+1]?.top??Number.POSITIVE_INFINITY;
  const texts=screen.flatMap(node=>{
   const bounds=node.bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
   return bounds&&node.text? [{node,left:Number(bounds[1]),top:Number(bounds[2])}]:[];
  }).filter(item=>item.left>=100&&item.top>=row.top&&item.top<end);
  const names=texts.filter(item=>item.top<=row.top+20&&/^[A-Za-z0-9_.-]{1,100}$/.test(item.node.text));
  if(names.length!==1)return null;
  result.push({accountId:names[0]!.node.text.toLowerCase(),texts:texts.map(item=>item.node.text)});
 }
 return result;
}

/** Only a fully visible, explicitly terminated comment list can establish prior daily activity. */
export function engagementCommentHistory(screen:ScreenNode[],accountId:string,at:string):'clear'|'today'|'unknown' {
 const account=accountUsername.parse(accountId).toLowerCase(),now=validTime(at),today=bangkokDate(at);
 const rows=visibleComments(screen);if(!rows)return 'unknown';
 for(const row of rows){
  if(row.accountId!==account)return 'unknown';
  const times=row.texts.map(text=>text.match(/^(\d+)\s*(วินาที|นาที|ชั่วโมง|วัน)ที่แล้ว$/)).filter((value):value is RegExpMatchArray=>!!value);
  const immediate=row.texts.filter(text=>text==='ตอนนี้').length;
  if(immediate){
   if(immediate!==1||times.length)return 'unknown';
   const midnight=Date.parse(today+'T00:00:00+07:00');
   return now-midnight>=60000?'today':'unknown';
  }
  if(times.length!==1)return 'unknown';
  const countAgo=Number(times[0]![1]),unit=times[0]![2],unitMs=unit==='วินาที'?1000:unit==='นาที'?60000:unit==='ชั่วโมง'?3600000:86400000;
  if(!Number.isSafeInteger(countAgo)||countAgo>365000)return 'unknown';
  const latest=bangkokDate(new Date(now-countAgo*unitMs).toISOString()),earliest=bangkokDate(new Date(now-(countAgo+1)*unitMs).toISOString());
  if(latest===today&&earliest===today)return 'today';
  if(latest===today||earliest===today)return 'unknown';
 }
 return 'clear';
}

export function hasEngagementProductLink(screen:ScreenNode[]):boolean {
 return screen.some(node=>node.description==='click video product icon'||node.description==='click video product card buynow'||node.id==='anchor button'||node.id==='product tip panel');
}

export function videoCommentCount(screen:ScreenNode[]):number|null {
 const button=screen.find(node=>node.description==='click video comment_icon');
 if(!button)return null;
 const counters=screen.filter(node=>containsNode(button,node)&&/^\d+$/.test(node.text));
 if(counters.length!==1)return null;
 const count=Number(counters[0]!.text);
 return Number.isSafeInteger(count)&&count>=0?count:null;
}

/** Keep an unconfirmed result fenced until the provider's comment evidence can be inspected. */
export async function commentEngagementPost(phone:AppiumSession,_publisher:AndroidPublisher,target:DeviceBinding,postId:string,ledger:EngagementLedger,comments:string[],check:()=>void):Promise<'confirmed'|'skipped'|'uncertain'>{
 if(phone.device.serial!==target.serial||!comments.length)throw Error('Engagement comment target or messages unavailable');
 postIdSchema.parse(postId);
 check();let snapshot=await phone.snapshot(),screen=requireSafeScreen(snapshot);
 if(!screen.some(node=>node.text==='@'+target.accountId))throw Error('Engagement video account conflict');
 const eligibleComments=hasEngagementProductLink(screen)?comments:comments.filter(line=>!/ตะกร้า|พิกัด/.test(line));
 if(!eligibleComments.length)return 'skipped';
 const button=oneNode(screen,node=>node.description==='click video comment_icon');
 const counters=screen.filter(node=>containsNode(button,node)&&/^\d+$/.test(node.text));
 if(counters.length!==1)return 'skipped';
 const priorCount=Number(counters[0]!.text);
 if(!Number.isSafeInteger(priorCount)||priorCount<0)return 'skipped';
 check();await tapNode(phone,button);check();
 for(let attempt=0;attempt<12;attempt++){
  snapshot=await phone.snapshot();screen=requireSafeScreen(snapshot);
  if(screen.some(node=>node.description==='click to comment now'||(priorCount>0||attempt>=3)&&['show the sum of comments','click to add a comment'].includes(node.description)))break;
  if(attempt<11)await new Promise(resolve=>setTimeout(resolve,250));
 }
 const priorComments=visibleComments(screen)??[];
 if(!screen.some(node=>node.description==='click to comment now')){
  const openEditor=screen.find(node=>node.description==='click to add a comment');
  if(!openEditor)return 'skipped';
  check();await tapNode(phone,openEditor);check();
  for(let attempt=0;attempt<12;attempt++){
   snapshot=await phone.snapshot();screen=requireSafeScreen(snapshot);
   if(screen.some(node=>node.description==='click to comment now'))break;
   if(attempt<11)await new Promise(resolve=>setTimeout(resolve,250));
  }
 }
 for(let attempt=0;attempt<8;attempt++){
  if(screen.some(node=>node.description==='click to comment now')&&screen.filter(node=>node.description==='click emos now'&&node.clickable==='true').length===8)break;
  if(attempt<7){await new Promise(resolve=>setTimeout(resolve,250));snapshot=await phone.snapshot();screen=requireSafeScreen(snapshot);}
 }
 oneNode(screen,node=>node.description==='click to comment now');
 const editorTags=[...snapshot.xml.matchAll(/<[^!?/][^>]*>/g)].map(match=>match[0]).filter(tag=>/\bcontent-desc=(["'])click to comment now\1/.test(tag));
 if(editorTags.length!==1)throw Error('Engagement comment input unavailable');
 const limitMatch=editorTags[0]!.match(/\bmax-text-length=(["'])(\d+)\1/),limit=limitMatch?Number(limitMatch[2]):512;
 if(!Number.isSafeInteger(limit)||limit<1)throw Error('Engagement comment length limit unavailable');
 const choices=screen.filter(node=>node.description==='click emos now'&&node.clickable==='true');
 if(choices.length!==8)throw Error('Engagement emoji controls unmapped');
 const choice=choices[randomInt(choices.length)]!;
 const emoji=oneNode(screen,node=>containsNode(choice,node)&&/\p{Extended_Pictographic}/u.test(node.text)).text;
 const message=commentSchema.parse(eligibleComments[randomInt(eligibleComments.length)]!);
 const text=emoji+' '+message;
 if(text.length>Math.min(2000,limit))throw Error('Comment and emoji exceed phone input length');
 if(priorComments.some(comment=>comment.accountId===target.accountId.toLowerCase()&&comment.texts.some(value=>value.trim()===text)))return 'skipped';
 let intent:EngagementComment;
 try{intent=ledger.beginComment(target.accountId,postId,text,new Date().toISOString(),true);}catch(error){if(error instanceof Error&&error.message==='Comment already sent today or awaiting confirmation')return 'skipped';throw error;}
 let sendTapped=false;
 try{
  check();await tapNode(phone,choice);check();
  for(let attempt=0;attempt<8;attempt++){
   screen=requireSafeScreen(await phone.snapshot());
   const currentText=screen.find(node=>node.description==='click to comment now')?.text??'';
   if(currentText===emoji||currentText.endsWith(emoji))break;
   if(attempt===2&&['','เพิ่มคอมเมนต์...','ส่งอีโมจิเพื่อรับเซอร์ไพรซ์'].includes(currentText)){
    const retryChoice=screen.filter(node=>node.description==='click emos now'&&node.clickable==='true').find(node=>screen.some(child=>containsNode(node,child)&&child.text===emoji));
    if(retryChoice){check();await tapNode(phone,retryChoice);check();}
   }
   if(attempt<7)await new Promise(resolve=>setTimeout(resolve,250));
  }
  check();await phone.type('//*[@content-desc="click to comment now"]',text);check();
  let textPlaced=false;
  for(let attempt=0;attempt<8;attempt++){
   screen=requireSafeScreen(await phone.snapshot());
   const currentText=screen.find(node=>node.description==='click to comment now')?.text??'';
   if(currentText===text){textPlaced=true;break;}
   if(attempt===3&&currentText!==text){check();await phone.type('//*[@content-desc="click to comment now"]',text);check();}
   if(attempt<7)await new Promise(resolve=>setTimeout(resolve,250));
  }
  if(!textPlaced){
   ledger.cancelPendingComment(intent.id);
   return 'skipped';
  }
  const send=oneNode(screen,node=>node.description==='send comment now');
  check();ledger.markCommentSend(intent.id);sendTapped=true;await tapNode(phone,send);
 }catch(error){
  if(!sendTapped)ledger.cancelPendingComment(intent.id);
  throw error;
 }
 for(let attempt=0;attempt<12;attempt++){
  check();screen=requireSafeScreen(await phone.snapshot());
  const observed=visibleComments(screen);
  const currentButton=screen.find(node=>node.description==='click video comment_icon');
  const currentCounters=currentButton?screen.filter(node=>containsNode(currentButton,node)&&/^\d+$/.test(node.text)):[];
  const countIncreased=!screen.some(node=>node.description==='click to comment now')&&currentCounters.length===1&&Number(currentCounters[0]!.text)>=priorCount+1;
  const listed=!screen.some(node=>node.description==='click to comment now')&&screen.some(node=>node.description==='show the sum of comments')&&screen.some(node=>node.text.trim()===text||node.text.includes(message));
  if(listed||countIncreased||(observed&&observed.length>=priorCount+1&&observed.some(comment=>comment.accountId===target.accountId.toLowerCase()&&comment.texts.some(value=>value.trim()===text)))){
   ledger.confirmComment(intent.id,target.accountId,postId,text);return 'confirmed';
  }
  if(attempt<11)await new Promise(resolve=>setTimeout(resolve,300));
 }
 return 'uncertain';
}

export interface EngagementComment {
 id: string;
 accountId: string;
 postId: string;
 localDate: string;
 text: string;
 state: 'PENDING' | 'SENT';
 createdAt: string;
 confirmedAt: string | null;
 draft?: boolean;
}

/** Persist the intent before the external send; pending intents survive restarts and day changes. */
export class EngagementLedger {
 constructor(private readonly store: ContentStore) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS android_engagement_comments (
   id TEXT PRIMARY KEY,
   account_id TEXT NOT NULL,
   post_id TEXT NOT NULL,
   local_date TEXT NOT NULL,
   state TEXT NOT NULL CHECK(state IN ('PENDING','SENT')),
   json TEXT NOT NULL,
   UNIQUE(account_id, post_id, local_date)
  );
  CREATE INDEX IF NOT EXISTS android_engagement_pending ON android_engagement_comments(account_id, post_id, state);`);
 }

 cancelPendingComment(id: string): void {
  this.store.db.prepare("DELETE FROM android_engagement_comments WHERE id=? AND state='PENDING'").run(id);
 }

 markCommentSend(id: string): void {
  this.store.db.prepare("UPDATE android_engagement_comments SET json=json_remove(json,'$.draft') WHERE id=? AND state='PENDING'").run(id);
 }

 resolvePendingForPost(accountId: string, postId: string, confirmed: boolean, at = new Date().toISOString()): void {
  const account = accountUsername.parse(accountId).toLowerCase();
  const post = postIdSchema.parse(postId);
  const row = this.store.db.prepare("SELECT id,json FROM android_engagement_comments WHERE account_id=? AND post_id=? AND state='PENDING' LIMIT 1").get(account, post) as {id: string; json: string} | undefined;
  if (!row) return;
  if (!confirmed) {
   this.cancelPendingComment(row.id);
   return;
  }
  const comment = JSON.parse(row.json) as EngagementComment;
  this.confirmComment(row.id, account, post, comment.text, at);
 }

 beginComment(accountId: string, postId: string, text: string, at = new Date().toISOString(), draft = false): EngagementComment {
  const account = accountUsername.parse(accountId).toLowerCase();
  const post = postIdSchema.parse(postId);
  const message = commentSchema.parse(text);
  validTime(at);
  return this.store.db.transaction(() => {
   const day = bangkokDate(at);
   if (this.store.db.prepare("SELECT 1 FROM android_engagement_comments WHERE account_id=? AND post_id=? AND (state='PENDING' OR local_date=? OR date(json_extract(json,'$.confirmedAt'),'+7 hours')=?) LIMIT 1").get(account, post, day, day)) {
    throw Error('Comment already sent today or awaiting confirmation');
   }
   const comment: EngagementComment = {id: randomUUID(), accountId: account, postId: post, localDate: bangkokDate(at), text: message, state: 'PENDING', createdAt: at, confirmedAt: null, ...(draft ? {draft: true} : {})};
   this.store.db.prepare('INSERT INTO android_engagement_comments VALUES(?,?,?,?,?,?)').run(comment.id, account, post, comment.localDate, comment.state, JSON.stringify(comment));
   return comment;
  }).immediate();
 }

 confirmComment(id: string, accountId: string, postId: string, observedText: string, at = new Date().toISOString()): EngagementComment {
  validTime(at);
  const account = accountUsername.parse(accountId).toLowerCase();
  const post = postIdSchema.parse(postId);
  return this.store.db.transaction(() => {
   const row = this.store.db.prepare('SELECT json FROM android_engagement_comments WHERE id=?').get(id) as {json: string} | undefined;
   if (!row) throw Error('Comment intent not found');
   const comment = JSON.parse(row.json) as EngagementComment;
   if (comment.accountId !== account || comment.postId !== post || comment.text !== observedText || validTime(at) < validTime(comment.createdAt)) throw Error('Comment evidence mismatch');
   if (comment.state === 'SENT') return comment;
   const {draft: _draft, ...rest} = comment;
   const confirmed: EngagementComment = {...rest, state: 'SENT', confirmedAt: at};
   this.store.db.prepare("UPDATE android_engagement_comments SET state='SENT',json=? WHERE id=? AND state='PENDING'").run(JSON.stringify(confirmed), id);
   return confirmed;
  }).immediate();
 }

 importConfirmed(evidence: {id: string; accountId: string; postId: string; localDate: string; text: string; createdAt: string; confirmedAt: string}): EngagementComment {
  const id = z.uuid().parse(evidence.id), account = accountUsername.parse(evidence.accountId).toLowerCase(), post = postIdSchema.parse(evidence.postId), message = commentSchema.parse(evidence.text);
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(evidence.localDate);
  if (validTime(evidence.confirmedAt) < validTime(evidence.createdAt) || bangkokDate(evidence.createdAt) !== day || bangkokDate(evidence.confirmedAt) !== day) throw Error('Comment evidence mismatch');
  return this.store.db.transaction(() => {
   const existing = this.store.db.prepare('SELECT id,json FROM android_engagement_comments WHERE id=? OR (account_id=? AND post_id=? AND local_date=?)').get(id, account, post, day) as {id: string; json: string} | undefined;
   if (existing) {
    const prior = JSON.parse(existing.json) as EngagementComment;
    if (prior.accountId !== account || prior.postId !== post || prior.localDate !== day || prior.text !== message) throw Error('Comment evidence mismatch');
    if (prior.state === 'SENT') return prior;
    const reconciled: EngagementComment = {...prior, state: 'SENT', confirmedAt: evidence.confirmedAt};
    this.store.db.prepare("UPDATE android_engagement_comments SET state='SENT',json=? WHERE id=?").run(JSON.stringify(reconciled), existing.id);
    return reconciled;
   }
   const confirmed: EngagementComment = {id, accountId: account, postId: post, localDate: day, text: message, state: 'SENT', createdAt: evidence.createdAt, confirmedAt: evidence.confirmedAt};
   this.store.db.prepare('INSERT INTO android_engagement_comments VALUES(?,?,?,?,?,?)').run(confirmed.id, account, post, day, 'SENT', JSON.stringify(confirmed));
   return confirmed;
  }).immediate();
 }
}

export function engagementChannelOrder<T extends {accountId: string; order: number}>(bindings: T[], activeAccount: string): T[] {
 const account = accountUsername.parse(activeAccount).toLowerCase();
 const ordered = [...bindings].sort((a, b) => b.order - a.order);
 if (ordered.some(binding => !Number.isSafeInteger(binding.order) || binding.order < 1)) throw Error('Invalid channel order');
 const identities = ordered.map(binding => accountUsername.parse(binding.accountId).toLowerCase());
 if (new Set(identities).size !== identities.length || new Set(ordered.map(binding => binding.order)).size !== ordered.length) throw Error('Duplicate channel binding');
 const active = identities.indexOf(account);
 if (active < 0) throw Error('Active account is not an eligible binding');
 return [ordered[active]!, ...ordered.filter((_, index) => index !== active)];
}

/** Return fixed wall-clock boundaries, including time spent entering and leaving clips. */
export function engagementCooldownWindows(sentAt: string, cooldownSeconds: number, nextEligibleAt: string, returnReserveMs: number): {firstUntil: number; secondUntil: number} | null {
 const started = validTime(sentAt);
 const eligible = validTime(nextEligibleAt);
 if (!Number.isSafeInteger(cooldownSeconds) || cooldownSeconds < 0 || !Number.isSafeInteger(returnReserveMs) || returnReserveMs < 0) throw Error('Invalid cooldown budget');
 if (cooldownSeconds === 0) return null;
 const end = Math.min(started + cooldownSeconds * 1000, eligible);
 const firstUntil = started + Math.floor((end - started) / 2);
 const secondUntil = end - returnReserveMs;
 if (firstUntil <= started || secondUntil <= firstUntil) return null;
 return {firstUntil, secondUntil};
}

export function engagementDwellSeconds(min: number, max: number, remainingSeconds: number, sample = (low: number, high: number) => randomInt(low, high + 1)): number | null {
 if (![min, max, remainingSeconds].every(Number.isSafeInteger) || min < 1 || max < min) throw Error('Invalid engagement duration');
 const upper = Math.min(max, remainingSeconds);
 if (upper < min) return null;
 const seconds = sample(min, upper);
 if (!Number.isSafeInteger(seconds) || seconds < min || seconds > upper) throw Error('Invalid engagement sample');
 return seconds;
}
