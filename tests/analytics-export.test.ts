import {createHash} from 'node:crypto';
import {AndroidQueue} from '../src/android/queue.js';
import {appendAnalyticsEvent} from '../src/analytics/events.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {createApiServer} from '../src/api/server.js';
import {AnalyticsService} from '../src/analytics/service.js';
import {AnalyticsExports,cycleCsv} from '../src/analytics/exports.js';
function parseCsv(csv:string):string[][]{
 const rows:string[][]=[],row:string[]=[];let cell='',quoted=false;
 for(let i=0;i<csv.length;i++){const c=csv[i]!;if(c==='"'){if(quoted&&csv[i+1]==='"'){cell+='"';i++;}else quoted=!quoted;}else if(!quoted&&c===','){row.push(cell);cell='';}else if(!quoted&&c==='\r'&&csv[i+1]==='\n'){row.push(cell);rows.push([...row]);row.length=0;cell='';i++;}else cell+=c;}
 assert.equal(quoted,false,'all CSV fields finish');return rows;
}
test('authenticated CSV uses frozen descriptor and full canonical pagination with BOM, CRLF, Unicode, newline and formula protection',async()=>{
 const f=contentFixture(),token='analytics-export-'.repeat(3),at=new Date().toISOString(),insert=f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)');
 f.contentDb.transaction(()=>{for(let i=0;i<1003;i++){const id='package-'+String(i).padStart(5,'0');insert.run(id,id,'submitted',JSON.stringify({packageId:id,sentAt:at,serial:i===0?'  =สูตร,"ข้อความ"\nทดสอบ':'phone',channelId:'channel-01',accountId:'00012',shopId:'001',itemId:String(i)}));}})();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{
  assert.equal((await api.inject({url:'/api/v1/analytics/prepare?kind=overview'})).statusCode,401);
  const before=f.contentDb.prepare('SELECT total_changes() n').get(),prepared=(await api.inject({url:'/api/v1/analytics/prepare?kind=overview&period=all',headers})).json();
  assert.ok(prepared.id);assert.equal(prepared.sections.find((s:{title:string})=>s.title==='ผลผลิตตามหลักฐาน').rows[0][1],1003);
  const response=await api.inject({url:'/api/v1/analytics/export.csv?report='+prepared.id,headers});assert.equal(response.statusCode,200,response.body);assert.match(response.headers['content-type'] as string,/text\/csv; charset=utf-8/);assert.equal(response.rawPayload.subarray(0,3).toString('hex'),'efbbbf');
  const rows=parseCsv(response.body.slice(1)),header=rows.findIndex(r=>r[0]==='packageId'),details=rows.slice(header+1);assert.equal(details.length,1003);assert.equal(details[0]![4],'00012');assert.equal(details[0]![5],'001');assert.equal(details[0]![2],"'  =สูตร,\"ข้อความ\"\nทดสอบ");assert.equal(details.at(-1)![0],'package-01002');
  assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
  insert.run('late','late','submitted',JSON.stringify({packageId:'late',sentAt:at}));assert.equal((await api.inject({url:'/api/v1/analytics/export.csv?report='+prepared.id,headers})).statusCode,409);
  assert.equal((await api.inject({url:'/api/v1/analytics/prepare?kind=system&serial=phone',headers})).statusCode,400);
 }finally{await api.close();f.close();}
});
test('prepared report expires and bounded non-streaming data is immutable after source mutation',async()=>{
 const f=contentFixture();try{let now=Date.now();const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date(now)),prepared=exports.prepare('products',{period:'all'});prepared.sections[0]!.rows[0]![0]='tampered-client-copy';
 const stream=exports.stream(prepared.id);let csv='';for await(const chunk of stream)csv+=chunk;assert.doesNotMatch(csv,/tampered-client-copy/);
 now+=600001;assert.throws(()=>exports.stream(prepared.id),/report-expired/);
 }finally{f.close();}
});


test('production CSV and print sections preserve strict trace denominator and separate wait/ACK samples',async()=>{
 const f=contentFixture(),at='2026-10-19T10:00:00.000Z';try{
  appendAnalyticsEvent(f.contentDb,'export-a','upload.admitted','upload','export-cycle','export-package',{result:'execution-v1'},at);
  appendAnalyticsEvent(f.contentDb,'export-b','upload.execution_started','upload','export-cycle','export-package',{},'2026-10-19T10:01:00.000Z');
  appendAnalyticsEvent(f.contentDb,'export-c','upload.succeeded','upload','export-cycle','export-package',{result:'submitted'},'2026-10-19T10:03:00.000Z');
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-19T10:04:00.000Z')),report=exports.prepare('production',{period:'today'});
  assert.deepEqual(report.sections.find(s=>s.title==='ผ่านครั้งแรกอัปโหลดที่เก็บการเริ่มทำครบ')!.rows,[[1,1,1,100,1,100]]);
  const intervals=report.sections.find(s=>s.title==='เวลาอัปโหลด')!;assert.equal(intervals.rows[0]![1],1);assert.equal(intervals.rows[1]![1],1);assert.ok(Math.abs(Number(intervals.rows[1]![2])-2)<0.00001);
  let csv='';for await(const chunk of exports.stream(report.id))csv+=chunk;
  const rows=parseCsv(csv.slice(1));assert.ok(rows.some(row=>row[0]==='เวลาอัปโหลด'));assert.ok(rows.some(row=>row[0]==='upload.execution_started'));
 }finally{f.close();}
});


