import assert from 'node:assert/strict';
import test from 'node:test';
import {openDatabase} from '../src/storage/database.js';
import {createRepositories} from '../src/storage/repositories.js';
import {ensureCurrentRound,nextRunnableJob,queueBlockedByPriorRound,reconcileInterruptedJobs,pauseQueue,manualResume} from '../src/runtime/jobs.js';
import {selectRuntimeSlot,prepareRuntimeRound} from '../src/runtime/host.js';
import {requestScanSessionResume,continuedScanIdentity,acknowledgeRefreshedRoundSource} from '../src/runtime/scan-recovery.js';
import {configSchema} from '../src/contracts.js';
import {hashConfig} from '../src/host.js';
import {beginRuntimeAttempt} from '../src/runtime/ingestion.js';
import {consumeScanDispatch,nextScanDispatch,requestScanRetry,scanRecoveryStatus,recordScanEvent,firstPassFinished,ordinaryScanFailure} from '../src/runtime/scan-recovery.js';
import {createSelectionService} from '../src/core/selection-service.js';
import {createScoreService} from '../src/core/score-service.js';
import {createUseEventService} from '../src/core/use-events.js';
import {createShortlistService} from '../src/core/shortlist.js';
import type {ObservationRecord} from '../src/storage/repositories.js';
import {createApiServer} from '../src/api/server.js';
import {randomUUID} from 'node:crypto';
import {inTransaction} from '../src/storage/database.js';
const identity={configHash:'config',candidateId:'candidate',sourceHash:'source',buildHash:'build',policyHash:'policy',accountRef:'account',profileRef:'profile',sessionEpoch:'epoch'};
const slot={id:'2026-10-09-00',at:Date.parse('2026-10-08T17:00:00Z')};
function fixture(run:(db:ReturnType<typeof openDatabase>,r:ReturnType<typeof createRepositories>,round:string)=>void){
 const db=openDatabase(':memory:'),r=createRepositories(db);
 for(const [i,key] of ['a','b','c'].entries())r.stores.create({key,name:key,url:`https://shopee.co.th/${key}`,shopId:String(i+1),limit:50,traits:[]});
 const round=ensureCurrentRound(db,r,slot,['a','b','c'],identity).roundId;
 try{run(db,r,round);}finally{db.close();}
}
test('ordinary failed store defers behind every first-pass store',()=>fixture((db,r,round)=>{
 r.runtime.setJobStatus(round+':a','failed',new Date().toISOString(),'dom-changed');
 r.runtime.setRoundStatus(round,'failed',new Date().toISOString());
 reconcileInterruptedJobs(db,r,round);
 assert.equal(queueBlockedByPriorRound(r),false);
 assert.equal(nextRunnableJob(r,round)?.storeKey,'b');
}));
test('a new Bangkok slot has priority over ordinary unfinished yesterday',()=>fixture((_db,r)=>{
 const today={id:'2026-10-10-00',at:slot.at+86400000};
 assert.deepEqual(selectRuntimeSlot(r,today),today);
}));
const at='2026-10-09T02:00:00.000Z';
test('dashboard offers explicit checked resume for current-day access-denied without ordinary retry',()=>fixture((db,r,round)=>{
 pauseQueue(db,r,round,'access-denied');
 const status=scanRecoveryStatus(r,round,at);
 assert.equal(Reflect.get(status,'canResume'),true);
 assert.equal(status.canRetry,false);
}));
function sessionInput(r:ReturnType<typeof createRepositories>,round:string,actionId='session-resume-001'){
 const status=scanRecoveryStatus(r,round,at);return {roundId:round,actionId,sessionChecked:true as const,expectedFence:status.fence!,expectedAttempts:status.resumeAttempts};
}
test('checked session resume is scoped, durable, preserves complete shops and cannot replay into another pause',()=>fixture((db,r,round)=>{
 dispatch(db,r,round,'a');end(db,r,round,'a','complete');const o=observation(r,round,'a');
 pauseQueue(db,r,round,'access-denied');const input=sessionInput(r,round),oldRound=r.rounds.get(round);
 requestScanSessionResume(db,r,input,identity,at);assert.equal(scanRecoveryStatus(r,round,at).fence,null);
 assert.equal(r.jobs.get(round+':a')?.status,'complete');assert.equal(r.observations.get(o.observationId)?.observationId,o.observationId);
 assert.equal(r.rounds.get(round)?.sourceHash,oldRound?.sourceHash);
 assert.equal(nextScanDispatch(r,round)?.job.storeKey,'b');
 dispatch(db,r,round,'b');pauseQueue(db,r,round,'captcha-required');
 requestScanSessionResume(db,r,input,identity,at);assert.equal(scanRecoveryStatus(r,round,at).fence,'captcha-required');
 assert.throws(()=>requestScanSessionResume(db,r,{...input,expectedFence:'captcha-required'},identity,at),/conflict/);
 assert.throws(()=>requestScanSessionResume(db,r,{...input,actionId:'session-stale-001'},identity,at),/conflict/);
}));
test('session resume rejects busy, wrong day, changed identities, unknown/protocol/operator/setup reasons and stale attempts',()=>fixture((db,r,round)=>{
 pauseQueue(db,r,round,'access-denied');const body=sessionInput(r,round);
 assert.throws(()=>requestScanSessionResume(db,r,body,identity,at,true),/conflict/);
 assert.throws(()=>requestScanSessionResume(db,r,body,identity,'2026-10-10T02:00:00Z'),/conflict/);
 for(const key of ['configHash','candidateId','buildHash','policyHash','accountRef','profileRef','sessionEpoch'])assert.throws(()=>requestScanSessionResume(db,r,body,{...identity,[key]:'changed'},at),/conflict/);
 assert.throws(()=>requestScanSessionResume(db,r,{...body,expectedAttempts:99},identity,at),/conflict/);
 r.runtime.setJobStatus(round+':b','failed',at,null);assert.equal(scanRecoveryStatus(r,round,at).canResume,false);
 assert.throws(()=>requestScanSessionResume(db,r,body,identity,at),/conflict/);r.runtime.setJobStatus(round+':b','paused',at,'access-denied');
 for(const reason of ['protocol-rejected','operator-pause','setup-required','unknown']){
  r.settings.set({key:'runtime:scan-fence',value:{reason,roundId:round}});
  assert.equal(scanRecoveryStatus(r,round,at).canResume,false);assert.throws(()=>requestScanSessionResume(db,r,{...body,expectedFence:reason},identity,at),/conflict/);
 }
 assert.equal(r.settings.get('scan-session-action:'+body.actionId),undefined);
}));
test('explicit source continuation retains historical round identity and rejects a subsequent unacknowledged source',()=>fixture((db,r,round)=>{
 const config=configSchema.parse({schemaVersion:1,stores:r.stores.list().map(({key,name,url,shopId,limit,traits})=>({key,name,url,shopId,limit,traits})),scheduleHours:[0]}),configHash=hashConfig(config);
 db.prepare('UPDATE rounds SET config_hash=? WHERE round_id=?').run(configHash,round);
 r.settings.set({key:'runtime:round-config:'+round,value:{config}});pauseQueue(db,r,round,'login-required');
 const current={...identity,configHash,sourceHash:'new-installed-source'};
 assert.throws(()=>prepareRuntimeRound(db,r,slot,config,current),/lineage/);
 requestScanSessionResume(db,r,sessionInput(r,round),current,at);
 assert.equal(prepareRuntimeRound(db,r,slot,config,current).identity.sourceHash,'source');
 assert.equal(r.settings.get('runtime:session-continuation:'+round)?.value.toSourceHash,current.sourceHash);
 assert.throws(()=>prepareRuntimeRound(db,r,slot,config,{...current,sourceHash:'unacknowledged'}),/lineage/);
}));
test('ordinary dashboard retry remains available after acknowledged source continuation',()=>fixture((db,r,round)=>{
 const current={...identity,sourceHash:'new-installed-source'};
 pauseQueue(db,r,round,'access-denied');requestScanSessionResume(db,r,sessionInput(r,round),current,at);
 for(const key of ['a','b','c']){dispatch(db,r,round,key);end(db,r,round,key,key==='a'?'partial':'complete');}
 dispatch(db,r,round,'a');end(db,r,round,'a','partial');
 assert.equal(scanRecoveryStatus(r,round,at).canRetry,true);
 requestScanRetry(db,r,{roundId:round,storeKeys:['a'],actionId:'continued-retry-001'},continuedScanIdentity(r,round,current),at);
 assert.equal(nextScanDispatch(r,round)?.phase,'manual-retry');
}));
function dispatch(db:ReturnType<typeof openDatabase>,r:ReturnType<typeof createRepositories>,round:string,key:string){
 const jobId=round+':'+key,attemptId=randomUUID();
 inTransaction(db,()=>{consumeScanDispatch(r,round,jobId,at);beginRuntimeAttempt(db,r,{jobId,attemptId,token:randomUUID(),expectedRoundId:round,expectedPurpose:'normal',expectedConfigHash:identity.configHash,expectedSessionEpoch:identity.sessionEpoch});});
 return attemptId;
}
function end(db:ReturnType<typeof openDatabase>,r:ReturnType<typeof createRepositories>,round:string,key:string,status:'partial'|'complete',reason='dom-changed'){
 const jobId=round+':'+key,state=r.runtime.get(jobId)!;
 r.runtime.setJobStatus(jobId,status,at,status==='complete'?null:reason);r.runtime.setAttemptStatus(state.attemptId,status,at);
 r.runtime.saveStoreEnd(jobId,state.generation,{status,reason,count:r.runtime.observationCount(round,key),pages:1,runComplete:status==='complete'});
 reconcileInterruptedJobs(db,r,round);
}
test('first-pass order, one recovery, durable consumed allowance and manual-only after exhaustion',()=>fixture((db,r,round)=>{
 dispatch(db,r,round,'a');end(db,r,round,'a','partial');
 assert.equal(nextScanDispatch(r,round)?.job.storeKey,'b');
 dispatch(db,r,round,'b');end(db,r,round,'b','complete');
 dispatch(db,r,round,'c');end(db,r,round,'c','complete');
 assert.equal(nextScanDispatch(r,round)?.phase,'automatic-recovery');
 dispatch(db,r,round,'a'); // Simulate restart after durable dispatch consumption, before a result.
 reconcileInterruptedJobs(db,r,round);const reopened=createRepositories(db);
 assert.equal(nextScanDispatch(reopened,round),undefined);
 assert.equal(reopened.runtime.attemptCount(round+':a'),2);
 assert.equal(reopened.rounds.get(round)?.status,'partial');
 assert.equal(scanRecoveryStatus(reopened,round,at).canRetry,true);
 const body={roundId:round,storeKeys:['a'],actionId:'manual-scan-001'};
 requestScanRetry(db,reopened,body,identity,at);requestScanRetry(db,reopened,body,identity,at);
 assert.equal(nextScanDispatch(reopened,round)?.phase,'manual-retry');
 dispatch(db,reopened,round,'a');end(db,reopened,round,'a','partial');
 assert.equal(nextScanDispatch(reopened,round),undefined);
 assert.equal(reopened.runtime.attemptCount(round+':a'),3);
}));
test('retry rejects changed action payload, cross-day, identity, active and completed stores without granting attempts',()=>fixture((db,r,round)=>{
 for(const k of ['a','b','c']){dispatch(db,r,round,k);end(db,r,round,k,k==='a'?'partial':'complete');}
 dispatch(db,r,round,'a');end(db,r,round,'a','partial');
 const body={roundId:round,storeKeys:['a'],actionId:'manual-scan-002'};
 for(const [input,id,time,busy] of [[{...body,storeKeys:['b']},identity,at,false],[body,{...identity,sourceHash:'changed'},at,false],[body,identity,'2026-10-10T02:00:00Z',false],[body,identity,at,true]] as const)
  assert.throws(()=>requestScanRetry(db,r,{...input,storeKeys:[...input.storeKeys]},id,time,busy),/conflict/);
 assert.equal(r.settings.get(`scan-action:${body.actionId}`),undefined);
 db.prepare('UPDATE stores SET is_active = 0 WHERE store_key = ?').run('a');
 assert.equal(scanRecoveryStatus(r,round,at).canRetry,false);
 assert.throws(()=>requestScanRetry(db,r,body,identity,at),/conflict/);
 db.prepare('UPDATE stores SET is_active = 1 WHERE store_key = ?').run('a');
 requestScanRetry(db,r,body,identity,at);
 assert.throws(()=>requestScanRetry(db,r,{...body,storeKeys:['b']},identity,at),/conflict/);
 assert.equal(r.runtime.attemptCount(round+':a'),2);
}));
test('unknown and CAPTCHA pause cannot be bypassed by ordinary recovery or next-day scan',()=>fixture((db,r,round)=>{
 dispatch(db,r,round,'a');end(db,r,round,'a','partial','an-unknown-reason');
 assert.equal(nextScanDispatch(r,round),undefined);assert.equal(queueBlockedByPriorRound(r),true);
 assert.equal(scanRecoveryStatus(r,round,at).canRetry,false);
 assert.throws(()=>requestScanRetry(db,r,{roundId:round,storeKeys:['a'],actionId:'unsafe-retry-001'},identity,at),/conflict/);
}));
test('checked auth resume keeps never-dispatched shops ahead of recovered shop failures',()=>fixture((db,r,round)=>{
 dispatch(db,r,round,'a');
 // Persisted global pause changes untouched B/C state but never grants them an initial attempt.
 pauseQueue(db,r,round,'captcha-required');manualResume(db,r,round,'epoch','account','profile');
 assert.equal(nextScanDispatch(r,round)?.job.storeKey,'b');
 dispatch(db,r,round,'b');end(db,r,round,'b','partial');
 assert.equal(nextScanDispatch(r,round)?.job.storeKey,'c');
 assert.equal(nextScanDispatch(r,round)?.phase,'first-pass');
 dispatch(db,r,round,'c');end(db,r,round,'c','complete');
 assert.equal(nextScanDispatch(r,round)?.job.storeKey,'a');dispatch(db,r,round,'a');end(db,r,round,'a','complete');
}));
function observation(r:ReturnType<typeof createRepositories>,round:string,key:string):ObservationRecord{
 const shopId=r.stores.get(key)!.shopId!,o:ObservationRecord={observationId:round+'-obs-'+key,roundId:round,storeKey:key,shopId,itemId:'1',title:key,imageUrl:null,productUrl:`https://shopee.co.th/product/${shopId}/1`,observedAt:at,postedAt:at,price:null,rating:null,salesValue:null,salesRaw:null,salesPrecision:'unknown',salesMetric:'displayed',salesSource:'dom',extraComm:true,identityEvidence:'configured-shop',adapterVersion:'v4',pageIndex:0,cardText:key,badge:'ExtraCOMM',evidenceSource:'react',rawCtime:1,historicalSold:null,periodSold:null,dateStatus:'valid',dateSource:'react',dateCandidates:[],dateIncomplete:false};r.observations.insert(o);return o;
}
test('partial store qualification and first-pass barrier protect score/daily/use/shortlist, stable refill',()=>fixture((db,r,round)=>{
 r.settings.set({key:'api:daily-target',value:{count:2}});const a=observation(r,round,'a'),b=observation(r,round,'b'),c=observation(r,round,'c'),selection=createSelectionService(db,r);
 dispatch(db,r,round,'a');end(db,r,round,'a','partial');dispatch(db,r,round,'b');end(db,r,round,'b','complete');
 assert.equal(r.observations.isQualified(b.observationId),true);assert.equal(r.observations.isQualified(a.observationId),false);
 assert.equal(firstPassFinished(r,round),false);assert.equal(selection.refresh(at).selectedCount,0);
 createScoreService(db,r).recompute(b.observationId,at);assert.throws(()=>createScoreService(db,r).recompute(a.observationId,at),/complete/);
 assert.throws(()=>createUseEventService(db,r).markUsed(a.observationId,'invalid-use-001',at),/complete/);
 createShortlistService(db,r).save(b.observationId);assert.throws(()=>createShortlistService(db,r).save(a.observationId),/normal/);
 dispatch(db,r,round,'c');end(db,r,round,'c','partial');const first=selection.arrange(round,at);
 assert.equal(first.selectedCount,1);assert.equal(first.readiness.state,'partial-ready');assert.equal(first.items[0]?.observationId,b.observationId);
 createUseEventService(db,r).markUsed(b.observationId,'valid-use-001',at);
 dispatch(db,r,round,'a');end(db,r,round,'a','complete');const filled=selection.arrange(round,at);
 assert.equal(filled.selectedCount,2);assert.equal(filled.items.find(i=>i.observationId===b.observationId)?.status,'used');
 assert.equal(filled.items.some(i=>i.observationId===c.observationId),false);
 assert.equal(r.observations.firstSeenAt(a.shopId,a.itemId),at);assert.equal(r.observations.latestForProduct(c.shopId,c.itemId),undefined);
 assert.equal(selection.refresh('2026-10-10T02:00:00Z').selectedCount,0);
}));
test('incident log is durable, paged, deduplicated and never includes arbitrary secret text',()=>fixture((_db,r,round)=>{
 const event={eventId:'incident-1',roundId:round,jobId:null,attemptId:null,at,level:'warning' as const,code:'store-deferred',phase:'first-pass',storeKey:'a',detail:'Bearer secret-token-cookie'};
 recordScanEvent(r,event);recordScanEvent(r,event);recordScanEvent(r,{...event,eventId:'incident-2',detail:'dom-changed'});
 assert.equal(r.scanEvents.page(round,1).length,1);assert.equal(r.scanEvents.page(round,1,'incident-1')[0]?.eventId,'incident-2');
 assert.equal(r.scanEvents.page(round)[0]?.detail,'unknown');assert.equal(r.scanEvents.page(round).length,2);
 assert.throws(()=>r.scanEvents.page(round,2,'fake'),/cursor/);
}));
test('authenticated retry/log API preserves token/Origin and replay guards',async()=>{
 const db=openDatabase(':memory:'),r=createRepositories(db);r.stores.create({key:'a',name:'a',url:'https://shopee.co.th/a',shopId:'1',limit:50,traits:[]});
 const round=ensureCurrentRound(db,r,slot,['a'],identity).roundId;
 for(let n=0;n<2;n++){dispatch(db,r,round,'a');end(db,r,round,'a','partial');}
 const token='s'.repeat(40),api=createApiServer({db,repos:r,token,allowedOrigins:['http://127.0.0.1:5173'],scanState:()=>({busy:false,now:at}),commands:{scan:()=>'',pause:()=>'',resume:()=>'',retry:body=>requestScanRetry(db,r,body,identity,at)}}),body={roundId:round,storeKeys:['a'],actionId:'api-manual-001'},headers={authorization:'Bearer '+token,origin:'http://127.0.0.1:5173'};
 try{
 assert.equal((await api.inject({method:'POST',url:'/api/v1/scan/retry',payload:body})).statusCode,401);
 assert.equal((await api.inject({method:'POST',url:'/api/v1/scan/retry',payload:body,headers:{...headers,origin:'http://evil.test'}})).statusCode,403);
 for(let n=0;n<2;n++)assert.equal((await api.inject({method:'POST',url:'/api/v1/scan/retry',payload:body,headers})).statusCode,202);
 assert.equal((await api.inject({method:'POST',url:'/api/v1/scan/retry',payload:{...body,storeKeys:['fake']},headers})).statusCode,409);
 const logs=await api.inject({method:'GET',url:'/api/v1/scan/logs?roundId='+round,headers});assert.equal(logs.statusCode,200);assert.equal(logs.json().items.filter((e:{code:string})=>e.code==='manual-requested').length,1);
 assert.equal((await api.inject({method:'GET',url:'/api/v1/scan/logs?roundId='+round+'&limit=101',headers})).statusCode,400);
 }finally{await api.close();db.close();}
});
test('checked session API requires authentication, Origin, literal confirmation and strict fenced input',async()=>{
 const db=openDatabase(':memory:'),r=createRepositories(db);r.stores.create({key:'a',name:'a',url:'https://shopee.co.th/a',shopId:'1',limit:50,traits:[]});
 const round=ensureCurrentRound(db,r,slot,['a'],identity).roundId;pauseQueue(db,r,round,'access-denied');const token='s'.repeat(40),body=sessionInput(r,round);
 const api=createApiServer({db,repos:r,token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>'',resumeScanSession:b=>requestScanSessionResume(db,r,b,identity,at)}}),headers={authorization:'Bearer '+token,origin:'http://127.0.0.1:5173'};
 try{
  const post=(payload:Record<string,unknown>,h:Record<string,string>=headers)=>api.inject({method:'POST',url:'/api/v1/scan/session-resume',payload,headers:h});
  assert.equal((await post(body,{})).statusCode,401);assert.equal((await post(body,{...headers,origin:'http://evil.test'})).statusCode,403);
  assert.equal((await post({...body,sessionChecked:false})).statusCode,400);assert.equal((await post({...body,extra:'ignored'})).statusCode,400);
  assert.equal((await post(body)).statusCode,202);assert.equal((await post(body)).statusCode,202);
  assert.equal(r.scanEvents.page(round).filter(e=>e.code==='session-resume').length,1);
 }finally{await api.close();db.close();}
});
test('ledger-backed completion never admits missing or contradictory store proof as legacy normal data',()=>fixture((db,r,round)=>{
 const o=observation(r,round,'a');dispatch(db,r,round,'a');
 for(const k of ['a','b','c'])r.runtime.setJobStatus(round+':'+k,'complete',at);
 r.runtime.setRoundStatus(round,'complete',at);
 assert.equal(r.observations.isQualified(o.observationId),false);
 r.runtime.saveStoreEnd(round+':a',1,{status:'complete',reason:'end-of-results',count:1,pages:1,runComplete:false});
 assert.equal(r.observations.isQualified(o.observationId),false);
 assert.throws(()=>createUseEventService(db,r).markUsed(o.observationId,'unsafe-proof-001',at),/complete/);
}));
test('all actual ordinary budget reasons defer but ownership/session reasons fail closed',()=>{
 for(const reason of ['page-budget','time-budget','dom-changed','sort-unverified','navigation-failed','worker-failed'])assert.equal(ordinaryScanFailure(reason),true);
 for(const reason of ['captcha-required','login-required','setup-required','identity-mismatch','browser-closed','unexpected'])assert.equal(ordinaryScanFailure(reason),false);
});

