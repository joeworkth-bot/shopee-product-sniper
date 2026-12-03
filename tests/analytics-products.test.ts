import Database from 'better-sqlite3';
import {AnalyticsService} from '../src/analytics/service.js';
import {appendAnalyticsEvent} from '../src/analytics/events.js';
import {AnalyticsExports} from '../src/analytics/exports.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';
import {fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {ProductionRecovery} from '../src/content/production-recovery.js';
import {createApiServer} from '../src/api/server.js';

test('products report separates first retained normal discovery, valid listing and policy score; GET is read only',async()=>{
 const f=contentFixture(),token='analytics-products-'.repeat(3),source=f.repos.observations.get('o1')??f.repos.observations.listForRound('r')[0]!;
 const at=new Date().toISOString(),day=new Date(Date.now()+7*3600000).toISOString().slice(0,10);
 const normal=f.repos.rounds.get('r')!;
 f.repos.rounds.create({...normal,roundId:'new-normal',slot:'analytics-new',startedAt:at,finishedAt:at});
 for(const [id,shop,dateStatus] of [['new-a','10','valid'],['new-b','11','invalid']] as const)f.repos.observations.insert({...source,observationId:id,roundId:'new-normal',shopId:shop,itemId:'55',title:'same-name',observedAt:at,postedAt:dateStatus==='valid'?at:null,dateStatus});
 f.repos.scoreVersions.create({scoreVersionId:'analytics-score',version:'fixture-v1',rules:{}});
 f.repos.scoreProjections.replace({projectionId:'policy',observationId:'new-a',scoreVersionId:'analytics-score',score:100,components:{complete:true,hot:false},quality:{policy:'never-used'},scoredAt:at});
 f.repos.scoreProjections.replace({projectionId:'measured',observationId:'new-b',scoreVersionId:'analytics-score',score:81,components:{complete:true,hot:true},quality:{fresh:true},scoredAt:at});
 const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:presenter.id,publishingAccountId:'fixture-account-'+c.id});
 const batch=startDaily(f.service,'analytics-products-objective'),job=batch.jobs[0]!,recovery=new ProductionRecovery(f.store,f.repos);recovery.admit(job,new Date(Date.now()-86400000).toISOString());recovery.admit(job);const revision={...job,id:'new-manual-revision',revision:job.revision+1};f.store.putJob(revision);recovery.admit(revision);
 job.videoAssetId='missing-video';job.studio!.videoReceivedAt=at;f.store.putJob(job);revision.videoAssetId='foreign-video';revision.studio={...revision.studio!,videoReceivedAt:at};f.store.db.prepare('INSERT INTO assets VALUES(?,?)').run('foreign-video',JSON.stringify({role:'video',jobId:'other-job'}));f.store.putJob(revision);
 f.store.db.prepare('INSERT INTO packages VALUES(?,?,?)').run('objective-package',job.id,JSON.stringify({jobId:job.id}));f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('objective-sent','objective-package','submitted',JSON.stringify({packageId:'objective-package',sentAt:at,shopId:job.product.shopId,itemId:job.product.itemId,channelId:'other-channel',accountId:job.channel.publishingAccountId}));
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  const before=[f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()];
  const response=await api.inject({url:'/api/v1/analytics/products?period=custom&from='+day+'&to='+day,headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200,response.body);
  const report=response.json();assert.ok(report.rows.some((r:{shopId:string,itemId:string})=>r.shopId==='10'&&r.itemId==='55'));assert.ok(report.rows.some((r:{shopId:string,itemId:string})=>r.shopId==='11'&&r.itemId==='55'));
  const measured=await api.inject({url:'/api/v1/analytics/products?period=all&view=measured',headers:{authorization:'Bearer '+token}});assert.equal(measured.json().rows[0].shopId,'11');assert.equal(measured.json().rows.some((r:{shopId:string})=>r.shopId==='10'),false);
  const listed=await api.inject({url:'/api/v1/analytics/products?period=all&view=listed',headers:{authorization:'Bearer '+token}});assert.equal(listed.json().rows.some((r:{shopId:string})=>r.shopId==='11'),false);
  const selected=await api.inject({url:'/api/v1/analytics/products?period=all&view=selected',headers:{authorization:'Bearer '+token}});assert.equal(selected.json().rows[0].received,0,'missing and foreign-owned assets are not output');assert.equal(selected.json().summary.selected,1,'two revisions/cycles of one daily-set/product/channel stay one objective');
  const todayObjectives=await api.inject({url:'/api/v1/analytics/products?period=today&view=selected',headers:{authorization:'Bearer '+token}});assert.equal(todayObjectives.json().summary.selected,0,'manual revision today does not readmit yesterday objective');assert.equal(selected.json().summary.submitted,0,'foreign channel receipt cannot fulfil objective');
  assert.deepEqual([f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],before);
  f.contentDb.prepare("UPDATE publication_receipts SET json=json_set(json,'$.channelId',?,'$.accountId','wrong-account') WHERE id='objective-sent'").run(job.channelId);const wrongAccount=await api.inject({url:'/api/v1/analytics/products?period=all&view=selected',headers:{authorization:'Bearer '+token}});assert.equal(wrongAccount.json().summary.submitted,0);f.contentDb.prepare("UPDATE publication_receipts SET json=json_set(json,'$.accountId',?) WHERE id='objective-sent'").run(job.channel.publishingAccountId);const matched=await api.inject({url:'/api/v1/analytics/products?period=all&view=selected',headers:{authorization:'Bearer '+token}});assert.equal(matched.json().summary.submitted,1);
  f.db.prepare("UPDATE score_projections SET quality_json='{' WHERE projection_id='measured'").run();const failed=await api.inject({url:'/api/v1/analytics/products?period=all&view=policy',headers:{authorization:'Bearer '+token}});assert.equal(failed.json().available.collector,false);assert.deepEqual(failed.json().rows,[]);assert.ok(failed.json().stores.every((s:{discovered:number|null;listed:number|null})=>s.discovered===null&&s.listed===null),'failed collector cannot leak discovery/listing rows while content facts remain independently known');
 }finally{await api.close();f.close();}
});


