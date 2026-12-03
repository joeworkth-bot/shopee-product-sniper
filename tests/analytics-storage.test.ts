import {createApiServer} from '../src/api/server.js';
import {AnalyticsExports} from '../src/analytics/exports.js';
import {ContentInventory} from '../src/android/inventory.js';
import {AndroidQueue} from '../src/android/queue.js';
import {createHash} from 'node:crypto';
import type {ContentPackage} from '../src/content/contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,unlinkSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture} from './content-fixtures.js';
import {sampleStorage} from '../src/analytics/storage-sampler.js';
import {AnalyticsService} from '../src/analytics/service.js';

test('storage registry reads yield between bounded source and released-package pages without losing identity guards',async t=>{
 const f=contentFixture(),base=f.service.createBatch('paged-storage').jobs[0]!,source=join(f.root,'assets','shared-page.mp4'),sha='a'.repeat(64),reads:Array<{kind:string;count:number;turn:number;payloadReads:number}>=[];let turn=0,closed=false;
 mkdirSync(join(f.root,'assets'),{recursive:true});writeFileSync(source,'abc');
 const advance=()=>{if(!closed){turn++;setImmediate(advance);}};setImmediate(advance);
 try{
  for(let i=0;i<120;i++){
   const id='paged-'+String(i).padStart(3,'0'),j=structuredClone(base);j.id=id;j.product.itemId=String(10000+i);j.videoAssetId=id;j.state='APPROVED';j.technical={technicalPass:true,sha256:sha};f.store.putJob(j);
   f.store.putAsset({id,role:'video',mime:'video/mp4',jobId:id,path:source,sha256:sha,bytes:3});
   const p:ContentPackage={schemaVersion:1,id,jobId:id,batchId:j.batchId,channelId:j.channelId,revision:j.revision,localDate:'2026-10-19',platform:'shopee_video',publicationKey:id,product:{shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,url:j.product.productUrl},video:{file:'video.mp4',sha256:i===55?'b'.repeat(64):sha,duration:10},caption:'fixture',release:{kind:'automatic',at:new Date().toISOString()},target:{deviceId:null,accountId:null},status:'READY'};
   f.store.putPackage(p);const file=join(f.root,'channels',j.channelId,p.localDate,'ready',id,'video.mp4');mkdirSync(join(file,'..'),{recursive:true});writeFileSync(file,'abc');
  }
  for(let i=0;i<35;i++)f.store.putAsset({id:'inactive-'+i,role:'video',mime:'video/mp4',jobId:base.id,path:source,sha256:sha,bytes:3});
  f.contentDb.exec('ANALYZE');
  const root=(f.contentDb.prepare("SELECT rootpage FROM sqlite_master WHERE name='jobs'").get() as {rootpage:number}).rootpage;
  const prepare=f.contentDb.prepare.bind(f.contentDb);t.mock.method(f.contentDb,'prepare',(sql:string)=>{
   const statement=prepare(sql),kind=sql.startsWith('SELECT p.id packageId')?'backlog':sql.includes('FROM assets a')&&sql.includes('JOIN jobs j')?'source':sql.includes('FROM packages p')&&sql.includes('JOIN jobs j')&&sql.includes('logicalId')?'package':null;
   if(kind){const all=statement.all.bind(statement);t.mock.method(statement,'all',(...args:unknown[])=>{const code=prepare('EXPLAIN '+sql).all(...args) as Array<{opcode:string;p1:number;p2:number}>,cursors=new Set(code.filter(op=>op.opcode==='OpenRead'&&op.p2===root).map(op=>op.p1)),payloadReads=code.filter(op=>op.opcode==='Column'&&cursors.has(op.p1)&&op.p2===6).length,rows=all(...args);reads.push({kind,count:rows.length,turn,payloadReads});return rows;});}return statement;
  });
  const sample=await sampleStorage(f.service,new ContentInventory(f.service,new AndroidQueue(f.store)));
  assert.ok(reads.filter(r=>r.kind!=='backlog').every(r=>r.count<=25),'Large job JSON must be projected in pages of at most25, not one all-history blocking SELECT');
  assert.equal(reads.filter(r=>r.kind==='backlog').length,1,'Exercise backlog proof through the real inventory sampler');
  assert.ok(reads.every(r=>r.payloadReads===0),'Source, released-package and backlog proof must use scalar index values, never jobs.json');
  for(const kind of ['source','package']){const pages=reads.filter(r=>r.kind===kind);assert.ok(pages.length>=5);assert.equal(new Set(pages.map(p=>p.turn)).size,pages.length,'Every registry page must yield to timers/HTTP');}
  assert.equal(sample.logicalClips,120);assert.equal(sample.presentFiles,120);assert.equal(sample.managedBytes,360);assert.equal(sample.truncated,false);
  assert.equal(sample.files.flatMap(f=>f.references??[]).filter(r=>r.kind==='source').length,120,'Inactive asset rows never replace the job-owned source');
  assert.equal(sample.files.flatMap(f=>f.references??[]).filter(r=>r.kind==='package').length,119,'Mismatched released package is still excluded');
 }finally{closed=true;f.close();}
});

