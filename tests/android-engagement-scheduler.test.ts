import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {seedCapabilities} from './helpers/android-capability-fixture.js';
import {AndroidQueue} from '../src/android/queue.js';
import {DEFAULT_ANDROID_POLICY} from '../src/android/contracts.js';
import {DEFAULT_ENGAGEMENT_POLICY,writeEngagementPolicy} from '../src/android/engagement-policy.js';
import {acknowledgeEngagementUnknown,dailyUploadCompletion,engagementCycleDate,engagementWindow,EngagementSchedule,uploadNeedsPhone} from '../src/android/engagement-scheduler.js';
import type {PublicationReceipt,SubmissionReceipt} from '../src/content/delivery.js';
import {dailyProductSetPlan,freezeDailyProductSetCarryover} from '../src/content/daily-product-set-plan.js';

function fixture(){
 const f=contentFixture(),queue=new AndroidQueue(f.store,()=>180),serial='SCHEDULER_PHONE';
 queue.putDevice(0,{serial,name:'fixture',systemPort:8261,paused:false});
 const channels=f.store.channels().slice(0,3);
 for(const [index,channel] of channels.entries()){
  const accountId=`account_${index+1}`,next={...channel,deviceId:serial,publishingAccountId:accountId,revision:channel.revision+1};
  f.store.putChannel(next);
  queue.putBinding(0,{channelId:channel.id,channelRevision:next.revision,serial,accountId,order:index+1,enabled:true,paused:false});
 }
 f.store.cache('device-inspection:'+serial,{inspection:{shopee:{version:'fixture-v1'}}});
 for(const [index] of channels.entries()){
  const accountId=`account_${index+1}`;
  f.store.cache(`android-switch-evidence:${serial}:${accountId}`,{serial,accountId,version:'fixture-v1'});
  f.store.cache(`account-proof:${serial}:${accountId}`,{serial,accountId,switchingVerified:true});
 }
 seedCapabilities(f.store,queue);
 return {...f,queue,serial,channels};
}

