import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture} from './content-fixtures.js';
import {registerVideo} from '../src/content/media.js';
import {AndroidQueue} from '../src/android/queue.js';
import {LibraryClear} from '../src/content/library-clear.js';
import {LibraryRetention,libraryRetentionPolicy,setLibraryRetentionPolicy,retentionAllows,noncanonicalVideoReferences} from '../src/content/library-retention.js';
import {createHash} from 'node:crypto';
import {createApiServer} from '../src/api/server.js';

const now=new Date(Date.now()-1000).toISOString();
test('shared video lookups have an asset-leading index without changing deletion guards',async()=>{
 const f=await fixture();try{
  const plan=f.store.db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM jobs j JOIN assets a ON a.id=json_extract(j.json,'$.videoAssetId') WHERE j.id<>? AND lower(json_extract(a.json,'$.path'))=lower(?) LIMIT 1").all(f.j.id,f.file);
  assert.match(JSON.stringify(plan),/content_job_video_asset/);
  const coverPlan=f.store.db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM assets a
   WHERE json_extract(a.json,'$.role')='cover' AND lower(replace(json_extract(a.json,'$.path'),char(92),'/'))=?
   AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.coverAssetId')=+a.id AND j.id<>?) LIMIT 1`).all(f.file.replaceAll('\\','/').toLowerCase(),f.j.id);
  assert.match(JSON.stringify(coverPlan),/content_asset_video_path/);
  assert.match(JSON.stringify(coverPlan),/content_job_cover_asset/);
  assert.doesNotMatch(JSON.stringify(coverPlan),/SCAN j\b/);
  const noncanonPlan=f.store.db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM assets a
   WHERE json_extract(a.json,'$.role') IN ('video','cover') AND (
    replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '%/../%'
    OR replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '%/./%'
    OR replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '%//%'
    OR NOT (replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '_:/%' OR replace(json_extract(a.json,'$.path'),char(92),'/') LIKE '/%'))
   AND ((json_extract(a.json,'$.role')='video' AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.videoAssetId')=+a.id))
    OR (json_extract(a.json,'$.role')='cover' AND EXISTS(SELECT 1 FROM jobs j WHERE json_extract(j.json,'$.coverAssetId')=+a.id))) LIMIT 1`).all();
  assert.match(JSON.stringify(noncanonPlan),/content_asset_video_path/);
  assert.match(JSON.stringify(noncanonPlan),/content_job_video_asset/);
  assert.match(JSON.stringify(noncanonPlan),/content_job_cover_asset/);
  assert.doesNotMatch(JSON.stringify(noncanonPlan),/SCAN j\b/);
 }finally{f.close();}
});
test('shared coverAssetId and noncanonical cover paths protect automatic retention without scanning jobs heap',async()=>{
 const f=await fixture();try{
  const coverFile=join(f.root,'channels',f.j.channelId,'2026-10-01','jobs',f.j.id,'cover.jpg');
  writeFileSync(coverFile,'synthetic-cover');
  const sha=createHash('sha256').update('synthetic-cover').digest('hex');
  const base=f.store.asset(f.j.videoAssetId!)!;
  f.store.putAsset({...base,id:'cover-own',jobId:f.j.id,role:'cover',mime:'image/jpeg',sha256:sha,path:coverFile,bytes:15});
  f.j.coverAssetId='cover-own';f.store.putJob(f.j);
  const peer=f.service.getBatch(f.j.batchId).jobs[1]!;
  f.store.putAsset({...base,id:'cover-peer',jobId:peer.id,role:'cover',mime:'image/jpeg',sha256:sha,path:coverFile,bytes:15});
  peer.coverAssetId='cover-peer';f.store.putJob(peer);
  setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'shared-cover-enable');
  assert.equal(noncanonicalVideoReferences(f.store),false);
  f.retention.tick(now);
  assert.ok(existsSync(coverFile),'shared cover protected');assert.ok(existsSync(f.file),'video protected when cover shared');
  f.store.putAsset({...base,id:'cover-dot',jobId:peer.id,role:'cover',mime:'image/jpeg',sha256:sha,path:coverFile.replace('cover.jpg','../'+f.j.id+'/cover.jpg'),bytes:15});
  peer.coverAssetId='cover-dot';f.store.putJob(peer);
  assert.equal(noncanonicalVideoReferences(f.store),true);
 }finally{f.close();}
});
test('automatic retention yields between candidates, has one runner and resumes after stop',async()=>{
 const f=await fixture();try{
  for(let n=1;n<=3;n++){
   const id='retention-cooperative-'+n,j={...f.j,id,product:{...f.j.product,itemId:'900'+n}},dir=join(f.root,'assets',id);mkdirSync(dir,{recursive:true});const file=join(dir,'video.mp4');writeFileSync(file,'synthetic-video');
   const asset=await registerVideo(f.root,f.store,file,id);j.videoAssetId=asset.id;f.store.putJob(j);
   const pkg={...f.pkg,id,jobId:id,product:{...f.pkg.product,itemId:j.product.itemId}};f.store.putPackage(pkg);
   f.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(id,f.item.accountId,'retention-day',j.product.shopId+':'+j.product.itemId,j.channelId,f.item.serial,'SENT',JSON.stringify({...f.item,packageId:id}));
   f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('receipt-'+id,id,'submitted',JSON.stringify({...f.receipt,packageId:id,itemId:j.product.itemId}));
  }
  setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'cooperative-enable');
  const running=f.retention.tickCooperatively(now);assert.equal(f.retention.tickCooperatively(now),running);
  const cleared=()=>Number((f.store.db.prepare('SELECT count(*) n FROM library_tombstones').get() as {n:number}).n);
  for(let n=0;n<15&&cleared()===0;n++)await new Promise<void>(resolve=>setImmediate(resolve));
  assert.ok(cleared()>0&&cleared()<4,'heartbeat/API callback must run before the cohort drains');
  await f.retention.stop();await running;assert.ok(cleared()<4,'stop must leave remaining candidates durable');
  const restarted=new LibraryRetention(f.store,new LibraryClear(f.service,new AndroidQueue(f.store)));await restarted.tickCooperatively(now);
  assert.equal(cleared(),4);assert.equal((f.store.db.prepare('SELECT count(*) n FROM publication_receipts').get() as {n:number}).n,4);
  await restarted.stop();
 }finally{f.close();}
});
test('unexpired retention candidates do not hydrate jobs or scan video references',async()=>{
 const f=await fixture();try{
  const policy=setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'young');
  f.store.db.prepare('UPDATE publication_receipts SET json=?').run(JSON.stringify({...f.receipt,sentAt:now}));
  f.store.job=()=>{throw Error('Unexpired clip hydrated its job');};
  assert.equal(retentionAllows(f.store,f.j.id,policy.revision,new Date(Date.parse(now)-7*86400000).toISOString(),now),false);
 }finally{f.close();}
});
async function fixture(){
 const f=contentFixture(),j=f.service.createBatch('retention-fixture').jobs[0]!,q=new AndroidQueue(f.store),clear=new LibraryClear(f.service,q);
 j.channel={...j.channel,deviceId:'RETENTION_PHONE',publishingAccountId:'retention.account'};j.state='APPROVED';delete j.operationId;
 const dir=join(f.root,'channels',j.channelId,'2026-10-01','jobs',j.id);mkdirSync(dir,{recursive:true});const file=join(dir,'video.mp4');writeFileSync(file,'synthetic-video');const asset=await registerVideo(f.root,f.store,file,j.id);j.videoAssetId=asset.id;f.store.putJob(j);
 const pkg={schemaVersion:1 as const,id:j.id,jobId:j.id,batchId:j.batchId,channelId:j.channelId,revision:1,localDate:'2026-10-01',platform:'shopee_video' as const,publicationKey:'retention-key',video:{file:'video.mp4' as const,sha256:asset.sha256,duration:10},product:{shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,url:j.product.productUrl},caption:'fixture',release:{kind:'automatic' as const,at:now},target:{deviceId:'RETENTION_PHONE',accountId:'retention.account'},status:'READY' as const};f.store.putPackage(pkg);
 const ready=join(f.root,'channels',j.channelId,pkg.localDate,'ready',pkg.id);mkdirSync(ready,{recursive:true});const copy=join(ready,'video.mp4');writeFileSync(copy,'synthetic-video');
 const item={packageId:pkg.id,serial:'RETENTION_PHONE',accountId:'retention.account',state:'SENT',cleanup:'COMPLETE'};
 f.store.db.prepare('INSERT INTO android_queue VALUES(?,?,?,?,?,?,?,?)').run(pkg.id,item.accountId,'retention-day',j.product.shopId+':'+j.product.itemId,j.channelId,item.serial,item.state,JSON.stringify(item));
 const receipt={packageId:pkg.id,publicationKey:pkg.publicationKey,channelId:j.channelId,accountId:item.accountId,serial:item.serial,shopId:j.product.shopId,itemId:j.product.itemId,status:'SENT',sentAt:new Date(Date.parse(now)-17*86400000).toISOString(),attemptId:'retention-attempt',evidence:['fixture']};
 f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('retention-receipt',pkg.id,'submitted',JSON.stringify(receipt));
 return {...f,j,pkg,item,receipt,file,copy,clear,retention:new LibraryRetention(f.store,clear)};
}
test('default OFF and policy save never delete; an old committed SENT expires both copies while preserving history',async()=>{
 const f=await fixture();try{
  assert.deepEqual(libraryRetentionPolicy(f.store),{revision:1,value:{enabled:false,keepDays:7}});f.retention.tick(now);assert.ok(existsSync(f.file));
  const body={revision:1,value:{enabled:true,keepDays:7}},saved=setLibraryRetentionPolicy(f.store,body,'retention-save');assert.ok(existsSync(f.file));assert.deepEqual(setLibraryRetentionPolicy(f.store,body,'retention-save'),saved);
  assert.throws(()=>setLibraryRetentionPolicy(f.store,{...body,value:{enabled:false,keepDays:7}},'retention-save'),/conflict/);
  f.retention.tick(now);assert.equal(existsSync(f.file),false);assert.equal(existsSync(f.copy),false);
  assert.ok(f.store.job(f.j.id));assert.equal(f.store.db.prepare('SELECT count(*) n FROM meta_requests').get()&&(f.store.db.prepare('SELECT count(*) n FROM meta_requests').get() as {n:number}).n,0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM publication_receipts').get()&&(f.store.db.prepare('SELECT count(*) n FROM publication_receipts').get() as {n:number}).n,1);
  const count=(f.store.db.prepare('SELECT count(*) n FROM content_operations').get() as {n:number}).n;f.retention.tick(now);assert.equal((f.store.db.prepare('SELECT count(*) n FROM content_operations').get() as {n:number}).n,count);
 }finally{f.close();}
});
for(const guard of ['ready','uncertain','active','recent','future','invalid-time','wrong-account','no-receipt','pending-phone','busy','waiting-provider','off-after-intent','policy-changed','shared-video'] as const)test('automatic retention protects '+guard,async()=>{
 const f=await fixture();let release:(()=>void)|undefined;try{
  const policy=setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'enable');
  if(['ready','uncertain','active'].includes(guard)){const state=guard==='ready'?'READY':guard==='active'?'IN_PROGRESS':'UNCERTAIN';f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run(state,JSON.stringify({...f.item,state}),f.j.id);}
  if(['recent','future','invalid-time','wrong-account'].includes(guard)){const r={...f.receipt};if(guard==='wrong-account')r.accountId='other';else r.sentAt=guard==='recent'?new Date(Date.parse(now)-86400000).toISOString():guard==='future'?new Date(Date.parse(now)+86400000).toISOString():'invalid';f.store.db.prepare('UPDATE publication_receipts SET json=?').run(JSON.stringify(r));}
  if(guard==='no-receipt')f.store.db.prepare('DELETE FROM publication_receipts').run();
  if(guard==='pending-phone')f.store.db.prepare('UPDATE android_queue SET json=?').run(JSON.stringify({...f.item,cleanup:'PENDING'}));
  if(guard==='busy')release=f.service.claimJobOperation(f.j.id);
  if(guard==='waiting-provider'){f.j.state='WAITING';f.store.putJob(f.j);}
  if(guard==='shared-video'){const peer=f.service.getBatch(f.j.batchId).jobs[1]!;peer.videoAssetId=f.j.videoAssetId;f.store.putJob(peer);}
  if(guard==='off-after-intent'||guard==='policy-changed'){
   const scope={jobId:f.j.id,publishedOnly:true,retention:{revision:policy.revision,cutoff:new Date(Date.parse(now)-7*86400000).toISOString()}},preview=f.clear.preview(scope),op=f.clear.execute(scope,preview.token,'deferred-retention',true);
   setLibraryRetentionPolicy(f.store,{revision:policy.revision,value:{enabled:guard==='policy-changed',keepDays:30}},'changed');f.clear.process(op);f.clear.resume();
  }else f.retention.tick(now);
  assert.ok(existsSync(f.file),'original protected');assert.ok(existsSync(f.copy),'ready copy protected');
 }finally{release?.();f.close();}
});
test('retention policy API is authenticated, versioned and validates bounds without deleting files',async()=>{
 const f=await fixture(),token='retention-api-token-'.repeat(3),headers={authorization:'Bearer '+token},api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://localhost:5291'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});try{
  const url='/api/v1/content/library/retention-policy';assert.equal((await api.inject({url})).statusCode,401);
  assert.equal((await api.inject({url,headers})).json().value.enabled,false);
  assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,'idempotency-key':'api-save'},payload:{revision:1,value:{enabled:false,keepDays:0}}})).statusCode,400);
  const saved=await api.inject({method:'PATCH',url,headers:{...headers,'idempotency-key':'api-save'},payload:{revision:1,value:{enabled:false,keepDays:7}}});assert.equal(saved.statusCode,200,saved.body);assert.ok(existsSync(f.file));
  assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,'idempotency-key':'api-stale'},payload:{revision:1,value:{enabled:true,keepDays:7}}})).statusCode,409);
 }finally{await api.close();f.close();}
});

test('partial file cleanup stays paused while OFF then resumes under the newly enabled policy',async()=>{
 const f=await fixture();try{
  setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'partial-enable');
  writeFileSync(f.copy,'changed-copy');f.retention.tick(now);
  assert.equal(existsSync(f.file),false);assert.equal(existsSync(f.copy),true);
  const row=f.store.db.prepare("SELECT id FROM content_operations WHERE kind='library-clear'").get() as {id:string};assert.equal(f.clear.operation(row.id).state,'WAITING');
  setLibraryRetentionPolicy(f.store,{revision:2,value:{enabled:false,keepDays:7}},'partial-off');
  writeFileSync(f.copy,'synthetic-video');f.clear.resumeAutomatic();assert.ok(existsSync(f.copy));
  setLibraryRetentionPolicy(f.store,{revision:3,value:{enabled:true,keepDays:7}},'partial-on');
  f.clear.resumeAutomatic();assert.equal(existsSync(f.copy),false);assert.equal(f.clear.operation(row.id).state,'COMPLETE');assert.equal(f.clear.operation(row.id).scope.retention?.revision,4);
  assert.equal((f.store.db.prepare('SELECT count(*) n FROM publication_receipts').get() as {n:number}).n,1);
 }finally{f.close();}
});

test('automatic cleanup uses targeted reads instead of hydrating all retained batches, packages or queue items',async()=>{
 const f=await fixture();try{
  setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'bounded-enable');
  f.store.allBatches=()=>{throw Error('Unexpected full history read');};f.store.packages=()=>{throw Error('Unexpected full package read');};f.clear.queue.items=()=>{throw Error('Unexpected full queue read');};
  f.retention.tick(now);assert.equal(existsSync(f.file),false);assert.equal(existsSync(f.copy),false);
 }finally{f.close();}
});

test('increasing retention defers partial cleanup until its receipt ages enough without another settings change',async t=>{
 const f=await fixture();try{
  setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'aging-enable');
  writeFileSync(f.copy,'changed-copy');f.retention.tick(now);assert.equal(existsSync(f.file),false);assert.ok(existsSync(f.copy));writeFileSync(f.copy,'synthetic-video');
  setLibraryRetentionPolicy(f.store,{revision:2,value:{enabled:true,keepDays:30}},'aging-longer');f.clear.resumeAutomatic();assert.ok(existsSync(f.copy));
  t.mock.timers.enable({apis:['Date'],now:Date.parse(now)+31*86400000});f.clear.resumeAutomatic();assert.equal(existsSync(f.copy),false);
 }finally{t.mock.timers.reset();f.close();}
});

test('a shared original with legacy dot-segment path spelling protects both automatic and manual cleanup',async()=>{
 const f=await fixture();try{
  const own=f.store.asset(f.j.videoAssetId!)!,peer=f.service.getBatch(f.j.batchId).jobs[1]!;
  const alias={...own,id:'shared-alias',jobId:peer.id,path:own.path.replace('video.mp4','../'+f.j.id+'/video.mp4')};f.store.putAsset(alias);peer.videoAssetId=alias.id;f.store.putJob(peer);
  setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'alias-enable');f.retention.tick(now);assert.ok(existsSync(f.file));assert.ok(existsSync(f.copy));
  const scope={jobId:f.j.id,publishedOnly:true},preview=f.clear.preview(scope),op=f.clear.execute(scope,preview.token,'alias-manual');assert.equal(op.state,'WAITING');assert.ok(existsSync(f.file));assert.ok(existsSync(f.copy));
 }finally{f.close();}
});

test('an original asset registered from another package ready file never deletes that package video',async()=>{
 const f=await fixture();try{
  const peer=f.service.getBatch(f.j.batchId).jobs[1]!,pkg={...f.pkg,id:peer.id,jobId:peer.id};f.store.putPackage(pkg);
  const dir=join(f.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id);mkdirSync(dir,{recursive:true});const shared=join(dir,'video.mp4');writeFileSync(shared,'synthetic-video');
  const asset=await registerVideo(f.root,f.store,shared,f.j.id);f.j.videoAssetId=asset.id;f.store.putJob(f.j);
  setLibraryRetentionPolicy(f.store,{revision:1,value:{enabled:true,keepDays:7}},'shared-package-enable');f.retention.tick(now);assert.ok(existsSync(shared),'another package retains its ready video');
 }finally{f.close();}
});

test('clearing a SENT package also removes raw downloadedPath, ready sidecars, empty ready/staging folders, and post-upload android evidence while protecting PENDING cleanup',async()=>{
 const f=await fixture();try{
  const jobDir=join(f.root,'channels',f.j.channelId,f.pkg.localDate,'jobs',f.j.id);
  const rawVideo=join(jobDir,'raw-video.mp4');writeFileSync(rawVideo,'synthetic-raw-video');
  const rawSha=createHash('sha256').update('synthetic-raw-video').digest('hex');
  f.j.checkpoint={jobId:f.j.id,requestId:'req-raw',stage:'ugc',sendAttempted:true,downloadedPath:rawVideo,downloadedSha256:rawSha};
  f.store.putJob(f.j);
  const readyDir=join(f.root,'channels',f.j.channelId,f.pkg.localDate,'ready',f.pkg.id);
  const stagingDir=join(f.root,'channels',f.j.channelId,f.pkg.localDate,'staging',f.pkg.id);mkdirSync(stagingDir,{recursive:true});
  const captionFile=join(readyDir,'caption.txt'),pkgJsonFile=join(readyDir,'package.json'),prodJsonFile=join(readyDir,'product.json');
  writeFileSync(captionFile,'caption');writeFileSync(pkgJsonFile,'{}');writeFileSync(prodJsonFile,'{}');
  const handoffsDir=join(f.root,'state','android','handoffs'),transfersDir=join(f.root,'state','android','transfers'),evidenceDir=join(f.root,'state','android','evidence',f.pkg.id);
  mkdirSync(handoffsDir,{recursive:true});mkdirSync(transfersDir,{recursive:true});mkdirSync(evidenceDir,{recursive:true});
  const handoffFile=join(handoffsDir,f.pkg.id+'.json');writeFileSync(handoffFile,'{}');
  const transferFile=join(transfersDir,createHash('sha256').update(JSON.stringify([f.pkg.id,f.pkg.channelId,f.item.serial,f.item.accountId])).digest('hex')+'.json');writeFileSync(transferFile,'{}');
  const evFile=join(evidenceDir,'published.png');writeFileSync(evFile,'png');

  f.store.db.prepare('UPDATE android_queue SET json=? WHERE package_id=?').run(JSON.stringify({...f.item,cleanup:'PENDING'}),f.pkg.id);
  const pendingPreview=f.clear.preview({jobId:f.j.id,publishedOnly:true});
  assert.equal(pendingPreview.clearable,0);
  const pendingOp=f.clear.execute({jobId:f.j.id,publishedOnly:true},pendingPreview.token,'clear-pending-android');
  assert.equal(pendingOp.state,'WAITING');
  assert.equal(existsSync(rawVideo),true);
  assert.equal(existsSync(captionFile),true);
  assert.equal(existsSync(handoffFile),true,'PENDING android cleanup preserves handoff');
  assert.equal(existsSync(transferFile),true,'PENDING android cleanup preserves transfer');
  assert.equal(existsSync(evFile),true,'PENDING android cleanup preserves evidence');

  f.store.db.prepare('UPDATE android_queue SET json=? WHERE package_id=?').run(JSON.stringify({...f.item,cleanup:'COMPLETE'}),f.pkg.id);
  const readyPreview=f.clear.preview({jobId:f.j.id,publishedOnly:true});
  assert.equal(readyPreview.clearable,1);
  const readyOp=f.clear.execute({jobId:f.j.id,publishedOnly:true},readyPreview.token,'clear-complete-android');
  assert.equal(readyOp.state,'COMPLETE');
  assert.equal(existsSync(rawVideo),false);
  assert.equal(existsSync(captionFile),false);
  assert.equal(existsSync(readyDir),false);
  assert.equal(existsSync(stagingDir),false);
  assert.equal(existsSync(handoffFile),false);
  assert.equal(existsSync(transferFile),false);
  assert.equal(existsSync(evFile),false);
  assert.equal(existsSync(evidenceDir),false);
  assert.ok(f.store.db.prepare('SELECT 1 FROM packages WHERE id=?').get(f.pkg.id));
  assert.ok(f.store.db.prepare('SELECT 1 FROM android_queue WHERE package_id=?').get(f.pkg.id));
  assert.ok(f.store.db.prepare('SELECT 1 FROM publication_receipts WHERE package_id=?').get(f.pkg.id));
  assert.ok(f.store.db.prepare('SELECT 1 FROM library_tombstones WHERE job_id=?').get(f.j.id));

  const f2=await fixture();try{
   const ready2=join(f2.root,'channels',f2.j.channelId,f2.pkg.localDate,'ready',f2.pkg.id);
   const hDir=join(f2.root,'state','android','handoffs'),tDir=join(f2.root,'state','android','transfers'),eDir=join(f2.root,'state','android','evidence',f2.pkg.id);
   mkdirSync(hDir,{recursive:true});mkdirSync(tDir,{recursive:true});mkdirSync(eDir,{recursive:true});
   writeFileSync(join(ready2,'caption.txt'),'caption');
   const hFile=join(hDir,f2.pkg.id+'.json'),tFile=join(tDir,createHash('sha256').update(JSON.stringify([f2.pkg.id,f2.pkg.channelId,f2.item.serial,f2.item.accountId])).digest('hex')+'.json'),eFile=join(eDir,'published.png');
   writeFileSync(hFile,'{}');writeFileSync(tFile,'{}');writeFileSync(eFile,'png');
   f2.store.db.prepare("UPDATE android_queue SET state='FAILED',json=? WHERE package_id=?").run(JSON.stringify({...f2.item,state:'FAILED',cleanup:'NONE'}),f2.pkg.id);
   const preview=f2.clear.preview({jobId:f2.j.id});
   const op=f2.clear.execute({jobId:f2.j.id},preview.token,'clear-failed-preserves-android');
   assert.equal(op.state,'COMPLETE');
   assert.equal(existsSync(ready2),false);
   assert.equal(existsSync(hFile),true,'non-SENT android row preserves handoff');
   assert.equal(existsSync(tFile),true,'non-SENT android row preserves transfer');
   assert.equal(existsSync(eFile),true,'non-SENT android row preserves evidence');
  }finally{f2.close();}
 }finally{f.close();}
});