test('published CSV paginates every distinct proof while print summary keeps ACK and verification counts separate',async()=>{
 const f=contentFixture(),at='2026-10-19T10:00:00.000Z',insert=f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)');
 try{
  f.contentDb.transaction(()=>{for(let i=0;i<1003;i++){const id='published-'+String(i).padStart(4,'0');insert.run(id,id,'published',JSON.stringify({packageId:id,verifiedAt:at,postId:i===0?'=formula-post':'post-'+i,channelId:'archived-channel',accountId:'00012',shopId:'001',itemId:'0002',evidence:['C:/private-proof']}));}insert.run('overlapping-ack','published-0000','submitted',JSON.stringify({packageId:'published-0000',sentAt:at}));})();
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-19T10:10:00.000Z')),report=exports.prepare('overview',{period:'today'});
  const metrics=report.sections.find(s=>s.title==='ผลผลิตตามหลักฐาน')!;assert.equal(metrics.rows.find(r=>r[0]==='submitted')![1],1);assert.equal(metrics.rows.find(r=>r[0]==='published')![1],1003);
  let csv='';for await(const chunk of exports.stream(report.id))csv+=chunk;
  const rows=parseCsv(csv.slice(1)),start=rows.findIndex(r=>r[0]==='publishedPackageId'),end=rows.findIndex((r,i)=>i>start&&r[0]==='รายการรับคำสั่งส่งทั้งหมด'),proofs=rows.slice(start+1,end);
  assert.equal(proofs.length,1003);assert.equal(proofs[0]![7],"'=formula-post");assert.equal(proofs[0]![4],'00012');assert.equal(proofs[0]![5],'001');assert.equal(proofs.at(-1)![0],'published-1002');assert.doesNotMatch(csv,/private-proof/);
  const stale=exports.prepare('overview',{period:'all'}),stream=exports.stream(stale.id);let changed=false;
  await assert.rejects(async()=>{for await(const chunk of stream){if(!changed&&String(chunk).includes('publishedPackageId')){f.contentDb.exec("DELETE FROM publication_receipts WHERE id='published-1002'");changed=true;}}},/report-source-changed/);
  assert.equal(changed,true);assert.throws(()=>exports.stream(stale.id),/report-source-changed/);
 }finally{f.close();}
});


test('prepared upload report exports the same current target and unused-cap diagnostic separately from historical outcomes',async()=>{
 const f=contentFixture();try{
  new AndroidQueue(f.store);f.repos.settings.set({key:'api:daily-target',value:{count:12}});
  const exports=new AnalyticsExports(f.db,f.contentDb),report=exports.prepare('uploads',{period:'yesterday'}),target=report.sections.find(s=>s.title==='เป้าหมายและเพดานปัจจุบัน')!;
  assert.deepEqual(target.rows[0]!.slice(1),[12,'applied',0,0,0]);assert.match(target.note,/ไม่ใช่จำนวนคลิปที่ผลิตแล้วหรือเป้าหมายย้อนหลัง/);
  assert.deepEqual(report.sections.find(s=>s.title==='โควตาเหลือแต่ไม่มี READY ปัจจุบัน')!.rows,[[0,0,0]]);
  let csv='';for await(const chunk of exports.stream(report.id))csv+=chunk;assert.match(csv,/เป้าหมายและเพดานปัจจุบัน/);assert.match(csv,/ไม่ใช่ผลิตล้มเหลว/);
 }finally{f.close();}
});


test('storage report export preserves unknown backlog as null when no owner sampler has classified it',async()=>{
 const f=contentFixture();try{const exports=new AnalyticsExports(f.db,f.contentDb),report=exports.prepare('storage',{period:'today'}),section=report.sections.find(s=>s.title==='อายุคลิปผลิตผ่านยังไม่ส่ง')!;assert.deepEqual(section.rows,[[null,null,null,null,null,null,null,null]]);assert.match(section.note,/ไม่ใช่ศูนย์/);let csv='';for await(const chunk of exports.stream(report.id))csv+=chunk;assert.match(csv,/ยังไม่มีผลจัดกลุ่มอายุคลิป/);}finally{f.close();}
});


test('cause ranking CSV/print share closed handling minutes while full event CSV includes incident correlation and enum cause',async()=>{
 const f=contentFixture();try{
  appendAnalyticsEvent(f.contentDb,'export-cause','production.incident_opened','production','export-cause-cycle','export-job',{incidentId:'export-cause',causeCode:'production-release',productId:'001:002',channelId:'channel-01'},'2026-10-20T03:00:00.000Z');
  appendAnalyticsEvent(f.contentDb,'export-cause','production.incident_closed','production','export-cause-cycle','export-job',{incidentId:'export-cause',result:'requeued'},'2026-10-20T03:05:00.000Z');
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-20T03:10:00.000Z')),report=exports.prepare('production',{period:'today'}),section=report.sections.find(s=>s.title==='อันดับสาเหตุและเวลาจัดการ')!;
  assert.equal(section.rows[0]![1],'production-release');assert.equal(section.rows[0]![11],0);assert.equal(section.rows[0]![13],1);assert.equal(section.rows[0]![14],1);assert.ok(Math.abs(Number(section.rows[0]![16])-5)<0.00001);
  let csv='';for await(const chunk of exports.stream(report.id))csv+=chunk;const rows=parseCsv(csv.slice(1));assert.ok(rows.some(r=>r.includes('incidentId')&&r.includes('causeCode')));const eventHeader=rows.find(r=>r[0]==='id'&&r[1]==='kind')!;assert.ok(rows.some(r=>r[1]==='production.incident_opened'&&r[eventHeader.indexOf('causeCode')]==='production-release'));assert.match(section.note,/ไม่ใช่กู้คืนสำเร็จ/);
 }finally{f.close();}
});


test('product lead-time export keeps no matched samples unknown in duration and zero in measured endpoint count',async()=>{
 const f=contentFixture();try{const exports=new AnalyticsExports(f.db,f.contentDb),r=exports.prepare('products',{period:'all'}),lead=r.sections.find(s=>s.title==='เวลาพบปกติถึง ACK แรก')!;assert.equal(lead.rows[0]![0],true);assert.deepEqual(lead.rows[0]!.slice(1,8),[0,0,0,null,null,null,0]);let csv='';for await(const chunk of exports.stream(r.id))csv+=chunk;assert.match(csv,/สายหลักฐานพบถึง ACK/);}finally{f.close();}
});


