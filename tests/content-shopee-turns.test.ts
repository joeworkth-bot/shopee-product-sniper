import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {computeRuntimeSourceHash} from '../src/runtime/launcher.js';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {processShopeeVideoPost,readCoverAsset,saveImage,verifyVideo} from '../src/content/media.js';
import {ContentCoordinator} from '../src/content/coordinator.js';
import {sha256} from '../src/content/copy-review.js';
import {startDaily} from '../src/content/daily.js';
import type {MetaRunner} from '../src/content/meta-runner.js';
import {SHOPEE_COLOR_PALETTES,SHOPEE_COVER_ELEMENTS,SHOPEE_FX_ELEMENTS,SHOPEE_FX_PRESETS,applyFullAutoStudioStyles,buildShopeeBlueprintSummary,defaultShopeePromptStudio,describeShopeeActiveFxSummary,findThaiHighlightRange,hasLegacyShopeeDefaultTemplates,hasLegacyShopeeStyleAliases,isCustomStudioMode,isFullAutoStudioStyles,parseShopeePromptStudio,previewShopeePrompts,renderShopeeTurn,resolveShopeeColorPalette,resolveShopeeCoverConfig,resolveShopeeCreativeFxConfig,resolveShopeeSpeechBudget,serializeShopeePromptStudio,shopeePromptInputs,validateShopeePromptStudio} from '../src/content/shopee-prompt-studio.js';
import {SHOPEE_DEFAULT_TEMPLATES} from '../src/content/shopee-turn-templates.js';
import {cleanCleanFirstFramePrompt,fixShopeeCoverThaiCopy,parseShopeePlan,renderShopeeMedia,resolveEffectiveVoiceDelivery,sanitizeCoverLayoutHazards,sanitizeShopeeVisual,stripFacePhrasesForNoFaceMode,stripNegatedCoverDefects,stripScaleInflationForPresenter,stripUpperBodyForLowerFootwearMode} from '../src/content/shopee-turn-plan.js';
import {confirmedShopeeTurnDeadline,exhaustibleUnknownRequest,INTERRUPTED_SEND_HOLD,partialInterruptedSend,shopeeTurnDeadline} from '../src/content/recovery.js';
import {ProductionRecovery,UNRESOLVED_RETRY_HOLD} from '../src/content/production-recovery.js';
import {productionRetryReason} from '../src/content/production-retry.js';
import {isAutopilotPrompt,isLegacyStyleBuilderPrompt,resolveJobHookText,SHARED_PRODUCTION_PROMPT} from '../src/content/production-prompt-20261013.js';
import {rolloverDailyProduction,rolloverBlockReason} from '../src/content/daily-rollover.js';
import {prepareDirect,repairCaptionPrompt} from '../src/content/direct.js';
import {buildVariationSeed} from '../src/content/variation-seed.js';
import {bangkokDate} from '../src/core/use-events.js';
import {AndroidQueue} from '../src/android/queue.js';
import {channelControl,setChannelControl} from '../src/content/lifecycle.js';

const caption='ดูรายละเอียดรองเท้าจากภาพจริงก่อนเลือกคู่ที่ชอบ ลองเช็กทรงและสีให้เข้ากับชุดที่ใส่ประจำ #ShopeeFashion #ShopeeVideoTH #รองเท้า #แต่งตัว';
const plan={
  input_conflict:{has_conflict:false,reason:null},
  product_blueprint:{
    detected_category:'FASHION_FOOTWEAR',is_fashion_item:true,product_style_dna:'รองเท้าสีดำ',
    locked_presentation_mode:'HAND_HOLD_ONLY',locked_scene_lighting_outfit_anchor:'โต๊ะไม้ แสงหน้าต่าง ชุดสีครีม',
    verified_product_visuals_th_en:'รองเท้าสีดำ พื้นขาว',
  },
  cover_plan:{cover_headline_th:'ดูทรงรองเท้า',cover_badge_or_subtext_th:null,cover_generation_prompt:'ปกกราฟิก พาดหัวดูทรงรองเท้า'},
  first_frame_plan:{
    starting_pose_and_camera:'ถือรองเท้าระดับอก',video_hook_overlay_th:'ดูทรงรองเท้า',
    kinematic_bridge_to_video:'หมุนข้อมือต่อเนื่อง',first_frame_generation_prompt:'ถือรองเท้าระดับอก ห้ามชี้ตะกร้า',
  },
  video_plan:{thai_script:'รองเท้ารองเท้ารองเท้ารองเท้ารองเท้ารองเท้า รองเท้ารองเท้ารองเท้ารองเท้ารองเท้ารองเท้า รองเท้ารองเท้ารองเท้ารองเท้ารองเท้าเด็ก',video_generation_prompt:'หมุนข้อมือต่อเนื่อง ชี้นิ้ว จากนั้นแสดงรองเท้าจนจบ'},
  caption_raw:caption,
};

test('Shopee studio compiles the configured plan and couples visual prompts',()=>{
  const studio=defaultShopeePromptStudio();
  studio.styles.scene_context='custom';studio.styles.custom_scene='ห้องริมหน้าต่าง';studio.customNote='ใช้โทนอุ่น';
  validateShopeePromptStudio(serializeShopeePromptStudio(studio));
  assert.match(previewShopeePrompts(studio,'รองเท้า').planning,/ห้องริมหน้าต่าง[\s\S]*ใช้โทนอุ่น|ใช้โทนอุ่น[\s\S]*ห้องริมหน้าต่าง/);
  const result=parseShopeePlan(JSON.stringify(plan),'รองเท้า',1,false);
  assert.equal(result.kind,'valid',JSON.stringify(result));
  if(result.kind!=='valid')return;
  const media=renderShopeeMedia(studio,'รองเท้า',1,result.plan);
  assert.match(media.cover,/ปกกราฟิก พาดหัวดูทรงรองเท้า/);
  assert.doesNotMatch(media.cover,/รูปลักษณ์สินค้า:|รองเท้าสีดำ พื้นขาว/u);
  assert.doesNotMatch(media.video,/รูปลักษณ์สินค้า:|รองเท้าสีดำ พื้นขาว/u);
  assert.match(media.video,/Visual Image Reference Authority 100%/);
  assert.equal(media.video.split(plan.product_blueprint.locked_scene_lighting_outfit_anchor).length,3);
  assert.doesNotMatch(media.video,/ชี้ตะกร้า|ชี้ถุงส้ม|ชี้นิ้ว|ตะกร้า|ปุ่มกด/);
  const spokenPlan={
    ...plan,
    first_frame_plan:{...plan.first_frame_plan,video_hook_overlay_th:'ถุงส้ม',first_frame_generation_prompt:'ถือรองเท้าระดับอก ชี้ถุงส้ม ก้มมองปุ่ม ตะกร้าหวาย ปุ่มกด'},
    video_plan:{
      thai_script:'รองเท้าคู่นี้ใส่เดินสบายมาก ทรงสวยแมตช์ง่ายเข้ากับทุกลุค งานตัดเย็บเนี๊ยบตรงปกสุด กดดูที่ถุงส้มมุมซ้ายล่างเลย',
      video_generation_prompt:'หมุนข้อมือต่อเนื่อง ชี้ไปที่มุมซ้ายล่าง กดตะกร้า ถุงส้ม ปุ่มกด โชว์รองเท้าจนจบ',
    },
  };
  const spokenParsed=parseShopeePlan(JSON.stringify(spokenPlan),'รองเท้า',2,false);
  assert.equal(spokenParsed.kind,'valid',JSON.stringify(spokenParsed));
  if(spokenParsed.kind==='valid'){
    const rendered=renderShopeeMedia(studio,'รองเท้า',2,spokenParsed.plan);
    const [beforeScript,scriptPart]=rendered.video.split('บทพูดสำหรับเสียงเท่านั้น ห้ามแสดงเป็นกราฟิก: ');
    assert.doesNotMatch(beforeScript??'',/ชี้ตะกร้า|ชี้ถุงส้ม|ชี้นิ้ว|ชี้ไปที่|ก้มมองปุ่ม|ตะกร้า|ถุงส้ม|ปุ่มกด/);
    assert.match(beforeScript??'',/คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%/u);
    assert.doesNotMatch(beforeScript??'',/ไร้โลโก้|ZERO text|ZERO typography/iu);
    assert.match(scriptPart??'',/ถุงส้มมุมซ้ายล่าง/);

    const cleanStudio=defaultShopeePromptStudio();
    cleanStudio.styles.video_graphic_fx='off';
    const cleanRendered=renderShopeeMedia(cleanStudio,'รองเท้า',2,spokenParsed.plan);
    const [cleanBefore]=cleanRendered.video.split('บทพูดสำหรับเสียงเท่านั้น ห้ามแสดงเป็นกราฟิก: ');
    assert.match(cleanBefore??'',/โหมดคลิปคลีนธรรมชาติ \(Clean Raw UGC\): ห้ามใส่ประกายกากเพชรเสริม[\s\S]*คงไว้เฉพาะโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% \(เพียงแต่ไม่เพิ่มป้ายซับไตเติลลอยทับฉาก\)/u);
    assert.doesNotMatch(cleanBefore??'',/ไร้โลโก้|ZERO text|ZERO typography/iu);
  }
  const repairedParsed=parseShopeePlan(JSON.stringify({
    ...plan,
    video_plan:{...plan.video_plan,thai_script:'รองเท้าสวยๆ | ทรงดีมาก | ใส่เดินนุ่ม | แมตช์ชุดง่าย | กดดูถุงส้มเลย'},
    caption_raw:'สั้นๆ 😍 #ShopeeFashion',
  }),'รองเท้า',3,true);
  assert.equal(repairedParsed.kind,'valid',JSON.stringify(repairedParsed));
  studio.styles.cover_richness='skip';
  assert.equal(renderShopeeMedia(studio,'รองเท้า',1,result.plan).cover,'');
  assert.equal(parseShopeePlan('{"input_conflict":{"has_conflict":true,"reason":"คนละสินค้า"}}','รองเท้า',1,false).kind,'conflict');
  assert.equal(parseShopeePlan(JSON.stringify({...plan,caption_raw:'สั้น'}),'รองเท้า',1,false).kind,'invalid');
});

