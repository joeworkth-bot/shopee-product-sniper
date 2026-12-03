import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage,registerVideo} from '../src/content/media.js';
import {startDaily,dailyBacklog} from '../src/content/daily.js';
import {ProductionDrain} from '../src/content/production-drain.js';
import {prepareDirect,acceptCaption,directInputHash} from '../src/content/direct.js';
import {videoLibrary,pagedVideoLibrary,libraryManifest} from '../src/content/library.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {createApiServer} from '../src/api/server.js';
import {openContentDatabase} from '../src/content/database.js';

async function prepared(){
 const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
 for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:presenter.id});}
 const batch=startDaily(f.service,'library-fixture',new Date().toISOString(),['1:1']);f.service.pause(batch.id);
 const job=f.service.getJob(batch.jobs[0]!.id);job.product.productAssetId=product.id;await prepareDirect(f.service,job);
 acceptCaption(f.service,job,'[POST_TEXT]'+'ก'.repeat(98)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น[/POST_TEXT]','fixture-caption');
 const file=join(f.root,'unit-video.mp4');writeFileSync(file,'unit fixture bytes, not live video evidence');const asset=await registerVideo(f.root,f.store,file,job.id);
 job.videoAssetId=asset.id;job.technical={technicalPass:true,duration:10,sha256:asset.sha256};job.state='NEEDS_REVIEW';job.studio!.videoReceivedAt='2026-10-08T04:20:30.000Z';f.service.saveJob(job);
 return {f,job,batch,asset,file};
}

test('historical SENT stays protected and searchable after package files disappear or a newer revision replaces the clip',async()=>{
 const {f,job,batch}=await prepared();try{await f.service.releaseCompleted();const pkg=f.store.packages()[0]!;
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('sent-history-fixture',pkg.id,'submitted',JSON.stringify({packageId:pkg.id,channelId:job.channelId,shopId:'1',itemId:job.product.itemId,sentAt:new Date().toISOString()}));
  rmSync(join(f.root,'channels',job.channelId,batch.localDate,'ready',pkg.id,'package.json'));let entry=videoLibrary(f.store,f.root).entries.find(e=>e.id===job.id)!;assert.equal(entry.packageId,null);assert.equal(entry.publicationState,'SENT');assert.notEqual(entry.state,'APPROVED');assert.equal(pagedVideoLibrary(f.store,f.root,{state:'SENT'}).totalClips,1);
  f.store.putJob({...job,id:'new-library-revision',revision:2,state:'DRAFT',videoAssetId:null});entry=videoLibrary(f.store,f.root).entries.find(e=>e.id===job.id)!;assert.equal(entry.state,'SUPERSEDED');assert.equal(entry.publicationState,'SENT');assert.equal(pagedVideoLibrary(f.store,f.root,{state:'SENT'}).entries[0]?.id,job.id);
 }finally{f.close();}
});

