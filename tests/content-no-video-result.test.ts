import test from 'node:test';import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';import {saveImage} from '../src/content/media.js';import {startDaily} from '../src/content/daily.js';import {ContentCoordinator} from '../src/content/coordinator.js';import type {ResultObservation} from '../src/content/contracts.js';import type {MetaRunner} from '../src/content/meta-runner.js';
import {createMetaBrokerRunner,BrokerTransportFailure,type MetaBrokerTransport} from '../src/content/meta-broker.js';import {ProductionRecovery} from '../src/content/production-recovery.js';import {noVideoSnapshot,confirmedNoVideo,noVideoCommand,deadlineObservation,commitExhaustedNoVideo} from '../src/content/no-video-result.js';import {readFileSync} from 'node:fs';import {AndroidQueue} from '../src/android/queue.js';import {setChannelControl,channelControl} from '../src/content/lifecycle.js';
import {ContentStore,openContentDatabase} from '../src/content/database.js';import {ContentService} from '../src/content/service.js';
async function setup(managed=false){const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');const q=managed?new AndroidQueue(f.store):null;if(q){q.putDevice(0,{serial:'NO_VIDEO_PHONE',name:'Fixture phone',systemPort:8230,paused:false});const p=q.policy();q.setPolicy(p.revision,{...p.value,enabled:true,productionEnabled:true,publishingEnabled:true});}for(const [index,c]of f.store.channels().entries()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:presenter.id,...(managed?{deviceId:'NO_VIDEO_PHONE',publishingAccountId:'account'+index}:{})});if(q){const now=f.store.channel(id)!;q.putBinding(0,{channelId:id,channelRevision:now.revision,serial:'NO_VIDEO_PHONE',accountId:now.publishingAccountId!,order:index+1,enabled:true,paused:false});setChannelControl(f.store,id,channelControl(f.store,id).revision,'ACTIVE');}}f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename,resultCheckDelaySeconds:180});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');const batch=startDaily(f.service,'no-video-run',new Date().toISOString(),['1:1']);for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}return {...f,batch};}
test('legacy identified broker original checks consume finite budget and configured delay without another send',async()=>{const f=await setup(),ops:string[]=[];const runner:MetaRunner=async(c,emit)=>{ops.push(c.operation);const cp:Record<string,unknown>={...c.checkpoint,jobId:c.jobId,requestId:c.requestId,stage:c.stage,prompt:c.prompt,references:c.references.map(r=>({path:r.path,sha256:r.sha256,role:r.role})),sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/'+c.requestId};mkdirSync(c.output,{recursive:true});writeFileSync(join(c.output,'ugc-checkpoint.json'),JSON.stringify(cp));await emit({type:c.operation==='generate'?'submitted':'checkpoint',checkpoint:cp});return {type:'waiting',checkpoint:cp,reason:'No video yet'};};runner.accountBroker=true;runner.close=async()=>{};const coordinator=new ContentCoordinator(f.service,runner);try{await coordinator.tick();const job=f.store.jobs(f.batch.id).find(j=>j.operationId)!;assert.ok(job);const legacy=f.store.request(job.operationId!)!;delete legacy.receivePolicy;delete legacy.recovery!.windowStartedAt;delete legacy.recovery!.windowDeadline;legacy.recovery!.maxChecks=3;legacy.recovery!.windowSeconds=180;f.store.putRequest(legacy);for(let i=1;i<=3;i++){const r=f.store.request(job.operationId!)!;r.recovery!.nextCheckAt='2000-01-01T00:00:00.000Z';f.store.putRequest(r);await coordinator.tick();const current=f.store.request(r.id)!;assert.equal(current.recovery!.checks,i);assert.equal(current.recovery!.exhausted,i===3);if(i<3)assert.ok(Date.parse(current.recovery!.nextCheckAt!)-Date.now()>170000,'honor 180 second configured delay');}assert.equal(ops.filter(x=>x==='generate').length,1);assert.equal(ops.filter(x=>x==='resume').length,3);assert.equal(f.store.job(job.id)!.submissions,1);assert.equal(f.store.request(job.operationId!)!.status,'WAITING','absence alone never claims human confirmation');}finally{await coordinator.stop();f.close();}});

async function sentFixture(maxRetries=1){const f=await setup(true),recovery=new ProductionRecovery(f.store,f.repos);recovery.setPolicy(1,{maxRetries,failureLimit:3},'no-video-policy');const admitted=f.store.jobs(f.batch.id)[0]!;recovery.admit(admitted);let active=0,peak=0,closed=0;let observation:ResultObservation|undefined,sessionFailure=false,transportFailure=false;const sends:Array<{jobId:string;requestId:string;excluded:string[]}>=[];
 const factory=()=>{let open=false;const transport:MetaBrokerTransport={async run(c,emit){if(!open){open=true;active++;peak=Math.max(peak,active);}const cp:Record<string,unknown>={...c.checkpoint,jobId:c.jobId,requestId:c.requestId,stage:c.stage,prompt:c.prompt,references:c.references.map(r=>({path:r.path,sha256:r.sha256,role:r.role})),sendAttempted:true,identityBound:true,conversationUrl:c.conversationUrl??'https://www.meta.ai/prompt/'+c.requestId};if(sessionFailure)cp.blockedCode='META_SESSION';else delete cp.blockedCode;mkdirSync(c.output,{recursive:true});writeFileSync(join(c.output,'ugc-checkpoint.json'),JSON.stringify(cp));if(c.operation==='generate')sends.push({jobId:c.jobId,requestId:c.requestId,excluded:c.excludedConversationUrls??[]});await emit({type:c.operation==='generate'?'submitted':'checkpoint',checkpoint:cp});if(transportFailure)throw new BrokerTransportFailure('Fixture original-read transport closed');if(sessionFailure)return {type:'blocked',checkpoint:cp,code:'META_SESSION',reason:'Fixture session needs manual action'};return {type:'waiting',checkpoint:cp,reason:observation==='history_unreadable'?'ยังอ่านประวัติแชทของ Meta ไม่ได้หลังรอ 10 วินาที':'No video yet',...(observation?{observation}:{})};},async close(){if(open){active--;closed++;open=false;}}};return createMetaBrokerRunner({transport});};
 const coordinator=new ContentCoordinator(f.service,factory(),{runnerFactory:factory});await coordinator.tick();const job=f.store.jobs(f.batch.id).find(j=>j.operationId)!;recovery.admit(job);const preview=noVideoSnapshot(f.service,job.id),body={fingerprint:preview.fingerprint,expectedUpdatedAt:preview.expectedUpdatedAt,conversationUrl:preview.conversationUrl,operatorConfirmedNoVideo:true as const,note:'Human inspected this exact original conversation; no video exists'};return {...f,recovery,coordinator,job,preview,body,sends,factory,setTransportFailure:(value:boolean)=>{transportFailure=value;},setSessionFailure:(value:boolean)=>{sessionFailure=value;},setObservation:(value:ResultObservation)=>{observation=value;},metrics:()=>({active,peak,closed})};}
test('operator no-video attestation closes one broker and produces one configured retry in the same process',async()=>{const f=await sentFixture();try{const oldRequest=f.job.operationId!,cp=readFileSync(f.preview.files[0]!.path),result=await f.coordinator.confirmNoVideo(f.job.id,'no-video-command-one',f.body);assert.equal(result.requestId,oldRequest);assert.equal(f.store.request(oldRequest)!.status,'FAILED');assert.equal(f.store.job(f.job.id)!.submissions,1);assert.deepEqual(readFileSync(f.preview.files[0]!.path),cp);assert.equal(confirmedNoVideo(f.store,f.store.job(f.job.id)!),true);assert.equal(f.service.unresolved(f.store.job(f.job.id)!),false);assert.equal(f.metrics().active,0);assert.equal(f.metrics().closed,1);assert.deepEqual(await f.coordinator.confirmNoVideo(f.job.id,'no-video-command-one',f.body),result);assert.equal(f.metrics().closed,1);assert.equal(noVideoCommand(f.store,f.job.id,'no-video-command-one').recorded,true);for(let n=0;n<3&&f.sends.length<2;n++)await f.coordinator.tick();assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,1);const chain=f.recovery.chain(f.job.id)!;assert.equal(chain.jobIds.length,2,JSON.stringify(chain));assert.notEqual(chain.activeJobId,f.job.id);assert.equal(f.sends.filter(s=>s.requestId===oldRequest).length,1);assert.equal(f.sends.length,2,'retry reaches a different actual broker request');assert.notEqual(f.sends[1]!.requestId,oldRequest);assert.ok(f.sends[1]!.excluded.includes(f.job.conversationUrl!));assert.equal(f.metrics().peak,1,'never two live transports');assert.equal(f.recovery.status().consecutiveFailures,0,'not terminal until configured retry is exhausted');const child=f.service.getJob(chain.activeJobId),p=noVideoSnapshot(f.service,child.id);await f.coordinator.confirmNoVideo(child.id,'no-video-second-attempt',{...f.body,fingerprint:p.fingerprint,expectedUpdatedAt:p.expectedUpdatedAt,conversationUrl:p.conversationUrl});await f.coordinator.tick();assert.equal(f.recovery.chain(child.id)!.state,'failed');assert.equal(f.recovery.status().consecutiveFailures,1);assert.equal(f.sends.filter(send=>chain.jobIds.includes(send.jobId)).length,2,'no third generation within the exhausted logical chain');}finally{await f.coordinator.stop();f.close();}});
test('zero retry budget finalizes one failure without generating another request',async()=>{const f=await sentFixture(0);try{await f.coordinator.confirmNoVideo(f.job.id,'no-video-zero-policy',f.body);await f.coordinator.tick();assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,0);assert.equal(f.recovery.chain(f.job.id)!.state,'failed');assert.equal(f.recovery.status().consecutiveFailures,1);assert.equal(f.sends.filter(s=>s.jobId===f.job.id).length,1);assert.equal(f.recovery.chain(f.job.id)!.jobIds.length,1);}finally{await f.coordinator.stop();f.close();}});
for(const drift of ['wrong-conversation','wrong-job','physical-checkpoint','physical-video','partial-video','reference-bytes','late-result','busy','unknown-identity','changed-body'] as const)test('no-video confirmation rejects '+drift,async()=>{const f=await sentFixture();try{let release:(()=>void)|undefined;const b={...f.body};if(drift==='wrong-conversation')b.conversationUrl='https://www.meta.ai/prompt/other';if(drift==='wrong-job')b.fingerprint='0'.repeat(64);if(drift==='physical-checkpoint')writeFileSync(f.preview.files[0]!.path,JSON.stringify({...f.job.checkpoint,completed:true}));if(drift==='physical-video')writeFileSync(join(f.service.outputPath(f.job),'video.mp4'),'unregistered late video');if(drift==='partial-video')writeFileSync(join(f.service.outputPath(f.job),'video.partial'),'incomplete download');if(drift==='reference-bytes')writeFileSync(f.preview.files[1]!.path,'changed');if(drift==='late-result'){const r=f.store.request(f.job.operationId!)!;r.status='COMPLETED';f.store.putRequest(r);}if(drift==='busy')release=f.service.claimJobOperation(f.job.id);if(drift==='unknown-identity'){const r=f.store.request(f.job.operationId!)!;r.checkpoint={...r.checkpoint,identityBound:false};f.store.putRequest(r);}if(drift==='changed-body'){await f.coordinator.confirmNoVideo(f.job.id,'no-video-reject-drift',b);b.note='different disposition';}
 await assert.rejects(f.coordinator.confirmNoVideo(f.job.id,'no-video-reject-drift',b));release?.();if(drift!=='changed-body')assert.equal(noVideoCommand(f.store,f.job.id,'no-video-reject-drift').recorded,false);assert.equal(f.sends.length,1);assert.equal(f.store.job(f.job.id)!.submissions,1);
 }finally{await f.coordinator.stop();f.close();}});

test('account broker without close cannot commit or create a replacement',async()=>{const f=await sentFixture();const close=f.coordinator.runner.close!;try{delete f.coordinator.runner.close;await assert.rejects(f.coordinator.confirmNoVideo(f.job.id,'no-video-requires-close',f.body),/replacement/);assert.equal(f.store.request(f.job.operationId!)!.status,'WAITING');assert.equal(noVideoCommand(f.store,f.job.id,'no-video-requires-close').recorded,false);assert.equal(f.metrics().active,1);}finally{f.coordinator.runner.close=close;await f.coordinator.stop();f.close();}});
test('a result arriving while the old broker closes prevents confirmation',async()=>{const f=await sentFixture(),close=f.coordinator.runner.close!;try{f.coordinator.runner.close=async()=>{await close();writeFileSync(join(f.service.outputPath(f.job),'video.mp4'),'late original result');};await assert.rejects(f.coordinator.confirmNoVideo(f.job.id,'no-video-late-close',f.body),/result/);assert.equal(f.store.request(f.job.operationId!)!.status,'WAITING');assert.equal(noVideoCommand(f.store,f.job.id,'no-video-late-close').recorded,false);assert.equal(f.sends.length,1);}finally{await f.coordinator.stop();f.close();}});
test('a physical result arriving after attestation fences automatic retry',async()=>{const f=await sentFixture();try{await f.coordinator.confirmNoVideo(f.job.id,'no-video-late-after-commit',f.body);writeFileSync(join(f.service.outputPath(f.job),'video.mp4'),'late original result');assert.equal(confirmedNoVideo(f.store,f.store.job(f.job.id)!),false);await f.coordinator.tick();assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,0);assert.equal(f.sends.length,1);}finally{await f.coordinator.stop();f.close();}});

test('three confirmed failed logical jobs stop production but preserve upload controls',async()=>{const f=await sentFixture(0);try{for(let n=0;n<3;n++){const sent=f.sends[n]!;assert.ok(sent);const p=noVideoSnapshot(f.service,sent.jobId);await f.coordinator.confirmNoVideo(sent.jobId,'no-video-failure-limit-'+n,{...f.body,fingerprint:p.fingerprint,expectedUpdatedAt:p.expectedUpdatedAt,conversationUrl:p.conversationUrl});await f.coordinator.tick();}const status=f.recovery.status();assert.equal(status.consecutiveFailures,3);assert.ok(status.stop);assert.equal(status.issues.length,3);const q=new AndroidQueue(f.store);assert.equal(q.policy().value.productionEnabled,false);assert.equal(q.policy().value.publishingEnabled,true);const before=f.sends.length;await f.coordinator.tick();assert.equal(f.sends.length,before);for(const chain of f.recovery.chains())assert.equal(chain.retriesUsed,0);}finally{await f.coordinator.stop();f.close();}});
test('durable attestation and lost ACK replay survive a fresh SQLite connection and coordinator',async()=>{const f=await sentFixture();let next:ContentCoordinator|undefined,db:ReturnType<typeof openContentDatabase>|undefined;try{const result=await f.coordinator.confirmNoVideo(f.job.id,'no-video-restart-command',f.body);await f.coordinator.stop();db=openContentDatabase(f.root);const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);next=new ContentCoordinator(service,f.factory(),{runnerFactory:f.factory});assert.equal(confirmedNoVideo(store,service.getJob(f.job.id)),true);assert.deepEqual(await next.confirmNoVideo(f.job.id,'no-video-restart-command',f.body),result);assert.equal(f.metrics().closed,1,'lost ACK replay never closes another broker');for(let n=0;n<3&&f.sends.length<2;n++)await next.tick();assert.equal(new ProductionRecovery(store).chain(f.job.id)!.retriesUsed,1);assert.equal(f.sends.filter(send=>send.requestId===f.job.operationId).length,1);assert.equal(f.sends.length,2);}finally{await next?.stop();db?.close();await f.coordinator.stop();f.close();}});
test('later Production OFF prevents provider generation after the confirmed failure',async()=>{const f=await sentFixture();try{await f.coordinator.confirmNoVideo(f.job.id,'no-video-later-control-off',f.body);const q=new AndroidQueue(f.store),policy=q.policy();q.setPolicy(policy.revision,{...policy.value,productionEnabled:false});f.repos.settings.set({key:'workspace:controls',value:{revision:2,state:'applied',desired:{scan:true,production:false,upload:true}}});for(let n=0;n<3;n++)await f.coordinator.tick();assert.equal(f.sends.length,1);assert.equal(q.policy().value.productionEnabled,false);assert.equal(q.policy().value.publishingEnabled,true);}finally{await f.coordinator.stop();f.close();}});