test('cross-channel report export distinguishes unavailable cohort history from a measured empty failure list',async()=>{
 const f=contentFixture();try{let exports=new AnalyticsExports(f.db,f.contentDb),report=exports.prepare('products',{period:'today'}),section=report.sections.find(s=>s.title==='สินค้าล้มเหลวข้ามช่อง')!;assert.deepEqual(section.rows,[]);assert.match(section.note,/งานค้างไม่ใช่ล้มเหลว/);f.contentDb.exec('ALTER TABLE analytics_events RENAME TO missing_events');exports=new AnalyticsExports(f.db,f.contentDb);report=exports.prepare('products',{period:'today'});section=report.sections.find(s=>s.title==='สินค้าล้มเหลวข้ามช่อง')!;assert.match(section.note,/ไม่ใช่ศูนย์/);}finally{f.close();}
});

test('system export preserves clipped same-scope union and explicit unknown coverage',async()=>{
 const f=contentFixture();try{
  f.contentDb.prepare('UPDATE analytics_capture SET started_at=?').run('2026-10-19T00:00:00.000Z');
  appendAnalyticsEvent(f.contentDb,'stop-export','production.stop_applied','production',null,'stop-export',{actor:'automatic'},'2026-10-19T16:00:00.000Z');appendAnalyticsEvent(f.contentDb,'stop-export','production.stop_cleared','production',null,'stop-export',{},'2026-10-19T18:00:00.000Z');
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-20T03:00:00.000Z')),before=f.contentDb.prepare('SELECT total_changes() n').get(),r=exports.prepare('system',{period:'today'});
  assert.deepEqual(r.sections.find(s=>s.title==='เวลาหยุดรวมแยกขอบเขต')!.rows,[['production',null,60,60,0,0,0,'safety',1,0]]);assert.equal(r.sections.find(s=>s.title==='หลักฐานช่วงหยุด')!.rows[0]![3],'2026-10-19T17:00:00.000Z');
  let csv='';for await(const chunk of exports.stream(r.id))csv+=chunk;assert.match(csv,/เวลาหยุดรวมแยกขอบเขต/);assert.ok(parseCsv(csv.slice(1)).some(row=>row[0]==='production'&&row[2]==='60'));assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

test('sales export and print retain exact zero delta, paired provenance and unknown instead of rounded delta',async()=>{
 const f=contentFixture();try{
  const base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;f.db.prepare('UPDATE observations SET observed_at=?').run('2026-10-18T01:00:00.000Z');f.repos.rounds.create({...round,roundId:'csv-sales',slot:'csv-sales'});
  for(let i=1;i<=2;i++){f.repos.observations.insert({...base,observationId:'csv-sales-'+i,roundId:'csv-sales',itemId:String(i),observedAt:'2026-10-20T01:00:00.000Z',salesPrecision:'exact',salesValue:100,salesRaw:100});f.db.prepare('UPDATE observations SET observed_at=?,sales_precision=?,sales_value=? WHERE observation_id=?').run('2026-10-21T01:00:00.000Z',i===1?'exact':'rounded',100,'r-'+i);}
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')),before=f.db.prepare('SELECT total_changes() n').get(),r=exports.prepare('products',{period:'today'});assert.deepEqual(r.sections.find(s=>s.title==='ความครอบคลุมยอดแสดงที่เปรียบเทียบได้')!.rows,[[true,2,1,50,false,false]]);const items=r.sections.find(s=>s.title==='หลักฐานคู่ยอดแสดง')!.rows;assert.equal(items[0]![15],0);assert.equal(items[1]![15],null);assert.equal(items[0]![3],'csv-sales-1');assert.equal(items[0]![14],24);
  let csv='';for await(const chunk of exports.stream(r.id))csv+=chunk;const rows=parseCsv(csv.slice(1));assert.ok(rows.some(r=>r[3]==='csv-sales-1'&&r[15]==='0'));assert.ok(rows.some(r=>r[3]==='csv-sales-2'&&r[15]===''));assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),before);
 }finally{f.close();}
});

test('generation exports use confirmed sends and the identical admission cohort ratio',async()=>{
 const f=contentFixture();try{
  const at='2026-10-21T01:00:00.000Z',now='2026-10-21T06:00:00.000Z';appendAnalyticsEvent(f.contentDb,'export-gen','production.admitted','production','export-gen','job',{result:'requests-v1'},at);appendAnalyticsEvent(f.contentDb,'export-gen','production.succeeded','production','export-gen','job',{},now);
  for(const stage of ['ugc','caption']){const id='export-'+stage,identity={requestId:id,stage};appendAnalyticsEvent(f.contentDb,id,'production.request_reserved','production','export-gen','job',identity,at);appendAnalyticsEvent(f.contentDb,id,'production.request_submitted','production','export-gen','job',{...identity,confirmedAt:now},at);}
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date(now)),r=exports.prepare('production',{period:'today'});assert.equal(r.sections.find(s=>s.title==='คำขอที่ยืนยันส่งจริง')!.rows[0]![1],2);assert.equal(r.sections.find(s=>s.title==='คำขอต่อรอบผลิตผ่านในกลุ่มเดียวกัน')!.rows[0]![10],2);assert.deepEqual(r.sections.find(s=>s.title==='คำขอในกลุ่มรับเข้าแยกขั้นตอน')!.rows,[['caption',1],['ugc',1]]);let csv='';for await(const chunk of exports.stream(r.id))csv+=chunk;assert.match(csv,/export-ugc/);assert.match(csv,/production.request_submitted/);
 }finally{f.close();}
});