test('uncertain publication remains protected without usable current package files and never appears send-ready',async()=>{
 const {f,job,batch}=await prepared();try{await f.service.releaseCompleted();const pkg=f.store.packages()[0]!;f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('uncertain-history-fixture',pkg.id,'uncertain',JSON.stringify({packageId:pkg.id,channelId:job.channelId,shopId:'1',itemId:job.product.itemId}));rmSync(join(f.root,'channels',job.channelId,batch.localDate,'ready',pkg.id,'package.json'));assert.equal(videoLibrary(f.store,f.root).entries.find(e=>e.id===job.id)?.publicationState,'UNCERTAIN');assert.equal(pagedVideoLibrary(f.store,f.root,{state:'UNCERTAIN'}).totalClips,1);assert.equal(pagedVideoLibrary(f.store,f.root,{state:'READY'}).totalClips,0);assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM publication_receipts WHERE kind='submitted'").get() as {n:number}).n,0);}finally{f.close();}
});

test('automatic package includes video/caption/product/channel; no human action, publication or use; replay and dashboard lineage',async()=>{
 const {f,job,batch}=await prepared();try{
 assert.equal(videoLibrary(f.store,f.root).entries[0]!.state,'PREPARING');
 await f.service.releaseCompleted();await f.service.releaseCompleted();
 const entry=videoLibrary(f.store,f.root).entries[0]!,pkg=f.store.packages()[0]!;
 assert.equal(entry.state,'APPROVED');assert.equal(pkg.release.kind,'automatic');assert.equal(f.service.getJob(job.id).review,null);assert.equal(f.store.packages().length,1);
 assert.equal((f.store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as {n:number}).n,1);
 const dir=join(f.root,'channels',job.channelId,batch.localDate,'ready',job.id);
 assert.ok(existsSync(join(dir,'video.mp4')));assert.equal(readFileSync(join(dir,'caption.txt'),'utf8'),job.plan.caption);
 const manifest=await libraryManifest(f.store,f.root,job.id,entry.snapshotId);
 assert.equal(manifest.release.requiresHumanReview,false);assert.equal(manifest.release.kind,'automatic');assert.equal(manifest.phoneTransfer,'NOT_IMPLEMENTED');assert.equal(manifest.release.requiresFreshnessRecheck,true);
 assert.equal(manifest.source.dailySetId,batch.dailySetId);assert.equal(manifest.source.selectionRevisionId,batch.selectionRevisionId);assert.equal(manifest.production.videoReceivedAt,job.studio!.videoReceivedAt);assert.equal(manifest.production.timeSource,'video_receipt');
 assert.equal(manifest.product.url,job.product.productUrl);assert.equal(manifest.channel.id,job.channelId);assert.equal(manifest.video!.sha256,pkg.video.sha256);
 assert.equal(videoLibrary(f.store,f.root).summary.byDailySet[0]!.ready,1);assert.equal(f.repos.useEvents.listForProduct('1','1').length,0);assert.equal((f.store.db.prepare('SELECT COUNT(*) AS n FROM publication_receipts').get() as {n:number}).n,0);
 assert.ok(!JSON.stringify(manifest).includes(f.root));assert.ok(!JSON.stringify(manifest).includes('promptHash'));
 }finally{f.close();}
});

test('automatic release rejects invalid captions, foreign media, unresolved requests and superseded revisions',async()=>{
 const {f,job,asset}=await prepared();try{
 job.studio!.caption.status='invalid';f.service.saveJob(job);await f.service.releaseCompleted();assert.equal(f.store.packages().length,0);
 job.studio!.caption.status='valid';job.videoAssetId='foreign-video';f.store.putAsset({...asset,id:'foreign-video',jobId:'other'});f.service.saveJob(job);await f.service.releaseCompleted();assert.equal(f.store.packages().length,0);assert.ok(videoLibrary(f.store,f.root).entries[0]!.issues.includes('VIDEO_UNAVAILABLE'));
 job.videoAssetId=asset.id;job.operationId='unresolved';f.store.putRequest({id:'unresolved',jobId:job.id,stage:'ugc',status:'WAITING',attempt:1,promptHash:'fixture',checkpoint:null,createdAt:job.createdAt,updatedAt:job.updatedAt});f.service.saveJob(job);await f.service.releaseCompleted();assert.equal(f.store.packages().length,0);
 f.store.putRequest({...f.store.request('unresolved')!,status:'COMPLETED'});f.store.putJob({...job,id:'newer-revision',revision:2,state:'DRAFT',videoAssetId:null});await f.service.releaseCompleted();assert.equal(f.store.packages().length,0);assert.equal(videoLibrary(f.store,f.root).entries[0]!.state,'SUPERSEDED');
 }finally{f.close();}
});

test('all-history library survives daily window; missing and unknown time are explicit; stale manifest and tampered bytes rejected',async()=>{
 const {f,job,batch,file}=await prepared();try{
 delete job.studio!.videoReceivedAt;f.service.saveJob(job);
 for(let i=0;i<65;i++)f.store.putBatch({...batch,id:'later-'+i,dailySetId:'later-set-'+i,localDate:'2026-11-01',jobs:[]});
 await f.service.releaseCompleted();let entry=videoLibrary(f.store,f.root).entries.find(e=>e.id===job.id)!;
 assert.equal(entry.production.videoReceivedAt,null);assert.equal(entry.production.timeSource,'unknown');assert.equal(entry.state,'APPROVED');
 await assert.rejects(libraryManifest(f.store,f.root,job.id,'0'.repeat(64)),/snapshot changed/);
 writeFileSync(file,'x'.repeat(readFileSync(file).length));await assert.rejects(libraryManifest(f.store,f.root,job.id,entry.snapshotId),/checksum/);
 rmSync(file);entry=videoLibrary(f.store,f.root).entries.find(e=>e.id===job.id)!;assert.equal(entry.dataComplete,false);assert.equal(entry.state,'NEEDS_FIX');
 }finally{f.close();}
});

test('automatic release retries a committed package after ready-folder failure without duplicate outbox',async()=>{
 const {f,job,batch}=await prepared();try{
 const ready=join(f.root,'channels',job.channelId,batch.localDate,'ready');mkdirSync(join(ready,'..'),{recursive:true});writeFileSync(ready,'blocking file');
 await f.service.releaseCompleted();assert.equal(f.service.getJob(job.id).state,'APPROVED');assert.equal(videoLibrary(f.store,f.root).entries[0]!.state,'PREPARING');
 rmSync(ready);await f.service.releaseCompleted();assert.ok(existsSync(join(ready,job.id,'video.mp4')));assert.equal(videoLibrary(f.store,f.root).entries[0]!.state,'APPROVED');assert.equal(f.service.getJob(job.id).error,null);assert.equal((f.store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as {n:number}).n,1);
 }finally{f.close();}
});

test('stale candidate list rechecks latest membership when another job changes during async staging',async()=>{
 const {f,job,asset}=await prepared();try{
 const b={...structuredClone(job),id:f.store.jobs(job.batchId).find(j=>j.channelId==='channel-02'&&j.product.itemId===job.product.itemId)!.id,channelId:'channel-02',channel:{...job.channel,id:'channel-02'}};
 b.studio!.inputHash=directInputHash(b);acceptCaption(f.service,b,'[POST_TEXT]'+'ข'.repeat(98)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น[/POST_TEXT]','second-caption');
 const video=await registerVideo(f.root,f.store,asset.path,b.id);b.videoAssetId=video.id;f.store.putJob(b);
 const original=f.store.putPackage.bind(f.store);f.store.putPackage=pkg=>{original(pkg);if(pkg.jobId===job.id)f.store.putJob({...b,id:'replacement',revision:2,state:'DRAFT',videoAssetId:null});};
 await f.service.releaseCompleted();assert.equal(f.store.packages().some(p=>p.jobId===job.id),true);assert.equal(f.store.packages().some(p=>p.jobId===b.id),false);assert.equal(f.service.getJob(b.id).state,'NEEDS_REVIEW');
 }finally{f.close();}
});

test('authenticated library/manifest API backfills finished clips and rejects stale snapshot, without exposing local paths',async()=>{
 const {f,job}=await prepared();f.contentDb.close();const token='library-token-'.repeat(4),api=createApiServer({db:f.db,repos:f.repos,token,contentRoot:f.root,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{assert.equal((await api.inject({url:'/api/v1/content/library'})).statusCode,401);const result=await api.inject({url:'/api/v1/content/library',headers});assert.equal(result.statusCode,200);const data=result.json(),entry=data.entries[0];assert.equal(entry.state,'APPROVED');assert.equal(data.summary.total,1);
 const path='/api/v1/content/library/'+job.id+'/manifest?snapshot='+entry.snapshotId;assert.equal((await api.inject({url:path})).statusCode,401);const manifest=await api.inject({url:path,headers});assert.equal(manifest.statusCode,200,manifest.body);assert.match(manifest.headers['content-disposition']!,/attachment/);assert.equal(manifest.json().release.requiresHumanReview,false);assert.ok(!manifest.body.includes(f.root));
 assert.equal((await api.inject({url:'/api/v1/content/library/missing',headers})).statusCode,404);assert.ok((await api.inject({url:path.replace(entry.snapshotId,'a'.repeat(64)),headers})).statusCode>=400);
 }finally{await api.close();f.close();}
});

test('running coordinator prepares already received clips without sending a provider request',async()=>{
 const {f,job}=await prepared();let sends=0;const coordinator=new ContentCoordinator(f.service,async()=>{sends++;throw new Error('No provider calls expected');});try{
 coordinator.start();const end=Date.now()+5000;while(f.service.getJob(job.id).state!=='APPROVED'&&Date.now()<end)await new Promise(r=>setTimeout(r,100));assert.equal(f.service.getJob(job.id).state,'APPROVED');assert.equal(sends,0);
 }finally{await coordinator.stop();f.close();}
});

test('manifest rejects same-size corruption of the packaged copy, independently from original asset',async()=>{
 const {f,job,batch,file}=await prepared();try{
 await f.service.releaseCompleted();const entry=videoLibrary(f.store,f.root).entries[0]!,original=readFileSync(file),packaged=join(f.root,'channels',job.channelId,batch.localDate,'ready',job.id,'video.mp4');
 writeFileSync(packaged,'z'.repeat(original.length));assert.deepEqual(readFileSync(file),original);await assert.rejects(libraryManifest(f.store,f.root,job.id,entry.snapshotId),/Package video checksum/);
 }finally{f.close();}
});

test('one corrupt committed package cannot prevent preparing another channel',async()=>{
 const {f,job,batch,asset}=await prepared();try{
 await f.service.releaseCompleted();const ready=join(f.root,'channels',job.channelId,batch.localDate,'ready',job.id);rmSync(ready,{recursive:true});
 const b={...structuredClone(job),id:f.store.jobs(job.batchId).find(j=>j.channelId==='channel-02'&&j.product.itemId===job.product.itemId)!.id,channelId:'channel-02',channel:{...job.channel,id:'channel-02'}};
 b.studio!.inputHash=directInputHash(b);acceptCaption(f.service,b,'[POST_TEXT]'+'ข'.repeat(98)+' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น[/POST_TEXT]','second-caption');b.videoAssetId=(await registerVideo(f.root,f.store,asset.path,b.id)).id;f.store.putJob(b);
 await f.service.releaseCompleted();assert.equal(f.service.getJob(b.id).state,'APPROVED');assert.match(f.service.getJob(job.id).error!,/เตรียมชุดคลิปไม่สำเร็จ/);assert.equal(videoLibrary(f.store,f.root).entries.find(e=>e.id===job.id)!.state,'PREPARING');
 }finally{f.close();}
});

test('per-job library and detail reads seek Meta history after reopening an older database',async t=>{
 const {f,job}=await prepared();let reopened:ReturnType<typeof openContentDatabase>|undefined;
 try{
  const request={id:'indexed-ugc',jobId:job.id,stage:'ugc' as const,status:'COMPLETED' as const,attempt:1,promptHash:'fixture',checkpoint:null,createdAt:job.createdAt,updatedAt:job.updatedAt};
  f.store.putRequest(request);f.store.putRequest({...request,id:'indexed-caption',stage:'caption'});
  f.contentDb.exec('DROP INDEX IF EXISTS meta_request_job');
  const before=f.contentDb.prepare('SELECT * FROM meta_requests ORDER BY rowid').all(),baseline=videoLibrary(f.store,f.root,[job.id]);
  reopened=openContentDatabase(f.root);reopened.close();reopened=undefined;
  assert.deepEqual(f.contentDb.prepare('SELECT * FROM meta_requests ORDER BY rowid').all(),before,'Index initialization must preserve exact request evidence');
  const prepare=f.contentDb.prepare.bind(f.contentDb),plans:string[]=[];
  t.mock.method(f.contentDb,'prepare',(sql:string)=>{if(/^SELECT json FROM meta_requests WHERE job_id/.test(sql)){
   const plan=prepare('EXPLAIN QUERY PLAN '+sql).all(job.id) as {detail:string}[];plans.push(...plan.map(p=>p.detail));
   assert.ok(plan.some(p=>/SEARCH meta_requests USING INDEX .*\(job_id=\?\)/.test(p.detail)),'Per-job reads must not scan unrelated retained Meta history');
  }return prepare(sql);});
  assert.deepEqual(videoLibrary(f.store,f.root,[job.id]),baseline);
  assert.deepEqual(f.contentDb.prepare('SELECT json FROM meta_requests WHERE job_id=? ORDER BY rowid').all(job.id),before.map(r=>({json:(r as {json:string}).json})));
  assert.equal(plans.length,2,'Cover the actual Library query and ordered detail history');
 }finally{reopened?.close();f.close();}
});

test('historical receive time uses only the bound completed UGC request',async()=>{
 const {f,job}=await prepared();try{
 delete job.studio!.videoReceivedAt;job.studio!.videoRequestId='bound-ugc';f.service.saveJob(job);
 const req={id:'bound-ugc',jobId:job.id,stage:'ugc' as const,status:'COMPLETED' as const,attempt:1,promptHash:'fixture',checkpoint:null,createdAt:job.createdAt,updatedAt:'2026-10-07T18:02:03.000Z'};f.store.putRequest(req);
 let entry=videoLibrary(f.store,f.root).entries[0]!;assert.equal(entry.production.timeSource,'request_completed');assert.equal(entry.production.videoReceivedAt,req.updatedAt);
 f.store.putRequest({...req,jobId:'foreign'});entry=videoLibrary(f.store,f.root).entries[0]!;assert.equal(entry.production.timeSource,'unknown');assert.equal(entry.production.videoReceivedAt,null);
 }finally{f.close();}
});

test('production drain, unresolved-job check, and daily backlog use covering index without full-table json scans',async t=>{
 const {f}=await prepared();try{
  const prepare=f.contentDb.prepare.bind(f.contentDb),covering:string[]=[];
  t.mock.method(f.contentDb,'prepare',(sql:string)=>{
   if(/SELECT json FROM jobs\b/i.test(sql)&&!/WHERE (id|rowid)\b/i.test(sql))assert.fail(`Unfiltered jobs JSON scan is forbidden: ${sql}`);
   if(/INDEXED BY content_job_library_projection/.test(sql)){
    const args=(sql.match(/\?/g)??[]).map(()=>'2026-11-01');
    const plan=prepare('EXPLAIN QUERY PLAN '+sql).all(...args) as {detail:string}[];
    covering.push(...plan.map(p=>p.detail));
    assert.ok(plan.some(p=>/USING COVERING INDEX content_job_library_projection/.test(p.detail)),`Expected covering index in plan for: ${sql}`);
   }
   return prepare(sql);
  });
  new ProductionDrain(f.store,f.repos).begin('operator','drain-index-check',new Date().toISOString(),1);
  assert.equal(f.service.hasUnresolvedJobs(),false);
  assert.deepEqual(dailyBacklog(f.service,'2026-11-01T00:00:00.000Z'),[]);
  assert.ok(covering.length>=3);
 }finally{f.close();}
});
