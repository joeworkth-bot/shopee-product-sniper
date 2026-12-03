import type {contentFixture} from '../content-fixtures.js';
import type {ContentPackage} from '../../src/content/contracts.js';

/** Qualified synthetic product evidence for runtime tests with mocked phones.
 * The production data guard runs unchanged; no runtime acceptance is claimed. */
export function seedPublishingSource(f:ReturnType<typeof contentFixture>,pkg:ContentPackage):void {
 const batch=f.service.createBatch('publishing-source-fixture'),base=batch.jobs.find(j=>j.channelId===pkg.channelId&&j.product.shopId===pkg.product.shopId&&j.product.itemId===pkg.product.itemId);
 if(!base)throw Error('Synthetic package must reference a fixture product');
 const at=new Date().toISOString(),round=f.repos.rounds.get('r')!,source=f.repos.observations.get(base.product.observationId)!;
 const roundId='publishing-normal-source';f.repos.rounds.create({...round,roundId,slot:'zz-publishing-source',startedAt:at,finishedAt:at});
 const observationId='zz-'+roundId+'-'+pkg.product.itemId;f.repos.observations.insert({...source,roundId,observationId,title:pkg.product.title,imageUrl:base.product.imageUrl,productUrl:pkg.product.url,observedAt:at});
 f.store.putJob({...base,id:pkg.jobId,revision:base.revision+1,product:{...base.product,observationId,title:pkg.product.title,productUrl:pkg.product.url,observedAt:at}});
}