// --- meta-inflight-cap-20261015: other bound requests may be pending while the operator confirms one clip has no video
function otherPending(f:Awaited<ReturnType<typeof sentFixture>>,bound:boolean){const other=f.store.jobs(f.batch.id).find(j=>j.id!==f.job.id)!;f.store.putRequest({id:'other-pending-'+(bound?'bound':'unbound'),jobId:other.id,stage:other.stage,attempt:1,status:'WAITING',promptHash:'other',checkpoint:{sendAttempted:true,identityBound:bound,conversationUrl:bound?'https://www.meta.ai/prompt/otherbound':null},createdAt:other.createdAt,updatedAt:other.updatedAt,recovery:{checks:1,nextCheckAt:'2999-01-01T00:00:00.000Z',exhausted:false,reason:'waiting',scope:'job'}});return 'other-pending-'+(bound?'bound':'unbound');}
test('another bound request that is still waiting does not block the no-video preview',async()=>{const f=await sentFixture();try{otherPending(f,true);assert.doesNotThrow(()=>noVideoSnapshot(f.service,f.job.id));}finally{await f.coordinator.stop();f.close();}});
test('another request that is not yet bound to a conversation still blocks the no-video preview',async()=>{const f=await sentFixture();try{otherPending(f,false);assert.throws(()=>noVideoSnapshot(f.service,f.job.id),/Another original request/);}finally{await f.coordinator.stop();f.close();}});
test('confirming no-video with another bound request waiting closes only the confirmed request and leaves the other untouched',async()=>{const f=await sentFixture();try{const id=otherPending(f,true),before=JSON.stringify(f.store.request(id)),p=noVideoSnapshot(f.service,f.job.id);const result=await f.coordinator.confirmNoVideo(f.job.id,'no-video-with-peer',{...f.body,fingerprint:p.fingerprint,expectedUpdatedAt:p.expectedUpdatedAt,conversationUrl:p.conversationUrl});assert.equal(f.store.request(result.requestId)!.status,'FAILED');assert.equal(JSON.stringify(f.store.request(id)),before);assert.equal(f.store.request(id)!.status,'WAITING');}finally{await f.coordinator.stop();f.close();}});


