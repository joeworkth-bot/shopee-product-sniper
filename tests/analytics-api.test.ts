import {appendAnalyticsEvent} from '../src/analytics/events.js';
import {AnalyticsService} from '../src/analytics/service.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiServer } from '../src/api/server.js';
import { contentFixture, fixtureProduct } from './content-fixtures.js';
import Database from 'better-sqlite3';
import { join } from 'node:path';

test('daily analytics counts distinct retained submissions at Bangkok midnight and exposes the same exact rows', async () => {
  const f = contentFixture(), token = 'analytics-fixture-'.repeat(4);
  const api = createApiServer({ db:f.db, repos:f.repos, token, allowedOrigins:[], workspace:{store:f.store,service:f.service}, commands:{scan:()=>{throw Error('read must not scan');},pause:()=>'',resume:()=>''} });
  const receipt = (id:string, packageId:string, sentAt:string) => f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(id,packageId,'submitted',JSON.stringify({packageId,sentAt,channelId:'archived-channel',serial:'original-device',accountId:'a',shopId:'1',itemId:'001',status:'SENT'}));
  receipt('before','p-before','2026-10-17T16:59:59.999Z');
  receipt('start','p-start','2026-10-17T17:00:00.000Z');
  receipt('duplicate','p-start','2026-10-17T17:00:00.000Z');
  receipt('end','p-end','2026-10-18T16:59:59.999Z');
  receipt('next','p-next','2026-10-18T17:00:00.000Z');
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('published','published-only','published',JSON.stringify({verifiedAt:'2026-10-18T01:00:00Z'}));
  const get = (url:string) => api.inject({url,headers:{authorization:'Bearer '+token}});
  const before = f.store.db.prepare('SELECT total_changes() n').get();
  try {
    assert.equal((await api.inject({url:'/api/v1/analytics/overview'})).statusCode,401);
    const response = await get('/api/v1/analytics/overview?period=custom&from=2026-10-18&to=2026-10-18');
    assert.equal(response.statusCode,200,response.body);
    const report = response.json();
    assert.equal(report.metrics.submitted.value,2);
    assert.equal(report.descriptor.timeZone,'Asia/Bangkok');
    const detail = await get('/api/v1/analytics/submissions?report='+report.id+'&limit=1');
    assert.equal(detail.statusCode,200,detail.body);
    assert.equal(detail.json().total,2);
    assert.equal(detail.json().items.length,1);
    const next = await get('/api/v1/analytics/submissions?report='+report.id+'&limit=1&offset=1');
    assert.deepEqual([detail.json().items[0].packageId,next.json().items[0].packageId].sort(),['p-end','p-start']);
    assert.equal(detail.json().items[0].serial,'original-device');
    assert.deepEqual(f.store.db.prepare('SELECT total_changes() n').get(),before,'reporting performs no business writes');
  } finally { await api.close(); f.close(); }
});

test('report details reject insert/update/delete on either connection, invalid dates and unsupported filters; missing sources stay unknown', async () => {
  const f=contentFixture(),token='analytics-fixture-'.repeat(4);
  const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  const external=new Database(join(f.root,'state','content.sqlite'));
  const get=(url:string)=>api.inject({url,headers:{authorization:'Bearer '+token}});
  try {
    for(const suffix of ['?period=custom&from=2026-02-30&to=2026-03-01','?period=custom&from=2026-10-19&to=2026-10-18','?period=today&channel=unknown','?period=custom&from=2999-01-01&to=2999-01-01'])
      assert.equal((await get('/api/v1/analytics/overview'+suffix)).statusCode,400,suffix);
    for(const db of [f.store.db,external]) {
      for(const sql of ["INSERT INTO publication_receipts VALUES('mutation','p','uncertain','{}')","UPDATE publication_receipts SET json='{\"attemptId\":\"changed\"}' WHERE id='mutation'","DELETE FROM publication_receipts WHERE id='mutation'"]) {
        const report=(await get('/api/v1/analytics/overview')).json();
        db.exec(sql);
        const detail=await get('/api/v1/analytics/submissions?report='+report.id);
        assert.equal(detail.statusCode,409,sql);
        assert.equal(detail.json().error,'report-source-changed');
        assert.equal((await get('/api/v1/analytics/publications?report='+report.id)).statusCode,409,'publication detail also rejects relevant source mutations');
      }
    }
    f.store.db.exec('ALTER TABLE publication_receipts RENAME TO receipt_source_unavailable');
    const partial=(await get('/api/v1/analytics/overview')).json();
    assert.equal(partial.metrics.submitted.value,null);
    assert.equal(partial.metrics.submitted.coverage,'unavailable');
    assert.equal(partial.metrics.published.value,null);assert.equal((await get('/api/v1/analytics/publications?report='+partial.id)).statusCode,503);
    assert.equal(typeof partial.metrics.discovered.value,'number');
    assert.equal((await get('/api/v1/analytics/submissions?report='+partial.id)).statusCode,503);
  } finally {external.close();await api.close();f.close();}
});

