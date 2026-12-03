import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng,fixtureProduct} from './content-fixtures.js';
import {libraryUploadFixture} from './library-upload-fixture.js';
import {saveImage,registerVideo} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {prepareDirect,captionCheck} from '../src/content/direct.js';
import {checkProductData,productDataReader,prepareProductData} from '../src/content/product-data.js';
import {PublicationLedger} from '../src/content/publication.js';
import {AndroidQueue} from '../src/android/queue.js';
import {AndroidPublishingRuntime} from '../src/android/publisher.js';
import type {AndroidCoordinator} from '../src/android/coordinator.js';
import {ContentInventory} from '../src/android/inventory.js';
import {UploadRecovery} from '../src/android/recovery.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {importantAndroidIssues} from '../src/core/important-issues.js';
import {dailyProductSetPlan,freezeDailyProductSetCarryover} from '../src/content/daily-product-set-plan.js';
import {dailyProductionPairs} from '../src/content/daily.js';
import {retireProduct} from '../src/content/product-retirement.js';
import {bangkokDate} from '../src/core/use-events.js';

const step=async()=>{await new Promise(r=>setTimeout(r,5));return new Date().toISOString();};

async function uploadFixture(){
 const f=contentFixture(),q=new AndroidQueue(f.store,()=>300),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),image=await saveImage(f.root,f.store,fixturePng,'product');
 const baseAt=new Date(Date.now()-120000).toISOString();
 f.db.prepare('UPDATE rounds SET slot=?,started_at=?,finished_at=? WHERE round_id=?').run(`${bangkokDate(baseAt)}-00-initial`,baseAt,baseAt,'r');
 f.db.prepare('UPDATE observations SET observed_at=?,posted_at=? WHERE round_id=?').run(baseAt,baseAt,'r');
 for(const [i,c] of f.store.channels().entries()){
  const serial='STALLPHONE'+i;
  q.putDevice(0,{serial,name:'Stall remediation phone '+i,systemPort:8295+i,paused:false});
  const channel={...c,revision:c.revision+1,presenterAssetId:presenter.id,deviceId:serial,publishingAccountId:'stall.account.'+i};
  f.store.putChannel(channel);
  q.putBinding(0,{channelId:channel.id,channelRevision:channel.revision,serial,accountId:channel.publishingAccountId,order:1,enabled:true,paused:false});
  setChannelControl(f.store,channel.id,0,'ACTIVE');
 }
 const pol=q.policy();q.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:true});
 f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});
 mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'synthetic');
 mkdirSync(join(f.root,'state','android','handoffs'),{recursive:true});
 const coordinator={adb:{},isBusy:()=>false,isUploadBusy:()=>false} as unknown as AndroidCoordinator;
 const notices:Array<{key:string;message:string}>=[];
 const runtime=new AndroidPublishingRuntime(f.service,f.db,q,coordinator,(key,message)=>notices.push({key,message}));
 const inventory=new ContentInventory(f.service,q,runtime,(key,message)=>notices.push({key,message}));
 return {...f,q,runtime,inventory,presenter,image,notices};
}

function grantWindow(q:AndroidQueue,packageIds:string[],at:string){
 const pol=q.policy();
 q.setPolicy(pol.revision,{...pol.value,publishingEnabled:false});
 q.setTestWindow(q.testWindow().revision,{packageIds,expiresAt:new Date(Date.parse(at)+600000).toISOString()},at);
 q.setPolicy(q.policy().revision,{...q.policy().value,publishingEnabled:true});
}

async function releaseJobAsPackage(f:Awaited<ReturnType<typeof uploadFixture>>,jobId:string,tag:string,backdate?:{localDate:string;dailySetId:string}){
 const j=f.service.getJob(jobId);
 j.product.productAssetId=f.image.id;
 if(!j.product.imageUrl)j.product.imageUrl='https://down-th.img.susercontent.com/file/original-cover-'+j.product.itemId;
 f.service.saveJob(j);
 const obs=f.repos.observations.get(j.product.observationId)!;
 f.db.prepare('UPDATE observations SET image_url=? WHERE observation_id=?').run(j.product.imageUrl,obs.observationId);
 await prepareDirect(f.service,j);
 const mp4=join(f.root,`video-${tag}-${jobId}.mp4`);writeFileSync(mp4,`mp4-${tag}-${jobId}`);
 const asset=await registerVideo(f.root,f.store,mp4,j.id);
 const prefix=jobId.replace(/-/g,'').slice(0,8)+' ';
 const caption=prefix+'ก'.repeat(93)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น';
 j.videoAssetId=asset.id;j.technical={technicalPass:true,sha256:asset.sha256,duration:10};
 j.studio!.caption={...j.studio!.caption,...captionCheck(caption),revision:2};j.plan.caption=caption;j.state='NEEDS_REVIEW';
 f.service.saveJob(j);
 await f.service.releaseCompleted();
 const pkg=f.store.packages().find(p=>p.jobId===j.id)!;
 if(!backdate)return pkg;
 const oldPkg={...pkg,localDate:backdate.localDate,publicationKey:`${backdate.localDate}:${pkg.channelId}:${pkg.product.shopId}:${pkg.product.itemId}`,lineage:{...pkg.lineage!,dailySetId:backdate.dailySetId}};
 f.store.putPackage(oldPkg);
 return oldPkg;
}

