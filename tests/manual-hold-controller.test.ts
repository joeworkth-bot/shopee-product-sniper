import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {ApiError,LocalApi} from '../ui/src/api.js';
import {manualHoldController,manualHoldRequestHash,manualHoldPreviewLifetime,type ManualHoldAvailability,type ManualHoldPreview,type ManualHoldReceipt,type ManualHoldResult} from '../ui/src/content/manual-hold.js';
import {readResource} from '../ui/src/read-resources.js';

const tick=()=>new Promise<void>(done=>setTimeout(done,0));
test('preview validity ends at Bangkok midnight before the normal 45-second deadline',()=>{assert.equal(manualHoldPreviewLifetime(Date.UTC(2026,9,13,16,59,59,800)),200);assert.equal(manualHoldPreviewLifetime(Date.UTC(2026,9,13,12)),45000);assert.equal(manualHoldPreviewLifetime(Date.UTC(2026,9,13,17)),45000);});
function documentFixture(){const doc=new EventTarget() as EventTarget&{hidden:boolean};doc.hidden=false;Object.defineProperty(globalThis,'document',{configurable:true,value:doc});return doc;}
function preview():ManualHoldPreview{return {fingerprint:'f'.repeat(64),requestId:'original-request',outcome:'unknown',jobIds:['job-2','job-1'],productId:'shop:item',dailySetId:'daily-original',title:'BLACK fixture',localDate:new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),channels:[{jobId:'job-1',channelId:'channel-1',name:'ช่องหนึ่ง'},{jobId:'job-2',channelId:'channel-2',name:'ช่องสอง'}]};}
function result(value:ManualHoldPreview):ManualHoldResult{return {outcome:'unknown',requestId:value.requestId,jobIds:[...value.jobIds].reverse(),productId:value.productId,dailySetId:value.dailySetId,at:new Date().toISOString()};}
class FixtureApi extends LocalApi {
 calls:Array<{path:string;init:RequestInit}>=[];availability:ManualHoldAvailability={available:true,reason:null,preview:preview()};receipt:ManualHoldReceipt={actionId:'',recorded:false,command:null};send:(init:RequestInit)=>Promise<unknown>=async()=>result(this.availability.preview!);get:(path:string,init:RequestInit)=>Promise<unknown>=async path=>path.endsWith('/preview')?this.availability:this.receipt;
 constructor(){super('http://127.0.0.1:9991','manual-hold-controller-fixture-'.repeat(3));}
 override async request<T>(path:string,init:RequestInit={}):Promise<T>{this.calls.push({path,init});return await (init.method==='POST'?this.send(init):this.get(path,init)) as T;}
 posts(){return this.calls.filter(call=>call.init.method==='POST');}
 async exactReceipt(){const call=this.posts()[0]!,actionId=(call.init.headers as Record<string,string>)['idempotency-key']!,body=JSON.parse(call.init.body as string) as {fingerprint:string;operatorNotFound:true;acknowledgeUnknown:true};return {actionId,recorded:true,command:{requestHash:await manualHoldRequestHash('job-1',body),result:result(this.availability.preview!)}};}
}

test('manual hold has one API/job controller, on-demand preview and canonical SHA256 only',async()=>{
 documentFixture();const api=new FixtureApi(),controller=manualHoldController(api,'job-1'),release=controller.subscribe(()=>{});assert.equal(manualHoldController(api,'job-1'),controller);assert.notEqual(manualHoldController(api,'job-2'),controller);assert.notEqual(manualHoldController(new FixtureApi(),'job-1'),controller);assert.equal(api.calls.length,0,'subscribing alone must not poll eligibility');
 await controller.preview();assert.equal(api.calls.length,1);assert.equal(api.calls[0]!.init.method,undefined);assert.equal(readResource(api,api.calls[0]!.path).subscribed,false,'the read lease ends after the on-demand response');
 const body={fingerprint:'f'.repeat(64),operatorNotFound:true,acknowledgeUnknown:true} as const;assert.equal(await manualHoldRequestHash('job-1',body),createHash('sha256').update(JSON.stringify(['job-1',body])).digest('hex'));release();
});

test('unchecked, unavailable, stale and previous-day previews cannot send a hold',async()=>{
 documentFixture();const api=new FixtureApi(),controller=manualHoldController(api,'job-1');await controller.preview();await controller.confirm(false,true);await controller.confirm(true,false);assert.equal(api.posts().length,0);controller.invalidatePreview();await controller.confirm(true,true);assert.equal(api.posts().length,0);
 api.availability={available:false,reason:'พักโทรศัพท์ก่อน',preview:null};await controller.preview();await controller.confirm(true,true);assert.equal(api.posts().length,0);
 api.availability={available:true,reason:null,preview:{...preview(),localDate:'2000-01-01'}};await controller.preview();await controller.confirm(true,true);assert.equal(api.posts().length,0);assert.match(controller.snapshot().error,/คนละวัน/);
});

test('a pending POST survives subscriber release and hidden tabs without abort or replay',async()=>{
 const doc=documentFixture(),api=new FixtureApi(),controller=manualHoldController(api,'job-1');await controller.preview();let complete:(value:unknown)=>void=()=>{};api.send=()=>new Promise(resolve=>complete=resolve);const release=controller.subscribe(()=>{}),command=controller.confirm(true,true);for(let n=0;n<30&&!api.posts().length;n++)await tick();assert.equal(controller.snapshot().pending,true);assert.equal(api.posts().length,1);const signal=api.posts()[0]!.init.signal!;
 release();doc.hidden=true;doc.dispatchEvent(new Event('visibilitychange'));assert.equal(signal.aborted,false,'hidden/unmounted UI cancels GET, never a sent mutation');await controller.confirm(true,true);assert.equal(api.posts().length,1);complete(result(api.availability.preview!));await command;assert.equal(controller.snapshot().result?.outcome,'unknown');assert.equal(controller.snapshot().pending,false);assert.equal(manualHoldController(api,'job-1').snapshot().result?.requestId,'original-request');
});

