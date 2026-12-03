import test from 'node:test';
import assert from 'node:assert/strict';
import {libraryUploadFixture} from './library-upload-fixture.js';
import {libraryWorkspace} from '../src/content/library-workspace.js';
import {AndroidPublishingRuntime} from '../src/android/publisher.js';
import {workTotals} from '../src/content/work-queue-display.js';

test('uploading clips precede every READY rank before pagination without changing totals or filters',async()=>{
 const f=await libraryUploadFixture('http://127.0.0.1:5406');
 try{
  const active=f.q.item(f.ids[35]!)!;
  f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run('IN_PROGRESS',JSON.stringify({...active,state:'IN_PROGRESS',attemptId:'synthetic-active',rank:999}),active.packageId);
  const first=libraryWorkspace(f.store,f.root,{limit:1});
  assert.equal(first.rows[0]?.state,'IN_PROGRESS');
  assert.equal(first.summary.active,2);
  assert.equal(first.total,36);
  const second=libraryWorkspace(f.store,f.root,{limit:1,cursor:1});
  assert.equal(second.rows[0]?.packageId,active.packageId);
  assert.deepEqual(second.summary,first.summary);
  assert.equal(libraryWorkspace(f.store,f.root,{limit:1,cursor:2}).rows[0]?.packageId,f.ids[0]);
  assert.ok(libraryWorkspace(f.store,f.root,{state:'READY'}).rows.every(r=>r.state==='READY'));
  const filtered=libraryWorkspace(f.store,f.root,{channel:active.channelId,limit:1});
  assert.equal(filtered.rows[0]?.packageId,active.packageId);
  assert.equal(filtered.total,6);
 }finally{await f.close();}
});

test('requeue carries explicit interrupted-device resume intent, authentication and durable command idempotency',async()=>{
 const f=await libraryUploadFixture('http://127.0.0.1:5406');
 try{
  await f.api.ready();
  const calls:Array<[string,string|null,boolean]>=[];
  const original=AndroidPublishingRuntime.prototype.revalidate;
  // Isolate the API contract; actual source/media admission is exercised by inventory UI and queue tests.
  AndroidPublishingRuntime.prototype.revalidate=function(id,revision,_automatic,resumeInterrupted){calls.push([id,revision,resumeInterrupted===true]);return {packageId:id,state:'READY',resumedDevice:true,uploadEnabled:true} as ReturnType<typeof original>;};
  try{
   const item=f.q.item(f.ids[0]!)!,device=f.q.devices().find(d=>d.value.serial===item.serial)!;f.q.putDevice(device.revision,{...device.value,paused:false});
   const request={method:'POST' as const,url:'/api/v1/content/android/queue/'+f.ids[0]+'/revalidate',headers:{authorization:'Bearer '+f.token,'idempotency-key':'direct-requeue-fixture'},payload:{expectedUpdatedAt:item.updatedAt,resumeInterrupted:true}};
   assert.equal((await f.api.inject({...request,headers:{'idempotency-key':'unauthenticated'}})).statusCode,401);
   const response=await f.api.inject(request);
   assert.equal(response.statusCode,200,response.body);
   assert.equal(response.json().state,'READY');
   assert.equal(response.json().resumedDevice,true);
   assert.deepEqual((await f.api.inject(request)).json(),response.json());
   assert.equal(calls.length,1,'replayed command never re-admits');
   assert.deepEqual(calls[0],[f.ids[0],item.updatedAt,true]);
   assert.equal((await f.api.inject({...request,payload:{expectedUpdatedAt:null}})).statusCode,409);
   assert.equal((await f.api.inject({...request,headers:{...request.headers,'idempotency-key':'invalid-revision'},payload:{expectedUpdatedAt:'invalid'}})).statusCode,400);
  }finally{AndroidPublishingRuntime.prototype.revalidate=original;}
 }finally{await f.close();}
});

test('remove from upload queue suppresses only revision-fenced unsent work and is idempotent',async()=>{
 const f=await libraryUploadFixture('http://127.0.0.1:5406');
 try{
  await f.api.ready();
  const id=f.ids[0]!,item=f.q.item(id)!,auth={authorization:'Bearer '+f.token};
  const totalsBefore=workTotals(f.store);
  const request={method:'POST' as const,url:'/api/v1/content/android/queue/'+id+'/remove',headers:{...auth,'idempotency-key':'remove-queue-fixture'},payload:{expectedUpdatedAt:item.updatedAt}};
  assert.equal((await f.api.inject({...request,headers:{'idempotency-key':'unauthenticated-remove'}})).statusCode,401);
  const removed=await f.api.inject(request);assert.equal(removed.statusCode,200,removed.body);assert.equal(removed.json().state,'SUPPRESSED');
  assert.equal(f.q.item(id)?.state,'SUPPRESSED');assert.equal(f.q.suppressed(item.dailySetId,item.shopId+':'+item.itemId,item.channelId),true);
  const totalsAfter=workTotals(f.store);assert.equal(totalsAfter.uploadPending,totalsBefore.uploadPending-1,'suppressed work is no longer pending upload');assert.equal(totalsAfter.workPending,totalsBefore.workPending-1,'suppressed work is no longer pending overall');
  assert.deepEqual((await f.api.inject(request)).json(),removed.json(),'same command replays without changing evidence');
  assert.equal((await f.api.inject({...request,headers:{...auth,'idempotency-key':'remove-stale'},payload:{expectedUpdatedAt:'2026-10-18T00:00:00.000Z'}})).statusCode,409);
  const active=f.q.item(f.ids[2]!)!,uncertain=f.q.item(f.ids[4]!)!;
  for(const candidate of [active,uncertain]){const response=await f.api.inject({method:'POST',url:'/api/v1/content/android/queue/'+candidate.packageId+'/remove',headers:{...auth,'idempotency-key':'remove-'+candidate.packageId},payload:{expectedUpdatedAt:candidate.updatedAt}});assert.equal(response.statusCode,409);assert.match(response.json().error,/ยังไม่เริ่มส่ง/);assert.equal(f.q.item(candidate.packageId)?.state,candidate.state);}
 }finally{await f.close();}
});

