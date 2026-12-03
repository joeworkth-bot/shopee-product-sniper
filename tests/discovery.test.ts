import assert from 'node:assert/strict';
import test from 'node:test';
import {openDatabase} from '../src/storage/database.js';
import {createRepositories} from '../src/storage/repositories.js';
import {fixtureSource,fixtureProduct,contentFixture} from './content-fixtures.js';
import {createDiscoveryService} from '../src/core/discovery.js';
import {createUseEventService} from '../src/core/use-events.js';
import {createSelectionService} from '../src/core/selection-service.js';
import {createScorePolicyService} from '../src/core/score-policy.js';
import {actionableIssues} from '../src/core/workspace-summary.js';

test('actionable reasons are Thai while original diagnostics and source histories remain intact',()=>{
 const android=[
  {id:'menu',kind:'action',message:'Account switch menu identity missing',acknowledged:false},
  {id:'entry',kind:'action',message:'Phone entry screen is not mapped; open account profile manually',acknowledged:false},
  {id:'unknown',kind:'action',message:'Unrecognized upstream diagnostic',acknowledged:false},
  {id:'thai',kind:'action',message:'บัญชีบนโทรศัพท์ไม่ตรงกับช่อง',acknowledged:false},
  {id:'acked',kind:'action',message:'Account switch menu identity missing',acknowledged:true},
  {id:'summary',kind:'summary',message:'Daily summary',acknowledged:false}
 ];
 const before=structuredClone(android),issues=actionableIssues({android});
 assert.deepEqual(issues.map(i=>i.id),['android:menu','android:entry','android:unknown','android:thai']);
 assert.match(issues[0]!.reason,/ยืนยันบัญชี.*เมนูสลับบัญชี/);
 assert.match(issues[1]!.reason,/เปิดหน้าโปรไฟล์.*โทรศัพท์/);
 assert.match(issues[2]!.reason,/ระบบต้นทาง.*ตรวจสอบ/);
 assert.equal(issues[3]!.reason,android[3]!.message);
 for(let i=0;i<3;i++)assert.equal((issues[i] as typeof issues[number]&{originalReason?:string}).originalReason,android[i]!.message);
 assert.equal((issues[3] as typeof issues[number]&{originalReason?:string}).originalReason,undefined);
 assert.ok(issues.every(i=>i.href==='#upload'));assert.deepEqual(android,before);
});

test('policy preview compares a newly eligible product against its exact old score outside the first 100 rows',()=>{
 const db=openDatabase(':memory:');try{const repos=createRepositories(db),at=new Date().toISOString();fixtureSource(repos,110,at);
  for(const hours of [36,18])repos.rounds.create({...repos.rounds.get('r')!,roundId:'baseline-'+hours,startedAt:new Date(Date.parse(at)-hours*3600000).toISOString(),finishedAt:new Date(Date.parse(at)-hours*3600000).toISOString()});
  for(let i=1;i<=110;i++){const o=repos.observations.get('r-'+i)!;db.prepare("UPDATE observations SET sales_value=?,sales_raw_json=?,sales_precision='exact',posted_at=? WHERE observation_id=?").run(i*3,JSON.stringify(String(i*3)),new Date(Date.parse(at)-72*3600000).toISOString(),o.observationId);
   for(const hours of [36,18])repos.observations.insert({...o,observationId:'baseline-'+hours+'-'+i,roundId:'baseline-'+hours,observedAt:new Date(Date.parse(at)-hours*3600000).toISOString(),postedAt:new Date(Date.parse(at)-72*3600000).toISOString(),salesPrecision:'exact',salesValue:i*(hours===36?1:2),salesRaw:String(i*(hours===36?1:2))});
   if(i>=100)createUseEventService(db,repos).markUsed(o.observationId,'preview-old-use-'+i,new Date(Date.parse(at)-40*3600000).toISOString());
  }
  const policies=createScorePolicyService(db,repos),service=createDiscoveryService(db,repos),selection=createSelectionService(db,repos);selection.refresh(at);const before=db.prepare('SELECT * FROM daily_score_snapshots').all();const exact=service.detail('1','110',0,at).item;
  const preview=service.preview({...policies.active(at),cooldownHours:1,weights:{store:100,live:0,acceleration:0,freshness:0}},at);assert.equal(preview.before.items.some(i=>i.product.itemId==='110'),false);assert.equal(preview.after.items.some(i=>i.product.itemId==='110'),true);
  const comparison=(preview as unknown as {comparisons:Array<{observationId:string;beforeScore:number|null;beforeRank:number|null;afterRank:number|null;beforeEligible:boolean;afterEligible:boolean}>}).comparisons?.find(i=>i.observationId==='r-110');assert.ok(comparison);assert.equal(comparison.beforeScore,exact.score!.score);assert.equal(comparison.beforeRank,null);assert.equal(comparison.afterRank,100);assert.equal(comparison.beforeEligible,false);assert.equal(comparison.afterEligible,true);
  assert.deepEqual(db.prepare('SELECT * FROM daily_score_snapshots').all(),before);assert.equal(policies.read(at).history.length,0);
 }finally{db.close();}
});