test('Shopee same-chat repair and media survive a coordinator restart between turns',async()=>{
  const f=contentFixture();
  try{
    const pythonPath=process.env.P41_TEST_PYTHON;
    assert.ok(pythonPath,'P41_TEST_PYTHON is required for the syllable integration test');
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const ch=f.store.channels()[0]!;
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
    f.store.putSettings({...f.service.settings(),pythonPath});
    f.repos.settings.set({key:'workspace:controls',value:{state:'applied',desired:{production:false}}});
    mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
    const batch=startDaily(f.service,'shopee-three-turns',new Date().toISOString(),['1:1'],[ch.id]);
    const selected=batch.jobs.find(j=>j.product.itemId==='1')!;
    selected.product.productAssetId=product.id;f.service.saveJob(selected);
    const cover=join(f.root,'cover.png'),video=join(f.root,'video.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=red:s=180x320','-frames:v','1','-threads','1',cover],{windowsHide:true});
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});
    const conversationUrl='https://www.meta.ai/prompt/shopee-three-turn-fixture';
    const calls:Parameters<MetaRunner>[0][]=[];
    const runner:MetaRunner=async(command,event)=>{
      const previous=calls.at(-1);
      calls.push(command);
      assert.equal(command.operation,'generate');
      assert.equal(command.conversationUrl,previous?conversationUrl:null);
      assert.equal(command.parentRequestId,previous?.requestId);
      assert.equal(command.parentPrompt,previous?.prompt);
      const checkpoint={
        ...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,
        conversationUrl,prompt:command.prompt,sendAttempted:true,identityBound:true,
      };
      event({type:'submitting',checkpoint});
      let result;
      if(command.stage==='analysis'){
        const textPath=join(command.output,'response.txt');
        writeFileSync(textPath,previous?JSON.stringify(plan):'broken JSON');
        result={type:'text',checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
      }else{
        const downloadedPath=join(command.output,command.stage==='cover'?'cover.png':'video.mp4');
        copyFileSync(command.stage==='cover'?cover:video,downloadedPath);
        result={type:'downloaded',checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
      }
      event(result);return result;
    };
    for(let step=0;step<5;step++){
      const coordinator=new ContentCoordinator(f.service,runner,{operatorJobId:selected.id});
      try{await coordinator.tick(true);}finally{await coordinator.stop();}
    }
    const job=f.service.getJob(selected.id),pkg=f.store.packageByJob(job.id);
    assert.deepEqual(calls.map(call=>call.stage),['analysis','analysis','cover','ugc'],JSON.stringify({state:job.state,stage:job.stage,error:job.error,run:job.runId&&f.store.run(job.runId)?.state}));
    assert.equal(job.state,'APPROVED',job.error??undefined);
    assert.equal(job.submissions,1);
    assert.equal(pkg?.cover?.sha256,sha256(readFileSync(cover)));
    assert.equal(job.studio?.rawVideoSha256,sha256(readFileSync(video)));
    assert.equal(pkg?.video.sha256,job.technical?.sha256);
    assert.notEqual(pkg?.video.sha256,job.studio?.rawVideoSha256);
    assert.equal(Math.round(Number(job.technical?.duration)),10);
    const coveredPath=f.store.asset(job.videoAssetId!)?.path;
    assert.ok(coveredPath,'covered video asset exists');
    const avgRgb=(input:string,ss?:string)=>{
      const raw=execFileSync('ffmpeg',['-nostdin','-v','error',...(ss?['-ss',ss]:[]),'-i',input,'-frames:v','1','-vf','scale=1:1:flags=area','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{windowsHide:true});
      assert.equal(raw.length,3);
      return [raw[0]!,raw[1]!,raw[2]!] as const;
    };
    const maxDiff=(a:readonly [number,number,number],b:readonly [number,number,number])=>Math.max(Math.abs(a[0]-b[0]),Math.abs(a[1]-b[1]),Math.abs(a[2]-b[2]));
    const coveredAt0=avgRgb(coveredPath,'0'),coveredAt2=avgRgb(coveredPath,'2'),coverRgb=avgRgb(cover),rawVideoAt0=avgRgb(video,'0');
    assert.ok(maxDiff(coveredAt0,coverRgb)<30,`expected cover baked at t=0: ${coveredAt0} vs ${coverRgb}`);
    assert.ok(maxDiff(coveredAt2,rawVideoAt0)<30,`expected main clip at t=2: ${coveredAt2} vs ${rawVideoAt0}`);
    assert.ok(maxDiff(coveredAt0,coveredAt2)>100,`expected t=0 cover distinct from t=2 video: ${coveredAt0} vs ${coveredAt2}`);
    assert.equal(pkg?.caption,caption);
    assert.deepEqual(f.store.requests().map(request=>request.status),['INVALID','COMPLETED','COMPLETED','COMPLETED']);
  }finally{f.close();}
});

test('Full-auto multi-product queue skips INPUT_CONFLICT, applies saved Shopee Studio updates to unsent jobs, and honors cover skip',async()=>{
  const f=contentFixture();
  try{
    const pythonPath=process.env.P41_TEST_PYTHON;
    assert.ok(pythonPath,'P41_TEST_PYTHON is required for the syllable integration test');
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const ch=f.store.channels()[0]!;
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
    f.store.putSettings({...f.service.settings(),pythonPath});
    mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
    const batch=startDaily(f.service,'shopee-multi-product-auto',new Date().toISOString(),['1:1','1:2'],[ch.id]);
    for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}

    const updatedStudio=defaultShopeePromptStudio();
    updatedStudio.styles.cover_richness='skip';
    updatedStudio.customNote='เน้นแสงธรรมชาติริมหน้าต่าง';
    const latestCh=f.store.channel(ch.id)!;
    f.service.updateProductionPrompt(latestCh.id,latestCh.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(updatedStudio)});

    const video=join(f.root,'video-skip-cover.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=teal:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});
    const job1=batch.jobs.find(j=>j.product.itemId==='1')!;
    const job2=batch.jobs.find(j=>j.product.itemId==='2')!;
    const calls:Parameters<MetaRunner>[0][]=[];
    const runner:MetaRunner=async(command,event)=>{
      calls.push(command);
      const chatUrl=`https://www.meta.ai/prompt/chat-${command.jobId}`;
      const checkpoint={
        ...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,
        conversationUrl:chatUrl,prompt:command.prompt,sendAttempted:true,identityBound:true,
      };
      event({type:'submitting',checkpoint});
      if(command.stage==='analysis'){
        assert.equal(command.conversationUrl,null,'each product starts in its own fresh Meta chat');
        assert.match(command.prompt,/เน้นแสงธรรมชาติริมหน้าต่าง/,'unsent job picks up newly saved Shopee Studio settings');
        const textPath=join(command.output,'response.txt');
        const payload=command.jobId===job1.id
          ? {input_conflict:{has_conflict:true,reason:null}}
          : {...plan,cover_plan:{cover_headline_th:null,cover_badge_or_subtext_th:'',cover_generation_prompt:null}};
        writeFileSync(textPath,JSON.stringify(payload));
        const result={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
        event(result);return result;
      }
      assert.equal(command.jobId,job2.id);
      assert.equal(command.stage,'ugc','cover turn is skipped when cover_richness=skip');
      assert.equal(command.conversationUrl,chatUrl);
      assert.match(command.prompt,/เน้นแสงธรรมชาติริมหน้าต่าง/,'customNote propagates into Turn 3 video prompt');
      const downloadedPath=join(command.output,'video.mp4');
      copyFileSync(video,downloadedPath);
      const result={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
      event(result);return result;
    };
    const coordinator=new ContentCoordinator(f.service,runner);
    try{
      for(let step=0;step<6;step++)await coordinator.tick(true);
    }finally{await coordinator.stop();}

    const finalJob1=f.service.getJob(job1.id),finalJob2=f.service.getJob(job2.id),pkg2=f.store.packageByJob(job2.id);
    assert.ok(['NEEDS_FIX','FAILED'].includes(finalJob1.state),finalJob1.state);
    assert.match(finalJob1.error??'',/INPUT_CONFLICT/);
    assert.equal(f.store.packageByJob(job1.id),undefined);
    assert.equal(finalJob2.state,'APPROVED',finalJob2.error??undefined);
    assert.equal(pkg2?.cover,undefined);
    assert.equal(pkg2?.video.sha256,sha256(readFileSync(video)));
    assert.equal(pkg2?.caption,caption);
    assert.deepEqual(calls.map(c=>[c.jobId,c.stage]),[[job1.id,'analysis'],[job2.id,'analysis'],[job2.id,'ugc']]);
  }finally{f.close();}
});

test('Shopee plan edge cases: seed scrubbing, clean negated visual sanitizer, mode intersections, directives propagation, and prompt budget',()=>{
  const studio=defaultShopeePromptStudio();
  assert.match(studio.templates.planning,/PRODUCT_ONLY/);
  for(let idx=1;idx<=35;idx++){
    const inputs=shopeePromptInputs(studio,'รองเท้าผ้าใบ',idx);
    assert.doesNotMatch(inputs.VARIATION_SEED,/ตะกร้า|ลิงก์|ชี้เป้า|ๆ/);
  }
  assert.equal(
    sanitizeShopeeVisual('โดยไม่มีสติกเกอร์รกแบบหน้าปก ไม่มีตะกร้าสาน และไม่ชี้นิ้ว'),
    'โดยไม่มีสติกเกอร์รกแบบหน้าปก',
  );
  assert.equal(
    sanitizeShopeeVisual('เห็นสินค้าชัด ห้ามมีตะกร้าจริงในฉาก และห้ามชี้นิ้ว'),
    'เห็นสินค้าชัด',
  );

  // cover_richness=skip accepts null/empty cover_generation_prompt while non-skip rejects empty cover_generation_prompt
  const nullCoverPlan={...plan,cover_plan:{cover_headline_th:'',cover_badge_or_subtext_th:null,cover_generation_prompt:null},first_frame_plan:{...plan.first_frame_plan,video_hook_overlay_th:''}};
  assert.equal(parseShopeePlan(JSON.stringify(nullCoverPlan),'รองเท้า',1,false,{cover_richness:'skip'}).kind,'valid');
  assert.equal(parseShopeePlan(JSON.stringify(nullCoverPlan),'รองเท้า',1,false,{cover_richness:'full'}).kind,'invalid');

  // presence_mode x demo_action combinations remain satisfiable and auto-clamp after repair
  const productOnlyPlan={...plan,product_blueprint:{...plan.product_blueprint,locked_presentation_mode:'PRODUCT_ONLY'}};
  assert.equal(parseShopeePlan(JSON.stringify(productOnlyPlan),'รองเท้า',1,false,{presence_mode:'product',demo_action:'hold'}).kind,'valid');
  assert.equal(parseShopeePlan(JSON.stringify(plan),'รองเท้า',1,false,{presence_mode:'detail',demo_action:'hold'}).kind,'valid');
  const clamped=parseShopeePlan(JSON.stringify({...plan,product_blueprint:{...plan.product_blueprint,is_fashion_item:false,locked_presentation_mode:'WEAR_FULL_LOOK'}}),'รองเท้า',1,true,{presence_mode:'product',demo_action:'hold'});
  assert.equal(clamped.kind,'valid',JSON.stringify(clamped));
  if(clamped.kind==='valid'){
    assert.equal(clamped.plan.product_blueprint.is_fashion_item,true);
    assert.equal(clamped.plan.product_blueprint.locked_presentation_mode,'PRODUCT_ONLY');
  }

  // Non-auto directives & customNote propagate into Turn 2 & Turn 3 and sanitize risky visual phrases
  studio.styles.presence_mode='product';
  studio.styles.bgm_style='none';
  studio.styles.voice_delivery='voiceover';
  studio.customNote='โทนมินิมอล ห้ามชี้ตะกร้า';
  if(clamped.kind==='valid'){
    const media=renderShopeeMedia(studio,'รองเท้า',1,clamped.plan);
    assert.match(media.cover,/โทนมินิมอล/);
    assert.doesNotMatch(media.cover,/ตะกร้า/);
    assert.match(media.video,/โหมดเห็นเฉพาะสินค้า/);
    assert.match(media.video,/ไม่มีเพลง/);
    assert.match(media.video,/เสียงบรรยายโดยไม่ขยับปาก/);
    assert.match(media.video,/โทนมินิมอล/);
    assert.doesNotMatch(media.video,/ชี้ตะกร้า|ตะกร้า/);
  }

  // Rendered prompt budget catches repeated variables / oversized notes at save validation time
  const oversized=defaultShopeePromptStudio();
  oversized.customNote='ก'.repeat(8000);
  oversized.templates.planning=oversized.templates.planning+'\n'+Array.from({length:8},()=>'{{CUSTOM_NOTE}}').join('\n');
  assert.throws(()=>validateShopeePromptStudio(serializeShopeePromptStudio(oversized)),/60,000|160 KiB/);
});

test('Exhausted Turn 1 repair fails job permanently and advances full-auto to next product; Shopee crash/deadline recovery handles Turn 1/2/3',async()=>{
  const f=contentFixture();
  try{
    const pythonPath=process.env.P41_TEST_PYTHON;
    assert.ok(pythonPath,'P41_TEST_PYTHON is required');
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const ch=f.store.channels()[0]!;
    const studio=defaultShopeePromptStudio();
    studio.styles.cover_richness='skip';
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(studio)});
    f.store.putSettings({...f.service.settings(),pythonPath});
    mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
    const batch=startDaily(f.service,'shopee-exhaust-repair',new Date().toISOString(),['1:1','1:2'],[ch.id]);
    const prodRecovery=new ProductionRecovery(f.store,f.repos);
    for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);prodRecovery.admit(j);}
    const video=join(f.root,'video-after-exhaust.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=purple:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});
    const job1=batch.jobs.find(j=>j.product.itemId==='1')!,job2=batch.jobs.find(j=>j.product.itemId==='2')!;
    const runner:MetaRunner=async(command,event)=>{
      const chatUrl=`https://www.meta.ai/prompt/exhaust-${command.jobId}`;
      const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,conversationUrl:chatUrl,prompt:command.prompt,sendAttempted:true,identityBound:true};
      event({type:'submitting',checkpoint});
      if(command.stage==='analysis'){
        const textPath=join(command.output,'response.txt');
        writeFileSync(textPath,command.jobId===job1.id?'not valid json':JSON.stringify(plan));
        const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
        event(res);return res;
      }
      const downloadedPath=join(command.output,'video.mp4');
      copyFileSync(video,downloadedPath);
      const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
      event(res);return res;
    };
    const coordinator=new ContentCoordinator(f.service,runner);
    try{
      for(let step=0;step<8;step++)await coordinator.tick(true);
    }finally{await coordinator.stop();}

    assert.equal(f.service.getJob(job1.id).state,'FAILED');
    assert.match(f.service.getJob(job1.id).error??'',/SHOPEE_PLAN_INVALID/);
    assert.equal(f.service.getJob(job2.id).state,'APPROVED');

    // Verify partialInterruptedSend & exhaustibleUnknownRequest & recoverInterrupted & trackDeadlineOutcome for Shopee Turn 1 (2 refs) & Turn 2 (cover) & Turn 3 follow-up
    const recoveryBatch=startDaily(f.service,'shopee-crash-recovery',new Date().toISOString(),['1:3','1:4','1:5'],[ch.id]);
    const rJob1=recoveryBatch.jobs.find(j=>j.product.itemId==='3')!;
    const rJob2=recoveryBatch.jobs.find(j=>j.product.itemId==='4')!;
    const rJob3=recoveryBatch.jobs.find(j=>j.product.itemId==='5')!;
    for(const rj of [rJob1,rJob2,rJob3]){
      rj.product.productAssetId=product.id;
      f.service.saveJob(rj);
      prodRecovery.admit(rj);
    }
    const refs=[
      {id:presenter.id,path:presenter.path,role:'presenter',sha256:presenter.sha256},
      {id:product.id,path:product.path,role:'product',sha256:product.sha256},
    ];
    // rJob1: interrupted unbound Turn 1 analysis with nativePlan=true (2 refs) -> isolated via INTERRUPTED_SEND_HOLD without pausing batch
    const cp1={jobId:rJob1.id,requestId:'req-r1',stage:'analysis',prompt:'turn1-prompt',nativePlan:true,sendAttempted:true,references:refs,baseline:[],conversationBaseline:[],responseCount:0};
    rJob1.stage='analysis';rJob1.state='SUBMITTING';rJob1.operationId='req-r1';rJob1.checkpoint=cp1;f.service.saveJob(rJob1);
    f.store.putRequest({id:'req-r1',jobId:rJob1.id,stage:'analysis',attempt:1,status:'SUBMITTING',promptHash:sha256('turn1-prompt'),checkpoint:cp1,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
    assert.equal(partialInterruptedSend(f.service,rJob1,f.store.request('req-r1')!),true);

    // rJob2: interrupted unbound Turn 2 cover -> isolated via partialInterruptedSend, and exhaustible when deferred & expired
    const cp2={jobId:rJob2.id,requestId:'req-r2',stage:'cover',prompt:'turn2-cover',parentRequestId:'parent-r2',conversationUrl:'https://www.meta.ai/prompt/cover-chat',sendAttempted:true,references:refs,baseline:[],conversationBaseline:[],responseCount:1};
    rJob2.stage='cover';rJob2.state='SUBMITTING';rJob2.operationId='req-r2';rJob2.conversationUrl='https://www.meta.ai/prompt/cover-chat';rJob2.studio!.shopeeParentRequestId='parent-r2';rJob2.checkpoint=cp2;f.service.saveJob(rJob2);
    f.store.putRequest({id:'req-r2',jobId:rJob2.id,stage:'cover',attempt:1,status:'SUBMITTING',promptHash:sha256('turn2-cover'),checkpoint:cp2,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
    assert.equal(partialInterruptedSend(f.service,rJob2,f.store.request('req-r2')!),true);

    // rJob3: Turn 3 follow-up UGC wrote identityBound:true to disk just before crash (no inline referenceIds on follow-up) -> promoted to DEFERRED without pausing batch
    const cp3Sql={jobId:rJob3.id,requestId:'req-r3',stage:'ugc',prompt:'turn3-video',parentRequestId:'parent-r3',videoOnly:true,conversationUrl:'https://www.meta.ai/prompt/video-chat',sendAttempted:true,references:refs,baseline:[],conversationBaseline:[],responseCount:2};
    rJob3.stage='ugc';rJob3.state='SUBMITTING';rJob3.operationId='req-r3';rJob3.conversationUrl='https://www.meta.ai/prompt/video-chat';rJob3.studio!.shopeeParentRequestId='parent-r3';rJob3.checkpoint=cp3Sql;f.service.saveJob(rJob3);
    f.store.putRequest({id:'req-r3',jobId:rJob3.id,stage:'ugc',attempt:1,status:'SUBMITTING',promptHash:sha256('turn3-video'),checkpoint:cp3Sql,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
    mkdirSync(f.service.outputPath(rJob3),{recursive:true});
    writeFileSync(join(f.service.outputPath(rJob3),'ugc-checkpoint.json'),JSON.stringify({...cp3Sql,identityBound:true}));

    f.service.recoverInterrupted();
    assert.notEqual(f.service.getBatch(recoveryBatch.id).state,'PAUSED','batch must not pause on isolated Turn 1/2 or bound Turn 3 follow-up');
    assert.equal(prodRecovery.chain(rJob1.id)?.holdReason,INTERRUPTED_SEND_HOLD);
    assert.equal(prodRecovery.chain(rJob2.id)?.holdReason,INTERRUPTED_SEND_HOLD);
    assert.equal(f.service.getJob(rJob3.id).state,'DEFERRED');
    assert.equal(f.store.request('req-r3')?.checkpoint?.identityBound,true);

    // Exhausted unknown cover request is recognized by exhaustibleUnknownRequest
    const expiredAt=new Date(Date.now()-60000).toISOString();
    const r2Latest=f.service.getJob(rJob2.id);
    r2Latest.state='DEFERRED';f.service.saveJob(r2Latest);
    f.store.putRequest({...f.store.request('req-r2')!,status:'WAITING',recovery:{scope:'job',checks:3,maxChecks:3,nextCheckAt:null,exhausted:true,windowDeadline:expiredAt,reason:'expired'}});
    assert.equal(exhaustibleUnknownRequest(f.service,f.store.request('req-r2')!),true);

    // Shopee Turn 2 cover deadline resolution advances outcomeSequence when processedSequence already passed chain.sequence
    const dBatch=startDaily(f.service,'shopee-deadline-track',new Date().toISOString(),['1:6'],[ch.id]);
    const dJob=dBatch.jobs.find(j=>j.product.itemId==='6')!;
    dJob.product.productAssetId=product.id;f.service.saveJob(dJob);
    const chain=prodRecovery.admit(dJob)!;
    const stateBefore=f.store.cached<{processedSequence:number;nextSequence:number}>('production-recovery:state')!;
    f.store.cache('production-recovery:state',{...stateBefore,processedSequence:chain.sequence});
    const oldCreated=new Date(Date.now()-700000).toISOString();
    const dCp={...cp2,jobId:dJob.id,requestId:'req-deadline',conversationUrl:'https://www.meta.ai/prompt/deadline-cover',identityBound:true};
    dJob.stage='cover';dJob.state='NEEDS_FIX';dJob.operationId='req-deadline';dJob.conversationUrl='https://www.meta.ai/prompt/deadline-cover';
    dJob.studio!.shopeeCoverRequired=true;dJob.studio!.shopeeParentRequestId='parent-r2';dJob.plan.imagePrompt='turn2-cover';
    dJob.checkpoint=dCp;f.service.saveJob(dJob);
    f.store.putRequest({
      id:'req-deadline',jobId:dJob.id,stage:'cover',attempt:1,status:'FAILED',promptHash:sha256('turn2-cover'),
      checkpoint:dCp,
      recovery:{scope:'job',checks:3,maxChecks:3,nextCheckAt:null,exhausted:true,windowDeadline:expiredAt,observation:'no_cover',reason:'deadline'},
      resolution:{kind:'result_deadline',providerOutcome:'unknown',observation:'no_cover',receiptId:'cover-deadline-req-deadline',at:new Date().toISOString()},
      createdAt:oldCreated,updatedAt:new Date().toISOString(),
    });
    prodRecovery.trackDeadlineOutcome(dJob.id);
    assert.ok((prodRecovery.chain(dJob.id)?.outcomeSequence??0)>chain.sequence,'trackDeadlineOutcome promotes Shopee cover deadline');
  }finally{f.close();}
});

test('Shopee Turn 2 cover invalid or bad aspect falls back to Turn 3 UGC on the same job and conversation',async()=>{
  const f=contentFixture();
  try{
    const pythonPath=process.env.P41_TEST_PYTHON;
    assert.ok(pythonPath,'P41_TEST_PYTHON is required');
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const ch=f.store.channels()[0]!;
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
    f.store.putSettings({...f.service.settings(),pythonPath});
    mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
    const batch=startDaily(f.service,'shopee-cover-fallback',new Date().toISOString(),['1:1','1:2'],[ch.id]);
    for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}
    const job1=batch.jobs.find(j=>j.product.itemId==='1')!,job2=batch.jobs.find(j=>j.product.itemId==='2')!;
    const badAspectCover=join(f.root,'square-200.png'),video=join(f.root,'raw-fallback.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=green:s=200x200','-frames:v','1',badAspectCover],{windowsHide:true});
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});

    const calls:Parameters<MetaRunner>[0][]=[];
    const runner:MetaRunner=async(command,event)=>{
      calls.push(command);
      const chatUrl=`https://www.meta.ai/prompt/fallback-${command.jobId}`;
      const checkpoint={
        ...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,
        conversationUrl:chatUrl,prompt:command.prompt,sendAttempted:true,identityBound:true,
      };
      event({type:'submitting',checkpoint});
      if(command.stage==='analysis'){
        const textPath=join(command.output,'response.txt');
        writeFileSync(textPath,JSON.stringify(plan));
        const result={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
        event(result);return result;
      }
      if(command.stage==='cover'){
        if(command.jobId===job1.id){
          const result={type:'invalid' as const,reason:'Completed download has the wrong media type',checkpoint:{...checkpoint,completedInvalid:true}};
          event(result);return result;
        }
        const downloadedPath=join(command.output,'cover.png');
        copyFileSync(badAspectCover,downloadedPath);
        const result={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
        event(result);return result;
      }
      const downloadedPath=join(command.output,'video.mp4');
      copyFileSync(video,downloadedPath);
      const result={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
      event(result);return result;
    };
    const coordinator=new ContentCoordinator(f.service,runner);
    try{
      for(let step=0;step<8;step++)await coordinator.tick(true);
    }finally{await coordinator.stop();}

    const rawSha=sha256(readFileSync(video));
    for(const orig of [job1,job2]){
      const jobCalls=calls.filter(c=>c.jobId===orig.id);
      assert.deepEqual(jobCalls.map(c=>c.stage),['analysis','cover','ugc']);
      const coverCall=jobCalls[1]!,ugcCall=jobCalls[2]!;
      assert.equal(ugcCall.conversationUrl,`https://www.meta.ai/prompt/fallback-${orig.id}`);
      assert.equal(ugcCall.parentRequestId,coverCall.requestId);
      assert.equal(ugcCall.parentPrompt,coverCall.prompt);
      const finalJob=f.service.getJob(orig.id),pkg=f.store.packageByJob(orig.id);
      assert.equal(finalJob.state,'APPROVED',finalJob.error??undefined);
      assert.equal(finalJob.submissions,1);
      assert.equal(finalJob.coverAssetId??null,null);
      assert.equal(pkg?.cover,undefined);
      assert.equal(pkg?.video.sha256,rawSha);
    }
  }finally{f.close();}
});

test('Shopee cover anti-defect rules guard templates, plan validation, and corrupt image files',async()=>{
  const badPlan={
    ...plan,
    cover_plan:{
      cover_headline_th:'พาดหัวยาวมากเกินยี่สิบแปดตัวอักษรไทยแน่นอนครับผม',
      cover_badge_or_subtext_th:'ซับเท็กซ์ยาวมากเกินสามสิบหกตัวอักษรไทยแน่นอนครับผมเลยนะ',
      cover_generation_prompt:'split-screen collage แบ่งครึ่งภาพ โชว์หน้าคู่กับเท้า',
    },
  };
  const rejected=parseShopeePlan(JSON.stringify(badPlan),'รองเท้า',1,false);
  assert.equal(rejected.kind,'invalid');
  if(rejected.kind==='invalid'){
    assert.ok(rejected.errors.some(e=>e.includes('ห้ามสั่งแบ่งครึ่งภาพ')),JSON.stringify(rejected.errors));
    assert.ok(rejected.errors.some(e=>e.includes('cover_plan.cover_headline_th')),JSON.stringify(rejected.errors));
    assert.ok(rejected.errors.some(e=>e.includes('cover_plan.cover_badge_or_subtext_th')),JSON.stringify(rejected.errors));
  }
  const repaired=parseShopeePlan(JSON.stringify(badPlan),'รองเท้า',1,true);
  assert.equal(repaired.kind,'valid',JSON.stringify(repaired));
  if(repaired.kind==='valid'){
    assert.doesNotMatch(repaired.plan.cover_plan.cover_generation_prompt,/split-screen|collage|แบ่งครึ่งภาพ/i);
    assert.match(repaired.plan.cover_plan.cover_generation_prompt,/Single continuous camera shot/);
    assert.ok(Array.from(repaired.plan.cover_plan.cover_headline_th??'').length<=28);
    assert.equal(repaired.plan.cover_plan.cover_badge_or_subtext_th,null);
  }
  const cleanRejected=parseShopeePlan(JSON.stringify(plan),'รองเท้า',1,false,{cover_richness:'clean'});
  assert.equal(cleanRejected.kind,'invalid');
  if(cleanRejected.kind==='invalid'){
    assert.ok(cleanRejected.errors.some(e=>e.includes('โหมดปกคลีน')),JSON.stringify(cleanRejected.errors));
  }
  const cleanRepaired=parseShopeePlan(JSON.stringify(plan),'รองเท้า',1,true,{cover_richness:'clean'});
  assert.equal(cleanRepaired.kind,'valid',JSON.stringify(cleanRepaired));
  if(cleanRepaired.kind==='valid'){
    assert.equal(cleanRepaired.plan.cover_plan.cover_headline_th,null);
    assert.equal(cleanRepaired.plan.cover_plan.cover_badge_or_subtext_th,null);
  }

  const customStudio=defaultShopeePromptStudio();
  customStudio.templates.cover='สั่งสร้างปกแบบย่อ {{COVER_PROMPT_FROM_JSON}}';
  const rendered=renderShopeeTurn(customStudio,'cover',{...shopeePromptInputs(customStudio,'รองเท้า',1),COVER_PROMPT_FROM_JSON:'ภาพถ่ายเดี่ยวต่อเนื่อง'});
  assert.match(rendered,/Single continuous full-frame smartphone lens shot/);
  assert.match(rendered,/38%–76%[\s\S]*เพดานด้านบนสุด 25%[\s\S]*โซนถุงช้อปปิ้งมุมขวาบน/u);

  const root=mkdtempSync(join(tmpdir(),'v2-corrupt-cover-'));
  try{
    const fullPngPath=join(root,'full.png'),truncatedPath=join(root,'truncated.png');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','testsrc2=s=180x320:d=0.1','-frames:v','1',fullPngPath],{windowsHide:true});
    const fullBytes=readFileSync(fullPngPath);
    const truncatedBytes=fullBytes.subarray(0,Math.max(48,Math.floor(fullBytes.length*0.5)));
    writeFileSync(truncatedPath,truncatedBytes);
    await assert.rejects(readCoverAsset(root,truncatedPath,'job-corrupt',sha256(truncatedBytes)),/Invalid cover image/);
  }finally{
    rmSync(root,{recursive:true,force:true});
  }
});

test('ProductionRecovery advances processedSequence across orphaned sequence gaps',async()=>{
  const f=contentFixture();
  try{
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter');
    const rawCh=f.store.channels()[0]!;
    const {id:chId,revision:chRev,updatedAt:_u,...chCfg}=rawCh;
    f.service.updateChannel(chId,chRev,{...chCfg,presenterAssetId:presenter.id});
    const ch=f.store.channel(chId)!;
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
    const batch=startDaily(f.service,'seq-gap-recovery',new Date().toISOString(),['1:1','1:2'],[ch.id]);
    const jobA=batch.jobs.find(j=>j.product.itemId==='1')!;
    const jobC=batch.jobs.find(j=>j.product.itemId==='2')!;
    const recovery=new ProductionRecovery(f.store,f.repos);
    const chainA=recovery.admit(jobA)!;
    assert.equal(chainA.sequence,1);
    const stateMid=f.store.cached<Record<string,unknown>>('production-recovery:state')!;
    f.store.cache('production-recovery:state',{...stateMid,nextSequence:4});
    const chainC=recovery.admit(jobC)!;
    assert.equal(chainC.sequence,4);
    jobA.state='APPROVED';f.service.saveJob(jobA);
    f.store.putPackage({
      schemaVersion:1,id:'pkg-gap-1',jobId:jobA.id,batchId:jobA.batchId,channelId:jobA.channelId,revision:jobA.revision,
      localDate:'2026-11-14',platform:'shopee_video',publicationKey:`2026-11-14:${jobA.channelId}:1:1`,
      video:{file:'video.mp4',sha256:'a'.repeat(64),duration:10},
      product:{shopId:jobA.product.shopId,itemId:jobA.product.itemId,title:jobA.product.title,url:jobA.product.productUrl},
      caption:'test',release:{kind:'automatic',at:new Date().toISOString()},target:{deviceId:null,accountId:null},status:'READY',
    });
    recovery.succeeded(jobA);
    assert.equal(f.store.cached<{processedSequence:number}>('production-recovery:state')?.processedSequence,3);
    recovery.cancelled(jobC.id);
    assert.equal(f.store.cached<{processedSequence:number}>('production-recovery:state')?.processedSequence,4);
  }finally{f.close();}
});

test('runtime source hash tracks new Shopee 3-turn content and syllable modules',()=>{
  const root=mkdtempSync(join(tmpdir(),'v2-shopee-manifest-'));
  try{
    for(const dir of ['src','ui/src','ui/public','scripts']){
      mkdirSync(dirname(join(root,dir)),{recursive:true});
      cpSync(dir,join(root,dir),{recursive:true});
    }
    for(const file of ['package.json','package-lock.json','tsconfig.json','ui/index.html','ui/vite.config.ts','experiments/collector-extension/build.mjs','experiments/collector-extension/manifest.json','experiments/collector-extension/service-worker.js','experiments/collector-extension/options.html','experiments/collector-extension/options.js','experiments/collector-extension/options.css','experiments/collector-extension/window-lifecycle.js']){
      mkdirSync(dirname(join(root,file)),{recursive:true});
      cpSync(file,join(root,file));
    }
    const expected=computeRuntimeSourceHash(root);
    assert.equal(expected,computeRuntimeSourceHash());
    for(const file of ['src/content/shopee-turn-plan.ts','src/content/variation-seed.ts','scripts/content/syllables.py']){
      const path=join(root,file),original=readFileSync(path);
      writeFileSync(path,Buffer.concat([original,Buffer.from('\n# manifest-check\n')]));
      assert.notEqual(computeRuntimeSourceHash(root),expected,file);
      writeFileSync(path,original);
      assert.equal(computeRuntimeSourceHash(root),expected);
    }
  }finally{
    rmSync(root,{recursive:true,force:true});
  }
});

test('Shopee Prompt Studio is excluded from Autopilot/legacy detectors and completes 3-turn, skip-cover, caption-repair, and continuation guards with autopilotPlanner=true',async()=>{
  const serialized=serializeShopeePromptStudio(defaultShopeePromptStudio());
  assert.equal(isAutopilotPrompt(serialized),false);
  assert.equal(isLegacyStyleBuilderPrompt(serialized),false);
  assert.equal(resolveJobHookText({studio:{template:serialized,hookText:'ดูทรงรองเท้า',caption:{status:'valid',text:caption}}}),null);
  assert.equal(isAutopilotPrompt(SHARED_PRODUCTION_PROMPT),true);

  const f=contentFixture();
  try{
    const pythonPath=process.env.P41_TEST_PYTHON;
    assert.ok(pythonPath,'P41_TEST_PYTHON is required');
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt:_u,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const [chFull,chSkip]=f.store.channels();
    assert.ok(chFull&&chSkip);
    f.service.updateProductionPrompt(chFull.id,chFull.revision,{preset:'fashion-ugc',text:serialized});
    const skipStudio=defaultShopeePromptStudio();
    skipStudio.styles.cover_richness='skip';
    f.store.putSettings({...f.service.settings(),pythonPath});
    mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');

    const coverFile=join(f.root,'p47-cover.png'),videoFile=join(f.root,'p47-video.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x320:d=0.1','-frames:v','1',coverFile],{windowsHide:true});
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=teal:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',videoFile],{windowsHide:true});

    const batch=startDaily(f.service,'p47-autopilot-enabled',new Date().toISOString(),['1:1'],[chFull.id,chSkip.id]);
    const prodRecovery=new ProductionRecovery(f.store,f.repos);
    const fullJob=batch.jobs.find(j=>j.channelId===chFull.id)!,skipJob=batch.jobs.find(j=>j.channelId===chSkip.id)!;
    skipJob.studio!.template=serializeShopeePromptStudio(skipStudio);
    delete skipJob.studio!.presetId;
    for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);prodRecovery.admit(j);}

    const stageCalls:Array<{jobId:string;stage:string;parentRequestId:unknown;prompt:string}>=[];
    const runner:MetaRunner=async(command,event)=>{
      stageCalls.push({jobId:command.jobId,stage:command.stage,parentRequestId:command.parentRequestId,prompt:command.prompt});
      const chatUrl=`https://www.meta.ai/prompt/p47-${command.jobId}`;
      const checkpoint={
        ...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,
        conversationUrl:chatUrl,prompt:command.prompt,sendAttempted:true,identityBound:true,
      };
      event({type:'submitting',checkpoint});
      if(command.stage==='analysis'){
        const textPath=join(command.output,'response.txt');
        const payload=command.jobId===skipJob.id
          ? {...plan,cover_plan:{cover_headline_th:null,cover_badge_or_subtext_th:'',cover_generation_prompt:null}}
          : plan;
        writeFileSync(textPath,JSON.stringify(payload));
        const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
        event(res);return res;
      }
      if(command.stage==='cover'){
        const downloadedPath=join(command.output,'cover.png');
        copyFileSync(coverFile,downloadedPath);
        const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
        event(res);return res;
      }
      if(command.stage==='caption'){
        const textPath=join(command.output,'caption.txt');
        writeFileSync(textPath,`[POST_TEXT]${caption}[/POST_TEXT]`);
        const completed={...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))};
        writeFileSync(join(command.output,'caption-checkpoint.json'),JSON.stringify(completed));
        const res={type:'text' as const,checkpoint:completed};
        event(res);return res;
      }
      assert.equal(command.stage,'ugc');
      const downloadedPath=join(command.output,'video.mp4');
      copyFileSync(videoFile,downloadedPath);
      const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
      event(res);return res;
    };

    const coordinator=new ContentCoordinator(f.service,runner,{autopilotPlanner:true});
    try{
      for(let step=0;step<8;step++)await coordinator.tick(true);
    }finally{await coordinator.stop();}

    assert.equal(f.service.getJob(fullJob.id).state,'APPROVED',f.service.getJob(fullJob.id).error??undefined);
    assert.equal(f.service.getJob(skipJob.id).state,'APPROVED',f.service.getJob(skipJob.id).error??undefined);
    assert.ok(f.store.packageByJob(fullJob.id)?.cover?.file,'3-turn Shopee job keeps cover package when autopilotPlanner=true');
    assert.equal(f.store.packageByJob(skipJob.id)?.cover,undefined);
    assert.deepEqual(stageCalls.filter(c=>c.jobId===fullJob.id).map(c=>c.stage),['analysis','cover','ugc']);
    assert.deepEqual(stageCalls.filter(c=>c.jobId===skipJob.id).map(c=>c.stage),['analysis','ugc']);

    // Verify Shopee stage === 'caption' repair uses repairCaptionPrompt, clears parentRequestId, and hydrates/accepts cleanly
    const repairBatch=startDaily(f.service,'p47-caption-stage',new Date().toISOString(),['1:2'],[chFull.id]);
    const capJob=repairBatch.jobs.find(j=>j.product.itemId==='2'&&j.channelId===chFull.id)!;
    capJob.product.productAssetId=product.id;f.service.saveJob(capJob);prodRecovery.admit(capJob);
    const capCoord=new ContentCoordinator(f.service,runner,{autopilotPlanner:true});
    try{
      await capCoord.tick(true); // analysis
      await capCoord.tick(true); // cover
      // Corrupt caption right before ugc runs so ugc saves video+cover and then transitions into stage === 'caption' repair
      const beforeUgc=f.service.getJob(capJob.id);
      assert.equal(beforeUgc.stage,'ugc');
      assert.ok(beforeUgc.studio?.shopeeParentRequestId);
      beforeUgc.studio!.caption={...beforeUgc.studio!.caption,text:'สั้นเกิน',characters:8,status:'invalid',error:'แคปชั่นสั้นเกินไป',repairAttempted:false};
      // Note: videoOnly requires caption.status === 'valid' at ugc admission, so first let ugc complete, then exercise stage='caption' repair + hydrateCheckpoint
      beforeUgc.studio!.caption={...beforeUgc.studio!.caption,text:caption,characters:Array.from(caption).length,status:'valid',error:null,repairAttempted:false};
      f.service.saveJob(beforeUgc);
      await capCoord.tick(true); // ugc -> APPROVED
      const saved=f.service.getJob(capJob.id);
      assert.ok(saved.videoAssetId&&saved.coverAssetId&&saved.studio?.shopeeParentRequestId);
      // Enter stage='caption' repair on the Shopee job (e.g. operator/recovery caption repair)
      const run=f.store.run(saved.runId!)!;
      run.state='RUNNING';f.store.putRun(run);
      const chain=prodRecovery.chain(saved.id)!;
      chain.state='active';f.store.cache('production-recovery:chain:'+chain.id,chain);
      const existingPkg=f.store.packageByJob(saved.id);
      if(existingPkg)f.store.putPackage({...existingPkg,status:'SUPERSEDED'});
      saved.stage='caption';saved.state='QUEUED';delete saved.operationId;saved.checkpoint=null;
      saved.studio!.caption={...saved.studio!.caption,text:'สั้นเกิน',characters:8,status:'invalid',error:'แคปชั่นสั้นเกินไป',repairAttempted:true};
      f.service.saveJob(saved);
      // Dispatch caption turn returning 'waiting' first so hydrateCheckpoint reads caption-checkpoint.json from disk on the next tick!
      let firstCaptionAttempt=true;
      capCoord.runner=async(command,event,signal)=>{
        if(command.jobId===capJob.id&&command.stage==='caption'&&firstCaptionAttempt){
          firstCaptionAttempt=false;
          stageCalls.push({jobId:command.jobId,stage:command.stage,parentRequestId:command.parentRequestId,prompt:command.prompt});
          const chatUrl=`https://www.meta.ai/prompt/p47-${command.jobId}`;
          const cp={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:'caption',conversationUrl:chatUrl,prompt:command.prompt,sendAttempted:true,identityBound:true};
          event({type:'submitting',checkpoint:cp});
          const textPath=join(command.output,'caption.txt');
          writeFileSync(textPath,`[POST_TEXT]${caption}[/POST_TEXT]`);
          const completed={...cp,completed:true,textPath,textSha256:sha256(readFileSync(textPath))};
          writeFileSync(join(command.output,'caption-checkpoint.json'),JSON.stringify(completed));
          return {type:'waiting' as const,checkpoint:cp};
        }
        return runner(command,event,signal);
      };
      await capCoord.tick(true);
    }finally{await capCoord.stop();}
    const capCalls=stageCalls.filter(c=>c.jobId===capJob.id);
    assert.deepEqual(capCalls.map(c=>c.stage),['analysis','cover','ugc','caption']);
    assert.equal(capCalls[3]!.parentRequestId,undefined);
    assert.match(capCalls[3]!.prompt,/แก้เฉพาะ POST_TEXT/);
    assert.match(capCalls[3]!.prompt,/120–150 ตัวอักษร NFC/);
    assert.match(capCalls[3]!.prompt,/ห้ามใส่ URL อีโมจิ หรือไม้ยมก \(ๆ\)/);
    assert.match(capCalls[3]!.prompt,/รวม 4–5 แท็กไม่ซ้ำกัน/);
    assert.match(capCalls[3]!.prompt,/\n#ShopeeFashion\b/);
    assert.doesNotMatch(capCalls[3]!.prompt,/2–4 แท็ก|ใช้ emoji ได้/);
    const hydratedCap=f.service.getJob(capJob.id);
    assert.equal(hydratedCap.state,'APPROVED',hydratedCap.error??undefined);
    assert.equal(hydratedCap.studio?.nativePostText,`[POST_TEXT]${caption}[/POST_TEXT]`);
    const nonFashionPrompt=repairCaptionPrompt(f.service,{...hydratedCap,studio:{...hydratedCap.studio!,archetype:'GENERAL'}});
    assert.doesNotMatch(nonFashionPrompt,/\n#ShopeeFashion\b/);
    assert.match(nonFashionPrompt,/ห้ามใช้ #ShopeeFashion เด็ดขาด/);

    // Verify cold-restart recoverInterrupted() on Shopee stage === 'caption' (mid-send identityBound + completed disk receipt)
    const crashCap=f.service.getJob(capJob.id);
    const crashRun=f.store.run(crashCap.runId!)!;
    crashRun.state='RUNNING';f.store.putRun(crashRun);
    const crashChain=prodRecovery.chain(crashCap.id)!;
    crashChain.state='active';f.store.cache('production-recovery:chain:'+crashChain.id,crashChain);
    const crashPkg=f.store.packageByJob(crashCap.id);
    if(crashPkg)f.store.putPackage({...crashPkg,status:'SUPERSEDED'});
    const crashCaption='ลองเช็กทรงรองเท้าคู่นี้จากภาพสินค้าจริงก่อนกดเลือกไซซ์ ดูสีและดีไซน์ได้ชัดในหน้าสินค้า #ของฮิตแอปส้ม #ShopeeFashion #รองเท้า #คู่โปรด';
    const crashPrompt=repairCaptionPrompt(f.service,{...crashCap,studio:{...crashCap.studio!,caption:{...crashCap.studio!.caption,text:'สั้น',characters:4,status:'invalid',error:'สั้นเกินไป',repairAttempted:true}}});
    const crashReqId='p47-caption-crash-req';
    const chatUrl=`https://www.meta.ai/prompt/p47-${crashCap.id}`;
    const baseCp={jobId:crashCap.id,requestId:crashReqId,stage:'caption',sendAttempted:true,prompt:crashPrompt,conversationUrl:chatUrl,submittedAt:1700000000,dispatchCompletedAt:1700000001};
    crashCap.stage='caption';crashCap.state='SUBMITTING';crashCap.operationId=crashReqId;crashCap.checkpoint=baseCp;
    crashCap.studio!.caption={...crashCap.studio!.caption,text:'สั้น',characters:4,status:'invalid',error:'สั้นเกินไป',repairAttempted:true};
    f.service.saveJob(crashCap);
    f.store.putRequest({id:crashReqId,jobId:crashCap.id,stage:'caption',attempt:1,status:'SUBMITTING',promptHash:sha256(crashPrompt),checkpoint:baseCp,createdAt:crashCap.createdAt,updatedAt:crashCap.updatedAt});
    const crashDir=f.service.outputPath(crashCap);
    mkdirSync(crashDir,{recursive:true});
    writeFileSync(join(crashDir,'caption-checkpoint.json'),JSON.stringify({...baseCp,identityBound:true}));
    f.service.recoverInterrupted();
    assert.equal(f.service.getJob(crashCap.id).state,'DEFERRED',f.service.getJob(crashCap.id).error??undefined);
    assert.equal(f.store.request(crashReqId)?.status,'WAITING');
    const crashTextPath=join(crashDir,'caption-recovered.txt');
    writeFileSync(crashTextPath,`[POST_TEXT]${crashCaption}[/POST_TEXT]`);
    writeFileSync(join(crashDir,'caption-checkpoint.json'),JSON.stringify({...baseCp,identityBound:true,completed:true,textPath:crashTextPath,textSha256:sha256(readFileSync(crashTextPath))}));
    f.service.recoverInterrupted();
    assert.equal(f.service.getJob(crashCap.id).state,'QUEUED');
    assert.equal(f.store.request(crashReqId)?.status,'RESERVED');
    const recoverCoord=new ContentCoordinator(f.service,runner,{autopilotPlanner:true});
    try{
      await recoverCoord.tick(true);
    }finally{await recoverCoord.stop();}
    const afterCrashCap=f.service.getJob(crashCap.id);
    assert.equal(afterCrashCap.state,'APPROVED',afterCrashCap.error??undefined);
    assert.equal(afterCrashCap.plan.caption,crashCaption);
    assert.equal(afterCrashCap.studio?.nativePostText,`[POST_TEXT]${crashCaption}[/POST_TEXT]`);

    // Continuation guard: analysis stage with leftover shopeeParentRequestId and no nativeRepair must be held before runner
    const guardBatch=startDaily(f.service,'p47-guard',new Date().toISOString(),['1:4'],[chFull.id]);
    const guardJob=guardBatch.jobs.find(j=>j.product.itemId==='4'&&j.channelId===chFull.id)!;
    guardJob.product.productAssetId=product.id;
    guardJob.studio!.shopeeParentRequestId='orphan-parent-req';
    f.service.saveJob(guardJob);prodRecovery.admit(guardJob);
    let guardRunnerCalled=false;
    const guardCoord=new ContentCoordinator(f.service,async()=>{guardRunnerCalled=true;throw new Error('must not run');},{autopilotPlanner:true});
    try{
      await guardCoord.tick(true);
    }finally{await guardCoord.stop();}
    assert.equal(guardRunnerCalled,false);
    assert.equal(f.service.getJob(guardJob.id).state,'BLOCKED');
    assert.match(f.service.getJob(guardJob.id).error??'',/Meta continuation identity changed/);
  }finally{f.close();}
});

test('rolloverDailyProduction clears coverAssetId, blocks RESERVED requests without unknownCount, deletes production-execution marker, and rejects dirty current-day Shopee fields',async()=>{
  const f=contentFixture();
  try{
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    const cover=await saveImage(f.root,f.store,fixturePng,'cover');
    const ch0=f.store.channels()[0]!;
    const {id:chId,revision:chRev,updatedAt:_u,...chCfg}=ch0;
    f.service.updateChannel(chId,chRev,{...chCfg,presenterAssetId:presenter.id});
    const ch=f.store.channel(chId)!;
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});

    const at=new Date().toISOString(),today=bangkokDate(at),yesterday='2000-01-01T10:00:00.000Z';
    const oldBatch=startDaily(f.service,'p47-rollover-old',at,['1:1','1:2'],[ch.id]);
    oldBatch.localDate='2000-01-01';f.store.putBatch(oldBatch);
    const oldJob=oldBatch.jobs.find(j=>j.product.itemId==='1')!;
    const oldJob2=oldBatch.jobs.find(j=>j.product.itemId==='2')!;
    const prodRecovery=new ProductionRecovery(f.store,f.repos);
    prodRecovery.admit(oldJob,yesterday);
    prodRecovery.admit(oldJob2,yesterday);

    // Simulate oldJob having completed cover (coverAssetId set) and holding an unsent RESERVED request + production-execution marker
    oldJob.product.productAssetId=product.id;
    oldJob.coverAssetId=cover.id;
    oldJob.stage='analysis';
    oldJob.state='QUEUED';
    oldJob.operationId='req-reserved-p47';
    const cp={jobId:oldJob.id,requestId:'req-reserved-p47',stage:'analysis',sendAttempted:false,prompt:'test-prompt'};
    oldJob.checkpoint=cp;
    f.service.saveJob(oldJob);
    f.store.putRequest({
      id:'req-reserved-p47',jobId:oldJob.id,stage:'analysis',attempt:1,status:'RESERVED',
      promptHash:sha256('test-prompt'),checkpoint:cp,createdAt:yesterday,updatedAt:yesterday,
    });
    f.store.cache('production-execution:'+oldJob.id,{requestId:'req-reserved-p47',fingerprint:'fp',ownerPid:999999,interrupted:true});

    // Also create a current-day batch for 1:2 with a dirty coverAssetId to verify findRolloverBlocker catches it first
    const curBatch={...oldBatch,id:'p47-rollover-cur-batch',localDate:today,jobs:[]};
    f.store.putBatch(curBatch);
    const curJob={...structuredClone(oldJob2),id:'p47-rollover-cur-job',batchId:curBatch.id,stage:'ugc' as const,plan:{script:'',caption:'',imagePrompt:'',videoPrompt:'',scenes:[],subtitles:[],model:''},planLocked:false,runId:'p47-rollover-cur-run'};
    delete curJob.promptTemplates;
    f.store.putRun({id:'p47-rollover-cur-run',batchId:curBatch.id,kind:'produce',jobIds:[curJob.id],state:'RUNNING',createdAt:at});
    f.store.db.prepare('DELETE FROM meta_cache WHERE key IN (?,?)').run('production-rollover:'+today,'daily-product-set-carryover:'+today);
    curJob.coverAssetId=cover.id;
    f.service.saveJob(curJob);
    assert.equal(rolloverDailyProduction(f.service,at),false);
    assert.match(rolloverBlockReason(f.service)??'',new RegExp(curJob.id));

    // Also verify dirty Shopee/native studio fields on current-day job block rollover
    curJob.coverAssetId=null;
    const parsedPlan=parseShopeePlan(JSON.stringify(plan),'รองเท้า',1,false);
    assert.equal(parsedPlan.kind,'valid');
    const dirtyMutations:Array<(j:typeof curJob)=>void>=[
      j=>{if(parsedPlan.kind==='valid')j.studio!.shopeePlan=parsedPlan.plan;},
      j=>{j.studio!.shopeeParentRequestId='stale-parent';},
      j=>{j.studio!.shopeeCoverRequired=true;},
      j=>{j.studio!.rawVideoSha256='a'.repeat(64);},
      j=>{j.studio!.nativePostText='[POST_TEXT]stale[/POST_TEXT]';},
      j=>{j.studio!.variationSeed=buildVariationSeed('รองเท้า',7);},
    ];
    for(const mutate of dirtyMutations){
      const dirtyClone=structuredClone(curJob);
      delete dirtyClone.studio!.shopeePlan;
      mutate(dirtyClone);
      f.service.saveJob(dirtyClone);
      assert.equal(rolloverDailyProduction(f.service,at),false);
      assert.match(rolloverBlockReason(f.service)??'',new RegExp(curJob.id));
    }

    // Clean current-day job and verify rollover succeeds cleanly (reusing clean curJob for 1:2)
    delete curJob.studio!.shopeePlan;
    f.service.saveJob(curJob);
    assert.equal(rolloverDailyProduction(f.service,at),true,rolloverBlockReason(f.service)??undefined);

    const reqAfter=f.store.request('req-reserved-p47')!;
    assert.equal(reqAfter.status,'BLOCKED');
    assert.equal(f.store.cached('production-execution:'+oldJob.id),undefined);
    const audit=f.store.cached<{newJobId:string;providerOutcome:string|null}>('production-rollover:job:'+oldJob.id)!;
    assert.equal(audit.providerOutcome,null);
    const audit2=f.store.cached<{newJobId:string;providerOutcome:string|null}>('production-rollover:job:'+oldJob2.id)!;
    assert.equal(audit2.newJobId,curJob.id);
    const summary=f.store.cached<{unknownCount:number}>('production-rollover:'+today)!;
    assert.equal(summary.unknownCount,0);
    const rolledJob=f.service.getJob(audit.newJobId);
    assert.equal(rolledJob.coverAssetId,null);
    assert.equal(rolledJob.state,'PREPARING');
  }finally{f.close();}
});