test('scheduled window observes Bangkok day and after-upload does not use fixed start',()=>{
 const policy={...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled' as const,startTime:'18:00',endTime:'23:00'};
 assert.equal(engagementWindow(policy,'2026-11-06T10:59:00.000Z'),null);
 assert.equal(engagementWindow(policy,'2026-11-06T16:00:00.000Z'),null);
 assert.ok(engagementWindow(policy,'2026-11-06T11:00:00.000Z'));
 assert.ok(engagementWindow({...policy,startMode:'afterUpload'},'2026-11-06T10:00:00.000Z'));
 const overnight={...policy,startMode:'afterUpload' as const,endTime:'04:50'};
 const evening=engagementWindow(overnight,'2026-11-09T10:00:00.000Z');
 const afterMidnight=engagementWindow(overnight,'2026-11-09T18:30:00.000Z');
 assert.equal(engagementCycleDate(overnight,'2026-11-09T10:00:00.000Z'),'2026-11-09');
 assert.equal(engagementCycleDate(overnight,'2026-11-09T18:30:00.000Z'),'2026-11-09');
 assert.equal(evening?.end,Date.parse('2026-11-10T04:50:00+07:00'));
 assert.equal(afterMidnight?.end,Date.parse('2026-11-10T04:50:00+07:00'));
});

test('scheduled state survives restart, preserves verified active account order and channel time budget',()=>{
 const f=fixture(),at='2026-11-06T12:00:00.000Z';
 try{
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled'});
  const schedule=new EngagementSchedule(f.service,f.queue);
  const state=schedule.begin(f.serial,'account_2',at);
  assert.deepEqual(state.order,[f.channels[1]!.id,f.channels[2]!.id,f.channels[0]!.id]);
  assert.throws(()=>schedule.startChannel(f.serial,f.channels[2]!.id,at),/eligible/);
  const started=schedule.startChannel(f.serial,state.order[0]!,at);
  const afterRestart=new EngagementSchedule(f.service,f.queue);
  assert.deepEqual(afterRestart.read(f.serial,at),started);
  assert.equal(afterRestart.channelDeadline(started,state.order[0]!,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled'},at),Date.parse(at)+3600000);
  afterRestart.finishClip(f.serial,state.order[0]!,0,'opaque-post-1',at);
  assert.throws(()=>afterRestart.finishClip(f.serial,state.order[0]!,0,'opaque-post-1',at),/changed/);
  assert.equal(new EngagementSchedule(f.service,f.queue).read(f.serial,at)!.nextCard[state.order[0]!],1);
  assert.equal(new EngagementSchedule(f.service,f.queue).read(f.serial,at)!.lastPost[state.order[0]!],'opaque-post-1');
  afterRestart.finishChannel(f.serial,state.order[0]!,at);
  assert.doesNotThrow(()=>afterRestart.startChannel(f.serial,state.order[1]!,at));
  assert.equal(afterRestart.read(f.serial,'2026-11-07T12:00:00.000Z'),null);
 }finally{f.close();}
});

test('empty queue and missing daily snapshot are not daily completion',()=>{
 const f=fixture(),at='2026-11-06T12:00:00.000Z';
 try{
  assert.equal(dailyUploadCompletion(f.service,f.queue,f.serial,at).complete,false);
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled',startMode:'afterUpload'});
  assert.throws(()=>new EngagementSchedule(f.service,f.queue).begin(f.serial,'account_2',at),/not complete/);
 }finally{f.close();}
});

test('daily completion requires terminal evidence for every planned channel and product',()=>{
 const f=fixture(),at=new Date().toISOString();
 try{
  f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,dailyLimit:1});
  freezeDailyProductSetCarryover(f.service,at);
  const batch=f.service.createBatch('scheduler-plan');
  const plan=dailyProductSetPlan(f.service,at,f.channels.map(channel=>channel.id));
  const jobs=plan.channels.flatMap(channel=>channel.refillProducts.map(product=>{
   const job=batch.jobs.find(item=>item.channelId===channel.channelId&&`${item.product.shopId}:${item.product.itemId}`===product);
   assert.ok(job,'planned job exists');return job;
  }));
  assert.equal(jobs.length,3);
  assert.equal(dailyUploadCompletion(f.service,f.queue,f.serial,at).complete,false);
  for(const job of jobs){job.state='FAILED';f.store.putJob(job);}
  assert.deepEqual(dailyUploadCompletion(f.service,f.queue,f.serial,at),{complete:true,reason:null});
  const failed=jobs[0]!,failedProduct=`${failed.product.shopId}:${failed.product.itemId}`,day=new Date(Date.parse(at)+7*3600000).toISOString().slice(0,10);
  f.store.cache(`permanent-failure:${failed.channelId}:${failedProduct}`,{providerOutcome:'unknown',at});
  f.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run('unknown-final','account_1','old-day',failedProduct,failed.channelId,f.serial,'FAILED',JSON.stringify({localDate:day}));
  assert.equal(dailyUploadCompletion(f.service,f.queue,f.serial,at).complete,false,'an unknown terminalization cannot disappear when the plan filters failed pairs');
  f.store.db.prepare('DELETE FROM android_queue WHERE package_id=?').run('unknown-final');
  f.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(`permanent-failure:${failed.channelId}:${failedProduct}`);
  f.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run('unknown-other','account_1','old-day','1:999',failed.channelId,'OLD_PHONE','UNCERTAIN',JSON.stringify({localDate:'2026-01-01'}));
  assert.equal(dailyUploadCompletion(f.service,f.queue,f.serial,at).complete,false,'an unresolved reservation for the account blocks completion even on another phone and prior day');
  f.store.db.prepare('DELETE FROM android_queue WHERE package_id=?').run('unknown-other');
  const pending=jobs[1]!;pending.state='PREPARING';f.store.putJob(pending);
  assert.equal(dailyUploadCompletion(f.service,f.queue,f.serial,at).complete,false);
 }finally{f.close();}
});

test('a verified publication remains a valid cooldown trigger when both receipts match',()=>{
 const f=fixture(),at='2026-10-08T05:00:00.000Z',verifiedAt='2026-10-08T05:00:10.000Z';
 try{
  f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true,minDelaySeconds:60,maxDelaySeconds:300});
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'betweenUploads'});
  const channel=f.store.channel(f.channels[0]!.id)!;
  f.queue.enqueue({packageId:'verified-package',sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision,serial:f.serial,accountId:'account_1',dailySetId:'scheduler-day',localDate:'2026-10-08',shopId:'1',itemId:'8',videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:1},at);
  const lease=f.queue.claim(f.serial,at)!;f.queue.beginSubmission(lease,'verified-attempt',()=>true,at);
  const item=f.queue.item(lease.packageId)!;
  const submitted:SubmissionReceipt={publicationKey:'verified-proof',packageId:item.packageId,channelId:item.channelId,serial:f.serial,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,attemptId:'verified-attempt',status:'SENT',sentAt:at,evidence:['fixture-only']};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('submitted-proof',item.packageId,'submitted',JSON.stringify(submitted));
  f.queue.sent(submitted,at);
  const published:PublicationReceipt={publicationKey:submitted.publicationKey,packageId:item.packageId,channelId:item.channelId,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,postId:'123',postUrl:'https://shopee.co.th/video?contentId=123',evidence:['fixture-only'],verifiedAt};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('published-proof',item.packageId,'published',JSON.stringify(published));
  const reconciliation=f.queue.claimReconciliation(item.packageId,verifiedAt);
  f.queue.verified(reconciliation,published,verifiedAt,false);
  const candidate=new EngagementSchedule(f.service,f.queue).betweenUpload(f.serial,verifiedAt,10000);
  assert.equal(candidate?.publication?.postId,published.postId);
  assert.equal(candidate?.firstUntil,Date.parse(verifiedAt)+90000);
  f.store.db.prepare('UPDATE publication_receipts SET json=? WHERE id=?').run(JSON.stringify({...published,accountId:'other'}),'published-proof');
  assert.equal(new EngagementSchedule(f.service,f.queue).betweenUpload(f.serial,verifiedAt,10000),null);
 }finally{f.close();}
});