test('backend filtering reaches beyond first page, returns one product per identity and survives absent Content',()=>{
 const db=openDatabase(':memory:');try{const repos=createRepositories(db),at=new Date().toISOString();fixtureSource(repos,70,at);const service=createDiscoveryService(db,repos);
  const page=service.list({limit:25},at);assert.equal(page.total,70);assert.equal(page.items.length,25);assert.equal(page.contentAvailable,false);assert.equal(page.items[0]?.content,null);
  const search=service.list({search:'Product 69',limit:25},at);assert.equal(search.total,1);assert.equal(search.items[0]?.product.itemId,'69');
  const second=service.list({limit:25,cursor:page.nextCursor!},at);assert.equal(new Set([...page.items,...second.items].map(r=>r.product.itemId)).size,50);
  assert.throws(()=>service.list({limit:25,search:'other',cursor:page.nextCursor!},at),/cursor/);
  const original=repos.observations.get('r-69')!;repos.rounds.create({...repos.rounds.get('r')!,roundId:'later'});repos.observations.insert({...original,roundId:'later',observationId:'r-69-later',observedAt:new Date(Date.parse(at)+1000).toISOString()});assert.equal(service.list({search:'Product 69'},new Date(Date.parse(at)+2000).toISOString()).total,1);
 }finally{db.close();}
});
test('all-history use/reversal counts are separate from deduplicated SENT receipts; old scores stay unknown',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),use=createUseEventService(f.db,f.repos);
  for(let i=0;i<120;i++)use.markUsed('r-1','legacy-use-'+i,new Date(Date.parse(at)-i*86400000).toISOString());
  const reversed=f.repos.useEvents.byAction('legacy-use-119')!;use.undo(reversed.useEventId,'legacy-reversal',null,at);
  for(let i=0;i<18;i++)f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('sent-fixture-'+i,'package-'+i,'submitted',JSON.stringify({packageId:'package-'+i,channelId:'c'+i%6,shopId:'1',itemId:'1',sentAt:at}));
  // A later published proof for the same package is one SENT, not another send.
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('verified-fixture','package-0','published',JSON.stringify({packageId:'package-0',channelId:'c0',shopId:'1',itemId:'1',verifiedAt:at}));
  f.store.db.prepare('INSERT INTO publication_receipts VALUES(?,?,?,?)').run('old-verified-fixture','legacy-package','published',JSON.stringify({packageId:'legacy-package',channelId:'c0',shopId:'1',itemId:'1',verifiedAt:at}));
  const r=createDiscoveryService(f.db,f.repos,f.store).list({search:'Product 1'},at).items.find(r=>r.product.itemId==='1')!;
  assert.equal(r.useCycles,119);assert.equal(r.reuseCycles,118);assert.equal(r.content?.sentCount,18);assert.equal(r.content?.legacyPublishedCount,1);assert.equal(r.content?.byChannel.length,6);
  const daily=createSelectionService(f.db,f.repos).read(at),item=daily.items.find(i=>i.itemId==='1')!;f.db.prepare('DELETE FROM daily_score_snapshots WHERE daily_item_id=?').run(item.dailyItemId);
  assert.equal(createDiscoveryService(f.db,f.repos).detail('1','1',0,at).item.selectionScore,null);
 }finally{f.close();}
});
test('score preview leaves frozen selections and policy history unchanged; normal waits are not actionable',()=>{
 const f=contentFixture();try{const policies=createScorePolicyService(f.db,f.repos),before=f.db.prepare('SELECT * FROM daily_score_snapshots').all();
  createDiscoveryService(f.db,f.repos).preview({...policies.active(),cooldownHours:1});assert.deepEqual(f.db.prepare('SELECT * FROM daily_score_snapshots').all(),before);assert.equal(policies.read().history.length,0);
  const issues=actionableIssues({jobs:[{id:'normal-wait',state:'WAITING',error:null,product:{title:'Waiting'},channel:{name:'C'}},{id:'j',state:'NEEDS_FIX',error:'แก้แคปชั่น',product:{title:'P'},channel:{name:'C'}}],notices:[{jobId:'j',title:'P',reason:'แก้แคปชั่น',exhausted:true,scope:'job',nextCheckAt:null},{jobId:'waiting',title:'W',reason:'กำลังตรวจ',exhausted:false,scope:'job',nextCheckAt:new Date().toISOString()}],android:[{id:'summary',kind:'summary',message:'จบวัน',acknowledged:false}]});assert.equal(issues.length,1);assert.equal(issues[0]?.id,'job:j');
 }finally{f.close();}
});
test('a broken Content read section does not hide qualified product facts or use counts',()=>{
 const f=contentFixture();try{f.contentDb.exec('DROP TABLE jobs');const service=createDiscoveryService(f.db,f.repos,f.store),page=service.list();assert.equal(page.total,20);assert.equal(page.contentAvailable,false);assert.equal(page.items[0]?.content,null);const detail=service.detail('1','1');assert.equal(detail.item.score?.score,100);assert.equal(detail.content,null);}finally{f.close();}
});
test('manual proof bound to the same daily observation and later SENT is one cycle; SENT starts the cooldown',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),sentAt=new Date(Date.parse(at)+3600000).toISOString(),use=createUseEventService(f.db,f.repos);use.markUsed('r-1','manual-cohort-use',at);use.markUsed('r-1','studio-fixture-cohort',sentAt);assert.equal(f.repos.useEvents.effectiveCount('1','1'),1);assert.equal(f.repos.useEvents.lastEffectiveUse('1','1')?.occurredAt,sentAt);assert.equal(f.repos.useEvents.listForProduct('1','1').length,2);}finally{f.close();}
});

