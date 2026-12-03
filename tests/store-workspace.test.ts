import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixtureProduct,fixturePng} from './content-fixtures.js';
import {createStoreWorkspace} from '../src/core/store-workspace.js';
import {createStoreOnboarding} from '../src/stores/onboarding.js';
import {createApiServer} from '../src/api/server.js';
import {createShortlistService} from '../src/core/shortlist.js';
import {bangkokDate} from '../src/core/use-events.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';

test('completed linked new-store scan fills today and keeps its actual source; recovery and failed stores stay out',async()=>{
 const f=contentFixture(),at=new Date().toISOString();try{
  const date=bangkokDate(at),identity={candidateId:'fixture',sourceHash:'source',buildHash:'build',configHash:'config',policyHash:'policy',accountRef:'account',profileRef:'profile',sessionEpoch:'session'};
  f.db.prepare("UPDATE rounds SET slot=? WHERE round_id='r'").run(date+'-00');
  f.db.prepare("UPDATE daily_sets SET target_count=22,status='draft'").run();
  f.repos.jobs.create({jobId:'anchor-job',roundId:'r',storeKey:'s',status:'complete',scheduledAt:at});
  f.selection.arrange('r',at);
  const original=f.repos.observations.get('r-1')!;
  for(const [id,shop,purpose,status] of [['new','2','normal','complete'],['failed','3','normal','failed'],['preview','4','recovery','complete']] as const){
   f.repos.stores.create({key:id,name:id,url:'https://shopee.co.th/'+id,shopId:shop,limit:50,traits:[]});
   f.repos.rounds.create({...identity,roundId:id,slot:null,purpose,status,startedAt:at,finishedAt:at});
   f.repos.jobs.create({jobId:id+'-job',roundId:id,storeKey:id,status,scheduledAt:at});
   f.repos.settings.set({key:'runtime:daily-supplement:'+id,value:{anchorRoundId:'r',storeKey:id}});
   f.repos.settings.set({key:'scan-ledger:'+id+'-job',value:{firstUsed:true}});
   if(status==='complete')f.repos.runtime.saveStoreEnd(id+'-job',1,{status,reason:'limit-reached',count:1,pages:1,runComplete:true});
   f.repos.observations.insert({...original,observationId:id+'-observation',roundId:id,storeKey:id,shopId:shop,productUrl:`https://shopee.co.th/product/${shop}/1`,observedAt:at});
  }
  const selected=f.selection.arrange('r',at);
  assert.equal(selected.selectedCount,21);
  assert.equal(selected.sourceRoundId,'r');
  assert.equal(selected.items.find(i=>i.shopId==='2')?.observationId,'new-observation');
  assert.equal(selected.items.some(i=>i.shopId==='3'||i.shopId==='4'),false);
  const stores=createStoreWorkspace(f.db,f.repos).read(at);
  assert.equal(stores.summary.completedStores,2);
  assert.equal(stores.summary.totalStores,3);
  assert.equal(stores.stores.find(s=>s.key==='new')?.scan.status,'complete');
  assert.equal(stores.stores.find(s=>s.key==='failed')?.scan.status,'failed');
  assert.equal(stores.stores.find(s=>s.key==='preview')?.scan.status,null);
  assert.deepEqual(f.selection.arrange('r',at),selected);
  const channel=f.store.channels()[0]!,presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
  f.store.putChannel({...channel,revision:channel.revision+1,presenterAssetId:presenter.id});
  const batch=startDaily(f.service,'supplement-fixture',at,['2:1'],[channel.id]);
  assert.equal(batch.jobs.length,1);
  assert.equal(batch.jobs[0]!.studio?.sourceRoundId,'new');
  assert.equal(batch.jobs[0]!.product.observationId,'new-observation');
  f.repos.settings.set({key:'runtime:scan-fence',value:{roundId:'new',reason:'protocol-rejected'}});
  assert.equal(f.repos.observations.isQualified('new-observation'),false);
  assert.equal(createStoreWorkspace(f.db,f.repos).read(at).stores.find(s=>s.key==='new')?.scan.status,'paused');
 }finally{f.close();}
});