test('overview CSV streams all discovered and release contributors beyond the printed summary and first page',async()=>{
 const f=contentFixture(),at='2026-10-21T01:00:00.000Z';try{
  const base=f.repos.observations.get('r-1')!;f.db.prepare('UPDATE observations SET observed_at=?').run(at);f.contentDb.prepare('INSERT INTO batches VALUES(?,?,?)').run('evidence-batch','evidence-set','{}');
  f.contentDb.transaction(()=>{for(let i=0;i<1003;i++){const id='release-'+String(i).padStart(4,'0'),hash='a'.repeat(64);f.contentDb.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)').run(id,'evidence-batch','historical-channel','001:'+i,1,'APPROVED',JSON.stringify({product:{shopId:'001',itemId:String(i)},videoAssetId:id,technical:{technicalPass:true,sha256:hash}}));f.contentDb.prepare('INSERT INTO assets VALUES(?,?)').run(id,JSON.stringify({role:'video',mime:'video/mp4',jobId:id,sha256:hash}));f.contentDb.prepare('INSERT INTO packages VALUES(?,?,?)').run(id,id,JSON.stringify({id,jobId:id,revision:1,channelId:'historical-channel',product:{shopId:'001',itemId:String(i)},video:{sha256:hash},release:{at,kind:'automatic'},status:'SUPERSEDED'}));}})();
  f.db.transaction(()=>{for(let i=21;i<=1003;i++)f.repos.observations.insert({...base,itemId:String(i),observationId:'r-'+i,observedAt:at});})();
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')),before=f.contentDb.prepare('SELECT total_changes() n').get(),prepared=exports.prepare('overview',{period:'today'});assert.deepEqual(prepared.sections.find(s=>s.title==='ขอบเขตรายละเอียดผลิตผ่านและพบใหม่')!.rows,[['releases',1003],['discoveries',1003]]);
  let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;const rows=parseCsv(csv.slice(1)),releaseStart=rows.findIndex(r=>r[0]==='หลักฐานผลิตผ่านทั้งหมด'),discoveryStart=rows.findIndex(r=>r[0]==='หลักฐานพบสินค้าใหม่ทั้งหมด'),end=rows.findIndex(r=>r[0]==='รายการยืนยันเผยแพร่ทั้งหมด');const releases=rows.slice(releaseStart+2,discoveryStart),discoveries=rows.slice(discoveryStart+2,end);assert.equal(releases.length,1003);assert.equal(discoveries.length,1003);assert.equal(releases[0]![2],'001');assert.equal(new Set(releases.map(r=>r[0])).size,1003);assert.equal(new Set(discoveries.map(r=>r[0])).size,1003);assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
  f.db.prepare('UPDATE observations SET title=? WHERE observation_id=?').run('late historical edit','r-1003');assert.throws(()=>exports.stream(prepared.id),/report-source-changed/);
 }finally{f.close();}
});

test('production prepared export and full event stream share captured dimensional scope including request IDs beyond preview',async()=>{
 const f=contentFixture();try{
  const at='2026-10-21T01:00:00.000Z';for(const [id,serial] of [['a','old-phone'],['b','other-phone']]){appendAnalyticsEvent(f.contentDb,id!,'production.admitted','production',id!,id!,{serial:serial!,channelId:'captured-'+id,result:'requests-v1'},at);appendAnalyticsEvent(f.contentDb,id!,'production.succeeded','production',id!,id!,{},at);for(let i=0;i<101;i++){const requestId=id+'-req-'+i;for(const kind of ['production.request_reserved','production.request_submitted'])appendAnalyticsEvent(f.contentDb,requestId,kind,'production',id!,id!,{requestId,stage:'ugc',confirmedAt:at},at);}}
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')),r=exports.prepare('production',{period:'today',serial:'old-phone',channelId:'captured-a'});assert.equal(r.descriptor.filters.serial,'old-phone');assert.equal(r.sections.find(s=>s.title==='ผลของรอบงานที่รับเข้าในช่วง')!.rows[0]![1],1);assert.equal(r.sections.find(s=>s.title==='คำขอที่ยืนยันส่งจริง')!.rows[0]![1],101);let csv='';for await(const chunk of exports.stream(r.id))csv+=chunk;const rows=parseCsv(csv.slice(1)),header=rows.findIndex(r=>r[0]==='id'&&r[1]==='kind'),events=rows.slice(header+1);assert.equal(events.length,204);assert.ok(events.every(row=>row[5]==='a'));assert.ok(events.some(row=>row[13]==='a-req-100'));assert.doesNotMatch(csv,/b-req-/);
 }finally{f.close();}
});

test('product export keeps shop filters and device-independent scan population explicit',async()=>{
 const f=contentFixture();try{
  const at='2026-10-21T01:00:00.000Z',base=f.repos.observations.get('r-1')!,round=f.repos.rounds.get('r')!;f.db.prepare('UPDATE observations SET observed_at=?').run(at);f.repos.rounds.create({...round,roundId:'export-other-shop',slot:'export-other-shop'});f.repos.observations.insert({...base,observationId:'export-other-shop',roundId:'export-other-shop',shopId:'002',itemId:'999',observedAt:at});
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-21T06:00:00.000Z')),r=exports.prepare('products',{period:'today',shopId:'002',serial:'no-production-phone'});assert.deepEqual(r.descriptor.filters,{shopId:'002',serial:'no-production-phone'});const items=r.sections.find(s=>s.title==='สินค้าในมุมมอง discovered')!.rows;assert.equal(items.length,1);assert.equal(items[0]![0],'002');assert.equal(items[0]![1],'999');assert.match(r.sections.find(s=>s.title==='ความครอบคลุมยอดแสดงที่เปรียบเทียบได้')!.note,/ไม่แยกโทรศัพท์/);assert.ok(r.sections.some(s=>s.title==='ความครอบคลุมงานสแกน'));let csv='';for await(const chunk of exports.stream(r.id))csv+=chunk;assert.match(csv,/002/);assert.match(csv,/no-production-phone/);
 }finally{f.close();}
});


test('cycle population CSV streams all pages, exact duration endpoints and frozen source protection',async()=>{
 const f=contentFixture(),at=new Date(Date.now()-120000).toISOString(),end=new Date(Date.now()-60000).toISOString(),token='cycle-population-csv-'.repeat(3);
 f.contentDb.transaction(()=>{for(let i=0;i<1003;i++){const id='cycle-'+String(i).padStart(4,'0'),entity=i===0?'  =สูตร,"ทดสอบ"\nบรรทัด':'job-'+i;appendAnalyticsEvent(f.contentDb,id+'-admit','production.admitted','production',id,entity,{serial:'PHONE',channelId:'0001',productId:'001:0002'},at);appendAnalyticsEvent(f.contentDb,id+'-video','production.video_received','production',id,entity,{},end);appendAnalyticsEvent(f.contentDb,id+'-ok','production.succeeded','production',id,entity,{},end);}})();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],workspace:{store:f.store,service:f.service},commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{
  const report=(await api.inject({url:'/api/v1/analytics/production?period=all&serial=PHONE',headers})).json(),before=f.contentDb.prepare('SELECT total_changes() n').get();
  const url='/api/v1/analytics/cycles.csv?report='+report.id+'&scope=production&outcome=duration-video';
  assert.equal((await api.inject({url})).statusCode,401);
  assert.equal((await api.inject({url:url+'&offset=1',headers})).statusCode,400);
  assert.equal((await api.inject({url:url.replace('scope=production','scope=upload'),headers})).statusCode,400);
  const response=await api.inject({url,headers});assert.equal(response.statusCode,200,response.body);assert.equal(response.rawPayload.subarray(0,3).toString('hex'),'efbbbf');
  const rows=parseCsv(response.body.slice(1));assert.deepEqual(rows[0]!.slice(0,5),['cycle_population','production','duration-video','total','1003']);
  const data=rows.slice(3);assert.equal(data.length,1003);assert.equal(new Set(data.map(r=>r[0])).size,1003);const formula=data.find(r=>r[0]==='cycle-0000')!;assert.equal(formula[1],"'  =สูตร,\"ทดสอบ\"\nบรรทัด");assert.equal(formula[5],'0001');assert.equal(formula[7],'001:0002');assert.equal(formula[8],at);assert.equal(formula[9],end);assert.ok(Math.abs(Number(formula[10])-1)<0.00001);
  const all=await api.inject({url:url.replace('outcome=duration-video','outcome=terminal'),headers});assert.equal(parseCsv(all.body.slice(1)).slice(3).length,1003);
  const prepared=(await api.inject({url:'/api/v1/analytics/prepare?kind=production&period=all&serial=PHONE',headers})).json(),full=await api.inject({url:'/api/v1/analytics/export.csv?report='+prepared.id,headers});assert.equal(full.statusCode,200,full.body);const populations=parseCsv(full.body.slice(1)).filter(r=>r[0]==='cycle_population');assert.deepEqual(populations.filter(r=>r[2]?.startsWith('carry-')).map(r=>r[2]).sort(),['carry-release-in','carry-release-out','carry-video-in','carry-video-out']);assert.equal(populations.length,12);assert.deepEqual(populations.filter(r=>r[2]?.startsWith('active-')).map(r=>r[2]).sort(),['active-release','active-video']);assert.equal(populations.find(r=>r[1]==='production'&&r[2]==='duration-video')![4],'1003');
  assert.deepEqual(f.contentDb.prepare('SELECT total_changes() n').get(),before);
  const service=new AnalyticsService(f.db,f.contentDb),frozen=service.production({period:'all'}),stream=cycleCsv(service,frozen.id,'production','all');let changed=false;
  await assert.rejects(async()=>{for await(const chunk of stream){if(!changed&&String(chunk).startsWith('"cycle-')){appendAnalyticsEvent(f.contentDb,'late-csv-event','production.retry_started','production','cycle-0000','job-0',{},end);changed=true;}}},/report-source-changed/);assert.equal(changed,true);
  assert.equal((await api.inject({url,headers})).statusCode,409);
 }finally{await api.close();f.close();}
});


test('store CSV retains all observed shop identities beyond 100, distinct listings and content-only objectives',async()=>{
 const f=contentFixture(),at=new Date().toISOString(),base=f.repos.observations.listForRound('r')[0]!;
 try{
  f.db.transaction(()=>{for(let i=0;i<105;i++)f.repos.observations.insert({...base,observationId:'store-export-'+i,shopId:'00'+String(i).padStart(3,'0'),itemId:'900',observedAt:at,postedAt:i%2===0?at:null,dateStatus:i%2===0?'valid':'invalid'});})();
  const batch=f.service.createBatch('content-only-store'),job=batch.jobs[0]!,contentJob={...job,id:'content-only-store-job',revision:job.revision+1,product:{...job.product,shopId:'99999',itemId:'888'}};f.store.putJob(contentJob);appendAnalyticsEvent(f.contentDb,'content-only-store-admit','production.admitted','production','content-only-store-cycle',contentJob.id,{productId:'99999:888',channelId:contentJob.channelId},at);
  const exports=new AnalyticsExports(f.db,f.contentDb),r=exports.prepare('products',{period:'all'}),store=r.sections.find(s=>s.title==='ร้าน')!;assert.equal(store.rows.length,100,'print remains explicitly bounded');assert.match(store.note,/100/);let csv='';for await(const chunk of exports.stream(r.id))csv+=chunk;const rows=parseCsv(csv.slice(1)),start=rows.findIndex(row=>row[0]==='shopId'&&row[1]==='ร้านตั้งค่าจากหลักฐานล่าสุด'),data=rows.slice(start+1);assert.equal(data.length,107);assert.equal(new Set(data.map(row=>row[0])).size,107);const leading=data.find(row=>row[0]==='00000')!;assert.equal(leading[2],'1');assert.equal(leading[3],'1');const content=data.find(row=>row[0]==='99999')!;assert.equal(content[1],'[]');assert.equal(content[2],'0');assert.equal(content[4],'1');assert.equal(data.filter(row=>Number(row[3])>0).length,54);
 }finally{f.close();}
});


test('failure and scan CSV include complete bounded contributors beyond 100-row print preview',async()=>{
 const f=contentFixture(),at=new Date().toISOString(),base=f.repos.rounds.get('r')!;
 try{
  f.contentDb.transaction(()=>{for(let i=0;i<105;i++){const cycle='csv-failure-'+i;appendAnalyticsEvent(f.contentDb,cycle+'-admit','production.admitted','production',cycle,cycle,{productId:'001:'+i,channelId:'channel-01'},at);appendAnalyticsEvent(f.contentDb,cycle+'-fail','production.failed','production',cycle,cycle,{},at);}})();
  f.db.transaction(()=>{for(let i=0;i<105;i++){const roundId='csv-scan-'+i;f.repos.rounds.create({...base,roundId,slot:'csv-slot-'+i,startedAt:at,finishedAt:null,status:'partial'});f.repos.jobs.create({jobId:'csv-scan-job-'+i,roundId,storeKey:'s',status:'failed',scheduledAt:at,startedAt:at,finishedAt:at});}})();
  const exports=new AnalyticsExports(f.db,f.contentDb),report=exports.prepare('products',{period:'all'});for(const title of ['สินค้าล้มเหลวข้ามช่อง','หลักฐานรอบสินค้าที่พบความล้มเหลว','หลักฐานงานสแกนรายร้าน']){const section=report.sections.find(s=>s.title===title)!;assert.equal(section.rows.length,100);assert.match(section.note,/100แถวแรกจาก 105/);}
  let csv='';for await(const chunk of exports.stream(report.id))csv+=chunk;const rows=parseCsv(csv.slice(1));const body=(title:string)=>{const start=rows.findIndex(r=>r[0]===title),end=rows.findIndex((r,index)=>index>start&&r.length===2);return rows.slice(start+2,end<0?undefined:end);};assert.equal(body('สินค้าล้มเหลวข้ามช่อง').length,105);assert.equal(body('หลักฐานรอบสินค้าที่พบความล้มเหลว').length,105);assert.equal(body('ความครอบคลุมงานสแกน').length,106);const jobs=body('หลักฐานงานสแกนรายร้าน');assert.equal(jobs.length,105);const job=jobs.find(r=>r[0]==='csv-scan-job-104')!;assert.equal(job[2],'csv-slot-104');assert.equal(job[4],'[]');assert.equal(job[5],'failed');assert.deepEqual(job.slice(6),[at,at,at]);
 }finally{f.close();}
});


test('daily/weekly prepared system summaries preserve source statement parity and frozen CSV after later facts',async()=>{
 const f=contentFixture(),at='2026-10-21T03:00:00.000Z',service=new AnalyticsService(f.db,f.contentDb,()=>new Date(at)),exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date(at));
 f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('summary-before','summary-before','submitted',JSON.stringify({packageId:'summary-before',sentAt:'2026-10-21T02:00:00Z'}));
 try{
  const before=[f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()];for(const period of ['today','7d'] as const){const digest=service.summary({period}),prepared=exports.prepare('system',{period}),section=prepared.sections.find(s=>s.title==='สรุปและต้นทางตัวชี้วัด')!;assert.deepEqual(section.rows,digest.statements.map(s=>[s.id,s.metric,s.value,s.unit,s.coverage,s.text,s.reason,s.numerator,s.denominator,s.source.href]));assert.deepEqual(prepared.sources,digest.statements.map(s=>s.source));assert.ok(prepared.summary.includes(digest.label));assert.equal(prepared.descriptor.asOf,at);let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;assert.match(csv,/#analytics\/uploads\?period=custom/);assert.match(csv,/ไม่ใช่ความพร้อมโทรศัพท์/);assert.equal(section.rows.find(r=>r[1]==='C01')![2],null);}
  assert.deepEqual([f.db.prepare('SELECT total_changes() n').get(),f.contentDb.prepare('SELECT total_changes() n').get()],before);
  const frozen=exports.prepare('system',{period:'today'});let initial='';for await(const chunk of exports.stream(frozen.id))initial+=chunk;f.contentDb.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('summary-late','summary-late','submitted',JSON.stringify({packageId:'summary-late',sentAt:'2026-10-21T01:00:00Z'}));let later='';for await(const chunk of exports.stream(frozen.id))later+=chunk;assert.equal(later,initial,'fully materialized system summary stays the prepared snapshot');assert.equal(service.summary({period:'today'}).statements.find(s=>s.metric==='U01')!.value,2);
 }finally{f.close();}
});


test('stop/hold export uses exact opening close identities and retains unknown duration as empty',async()=>{
 const f=contentFixture(),at='2026-10-21T00:00:00.000Z',later='2026-10-21T00:02:00.000Z',closed='2026-10-21T00:04:00.000Z';
 const emit=(key:string,kind:string,entity:string,time:string)=>appendAnalyticsEvent(f.contentDb,key,kind,'upload',null,entity,{},time);
 try{
  for(const [id,time] of [['csv-old',at],['csv-later',later],['csv-invalid',at]] as const)emit(id,'upload.hold_applied','PHONE',time);
  emit(createHash('sha256').update('upload.hold_applied:csv-later').digest('hex'),'upload.hold_cleared','PHONE',closed);emit(createHash('sha256').update('upload.hold_applied:csv-invalid').digest('hex'),'upload.hold_cleared','PHONE','2026-10-20T23:59:00.000Z');
  const exports=new AnalyticsExports(f.db,f.contentDb,()=>new Date('2026-10-21T00:10:00Z')),prepared=exports.prepare('production',{period:'today'}),section=prepared.sections.find(s=>s.title==='ช่วงหยุด/พักเครื่อง')!;assert.equal(section.rows.find(r=>r[2]===later)![4],2);assert.ok(section.rows.some(r=>r[4]===10&&r[3]===null));assert.ok(section.rows.some(r=>r[4]===null&&String(r[5]).includes('ไม่ใช่0นาที')));let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;const rows=parseCsv(csv.slice(1));assert.ok(rows.some(r=>r[0]==='upload.hold_applied'&&r[4]===''&&r[5]!.includes('ไม่ใช่0นาที')));
 }finally{f.close();}
});


test('prepared upload CSV and print sections freeze historical ceilings and original targets',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-10-18T16:00:00.000Z')});
 const f=contentFixture();try {
  const q=new AndroidQueue(f.store),c=f.store.channels()[0]!;
  q.putDevice(0,{serial:'OLD',name:'Old',systemPort:8201,paused:false});
  f.store.putChannel({...c,revision:c.revision+1,deviceId:'OLD',publishingAccountId:'old-account'});
  q.putBinding(0,{channelId:c.id,channelRevision:c.revision+1,serial:'OLD',accountId:'old-account',enabled:true,paused:false,order:1});
  q.setPolicy(q.policy().revision,{...q.policy().value,enabled:true,publishingEnabled:true});
  t.mock.timers.setTime(Date.parse('2026-10-19T05:00:00.000Z'));
  const exports=new AnalyticsExports(f.db,f.store.db),prepared=exports.prepare('uploads',{period:'today'});
  const summary=prepared.sections.find(s=>s.title==='เพดานย้อนหลังและสัดส่วนยอดส่ง')!,daily=prepared.sections.find(s=>s.title==='เพดานรายวันย้อนหลัง')!,details=prepared.sections.find(s=>s.title==='ช่อง-วันประกอบเพดาน')!;
  assert.equal(summary.rows[0]![4],20);assert.equal(summary.rows[0]![6],0);
  assert.equal(daily.rows[0]![2],20);assert.deepEqual(details.rows[0]!.slice(0,5),['2026-10-19','OLD',c.id,'old-account',20]);
  const read=async()=>{let text='';for await(const chunk of exports.stream(prepared.id))text+=chunk;return text;};
  const before=await read();assert.match(before,/เพดานย้อนหลังและสัดส่วนยอดส่ง/);assert.ok(parseCsv(before.slice(1)).some(row=>row[1]==='OLD'&&row[2]==='channel-01'&&row[3]==='old-account'&&row[4]==='20'));
  q.setPolicy(q.policy().revision,{...q.policy().value,dailyLimit:30});
  assert.equal(await read(),before,'materialized historical sections remain frozen after later configuration changes');
  assert.equal(prepared.sections.find(s=>s.title==='ช่อง-วันประกอบเพดาน')!.rows[0]![4],20,'print projection matches frozen CSV');
  const fresh=exports.prepare('uploads',{period:'today'});assert.equal(fresh.sections.find(s=>s.title==='เพดานย้อนหลังและสัดส่วนยอดส่ง')!.rows[0]![4],30);
 }finally{f.close();}
});


test('cross-day production prepared CSV and print preserve endpoint-selected contributors and request invocation linkage',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-21T03:00:00.000Z')});
 const f=contentFixture();try{
  const emit=(id:string,kind:string,at:string)=>appendAnalyticsEvent(f.contentDb,id+kind,'production.'+kind,'production',id,id,{channelId:'old-channel'},at);
  emit('cross-day-export','admitted','2026-10-19T16:59:00.000Z');emit('cross-day-export','video_received','2026-10-19T17:02:00.000Z');emit('cross-day-export','succeeded','2026-10-19T17:04:00.000Z');
  const exports=new AnalyticsExports(f.db,f.contentDb),prepared=exports.prepare('production',{period:'custom',from:'2026-10-20',to:'2026-10-20'});
  assert.deepEqual(prepared.sections.find(s=>s.title==='งานผลิตข้ามวัน')!.rows,[['video','in',1,false],['video','out',0,false],['release','in',1,false],['release','out',0,false]]);
  let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;
  const rows=parseCsv(csv.slice(1));const population=rows.findIndex(r=>r[0]==='cycle_population'&&r[2]==='carry-video-in');assert.ok(population>=0);assert.equal(rows[population]![4],'1');assert.equal(rows[population+3]![0],'cross-day-export');assert.equal(rows[population+3]![9],'2026-10-19T17:02:00.000Z');
  assert.ok(rows.some(r=>r[0]==='id'&&r.includes('invocationId')));
 }finally{f.close();}
});