test('history pages cover every legacy event and first SENT updates the original cohort across midnight',()=>{
 const f=contentFixture();try{const at=new Date().toISOString(),use=createUseEventService(f.db,f.repos),daily=createSelectionService(f.db,f.repos).read(at),original=daily.dailySetId!;
  const nextDate=new Date(Date.parse(at)+86400000+7*3600000).toISOString().slice(0,10);f.repos.dailySets.create({dailySetId:'next-cohort',localDate:nextDate,targetCount:20,status:'draft',fixedAt:null});f.repos.dailyItems.create({dailyItemId:'next-item',dailySetId:'next-cohort',observationId:'r-1',shopId:'1',itemId:'1',rank:1,selectionGroup:'new',status:'selected',reason:null});
  use.markUsed('r-1','studio-carried-proof',new Date(Date.parse(at)+86400000).toISOString(),original);
  assert.equal(f.repos.dailyItems.listForSet(original).find(i=>i.itemId==='1')?.status,'used');assert.equal(f.repos.dailyItems.listForSet('next-cohort')[0]?.status,'selected');
  for(let i=0;i<120;i++)use.markUsed('r-1','old-page-'+i,new Date(Date.parse(at)-i*86400000).toISOString());
  const service=createDiscoveryService(f.db,f.repos),first=service.detail('1','1'),next=service.detail('1','1',50);assert.equal(first.useHistory.length,50);assert.equal(first.useEventCount,121);assert.equal(first.nextUseCursor,'50');assert.equal(new Set([...first.useHistory,...next.useHistory].map(e=>e.useEventId)).size,100);
 }finally{f.close();}
});

test('history date scope selects the latest snapshot within that scope rather than hiding earlier observations',()=>{const f=contentFixture();try{const original=f.repos.observations.get('r-1')!,later=new Date(Date.parse(original.observedAt)+86400000).toISOString();f.repos.rounds.create({...f.repos.rounds.get('r')!,roundId:'next-normal'});f.repos.observations.insert({...original,observationId:'next-o',roundId:'next-normal',observedAt:later});const day=new Date(Date.parse(original.observedAt)+7*3600000).toISOString().slice(0,10),items=createDiscoveryService(f.db,f.repos).list({view:'history',from:day,to:day,search:'Product 1'},later).items;assert.equal(items.find(i=>i.product.itemId==='1')?.product.observationId,original.observationId);}finally{f.close();}});
