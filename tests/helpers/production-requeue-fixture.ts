import {randomUUID} from 'node:crypto';
import {contentFixture,fixturePng} from '../content-fixtures.js';
import {saveImage} from '../../src/content/media.js';
import {startDaily} from '../../src/content/daily.js';
import {previewProductionRequeue,confirmProductionRequeue} from '../../src/content/production-requeue.js';
export async function requeueFixture(count=2){const f=contentFixture(),presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');for(const channel of f.store.channels())f.store.putChannel({...channel,revision:channel.revision+1,presenterAssetId:presenter.id});const batch=startDaily(f.service,'bulk-requeue-fixture',new Date().toISOString(),['1:1']),original=batch.jobs[0]!;original.state='NEEDS_FIX';original.product.productAssetId=product.id;f.store.putJob(original);const jobs=[f.service.getJob(original.id)];for(let i=1;i<count;i++){const job=structuredClone(jobs[0]!);job.id=randomUUID();job.product.itemId=String(1000+i);job.product.title='Bulk production '+i;f.store.putJob(job);jobs.push(job);}return {...f,jobs,channel:original.channelId};}