test('concentration CSV keeps every bounded contributor while print discloses its first 100 rows',async()=>{
 const f=contentFixture();try{
  const batch=f.service.createBatch('concentration-export'),template=batch.jobs[0]!,at=new Date().toISOString();
  for(let i=0;i<105;i++){const id='concentration-export-'+i,shopId='400'+String(i).padStart(3,'0');f.store.putJob({...template,id,batchId:batch.id,channelId:'concentration-channel',product:{...template.product,shopId,itemId:'1'}});appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,{productId:shopId+':1',channelId:'concentration-channel'},at);}
  const exports=new AnalyticsExports(f.db,f.contentDb),prepared=exports.prepare('products',{period:'all'}),summary=prepared.sections.find(s=>s.title==='การกระจุกตัว selected')!,products=prepared.sections.find(s=>s.title==='สินค้าประกอบการกระจุกตัว selected')!;
  assert.equal(summary.rows[0]![1],105);assert.equal(summary.rows[0]![3],5);assert.equal(summary.rows[0]![5],5);assert.equal(products.rows.length,100);assert.match(products.note,/105 แถว/);
  let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;const rows=parseCsv(csv.slice(1)),start=rows.findIndex(r=>r[0]==='สินค้าประกอบการกระจุกตัว selected'),end=rows.findIndex(r=>r[0]==='ร้านประกอบการกระจุกตัว selected'),contributors=rows.slice(start+2,end);assert.equal(contributors.length,105);assert.equal(contributors[104]![0],'400104');assert.equal(contributors[104]![2],'1');
  appendAnalyticsEvent(f.contentDb,'later','production.admitted','production','later','later',{},new Date().toISOString());let again='';for await(const chunk of exports.stream(prepared.id))again+=chunk;assert.equal(again,csv,'materialized CSV retains the same numerator/denominator as the prepared print projection');
 }finally{f.close();}
});