test('paged storage retains the existing2001-row truncation boundary and excludes inactive asset decoys',async()=>{
 const f=contentFixture(),j=f.service.createBatch('storage-cutoff').jobs[0]!,source=join(f.root,'assets','cutoff.mp4'),sha='a'.repeat(64);
 mkdirSync(join(f.root,'assets'),{recursive:true});writeFileSync(source,'abc');
 try{
  f.contentDb.transaction(()=>{for(let i=0;i<2005;i++){const next=structuredClone(j);next.id='cutoff-'+String(i).padStart(4,'0');next.product.itemId=String(30000+i);next.videoAssetId=next.id;f.store.putJob(next);f.store.putAsset({id:next.id,role:'video',mime:'video/mp4',jobId:next.id,path:source,sha256:sha,bytes:3});}})();
  const sample=await sampleStorage(f.service);assert.equal(sample.truncated,true);assert.equal(sample.logicalClips,2000);assert.equal(sample.presentFiles,1);assert.equal(sample.managedBytes,3);assert.equal(sample.files[0]!.references!.length,2000);assert.equal(sample.files[0]!.references!.at(-1)!.jobId,'cutoff-1999');
 }finally{f.close();}
});

test('measured storage counts one logical clip and two copies; GET reuses snapshot without filesystem or business mutation',async()=>{
 const f=contentFixture(),job=f.service.createBatch('analytics-storage').jobs[0]!,source=join(f.root,'assets','fixture-video.mp4'),target=join(f.root,'channels',job.channelId,'2026-10-19','ready','storage-package','video.mp4');
 mkdirSync(join(f.root,'assets'),{recursive:true});mkdirSync(join(target,'..'),{recursive:true});writeFileSync(source,'abc');writeFileSync(target,'abc');
 job.state='APPROVED';job.videoAssetId='storage-video';job.technical={technicalPass:true,sha256:'a'.repeat(64)};f.store.putJob(job);f.store.putAsset({id:'storage-video',role:'video',mime:'video/mp4',path:source,sha256:'a'.repeat(64),bytes:3,jobId:job.id});
 f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run('storage-package',job.id,JSON.stringify({jobId:job.id,channelId:job.channelId,localDate:'2026-10-19',revision:job.revision,product:job.product,video:{sha256:'a'.repeat(64),file:'video.mp4'},release:{kind:'automatic',at:new Date().toISOString()},status:'READY'}));
 try{
  const sampled=await sampleStorage(f.service);assert.equal(sampled.logicalClips,1,JSON.stringify(sampled.files));assert.equal(sampled.presentFiles,2);assert.equal(sampled.managedBytes,6);assert.equal(sampled.files.some(r=>'path' in r),false);
  const service=new AnalyticsService(f.db,f.contentDb),before=f.contentDb.prepare('SELECT total_changes() n').get();unlinkSync(source);
  const report=service.storage({period:'today'});assert.equal(report.current!.presentFiles,2,'report reads the timestamped measurement, not current files');assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
  const second=await sampleStorage(f.service);assert.equal(second.missingFiles,1);assert.equal(second.logicalClips,1,'package copy still exists');assert.equal(existsSync(target),true);
  f.store.db.exec('CREATE TABLE IF NOT EXISTS library_tombstones(job_id TEXT PRIMARY KEY,json TEXT NOT NULL)');f.store.db.prepare('INSERT INTO library_tombstones VALUES(?,?)').run(job.id,'{}');
  assert.equal((await sampleStorage(f.service)).clearedFiles,1,'tombstone absence separate from unexplained missing');
  assert.equal(service.storage({period:'all'}).history.length,1,'only compact first measurement per hour is retained');
  f.store.putAsset({id:'outside',jobId:job.id,role:'video',mime:'video/mp4',path:join(f.root,'..','protected.mp4'),sha256:'b'.repeat(64),bytes:999});job.videoAssetId='outside';f.store.putJob(job);
  const invalid=await sampleStorage(f.service);assert.equal(invalid.files[0]!.status,'untrusted');assert.equal(invalid.managedBytes,0,'unqualified package and outside path do not add measured bytes');
 }finally{f.close();}
});