test('daily upload cap settles excess carryover only after matching account receipts including overnight after-upload across midnight',()=>{
 const f=fixture(),at=new Date().toISOString();
 try{
  f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,dailyLimit:1});
  const day=new Date(Date.parse(at)+7*3600000).toISOString().slice(0,10);
  const receiptAt=new Date(Date.parse(`${day}T21:00:00+07:00`)).toISOString();
  const afterMidnightAt=new Date(Date.parse(`${day}T23:59:59+07:00`)+90*60000).toISOString();
  const overnight={...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled' as const,startMode:'afterUpload' as const,endTime:'04:50'};
  writeEngagementPolicy(f.store,1,overnight);
  f.store.cache('daily-product-set-carryover:'+day,{schemaVersion:1,localDate:day,cutoffAt:receiptAt,productsByChannel:Object.fromEntries(f.channels.map((channel,index)=>[channel.id,[`1:${index+1}`,`1:${index+4}`]]))});
  for(const [index] of f.channels.entries()){
   const packageId=`sent-for-account-${index}`,receipt={packageId,accountId:`account_${index+1}`,sentAt:receiptAt};
   f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(packageId,packageId,'submitted',JSON.stringify(receipt));
  }
  assert.deepEqual(dailyUploadCompletion(f.service,f.queue,f.serial,receiptAt),{complete:true,reason:null});
  const schedule=new EngagementSchedule(f.service,f.queue);
  assert.equal(engagementCycleDate(overnight,afterMidnightAt),day);
  assert.deepEqual(dailyUploadCompletion(f.service,f.queue,f.serial,afterMidnightAt,day),{complete:true,reason:null});
  assert.equal(schedule.shouldStop(f.serial,afterMidnightAt),false);
  f.store.db.prepare('DELETE FROM publication_receipts WHERE id=?').run('sent-for-account-1');
  assert.equal(dailyUploadCompletion(f.service,f.queue,f.serial,receiptAt).complete,false);
  assert.equal(dailyUploadCompletion(f.service,f.queue,f.serial,afterMidnightAt,day).complete,false);
 }finally{f.close();}
});