const exhaustOriginal=(f:Awaited<ReturnType<typeof sentFixture>>,id:string)=>{const j=f.service.getJob(id),r=f.store.request(j.operationId!)!;r.recovery={...r.recovery!,windowDeadline:'2000-01-01T00:00:00.000Z',checks:17,nextCheckAt:null,exhausted:true,manual:false,scope:'job',reason:'ยังไม่พบวิดีโอในคำตอบของ Meta',observation:'no_video'};f.store.putRequest(r);};
test('adaptive deadline after seventeen checks automatically retries once, preserve original evidence, then fail and advance',async()=>{
 const f=await sentFixture();try{
 const cp=readFileSync(f.preview.files[0]!.path);exhaustOriginal(f,f.job.id);await f.coordinator.tick();
 const chain=f.recovery.chain(f.job.id)!;assert.equal(chain.retriesUsed,1);assert.notEqual(chain.activeJobId,f.job.id);assert.equal(f.store.request(f.job.operationId!)!.status,'FAILED');assert.deepEqual(readFileSync(f.preview.files[0]!.path),cp);assert.equal(f.sends.length,2);assert.equal(f.metrics().peak,1);
 const child=f.service.getJob(chain.activeJobId);assert.equal(child.channelId,f.job.channelId);assert.equal(child.product.itemId,f.job.product.itemId);assert.equal(child.plan.videoPrompt,f.job.plan.videoPrompt);exhaustOriginal(f,child.id);await f.coordinator.tick();
 assert.equal(f.recovery.chain(child.id)!.state,'failed');assert.equal(f.recovery.chain(child.id)!.retriesUsed,1);assert.match(f.recovery.chain(child.id)!.issue!.reason,/เวลารับผล/);assert.equal(f.sends.filter(x=>chain.jobIds.includes(x.jobId)).length,2);assert.equal(f.sends.length,3,'next logical job can run');
 }finally{await f.coordinator.stop();f.close();}
});
for(const fence of ['two-checks','manual','session','unknown','download','partial','wrong-reason','off'] as const)test('automatic no-video deadline respects '+fence,async()=>{
 const f=await sentFixture();try{exhaustOriginal(f,f.job.id);const r=f.store.request(f.job.operationId!)!;
 if(fence==='two-checks'){delete r.receivePolicy;delete r.recovery!.windowDeadline;r.recovery!.checks=2;}
 if(fence==='manual')r.recovery!.manual=true;
 if(fence==='session')r.recovery!.scope='account';
 if(fence==='unknown')r.checkpoint={...r.checkpoint,identityBound:false};
 if(fence==='wrong-reason'){r.recovery!.reason='ข้อความ prompt ล่าสุดในแชทไม่ตรงกับคำขอเดิม';r.recovery!.observation='unclassified';}
 if(fence==='download'||fence==='partial')writeFileSync(join(f.service.outputPath(f.job),fence==='download'?'video.mp4':'video.partial'),'late result');
 if(fence==='off'){const q=new AndroidQueue(f.store),policy=q.policy();q.setPolicy(policy.revision,{...policy.value,productionEnabled:false});}
 f.store.putRequest(r);await f.coordinator.tick();assert.equal(f.store.request(r.id)!.status,'WAITING');assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,0);assert.equal(f.sends.filter(x=>x.jobId===f.job.id).length,1);
 }finally{await f.coordinator.stop();f.close();}
});

