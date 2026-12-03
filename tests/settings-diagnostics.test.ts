import test from 'node:test';
import assert from 'node:assert/strict';
import {createApiServer} from '../src/api/server.js';
import {contentFixture} from './content-fixtures.js';
import {openContentDatabase} from '../src/content/database.js';
import {createServer} from 'node:http';
import {setupDiagnostics} from '../src/android/setup-diagnostics.js';

test('diagnostics report only the actual local Appium check and never create sessions',async()=>{
 const calls:string[]=[],server=createServer((req,res)=>{calls.push(req.method+' '+req.url);res.setHeader('Content-Type','application/json');res.end(JSON.stringify({value:{ready:true,message:'fixture'}}));});
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();assert.ok(address&&typeof address==='object');
 try{const result=await setupDiagnostics('missing-root',process.execPath,{adbPath:'missing-adb',appiumEndpoint:'http://127.0.0.1:'+address.port});assert.equal(result.checks.python.state,'available');assert.equal(result.checks.adb.state,'missing');assert.equal(result.checks.usb.state,'unknown');assert.equal(result.checks.appium.state,'available');assert.equal(result.liveVerified,false);assert.deepEqual(calls,['GET /status']);}finally{await new Promise<void>(done=>server.close(()=>done()));}
});

test('diagnostics reject remote/credentialed endpoints and bound malformed Appium responses',async()=>{
 for(const endpoint of ['https://example.com','http://127.0.0.1:4731/?token=secret','http://user:pass@127.0.0.1:4731']){
  const result=await setupDiagnostics('missing-root','missing-python',{adbPath:'missing-adb',appiumEndpoint:endpoint});assert.equal(result.checks.appium.state,'unknown');assert.equal(result.checks.credentials.state,'missing');assert.ok(!JSON.stringify(result).includes('secret'));
 }
 const server=createServer((_req,res)=>{res.end('{"value":{"ready":true},"padding":"'+'a'.repeat(70000)+'"}');});await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();assert.ok(address&&typeof address==='object');
 try{const result=await setupDiagnostics('missing-root','missing-python',{adbPath:'missing-adb',appiumEndpoint:'http://127.0.0.1:'+address.port});assert.equal(result.checks.appium.state,'unknown');}finally{await new Promise<void>(done=>server.close(()=>done()));}
});

test('setup diagnostics require authentication and inspect local configuration without business writes',async()=>{
 const f=contentFixture(),token='settings-diagnostics-fixture-token-'.repeat(2);
 f.contentDb.close();
 const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>{throw Error('must not scan');},pause:()=>'',resume:()=>''}});
 let db:ReturnType<typeof openContentDatabase>|undefined;
 try{
  await api.ready();db=openContentDatabase(f.root);
  const snapshot=()=>db!.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r:any)=>[r.name,db!.prepare('SELECT * FROM "'+r.name+'"').all()]);
  const before=snapshot(),runtime=f.db.prepare('SELECT * FROM settings').all();
  const url='/api/v1/content/android/system/diagnostics';
  assert.equal((await api.inject({url})).statusCode,401);
  const response=await api.inject({url,headers:{authorization:'Bearer '+token}});
  assert.equal(response.statusCode,200,response.body);
  const result=response.json();assert.ok(Number.isFinite(Date.parse(result.checkedAt)));
  assert.equal(result.liveVerified,false);
  assert.equal(result.checks.credentials.state,'missing');
  assert.ok(['missing','available','unknown'].includes(result.checks.python.state));
  assert.ok(['missing','available','unknown'].includes(result.checks.appium.state));
  assert.ok(Array.isArray(result.devices));
  assert.deepEqual(snapshot(),before);assert.deepEqual(f.db.prepare('SELECT * FROM settings').all(),runtime);
  assert.ok(!response.body.includes('ecto_1_sess'));assert.ok(!response.body.includes('datr'));
 }finally{db?.close();await api.close();f.db.close();}
});