test('Prompt composition CSV includes all bounded groups and cycles while print and API previews disclose 100',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-21T03:00:00.000Z')});const f=contentFixture();try{
  const hash='a'.repeat(64);for(let i=0;i<105;i++){const id='prompt-export-'+String(i).padStart(3,'0');appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,{promptHash:hash,productId:(400000+i)+':1'},'2026-10-21T01:00:00.000Z');appendAnalyticsEvent(f.contentDb,id,'production.succeeded','production',id,id,{},'2026-10-21T01:05:00.000Z');}
  const service=new AnalyticsService(f.db,f.contentDb),analysis=service.production({period:'all'}).promptAnalysis!;assert.equal(analysis.details.length,100);assert.equal(analysis.detailsTruncated,true);assert.equal(analysis.groupings.find(g=>g.kind==='product')!.rows.length,100);assert.equal(analysis.groupings.find(g=>g.kind==='product')!.total,105);
  const exports=new AnalyticsExports(f.db,f.contentDb),prepared=exports.prepare('production',{period:'all'}),section=prepared.sections.find(s=>s.title==='ผลฉบับคำสั่งผลิต product')!,details=prepared.sections.find(s=>s.title==='รอบประกอบการเปรียบเทียบฉบับคำสั่งผลิต')!;assert.equal(section.rows.length,100);assert.match(section.note,/105 แถว/);assert.equal(details.rows.length,100);assert.equal(section.rows[0]![9],1);assert.equal(section.rows[0]![12],100);assert.equal(section.rows[0]![20],5);
  let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;const rows=parseCsv(csv.slice(1)),start=rows.findIndex(r=>r[0]==='ผลฉบับคำสั่งผลิต product'),end=rows.findIndex(r=>r[0]==='ผลฉบับคำสั่งผลิต store');assert.equal(rows.slice(start+2,end).length,105);assert.ok(rows.slice(start+2,end).some(r=>r[1]==='400104:1'));const detailStart=rows.findIndex(r=>r[0]==='รอบประกอบการเปรียบเทียบฉบับคำสั่งผลิต');assert.ok(rows.slice(detailStart+2,detailStart+107).some(r=>r[0]==='prompt-export-104'));const eventHeader=rows.findIndex(r=>r[0]==='id'&&r.includes('promptHash'));assert.ok(eventHeader>=0);const productColumn=rows[eventHeader]!.indexOf('productId'),hashColumn=rows[eventHeader]!.indexOf('promptHash');assert.ok(rows.slice(eventHeader+1).some(r=>r[4]==='prompt-export-104'&&r[productColumn]==='400104:1'&&r[hashColumn]===hash));
  appendAnalyticsEvent(f.contentDb,'later-prompt','production.admitted','production','later-prompt','later-prompt',{},new Date().toISOString());assert.throws(()=>exports.stream(prepared.id),/report-source-changed/);assert.equal(section.rows[0]![12],100,'the old print payload remains the prepared snapshot');
 }finally{f.close();}
});