test('discovery-to-ACK uses first objective endpoint and exact normal source lineage, not latest observation or repeated clips',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-20T06:00:00.000Z')});
 const f=contentFixture(),token='analytics-lead-time-'.repeat(3),batch=f.service.createBatch('lead-time-fixture'),jobs=batch.jobs.slice(0,4),discovered='2026-10-20T00:00:00.000Z';
 for(const job of jobs)f.db.prepare('UPDATE observations SET observed_at=? WHERE observation_id=?').run(discovered,job.product.observationId);
 const proof=(i:number,sentAt:string,lineage=true)=>{const j=jobs[i]!,id='lead-package-'+i;f.contentDb.prepare('INSERT INTO packages VALUES(?,?,?)').run(id,j.id,JSON.stringify({id,jobId:j.id,channelId:j.channelId,product:{shopId:j.product.shopId,itemId:j.product.itemId},lineage:lineage?{dailySetId:batch.dailySetId,sourceRoundId:'r',observationId:j.product.observationId}:undefined}));f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('lead-proof-'+i,id,'submitted',JSON.stringify({packageId:id,sentAt,channelId:j.channelId,accountId:j.channel.publishingAccountId,shopId:j.product.shopId,itemId:j.product.itemId}));return id;};
 // The immutable job was created after discovery and before the fixture ACKs.
 for(const j of jobs){j.createdAt='2026-10-20T01:00:00.000Z';j.channel.publishingAccountId='lead-account-'+j.channelId;f.store.putJob(j);}
 proof(0,'2026-10-20T04:00:00.000Z');proof(1,'2026-10-20T02:00:00.000Z');proof(2,'2026-10-20T05:00:00.000Z',false);
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{await api.ready();const before=[f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],response=await api.inject({url:'/api/v1/analytics/products?period=today',headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200,response.body);const lead=response.json().leadTime;assert.equal(lead.samples,2);assert.equal(lead.endpointObjectives,3);assert.equal(lead.excluded,1);assert.equal(lead.medianHours,3);assert.equal(lead.p90Hours,4);assert.deepEqual(lead.items.map((r:{hours:number})=>r.hours),[4,2]);assert.deepEqual([f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],before);
 const exports=new AnalyticsExports(f.db,f.contentDb),prepared=exports.prepare('products',{period:'today'}),summary=prepared.sections.find(s=>s.title==='เวลาพบปกติถึง ACK แรก')!,detail=prepared.sections.find(s=>s.title==='สายหลักฐานพบถึง ACK')!;assert.equal(summary.rows[0]![2],2);assert.equal(summary.rows[0]![5],3);assert.deepEqual(detail.rows.map(r=>r[8]),[4,2]);let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;assert.match(csv,/lead-package-0/);
 const get=async()=> (await api.inject({url:'/api/v1/analytics/products?period=today',headers:{authorization:'Bearer '+token}})).json().leadTime;
 const first=jobs[0]!,duplicate={...first,id:'lead-duplicate-job',revision:first.revision+1};f.store.putJob(duplicate);f.contentDb.prepare('INSERT INTO packages VALUES(?,?,?)').run('duplicate-package',duplicate.id,JSON.stringify({id:'duplicate-package',jobId:duplicate.id,channelId:duplicate.channelId,product:{shopId:duplicate.product.shopId,itemId:duplicate.product.itemId},lineage:{dailySetId:batch.dailySetId,sourceRoundId:'r',observationId:duplicate.product.observationId}}));f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('duplicate-ack','duplicate-package','submitted',JSON.stringify({packageId:'duplicate-package',sentAt:'2026-10-20T05:00:00.000Z',channelId:duplicate.channelId,accountId:duplicate.channel.publishingAccountId,shopId:duplicate.product.shopId,itemId:duplicate.product.itemId}));assert.equal((await get()).samples,2,'later clip revision stays one objective');
 const normal=f.repos.rounds.get('r')!,source=f.repos.observations.get(first.product.observationId)!;f.repos.rounds.create({...normal,roundId:'lead-probe',purpose:'probe',slot:'probe-lead'});f.repos.observations.insert({...source,observationId:'probe-lead',roundId:'lead-probe',observedAt:'2026-10-18T00:00:00.000Z'});assert.equal((await get()).medianHours,3,'probe cannot move discovery backwards');
 f.repos.rounds.create({...normal,roundId:'lead-earlier-normal',slot:'normal-lead'});f.repos.observations.insert({...source,observationId:'normal-lead',roundId:'lead-earlier-normal',observedAt:'2026-10-19T16:00:00.000Z'});const cross=await get();assert.equal(cross.samples,2);assert.equal(cross.crossDay,2);assert.equal(cross.medianHours,11,'earliest qualified discovery precedes source observation');
 f.contentDb.prepare("UPDATE publication_receipts SET json=json_set(json,'$.accountId','foreign') WHERE id='lead-proof-0'").run();assert.equal((await get()).samples,1,'account mismatch cannot contribute or fall forward to later valid duplicate');
 f.contentDb.prepare("UPDATE publication_receipts SET json=json_set(json,'$.sentAt','2026-10-19T16:59:59.000Z') WHERE id='lead-proof-0'").run();const previous=await get();assert.equal(previous.endpointObjectives,2,'older first ACK excludes the whole objective from today despite later duplicate');
 f.db.prepare("UPDATE observations SET observed_at='2026-10-20T07:00:00.000Z' WHERE observation_id=?").run(jobs[1]!.product.observationId);assert.equal((await get()).samples,0,'future source observation invalidates lineage');
 f.contentDb.exec('ALTER TABLE publication_receipts RENAME TO proof_temporarily_unavailable');const unknown=await get();assert.equal(unknown.available,false);assert.equal(unknown.samples,null);
 }finally{await api.close();f.close();}
});