test('between-upload trigger requires the exact committed submitted receipt and sampled deadline',()=>{
 const f=fixture(),at='2026-10-08T05:00:00.000Z';
 try{
  f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true,minDelaySeconds:60,maxDelaySeconds:300});
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'betweenUploads'});
  const channel=f.store.channel(f.channels[0]!.id)!;
  f.queue.enqueue({packageId:'scheduler-package',sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision,serial:f.serial,accountId:'account_1',dailySetId:'scheduler-day',localDate:'2026-10-08',shopId:'1',itemId:'2',videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:1},at);
  const lease=f.queue.claim(f.serial,at)!;
  f.queue.beginSubmission(lease,'scheduler-attempt',()=>true,at);
  const item=f.queue.item(lease.packageId)!;
  const proof:SubmissionReceipt={publicationKey:'scheduler-proof',packageId:item.packageId,channelId:item.channelId,serial:f.serial,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,attemptId:'scheduler-attempt',status:'SENT',sentAt:at,evidence:['fixture-only']};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('scheduler-proof',item.packageId,'submitted',JSON.stringify(proof));
  f.queue.sent(proof,at);
  const schedule=new EngagementSchedule(f.service,f.queue),candidate=schedule.betweenUpload(f.serial,at,10000)!;
  assert.equal(candidate.firstUntil,Date.parse(at)+90000);
  assert.equal(candidate.secondUntil,Date.parse(at)+170000);
  assert.equal(schedule.claimBetween(f.serial,'wrong-attempt',at,10000),false);
  assert.equal(schedule.claimBetween(f.serial,proof.attemptId,at,10000),true);
  assert.equal(new EngagementSchedule(f.service,f.queue).betweenUpload(f.serial,at,10000),null);
  f.queue.enqueue({packageId:'next-scheduler-package',sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision,serial:f.serial,accountId:'account_1',dailySetId:'scheduler-day',localDate:'2026-10-08',shopId:'1',itemId:'4',videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:2},at);
  assert.equal(uploadNeedsPhone(f.queue,f.serial,'2026-10-08T05:02:59.000Z'),false);
  assert.equal(uploadNeedsPhone(f.queue,f.serial,'2026-10-08T05:03:00.000Z'),true);
 }finally{f.close();}
});

test('an uncertain submission is never a between-upload trigger',()=>{
 const f=fixture(),at='2026-10-08T05:00:00.000Z';
 try{
  f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true,minDelaySeconds:60,maxDelaySeconds:300});
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'betweenUploads'});
  const channel=f.store.channel(f.channels[0]!.id)!;
  f.queue.enqueue({packageId:'uncertain-package',sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision,serial:f.serial,accountId:'account_1',dailySetId:'scheduler-day',localDate:'2026-10-08',shopId:'1',itemId:'3',videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:1},at);
  const lease=f.queue.claim(f.serial,at)!;
  f.queue.beginSubmission(lease,'uncertain-attempt',()=>true,at);
  f.queue.fail(lease,'unknown',at);
  assert.equal(new EngagementSchedule(f.service,f.queue).betweenUpload(f.serial,at,10000),null);
  assert.equal(uploadNeedsPhone(f.queue,f.serial,at),true);
 }finally{f.close();}
});

