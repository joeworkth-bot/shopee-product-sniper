import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {LibraryClear,type ClearScope} from '../src/content/library-clear.js';
import {AndroidQueue} from '../src/android/queue.js';
import {libraryCleared} from '../src/content/lifecycle.js';
import {createApiServer} from '../src/api/server.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';
import {fixturePng} from './content-fixtures.js';

test('Issues single-job delete targets exactly one job, preserves peers/history and rejects a changed preview',()=>{
 const f=contentFixture();try{
  const b=f.service.createBatch('issues-clear-one'),[one,two]=b.jobs;
  assert.ok(one&&two);one.state='NEEDS_FIX';one.error='fixture correction';f.service.saveJob(one);
  const clear=new LibraryClear(f.service,new AndroidQueue(f.store)),scope={jobId:one.id} as ClearScope,p=clear.preview(scope);
  assert.equal(p.count,1);assert.equal(p.clearable,1);assert.deepEqual(p.pending,[]);
  one.revision++;f.service.saveJob(one);assert.throws(()=>clear.execute(scope,p.token,'issues-stale'),/เปลี่ยน/);
  const next=clear.preview(scope),op=clear.execute(scope,next.token,'issues-delete-one');assert.equal(op.state,'COMPLETE');assert.deepEqual(op.cleared,[one.id]);
  assert.ok(libraryCleared(f.store,one.id));assert.ok(!libraryCleared(f.store,two.id));assert.equal(f.store.jobs(b.id).length,b.jobs.length);
  assert.deepEqual(clear.execute(scope,next.token,'issues-delete-one'),op);assert.equal(clear.preview(scope).count,0);
  assert.throws(()=>clear.execute({channelId:one.channelId},next.token,'issues-delete-one'),/conflict/);
 }finally{f.close();}
});
test('Issues delete preview protects waiting requests, uncertain uploads and worker ownership',()=>{
 const f=contentFixture();try{
  const j=f.service.createBatch('issues-clear-protected').jobs[0]!;
  const queue=new AndroidQueue(f.store),clear=new LibraryClear(f.service,queue),scope={jobId:j.id} as ClearScope;
  j.state='WAITING';f.service.saveJob(j);assert.equal(clear.preview(scope).clearable,0);assert.match(clear.preview(scope).pending[0]!.reason!,/ผลการผลิต/);
  j.state='NEEDS_FIX';f.service.saveJob(j);const release=f.service.claimJobOperation(j.id);assert.equal(clear.preview(scope).clearable,0);release();
  const channel=f.store.channel(j.channelId)!;f.store.putChannel({...channel,revision:channel.revision+1,deviceId:'ISSUES01',publishingAccountId:'fixture.account'});queue.putDevice(0,{serial:'ISSUES01',name:'fixture phone',systemPort:8298,paused:true});queue.putBinding(0,{channelId:j.channelId,channelRevision:channel.revision+1,serial:'ISSUES01',accountId:'fixture.account',order:1,enabled:false,paused:true});
  const at=new Date().toISOString(),item=queue.enqueue({packageId:j.id,sourceHash:'a'.repeat(64),channelId:j.channelId,channelRevision:channel.revision+1,serial:'ISSUES01',accountId:'fixture.account',dailySetId:'fixture-issues',localDate:'2026-10-10',shopId:'1',itemId:j.product.itemId,videoSha256:'b'.repeat(64),freshnessAt:at,readyAt:at,rank:0},at);
  f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run('UNCERTAIN',JSON.stringify({...item,state:'UNCERTAIN'}),j.id);
  const p=clear.preview(scope);assert.equal(p.clearable,0);assert.match(p.pending[0]!.reason!,/โพสต์เดิม/);assert.ok(!libraryCleared(f.store,j.id));
 }finally{f.close();}
});
test('authenticated Issues deletion accepts job scope and removes the issue without deleting its audit row',async()=>{
 const f=contentFixture(),j=f.service.createBatch('issues-clear-api').jobs[0]!;j.state='NEEDS_FIX';j.error='fixture issue';f.service.saveJob(j);f.contentDb.close();
 const token='issues-api-fixture-token-'.repeat(3),headers={authorization:'Bearer '+token},api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5197'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  const url='/api/v1/content/library/clear-preview',payload={jobId:j.id};assert.equal((await api.inject({method:'POST',url,payload})).statusCode,401);
  const before=(await api.inject({url:'/api/v1/workspace/summary',headers})).json();assert.ok(before.issues.some((i:{id:string})=>i.id==='job:'+j.id));
  const preview=await api.inject({method:'POST',url,headers,payload});assert.equal(preview.statusCode,200,preview.body);assert.equal(preview.json().count,1);
  const command={scope:payload,token:preview.json().token},result=await api.inject({method:'POST',url:'/api/v1/content/library/clear',headers:{...headers,'idempotency-key':'issues-api-delete'},payload:command});assert.equal(result.statusCode,200,result.body);assert.deepEqual(result.json().cleared,[j.id]);
  const after=(await api.inject({url:'/api/v1/workspace/summary',headers})).json();assert.ok(!after.issues.some((i:{id:string})=>i.id==='job:'+j.id));
 }finally{await api.close();f.close();}
});
test('Issues API archives only evidenced closed holds and keeps unknown active holds',async()=>{
 const f=contentFixture(),[closed,unknown]=f.service.createBatch('issues-audited-api').jobs;assert.ok(closed&&unknown);
 for(const [index,j] of [closed,unknown].entries()){
  j.state=index?'BLOCKED':'FAILED';j.error='เก็บหลักฐานเดิม';f.service.saveJob(j);f.store.cache('production-recovery:job:'+j.id,j.id);
  f.store.cache('production-recovery:chain:'+j.id,{schemaVersion:1,id:j.id,sequence:index+1,rootJobId:j.id,activeJobId:j.id,jobIds:[j.id],policyRevision:1,maxRetries:1,failureLimit:3,retriesUsed:0,state:index?'active':'cancelled',holdReason:'ผลเดิมไม่ทราบ',reservation:null,issue:null,releaseAfter:null,createdAt:j.createdAt,updatedAt:j.updatedAt});
 }
 f.store.cache('permanent-failure:'+closed.channelId+':'+closed.product.shopId+':'+closed.product.itemId,{jobId:closed.id,source:'production',previousChainState:'active',at:closed.updatedAt});f.contentDb.close();
 const token='issues-audited-fixture-token-'.repeat(3),headers={authorization:'Bearer '+token},api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5197'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{const overview=await api.inject({url:'/api/v1/workspace/overview',headers});assert.equal(overview.statusCode,200);const issues=overview.json().issues as {id:string}[];assert(!issues.some(i=>i.id==='job:'+closed.id));assert(issues.some(i=>i.id==='job:'+unknown.id));
  const history=await api.inject({url:'/api/v1/content/issue-history?day=all&category=content&limit=50',headers});assert.equal(history.statusCode,200,history.body);assert(history.json().items.some((i:{id:string;closure:string})=>i.id==='job:'+closed.id&&i.closure==='operator'));
 }finally{await api.close();f.close();}
});
test('terminal failed production chain moves to history unless held by an active productionStop',async()=>{
 const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
 for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:presenter.id});
 const isolated=f.service.getJob(startDaily(f.service,'issues-terminal-failed').jobs[0]!.id),recovery=new ProductionRecovery(f.store,f.repos);
 recovery.admit(isolated);isolated.state='NEEDS_FIX';isolated.error='ไม่พบผลหลังลองครบ';f.service.saveJob(isolated);
 const res=recovery.reserveRetry(isolated,'video')!;recovery.attachRetry(isolated.id,isolated.id,res.commandId);recovery.failed(isolated,'ไม่พบผลหลังลองครบ','video');
 f.contentDb.close();
 const token='issues-terminal-fixture-token-'.repeat(3),headers={authorization:'Bearer '+token},api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5197'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  const overview=await api.inject({url:'/api/v1/workspace/overview',headers});assert.equal(overview.statusCode,200);
  assert(!overview.json().issues.some((i:{id:string})=>i.id==='job:'+isolated.id),'settled permanently failed job must not stay in open issues');
  const history=await api.inject({url:'/api/v1/content/issue-history?day=all&category=content&limit=50',headers});assert.equal(history.statusCode,200,history.body);
  const closed=history.json().items.find((i:{id:string})=>i.id==='job:'+isolated.id);
  assert.ok(closed);assert.equal(closed.outcome,'closed');assert.ok(closed.closedAt);assert.equal(closed.production?.retriesUsed,1);
 }finally{await api.close();f.close();}
});
