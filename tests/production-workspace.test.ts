import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {productionWorkspace} from '../src/content/production-workspace.js';
import {startDaily} from '../src/content/daily.js';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha256} from '../src/content/copy-review.js';
test('needs-action summary and its filter include final failures without collapsing public states',()=>{
 const f=contentFixture();try{
  const path=join(f.root,'needs-action-presenter.bin');writeFileSync(path,'fixture');
  f.store.putAsset({id:'needs-action-presenter',role:'presenter',path,mime:'image/png',bytes:7,sha256:sha256('fixture'),jobId:null});
  for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:'needs-action-presenter'});
  const batch=startDaily(f.service,'needs-action-fixture'),recovery=new ProductionRecovery(f.store,f.repos),failed=batch.jobs[0]!,manual=batch.jobs[1]!;
  recovery.admit(failed);failed.state='NEEDS_FIX';failed.error='confirmed invalid caption';f.store.putJob(failed);recovery.failed(failed);
  manual.state='NEEDS_FIX';manual.error='needs review';f.store.putJob(manual);
  const before=f.store.db.prepare('SELECT * FROM meta_cache ORDER BY key').all(),all=productionWorkspace(f.service,{});
  assert.equal(all.summary.attention,2,'the card must count both final FAILED and ordinary ATTENTION jobs');
  assert.equal(all.statuses!.find(s=>s.id==='FAILED')!.count,1);
  assert.equal(all.statuses!.find(s=>s.id==='ATTENTION')!.count,1);
  assert.equal(all.statuses!.reduce((sum,s)=>sum+s.count,0),all.summary.total,'public status counts stay disjoint');
  const selected=productionWorkspace(f.service,{state:'ACTION_REQUIRED'});
  assert.equal(selected.total,2,'clicking the needs-action card must show every job counted by it');
  assert.deepEqual(new Set(selected.rows.map(r=>r.publicStatus)),new Set(['FAILED','ATTENTION']));
  assert.deepEqual(selected.summary,all.summary,'filtering rows does not change whole-scope card totals');
  const onlyFailed=productionWorkspace(f.service,{state:'FAILED'});assert.equal(onlyFailed.total,1);assert.equal(onlyFailed.rows[0]!.id,failed.id);
  const onlyManual=productionWorkspace(f.service,{state:'ATTENTION'});assert.equal(onlyManual.total,1);assert.equal(onlyManual.rows[0]!.id,manual.id);
  assert.equal(productionWorkspace(f.service,{state:'ACTIVE'}).rows.some(r=>r.id===failed.id),false);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM meta_cache ORDER BY key').all(),before,'projections must not resolve or mutate recovery incidents');
 }finally{f.close();}
});
test('production workspace paginates metadata and keeps whole-filter totals independent of state and page',()=>{const f=contentFixture();try{const p=join(f.root,'presenter.bin');writeFileSync(p,'fixture');f.store.putAsset({id:'pw-presenter',role:'presenter',path:p,mime:'image/png',bytes:7,sha256:sha256('fixture'),jobId:null});for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:'pw-presenter'});const batch=startDaily(f.service,'pw-fixture'),job=batch.jobs[0]!;job.state='NEEDS_FIX';job.error='fixture';f.store.putJob(job);f.store.jobs=()=>{throw Error('Production projection hydrated full batch Prompt snapshots');};const result=productionWorkspace(f.service,{});assert.equal(result.summaryScope,'ตามตัวกรอง · รวมทุกหน้า');assert.equal(result.rows.length,25);assert.equal(result.total,60);assert.equal(result.summary.total,60);assert.equal(result.summary.attention,1);assert.equal(result.flow.length,8);assert.ok(!JSON.stringify(result).includes('CHARACTER IDENTITY'));const attention=productionWorkspace(f.service,{state:'attention'});assert.equal(attention.rows.length,1);assert.deepEqual(attention.summary,result.summary);const next=productionWorkspace(f.service,{cursor:25});assert.equal(next.rows.length,25);assert.equal(next.rows.some(r=>result.rows.some(a=>a.id===r.id)),false);const snap=f.store.db.prepare('SELECT * FROM meta_cache ORDER BY key').all();productionWorkspace(f.service,{});assert.deepEqual(f.store.db.prepare('SELECT * FROM meta_cache ORDER BY key').all(),snap);}finally{f.close();}});