test('between-upload resolves the proven predecessor publication and blocks when an intervening upload is unverified',()=>{
 const f=fixture(),firstAt='2026-10-08T04:00:00.000Z',firstVerifiedAt='2026-10-08T04:00:10.000Z',secondAt='2026-10-08T05:00:00.000Z',secondVerifiedAt='2026-10-08T05:00:10.000Z';
 try{
  f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true,minDelaySeconds:60,maxDelaySeconds:300});
  writeEngagementPolicy(f.store,1,{...DEFAULT_ENGAGEMENT_POLICY,mode:'betweenUploads'});
  const channel=f.store.channel(f.channels[0]!.id)!;
  const firstSub:SubmissionReceipt={publicationKey:'prev-proof',packageId:'prev-package',channelId:channel.id,serial:f.serial,accountId:'account_1',shopId:'1',itemId:'7',attemptId:'prev-attempt',status:'SENT',sentAt:firstAt,evidence:['fixture-only']};
  const firstPub:PublicationReceipt={publicationKey:firstSub.publicationKey,packageId:firstSub.packageId,channelId:channel.id,accountId:'account_1',shopId:'1',itemId:'7',postId:'111',postUrl:'https://shopee.co.th/video?contentId=111',evidence:['fixture-only'],verifiedAt:firstVerifiedAt};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('prev-sub',firstSub.packageId,'submitted',JSON.stringify(firstSub));
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('prev-pub',firstPub.packageId,'published',JSON.stringify(firstPub));
  f.queue.enqueue({packageId:'latest-package',sourceHash:'a'.repeat(64),channelId:channel.id,channelRevision:channel.revision,serial:f.serial,accountId:'account_1',dailySetId:'scheduler-day',localDate:'2026-10-08',shopId:'1',itemId:'8',videoSha256:'b'.repeat(64),freshnessAt:secondAt,readyAt:secondAt,rank:1},secondAt);
  const lease=f.queue.claim(f.serial,secondAt)!;f.queue.beginSubmission(lease,'latest-attempt',()=>true,secondAt);
  const item=f.queue.item(lease.packageId)!;
  const latestSub:SubmissionReceipt={publicationKey:'latest-proof',packageId:item.packageId,channelId:item.channelId,serial:f.serial,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,attemptId:'latest-attempt',status:'SENT',sentAt:secondAt,evidence:['fixture-only']};
  const latestPub:PublicationReceipt={publicationKey:latestSub.publicationKey,packageId:item.packageId,channelId:item.channelId,accountId:item.accountId,shopId:item.shopId,itemId:item.itemId,postId:'222',postUrl:'https://shopee.co.th/video?contentId=222',evidence:['fixture-only'],verifiedAt:secondVerifiedAt};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('latest-sub',item.packageId,'submitted',JSON.stringify(latestSub));
  f.queue.sent(latestSub,secondAt);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('latest-pub',item.packageId,'published',JSON.stringify(latestPub));
  f.queue.verified(f.queue.claimReconciliation(item.packageId,secondVerifiedAt),latestPub,secondVerifiedAt,false);
  const schedule=new EngagementSchedule(f.service,f.queue),candidate=schedule.betweenUpload(f.serial,secondVerifiedAt,10000);
  assert.equal(candidate?.publication?.postId,'222');
  assert.equal(candidate?.previousPublication?.postId,'111');
  const interveningSub:SubmissionReceipt={publicationKey:'mid-proof',packageId:'mid-package',channelId:channel.id,serial:f.serial,accountId:'account_1',shopId:'1',itemId:'9',attemptId:'mid-attempt',status:'SENT',sentAt:'2026-10-08T04:00:05.000Z',evidence:['fixture-only']};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('mid-sub',interveningSub.packageId,'submitted',JSON.stringify(interveningSub));
  assert.equal(schedule.betweenUpload(f.serial,secondVerifiedAt,10000)?.previousPublication,undefined,'submitted receipt between candidate sentAt and verifiedAt blocks predecessor');
  f.store.db.prepare('DELETE FROM publication_receipts WHERE id=?').run('mid-sub');
  const crossChannelPub:PublicationReceipt={publicationKey:'cross-proof',packageId:'cross-package',channelId:f.channels[1]!.id,accountId:'account_1',shopId:'1',itemId:'9',postId:'150',postUrl:'https://shopee.co.th/video?contentId=150',evidence:['fixture-only'],verifiedAt:'2026-10-08T04:30:00.000Z'};
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('cross-pub',crossChannelPub.packageId,'published',JSON.stringify(crossChannelPub));
  assert.equal(schedule.betweenUpload(f.serial,secondVerifiedAt,10000)?.previousPublication,undefined,'cross-channel upload on the same account blocks predecessor');
  f.store.db.prepare('DELETE FROM publication_receipts WHERE id=?').run('cross-pub');
  f.store.cache(`permanent-failure:${channel.id}:1:9`,{providerOutcome:'unknown',at:secondVerifiedAt});
  f.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run('unknown-mid','account_1','scheduler-day','1:9',channel.id,f.serial,'FAILED',JSON.stringify({localDate:'2026-10-08'}));
  assert.equal(schedule.betweenUpload(f.serial,secondVerifiedAt,10000)?.previousPublication,undefined,'unknown-outcome failed upload blocks predecessor');
  f.store.db.prepare('DELETE FROM android_queue WHERE package_id=?').run('unknown-mid');
  f.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run(`permanent-failure:${channel.id}:1:9`);
  assert.equal(schedule.betweenUpload(f.serial,secondVerifiedAt,10000)?.previousPublication?.postId,'111');
 }finally{f.close();}
});

test('channelDeadline and channelClipLimit support minutes, dailyUploads, and customClips modes',()=>{
 const f=fixture(),at='2026-11-06T12:00:00.000Z';
 try{
  const schedule=new EngagementSchedule(f.service,f.queue);
  const minutesPolicy={...DEFAULT_ENGAGEMENT_POLICY,mode:'scheduled' as const,channelLimitMode:'minutes' as const,channelMinutes:30};
  writeEngagementPolicy(f.store,1,minutesPolicy);
  const state=schedule.begin(f.serial,'account_1',at);
  const started=schedule.startChannel(f.serial,state.order[0]!,at);
  assert.equal(schedule.channelClipLimit(minutesPolicy,'account_1',at),null);
  assert.equal(schedule.channelDeadline(started,state.order[0]!,minutesPolicy,at),Date.parse(at)+30*60000);

  const customPolicy={...minutesPolicy,channelLimitMode:'customClips' as const,channelMaxClips:7};
  assert.equal(schedule.channelClipLimit(customPolicy,'account_1',at),7);
  assert.equal(schedule.channelDeadline(started,state.order[0]!,customPolicy,at),Date.parse('2026-11-06T23:00:00+07:00'));

  const dailyUploadsPolicy={...minutesPolicy,channelLimitMode:'dailyUploads' as const};
  assert.equal(schedule.channelClipLimit(dailyUploadsPolicy,'account_1',at),0);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('u1','pkg-1','submitted',JSON.stringify({packageId:'pkg-1',accountId:'account_1',sentAt:at}));
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('u2','pkg-2','submitted',JSON.stringify({packageId:'pkg-2',accountId:'account_1',sentAt:at}));
  assert.equal(schedule.channelClipLimit(dailyUploadsPolicy,'account_1',at),2);
  assert.equal(schedule.channelClipLimit(dailyUploadsPolicy,'account_2',at),0);
  assert.equal(schedule.channelDeadline(started,state.order[0]!,dailyUploadsPolicy,at),Date.parse('2026-11-06T23:00:00+07:00'));
 }finally{f.close();}
});