test('previously skipped deadline chain is counted exactly once after automatic recovery exhausts',async()=>{
 const f=await sentFixture(0);try{
 const originalSequence=f.recovery.chain(f.job.id)!.sequence;
 const state=f.store.cached<any>('production-recovery:state')!;state.processedSequence=originalSequence;f.store.cache('production-recovery:state',state);
 exhaustOriginal(f,f.job.id);await f.coordinator.tick();
 const c=f.recovery.chain(f.job.id)!;assert.equal(c.sequence,originalSequence);assert.ok(c.outcomeSequence!>originalSequence);assert.equal(c.state,'failed');assert.equal(f.recovery.status().consecutiveFailures,1);
 const r=new ProductionRecovery(f.store,f.repos);r.trackDeadlineOutcome(f.job.id);r.failed(f.service.getJob(f.job.id));assert.equal(r.status().consecutiveFailures,1);
 }finally{await f.coordinator.stop();f.close();}
});

import {sha256} from '../src/content/copy-review.js';
import {isolatedRestoredRequest,isolatedProduct} from '../src/content/recovery.js';

function isolatedHistoricalPeer(f:Awaited<ReturnType<typeof sentFixture>>){
 const j=f.store.jobs(f.batch.id).find(j=>j.id!==f.job.id)!;
 // A different product: this peer must stay fenced across all its channels.
 j.id='isolated-historical-job';j.product={...j.product,shopId:'historical-shop',itemId:'historical-item'};
 const id='isolated-historical-request',prompt='Historical request';
 const cp={jobId:j.id,requestId:id,stage:'ugc',sendAttempted:true,identityBound:false,prompt};
 j.stage='ugc';j.state='DEFERRED';j.operationId=id;j.checkpoint=cp;j.submissions=1;
 f.service.saveJob(j);
 f.store.putRequest({id,jobId:j.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:sha256(prompt),checkpoint:cp,createdAt:j.createdAt,updatedAt:j.updatedAt,recovery:{checks:3,nextCheckAt:null,exhausted:true,scope:'job',reason:'Unidentified original'}});
 f.store.cache('product-restored-job:'+j.id,{at:j.updatedAt});
 return {jobId:j.id,requestId:id,productId:'historical-shop:historical-item'};
}