test('overview retains released history and qualifies first-seen products separately from probe and repeat observations', async () => {
  const f=contentFixture(),token='analytics-fixture-'.repeat(4);
  const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  fixtureProduct(f.repos,'21','2026-10-18T01:00:00Z');
  const old=fixtureProduct(f.repos,'22','2026-10-17T01:00:00Z');
  f.repos.rounds.create({...f.repos.rounds.get('r')!,roundId:'repeat'});
  f.repos.observations.insert({...old,observationId:'repeat-old',roundId:'repeat',observedAt:'2026-10-18T03:00:00Z'});
  f.repos.rounds.create({...f.repos.rounds.get('r')!,roundId:'probe',purpose:'probe'});
  f.repos.observations.insert({...old,observationId:'probe-new',roundId:'probe',itemId:'999',observedAt:'2026-10-18T03:00:00Z'});
  f.store.db.prepare('INSERT INTO batches VALUES(?,?,?)').run('b','d','{}');
  for(const [id,status] of [['released','READY'],['retained-history','SUPERSEDED']]) {
    f.store.db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)').run(id,'b','c','1:'+id,1,'APPROVED',JSON.stringify({videoAssetId:id,technical:{technicalPass:true,sha256:'a'.repeat(64)}}));
    f.store.db.prepare('INSERT INTO assets VALUES(?,?)').run(id,JSON.stringify({role:'video',mime:'video/mp4',jobId:id,sha256:'a'.repeat(64)}));
    f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run(id,id,JSON.stringify({id,jobId:id,revision:1,channelId:'c',product:{shopId:'1',itemId:id},video:{sha256:'a'.repeat(64)},release:{at:'2026-10-18T01:00:00Z',kind:'automatic'},status}));
  }
  try {
    const response=await api.inject({url:'/api/v1/analytics/overview?period=custom&from=2026-10-18&to=2026-10-18',headers:{authorization:'Bearer '+token}});
    assert.equal(response.statusCode,200,response.body);
    const report=response.json();
    assert.equal(report.metrics.released.value,2,'superseded state does not erase release evidence');
    assert.equal(report.metrics.discovered.value,1,'new-to-system is not another observation or a probe');
    assert.equal(report.metrics.submitted.value,0,'available empty retained scope has a known count');
    assert.equal(report.metrics.discovered.coverage,'partial','no audit certifies all historical scans');
    assert.deepEqual(report.days,[{day:'2026-10-18',submitted:null,released:2}]);
    const before=f.contentDb.prepare('SELECT total_changes() n').get(),collectorBefore=f.db.prepare('SELECT total_changes() n').get(),headers={authorization:'Bearer '+token};
    const release1=(await api.inject({url:'/api/v1/analytics/releases?report='+report.id+'&limit=1',headers})).json(),release2=(await api.inject({url:'/api/v1/analytics/releases?report='+report.id+'&offset=1&limit=1',headers})).json();assert.equal(release1.total,report.metrics.released.value);assert.equal(release1.items.length,1);assert.equal(release1.nextOffset,1);assert.equal(release2.nextOffset,null);assert.deepEqual(new Set([release1.items[0].id,release2.items[0].id]),new Set(['released','retained-history']));assert.equal(release1.items[0].channelId,'c');
    const discoveries=(await api.inject({url:'/api/v1/analytics/discoveries?report='+report.id,headers})).json();assert.equal(discoveries.total,report.metrics.discovered.value);assert.equal(discoveries.items.length,1);assert.equal(discoveries.items[0].itemId,'21');assert.equal(discoveries.items[0].roundId,'r');assert.ok(!JSON.stringify(discoveries).includes('productUrl'));assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),collectorBefore);

    const other=new Database((f.contentDb.pragma('database_list') as Array<{file:string}>)[0]!.file);try{other.prepare("UPDATE jobs SET json=json_set(json,'$.technical.technicalPass',0) WHERE id='released'").run();}finally{other.close();}
    const invalid=await api.inject({url:'/api/v1/analytics/overview?period=custom&from=2026-10-18&to=2026-10-18',headers:{authorization:'Bearer '+token}});
    assert.equal(invalid.json().metrics.released.value,1,'missing technical pass cannot count as release');
    assert.equal((await api.inject({url:'/api/v1/analytics/releases?report='+report.id,headers:{authorization:'Bearer '+token}})).statusCode,409,'updated release proof invalidates old drawer');
    f.store.db.prepare("UPDATE assets SET json=json_set(json,'$.jobId','another-job') WHERE id='retained-history'").run();
    const wrongOwner=await api.inject({url:'/api/v1/analytics/overview?period=custom&from=2026-10-18&to=2026-10-18',headers:{authorization:'Bearer '+token}});
    assert.equal(wrongOwner.json().metrics.released.value,0,'another job video cannot count');
  } finally {await api.close();f.close();}
});