test('running phase reads its durable ledger without granting retries or mutating status',()=>fixture((db,r,round)=>{
 dispatch(db,r,round,'a');
 for(const phase of ['first-pass','automatic-recovery','manual-retry','invalid-private-phase',undefined]){
  const old=r.settings.get('scan-ledger:'+round+':a')!.value;
  r.settings.set({key:'scan-ledger:'+round+':a',value:{...old,phase}});
  const before=db.serialize();const status=scanRecoveryStatus(r,round,at);
  assert.equal(status.phase,phase==='automatic-recovery'||phase==='manual-retry'?phase:'first-pass');
  assert.equal(status.canRetry,false);assert.deepEqual(db.serialize(),before);
 }
 r.settings.set({key:'runtime:scan-fence',value:{reason:'captcha-required',roundId:round}});
 const before=db.serialize();const paused=scanRecoveryStatus(r,round,at);
 assert.equal(paused.phase,'account-paused');assert.equal(paused.canRetry,false);assert.deepEqual(db.serialize(),before);
}));
test('autostart refresh source continuation allows unfenced active round without mutating historical round identity',()=>fixture((db,r,round)=>{
 const config=configSchema.parse({schemaVersion:1,stores:r.stores.list().map(({key,name,url,shopId,limit,traits})=>({key,name,url,shopId,limit,traits})),scheduleHours:[0]}),configHash=hashConfig(config);
 db.prepare('UPDATE rounds SET config_hash=? WHERE round_id=?').run(configHash,round);
 r.settings.set({key:'runtime:round-config:'+round,value:{config}});
 const seedIdentity={...identity,configHash:'seed-config-hash'},current={...seedIdentity,sourceHash:'refreshed-source'};
 assert.equal(acknowledgeRefreshedRoundSource(db,r,{...current,buildHash:'changed-build'},'refresh-001',at),false);
 assert.equal(acknowledgeRefreshedRoundSource(db,r,current,'refresh-002',at),true);
 assert.equal(prepareRuntimeRound(db,r,slot,config,current).identity.sourceHash,'source');
 assert.equal(r.rounds.get(round)?.sourceHash,'source');
 assert.throws(()=>prepareRuntimeRound(db,r,slot,config,{...current,sourceHash:'unacknowledged-source'}),/lineage/);
 pauseQueue(db,r,round,'login-required');
 assert.equal(acknowledgeRefreshedRoundSource(db,r,{...current,sourceHash:'after-pause-source'},'refresh-003',at),false);
}));