test('cross-channel failures use captured cohort identities and distinct channels, not retry events, pending or another shop',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-20T06:00:00.000Z')});
 const f=contentFixture(),token='cross-channel-failure-'.repeat(3),at='2026-10-20T01:00:00.000Z';
 const cycle=(id:string,product:string|null,channel:string|null,scope:'production'|'upload',outcome:string|null)=>{appendAnalyticsEvent(f.contentDb,id,scope+'.admitted',scope,id,id,{productId:product,channelId:channel},at);if(outcome)appendAnalyticsEvent(f.contentDb,id,scope+'.'+outcome,scope,id,id,{},'2026-10-20T02:00:00.000Z');};
 cycle('a','1:55','channel-A','production','failed');cycle('a','1:55','channel-A','production','failed');cycle('a-again','1:55','channel-A','production','failed');cycle('b','1:55','channel-B','production','failed');cycle('success','1:55','channel-C','production','succeeded');cycle('pending','1:55','channel-D','production',null);cycle('cancel','1:55','channel-E','production','cancelled');cycle('other-shop','2:55','channel-A','production','failed');cycle('upload','1:55','channel-A','upload','failed');cycle('unknown-product',null,'channel-Z','production','failed');cycle('unknown-channel','1:55',null,'production','failed');appendAnalyticsEvent(f.contentDb,'retry','production.retry_started','production','a','a',{},at);
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{await api.ready();const before=f.contentDb.prepare('SELECT total_changes() n').get(),response=await api.inject({url:'/api/v1/analytics/products',headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200,response.body);const r=response.json().failures;assert.equal(r.available,true);assert.equal(r.excludedIdentity,2);assert.equal(r.crossChannelProducts,1);const p=r.items.find((r:{productId:string;scope:string})=>r.productId==='1:55'&&r.scope==='production');assert.equal(p.admitted,6);assert.equal(p.failed,3);assert.equal(p.succeeded,1);assert.equal(p.pending,1);assert.equal(p.cancelled,1);assert.equal(p.failedChannels,2);assert.equal(p.failureRate,75);assert.equal(p.knownOutcomeCoverage,80);assert.equal(p.crossChannel,true);assert.equal(r.items.find((r:{productId:string})=>r.productId==='2:55').failedChannels,1);assert.equal(r.items.find((r:{scope:string})=>r.scope==='upload').crossChannel,false);assert.equal(r.details.filter((r:{cycleId:string})=>r.cycleId==='a').length,1);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 const exports=new AnalyticsExports(f.db,f.contentDb),prepared=exports.prepare('products',{period:'today'});assert.ok(prepared.sections.some(s=>s.title==='สินค้าล้มเหลวข้ามช่อง'));assert.equal(prepared.sections.find(s=>s.title==='ขอบเขตสินค้าล้มเหลวข้ามช่อง')!.rows[0]![3],1);assert.equal(prepared.sections.find(s=>s.title==='สินค้าล้มเหลวข้ามช่อง')!.rows[0]![7],2);assert.ok(prepared.sections.find(s=>s.title==='ผลแยกช่องของสินค้าที่พบล้มเหลว')!.rows.some(r=>r[2]==='channel-B'&&r[4]===1));let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;assert.match(csv,/1:55/);assert.match(csv,/channel-B/);
 const get=async()=> (await api.inject({url:'/api/v1/analytics/products',headers:{authorization:'Bearer '+token}})).json().failures;
 appendAnalyticsEvent(f.contentDb,'future-success','production.succeeded','production','b','b',{},'2026-10-20T07:00:00.000Z');assert.equal((await get()).crossChannelProducts,1,'future terminal cannot change current failure');
 appendAnalyticsEvent(f.contentDb,'observed-success','production.succeeded','production','b','b',{},'2026-10-20T05:00:00.000Z');const recovered=await get();assert.equal(recovered.crossChannelProducts,0);assert.equal(recovered.items.find((r:{productId:string;scope:string})=>r.productId==='1:55'&&r.scope==='production').failedChannels,1,'latest observed outcome follows same cohort definition');
 const yesterday=await api.inject({url:'/api/v1/analytics/products?period=yesterday',headers:{authorization:'Bearer '+token}});assert.equal(yesterday.json().failures.capturedCycles,0,'cohort is admission day, not later failure event day');
 f.contentDb.exec('ALTER TABLE analytics_events RENAME TO event_source_missing');const unknown=await get();assert.equal(unknown.available,false);assert.equal(unknown.crossChannelProducts,null);

 }finally{await api.close();f.close();}
});