function insertScanRound(f:ReturnType<typeof contentFixture>,roundId:string,at:string,overrides:Record<string,Partial<{title:string;imageUrl:string|null;productUrl:string}>>={}){
 const baseRound=f.repos.rounds.get('r')!,slot=`${bangkokDate(at)}-scan-${roundId}`;
 f.repos.rounds.create({...baseRound,roundId,slot,startedAt:at,finishedAt:at});
 for(let i=1;i<=25;i++){
  const old=f.repos.observations.get('r-'+i);if(!old)continue;
  const ov=overrides[String(i)]??{};
  f.repos.observations.insert({...old,observationId:`${roundId}-${i}`,roundId,observedAt:at,
   title:ov.title??old.title,
   imageUrl:ov.imageUrl!==undefined?ov.imageUrl:(old.imageUrl??`https://down-th.img.susercontent.com/file/original-cover-${i}`),
   productUrl:ov.productUrl??old.productUrl});
 }
}

test('L1: cover-only image swaps pass all 6 upload-phase checks without mutating snapshots while production stays strict',async()=>{
 const f=await uploadFixture();
 try{
  const now=new Date(Date.now()-60000).toISOString(),batch=startDaily(f.service,'l1-batch',now,['1:1','1:2']);
  const uploadJob=batch.jobs.find(j=>j.channelId==='channel-01'&&j.product.itemId==='1')!;
  const prodJob=f.service.getJob(batch.jobs.find(j=>j.channelId==='channel-02'&&j.product.itemId==='1')!.id);
  prodJob.product.productAssetId=f.image.id;prodJob.product.imageUrl='https://down-th.img.susercontent.com/file/original-cover-1';f.service.saveJob(prodJob);
  const pkg=await releaseJobAsPackage(f,uploadJob.id,'l1');
  await prepareDirect(f.service,prodJob);
  const savedJobBefore=JSON.stringify(f.service.getJob(uploadJob.id).product),savedPkgBefore=JSON.stringify(pkg);

  const later=await step();
  insertScanRound(f,'cover-swap',later,{'1':{imageUrl:'https://down-th.img.susercontent.com/file/swapped-new-cover-999'}});

  // Production-phase prepareProductData MUST remain strict on cover change.
  assert.equal(prepareProductData(f.service,prodJob,later),false);
  assert.equal(prodJob.state,'BLOCKED');
  assert.equal(prodJob.studio?.dataCheck?.status,'changed');

  // 1) checkProductData + productDataReader with allowCoverSwap
  const currentUploadJob=f.service.getJob(uploadJob.id);
  assert.equal(checkProductData(f.repos,currentUploadJob.product,later).check.status,'changed');
  assert.equal(checkProductData(f.repos,currentUploadJob.product,later,undefined,{allowCoverSwap:true}).check.status,'verified');
  assert.equal(productDataReader(f.repos,later,{allowCoverSwap:true})(currentUploadJob.product).check.status,'verified');

  // 2) ContentInventory.candidates (including legacy cover-swap admission error cache)
  f.store.cache('inventory-admission-error:'+pkg.id,{message:'ข้อมูลสินค้าเปลี่ยน: ภาพอ้างอิงเป็นคนละไฟล์ ต้องตรวจคลิป',at:later});
  const cand=f.inventory.candidates(later).find(c=>c.package.id===pkg.id)!;
  assert.equal(cand.reason,null);
  f.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('inventory-admission-error:'+pkg.id);

  // 3) AndroidPublishingRuntime.enqueueToday
  f.runtime.enqueueToday(later);
  assert.equal(f.q.item(pkg.id)?.state,'READY');
  assert.equal(f.q.item(pkg.id)?.freshnessAt,later);

  // 4) AndroidPublishingRuntime.revalidate
  const newer=await step();
  insertScanRound(f,'cover-swap-2',newer,{'1':{imageUrl:'https://down-th.img.susercontent.com/file/swapped-new-cover-1000'}});
  const revalidated=f.runtime.revalidate(pkg.id,f.q.item(pkg.id)!.updatedAt,undefined,false,'preserve',newer);
  assert.equal(revalidated.state,'READY');
  assert.equal(revalidated.admission?.observationId,'cover-swap-2-1');

  // 5) AndroidPublishingRuntime.refreshQueuedData
  const newest=await step();
  insertScanRound(f,'cover-swap-3',newest,{'1':{imageUrl:'https://down-th.img.susercontent.com/file/swapped-new-cover-1001'}});
  (f.runtime as unknown as {refreshQueuedData(serial:string):void}).refreshQueuedData('STALLPHONE0');
  assert.equal(f.q.item(pkg.id)?.state,'READY');
  assert.equal(f.q.item(pkg.id)?.admission?.observationId,'cover-swap-3-1');

  // 6) PublicationLedger.mayPublish & pre-post submission gate
  const ledger=new PublicationLedger(f.runtime.handoffs.publicationStore(pkg.id),f.db,f.repos);
  assert.equal(ledger.mayPublish(pkg.id),true);
  const claimAt=await step();
  grantWindow(f.q,[pkg.id],claimAt);
  const lease=f.q.claim('STALLPHONE0',claimAt)!;
  assert.equal(lease.packageId,pkg.id);
  const prePost=checkProductData(f.repos,f.service.getJob(pkg.jobId).product,claimAt,undefined,{allowCoverSwap:true});
  assert.equal(prePost.observation?.observationId,'cover-swap-3-1');
  f.q.refreshSubmissionData(lease,prePost.observation!.observationId,prePost.observation!.observedAt,claimAt);
  f.q.fail(lease,'test release before post',claimAt);
  f.runtime.revalidate(pkg.id,f.q.item(pkg.id)!.updatedAt,undefined,false,'manual-requeue',claimAt);

  // Non-cover mutations MUST still fail even with allowCoverSwap: true
  const badTitleAt=await step();
  insertScanRound(f,'title-changed',badTitleAt,{'1':{title:'Changed Product 1 Title',imageUrl:'https://down-th.img.susercontent.com/file/swapped-new-cover-1002'}});
  assert.equal(checkProductData(f.repos,f.service.getJob(pkg.jobId).product,badTitleAt,undefined,{allowCoverSwap:true}).check.status,'changed');
  assert.equal(ledger.mayPublish(pkg.id),false);
  (f.runtime as unknown as {refreshQueuedData(serial:string):void}).refreshQueuedData('STALLPHONE0');
  assert.equal(f.q.item(pkg.id)?.state,'BLOCKED');
  assert.match(f.q.item(pkg.id)?.error??'',/ชื่อสินค้า/);

  // ExtraComm false, URL mismatch, claims non-empty, missing observation, and inactive store still fail; null imageUrl passes only with allowCoverSwap
  const latestObs=f.repos.observations.get('cover-swap-3-1')!;
  assert.equal(checkProductData(f.repos,currentUploadJob.product,newest,{observation:{...latestObs,title:'Product 1',imageUrl:null},active:true},{allowCoverSwap:true}).check.status,'verified');
  assert.equal(checkProductData(f.repos,currentUploadJob.product,newest,{observation:{...latestObs,title:'Product 1',imageUrl:null},active:true}).check.status,'changed');
  assert.equal(checkProductData(f.repos,currentUploadJob.product,newest,{observation:undefined,active:false},{allowCoverSwap:true}).check.status,'waiting');
  assert.equal(checkProductData(f.repos,{...currentUploadJob.product,claims:[{text:'claim',source:'user'}]},newest,undefined,{allowCoverSwap:true}).check.status,'changed');
  assert.equal(checkProductData(f.repos,{...currentUploadJob.product,productUrl:'https://shopee.co.th/product/1/999'},newest,undefined,{allowCoverSwap:true}).check.status,'changed');
  assert.equal(checkProductData(f.repos,currentUploadJob.product,newest,{observation:{...latestObs,extraComm:false as unknown as true},active:true},{allowCoverSwap:true}).check.status,'changed');
  f.repos.stores.remove('s');
  assert.equal(checkProductData(f.repos,currentUploadJob.product,newest,undefined,{allowCoverSwap:true}).check.status,'changed');
  f.repos.stores.restore('s');

  // Original snapshots never mutated
  assert.equal(JSON.stringify(f.service.getJob(uploadJob.id).product),savedJobBefore);
  assert.equal(JSON.stringify(f.store.package(pkg.id)),savedPkgBefore);
 }finally{f.close();}
});