test('active production CSV exports every pending row beyond print preview with frozen elapsed and stage',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-21T04:00:00.000Z')});const f=contentFixture();try{
  for(let i=0;i<105;i++){const id='active-export-'+String(i).padStart(3,'0');appendAnalyticsEvent(f.contentDb,id,'production.admitted','production',id,id,{productId:'001:002',channelId:'original-channel'},'2026-10-21T01:00:00.000Z');if(i===104)appendAnalyticsEvent(f.contentDb,id+'video','production.video_received','production',id,id,{},'2026-10-21T02:00:00.000Z');}
  const service=new AnalyticsService(f.db,f.contentDb),report=service.production({period:'today'}),active=report.activeProduction!;assert.equal(active.total,105);assert.equal(active.awaitingVideo,104);assert.equal(active.awaitingRelease,1);assert.equal(active.details.length,100);assert.equal(active.detailsTruncated,true);const page=service.cycles(report.id,'production','active-video',100,50);assert.equal(page.total,104);assert.equal(page.items.length,4);
  const exports=new AnalyticsExports(f.db,f.contentDb),prepared=exports.prepare('production',{period:'today'}),summary=prepared.sections.find(s=>s.title==='งานผลิตที่ยังรอผล · เวลาที่ผ่านไป')!,preview=prepared.sections.find(s=>s.title==='ตัวอย่างงานผลิตที่ยังรอผล')!;assert.equal(summary.rows[0]![1],105);assert.equal(preview.rows.length,100);assert.ok(preview.rows.every(r=>r[6]==='2026-10-21T04:00:00.000Z'&&Math.abs(Number(r[8])-180)<.0001));
  let csv='';for await(const chunk of exports.stream(prepared.id))csv+=chunk;const rows=parseCsv(csv.slice(1)),populations=rows.filter(r=>r[0]==='cycle_population'&&r[1]==='production'&&r[2]!.startsWith('active-'));assert.equal(populations.length,2);assert.equal(populations.find(r=>r[2]==='active-video')![4],'104');assert.equal(populations.find(r=>r[2]==='active-release')![4],'1');assert.match(csv,/measuredAsOf/);assert.match(csv,/active-export-000/);
  appendAnalyticsEvent(f.contentDb,'active-later','production.failed','production','active-export-000','active-export-000',{},new Date().toISOString());assert.throws(()=>service.cycles(report.id,'production','active-video',0,50),/report-source-changed/);assert.throws(()=>exports.stream(prepared.id),/report-source-changed/);assert.equal(summary.rows[0]![1],105);
 }finally{f.close();}
});
