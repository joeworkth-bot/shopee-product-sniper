import assert from 'node:assert/strict';
import test from 'node:test';
import {scoreProduct} from '../src/core/score.js';
import type {ScoreInput,ScoreObservation} from '../src/core/score-types.js';
import {openDatabase} from '../src/storage/database.js';
import {createRepositories} from '../src/storage/repositories.js';
import {createScorePolicyService,DEFAULT_POLICY} from '../src/core/score-policy.js';
import {eligibleUsed,type SelectionCandidate} from '../src/core/selection.js';

const observation=(id:string,roundId:string,at:string,sales:number):ScoreObservation=>({observationId:id,roundId,storeKey:'s',shopId:'1',itemId:id.split('-')[0]!,observedAt:at,postedAt:'2026-10-01T00:00:00Z',dateStatus:'valid',dateIncomplete:false,salesValue:sales,salesPrecision:'exact',salesMetric:'displayed',salesSource:'dom',extraComm:true});
test('custom weights change score while missing evidence stays missing even at zero weight',()=>{
 const current=observation('1-a','a','2026-10-04T00:00:00Z',30),previous=observation('1-b','b','2026-10-03T00:00:00Z',20),beforePrevious=observation('1-c','c','2026-10-02T00:00:00Z',10);
 const input:ScoreInput={current,previous,beforePrevious,storePeers:[current,observation('2-a','a',current.observedAt,1)],livePeers:[{current:observation('2-a','a',current.observedAt,2),previous:observation('2-b','b',previous.observedAt,1)}],used:true,now:current.observedAt};
 const legacy=scoreProduct(input);
 assert.deepEqual(scoreProduct({...input,weights:{store:40,live:30,acceleration:20,freshness:10}} as ScoreInput),legacy);
 assert.equal(scoreProduct({...input,weights:{store:100,live:0,acceleration:0,freshness:0}} as ScoreInput).score,100);
 const missing=scoreProduct({...input,previous:undefined,beforePrevious:undefined,weights:{store:100,live:0,acceleration:0,freshness:0}} as unknown as ScoreInput);
 assert.equal(missing.complete,false);assert.equal(missing.components.live,null);
});
test('policy is effective at Bangkok midnight, keeps pinned cohorts, audits pending replacements and retries',()=>{
 const db=openDatabase(':memory:');try{
  const repos=createRepositories(db),service=createScorePolicyService(db,repos),at='2026-10-09T16:59:59Z';
  service.pin('today',at);
  const draft={weights:{store:100,live:0,acceleration:0,freshness:0},cooldownHours:24,maxUseCycles:1};
  const saved=service.save(draft,0,'policy-command-1',at);assert.equal(saved.pending?.effectiveLocalDate,'2026-10-10');
  assert.deepEqual(service.save(draft,0,'policy-command-1',at),saved);
  assert.equal(service.active(at).revision,0);assert.equal(service.active('2026-10-09T17:00:00Z').revision,1);
  assert.equal(service.forSet('today','2026-10-09T17:00:00Z').revision,0);
  assert.throws(()=>service.save({...draft,weights:{...draft.weights,store:99}},1,'invalid-command',at));
  assert.throws(()=>service.save(draft,0,'stale-command',at),/revision conflict/);
  service.save({...draft,cooldownHours:72},1,'policy-command-2',at);assert.equal(service.read(at).history[0]?.cancelled,true);
  service.cancel(2,'policy-command-3',at);assert.equal(service.read(at).pending,null);assert.equal(service.read(at).history.length,2);
 }finally{db.close();}
});
test('reuse cooldown and total-cycle cap are independent of score weights',()=>{
 const candidate={lastEffectiveUseAt:'2026-10-01T00:00:00Z',scoreComplete:true,storePeerCount:9,livePeerCount:9,beforePreviousAt:'2026-10-01T00:00:00Z',previousDelta:1,currentDelta:2,useCycles:1} as SelectionCandidate;
 assert.equal(eligibleUsed(candidate,'2026-10-02T23:59:59Z'),false);
 assert.equal(eligibleUsed(candidate,'2026-10-03T00:00:00Z'),true);
 assert.equal(eligibleUsed(candidate,'2026-10-03T00:00:00Z',{...DEFAULT_POLICY,maxUseCycles:1}),false);
 assert.equal(eligibleUsed({...candidate,beforePreviousAt:null},'2026-10-03T00:00:00Z',{...DEFAULT_POLICY,weights:{store:100,live:0,acceleration:0,freshness:0}}),false);
});
