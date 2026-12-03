import {jobIndex} from '../src/content/job-index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,copyFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {saveImage,buildPackage,registerVideo,verifyVideo} from '../src/content/media.js';
import {startDaily} from '../src/content/daily.js';
import {DIRECT_TEMPLATE,prepareDirect,directProblems,captionCheck,extractPostText,validateDirectPrompt,validateDirectTemplate,renderProductionPrompt,directInputHash,acceptCaption,repairCaptionPrompt} from '../src/content/direct.js';
import {PROMPT_PRESETS,presetById,presetSnapshot,validateProductionPrompt,LEGACY_CAPTION_POLICY,PRESET_CAPTION_POLICY,PREVIOUS_PRESET_CAPTION_POLICY,UNIVERSAL_SHOPEE_DISCOVERY_TAGS,captionGuidance} from '../src/content/prompt-presets.js';
import {PRODUCT_ARCHETYPES,SHARED_PRODUCTION_PROMPT} from '../src/content/production-prompt-20261013.js';
import {characterCount} from '../src/content/social.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import type {MetaRunner} from '../src/content/meta-runner.js';
import {sha256} from '../src/content/copy-review.js';
import {settingsSchema} from '../src/content/contracts.js';

const oldCopy=(size=145,seed='ก')=>{const tags=' #รองเท้า #แต่งตัว #แฟชั่น';return seed.repeat(size-characterCount(tags)-1)+tags;};
const copy=(size=145,seed='ก')=>{const tags=' #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้า #แฟชั่น';return seed.repeat(size-characterCount(tags)-1)+tags;};
const checks={product:true,presenter:true,speech:true,subtitles:true,motion:true,claims:true};
test('saved archived and custom Prompts keep their caption policy until the new caption engine is selected',()=>{
 const old='M. STATELESS SHOPEE CAPTION ENGINE\nสร้างแคปชั่นภาษาไทยจากข้อมูลสินค้าและภาพอ้างอิง เป้าหมาย60–135ตัวอักษร รวมhashtagไม่เกิน150\nข้อความที่ผู้ใช้ปรับไว้';
 const channel={revision:5,productionPrompt:{preset:'fashion-ugc' as const,text:old}};
 assert.equal(presetSnapshot(channel).captionPolicy,'stateless150-v2');assert.equal(presetSnapshot(channel).template,old);
 assert.equal(presetSnapshot({revision:1}).captionPolicy,PRESET_CAPTION_POLICY);
 assert.equal(presetSnapshot({...channel,productionPrompt:{...channel.productionPrompt,text:presetById('fashion-ugc').prompt+'\nข้อความที่ผู้ใช้ปรับไว้'}}).captionPolicy,PRESET_CAPTION_POLICY);
});
test('fashion caption policy enforces140–150 and two discovery plus two or three product tags while old snapshots remain valid',()=>{
 const policy='fashion150-v3' as typeof PRESET_CAPTION_POLICY;
 const tags=['#ของฮิตแอปส้ม','#ShopeeVideoTH','#รองเท้า','#แฟชั่น'];
 const caption=(n:number,selected=tags)=>'ก'.repeat(n-characterCount(selected.join(' '))-1)+' '+selected.join(' ');
 for(const n of [139,140,150,151])assert.equal(captionCheck(caption(n),[],policy).status,n>=140&&n<=150?'valid':'invalid');
 assert.equal(captionCheck(caption(145,[...tags,'#แต่งตัว']),[],policy).status,'valid');
 const spaced='น้องหมีชมพูหวานมาแล้ว แอ๊ดด้า Butterbear โบว์ใหญ่น่ารัก ลายหัวใจสดใส ถูกใจเด็กๆแน่นอน #ของเด็ดแอปส้ม #ShopeeVideoTH #รองเท้าแตะเด็ก # Butterbear';
 const checkedSpaced=captionCheck(spaced,[],policy);
 assert.equal(checkedSpaced.status,'valid');
 assert.equal(checkedSpaced.characters,143);
 assert.equal(checkedSpaced.text.endsWith('#Butterbear'),true);
 for(const selected of [tags.slice(1),[...tags,'#แต่งตัว','#ลุค'],['#รองเท้า','#แฟชั่น','#แต่งตัว','#ลุค'],[...tags.slice(0,3),tags[2]!],['#ของฮิตแอปส้ม','#ของเด็ดแอปส้ม','#ShopeeVideoTH','#รองเท้า']])assert.equal(captionCheck(caption(145,selected),[],policy).status,'invalid');
 assert.equal(captionCheck(caption(144)+'👟',[],policy).status,'invalid');
 assert.equal(captionCheck('https://example.com '+caption(120),[],policy).status,'invalid');
 assert.equal(captionCheck(caption(145),[caption(145)],policy).status,'invalid');
 assert.equal(captionCheck(oldCopy(120),[],'stateless150-v2').status,'valid');
 assert.equal(captionCheck(caption(145,['#ของเด็ดแอปส้ม','#ShopeeFashion','#รองเท้า','#แฟชั่น']),[],policy).status,'valid');
 assert.equal(captionCheck(caption(145,['#ของปังดังในแอปส้ม','#shopeefashion','#รองเท้า','#แฟชั่น']),[],policy).status,'valid');
 assert.equal(captionCheck(caption(145,['#ของเด็ดแอปส้ม','#ของปังดังในแอปส้ม','#ShopeeFashion','#รองเท้า']),[],policy).status,'invalid');
 assert.equal(captionCheck(caption(145,['#ShopeeFashion','#shopeefashion','#รองเท้า','#แฟชั่น']),[],policy).status,'invalid');
 const prompt=presetById('fashion-ugc').prompt;
 for(const tag of ['#ของฮิตแอปส้ม','#ของเด็ดแอปส้ม','#ShopeeVideoTH','#ร้านเด็ดแอปส้ม','#ของปังดังในแอปส้ม','#ShopeeFashion'])assert.ok(prompt.includes(tag));
 assert.match(prompt,/140–150/);assert.ok(!prompt.includes('60–135'));assert.ok(!prompt.includes('CAPTION STYLE POOL'));
});
async function setup(){const f=contentFixture();const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');for(const c of f.store.channels()){const {id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,presenterAssetId:presenter.id,publishingAccountId:null});}const b=startDaily(f.service,'direct-test',new Date().toISOString(),['1:1']);for(const j of b.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}f.store.putSettings({...f.service.settings(),pythonPath:import.meta.filename});mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-main.bin'),'fixture-only');return {f,b,presenter,product};}
function videoFixture(root:string){const video=join(root,'fixture.mp4');execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=180x320:r=12','-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','7','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',video],{windowsHide:true,timeout:30000});return video;}

test('new direct references skip old thumbnail peers and reuse only the same original source',async()=>{
 const {f,b,product}=await setup(),saved=globalThis.fetch,calls:string[]=[];
 const original='https://down-th.img.susercontent.com/file/fixture-product',thumbnail=original+'@resize_w320_nl.webp';
 globalThis.fetch=async input=>{calls.push(String(input));return new Response(new Uint8Array(fixturePng));};
 try{
  const first=f.service.getJob(b.jobs[0]!.id);first.product.imageUrl=thumbnail;first.product.productAssetId=null;await prepareDirect(f.service,first);
  assert.notEqual(first.product.productAssetId,product.id,'unknown old thumbnail cannot be reused');assert.equal(f.store.asset(first.product.productAssetId!)!.sourceUrl,original);assert.deepEqual(calls,[original]);
  const second=f.service.getJob(b.jobs[1]!.id);second.product.imageUrl=thumbnail;second.product.productAssetId=null;await prepareDirect(f.service,second);assert.equal(second.product.productAssetId,first.product.productAssetId);assert.deepEqual(calls,[original]);
  const frozen=structuredClone(first);await prepareDirect(f.service,first);assert.deepEqual(first,frozen);assert.equal(f.store.requests().length,0);
 }finally{globalThis.fetch=saved;f.close();}
});
test('existing frozen references remain unchanged; an explicit new Studio revision fetches the original',async()=>{
 const {f,b,product}=await setup(),saved=globalThis.fetch;
 const original='https://down-th.img.susercontent.com/file/fixture-product';
 globalThis.fetch=async()=>new Response(new Uint8Array(fixturePng));
 try{
  const old=f.service.getJob(b.jobs[0]!.id);old.product.productAssetId=(await saveImage(f.root,f.store,fixturePng,'product',null,original)).id;old.product.imageUrl=original+'@resize_w320_nl.webp';await prepareDirect(f.service,old);old.state='NEEDS_FIX';f.service.saveJob(old);const frozen=structuredClone(old);
  const next=await f.service.newRevision(old.id);assert.equal(next.product.productAssetId,null);await prepareDirect(f.service,next);assert.notEqual(next.product.productAssetId,product.id);assert.equal(f.store.asset(next.product.productAssetId!)!.sourceUrl,original);assert.deepEqual(f.service.getJob(old.id),frozen);
  const uploaded=f.service.getJob(b.jobs[1]!.id);uploaded.product.imageUrl=old.product.imageUrl;uploaded.state='NEEDS_FIX';f.service.saveJob(uploaded);const uploadedRevision=await f.service.newRevision(uploaded.id);assert.equal(uploadedRevision.product.productAssetId,product.id,'uploaded/unknown-origin reference must remain explicit');await prepareDirect(f.service,uploadedRevision);assert.equal(uploadedRevision.product.productAssetId,product.id);
 }finally{globalThis.fetch=saved;f.close();}
});
const archivedCheck=(text:string,peers:string[]=[],policy:Parameters<typeof captionCheck>[2]='stateless150-v2')=>captionCheck(text,peers,policy);
test('caption hard150 NFC spaces hashtags emoji and frozen legacy policy',()=>{
 for(const n of [99,100,139,140,150,151]){const result=archivedCheck(oldCopy(n),[],PREVIOUS_PRESET_CAPTION_POLICY);assert.equal(result.characters,n);assert.equal(result.status,n<=150?'valid':'invalid');assert.equal(!!result.warning,n<100||n>140&&n<=150);}
 for(const n of [139,140,150,151])assert.equal(archivedCheck(oldCopy(n),[],LEGACY_CAPTION_POLICY).status,n>=140&&n<=150?'valid':'invalid');
 assert.equal(archivedCheck('ลุคนี้ดูลงตัว ลองดูรายละเอียดเพิ่มเติม #แฟชั่น #ป้ายยา').status,'valid','target is not a mandatory minimum');
 assert.equal(archivedCheck('ลุคนี้ดูลงตัว 👟👜 #แฟชั่น #ป้ายยา').status,'valid');
 assert.equal(archivedCheck('ลุคนี้ดูลงตัว 👟👜👒 #แฟชั่น #ป้ายยา').status,'invalid');
 assert.equal(archivedCheck('ลุคนี้ดูลงตัว 👟 #แฟชั่น #ป้ายยา',[],LEGACY_CAPTION_POLICY).status,'invalid');
 assert.equal(archivedCheck('#แฟชั่น #ป้ายยา').status,'invalid');
 assert.equal(archivedCheck('  '+oldCopy(145).replaceAll(' ',' \n ')).characters,145);
 assert.equal(archivedCheck(oldCopy(),[oldCopy()]).status,'invalid');assert.equal(archivedCheck(oldCopy().replace('#แฟชั่น','#รองเท้า')).status,'invalid');
 assert.equal(archivedCheck(oldCopy().replace('#แฟชั่น','#ลุค'),[oldCopy()]).status,'invalid','changing tags cannot hide an identical caption sentence');
 assert.equal(archivedCheck(oldCopy(145,'ข'),[oldCopy()]).status,'valid','different sentences may share relevant tags');
 assert.equal(extractPostText('before [POST_TEXT]'+oldCopy()+'[/POST_TEXT] after'),oldCopy());assert.equal(extractPostText('[POST_TEXT]one[/POST_TEXT][POST_TEXT]two[/POST_TEXT]'),'');
 assert.equal(characterCount('ก้'),2);assert.equal(characterCount('e\u0301'),1);
});
test('stateless captions use target60–135 without padding and preserve the hard150 limit',()=>{
 for(const n of [59,60,99,100,135,136,140,150,151]){const result=archivedCheck(' '+oldCopy(n).replaceAll(' ',' \n ')+' ');assert.equal(result.characters,n);assert.equal(result.status,n<=150?'valid':'invalid');assert.equal(!!result.warning,n<60||n>135&&n<=150);}
 assert.match(captionGuidance('stateless150-v2'),/60–135/);
 assert.match(captionGuidance(PREVIOUS_PRESET_CAPTION_POLICY),/100–140/);
 assert.match(captionGuidance(LEGACY_CAPTION_POLICY),/140–150/);
 assert.equal(archivedCheck(oldCopy(139)).warning,'นอกเป้าหมาย 60–135 ตัวอักษร แต่ยังไม่เกิน 150');
 assert.equal(archivedCheck(oldCopy(139),[],PREVIOUS_PRESET_CAPTION_POLICY).warning,null);
 assert.throws(()=>renderProductionPrompt('ชื่อสินค้ายาว '+ 'ก'.repeat(60000),presetById('fashion-ugc').prompt),/60,000|160 KiB/,'validate final title plus full Prompt before any send');
});
test('old social snapshot and caption repair stay frozen while explicit new revisions use the supplied stateless preset',async()=>{
 const {f,b}=await setup();try{
  const old=f.service.getJob(b.jobs[0]!.id);old.studio!.captionPolicy=PREVIOUS_PRESET_CAPTION_POLICY;old.studio!.template='สร้างวิดีโอภาษาไทยจากชื่อสินค้าและรูปที่แนบ ใช้ตัวละครและสินค้าเดิมตลอดคลิป วิดีโอแนวตั้งประมาณสิบวินาที แคปชั่นเป้าหมาย 100–140 ตัวอักษร รวม hashtag ไม่เกิน 150';
  await prepareDirect(f.service,old);acceptCaption(f.service,old,'[POST_TEXT]'+oldCopy(139)+'[/POST_TEXT]','fixture');old.state='NEEDS_FIX';f.service.saveJob(old);const frozen=structuredClone(old);
  const c=f.store.channel(old.channel.id)!,{id,revision,updatedAt,...config}=c;f.service.updateChannel(id,revision,{...config,productionPrompt:{preset:'fashion-ugc',text:presetById('fashion-ugc').prompt}});
  await prepareDirect(f.service,old);assert.deepEqual(f.service.getJob(old.id),frozen);assert.equal(old.studio!.caption.warning,null);assert.match(repairCaptionPrompt(f.service,old),/100–140/);
  const next=await f.service.newRevision(old.id);assert.equal(next.studio!.captionPolicy,PRESET_CAPTION_POLICY);assert.equal(next.studio!.template,presetById('fashion-ugc').prompt);assert.match(repairCaptionPrompt(f.service,next),/140–150/);assert.ok(repairCaptionPrompt(f.service,next).includes('#ShopeeFashion'));assert.equal(f.store.requests().length,0);
 }finally{f.close();}
});
test('one combined Creative Director preset have no variables and preserve supplied dynamic workflow',()=>{
 assert.deepEqual(PROMPT_PRESETS.map(p=>p.id),['fashion-ugc']);
 assert.equal(presetById('fashion-ugc').prompt,SHARED_PRODUCTION_PROMPT,'Preset must return canonical Autopilot SHARED_PRODUCTION_PROMPT');
 for(const p of PROMPT_PRESETS){validateProductionPrompt(p.prompt);assert.ok(p.prompt.includes('AUTOPILOT_WORKFLOW: 2-TURN_PLANNER_VIDEO_V1'));for(const archetype of PRODUCT_ARCHETYPES)assert.ok(p.prompt.includes(archetype),'all 10 archetypes belong inside the preset');assert.ok(p.prompt.includes('10) SHOPEE CAPTION + HASHTAGS — STRICT OUTPUT CONTRACT'));assert.ok(p.prompt.includes('140–150'));assert.ok(p.prompt.includes('CHARACTER_REFERENCE: ภาพแนบที่ 1'));assert.ok(p.prompt.includes('PRODUCT_REFERENCE: ภาพแนบที่ 2'));assert.ok(!p.prompt.includes('{{'));const sent=renderProductionPrompt('ชื่อจริง {{channel_angle}}',p.prompt);assert.equal(sent,p.prompt.replace('{product_name_from_system}','ชื่อจริง {{channel_angle}}'));assert.ok(sent.includes('ชื่อจริง {{channel_angle}}'));validateDirectPrompt(sent);}
 assert.throws(()=>validateProductionPrompt('ก'.repeat(55000)),/160 KiB/);assert.throws(()=>validateProductionPrompt('x'.repeat(60001)),/60,000/);assert.throws(()=>validateProductionPrompt(presetById('fashion-ugc').prompt+'{{voice}}'),/ไม่ใช้ตัวแปร/);
 const fits='x'.repeat(59900);validateProductionPrompt(fits);assert.throws(()=>renderProductionPrompt('ชื่อสินค้า'.repeat(50),fits),/60,000/,'validate final transmitted input, not only editor text');
});
test('preset snapshot stays frozen across channel changes; no hidden direction or peer data is sent',async()=>{
 const {f,b}=await setup();try{const j=f.service.getJob(b.jobs[0]!.id);j.channel.angle='ANGLE_MUST_NOT_SEND';j.channel.style='STYLE_MUST_NOT_SEND';f.service.saveJob(j);const current=f.store.channels()[0]!,{id,revision,updatedAt,...config}=current;f.service.updateChannel(id,revision,{...config,productionPrompt:{preset:'fashion-ugc',text:presetById('fashion-ugc').prompt}});await prepareDirect(f.service,j);assert.equal(j.studio!.presetId,'fashion-ugc');assert.equal(j.plan.videoPrompt,renderProductionPrompt(j.product.title,presetById('fashion-ugc').prompt,jobIndex(f.store.db,j.id)));assert.ok(!j.plan.videoPrompt.includes('ANGLE_MUST_NOT_SEND'));assert.ok(!j.plan.videoPrompt.includes('STYLE_MUST_NOT_SEND'));assert.equal(j.studio!.captionPolicy,PRESET_CAPTION_POLICY);const original=directInputHash(j);j.studio!.captionPolicy=LEGACY_CAPTION_POLICY;assert.notEqual(directInputHash(j),original);assert.ok(directProblems(f.service,j).length);j.studio!.captionPolicy=PRESET_CAPTION_POLICY;acceptCaption(f.service,j,'[POST_TEXT]'+copy(145)+'[/POST_TEXT]','fixture');assert.equal(j.studio!.caption.status,'valid');}finally{f.close();}
});
test('existing direct snapshots keep their original prompt hash and legacy caption policy',async()=>{
 const {f,b}=await setup();try{const j=f.service.getJob(b.jobs[0]!.id);delete j.studio!.presetId;delete j.studio!.captionPolicy;j.studio!.template=DIRECT_TEMPLATE;j.studio!.templateRevision=1;await prepareDirect(f.service,j);const oldHash=sha256(JSON.stringify({product:j.product,channel:j.channel,template:j.studio!.template,templateRevision:1}));assert.equal(j.studio!.inputHash,oldHash);assert.equal(directProblems(f.service,j).length,0);const hash=j.studio!.promptHash;await prepareDirect(f.service,j);assert.equal(j.studio!.promptHash,hash);acceptCaption(f.service,j,'[POST_TEXT]'+oldCopy(139)+'[/POST_TEXT]','legacy');assert.equal(j.studio!.caption.status,'invalid');acceptCaption(f.service,j,'[POST_TEXT]'+oldCopy(140)+'[/POST_TEXT]','legacy');assert.equal(j.studio!.caption.status,'valid');}finally{f.close();}
});
test('direct templates preserve full Thai title, no truncation and strict variables',()=>{
 validateDirectTemplate(DIRECT_TEMPLATE);validateDirectPrompt('ก'.repeat(27000));assert.throws(()=>validateDirectPrompt('ก'.repeat(55000)),/160 KiB/);assert.throws(()=>validateDirectPrompt('x'.repeat(60001)),/60,000/);assert.throws(()=>validateDirectTemplate(DIRECT_TEMPLATE.replace('{{product_title}}','removed')),/ตัวแปร/);
 assert.equal(settingsSchema.safeParse({pythonPath:'p',waitSeconds:600,headed:false,openai:{model:'old'}}).success,false);
 const astral=DIRECT_TEMPLATE+'𐐀'.repeat(12000);validateDirectTemplate(astral);
 assert.equal(settingsSchema.safeParse({pythonPath:'p',waitSeconds:600,headed:false,directPrompt:{revision:1,template:astral}}).success,true,'settings must count Unicode code points, not UTF-16 units');
});
test('direct snapshot binds title and both reference hashes; changed settings affect only new jobs',async()=>{
 const {f,b}=await setup();try{const j=f.service.getJob(b.jobs[0]!.id);j.product.title='รองเท้าสีดำ ชื่อยาว ภาษาไทย {{channel_angle}}';f.service.saveJob(j);await prepareDirect(f.service,j);assert.ok(j.plan.videoPrompt.includes(j.product.title));assert.equal(j.stage,'ugc');assert.equal(j.plan.imagePrompt,'');assert.ok(j.plan.videoPrompt.includes('CHARACTER_REFERENCE: ภาพแนบที่ 1'));assert.equal(directProblems(f.service,j).length,0);const hash=j.studio!.promptHash;await prepareDirect(f.service,j);assert.equal(j.studio!.promptHash,hash);j.product.title='changed';assert.ok(directProblems(f.service,j).length);assert.equal(f.store.requests().length,0);}finally{f.close();}
});
test('one product x three channels needs only three serial video sends, no account/key; recovery never resends; caption edits revoke package',async()=>{
 const {f,b,presenter,product}=await setup();try{const video=videoFixture(f.root);let sends=0,active=0,maxActive=0;
 const prompts:string[]=[];const runner:MetaRunner=async(command,event)=>{sends++;prompts.push(command.prompt);active++;maxActive=Math.max(maxActive,active);assert.equal(command.stage,'ugc');assert.equal(command.operation,'generate');assert.deepEqual(command.references.map(r=>r.id),[presenter.id,product.id]);assert.equal(command.prompt,renderProductionPrompt(b.jobs.find(j=>j.id===command.jobId)!.product.title,presetById('fashion-ugc').prompt,jobIndex(f.store.db,command.jobId)));assert.equal(f.store.request(command.requestId)?.status,'SUBMITTING');mkdirSync(command.output,{recursive:true});const path=join(command.output,'video.mp4'),textPath=join(command.output,'response.txt');copyFileSync(video,path);writeFileSync(textPath,'[POST_TEXT]'+copy(145,['ก','ข','ค'][sends-1])+'[/POST_TEXT]');const cp={jobId:command.jobId,requestId:command.requestId,stage:command.stage,prompt:command.prompt,sendAttempted:true,completed:true,downloadedPath:path,downloadedSha256:sha256(readFileSync(path)),textPath,textSha256:sha256(readFileSync(textPath)),conversationUrl:'https://www.meta.ai/prompt/fixture-'+sends};writeFileSync(join(command.output,'ugc-checkpoint.json'),JSON.stringify(cp));event({type:'submitting',checkpoint:{...cp,completed:false}});const result={type:'result',checkpoint:cp};event(result);active--;return result;};
 const coordinator=new ContentCoordinator(f.service,runner);for(let i=0;i<3;i++)await coordinator.tick();const completed=f.service.getBatch(b.id).jobs.filter(j=>j.state==='NEEDS_REVIEW');assert.equal(completed.length,3);assert.equal(sends,3);assert.equal(maxActive,1);
 assert.equal(new Set(prompts).size,3,'each channel job has its own JOB_INDEX');assert.equal(new Set(prompts.map(p=>p.replace(/^JOB_INDEX: \d+$/m,'JOB_INDEX: shared'))).size,1,'all other template text stays identical');const first=completed[0]!;first.state='SUBMITTING';f.service.saveJob(first);const request=f.store.request(first.operationId!)!;request.status='WAITING';f.store.putRequest(request);f.service.recoverInterrupted();assert.equal(f.service.getJob(first.id).state,'QUEUED');const run=f.store.runs()[0]!;run.state='RUNNING';f.store.putRun(run);await coordinator.tick();assert.equal(sends,3);
 for(const j of completed){assert.deepEqual(j.technical?.warnings,['duration-outside-8-12-seconds']);await f.service.approve(j.id,checks,f.service.getJob(j.id).studio!.caption.revision);}
 const original=f.store.packages().find(p=>p.jobId===first.id)!;const revision=await f.service.editCaption(first.id,f.service.getJob(first.id).studio!.caption.revision,copy(146,'ง'));assert.notEqual(revision.id,first.id);assert.equal(revision.state,'NEEDS_REVIEW');assert.equal(revision.videoAssetId!==first.videoAssetId,true);assert.equal(f.store.packages().filter(p=>p.status==='READY').length,2);assert.equal(existsSync(join(f.root,'channels',original.channelId,original.localDate,'ready',original.id)),false);await f.service.approve(revision.id,checks,f.service.getJob(revision.id).studio!.caption.revision);assert.equal(f.store.packages().filter(p=>p.status==='READY').length,3);assert.equal(sends,3);
 await assert.rejects(f.service.editCaption(revision.id,1,copy()),/revision/);
 }finally{f.close();}
});
test('missing or invalid caption gets exactly one text-only repair in same conversation and never regenerates video',async()=>{
 const {f,b}=await setup();try{const video=videoFixture(f.root),stages:string[]=[];const runner:MetaRunner=async(command,event)=>{stages.push(command.stage);mkdirSync(command.output,{recursive:true});const cp:Record<string,unknown>={jobId:command.jobId,requestId:command.requestId,stage:command.stage,prompt:command.prompt,sendAttempted:true,completed:true,conversationUrl:'https://www.meta.ai/prompt/one'};
 if(command.stage==='ugc'){const path=join(command.output,'video.mp4');copyFileSync(video,path);cp.downloadedPath=path;cp.downloadedSha256=sha256(readFileSync(path));}else{assert.equal(command.stage,'caption');assert.equal(command.conversationUrl,'https://www.meta.ai/prompt/one');assert.match(command.prompt,/ไม่สร้างหรือแก้วิดีโอ/);const path=join(command.output,'response.txt');writeFileSync(path,'[POST_TEXT]ยังสั้น[/POST_TEXT]');cp.textPath=path;cp.textSha256=sha256(readFileSync(path));}event({type:'submitting',checkpoint:cp});const result={type:command.stage==='ugc'?'result':'text',checkpoint:cp};event(result);return result;};
 const coordinator=new ContentCoordinator(f.service,runner);await coordinator.tick();assert.equal(f.service.getJob(b.jobs[0]!.id).stage,'caption');const asset=f.service.getJob(b.jobs[0]!.id).videoAssetId;await coordinator.tick();const j=f.service.getJob(b.jobs[0]!.id);assert.equal(j.state,'NEEDS_REVIEW');assert.equal(j.studio!.caption.status,'invalid');assert.deepEqual(stages,['ugc','caption']);assert.equal(j.videoAssetId,asset);await assert.rejects(f.service.approve(j.id,checks,f.service.getJob(j.id).studio!.caption.revision));const fixed=await f.service.editCaption(j.id,j.studio!.caption.revision,copy());assert.equal(fixed.studio!.caption.status,'valid');await f.service.approve(j.id,checks,f.service.getJob(j.id).studio!.caption.revision);
 }finally{f.close();}
});
test('uncertain direct send defers its channel and checks the same request while unsent channels progress',async()=>{
 const {f,b}=await setup();try{let sends=0,resumes=0;const runner:MetaRunner=async(command,event)=>{if(command.operation==='generate')sends++;else resumes++;const cp={jobId:command.jobId,requestId:command.requestId,stage:command.stage,prompt:command.prompt,sendAttempted:true,conversationUrl:'https://www.meta.ai/prompt/'+command.jobId};event({type:'submitted',checkpoint:cp});return {type:'waiting',checkpoint:cp};};const coordinator=new ContentCoordinator(f.service,runner);await coordinator.tick();await coordinator.tick();assert.equal(sends,2);const j=f.service.getJob(b.jobs[0]!.id),id=j.operationId;assert.equal(j.state,'DEFERRED');await assert.rejects(f.service.newRevision(j.id),/Resolve/);coordinator.resume(j.id);await coordinator.tick();assert.equal(sends,2);assert.equal(resumes,1);assert.equal(f.service.getJob(j.id).operationId,id);}finally{f.close();}
});
test('stale caption approval and staged package after crash cannot release an older caption',async()=>{
 const {f,b}=await setup();try{const j=f.service.getJob(b.jobs[0]!.id);await prepareDirect(f.service,j);const video=videoFixture(f.root);j.videoAssetId=(await registerVideo(f.root,f.store,video,j.id)).id;j.technical=await verifyVideo(video,10,true);j.studio!.caption={...j.studio!.caption,...captionCheck(copy()),revision:2};j.plan.caption=copy();j.state='NEEDS_REVIEW';f.service.saveJob(j);
 const edited=await f.service.editCaption(j.id,2,copy(146,'จ'));await assert.rejects(f.service.approve(j.id,checks,2),/revision/);await assert.rejects(f.service.approve(j.id,checks),/revision/);
 await buildPackage(f.root,edited,f.store.asset(edited.videoAssetId!)!,b.localDate);
 const indexBefore=jobIndex(f.store.db,j.id),highBefore=f.store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='content_job_index_sequence'").get();const next=await f.service.editCaption(edited.id,3,copy(147,'ช'));assert.notEqual(next.id,j.id);assert.equal(jobIndex(f.store.db,next.id),indexBefore);assert.equal(next.plan.videoPrompt,j.plan.videoPrompt);assert.deepEqual(f.store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='content_job_index_sequence'").get(),highBefore);await assert.rejects(f.service.approve(edited.id,checks,3),/superseded/);const pkg=await f.service.approve(next.id,checks,4) as {caption:string};assert.equal(pkg.caption,copy(147,'ช'));assert.equal(f.store.requests().length,0);const retry=await f.service.newRevision(next.id);assert.equal(jobIndex(f.store.db,retry.id),indexBefore);
 }finally{f.close();}
});
test('non-fashion archetypes reject #ShopeeFashion and accept universal discovery tags while plannedCaption eliminates redundant repair turn',async()=>{
 const policy=PRESET_CAPTION_POLICY;
 const build=(selected:string[],seed='ด')=>{const suffix=' '+selected.join(' ');return seed.repeat(145-characterCount(suffix))+suffix;};
 const withFashionTag=build(['#ของฮิตแอปส้ม','#ShopeeFashion','#สายชาร์จ','#แกตเจ็ต']);
 const withUniversalTags=build([UNIVERSAL_SHOPEE_DISCOVERY_TAGS[0]!,UNIVERSAL_SHOPEE_DISCOVERY_TAGS[4]!,'#สายชาร์จ','#แกตเจ็ต']);
 for(const nonFashion of ['GADGET_IT_TOOLS','HOME_KITCHEN_CLEANING','BEAUTY_PERSONAL_CARE','STATIONERY_FLAT_MISC']){
  const rejected=captionCheck(withFashionTag,[],policy,nonFashion);
  assert.equal(rejected.status,'invalid');
  assert.match(rejected.error??'',/#ShopeeFashion/);
  assert.equal(captionCheck(withUniversalTags,[],policy,nonFashion).status,'valid');
 }
 for(const fashion of ['FOOTWEAR','APPAREL','BAGS_ACCESSORIES',undefined]){
  assert.equal(captionCheck(withFashionTag,[],policy,fashion).status,'valid');
 }
 const {f,b}=await setup();try{
  const j=f.service.getJob(b.jobs[0]!.id);
  await prepareDirect(f.service,j);
  j.studio!.archetype='GADGET_IT_TOOLS';
  j.studio!.plannedCaption=withUniversalTags;
  const repair=repairCaptionPrompt(f.service,j);
  assert.ok(repair.includes('ห้ามใช้ #ShopeeFashion'));
  assert.ok(!repair.includes('- #ShopeeFashion'));
  acceptCaption(f.service,j,'ไม่มีแท็ก POST_TEXT ในข้อความตอบกลับ','req-ugc');
  assert.equal(j.studio!.caption.status,'valid','ugc stage falls back to valid plannedCaption');
  assert.equal(j.studio!.caption.text,withUniversalTags);
 }finally{f.close();}
});

test('variation seed is frozen on the prepared job and repeats for the same work', async () => {
  const {f,b}=await setup();
  try {
    const job=f.service.getJob(b.jobs[0]!.id);
    await prepareDirect(f.service,job);
    const frozen=job.studio!.variationSeed;
    assert.ok(frozen,'seed must be frozen on the job');
    const reloaded=f.service.getJob(job.id);
    assert.deepEqual(reloaded.studio!.variationSeed,frozen);
    await prepareDirect(f.service,reloaded);
    assert.deepEqual(reloaded.studio!.variationSeed,frozen);
  } finally { f.close(); }
});