test('sales coverage uses latest normal endpoint and immediate baseline without rounding or period-sales substitution',()=>{
 const f=contentFixture();try{
  const base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;
  f.db.prepare('UPDATE observations SET observed_at=?').run('2026-10-18T01:00:00.000Z');
  f.repos.rounds.create({...round,roundId:'sales-before',slot:'sales-before'});
  for(let i=1;i<=6;i++){
   f.repos.observations.insert({...base,observationId:'sales-prev-'+i,roundId:'sales-before',itemId:String(i),observedAt:'2026-10-20T01:00:00.000Z',salesPrecision:'exact',salesValue:100,salesRaw:100});
   f.db.prepare('UPDATE observations SET observed_at=?,sales_precision=?,sales_value=?,sales_metric=? WHERE observation_id=?').run('2026-10-21T01:00:00.000Z',i===3?'rounded':'exact',i===2?100:i===5?90:110,i===4?'period':'displayed','r-'+i);
  }
  const before=f.db.prepare('SELECT total_changes() n').get(),r=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')).products({period:'today'}).sales;
  assert.equal(r.available,true);assert.equal(r.products,6);assert.equal(r.comparable,3);assert.equal(r.coveragePercent,50);assert.equal(r.items.find(i=>i.itemId==='1')!.delta,10);assert.equal(r.items.find(i=>i.itemId==='2')!.delta,0);assert.equal(r.items.find(i=>i.itemId==='3')!.quality,'rounded');assert.equal(r.items.find(i=>i.itemId==='4')!.quality,'non-displayed');assert.equal(r.items.find(i=>i.itemId==='5')!.quality,'reset');assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

test('sales API preserves nearest snapshots and excludes probes, future endpoints, ambiguous times and invalid windows',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-21T06:00:00.000Z')});
 const f=contentFixture(),token='sales-quality-api-'.repeat(3),base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;
 f.db.prepare('UPDATE observations SET observed_at=?').run('2026-10-18T01:00:00.000Z');
 f.repos.rounds.create({...round,roundId:'sales-history',slot:'sales-history'});f.repos.rounds.create({...round,roundId:'sales-probe',slot:'sales-probe',purpose:'probe'});
 const insert=(id:string,item:string,at:string,value:number,precision:'exact'|'rounded'='exact',roundId='sales-history')=>{const uniqueRound='round-'+id;f.repos.rounds.create({...round,roundId:uniqueRound,slot:uniqueRound,purpose:roundId==='sales-probe'?'probe':'normal'});f.repos.observations.insert({...base,observationId:id,roundId:uniqueRound,itemId:item,observedAt:at,salesPrecision:precision,salesValue:value,salesRaw:value});};
 for(let i=1;i<=9;i++)f.db.prepare('UPDATE observations SET observed_at=?,sales_precision=?,sales_value=? WHERE observation_id=?').run('2026-10-21T01:00:00.000Z','exact',110,'r-'+i);
 insert('near-good','1','2026-10-20T01:00:00.000Z',100);insert('near-rounded','1','2026-10-20T13:00:00.000Z',105,'rounded');
 insert('window-12','2','2026-10-20T13:00:00.000Z',100);insert('window-30','3','2026-10-19T19:00:00.000Z',100);insert('window-short','4','2026-10-20T13:00:01.000Z',100);insert('window-long','5','2026-10-19T18:59:59.000Z',100);
 insert('tie-current','6','2026-10-21T01:00:00.000Z',110);insert('tie-prev-a','7','2026-10-20T01:00:00.000Z',100);insert('tie-prev-b','7','2026-10-20T01:00:00.000Z',101);
 insert('probe','8','2026-10-20T01:00:00.000Z',100,'exact','sales-probe');insert('future','9','2026-10-21T07:00:00.000Z',120);
 f.db.prepare('UPDATE observations SET observed_at=? WHERE observation_id=?').run('2026-10-21T01:00:00.000Z','r-10');insert('unknown-baseline','10','2026-10-20T01:00:00.000Z',100);
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  const before=f.db.prepare('SELECT total_changes() n').get(),response=await api.inject({url:'/api/v1/analytics/products?period=today',headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200,response.body);const r=response.json().sales;
  assert.equal(r.products,10);assert.equal(r.comparable,2);assert.equal(r.coveragePercent,20);
  const quality=(item:string)=>r.items.find((i:{itemId:string})=>i.itemId===item).quality;
  assert.equal(quality('1'),'rounded','never skip the immediately preceding rounded row');assert.equal(quality('2'),'comparable');assert.equal(quality('3'),'comparable');assert.equal(quality('4'),'non-comparable-window');assert.equal(quality('5'),'non-comparable-window');assert.equal(quality('6'),'ambiguous-time');assert.equal(quality('7'),'ambiguous-time');assert.equal(quality('8'),'no-baseline','probe cannot be used as recent baseline');assert.equal(quality('9'),'no-baseline','future does not replace selected endpoint');assert.equal(quality('10'),'unknown');assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),before);
  f.db.exec('ALTER TABLE observations RENAME TO observations_unavailable');const missing=(await api.inject({url:'/api/v1/analytics/products?period=today',headers:{authorization:'Bearer '+token}})).json().sales;assert.equal(missing.available,false);assert.equal(missing.products,null);assert.equal(missing.comparable,null);assert.equal(missing.coveragePercent,null);
 }finally{await api.close();f.close();}
});

test('sales coverage is unknown for empty denominator, retains shop identity, and picks historical endpoint before later snapshots',()=>{
 const f=contentFixture();try{
  const base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;f.db.prepare('UPDATE observations SET observed_at=?').run('2026-10-18T01:00:00.000Z');
  f.repos.rounds.create({...round,roundId:'sales-multi',slot:'sales-multi'});
  for(const [id,shop,at,value] of [['a','1','2026-10-20T01:00:00.000Z',100],['b','1','2026-10-21T01:00:00.000Z',110],['c','2','2026-10-20T01:00:00.000Z',200],['d','2','2026-10-21T01:00:00.000Z',240]] as const){const uniqueRound='multi-round-'+id;f.repos.rounds.create({...round,roundId:uniqueRound,slot:uniqueRound});f.repos.observations.insert({...base,observationId:'multi-'+id,roundId:uniqueRound,shopId:shop,itemId:'99',observedAt:at,salesPrecision:'exact',salesValue:value,salesRaw:value});}
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')),r=service.products({period:'today'}).sales;assert.equal(r.products,2);assert.equal(r.comparable,2);assert.deepEqual(r.items.map(i=>i.delta),[10,40]);const yesterday=service.products({period:'yesterday'}).sales;assert.equal(yesterday.products,2);assert.equal(yesterday.comparable,0);assert.ok(yesterday.items.every(i=>i.observedAt==='2026-10-20T01:00:00.000Z'&&i.quality==='no-baseline'));
  const empty=service.products({period:'custom',from:'2026-10-19',to:'2026-10-19'}).sales;assert.equal(empty.available,true);assert.equal(empty.products,0);assert.equal(empty.comparable,0);assert.equal(empty.coveragePercent,null);
 }finally{f.close();}
});