test('Zero-waste Round 1 auto-heal strips negated collage safety phrases, expands mai yamok, heals near-miss captions, and locks PRODUCT_REFERENCE 100%',()=>{
  const studio=defaultShopeePromptStudio();
  const planningPreview=previewShopeePrompts(studio,'รองเท้าผ้าใบสีขาวครีม').planning;
  assert.match(planningPreview,/Single continuous full-frame smartphone lens shot/);
  assert.match(planningPreview,/visual_stopper/);
  assert.match(planningPreview,/buyer_pain_or_desire/);
  assert.match(planningPreview,/color_contrast_and_scale_lock/);
  assert.match(planningPreview,/voice_prosody_direction/);
  assert.match(planningPreview,/creative_fx_plan/);
  assert.doesNotMatch(planningPreview,/verified_product_visuals_th_en|overlay_beats|ไร้โลโก้|ZERO text|ZERO typography/iu);
  // Planning prompt itself must never seed forbidden collage/split-screen trigger words
  assert.doesNotMatch(planningPreview,/\b(?:collage|split[- ]?screen|two[- ]?panel|dual[- ]?panel|picture[- ]in[- ]picture|inset)\b|ตัดแปะ|แบ่งครึ่ง(?:จอ|ภาพ)|คอลลาจ|ภาพซ้อน|สองช่อง/iu);

  // Negated safety reminders pass Round 1 (repaired=false) and are stripped cleanly
  const negatedPrompt='Single continuous full-frame smartphone lens shot of Thai creator wearing cream sneakers in dark walnut cafe, no collage, without split-screen or inset photo, ห้ามตัดแปะหรือแบ่งครึ่งภาพ เด็ดขาด';
  const cleanedPrompt=stripNegatedCoverDefects(negatedPrompt);
  assert.doesNotMatch(cleanedPrompt,/collage|split-screen|inset|ตัดแปะ|แบ่งครึ่งภาพ/iu);

  const firstTryPlan={
    input_conflict:{has_conflict:false,reason:null},
    product_blueprint:{
      detected_category:'FASHION_FOOTWEAR',
      is_fashion_item:false, // auto-synced to true on Round 1 without repair
      visual_stopper:'ทรงรองเท้าหัวมนสีขาวครีมพื้นหนานุ่มขับขาเรียวเด่นชัด',
      buyer_pain_or_desire:'แก้ปัญหารองเท้ากัดและใส่เดินนานเมื่อยเท้า แมตช์ชุดทำงานหรือเที่ยวคาเฟ่ได้ทุกวัน',
      color_contrast_and_scale_lock:'ผู้รีวิวสวมเบลเซอร์สีกรมท่าเข้มตัดกับรองเท้าสีขาวครีมชัดเจน ฉากไม้สักเข้ม สินค้าเด่นประมาณ 35% ของเฟรม',
      product_style_dna:'รองเท้าผ้าใบสีขาวครีมมินิมอล',
      locked_presentation_mode:'WEAR_FULL_LOOK',
      locked_scene_lighting_outfit_anchor:'คาเฟ่ไม้สีเข้ม แสงธรรมชาติริมกระจก ชุดเบลเซอร์สีกรมท่าเข้ม',
      verified_product_visuals_th_en:'รองเท้าผ้าใบสีขาวครีม เชือกผ้าสีครีม พื้นยางหนา (cream white chunky sneakers)',
    },
    cover_plan:{
      cover_headline_th:'ใส่เดินนุ่มๆ ขาเรียวจึ้ง 😍',
      cover_badge_or_subtext_th:'แมตช์ง่ายทุกลุค ไม่กัดเท้า',
      cover_generation_prompt:negatedPrompt,
    },
    first_frame_plan:{
      starting_pose_and_camera:'ยืนเฉียง 3/4 เห็นเต็มตัวถึงรองเท้าเต็มคู่',
      video_hook_overlay_th:'ใครหารองเท้าเดินไม่เมื่อยต้องดู',
      kinematic_bridge_to_video:'ก้าวขาโชว์ทรงรองเท้าเล่นแสงธรรมชาติต่อเนื่อง',
      first_frame_generation_prompt:'Full-frame smartphone photo of Thai presenter wearing cream sneakers in dark walnut cafe with bold Thai text overlay at top',
    },
    video_plan:{
      thai_script:'ใครเดินเยอะแล้วปวดเท้าต้องหยุดดูคู่นี้เลย | ทรงสวยๆ ขับขาเรียวแถมพื้นนุ่มเด้งรับน้ำหนักดีมาก | เดินสับทั้งวันไม่กัดส้นแมตช์ชุดไหนก็รอด | รีบจิ้มดูสีและไซซ์ที่ถุงส้มมุมซ้ายล่างเลยนะ',
      voice_prosody_direction:'อินเนอร์เพื่อนสนิทป้ายยา น้ำเสียงสดใสตื่นเต้นช่วงเปิด เน้นคำว่า นุ่มเด้ง และ ไม่กัดส้น จังหวะกระฉับกระเฉงไม่ลากเสียง',
      video_generation_prompt:'0.0-2.0s ก้าวขาโชว์ทรงรองเท้าเล่นแสง -> 2.0-6.5s หมุนตัวเช็กทรงซ้ายขวาและย่อตัวโชว์ความยืดหยุ่นพื้นรองเท้า -> 6.5-10.0s ยืนโพสเห็นรองเท้าชัดพร้อมรอยยิ้มธรรมชาติ',
    },
    creative_fx_plan:{
      recommended_preset:'handwritten_doodle',
      visual_shimmer_fx:'ประกายแสงวิ้งละมุนบนวัสดุรองเท้า',
      handwritten_doodles:'ลูกศรโค้งวาดมือชี้พื้นรองเท้านุ่มๆ 🔥',
      icons_and_stickers:'ไอคอนดาวเล็กๆ มุมบนซ้าย',
      scene_short_text_beats:['0.4-2.8s: พื้นนุ่มๆ ไม่กัดส้น 🔥','3.2-6.4s: ขับขาเรียวสวย'],
      negative_space_placement_lock:'จัดวางคำสั้นในพื้นที่ว่างฉากหลังไม้เข้ม ห้ามบังหน้า ปาก มือ หรือตัวรองเท้า',
    },
    // Slightly short Round 1 caption with mai yamok, emoji, and only 1 discovery tag -> locally auto-healed on Round 1!
    caption_raw:'รองเท้าผ้าใบสีขาวครีมใส่เดินนุ่มๆ ขับขาเรียวแมตช์ง่ายทุกลุค 😍 #ShopeeFashion #รองเท้าผ้าใบ',
  };

  const r1=parseShopeePlan(JSON.stringify(firstTryPlan),'รองเท้าผ้าใบสีขาวครีมมินิมอล',1,false,studio.styles);
  assert.equal(r1.kind,'valid',JSON.stringify(r1));
  if(r1.kind!=='valid')return;
  assert.equal(r1.plan.product_blueprint.is_fashion_item,true);
  assert.equal('verified_product_visuals_th_en' in r1.plan.product_blueprint,false);
  assert.doesNotMatch(r1.plan.cover_plan.cover_headline_th??'',/ๆ|😍/u);
  assert.doesNotMatch(r1.plan.cover_plan.cover_generation_prompt,/collage|split-screen|inset|ตัดแปะ|แบ่งครึ่งภาพ/iu);
  assert.doesNotMatch(r1.plan.video_plan.thai_script,/ๆ|\|/u);
  assert.match(r1.plan.video_plan.thai_script,/สวยสวย/u);
  assert.equal(r1.plan.creative_fx_plan.recommended_preset,'handwritten_doodle');
  assert.equal(r1.plan.creative_fx_plan.scene_short_text_beats.length,2);
  assert.doesNotMatch(r1.plan.creative_fx_plan.scene_short_text_beats[0]??'',/ๆ|🔥/u);
  assert.ok(Array.from(r1.plan.caption_raw).length>=120&&Array.from(r1.plan.caption_raw).length<=150);

  // Positive collage command mixed with a negated phrase must STILL fail Round 1
  const positiveCollage=parseShopeePlan(JSON.stringify({
    ...firstTryPlan,
    cover_plan:{...firstTryPlan.cover_plan,cover_generation_prompt:'Create a two-panel split-screen collage, no inset photo'},
  }),'รองเท้าผ้าใบสีขาวครีมมินิมอล',1,false,studio.styles);
  assert.equal(positiveCollage.kind,'invalid');

  // Arabic numerals in spoken Thai script must STILL fail Round 1 rather than silently dropping numbers
  const numericSpeech=parseShopeePlan(JSON.stringify({
    ...firstTryPlan,
    video_plan:{...firstTryPlan.video_plan,thai_script:'รองเท้าลดราคา 50% ใส่สบายมาก ทรงสวยตรงปก กดดูถุงส้มเลย'},
  }),'รองเท้าผ้าใบสีขาวครีมมินิมอล',1,false,studio.styles);
  assert.equal(numericSpeech.kind,'invalid');

  // Verify PRODUCT_REFERENCE 100% authority, zero รูปลักษณ์สินค้า:, on-product logo preservation, and Native FX compilation in renderShopeeMedia
  const media=renderShopeeMedia(studio,'รองเท้าผ้าใบสีขาวครีมมินิมอล',1,r1.plan);
  assert.equal(media.video.split(r1.plan.product_blueprint.locked_scene_lighting_outfit_anchor).length,3);
  assert.doesNotMatch(media.cover,/รูปลักษณ์สินค้า:|cream white chunky sneakers/iu);
  assert.doesNotMatch(media.video,/รูปลักษณ์สินค้า:|cream white chunky sneakers/iu);
  assert.doesNotMatch(media.video,/ข้อความเปิด:|with bold Thai text overlay|ไร้โลโก้|ZERO text|ZERO typography/iu);
  assert.match(media.video,/คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%/u);
  assert.match(media.video,/ลายมือครีเอเตอร์ & เส้นวาดชี้ดีเทล/u);
  assert.match(media.video,/เบลเซอร์สีกรมท่าเข้ม/u);
  assert.match(media.video,/กำกับน้ำเสียงและอารมณ์ผู้พูด:.*เพื่อนสนิทป้ายยา/u);
});

test('End-to-end 1st-try 3-turn Shopee pipeline removes Post-Production plate overlay while preserving 0.00-0.15s cover + coupled pace polish + VFR safety',async()=>{
  // Verify Post-Production overlay module is completely removed and runtime source hash computes cleanly
  assert.equal(existsSync(join(process.cwd(),'src','content','shopee-video-overlay.ts')),false);
  assert.match(computeRuntimeSourceHash(process.cwd()),/^[a-f0-9]{64}$/);

  const f=contentFixture();
  try{
    const pythonPath=process.env.P41_TEST_PYTHON;
    assert.ok(pythonPath,'P41_TEST_PYTHON is required');

    // Verify dynamic syllable budgets across pace x length combinations
    const conciseNormal=resolveShopeeSpeechBudget({speaking_pace:'normal',script_length:'concise'});
    const fastDetailed=resolveShopeeSpeechBudget({speaking_pace:'creator_fast',script_length:'detailed',voice_pace_polish:'subtle_105'});
    assert.ok(fastDetailed.targetMax>conciseNormal.targetMax+20);
    assert.equal(fastDetailed.paceFactor,1.05);

    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt: _u,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const ch=f.store.channels()[0]!;
    const studio=defaultShopeePromptStudio();
    studio.styles.speaking_pace='creator_fast';
    studio.styles.script_length='detailed';
    studio.styles.voice_pace_polish='subtle_105';
    studio.styles.voice_emotion='lively_bestie';
    studio.styles.hook_angle='problem';
    studio.styles.video_graphic_fx='on';
    studio.styles.video_fx_preset='pop_stickers_text';
    studio.styles.video_graphic_density='lively';
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(studio)});
    f.store.putSettings({...f.service.settings(),pythonPath});
    f.repos.settings.set({key:'workspace:controls',value:{state:'applied',desired:{production:false}}});
    mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');

    const batch=startDaily(f.service,'shopee-v2-native-fx-e2e',new Date().toISOString(),['1:1'],[ch.id]);
    const selected=batch.jobs[0]!;
    selected.product.productAssetId=product.id;f.service.saveJob(selected);

    const cover=join(f.root,'cover-720.png'),video=join(f.root,'raw-720.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=red:s=360x640','-frames:v','1','-threads','1',cover],{windowsHide:true});
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=360x640:r=20','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});

    const briskPlan={
      input_conflict:{has_conflict:false,reason:null},
      product_blueprint:{
        detected_category:'FASHION_FOOTWEAR',
        is_fashion_item:true,
        visual_stopper:'รองเท้าผ้าใบสีขาวทรงสวยพื้นหนานุ่ม',
        buyer_pain_or_desire:'ใส่เดินเที่ยวได้ทั้งวันไม่ปวดส้นเท้า',
        color_contrast_and_scale_lock:'ชุดสีกรมท่าเข้มและฉากไม้เข้มตัดกับรองเท้าสีขาวเด่นชัด สัดส่วนสินค้า 35% ของจอ',
        product_style_dna:'รองเท้าผ้าใบมินิมอลสีขาว',
        locked_presentation_mode:'WEAR_FULL_LOOK',
        locked_scene_lighting_outfit_anchor:'ห้องไม้โมเดิร์นสีเข้ม แสงเช้าธรรมชาติ ชุดสีกรมท่าเข้ม',
      },
      cover_plan:{
        cover_headline_th:'เดินสับทั้งวันไม่ปวดส้น',
        cover_badge_or_subtext_th:'ทรงสวยขับขาเรียว งานตรงปก',
        cover_generation_prompt:'Single continuous full-frame smartphone lens shot of presenter wearing white sneakers in dark wood room, 3:4 safe zone',
      },
      first_frame_plan:{
        starting_pose_and_camera:'ยืนเฉียง 3/4 เห็นเต็มตัวถึงรองเท้า',
        video_hook_overlay_th:'เดินเยอะปวดส้นต้องดูคู่นี้',
        kinematic_bridge_to_video:'ก้าวขาโชว์ทรงรองเท้าเล่นแสงต่อเนื่อง',
        first_frame_generation_prompt:'Raw 9:16 smartphone photo of presenter wearing white sneakers in dark wood room',
      },
      video_plan:{
        thai_script:'ใครเดินเที่ยวทั้งวันแล้วปวดส้นเท้าต้องหยุดดูคู่นี้ด่วน ทรงสวยขับขาเรียวแถมพื้นนุ่มเด้งรับน้ำหนักดีเกินคาด งานตัดเย็บเนี๊ยบตรงปกแมตช์ชุดทำงานหรือเที่ยวก็รอด รีบจิ้มเช็กสีและไซซ์ที่ถุงส้มมุมซ้ายล่างก่อนของหมดนะ',
        voice_prosody_direction:'อินเนอร์เพื่อนสนิทป้ายยา พูดฉับไวสนุกสนาน เน้นคำว่า ปวดส้นเท้า และ นุ่มเด้ง',
        video_generation_prompt:'0.0-2.0s ก้าวขาโชว์ทรงรองเท้า -> 2.0-6.5s หมุนตัวเช็กดีเทลหลายมุม -> 6.5-10.0s ยืนโพสยิ้มธรรมชาติเห็นรองเท้าชัด',
      },
      creative_fx_plan:{
        recommended_preset:'pop_stickers_text',
        visual_shimmer_fx:'ประกายแสงวิ้งสดใสเล่นแสงบนผิวรองเท้า',
        handwritten_doodles:'ลูกศรโค้งชี้พื้นรองเท้านุ่มเด้ง',
        icons_and_stickers:'สติ๊กเกอร์ป้ายยาและสปาร์คเกิลขนาดพอเหมาะ',
        scene_short_text_beats:['0.3-2.6s: เดินทั้งวันไม่ปวดส้น','3.0-6.2s: พื้นนุ่มเด้งตรงปก'],
        negative_space_placement_lock:'วางเฉพาะพื้นที่ว่างฉากหลังไม้สีเข้ม ห้ามบังใบหน้า ปาก มือ หรือตัวรองเท้า',
      },
      caption_raw:caption,
    };

    const conversationUrl='https://www.meta.ai/prompt/shopee-v2-native-fx-first-try';
    const calls:string[]=[];
    let capturedUgcPrompt='';
    const runner:MetaRunner=async(command,event)=>{
      calls.push(command.stage);
      if(command.stage==='ugc')capturedUgcPrompt=command.prompt;
      const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,conversationUrl,prompt:command.prompt,sendAttempted:true,identityBound:true};
      event({type:'submitting',checkpoint});
      if(command.stage==='analysis'){
        const textPath=join(command.output,'response.txt');
        writeFileSync(textPath,JSON.stringify(briskPlan));
        const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
        event(res);return res;
      }
      const downloadedPath=join(command.output,command.stage==='cover'?'cover.png':'video.mp4');
      copyFileSync(command.stage==='cover'?cover:video,downloadedPath);
      const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
      event(res);return res;
    };

    const coordinator=new ContentCoordinator(f.service,runner,{operatorJobId:selected.id});
    try{
      for(let step=0;step<4;step++)await coordinator.tick(true);
    }finally{await coordinator.stop();}

    // Passed Turn 1 on FIRST TRY with zero repair turn, and Turn 3 prompt carries Native FX directly to Meta AI!
    assert.deepEqual(calls,['analysis','cover','ugc']);
    assert.match(capturedUgcPrompt,/ป้ายยาสดใส สติ๊กเกอร์ & ข้อความเด้ง/u);
    assert.match(capturedUgcPrompt,/เดินทั้งวันไม่ปวดส้น/u);
    assert.doesNotMatch(capturedUgcPrompt,/รูปลักษณ์สินค้า:|ไร้โลโก้|ZERO text/iu);

    const job=f.service.getJob(selected.id);
    assert.equal(job.state,'APPROVED',job.error??undefined);
    const outVideoPath=f.store.asset(job.videoAssetId!)!.path;
    const verified=await verifyVideo(outVideoPath,10,true,true);
    assert.equal(verified.technicalPass,true,JSON.stringify(verified));
    const finalDur=Number(verified.duration);
    assert.ok(finalDur>=9.2&&finalDur<=9.8,`expected ~9.52s tightened duration, got ${finalDur}`);

    const cropRgb=(input:string,ss:string,cropFilter:string)=>{
      const raw=execFileSync('ffmpeg',['-nostdin','-v','error','-ss',ss,'-i',input,'-frames:v','1','-vf',`${cropFilter},scale=1:1:flags=area`,'-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{windowsHide:true});
      return [raw[0]!,raw[1]!,raw[2]!] as const;
    };
    const maxDiff=(a:readonly [number,number,number],b:readonly [number,number,number])=>Math.max(Math.abs(a[0]-b[0]),Math.abs(a[1]-b[1]),Math.abs(a[2]-b[2]));
    const navyRef=cropRgb(video,'1.0','crop=120:120:120:260');
    const coverRef=cropRgb(cover,'0','crop=360:640:0:0');

    // 1) t=0.05s has baked 9:16 cover
    assert.ok(maxDiff(cropRgb(outVideoPath,'0.05','crop=360:640:0:0'),coverRef)<30,'0.05s shows baked cover');
    // 2) t=1.1s and t=8.0s have ZERO artificial Post-Production plate pasted over Meta AI video pixels!
    assert.ok(maxDiff(cropRgb(outVideoPath,'1.1','crop=260:95:35:85'),navyRef)<15,'no artificial post-production plate at t=1.1s');
    assert.ok(maxDiff(cropRgb(outVideoPath,'8.0','crop=250:115:18:455'),navyRef)<15,'no artificial post-production plate at t=8.0s');

    // 3) Boundary duration guard: 8.4s source clip with crisp_108 (1.08x) clamps paceFactor so duration never drops below 8.0s
    const shortRaw=join(f.root,'short-84.mp4'),shortOut=join(f.root,'short-84-out.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=teal:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','8.4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',shortRaw],{windowsHide:true});
    await processShopeeVideoPost({
      rawVideoPath:shortRaw,
      outPath:shortOut,
      paceFactor:1.08,
    });
    const shortVerified=await verifyVideo(shortOut,10,true,true);
    assert.equal(shortVerified.technicalPass,true,JSON.stringify(shortVerified));
    assert.ok(Number(shortVerified.duration)>=8.25,`expected clamped duration >= 8.25s, got ${shortVerified.duration}`);

    // 4) VFR raw video with dropped frames across 0.04s-0.21s normalizes to CFR and preserves baked 0.00-0.15s cover at t=0.05s
    const vfrRaw=join(f.root,'vfr-source.mp4'),vfrOut=join(f.root,'vfr-out.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=teal:s=360x640:r=24','-f','lavfi','-i','sine=frequency=440','-t','9.5','-vf',"select='lt(t,0.04)+gt(t,0.21)',setpts=PTS-STARTPTS",'-vsync','vfr','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',vfrRaw],{windowsHide:true});
    await processShopeeVideoPost({
      rawVideoPath:vfrRaw,
      coverPath:cover,
      outPath:vfrOut,
      paceFactor:1.05,
    });
    const vfrVerified=await verifyVideo(vfrOut,10,true,true);
    assert.equal(vfrVerified.technicalPass,true,JSON.stringify(vfrVerified));
    assert.ok(maxDiff(cropRgb(vfrOut,'0.05','crop=360:640:0:0'),coverRef)<30,'VFR source still bakes 0.00-0.15s cover at t=0.05s');
  }finally{f.close();}
});

