import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {seedPublishingSource} from './helpers/publishing-source-fixture.js';
import {androidFixture} from './helpers/android-fixture.js';
import {AndroidQueue} from '../src/android/queue.js';
import {DEFAULT_ANDROID_POLICY,type AndroidLease} from '../src/android/contracts.js';
import {AndroidPublishingRuntime} from '../src/android/publisher.js';
import {UploadRecovery} from '../src/android/recovery.js';
import type {AndroidCoordinator} from '../src/android/coordinator.js';
import type {AppiumSession} from '../src/android/appium.js';
import type {SubmissionReceipt} from '../src/content/delivery.js';
import type {PublicationReceipt} from '../src/content/delivery.js';
import {setGalleryPolicy} from '../src/android/gallery.js';
import {bangkokDate} from '../src/core/use-events.js';

test.beforeEach(t=>{assert.ok('mock' in t);t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-14T05:00:00.000Z')});});

function harness(cleanup=true){
 const f=contentFixture(),media=androidFixture(),q=new AndroidQueue(f.store,()=>300),at=new Date().toISOString(),c=f.store.channel('channel-01')!,serial=media.target.serial;
 q.putDevice(0,{serial,name:'Fixture Redmi',systemPort:8201,paused:false});f.store.putChannel({...c,revision:c.revision+1,deviceId:serial,publishingAccountId:media.target.accountId});q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial,accountId:media.target.accountId,order:1,enabled:true,paused:false});q.setPolicy(1,{...DEFAULT_ANDROID_POLICY,enabled:true,publishingEnabled:true});setGalleryPolicy(f.store,1,{afterPost:cleanup});
 const pkg={...media.pkg,localDate:bangkokDate(at)},notes:string[]=[],calls:string[]=[];
 const phone={device:{serial},snapshot:async()=>({xml:'<hierarchy><node text="ชื่อผู้ใช้: account-01"/></hierarchy>',png:Buffer.alloc(0)}),activate:async()=>{},restart:async()=>{calls.push('restart');}} as unknown as AppiumSession;
 const adb={requireUsb:async()=>{},forDevice:async(_serial:string,args:string[])=>({stdout:args.includes('package')?'versionName=3.83.31\n':args.includes('sys.boot_completed')?'1':'30',stderr:''})};
 const coordinator={adb,withPhone:async(_serial:string,fn:(p:AppiumSession)=>Promise<void>)=>{calls.push('native');return fn(phone);},isBusy:()=>false} as unknown as AndroidCoordinator;
 const runtime=new AndroidPublishingRuntime(f.service,f.db,q,coordinator,key=>notes.push(key)),handoff={version:1 as const,sourceHash:'a'.repeat(64),channelRevision:c.revision+1,binding:media.target,createdAt:at,package:pkg};
 runtime.handoffs.read=()=>handoff;runtime.handoffs.readForReconciliation=()=>handoff;
 Object.assign(runtime,{ledger:()=>({delivered:()=>{},beginPublishing:()=>true,reconcile:()=>{calls.push('use-reconcile');},submitted:(receipt:SubmissionReceipt)=>{calls.push('commit-receipt');f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('sent-'+receipt.packageId,receipt.packageId,'submitted',JSON.stringify(receipt));}})});
 const delivery={remotePath:'/sdcard/fixture.mp4',sha256:pkg.video.sha256};runtime.transport.transfer=async()=>delivery as never;runtime.transport.reconcile=async()=>delivery as never;
 runtime.publisher.prepareCleanupBaseline=async()=>{throw Error('History must not run');};runtime.publisher.verify=async()=>{throw Error('Published-result verification must not run');};runtime.publisher.prepare=async()=>[];
 runtime.publisher.send=async(_phone,_pkg,_target,_version,begin)=>{calls.push('Post');const attemptId=begin();return {publicationKey:pkg.publicationKey,packageId:pkg.id,channelId:pkg.channelId,serial,accountId:media.target.accountId,shopId:pkg.product.shopId,itemId:pkg.product.itemId,attemptId,status:'SENT',sentAt:new Date().toISOString(),evidence:['acknowledged-post-command']};};
 runtime.transport.cleanupSubmitted=async(_pkg,_target,receipt,committed,enabled)=>{calls.push('delete');assert.equal(q.item(pkg.id)!.state,'SENT');assert.equal(committed(receipt),true);assert.equal(enabled!(),true);};
 seedPublishingSource(f,pkg);
 const enqueue=()=>q.enqueue({packageId:pkg.id,sourceHash:handoff.sourceHash,channelId:c.id,channelRevision:c.revision+1,serial,accountId:media.target.accountId,dailySetId:'daily-one',localDate:bangkokDate(at),shopId:pkg.product.shopId,itemId:pkg.product.itemId,videoSha256:pkg.video.sha256,freshnessAt:at,readyAt:at,rank:1},at);
 const lease=()=>{const l=q.claim(serial,at);assert.ok(l);return l;};
 const receipt=(attemptId:string):SubmissionReceipt=>({publicationKey:pkg.publicationKey,packageId:pkg.id,channelId:pkg.channelId,serial,accountId:media.target.accountId,shopId:pkg.product.shopId,itemId:pkg.product.itemId,attemptId,status:'SENT',sentAt:at,evidence:['acknowledged-post-command']});
 const commit=(r:SubmissionReceipt)=>f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('sent-'+pkg.id,pkg.id,'submitted',JSON.stringify(r));
 const run=async()=>{enqueue();await (runtime as unknown as {publish:(l:AndroidLease)=>Promise<void>}).publish(lease());};
 return {f,media,q,at,pkg,serial,runtime,calls,notes,enqueue,lease,receipt,commit,run,close:()=>{media.close();f.close();}};
}

