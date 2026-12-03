import {seedCapabilities} from './helpers/android-capability-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage,registerVideo,verifyVideo} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {prepareDirect,acceptCaption,directProblems} from '../src/content/direct.js';
import {presetById} from '../src/content/prompt-presets.js';
import {AndroidQueue} from '../src/android/queue.js';
import {AndroidManagement} from '../src/android/management.js';
import {AndroidPublishingRuntime} from '../src/android/publisher.js';
import type {AndroidCoordinator} from '../src/android/coordinator.js';
import {PublicationLedger} from '../src/content/publication.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {videoLibrary} from '../src/content/library.js';
import {ContentStore,openContentDatabase} from '../src/content/database.js';
import type {SubmissionReceipt} from '../src/content/delivery.js';

test('one product for six channels retains individual presets, presenters and account targets through release, library, rotation and durable submission',async t=>{
 const start=Date.parse('2026-10-10T05:00:00Z');t.mock.timers.enable({apis:['Date'],now:start});const f=contentFixture();
 try{
  const q=new AndroidQueue(f.store,()=>300),prototype=f.store.channels()[0]!,presenters=new Map<string,string>();
  for(const [serial,port] of [['REDMI01',8231],['POCO02',8232]] as const){q.putDevice(0,{serial,name:serial,systemPort:port,paused:false});f.store.cache('device-inspection:'+serial,{inspection:{shopee:{version:'fixture-v1'}}});}
  for(let i=0;i<6;i++){const id='channel-0'+(i+1),serial=i<3?'REDMI01':'POCO02',accountId='account.'+(i+1),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),c={...prototype,id,revision:(f.store.channel(id)?.revision??0)+1,name:accountId,deviceId:serial,publishingAccountId:accountId,presenterAssetId:presenter.id,productionPrompt:{preset:'fashion-ugc' as const,text:presetById('fashion-ugc').prompt}};f.store.putChannel(c);presenters.set(id,presenter.id);setChannelControl(f.store,id,0,'ACTIVE');q.putBinding(0,{channelId:id,channelRevision:c.revision,serial,accountId,order:i%3+1,enabled:true,paused:false});f.store.cache('account-proof:'+serial+':'+accountId,{serial,accountId,username:accountId,verifiedAt:new Date().toISOString(),accounts:[accountId],avatar:null,switchingVerified:true});f.store.cache('android-switch-evidence:'+serial+':'+accountId,{serial,accountId,version:'fixture-v1'});}
  q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,productionEnabled:true,publishingEnabled:true,dailyLimit:1});
  const coordinator={isBusy:()=>false,adb:{}} as unknown as AndroidCoordinator,m=new AndroidManagement(f.service,q,coordinator);assert.ok(m.status().channels.every(c=>!c.ready),'legacy evidence never grants v2');seedCapabilities(f.store,q);assert.ok(m.status().channels.every(c=>c.ready));
  const channels=f.store.channels(),at=new Date().toISOString(),batch=startDaily(f.service,'six-one',at,['1:1'],channels.map(c=>c.id));assert.equal(batch.jobs.length,120);assert.equal(batch.jobs.filter(j=>j.state==='PREPARING').length,6);assert.equal(batch.jobs.filter(j=>j.state==='DRAFT').length,114);startDaily(f.service,'six-one',at,['1:1'],channels.map(c=>c.id));assert.equal(f.store.runs().length,1);
  const product=await saveImage(f.root,f.store,fixturePng,'product'),video=join(f.root,'fixture.mp4');execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=180x320:r=12','-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',video],{windowsHide:true,timeout:30000});const technical=await verifyVideo(video,10,true);assert.equal(technical.technicalPass,true);
  for(const [index,j] of batch.jobs.filter(j=>j.state==='PREPARING').entries()){j.product.productAssetId=product.id;await prepareDirect(f.service,j);assert.equal(j.channel.presenterAssetId,presenters.get(j.channelId));assert.equal(j.studio!.imageSha256,product.sha256);assert.equal(directProblems(f.service,j).length,0);const tags=' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น',caption=['ก','ข','ค','ง','จ','ฉ'][index]!.repeat(144-Array.from(tags).length)+tags;acceptCaption(f.service,j,'[POST_TEXT]'+caption+'[/POST_TEXT]','fixture-caption-'+index);const ownVideo=join(f.root,j.id+'.mp4');copyFileSync(video,ownVideo);j.videoAssetId=(await registerVideo(f.root,f.store,ownVideo,j.id)).id;j.technical=technical;j.state='NEEDS_REVIEW';f.service.saveJob(j);}
  await f.service.releaseCompleted();assert.equal(f.store.packages().length,6);assert.equal(f.store.requests().length,0,'This integration fixture performs no external Meta requests');const library=videoLibrary(f.store,f.root);assert.equal(library.entries.length,6);assert.ok(library.entries.every(e=>e.state==='APPROVED'&&e.dataComplete));
  const notices:string[]=[],publisher=new AndroidPublishingRuntime(f.service,f.db,q,coordinator,(_key,message)=>notices.push(message));publisher.enqueueToday();publisher.enqueueToday();assert.deepEqual(notices,[]);assert.equal(q.items().length,6);assert.equal(new Set(q.items().map(p=>p.accountId)).size,6);
  const packagesBefore=JSON.stringify(f.store.packages());let clock=start;
  for(const serial of ['REDMI01','POCO02']){const expected=q.bindings().filter(b=>b.value.serial===serial).sort((a,b)=>a.value.order-b.value.order);for(const binding of expected){t.mock.timers.setTime(clock);const now=new Date(clock).toISOString(),lease=q.claim(serial,now);assert.ok(lease);assert.equal(q.claim(serial,now),null,'Only one durable owner per phone');const h=publisher.handoffs.read(lease.packageId);assert.equal(h.binding.accountId,binding.value.accountId);assert.equal(h.binding.serial,serial);assert.equal(h.package.target.accountId,binding.value.accountId);const ledger=new PublicationLedger(publisher.handoffs.publicationStore(lease.packageId),f.db,f.repos),attemptId='fixture-'+lease.packageId;q.beginSubmission(lease,attemptId,()=>ledger.beginPublishing(lease.packageId,attemptId),now);const receipt:SubmissionReceipt={publicationKey:h.package.publicationKey,packageId:h.package.id,channelId:h.package.channelId,accountId:binding.value.accountId,serial,shopId:h.package.product.shopId,itemId:h.package.product.itemId,attemptId,status:'SENT',sentAt:now,evidence:['fixture-only']};assert.throws(()=>ledger.submitted({...receipt,accountId:'wrong.account'}),/identity/);ledger.submitted(receipt);q.sent(receipt,now);q.sent(receipt,now);assert.equal(q.dailyUsage(binding.value.accountId,now),1);assert.equal(q.claim(serial,now),null,'Cooldown still applies between accounts');clock+=301000;}}
  assert.equal(q.items().filter(p=>p.state==='SENT').length,6);assert.equal(f.repos.useEvents.listForProduct('1','1').length,1);assert.equal(JSON.stringify(f.store.packages()),packagesBefore);
  const reopened=openContentDatabase(f.root);try{const persisted=new AndroidQueue(new ContentStore(reopened));assert.equal(persisted.items().filter(p=>p.state==='SENT').length,6);for(const serial of ['REDMI01','POCO02'])assert.equal(persisted.claim(serial,new Date(clock).toISOString()),null);}finally{reopened.close();}
  for(const serial of ['REDMI01','POCO02']){assert.equal(q.switchingReady(serial,'next-release'),true,'unchanged evidenced structure is not invalidated by version text');const b=q.bindings().find(b=>b.value.serial===serial)!;f.store.cache('android-switch-capability:v2:'+serial+':'+b.value.accountId,null);assert.equal(q.switchingReady(serial,'next-release'),false,'a missing account capability still blocks the entire phone');}
 }finally{f.close();}
});
