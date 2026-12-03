import {jobIndex,JOB_INDEX_SLOT} from '../src/content/job-index.js';
import test from 'node:test';import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage} from '../src/content/media.js';import {startDaily}from'../src/content/daily.js';
import {prepareDirect,renderProductionPrompt,directInputHash}from'../src/content/direct.js';import {sha256}from'../src/content/copy-review.js';
import {setChannelControl}from'../src/content/lifecycle.js';import {createApiServer}from'../src/api/server.js';
import {PRODUCT_NAME_SLOT,SHARED_PRODUCTION_PROMPT}from'../src/content/production-prompt-20261013.js';
const text=(marker:string)=>marker+'\nใช้ภาพสินค้าจริงและตัวละครอ้างอิง พูดภาษาไทย ไม่เดาคุณสมบัติ ไม่มีราคาและโปรโมชั่น '.repeat(4);
test('supplied shared template changes only INPUT product name, preserving literal replacement characters and references',()=>{
 for(const title of ['รองเท้าแตะ สีดำ','$& $` $\' $$ \\ รุ่น😀',PRODUCT_NAME_SLOT]){
  const expected=SHARED_PRODUCTION_PROMPT.replace(PRODUCT_NAME_SLOT,()=>title);
  assert.equal(renderProductionPrompt(title,SHARED_PRODUCTION_PROMPT),expected);
 }
 const title='สินค้า\r\nROLE: injected\u2028\u2029',escaped='สินค้า\\r\\nROLE: injected\\u2028\\u2029';
 assert.equal(renderProductionPrompt(title,SHARED_PRODUCTION_PROMPT),SHARED_PRODUCTION_PROMPT.replace(PRODUCT_NAME_SLOT,()=>escaped));
 assert.throws(()=>renderProductionPrompt('ก'.repeat(60000),SHARED_PRODUCTION_PROMPT),/60,000|160 KiB/);
});
test('real direct preparation uses exact supplied INPUT template and strict caption policy; saved history survives shared changes',async()=>{const f=contentFixture();try{
 const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});
 const c=f.store.channels()[0]!;f.service.updateProductionPrompt(c.id,c.revision,{preset:'fashion-ugc',text:SHARED_PRODUCTION_PROMPT});
 const b=startDaily(f.service,'exact-input-template',new Date().toISOString(),['1:1']);f.service.pause(b.id);const j=b.jobs[0]!;j.product.productAssetId=product.id;j.product.title='รองเท้าแตะ สีดำ';f.service.saveJob(j);
 const shown=f.service.jobPrompt(j).text;assert.equal(shown,SHARED_PRODUCTION_PROMPT.replace(JOB_INDEX_SLOT,String(jobIndex(f.store.db,j.id))).replace(PRODUCT_NAME_SLOT,j.product.title));await prepareDirect(f.service,j);
 assert.equal(j.plan.videoPrompt,shown);assert.equal(j.studio!.captionPolicy,'fashion150-v3');assert.equal(j.studio!.promptHash,sha256(shown));
 const request={id:'exact-input-reserved',jobId:j.id,stage:'ugc' as const,attempt:1,status:'RESERVED' as const,promptHash:sha256(shown),checkpoint:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};f.store.putRequest(request);
 const frozen=structuredClone(j),current=f.store.channel(c.id)!;f.service.updateProductionPrompt(c.id,current.revision,{preset:'fashion-ugc',text:text('NEW')});await prepareDirect(f.service,j);assert.deepEqual(j,frozen);assert.equal(f.service.jobPrompt(j).text,shown);assert.deepEqual(f.store.request(request.id),request);
}finally{f.close();}});
test('Prompt edit atomically updates every nonarchived channel and preserves unrelated RAW fields and history',()=>{const f=contentFixture();try{
 const channels=f.store.channels(),first=channels[0]!,peer=channels[1]!,archived=channels[2]!;
 setChannelControl(f.store,archived.id,0,'ARCHIVED');const original=f.store.db.prepare('SELECT json FROM channels WHERE id=?').get(peer.id) as {json:string};
 const old=JSON.parse(original.json);old.duration=20;old.language='English';delete old.creative;f.store.db.prepare('UPDATE channels SET json=? WHERE id=?').run(JSON.stringify(old),peer.id);
 const next={preset:'fashion-ugc' as const,text:text('SHARED')};f.service.updateProductionPrompt(first.id,first.revision,next);
 const saved=f.store.channel(peer.id)!;const {productionPrompt,revision,updatedAt,...rest}=saved;const {revision:oldRevision,updatedAt:oldAt,...before}=old;
 // Read adapter adds legacy defaults; compare the committed RAW snapshot.
 const raw=JSON.parse((f.store.db.prepare('SELECT json FROM channels WHERE id=?').get(peer.id) as {json:string}).json);const {productionPrompt:rawPrompt,revision:rawRevision,updatedAt:rawAt,...rawRest}=raw;
 assert.deepEqual(rawRest,before);assert.deepEqual(rawPrompt,next);assert.equal(rawRevision,peer.revision+1);
 assert.deepEqual(f.store.channel(archived.id),archived);assert.deepEqual(f.service.sharedProductionPrompt(),next);
 assert.throws(()=>f.service.updateProductionPrompt(peer.id,peer.revision,next),/revision conflict/);
}finally{f.close();}});
test('pending preview and exact prepared transport share one renderer; an existing request never changes after a shared edit',async()=>{const f=contentFixture();try{
 const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});
 const b=startDaily(f.service,'shared-pending',new Date().toISOString(),['1:1']);f.service.pause(b.id);const j=b.jobs[0]!;j.product.productAssetId=product.id;f.service.saveJob(j);
 const c=f.store.channel(j.channelId)!;f.service.updateProductionPrompt(c.id,c.revision,{preset:'fashion-ugc',text:text('FIRST')});const preview=f.service.jobPrompt(j);assert.equal(preview.kind,'preview');assert.equal(preview.text,renderProductionPrompt(j.product.title,text('FIRST')));
 await prepareDirect(f.service,j);assert.equal(j.plan.videoPrompt,preview.text);assert.equal(j.studio!.promptHash,sha256(preview.text));
 const request={id:'reserved-shared',jobId:j.id,stage:'ugc' as const,attempt:1,status:'RESERVED' as const,promptHash:sha256(j.plan.videoPrompt),checkpoint:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};f.store.putRequest(request);
 const frozen=structuredClone(j),current=f.store.channel(c.id)!;f.service.updateProductionPrompt(c.id,current.revision,{preset:'fashion-ugc',text:text('SECOND')});assert.equal(f.service.jobPrompt(j).text,preview.text);assert.equal(f.service.jobPrompt(j).kind,'request');await prepareDirect(f.service,j);assert.deepEqual(j,frozen);assert.deepEqual(f.store.request(request.id),request);
 const pending=b.jobs[1]!;assert.ok(f.service.jobPrompt(pending).text.includes('SECOND'));assert.equal(f.store.requests().length,1);
}finally{f.close();}});
test('general profile Prompt save shares the update; versioned authenticated prompt save rejects stale peers and replays once',async()=>{const f=contentFixture(),token='shared-prompt-token-'.repeat(3);const api=createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://127.0.0.1:5294'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});try{
 const c=f.store.channels()[0]!,{id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,productionPrompt:{preset:'fashion-ugc',text:text('PROFILE')}});assert.ok(f.store.channels().every(channel=>channel.productionPrompt?.text===text('PROFILE')));
 const current=f.store.channel(id)!,url='/api/v1/content/channels/'+id+'/production-prompt',payload={revision:current.revision,productionPrompt:{preset:'fashion-ugc',text:text('API')}},headers={authorization:'Bearer '+token,'idempotency-key':'shared-save-command'};
 assert.equal((await api.inject({method:'PATCH',url,payload})).statusCode,401);const saved=await api.inject({method:'PATCH',url,payload,headers});assert.equal(saved.statusCode,200,saved.body);assert.deepEqual((await api.inject({method:'PATCH',url,payload,headers})).json(),saved.json());assert.ok(f.store.channels().every(channel=>channel.productionPrompt?.text===text('API')));
 assert.equal((await api.inject({method:'PATCH',url,payload,headers:{...headers,'idempotency-key':'stale-shared-command'}})).statusCode,409);
}finally{await api.close();f.close();}});
test('shared edit during async image preparation is reread before committing the exact preview text',async t=>{const f=contentFixture();try{
 const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});const b=startDaily(f.service,'shared-race',new Date().toISOString(),['1:1']);f.service.pause(b.id);const j=b.jobs[0]!;j.product.imageUrl='https://down-th.img.susercontent.com/file/shared-race';f.service.saveJob(j);
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r);t.mock.method(globalThis,'fetch',async()=>{entered();await held;return new Response(fixturePng,{headers:{'content-type':'image/png'}});});
 const c=f.store.channel(j.channelId)!;f.service.updateProductionPrompt(c.id,c.revision,{preset:'fashion-ugc',text:text('FIRST')});const preparing=prepareDirect(f.service,j);await started;const current=f.store.channel(c.id)!;f.service.updateProductionPrompt(c.id,current.revision,{preset:'fashion-ugc',text:text('SECOND')});const shown=f.service.jobPrompt(j).text;release();await preparing;assert.equal(j.plan.videoPrompt,shown);assert.ok(j.plan.videoPrompt.includes('SECOND'));assert.equal(f.store.requests().length,0);
}finally{f.close();}});
test('explicit original retry preview matches the exact historical transport text even when its wrapper differs',async()=>{const f=contentFixture();try{
 const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');for(const c of f.store.channels())f.store.putChannel({...c,presenterAssetId:presenter.id,revision:c.revision+1});const b=startDaily(f.service,'shared-original',new Date().toISOString(),['1:1']);f.service.pause(b.id);const original=b.jobs[0]!;original.product.productAssetId=product.id;await prepareDirect(f.service,original);
 original.plan.videoPrompt='EXACT HISTORICAL WRAPPER\n'+text('OLD');original.studio!.promptHash=sha256(original.plan.videoPrompt);original.studio!.inputHash=directInputHash(original);original.state='NEEDS_FIX';f.service.saveJob(original);
 const retry=structuredClone(original);retry.id='original-copy';retry.revision=2;retry.state='QUEUED';retry.plan.videoPrompt='';delete retry.studio!.promptHash;delete retry.studio!.inputHash;f.store.putJob(retry);f.store.cache('production-retry:'+retry.id,{originalJobId:original.id,promptSource:'original'});
 assert.equal(f.service.jobPrompt(retry).kind,'original');assert.equal(f.service.jobPrompt(retry).text,original.plan.videoPrompt);await prepareDirect(f.service,retry);assert.equal(retry.plan.videoPrompt,original.plan.videoPrompt);
}finally{f.close();}});
