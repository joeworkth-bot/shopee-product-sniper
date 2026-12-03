import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {AppiumSession,xpathLiteral,type AppiumFetch} from '../src/android/appium.js';

const device={serial:'REDMI01',name:'Fixture',systemPort:8231,paused:false};
const capabilities={'appium:udid':'REDMI01','appium:systemPort':8231,'appium:noReset':true,'appium:fullReset':false};
const response=(value:unknown,status=200)=>new Response(JSON.stringify({value}),{status,headers:{'content-type':'application/json'}});

test('transport timeout retains sanitized command timing and category without raw cause or request identity',async()=>{
 let calls=0;const fetcher:AppiumFetch=async()=>{if(++calls===1)return response({sessionId:'PRIVATE-session',capabilities});throw Object.assign(Error('PRIVATE remote text'),{name:'TimeoutError'});};
 const session=await AppiumSession.open('http://127.0.0.1:4731',device,()=>{},()=>Date.now()+60000,fetcher);
 await assert.rejects(session.activate(),error=>{
  assert.ok(error instanceof Error);const e=error as Error&{code?:string;operation?:string;elapsedMs?:number};
  assert.equal(e.code,'TIMEOUT');assert.equal(e.operation,'POST /session/:id/execute/sync');assert.ok(Number.isFinite(e.elapsedMs));assert.doesNotMatch(JSON.stringify(e)+e.message,/PRIVATE/);return true;
 });assert.equal(calls,2,'transport diagnostics must not retry a command');
});
test('expired session exposes safe typed cause and command timing without provider payload',async()=>{
 const f=fixture(),session=await AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher);
 f.responses.push(response({error:'invalid session id',message:'PRIVATE TOKEN CAPTION',stacktrace:'PRIVATE'},404));
 await assert.rejects(session.activate(),error=>{
  assert.ok(error instanceof Error);const e=error as Error&{code?:string;status?:number;elapsedMs?:number;idleMs?:number};
  assert.equal(e.code,'invalid session id');assert.equal(e.status,404);assert.ok(Number.isFinite(e.elapsedMs));assert.ok(Number.isFinite(e.idleMs));assert.doesNotMatch(JSON.stringify(e)+e.message,/PRIVATE/);return true;
 });
 assert.equal(f.calls.length,2);
});
function fixture(){const calls:{url:string;method:string;body:unknown}[]=[],responses:Response[]=[];let fenced=false;
 const fetcher:AppiumFetch=async(input,init)=>{calls.push({url:String(input),method:init?.method??'GET',body:init?.body?JSON.parse(String(init.body)):null});return responses.shift()??response({sessionId:'session-1',capabilities});};
 return {calls,responses,fetcher,fence(){if(fenced)throw Error('stale worker');},expire(){fenced=true;},deadline:()=>Date.now()+60000};
}
test('serial/systemPort and no-reset capabilities are explicit; endpoint is loopback only and never redirects',async()=>{
 const f=fixture(),session=await AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher);
 assert.equal(session.device.serial,'REDMI01');const body=f.calls[0]!.body as {capabilities:{alwaysMatch:Record<string,unknown>}};
 assert.deepEqual(Object.fromEntries(Object.entries(body.capabilities.alwaysMatch).filter(([k])=>['appium:udid','appium:systemPort','appium:noReset','appium:fullReset'].includes(k))),capabilities);
 assert.deepEqual(body.capabilities.alwaysMatch['appium:settings'],{waitForIdleTimeout:500});
 await assert.rejects(AppiumSession.open('http://example.com:4731',device,f.fence,f.deadline,f.fetcher),/Loopback/);
 await assert.rejects(AppiumSession.open('http://user:secret@127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher),/Loopback/);
 await assert.rejects(AppiumSession.open('http://127.0.0.1:4731/?x=1',device,f.fence,f.deadline,f.fetcher),/Loopback/);
 assert.equal(f.calls.length,1);
});
test('mismatched returned capabilities cannot create a usable controller',async()=>{
 const f=fixture();f.responses.push(response({sessionId:'session-1',capabilities:{...capabilities,'appium:udid':'POCO02'}}));
 await assert.rejects(AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher),/conflicting/);
 assert.equal(f.calls.length,1);
});
test('unique element lookup and exact Thai input use structured JSON; duplicate selectors stop before click',async()=>{
 const f=fixture(),session=await AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher),element={'element-6066-11e4-a52e-4f735466cecf':'element-1'};
 f.responses.push(response([element]),response(null));await session.type('//*[@resource-id="caption"]','ไทย 👟 $() `quote`');
 assert.deepEqual(f.calls.at(-1)!.body,{text:'ไทย 👟 $() `quote`'});
 f.responses.push(response([element,element]));await assert.rejects(session.click('//*[@resource-id="post"]'),/exactly one/);assert.equal(f.calls.length,4);
});
test('fence/deadline stop requests and HTTP/mutation errors are never retried or echoed with private data',async()=>{
 const f=fixture(),session=await AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher);
 f.responses.push(response({error:'unknown error',message:'PRIVATE CAPTION OR TOKEN'},500));await assert.rejects(session.tap(347,1250),error=>error instanceof Error&&!error.message.includes('PRIVATE')&&error.message.includes('Appium'));
 assert.equal(f.calls.length,2);f.expire();await assert.rejects(session.tap(347,1250),/stale worker/);assert.equal(f.calls.length,2);
 const other=fixture();await assert.rejects(AppiumSession.open('http://127.0.0.1:4731',device,other.fence,()=>Date.now()-1,other.fetcher),/deadline/);assert.equal(other.calls.length,0);
});
test('double tap is one bounded native command, with invalid points and uncertain responses never retried',async()=>{
 const f=fixture(),session=await AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher);
 f.responses.push(response(null));await session.doubleTap(300,700);
 assert.deepEqual(f.calls.at(-1)!.body,{script:'mobile: doubleClickGesture',args:[{x:300,y:700}]});
 const count=f.calls.length;await assert.rejects(session.doubleTap(-1,700),/Invalid phone point/);assert.equal(f.calls.length,count);
 f.responses.push(response({error:'unknown error'},500));await assert.rejects(session.doubleTap(300,700));assert.equal(f.calls.length,count+1);
});
test('snapshot is bounded, clipboard stays in owned session and close is idempotent',async()=>{
 const f=fixture(),session=await AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher);
 f.responses.push(response('<hierarchy />'),response('aGVsbG8='));assert.equal((await session.snapshot()).png.toString(),'hello');
 f.responses.push(response(Buffer.from('https://th.shp.ee/fixture').toString('base64')));assert.equal(await session.clipboard(),'https://th.shp.ee/fixture');assert.match(f.calls.at(-1)!.url,/session\/session-1\/execute\/sync$/);assert.deepEqual(f.calls.at(-1)!.body,{script:'mobile: getClipboard',args:[]});
 f.responses.push(response(null));await session.close();const count=f.calls.length;await session.close();assert.equal(f.calls.length,count);await assert.rejects(session.activate(),/closed/);
});
test('response body budget and post-response fence prevent using uncontrolled or stale data',async()=>{
 const f=fixture(),session=await AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher);
 f.responses.push(new Response(new Uint8Array(16*1024*1024+1)));await assert.rejects(session.activate(),/exceeds/);
 const g=fixture();let fences=0;await assert.rejects(AppiumSession.open('http://127.0.0.1:4731',device,()=>{if(++fences>1)throw Error('new owner');},g.deadline,g.fetcher),/new owner/);
});
test('XPath literal preserves quotes as data',()=>{
 assert.equal(xpathLiteral('plain'),"'plain'");assert.equal(xpathLiteral("it's"),'"it\'s"');assert.equal(xpathLiteral('a"b\'c'),'concat(\'a"b\',"\'",\'c\')');
});