test('Legacy P44/P46/P48 studio template migration, adversarial collage/first-frame/catalogue guards, and Creative FX presets',()=>{
  // 1) Legacy P44/P46 AND P48 saved SHOPEE_VIDEO_PROMPT_STUDIO_V1 upgrade default templates while preserving styles/customNote & custom user edits
  const legacySaved=JSON.stringify({
    styles:{visual_style:'ugc',scene_context:'cafe'},
    customNote:'โทนแสงธรรมชาติ',
    templates:{
      planning:'# ROLE: Autonomous Shopee Video Creative Director & Coupled First-Frame-to-Video Architect\nPRODUCT_NAME: {{PRODUCT_NAME}}\n{{USER_DIRECTIVES}}\n{{VARIATION_SEED}}\n{{CUSTOM_NOTE}}\nความยาวรวมทั้งคลิปต้องอยู่ระหว่าง 32–38 พยางค์ไทย\n{\n  "caption_raw": "แคปชั่นภาษาไทยพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
      cover:'# ROLE: Shopee Video Thumbnail & Graphic Cover Artist\nPRODUCT_NAME: {{PRODUCT_NAME}}\nเว้นขอบบนและล่างอย่างน้อย 12% ของความสูงภาพ\n### COVER ARTWORK & GRAPHIC SPECIFICATION\n{{COVER_PROMPT_FROM_JSON}}',
      video:'# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\n## STEP A: GENERATE FIRST FRAME (Clean Safe-Zone Hook Text Only)\n{{FIRST_FRAME_PROMPT_FROM_JSON}}\n## STEP B: ANIMATE CONTINUOUS ~10s VERTICAL VIDEO\n{{VIDEO_PROMPT_FROM_JSON}}\n→ Return ONLY the Final ~10s 9:16 Video with Thai Audio',
    },
  });
  const legacyPayload=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${legacySaved}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(legacyPayload),true);
  assert.equal(hasLegacyShopeeStyleAliases(legacyPayload),true);
  const upgraded=parseShopeePromptStudio(legacyPayload);
  const defaults=defaultShopeePromptStudio();
  assert.deepEqual(upgraded.templates,defaults.templates);
  assert.equal(upgraded.styles.visual_style,'ugc');
  assert.equal(upgraded.styles.scene_context,'outside');
  assert.equal(upgraded.customNote,'โทนแสงธรรมชาติ');
  assert.doesNotThrow(()=>validateShopeePromptStudio(serializeShopeePromptStudio(upgraded)));
  assert.equal(hasLegacyShopeeDefaultTemplates(serializeShopeePromptStudio(upgraded)),false);
  assert.equal(hasLegacyShopeeStyleAliases(serializeShopeePromptStudio(upgraded)),false);

  // Verify P48 default templates (with verified_product_visuals_th_en / overlay_beats / ZERO burned-in text) also auto-upgrade!
  const p48SavedPayload=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{video_overlay_text:'none',video_graphic_fx:'off',speaking_pace:'creator_fast'},
    customNote:'',
    templates:{
      planning:'# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\nPRODUCT_NAME: {{PRODUCT_NAME}}\n{{USER_DIRECTIVES}}\n{{VARIATION_SEED}}\n{{CUSTOM_NOTE}}\n  "verified_product_visuals_th_en": "...",\n  "overlay_beats": [],\n  "caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
      cover:'# ROLE: Shopee Video Thumbnail & Graphic Cover Artist\nPRODUCT_NAME: {{PRODUCT_NAME}}\nเว้นขอบบนและล่างอย่างน้อย 14%\n### COVER ARTWORK & GRAPHIC SPECIFICATION\n{{COVER_PROMPT_FROM_JSON}}',
      video:'# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\n## STEP A: GENERATE CLEAN FIRST FRAME (0.0s — ZERO Burned-in Text)\n{{FIRST_FRAME_PROMPT_FROM_JSON}}\n## STEP B: ANIMATE CONTINUOUS ~10s VERTICAL VIDEO (ZERO burned-in text or subtitles)\n{{VIDEO_PROMPT_FROM_JSON}}\n→ Return ONLY the Final ~10s 9:16 Video with Expressive Thai Audio',
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p48SavedPayload),true);
  assert.equal(hasLegacyShopeeStyleAliases(p48SavedPayload),true);
  const p48Upgraded=parseShopeePromptStudio(p48SavedPayload);
  assert.deepEqual(p48Upgraded.templates,defaults.templates);
  assert.equal(p48Upgraded.styles.video_graphic_fx,'off');
  assert.equal(p48Upgraded.styles.video_fx_preset,'clean_raw_ugc');
  assert.doesNotThrow(()=>validateShopeePromptStudio(serializeShopeePromptStudio(p48Upgraded)));

  const userCustomizedPayload=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{visual_style:'luxury'},
    customNote:'',
    templates:{...defaults.templates,video:defaults.templates.video+'\n# custom operator rule'},
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(userCustomizedPayload),false);
  assert.equal(hasLegacyShopeeStyleAliases(userCustomizedPayload),true);
  const parsedCustom=parseShopeePromptStudio(userCustomizedPayload);
  assert.equal(parsedCustom.styles.visual_style,'minimal');
  assert.match(parsedCustom.templates.video,/# custom operator rule/);
  assert.doesNotThrow(()=>validateShopeePromptStudio(serializeShopeePromptStudio(parsedCustom)));

  // 2) Managed FX style keys compile cleanly via planningDirective without leaking retired keys into USER_DIRECTIVES
  const studioWithLegacyOverlay=parseShopeePromptStudio(`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{video_overlay_style:'handwritten',video_overlay_text:'full',video_graphic_theme:'luxury'},
    customNote:'',
    templates:defaults.templates,
  })}`);
  assert.equal(studioWithLegacyOverlay.styles.video_fx_preset,'luxury_glow_minimal');
  const promptInputs=shopeePromptInputs(studioWithLegacyOverlay,'รองเท้าผ้าใบมินิมอล',1);
  assert.doesNotMatch(promptInputs.USER_DIRECTIVES,/ป้ายรีวิวครีเอเตอร์|พาดหัว \+ จุดขายสั้น/u);

  // 3) Mixed negation + positive collage/inset/montage clauses MUST fail Round 1
  const validV2Base={
    ...plan,
    product_blueprint:{
      ...plan.product_blueprint,
      visual_stopper:'ทรงรองเท้าสีดำตัดพื้นขาว',
      buyer_pain_or_desire:'ใส่เดินทำงานสบายตลอดวัน',
      color_contrast_and_scale_lock:'ชุดเบลเซอร์สีเบจสว่างตัดกับรองเท้าสีดำ สัดส่วนสินค้า 35%',
    },
    cover_plan:{
      cover_headline_th:'ใส่เดินนุ่ม ทรงสวยชัด',
      cover_badge_or_subtext_th:'แมตช์ชุดทำงานง่าย',
      cover_generation_prompt:'Single continuous full-frame smartphone lens shot of presenter wearing black sneakers, 3:4 safe zone',
    },
    video_plan:{
      thai_script:'ใครหารองเท้าใส่เดินทั้งวันไม่เมื่อยต้องดูคู่นี้เลย ทรงสวยรับเท้าแถมพื้นนุ่มเด้งใส่สบายมาก งานตัดเย็บเนี๊ยบตรงปกแมตช์ง่ายทุกลุค กดเช็กไซซ์ที่ถุงส้มมุมซ้ายล่างเลยนะ',
      voice_prosody_direction:'น้ำเสียงสดใสกระฉับกระเฉง เน้นคำว่า ไม่เมื่อย และ นุ่มเด้ง',
      video_generation_prompt:'0.0-2.0s ก้าวขาโชว์ทรงรองเท้า -> 2.0-6.5s หมุนตัวเช็กทรงหลายมุม -> 6.5-10.0s ยืนโพสยิ้มธรรมชาติ',
    },
  };

  for(const badCoverPrompt of [
    'Single continuous shot, no inset, collage of 2 photos showing front and side',
    'ภาพถ่ายเดี่ยว ห้ามตัดแปะ, สองช่องเปรียบเทียบก่อนและหลัง',
    'ภาพเดี่ยวไร้คอลลาจ และ ภาพซ้อนตรงมุมขวา',
    'Single smartphone photo with corner inset of sole',
    'ภาพถ่ายแบ่งหลายช่องโชว์รองเท้า',
    'ภาพมอนทาจรวมหลายมุมของสินค้า',
    'ภาพถ่ายพร้อมกรอบอินเซ็ตมุมขวา',
  ]){
    const res=parseShopeePlan(JSON.stringify({
      ...validV2Base,
      cover_plan:{...validV2Base.cover_plan,cover_generation_prompt:badCoverPrompt},
    }),'รองเท้า',1,false);
    assert.equal(res.kind,'invalid',`expected Round-1 rejection for cover prompt: ${badCoverPrompt}`);
  }

  // Genuine multi-negation still passes Round 1 cleanly
  const multiNeg=parseShopeePlan(JSON.stringify({
    ...validV2Base,
    cover_plan:{
      ...validV2Base.cover_plan,
      cover_generation_prompt:'Single continuous smartphone photo, no collage, no split-screen, without inset, ห้ามตัดแปะ และ ห้ามแบ่งครึ่งภาพ',
    },
  }),'รองเท้า',1,false);
  assert.equal(multiNeg.kind,'valid',JSON.stringify(multiNeg));

  // 4) Realistic English & Thai pixel-text hallucinations stripped from first_frame_generation_prompt while preserving on-product brand logo clause!
  for(const hallucinatedFirstFrame of [
    "Clean smartphone shot of presenter holding sneakers with Thai text 'เดินนุ่มมาก' at the top",
    'Smartphone photo of sneakers featuring bold hook text in top safe zone',
    '9:16 photo of creator wearing sneakers, text overlay: "ของมันต้องมี", natural window light',
    'Full-frame smartphone photo of sneakers with subtitle at bottom',
    'ภาพถ่ายสมาร์ตโฟนผู้รีวิวใส่รองเท้าพร้อมพาดหัวภาษาไทยด้านบนว่าใส่สบาย',
    'ภาพถ่ายมือถือผู้รีวิวถือรองเท้ามีตัวหนังสือด้านบนว่าทรงสวย',
  ]){
    const cleaned=cleanCleanFirstFramePrompt(hallucinatedFirstFrame);
    assert.doesNotMatch(cleaned,/Thai text|hook text|text overlay|subtitle|พาดหัว|ตัวหนังสือ/iu,`${hallucinatedFirstFrame} => ${cleaned}`);
  }
  const withBrandLogo=cleanCleanFirstFramePrompt('ภาพถ่ายสมาร์ตโฟนผู้รีวิวถือกระเป๋าสีดำ คงโลโก้แบรนด์จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% ไร้โลโก้ฝังในพิกเซล ZERO typography');
  assert.match(withBrandLogo,/คงโลโก้แบรนด์จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%/u);
  assert.doesNotMatch(withBrandLogo,/ไร้โลโก้|ZERO typography/iu);

  // 5) Banned catalogue-style spoken openings fail Round 1 (repaired=false) and recover when repaired=true
  for(const flatScript of [
    'คู่นี้สวยมากเลยค่ะ ใส่เดินสบายเข้ากับทุกชุด งานตัดเย็บดีมาก กดดูที่ถุงส้มมุมซ้ายล่างเลยนะคะ',
    'วันนี้มารีวิวรองเท้าผ้าใบสีดำใส่สบายค่ะ ทรงสวยแมตช์ชุดง่ายมาก งานตรงปกสุด กดดูถุงส้มมุมซ้ายล่างเลย',
    'ขอแนะนำรองเท้าคู่นี้เลยค่ะ พื้นนุ่มใส่เดินไม่เมื่อยแมตช์ได้ทุกลุค รีบกดดูที่ถุงส้มมุมซ้ายล่างนะคะ',
  ]){
    const r1Flat=parseShopeePlan(JSON.stringify({
      ...validV2Base,
      video_plan:{...validV2Base.video_plan,thai_script:flatScript},
    }),'รองเท้า',1,false);
    assert.equal(r1Flat.kind,'invalid',`expected catalogue opening rejection: ${flatScript}`);
    const r2Flat=parseShopeePlan(JSON.stringify({
      ...validV2Base,
      video_plan:{...validV2Base.video_plan,thai_script:flatScript},
    }),'รองเท้า',1,true);
    assert.equal(r2Flat.kind,'valid',`expected repaired pass: ${flatScript}`);
  }

  // 6) All 9 Creative FX Presets + density + independent sub-toggles + Live Blueprint Summary
  assert.deepEqual(
    SHOPEE_FX_PRESETS.map(p=>p.id),
    ['auto','luxury_glow_minimal','handwritten_doodle','clean_minimal','pop_stickers_text','tech_spec','fresh_taste','fx_icons_no_text','clean_raw_ugc'],
  );
  const validParsed=parseShopeePlan(JSON.stringify(validV2Base),'รองเท้า',1,false);
  assert.equal(validParsed.kind,'valid');
  if(validParsed.kind==='valid'){
    // fx_icons_no_text forbids all floating text 100% while keeping shimmer, doodles & stickers
    const noTextStudio=defaultShopeePromptStudio();
    noTextStudio.styles.video_graphic_fx='on';
    noTextStudio.styles.video_fx_preset='fx_icons_no_text';
    const noTextCfg=resolveShopeeCreativeFxConfig(noTextStudio.styles,'FASHION_FOOTWEAR');
    assert.equal(noTextCfg.enabled,true);
    assert.equal(noTextCfg.allowSceneText,false);
    assert.equal(noTextCfg.allowShimmer,true);
    assert.equal(noTextCfg.allowDoodles,true);
    assert.equal(noTextCfg.allowStickers,true);
    const noTextMedia=renderShopeeMedia(noTextStudio,'รองเท้า',1,validParsed.plan);
    assert.match(noTextMedia.video,/กติกาห้ามข้อความลอย 100%: ไม่ใส่ข้อความหรือตัวหนังสือลอยทับฉากทุกชนิด/u);
    assert.match(noTextMedia.video,/คงไว้เฉพาะโลโก้และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%/u);

    // Independent sub-toggle: pop_stickers_text with video_scene_text='off' disables floating text while keeping stickers
    const customSubStudio=defaultShopeePromptStudio();
    customSubStudio.styles.video_graphic_fx='on';
    customSubStudio.styles.video_fx_preset='pop_stickers_text';
    customSubStudio.styles.video_graphic_density='subtle';
    customSubStudio.styles.video_scene_text='off';
    const customSubMedia=renderShopeeMedia(customSubStudio,'รองเท้า',1,validParsed.plan);
    assert.match(customSubMedia.video,/ไอคอนและสติ๊กเกอร์ครีเอเตอร์/u);
    assert.match(customSubMedia.video,/กติกาห้ามข้อความลอย 100%/u);
    assert.match(customSubMedia.video,/น้อยพองาม/u);

    // Live Blueprint Summary produces 3 connected stages reflecting active preset
    const blueprintStages=buildShopeeBlueprintSummary(noTextStudio,'รองเท้าผ้าใบ');
    assert.equal(blueprintStages.length,3);
    assert.match(blueprintStages[0]!.headline,/PRODUCT_REFERENCE 100%/);
    assert.match(blueprintStages[2]!.bullets.join(' '),/ปลอดข้อความไทยลอย 100%/u);
  }
});

test('P49 Zero-Waste Round-1 normalization, legacy style migration, cover text injection, clean video beat preservation, Thai grapheme highlight, and combined repair errors',async()=>{
  // 1) Planning template instructs contiguous Thai reduplication without spaces AND forbids product text description
  assert.match(SHOPEE_DEFAULT_TEMPLATES.planning,/"นุ่มนุ่ม".*"ชัดชัด"/u);
  assert.doesNotMatch(SHOPEE_DEFAULT_TEMPLATES.planning,/"นุ่ม นุ่ม"|"ชัด ชัด"/u);
  assert.match(SHOPEE_DEFAULT_TEMPLATES.planning,/Visual Image Reference Authority 100%/);
  assert.doesNotMatch(SHOPEE_DEFAULT_TEMPLATES.planning,/verified_product_visuals_th_en|overlay_beats/);

  // 2) Legacy P41/P44/P48 style aliases normalize cleanly and pass validateShopeePromptStudio
  for(const overlayAlias of ['full','hook','short','headline'] as const){
    const raw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
      styles:{video_overlay_text:overlayAlias,cover_richness:'full',scene_context:'cafe',visual_style:'luxury'},
      customNote:'',
      templates:SHOPEE_DEFAULT_TEMPLATES,
    })}`;
    assert.equal(hasLegacyShopeeStyleAliases(raw),true);
    const parsed=parseShopeePromptStudio(raw);
    assert.equal(parsed.styles.video_scene_text,'auto');
    assert.equal(parsed.styles.cover_richness,'auto');
    assert.equal(parsed.styles.scene_context,'outside');
    assert.equal(parsed.styles.visual_style,'minimal');
    assert.doesNotThrow(()=>validateShopeePromptStudio(serializeShopeePromptStudio(parsed)));
  }
  const legacyNoneOverlay=parseShopeePromptStudio(`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{video_overlay_text:'none'},
    customNote:'',
    templates:SHOPEE_DEFAULT_TEMPLATES,
  })}`);
  assert.equal(legacyNoneOverlay.styles.video_graphic_fx,'off');
  assert.equal(legacyNoneOverlay.styles.video_fx_preset,'clean_raw_ugc');

  const legacyOffGraphicFxRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{video_graphic_fx:'off'},
    customNote:'',
    templates:SHOPEE_DEFAULT_TEMPLATES,
  })}`;
  assert.equal(hasLegacyShopeeStyleAliases(legacyOffGraphicFxRaw),true);
  const legacyOffGraphicFx=parseShopeePromptStudio(legacyOffGraphicFxRaw);
  assert.equal(legacyOffGraphicFx.styles.video_graphic_fx,'off');
  assert.equal(legacyOffGraphicFx.styles.video_fx_preset,'clean_raw_ugc');

  // 3) Multi-item & modifier negated defect phrases pass Round 1 without tripping banned-cover-defect error
  const p49Base={
    product_blueprint:{
      detected_category:'fashion_footwear',
      is_fashion_item:true,
      product_style_dna:'รองเท้าผ้าใบสีดำ',
      visual_stopper:'ทรงรองเท้าสีดำตัดพื้นขาว',
      buyer_pain_or_desire:'ใส่เดินทำงานสบายตลอดวัน',
      color_contrast_and_scale_lock:'ชุดเบลเซอร์สีครีมสว่างตัดกับรองเท้าสีดำ สัดส่วนสินค้า 35%',
      locked_presentation_mode:'wear_full_look',
      locked_scene_lighting_outfit_anchor:'ห้องนั่งเล่นมินิมอล แสงธรรมชาติ ชุดเบลเซอร์สีครีม',
      verified_product_visuals_th_en:'รองเท้าผ้าใบสีดำพื้นขาว (stripped safely if legacy LLM outputs it)',
    },
    cover_plan:{
      cover_headline_th:'ใส่เดินนุ่ม ทรงสวยชัด',
      cover_badge_or_subtext_th:'แมตช์ง่ายทุกลุค',
      cover_generation_prompt:'Single continuous full-frame smartphone lens shot of presenter wearing black sneakers',
    },
    first_frame_plan:{
      starting_pose_and_camera:'ยืนเต็มตัวโชว์รองเท้ามุมเฉียง',
      video_hook_overlay_th:null,
      kinematic_bridge_to_video:'ก้าวขาขวาเดินเข้ามาในแสงหน้าต่างอย่างต่อเนื่อง',
      first_frame_generation_prompt:'Clean smartphone shot of presenter wearing black sneakers with hook text at top',
    },
    video_plan:{
      thai_script:'ใครหารองเท้าใส่เดินทั้งวันไม่เมื่อยต้องดูคู่นี้เลย พื้นนุ่ม นุ่มใส่สบายแถมทรงสวยชัด ชัดแมตช์ง่ายทุกลุค กดเช็กไซซ์ที่ถุงส้มมุมซ้ายล่างเลยนะ',
      voice_prosody_direction:'น้ำเสียงสดใส เน้นคำว่า ไม่เมื่อย',
      video_generation_prompt:'0.0-2.0s ก้าวขาโชว์ทรงรองเท้า with Thai text at top -> 2.0-6.5s หมุนตัวเช็กทรงหลายมุม ไม่มีตัวหนังสือ -> 6.5-10.0s ยืนโพสยิ้มธรรมชาติ subtitle at bottom',
    },
    creative_fx_plan:{
      recommended_preset:'LUXURY_GLOW_MINIMAL',
      visual_shimmer_fx:'ประกายแสงวิ้งละมุนบนวัสดุรองเท้า',
      handwritten_doodles:null,
      icons_and_stickers:'ไอคอนเส้นบางเรียบหรู',
      scene_short_text_beats:['0.4-2.8s: ใส่เดินนุ่มมาก','3.2-6.4s: ทรงสวยแมตช์ง่าย'],
      negative_space_placement_lock:'วางในพื้นที่ว่างฉากหลัง ห้ามบังหน้า ปาก มือ หรือตัวรองเท้า',
    },
    caption_raw:caption,
  };

  for(const safeNegatedCover of [
    'Single shot, no collage, split-screen, or inset',
    'Single shot, no photo collage, no corner inset',
    'Single continuous shot without collage, split-screen or picture-in-picture',
    'Single continuous shot without a collage or split-screen',
    'Single shot, do not use a collage or an inset',
    'Single shot (no collage, split-screen, inset)',
    'ภาพเดี่ยว ห้ามทำเป็นคอลลาจ ไม่ใส่กรอบภาพซ้อน',
    'ภาพเดี่ยว ห้ามตัดแปะ, แบ่งครึ่งภาพ หรือ ภาพซ้อน',
    'ภาพเดี่ยว ห้ามตัดแปะ แบ่งครึ่งภาพ หรือภาพซ้อน',
    'ภาพเดี่ยว (ไม่คอลลาจ, แบ่งครึ่งจอ, อินเซ็ต)',
  ]){
    const stripped=stripNegatedCoverDefects(safeNegatedCover);
    assert.doesNotMatch(stripped,/collage|split-screen|inset|picture-in-picture|คอลลาจ|ตัดแปะ|แบ่งครึ่งภาพ|แบ่งครึ่งจอ|ภาพซ้อน|อินเซ็ต/iu,`${safeNegatedCover} => ${stripped}`);
    const parsed=parseShopeePlan(JSON.stringify({
      ...p49Base,
      cover_plan:{...p49Base.cover_plan,cover_generation_prompt:safeNegatedCover},
    }),'รองเท้า',1,false);
    assert.equal(parsed.kind,'valid',`${safeNegatedCover} => ${JSON.stringify(parsed)}`);
  }

  for(const mixedPositiveCover of [
    'Single continuous shot, no inset, and split-screen layout showing front and side',
    'Single shot, no collage, split-screen showing front and back',
    'ภาพเดี่ยว ห้ามภาพซ้อน แต่แบ่งครึ่งภาพซ้ายขวา',
    'ภาพเดี่ยว ห้ามอินเซ็ต พร้อมคอลลาจโชว์ดีเทล',
  ]){
    const parsed=parseShopeePlan(JSON.stringify({
      ...p49Base,
      cover_plan:{...p49Base.cover_plan,cover_generation_prompt:mixedPositiveCover},
    }),'รองเท้า',1,false);
    assert.equal(parsed.kind,'invalid',`expected Round-1 rejection for mixed positive cover: ${mixedPositiveCover}`);
  }

  for(const cleanSafetyFirstFrame of [
    'Featuring zero text overlay and natural smartphone framing of Thai presenter wearing black sneakers',
    'Raw smartphone photo with no text in pixels and presenter holding black sneakers in daylight',
    'ภาพถ่ายสมาร์ตโฟนผู้รีวิวใส่รองเท้าโดยไม่มีข้อความบนภาพและเห็นสินค้าชัด',
  ]){
    const cleaned=cleanCleanFirstFramePrompt(cleanSafetyFirstFrame);
    assert.match(cleaned,/sneakers|ผู้รีวิว/iu,`${cleanSafetyFirstFrame} => ${cleaned}`);
    const parsed=parseShopeePlan(JSON.stringify({
      ...p49Base,
      first_frame_plan:{...p49Base.first_frame_plan,first_frame_generation_prompt:cleanSafetyFirstFrame},
    }),'รองเท้า',1,false);
    assert.equal(parsed.kind,'valid',`${cleanSafetyFirstFrame} => ${JSON.stringify(parsed)}`);
  }

  // Sanitizer strips accidental รูปลักษณ์สินค้า: or blanket ไร้โลโก้ / ZERO text phrases
  assert.doesNotMatch(
    sanitizeShopeeVisual('ผู้รีวิวถือกระเป๋า รูปลักษณ์สินค้า: กระเป๋าหนังสีดำโลโก้ทอง ไร้โลโก้ฝังในพิกเซล ZERO text'),
    /รูปลักษณ์สินค้า:|ไร้โลโก้|ZERO text/iu,
  );

  assert.equal(parseShopeePlan(JSON.stringify({...p49Base,input_conflict:{has_conflict:'false',reason:null}}),'รองเท้า',1,false).kind,'valid');
  assert.equal(parseShopeePlan(JSON.stringify({...p49Base,input_conflict:{has_conflict:'true',reason:'ภาพคนละชิ้น'}}),'รองเท้า',1,false).kind,'conflict');
  const keycapParsed=parseShopeePlan(JSON.stringify({
    ...p49Base,
    cover_plan:{...p49Base.cover_plan,cover_headline_th:'1️⃣ ใส่เดินนุ่ม ทรงสวย'},
  }),'รองเท้า',1,false);
  assert.equal(keycapParsed.kind,'valid');
  if(keycapParsed.kind==='valid'){
    assert.doesNotMatch(keycapParsed.plan.cover_plan.cover_headline_th??'',/\u20E3/u);
  }

  // 4) Omitted input_conflict, lowercase/uppercase enums, and spaced Thai reduplications normalize cleanly on Round 1
  const r1Normalized=parseShopeePlan(JSON.stringify(p49Base),'รองเท้า',1,false);
  assert.equal(r1Normalized.kind,'valid',JSON.stringify(r1Normalized));
  if(r1Normalized.kind==='valid'){
    assert.deepEqual(r1Normalized.plan.input_conflict,{has_conflict:false,reason:null});
    assert.equal(r1Normalized.plan.product_blueprint.detected_category,'FASHION_FOOTWEAR');
    assert.equal(r1Normalized.plan.product_blueprint.locked_presentation_mode,'WEAR_FULL_LOOK');
    assert.match(r1Normalized.plan.video_plan.thai_script,/พื้นนุ่มนุ่มใส่สบาย/u);
    assert.match(r1Normalized.plan.video_plan.thai_script,/ทรงสวยชัดชัดแมตช์ง่าย/u);
    assert.equal(r1Normalized.plan.creative_fx_plan.recommended_preset,'luxury_glow_minimal');

    // 5) Cover headline/badge injection when cover_richness !== 'clean'/'skip', omitted when 'clean', and clean 3-beat video motion
    const studioAuto=defaultShopeePromptStudio();
    const mediaAuto=renderShopeeMedia(studioAuto,'รองเท้า',1,r1Normalized.plan);
    assert.match(mediaAuto.cover,/ใส่เดินนุ่ม ทรงสวยชัด/u);
    assert.match(mediaAuto.cover,/แมตช์ง่ายทุกลุค/u);
    assert.doesNotMatch(mediaAuto.cover,/รูปลักษณ์สินค้า:/u);
    assert.equal(mediaAuto.video.split(r1Normalized.plan.product_blueprint.locked_scene_lighting_outfit_anchor).length,3);
    const [videoVisualPart]=mediaAuto.video.split('บทพูดสำหรับเสียงเท่านั้น ห้ามแสดงเป็นกราฟิก: ');
    assert.doesNotMatch(videoVisualPart??'',/Thai text|hook text|subtitle|รูปลักษณ์สินค้า:/iu);
    assert.match(videoVisualPart??'',/0\.0-2\.0s ก้าวขาโชว์ทรงรองเท้า[\s\S]*2\.0-6\.5s หมุนตัวเช็กทรงหลายมุม[\s\S]*6\.5-10\.0s ยืนโพสยิ้มธรรมชาติ/u);
    assert.match(videoVisualPart??'',/พรีเมียมดูแพง ไอคอนมินิมอล & ประกายแสง/u);

    const studioCleanCover=defaultShopeePromptStudio();
    studioCleanCover.styles.cover_richness='clean';
    const mediaClean=renderShopeeMedia(studioCleanCover,'รองเท้า',1,r1Normalized.plan);
    assert.doesNotMatch(mediaClean.cover,/ใส่เดินนุ่ม ทรงสวยชัด/u);
    assert.match(mediaClean.cover,/คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%/u);
  }

  // 6) Thai grapheme-safe highlight helper remains intact
  assert.deepEqual(findThaiHighlightRange('ใส่เคสใส เดินนุ่ม','ใส'),{before:'ใส่เคส',hit:'ใส',after:' เดินนุ่ม'});
  assert.deepEqual(findThaiHighlightRange('พื้นนุ่มมาก','นุ'),{before:'พื้น',hit:'นุ่ม',after:'มาก'});
  assert.deepEqual(findThaiHighlightRange('ใส่เดินสบาย','ดิน'),{before:'ใส่',hit:'เดิน',after:'สบาย'});
  assert.deepEqual(findThaiHighlightRange('แพ็กเกจพรีเมียมสุดคุ้ม มีของแถม','มี'),{before:'แพ็กเกจพรีเมียมสุดคุ้ม ',hit:'มี',after:'ของแถม'});
  assert.deepEqual(findThaiHighlightRange('สตรอว์เบอร์รี่สด เบอร์หนึ่ง','เบอร์'),{before:'สตรอว์เบอร์รี่สด ',hit:'เบอร์',after:'หนึ่ง'});
  assert.deepEqual(findThaiHighlightRange('แพ็กเกจพรีเมียมสุดคุ้ม','เมียม'),{before:'แพ็กเกจ',hit:'พรีเมียม',after:'สุดคุ้ม'});
  assert.equal(findThaiHighlightRange('พื้นรองรับน้ำหนักดี','คำอื่น'),null);

  // 7) Coordinator combines JSON/cover validation error AND out-of-range Thai syllable error in the same Round-1 repair turn
  const f=contentFixture();
  try{
    const pythonPath=process.env.P41_TEST_PYTHON;
    assert.ok(pythonPath,'P41_TEST_PYTHON is required');
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const ch=f.store.channels()[0]!;
    const studio=defaultShopeePromptStudio();
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(studio)});
    f.store.putSettings({...f.service.settings(),pythonPath});
    mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
    const batch=startDaily(f.service,'shopee-combined-r1-errors',new Date().toISOString(),['1:1'],[ch.id]);
    const job=batch.jobs[0]!;
    job.product.productAssetId=product.id;f.service.saveJob(job);

    const analysisPrompts:string[]=[];
    const runner:MetaRunner=async(command,event)=>{
      if(command.stage==='analysis')analysisPrompts.push(command.prompt);
      const chatUrl='https://www.meta.ai/prompt/combined-errors';
      const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,conversationUrl:chatUrl,prompt:command.prompt,sendAttempted:true,identityBound:true};
      event({type:'submitting',checkpoint});
      const textPath=join(command.output,'response.txt');
      writeFileSync(textPath,JSON.stringify({
        ...p49Base,
        cover_plan:{...p49Base.cover_plan,cover_generation_prompt:'collage of 2 photos split-screen'},
        video_plan:{...p49Base.video_plan,thai_script:'ดีมากกดดูเลย'},
      }));
      const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
      event(res);return res;
    };
    const coordinator=new ContentCoordinator(f.service,runner);
    try{
      await coordinator.tick(true); // Round 1 fails -> schedules single combined repair
      await coordinator.tick(true); // Repair turn sent with combined error list
    }finally{await coordinator.stop();}

    assert.equal(analysisPrompts.length,2);
    assert.match(analysisPrompts[1]!,/cover_plan\.cover_generation_prompt/u);
    assert.match(analysisPrompts[1]!,/thai_script: นับได้/u);
  }finally{f.close();}
});

