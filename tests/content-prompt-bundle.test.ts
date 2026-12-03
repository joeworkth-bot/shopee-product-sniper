import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixtureCopy} from './content-fixtures.js';
import {resolvePromptTemplates} from '../src/content/prompt-templates.js';
import {buildMetaPlan,analysisPrompt,analysisKey} from '../src/content/meta-planner.js';
import {copyReviewHash} from '../src/content/copy-review.js';
import {validateCompiled} from '../src/content/compiler.js';
import {createApiServer} from '../src/api/server.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import type {MetaRunner,MetaCommand} from '../src/content/meta-runner.js';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha256} from '../src/content/copy-review.js';
const raw={refPrompt:'Vertical 9:16 reference shoes, preserve exact product and presenter.',videoPrompt:'Vertical 9:16, 10 seconds. Speak exactly: ดูทรงคู่นี้ แวะชมได้',script:'ดูทรงคู่นี้ แวะชมได้',cta:'แวะชมได้',caption:'ก'.repeat(110),hashtags:['#ShopeeVideo','#รองเท้า','#แฟชั่น'],factIds:['visual-1']};
async function prepared(){const f=contentFixture(),b=f.service.createBatch('bundle-fixture'),job=await fixtureCopy(f,b.jobs[0]!,false);job.promptTemplates=resolvePromptTemplates(f.service.settings(),job.channel);return {...f,b,job};}
test('Meta full prompts are preserved, source-bound and both prompts participate in approval hash',async()=>{
 const f=await prepared();try{const plan=buildMetaPlan(raw,f.job,'new-bundle');assert.equal(plan.imagePrompt,raw.refPrompt);assert.equal(plan.videoPrompt,raw.videoPrompt);assert.ok(Object.hasOwn(plan,'promptBundle'));validateCompiled(plan,f.job.product,f.job.channel);
 assert.notEqual(copyReviewHash(plan),copyReviewHash({...plan,videoPrompt:plan.videoPrompt+' changed'}));assert.throws(()=>validateCompiled({...plan,videoPrompt:'wrong'},f.job.product,f.job.channel),/prompt|Prompt|changed/);
 assert.throws(()=>validateCompiled(plan,{...f.job.product,productUrl:'https://shopee.co.th/product/1/999'},f.job.channel),/binding|source|URL/);
 }finally{f.close();}
});
test('bundle refuses malformed source, unrelated tags, over-budget prompts and impossible speech',async()=>{
 const f=await prepared();try{
 for(const value of [{...raw,factIds:['visual-999']},{...raw,hashtags:['#อาหาร','#อาหารไทย','#เมนู']},{...raw,refPrompt:'a'.repeat(1901)},{...raw,caption:'ก'.repeat(109)},{...raw,caption:'ก'.repeat(121)},{...raw,script:'ยาว'.repeat(100)}])assert.throws(()=>buildMetaPlan(value,f.job,'invalid'));
 const shorter={...raw,caption:'ก'.repeat(110)};assert.ok(buildMetaPlan(shorter,f.job,'valid').grounding);assert.equal(f.job.plan.grounding?.review.state,'pending');
 assert.throws(()=>buildMetaPlan({...raw,caption:'ก'.repeat(105),hashtags:['#hairstyle','#freestyle','#foodfashion']},f.job,'unrelated-substrings'),/Hashtag unrelated/);
 }finally{f.close();}
});
test('cross-channel captions compare body independently from tags and hashtags must be disjoint',async()=>{
 const f=await prepared();try{
 f.job.plan=buildMetaPlan(raw,f.job,'first');f.service.saveJob(f.job);
 const peer=await fixtureCopy(f,f.b.jobs[1]!,false);peer.promptTemplates=resolvePromptTemplates(f.service.settings(),peer.channel);
 peer.plan=buildMetaPlan({...raw,cta:'ดูรายละเอียด',script:'ดูทรงรองเท้า ดูรายละเอียด',videoPrompt:'Vertical 9:16, 10 seconds. Speak exactly: ดูทรงรองเท้า ดูรายละเอียด',hashtags:['#ไอเดียแต่งตัว','#สไตล์','#ลุคแฟชั่น']},peer,'second');
 assert.ok(f.service.copyConflicts(peer).some(e=>/แคปชัน/.test(e)));
 peer.plan=buildMetaPlan({...raw,caption:'ข'.repeat(110),cta:'ดูรายละเอียด',script:'ดูทรงรองเท้า ดูรายละเอียด',videoPrompt:'Vertical 9:16, 10 seconds. Speak exactly: ดูทรงรองเท้า ดูรายละเอียด'},peer,'overlap');
 assert.ok(f.service.copyConflicts(peer).some(e=>/แท็ก/.test(e)));
 }finally{f.close();}
});
test('new analysis uses title and URL and changed URL invalidates the shared cache',async()=>{const f=await prepared();try{assert.ok(analysisPrompt(f.job).includes(f.job.product.productUrl));assert.notEqual(analysisKey(f.job,'image'),analysisKey({...f.job,product:{...f.job.product,productUrl:'https://shopee.co.th/product/1/2'}},'image'));}finally{f.close();}});
test('new batches identify the prompt pipeline and preparation snapshots the current effective templates',async()=>{const f=contentFixture();try{const b=f.service.createBatch('new-pipeline');assert.equal(b.jobs[0]?.promptTemplates?.platform,'shopee_video');}finally{f.close();}});
test('full prompt edit requires the current hash and clears human approval',async()=>{const f=await prepared();const token='bundle-edit-test-'.repeat(3);let api:ReturnType<typeof createApiServer>|undefined;try{
 f.job.plan=buildMetaPlan(raw,f.job,'received-bundle');f.service.saveJob(f.job);const expectedHash=copyReviewHash(f.job.plan);f.contentDb.close();
 api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});const headers={authorization:'Bearer '+token};const url='/api/v1/content/jobs/'+f.job.id+'/prompt-bundle';
 const saved=await api.inject({method:'PATCH',url,headers,payload:{expectedHash,output:{...raw,refPrompt:raw.refPrompt+' Soft daylight.'}}});assert.equal(saved.statusCode,200,saved.body);assert.equal(saved.json().plan.imagePrompt,raw.refPrompt+' Soft daylight.');assert.equal(saved.json().plan.grounding.review.state,'pending');
 assert.equal((await api.inject({method:'PATCH',url,headers,payload:{expectedHash,output:raw}})).statusCode,409);
 }finally{await api?.close();f.close();}});