test('cleanup ON acknowledges once, commits SENT before deletion and never traverses history or verifies published result',async()=>{const h=harness();try{await h.run();assert.deepEqual(h.calls,['native','Post','commit-receipt','delete']);assert.equal(h.q.item(h.pkg.id)!.state,'SENT');assert.equal(h.q.item(h.pkg.id)!.cleanup,'COMPLETE');assert.equal(h.q.dailyUsage(h.media.target.accountId,h.at),1);assert.equal(h.q.deviceState(h.serial).lease,null);assert.equal(h.q.devices()[0]!.value.paused,false);assert.equal((h.f.store.db.prepare("SELECT count(*) n FROM publication_receipts WHERE kind='published'").get() as {n:number}).n,0);assert.deepEqual(h.notes,[]);}finally{h.close();}});

test('cleanup OFF retains the copy and later enabling never enrolls an old SENT',async()=>{const h=harness(false);try{await h.run();assert.equal(h.q.item(h.pkg.id)!.cleanup,'NONE');setGalleryPolicy(h.f.store,2,{afterPost:true});await h.runtime.reconcile(h.pkg.id);assert.equal(h.calls.filter(c=>c==='Post').length,1);assert.equal(h.calls.includes('delete'),false);assert.equal(h.q.item(h.pkg.id)!.cleanupAfterSubmission,undefined);}finally{h.close();}});

test('lost Post ACK retries once then records one failed product because no upload-success receipt exists',async()=>{const h=harness();try{new UploadRecovery(h.f.store).setPolicy(1,{enabled:true,maxRetries:1,consecutiveProductFailureLimit:3});h.runtime.publisher.send=async(_phone,_pkg,_target,_version,begin)=>{h.calls.push('Post');begin();throw Error('Post ACK missing');};await h.run();assert.equal(h.q.item(h.pkg.id)!.state,'FAILED');assert.equal(h.q.item(h.pkg.id)!.attemptId,null);assert.equal(h.q.item(h.pkg.id)!.cleanup,'NONE');assert.equal(h.calls.filter(v=>v==='Post').length,2);assert.equal(h.calls.includes('delete'),false);assert.equal((h.f.store.db.prepare("SELECT count(*) n FROM publication_receipts WHERE kind='submitted'").get() as {n:number}).n,0);assert.equal(new UploadRecovery(h.f.store).phone(h.serial).failedProducts.length,1);assert.equal(h.q.devices()[0]!.value.paused,false);}finally{h.close();}});

