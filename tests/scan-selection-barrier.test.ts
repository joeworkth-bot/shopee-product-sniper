import assert from 'node:assert/strict';
import test from 'node:test';
import {openDatabase} from '../src/storage/database.js';
import {createRepositories,type ObservationRecord} from '../src/storage/repositories.js';
import {createSelectionService} from '../src/core/selection-service.js';
import {createDiscoveryService} from '../src/core/discovery.js';
import {ensureCurrentRound,pauseQueue} from '../src/runtime/jobs.js';
import {firstPassFinished,requestScanSessionResume,scanRecoveryStatus} from '../src/runtime/scan-recovery.js';

const identity={configHash:'fixture-config',candidateId:'fixture-candidate',sourceHash:'fixture-source',buildHash:'fixture-build',policyHash:'fixture-policy',accountRef:'fixture-account',profileRef:'fixture-profile',sessionEpoch:'fixture-epoch'};
const earlyAt='2026-10-24T17:04:26Z',finalAt='2026-10-24T17:08:05Z';
function fixture(run:(f:ReturnType<typeof setup>)=>void){const f=setup();try{run(f);}finally{f.db.close();}}
function setup(){
  const db=openDatabase(':memory:'),repos=createRepositories(db);
  const keys=['old-store','challenge-store','new-store'];
  for(const [index,key] of keys.entries())repos.stores.create({key,name:key,url:'https://shopee.co.th/'+key,shopId:String(index+1),limit:50,traits:[]});
  const roundId=ensureCurrentRound(db,repos,{id:'2026-10-25-00',at:Date.parse('2026-10-24T17:00:00Z')},keys,identity).roundId;
  repos.settings.set({key:'api:daily-target',value:{count:1}});
  const observe=(storeKey:string,shopId:string,postedAt:string,observedAt:string)=>{
    const observation:ObservationRecord={observationId:storeKey,roundId,storeKey,shopId,itemId:'1',title:storeKey,imageUrl:null,productUrl:'https://shopee.co.th/product/'+shopId+'/1',observedAt,postedAt,price:null,rating:null,salesValue:null,salesRaw:null,salesPrecision:'unknown',salesMetric:'displayed',salesSource:'dom',extraComm:true,identityEvidence:'configured-shop',adapterVersion:'fixture',pageIndex:0,cardText:'fixture',badge:'ExtraCOMM',evidenceSource:'react',rawCtime:1,historicalSold:null,periodSold:null,dateStatus:'valid',dateSource:'react',dateCandidates:[],dateIncomplete:false};
    repos.observations.insert(observation);
  };
  const end=(key:string,status:'complete'|'partial')=>{
    repos.runtime.setJobStatus(roundId+':'+key,status,earlyAt,status==='partial'?'network':null);
    repos.settings.set({key:'scan-ledger:'+roundId+':'+key,value:{firstUsed:true}});
    repos.runtime.saveStoreEnd(roundId+':'+key,1,{status,reason:status==='complete'?'limit-reached':'network',count:1,pages:1,runComplete:status==='complete'});
  };
  const selection=createSelectionService(db,repos);
  return {db,repos,roundId,observe,end,selection};
}

test('CAPTCHA before an unvisited store cannot freeze older products; checked continuation selects globally then stays fixed',()=>fixture(f=>{
  f.end('old-store','complete');f.observe('old-store','1','2026-10-06T10:00:00Z','2026-10-24T17:03:00Z');
  assert.equal(firstPassFinished(f.repos,f.roundId),false);
  pauseQueue(f.db,f.repos,f.roundId,'captcha-required');
  assert.equal(firstPassFinished(f.repos,f.roundId),false,'A pause is not proof that the unvisited store had its first attempt');
  assert.equal(f.selection.arrange(f.roundId,earlyAt).selectedCount,0);
  assert.equal(f.repos.dailySets.getByDate('2026-10-25'),undefined);
  const status=scanRecoveryStatus(f.repos,f.roundId,earlyAt);
  assert.equal(status.canResume,true);
  requestScanSessionResume(f.db,f.repos,{roundId:f.roundId,actionId:'fixture-checked-resume',sessionChecked:true,expectedFence:'captcha-required',expectedAttempts:status.resumeAttempts},identity,earlyAt);
  f.observe('new-store','3','2026-10-22T08:50:20Z','2026-10-24T17:06:58Z');
  f.end('new-store','complete');f.end('challenge-store','complete');f.repos.runtime.setRoundStatus(f.roundId,'complete',finalAt);
  const final=f.selection.arrange(f.roundId,finalAt);
  assert.deepEqual(final.items.map(item=>item.shopId),['3']);assert.equal(final.status,'fixed');
  assert.deepEqual(f.selection.arrange(f.roundId,finalAt),final);
  const displayed=createDiscoveryService(f.db,f.repos).list({sort:'priority'},finalAt);
  assert.equal(displayed.items[0]?.product.shopId,'3');assert.equal(displayed.items[0]?.selected,true);
  f.observe('challenge-store','2','2026-10-23T08:50:20Z',finalAt);
  assert.deepEqual(f.selection.refresh(finalAt).items,final.items,'Later evidence must not silently reshuffle an already fixed set');
}));

test('ordinary partial first-pass completion remains eligible after every store had an attempt',()=>fixture(f=>{
  f.observe('old-store','1','2026-10-06T10:00:00Z',earlyAt);f.end('old-store','complete');
  f.end('challenge-store','partial');
  assert.equal(firstPassFinished(f.repos,f.roundId),false);
  f.observe('new-store','3','2026-10-22T08:50:20Z',earlyAt);f.end('new-store','complete');
  f.repos.runtime.setRoundStatus(f.roundId,'partial',earlyAt);
  assert.equal(firstPassFinished(f.repos,f.roundId),true);
  assert.deepEqual(f.selection.arrange(f.roundId,earlyAt).items.map(item=>item.shopId),['3']);
}));

test('a pause after all first attempts does not discard qualified partial-source selection',()=>fixture(f=>{
  f.observe('old-store','1','2026-10-06T10:00:00Z',earlyAt);f.end('old-store','complete');
  f.end('challenge-store','partial');f.end('new-store','partial');
  pauseQueue(f.db,f.repos,f.roundId,'captcha-required');
  assert.equal(firstPassFinished(f.repos,f.roundId),true);
  assert.deepEqual(f.selection.arrange(f.roundId,earlyAt).items.map(item=>item.shopId),['1']);
  assert.equal(scanRecoveryStatus(f.repos,f.roundId,earlyAt).fence,'captcha-required','Selection must not clear the session fence');
}));

test('legacy completed normal sources remain first-pass compatible',()=>{
  const db=openDatabase(':memory:');try{
    const repos=createRepositories(db);repos.rounds.create({roundId:'legacy-complete',slot:'2026-10-25-00',purpose:'normal',status:'complete',startedAt:earlyAt,finishedAt:earlyAt,configHash:null,candidateId:null,sourceHash:null,buildHash:null,policyHash:null,accountRef:null,profileRef:null,sessionEpoch:null});
    assert.equal(firstPassFinished(repos,'legacy-complete'),true);
  }finally{db.close();}
});