test('receipt detail survives unrelated worker cache and health writes but rejects relevant receipt mutation',async()=>{
 const f=contentFixture(),token='snapshot-family-'.repeat(3),at=new Date().toISOString();
 f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('stable','stable','submitted',JSON.stringify({packageId:'stable',sentAt:at}));
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{const report=(await api.inject({url:'/api/v1/analytics/overview?period=all',headers})).json();f.store.cache('unrelated-worker-cache',{revision:2});f.contentDb.prepare('INSERT INTO analytics_health_samples VALUES(?,?,?)').run('irrelevant',at,'{}');
  const detail=await api.inject({url:'/api/v1/analytics/submissions?report='+report.id,headers});assert.equal(detail.statusCode,200,detail.body);assert.equal(detail.json().total,1);
  f.contentDb.prepare("UPDATE publication_receipts SET json=json_set(json,'$.serial','changed') WHERE id='stable'").run();assert.equal((await api.inject({url:'/api/v1/analytics/submissions?report='+report.id,headers})).statusCode,409);
 }finally{await api.close();f.close();}
});


test('published proof uses verification day independently of submitted ACK, with exact paginated filtered evidence',async()=>{
 const f=contentFixture(),token='analytics-publications-'.repeat(3),insert=f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)');
 const proof=(id:string,pkg:string,at:string,extra:Record<string,unknown>={})=>insert.run(id,pkg,'published',JSON.stringify({packageId:pkg,verifiedAt:at,postId:'post-'+pkg,channelId:'old-channel',accountId:'old-account',shopId:'001',itemId:'0002',evidence:['C:/private/evidence.png'],...extra}));
 proof('before','before','2026-10-17T16:59:59.999Z');proof('start','both','2026-10-17T17:00:00.000Z');proof('duplicate','both','2026-10-17T17:00:00.000Z');proof('end','only-published','2026-10-18T16:59:59.999Z');proof('after','after','2026-10-18T17:00:00.000Z');
 proof('conflict-a','conflict','2026-10-18T01:00:00.000Z');proof('conflict-b','conflict','2026-10-18T01:00:00.000Z',{postId:'different'});proof('missing-post','missing','2026-10-18T01:00:00.000Z',{postId:''});proof('wrong-package','wrong','2026-10-18T01:00:00.000Z',{packageId:'mismatch'});
 proof('empty-package','','2026-10-18T01:00:00.000Z');
 proof('malformed-valid-sibling','broken','2026-10-18T01:00:00.000Z');insert.run('malformed','broken','published','{');
 for(const id of ['both','only-submitted'])insert.run('sent-'+id,id,'submitted',JSON.stringify({packageId:id,sentAt:'2026-10-18T01:00:00.000Z',serial:'original-phone'}));
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token},get=(url:string)=>api.inject({url,headers});
 try{
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),response=await get('/api/v1/analytics/overview?period=custom&from=2026-10-18&to=2026-10-18');assert.equal(response.statusCode,200,response.body);const report=response.json();
  assert.equal(report.metrics.published.value,2);assert.equal(report.metrics.submitted.value,2);
  assert.ok(report.metrics.published.excludedRows>=3);
  assert.equal((await api.inject({url:'/api/v1/analytics/publications?report='+report.id})).statusCode,401);
  const first=await get('/api/v1/analytics/publications?report='+report.id+'&limit=1'),second=await get('/api/v1/analytics/publications?report='+report.id+'&offset=1&limit=1');
  assert.equal(first.statusCode,200,first.body);assert.equal(first.json().total,2);assert.equal(first.json().nextOffset,1);assert.equal(second.json().nextOffset,null);
  assert.deepEqual([first.json().items[0].packageId,second.json().items[0].packageId],['only-published','both']);
  assert.equal(second.json().items[0].verifiedAt,'2026-10-17T17:00:00.000Z');assert.equal(second.json().items[0].serial,null);assert.equal(second.json().items[0].postId,'post-both');assert.equal(second.json().items[0].shopId,'001');assert.doesNotMatch(first.body,/private|evidence|sentAt/);
  const filtered=(await get('/api/v1/analytics/uploads?period=custom&from=2026-10-18&to=2026-10-18&channelId=old-channel&serial=~missing')).json();assert.equal(filtered.output.metrics.published.value,2);assert.equal(filtered.output.metrics.submitted.value,0);
  assert.equal((await get('/api/v1/analytics/publications?report='+filtered.output.id)).json().total,2);
  assert.equal((await get('/api/v1/analytics/uploads?period=all&serial=current-phone')).json().output.metrics.published.value,0);
  assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
  insert.run('late-proof','late','published',JSON.stringify({packageId:'late',verifiedAt:'2026-10-18T01:00:00.000Z',postId:'late'}));assert.equal((await get('/api/v1/analytics/publications?report='+report.id)).statusCode,409);
 }finally{await api.close();f.close();}
});