test('sales comparison excludes malformed calendar values, non-DOM sources and invalid numeric counts',()=>{
 const f=contentFixture();try{
  const base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;f.db.prepare('UPDATE observations SET observed_at=?').run('2026-10-18T01:00:00.000Z');
  for(const suffix of ['before','after'])f.repos.rounds.create({...round,roundId:'invalid-'+suffix,slot:'invalid-'+suffix});
  for(let i=91;i<=93;i++)for(const suffix of ['before','after'])f.repos.observations.insert({...base,observationId:'invalid-'+suffix+'-'+i,roundId:'invalid-'+suffix,itemId:String(i),observedAt:suffix==='before'?(i===93?'2026-02-30T01:00:00.000Z':'2026-10-20T01:00:00.000Z'):'2026-10-21T01:00:00.000Z',salesPrecision:'exact',salesValue:suffix==='after'&&i===91?-1:100,salesRaw:100,salesSource:i===92?'response':'dom'});
  const r=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')).products({period:'today'}).sales;assert.equal(r.products,3);assert.equal(r.comparable,0);assert.deepEqual(r.items.map(i=>i.quality),['invalid-value','non-displayed','invalid-time']);assert.ok(r.items.every(i=>i.delta===null));
 }finally{f.close();}
});

test('product API scopes shop and captured production targets while scan and sales stay all-device within shop',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-21T06:00:00.000Z')});
 const f=contentFixture(),token='shop-product-filters-'.repeat(3),at='2026-10-21T01:00:00.000Z';
 const base=f.repos.observations.get('r-1')!;f.repos.stores.create({key:'other-shop',name:'Other shop',url:'https://shopee.co.th/other',shopId:'2',limit:100,traits:[]});f.repos.rounds.create({...f.repos.rounds.get('r')!,roundId:'other-shop-round',slot:'other-shop-round'});f.repos.observations.insert({...base,observationId:'other-shop-observation',roundId:'other-shop-round',storeKey:'other-shop',shopId:'2',itemId:'901',observedAt:at});
 f.repos.jobs.create({jobId:'shop2-scan-job',roundId:'other-shop-round',storeKey:'other-shop',status:'partial',scheduledAt:at});
 const batch=f.service.createBatch('product-dimensions'),source=batch.jobs[0]!;
 for(const [id,shopId,itemId,serial,channelId] of [['shop1-job','1','1','PHONE1','channel-01'],['shop2-job','2','901','PHONE2','channel-02']] as const){f.store.putJob({...source,id,revision:source.revision+1,channelId,channel:{...source.channel,id:channelId,deviceId:serial,publishingAccountId:'account-'+serial},product:{...source.product,shopId,itemId,observationId:shopId==='2'?'other-shop-observation':base.observationId}});appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,{productId:shopId+':'+itemId,serial,channelId,accountId:'account-'+serial},at);appendAnalyticsEvent(f.contentDb,id,'production.failed','production',id,id,{},at);}
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{const before=f.db.prepare('SELECT total_changes() n').get(),cb=f.contentDb.prepare('SELECT total_changes() n').get(),response=await api.inject({url:'/api/v1/analytics/products?period=today&shopId=2&serial=PHONE2&channelId=channel-02&accountId=account-PHONE2&view=selected',headers});assert.equal(response.statusCode,200,response.body);const r=response.json();assert.equal(r.descriptor.filters.shopId,'2');assert.equal(r.summary.discovered,1);assert.equal(r.summary.selected,1);assert.equal(r.total,1);assert.equal(r.rows[0].shopId,'2');assert.equal(r.sales.products,1);assert.equal(r.failures.items[0].productId,'2:901');assert.equal(r.failures.items[0].failedChannels,1);assert.equal(r.scans.length,1);assert.equal(r.scans[0].roundId,'other-shop-round');assert.equal(r.scans[0].expected,1);assert.equal(r.scans[0].partial,1);assert.match(r.scanCoverage,/ไม่มีหลักฐานร้าน/);
  const noDevice=(await api.inject({url:'/api/v1/analytics/products?period=today&shopId=2&serial=PHONE1&view=selected',headers})).json();assert.equal(noDevice.summary.discovered,1,'scan has no phone dimension');assert.equal(noDevice.sales.products,1,'shop sales are not phone sales');assert.equal(noDevice.summary.selected,0);assert.equal(noDevice.total,0);assert.equal(noDevice.failures.capturedCycles,0);const missingShop=(await api.inject({url:'/api/v1/analytics/products?period=today&shopId=~missing&view=selected',headers})).json();assert.equal(missingShop.summary.selected,0,'known job shop snapshot is not missing even if other metadata is absent');assert.equal((await api.inject({url:'/api/v1/analytics/products?shopId=not-a-number',headers})).statusCode,400);assert.equal((await api.inject({url:'/api/v1/analytics/prepare?kind=overview&shopId=2',headers})).statusCode,400);assert.equal((await api.inject({url:'/api/v1/analytics/prepare?kind=products&shopId=2&serial=PHONE2',headers})).statusCode,200);assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),before);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),cb);
 }finally{await api.close();f.close();}
});