test('unsent released clip age follows sampler snapshot and canonical inventory classification without counting submitted clips',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-20T05:00:00.000Z')});
 const f=contentFixture(),q=new AndroidQueue(f.store),batch=f.service.createBatch('age-fixture'),at=new Date().toISOString(),channel=batch.jobs[0]!.channelId;
 q.putDevice(0,{serial:'AGEPHONE',name:'Fixture',systemPort:8201,paused:false});const c=f.store.channel(channel)!;f.store.putChannel({...c,revision:c.revision+1,deviceId:'AGEPHONE',publishingAccountId:'age-account'});q.putBinding(0,{channelId:channel,channelRevision:c.revision+1,serial:'AGEPHONE',accountId:'age-account',enabled:true,paused:false,order:1});q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
 const make=(n:number,hours:number)=>{const j=batch.jobs.filter(j=>j.channelId===channel)[n]!,file=join(f.root,'age-'+n+'.mp4'),body=Buffer.from('fixture-age-'+n),sha=createHash('sha256').update(body).digest('hex');writeFileSync(file,body);j.state='APPROVED';j.plan.caption='คลิปทดสอบ';j.videoAssetId='age-video-'+n;j.technical={technicalPass:true,sha256:sha};f.store.putAsset({id:j.videoAssetId,role:'video',jobId:j.id,path:file,mime:'video/mp4',bytes:body.length,sha256:sha});f.service.saveJob(j);const p:ContentPackage={schemaVersion:1,id:j.id,jobId:j.id,batchId:batch.id,channelId:channel,revision:j.revision,localDate:batch.localDate,platform:'shopee_video',publicationKey:j.id,video:{file:'video.mp4',sha256:sha,duration:10},product:{shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,url:j.product.productUrl},caption:j.plan.caption,release:{kind:'automatic',at:new Date(Date.parse(at)-hours*3600000).toISOString()},target:{accountId:null,deviceId:null},status:'READY',lineage:{dailySetId:batch.dailySetId,sourceRoundId:'r',observationId:j.product.observationId,dailyItemId:j.product.dailyItemId}};f.store.putPackage(p);return p;};
 try{
  const oldest=make(0,48),young=make(1,2),sent=make(2,72),future=make(3,-1);
  f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('age-sent',sent.id,'submitted',JSON.stringify({packageId:sent.id,sentAt:at}));
  const invalidVideo=make(4,96);f.store.putPackage({...invalidVideo,video:{...invalidVideo.video,sha256:'b'.repeat(64)}});
  const invalidTechnical=make(5,96),invalidAsset=make(6,96);
  f.contentDb.prepare("UPDATE jobs SET json=json_set(json,'$.technical.sha256',?) WHERE id=?").run('b'.repeat(64),invalidTechnical.jobId);
  f.contentDb.prepare("UPDATE assets SET json=json_set(json,'$.sha256',?) WHERE id=?").run('b'.repeat(64),'age-video-6');
  const inventory=new ContentInventory(f.service,q);await sampleStorage(f.service,inventory);
  const service=new AnalyticsService(f.db,f.contentDb),before=f.contentDb.prepare('SELECT total_changes() n').get(),report=service.storage({period:'yesterday'}),backlog=(report as unknown as {current:{backlog:{count:number;ready:number;invalidTimes:number;oldestHours:number;items:Array<{packageId:string;hours:number}>}}}).current.backlog;
  assert.equal(backlog.count,2);assert.equal(backlog.ready,2);assert.equal(backlog.invalidTimes,1);assert.equal(backlog.oldestHours,48);const scopedBacklog=service.storage({period:'all',serial:'AGEPHONE'}).current!.backlog!;assert.equal(scopedBacklog.count,2);assert.equal(scopedBacklog.oldestHours,48);assert.equal(scopedBacklog.invalidTimes,1);assert.ok(scopedBacklog.items.every(i=>i.serial==='AGEPHONE'));assert.deepEqual(backlog.items.map(r=>[r.packageId,r.hours]),[[oldest.id,48],[young.id,2]]);assert.ok(!backlog.items.some(r=>[sent.id,future.id].includes(r.packageId)));
  assert.ok(!backlog.items.some(r=>[invalidVideo.id,invalidTechnical.id,invalidAsset.id].includes(r.packageId)),'Canonical release proof must still reject package, technical and asset hash mismatches');
  t.mock.timers.tick(3600000);assert.equal((service.storage({period:'all'}) as unknown as {current:{backlog:{oldestHours:number}}}).current.backlog.oldestHours,48,'GET uses measured age, not current elapsed');assert.equal(service.storage({period:'all'}).stale,true);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);assert.ok(!JSON.stringify(backlog).includes(f.root));
  const exports=new AnalyticsExports(f.db,f.contentDb),prepared=exports.prepare('storage',{period:'yesterday'}),age=prepared.sections.find(s=>s.title==='อายุคลิปผลิตผ่านยังไม่ส่ง')!;assert.equal(age.rows[0]![5],48);const details=prepared.sections.find(s=>s.title==='อันดับคลิปผลิตผ่านยังไม่ส่ง')!;assert.equal(details.rows[0]![0],oldest.id);assert.equal(details.rows[0]![6],48);let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;assert.ok(csv.includes(oldest.id));assert.ok(!csv.includes(f.root));
  const saved=f.contentDb.prepare('SELECT json FROM analytics_storage_samples LIMIT 1').get() as {json:string};assert.equal(Object.hasOwn(JSON.parse(saved.json),'backlog'),false,'hourly history does not duplicate item lists');
  const invalidPackage={...future,release:{...future.release,at:'not-a-release-time'}};f.store.putPackage(invalidPackage);await sampleStorage(f.service,inventory);assert.equal(service.storage({period:'all'}).current!.backlog!.invalidTimes,1,'invalid release remains unknown rather than zero age');
  f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('age-uncertain',oldest.id,'uncertain',JSON.stringify({packageId:oldest.id}));await sampleStorage(f.service,inventory);assert.equal(service.storage({period:'all'}).current!.backlog!.items.some(r=>r.packageId===oldest.id),false);
  f.db.prepare('UPDATE observations SET title=? WHERE observation_id=?').run('different product title',young.lineage!.observationId);await sampleStorage(f.service,inventory);const attention=service.storage({period:'all'}).current!.backlog!;assert.equal(attention.items.find(r=>r.packageId===young.id)!.bucket,'attention');assert.equal(attention.attention,1);
  t.mock.timers.tick(86400000);await sampleStorage(f.service,inventory);const waiting=service.storage({period:'all'}).current!.backlog!;assert.equal(waiting.items.find(r=>r.packageId===young.id)!.bucket,'waiting');assert.ok(waiting.waiting>0);
  const currentChannel=f.store.channel(channel)!;q.enqueue({packageId:young.id,sourceHash:'a'.repeat(64),channelId:channel,channelRevision:currentChannel.revision,serial:'AGEPHONE',accountId:'age-account',dailySetId:batch.dailySetId,localDate:batch.localDate,shopId:young.product.shopId,itemId:young.product.itemId,videoSha256:young.video.sha256,freshnessAt:new Date().toISOString(),readyAt:new Date().toISOString(),rank:1});const queued=q.item(young.id)!;f.contentDb.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run('IN_PROGRESS',JSON.stringify({...queued,state:'IN_PROGRESS'}),young.id);await sampleStorage(f.service,inventory);assert.equal(service.storage({period:'all'}).current!.backlog!.items.some(r=>r.packageId===young.id),false,'in-progress must not appear as an unsent resend opportunity');
  const noInventory=await sampleStorage(f.service);assert.equal(noInventory.backlog,null,'no canonical classifier is unknown, not zero');
  f.contentDb.prepare("UPDATE analytics_storage_current SET json=json_remove(json,'$.backlog')").run();assert.equal(service.storage({period:'all'}).current!.backlog,undefined,'old snapshot remains unknown');

 }finally{f.close();}
});