test('publication detail expires, excludes future proof and validates bounded pagination',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-20T10:00:00.000Z')});
 const f=contentFixture(),token='analytics-publication-ttl-'.repeat(3);f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('future','future','published',JSON.stringify({packageId:'future',verifiedAt:'2026-10-20T10:01:00.000Z',postId:'future'}));
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token},get=(url:string)=>api.inject({url,headers});
 try{
  const report=(await get('/api/v1/analytics/overview')).json();assert.equal(report.metrics.published.value,0);
  const detail='/api/v1/analytics/publications?report='+report.id;assert.equal((await get(detail)).json().total,0);
  assert.equal((await get(detail+'&limit=101')).statusCode,400);assert.equal((await get(detail+'&offset=-1')).statusCode,400);assert.equal((await get(detail+'&unexpected=1')).statusCode,400);
  t.mock.timers.tick(600001);assert.equal((await get(detail)).statusCode,409);assert.equal((await get('/api/v1/analytics/overview')).json().metrics.published.value,1);
 }finally{await api.close();f.close();}
});

test('discovery contributors deduplicate tied witnesses, retain full identity and invalidate after source updates',async()=>{
 const f=contentFixture(),token='evidence-contributors-'.repeat(3),at=new Date().toISOString(),base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;
 f.repos.rounds.create({...round,roundId:'same-time-witness',slot:'same-time-witness'});f.repos.observations.insert({...base,observationId:'a-first-witness',roundId:'same-time-witness',observedAt:base.observedAt});f.repos.rounds.create({...round,roundId:'other-shop',slot:'other-shop'});f.repos.observations.insert({...base,observationId:'other-shop-1',roundId:'other-shop',shopId:'2',observedAt:at});
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{const report=(await api.inject({url:'/api/v1/analytics/overview?period=all',headers})).json(),response=await api.inject({url:'/api/v1/analytics/discoveries?report='+report.id+'&limit=100',headers});assert.equal(response.statusCode,200,response.body);const r=response.json();assert.equal(r.total,21);assert.equal(r.items.filter((i:{itemId:string})=>i.itemId==='1').length,2);assert.equal(r.items.find((i:{shopId:string;itemId:string})=>i.shopId==='1'&&i.itemId==='1').id,'a-first-witness');assert.equal((await api.inject({url:'/api/v1/analytics/discoveries?report='+report.id+'&serial=phone',headers})).statusCode,400);assert.equal((await api.inject({url:'/api/v1/analytics/discoveries?report='+report.id})).statusCode,401);
  f.db.prepare('UPDATE observations SET title=? WHERE observation_id=?').run('changed source','r-1');assert.equal((await api.inject({url:'/api/v1/analytics/discoveries?report='+report.id,headers})).statusCode,409);f.db.exec('ALTER TABLE observations RENAME TO missing_source');const missing=(await api.inject({url:'/api/v1/analytics/overview?period=all',headers})).json();assert.equal(missing.metrics.discovered.value,null);assert.equal((await api.inject({url:'/api/v1/analytics/discoveries?report='+missing.id,headers})).statusCode,503);
 }finally{await api.close();f.close();}
});

