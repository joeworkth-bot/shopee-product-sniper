import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha256} from '../src/content/copy-review.js';
function fixture(){const f=contentFixture(),path=join(f.root,'presenter.bin');writeFileSync(path,'fixture');f.store.putAsset({id:'cost-presenter',role:'presenter',path,mime:'image/png',sha256:sha256('fixture'),bytes:7,jobId:null});for(const c of f.store.channels())f.store.putChannel({...c,revision:c.revision+1,presenterAssetId:'cost-presenter'});return f;}

test('target filtering bounds batch and daily-set reads and reloads membership on the next tick',async()=>{
  const f=fixture();try{
    const batch=startDaily(f.service,'target-cost-fixture'),jobs=f.store.jobs(batch.id);
    assert.ok(jobs.length>=30);
    f.db.prepare('UPDATE daily_items SET included=0 WHERE daily_set_id=?').run(batch.dailySetId);
    const originalBatch=f.store.batch.bind(f.store),originalList=f.repos.dailyItems.listForSet.bind(f.repos.dailyItems);
    let batches=0,lists=0;f.store.batch=id=>{batches++;return originalBatch(id);};f.repos.dailyItems.listForSet=id=>{lists++;return originalList(id);};
    const selected:string[]=[];f.service.isJobBusy=id=>{selected.push(id);return true;};
    const coordinator=new ContentCoordinator(f.service,async()=>{throw Error('cost fixture must never reach provider');});
    await coordinator.tick();assert.deepEqual(selected,[]);assert.ok(batches<=12,`batch reads grew with jobs: ${batches}`);assert.equal(lists,1);
    const wanted=jobs.find(j=>j.product.itemId==='2')!;
    f.db.prepare('UPDATE daily_items SET included=1 WHERE daily_item_id=?').run(wanted.product.dailyItemId);
    batches=0;lists=0;await coordinator.tick();assert.equal(selected[0],wanted.id);assert.ok(batches<=12);assert.equal(lists,1);
    selected.length=0;f.db.prepare('UPDATE daily_items SET included=0 WHERE daily_item_id=?').run(wanted.product.dailyItemId);
    await coordinator.tick();assert.deepEqual(selected,[]);
  }finally{f.close();}
});

test('target exclusion preserves jobs with attempted sends or existing media and products absent from the daily set',async()=>{
  for(const evidence of ['attempted','submissions','video','scene','absent'] as const){const f=fixture();try{
    const batch=startDaily(f.service,'target-evidence-'+evidence),job=f.store.jobs(batch.id)[0]!;
    f.db.prepare('UPDATE daily_items SET included=0 WHERE daily_set_id=?').run(batch.dailySetId);
    if(evidence==='attempted')job.checkpoint={sendAttempted:true};
    if(evidence==='submissions')job.submissions=1;
    if(evidence==='video')job.videoAssetId='existing-video';
    if(evidence==='scene')job.sceneAssetId='existing-scene';
    if(evidence==='absent')job.product.itemId='not-in-daily-set';
    f.service.saveJob(job);const selected:string[]=[];f.service.isJobBusy=id=>{selected.push(id);return true;};
    const coordinator=new ContentCoordinator(f.service,async()=>{throw Error('evidence fixture must never reach provider');});
    await coordinator.tick();assert.deepEqual(selected,[job.id],evidence);
  }finally{f.close();}}
});