test('L2: stale-day READY rows roll over automatically when carryover is automatic and hold into BLOCKED when product data fails',async()=>{
 const f=await uploadFixture();
 try{
  const now=new Date(Date.now()-10000).toISOString(),yesterday=new Date(Date.parse(now)-86400000).toISOString(),yesterdayDate=bangkokDate(yesterday),todayDate=bangkokDate(now);
  const batch=startDaily(f.service,'l2-batch',now,['1:1','1:2','1:3','1:4']);
  const originSetId='l2-yesterday-set';
  batch.dailySetId=originSetId;f.store.putBatch(batch);
  const pPass=await releaseJobAsPackage(f,batch.jobs.find(j=>j.channelId==='channel-01'&&j.product.itemId==='1')!.id,'l2-pass',{localDate:yesterdayDate,dailySetId:originSetId});
  const pQuota=await releaseJobAsPackage(f,batch.jobs.find(j=>j.channelId==='channel-01'&&j.product.itemId==='2')!.id,'l2-quota',{localDate:yesterdayDate,dailySetId:originSetId});
  const pFail=await releaseJobAsPackage(f,batch.jobs.find(j=>j.channelId==='channel-02'&&j.product.itemId==='3')!.id,'l2-fail',{localDate:yesterdayDate,dailySetId:originSetId});
  const pProtected=await releaseJobAsPackage(f,batch.jobs.find(j=>j.channelId==='channel-03'&&j.product.itemId==='4')!.id,'l2-prot',{localDate:yesterdayDate,dailySetId:originSetId});
  batch.localDate=yesterdayDate;f.store.putBatch(batch);

  // Enqueue all 4 as yesterday READY rows (including historical data-wait event on pPass to verify non-pristine stale READY rollover)
  for(const [rank,p] of [pPass,pQuota,pFail,pProtected].entries()){
   const b=f.q.bindings().find(x=>x.value.channelId===p.channelId)!.value;
   const h=f.runtime.handoffs.prepare(p.id,{channelId:p.channelId,serial:b.serial,accountId:b.accountId},b.channelRevision,yesterday);
   f.q.enqueue({packageId:p.id,sourceHash:h.sourceHash,channelId:p.channelId,channelRevision:b.channelRevision,serial:b.serial,accountId:b.accountId,dailySetId:originSetId,localDate:yesterdayDate,shopId:p.product.shopId,itemId:p.product.itemId,videoSha256:p.video.sha256,freshnessAt:yesterday,readyAt:yesterday,rank:rank+1},yesterday);
  }
  f.q.holdForData(pPass.id,f.q.item(pPass.id)!.updatedAt,'รอข้อมูลสินค้าชั่วคราว',yesterday);
  f.q.revalidate(pPass.id,f.q.item(pPass.id)!.updatedAt,pPass.lineage!.observationId,yesterday,yesterday);
  assert.equal(f.inventory.pristine(pPass.id),false,'historical data-wait event makes pristine false');

  // Protect pProtected with an active upload recovery attempt; also preserve phone failure streak across automatic rollover
  const recovery=new UploadRecovery(f.store);recovery.setPolicy(1,{enabled:true,maxRetries:2,consecutiveProductFailureLimit:3});
  f.store.cache('android-recovery:attempt:'+pProtected.id,{schemaVersion:1,packageId:pProtected.id,serial:'STALLPHONE2',policyRevision:2,retries:1,maxRetries:2,disposition:'retrying',error:'temp',updatedAt:yesterday});
  f.store.cache('android-recovery:phone:STALLPHONE0',{schemaVersion:1,serial:'STALLPHONE0',failedProducts:['9:9'],held:false,pauseDeviceRevision:null,updatedAt:yesterday});

  // Cap dailyLimit=1 so channel-01 can advance pPass (rank 1) while leaving pQuota (rank 2) waiting for quota; break product 3's title today
  const pol=f.q.policy();f.q.setPolicy(pol.revision,{...pol.value,dailyLimit:1});
  const scanAt=await step();
  insertScanRound(f,'l2-today',scanAt,{'3':{title:'Changed Product 3'},'1':{imageUrl:'https://down-th.img.susercontent.com/file/swapped-1'}});

  // Manual carryover policy must NOT auto-rollover stale READY rows
  f.inventory.setPolicy(1,{carryover:'manual'});
  await f.inventory.admit(scanAt);
  assert.equal(f.q.item(pPass.id)?.admission?.localDate,yesterdayDate);
  assert.equal(f.q.item(pFail.id)?.state,'READY');

  // Automatic carryover policy advances pPass to today, leaves pQuota in READY waiting, holds pFail into BLOCKED (surfacing in importantAndroidIssues), and skips pProtected
  f.inventory.setPolicy(2,{carryover:'automatic'});
  assert.equal(f.inventory.candidates(scanAt).find(c=>c.package.id===pPass.id)?.reason,null);
  await f.inventory.admit(scanAt);

  assert.equal(f.q.item(pPass.id)?.state,'READY');
  assert.equal(f.q.item(pPass.id)?.admission?.localDate,todayDate);
  assert.deepEqual(recovery.phone('STALLPHONE0').failedProducts,['9:9'],'preserve mode retains phone recovery streak');

  assert.equal(f.q.item(pQuota.id)?.state,'READY');
  assert.equal(f.q.item(pQuota.id)?.admission,undefined,'quota-excess item stays READY without error until quota opens');

  assert.equal(f.q.item(pFail.id)?.state,'BLOCKED');
  assert.match(f.q.item(pFail.id)?.error??'',/ชื่อสินค้า/);
  const {issues}=importantAndroidIssues(f.store);
  assert.equal(issues.some(i=>i.id==='upload:'+pFail.id),true,'held stale row surfaces in งานต้องจัดการ');

  assert.equal(f.q.item(pProtected.id)?.state,'READY');
  assert.equal(f.q.item(pProtected.id)?.admission,undefined,'row with active recovery attempt is never auto-rolled');

  // Claiming on STALLPHONE0 now succeeds for today's rolled-over pPass!
  const claimAt=await step();
  grantWindow(f.q,[pPass.id],claimAt);
  const lease=f.q.claim('STALLPHONE0',claimAt);
  assert.equal(lease?.packageId,pPass.id);
  f.q.fail(lease!,'release test lease',claimAt);

  // Raising dailyLimit=2 while STALLPHONE0 is paused defers pQuota cleanly (stays READY, no error); unpausing advances pQuota
  const pol2=f.q.policy();f.q.setPolicy(pol2.revision,{...pol2.value,dailyLimit:2});
  const dev0=f.q.devices().find(d=>d.value.serial==='STALLPHONE0')!;
  const pausedDev0=f.q.putDevice(dev0.revision,{...dev0.value,paused:true});
  const pausedRolloverAt=await step();
  assert.equal(f.runtime.rolloverStaleReady(pausedRolloverAt,'STALLPHONE0'),0);
  assert.equal(f.q.item(pQuota.id)?.state,'READY');
  assert.equal(f.q.item(pQuota.id)?.admission,undefined,'paused device defers valid stale READY row cleanly');
  f.q.putDevice(pausedDev0.revision,{...pausedDev0.value,paused:false});
  const nextRolloverAt=await step();
  assert.equal(f.runtime.rolloverStaleReady(nextRolloverAt,'STALLPHONE0'),1);
  assert.equal(f.q.item(pQuota.id)?.admission?.localDate,todayDate);

  // Stale READY row with uncertain receipt is NEVER rolled over or held for data even if recovery cache is absent
  f.store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('android-recovery:attempt:'+pProtected.id);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('uncertain-prot',pProtected.id,'uncertain',JSON.stringify({packageId:pProtected.id,attemptId:'att-prot'}));
  assert.equal(f.runtime.rolloverStaleReady(await step(),'STALLPHONE2'),0);
  assert.equal(f.q.item(pProtected.id)?.state,'READY');
  assert.equal(f.q.item(pProtected.id)?.admission,undefined);

  // Repeat tick while pFail is still broken must NOT churn DB/events; once a newer scan fixes product 3, stale data-held BLOCKED row recovers automatically!
  const beforeNoop=f.q.item(pFail.id)!.updatedAt;
  assert.equal(f.runtime.rolloverStaleReady(await step(),'STALLPHONE1'),0);
  assert.equal(f.q.item(pFail.id)?.updatedAt,beforeNoop);
  const fixedAt=await step();
  insertScanRound(f,'l2-fixed-3',fixedAt,{'3':{title:'Product 3','imageUrl':'https://down-th.img.susercontent.com/file/swapped-3'}});
  assert.equal(f.runtime.rolloverStaleReady(fixedAt,'STALLPHONE1'),1);
  assert.equal(f.q.item(pFail.id)?.state,'READY');
  assert.equal(f.q.item(pFail.id)?.admission?.localDate,todayDate);

  // Stale READY row whose cohort pair is suppressed or permanently failed must NOT be turned into BLOCKED 'ตรวจข้อมูลสินค้า: Ineligible or suppressed work'
  batch.localDate=todayDate;f.store.putBatch(batch);
  const pSupp=await releaseJobAsPackage(f,batch.jobs.find(j=>j.channelId==='channel-02'&&j.product.itemId==='4')!.id,'l2-supp',{localDate:yesterdayDate,dailySetId:originSetId});
  batch.localDate=yesterdayDate;f.store.putBatch(batch);
  const b2=f.q.bindings().find(x=>x.value.channelId===pSupp.channelId)!.value;
  const hSupp=f.runtime.handoffs.prepare(pSupp.id,{channelId:pSupp.channelId,serial:b2.serial,accountId:b2.accountId},b2.channelRevision,yesterday);
  f.q.enqueue({packageId:pSupp.id,sourceHash:hSupp.sourceHash,channelId:pSupp.channelId,channelRevision:b2.channelRevision,serial:b2.serial,accountId:b2.accountId,dailySetId:originSetId,localDate:yesterdayDate,shopId:pSupp.product.shopId,itemId:pSupp.product.itemId,videoSha256:pSupp.video.sha256,freshnessAt:yesterday,readyAt:yesterday,rank:9},yesterday);
  f.store.db.prepare('INSERT INTO android_suppressions VALUES(?,?,?,?)').run(originSetId,'1:4','channel-02',JSON.stringify({commandId:'supp-test',at:fixedAt}));
  assert.equal(f.runtime.rolloverStaleReady(await step(),'STALLPHONE1'),0);
  assert.equal(f.q.item(pSupp.id)?.state,'READY');
  assert.equal(f.inventory.clips(fixedAt)[pSupp.id]?.bucket,'history');
 }finally{f.close();}
});

