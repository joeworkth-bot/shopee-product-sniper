import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { createSelectionService } from '../src/core/selection-service.js';
import { ContentStore, openContentDatabase } from '../src/content/database.js';
import { ContentService } from '../src/content/service.js';
import { assertDelivery, AUTOMATION_POLICY } from '../src/content/delivery.js';
import { contained, digest, saveImage, buildPackage, verifyVideo } from '../src/content/media.js';
import { existsSync } from 'node:fs';
import { contentFixture,fixtureCopy } from './content-fixtures.js';
import { fixtureProduct } from './content-fixtures.js';
import { ContentCoordinator } from '../src/content/coordinator.js';
import { renderPlan } from '../src/content/prompts.js';

const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082','hex');
test('completed corrupt MP4 fails local QC without a resend; missing files remain operational errors',async()=>{
  const f=contentFixture();try{
    const file=join(f.root,'truncated.mp4');writeFileSync(file,Buffer.from('000000186674797069736f6d0000020069736f6d6d703432','hex'));
    const qc=await verifyVideo(file,10,true);assert.equal(qc.technicalPass,false);assert.deepEqual(qc.errors,['invalid-video-container']);assert.equal(qc.sha256,await digest(file));
    await assert.rejects(verifyVideo(join(f.root,'missing.mp4'),10,true));
  }finally{f.close();}
});
test('20×3 immutable channel snapshots, idempotent batch and durable crash recovery',async()=>{
  const f=contentFixture();try{const b=f.service.createBatch('create_test_001');assert.equal(b.jobs.length,60);assert.equal(new Set(b.jobs.map(j=>j.channelId)).size,3);assert.equal(f.service.createBatch('create_test_001').id,b.id);
    const channel=f.store.channels()[0]!,{id,revision,updatedAt,...config}=channel;f.service.updateChannel(id,revision,{...config,name:'New name'});assert.equal(f.service.getJob(b.jobs[0]!.id).channel.name,channel.name);
    assert.throws(()=>f.service.updateChannel(id,revision,config),/conflict/);assert.throws(()=>f.service.start(b.id,'start_test_001',[b.jobs[0]!.id]),/Prepare/);
    const a=await saveImage(f.root,f.store,png,'product'),p=await saveImage(f.root,f.store,png,'presenter');
    for(const job of b.jobs)await fixtureCopy(f,job);
    f.service.start(b.id,'start_test_001');f.service.start(b.id,'start_test_001');assert.equal(f.service.getBatch(b.id).jobs.length,60);
    const j=f.service.getJob(b.jobs[0]!.id);j.state='SUBMITTED';j.submissions=1;j.conversationUrl='https://www.meta.ai/prompt/test';j.checkpoint={jobId:j.id,stage:j.stage,sendAttempted:true,conversationUrl:j.conversationUrl};f.service.saveJob(j);f.service.recoverInterrupted();assert.equal(f.service.getJob(j.id).state,'WAITING');assert.equal(f.service.getBatch(b.id).state,'PAUSED');await assert.rejects(f.service.newRevision(j.id),/Resolve/);
  }finally{f.close();}
});
test('review gates package publication, keeps product/channel identity and rejects wrong device receipt',async()=>{
  const f=contentFixture();try{const batch=f.service.createBatch('package_test_01'),job=batch.jobs[0]!;await fixtureCopy(f,job);const folder=f.service.outputPath(job);mkdirSync(folder,{recursive:true});const file=join(folder,'video.mp4');writeFileSync(file,'synthetic media for packaging fault tests');const sha256=await digest(file);
    f.store.putAsset({id:'video-test',role:'video',path:file,jobId:job.id,sha256,bytes:42,mime:'video/mp4'});job.state='NEEDS_REVIEW';job.videoAssetId='video-test';job.technical={technicalPass:true,duration:10};f.service.saveJob(job);
    await assert.rejects(f.service.approve(job.id,{}),/every/);const pkg=await f.service.approve(job.id,{product:true,presenter:true,speech:true,subtitles:true,motion:true,claims:true}) as any;
    assert.equal(pkg.channelId,job.channelId);assert.equal(pkg.product.itemId,job.product.itemId);assert.equal(JSON.parse(readFileSync(join(f.root,'channels',job.channelId,batch.localDate,'ready',pkg.id,'package.json'),'utf8')).video.sha256,sha256);
    assert.equal((f.contentDb.prepare('SELECT count(*) n FROM outbox').get() as {n:number}).n,1);await f.service.approve(job.id,{product:true,presenter:true,speech:true,subtitles:true,motion:true,claims:true});assert.equal((f.contentDb.prepare('SELECT count(*) n FROM outbox').get() as {n:number}).n,1);
    assert.throws(()=>assertDelivery(pkg,{channelId:job.channelId,serial:'phone-A',accountId:'channel-A'},{packageId:pkg.id,serial:'phone-B',remotePath:'/movies/video.mp4',sha256,verifiedAt:new Date().toISOString()}),/conflict/);
    assert.equal(AUTOMATION_POLICY.deviceDelivery,false);assert.equal(AUTOMATION_POLICY.publishing,false);
    await f.service.newRevision(job.id);assert.equal(f.store.packages()[0]?.status,'SUPERSEDED');
  }finally{f.close();}
});
test('media paths cannot escape their isolated root',()=>{
  const f=contentFixture();try{assert.throws(()=>contained(f.root,join(f.root,'..','outside')),/outside/);}finally{f.close();}
});
test('durable ambiguous submit survives lost stdout and blocks editing or regeneration',async()=>{
  const f=contentFixture();try{const b=f.service.createBatch('crash_checkpoint'),j=b.jobs[0]!;
    mkdirSync(f.service.outputPath(j),{recursive:true});writeFileSync(join(f.service.outputPath(j),'image-checkpoint.json'),JSON.stringify({jobId:j.id,stage:'image',sendAttempted:true}));
    j.state='SUBMITTING';f.service.saveJob(j);f.service.recoverInterrupted();
    assert.equal(f.service.getJob(j.id).submissions,1);
    assert.throws(()=>f.service.editJob(j.id,j.plan),/Submitted/);
    assert.throws(()=>new ContentCoordinator(f.service).resume(j.id),/Unknown submission/);
    await assert.rejects(f.service.newRevision(j.id),/Resolve/);
  }finally{f.close();}
});
test('a paused draft cannot bypass explicit start via resume, and pause stops preparation',async()=>{
  const f=contentFixture();try{const b=f.service.createBatch('no_resume_bypass');f.service.pause(b.id);assert.throws(()=>f.service.resumeBatch(b.id),/started/);
    const j=b.jobs[0]!;j.state='PREPARING';f.service.saveJob(j);await assert.rejects(f.service.prepare(b.id,[j.id],'prepare-active'),/prepar/);
  }finally{f.close();}
});
test('concurrent review and revision never publish a superseded package',async()=>{
  const f=contentFixture();try{const b=f.service.createBatch('review_race'),j=b.jobs[0]!;await fixtureCopy(f,j);const folder=f.service.outputPath(j);mkdirSync(folder,{recursive:true});const file=join(folder,'video.mp4');writeFileSync(file,'packaging fixture');
    f.store.putAsset({id:'race-video',role:'video',path:file,jobId:j.id,sha256:await digest(file),bytes:17,mime:'video/mp4'});j.state='NEEDS_REVIEW';j.videoAssetId='race-video';j.technical={technicalPass:true,duration:10};f.service.saveJob(j);
    const approval=f.service.approve(j.id,{product:true,presenter:true,speech:true,subtitles:true,motion:true,claims:true});
    await assert.rejects(f.service.newRevision(j.id),/operation/);await approval;
    assert.equal(f.store.packages()[0]?.status,'READY');
  }finally{f.close();}
});
test('a started but unsubmitted batch cannot be replaced after selection changes',async()=>{
  const f=contentFixture();try{const b=f.service.createBatch('replacement_original');f.contentDb.prepare('INSERT INTO commands VALUES(?,?,?)').run('start-original','start-batch',b.id);f.service.pause(b.id);
    fixtureProduct(f.repos,'21');f.selection.withdraw(b.jobs[0]!.product.dailyItemId,{kind:'product-removed',reference:'operator-check',verifiedAt:new Date().toISOString()});
    assert.throws(()=>f.service.createBatch('replacement_new'),/started/);
  }finally{f.close();}
});
test('preparation preserves channel snapshot when preserving a manually locked prompt',async()=>{
  const f=contentFixture();try{const b=f.service.createBatch('profile_snapshot'),j=b.jobs[0]!;
    j.plan.script='test';j.planLocked=true;f.service.saveJob(j);const {id,revision,updatedAt,...config}=f.store.channels()[0]!;f.service.updateChannel(id,revision,{...config,duration:20});
    await assert.rejects(f.service.prepare(b.id,[j.id],'prepare_locked'),/approved/);assert.equal(f.service.getJob(j.id).channel.duration,10);
  }finally{f.close();}
});
test('a completed image download is recovered locally without credentials or a resend',async()=>{
  const f=contentFixture();try{const b=f.service.createBatch('local_download'),j=b.jobs[0]!,folder=f.service.outputPath(j);mkdirSync(folder,{recursive:true});const path=join(folder,'scene.bin');writeFileSync(path,png);
    writeFileSync(join(folder,'image-checkpoint.json'),JSON.stringify({jobId:j.id,stage:'image',sendAttempted:true,completed:true,downloadedPath:path,downloadedSha256:await digest(path)}));j.state='DOWNLOADED';f.service.saveJob(j);
    f.contentDb.prepare('INSERT INTO commands VALUES(?,?,?)').run('start-local','start-batch',b.id);f.service.recoverInterrupted();const c=new ContentCoordinator(f.service);c.resume(j.id);await c.tick();
    const result=f.service.getJob(j.id);assert.equal(result.stage,'video');assert.equal(result.state,'QUEUED');assert.ok(result.sceneAssetId);assert.equal(result.submissions,1);
  }finally{f.close();}
});
test('filesystem staging never exposes a ready package before the durable approval',async()=>{
  const f=contentFixture();try{const b=f.service.createBatch('staging_crash'),j=b.jobs[0]!,folder=f.service.outputPath(j);mkdirSync(folder,{recursive:true});const path=join(folder,'video.mp4');writeFileSync(path,'package fixture');const a={id:'stage-video',role:'video' as const,path,jobId:j.id,sha256:await digest(path),bytes:15,mime:'video/mp4'};
    j.state='NEEDS_REVIEW';j.technical={technicalPass:true,duration:10};await buildPackage(f.root,j,a,b.localDate);
    assert.equal(existsSync(join(f.root,'channels',j.channelId,b.localDate,'ready',j.id)),false);
  }finally{f.close();}
});