test('storage scope preserves two logical clips sharing one physical path and never re-stats on filtered GET',async()=>{
 const f=contentFixture(),batch=f.service.createBatch('shared-storage-scope'),first=batch.jobs[0]!,second=batch.jobs.find(j=>j.channelId!==first.channelId)!,source=join(f.root,'assets','shared-scope.mp4');mkdirSync(join(f.root,'assets'),{recursive:true});writeFileSync(source,'abc');
 try{
  for(const [i,job] of [first,second].entries()){job.videoAssetId='shared-scope-'+i;job.channel.deviceId='SHARED-PHONE';job.channel.publishingAccountId='scope-account-'+i;job.state='APPROVED';job.technical={technicalPass:true,sha256:'a'.repeat(64)};f.store.putJob(job);f.store.putAsset({id:job.videoAssetId,jobId:job.id,role:'video',mime:'video/mp4',path:source,sha256:'a'.repeat(64),bytes:3});}
  const sample=await sampleStorage(f.service);assert.equal(sample.logicalClips,2);assert.equal(sample.presentFiles,1);assert.equal(sample.managedBytes,3);unlinkSync(source);
  const service=new AnalyticsService(f.db,f.contentDb),before=f.contentDb.prepare('SELECT total_changes() n').get(),both=service.storage({period:'all',serial:'SHARED-PHONE'}),one=service.storage({period:'all',channelId:first.channelId});assert.equal(both.current!.logicalClips,2);assert.equal(both.current!.presentFiles,1);assert.equal(both.current!.managedBytes,3);assert.equal(one.current!.logicalClips,1);assert.equal(one.current!.presentFiles,1);assert.equal(one.current!.managedBytes,3);assert.equal(one.history[0]!.logicalClips,1);assert.equal(one.history[0]!.dimensionVersion,1);assert.equal(one.history[0]!.managedBytes,3);const prepared=new AnalyticsExports(f.db,f.contentDb).prepare('storage',{period:'all',serial:'SHARED-PHONE'});const totals=prepared.sections.find(s=>s.title==='การวัดพื้นที่ล่าสุด')!.rows[0]!;assert.deepEqual(totals.slice(1,4),[2,1,3]);assert.equal(prepared.sections.find(s=>s.title==='ตัวตนที่อ้างไฟล์ในตัวกรอง')!.rows.length,2);assert.equal(service.storage({period:'all',accountId:'scope-account-1'}).current!.logicalClips,1);assert.equal(service.storage({period:'all',serial:'SHARED-PHONE',channelId:'no-channel'}).current!.managedBytes,0);assert.equal(service.storage({period:'all',shopId:'no-shop'}).current!.logicalClips,0);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

test('legacy storage history has unknown filtered values and global volume/unlink evidence stays global',async()=>{
 const f=contentFixture();try{
  const old={version:1,startedAt:'2026-10-19T01:00:00.000Z',capturedAt:'2026-10-19T01:00:00.000Z',available:true,reason:'legacy fixture',truncated:false,files:[],logicalClips:7,presentFiles:9,managedBytes:123,missingFiles:0,inaccessibleFiles:0,clearedFiles:0,freeBytes:400,capacityBytes:800,inventory:null,buckets:null};f.contentDb.prepare('INSERT INTO analytics_storage_current VALUES(1,?,?)').run(old.capturedAt,JSON.stringify(old));const {files,inventory,...summary}=old;f.contentDb.prepare('INSERT INTO analytics_storage_samples VALUES(?,?,?)').run('legacy',old.capturedAt,JSON.stringify(summary));
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')),filtered=service.storage({period:'all',channelId:'channel-01'});assert.equal(filtered.current,null);assert.equal(filtered.volume!.freeBytes,400);assert.equal(filtered.history[0]!.available,false);assert.equal(filtered.history[0]!.dimensionVersion,null);assert.equal(filtered.history[0]!.managedBytes,null);assert.equal(filtered.history[0]!.logicalClips,null);assert.equal(filtered.scoped,true);assert.match(filtered.reason,/ยังรวมทั้งระบบ/);assert.equal(service.storage({period:'all'}).current!.managedBytes,123);const exported=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')).prepare('storage',{period:'all',channelId:'channel-01'});assert.equal(exported.sections.find(s=>s.title==='การวัดพื้นที่ล่าสุด')!.rows[0]![1],null);assert.equal(exported.sections.find(s=>s.title==='ไดรฟ์รวมและยอดล้างทั้งระบบ')!.rows[0]![1],400);f.contentDb.prepare("UPDATE analytics_storage_current SET json=json_set(json,'$.capturedAt','2026-10-22T01:00:00.000Z')").run();const future=service.storage({period:'all'});assert.equal(future.current,null);assert.equal(future.volume,null);assert.match(future.reason,/อนาคต/);
 }finally{f.close();}
});

test('storage API uses prospective captured dimensions, invalid filters reject and GET never creates measurements',async()=>{
 const f=contentFixture(),token='storage-dimension-api-'.repeat(3);await sampleStorage(f.service);const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{await api.ready();const before=f.contentDb.prepare('SELECT total_changes() n').get(),r=await api.inject({url:'/api/v1/analytics/storage?period=all&shopId=1&serial=~missing&channelId=channel-01',headers});assert.equal(r.statusCode,200,r.body);assert.equal(r.json().scoped,true);assert.equal(r.json().descriptor.filters.serial,null);assert.equal(r.json().current.managedBytes,0);assert.equal(r.json().current.presentFiles,0);assert.equal(r.json().current.freeBytes,null);assert.ok(r.json().volume);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);assert.equal((await api.inject({url:'/api/v1/analytics/storage?shopId=bad',headers})).statusCode,400);assert.equal((await api.inject({url:'/api/v1/analytics/prepare?kind=storage&shopId=1&channelId=channel-01',headers})).statusCode,200);assert.equal((await api.inject({url:'/api/v1/analytics/storage?serial=~missing'})).statusCode,401);
 }finally{await api.close();f.close();}
});