test('L3: frozen carryover releases retired or origin-suppressed unsent pairs for dailyProductionPairs refill while SENT/VERIFIED never reopen slots',async()=>{
 const f=await uploadFixture();
 try{
  const baseAt=new Date(Date.now()-120000).toISOString();
  for(let i=21;i<=23;i++)fixtureProduct(f.repos,String(i),baseAt);
  const now=new Date(Date.now()-10000).toISOString(),yesterday=new Date(Date.parse(now)-86400000).toISOString(),yesterdayDate=bangkokDate(yesterday);

  // Create yesterday's scan round & batch for products 1:21, 1:22, 1:23 (disjoint from today's 20-item daily set 1:1..1:20)
  const baseRound=f.repos.rounds.get('r')!;
  f.repos.rounds.create({...baseRound,roundId:'r-yest',slot:`${yesterdayDate}-00-scan`,startedAt:yesterday,finishedAt:yesterday});
  for(let i=21;i<=23;i++){const old=f.repos.observations.get('r-'+i)!;f.repos.observations.insert({...old,observationId:'r-yest-'+i,roundId:'r-yest',observedAt:yesterday,postedAt:yesterday});}
  f.selection.refresh(yesterday,'r-yest');
  const oldBatch=startDaily(f.service,'l3-yesterday',yesterday,['1:21','1:22','1:23']);
  const originSetId=oldBatch.dailySetId;

  // Release packages on channel-01 (1:21, 1:22, 1:23), channel-02 (1:21, 1:22), channel-03 (1:21); cancel unused peer jobs
  const keep=new Set([
   oldBatch.jobs.find(j=>j.channelId==='channel-01'&&j.product.itemId==='21')!.id,
   oldBatch.jobs.find(j=>j.channelId==='channel-01'&&j.product.itemId==='22')!.id,
   oldBatch.jobs.find(j=>j.channelId==='channel-01'&&j.product.itemId==='23')!.id,
   oldBatch.jobs.find(j=>j.channelId==='channel-02'&&j.product.itemId==='21')!.id,
   oldBatch.jobs.find(j=>j.channelId==='channel-02'&&j.product.itemId==='22')!.id,
   oldBatch.jobs.find(j=>j.channelId==='channel-03'&&j.product.itemId==='21')!.id,
  ]);
  const pkgs=new Map<string,Awaited<ReturnType<typeof releaseJobAsPackage>>>();
  for(const j of oldBatch.jobs){
   if(!keep.has(j.id)){const cur=f.service.getJob(j.id);cur.state='CANCELLED';f.store.putJob(cur);continue;}
   // Temporarily set localDate=today so releaseCompleted allows building the package, then backdate batch & package to yesterday
   oldBatch.localDate=bangkokDate(now);f.store.putBatch(oldBatch);
   const oldPkg=await releaseJobAsPackage(f,j.id,'l3',{localDate:yesterdayDate,dailySetId:originSetId});
   const b=f.q.bindings().find(x=>x.value.channelId===oldPkg.channelId)!.value;
   const h=f.runtime.handoffs.prepare(oldPkg.id,{channelId:oldPkg.channelId,serial:b.serial,accountId:b.accountId},b.channelRevision,yesterday);
   f.q.enqueue({packageId:oldPkg.id,sourceHash:h.sourceHash,channelId:oldPkg.channelId,channelRevision:b.channelRevision,serial:b.serial,accountId:b.accountId,dailySetId:originSetId,localDate:yesterdayDate,shopId:oldPkg.product.shopId,itemId:oldPkg.product.itemId,videoSha256:oldPkg.video.sha256,freshnessAt:yesterday,readyAt:yesterday,rank:1},yesterday);
   pkgs.set(`${oldPkg.channelId}:${oldPkg.product.shopId}:${oldPkg.product.itemId}`,oldPkg);
  }
  oldBatch.localDate=yesterdayDate;f.store.putBatch(oldBatch);

  // Freeze today's carryover cleanly at start of today (today's daily_set has 1:1..1:20 = 20 fresh refill items)
  const todayAt=await step(),todayDate=bangkokDate(todayAt);
  f.store.db.prepare('DELETE FROM meta_cache WHERE key IN (?,?)').run('daily-product-set-carryover:'+todayDate,'production-rollover:'+todayDate);
  insertScanRound(f,'l3-today',todayAt);
  const frozen=freezeDailyProductSetCarryover(f.service,todayAt);
  assert.deepEqual(frozen.productsByChannel,{
   'channel-01':['1:21','1:22','1:23'],
   'channel-02':['1:21','1:22'],
   'channel-03':['1:21'],
  });
  const channels=['channel-01','channel-02','channel-03'];
  let plan=dailyProductSetPlan(f.service,todayAt,channels);
  assert.deepEqual(plan.channels.map(c=>c.carryoverCount),[3,2,1]);
  assert.deepEqual(plan.channels.map(c=>c.refillCount),[17,18,19]);

  // 1) Normal SENT completion on channel-01:1:22 MUST NEVER reopen carryover slot (even if later suppressed!)
  const sentPkg=pkgs.get('channel-01:1:22')!;
  const sentAt=await step();
  f.runtime.revalidate(sentPkg.id,f.q.item(sentPkg.id)!.updatedAt,undefined,false,'preserve',sentAt);
  grantWindow(f.q,[sentPkg.id],sentAt);
  const sentLease=f.q.claim('STALLPHONE0',sentAt)!;
  assert.equal(sentLease.packageId,sentPkg.id);
  const ledger=new PublicationLedger(f.runtime.handoffs.publicationStore(sentPkg.id),f.db,f.repos);
  const attemptId='l3-sent-attempt-1';
  f.q.beginSubmission(sentLease,attemptId,()=>ledger.beginPublishing(sentPkg.id,attemptId),sentAt,false);
  const receipt={publicationKey:sentPkg.publicationKey,packageId:sentPkg.id,channelId:sentPkg.channelId,accountId:f.q.item(sentPkg.id)!.accountId,serial:'STALLPHONE0',shopId:sentPkg.product.shopId,itemId:sentPkg.product.itemId,attemptId,status:'SENT' as const,sentAt,evidence:['ev-1']};
  ledger.submitted(receipt);
  f.q.sent(receipt,sentAt);
  assert.equal(f.q.item(sentPkg.id)?.state,'SENT');

  plan=dailyProductSetPlan(f.service,sentAt,channels);
  assert.deepEqual(plan.channels.map(c=>c.carryoverCount),[3,2,1],'normal SENT completion never reopens carryover');

  // Even if android_suppressions is later written on originSetId for 1:22, SENT receipt prevents reopening!
  f.q.suppress(originSetId,'1:22','channel-01','post-sent-suppress',sentAt);
  // Likewise, a VERIFIED (published) receipt on channel-02:1:22 NEVER reopens carryover even if suppressed
  const verPkg=pkgs.get('channel-02:1:22')!;
  const ledger2=new PublicationLedger(f.runtime.handoffs.publicationStore(verPkg.id),f.db,f.repos);
  const verAt=await step();
  ledger2.published({publicationKey:verPkg.publicationKey,packageId:verPkg.id,channelId:verPkg.channelId,accountId:f.q.item(verPkg.id)!.accountId,shopId:verPkg.product.shopId,itemId:verPkg.product.itemId,postId:'post-1-22',postUrl:'https://shopee.co.th/video/post-1-22',evidence:['ev-ver-1'],verifiedAt:verAt});
  f.q.suppress(originSetId,'1:22','channel-02','post-verified-suppress',verAt);
  plan=dailyProductSetPlan(f.service,verAt,channels);
  assert.deepEqual(plan.channels.map(c=>c.carryoverCount),[3,2,1],'SENT and VERIFIED carryovers stay frozen even after suppression');

  // 2) Explicit origin suppression on unsent channel-01:1:23 releases ONLY channel-01's carryover slot
  f.q.suppress(originSetId,'1:23','channel-01','operator-remove-1-23',sentAt);
  assert.equal(f.q.item(pkgs.get('channel-01:1:23')!.id)?.state,'SUPPRESSED');
  plan=dailyProductSetPlan(f.service,sentAt,channels);
  assert.deepEqual(plan.channels.map(c=>c.carryoverCount),[2,2,1]);
  assert.deepEqual(plan.channels.map(c=>c.refillCount),[18,18,19]);

  // 3) Product retirement on unsent 1:21 releases 1:21 across ALL 3 channels (while channel-01 & channel-02 retain 1:22!)
  const job21=f.service.getJob(pkgs.get('channel-01:1:21')!.jobId);
  retireProduct(f.service,job21.id,'retire-carryover-1-21',{expectedUpdatedAt:job21.updatedAt,reason:'discontinued'});
  plan=dailyProductSetPlan(f.service,sentAt,channels);
  assert.deepEqual(plan.channels.map(c=>c.carryoverProducts),[['1:22'],['1:22'],[]]);
  assert.deepEqual(plan.channels.map(c=>c.carryoverCount),[1,1,0]);
  assert.deepEqual(plan.channels.map(c=>c.refillCount),[19,19,20]);
  assert.deepEqual(plan.channels.map(c=>c.plannedTotal),[20,20,20]);

  // dailyProductionPairs + startDaily admits all missing refill pairs and reaches idempotency on second tick
  const admitAt=await step();
  const pairs=dailyProductionPairs(f.service,f.inventory,channels,admitAt);
  assert.deepEqual(channels.map(c=>pairs[c]!.length),[19,19,20]);
  const daily=f.selection.read(admitAt);
  const started=startDaily(f.service,'l3-auto-refill',admitAt,undefined,channels,{daily,purpose:'daily',pairs});
  assert.equal(f.store.jobs(started.id).length,58);
  const pairsAfter=dailyProductionPairs(f.service,f.inventory,channels,admitAt);
  assert.deepEqual(channels.map(c=>pairsAfter[c]!.length),[0,0,0],'no duplicate pairs after admission');
  assert.equal(dailyProductSetPlan(f.service,admitAt,channels).fingerprint,plan.fingerprint);
 }finally{f.close();}
});