test('bulk requeue previews every filtered page and confirms eligible rows idempotently with per-item results',async()=>{const f=await libraryUploadFixture('http://127.0.0.1:5406');try{await f.api.ready();const original=AndroidPublishingRuntime.prototype.revalidate,calls:string[]=[];AndroidPublishingRuntime.prototype.revalidate=function(id){calls.push(id);return {packageId:id,state:'READY',uploadEnabled:false} as ReturnType<typeof original>;};try{const auth={authorization:'Bearer '+f.token},filters={search:'',day:'all',bucket:'all'};const previewResponse=await f.api.inject({method:'POST',url:'/api/v1/content/android/queue/requeue-preview',headers:auth,payload:{filters}});assert.equal(previewResponse.statusCode,200,previewResponse.body);const preview=previewResponse.json();assert.ok(preview.total>25,'preview covers more than the visible page');assert.ok(preview.eligible.length>0);assert.equal(preview.eligible.length+preview.rejected.length,preview.total,'preview classifies every matching row across all pages');const request={method:'POST' as const,url:'/api/v1/content/android/queue/requeue-all',headers:{...auth,'idempotency-key':'bulk-requeue-fixture'},payload:{filters:preview.filters,token:preview.token,entries:preview.eligible,resumeDevices:false}};const first=await f.api.inject(request);assert.equal(first.statusCode,200,first.body);assert.equal(first.json().succeeded.length,preview.eligible.length);assert.equal(first.json().uploadEnabled,false);const count=calls.length;assert.deepEqual((await f.api.inject(request)).json(),first.json());assert.equal(calls.length,count,'replayed bulk command does not execute items twice');const stale={...request,headers:{...auth,'idempotency-key':'bulk-requeue-stale'},payload:{...request.payload,entries:preview.eligible.map((e:{packageId:string;expectedUpdatedAt:string|null},i:number)=>i?e:{...e,expectedUpdatedAt:'2026-10-16T00:00:00.000Z'})}};assert.equal((await f.api.inject(stale)).statusCode,409,'tampered preview token is rejected');}finally{AndroidPublishingRuntime.prototype.revalidate=original;}
 const auth={authorization:'Bearer '+f.token},failedItem=f.q.item(f.ids[3]!)!,at=new Date().toISOString();
 f.store.db.prepare('UPDATE android_queue SET state=?,json=? WHERE package_id=?').run('FAILED',JSON.stringify({...failedItem,state:'FAILED',error:'Account switch menu transition incomplete',updatedAt:at}),failedItem.packageId);
 f.store.cache('permanent-failure:'+failedItem.channelId+':'+failedItem.shopId+':'+failedItem.itemId,{jobId:failedItem.packageId,packageId:failedItem.packageId,channelId:failedItem.channelId,productId:failedItem.shopId+':'+failedItem.itemId,source:'upload',reason:'Account switch menu transition incomplete',at});
 f.store.db.prepare('INSERT OR REPLACE INTO android_suppressions VALUES(?,?,?,?)').run(failedItem.dailySetId,failedItem.shopId+':'+failedItem.itemId,failedItem.channelId,JSON.stringify({commandId:'failed-upload',at}));
 const failedPreview=(await f.api.inject({method:'POST',url:'/api/v1/content/android/queue/requeue-preview',headers:auth,payload:{filters:{search:'',day:'all',bucket:'all',state:'FAILED'}}})).json();
 assert.equal(failedPreview.total,1);assert.equal(failedPreview.eligible.length,1);assert.equal(failedPreview.eligible[0].packageId,failedItem.packageId);
 const peerPkg={...JSON.parse((f.store.db.prepare('SELECT json FROM packages WHERE id=?').get(failedItem.packageId) as {json:string}).json),id:'peer-published-pkg',jobId:'peer-published-job',lineage:{dailySetId:failedItem.dailySetId,sourceRoundId:'r',observationId:'o',dailyItemId:'d'}};
 f.store.putPackage(peerPkg);
 f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('peer-submitted',peerPkg.id,'submitted',JSON.stringify({packageId:peerPkg.id,accountId:failedItem.accountId,shopId:failedItem.shopId,itemId:failedItem.itemId,sentAt:at}));
 const fencedPreview=(await f.api.inject({method:'POST',url:'/api/v1/content/android/queue/requeue-preview',headers:auth,payload:{filters:{search:'',day:'all',bucket:'all',state:'FAILED'}}})).json();
 assert.equal(fencedPreview.eligible.length,0);assert.equal(fencedPreview.rejected.length,1);assert.match(fencedPreview.rejected[0].reason,/หลักฐานการส่ง/);
}finally{await f.close();}});