test('new evidence tokens expire and unavailable release source never becomes known zero',()=>{
 const f=contentFixture();try{
  let now=Date.now();const service=new AnalyticsService(f.db,f.contentDb,()=>new Date(now)),r=service.overview({period:'all'});assert.equal(service.evidence(r.id,'discoveries',0,50).total,20);now+=600001;assert.throws(()=>service.evidence(r.id,'discoveries',0,50),/report-expired/);f.contentDb.exec('ALTER TABLE packages RENAME TO missing_packages');const missing=service.overview({period:'all'});assert.equal(missing.metrics.released.value,null);assert.throws(()=>service.evidence(missing.id,'releases',0,50),/report-source-unavailable/);
 }finally{f.close();}
});


test('daily and rolling weekly summaries expose truthful source statements and frozen query metadata',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-21T03:00:00Z')});const f=contentFixture(),token='daily-summary-test-'.repeat(3),insert=f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)');
 for(const [id,at] of [['today-a','2026-10-20T17:00:00.000Z'],['today-b','2026-10-21T02:00:00.000Z'],['old','2026-10-19T16:59:00.000Z']] as const)insert.run(id,id,'submitted',JSON.stringify({packageId:id,sentAt:at,channelId:'old-channel'}));
 for(const [id,result] of [['success','succeeded'],['failed-a','failed'],['failed-b','failed'],['pending',null],['cancelled','cancelled']] as const){appendAnalyticsEvent(f.contentDb,id+'-summary-admit','production.admitted','production',id,id,{},'2026-10-21T01:00:00Z');if(result)appendAnalyticsEvent(f.contentDb,id+'-summary-result','production.'+result,'production',id,id,{},'2026-10-21T02:00:00Z');}
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{
  const before=[f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()];assert.equal((await api.inject({url:'/api/v1/analytics/summary?period=today'})).statusCode,401);
  const today=await api.inject({url:'/api/v1/analytics/summary?period=today',headers});assert.equal(today.statusCode,200,today.body);const daily=today.json();assert.match(daily.label,/รายวัน/);assert.match(daily.reason,/ยังไม่จบวัน/);assert.equal(daily.descriptor.from,'2026-10-21');assert.equal(daily.statements.find((s:{metric:string})=>s.metric==='U01').value,2);assert.equal(daily.statements.find((s:{metric:string})=>s.metric==='C01').value,null);assert.equal(daily.statements.find((s:{metric:string})=>s.metric==='P05').denominator,3);assert.equal(daily.statements.find((s:{metric:string})=>s.metric==='P05').numerator,1);assert.ok(Math.abs(daily.statements.find((s:{metric:string})=>s.metric==='P05').value-100/3)<0.00001);assert.match(daily.statements.find((s:{metric:string})=>s.metric==='P05').reason,/ค้าง 1 \/ ยกเลิก 1/);
  const weekly=(await api.inject({url:'/api/v1/analytics/summary?period=7d',headers})).json();assert.match(weekly.label,/7 วันย้อนหลัง/);assert.equal(weekly.descriptor.from,'2026-10-15');assert.equal(weekly.statements.find((s:{metric:string})=>s.metric==='U01').value,3);assert.equal(weekly.statements.find((s:{metric:string})=>s.metric==='U01').source.href,'#analytics/uploads?period=custom&from=2026-10-15&to=2026-10-21');assert.ok(weekly.statements.every((s:{source:{metric:string};metric:string})=>s.source.metric===s.metric));const absent=new AnalyticsService(f.db,undefined).summary({period:'today'});assert.equal(absent.statements.find(s=>s.metric==='U01')!.value,null);assert.equal(absent.statements.find(s=>s.metric==='P05')!.denominator,null);assert.equal(absent.statements.find(s=>s.metric==='C01')!.coverage,'unavailable');assert.equal(absent.statements.find(s=>s.metric==='S01')!.value,20);assert.equal((await api.inject({url:'/api/v1/analytics/summary?period=7d&serial=PHONE',headers})).statusCode,400);assert.deepEqual([f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],before);
 }finally{await api.close();f.close();}
});