test('dailyUploadCompletion allows afterUpload once account reaches dailyLimit despite earlier unknown failure, and respects operator unknown-ack',()=>{
 const f=fixture();
 try{
  const baseMs=Date.now(),day=new Date(baseMs+7*3600000).toISOString().slice(0,10);
  const t=(offsetMs:number)=>new Date(Date.parse(`${day}T03:00:00.000Z`)+offsetMs).toISOString();
  const at=t(10*3600000),later=t(10*3600000+300000),newer=t(10*3600000+600000);
  f.queue.setPolicy(1,{...DEFAULT_ANDROID_POLICY,dailyLimit:2});
  f.store.cache('daily-product-set-carryover:'+day,{
   schemaVersion:1,
   localDate:day,
   cutoffAt:t(-3600000),
   productsByChannel:Object.fromEntries(f.channels.map((ch,idx)=>[ch.id,[`1:${idx*10+1}`,`1:${idx*10+2}`]]))
  });
  for(const [idx,ch] of f.channels.entries()){
   const acc=`account_${idx+1}`;
   f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(`s-${idx}-1`,`pkg-${idx}-1`,'submitted',JSON.stringify({packageId:`pkg-${idx}-1`,accountId:acc,channelId:ch.id,sentAt:t(0)}));
   if(idx>0){
    f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(`s-${idx}-2`,`pkg-${idx}-2`,'submitted',JSON.stringify({packageId:`pkg-${idx}-2`,accountId:acc,channelId:ch.id,sentAt:t(3600000)}));
   }
  }
  f.store.cache(`permanent-failure:${f.channels[0]!.id}:1:2`,{providerOutcome:'unknown',at:t(1800000)});
  f.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run('unknown-fail-1','account_1','ds-1','1:2',f.channels[0]!.id,f.serial,'FAILED',JSON.stringify({localDate:day}));
  assert.deepEqual(dailyUploadCompletion(f.service,f.queue,f.serial,at,day),{complete:false,reason:'มีผลอัปโหลดที่ยังไม่ทราบ'});

  // Operator acknowledgement unblocks a terminalized FAILED(unknown) when no newer unknown occurred
  acknowledgeEngagementUnknown(f.store,f.serial,day,later);
  assert.deepEqual(dailyUploadCompletion(f.service,f.queue,f.serial,later,day),{complete:true,reason:null});

  // A newer unknown failure after ackAt blocks again until dailyLimit is reached
  f.store.cache(`permanent-failure:${f.channels[0]!.id}:1:9`,{providerOutcome:'unknown',at:newer});
  f.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run('unknown-fail-2','account_1','ds-1','1:9',f.channels[0]!.id,f.serial,'FAILED',JSON.stringify({localDate:day}));
  assert.deepEqual(dailyUploadCompletion(f.service,f.queue,f.serial,newer,day),{complete:false,reason:'มีผลอัปโหลดที่ยังไม่ทราบ'});

  // Once account_1 achieves 2/2 committed uploads (usage >= dailyLimit), prior unknown failures no longer block
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('s-0-2','pkg-0-2','submitted',JSON.stringify({packageId:'pkg-0-2',accountId:'account_1',channelId:f.channels[0]!.id,sentAt:t(10*3600000+900000)}));
  assert.deepEqual(dailyUploadCompletion(f.service,f.queue,f.serial,t(10*3600000+1200000),day),{complete:true,reason:null});
 }finally{f.close();}
});