test('real loopback HTTP rejects redirects and an absolute deadline bounds a trickling response',async()=>{
 let mode:'normal'|'redirect'|'trickle'='normal',count=0;
 const server=createServer((req,res)=>{count++;req.resume();if(mode==='normal'){res.setHeader('content-type','application/json');res.end(JSON.stringify({value:{sessionId:'session-1',capabilities}}));}
  else if(mode==='redirect'){res.writeHead(302,{location:'/elsewhere'});res.end();}
  else{res.writeHead(200,{'content-type':'application/json'});res.write('{"value":"');const interval=setInterval(()=>res.write('x'),5);res.on('close',()=>clearInterval(interval));}});
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();if(!address||typeof address==='string')throw Error('No loopback port');let deadline=Date.now()+10000;
 try{
  const session=await AppiumSession.open('http://127.0.0.1:'+address.port,device,()=>{},()=>deadline);
  mode='redirect';await assert.rejects(session.activate());assert.equal(count,2);
  mode='trickle';deadline=Date.now()+120;const started=Date.now();await assert.rejects(session.activate());assert.ok(Date.now()-started<1500);assert.equal(count,3);
 }finally{server.closeAllConnections();await new Promise<void>((done,reject)=>server.close(error=>error?reject(error):done()));}
});

test('source-only read avoids screenshots and retains session fence',async()=>{
 const f=fixture(),session=await AppiumSession.open('http://127.0.0.1:4731',device,f.fence,f.deadline,f.fetcher);
 f.responses.push(response('<hierarchy />'));assert.equal(await session.source(),'<hierarchy />');assert.match(f.calls.at(-1)!.url,/\/source$/);assert.equal(f.calls.length,2);
 f.expire();await assert.rejects(session.source(),/stale worker/);assert.equal(f.calls.length,2);
});