test('product target filters freeze first objective admission before dimensions and dates',()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('first-objective-scope'),job=batch.jobs[0]!,first='2026-10-20T01:00:00.000Z',later='2026-10-21T01:00:00.000Z';
  f.store.putJob({...job,channel:{...job.channel,deviceId:'FIRSTPHONE',publishingAccountId:'first-account'}});appendAnalyticsEvent(f.contentDb,'first-objective','production.admitted','production','first-objective',job.id,{productId:job.product.shopId+':'+job.product.itemId,channelId:job.channelId,serial:'FIRSTPHONE',accountId:'first-account'},first);
  const child={...job,id:'later-objective-revision',revision:job.revision+1,channel:{...job.channel,deviceId:'LATERPHONE',publishingAccountId:'later-account'}};f.store.putJob(child);appendAnalyticsEvent(f.contentDb,'later-objective','production.admitted','production','later-objective',child.id,{productId:job.product.shopId+':'+job.product.itemId,channelId:job.channelId,serial:'LATERPHONE',accountId:'later-account'},later);
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z'));assert.equal(service.products({period:'today',serial:'LATERPHONE'},'selected').summary.selected,0);assert.equal(service.products({period:'all',serial:'LATERPHONE'},'selected').summary.selected,0);const original=service.products({period:'all',serial:'FIRSTPHONE'},'selected');assert.equal(original.summary.selected,1);assert.equal(original.total,1);assert.equal(original.rows[0]!.itemId,job.product.itemId);
 }finally{f.close();}
});

test('lead-time target dimensions never fall forward from first ACK to a later matching-device duplicate',()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('first-ack-scope'),base=batch.jobs[0]!;f.db.prepare('UPDATE observations SET observed_at=? WHERE observation_id=?').run('2026-10-21T00:00:00.000Z',base.product.observationId);
  for(const [id,serial,hour,revision] of [['ack-first','FIRSTPHONE','02',base.revision+1],['ack-later','LATERPHONE','03',base.revision+2]] as const){const job={...base,id,revision,createdAt:'2026-10-21T01:00:00.000Z',channel:{...base.channel,deviceId:serial,publishingAccountId:'account-'+serial}};f.store.putJob(job);f.contentDb.prepare('INSERT INTO packages VALUES(?,?,?)').run(id,id,JSON.stringify({id,jobId:id,channelId:job.channelId,product:{shopId:job.product.shopId,itemId:job.product.itemId},lineage:{dailySetId:batch.dailySetId,sourceRoundId:'r',observationId:job.product.observationId}}));f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run(id,id,'submitted',JSON.stringify({packageId:id,sentAt:'2026-10-21T'+hour+':00:00.000Z',channelId:job.channelId,accountId:job.channel.publishingAccountId,shopId:job.product.shopId,itemId:job.product.itemId}));}
  const service=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')),later=service.products({period:'today',serial:'LATERPHONE'}).leadTime;assert.equal(later.endpointObjectives,0);assert.equal(later.samples,0);const first=service.products({period:'today',serial:'FIRSTPHONE'}).leadTime;assert.equal(first.samples,1);assert.equal(first.items[0]!.packageId,'ack-first');assert.equal(first.medianHours,2);
 }finally{f.close();}
});


test('shop reporting uses observed shop identities across configured aliases and separates validated listings',async()=>{
 const f=contentFixture(),base=f.repos.observations.listForRound('r')[0]!,at=new Date().toISOString(),old=new Date(Date.now()-86400000).toISOString();
 try{
  f.repos.stores.create({key:'alias-shop',name:'Same shop alias',url:'https://shopee.co.th/alias',shopId:'001',limit:100,traits:[]});
  for(const [id,storeKey,shopId,itemId,postedAt,dateStatus] of [['alias-a',base.storeKey,'001','901',at,'valid'],['alias-b','alias-shop','001','902',old,'valid'],['shared-key',base.storeKey,'002','903',at,'valid'],['invalid-date','alias-shop','003','904',at,'invalid']] as const)f.repos.observations.insert({...base,observationId:id,storeKey,shopId,itemId,observedAt:at,postedAt:dateStatus==='valid'?postedAt:null,dateStatus});
  const service=new AnalyticsService(f.db,f.contentDb),report=service.products({period:'today'});
  const shop=report.stores.find(s=>s.shopId==='001')!;assert.ok(shop);assert.equal(shop.discovered,2);assert.equal(shop.listed,1);assert.deepEqual(shop.storeKeys,[base.storeKey,'alias-shop'].sort());assert.equal(report.stores.find(s=>s.shopId==='002')!.listed,1);assert.equal(report.stores.find(s=>s.shopId==='003')!.listed,0);
  assert.equal(report.summary.stores,new Set(report.stores.filter(s=>s.discovered!>0).map(s=>s.shopId)).size);assert.equal(report.summary.listedStores,3);
 }finally{f.close();}
});


test('product pagination freezes query/asOf and rejects source updates, expiry and cross-connection changes',async()=>{
 const f=contentFixture(),token='product-page-token-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{
  const before=[f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],base='/api/v1/analytics/products?period=all&limit=1',first=(await api.inject({url:base,headers})).json();assert.ok(first.id);assert.equal(first.total,20);
  const url=base+'&offset=1&productReport='+first.id,next=await api.inject({url,headers});assert.equal(next.statusCode,200,next.body);assert.equal(next.json().id,first.id);assert.equal(next.json().descriptor.asOf,first.descriptor.asOf);assert.notEqual(next.json().rows[0].itemId,first.rows[0].itemId);
  assert.equal((await api.inject({url:url+'&shopId=999',headers})).statusCode,400);assert.equal((await api.inject({url:url+'&view=listed',headers})).statusCode,400);
  assert.deepEqual([f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],before);
  f.db.prepare("UPDATE observations SET title='changed' WHERE observation_id='r-1'").run();assert.equal((await api.inject({url,headers})).statusCode,409);
  const second=(await api.inject({url:base,headers})).json();f.store.cache('product-mutable-source',{changed:true});assert.equal((await api.inject({url:base+'&productReport='+second.id,headers})).statusCode,409);
  const third=(await api.inject({url:base,headers})).json();const other=new Database(f.contentDb.name);try{other.prepare("UPDATE meta_cache SET json='{\"external\":true}' WHERE key='product-mutable-source'").run();}finally{other.close();}assert.equal((await api.inject({url:base+'&productReport='+third.id,headers})).statusCode,409);
  assert.equal((await api.inject({url:base+'&productReport=00000000-0000-4000-8000-000000000000',headers})).statusCode,409);
 }finally{await api.close();f.close();}
});