import {registerVideo} from '../src/content/media.js';
import {setChannelControl} from '../src/content/lifecycle.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {productionPublicStatus,productionStatusFilterMatches} from '../src/content/production-status.js';
import type {ContentPackage} from '../src/content/contracts.js';

test('public production statuses are disjoint and use claims, committed releases, retry chains and visibility',async()=>{
 const f=contentFixture();try{
  const presenter=join(f.root,'public-presenter.bin');writeFileSync(presenter,'fixture');f.store.putAsset({id:'public-presenter',role:'presenter',path:presenter,mime:'image/png',bytes:7,sha256:sha256('fixture'),jobId:null});for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:'public-presenter',revision:c.revision+1});
  const batch=startDaily(f.service,'public-states'),jobs=batch.jobs.filter(j=>j.channelId==='channel-01'),states=['PREPARING','PREPARING','DEFERRED','APPROVED','NEEDS_REVIEW','APPROVED','NEEDS_FIX'] as const;
  for(const [i,state]of states.entries()){const j=jobs[i]!;j.state=state;j.error=i===2?'คำขอเดิมยังไม่ทราบผล':i===6?'เชื่อมต่อล้มเหลวก่อนส่ง':null;f.store.putJob(j);}
  const released=jobs[5]!,video=join(f.root,'released.mp4');writeFileSync(video,'synthetic-video');const asset=await registerVideo(f.root,f.store,video,released.id);released.videoAssetId=asset.id;released.technical={technicalPass:true,sha256:asset.sha256};f.store.putJob(released);
  const pkg:ContentPackage={schemaVersion:1,id:released.id,jobId:released.id,batchId:batch.id,channelId:released.channelId,revision:released.revision,localDate:batch.localDate,platform:'shopee_video',publicationKey:'public-release',video:{file:'video.mp4',sha256:asset.sha256,duration:10},product:{shopId:released.product.shopId,itemId:released.product.itemId,title:released.product.title,url:released.product.productUrl},caption:'synthetic',release:{kind:'automatic',at:released.updatedAt},target:{deviceId:null,accountId:null},status:'READY'};f.store.putPackage(pkg);
  f.store.cache('production-queue-state',{lastDeviceId:null,turns:{},claims:[{jobId:jobs[0]!.id,deviceId:'synthetic',channelId:'channel-01',productKey:'synthetic',batchId:batch.id,turnId:'synthetic',settingsRevision:1,counted:false,createdAt:jobs[0]!.createdAt}]});
  const recovery=new ProductionRecovery(f.store);recovery.admit(jobs[6]!);recovery.reserveRetry(jobs[6]!,'video');setChannelControl(f.store,'channel-03',0,'ARCHIVED');const hidden=batch.jobs.find(j=>j.channelId==='channel-02')!;f.store.cache('workspace-reset-hidden:'+hidden.id,{hidden:true});
  const before=f.store.db.prepare('SELECT * FROM meta_cache ORDER BY key').all(),result=productionWorkspace(f.service,{limit:50});assert.equal(result.total,39);assert.ok(!result.channels.some(c=>c.id==='channel-03'));assert.ok(!result.rows.some(r=>r.id===hidden.id));
  const expected=['PRODUCING','QUEUED','ATTENTION','CHECKING','CHECKING','SENT_TO_LIBRARY','QUEUED'];for(const [i,status]of expected.entries())assert.equal(result.rows.find(r=>r.id===jobs[i]!.id)?.publicStatus,status);
  assert.equal(result.summary.completed,1);assert.equal(result.summary.attention,1);assert.equal(result.summary.active,3);assert.equal(result.statuses!.reduce((n,x)=>n+x.count,0),result.summary.total);
  for(const option of result.statuses!){const filtered=productionWorkspace(f.service,{state:option.id,limit:50});assert.equal(filtered.total,option.count);assert.deepEqual(filtered.summary,result.summary);assert.ok(filtered.rows.every(r=>r.publicStatus===option.id));}
  assert.equal(productionWorkspace(f.service,{state:'ACTIVE'}).total,3);assert.equal(productionWorkspace(f.service,{state:'completed'}).total,1);assert.equal(productionWorkspace(f.service,{state:'NEEDS_FIX'}).total,1);
  assert.equal(productionWorkspace(f.service,{day:batch.localDate}).total,39);const previous=productionWorkspace(f.service,{day:'previous'});assert.equal(previous.total,3,'active work stays visible even when its batch date is outside the selected range');assert.match(previous.summaryScope,/กำลังดำเนินการนอกช่วงวันที่/);assert.throws(()=>productionWorkspace(f.service,{day:'2026-99-99'}));assert.deepEqual(f.store.db.prepare('SELECT * FROM meta_cache ORDER BY key').all(),before);
  f.store.putPackage({...pkg,product:{...pkg.product,itemId:'foreign'}});assert.equal(productionWorkspace(f.service,{state:'SENT_TO_LIBRARY'}).total,0,'mismatched immutable release cannot claim library success');
 }finally{f.close();}
});
test('retry reservations do not mask actual Meta sends and legacy aggregates use public categories',()=>{
 assert.equal(productionPublicStatus({state:'APPROVED'},{released:true,retryPending:true}),'CHECKING');assert.equal(productionPublicStatus({state:'NEEDS_REVIEW'},{failureFinal:true}),'FAILED');assert.equal(productionPublicStatus({state:'NEEDS_FIX',error:'retrying'},{retryPending:true,activeClaim:true}),'PRODUCING');assert.equal(productionPublicStatus({state:'WAITING'},{retryPending:true}),'WAITING_META');assert.equal(productionPublicStatus({state:'DEFERRED',error:'unknown'},{retryPending:true}),'ATTENTION');assert.equal(productionStatusFilterMatches('QUEUED','queued'),true);assert.equal(productionStatusFilterMatches('ATTENTION','ACTIVE'),false);assert.equal(productionStatusFilterMatches('CHECKING','COMPLETED'),false);
});