test('new bundle correction preserves custom templates without adding legacy hook requirements',async()=>{const f=await prepared();try{
 const templates=f.service.settings().promptTemplates!.templates;f.service.updateTemplates(1,{...templates,video:'NO HOOK. Prepare a video prompt for {{product_name}}.'});f.service.saveJob(f.job);f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'synthetic fixture only');await f.service.prepare(f.b.id,[f.job.id],'correct-bundle');let copyCalls=0;const prompts:string[]=[];
 const runner:MetaRunner=async(c:MetaCommand,event)=>{const value=c.stage==='analysis'?{spokenName:'รองเท้า',observations:[{id:'visual-1',text:'มีรองเท้าในภาพ'}],titleLabels:[],unknowns:[],conflicts:[]}:(++copyCalls===1?{...raw,caption:'สั้น'}:raw);if(c.stage==='copy')prompts.push(c.prompt);mkdirSync(c.output,{recursive:true});const path=join(c.output,'response.txt'),text=JSON.stringify(value);writeFileSync(path,text);const checkpoint={jobId:c.jobId,requestId:c.requestId,stage:c.stage,prompt:c.prompt,sendAttempted:true,completed:true,textPath:path,textSha256:sha256(text)};writeFileSync(join(c.output,c.stage+'-checkpoint.json'),JSON.stringify(checkpoint));event({type:'text',checkpoint});return {type:'text',checkpoint};};
 const coordinator=new ContentCoordinator(f.service,runner);await coordinator.tick();await coordinator.tick();await coordinator.tick();assert.equal(copyCalls,2);assert.ok(prompts[1]!.includes('NO HOOK'));assert.equal(prompts[1]!.includes('required hook'),false);assert.equal(f.service.getJob(f.job.id).plan.grounding?.review.state,'pending');
 }finally{f.close();}});
test('completed oversized bundle remains editable after its one correction without another Meta send',async()=>{const f=await prepared();try{
 const invalid={...raw,refPrompt:'Vertical 9:16 '+ 'a'.repeat(1950)};f.service.saveJob(f.job);f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'synthetic fixture only');await f.service.prepare(f.b.id,[f.job.id],'oversized-bundle');let calls=0;
 const runner:MetaRunner=async(c,event)=>{calls++;const value=c.stage==='analysis'?{spokenName:'รองเท้า',observations:[{id:'visual-1',text:'มีรองเท้าในภาพ'}],titleLabels:[],unknowns:[],conflicts:[]}:invalid;mkdirSync(c.output,{recursive:true});const path=join(c.output,'response.txt'),text=JSON.stringify(value);writeFileSync(path,text);const checkpoint={jobId:c.jobId,requestId:c.requestId,stage:c.stage,prompt:c.prompt,sendAttempted:true,completed:true,textPath:path,textSha256:sha256(text)};writeFileSync(join(c.output,c.stage+'-checkpoint.json'),JSON.stringify(checkpoint));event({type:'text',checkpoint});return {type:'text',checkpoint};};
 const coordinator=new ContentCoordinator(f.service,runner);await coordinator.tick();await coordinator.tick();await coordinator.tick();const job=f.service.getJob(f.job.id);assert.equal(calls,3);assert.equal(job.state,'DRAFT');assert.equal(job.promptDraft?.output.refPrompt,invalid.refPrompt);
 const edited=f.service.editPromptBundle(job.id,copyReviewHash(job.plan),raw);assert.equal(edited.plan.imagePrompt,raw.refPrompt);assert.equal(edited.plan.promptBundle?.metaResultHash,sha256(JSON.stringify(invalid)));assert.equal(edited.plan.grounding?.review.state,'pending');assert.equal(calls,3);
 }finally{f.close();}});