test('P50 Single-Pass First Frame lock, scale/anatomy/in-frame/audio normalization, P49->P50 template auto-upgrade, and per-effect ON/OFF lock',()=>{
  // 1) System templates contain P50 Single-Pass locks and exclude P49 defects
  assert.doesNotMatch(SHOPEE_DEFAULT_TEMPLATES.planning,/25[–-]40%|ทอดจังหวะหายใจ/u);
  assert.match(SHOPEE_DEFAULT_TEMPLATES.planning,/คู่เอกเพียงคู่เดียว[\s\S]*NO waist-up portrait cutaways[\s\S]*สะอาดโปร่งโล่ง[\s\S]*ไม่ถอนหายใจ[\s\S]*ไม่หัวเราะ/u);
  assert.doesNotMatch(SHOPEE_DEFAULT_TEMPLATES.cover,/เบลอเชื่อมหัวกับขารองเท้า/u);
  assert.doesNotMatch(SHOPEE_DEFAULT_TEMPLATES.video,/Verify First Frame Quality Gate|ตรวจสอบความถูกต้องของสินค้า/u);
  assert.match(SHOPEE_DEFAULT_TEMPLATES.video,/Single-Pass Direct Animation/u);

  // 2) Unmodified P49 templates auto-upgrade cleanly to P50 while user-edited custom templates stay preserved
  const p49LegacyRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{},
    customNote:'',
    templates:{
      planning:`# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\nพร้อมล็อกสัดส่วนสินค้าเด่น 25-40% ของเฟรม และ การทอดจังหวะหายใจสั้นกระชับ\n"caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}`,
      cover:`# ROLE: Shopee Video Thumbnail & Graphic Cover Artist\nคงโลโก้แบรนด์และตัวอักษรที่มีอยู่จริงบนตัวสินค้า หรือเบลอเชื่อมหัวกับขารองเท้าโดยไม่มีลำตัวจริง\n### COVER ARTWORK & GRAPHIC SPECIFICATION\n{{COVER_PROMPT_FROM_JSON}}`,
      video:`# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\n→ Verify First Frame Quality Gate\n→ Return ONLY the Final ~10s 9:16 Video with Expressive Thai Audio`,
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p49LegacyRaw),true);
  const upgraded=parseShopeePromptStudio(p49LegacyRaw);
  assert.deepEqual(upgraded.templates,SHOPEE_DEFAULT_TEMPLATES);

  const customEditedRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{},
    customNote:'',
    templates:{
      ...SHOPEE_DEFAULT_TEMPLATES,
      video:`${SHOPEE_DEFAULT_TEMPLATES.video}\n# USER_CUSTOM_TAIL`,
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(customEditedRaw),false);
  assert.match(parseShopeePromptStudio(customEditedRaw).templates.video,/# USER_CUSTOM_TAIL$/);

  // 3) Mode-consistent scale, no-face anatomy, and zero-sigh prosody normalization
  assert.doesNotMatch(stripScaleInflationForPresenter('วางรองเท้า large in center สัดส่วน 25–40% ของเฟรม'),/25[–-]40%|large in center/iu);
  assert.doesNotMatch(stripFacePhrasesForNoFaceMode('close-up feet shot with full head to chin and smiling face'),/head to chin|smiling face/iu);

  const studioAll=defaultShopeePromptStudio();
  const presenterWithBadScale={
    input_conflict:{has_conflict:false,reason:null},
    product_blueprint:{
      detected_category:'FASHION_FOOTWEAR',
      is_fashion_item:true,
      product_style_dna:'รองเท้าโลฟเฟอร์สีเบจ',
      visual_stopper:'ทรงโลฟเฟอร์ติดชาร์มดอกไม้',
      buyer_pain_or_desire:'ใส่เดินทำงานสบายเท้าตลอดวัน',
      color_contrast_and_scale_lock:'ชุดเดรสสีเขียวมะกอกตัดสีเบจ สัดส่วนสินค้า 25–40% ของเฟรม large in center',
      locked_presentation_mode:'WEAR_FULL_LOOK',
      locked_scene_lighting_outfit_anchor:'ห้องโทนมินิมอล แสงธรรมชาติ ชุดเชิ้ตกางเกงขายาวสีเขียวมะกอก',
    },
    cover_plan:{
      cover_headline_th:'นุ่มสบาย ใส่เดินสวย',
      cover_badge_or_subtext_th:'ชาร์มทองน่ารักมาก',
      cover_generation_prompt:'Single continuous full-frame smartphone lens shot of Thai presenter wearing beige loafers',
    },
    first_frame_plan:{
      starting_pose_and_camera:'นั่ง 3/4 มุมกว้างเห็นทั้งตัวและรองเท้าชัดเจน',
      video_hook_overlay_th:null,
      kinematic_bridge_to_video:'ขยับข้อเท้าเอียงโลฟเฟอร์เบาๆ ต่อเนื่อง',
      first_frame_generation_prompt:'Natural full-body seated smartphone photo, shoes large in center at 35% of frame matching PRODUCT_REFERENCE 100%',
    },
    video_plan:{
      thai_script:'ใครเดินบ่อยแล้วรองเท้ากัดต้องดูคู่นี้เลย ทรงโลฟเฟอร์หนังนุ่มใส่สบายเท้ามาก กดดูไซซ์ที่ถุงส้มมุมซ้ายล่างเลยนะ',
      voice_prosody_direction:'น้ำเสียงเพื่อนสนิทป้ายยา ทอดจังหวะหายใจสั้นกระชับ เน้นคำว่าใส่สบาย',
      video_generation_prompt:'0.0-2.0s เอียงข้อเท้าโชว์ทรง -> 2.0-6.5s กดทดสอบความนุ่มพื้นรองเท้าในมุมเดิม -> 6.5-10.0s ยิ้มโชว์ลุคครบคู่ต่อเนื่อง',
    },
    creative_fx_plan:{
      recommended_preset:'HANDWRITTEN_DOODLE',
      visual_shimmer_fx:'ประกายแสงวิ้งบนชาร์ม',
      handwritten_doodles:'ลูกศรโค้งชี้เข้าหาจี้ชาร์มบนรองเท้า',
      icons_and_stickers:'ไอคอนหัวใจเล็กมุมบน',
      scene_short_text_beats:['0.4-3.0s: นุ่มสบายเท้า'],
      negative_space_placement_lock:'วางเฉพาะพื้นที่ว่างฉากหลัง ห้ามบังหน้า มือ หรือรองเท้า',
    },
    caption_raw:caption,
  };

  const parsedScale=parseShopeePlan(JSON.stringify(presenterWithBadScale),'รองเท้าโลฟเฟอร์',1,false,studioAll.styles);
  assert.equal(parsedScale.kind,'valid',JSON.stringify(parsedScale));
  if(parsedScale.kind==='valid'){
    assert.doesNotMatch(parsedScale.plan.product_blueprint.color_contrast_and_scale_lock??'',/25[–-]40%|large in center/iu);
    assert.doesNotMatch(parsedScale.plan.first_frame_plan.first_frame_generation_prompt,/large in center|35% of frame/iu);
    assert.doesNotMatch(parsedScale.plan.video_plan.voice_prosody_direction??'',/ทอดจังหวะหายใจ/u);
  }

  const noFaceWithFaceDemand=parseShopeePlan(JSON.stringify({
    ...presenterWithBadScale,
    product_blueprint:{...presenterWithBadScale.product_blueprint,locked_presentation_mode:'FEET_CLOSEUP'},
    first_frame_plan:{
      ...presenterWithBadScale.first_frame_plan,
      starting_pose_and_camera:'มุมก้มถ่ายเท้าใส่รองเท้าพร้อม full head to chin',
      first_frame_generation_prompt:'Low angle feet shot with smiling face visible at top',
    },
  }),'รองเท้าโลฟเฟอร์',1,false,studioAll.styles);
  assert.equal(noFaceWithFaceDemand.kind,'valid',JSON.stringify(noFaceWithFaceDemand));
  if(noFaceWithFaceDemand.kind==='valid'){
    assert.doesNotMatch(noFaceWithFaceDemand.plan.first_frame_plan.starting_pose_and_camera,/head to chin/iu);
    assert.doesNotMatch(noFaceWithFaceDemand.plan.first_frame_plan.first_frame_generation_prompt,/smiling face/iu);
  }

  // 4) Per-effect individual ON/OFF switches lock Turn 1 planningDirective AND Turn 3 renderShopeeMedia
  const studioOnlyDoodles=defaultShopeePromptStudio();
  studioOnlyDoodles.styles.video_graphic_fx='on';
  studioOnlyDoodles.styles.video_fx_preset='auto';
  studioOnlyDoodles.styles.video_fx_shimmer='off';
  studioOnlyDoodles.styles.video_fx_doodles='on';
  studioOnlyDoodles.styles.video_fx_stickers='off';
  studioOnlyDoodles.styles.video_scene_text='off';

  const fxOnlyDoodles=resolveShopeeCreativeFxConfig(studioOnlyDoodles.styles);
  assert.equal(fxOnlyDoodles.enabled,true);
  assert.equal(fxOnlyDoodles.allowDoodles,true);
  assert.equal(fxOnlyDoodles.allowShimmer,false);
  assert.equal(fxOnlyDoodles.allowStickers,false);
  assert.equal(fxOnlyDoodles.allowSceneText,false);
  assert.match(fxOnlyDoodles.planningDirective,/visual_shimmer_fx=null[\s\S]*icons_and_stickers=null[\s\S]*scene_short_text_beats เป็น \[\]/u);

  const summaryOnlyDoodles=describeShopeeActiveFxSummary(fxOnlyDoodles);
  assert.equal(summaryOnlyDoodles.activeCount,1);
  assert.deepEqual(summaryOnlyDoodles.activeShortLabels,['เส้นวาดชี้จุดเด่น']);
  assert.equal(summaryOnlyDoodles.disabledShortLabels.length,3);

  const parsedDoodleOnly=parseShopeePlan(JSON.stringify(presenterWithBadScale),'รองเท้าโลฟเฟอร์',1,false,studioOnlyDoodles.styles);
  assert.equal(parsedDoodleOnly.kind,'valid',JSON.stringify(parsedDoodleOnly));
  if(parsedDoodleOnly.kind==='valid'){
    assert.equal(parsedDoodleOnly.plan.creative_fx_plan.visual_shimmer_fx,null);
    assert.ok(parsedDoodleOnly.plan.creative_fx_plan.handwritten_doodles);
    assert.equal(parsedDoodleOnly.plan.creative_fx_plan.icons_and_stickers,null);
    assert.deepEqual(parsedDoodleOnly.plan.creative_fx_plan.scene_short_text_beats,[]);

    const mediaDoodleOnly=renderShopeeMedia(studioOnlyDoodles,'รองเท้าโลฟเฟอร์',1,parsedDoodleOnly.plan);
    assert.match(mediaDoodleOnly.video,/2\.0–6\.0s ชี้จากพื้นที่ว่างข้างสินค้าเข้าหาจุดเด่นบนตัวสินค้าจริง/u);
    assert.match(mediaDoodleOnly.video,/กติกาห้ามข้อความลอย 100%/u);
    assert.match(mediaDoodleOnly.video,/กติกาห้ามลูกเล่นที่สั่งปิดเด็ดขาด:/u);
    for(const el of SHOPEE_FX_ELEMENTS.filter(e=>e.key!=='video_fx_doodles'&&e.key!=='video_scene_text')){
      assert.ok(mediaDoodleOnly.video.includes(el.prohibitedLabel),`expected Turn 3 prohibition: ${el.prohibitedLabel}`);
    }
    assert.match(mediaDoodleOnly.video,/Single-Pass \(0\.0s\)/u);
    assert.match(mediaDoodleOnly.video,/NO waist-up portrait cutaways/u);
    assert.doesNotMatch(mediaDoodleOnly.video,/Verify First Frame Quality Gate/u);
  }

  // All 4 sub-switches OFF cleanly collapses to Clean Raw UGC
  const studioAllOff=defaultShopeePromptStudio();
  studioAllOff.styles.video_graphic_fx='on';
  studioAllOff.styles.video_fx_shimmer='off';
  studioAllOff.styles.video_fx_doodles='off';
  studioAllOff.styles.video_fx_stickers='off';
  studioAllOff.styles.video_scene_text='off';
  const fxAllOff=resolveShopeeCreativeFxConfig(studioAllOff.styles);
  assert.equal(fxAllOff.enabled,false);
  assert.equal(fxAllOff.resolvedPreset,'clean_raw_ugc');
  assert.equal(describeShopeeActiveFxSummary(fxAllOff).activeCount,0);

  // pop_stickers_text with scene text disabled never claims "ข้อความเด้ง" in stageTitle
  const studioPopNoText=defaultShopeePromptStudio();
  studioPopNoText.styles.video_fx_preset='pop_stickers_text';
  studioPopNoText.styles.video_scene_text='off';
  const popNoTextSummary=describeShopeeActiveFxSummary(resolveShopeeCreativeFxConfig(studioPopNoText.styles));
  assert.equal(popNoTextSummary.stageTitle,'เปิด · ป้ายยาสดใส สติ๊กเกอร์ & ไอคอน');
  assert.equal(popNoTextSummary.stageSub,'เปิด 3/4 ลูกเล่น · ปลอดข้อความไทยลอย 100%');
});

test('transient Thai syllable counter failure defers result without holding queue, and resume unlocks legacy hold',async()=>{
  const pythonPath=process.env.P41_TEST_PYTHON??['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p));
  assert.ok(pythonPath,'Python executable required for syllable verification test');
  // Verify syllables.py tolerates UTF-8 BOM stdin directly.
  const bomOut=execFileSync(pythonPath,['-u','scripts/content/syllables.py'],{
    input:Buffer.concat([Buffer.from([0xEF,0xBB,0xBF]),Buffer.from(JSON.stringify({text:'นุ่มเด้ง ใส่สบายทั้งวัน'}),'utf8')]),
    encoding:'utf8',windowsHide:true,
  });
  assert.ok(JSON.parse(bomOut).count>0);

  const f=contentFixture();
  try{
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const ch=f.store.channels()[0]!;
    const studio=defaultShopeePromptStudio();studio.styles.cover_richness='skip';
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(studio)});
    f.store.putSettings({...f.service.settings(),pythonPath});
    mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
    const batch=startDaily(f.service,'transient-syllable-defer',new Date().toISOString(),['1:1'],[ch.id]);
    const job=batch.jobs[0]!;job.product.productAssetId=product.id;f.service.saveJob(job);

    const calls:Parameters<MetaRunner>[0][]=[];
    const video=join(f.root,'video-bom.mp4');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=teal:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});
    const runner:MetaRunner=async(command,event)=>{
      calls.push(command);
      const chatUrl=`https://www.meta.ai/prompt/chat-${command.jobId}`;
      const checkpoint={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,conversationUrl:chatUrl,prompt:command.prompt,sendAttempted:true,identityBound:true};
      event({type:'submitting',checkpoint});
      if(command.stage==='analysis'){
        assert.equal(command.operation,'generate','analysis must never be sent twice to Meta');
        const textPath=join(command.output,'response.txt');
        writeFileSync(textPath,JSON.stringify({...plan,cover_plan:{cover_headline_th:null,cover_badge_or_subtext_th:'',cover_generation_prompt:null}}));
        // Force countThaiSyllables to fail transiently during turn-1 acceptance after Meta returned response.txt.
        f.store.putSettings({...f.service.settings(),pythonPath:join(f.root,'missing-python.exe')});
        const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
        event(res);return res;
      }
      const downloadedPath=join(command.output,'video.mp4');
      copyFileSync(video,downloadedPath);
      const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
      event(res);return res;
    };
    const coordinator=new ContentCoordinator(f.service,runner);
    try{
      await coordinator.tick(true);
      const deferred=f.service.getJob(job.id);
      assert.equal(deferred.state,'DEFERRED',deferred.error??undefined);
      assert.match(deferred.error??'',/ตรวจพยางค์ภาษาไทยชั่วคราวไม่สำเร็จ/);
      const chain=new ProductionRecovery(f.store,f.repos).chain(job.id);
      assert.equal(chain?.holdReason,undefined,'transient syllable failure must not hold the queue');

      // Simulate legacy hold from before P51 fix and verify coordinator.resume() clears it safely.
      new ProductionRecovery(f.store,f.repos).admit(deferred);
      new ProductionRecovery(f.store,f.repos).hold(deferred,'ตรวจพยางค์ภาษาไทยไม่ได้');
      assert.equal(new ProductionRecovery(f.store,f.repos).chain(job.id)?.holdReason,'ตรวจพยางค์ภาษาไทยไม่ได้');
      f.store.putSettings({...f.service.settings(),pythonPath});
      coordinator.resume(job.id);
      assert.equal(new ProductionRecovery(f.store,f.repos).chain(job.id)?.holdReason,undefined);
      assert.equal(f.service.getJob(job.id).state,'DEFERRED');

      // Coordinator re-accepts existing response.txt via direct-file check without re-sending analysis to Meta.
      await coordinator.tick(true);
      await coordinator.tick(true);
      const finished=f.service.getJob(job.id);
      assert.equal(finished.state,'APPROVED',finished.error??undefined);
      assert.deepEqual(calls.map(c=>[c.stage,c.operation]),[['analysis','generate'],['ugc','generate']]);
    }finally{await coordinator.stop();}
  }finally{f.close();}
});

test('Shopee Turn 1 & Turn 2 no_response deadlines pass confirmedShopeeTurnDeadline and auto-advance without holding queue',async()=>{
  const pythonPath=process.env.P41_TEST_PYTHON??['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p));
  assert.ok(pythonPath,'Python executable required for P53 deadline auto-advance test');

  for(const failStage of ['cover','analysis'] as const){
    const f=contentFixture();
    try{
      const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
      const q=new AndroidQueue(f.store),pol=q.policy();
      q.putDevice(0,{serial:'P53_PHONE',name:'Fixture phone',systemPort:8240,paused:false});
      q.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:false});
      for(const [idx,{id,revision,updatedAt,...channel}] of f.store.channels().entries()){
        f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id,deviceId:'P53_PHONE',publishingAccountId:'p53-acc-'+idx});
        const upd=f.store.channel(id)!;
        q.putBinding(0,{channelId:id,channelRevision:upd.revision,serial:'P53_PHONE',accountId:upd.publishingAccountId!,order:idx+1,enabled:true,paused:false});
        setChannelControl(f.store,id,channelControl(f.store,id).revision,'ACTIVE');
      }
      const ch=f.store.channels()[0]!;
      f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
      f.store.putSettings({...f.service.settings(),pythonPath});
      mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
      const batch=startDaily(f.service,`p53-${failStage}-deadline`,new Date().toISOString(),['1:1'],[ch.id]);
      const job1=batch.jobs[0]!;job1.product.productAssetId=product.id;f.service.saveJob(job1);

      const validCover=join(f.root,'valid-cover.png'),video=join(f.root,'valid-video.mp4');
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=green:s=540x960','-frames:v','1',validCover],{windowsHide:true});
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});

      const calls:Parameters<MetaRunner>[0][]=[];
      const runner:MetaRunner=async(command,event)=>{
        calls.push(command);
        const rev=f.service.getJob(command.jobId).revision;
        const checkpoint={
          ...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,
          conversationUrl:command.conversationUrl??`https://www.meta.ai/prompt/p53-${failStage}-${command.jobId}`,prompt:command.prompt,
          sendAttempted:true,identityBound:true,submittedAt:Date.now()/1000,
        };
        event({type:'submitting',checkpoint});
        if(rev===1&&command.stage===failStage){
          writeFileSync(join(command.output,`${failStage}-checkpoint.json`),JSON.stringify(checkpoint));
          const res={type:'waiting' as const,checkpoint,reason:`${failStage} no_response`,observation:'no_response' as const};
          event(res);return res;
        }
        if(command.stage==='analysis'){
          const textPath=join(command.output,'response.txt');
          writeFileSync(textPath,JSON.stringify(plan));
          const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
          event(res);return res;
        }
        if(command.stage==='cover'){
          const downloadedPath=join(command.output,'cover.png');
          copyFileSync(validCover,downloadedPath);
          const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
          event(res);return res;
        }
        const downloadedPath=join(command.output,'video.mp4');
        copyFileSync(video,downloadedPath);
        const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
        event(res);return res;
      };

      const coordinator=new ContentCoordinator(f.service,runner);
      try{
        // Tick until rev=1 hits waiting at failStage
        for(let i=0;i<4&&f.service.getJob(job1.id).stage!==failStage;i++)await coordinator.tick(true);
        if(f.service.getJob(job1.id).state!=='DEFERRED')await coordinator.tick(true);
        const deferred=f.service.getJob(job1.id);
        assert.equal(deferred.state,'DEFERRED',`${failStage} should enter DEFERRED wait`);
        assert.equal(confirmedShopeeTurnDeadline(f.store,deferred),false);

        // Expire adaptive deadline with no_response
        const req=f.store.request(deferred.operationId!)!;
        req.recovery={
          ...req.recovery!,windowStartedAt:'2000-01-01T00:00:00.000Z',
          windowDeadline:'2000-01-01T00:10:00.000Z',exhausted:true,observation:'no_response',nextCheckAt:null,
        };
        f.store.putRequest(req);

        // Next tick closes deadline and immediately auto-advances without holding queue
        await coordinator.tick(true);
        const closedOrig=f.service.getJob(job1.id);
        const closedReq=f.store.request(req.id)!;
        assert.equal(closedReq.status,'FAILED');
        assert.equal(closedReq.resolution?.receiptId,`${failStage}-deadline-${req.id}`);
        assert.equal(closedReq.resolution?.observation,'no_response');
        assert.equal(confirmedShopeeTurnDeadline(f.store,{...closedOrig,operationId:req.id}),true);
        assert.equal(f.service.unresolved({...closedOrig,operationId:req.id}),false);
        assert.equal(productionRetryReason(f.service,{...closedOrig,operationId:req.id}),'งานนี้มีรุ่นใหม่แล้ว');

        // Safety fence: stage evidence blocks confirmedShopeeTurnDeadline
        assert.equal(confirmedShopeeTurnDeadline(f.store,{...closedOrig,operationId:req.id,...(failStage==='cover'?{coverAssetId:'asset-1'}:{videoAssetId:'asset-1'})}),false);
        const evidenceName=failStage==='cover'?'cover.jpg':'response.txt';
        const evidencePath=join(f.service.outputPath({...closedOrig,operationId:req.id}),evidenceName);
        if(failStage==='cover')copyFileSync(validCover,evidencePath);else writeFileSync(evidencePath,JSON.stringify(plan));
        assert.equal(confirmedShopeeTurnDeadline(f.store,{...closedOrig,operationId:req.id}),false);
        rmSync(evidencePath,{force:true});

        const chain=new ProductionRecovery(f.store,f.repos).chain(job1.id);
        assert.equal(chain?.holdReason,undefined,`${failStage} no_response deadline must not hold queue`);

        // Let revision 2 complete all stages to APPROVED
        for(let i=0;i<8&&f.store.jobs(batch.id).every(j=>j.state!=='APPROVED');i++)await coordinator.tick(true);
        const rev2=f.store.jobs(batch.id).find(j=>j.revision===2)!;
        assert.ok(rev2,'revision 2 should be auto-created after confirmed deadline');
        assert.equal(rev2.state,'APPROVED',rev2.error??undefined);
        assert.equal(f.service.getJob(job1.id).state,'NEEDS_FIX');
        assert.equal(new ProductionRecovery(f.store,f.repos).chain(job1.id)?.activeJobId,rev2.id);
        assert.equal(calls.some(c=>c.jobId===rev2.id&&c.stage==='analysis'),true);
      }finally{await coordinator.stop();}
    }finally{f.close();}
  }
});

