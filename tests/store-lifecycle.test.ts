import {mkdirSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {prepareRuntimeRound,runRuntimeHost,requestCurrentScan,runStoreFirstScan} from '../src/runtime/host.js';
import {systemHarness,workerProgram} from './helpers/system-harness.js';
import {createStoreOnboarding} from '../src/stores/onboarding.js';
import {StoreLinkError} from '../src/stores/link-resolver.js';
import {createSelectionService} from '../src/core/selection-service.js';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';
import {currentSlotAfterWake} from '../src/runtime/scheduler.js';

test('first scan of a new store attaches a separate committed normal source to today',{timeout:20000},async()=>{
 const f=systemHarness();try{
  const now=new Date(),anchor=prepareRuntimeRound(f.db,f.repos,currentSlotAfterWake(now),f.config,f.identity),at=now.toISOString();
  f.repos.runtime.setJobStatus(anchor.roundId+':fixture-store','complete',at);
  f.repos.runtime.setRoundStatus(anchor.roundId,'complete',at);
  const onboarding=createStoreOnboarding(f.db,f.repos),op=onboarding.queue('https://shopee.co.th/shop/456','supplement-ipc');
  mkdirSync(join(f.directory,'state'),{recursive:true});
  const worker=workerProgram('complete').replace("shopId:'123'","shopId:'456'").replace('/product/123/42','/product/456/42').replaceAll("storeKey:'fixture-store'","storeKey:'shop-456'");
  await onboarding.runNext({verify:async link=>({shopId:'456',name:'New verified store',url:link.url}),scan:(store,record,signal)=>runStoreFirstScan(f.db,f.repos,{stateDir:join(f.directory,'state'),databasePath:f.filename,config:f.config,identity:f.identity,extensionId:'a'.repeat(32),secretHex:'0'.repeat(64),profileOwnerDir:join(f.directory,'profile'),legacyDataDir:join(f.directory,'poc'),workerPath:f.writeWorker('supplement.cjs',worker),now:()=>now},store,record,signal)},new AbortController().signal);
  const done=onboarding.get(op.id)!;
  assert.equal(done.state,'COMPLETE');assert.equal(done.count,1);
  assert.equal(f.repos.rounds.get(done.roundId!)?.purpose,'normal');
  assert.equal(f.repos.rounds.latestNormal()?.roundId,anchor.roundId);
  const daily=createSelectionService(f.db,f.repos).arrange(anchor.roundId,new Date().toISOString());
  assert.equal(daily.selectedCount,1);assert.equal(daily.readiness.completedStores,2);
  assert.equal(f.repos.observations.get(daily.items[0]!.observationId)?.roundId,done.roundId);
 }finally{f.cleanup();}
});

test('same-day recovery preview queues one genuine follow-up only with committed proof and Scan ON',async()=>{
 const f=systemHarness();try{
  const now=new Date(),at=now.toISOString(),anchor=prepareRuntimeRound(f.db,f.repos,currentSlotAfterWake(now),f.config,f.identity);
  f.repos.runtime.setRoundStatus(anchor.roundId,'complete',at);
  f.repos.stores.create({key:'shop-456',name:'New',url:'https://shopee.co.th/shop/456',shopId:'456',limit:50,traits:[]});
  f.repos.rounds.create({...f.identity,roundId:'old-preview',slot:null,purpose:'recovery',status:'complete',startedAt:at,finishedAt:at});
  f.repos.jobs.create({jobId:'old-preview-job',roundId:'old-preview',storeKey:'shop-456',status:'complete',scheduledAt:null});
  const onboarding=createStoreOnboarding(f.db,f.repos),op=onboarding.queue('https://shopee.co.th/shop/456','old-preview-action');
  assert.throws(()=>onboarding.queue(op.input,'daily-store-manual'),/invalid-link/);
  f.repos.settings.set({key:'store-onboarding:'+op.id,value:{record:{...op,storeKey:'shop-456',state:'COMPLETE',step:'scan',roundId:'old-preview',count:0}}});
  assert.equal(onboarding.queueDailySupplement(f.repos.rounds.get(anchor.roundId)!,at),undefined);
  f.repos.runtime.saveStoreEnd('old-preview-job',1,{status:'complete',reason:'end-of-results',count:0,pages:1,runComplete:true});
  const queued=onboarding.queueDailySupplement(f.repos.rounds.get(anchor.roundId)!,at)!;
  assert.equal(queued.state,'QUEUED');assert.equal(queued.roundId,null);assert.equal(queued.storeKey,'shop-456');
  assert.equal(await onboarding.runNext({verify:async()=>{throw Error('not called');},scan:async()=>{throw Error('not called');}},new AbortController().signal,false),false);
  assert.equal(onboarding.queueDailySupplement(f.repos.rounds.get(anchor.roundId)!,at),undefined);
  assert.equal(f.repos.rounds.get('old-preview')?.purpose,'recovery');
 }finally{f.cleanup();}
});
test('archiving last store retains frozen round and collector finishes its snapshot without scheduling empty rounds',{timeout:20000},async()=>{const f=systemHarness();try{const slot={id:'2026-10-10-00',at:Date.parse('2026-10-09T17:00:00Z')},round=prepareRuntimeRound(f.db,f.repos,slot,f.config,f.identity);createStoreOnboarding(f.db,f.repos).archive('fixture-store');let stopped=false;await runRuntimeHost({stateDir:join(f.directory,'state'),databasePath:f.filename,config:f.config,identity:f.identity,extensionId:'a'.repeat(32),secretHex:'0'.repeat(64),profileOwnerDir:join(f.directory,'profile'),legacyDataDir:join(f.directory,'poc'),workerPath:f.writeWorker('worker.cjs',workerProgram('complete')),now:()=>new Date('2026-10-10T03:00:00Z'),onIdle:async()=>{stopped=true;}},()=>stopped);assert.equal(f.repos.jobs.listForRound(round.roundId)[0]?.status,'complete');assert.equal(f.repos.stores.list().length,0);assert.ok(f.repos.stores.get('fixture-store'));assert.equal(f.repos.observations.listForRound(round.roundId).length,1);assert.throws(()=>requestCurrentScan(f.db,f.repos,{...slot,id:'2026-10-11-00'},f.config,f.identity),/no tracked stores/);assert.equal(createSelectionService(f.db,f.repos).read('2026-10-10T03:00:00Z').selectedCount,0);createStoreOnboarding(f.db,f.repos).restore('fixture-store');const next=prepareRuntimeRound(f.db,f.repos,{...slot,id:'2026-10-11-00'},f.config,f.identity);assert.equal(next.config.stores[0]?.shopId,'123');assert.equal(f.repos.observations.listForRound(round.roundId).length,1);}finally{f.cleanup();}});
test('archive retains already-created production jobs and prevents new jobs for later channels',async()=>{const f=contentFixture();try{const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels()){const {id,revision,updatedAt,...value}=c;f.service.updateChannel(id,revision,{...value,presenterAssetId:presenter.id,publishingAccountId:'account-'+id});}const first=startDaily(f.service,'before-archive',new Date().toISOString(),['1:1'],['channel-01']);const old=f.store.jobs(first.id);createStoreOnboarding(f.db,f.repos).archive('s');startDaily(f.service,'after-archive',new Date().toISOString(),['1:1'],['channel-01']);assert.equal(f.store.jobs(first.id).length,old.length);assert.ok(f.service.getJob(old[0]!.id));startDaily(f.service,'new-channel-after-archive',new Date().toISOString(),['1:1'],['channel-02']);assert.equal(f.store.allBatches().flatMap(b=>f.store.jobs(b.id)).some(j=>j.channelId==='channel-02'),false);assert.equal(f.repos.observations.listForRound('r').length,20);assert.equal(f.selection.read(new Date().toISOString()).selectedCount,20);}finally{f.close();}});
test('first store scan runs a real owned IPC worker as recovery and cannot replace normal daily evidence',{timeout:20000},async()=>{
 const f=systemHarness();try{const normal=prepareRuntimeRound(f.db,f.repos,{id:'2026-10-10-00',at:Date.parse('2026-10-09T17:00:00Z')},f.config,f.identity);f.repos.runtime.setJobStatus(normal.roundId+':fixture-store','complete',new Date().toISOString());f.repos.runtime.setRoundStatus(normal.roundId,'complete',new Date().toISOString());const selection=createSelectionService(f.db,f.repos),before=selection.arrange(normal.roundId,'2026-10-10T03:00:00Z');
 mkdirSync(join(f.directory,'state'),{recursive:true});const onboarding=createStoreOnboarding(f.db,f.repos);onboarding.archive('fixture-store');const operation=onboarding.queue('https://shopee.co.th/fixture-store','real-ipc-preview');
 await onboarding.runNext({verify:async link=>({shopId:'123',name:'Fixture verified name',url:link.url}),scan:(store,op,signal)=>runStoreFirstScan(f.db,f.repos,{stateDir:join(f.directory,'state'),databasePath:f.filename,config:f.config,identity:f.identity,extensionId:'a'.repeat(32),secretHex:'0'.repeat(64),profileOwnerDir:join(f.directory,'profile'),legacyDataDir:join(f.directory,'poc'),workerPath:f.writeWorker('preview-worker.cjs',workerProgram('complete'))},store,op,signal)},new AbortController().signal);
 const done=onboarding.get(operation.id)!;assert.equal(done.state,'COMPLETE');assert.equal(done.count,1);assert.equal(f.repos.rounds.get(done.roundId!)?.purpose,'recovery');assert.equal(f.repos.rounds.get(done.roundId!)?.slot,null);assert.equal(f.repos.rounds.latestNormal()?.roundId,normal.roundId);assert.equal(f.repos.observations.isQualified(f.repos.observations.listForRound(done.roundId!)[0]!.observationId),false);assert.deepEqual(selection.read('2026-10-10T03:00:00Z'),before);
 }finally{f.cleanup();}
});
test('onboarding challenge prevents normal Host dispatch and an incomplete terminal preview stays paused',{timeout:20000},async()=>{const f=systemHarness();try{const onboarding=createStoreOnboarding(f.db,f.repos),op=onboarding.queue('https://shopee.co.th/fixture-store','host-session-fence');await onboarding.runNext({verify:async()=>{throw new StoreLinkError('captcha-required');},scan:async()=>{throw Error('no scan');}},new AbortController().signal);let stop=false;const options={stateDir:join(f.directory,'state'),databasePath:f.filename,config:f.config,identity:f.identity,extensionId:'a'.repeat(32),secretHex:'0'.repeat(64),profileOwnerDir:join(f.directory,'profile'),legacyDataDir:join(f.directory,'poc'),workerPath:f.writeWorker('must-not-run.cjs','process.exit(99)'),now:()=>new Date('2026-10-10T03:00:00Z'),onIdle:async()=>{stop=true;}};await runRuntimeHost(options,()=>stop);assert.equal(f.repos.rounds.latestNormal(),undefined);assert.equal(onboarding.sessionPause(),'captcha-required');onboarding.resume(op.id);const round=prepareRuntimeRound(f.db,f.repos,{id:'2026-10-10-00',at:Date.parse('2026-10-09T17:00:00Z')},f.config,f.identity);const previewId='terminal-preview';f.repos.rounds.create({...round.identity,roundId:previewId,slot:null,purpose:'recovery',status:'partial',startedAt:null});f.repos.jobs.create({jobId:previewId+':fixture-store',roundId:previewId,storeKey:'fixture-store',status:'queued',scheduledAt:null});f.repos.runtime.setJobStatus(previewId+':fixture-store','complete',new Date().toISOString());const current=onboarding.get(op.id)!;const result=await runStoreFirstScan(f.db,f.repos,options,f.repos.stores.get('fixture-store')!,{...current,roundId:previewId},new AbortController().signal);assert.equal(result.state,'paused');assert.equal(result.reason,'protocol-incomplete');assert.equal(f.repos.rounds.get(previewId)?.status,'partial');f.repos.runtime.setRoundStatus(previewId,'complete',new Date().toISOString());f.repos.settings.set({key:'runtime:scan-fence',value:{roundId:previewId,reason:'protocol-rejected'}});const fenced=await runStoreFirstScan(f.db,f.repos,options,f.repos.stores.get('fixture-store')!,{...current,roundId:previewId},new AbortController().signal);assert.equal(fenced.state,'paused');assert.equal(fenced.reason,'protocol-rejected');assert.equal(f.repos.rounds.get(previewId)?.status,'complete');}finally{f.cleanup();}});
