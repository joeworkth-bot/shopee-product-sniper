import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createMetaBrokerRunner,PythonMetaBrokerTransport} from '../src/content/meta-broker.js';
import {ProductDataPending} from '../src/content/product-data.js';
import {ProductionSafetyError,type MetaCommand} from '../src/content/meta-runner.js';
import {cancellationBrokerFixture} from './helpers/broker-cancellation-fixture.js';
const python=process.env.V2_TEST_PYTHON??['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p))??'C:/Data/ShopeeSniper/python-venv/Scripts/python.exe';
function setup(){const root=mkdtempSync(join(tmpdir(),'v2-cancel-broker-')),script=join(root,'broker.py');writeFileSync(script,cancellationBrokerFixture);const broker=createMetaBrokerRunner({transport:new PythonMetaBrokerTransport(script)});const command=(id:string,prompt='frozen fixture'):MetaCommand=>({operation:'generate',jobId:'job-'+id,requestId:id,stage:'ugc',prompt,references:[{id:'fixture',jobId:null,role:'product',path:resolve(root,'image.png'),sha256:'frozen',mime:'image/png',bytes:4}],checkpoint:{jobId:'job-'+id,requestId:id,stage:'ugc',sendAttempted:false},conversationUrl:null,credentials:'never-read-fixture',output:join(root,id),headed:false,waitSeconds:1,pythonPath:python});return {root,broker,command,cleanup:async()=>{await broker.close();rmSync(root,{recursive:true,force:true});}};}
test('real broker cancellation retains physical archive, commits before ACK and admits next product in the same session',async()=>{
 for(const err of [new ProductDataPending('fixture product expired'),new ProductionSafetyError('Submission paused before Enter; original checkpoint retained')]){const f=setup();try{const c=f.command('cancel'),events:string[]=[];const result=await f.broker(c,e=>{events.push(e.type);if(e.type==='submitting')throw err;assert.equal(e.type,'submission_cancelled');assert.equal(e.checkpoint?.sendAttempted,false);},new AbortController().signal);
  assert.equal(result.type,'submission_cancelled');assert.deepEqual(events,['submitting','submission_cancelled']);assert.equal(existsSync(join(f.root,'enter.log')),false);
  const names=readdirSync(c.output);assert.equal(names.filter(n=>n.includes('-pending-')).length,1);assert.equal(names.filter(n=>n.includes('-rejection-')).length,1);assert.equal(names.filter(n=>n.includes('-cancellation-')).length,1);
  const cp=JSON.parse(readFileSync(join(c.output,'ugc-checkpoint.json'),'utf8'));assert.equal(cp.sendAttempted,false);assert.equal(JSON.parse(readFileSync(join(c.output,names.find(n=>n.includes('-pending-'))!),'utf8')).sendAttempted,true);
  await f.broker(f.command('next'),()=>{},new AbortController().signal);assert.equal(readFileSync(join(f.root,'enter.log'),'utf8').replaceAll('\r\n','\n'),'next\n');assert.equal(readFileSync(join(f.root,'sessions.log'),'utf8').trim().split('\n').length,1);
 }finally{await f.cleanup();}}
});
test('generic commit failure and cancellation commit failure fence the account without admitting another product',async()=>{
 for(const controlled of [false,true]){const f=setup();try{await assert.rejects(f.broker(f.command('failure'),e=>{if(controlled&&e.type==='submitting')throw new ProductDataPending('fixture wait');throw Error('SQLite commit failed');},new AbortController().signal),/SQLite commit failed/);assert.equal(existsSync(join(f.root,'enter.log')),false);await assert.rejects(f.broker(f.command('next'),()=>{},new AbortController().signal),/manual action/);const cp=JSON.parse(readFileSync(join(f.root,'failure','ugc-checkpoint.json'),'utf8'));assert.equal(cp.sendAttempted,!controlled);}finally{await f.cleanup();}}
});
test('crashes at cancellation proof and checkpoint boundaries never fabricate a successful neutral outcome',async()=>{
 for(const mode of ['FAIL_PROOF','FAIL_FALSE','FAIL_AFTER_FALSE']){const f=setup();try{await assert.rejects(f.broker(f.command('crash',mode),e=>{if(e.type==='submitting')throw new ProductDataPending('fixture wait');},new AbortController().signal),/ended|broker|checkpoint/i);assert.equal(existsSync(join(f.root,'enter.log')),false);await assert.rejects(f.broker(f.command('next'),()=>{},new AbortController().signal),/manual action/);const names=readdirSync(join(f.root,'crash'));assert.ok(names.some(n=>n.includes('-pending-')));const cp=JSON.parse(readFileSync(join(f.root,'crash','ugc-checkpoint.json'),'utf8'));assert.equal(cp.sendAttempted,mode!=='FAIL_AFTER_FALSE');}finally{await f.cleanup();}}
});
test('corrupted cancellation checkpoint, intent, reject nonce or sequence cannot authorize a new send',async()=>{
 for(const mode of ['CORRUPT_PROMPT','CORRUPT_REF','CORRUPT_COMPLETED','CORRUPT_INTENT','WRONG_SEQUENCE','WRONG_TOKEN','WRONG_HASH','FAIL_ACK']){const f=setup();try{
  await assert.rejects(f.broker(f.command('reject',mode),e=>{if(e.type==='submitting')throw new ProductDataPending('fixture wait');},new AbortController().signal),/cancellation|Cancellation|checkpoint|broker/i);
  assert.equal(existsSync(join(f.root,'enter.log')),false);await assert.rejects(f.broker(f.command('next'),()=>{},new AbortController().signal),/manual action/);
 }finally{await f.cleanup();}}
});
test('missing false checkpoint and resumed prior send cannot use rejection as known-unsent proof',async()=>{
 for(const resumed of [false,true]){const f=setup();try{const c=f.command('prior');c.checkpoint=resumed?{...c.checkpoint,sendAttempted:true}:null;if(resumed)c.operation='resume';
  await assert.rejects(f.broker(c,e=>{if(e.type==='submitting')throw new ProductDataPending('must not neutralize');},new AbortController().signal),/must not neutralize|already submitted/);
  assert.equal(existsSync(join(f.root,'enter.log')),false);assert.equal(readdirSync(c.output).some(n=>n.includes('-cancellation-')),false);await assert.rejects(f.broker(f.command('next'),()=>{},new AbortController().signal),/manual action/);
 }finally{await f.cleanup();}}
});
