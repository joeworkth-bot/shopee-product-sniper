import test from 'node:test';
import assert from 'node:assert/strict';
import {libraryUploadFixture} from './library-upload-fixture.js';
import {libraryWorkspace,libraryWorkspaceQuery} from '../src/content/library-workspace.js';
import {productionWorkspace,productionWorkspaceQuery} from '../src/content/production-workspace.js';
import {bangkokToday} from '../ui/src/display-time.js';

test('both worklists filter inclusive calendar boundaries with unchanged totals across status filters',async()=>{
 const f=await libraryUploadFixture('http://127.0.0.1:5371');
 try{
  const batch=f.store.batch(f.service.getJob(f.ids[0]!).batchId)!;
  for(const [index,date] of ['2026-10-14','2026-10-15','2026-10-20','2026-10-21'].entries()){
   const id=f.ids[index]!,job=f.service.getJob(id),copy={...batch,id:'calendar-'+index,localDate:date};
   f.store.putBatch(copy);
   f.store.db.prepare("UPDATE jobs SET batch_id=?,json=json_set(json,'$.batchId',?) WHERE id=?").run(copy.id,copy.id,id);
   f.store.db.prepare("UPDATE android_queue SET json=json_set(json,'$.localDate',?) WHERE package_id=?").run(date,id);
  }
  // The remaining original fixture batch is outside the requested range.
  f.store.putBatch({...batch,localDate:'2026-10-25'});
  for(const id of f.ids.slice(4))f.store.db.prepare("UPDATE android_queue SET json=json_set(json,'$.localDate','2026-10-25') WHERE package_id=?").run(id);
  const range={dateFrom:'2026-10-15',dateTo:'2026-10-20'},before=f.store.db.prepare('SELECT total_changes() AS n').get();
  const library=libraryWorkspace(f.store,f.root,range),production=productionWorkspace(f.service,range);
  assert.deepEqual(library.rows.map(r=>r.jobId).sort(),[f.ids[1],f.ids[2]].sort());
  assert.deepEqual(production.rows.map(r=>r.id).sort(),[f.ids[1],f.ids[2]].sort());
  assert.equal(library.summary.received,2);assert.equal(production.summary.total,2);
  assert.deepEqual(libraryWorkspace(f.store,f.root,{...range,state:'SENT'}).summary,library.summary);
  assert.deepEqual(productionWorkspace(f.service,{...range,state:'ACTION_REQUIRED'}).summary,production.summary);
  assert.equal(libraryWorkspace(f.store,f.root,{day:'2026-10-15'}).total,1);
  assert.equal(libraryWorkspace(f.store,f.root,{dateFrom:'2026-10-20',dateTo:'2026-10-20'}).total,1);
  assert.equal(productionWorkspace(f.service,{dateFrom:'2026-10-20',dateTo:'2026-10-20'}).total,1);
  for(const query of [{dateFrom:'2026-10-20'},{dateTo:'2026-10-20'},{dateFrom:'2026-10-20',dateTo:'2026-10-15'}]){
   assert.throws(()=>libraryWorkspace(f.store,f.root,query),/Invalid date range/);
   assert.throws(()=>productionWorkspace(f.service,query),/Invalid date range/);
  }
  for(const schema of [libraryWorkspaceQuery,productionWorkspaceQuery])assert.equal(schema.safeParse({dateFrom:'2026-02-30',dateTo:'2026-03-01'}).success,false);
  assert.deepEqual(f.store.db.prepare('SELECT total_changes() AS n').get(),before,'calendar reads must not write business data');
 }finally{await f.close();}
});

test('calendar defaults use the Bangkok day across UTC midnight and year boundaries',()=>{
 assert.equal(bangkokToday(new Date('2026-10-19T17:00:00Z')),'2026-10-20');
 assert.equal(bangkokToday(new Date('2026-10-19T16:59:59Z')),'2026-10-19');
 assert.equal(bangkokToday(new Date('2026-12-31T17:00:00Z')),'2027-01-01');
});