test('trend preserves unproven gaps even after generic ledger capture instead of filling absent history',()=>{
 const f=contentFixture(),now='2026-10-21T03:00:00.000Z';try{
  f.contentDb.prepare("UPDATE analytics_capture SET started_at='2026-10-19T00:00:00.000Z' WHERE id=1").run();f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('gap-legacy','gap-legacy','submitted',JSON.stringify({packageId:'gap-legacy',sentAt:'2026-10-16T01:00:00.000Z'}));
  f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('gap-unattributed','gap-unattributed','submitted',JSON.stringify({packageId:'gap-unattributed',sentAt:'invalid-time'}));
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),r=new AnalyticsService(f.db,f.contentDb,()=>new Date(now)).overview({period:'7d'});
  assert.equal(r.metrics.submitted.excludedRows,1);assert.equal(r.days.find(d=>d.day==='2026-10-15')!.submitted,null);assert.equal(r.days.find(d=>d.day==='2026-10-16')!.submitted,1);assert.equal(r.days.find(d=>d.day==='2026-10-19')!.submitted,null,'capture began after that Thai midnight');assert.equal(r.days.find(d=>d.day==='2026-10-20')!.submitted,null,'generic ledger capture is not metric continuity proof');assert.equal(r.days.find(d=>d.day==='2026-10-21')!.submitted,null);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});


test('selected product populations are unknown when their required source is unavailable',()=>{
 const f=contentFixture();try{
  f.repos.scoreVersions.create({scoreVersionId:'population-test-version',version:'population-test',rules:{}});f.repos.scoreProjections.replace({projectionId:'population-test-projection',observationId:'r-1',scoreVersionId:'population-test-version',score:80,components:{},quality:{},scoredAt:new Date().toISOString()});
  f.db.prepare("UPDATE score_projections SET quality_json='{' WHERE projection_id='population-test-projection'").run();const service=new AnalyticsService(f.db,f.contentDb);
  for(const view of ['discovered','listed','measured','policy','opportunity'] as const){const report=service.products({period:'all'},view);assert.equal(report.available.collector,false);assert.equal(report.total,null);assert.deepEqual(report.rows,[]);assert.equal(report.nextOffset,null);}
  assert.equal(service.products({period:'all'},'selected').total,0,'independent known content population can be empty');
 }finally{f.close();}
});


test('active production populations require authentication, production scope and a current source snapshot',async()=>{
 const f=contentFixture(),token='active-api-fixture-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});try{
  appendAnalyticsEvent(f.contentDb,'active-api','production.admitted','production','active-api','active-api',{productId:'001:002',channelId:'admitted-channel'},new Date(Date.now()-180*60000).toISOString());const before=f.contentDb.prepare('SELECT total_changes() n').get(),headers={authorization:'Bearer '+token},report=await api.inject({url:'/api/v1/analytics/production?period=all',headers});assert.equal(report.statusCode,200);const id=report.json().id,url='/api/v1/analytics/cycles?report='+id+'&scope=production&outcome=active-video';assert.equal((await api.inject({url})).statusCode,401);const result=await api.inject({url,headers});assert.equal(result.statusCode,200,result.body);assert.equal(result.json().total,1);assert.equal(result.json().items[0].channelId,'admitted-channel');assert.ok(Math.abs(result.json().items[0].minutes-180)<1);assert.equal((await api.inject({url:url.replace('scope=production','scope=upload'),headers})).statusCode,400);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);appendAnalyticsEvent(f.contentDb,'active-api-done','production.succeeded','production','active-api','active-api',{},new Date().toISOString());assert.equal((await api.inject({url,headers})).statusCode,409);
 }finally{await api.close();f.close();}
});
