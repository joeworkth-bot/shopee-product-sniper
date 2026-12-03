import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';
import type {ContentPackage} from '../src/content/contracts.js';

test('steady ready packages reconcile without hydrating completed job plans or changing files and history',async()=>{
 const f=contentFixture();try{
  const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:presenter.id});
  const b=startDaily(f.service,'steady-package-fixture',new Date().toISOString(),['1:1']);
  for(const j of b.jobs){const pkg:ContentPackage={schemaVersion:1,id:j.id,jobId:j.id,batchId:b.id,channelId:j.channelId,revision:1,localDate:b.localDate,platform:'shopee_video',publicationKey:'proof-'+j.id,video:{file:'video.mp4',sha256:'a'.repeat(64),duration:10},product:{shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,url:j.product.productUrl},caption:'fixture',release:{kind:'automatic',at:j.createdAt},target:{deviceId:null,accountId:null},status:'READY'};
   f.store.putPackage(pkg);const ready=join(f.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id);mkdirSync(ready,{recursive:true});writeFileSync(join(ready,'package.json'),JSON.stringify(pkg));}
  assert.ok(b.jobs.length>0);
  const before=f.store.packages(),jobs=f.store.jobs(b.id),readJob=f.store.job.bind(f.store);let fullReads=0;
  f.store.job=id=>{fullReads++;return readJob(id);};
  await f.service.reconcilePackages();await f.service.reconcilePackages();
  assert.equal(fullReads,0,'steady historical packages must not load full job/reference plans each tick');
  assert.deepEqual(f.store.packages(),before);assert.deepEqual(f.store.jobs(b.id),jobs);
  for(const pkg of before)assert.equal(readFileSync(join(f.root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id,'package.json'),'utf8'),JSON.stringify(pkg));
 }finally{f.close();}
});