test('P53 auto-heal clears legacy UNRESOLVED_RETRY_HOLD on confirmed deadlines during rollover and same-day reconcile while preserving safety fences',async()=>{
  const pythonPath=process.env.P41_TEST_PYTHON??['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p));
  assert.ok(pythonPath,'Python executable required for P53 auto-heal test');

  // 1) Cross-day rollover auto-heals yesterday's false BLOCKED + UNRESOLVED_RETRY_HOLD on cover-deadline
  {
    const f=contentFixture();
    try{
      const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
      for(const {id,revision,updatedAt,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
      const ch=f.store.channels()[0]!;
      const template=serializeShopeePromptStudio(defaultShopeePromptStudio());
      f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:template});
      const at=new Date().toISOString(),today=bangkokDate(at);
      const batch=startDaily(f.service,'p53-rollover-heal',at,['1:1'],[ch.id]);
      batch.localDate='2000-01-01';f.store.putBatch(batch);
      f.store.db.prepare('DELETE FROM meta_cache WHERE key IN (?,?)').run('production-rollover:'+today,'daily-product-set-carryover:'+today);
      const job=batch.jobs[0]!;job.product.productAssetId=product.id;
      const reqId='deadlined-cover-req',coverPrompt='cover prompt',chatUrl='https://www.meta.ai/prompt/1';
      const checkpoint={jobId:job.id,requestId:reqId,stage:'cover' as const,sendAttempted:true,identityBound:true,prompt:coverPrompt,conversationUrl:chatUrl,parentRequestId:'parent-req-1'};
      job.studio={...job.studio!,template,shopeeCoverRequired:true,shopeeParentRequestId:'parent-req-1'};
      job.plan.imagePrompt=coverPrompt;job.conversationUrl=chatUrl;
      job.state='BLOCKED';job.stage='cover';job.submissions=0;job.operationId=reqId;job.checkpoint=checkpoint;job.error=UNRESOLVED_RETRY_HOLD;
      const folder=f.service.outputPath(job);mkdirSync(folder,{recursive:true});
      writeFileSync(join(folder,'cover-checkpoint.json'),JSON.stringify(checkpoint));
      f.service.saveJob(job);
      f.store.putRequest({
        id:reqId,jobId:job.id,stage:'cover',attempt:1,status:'FAILED',promptHash:sha256(coverPrompt),checkpoint,
        createdAt:job.createdAt,updatedAt:job.updatedAt,
        recovery:{windowStartedAt:'2000-01-01T00:00:00.000Z',windowDeadline:'2000-01-01T00:10:00.000Z',nextCheckAt:null,exhausted:true,scope:'job',observation:'no_response',checks:3,manual:false,reason:'ไม่ได้รับภาพหน้าปกจาก Meta ภายในเวลารับผลที่กำหนด'},
        resolution:{kind:'result_deadline',observation:'no_response',providerOutcome:'unknown',receiptId:'cover-deadline-'+reqId,at},
      });
      const recovery=new ProductionRecovery(f.store,f.repos);
      recovery.admit(job,at);recovery.hold(job,UNRESOLVED_RETRY_HOLD);
      assert.equal(recovery.chain(job.id)?.holdReason,UNRESOLVED_RETRY_HOLD);

      assert.equal(rolloverDailyProduction(f.service,at),true);
      assert.equal(rolloverBlockReason(f.service),null);
      assert.equal(f.store.job(job.id)!.state,'CANCELLED');
      assert.equal(f.store.request(reqId)!.status,'FAILED');
      assert.equal(f.store.request(reqId)!.resolution?.receiptId,'cover-deadline-'+reqId);
      assert.equal(recovery.chain(job.id)?.state,'cancelled');
      const audit=f.store.cached<{newJobId:string;providerOutcome:string}>('production-rollover:job:'+job.id)!;
      assert.equal(audit.providerOutcome,'unknown');
      const next=f.store.job(audit.newJobId)!;
      assert.equal(f.store.batch(next.batchId)!.localDate,today);
      assert.equal(next.state,'PREPARING');assert.equal(next.submissions,0);assert.equal(next.operationId,undefined);assert.equal(next.checkpoint,null);
    }finally{f.close();}
  }

  // 2) Same-day reconcileProduction auto-heals false BLOCKED + UNRESOLVED_RETRY_HOLD on tick()
  {
    const f=contentFixture();
    try{
      const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
      const q=new AndroidQueue(f.store),pol=q.policy();
      q.putDevice(0,{serial:'P53_PHONE',name:'Fixture phone',systemPort:8241,paused:false});
      q.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:false});
      for(const [idx,{id,revision,updatedAt,...channel}] of f.store.channels().entries()){
        f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id,deviceId:'P53_PHONE',publishingAccountId:'p53-heal-'+idx});
        const upd=f.store.channel(id)!;
        q.putBinding(0,{channelId:id,channelRevision:upd.revision,serial:'P53_PHONE',accountId:upd.publishingAccountId!,order:idx+1,enabled:true,paused:false});
        setChannelControl(f.store,id,channelControl(f.store,id).revision,'ACTIVE');
      }
      const ch=f.store.channels()[0]!;
      const template=serializeShopeePromptStudio(defaultShopeePromptStudio());
      f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:template});
      f.store.putSettings({...f.service.settings(),pythonPath});
      mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
      const batch=startDaily(f.service,'p53-sameday-heal',new Date().toISOString(),['1:1'],[ch.id]);
      const job=batch.jobs[0]!;job.product.productAssetId=product.id;
      const reqId='sameday-deadlined-cover',coverPrompt='cover prompt',chatUrl='https://www.meta.ai/prompt/2';
      const checkpoint={jobId:job.id,requestId:reqId,stage:'cover' as const,sendAttempted:true,identityBound:true,prompt:coverPrompt,conversationUrl:chatUrl,parentRequestId:'parent-req-2'};
      job.studio={...job.studio!,template,shopeeCoverRequired:true,shopeeParentRequestId:'parent-req-2'};
      job.plan.imagePrompt=coverPrompt;job.conversationUrl=chatUrl;
      job.state='BLOCKED';job.stage='cover';job.submissions=0;job.operationId=reqId;job.checkpoint=checkpoint;job.error=UNRESOLVED_RETRY_HOLD;
      const folder=f.service.outputPath(job);mkdirSync(folder,{recursive:true});
      writeFileSync(join(folder,'cover-checkpoint.json'),JSON.stringify(checkpoint));
      f.service.saveJob(job);
      const at=new Date().toISOString();
      f.store.putRequest({
        id:reqId,jobId:job.id,stage:'cover',attempt:1,status:'FAILED',promptHash:sha256(coverPrompt),checkpoint,
        createdAt:job.createdAt,updatedAt:job.updatedAt,
        recovery:{windowStartedAt:'2000-01-01T00:00:00.000Z',windowDeadline:'2000-01-01T00:10:00.000Z',nextCheckAt:null,exhausted:true,scope:'job',observation:'no_response',checks:3,manual:false,reason:'ไม่ได้รับภาพหน้าปกจาก Meta ภายในเวลารับผลที่กำหนด'},
        resolution:{kind:'result_deadline',observation:'no_response',providerOutcome:'unknown',receiptId:'cover-deadline-'+reqId,at},
      });
      const recovery=new ProductionRecovery(f.store,f.repos);
      recovery.admit(job);recovery.hold(job,UNRESOLVED_RETRY_HOLD);

      const validCover=join(f.root,'valid-cover-2.png'),video=join(f.root,'valid-video-2.mp4');
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=green:s=540x960','-frames:v','1',validCover],{windowsHide:true});
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});

      const runner:MetaRunner=async(command,event)=>{
        const cp={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,conversationUrl:`https://www.meta.ai/prompt/healed-${command.jobId}`,prompt:command.prompt,sendAttempted:true,identityBound:true};
        event({type:'submitting',checkpoint:cp});
        if(command.stage==='analysis'){
          const textPath=join(command.output,'response.txt');writeFileSync(textPath,JSON.stringify(plan));
          const res={type:'text' as const,checkpoint:{...cp,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
          event(res);return res;
        }
        if(command.stage==='cover'){
          const downloadedPath=join(command.output,'cover.png');copyFileSync(validCover,downloadedPath);
          const res={type:'downloaded' as const,checkpoint:{...cp,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
          event(res);return res;
        }
        const downloadedPath=join(command.output,'video.mp4');copyFileSync(video,downloadedPath);
        const res={type:'downloaded' as const,checkpoint:{...cp,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
        event(res);return res;
      };

      const coordinator=new ContentCoordinator(f.service,runner);
      try{
        for(let i=0;i<8&&f.store.jobs(batch.id).every(j=>j.state!=='APPROVED');i++)await coordinator.tick(true);
        const rev2=f.store.jobs(batch.id).find(j=>j.revision===2)!;
        assert.ok(rev2,'same-day reconcile should unlock and retry into revision 2');
        assert.equal(rev2.state,'APPROVED',rev2.error??undefined);
        assert.equal(f.service.getJob(job.id).state,'NEEDS_FIX');
        assert.equal(recovery.chain(job.id)?.activeJobId,rev2.id);
      }finally{await coordinator.stop();}
    }finally{f.close();}
  }

  // 3) Safety fences keep genuine holds locked (WAITING ugc, cover file present, scope:'account', or blockedCode)
  {
    const f=contentFixture();
    try{
      const at=new Date().toISOString();
      const template=serializeShopeePromptStudio(defaultShopeePromptStudio());
      const batch=f.service.createBatch('p53-safety-fences'),job=batch.jobs[0]!;
      batch.localDate='2000-01-01';f.store.putBatch(batch);
      job.studio={version:2,workflow:'meta-direct-v1',sourceRoundId:'r',template,templateRevision:1,shopeeCoverRequired:true,shopeeParentRequestId:'parent-req-3',caption:{text:'',characters:0,status:'pending',revision:1,repairAttempted:false,error:null}};

      // Case A: WAITING ugc request held with UNRESOLVED_RETRY_HOLD must stay BLOCKED
      const reqId='waiting-ugc-req';
      job.state='BLOCKED';job.stage='ugc';job.submissions=1;job.operationId=reqId;job.checkpoint={jobId:job.id,requestId:reqId,stage:'ugc',sendAttempted:true};
      f.service.saveJob(job);
      f.store.putRequest({id:reqId,jobId:job.id,stage:'ugc',attempt:1,status:'WAITING',promptHash:'fixture',checkpoint:job.checkpoint,createdAt:job.createdAt,updatedAt:job.updatedAt});
      const recovery=new ProductionRecovery(f.store,f.repos);
      recovery.admit(job,at);recovery.hold(job,UNRESOLVED_RETRY_HOLD);
      assert.equal(recovery.healResolvedDeadlineHolds(f.service),0);
      assert.equal(f.service.getJob(job.id).state,'BLOCKED');
      assert.equal(rolloverDailyProduction(f.service,at),false);
      assert.equal(f.service.getJob(job.id).state,'BLOCKED');

      // Case B: cover-deadline request with cover.jpg already on disk must stay BLOCKED
      const coverReqId='cover-file-present',coverPrompt='cover prompt',chatUrl='https://www.meta.ai/prompt/3';
      const coverCp={jobId:job.id,requestId:coverReqId,stage:'cover' as const,sendAttempted:true,identityBound:true,prompt:coverPrompt,conversationUrl:chatUrl,parentRequestId:'parent-req-3'};
      job.stage='cover';job.submissions=0;job.operationId=coverReqId;job.checkpoint=coverCp;job.conversationUrl=chatUrl;job.plan.imagePrompt=coverPrompt;
      const folder=f.service.outputPath(job);mkdirSync(folder,{recursive:true});
      writeFileSync(join(folder,'cover-checkpoint.json'),JSON.stringify(coverCp));
      writeFileSync(join(folder,'cover.jpg'),'existing-cover-bytes');
      f.service.saveJob(job);
      const baseReq={
        id:coverReqId,jobId:job.id,stage:'cover' as const,attempt:1,status:'FAILED' as const,promptHash:sha256(coverPrompt),checkpoint:coverCp,
        createdAt:job.createdAt,updatedAt:job.updatedAt,
        recovery:{windowStartedAt:'2000-01-01T00:00:00.000Z',windowDeadline:'2000-01-01T00:10:00.000Z',nextCheckAt:null,exhausted:true,scope:'job' as const,observation:'no_response' as const,checks:3,manual:false,reason:'ไม่ได้รับภาพหน้าปกจาก Meta ภายในเวลารับผลที่กำหนด'},
        resolution:{kind:'result_deadline' as const,observation:'no_response' as const,providerOutcome:'unknown' as const,receiptId:'cover-deadline-'+coverReqId,at},
      };
      f.store.putRequest(baseReq);
      assert.equal(recovery.healResolvedDeadlineHolds(f.service),0);
      assert.equal(f.service.getJob(job.id).state,'BLOCKED');

      // Case C: scope:'account' or blockedCode stays BLOCKED even without cover.jpg
      rmSync(join(folder,'cover.jpg'),{force:true});
      f.store.putRequest({...baseReq,recovery:{...baseReq.recovery,scope:'account'}});
      assert.equal(recovery.healResolvedDeadlineHolds(f.service),0);
      assert.equal(f.service.getJob(job.id).state,'BLOCKED');

      const blockedCp={...coverCp,blockedCode:'META_SESSION'};
      writeFileSync(join(folder,'cover-checkpoint.json'),JSON.stringify(blockedCp));
      job.checkpoint=blockedCp;f.service.saveJob(job);
      f.store.putRequest({...baseReq,checkpoint:blockedCp});
      assert.equal(recovery.healResolvedDeadlineHolds(f.service),0);
      assert.equal(f.service.getJob(job.id).state,'BLOCKED');
    }finally{f.close();}
  }
});

test('P0 same-chat Turn 3 re-attached reference anchor + crash recovery with referenceIds, and P2 Smart Creator Voiceover + footwear framing diversity',async()=>{
  // 1) P2: resolveEffectiveVoiceDelivery uses Creator Voiceover on FASHION_FOOTWEAR & WEAR_FULL_LOOK when auto, while honoring explicit lip_sync/voiceover
  assert.equal(resolveEffectiveVoiceDelivery({voice_delivery:'auto'},'FASHION_FOOTWEAR','WEAR_FULL_LOOK'),'voiceover');
  assert.equal(resolveEffectiveVoiceDelivery({voice_delivery:'auto'},'FASHION_FOOTWEAR','HAND_HOLD_ONLY'),'voiceover');
  assert.equal(resolveEffectiveVoiceDelivery({voice_delivery:'auto'},'FASHION_FOOTWEAR','PRESENTER_DEMO'),'voiceover');
  assert.equal(resolveEffectiveVoiceDelivery({voice_delivery:'auto'},'FASHION_APPAREL_BAGS','WEAR_FULL_LOOK'),'voiceover');
  assert.equal(resolveEffectiveVoiceDelivery({voice_delivery:'auto'},'BEAUTY_CARE','PRESENTER_DEMO'),'lip_sync');
  assert.equal(resolveEffectiveVoiceDelivery({voice_delivery:'lip_sync'},'FASHION_FOOTWEAR','WEAR_FULL_LOOK'),'lip_sync');
  assert.equal(resolveEffectiveVoiceDelivery({voice_delivery:'lip_sync'},'FASHION_FOOTWEAR','FEET_CLOSEUP'),'voiceover');
  assert.equal(resolveEffectiveVoiceDelivery({voice_delivery:'voiceover'},'BEAUTY_CARE','PRESENTER_DEMO'),'voiceover');

  // 2) P2 + P0: Turn 3 video prompt anchors sanitized PRODUCT_NAME & re-attached Image #1/#2, enforces NO Lip-Sync Cutaway on footwear, and scrubs accidental lip-sync motion cues
  const studioAuto=defaultShopeePromptStudio();
  const footwearWithLipSyncLeak={
    ...plan,
    product_blueprint:{
      ...plan.product_blueprint,
      detected_category:'FASHION_FOOTWEAR',
      locked_presentation_mode:'WEAR_FULL_LOOK',
    },
    first_frame_plan:{
      ...plan.first_frame_plan,
      kinematic_bridge_to_video:'ขยับข้อเท้าเบาๆ พร้อมขยับปากพูดหน้ากล้องตั้งแต่ 0.0-2.0s',
    },
    video_plan:{
      thai_script:'ใครหารองเท้าแตะใส่เดินนุ่มไม่กัดเท้าต้องคู่นี้เลย ทรงสวยรับเท้าแมตช์ง่ายทุกชุด กดดูไซซ์ที่ถุงส้มมุมซ้ายล่างเลยนะ',
      voice_prosody_direction:'น้ำเสียงสดใส พูดหน้ากล้องพร้อมขยับปาก',
      video_generation_prompt:'0.0-2.0s นั่ง 3/4 เอียงข้อเท้าโชว์ทรง ห้ามสั่งขยับปากพูด Lip-sync -> 2.0-6.5s หมุนปลายเท้าโชว์จี้ชาร์ม without any lip-sync -> 6.5-10.0s ขยับปากพูดตามบท with lip-syncing and zero lip-sync zoom',
    },
  };
  const parsedFootwear=parseShopeePlan(JSON.stringify(footwearWithLipSyncLeak),'รองเท้าแตะชาร์มทอง ถุงส้มแท้',1,false,studioAuto.styles);
  assert.equal(parsedFootwear.kind,'valid',JSON.stringify(parsedFootwear));
  if(parsedFootwear.kind==='valid'){
    const mediaAuto=renderShopeeMedia(studioAuto,'รองเท้าแตะชาร์มทอง ถุงส้มแท้',1,parsedFootwear.plan);
    const [visualBeforeScript]=mediaAuto.video.split('บทพูดสำหรับเสียงเท่านั้น ห้ามแสดงเป็นกราฟิก: ');
    assert.match(visualBeforeScript??'',/- PRODUCT_NAME: "รองเท้าแตะชาร์มทอง"/u,'PRODUCT_NAME must retain balanced JSON quotes after stripping trailing UI words');
    assert.doesNotMatch(visualBeforeScript??'',/ถุงส้ม|ตะกร้า/u,'sanitized PRODUCT_NAME must not leak banned UI words into visual prompt');
    assert.match(visualBeforeScript??'',/ภาพแนบที่ 1 \(CHARACTER_REFERENCE/u);
    assert.match(visualBeforeScript??'',/ภาพแนบที่ 2 \(PRODUCT_REFERENCE/u);
    assert.match(visualBeforeScript??'',/Creator Voiceover — NO Lip-Sync Cutaway/u);
    assert.doesNotMatch(visualBeforeScript??'',/(?<!สั่ง)ขยับปากพูดตามบท|ขยับปากพูดหน้ากล้อง|พูดหน้ากล้องพร้อมขยับปาก|\blip-syncing\b/iu);
    assert.match(visualBeforeScript??'',/ห้ามสั่งขยับปากพูด Lip-sync/u,'negated Thai+English lip-sync guard must not be inverted');
    assert.match(visualBeforeScript??'',/without any lip-sync[\s\S]*zero lip-sync zoom/u,'negated English lip-sync guards must not be inverted');
    assert.match(visualBeforeScript??'',/ยิ้มธรรมชาติผ่อนคลายโดยไม่ขยับปากพูด/u);

    const mediaFallbackName=renderShopeeMedia(studioAuto,'ถุงส้ม',1,parsedFootwear.plan);
    assert.match(mediaFallbackName.video,/- PRODUCT_NAME: "สินค้าตามภาพ PRODUCT_REFERENCE"/u,'fully stripped title falls back to valid balanced JSON string');

    // No-face footwear mode (FEET_CLOSEUP / POV_LOOK_DOWN) preserves negated "ไร้ใบหน้า", strips negated sigh without leaving dangling "โดยไม่", and scrubs presenter mouth/smile cues
    const noFaceFootwear=parseShopeePlan(JSON.stringify({
      ...footwearWithLipSyncLeak,
      product_blueprint:{...footwearWithLipSyncLeak.product_blueprint,locked_presentation_mode:'POV_LOOK_DOWN'},
      first_frame_plan:{
        ...footwearWithLipSyncLeak.first_frame_plan,
        starting_pose_and_camera:'มุมก้มมองรองเท้าสวมจริงไร้ใบหน้า ห้ามแสดงใบหน้าตัวละคร',
      },
      video_plan:{
        ...footwearWithLipSyncLeak.video_plan,
        voice_prosody_direction:'เริ่มพูดคำแรกทันทีที่ 0.0s โดยไม่ถอนหายใจ เสียงเพื่อนสนิทป้ายยา ผู้รีวิวปิดปากยิ้มธรรมชาติ แล้วเงียบด้วยรอยยิ้มธรรมชาติ',
        video_generation_prompt:'Continuous 9:16 video 0.0-10.0s, POV_LOOK_DOWN with no face, Creator Voiceover with reviewer mouth closed in a natural relaxed smile, 6.5-10.0s hold clear hero angle, calm silent natural smile at the end',
      },
    }),'รองเท้าแตะชาร์มทอง',1,false,studioAuto.styles);
    assert.equal(noFaceFootwear.kind,'valid',JSON.stringify(noFaceFootwear));
    if(noFaceFootwear.kind==='valid'){
      const mediaNoFace=renderShopeeMedia(studioAuto,'รองเท้าแตะชาร์มทอง',1,noFaceFootwear.plan);
      assert.match(mediaNoFace.video,/มุมก้มมองรองเท้าสวมจริงไร้ใบหน้า ห้ามแสดงใบหน้าตัวละคร/u,'negated Thai no-face phrases must remain intact without truncating ใบหน้า');
      assert.match(mediaNoFace.video,/เริ่มพูดคำแรกทันทีที่ 0\.0s เสียงเพื่อนสนิทป้ายยา/u,'negated sigh phrase must not leave a dangling โดยไม่ before เสียงเพื่อนสนิทป้ายยา');
      assert.doesNotMatch(mediaNoFace.video,/โดยไม่\s+เสียงเพื่อนสนิท|โดยไม่\s+หรือสูดลม/u);
      assert.match(mediaNoFace.video,/ภาพแนบที่ 1 CHARACTER_REFERENCE \(โหมดไร้ใบหน้า: ห้ามแสดงใบหน้าในเฟรม\)/u);
      assert.match(mediaNoFace.video,/ใช้เสียงบรรยายนอกจอโดยไม่แสดงใบหน้า/u);
      const stepAB=mediaNoFace.video.split('### STEP A:')[1]??'';
      assert.match(stepAB,/POV_LOOK_DOWN with no face/u,'negated English no-face lock must remain intact');
      assert.doesNotMatch(stepAB,/ปิดปากยิ้มธรรมชาติ|เงียบด้วยรอยยิ้ม|mouth closed|relaxed smile|silent natural smile/iu,'no-face STEP A/STEP B must not instruct presenter mouth or smile');
    }

    // Explicit lip_sync operator override is still respected
    const studioExplicitLipSync=defaultShopeePromptStudio();
    studioExplicitLipSync.styles.voice_delivery='lip_sync';
    const mediaLipSync=renderShopeeMedia(studioExplicitLipSync,'รองเท้าแตะชาร์มทอง',1,parsedFootwear.plan);
    assert.match(mediaLipSync.video,/In-Frame Lip-Sync[\s\S]*พูดเองและขยับปาก/u);

    // Custom video template without {{PRODUCT_NAME}} still injects sanitized PRODUCT_NAME via extraFor('video')
    const studioCustomTpl=defaultShopeePromptStudio();
    studioCustomTpl.templates.video='STEP A\n{{FIRST_FRAME_PROMPT_FROM_JSON}}\nSTEP B\n{{VIDEO_PROMPT_FROM_JSON}}';
    validateShopeePromptStudio(serializeShopeePromptStudio(studioCustomTpl));
    const mediaCustomTpl=renderShopeeMedia(studioCustomTpl,'รองเท้าโลฟเฟอร์หนังนุ่ม',1,parsedFootwear.plan);
    assert.match(mediaCustomTpl.video,/ชื่อสินค้าอ้างอิง \(PRODUCT_NAME\): "รองเท้าโลฟเฟอร์หนังนุ่ม"/u);
  }

  // Non-footwear upper-body PRESENTER_DEMO with auto voice_delivery still allows In-Frame Lip-Sync
  const beautyPresenterPlan=parseShopeePlan(JSON.stringify({
    ...plan,
    product_blueprint:{...plan.product_blueprint,detected_category:'BEAUTY_CARE',is_fashion_item:false,locked_presentation_mode:'PRESENTER_DEMO'},
    caption_raw:'เซรั่มบำรุงผิวหน้าเนื้อบางเบาซึมไวช่วยให้ผิวชุ่มชื้นอิ่มน้ำแต่งหน้าติดทนตลอดวันเหมาะกับทุกสภาพผิว #ของฮิตแอปส้ม #ShopeeVideoTH #สกินแคร์ #รีวิวบิวตี้',
  }),'เซรั่มไฮยา',1,false,studioAuto.styles);
  assert.equal(beautyPresenterPlan.kind,'valid',JSON.stringify(beautyPresenterPlan));
  if(beautyPresenterPlan.kind==='valid'){
    const beautyMedia=renderShopeeMedia(studioAuto,'เซรั่มไฮยา',1,beautyPresenterPlan.plan);
    assert.match(beautyMedia.video,/In-Frame Lip-Sync[\s\S]*พูดเองและขยับปาก/u);
  }

  // 3) P2: Footwear / small-detail VARIATION_SEED rotates across HAND_HOLD_ONLY, FEET_CLOSEUP, POV_LOOK_DOWN, and WEAR_FULL_LOOK when presence/demo are auto
  const framingHints=[1,2,3,4].map(idx=>JSON.parse(shopeePromptInputs(studioAuto,'รองเท้าแตะมินิมอล',idx).VARIATION_SEED).footwearOrDetailFraming as string);
  assert.equal(framingHints.some(h=>h.startsWith('HAND_HOLD_ONLY')),true);
  assert.equal(framingHints.some(h=>h.startsWith('FEET_CLOSEUP')),true);
  assert.equal(framingHints.some(h=>h.startsWith('POV_LOOK_DOWN')),true);
  assert.equal(framingHints.filter(h=>h.startsWith('WEAR_FULL_LOOK')).length,1,'only 1 of 4 seeds uses wide WEAR_FULL_LOOK');

  const studioLockedPresenter=defaultShopeePromptStudio();
  studioLockedPresenter.styles.presence_mode='presenter';
  assert.equal('footwearOrDetailFraming' in JSON.parse(shopeePromptInputs(studioLockedPresenter,'รองเท้าแตะมินิมอล',1).VARIATION_SEED),false);

  // P53 untouched default planning & video templates auto-upgrade cleanly while custom templates remain preserved
  const p53SavedRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{},
    customNote:'',
    templates:{
      planning:'# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\nPRODUCT_NAME: {{PRODUCT_NAME}}\n{{USER_DIRECTIVES}}\n{{VARIATION_SEED}}\n{{CUSTOM_NOTE}}\n  "caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
      cover:SHOPEE_DEFAULT_TEMPLATES.cover,
      video:'# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\n- CHARACTER_REFERENCE: ยึดตัวละครคนเดิม\n{{FIRST_FRAME_PROMPT_FROM_JSON}}\n{{VIDEO_PROMPT_FROM_JSON}}\n→ Return ONLY the Final ~10s 9:16 Video with Clean Expressive Thai Audio',
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p53SavedRaw),true);
  assert.deepEqual(parseShopeePromptStudio(p53SavedRaw).templates,SHOPEE_DEFAULT_TEMPLATES);

  const p54InitialDraftRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{},
    customNote:'',
    templates:{
      planning:'# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\nPRODUCT_NAME: {{PRODUCT_NAME}}\n{{USER_DIRECTIVES}}\n{{VARIATION_SEED}}\n{{CUSTOM_NOTE}}\nSmart Creator Voiceover — ผู้รีวิวปิดปากยิ้มผ่อนคลายธรรมชาติ ห้ามสั่งขยับปากพูด Lip-sync เด็ดขาด)** เพื่อไม่ให้โมเดลซูมเจาะครึ่งตัวบน\n  "caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
      cover:SHOPEE_DEFAULT_TEMPLATES.cover,
      video:SHOPEE_DEFAULT_TEMPLATES.video,
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p54InitialDraftRaw),true);
  assert.deepEqual(parseShopeePromptStudio(p54InitialDraftRaw).templates,SHOPEE_DEFAULT_TEMPLATES);

  // 4) P0 crash-recovery: Turn 3 same-chat UGC continuation with hydrated referenceIds promotes to DEFERRED without pausing batch, while malformed/cover referenceIds are rejected
  const f=contentFixture();
  try{
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    for(const {id,revision,updatedAt,...channel} of f.store.channels())f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id});
    const ch=f.store.channels()[0]!;
    f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
    const batch=startDaily(f.service,'p0-turn3-refids-recovery',new Date().toISOString(),['1:1','1:2'],[ch.id]);
    const prodRecovery=new ProductionRecovery(f.store,f.repos);
    const [jValid,jBadCover]=batch.jobs;
    for(const j of [jValid!,jBadCover!]){j.product.productAssetId=product.id;f.service.saveJob(j);prodRecovery.admit(j);}
    const refs=[
      {id:presenter.id,path:presenter.path,role:'presenter',sha256:presenter.sha256},
      {id:product.id,path:product.path,role:'product',sha256:product.sha256},
    ];
    const cpValidSql={
      jobId:jValid!.id,requestId:'req-turn3-refs',stage:'ugc' as const,prompt:'turn3-with-refs',
      parentRequestId:'parent-cover-1',videoOnly:true,conversationUrl:'https://www.meta.ai/prompt/turn3-refs-chat',
      sendAttempted:true,references:refs,baseline:[],conversationBaseline:[],responseCount:2,
    };
    jValid!.stage='ugc';jValid!.state='SUBMITTING';jValid!.operationId='req-turn3-refs';
    jValid!.conversationUrl='https://www.meta.ai/prompt/turn3-refs-chat';jValid!.studio!.shopeeParentRequestId='parent-cover-1';
    jValid!.checkpoint=cpValidSql;f.service.saveJob(jValid!);
    f.store.putRequest({
      id:'req-turn3-refs',jobId:jValid!.id,stage:'ugc',attempt:1,status:'SUBMITTING',
      promptHash:sha256('turn3-with-refs'),checkpoint:cpValidSql,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),
    });
    mkdirSync(f.service.outputPath(jValid!),{recursive:true});
    writeFileSync(join(f.service.outputPath(jValid!),'ugc-checkpoint.json'),JSON.stringify({...cpValidSql,referenceIds:['9001','9002'],identityBound:true}));

    // Cover stage must still reject unexpected referenceIds on disk
    const cpCoverSql={
      jobId:jBadCover!.id,requestId:'req-cover-bad-refs',stage:'cover' as const,prompt:'turn2-cover-bad',
      parentRequestId:'parent-plan-2',conversationUrl:'https://www.meta.ai/prompt/turn2-bad-chat',
      sendAttempted:true,references:refs,baseline:[],conversationBaseline:[],responseCount:1,
    };
    jBadCover!.stage='cover';jBadCover!.state='SUBMITTING';jBadCover!.operationId='req-cover-bad-refs';
    jBadCover!.conversationUrl='https://www.meta.ai/prompt/turn2-bad-chat';jBadCover!.studio!.shopeeParentRequestId='parent-plan-2';
    jBadCover!.checkpoint=cpCoverSql;f.service.saveJob(jBadCover!);
    f.store.putRequest({
      id:'req-cover-bad-refs',jobId:jBadCover!.id,stage:'cover',attempt:1,status:'SUBMITTING',
      promptHash:sha256('turn2-cover-bad'),checkpoint:cpCoverSql,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),
    });
    mkdirSync(f.service.outputPath(jBadCover!),{recursive:true});
    writeFileSync(join(f.service.outputPath(jBadCover!),'cover-checkpoint.json'),JSON.stringify({...cpCoverSql,referenceIds:['9001','9002'],identityBound:true}));

    f.service.recoverInterrupted();
    assert.equal(f.service.getJob(jValid!.id).state,'DEFERRED','Turn 3 continuation with 2 numeric referenceIds promotes cleanly to DEFERRED');
    assert.deepEqual(f.store.request('req-turn3-refs')?.checkpoint?.referenceIds,['9001','9002']);
    assert.equal(f.store.request('req-turn3-refs')?.checkpoint?.identityBound,true);
    assert.notEqual(f.service.getJob(jBadCover!.id).state,'DEFERRED','Cover continuation must not accept unexpected referenceIds');
    assert.equal(f.store.request('req-cover-bad-refs')?.checkpoint?.identityBound,undefined);
  }finally{f.close();}
});