test('L4: bulkPreview excludes FAILED rows by default unless filters.state === FAILED',async()=>{
 const f=await libraryUploadFixture('http://127.0.0.1:5419');
 try{
  await f.api.ready();
  const auth={authorization:'Bearer '+f.token},at=new Date().toISOString();
  const failedTarget=f.q.item(f.ids[3]!)!;
  f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run('FAILED',JSON.stringify({...failedTarget,state:'FAILED',error:'Permanent failure fixture',updatedAt:at}),failedTarget.packageId);
  f.store.cache('permanent-failure:'+failedTarget.channelId+':'+failedTarget.shopId+':'+failedTarget.itemId,{packageId:failedTarget.packageId,channelId:failedTarget.channelId,productId:failedTarget.shopId+':'+failedTarget.itemId,source:'upload',reason:'Permanent failure fixture',at});

  // Default filters (no state) and bucket='history' exclude FAILED rows
  for(const filters of [{search:'',day:'all',bucket:'all'},{search:'',day:'all',bucket:'history'}] as const){
   const res=await f.api.inject({method:'POST',url:'/api/v1/content/android/queue/requeue-preview',headers:auth,payload:{filters}});
   assert.equal(res.statusCode,200,res.body);
   const body=res.json();
   assert.equal(body.eligible.length+body.rejected.length,body.total);
   assert.equal(body.eligible.some((e:{packageId:string})=>e.packageId===failedTarget.packageId),false);
   assert.equal(body.rejected.some((r:{packageId:string|null})=>r.packageId===failedTarget.packageId),false);
  }

  // Explicit state === 'FAILED' includes the FAILED row
  const explicit=await f.api.inject({method:'POST',url:'/api/v1/content/android/queue/requeue-preview',headers:auth,payload:{filters:{search:'',day:'all',bucket:'all',state:'FAILED'}}});
  assert.equal(explicit.statusCode,200,explicit.body);
  const explicitBody=explicit.json();
  assert.equal(explicitBody.total,1);
  assert.equal(explicitBody.eligible.length,1);
  assert.equal(explicitBody.eligible[0].packageId,failedTarget.packageId);
 }finally{await f.close();}
});