test('isolated historical unknown peer does not strand an unrelated exhausted no-video recovery',async()=>{
 const f=await sentFixture();try{
 const peer=isolatedHistoricalPeer(f),before=JSON.stringify(f.store.request(peer.requestId)),beforeJob=JSON.stringify(f.store.job(peer.jobId));
 assert.equal(isolatedRestoredRequest(f.service,f.store.request(peer.requestId)!),true);
 exhaustOriginal(f,f.job.id);await f.coordinator.tick();
 const chain=f.recovery.chain(f.job.id)!;
 assert.equal(chain.retriesUsed,1,'configured recovery must not be stranded by an already isolated peer');
 assert.equal(f.store.request(f.job.operationId!)!.status,'FAILED');
 assert.equal(f.sends.filter(x=>chain.jobIds.includes(x.jobId)).length,2);
 assert.equal(f.metrics().peak,1);
 exhaustOriginal(f,chain.activeJobId);await f.coordinator.tick();
 assert.equal(f.recovery.chain(f.job.id)!.state,'failed');
 assert.equal(f.recovery.status().consecutiveFailures,1);
 assert.equal(JSON.stringify(f.store.request(peer.requestId)),before);
 assert.equal(JSON.stringify(f.store.job(peer.jobId)),beforeJob);
 assert.equal(isolatedProduct(f.service,peer.productId),true);
 assert.equal(f.sends.some(x=>x.jobId===peer.jobId),false);
 }finally{await f.coordinator.stop();f.close();}
});

for(const invalid of ['manual','account-scope','not-exhausted','prompt-drift','blocked-session'] as const)test('unknown peer still blocks deadline recovery when isolation fails: '+invalid,async()=>{
 const f=await sentFixture();try{
 const peer=isolatedHistoricalPeer(f),r=f.store.request(peer.requestId)!;
 if(invalid==='manual')r.recovery!.manual=true;
 if(invalid==='account-scope')r.recovery!.scope='account';
 if(invalid==='not-exhausted')r.recovery!.exhausted=false;
 if(invalid==='prompt-drift')r.promptHash='0'.repeat(64);
 if(invalid==='blocked-session')r.checkpoint={...r.checkpoint,blockedCode:'META_SESSION'};
 f.store.putRequest(r);exhaustOriginal(f,f.job.id);
 assert.equal(isolatedRestoredRequest(f.service,r),false);
 assert.throws(()=>noVideoSnapshot(f.service,f.job.id),/Another original request/);
 await f.coordinator.tick();
 assert.equal(f.store.request(f.job.operationId!)!.status,'WAITING');
 assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,0);
 assert.equal(f.sends.length,1);
 }finally{await f.coordinator.stop();f.close();}
});


test('no-response exhaustion retries once then fails and advances instead of remaining active',async()=>{
 const f=await sentFixture();try{
 for(let attempt=0;attempt<2;attempt++){
  const chain=f.recovery.chain(f.job.id)!,j=f.service.getJob(chain.activeJobId),r=f.store.request(j.operationId!)!;
  const cp={...j.checkpoint,responseCount:0};j.checkpoint=cp;r.checkpoint=cp;
  writeFileSync(join(f.service.outputPath(j),'ugc-checkpoint.json'),JSON.stringify(cp));f.service.saveJob(j);
  r.recovery={...r.recovery!,windowDeadline:'2000-01-01T00:00:00.000Z',checks:3,exhausted:true,nextCheckAt:null,scope:'job',manual:false,observation:'no_response',reason:'ยังไม่พบคำตอบจาก Meta ในแชทนี้ (พบ 0 ข้อความ ต้องมากกว่า 0)'};f.store.putRequest(r);
  await f.coordinator.tick();
  assert.equal(f.store.request(r.id)!.status,'FAILED','local timeout must close the original round');
 }
 const chain=f.recovery.chain(f.job.id)!;assert.equal(chain.state,'failed');assert.equal(chain.retriesUsed,1);assert.equal(chain.jobIds.length,2);
 assert.equal(f.sends.filter(x=>chain.jobIds.includes(x.jobId)).length,2);assert.equal(f.recovery.status().consecutiveFailures,1);assert.equal(f.metrics().peak,1);
 }finally{await f.coordinator.stop();f.close();}
});


