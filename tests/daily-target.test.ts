import assert from 'node:assert/strict';
import test from 'node:test';
import {openDatabase} from '../src/storage/database.js';
import {createRepositories,type ObservationRecord} from '../src/storage/repositories.js';
import {createSelectionService} from '../src/core/selection-service.js';
import {createDailyTargetService,type TargetAdapter} from '../src/core/daily-target.js';
const at='2026-10-09T01:00:00Z';
test('legacy target/account-cap disagreement gets a durable reconciliation revision before new admission',()=>{
 const db=openDatabase(':memory:');try{const repos=createRepositories(db);repos.settings.set({key:'api:daily-target',value:{count:30}});let mirror=20;
  const adapter:TargetAdapter={currentCount:()=>mirror,protectedProducts:()=>[],unstartedJobs:()=>0,apply:n=>{mirror=n;}};
  const service=createDailyTargetService(db,repos,adapter);assert.equal(service.read().state,'applying');assert.equal(service.read().revision,1);assert.equal(mirror,20);service.reconcile();assert.equal(mirror,30);assert.equal(service.read().state,'applied');assert.equal(createDailyTargetService(db,repos,adapter).read().revision,1);
 }finally{db.close();}
});
test('target preview is pure; shrink holds tail, grow restores identities and snapshots; crash reconciles',()=>{
 const db=openDatabase(':memory:');try{
  const repos=createRepositories(db);repos.stores.create({key:'s',name:'Store',url:'https://shopee.co.th/s',shopId:'1',limit:100,traits:[]});
  repos.rounds.create({roundId:'r',slot:'2026-10-09-00',purpose:'normal',status:'complete',startedAt:at,finishedAt:at,configHash:null,candidateId:null,sourceHash:null,buildHash:null,policyHash:null,accountRef:null,profileRef:null,sessionEpoch:null});
  for(let i=1;i<=30;i++)repos.observations.insert({observationId:'o'+i,roundId:'r',storeKey:'s',shopId:'1',itemId:String(i),title:'product '+i,imageUrl:null,productUrl:'https://shopee.co.th/item-i.1.'+i,observedAt:at,postedAt:'2026-10-08T00:00:00Z',price:null,rating:null,salesValue:null,salesRaw:null,salesPrecision:'unknown',salesMetric:'displayed',salesSource:'dom',extraComm:true,identityEvidence:'configured-shop',adapterVersion:'v4',pageIndex:0,cardText:'product',badge:'ExtraCOMM',evidenceSource:'react',rawCtime:1,historicalSold:null,periodSold:null,dateStatus:'valid',dateSource:'react',dateCandidates:[],dateIncomplete:false} as ObservationRecord);
  const selection=createSelectionService(db,repos),original=selection.refresh(at),ids=original.items.map(i=>i.dailyItemId),snapshots=db.prepare('SELECT * FROM daily_score_snapshots ORDER BY daily_item_id').all();
  let fault=false,mirror=20,heldMirror:string[]=[];const adapter:TargetAdapter={protectedProducts:()=>['1:1','1:2'],unstartedJobs:(_s,k)=>k.length*6,apply:(n,_r,h)=>{if(fault)throw Error('drive down');mirror=n;heldMirror=h;}};
  const service=createDailyTargetService(db,repos,adapter),preview=service.preview(10,at);assert.equal(selection.read(at).targetCount,20);assert.equal(preview.holdProducts,10);assert.equal(preview.holdJobs,60);
  const shrunk=service.apply(10,preview.revision,preview.fingerprint,'shrink-command',at);assert.equal(shrunk.daily.selectedCount,10);assert.equal(mirror,10);assert.equal(heldMirror.length,10);
  const smaller=service.preview(5,at);service.apply(5,smaller.revision,smaller.fingerprint,'shrink-again-command',at);assert.equal(heldMirror.length,15);
  const partialGrow=service.preview(15,at);service.apply(15,partialGrow.revision,partialGrow.fingerprint,'partial-grow-command',at);assert.equal(heldMirror.length,5);
  const grow=service.preview(20,at);const restored=service.apply(20,grow.revision,grow.fingerprint,'restore-command',at);assert.deepEqual(restored.daily.items.map(i=>i.dailyItemId),ids);assert.deepEqual(db.prepare('SELECT * FROM daily_score_snapshots ORDER BY daily_item_id').all(),snapshots);
  const increase=service.preview(30,at);fault=true;assert.throws(()=>service.apply(30,increase.revision,increase.fingerprint,'increase-command',at),/drive down/);assert.equal(service.read().state,'applying');fault=false;
  const restarted=createDailyTargetService(db,repos,adapter);assert.equal(restarted.reconcile().state,'applied');assert.equal(mirror,30);assert.equal(selection.read(at).selectedCount,30);
  const tiny=restarted.preview(1,at);const protectedResult=restarted.apply(1,tiny.revision,tiny.fingerprint,'tiny-command',at);assert.equal(protectedResult.daily.selectedCount,2);
  assert.deepEqual(restarted.apply(1,tiny.revision,tiny.fingerprint,'tiny-command',at),protectedResult);
  assert.equal(restarted.preview(50,at).count,50);
  assert.throws(()=>restarted.preview(51,at),/1–50/);
 }finally{db.close();}
});
