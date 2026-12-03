import test from 'node:test';
import assert from 'node:assert/strict';
import {createApiServer} from '../src/api/server.js';
import {contentFixture} from './content-fixtures.js';

test('runtime command lookup is authenticated read-only evidence of the exact command, independent of later revisions',async()=>{
 const f=contentFixture(),token='command-receipt-token-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5173'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token};
 try{
  const actionId='recorded-command-01',command={stage:'production',enabled:true,revision:49,actionId};f.repos.settings.set({key:'controls-command:'+actionId,value:{command}});f.repos.settings.set({key:'workspace:controls',value:{revision:51,desired:{scan:true,production:false,upload:false},state:'applied'}});
  const before=(f.db.prepare('SELECT total_changes() n').get() as {n:number}).n,url='/api/v1/runtime-controls/commands/'+actionId;
  assert.equal((await api.inject({url})).statusCode,401);assert.equal((await api.inject({url,headers:{...headers,origin:'https://foreign.invalid'}})).statusCode,403);
  const found=await api.inject({url,headers});assert.equal(found.statusCode,200,found.body);assert.deepEqual(found.json(),{actionId,recorded:true,command});
  const missing=await api.inject({url:'/api/v1/runtime-controls/commands/missing-command-01',headers});assert.equal(missing.statusCode,200);assert.deepEqual(missing.json(),{actionId:'missing-command-01',recorded:false,command:null});
  assert.equal((await api.inject({url:'/api/v1/runtime-controls/commands/short',headers})).statusCode,400);
  assert.equal((f.db.prepare('SELECT total_changes() n').get() as {n:number}).n,before,'lookup cannot reconcile or write controls');
 }finally{await api.close();f.close();}
});