test('deadline classification recognizes verified legacy no-response and refuses ambiguous or transport evidence',()=>{
 const request:Parameters<typeof deadlineObservation>[0]={id:'deadline',jobId:'job',stage:'ugc',attempt:1,status:'WAITING',promptHash:'fixture',createdAt:'2026-10-21T00:00:00.000Z',updatedAt:'2026-10-21T00:00:00.000Z',recovery:{checks:3,exhausted:true,nextCheckAt:null,scope:'job',reason:'ยังไม่พบคำตอบจาก Meta ในแชทนี้ (พบ 0 ข้อความ ต้องมากกว่า 0)'},checkpoint:{responseCount:0}};
 assert.equal(deadlineObservation(request),'no_response');
 assert.equal(deadlineObservation({...request,checkpoint:{responseCount:1}}),null);
 request.recovery!.reason='ยังไม่พบคำตอบจาก Meta ในแชทนี้ (พบ 1 ข้อความ ต้องมากกว่า 0)';assert.equal(deadlineObservation(request),null);
 request.recovery!.reason='ยังไม่พบวิดีโอในคำตอบของ Meta';assert.equal(deadlineObservation(request),'no_video');
 request.recovery!.observation='unclassified';assert.equal(deadlineObservation(request),null,'transport failure never inherits a stale empty-result reason');
 request.recovery!.observation='response_in_progress';assert.equal(deadlineObservation(request),null);
 request.recovery!.observation='no_response';request.recovery!.reason='translated message';assert.equal(deadlineObservation(request),'no_response');
});

for(const maxRetries of [0,2])test('typed no-response honors configured retry budget '+maxRetries,async()=>{
 const f=await sentFixture(maxRetries);try{
 for(let attempt=0;attempt<=maxRetries;attempt++){
  const chain=f.recovery.chain(f.job.id)!,j=f.service.getJob(chain.activeJobId),r=f.store.request(j.operationId!)!;
  r.recovery={...r.recovery!,windowDeadline:'2000-01-01T00:00:00.000Z',observation:'no_response',checks:3,exhausted:true,nextCheckAt:null,scope:'job',manual:false,reason:'typed no response'};f.store.putRequest(r);
  await f.coordinator.tick();
 }
 const chain=f.recovery.chain(f.job.id)!;assert.equal(chain.state,'failed');assert.equal(chain.retriesUsed,maxRetries);assert.equal(chain.jobIds.length,maxRetries+1);
 assert.equal(f.sends.filter(x=>chain.jobIds.includes(x.jobId)).length,maxRetries+1);assert.equal(f.recovery.status().consecutiveFailures,1);
 const original=f.service.getJob(f.job.id),request=f.store.request(original.operationId!)!;
 assert.equal(request.resolution?.providerOutcome,'unknown');assert.equal(request.resolution?.observation,'no_response');
 const saved=structuredClone(request);delete request.resolution;f.store.putRequest(request);assert.equal(confirmedNoVideo(f.store,original),false,'removing resolution invalidates a new receipt');f.store.putRequest(saved);
 assert.equal(confirmedNoVideo(f.store,original),true);
 const receipt=commitExhaustedNoVideo(f.service,original.id);assert.equal(receipt.requestId,request.id);
 assert.equal(f.recovery.status().consecutiveFailures,1,'idempotent replay cannot count failure twice');
 }finally{await f.coordinator.stop();f.close();}
});

test('legacy no-response target is recovered without rewriting its checkpoint',async()=>{
 const f=await sentFixture(0);try{
 const j=f.service.getJob(f.job.id),r=f.store.request(j.operationId!)!,cp={...j.checkpoint,responseCount:0};j.checkpoint=cp;r.checkpoint=cp;
 const path=join(f.service.outputPath(j),'ugc-checkpoint.json');writeFileSync(path,JSON.stringify(cp));f.service.saveJob(j);
 delete r.receivePolicy;r.recovery={checks:3,exhausted:true,nextCheckAt:null,scope:'job',reason:'ยังไม่พบคำตอบจาก Meta ในแชทนี้ (พบ 0 ข้อความ ต้องมากกว่า 0)'};f.store.putRequest(r);
 const before=readFileSync(path);await f.coordinator.tick();assert.equal(f.recovery.chain(j.id)!.state,'failed');assert.deepEqual(readFileSync(path),before);assert.equal(f.store.request(r.id)!.resolution?.providerOutcome,'unknown');
 }finally{await f.coordinator.stop();f.close();}
});

test('no-response checks cannot finish before configured deadline or when physical result appeared',async()=>{
 for(const blocked of ['future','partial'] as const){const f=await sentFixture(0);try{
 const r=f.store.request(f.job.operationId!)!;r.recovery={...r.recovery!,windowDeadline:'2000-01-01T00:00:00.000Z',observation:'no_response',checks:3,exhausted:true,nextCheckAt:null,scope:'job',reason:'typed no response',...(blocked==='future'?{windowDeadline:'2999-01-01T00:00:00.000Z'}:{})};f.store.putRequest(r);
 if(blocked==='partial')writeFileSync(join(f.service.outputPath(f.job),'video.partial'),'late media');await f.coordinator.tick();
 assert.equal(f.store.request(r.id)!.status,'WAITING');assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,0);assert.ok(f.store.cached('production-deadline-blocked:'+f.job.id));
 }finally{await f.coordinator.stop();f.close();}}
});


