import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalApi} from '../ui/src/api.js';
import {readResource,normalizeReadPath,readDelay} from '../ui/src/read-resources.js';

const tick=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
function fakeDocument(){const documentValue=new EventTarget() as EventTarget&{hidden:boolean};documentValue.hidden=false;Object.defineProperty(globalThis,'document',{configurable:true,value:documentValue});return documentValue;}
class FixtureApi extends LocalApi {
 reads:Array<{path:string;signal:AbortSignal|undefined}>=[];
 replies:Array<(value:unknown)=>void>=[];
 constructor(){super('http://127.0.0.1:9999','read-resource-fixture-token-'.repeat(3));}
 override request<T>(path:string,init:RequestInit={}):Promise<T>{this.reads.push({path,signal:init.signal??undefined});return new Promise<T>(resolve=>this.replies.push(value=>resolve(value as T)));}
}
test('read cadence uses actual activity and bounded failure backoff',()=>{
 assert.equal(readDelay(0,true,true),5000);assert.equal(readDelay(0,true,false),15000);assert.equal(readDelay(0,false,true),15000);
 assert.deepEqual([1,2,3,4].map(n=>readDelay(n,true,true)),[15000,30000,60000,60000]);
 assert.equal(normalizeReadPath('/api/v1/content/status?b=2&a=1'),normalizeReadPath('/api/v1/content/status?a=1&b=2'));
});
test('shared read leases preserve another subscriber and cancel only after final release',async()=>{
 fakeDocument();const api=new FixtureApi(),a=readResource<{revision:number}>(api,'/api/v1/runtime-controls?b=2&a=1'),b=readResource<{revision:number}>(api,'/api/v1/runtime-controls?a=1&b=2');
 assert.equal(a,b);let first=0,second=0;const releaseA=a.subscribe(()=>first++),releaseB=b.subscribe(()=>second++);
 await tick();assert.equal(api.reads.length,1);releaseA();assert.equal(api.reads[0]?.signal?.aborted,false);api.replies.shift()?.({revision:1});await tick();assert.equal(b.snapshot().data?.revision,1);assert.ok(second>0);
 void b.refresh();await tick();assert.equal(api.reads.length,2);releaseB();assert.equal(api.reads[1]?.signal?.aborted,true);api.replies.shift()?.({revision:2});await tick();assert.equal(b.snapshot().data?.revision,1);
});
test('hidden, invalidated and obsolete responses cannot replace the independently committed current resource',async()=>{
 const doc=fakeDocument(),api=new FixtureApi(),a=readResource<{revision:number}>(api,'/a'),b=readResource<{revision:number}>(api,'/b'),releaseA=a.subscribe(()=>{}),releaseB=b.subscribe(()=>{});
 await tick();api.replies[1]?.({revision:7});await tick();assert.equal(b.snapshot().data?.revision,7,'one slow resource must not block another');
 a.invalidate(false);api.replies[0]?.({revision:1});await tick();assert.equal(a.snapshot().data,null);void a.refresh();await tick();doc.hidden=true;doc.dispatchEvent(new Event('visibilitychange'));assert.equal(api.reads.at(-1)?.signal?.aborted,true);api.replies.at(-1)?.({revision:2});await tick();assert.equal(a.snapshot().data,null);releaseA();releaseB();
});
test('LocalApi always combines a supplied GET signal with the ten-second deadline',async()=>{
 const previousFetch=globalThis.fetch;let seen:AbortSignal|null|undefined;globalThis.fetch=async(_url,init)=>{seen=init?.signal;return new Response('{}',{status:200});};
 try{const api=new LocalApi('http://127.0.0.1:9998','deadline-fixture-'.repeat(4)),caller=new AbortController();await api.request('/api/v1/settings',{signal:caller.signal});assert.notEqual(seen,caller.signal,'a caller cancellation signal must never remove the GET deadline');caller.abort();assert.equal(seen?.aborted,true);}finally{globalThis.fetch=previousFetch;}
});
test('a response below the last confirmed resource revision stays stale and cannot roll back data',async()=>{
 fakeDocument();const api=new FixtureApi(),resource=readResource<{revision:number}>(api,'/revision'),release=resource.subscribe(()=>{});await tick();resource.accept({revision:3});void resource.refresh();await tick();api.replies.at(-1)?.({revision:2});await tick();assert.equal(resource.snapshot().data?.revision,3);assert.equal(resource.snapshot().stale,true);release();
});
test('reactivating a retained resource after query pressure preserves normalized identity and one request',async()=>{
 fakeDocument();const api=new FixtureApi(),retained=readResource<{revision:number}>(api,'/retained');for(let n=0;n<140;n++)readResource(api,'/filter?search='+n);const current=readResource<{revision:number}>(api,'/retained');assert.equal(current,retained,'inactive hook/controller references must remain the same shared resource');const first=retained.subscribe(()=>{}),second=current.subscribe(()=>{});await tick();assert.equal(api.reads.length,1);first();second();
});
test('read-only onboarding preview keeps Android freshness while finalize invalidates its read generation',async()=>{
 fakeDocument();const previousFetch=globalThis.fetch;let gets=0;
 globalThis.fetch=async(_url,init)=>{if(!init?.method||init.method==='GET')gets++;return new Response(JSON.stringify({revision:1}),{status:200});};
 const api=new LocalApi('http://127.0.0.1:9997','preview-freshness-fixture-'.repeat(3)),resource=readResource<{revision:number}>(api,'/api/v1/content/android'),release=resource.subscribe(()=>{});
 try{await tick();assert.equal(resource.snapshot().stale,false);const before=gets;await api.request('/api/v1/content/android/onboarding/fixture-proof/preview',{method:'POST',body:JSON.stringify({accountId:'fixture.one'})});assert.equal(resource.snapshot().stale,false,'a read-only preview must not cancel its own Android freshness');await tick();assert.equal(gets,before,'preview does not start a new Android read');await api.request('/api/v1/content/production-queue/preview',{method:'POST',body:'{}'});await api.request('/api/v1/content/android/queue/requeue-preview',{method:'POST',body:'{}'});await api.request('/api/v1/content/library/clear-preview',{method:'POST',body:'{}'});assert.equal(resource.snapshot().stale,false,'queue preview simulates local cloned state without changing read freshness');await tick();assert.equal(gets,before,'queue preview must not generate a status read that saving immediately cancels');const clip=readResource<{revision:number}>(api,'/api/v1/content/library-workspace/clip/fixture-clip');clip.accept({revision:1});const releaseClip=clip.subscribe(()=>{});await tick();assert.equal(gets,before,'subscribing immediately after accept reuses fresh clip data without a duplicate GET');releaseClip();await api.request('/api/v1/content/android/onboarding/finalize',{method:'POST',body:'{}'});assert.equal(resource.snapshot().stale,true,'real mutation retains the generation fence');await tick();assert.ok(gets>before);}finally{release();globalThis.fetch=previousFetch;}
});
test('pending mutation generation invalidation preserves scheduled status and authentication reads',async context=>{
 fakeDocument();const previousFetch=globalThis.fetch;let gets=0;globalThis.fetch=async()=>{gets++;return new Response('{"revision":1}',{status:200});};context.mock.timers.enable({apis:['setTimeout']});
 const api=new LocalApi('http://127.0.0.1:9996','pending-poll-fixture-'.repeat(3)),resource=readResource<{revision:number}>(api,'/api/v1/runtime-controls'),release=resource.subscribe(()=>{});
 try{await resource.refresh();assert.equal(gets,1);resource.invalidate(false);context.mock.timers.tick(15000);assert.equal(gets,2,'a pending mutation must retain the next cadence read');await resource.refresh();}finally{release();globalThis.fetch=previousFetch;context.mock.timers.reset();}
});
