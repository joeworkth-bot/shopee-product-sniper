import test from 'node:test';
import assert from 'node:assert/strict';
import {checkConnection,localPythonFileExists} from '../src/content/connection.js';
import {settingsSchema} from '../src/content/contracts.js';
import {contentFixture} from './content-fixtures.js';
test('Python probe refuses UNC/device/relative paths without a network operation',async()=>{
 for(const file of ['\\\\unreachable.invalid\\share\\python.exe','//unreachable.invalid/share/python.exe','\\\\?\\C:\\python.exe','python.exe'])assert.equal(await localPythonFileExists(file),false);
 assert.equal(await localPythonFileExists(import.meta.filename),true);
});
test('Meta connection probe only checks local paths and never mutates settings or claims live readiness',async()=>{
 const f=contentFixture();try{const saved=f.service.settings(),start=Date.now(),result=await checkConnection({...saved,pythonPath:import.meta.filename},f.root);assert.equal(result.python.fileExists,true);assert.deepEqual(result.meta,{credentialsStored:false,liveVerified:false});assert.deepEqual(f.service.settings(),saved);assert.equal((await checkConnection({...saved,pythonPath:f.root},f.root)).python.fileExists,false);assert.ok(Date.now()-start<3000);assert.throws(()=>settingsSchema.parse({...saved,ollamaUrl:'https://example.com'}));}finally{f.close();}
});
test('profile validation preserves immutable jobs and rejects removed templates',()=>{
 const f=contentFixture();try{const channel=f.store.channels()[0]!,{id,revision,updatedAt,...config}=channel,b=f.service.createBatch('config_validation_batch');
 assert.throws(()=>f.service.updateChannel(id,revision,{...config,templates:{video:'old'}}));assert.deepEqual(f.store.channel(id),channel);
 assert.throws(()=>f.service.updateChannel(id,revision,{...config,creative:{...channel.creative,presentation:'feet_only',voice:'on_camera'}}),/Voice Over/);
 f.service.updateChannel(id,revision,{...config,name:'ชื่อใหม่',duration:20});assert.deepEqual(f.service.getBatch(b.id).jobs,b.jobs);assert.equal(f.store.channelHistory(id).length,2);
 }finally{f.close();}
});