test('store overview aggregates the entire normal cohort without admitting previews or losing unknown data',()=>{
 const f=contentFixture(),at=new Date().toISOString();try{
  for(let index=21;index<=55;index++)fixtureProduct(f.repos,String(index),at);
  const original=f.repos.observations.get('r-1')!;
  f.repos.rounds.create({...f.repos.rounds.get('r')!,roundId:'dedupe-normal',slot:'fixture-1',startedAt:at,finishedAt:at});
  f.repos.observations.insert({...original,observationId:'normal-newer-one',roundId:'dedupe-normal',observedAt:at});
  f.repos.stores.create({key:'partial-store',name:'Partial store',url:'https://shopee.co.th/partial',shopId:'2',limit:50,traits:[]});
  f.repos.stores.create({key:'archived-store',name:'Archived store',url:'https://shopee.co.th/archived',shopId:'3',limit:50,traits:[]});
  createStoreOnboarding(f.db,f.repos).archive('archived-store');
  f.repos.rounds.create({...f.repos.rounds.get('r')!,roundId:'partial-normal',slot:'fixture-2',status:'partial',startedAt:at,finishedAt:at});
  f.repos.jobs.create({jobId:'partial-job',roundId:'partial-normal',storeKey:'partial-store',status:'failed',scheduledAt:at,startedAt:at,finishedAt:at,failureReason:'dom-changed'});
  for(let index=1;index<=3;index++)f.repos.observations.insert({...original,observationId:'partial-'+index,roundId:'partial-normal',storeKey:'partial-store',shopId:'2',itemId:String(index),observedAt:at});
  for(const purpose of ['probe','recovery'] as const){f.repos.rounds.create({...f.repos.rounds.get('r')!,roundId:purpose,purpose,startedAt:at});f.repos.observations.insert({...original,observationId:purpose+'-only',roundId:purpose,itemId:purpose==='probe'?'900':'901',observedAt:at});}
  const before=f.db.prepare('SELECT total_changes() n').get(),result=createStoreWorkspace(f.db,f.repos).read(at);
  assert.equal(result.summary.scanned,58);assert.equal(result.summary.eligible,55);assert.equal(result.summary.selected,20);assert.equal(result.summary.waiting,3);
  assert.equal(result.summary.tracked,2);assert.equal(result.summary.attentionStores,1);
  assert.equal(result.stores.find(store=>store.key==='s')?.products.scanned,55,'must include rows beyond the 25-item product page and deduplicate identities');
  const partial=result.stores.find(store=>store.key==='partial-store')!;assert.equal(partial.scan.status,'failed');assert.equal(partial.scan.reason,'dom-changed');assert.equal(partial.products.eligible,0);assert.equal(partial.products.waiting,3);
  const archived=result.stores.find(store=>store.key==='archived-store')!;assert.equal(archived.active,false);assert.equal(archived.scan.observationCount,null);assert.equal(archived.scan.lastNormalAt,null);
  assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),before,'summary read must not write state');
  assert.equal(f.repos.observations.get('r-1')?.salesValue,null);assert.equal(f.repos.observations.get('r-1')?.salesPrecision,'unknown');
 }finally{f.close();}
});

test('new and archived stores have honest empty states while existing frozen daily membership stays intact',()=>{
 const f=contentFixture();try{createStoreOnboarding(f.db,f.repos).archive('s');const result=createStoreWorkspace(f.db,f.repos).read();assert.equal(result.summary.tracked,0);assert.equal(result.summary.scanned,20);assert.equal(result.summary.selected,20);assert.equal(result.summary.eligible,0);assert.equal(result.stores[0]!.active,false);assert.equal(result.stores[0]!.scan.status,null);assert.equal(f.selection.read(new Date().toISOString()).selectedCount,20);}finally{f.close();}
});

test('store workspace endpoint requires authentication and reads independently of Content availability',async()=>{
 const f=contentFixture(),token='store-workspace-fixture-token-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],commands:{scan:()=>{throw Error('must not scan');},pause:()=>'',resume:()=>''}});try{
  const unauthorized=await api.inject({url:'/api/v1/discovery/stores'});assert.equal(unauthorized.statusCode,401);
  const before=f.db.prepare('SELECT total_changes() n').get(),result=await api.inject({url:'/api/v1/discovery/stores',headers:{authorization:'Bearer '+token}});assert.equal(result.statusCode,200,result.body);assert.equal(result.json().summary.scanned,20);assert.equal(result.json().stores.length,1);assert.deepEqual(f.db.prepare('SELECT total_changes() n').get(),before);
  createShortlistService(f.db,f.repos).save('r-1','Saved fixture');const saved=await api.inject({url:'/api/v1/shortlist',headers:{authorization:'Bearer '+token}});assert.equal(saved.statusCode,200);assert.equal(saved.json().items[0].title,'Product 1');assert.equal(saved.json().items[0].storeName,'Store');assert.equal(saved.json().items[0].note,'Saved fixture');
 }finally{await api.close();f.close();}
});