test('delayed callback cannot revive a persisted deadline-closed request',async()=>{
 const f=await setup(true);let closed:{job:unknown;request:unknown}|undefined;
 const runner:MetaRunner=async(c,emit)=>{
  const cp:Record<string,unknown>={...c.checkpoint,jobId:c.jobId,requestId:c.requestId,stage:c.stage,sendAttempted:true,identityBound:true,conversationUrl:'https://www.meta.ai/prompt/'+c.requestId};
  await emit({type:'submitted',checkpoint:cp});
  const j=f.service.getJob(c.jobId),r=f.store.request(c.requestId)!;r.status='FAILED';r.resolution={kind:'result_deadline',observation:'no_response',providerOutcome:'unknown',receiptId:'simulated-closed-owner',at:new Date().toISOString()};j.state='NEEDS_FIX';j.error='closed timeout';f.store.putRequest(r);f.service.saveJob(j);closed={job:f.store.job(j.id),request:f.store.request(r.id)};
  await emit({type:'checkpoint',checkpoint:cp});return {type:'waiting',checkpoint:cp};
 };
 const coordinator=new ContentCoordinator(f.service,runner);try{await coordinator.tick();assert.ok(closed);const job=f.store.jobs(f.batch.id).find(j=>j.operationId)!;
 assert.deepEqual(f.store.job(job.id),closed.job);assert.deepEqual(f.store.request(job.operationId!),closed.request);assert.equal(f.store.packages().length,0);assert.ok(f.store.cached('production-late-result:'+job.id));
 }finally{await coordinator.stop();f.close();}
});


test('exhausted unreadable original history gets a scheduled recovery instead of silently stalling',async()=>{
 const f=await sentFixture();try{
  const r=f.store.request(f.job.operationId!)!;
  r.recovery={...r.recovery!,windowDeadline:'2000-01-01T00:00:00.000Z',checks:3,exhausted:true,nextCheckAt:null,scope:'job',manual:false,observation:'unclassified',reason:'ยังไม่เรนเดอร์ประวัติแชทของ Meta หลังรอ 10 วินาที จะตรวจอีกครั้งโดยไม่ส่งซ้ำ'};
  delete r.recovery.observation;f.store.putRequest(r);await f.coordinator.tick();
  const next=f.store.request(r.id)!;
  assert.ok(next.recovery!.nextCheckAt,'unreadable original must have a bounded automatic next check');
  assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,0,'history read must not spend production retry');
  assert.equal(next.status,'WAITING','unreadable history is not proof of no video');
  assert.equal(f.sends.filter(s=>s.jobId===f.job.id).length,1);
 }finally{await f.coordinator.stop();f.close();}
});

function stallHistory(f:Awaited<ReturnType<typeof sentFixture>>){
 const r=f.store.request(f.job.operationId!)!;r.recovery={...r.recovery!,windowDeadline:'2000-01-01T00:00:00.000Z',checks:3,exhausted:true,nextCheckAt:null,scope:'job',manual:false,observation:'history_unreadable',reason:'ยังอ่านประวัติแชทของ Meta ไม่ได้หลังรอ 10 วินาที'};f.store.putRequest(r);
 for(const j of f.store.jobs(f.batch.id))if(j.id!==f.job.id){j.state='CANCELLED';f.store.putJob(j);}
 f.setObservation('history_unreadable');return r.id;
}
async function dueRead(f:Awaited<ReturnType<typeof sentFixture>>,id:string,coordinator=f.coordinator){
 const r=f.store.request(id)!;assert.equal(r.recovery?.originalRead?.state,'scheduled');r.recovery!.nextCheckAt='2000-01-01T00:00:00.000Z';f.store.putRequest(r);await coordinator.tick();
}
test('unreadable history performs only three original resumes and then reports a stable unresolved outcome',async()=>{
 const f=await sentFixture();try{const id=stallHistory(f);await f.coordinator.tick();
 for(let n=1;n<=3;n++){await dueRead(f,id);assert.equal(f.store.request(id)!.recovery!.originalRead!.attempts,n);await f.coordinator.tick();}
 const r=f.store.request(id)!;assert.equal(r.recovery!.originalRead!.state,'exhausted');assert.equal(r.recovery!.nextCheckAt,null);assert.match(r.recovery!.reason,/ยังไม่ทราบผล/);assert.equal(r.status,'WAITING');
 const before=JSON.stringify(r);for(let n=0;n<4;n++)await f.coordinator.tick();assert.equal(JSON.stringify(f.store.request(id)),before);assert.equal(f.sends.length,1);assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,0);
 }finally{await f.coordinator.stop();f.close();}
});
test('a recovered readable original enters the configured production retry budget',async()=>{
 const f=await sentFixture();try{const id=stallHistory(f);await f.coordinator.tick();f.setObservation('no_response');await dueRead(f,id);await f.coordinator.tick();
 assert.equal(f.store.request(id)!.status,'FAILED');assert.equal(f.store.request(id)!.resolution?.providerOutcome,'unknown');assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,1);assert.notEqual(f.recovery.chain(f.job.id)!.activeJobId,f.job.id);assert.equal(f.sends.length,2);
 const child=f.service.getJob(f.recovery.chain(f.job.id)!.activeJobId);exhaustOriginal(f,child.id);await f.coordinator.tick();assert.equal(f.recovery.chain(child.id)!.state,'failed');assert.equal(f.sends.length,2);
 }finally{await f.coordinator.stop();f.close();}
});
test('original history recovery survives a fresh coordinator without resetting attempts',async()=>{
 const f=await sentFixture();let next:ContentCoordinator|undefined;try{const id=stallHistory(f);await f.coordinator.tick();await dueRead(f,id);assert.equal(f.store.request(id)!.recovery!.originalRead!.attempts,1);await f.coordinator.stop();
 next=new ContentCoordinator(f.service,f.factory(),{runnerFactory:f.factory});await next.tick();assert.equal(f.store.request(id)!.recovery!.originalRead!.attempts,1);await dueRead(f,id,next);assert.equal(f.store.request(id)!.recovery!.originalRead!.attempts,2);assert.equal(f.sends.length,1);
 }finally{await next?.stop();await f.coordinator.stop();f.close();}
});
for(const guard of ['production-off','account','identity','deadline'] as const)test('original history recovery retains '+guard+' fence',async()=>{
 const f=await sentFixture();try{const id=stallHistory(f);await f.coordinator.tick();const r=f.store.request(id)!;
 if(guard==='production-off'){const q=new AndroidQueue(f.store),p=q.policy();q.setPolicy(p.revision,{...p.value,productionEnabled:false});}
 if(guard==='account'){r.recovery!.scope='account';r.recovery!.nextCheckAt=null;}
 if(guard==='identity')r.checkpoint={...r.checkpoint,identityBound:false};
 if(guard==='deadline')r.recovery!.originalRead!.deadline='2000-01-01T00:00:00.000Z';
 if(guard!=='account')r.recovery!.nextCheckAt='2000-01-01T00:00:00.000Z';f.store.putRequest(r);
 await f.coordinator.tick();assert.equal(f.store.request(id)!.recovery!.originalRead!.attempts,0);assert.equal(f.sends.length,1);assert.equal(f.recovery.chain(f.job.id)!.retriesUsed,0);
 }finally{await f.coordinator.stop();f.close();}
});