test('missing receipt after timeout stays unknown across remount and never replays POST',async()=>{
 documentFixture();const api=new FixtureApi(),controller=manualHoldController(api,'job-1'),release=controller.subscribe(()=>{});await controller.preview();api.send=async()=>{throw new DOMException('deadline','TimeoutError');};await controller.confirm(true,true);assert.equal(controller.snapshot().unknown,true);assert.equal(api.posts().length,1);release();const remount=manualHoldController(api,'job-1').subscribe(()=>{});await tick();await controller.readReceipt();await controller.confirm(true,true);await controller.preview();assert.equal(controller.snapshot().unknown,true);assert.equal(api.posts().length,1);assert.ok(api.calls.filter(call=>call.path.includes('/commands/')).length>=2);remount();
});

test('every action/hash/result field must match before a receipt can clear unknown',async()=>{
 documentFixture();const api=new FixtureApi(),controller=manualHoldController(api,'job-1');await controller.preview();api.send=async()=>{throw Error('lost ACK');};await controller.confirm(true,true);const receipt=await api.exactReceipt();
 const variants:ManualHoldReceipt[]=[{...receipt,recorded:false},{...receipt,actionId:'other-action'},{...receipt,command:{...receipt.command!,requestHash:'0'.repeat(64)}},...(['requestId','productId','dailySetId'] as const).map(field=>({...receipt,command:{...receipt.command!,result:{...receipt.command!.result,[field]:'other'}}})),{...receipt,command:{...receipt.command!,result:{...receipt.command!.result,jobIds:['job-1']}}},{...receipt,command:{...receipt.command!,result:{...receipt.command!.result,outcome:'failed' as 'unknown'}}},{...receipt,command:{...receipt.command!,result:{...receipt.command!.result,at:'invalid'}}}];
 for(const value of variants){api.receipt=value;await controller.readReceipt();assert.equal(controller.snapshot().unknown,true,'mismatched receipt remains unresolved');}
 api.get=async()=>{throw new ApiError(409,'wrong-job-binding');};await controller.readReceipt();assert.equal(controller.snapshot().unknown,true);api.get=async()=>api.receipt;api.receipt=receipt;await controller.readReceipt();assert.equal(controller.snapshot().unknown,false);assert.equal(controller.snapshot().result?.outcome,'unknown');assert.equal(api.posts().length,1);
});

test('malformed direct POST result is unknown and cannot infer success from CANCELLED state',async()=>{
 documentFixture();const api=new FixtureApi(),controller=manualHoldController(api,'job-1');await controller.preview();api.send=async()=>({...result(api.availability.preview!),requestId:'wrong-original-request',state:'CANCELLED'});await controller.confirm(true,true);assert.equal(controller.snapshot().unknown,true);assert.equal(controller.snapshot().result,null);await controller.confirm(true,true);assert.equal(api.posts().length,1);
});

test('a definite rejection requires fresh eligibility and may not reuse a stale confirmation',async()=>{
 documentFixture();const api=new FixtureApi(),controller=manualHoldController(api,'job-1');await controller.preview();api.send=async()=>{throw new ApiError(409,'stale-fingerprint');};await controller.confirm(true,true);assert.equal(controller.snapshot().unknown,false);assert.equal(controller.snapshot().stale,true);await controller.confirm(true,true);assert.equal(api.posts().length,1);
});

test('hidden receipt GET is cancelled and a late result cannot acknowledge the command',async()=>{
 const doc=documentFixture(),api=new FixtureApi(),controller=manualHoldController(api,'job-1');await controller.preview();api.send=async()=>{throw Error('lost ACK');};await controller.confirm(true,true);api.receipt=await api.exactReceipt();let complete:(value:unknown)=>void=()=>{};api.get=()=>new Promise(resolve=>complete=resolve);const read=controller.readReceipt();await tick();const call=api.calls.at(-1)!;doc.hidden=true;doc.dispatchEvent(new Event('visibilitychange'));assert.equal(call.init.signal!.aborted,true);complete(api.receipt);await read;assert.equal(controller.snapshot().unknown,true);const before=api.calls.length;await controller.readReceipt();assert.equal(api.calls.length,before,'no new GET starts in a hidden tab');doc.hidden=false;api.get=async()=>api.receipt;await controller.readReceipt();assert.equal(controller.snapshot().unknown,false);assert.equal(api.posts().length,1);
});

test('receipt confirmation fences an old detail read before current details are refreshed',async()=>{
 documentFixture();const api=new FixtureApi();let finish:(value:unknown)=>void=()=>{};api.get=path=>path==='/detail'?new Promise(resolve=>finish=resolve):Promise.resolve(path.endsWith('/preview')?api.availability:api.receipt);const detail=readResource<{state:string}>(api,'/detail'),release=detail.subscribe(()=>{});await tick();const old=api.calls[0]!;const controller=manualHoldController(api,'job-1');await controller.preview();await controller.confirm(true,true);assert.equal(old.init.signal!.aborted,true);finish({state:'DEFERRED'});await tick();assert.equal(detail.snapshot().data,null,'old GET cannot overwrite the acknowledged mutation');release();
});