test('product page token expires without reusing a new cutoff',t=>{
 const now=Date.parse('2026-10-21T00:00:00Z');t.mock.timers.enable({apis:['Date'],now});const f=contentFixture();try{const service=new AnalyticsService(f.db,f.contentDb),r=service.products({period:'all'},'discovered',0,1);t.mock.timers.tick(600001);assert.throws(()=>service.products({period:'all'},'discovered',1,1,r.id!),/report-expired/);}finally{f.close();}
});


test('failure and scan contributors retain complete bounded populations beyond presentation limits',()=>{
 const f=contentFixture(),at=new Date().toISOString(),baseRound=f.repos.rounds.get('r')!;
 try{
  f.contentDb.transaction(()=>{for(let i=0;i<105;i++){const id='failure-all-'+i;appendAnalyticsEvent(f.contentDb,id+'-admit','production.admitted','production',id,id,{productId:'1:'+i,channelId:'channel-01'},at);appendAnalyticsEvent(f.contentDb,id+'-failed','production.failed','production',id,id,{},at);}})();
  f.db.transaction(()=>{for(let i=0;i<105;i++){const roundId='scan-all-'+i;f.repos.rounds.create({...baseRound,roundId,slot:'logical-'+i,startedAt:at,finishedAt:i%2?null:at,status:i%2?'running':'complete'});f.repos.jobs.create({jobId:'scan-all-job-'+i,roundId,storeKey:'s',status:i%2?'running':'complete',scheduledAt:at,startedAt:at,finishedAt:i%2?null:at});}})();
  const before=[f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],r=new AnalyticsService(f.db,f.contentDb).products({period:'all'});
  assert.equal(r.failures.totalGroups,105);assert.equal(r.failures.items.length,105);assert.equal(r.failures.details.length,105);assert.equal(r.failures.groupsTruncated,false);assert.equal(r.failures.detailsTruncated,false);assert.equal(r.scans.length,106);assert.equal(r.scansTruncated,false);assert.equal(r.scanJobs.length,105);assert.equal(r.scanJobsTruncated,false);assert.equal(r.scanMissingJobs,null);
  const job=r.scanJobs.find(j=>j.jobId==='scan-all-job-1')!;assert.equal(job.slot,'logical-1');assert.equal(job.status,'running');assert.equal(job.startedAt,at);assert.equal(job.finishedAt,null);assert.equal(job.scheduledAt,at);assert.equal(r.scans.find(s=>s.roundId==='scan-all-1')!.running,1);
  assert.deepEqual([f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],before);
 }finally{f.close();}
});


test('score rankings partition retained policy versions and freeze exact version before pagination and export',async()=>{
 const f=contentFixture(),at=new Date().toISOString(),source=f.repos.observations.listForRound('r')[0]!,service=new AnalyticsService(f.db,f.contentDb);
 try{
  for(const version of ['version-a','version-b'])f.repos.scoreVersions.create({scoreVersionId:version,version,rules:{}});
  for(const [id,version,score] of [['old-high','version-a',90],['new-low','version-b',80],['new-high','version-b',95]] as const){f.repos.observations.insert({...source,observationId:id,shopId:'989',itemId:id==='old-high'?'1':id==='new-low'?'2':'3',observedAt:at});f.repos.scoreProjections.replace({projectionId:id,observationId:id,scoreVersionId:version,score,components:{complete:true},quality:{fresh:true},scoredAt:at});}
  const report=service.products({period:'all',shopId:'989'},'measured');
  assert.deepEqual(report.rows.map(r=>[r.scoreVersion,r.score]),[['version-a',90],['version-b',95],['version-b',80]]);
  assert.deepEqual(report.scoreVersions,[{version:'version-a',products:1},{version:'version-b',products:2}]);
  const selected=service.products({period:'all',shopId:'989'},'measured',0,1,undefined,'version-b');assert.equal(selected.total,2);assert.equal(selected.rows[0]!.score,95);
  const next=service.products({period:'all',shopId:'989'},'measured',1,1,selected.id!,'version-b');assert.equal(next.rows[0]!.score,80);
  assert.throws(()=>service.products({period:'all',shopId:'989'},'measured',1,1,selected.id!,'version-a'),/report-query-mismatch/);
  const exports=new AnalyticsExports(f.db,f.contentDb),prepared=exports.prepare('products',{period:'all',shopId:'989'},'measured','version-b');assert.equal(prepared.sections.find(s=>s.title==='สินค้าในมุมมอง measured')!.rows.length,2);
  const token='version-rank-test-'.repeat(3),headers={authorization:'Bearer '+token},api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  try{
   const query='/api/v1/analytics/products?period=all&shopId=989&view=measured&scoreVersion=version-b',first=await api.inject({url:query+'&limit=1',headers});assert.equal(first.statusCode,200,first.body);assert.equal(first.json().rows[0].score,95);
   assert.equal((await api.inject({url:query+'&productReport='+first.json().id+'&offset=1&limit=1',headers})).json().rows[0].score,80);
   assert.equal((await api.inject({url:query.replace('version-b','version-a')+'&productReport='+first.json().id,headers})).statusCode,400);
   assert.equal((await api.inject({url:'/api/v1/analytics/prepare?kind=system&scoreVersion=version-b',headers})).statusCode,400);
   const prep=(await api.inject({url:'/api/v1/analytics/prepare?kind=products&period=all&shopId=989&view=measured&scoreVersion=version-b',headers})).json();const r=await api.inject({url:'/api/v1/analytics/export.csv?report='+prep.id,headers});assert.equal(r.statusCode,200,r.body);assert.ok(prep.sections.find((s:{title:string})=>s.title==='สินค้าในมุมมอง measured').rows.every((row:unknown[])=>row[5]==='version-b'));
  }finally{await api.close();}
 }finally{f.close();}
});