test('scheduled original-result checks stay waiting until exhausted and cannot borrow another request identity',()=>{
 const f=contentFixture();try{const batch=f.service.createBatch('scheduled-result'),job=batch.jobs.at(-1)!,at=new Date().toISOString();f.store.putBatch({...f.store.batch(batch.id)!,localDate:'2026-10-22'});job.state='DEFERRED';job.error='รอตรวจคำขอเดิมอัตโนมัติ';job.operationId='scheduled-original';job.checkpoint={sendAttempted:true};job.submissions=1;f.store.putJob(job);const request={id:job.operationId,jobId:job.id,stage:job.stage,attempt:1,status:'WAITING' as const,promptHash:'fixture',checkpoint:job.checkpoint,createdAt:at,updatedAt:at,recovery:{checks:1,exhausted:false,manual:false,scope:'job' as const,reason:job.error,nextCheckAt:new Date(Date.now()+600000).toISOString()}};f.store.putRequest(request);
 const before=structuredClone(f.store.request(request.id)),waiting=productionWorkspace(f.service,{state:'WAITING_META'});assert.equal(waiting.total,1);assert.equal(waiting.rows[0]!.publicStatus,'WAITING_META');assert.equal(waiting.summary.attention,0);assert.equal(waiting.summary.active,1);assert.equal(productionWorkspace(f.service,{state:'ATTENTION'}).total,0);assert.deepEqual(f.store.request(request.id),before,'status reads never mutate an original request');
 const currentDay=productionWorkspace(f.service,{dateFrom:'2026-10-23',dateTo:'2026-10-23'},'2026-10-23T07:00:00.000Z');assert.equal(currentDay.total,1,'an active previous-day Meta wait must remain visible through the current-day filter');assert.equal(currentDay.rows[0]!.id,job.id);assert.match(currentDay.summaryScope,/กำลังดำเนินการนอกช่วงวันที่/);
 f.store.putRequest({...request,recovery:{...request.recovery,exhausted:true,nextCheckAt:null}});assert.equal(productionWorkspace(f.service,{state:'ATTENTION'}).total,1);assert.equal(productionWorkspace(f.service,{state:'WAITING_META'}).total,0);
 f.store.putRequest({...request,jobId:'foreign-job'});assert.equal(productionWorkspace(f.service,{state:'ATTENTION'}).total,1,'mismatched original identity still requires review');
 }finally{f.close();}
});