test('P55 Shopee 3:4 profile grid cover prompt: centered horizontal safe-zone lockup, shopping-bag clearance, lower-footwear upper-garment stripping, Thai typo fix, and P54 auto-upgrade',()=>{
  const studio=defaultShopeePromptStudio();
  assert.doesNotThrow(()=>validateShopeePromptStudio(serializeShopeePromptStudio(studio)));

  // 1) sanitizeCoverLayoutHazards rewrites diagonal, upper-zone, and side-space layout instructions while preserving negated guards
  const bottleCoverPrompt='bold Thai headline เย็นนาน กันรั่ว in diagonal dynamic layout with supporting badge เปิดปุ่มเดียว พกง่าย in lower area';
  const yellowSneakerPrompt='bold Thai headline เบามาก เดินสบาย with white stroke in upper zone and small badge พื้นนุ่ม โปร่งสบาย at the side';
  const addaCoverPrompt='Thai headline ขาเพรียวทันตา and small badge ใส่สบายทั้งวัน in empty side space, no top-right text, เว้นมุมขวาบนโล่ง';
  assert.doesNotMatch(sanitizeCoverLayoutHazards(bottleCoverPrompt),/\bdiagonal dynamic layout\b/iu);
  assert.match(sanitizeCoverLayoutHazards(bottleCoverPrompt),/straight horizontal centered lockup well below the top quarter/u);
  assert.doesNotMatch(sanitizeCoverLayoutHazards(yellowSneakerPrompt),/\bin upper zone\b|\bat the side\b/iu);
  assert.match(sanitizeCoverLayoutHazards(yellowSneakerPrompt),/upper-middle safe zone leaving the top 25% ceiling and top-right icon corner completely empty[\s\S]*stacked directly centered below the main headline/u);
  const sanitizedAdda=sanitizeCoverLayoutHazards(fixShopeeCoverThaiCopy(addaCoverPrompt));
  assert.doesNotMatch(sanitizedAdda,/\bin empty side space\b|ขาเพรียว/u);
  assert.match(sanitizedAdda,/ขาเรียวทันตา[\s\S]*stacked directly centered below the main headline[\s\S]*no top-right text, เว้นมุมขวาบนโล่ง/u);

  // 2) Lower-footwear modes strip upper-body shirt/vest/blouse leaks while keeping bottom garments & keeping full outfits for presenter modes
  assert.equal(stripUpperBodyForLowerFootwearMode('natural human scale, white top and deep denim straight jeans in high contrast'),'natural human scale, deep denim straight jeans in high contrast');
  assert.equal(stripUpperBodyForLowerFootwearMode('ใส่เสื้อโปโลผ้านิตสีชมพู คู่กับกางเกงยีนส์ขายาวสีเข้ม'),'กางเกงยีนส์ขายาวสีเข้ม');
  assert.match(stripUpperBodyForLowerFootwearMode('keeping top-right shopping bag icon zone empty, no upper-body shirt, vest, blouse, chin or upside-down hair'),/no upper-body shirt, vest, blouse, chin or upside-down hair/u);

  const povPlanResult=parseShopeePlan(JSON.stringify({
    ...plan,
    product_blueprint:{
      ...plan.product_blueprint,
      locked_presentation_mode:'POV_LOOK_DOWN',
      color_contrast_and_scale_lock:'สวมเสื้อกั๊กผ้านิตคู่กับกางเกงยีนส์ขายาวสีเข้ม ล็อกสัดส่วนสมจริง',
    },
    cover_plan:{
      cover_headline_th:'ขาเพรียวทันตา',
      cover_badge_or_subtext_th:'ใส่สบายทั้งวัน',
      cover_generation_prompt:'Single continuous full-frame smartphone lens shot, POV_LOOK_DOWN, reviewer wearing white top and deep denim straight jeans, bold Thai headline ขาเพรียวทันตา with stroke in upper zone and small badge ใส่สบายทั้งวัน in empty side space',
    },
    first_frame_plan:{
      ...plan.first_frame_plan,
      starting_pose_and_camera:'POV_LOOK_DOWN ไร้ใบหน้า wearing brown vest and dark denim shorts',
      first_frame_generation_prompt:'Single-pass 9:16 smartphone frame, burgundy knit polo top and cream long pants',
    },
  }),'รองเท้าผ้าใบแฟชั่น',1,false,studio.styles);
  assert.equal(povPlanResult.kind,'valid',JSON.stringify(povPlanResult));
  if(povPlanResult.kind==='valid'){
    assert.equal(povPlanResult.plan.cover_plan.cover_headline_th,'ขาเรียวทันตา');
    assert.match(povPlanResult.plan.product_blueprint.color_contrast_and_scale_lock??'',/กางเกงยีนส์ขายาวสีเข้ม/u);
    assert.doesNotMatch(povPlanResult.plan.product_blueprint.color_contrast_and_scale_lock??'',/เสื้อกั๊ก/u);
    const povMedia=renderShopeeMedia(studio,'รองเท้าผ้าใบแฟชั่น',1,povPlanResult.plan);
    assert.doesNotMatch(povMedia.cover,/white top|เสื้อกั๊ก|in upper zone|in empty side space|ขาเพรียว/iu);
    assert.match(povMedia.cover,/โซนถุงช้อปปิ้งมุมขวาบน[\s\S]*deep denim straight jeans[\s\S]*\nล็อกคอนทราสต์สีชุด-ฉากและสัดส่วนสินค้า: กางเกงยีนส์ขายาวสีเข้ม/u);
    assert.match(povMedia.video,/cream long pants[\s\S]*dark denim shorts/u);
    assert.doesNotMatch(povMedia.video,/burgundy knit polo top|brown vest/iu);
  }

  const presenterPlanResult=parseShopeePlan(JSON.stringify({
    ...plan,
    product_blueprint:{
      ...plan.product_blueprint,
      detected_category:'BEAUTY_CARE',
      is_fashion_item:false,
      locked_presentation_mode:'PRESENTER_DEMO',
      color_contrast_and_scale_lock:'เสื้อเชิ้ตสีฟ้าอ่อนคู่กับกางเกงยีนส์ขายาวสีเข้ม',
    },
    cover_plan:{
      cover_headline_th:'คุ้มมาก ต้องมี',
      cover_badge_or_subtext_th:'พกง่าย',
      cover_generation_prompt:'Single continuous full-frame smartphone lens shot, presenter wearing white inner top and blue jeans holding bottle',
    },
    caption_raw:'กระบอกน้ำสแตนเลสเก็บความเย็นได้ยาวนานพกพาสะดวกเปิดใช้งานง่ายด้วยมือเดียวเหมาะกับทุกวัน #ของฮิตแอปส้ม #ShopeeVideoTH #กระบอกน้ำ #ของใช้',
  }),'กระบอกน้ำเก็บความเย็น',1,false,studio.styles);
  assert.equal(presenterPlanResult.kind,'valid',JSON.stringify(presenterPlanResult));
  if(presenterPlanResult.kind==='valid'){
    const presenterMedia=renderShopeeMedia(studio,'กระบอกน้ำเก็บความเย็น',1,presenterPlanResult.plan);
    assert.match(presenterMedia.cover,/white inner top and blue jeans[\s\S]*เสื้อเชิ้ตสีฟ้าอ่อนคู่กับกางเกงยีนส์ขายาวสีเข้ม/u);
  }

  // 3) VARIATION_SEED coverLayout never emits old upper/diagonal hazards
  for(let idx=1;idx<=10;idx++){
    const coverLayout=JSON.parse(shopeePromptInputs(studio,'รองเท้าแตะสุขภาพ',idx).VARIATION_SEED).coverLayout as string;
    assert.doesNotMatch(coverLayout,/พาดหัวเด่นโซนบน|พาดหัวเฉียงไดนามิก/u);
  }

  // 4) Saved P54 default planning & cover templates auto-upgrade cleanly while operator-customized templates stay preserved
  const p54SavedRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{},
    customNote:'',
    templates:{
      planning:'# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\nPRODUCT_NAME: {{PRODUCT_NAME}}\n{{USER_DIRECTIVES}}\n{{VARIATION_SEED}}\n{{CUSTOM_NOTE}}\nSmart Creator Voiceover\n  "caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
      cover:'# ROLE: Shopee Video Thumbnail & Graphic Cover Artist\nคงโลโก้แบรนด์และตัวอักษรที่มีอยู่จริงบนตัวสินค้า\nเว้นขอบบนสุด 14% และขอบล่างสุด 14%\n### COVER ARTWORK & GRAPHIC SPECIFICATION\n{{COVER_PROMPT_FROM_JSON}}',
      video:SHOPEE_DEFAULT_TEMPLATES.video,
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p54SavedRaw),true);
  assert.deepEqual(parseShopeePromptStudio(p54SavedRaw).templates,SHOPEE_DEFAULT_TEMPLATES);

  const p55CustomRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{},
    customNote:'',
    templates:{
      ...SHOPEE_DEFAULT_TEMPLATES,
      cover:`${SHOPEE_DEFAULT_TEMPLATES.cover}\n# CUSTOM_COVER_RULE`,
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p55CustomRaw),false);
  assert.match(parseShopeePromptStudio(p55CustomRaw).templates.cover,/# CUSTOM_COVER_RULE$/);
});

test('P56 unified Cover+Video JSON schema, 9 category presets, 7 color palettes, per-element cover/video switches, Full-Auto helpers, and P55 template auto-upgrade',()=>{
  // 1) All 9 category presets & 7 product-aware color palettes exist and default studio passes strict budget validation
  assert.equal(SHOPEE_FX_PRESETS.length,9);
  assert.equal(SHOPEE_COLOR_PALETTES.length,7);
  assert.equal(SHOPEE_COVER_ELEMENTS.length,2);
  const studio=defaultShopeePromptStudio();
  assert.equal(isFullAutoStudioStyles(studio.styles),true);
  assert.equal(isCustomStudioMode(studio.styles),false);
  assert.doesNotThrow(()=>validateShopeePromptStudio(serializeShopeePromptStudio(studio)));
  const longSampleStudio=serializeShopeePromptStudio(studio);
  assert.ok(longSampleStudio.length<60000);

  // Full Auto preserves 1-click effect switches & cover skip/clean unless resetEffects=true
  const modifiedAuto=applyFullAutoStudioStyles({
    ...studio.styles,
    studio_mode:'custom',
    video_fx_preset:'tech_spec',
    color_palette:'cyber_slate',
    cover_richness:'skip',
    cover_fx_headline:'off',
    video_fx_stickers:'off',
  },{resetEffects:false});
  assert.equal(isFullAutoStudioStyles(modifiedAuto),true);
  assert.equal(modifiedAuto.video_fx_preset,'auto');
  assert.equal(modifiedAuto.color_palette,'auto');
  assert.equal(modifiedAuto.cover_richness,'skip');
  assert.equal(modifiedAuto.cover_fx_headline,'off');
  assert.equal(modifiedAuto.video_fx_stickers,'off');

  const fullyReset=applyFullAutoStudioStyles(modifiedAuto,{resetEffects:true});
  assert.equal(fullyReset.cover_richness,'auto');
  assert.equal(fullyReset.cover_fx_headline,'auto');
  assert.equal(fullyReset.video_fx_stickers,'auto');

  const cleanLegacyAuto=applyFullAutoStudioStyles({
    ...studio.styles,
    studio_mode:'custom',
    video_fx_preset:'clean_raw_ugc',
    video_graphic_fx:'auto',
  },{resetEffects:false});
  assert.equal(cleanLegacyAuto.studio_mode,'auto');
  assert.equal(cleanLegacyAuto.video_fx_preset,'auto');
  assert.equal(cleanLegacyAuto.video_graphic_fx,'off');

  // 2) Auto color palette matches dominant product color / category & protects against orange #EE4D2D leakage
  assert.equal(resolveShopeeColorPalette({},'HOME_LIVING','สีขาวครีมเบจ',null,'แก้วเก็บความเย็นสีขาวครีม').resolvedId,'espresso_cream');
  assert.equal(resolveShopeeColorPalette({},'FASHION_FOOTWEAR','สีดำด้าน',null,'รองเท้าดำ').resolvedId,'warm_ivory');
  assert.equal(resolveShopeeColorPalette({},'BEAUTY_CARE','สีชมพูโรสโกลด์',null,'ลิปชมพู').resolvedId,'berry_soft');
  assert.equal(resolveShopeeColorPalette({},'FOOD_CONSUMABLE','สีเขียวมัทฉะ',null,'ผงมัทฉะแท้').resolvedId,'sage_fresh');
  assert.equal(resolveShopeeColorPalette({},'GADGET_TECH','สีเงินไทเทเนียม',null,'พาวเวอร์แบงค์').resolvedId,'cyber_slate');
  assert.equal(resolveShopeeColorPalette({},'GENERAL','ลายหลากสีพาสเทล',null,'พรมหลากสี').resolvedId,'contrast_lock');
  for(const p of SHOPEE_COLOR_PALETTES){
    assert.notEqual(p.accentHex.toUpperCase(),'#EE4D2D');
  }

  // 3) P1..P6 and C1..C6 enum normalization + backward compatibility in parseShopeePlan
  const p56PlanPayload={
    ...plan,
    product_blueprint:{
      ...plan.product_blueprint,
      detected_category:'GADGET_TECH',
      is_fashion_item:false,
      dominant_product_color:'สีเงินไทเทเนียมเมทัลลิก',
      recommended_color_palette:'C5',
      color_contrast_and_scale_lock:'เสื้อเชิ้ตสีดำคู่กางเกงสแลคสีเข้ม สัดส่วนสมจริง',
    },
    cover_plan:{
      cover_preset_style:'P5_TECH_SPEC',
      cover_color_palette:'c5_cyber_slate',
      cover_headline_th:'ชาร์จไว เต็มจริง',
      cover_badge_or_subtext_th:'พกขึ้นเครื่องได้',
      cover_generation_prompt:'Single continuous full-frame smartphone lens shot, presenter wearing black shirt and dark trousers holding silver power bank with Thai headline',
    },
    creative_fx_plan:{
      recommended_preset:'P5',
      color_palette:'C5_CYBER_SLATE',
      visual_shimmer_fx:null,
      handwritten_doodles:'เส้นชี้พอร์ต Type-C',
      icons_and_stickers:'ไอคอนแบตเตอรี่และวัตต์',
      scene_short_text_beats:['0.5-2.8s: ชาร์จเร็วมาก'],
      negative_space_placement_lock:'วางโซนบนและข้างไม่ทับสินค้า',
    },
    caption_raw:'พาวเวอร์แบงค์ไร้สายตัวบางเบาพกพาง่าย ชาร์จไวทันใจสายเดินทางต้องมีติดกระเป๋า #ของฮิตแอปส้ม #ShopeeVideoTH #พาวเวอร์แบงค์ #แกดเจ็ต',
  };
  const parsedP56=parseShopeePlan(JSON.stringify(p56PlanPayload),'พาวเวอร์แบงค์ไร้สาย',1,false,studio.styles);
  assert.equal(parsedP56.kind,'valid',JSON.stringify(parsedP56));
  if(parsedP56.kind==='valid'){
    assert.equal(parsedP56.plan.product_blueprint.recommended_color_palette,'cyber_slate');
    assert.equal(parsedP56.plan.cover_plan.cover_preset_style,'tech_spec');
    assert.equal(parsedP56.plan.cover_plan.cover_color_palette,'cyber_slate');
    assert.equal(parsedP56.plan.creative_fx_plan.recommended_preset,'tech_spec');
    assert.equal(parsedP56.plan.creative_fx_plan.color_palette,'cyber_slate');

    // Render Turn 2 & Turn 3 include resolved C5 palette & Shopee 9:16 Feed Safe Slots
    const renderedAuto=renderShopeeMedia(studio,'พาวเวอร์แบงค์ไร้สาย',1,parsedP56.plan);
    assert.match(renderedAuto.cover,/C5 Cyber Slate/);
    assert.match(renderedAuto.video,/C5 Cyber Slate/);
    assert.match(renderedAuto.video,/Shopee Video 9:16 Feed Safe Slots: เว้นขอบบน 12% ขอบขวา 18% และโซนอินเทอร์เฟซด้านล่าง 26%/);
  }

  // 4) Per-element Cover switches (cover_fx_headline / cover_fx_badge) enforce null & prompt rules cleanly
  const headlineOffStyles={...studio.styles,cover_fx_headline:'off',cover_fx_badge:'on'};
  const parsedNoHeadline=parseShopeePlan(JSON.stringify(p56PlanPayload),'พาวเวอร์แบงค์ไร้สาย',1,false,headlineOffStyles);
  assert.equal(parsedNoHeadline.kind,'valid',JSON.stringify(parsedNoHeadline));
  if(parsedNoHeadline.kind==='valid'){
    assert.equal(parsedNoHeadline.plan.cover_plan.cover_headline_th,null);
    assert.equal(parsedNoHeadline.plan.cover_plan.cover_badge_or_subtext_th,'พกขึ้นเครื่องได้');
    const mediaNoHead=renderShopeeMedia({...studio,styles:headlineOffStyles},'พาวเวอร์แบงค์ไร้สาย',1,parsedNoHeadline.plan);
    assert.match(mediaNoHead.cover,/กติกาห้ามพาดหัวหลักบนปก/);
    assert.match(mediaNoHead.cover,/พกขึ้นเครื่องได้/);
  }

  const bothCoverOffStyles={...studio.styles,cover_fx_headline:'off',cover_fx_badge:'off'};
  const coverBothOffCfg=resolveShopeeCoverConfig(bothCoverOffStyles,'FASHION_FOOTWEAR');
  assert.equal(coverBothOffCfg.cleanPhotoOnly,true);
  const parsedCleanCover=parseShopeePlan(JSON.stringify(p56PlanPayload),'พาวเวอร์แบงค์ไร้สาย',1,false,bothCoverOffStyles);
  assert.equal(parsedCleanCover.kind,'valid');
  if(parsedCleanCover.kind==='valid'){
    assert.equal(parsedCleanCover.plan.cover_plan.cover_headline_th,null);
    assert.equal(parsedCleanCover.plan.cover_plan.cover_badge_or_subtext_th,null);
    assert.doesNotMatch(parsedCleanCover.plan.cover_plan.cover_generation_prompt,/Thai headline/i);
    const mediaCleanCover=renderShopeeMedia({...studio,styles:bothCoverOffStyles},'พาวเวอร์แบงค์ไร้สาย',1,parsedCleanCover.plan);
    assert.match(mediaCleanCover.cover,/ปกคลีนธรรมชาติ/);
  }

  // 5) Truthful summary when pop_stickers_text has stickers OFF and scene_text ON
  const stickersOffPopSummary=describeShopeeActiveFxSummary(
    resolveShopeeCreativeFxConfig({...studio.styles,video_fx_preset:'pop_stickers_text',video_fx_stickers:'off',video_scene_text:'on'}),
  );
  assert.doesNotMatch(stickersOffPopSummary.stageTitle,/สติ๊กเกอร์/);
  assert.match(stickersOffPopSummary.stageTitle,/กำหนดเอง/);

  // 6) P55 untouched default templates auto-upgrade cleanly to P56 while operator-customized P56 templates stay intact
  const p55SavedRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{color_palette:'warm_ivory'},
    customNote:'',
    templates:{
      planning:'# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\nPRODUCT_NAME: {{PRODUCT_NAME}}\nโซนถุงช้อปปิ้งมุมขวาบน\nSmart Creator Voiceover\n  "caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
      cover:'# ROLE: Shopee Video Thumbnail & Graphic Cover Artist\nคงโลโก้แบรนด์และตัวอักษรที่มีอยู่จริงบนตัวสินค้า\nโซนถุงช้อปปิ้งมุมขวาบน\n### COVER ARTWORK & GRAPHIC SPECIFICATION\n{{COVER_PROMPT_FROM_JSON}}',
      video:'# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\nภาพแนบที่ 1 (CHARACTER_REFERENCE\n{{FIRST_FRAME_PROMPT_FROM_JSON}}\n{{VIDEO_PROMPT_FROM_JSON}}\n→ Return ONLY the Final ~10s 9:16 Video with Clean Expressive Thai Audio',
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p55SavedRaw),true);
  const upgradedFromP55=parseShopeePromptStudio(p55SavedRaw);
  assert.deepEqual(upgradedFromP55.templates,SHOPEE_DEFAULT_TEMPLATES);
  assert.equal(upgradedFromP55.styles.color_palette,'warm_ivory');
  assert.doesNotThrow(()=>validateShopeePromptStudio(serializeShopeePromptStudio(upgradedFromP55)));

  // 7) Regression checks: Thai/English color-word boundaries (ขนม/overcoat/printer), price_badge_mode suppression under clean/skip cover, and clean cover headline scrubbing
  assert.equal(resolveShopeeColorPalette({},'FOOD_CONSUMABLE',null,null,'ขนมกรอบรสช็อกโกแลต').resolvedId,'sage_fresh');
  assert.equal(resolveShopeeColorPalette({},'FASHION_APPAREL_BAGS',null,null,'Black Overcoat แขนยาว').resolvedId,'warm_ivory');
  assert.equal(resolveShopeeColorPalette({},'GADGET_TECH',null,null,'Thermal Printer สีดำ').resolvedId,'warm_ivory');

  const cleanCoverWithPrice=defaultShopeePromptStudio();
  cleanCoverWithPrice.styles.cover_richness='clean';
  cleanCoverWithPrice.styles.price_badge_mode='title_only';
  assert.doesNotMatch(shopeePromptInputs(cleanCoverWithPrice,'รองเท้า 199 บาท',1).USER_DIRECTIVES,/ป้ายราคา/);
  cleanCoverWithPrice.styles.cover_richness='skip';
  assert.doesNotMatch(shopeePromptInputs(cleanCoverWithPrice,'รองเท้า 199 บาท',1).USER_DIRECTIVES,/ป้ายราคา/);

  if(parsedP56.kind==='valid'){
    const cleanCoverStudio=defaultShopeePromptStudio();
    cleanCoverStudio.styles.cover_richness='clean';
    const cleanCoverMedia=renderShopeeMedia(cleanCoverStudio,'พาวเวอร์แบงค์ไร้สาย',1,{
      ...parsedP56.plan,
      cover_plan:{
        cover_preset_style:'tech_spec',
        cover_color_palette:'cyber_slate',
        cover_headline_th:null,
        cover_badge_or_subtext_th:null,
        cover_generation_prompt:'Single continuous full-frame smartphone lens shot, presenter holding power bank with Thai headline ชาร์จไว',
      },
    });
    assert.doesNotMatch(cleanCoverMedia.cover,/with Thai headline ชาร์จไว/i);
  }
});

test('P58 Shopee 3-turn result deadline with response_in_progress or no_cover closes expired attempt and retries in a new chat',async()=>{
  const pythonPath=process.env.P41_TEST_PYTHON??['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p));
  assert.ok(pythonPath,'Python executable required for P58 deadline new-chat retry test');

  for(const scenario of [
    {stage:'cover' as const,obs:'response_in_progress' as const,reason:'ยังไม่พบรูปในคำตอบของ Meta'},
    {stage:'cover' as const,obs:'no_cover' as const,reason:'ยังไม่พบรูปในคำตอบของ Meta'},
    {stage:'analysis' as const,obs:'response_in_progress' as const,reason:'ข้อความจาก Meta ยังสร้างอยู่ ยังไม่นิ่ง หรือยังไม่มีสัญญาณว่าเสร็จ'},
  ]){
    const f=contentFixture();
    try{
      const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
      const q=new AndroidQueue(f.store),pol=q.policy();
      q.putDevice(0,{serial:'P58_PHONE',name:'Fixture phone',systemPort:8240,paused:false});
      q.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:false});
      for(const [idx,{id,revision,updatedAt,...channel}] of f.store.channels().entries()){
        f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id,deviceId:'P58_PHONE',publishingAccountId:'p58-acc-'+idx});
        const upd=f.store.channel(id)!;
        q.putBinding(0,{channelId:id,channelRevision:upd.revision,serial:'P58_PHONE',accountId:upd.publishingAccountId!,order:idx+1,enabled:true,paused:false});
        setChannelControl(f.store,id,channelControl(f.store,id).revision,'ACTIVE');
      }
      const ch=f.store.channels()[0]!;
      f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
      f.store.putSettings({...f.service.settings(),pythonPath});
      const recovery=new ProductionRecovery(f.store,f.repos);
      recovery.setPolicy(recovery.status().policy.revision,{maxRetries:3,failureLimit:3},'p58-policy');
      mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
      const batch=startDaily(f.service,`p58-${scenario.stage}-${scenario.obs}`,new Date().toISOString(),['1:1'],[ch.id]);
      const job1=batch.jobs[0]!;job1.product.productAssetId=product.id;f.service.saveJob(job1);

      const validCover=join(f.root,'valid-cover-p58.png'),video=join(f.root,'valid-video-p58.mp4');
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=green:s=540x960','-frames:v','1',validCover],{windowsHide:true});
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});

      const oldChatUrl=`https://www.meta.ai/prompt/p58-wedged-${scenario.stage}-${scenario.obs}`;
      const calls:Parameters<MetaRunner>[0][]=[];
      const runner:MetaRunner=async(command,event)=>{
        calls.push(command);
        const rev=f.service.getJob(command.jobId).revision;
        const chatUrl=rev===1?oldChatUrl:(command.conversationUrl??`https://www.meta.ai/prompt/p58-fresh-${command.jobId}`);
        const checkpoint={
          ...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,
          conversationUrl:chatUrl,prompt:command.prompt,
          sendAttempted:true,identityBound:true,submittedAt:Date.now()/1000,
        };
        event({type:'submitting',checkpoint});
        if(rev===1&&command.stage===scenario.stage){
          writeFileSync(join(command.output,`${scenario.stage}-checkpoint.json`),JSON.stringify(checkpoint));
          writeFileSync(join(command.output,`${scenario.stage}-last-wait.json`),JSON.stringify({gate:scenario.reason,counts:{userMessages:2,assistantMessages:2,videos:0},url:chatUrl,at:Date.now()/1000}));
          const res={type:'waiting' as const,checkpoint,reason:scenario.reason,observation:scenario.obs};
          event(res);return res;
        }
        if(command.stage==='analysis'){
          const textPath=join(command.output,'response.txt');
          writeFileSync(textPath,JSON.stringify(plan));
          const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
          event(res);return res;
        }
        if(command.stage==='cover'){
          const downloadedPath=join(command.output,'cover.png');
          copyFileSync(validCover,downloadedPath);
          const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
          event(res);return res;
        }
        const downloadedPath=join(command.output,'video.mp4');
        copyFileSync(video,downloadedPath);
        const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
        event(res);return res;
      };

      const coordinator=new ContentCoordinator(f.service,runner);
      try{
        for(let i=0;i<4&&f.service.getJob(job1.id).stage!==scenario.stage;i++)await coordinator.tick(true);
        if(f.service.getJob(job1.id).state!=='DEFERRED')await coordinator.tick(true);
        const deferred=f.service.getJob(job1.id);
        assert.equal(deferred.state,'DEFERRED');
        const activeReq=f.store.request(deferred.operationId!)!;
        // Before 10-minute deadline expires, response_in_progress / no_cover must NOT close early
        assert.equal(shopeeTurnDeadline(deferred,activeReq),null);

        // Safety fence: if a .partial file is sitting on disk at deadline, do not close or retry
        activeReq.recovery={
          ...activeReq.recovery!,windowStartedAt:'2000-01-01T00:00:00.000Z',
          windowDeadline:'2000-01-01T00:10:00.000Z',checks:30,exhausted:true,observation:scenario.obs,reason:scenario.reason,nextCheckAt:null,
        };
        f.store.putRequest(activeReq);
        const partialPath=join(f.service.outputPath(deferred),'cover.partial');
        writeFileSync(partialPath,'partial');
        await coordinator.tick(true);
        assert.equal(f.store.request(activeReq.id)!.status,'WAITING','partial file on disk must block deadline closure');
        assert.equal(recovery.chain(job1.id)?.retriesUsed,0);
        rmSync(partialPath,{force:true});

        // Once clean and past the 10-minute deadline, tick closes attempt as unknown and reserves retry 1/3 in a new chat
        await coordinator.tick(true);
        const closedOrig=f.service.getJob(job1.id);
        const closedReq=f.store.request(activeReq.id)!;
        assert.equal(closedReq.status,'FAILED',`${scenario.stage}/${scenario.obs} deadline should close request as FAILED`);
        assert.equal(closedReq.resolution?.kind,'result_deadline');
        assert.equal(closedReq.resolution?.providerOutcome,'unknown');
        assert.equal(String(closedReq.resolution?.observation),scenario.obs);
        assert.equal(closedOrig.state,'NEEDS_FIX',`${scenario.stage}/${scenario.obs} deadline must NOT continue in wedged chat`);
        assert.equal(confirmedShopeeTurnDeadline(f.store,{...closedOrig,operationId:activeReq.id}),true);
        assert.equal(f.service.unresolved({...closedOrig,operationId:activeReq.id}),false);
        assert.equal(calls.some(c=>c.jobId===job1.id&&c.stage==='ugc'),false,'must never send Turn 3 into the wedged chat after deadline');

        const chainAfterDeadline=recovery.chain(job1.id)!;
        assert.equal(chainAfterDeadline.retriesUsed,1);
        assert.equal(chainAfterDeadline.maxRetries,3);
        assert.notEqual(chainAfterDeadline.activeJobId,job1.id);

        // Drive revision 2 in a brand-new chat to APPROVED
        for(let i=0;i<8&&f.store.jobs(batch.id).every(j=>j.state!=='APPROVED');i++)await coordinator.tick(true);
        const rev2=f.store.jobs(batch.id).find(j=>j.revision===2)!;
        assert.ok(rev2,'revision 2 should be created for new-chat retry');
        assert.equal(rev2.state,'APPROVED',rev2.error??undefined);
        const rev2Calls=calls.filter(c=>c.jobId===rev2.id);
        assert.deepEqual(rev2Calls.map(c=>c.stage),['analysis','cover','ugc']);
        assert.equal(rev2Calls[0]!.conversationUrl,null,'Turn 1 of retry must start a new conversation');
        assert.equal(rev2Calls[0]!.excludedConversationUrls?.includes(oldChatUrl),true,'old wedged chat URL must be excluded');
      }finally{await coordinator.stop();}
    }finally{f.close();}
  }
});

