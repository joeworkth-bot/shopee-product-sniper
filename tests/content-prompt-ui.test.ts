import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixtureCopy,fixturePng} from './content-fixtures.js';
import {resolvePromptTemplates} from '../src/content/prompt-templates.js';
import {buildMetaPlan} from '../src/content/meta-planner.js';
import {copyReviewHash} from '../src/content/copy-review.js';
import {saveImage} from '../src/content/media.js';
// Retain old snapshot editing compatibility; the replacement UI intentionally removes its human script gate.
test('legacy prompt snapshot edits still invalidate approval and never submit Meta',async()=>{
 const f=contentFixture();try{const b=f.service.createBatch('prompt-compat'),j=await fixtureCopy(f,b.jobs[0]!,false);j.promptTemplates=resolvePromptTemplates(f.service.settings(),j.channel);
 const raw={refPrompt:'Vertical 9:16 shoes, preserve product and presenter.',videoPrompt:'Vertical 9:16, 10 seconds. Speak exactly: ดูทรงคู่นี้ แวะชมได้',script:'ดูทรงคู่นี้ แวะชมได้',cta:'แวะชมได้',caption:'ก'.repeat(110),hashtags:['#ShopeeVideo','#รองเท้า','#แฟชั่น'],factIds:['visual-1']};j.plan=buildMetaPlan(raw,j,'compat');f.service.saveJob(j);
 const edited=f.service.editPromptBundle(j.id,copyReviewHash(j.plan),{...raw,refPrompt:raw.refPrompt+' Soft daylight.'});assert.equal(edited.plan.grounding?.review.state,'pending');assert.deepEqual(f.store.requests(),[]);
 }finally{f.close();}
});
test('legacy product-image upload remains available for existing draft history',async()=>{
 const f=contentFixture();try{const b=f.service.createBatch('upload-compat'),j=b.jobs[0]!,asset=await saveImage(f.root,f.store,fixturePng,'product');f.service.updateProduct(j.id,[],asset.id);assert.equal(f.service.getJob(j.id).product.productAssetId,asset.id);assert.equal(f.store.requests().length,0);}finally{f.close();}
});
