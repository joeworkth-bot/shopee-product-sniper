import test from 'node:test';
import assert from 'node:assert/strict';
import {libraryUploadFixture} from './library-upload-fixture.js';

test('compact workspace summary omits unused rich jobs while preserving counts, issues and sources',async()=>{
 const f=await libraryUploadFixture('http://127.0.0.1:5297');
 try{
  const headers={authorization:'Bearer '+f.token};
  const full=await f.api.inject({url:'/api/v1/workspace/summary',headers});
  const compact=await f.api.inject({url:'/api/v1/workspace/summary?recent=0',headers});
  assert.equal(compact.statusCode,200);
  const a=full.json(),b=compact.json();
  assert.ok(a.recent.length>0);
  assert.deepEqual(b.recent,[],'non-overview readers must not receive immutable prompt/job snapshots');
  assert.deepEqual(b.counts,a.counts);assert.deepEqual(b.issues,a.issues);assert.deepEqual(b.devices,a.devices);
  assert.equal(b.sources.content.available,a.sources.content.available);
  assert.ok(Buffer.byteLength(compact.body)<Buffer.byteLength(full.body)/2);
 }finally{await f.close();}
});