test('product and store concentration share the same captured objective denominator and preserve unavailable or zero populations',()=>{
 const f=contentFixture();try{
  const at=new Date().toISOString();for(let i=0;i<6;i++){const id='concentration-'+i;appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,{productId:(i<3?'11':'22')+':'+i,channelId:'concentration-channel'},at);}
  // Objective rows are business snapshots, independent from the discovery population and score view.
  const batch=f.service.createBatch('concentration-source'),template=batch.jobs[0]!;
  for(let i=0;i<6;i++){const id='concentration-'+i,shopId=i<3?'11':'22',job={...template,id,batchId:batch.id,productId:shopId+':'+i,product:{...template.product,shopId,itemId:String(i)},channelId:'concentration-channel'};f.store.putJob(job);}
  const service=new AnalyticsService(f.db,f.contentDb),r=service.products({period:'all'},'discovered'),selected=r.concentration.find(g=>g.basis==='selected')!;
  assert.equal(selected.total,6);assert.equal(selected.top5ProductObjectives,5);assert.equal(selected.top5StoreObjectives,6);assert.equal(selected.top5ProductShare,5/6*100);assert.equal(selected.top5StoreShare,100);assert.equal(selected.products.length,6);assert.equal(selected.stores.length,2);assert.deepEqual(selected.stores.map(s=>[s.shopId,s.objectives]),[['11',3],['22',3]]);
  const limited=service.products({period:'all'},'discovered',0,1).concentration.find(g=>g.basis==='selected')!;assert.equal(limited.products.length,1);assert.equal(limited.productsTruncated,true);assert.equal(limited.total,6);
  const none=r.concentration.find(g=>g.basis==='submitted')!;assert.equal(none.total,0);assert.equal(none.top5ProductShare,null);assert.deepEqual(none.products,[]);
  const missing=new AnalyticsService(f.db,undefined).products({period:'all'}).concentration;assert.ok(missing.every(g=>g.total===null&&g.top5StoreShare===null&&g.products.length===0));
  const source=f.repos.observations.listForRound('r')[0]!;f.db.transaction(()=>{for(let i=0;i<10001;i++)f.repos.observations.insert({...source,observationId:'concentration-bound-'+i,shopId:'990',itemId:String(i),observedAt:at});})();const before=[f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],partial=service.products({period:'all'}).concentration.find(g=>g.basis==='selected')!;assert.equal(partial.sourceTruncated,true);assert.equal(partial.total,null);assert.equal(partial.observedTotal,6);assert.equal(partial.top5ProductShare,null);assert.ok(partial.products.every(r=>r.share===null));assert.deepEqual([f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],before);
 }finally{f.close();}
});

test('Hybrid JSON response/lifetime exact sales are comparable while mixed dom/response pairs remain non-displayed',()=>{
 const f=contentFixture();try{
  const base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;
  f.db.prepare('UPDATE observations SET observed_at=?').run('2026-10-18T01:00:00.000Z');
  f.repos.rounds.create({...round,roundId:'hybrid-before',slot:'hybrid-before'});
  f.repos.rounds.create({...round,roundId:'hybrid-after',slot:'hybrid-after'});
  // Matching response/lifetime exact pair -> comparable delta = 25
  f.repos.observations.insert({...base,observationId:'hyb-prev-1',roundId:'hybrid-before',shopId:'777',itemId:'1',observedAt:'2026-10-20T01:00:00.000Z',salesPrecision:'exact',salesValue:200,salesRaw:200,salesSource:'response',salesMetric:'lifetime'});
  f.repos.observations.insert({...base,observationId:'hyb-cur-1',roundId:'hybrid-after',shopId:'777',itemId:'1',observedAt:'2026-10-21T01:00:00.000Z',salesPrecision:'exact',salesValue:225,salesRaw:225,salesSource:'response',salesMetric:'lifetime'});
  // Mixed dom/displayed -> response/lifetime pair -> non-displayed (never fabricate cross-source delta)
  f.repos.observations.insert({...base,observationId:'hyb-prev-2',roundId:'hybrid-before',shopId:'777',itemId:'2',observedAt:'2026-10-20T01:00:00.000Z',salesPrecision:'exact',salesValue:200,salesRaw:'200',salesSource:'dom',salesMetric:'displayed'});
  f.repos.observations.insert({...base,observationId:'hyb-cur-2',roundId:'hybrid-after',shopId:'777',itemId:'2',observedAt:'2026-10-21T01:00:00.000Z',salesPrecision:'exact',salesValue:240,salesRaw:240,salesSource:'response',salesMetric:'lifetime'});
  const sales=new AnalyticsService(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')).products({period:'today',shopId:'777'}).sales;
  assert.equal(sales.available,true);
  assert.equal(sales.products,2);
  assert.equal(sales.comparable,1);
  assert.equal(sales.items.find(i=>i.itemId==='1')?.quality,'comparable');
  assert.equal(sales.items.find(i=>i.itemId==='1')?.delta,25);
  assert.equal(sales.items.find(i=>i.itemId==='2')?.quality,'non-displayed');
  assert.equal(sales.items.find(i=>i.itemId==='2')?.delta,null);
 }finally{f.close();}
});