test('L3 edge cases: merged rollover continuations stay protected and SENT replacement clips in today daily_set never re-freeze released carryover',async()=>{
 const f=await uploadFixture();
 try{
  const baseAt=new Date(Date.now()-180000).toISOString();
  fixtureProduct(f.repos,'21',baseAt);
  const now=new Date(Date.now()-10000).toISOString(),todayDate=bangkokDate(now);
  const twoDaysAgo=new Date(Date.parse(now)-2*86400000).toISOString(),twoDaysAgoDate=bangkokDate(twoDaysAgo);
  const yesterday=new Date(Date.parse(now)-86400000).toISOString(),yesterdayDate=bangkokDate(yesterday);
  const baseRound=f.repos.rounds.get('r')!;
  const channels=['channel-01','channel-02','channel-03'];

  // Day -2 origin cohort with 1:1 (which is ALSO in today's 1:1..1:20 daily_set!) and 1:21
  f.repos.rounds.create({...baseRound,roundId:'r-d2',slot:`${twoDaysAgoDate}-00-scan`,startedAt:twoDaysAgo,finishedAt:twoDaysAgo});
  for(const i of [1,21]){const old=f.repos.observations.get('r-'+i)!;f.repos.observations.insert({...old,observationId:'r-d2-'+i,roundId:'r-d2',observedAt:twoDaysAgo,postedAt:twoDaysAgo});}
  f.selection.refresh(twoDaysAgo,'r-d2');
  const d2Batch=startDaily(f.service,'l3-d2',twoDaysAgo,['1:1','1:21']);
  const d2SetId=d2Batch.dailySetId;
  for(const j of d2Batch.jobs){
   const cur=f.service.getJob(j.id);
   if(cur.product.itemId==='21'&&cur.channelId!=='channel-01'){cur.state='CANCELLED';f.store.putJob(cur);continue;}
   cur.state='PREPARING';f.store.putJob(cur);
  }
  d2Batch.localDate=twoDaysAgoDate;f.store.putBatch(d2Batch);

  // Simulate Day -2 -> Day -1 rollover batch for 1:1 across all 3 channels, and merge 1:21 on channel-01 into today's daily batch
  const rollBatch={...d2Batch,id:'roll-d1',purpose:'rollover' as const,localDate:yesterdayDate,createdAt:yesterday,jobs:[]};
  f.store.putBatch(rollBatch);
  for(const ch of channels){
   const oldJ=d2Batch.jobs.find(j=>j.channelId===ch&&j.product.itemId==='1')!;
   const curOld=f.service.getJob(oldJ.id);curOld.state='CANCELLED';f.store.putJob(curOld);
   const rolled={...curOld,id:`rolled-${ch}-1`,batchId:rollBatch.id,revision:1,state:'PREPARING' as const,createdAt:yesterday,updatedAt:yesterday};
   f.store.putJob(rolled);
   f.store.cache('production-rollover:job:'+curOld.id,{date:yesterdayDate,newJobId:rolled.id});
  }

  insertScanRound(f,'l3-edge-today',now);
  f.store.db.prepare('DELETE FROM meta_cache WHERE key IN (?,?)').run('daily-product-set-carryover:'+todayDate,'production-rollover:'+todayDate);
  const frozen=freezeDailyProductSetCarryover(f.service,now);
  assert.deepEqual(frozen.productsByChannel,{'channel-01':['1:1','1:21'],'channel-02':['1:1'],'channel-03':['1:1']});

  // Merge d2 1:21 on channel-01 into an existing job in today's daily batch; suppressing d2SetId MUST NOT release 1:21 while merged job in todaySetId is active!
  const todayDaily=f.selection.read(now);
  const todayBatch=startDaily(f.service,'l3-edge-today-init',now,['1:2'],['channel-01']);
  const d2Job21=f.service.getJob(d2Batch.jobs.find(j=>j.channelId==='channel-01'&&j.product.itemId==='21')!.id);
  const merged21={...d2Job21,id:'merged-today-21',batchId:todayBatch.id,revision:1,state:'PREPARING' as const,createdAt:now,updatedAt:now};
  f.store.putJob(merged21);
  d2Job21.state='CANCELLED';f.store.putJob(d2Job21);
  f.store.cache('production-rollover:job:'+d2Job21.id,{date:todayDate,newJobId:merged21.id});
  f.store.db.prepare('INSERT INTO android_suppressions VALUES(?,?,?,?)').run(d2SetId,'1:21','channel-01',JSON.stringify({commandId:'old-set-supp',at:now}));
  assert.equal(dailyProductSetPlan(f.service,now,channels).channels[0]!.carryoverProducts.includes('1:21'),true,'merged active job in todaySetId keeps carryover held');

  // Suppressing multi-day rollover 1:1 in d2SetId across all 3 channels releases 1:1 and allows today's set to refill 1:1..1:20
  for(const ch of channels)f.q.suppress(d2SetId,'1:1',ch,'suppress-d2-1-1',now);
  let plan=dailyProductSetPlan(f.service,now,channels);
  assert.deepEqual(plan.channels.map(c=>c.carryoverProducts),[['1:21'],[],[]]);
  assert.equal(plan.refillProducts.includes('1:1'),true);

  const pairs=dailyProductionPairs(f.service,f.inventory,channels,now);
  startDaily(f.service,'l3-edge-refill',now,undefined,channels,{daily:todayDaily,purpose:'daily',pairs});

  // Now channel-01 finishes and SENDS its fresh todaySetId clip for 1:1 today — carryover for 1:1 MUST stay released (no oscillation or 21st clip on peers!)
  const freshJob1=f.store.jobs(todayBatch.id).find(j=>j.channelId==='channel-01'&&j.product.itemId==='1')!;
  const freshPkg1=await releaseJobAsPackage(f,freshJob1.id,'l3-fresh-1-1');
  const sentAt=await step();
  f.runtime.enqueueToday(sentAt);
  f.runtime.revalidate(freshPkg1.id,f.q.item(freshPkg1.id)!.updatedAt,undefined,false,'preserve',sentAt);
  grantWindow(f.q,[freshPkg1.id],sentAt);
  const lease=f.q.claim('STALLPHONE0',sentAt)!;
  const ledger=new PublicationLedger(f.runtime.handoffs.publicationStore(freshPkg1.id),f.db,f.repos);
  const att='l3-fresh-att';
  f.q.beginSubmission(lease,att,()=>ledger.beginPublishing(freshPkg1.id,att),sentAt,false);
  const receipt={publicationKey:freshPkg1.publicationKey,packageId:freshPkg1.id,channelId:'channel-01',accountId:f.q.item(freshPkg1.id)!.accountId,serial:'STALLPHONE0',shopId:'1',itemId:'1',attemptId:att,status:'SENT' as const,sentAt,evidence:['ev-fresh']};
  ledger.submitted(receipt);f.q.sent(receipt,sentAt);

  plan=dailyProductSetPlan(f.service,sentAt,channels);
  assert.deepEqual(plan.channels.map(c=>c.carryoverProducts),[['1:21'],[],[]],'fresh SENT refill clip in todaySetId must not re-freeze released carryover');
  const pairsAfterSent=dailyProductionPairs(f.service,f.inventory,channels,sentAt);
  assert.deepEqual(channels.map(c=>pairsAfterSent[c]!.length),[0,0,0],'no extra 21st clip spawned on peer channels');
 }finally{f.close();}
});
