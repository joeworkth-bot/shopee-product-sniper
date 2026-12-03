import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage,registerVideo} from '../src/content/media.js';
import {libraryWorkspace} from '../src/content/library-workspace.js';
import {AndroidQueue} from '../src/android/queue.js';
import type {JobState} from '../src/content/contracts.js';
import {createApiServer} from '../src/api/server.js';

async function fixture(){
 const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
 for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});
 const batch=startDaily(f.service,'admission-fixture',new Date().toISOString(),['1:1']);f.service.pause(batch.id);
 const base=batch.jobs[0]!;writeFileSync(join(f.root,'fixture.mp4'),'synthetic receipt video');
 async function job(id:string,state:JobState,video:boolean,pass:boolean){const asset=video?await registerVideo(f.root,f.store,join(f.root,'fixture.mp4'),id):null;
 const j={...base,id,state,revision:1,videoAssetId:asset?.id??null,product:{...base.product,title:id,itemId:String(10000+Number(id.replace(/\D/g,'')||'99'))},technical:{technicalPass:pass,sha256:asset?.sha256??'a'.repeat(64)}};f.store.putJob(j);return j;}
 return {...f,batch,job};
}
test('only passed production enters rows, counts, search, pagination and clip deep links',async()=>{
 const f=await fixture();try{
  for(const [i,state,video,pass]of [[1,'NEEDS_FIX',false,false],[2,'NEEDS_FIX',true,false],[3,'WAITING',false,false],[4,'NEEDS_REVIEW',true,true],[5,'APPROVED',false,true],[6,'APPROVED',true,false]] as const)await f.job('excluded-'+i,state,video,pass);
  for(let i=0;i<27;i++)await f.job('passed-'+(100+i),'APPROVED',true,true);
  const first=libraryWorkspace(f.store,f.root);assert.equal(first.total,27);assert.equal(first.rows.length,25);assert.equal(first.summary.received,27);assert.equal(first.nextCursor,25);
  assert.ok(first.rows.every(r=>r.product.title.startsWith('passed-')));assert.equal(libraryWorkspace(f.store,f.root,{cursor:25}).rows.length,2);
  for(let i=1;i<=6;i++){assert.equal(libraryWorkspace(f.store,f.root,{clip:'excluded-'+i}).total,0);}
  assert.equal(libraryWorkspace(f.store,f.root,{search:'excluded'}).total,0);assert.equal(libraryWorkspace(f.store,f.root,{state:'ATTENTION'}).summary.attention,0);
 }finally{f.close();}
});
test('a malformed queue cannot re-admit a failed job through the orphan-history branch',async()=>{
 const f=await fixture();try{
  const j=await f.job('failed-7','NEEDS_FIX',false,false),q=new AndroidQueue(f.store),c=f.store.channel(j.channelId)!;
  q.putDevice(0,{serial:'PHONE',name:'Fixture phone',systemPort:8244,paused:true});
  f.store.putChannel({...c,revision:c.revision+1,deviceId:'PHONE',publishingAccountId:'account'});
  q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'PHONE',accountId:'account',order:1,enabled:true,paused:false});
  f.store.putPackage({schemaVersion:1,id:'failed-package',jobId:j.id,batchId:j.batchId,channelId:j.channelId,revision:1,localDate:f.batch.localDate,platform:'shopee_video',publicationKey:'failed-publication',video:{file:'video.mp4',sha256:'a'.repeat(64),duration:10},product:{shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,url:j.product.productUrl},caption:'unfinished',release:{kind:'automatic',at:new Date().toISOString()},target:{deviceId:'PHONE',accountId:'account'},status:'READY'});
  q.enqueue({packageId:'failed-package',sourceHash:'b'.repeat(64),channelId:j.channelId,channelRevision:c.revision+1,serial:'PHONE',accountId:'account',dailySetId:f.batch.dailySetId,localDate:f.batch.localDate,shopId:j.product.shopId,itemId:j.product.itemId,videoSha256:'a'.repeat(64),freshnessAt:new Date().toISOString(),readyAt:new Date().toISOString(),rank:1});
  assert.equal(libraryWorkspace(f.store,f.root,{search:'failed'}).total,0);
 }finally{f.close();}
});
test('success admission rejects foreign or missing video identity and both authenticated library deep links reject failed production',async()=>{
 const f=await fixture(),token='admission-local-token-'.repeat(3);let api:ReturnType<typeof createApiServer>|undefined;
 try{
  const good=await f.job('passed-200','APPROVED',true,true),foreign=await f.job('foreign-201','APPROVED',true,true);
  foreign.videoAssetId=good.videoAssetId;f.store.putJob(foreign);
  const missing=await f.job('missing-202','APPROVED',true,true);missing.videoAssetId='missing-video';f.store.putJob(missing);
  assert.equal(libraryWorkspace(f.store,f.root,{clip:foreign.id}).total,0);assert.equal(libraryWorkspace(f.store,f.root,{clip:missing.id}).total,0);
  const before=f.store.db.prepare('SELECT * FROM jobs ORDER BY id').all();
  api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://127.0.0.1:5294'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});await api.ready();
  for(const endpoint of ['clip','detail']){
   assert.equal((await api.inject({url:'/api/v1/content/library-workspace/'+endpoint+'/'+foreign.id,headers:{authorization:'Bearer '+token}})).statusCode,404);
   assert.equal((await api.inject({url:'/api/v1/content/library-workspace/'+endpoint+'/'+good.id,headers:{authorization:'Bearer '+token}})).statusCode,200);
  }
  assert.deepEqual(f.store.db.prepare('SELECT * FROM jobs ORDER BY id').all(),before);
 }finally{await api?.close();f.close();}
});
test('successful upload attention and cleared submitted history remain visible without admitting production failure',async()=>{
 const f=await fixture();try{
  const j=await f.job('released-300','APPROVED',true,true),q=new AndroidQueue(f.store),at=new Date().toISOString(),c=f.store.channel(j.channelId)!;
  q.putDevice(0,{serial:'PHONE',name:'Fixture phone',systemPort:8244,paused:true});f.store.putChannel({...c,revision:c.revision+1,deviceId:'PHONE',publishingAccountId:'account'});
  q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'PHONE',accountId:'account',order:1,enabled:true,paused:false});
  const pkg={schemaVersion:1 as const,id:'released-package',jobId:j.id,batchId:j.batchId,channelId:j.channelId,revision:1,localDate:f.batch.localDate,platform:'shopee_video' as const,publicationKey:'released-publication',video:{file:'video.mp4' as const,sha256:j.technical.sha256,duration:10},product:{shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,url:j.product.productUrl},caption:'snapshot',release:{kind:'automatic' as const,at},target:{deviceId:'PHONE',accountId:'account'},status:'READY' as const};f.store.putPackage(pkg);
  const item=q.enqueue({packageId:pkg.id,sourceHash:'b'.repeat(64),channelId:j.channelId,channelRevision:c.revision+1,serial:'PHONE',accountId:'account',dailySetId:f.batch.dailySetId,localDate:f.batch.localDate,shopId:j.product.shopId,itemId:j.product.itemId,videoSha256:j.technical.sha256,freshnessAt:at,readyAt:at,rank:1},at);
  f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run('BLOCKED',JSON.stringify({...item,state:'BLOCKED',error:'USB unavailable'}),pkg.id);
  assert.equal(libraryWorkspace(f.store,f.root,{state:'ATTENTION'}).total,1);
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('submitted-proof',pkg.id,'submitted',JSON.stringify({packageId:pkg.id,sentAt:at,serial:'PHONE',accountId:'account'}));
  f.store.db.prepare('INSERT INTO library_tombstones VALUES(?,?)').run(j.id,'{}');j.state='NEEDS_FIX';j.videoAssetId=null;f.store.putJob(j);
  const sent=libraryWorkspace(f.store,f.root,{state:'SENT'});assert.equal(sent.total,1);assert.equal(sent.rows[0]!.cleared,true);assert.equal(sent.rows[0]!.postedAt,at);assert.equal(sent.rows[0]!.videoAvailable,false);
 }finally{f.close();}
});