test('P61 HAND_HOLD_ONLY no-face hardening, P59->P61 upgrade, revision retry rotation, and no-face retry fallback',async()=>{
  // 1) HAND_HOLD_ONLY is no-face: voiceover off-camera + face prohibition in renderShopeeMedia
  const studioAuto=defaultShopeePromptStudio();
  assert.equal(resolveEffectiveVoiceDelivery({},'FASHION_FOOTWEAR','HAND_HOLD_ONLY'),'voiceover');
  const handPlanResult=parseShopeePlan(JSON.stringify({
    ...plan,
    product_blueprint:{...plan.product_blueprint,locked_presentation_mode:'HAND_HOLD_ONLY'},
    first_frame_plan:{...plan.first_frame_plan,first_frame_generation_prompt:'Full-frame photo of hands holding cream shoes, presenter smiling face visible'},
  }),'รองเท้า',1,false,studioAuto.styles);
  assert.equal(handPlanResult.kind,'valid',JSON.stringify(handPlanResult));
  if(handPlanResult.kind==='valid'){
    const media=renderShopeeMedia(studioAuto,'รองเท้า',1,handPlanResult.plan);
    assert.match(media.cover,/โหมดไร้ใบหน้า|no face/u);
    assert.match(media.video,/โหมดไร้ใบหน้า: ห้ามแสดงใบหน้าในเฟรม/u);
    assert.match(media.video,/ใช้เสียงบรรยายนอกจอ/u);
    assert.doesNotMatch(media.video,/smiling face visible/i);
  }

  // 2) Untouched P59 templates referencing HAND_HOLD_ONLY as presenter face mode auto-upgrade to P61
  const p59SavedRaw=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:{color_palette:'warm_ivory'},
    customNote:'',
    templates:{
      planning:'# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\ndominant_product_color\nVARIATION_SEED.scriptArc\nVARIATION_SEED.spokenCta\nเห็นใบหน้าใน `WEAR_FULL_LOOK` / `PRESENTER_DEMO` / `HAND_HOLD_ONLY`\n  "caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
      cover:SHOPEE_DEFAULT_TEMPLATES.cover,
      video:'# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\nภาพแนบที่ 1 (CHARACTER_REFERENCE\nShopee Video Feed Safe Slots\nหากเป็นโหมดเห็นผู้รีวิว (`WEAR_FULL_LOOK`, `PRESENTER_DEMO`, `HAND_HOLD_ONLY`) ให้คงใบหน้าตรงตาม `CHARACTER_REFERENCE`\n→ Return ONLY the Final ~10s 9:16 Video with Clean Expressive Thai Audio',
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p59SavedRaw),true);
  const upgraded=parseShopeePromptStudio(p59SavedRaw);
  assert.deepEqual(upgraded.templates,SHOPEE_DEFAULT_TEMPLATES);

  // 3) Revision rotation keeps rev=1 baseline identical and rotates rev=2..4; requireNoFace bans presenter modes unless locked
  const r1=shopeePromptInputs(studioAuto,'รองเท้าแมรีเจน ชาร์มหัวใจ',3);
  const r1Explicit=(shopeePromptInputs as (s:typeof studioAuto,p:string,i:number,o?:{revision?:number;requireNoFace?:boolean})=>typeof r1)(studioAuto,'รองเท้าแมรีเจน ชาร์มหัวใจ',3,{revision:1,requireNoFace:false});
  assert.deepEqual(JSON.parse(r1.VARIATION_SEED),JSON.parse(r1Explicit.VARIATION_SEED));
  const r2=(shopeePromptInputs as (s:typeof studioAuto,p:string,i:number,o?:{revision?:number;requireNoFace?:boolean})=>typeof r1)(studioAuto,'รองเท้าแมรีเจน ชาร์มหัวใจ',3,{revision:2,requireNoFace:true});
  assert.notEqual(r2.VARIATION_SEED,r1.VARIATION_SEED,'retry revision must rotate variationSeed even with constant job index');
  const r2Seed=JSON.parse(r2.VARIATION_SEED) as {footwearOrDetailFraming?:string};
  assert.ok(r2Seed.footwearOrDetailFraming&&!r2Seed.footwearOrDetailFraming.startsWith('WEAR_FULL_LOOK'),'no-face retry must exclude WEAR_FULL_LOOK');
  assert.match(r2.USER_DIRECTIVES,/โหมดไร้ใบหน้า/u);

  const wearFullJson=JSON.stringify({...plan,product_blueprint:{...plan.product_blueprint,locked_presentation_mode:'WEAR_FULL_LOOK'}});
  const rejected=(parseShopeePlan as (raw:string,p:string,i:number,rep:boolean,st?:Record<string,string>,reqNoFace?:boolean)=>ReturnType<typeof parseShopeePlan>)(wearFullJson,'รองเท้า',3,false,studioAuto.styles,true);
  assert.equal(rejected.kind,'invalid','no-face retry must reject WEAR_FULL_LOOK on initial validation');
  const repaired=(parseShopeePlan as (raw:string,p:string,i:number,rep:boolean,st?:Record<string,string>,reqNoFace?:boolean)=>ReturnType<typeof parseShopeePlan>)(wearFullJson,'รองเท้า',3,true,studioAuto.styles,true);
  assert.equal(repaired.kind,'valid');
  if(repaired.kind==='valid')assert.equal(repaired.plan.product_blueprint.locked_presentation_mode,'HAND_HOLD_ONLY');

  // 4) prepareDirect enables rotation & requireNoFace when prior revision failed in cover/ugc
  const f=contentFixture();
  try{
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    const c=f.store.channels()[0]!;const {id,revision,updatedAt:_u,...channel}=c;
    f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id,productionPrompt:{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())}});
    const batch=startDaily(f.service,'p61-retry',new Date().toISOString(),['1:1'],[id]);
    const rev1=f.service.getJob(batch.jobs[0]!.id);
    rev1.product.productAssetId=product.id;rev1.stage='ugc';rev1.state='NEEDS_FIX';rev1.error='Meta refused face generation';f.service.saveJob(rev1);
    await prepareDirect(f.service,rev1).catch(()=>{});
    const seed1=rev1.studio!.variationSeed;
    const rev2=await f.service.newRevision(rev1.id,{expectedUpdatedAt:rev1.updatedAt,promptSource:'original',recoveryMode:'requeue',commandId:'p61-requeue-rot',commandHash:'p61-hash'});
    rev2.product.productAssetId=product.id;f.service.saveJob(rev2);
    await prepareDirect(f.service,rev2);
    assert.notDeepEqual(rev2.studio!.variationSeed,seed1,'revision 2 must compute rotated variationSeed');
    assert.doesNotMatch(rev2.plan.videoPrompt,/WEAR_FULL_LOOK \(นั่ง 3\/4/u);
    assert.match(rev2.plan.videoPrompt,/โหมดไร้ใบหน้า/u);
  }finally{f.close();}
});

test('P62 Meta AI refusal text containing ลิขสิทธิ์/identity/permission/บัญชี retries and advances queue instead of holding BLOCKED, and heals existing false refusal holds',async()=>{
  const pythonPath=process.env.P41_TEST_PYTHON??['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p));
  assert.ok(pythonPath,'Python executable required for P62 refusal hold test');

  // Part 1: Live Turn 3 ugc copyright/identity refusal enters retry budget and settles/advances queue on exhaustion
  {
    const f=contentFixture();
    try{
      const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
      const q=new AndroidQueue(f.store),pol=q.policy();
      q.putDevice(0,{serial:'P62_PHONE',name:'Fixture phone',systemPort:8240,paused:false});
      q.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:false});
      for(const [idx,{id,revision,updatedAt:_u,...channel}] of f.store.channels().entries()){
        f.service.updateChannel(id,revision,{...channel,presenterAssetId:presenter.id,deviceId:'P62_PHONE',publishingAccountId:'p62-acc-'+idx});
        const upd=f.store.channel(id)!;
        q.putBinding(0,{channelId:id,channelRevision:upd.revision,serial:'P62_PHONE',accountId:upd.publishingAccountId!,order:idx+1,enabled:true,paused:false});
        setChannelControl(f.store,id,channelControl(f.store,id).revision,'ACTIVE');
      }
      const ch=f.store.channels()[0]!;
      f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
      f.store.putSettings({...f.service.settings(),pythonPath});
      const recovery=new ProductionRecovery(f.store,f.repos);
      recovery.setPolicy(recovery.status().policy.revision,{maxRetries:1,failureLimit:3},'p62-policy');
      mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
      const batch=startDaily(f.service,'p62-disney-refusal',new Date().toISOString(),['1:1','1:2'],[ch.id]);
      const [job1,job2]=batch.jobs as [typeof batch.jobs[0],typeof batch.jobs[0]];
      job1!.product.productAssetId=product.id;f.service.saveJob(job1!);
      job2!.product.productAssetId=product.id;f.service.saveJob(job2!);

      const validCover=join(f.root,'valid-cover-p62.png'),video=join(f.root,'valid-video-p62.mp4');
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=green:s=540x960','-frames:v','1',validCover],{windowsHide:true});
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});

      const refusalReasons=[
        'Meta refused media generation with text: ทำภาพนี้ให้ตรงตามที่ขอไม่ได้ค่ะ เพราะกระเป๋าใบนี้มีตัวละครและลายลิขสิทธิ์ของ Disney อยู่ตรงกลางกระเป๋าเลย',
        "Meta refused media generation with text: I can't make this video because it recreates a real person's identity without permission or บัญชี brand rights",
      ];
      let ugcRefusals=0;
      const runner:MetaRunner=async(command,event)=>{
        const curJob=f.service.getJob(command.jobId);
        const chatUrl=command.conversationUrl??`https://www.meta.ai/prompt/p62-${command.jobId}`;
        const checkpoint={
          ...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,
          conversationUrl:chatUrl,prompt:command.prompt,
          sendAttempted:true,identityBound:true,submittedAt:Date.now()/1000,
        };
        event({type:'submitting',checkpoint});
        if(command.stage==='analysis'){
          const textPath=join(command.output,'response.txt');
          writeFileSync(textPath,JSON.stringify(plan));
          const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
          event(res);return res;
        }
        if(command.stage==='cover'){
          const downloadedPath=join(command.output,'cover.png');
          copyFileSync(validCover,downloadedPath);
          const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
          event(res);return res;
        }
        if(curJob.product.itemId==='1'){
          const reason=refusalReasons[Math.min(ugcRefusals,refusalReasons.length-1)]!;
          ugcRefusals++;
          const invalidCp={...checkpoint,completedInvalid:true};
          writeFileSync(join(command.output,'ugc-checkpoint.json'),JSON.stringify(invalidCp));
          const res={type:'invalid' as const,checkpoint:invalidCp,reason};
          event(res);return res;
        }
        const downloadedPath=join(command.output,'video.mp4');
        copyFileSync(video,downloadedPath);
        const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
        event(res);return res;
      };

      const coordinator=new ContentCoordinator(f.service,runner);
      try{
        // Drive product 1 rev 1 through analysis -> cover -> ugc refusal
        for(let i=0;i<4&&ugcRefusals<1;i++)await coordinator.tick(true);
        const chainAfterRev1=recovery.chain(job1!.id)!;
        assert.equal(chainAfterRev1.holdReason,undefined,'Meta copyright/identity refusal text must NOT trigger safety holdReason');
        assert.equal(chainAfterRev1.retriesUsed,1,'must reserve 1/1 video retry');
        assert.notEqual(chainAfterRev1.activeJobId,job1!.id,'must create revision 2');

        // Drive product 1 rev 2 (also refuses) -> chain fails & settles -> product 2 advances to APPROVED
        for(let i=0;i<12&&f.service.getJob(job2!.id).state!=='APPROVED';i++)await coordinator.tick(true);
        assert.equal(ugcRefusals,2);
        assert.equal(recovery.chain(job1!.id)?.state,'failed');
        assert.equal(coordinator.queue.activeClaims().length,0,'exhausted refusal chain must settle its queue claim');
        assert.equal(f.service.getJob(job2!.id).state,'APPROVED','product 2 must advance automatically without stalling');
      }finally{await coordinator.stop();}
    }finally{f.close();}
  }

  // Part 2: Zero-SQL healing of an already-held BLOCKED refusal job (55cbd5cf shape) while preserving real safety holds
  {
    const f=contentFixture();
    try{
      const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
      const q=new AndroidQueue(f.store),pol=q.policy();
      q.putDevice(0,{serial:'P62_HEAL_PHONE',name:'Fixture phone',systemPort:8241,paused:false});
      q.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:false});
      for(const [idx,{id:cid,revision:crev,updatedAt:_u,...channel}] of f.store.channels().entries()){
        f.service.updateChannel(cid,crev,{...channel,presenterAssetId:presenter.id,deviceId:'P62_HEAL_PHONE',publishingAccountId:'p62-heal-acc-'+idx});
        const upd=f.store.channel(cid)!;
        q.putBinding(0,{channelId:cid,channelRevision:upd.revision,serial:'P62_HEAL_PHONE',accountId:upd.publishingAccountId!,order:idx+1,enabled:true,paused:false});
        setChannelControl(f.store,cid,channelControl(f.store,cid).revision,'ACTIVE');
      }
      const c=f.store.channels()[0]!;const id=c.id;
      f.service.updateProductionPrompt(id,c.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
      f.store.putSettings({...f.service.settings(),pythonPath});
      const recovery=new ProductionRecovery(f.store,f.repos);
      recovery.setPolicy(recovery.status().policy.revision,{maxRetries:3,failureLimit:3},'p62-heal-policy');
      const batch=startDaily(f.service,'p62-heal',new Date().toISOString(),['1:1','1:2'],[id]);
      const [heldJob,realPermJob]=batch.jobs as [typeof batch.jobs[0],typeof batch.jobs[0]];
      heldJob!.product.productAssetId=product.id;
      realPermJob!.product.productAssetId=product.id;

      const reqId='01240368-p62',promptText='ugc prompt',chatUrl='https://www.meta.ai/prompt/4da207db';
      const disneyHold='Meta refused media generation with text: ทำภาพนี้ให้ตรงตามที่ขอไม่ได้ค่ะ เพราะกระเป๋าใบนี้มีตัวละครและลายลิขสิทธิ์ของ Disney อยู่ตรงกลางกระเป๋าเลย';
      const cp={jobId:heldJob!.id,requestId:reqId,stage:'ugc' as const,sendAttempted:true,identityBound:true,completedInvalid:true,prompt:promptText,conversationUrl:chatUrl,parentRequestId:'parent-cover',videoOnly:true};
      const coordinator=new ContentCoordinator(f.service,async()=>({type:'waiting',checkpoint:{}}));
      try{
        // Claim heldJob in ProductionQueue just like live 55cbd5cf
        const initialClaim=coordinator.queue.claim([heldJob!],new Date().toISOString(),{productionRecovery:true});
        assert.equal(initialClaim?.jobId,heldJob!.id);
        heldJob!.stage='ugc';heldJob!.submissions=1;heldJob!.operationId=reqId;heldJob!.checkpoint=cp;heldJob!.conversationUrl=chatUrl;
        heldJob!.studio!.shopeeParentRequestId='parent-cover';
        f.service.saveJob(heldJob!);
        f.store.putRequest({id:reqId,jobId:heldJob!.id,stage:'ugc',attempt:1,status:'INVALID',promptHash:sha256(promptText),checkpoint:cp,createdAt:heldJob!.createdAt,updatedAt:heldJob!.updatedAt,recovery:{windowStartedAt:heldJob!.createdAt,windowDeadline:heldJob!.updatedAt,checks:1,exhausted:false,scope:'job',reason:'รับผลยังไม่ได้',observation:'unclassified',nextCheckAt:null,manual:false}});
        recovery.hold(heldJob!,disneyHold);
        assert.equal(f.service.getJob(heldJob!.id).state,'BLOCKED');

        // Negative guard 1: scope:'account' must NOT heal
        f.store.putRequest({...f.store.request(reqId)!,recovery:{...f.store.request(reqId)!.recovery!,scope:'account'}});
        assert.equal(recovery.healResolvedDeadlineHolds(f.service),0);
        assert.equal(f.service.getJob(heldJob!.id).state,'BLOCKED');

        // Restore scope:'job' and re-hold so coordinator.tick(true) proves full zero-SQL startup heal -> newRevision -> claim transfer
        f.store.putRequest({...f.store.request(reqId)!,recovery:{...f.store.request(reqId)!.recovery!,scope:'job'}});

        // Negative guard 2: real non-refusal permission error ('ไม่มีสิทธิ์เข้าถึงบัญชี') still triggers holdReason in continueProduction
        const permReqId='perm-req-p62',permCp={jobId:realPermJob!.id,requestId:permReqId,stage:'ugc' as const,sendAttempted:true,identityBound:true,completedInvalid:true,prompt:promptText,conversationUrl:'https://www.meta.ai/prompt/perm'};
        realPermJob!.stage='ugc';realPermJob!.submissions=1;realPermJob!.operationId=permReqId;realPermJob!.checkpoint=permCp;realPermJob!.state='NEEDS_FIX';realPermJob!.error='ไม่มีสิทธิ์เข้าถึงบัญชี Meta';
        f.service.saveJob(realPermJob!);
        f.store.putRequest({id:permReqId,jobId:realPermJob!.id,stage:'ugc',attempt:1,status:'INVALID',promptHash:sha256(promptText),checkpoint:permCp,createdAt:realPermJob!.createdAt,updatedAt:realPermJob!.updatedAt});
        recovery.admit(realPermJob!);

        await coordinator.tick(true);
        assert.equal(recovery.chain(realPermJob!.id)?.holdReason,'ไม่มีสิทธิ์เข้าถึงบัญชี Meta','real permission error must still hold');
        assert.equal(f.service.getJob(realPermJob!.id).state,'BLOCKED');
        // Meanwhile healed Disney refusal job cleared holdReason, created revision 2, and transferred active queue claim!
        const healedChain=recovery.chain(heldJob!.id)!;
        assert.equal(healedChain.holdReason,undefined);
        assert.equal(healedChain.retriesUsed,1);
        assert.notEqual(healedChain.activeJobId,heldJob!.id);
        assert.equal(coordinator.queue.activeClaims()[0]?.jobId,healedChain.activeJobId,'queue claim must transfer to revision 2');
      }finally{await coordinator.stop();}
    }finally{f.close();}
  }

  // Part 3: N=3 concurrent isolation (1 problematic job lets the other 2 jobs finish) + >10-minute job hold becomes FAILED and advances queue
  {
    const f=contentFixture();
    try{
      const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
      const q=new AndroidQueue(f.store),pol=q.policy();
      q.putDevice(0,{serial:'P62_N3_PHONE',name:'Fixture phone',systemPort:8242,paused:false});
      q.setPolicy(pol.revision,{...pol.value,enabled:true,productionEnabled:true,publishingEnabled:false});
      for(const [idx,{id:cid,revision:crev,updatedAt:_u,...channel}] of f.store.channels().entries()){
        f.service.updateChannel(cid,crev,{...channel,presenterAssetId:presenter.id,deviceId:'P62_N3_PHONE',publishingAccountId:'p62-n3-acc-'+idx});
        const upd=f.store.channel(cid)!;
        q.putBinding(0,{channelId:cid,channelRevision:upd.revision,serial:'P62_N3_PHONE',accountId:upd.publishingAccountId!,order:idx+1,enabled:true,paused:false});
        setChannelControl(f.store,cid,channelControl(f.store,cid).revision,'ACTIVE');
      }
      const ch=f.store.channels()[0]!;
      f.service.updateProductionPrompt(ch.id,ch.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(defaultShopeePromptStudio())});
      f.store.putSettings({...f.service.settings(),pythonPath});
      const recovery=new ProductionRecovery(f.store,f.repos);
      recovery.setPolicy(recovery.status().policy.revision,{maxRetries:1,failureLimit:3},'p62-n3-policy');
      mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');
      const batch=startDaily(f.service,'p62-n3-isolation',new Date().toISOString(),['1:1','1:2','1:3','1:4','1:5','1:6'],[ch.id]);
      for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}
      const [j1,j2,j3,j4,j5,j6]=batch.jobs as [typeof batch.jobs[0],typeof batch.jobs[0],typeof batch.jobs[0],typeof batch.jobs[0],typeof batch.jobs[0],typeof batch.jobs[0]];

      const validCover=join(f.root,'valid-cover-p62-n3.png'),video=join(f.root,'valid-video-p62-n3.mp4');
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=green:s=540x960','-frames:v','1',validCover],{windowsHide:true});
      execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x320:r=15','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',video],{windowsHide:true});

      const runner:MetaRunner=async(command,event)=>{
        const curJob=f.service.getJob(command.jobId);
        const chatUrl=command.conversationUrl??`https://www.meta.ai/prompt/p62-n3-${command.jobId}`;
        if(curJob.id===j1!.id&&command.stage==='cover'){
          const blockedCp={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,conversationUrl:chatUrl,sendAttempted:false,blockedCode:'META_INPUT'};
          writeFileSync(join(command.output,'cover-checkpoint.json'),JSON.stringify(blockedCp));
          event({type:'checkpoint',checkpoint:blockedCp});
          return {type:'blocked',code:'META_INPUT',beforeSubmission:true,reason:'Original conversation changed; no correction sent',checkpoint:blockedCp};
        }
        const checkpoint={
          ...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,
          conversationUrl:chatUrl,prompt:command.prompt,
          sendAttempted:true,identityBound:true,submittedAt:Date.now()/1000,
        };
        event({type:'submitting',checkpoint});
        if(command.stage==='analysis'){
          const textPath=join(command.output,'response.txt');
          writeFileSync(textPath,JSON.stringify(plan));
          const res={type:'text' as const,checkpoint:{...checkpoint,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
          event(res);return res;
        }
        if(command.stage==='cover'){
          const downloadedPath=join(command.output,'cover.png');
          copyFileSync(validCover,downloadedPath);
          const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
          event(res);return res;
        }
        const downloadedPath=join(command.output,'video.mp4');
        copyFileSync(video,downloadedPath);
        const res={type:'downloaded' as const,checkpoint:{...checkpoint,completed:true,downloadedPath,downloadedSha256:sha256(readFileSync(downloadedPath))}};
        event(res);return res;
      };
      (runner as {accountBroker?:boolean}).accountBroker=true;

      const coordinator=new ContentCoordinator(f.service,runner);
      const qSettings=coordinator.queue.settings();
      coordinator.queue.setSettings(qSettings.revision,{...qSettings.value,concurrency:3,batchSize:5},'p62-n3-concurrency');
      try{
        // Step A (< 10 minutes): j1 blocks on Turn 2 META_INPUT, while j2..j5 run in the other 2 slots to APPROVED (and j6 waits at the 5/5 turn boundary)
        for(let i=0;i<24&&[j2,j3,j4,j5].some(j=>f.service.getJob(j!.id).state!=='APPROVED');i++)await coordinator.tick(true);
        assert.equal(f.service.getJob(j1!.id).state,'BLOCKED','j1 remains held while < 10 minutes');
        assert.equal(f.service.getJob(j2!.id).state,'APPROVED','other concurrent job #2 must continue and finish while j1 is BLOCKED');
        assert.equal(f.service.getJob(j3!.id).state,'APPROVED','other concurrent job #3 must continue and finish while j1 is BLOCKED');
        assert.equal(f.service.getJob(j4!.id).state,'APPROVED','job #4 must also finish in the remaining open slots');
        assert.equal(f.service.getJob(j5!.id).state,'APPROVED','job #5 must also finish up to the 5/5 turn cap');
        assert.equal(f.service.getJob(j6!.id).state,'PREPARING','j6 waits behind j1 at the 5/5 turn boundary while < 10m');

        // Step B (Account safety guard): if a hold were account-scoped, >10m must NOT auto-fail it
        const j1Req=f.store.request(f.service.getJob(j1!.id).operationId!)!;
        const chain1=recovery.chain(j1!.id)!;
        chain1.updatedAt=new Date(Date.now()-601_000).toISOString();
        f.store.cache('production-recovery:chain:'+chain1.id,chain1);
        f.store.putRequest({...j1Req,recovery:{checks:0,exhausted:true,scope:'account',nextCheckAt:null,reason:'captcha'}});
        await coordinator.tick(true);
        assert.equal(f.service.getJob(j1!.id).state,'BLOCKED','account-scoped hold must never auto-fail at 10 minutes');
        assert.equal(f.service.getJob(j6!.id).state,'PREPARING');

        // Step C (> 10 minutes on genuine job-scoped hold): j1 transitions to FAILED, settles its slot, and j6 runs to APPROVED!
        f.store.putRequest(j1Req);
        for(let i=0;i<8&&f.service.getJob(j6!.id).state!=='APPROVED';i++)await coordinator.tick(true);
        assert.equal(f.service.getJob(j1!.id).state,'FAILED','after >10 minutes j1 must transition to FAILED');
        assert.equal(recovery.chain(j1!.id)?.state,'failed');
        assert.equal(coordinator.queue.activeClaims().some(c=>c.jobId===j1!.id),false,'j1 queue claim must settle');
        assert.equal(f.service.getJob(j6!.id).state,'APPROVED','next job j6 must start and finish automatically');
      }finally{await coordinator.stop();}
    }finally{f.close();}
  }
});

test('P63: readCoverAsset accepts Meta 768x1344 (1.59% off 9:16) while rejecting 3:4, no-face prompts explicitly ignore Image #1 with P61->P63 upgrade, and pre-submission block resets warm runner',async()=>{
  // Part 1: readCoverAsset accepts 768x1344 & 1024x1792 (~1.59% off 9/16) while still rejecting 3:4 (180x240)
  const dir=mkdtempSync(join(tmpdir(),'sniper-p63-cover-'));
  try{
    const meta916=join(dir,'cover-768x1344.jpg'),ratio34=join(dir,'cover-180x240.png');
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=768x1344','-frames:v','1',meta916],{windowsHide:true});
    execFileSync('ffmpeg',['-y','-v','error','-f','lavfi','-i','color=navy:s=180x240','-frames:v','1',ratio34],{windowsHide:true});
    const asset916=await readCoverAsset(dir,meta916,'job-p63',sha256(readFileSync(meta916)));
    assert.equal(asset916.role,'cover');
    assert.equal(asset916.mime,'image/jpeg');
    await assert.rejects(()=>readCoverAsset(dir,ratio34,'job-p63',sha256(readFileSync(ratio34))),/Cover must have a vertical 9:16 aspect ratio/);
  }finally{rmSync(dir,{recursive:true,force:true});}

  // Part 2: No-face modes (FEET_CLOSEUP, HAND_HOLD_ONLY) explicitly instruct Meta AI to ignore Image #1 completely, and P61 video template auto-upgrades to P63
  const studio=defaultShopeePromptStudio();
  for(const mode of ['FEET_CLOSEUP','HAND_HOLD_ONLY'] as const){
    const parsed=parseShopeePlan(JSON.stringify({
      ...plan,
      product_blueprint:{...plan.product_blueprint,locked_presentation_mode:mode},
    }),'รองเท้าแตะผู้หญิง',1,false);
    assert.equal(parsed.kind,'valid');
    if(parsed.kind==='valid'){
      const media=renderShopeeMedia(studio,'รองเท้าแตะผู้หญิง',1,parsed.plan);
      assert.match(media.video,/เพิกเฉยต่อภาพแนบที่ 1 โดยสิ้นเชิง/u,`mode ${mode} must explicitly instruct Meta AI to ignore Image #1`);
    }
  }
  const p61VideoTemplate=SHOPEE_DEFAULT_TEMPLATES.video
    .replace(/เพิกเฉยต่อภาพแนบที่ 1 โดยสิ้นเชิง[^)]*ห้ามนำใบหน้าตัวละครเข้ามาในเฟรมเด็ดขาด\)/u,'ห้ามนำใบหน้าตัวละครเข้ามาในเฟรมเด็ดขาด)')
    .replace('Ignore Re-Attached Image #1 Completely & Use Anonymous Generic Hands/Legs in No-Face/Product-Only Modes','Keep Face Out of Frame in No-Face/Product-Only Modes');
  const p61Payload=`SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles:studio.styles,
    customNote:'คงโน้ตเดิม',
    templates:{planning:SHOPEE_DEFAULT_TEMPLATES.planning,cover:SHOPEE_DEFAULT_TEMPLATES.cover,video:p61VideoTemplate},
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p61Payload),true,'P61 default video template must be detected as legacy');
  const upgraded=parseShopeePromptStudio(p61Payload);
  assert.deepEqual(upgraded.templates,SHOPEE_DEFAULT_TEMPLATES);
  assert.equal(upgraded.customNote,'คงโน้ตเดิม');

  // Part 3: Pre-submission beforeSubmission=true block in ContentCoordinator closes/resets the warm broker session so a wedged Chromium window does not cascade across 3 products
  const f=contentFixture();
  try{
    const pythonPath=process.env.P41_TEST_PYTHON;
    assert.ok(pythonPath,'P41_TEST_PYTHON is required');
    const presenter=await saveImage(f.root,f.store,fixturePng,'presenter'),product=await saveImage(f.root,f.store,fixturePng,'product');
    const {id:chId,revision:chRev,updatedAt:_chUpd,...chBase}=f.store.channels()[0]!;
    f.service.updateChannel(chId,chRev,{...chBase,presenterAssetId:presenter.id,deviceId:'dev-p63',publishingAccountId:'acc-p63'});
    const chNow=f.store.channels()[0]!;
    f.service.updateProductionPrompt(chNow.id,chNow.revision,{preset:'fashion-ugc',text:serializeShopeePromptStudio(studio)});
    f.store.putSettings({...f.service.settings(),pythonPath});
    const aQueue=new AndroidQueue(f.store);
    const curPol=aQueue.policy();
    aQueue.setPolicy(curPol.revision,{...curPol.value,enabled:true,productionEnabled:true});
    f.repos.settings.set({key:'workspace:controls',value:{state:'applied',desired:{production:true}}});
    mkdirSync(join(f.root,'private'),{recursive:true});
    writeFileSync(join(f.root,'private','meta-main.bin'),'fixture');

    const batch=startDaily(f.service,'p63-pre-submit-reset',new Date().toISOString(),['1:1','1:2'],[chNow.id]);
    for(const j of batch.jobs){j.product.productAssetId=product.id;f.service.saveJob(j);}

    let closeCalls=0,factoryCalls=0;
    const makeRunner=():MetaRunner=>{
      factoryCalls++;
      const inst=factoryCalls;
      const r:MetaRunner=async(command,event)=>{
        if(inst===1){
          return {type:'blocked',beforeSubmission:true,reason:'Meta upload/composer controls did not become uniquely ready; no prompt was sent'};
        }
        const chatUrl=`https://www.meta.ai/prompt/p63-healed-${command.jobId}`;
        const cp={...command.checkpoint,jobId:command.jobId,requestId:command.requestId,stage:command.stage,conversationUrl:chatUrl,prompt:command.prompt,sendAttempted:true,identityBound:true,submittedAt:Date.now()/1000};
        event({type:'submitting',checkpoint:cp});
        if(command.stage==='analysis'){
          const textPath=join(command.output,'response.txt');
          writeFileSync(textPath,JSON.stringify(plan));
          const res={type:'text' as const,checkpoint:{...cp,completed:true,textPath,textSha256:sha256(readFileSync(textPath))}};
          event(res);return res;
        }
        return {type:'waiting',checkpoint:cp};
      };
      (r as {accountBroker?:boolean;close?:()=>Promise<void>}).accountBroker=true;
      (r as {close?:()=>Promise<void>}).close=async()=>{closeCalls++;};
      return r;
    };
    const firstRunner=makeRunner();
    const coordinator=new ContentCoordinator(f.service,firstRunner,{runnerFactory:makeRunner});
    try{
      await coordinator.tick(true);
      assert.equal(closeCalls,1,'pre-submission UI readiness failure must immediately close/reset the warm runner instead of keeping it warm');
      assert.equal(factoryCalls,2,'runnerFactory must instantiate a fresh runner after pre-submission failure');
    }finally{await coordinator.stop();}
  }finally{f.close();}
});