test('cleanup failure retains SENT and cooldown without upload retry or pausing phone; explicit cleanup retry never sends',async()=>{const h=harness();try{h.runtime.transport.cleanupSubmitted=async()=>{h.calls.push('delete');throw Error('rm ACK missing');};await h.run();const p=h.q.item(h.pkg.id)!,state=h.q.deviceState(h.serial);assert.equal(p.state,'SENT');assert.equal(p.cleanup,'PENDING');assert.match(p.error!,/rm ACK missing/);assert.equal(h.q.devices()[0]!.value.paused,false);assert.equal(h.calls.includes('restart'),false);await (h.runtime as unknown as {device:(serial:string)=>Promise<void>}).device(h.serial);assert.equal(h.calls.filter(c=>c==='delete').length,1,'error-marked cleanup does not spin');h.runtime.transport.cleanupSubmitted=async()=>{h.calls.push('delete');};await h.runtime.reconcile(h.pkg.id);assert.equal(h.q.item(h.pkg.id)!.cleanup,'COMPLETE');assert.equal(h.q.dailyUsage(h.media.target.accountId,h.at),1);assert.deepEqual(h.q.deviceState(h.serial),state);assert.equal(h.calls.filter(c=>c==='Post').length,1);}finally{h.close();}});

test('crash after receipt commit recovers marked attempt once and resumes only deletion',async()=>{const h=harness();try{h.enqueue();const lease=h.lease();h.q.beginSubmission(lease,'crash-attempt',()=>true,h.at,true);const proof=h.receipt('crash-attempt');h.commit(proof);h.q.recoverOwnedDevice(h.serial,h.at);const restarted=new AndroidQueue(h.f.store,()=>300);assert.equal(restarted.item(h.pkg.id)!.cleanupAfterSubmission,true);await (h.runtime as unknown as {device:(serial:string)=>Promise<void>}).device(h.serial);assert.equal(h.q.item(h.pkg.id)!.state,'SENT');assert.equal(h.q.item(h.pkg.id)!.cleanup,'PENDING');const before=h.q.deviceState(h.serial);await (h.runtime as unknown as {device:(serial:string)=>Promise<void>}).device(h.serial);assert.equal(h.q.item(h.pkg.id)!.cleanup,'COMPLETE');assert.equal(h.q.dailyUsage(h.media.target.accountId,h.at),1);assert.deepEqual(h.q.deviceState(h.serial),before);assert.equal(h.calls.includes('Post'),false);assert.equal(h.calls.filter(c=>c==='delete').length,1);}finally{h.close();}});

test('unacknowledged or mismatched attempts cannot grant cleanup; marked SENT pending prevents remap',()=>{const h=harness();try{h.enqueue();const lease=h.lease();h.q.beginSubmission(lease,'bound',()=>true,h.at,true);const proof=h.receipt('bound');assert.throws(()=>h.q.submittedCleanupComplete(proof),/Acknowledged/);h.commit(proof);h.q.sent(proof,h.at);assert.equal(h.q.hasSubmittedReceipt({...proof,attemptId:'other'}),false);assert.throws(()=>h.q.submittedCleanupComplete({...proof,attemptId:'other'}),/Acknowledged/);const b=h.q.bindings()[0]!,c=h.f.store.channel(b.value.channelId)!;h.q.putDevice(0,{serial:'OTHER01',name:'Other fixture',systemPort:8202,paused:false});h.f.store.putChannel({...c,revision:c.revision+1,deviceId:'OTHER01'});assert.throws(()=>h.q.putBinding(b.revision,{...b.value,serial:'OTHER01'}),/Resolve active/);h.f.store.putChannel({...c,revision:c.revision+2});const before=h.q.deviceState(h.serial);h.q.submittedCleanupComplete(proof);h.q.submittedCleanupComplete(proof);assert.deepEqual(h.q.deviceState(h.serial),before);assert.equal(h.q.item(h.pkg.id)!.state,'SENT');}finally{h.close();}});