test('actual session event and fresh SQLite recovery preserve the durable original read budget',async()=>{
 const f=await sentFixture();let next:ContentCoordinator|undefined,db:ReturnType<typeof openContentDatabase>|undefined;try{const id=stallHistory(f);await f.coordinator.tick();await dueRead(f,id);await f.coordinator.tick();
 f.setSessionFailure(true);await dueRead(f,id);const r=f.store.request(id)!;assert.equal(r.recovery!.scope,'account');assert.equal(r.recovery!.originalRead!.attempts,2);const deadline=r.recovery!.originalRead!.deadline;
 await f.coordinator.stop();db=openContentDatabase(f.root);const store=new ContentStore(db),service=new ContentService(f.root,store,f.repos,f.selection);service.recoverInterrupted();assert.equal(store.request(id)!.recovery!.originalRead!.attempts,2);assert.equal(store.request(id)!.recovery!.originalRead!.deadline,deadline);
 f.setSessionFailure(false);next=new ContentCoordinator(service,f.factory(),{runnerFactory:f.factory});next.resume(f.job.id);await next.tick();await next.tick();
 assert.equal(store.request(id)!.recovery!.originalRead!.attempts,2);assert.equal(store.request(id)!.recovery!.originalRead!.deadline,deadline);assert.equal(store.request(id)!.recovery!.originalRead!.state,'scheduled');assert.equal(f.sends.length,1);
 await dueRead(f,id,next);await next.tick();assert.equal(store.request(id)!.recovery!.originalRead!.state,'exhausted');assert.equal(store.request(id)!.recovery!.originalRead!.attempts,3);
 }finally{await next?.stop();db?.close();await f.coordinator.stop();f.close();}
});

test('original-read transport failures cannot refund the ordinary check count and bypass the durable read limit',async()=>{
 const f=await sentFixture();try{const id=stallHistory(f);await f.coordinator.tick();f.setTransportFailure(true);
 for(let n=1;n<=3;n++){await dueRead(f,id);assert.equal(f.store.request(id)!.recovery!.checks,3,'transport recovery must not refund the exhausted ordinary result budget');await f.coordinator.tick();}
 const r=f.store.request(id)!;assert.equal(r.recovery!.originalRead!.attempts,3);assert.equal(r.recovery!.originalRead!.state,'exhausted');assert.equal(r.recovery!.nextCheckAt,null);assert.equal(f.sends.length,1);
 }finally{await f.coordinator.stop();f.close();}
});

test('P58 Shopee Turn 3 continuation videoOnly response_in_progress deadline closes attempt and retries in a new chat while preserving 1-turn fence',async()=>{
 const f=await sentFixture(3);try{
  const j=f.service.getJob(f.job.id),r=f.store.request(j.operationId!)!;
  const contCp={...j.checkpoint,videoOnly:true,parentRequestId:'parent-cover-req'};
  j.checkpoint=contCp;r.checkpoint=contCp;
  writeFileSync(join(f.service.outputPath(j),'ugc-checkpoint.json'),JSON.stringify(contCp));
  f.service.saveJob(j);
  // Not yet past windowDeadline -> null
  r.recovery={...r.recovery!,windowDeadline:'2999-01-01T00:00:00.000Z',checks:30,exhausted:false,nextCheckAt:null,scope:'job',manual:false,observation:'response_in_progress',reason:'พบวิดีโอแล้ว แต่ Meta ยังไม่ยืนยันว่าการสร้างเสร็จ'};
  assert.equal(deadlineObservation(r),null);
  // videoSaved:true on 1-turn/continuation -> null
  r.recovery.windowDeadline='2000-01-01T00:00:00.000Z';r.recovery.exhausted=true;
  assert.equal(deadlineObservation({...r,checkpoint:{...contCp,videoSaved:true}}),null);
  // Clean videoOnly continuation past windowDeadline -> eligible
  assert.equal(String(deadlineObservation(r)),'response_in_progress');
  f.store.putRequest(r);
  await f.coordinator.tick();
  const closed=f.store.request(r.id)!;
  assert.equal(closed.status,'FAILED');
  assert.equal(closed.resolution?.providerOutcome,'unknown');
  assert.equal(String(closed.resolution?.observation),'response_in_progress');
  const chain=f.recovery.chain(f.job.id)!;
  assert.equal(chain.retriesUsed,1);
  assert.equal(chain.maxRetries,3);
  assert.notEqual(chain.activeJobId,f.job.id);
  assert.equal(f.sends.length,2);
  assert.ok(f.sends[1]!.excluded.includes(j.conversationUrl!),'retry must exclude wedged conversation URL');
 }finally{await f.coordinator.stop();f.close();}
});
