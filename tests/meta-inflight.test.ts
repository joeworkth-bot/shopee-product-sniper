import test from 'node:test';
import assert from 'node:assert/strict';
import type {ContentJob,MetaRequest} from '../src/content/contracts.js';
import {classifySlot,summarizeSlots,stalledRequest,type SlotInput} from '../src/content/meta-inflight.js';
import {sha256} from '../src/content/copy-review.js';

const URL_OK='https://www.meta.ai/prompt/abc123';
const job=(over:Partial<ContentJob>&{dataCheck?:{status:string}}={}):ContentJob=>{const {dataCheck,...rest}=over;return {id:'j',state:'DEFERRED',submissions:1,checkpoint:{sendAttempted:true},studio:{version:2,...(dataCheck?{dataCheck}:{})},...rest} as unknown as ContentJob;};
const request=(over:Partial<MetaRequest>={},cp:Record<string,unknown>={}):MetaRequest=>({id:'r',jobId:'j',stage:'ugc',attempt:1,status:'WAITING',promptHash:'h',createdAt:'2026-10-15T00:00:00.000Z',updatedAt:'2026-10-15T00:00:00.000Z',checkpoint:{sendAttempted:true,identityBound:true,conversationUrl:URL_OK,...cp},recovery:{checks:1,nextCheckAt:'2026-10-15T00:03:00.000Z',exhausted:false,reason:'x',scope:'job'},...over} as MetaRequest);
const slot=(over:Partial<SlotInput>={}):SlotInput=>({claim:{},job:job(),request:request(),...over});

test('a bound pending request inside its checks is awaiting',()=>{assert.equal(classifySlot(slot()),'awaiting');});
test('every pending status that is bound counts as awaiting',()=>{for(const status of ['SUBMITTING','SUBMITTED','WAITING'] as const)assert.equal(classifySlot(slot({request:request({status})})),'awaiting',status);});
test('a bound request whose checks are exhausted is stalled, but a manual check makes it awaiting again',()=>{
  const exhausted=request({recovery:{checks:3,nextCheckAt:null,exhausted:true,reason:'x',scope:'job'}});
  assert.equal(classifySlot(slot({request:exhausted})),'stalled');
  assert.equal(classifySlot(slot({request:{...exhausted,recovery:{...exhausted.recovery!,manual:true}}})),'awaiting');
});
test('a request that is sent but not bound to a valid conversation is still sending (unknown)',()=>{
  for(const cp of [{identityBound:false},{conversationUrl:null},{conversationUrl:'https://example.com/x'},{sendAttempted:false}])assert.equal(classifySlot(slot({request:request({},cp)})),'sending',JSON.stringify(cp));
});
test('an exhausted request that is NOT bound never becomes stalled',()=>{assert.equal(classifySlot(slot({request:request({recovery:{checks:3,nextCheckAt:null,exhausted:true,reason:'x',scope:'job'}},{identityBound:false})})),'sending');});
test('a claim without any request yet, or a reserved request, is sending',()=>{
  assert.equal(classifySlot(slot({job:job({state:'QUEUED',submissions:0,checkpoint:null}),request:undefined})),'sending');
  assert.equal(classifySlot(slot({job:job({state:'QUEUED',submissions:0,checkpoint:null}),request:request({status:'RESERVED'},{sendAttempted:false,identityBound:false,conversationUrl:null})})),'sending');
});
test('finished or failed requests are post-result and keep blocking their phone',()=>{for(const status of ['COMPLETED','INVALID','FAILED'] as const)assert.equal(classifySlot(slot({job:job({state:'NEEDS_REVIEW'}),request:request({status})})),'post-result',status);});
test('a blocked request that was never sent is post-result, not in flight',()=>{assert.equal(classifySlot(slot({job:job({state:'BLOCKED',submissions:0,checkpoint:null}),request:request({status:'BLOCKED'},{sendAttempted:false,identityBound:false,conversationUrl:null})})),'post-result');});
test('a released claim and an unsent data-waiting job are released',()=>{
  assert.equal(classifySlot(slot({claim:{releasedAt:'2026-10-15T00:00:00.000Z'}})),'released');
  assert.equal(classifySlot(slot({job:job({state:'BLOCKED',submissions:0,checkpoint:null,dataCheck:{status:'waiting'}}),request:request({status:'RESERVED'},{sendAttempted:false,identityBound:false,conversationUrl:null})})),'released');
});
test('a data-waiting job that was already sent is classified by its request, not released',()=>{assert.equal(classifySlot(slot({job:job({dataCheck:{status:'waiting'}})})),'awaiting');});
test('a cancelled job whose original request is still pending keeps counting',()=>{assert.equal(classifySlot(slot({job:job({state:'CANCELLED'})})),'awaiting');});
test('a missing job is released',()=>{assert.equal(classifySlot(slot({job:undefined})),'released');});
test('summary counts only sending and awaiting toward in-flight; stalled and the rest do not',()=>{
  const stalled=request({recovery:{checks:3,nextCheckAt:null,exhausted:true,reason:'x',scope:'job'}});
  const r=summarizeSlots([slot(),slot(),slot({request:stalled}),slot({job:job({state:'QUEUED',submissions:0,checkpoint:null}),request:undefined}),slot({job:job({state:'NEEDS_REVIEW'}),request:request({status:'COMPLETED'})}),slot({claim:{releasedAt:'x'}})]);
  assert.deepEqual(r,{sending:1,awaiting:2,stalled:1,inFlight:3});
});

// --- independent review follow-ups
test('a request fenced by a session/limit event (account scope) keeps counting and is never stalled',()=>{
  const fenced=request({recovery:{checks:1,nextCheckAt:null,exhausted:true,reason:'captcha',scope:'account'}});
  assert.equal(classifySlot(slot({request:fenced})),'awaiting');
  assert.equal(stalledRequest(fenced),false);
});
test('a legacy scoped wait (exhausted, no identity binding, exact URL and reference ids) does not count against the cap',()=>{
  const prompt='legacy prompt';
  const legacy=request({promptHash:sha256(prompt),recovery:{checks:3,nextCheckAt:null,exhausted:true,reason:'x',scope:'job'}},{prompt,jobId:'j',requestId:'r',stage:'ugc',referenceIds:['101','202']});
  delete (legacy.checkpoint as Record<string,unknown>).identityBound;
  assert.equal(classifySlot(slot({request:legacy})),'stalled');
});

test('bounded original history reads are awaiting during scheduled/checking and stalled only after exhaustion',()=>{
 for(const state of ['scheduled','checking','exhausted','resolved'] as const){
 const r=request({recovery:{checks:3,nextCheckAt:state==='scheduled'?'2999-01-01T00:00:00.000Z':null,exhausted:true,scope:'job',reason:'history',originalRead:{attempts:2,maxAttempts:3,startedAt:'2026-10-21T00:00:00.000Z',deadline:'2026-10-21T00:15:00.000Z',state}}});
 assert.equal(classifySlot(slot({request:r})),['scheduled','checking'].includes(state)?'awaiting':'stalled');
 }
});