test('turning cleanup OFF after acknowledgement keeps pending copy for later opt-in without inspection',async()=>{const h=harness();try{const send=h.runtime.publisher.send;h.runtime.publisher.send=async(...args)=>{const r=await send(...args);setGalleryPolicy(h.f.store,2,{afterPost:false});return r;};await h.run();assert.equal(h.q.item(h.pkg.id)!.state,'SENT');assert.equal(h.q.item(h.pkg.id)!.cleanup,'PENDING');assert.equal(h.calls.includes('delete'),false);setGalleryPolicy(h.f.store,3,{afterPost:true});await (h.runtime as unknown as {device:(serial:string)=>Promise<void>}).device(h.serial);assert.equal(h.q.item(h.pkg.id)!.cleanup,'COMPLETE');assert.equal(h.calls.filter(c=>c==='Post').length,1);}finally{h.close();}});

test('current binding is rechecked after awaited checksum before deletion can proceed',async()=>{const h=harness();try{const original=h.runtime.handoffs.readForReconciliation;h.runtime.transport.cleanupSubmitted=async(_p,_t,r,committed)=>{assert.equal(committed(r),true);const d=original(h.pkg.id);h.runtime.handoffs.readForReconciliation=()=>({...d,binding:{...d.binding,serial:'OTHER01'}});assert.equal(committed(r),false);throw Error('Binding changed');};await h.run();assert.equal(h.q.item(h.pkg.id)!.state,'SENT');assert.equal(h.q.item(h.pkg.id)!.cleanup,'PENDING');assert.match(h.q.item(h.pkg.id)!.error!,/Binding changed/);assert.equal(h.q.devices()[0]!.value.paused,false);}finally{h.close();}});

test('legacy committed published proof wins over an earlier submitted receipt after crash without reconstructing or sending',async()=>{for(const state of ['SENT','UNCERTAIN','explicit-paused']){const h=harness(false);try{h.enqueue();const lease=h.lease();h.q.beginSubmission(lease,'legacy-bound',()=>true,h.at);const sent=h.receipt('legacy-bound');h.commit(sent);if(state==='SENT')h.q.sent(sent,h.at);else h.q.recoverOwnedDevice(h.serial,h.at);const proof:PublicationReceipt={publicationKey:h.pkg.publicationKey,packageId:h.pkg.id,channelId:h.pkg.channelId,accountId:h.media.target.accountId,shopId:h.pkg.product.shopId,itemId:h.pkg.product.itemId,postId:'legacy-existing-post',postUrl:'https://shopee.co.th/video?contentId=123',evidence:['original-published-proof'],verifiedAt:h.at};h.f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('published-original',h.pkg.id,'published',JSON.stringify(proof));h.runtime.transport.cleanupVerified=async(_pkg,_binding,r)=>{assert.deepEqual(r,proof);h.calls.push('legacy-delete');};if(state==='SENT')await h.runtime.reconcile(h.pkg.id);else if(state==='explicit-paused'){const d=h.q.devices()[0]!;h.q.putDevice(d.revision,{...d.value,paused:true});h.q.setPolicy(h.q.policy().revision,{...h.q.policy().value,publishingEnabled:false});assert.equal(await h.runtime.finishUnacknowledged(h.serial,true),true);assert.equal(h.q.devices()[0]!.value.paused,true);}else await (h.runtime as unknown as {device:(serial:string)=>Promise<void>}).device(h.serial);assert.equal(h.q.item(h.pkg.id)!.state,'VERIFIED');assert.equal(h.q.item(h.pkg.id)!.cleanup,'COMPLETE');assert.equal(h.calls.includes('Post'),false);assert.equal(h.calls.includes('delete'),false);assert.equal(h.calls.filter(c=>c==='legacy-delete').length,1);}finally{h.close();}}});


test('Analytics uses receipt event day on midnight replay and known publication closes a cycle without fabricating SENT',async t=>{
 for(const mode of ['sent','published','both']){
  t.mock.timers.setTime(Date.parse('2026-10-14T05:00:00.000Z'));
  const h=harness(false);try{
   h.enqueue();const lease=h.lease();h.q.beginSubmission(lease,'analytics-midnight',()=>true,h.at);
   const before='2026-10-14T16:59:59.000Z',after='2026-10-14T17:01:00.000Z';
   t.mock.timers.setTime(Date.parse(after));
   if(mode!=='published'){const sent={...h.receipt('analytics-midnight'),sentAt:before};h.commit(sent);h.q.sent(sent,after);h.q.sent(sent,after);}
   if(mode!=='sent'){
    if(mode==='published')h.q.recoverOwnedDevice(h.serial,after);
    const proof:PublicationReceipt={publicationKey:h.pkg.publicationKey,packageId:h.pkg.id,channelId:h.pkg.channelId,accountId:h.media.target.accountId,shopId:h.pkg.product.shopId,itemId:h.pkg.product.itemId,postId:'observed',postUrl:'https://shopee.co.th/video/123',evidence:['fixture'],verifiedAt:before};
    h.f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('publication',h.pkg.id,'published',JSON.stringify(proof));
    const reconciler=h.q.claimReconciliation(h.pkg.id,after);h.q.verified(reconciler,proof,after,false);
   }
   const {AnalyticsService}=await import('../src/analytics/service.js');
   const service=new AnalyticsService(h.f.db,h.f.contentDb),old=service.production({period:'custom',from:'2026-10-14',to:'2026-10-14'}),today=service.production({period:'today'});
   assert.equal(old.upload!.succeeded,1);assert.equal(old.upload!.pending,0);assert.equal(old.events.counts['upload.succeeded'],1);
   assert.equal(today.events.counts['upload.succeeded']??0,0);
   const event=old.events.items.find(e=>e.kind==='upload.succeeded')!;assert.equal(event.at,before);assert.equal(event.data.result,mode==='published'?'published':'submitted');
   assert.equal(service.overview({period:'all'}).metrics.submitted.value,mode==='published'?0:1);
  }finally{h.close();}
 }
});


test('Analytics captures account-entry execution separately from queue wait and submitted ACK',async t=>{
 const h=harness(false);try{
  h.enqueue();t.mock.timers.setTime(Date.parse(h.at)+10000);
  h.runtime.publisher.prepare=async()=>{t.mock.timers.setTime(Date.parse(h.at)+30000);return [];};
  await (h.runtime as unknown as {publish:(l:AndroidLease)=>Promise<void>}).publish(h.lease());
  const {AnalyticsService}=await import('../src/analytics/service.js');
  const report=new AnalyticsService(h.f.db,h.f.contentDb).production({period:'today'});
  assert.equal(report.events.counts['upload.execution_started'],1);
  const timing=(report as unknown as {uploadTiming:{tracedAdmissions:number;tracedTerminal:number;terminal:number;firstPass:number;firstPassRate:number;wait:{samples:number;medianMinutes:number};ack:{samples:number;medianMinutes:number}}}).uploadTiming;
  assert.equal(timing.tracedAdmissions,1);assert.equal(timing.tracedTerminal,1);assert.equal(timing.terminal,1);assert.equal(timing.firstPass,1);assert.equal(timing.firstPassRate,100);
  assert.equal(timing.wait.samples,1);assert.ok(Math.abs(timing.wait.medianMinutes-1/6)<0.00001);
  assert.equal(timing.ack.samples,1);assert.ok(Math.abs(timing.ack.medianMinutes-1/3)<0.00001);
 }finally{h.close();}
});
