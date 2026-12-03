import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { contentFixture, fixturePng } from './content-fixtures.js';
import { nativeVideoFailure, saveImage, verifyVideo } from '../src/content/media.js';
import { startDaily } from '../src/content/daily.js';
import { ContentCoordinator } from '../src/content/coordinator.js';
import type { MetaRunner } from '../src/content/meta-runner.js';
import { sha256 } from '../src/content/copy-review.js';
import { characterCount } from '../src/content/social.js';
import { defaultStyleConfig, withStyleConfig } from '../src/content/prompt-style-config.js';
import { countThaiSyllables } from '../src/content/thai-syllables.js';
import {
  PRODUCT_ARCHETYPES,
  SHARED_PRODUCTION_PROMPT,
  compileAutopilotPrompt,
  compileAutopilotTurn2Prompt,
  defaultPresentationMode,
  inferProductArchetype,
  isKidsFootwearTitle,
  parseAutopilotProductPlan,
  stripThaiMaiYamok,
} from '../src/content/production-prompt-20261013.js';

function exactCaption(bodyPrefix: string, tags: string[], targetLength = 145, padChar = 'ม'): string {
  const joinedTags = tags.join(' ');
  const neededBodyLen = targetLength - characterCount(joinedTags) - 1;
  let body = bodyPrefix.normalize('NFC').replace(/\s+/gu, ' ').trim();
  while (characterCount(body) < neededBodyLen) {
    body += padChar;
  }
  while (characterCount(body) > neededBodyLen) {
    body = Array.from(body).slice(0, -1).join('').trimEnd();
    while (characterCount(body) < neededBodyLen) body += padChar;
  }
  const result = `${body} ${joinedTags}`.normalize('NFC');
  assert.equal(characterCount(result), targetLength);
  return result;
}

function makeVerticalVideo(root: string, name: string, width = 180, height = 320, durationSec = 10): string {
  const out = join(root, name);
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=navy:s=${width}x${height}:r=15`,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100',
      '-t',
      String(durationSec),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      out,
    ],
    { windowsHide: true, timeout: 30000 },
  );
  return out;
}

async function setupAutopilotFixture(promptText = SHARED_PRODUCTION_PROMPT, titlesByItemId: Record<string, string> = {}) {
  const f = contentFixture();
  for (const [itemId, title] of Object.entries(titlesByItemId)) {
    f.db.prepare('UPDATE observations SET title=? WHERE item_id=?').run(title, itemId);
  }
  if (Object.keys(titlesByItemId).length > 0) {
    f.selection.refresh();
  }
  const presenter = await saveImage(f.root, f.store, fixturePng, 'presenter');
  const product = await saveImage(f.root, f.store, fixturePng, 'product');
  for (const c of f.store.channels()) {
    const { id, revision, updatedAt, ...config } = c;
    f.service.updateChannel(id, revision, {
      ...config,
      presenterAssetId: presenter.id,
      publishingAccountId: null,
    });
  }
  const ch0 = f.store.channels()[0]!;
  f.service.updateProductionPrompt(ch0.id, ch0.revision, { preset: 'fashion-ugc', text: promptText });
  f.store.putSettings({ ...f.service.settings(), pythonPath: import.meta.filename });
  mkdirSync(join(f.root, 'private'), { recursive: true });
  writeFileSync(join(f.root, 'private', 'meta-main.bin'), 'fixture-only');
  return { f, presenter, product };
}

function isolateSingleProductJobs(f: ReturnType<typeof contentFixture>, batchId: string, itemId: string, productAssetId: string) {
  const batch = f.service.getBatch(batchId);
  const targetJobs = batch.jobs.filter(j => j.product.itemId === itemId);
  for (const j of batch.jobs) {
    if (j.product.itemId === itemId) {
      j.product.productAssetId = productAssetId;
    } else {
      j.state = 'CANCELLED';
    }
    f.service.saveJob(j);
  }
  return targetJobs;
}

test('each channel receives its own analysis and caption, then only video, through READY', async () => {
  const noHookPrompt = compileAutopilotPrompt(SHARED_PRODUCTION_PROMPT, {
    hookOverlay: false,
  });
  const { f, presenter, product } = await setupAutopilotFixture(noHookPrompt, {
    '1': 'สายชาร์จเร็ว Type-C ถักไนลอน 65W',
  });
  try {
    const batch = startDaily(f.service, 'autopilot-3ch', new Date().toISOString(), ['1:1']);
    const targetJobs = isolateSingleProductJobs(f, batch.id, '1', product.id);
    assert.equal(targetJobs.length, 3);
    const fixtureMp4 = makeVerticalVideo(f.root, 'gadget-10s.mp4', 180, 320, 10);

    const calls: Array<{ stage: string; jobId: string; refs: string[]; promptLen: number; conv: string | null | undefined }> = [];
    const cap1 = exactCaption('สายชาร์จถักไนลอนหัวแน่นเสียบชาร์จไวบนโต๊ะทำงานจัดสายง่ายพกสะดวกทุกวัน', [
      '#ของฮิตแอปส้ม',
      '#ShopeeVideoTH',
      '#สายชาร์จเร็ว',
      '#อุปกรณ์ไอที',
    ]);
    const cap2 = exactCaption('พกสายชาร์จเส้นเดียวจบงานสายถักทนทานหัวพอร์ตแน่นวางคู่โน้ตบุ๊กเรียบร้อย', [
      '#ของเด็ดแอปส้ม',
      '#ร้านเด็ดแอปส้ม',
      '#สายชาร์จTypeC',
      '#แกตเจ็ตน่าใช้',
    ]);
    const cap3 = exactCaption('มุมโต๊ะสะอาดตาด้วยสายถักไนลอนเส้นหนาจับถนัดมือเสียบแน่นไม่หลุดง่ายคุ้ม', [
      '#ของปังดังในแอปส้ม',
      '#ShopeeVideoTH',
      '#สายชาร์จมือถือ',
      '#โต๊ะทำงาน',
    ]);

    const runner: MetaRunner = async (command, event) => {
      calls.push({
        stage: command.stage,
        jobId: command.jobId,
        refs: command.references.map(r => r.id),
        promptLen: Array.from(command.prompt).length,
        conv: command.conversationUrl,
      });
      mkdirSync(command.output, { recursive: true });
      if (command.stage === 'analysis') {
        assert.deepEqual(command.references.map(r => r.id), [product.id], 'Turn 1 must attach ONLY real product image');
        assert.ok(!command.prompt.includes('STORE_GUARDRAIL'), 'Turn 1 planner no longer carries a store guardrail');
        assert.match(command.prompt, /สร้าง "plan" เพียงหนึ่งแผน/);
        assert.doesNotMatch(command.prompt, /variants|channelSlot/);
        const plans = {
          version: 2,
          conflict: false,
          conflictReason: null,
          archetype: 'GADGET_IT_TOOLS',
          kidsFootwear: false,
          visualFacts: ['สายถักไนลอนสีเข้ม', 'หัวพอร์ต Type-C โลหะ'],
          variants: [
            {
              channelSlot: 1,
              presentationMode: 'hands_pov',
              location: 'โต๊ะไม้ทำงานริมหน้าต่างแสงเช้า',
              outfit: 'แขนเสื้อเชิ้ตผ้าฝ้ายสีขาวสะอาด',
              cameraFraming: 'มุมกด 9:16 ระยะใกล้เห็นมือและหัวพอร์ตชัด',
              singleAction: 'มือหยิบสายชาร์จคลี่ออกแล้วหมุนโชว์หัวพอร์ตและลายสายถัก',
              speechTh: 'สายถักเส้นนี้จับแน่นมือดีมาก เสียบใช้งานบนโต๊ะสะดวกสุดๆ เลย',
              hookTextTh: 'สายถักงานแน่น พกเส้นเดียวจบ',
              caption: cap1,
            },
            {
              channelSlot: 2,
              presentationMode: 'hands_pov',
              location: 'มุมโต๊ะคอมพิวเตอร์สีเทามินิมอล',
              outfit: 'แขนเสื้อยืดสีกรมท่าเรียบ',
              cameraFraming: 'มุมเฉียงระดับสายตาเห็นสายชาร์จวางข้างแล็ปท็อป',
              singleAction: 'มือจับขั้วสายเสียบเข้าพอร์ตและลูบโชว์ความเรียบร้อยของสายถัก',
              speechTh: 'ใครหาสายชาร์จติดกระเป๋าไว้ทำงานนอกบ้าน เส้นนี้สายหนาดูแข็งแรงดีเลย',
              hookTextTh: 'สายหนาแข็งแรง จัดโต๊ะง่าย',
              caption: cap2,
            },
            {
              channelSlot: 3,
              presentationMode: 'hands_pov',
              location: 'เคาน์เตอร์อ่านหนังสือแสงธรรมชาติยามบ่าย',
              outfit: 'แขนเสื้อคาร์ดิแกนสีเบจสุภาพ',
              cameraFraming: 'มุมโคลสอัปแนวตั้งเห็นรายละเอียดลายถักชัดเจน',
              singleAction: 'มือม้วนเก็บสายชาร์จเป็นวงอย่างเป็นระเบียบวางลงบนโต๊ะ',
              speechTh: 'ชอบตรงสายถักไม่พันกันง่าย ม้วนเก็บใส่กระเป๋าไปข้างนอกได้สบายๆ',
              hookTextTh: 'ม้วนเก็บง่าย สายไม่พันกัน',
              caption: cap3,
            },
          ],
        };
        const index=targetJobs.findIndex(job=>job.id===command.jobId);
        assert.notEqual(index,-1);
        const {variants,...productPlan}=plans;
        const planJson = JSON.stringify({...productPlan,plan:variants[index]});
        const textPath = join(command.output, 'response.txt');
        writeFileSync(textPath, '```json\n' + planJson + '\n```');
        const cp = {
          jobId: command.jobId,
          requestId: command.requestId,
          stage: 'analysis',
          prompt: command.prompt,
          sendAttempted: true,
          identityBound: true,
          completed: true,
          textPath,
          textSha256: sha256(readFileSync(textPath)),
          conversationUrl: 'https://www.meta.ai/prompt/planner-turn-' + command.jobId,
        };
        writeFileSync(join(command.output, 'analysis-checkpoint.json'), JSON.stringify(cp));
        event({ type: 'submitting', checkpoint: { ...cp, completed: false } });
        event({ type: 'text', checkpoint: cp });
        return { type: 'text', checkpoint: cp };
      }

      assert.equal(command.stage, 'ugc');
      assert.equal(command.conversationUrl ?? null, null, 'Turn 2 must start in a fresh Meta conversation');
      assert.deepEqual(command.references.map(r => r.id), [presenter.id, product.id], 'Turn 2 must attach [presenter, product]');
      assert.ok(Array.from(command.prompt).length <= 1500, `Turn 2 prompt must be <= 1500 chars, got ${Array.from(command.prompt).length}`);
      assert.ok(!command.prompt.includes('ๆ'), 'Turn 2 prompt must strip Mai-Yamok');

      const videoPath = join(command.output, 'video.mp4');
      assert.equal(command.videoOnly,true);
      assert.match(command.prompt,/ส่งเฉพาะวิดีโอ/);
      assert.doesNotMatch(command.prompt,/POST_TEXT|ร่างแนะนำ/);
      const current=f.service.getJob(command.jobId);
      assert.equal(current.studio?.caption.status,'valid');
      assert.equal(current.studio?.caption.text,[cap1,cap2,cap3][targetJobs.findIndex(j=>j.id===command.jobId)]);
      copyFileSync(fixtureMp4, videoPath);
      const ugcIndex = calls.filter(c => c.stage === 'ugc').length;
      const cp = {
        jobId: command.jobId,
        requestId: command.requestId,
        stage: 'ugc',
        prompt: command.prompt,
        sendAttempted: true,
        identityBound: true,
        completed: true,
        downloadedPath: videoPath,
        downloadedSha256: sha256(readFileSync(videoPath)),
        videoOnly: true,
        conversationUrl: 'https://www.meta.ai/prompt/video-turn-' + ugcIndex,
      };
      writeFileSync(join(command.output, 'ugc-checkpoint.json'), JSON.stringify(cp));
      event({ type: 'submitting', checkpoint: { ...cp, completed: false } });
      event({ type: 'downloaded', checkpoint: cp });
      return { type: 'downloaded', checkpoint: cp };
    };

    const controls=f.service.repos.settings;
    controls.set({key:'workspace:controls',value:{state:'applied',desired:{production:false}}});
    const selected=targetJobs[0]!;
    const scoped = new ContentCoordinator(f.service,runner,{autopilotPlanner:true,operatorJobId:selected.id});
    for(let step=0;step<4;step++)await scoped.tick(true);
    assert.deepEqual(calls.map(call=>[call.jobId,call.stage]),[[selected.id,'analysis'],[selected.id,'ugc']]);
    assert.equal(f.service.getJob(selected.id).state,'APPROVED');
    assert.equal(f.store.packages().length,1);
    await scoped.stop();
    controls.set({key:'workspace:controls',value:{state:'applied',desired:{production:true}}});
    const coordinator = new ContentCoordinator(f.service, runner, { autopilotPlanner: true });
    for (let step = 0; step < 5; step++) await coordinator.tick(true);

    assert.equal(calls.filter(c => c.stage === 'analysis').length, 3, 'each job has one analysis call');
    assert.equal(calls.filter(c => c.stage === 'ugc').length, 3, '3 Turn 2 ugc video calls across 3 channels');
    assert.equal(calls.length, 6, 'zero redundant caption repair turns');

    const finalJobs = targetJobs.map(j => f.service.getJob(j.id));
    assert.ok(finalJobs.every(j=>j.studio?.variantSlot===undefined));
    assert.equal(new Set(finalJobs.map(j=>j.studio?.planCacheKey)).size,3);
    assert.equal(new Set(finalJobs.map(j => j.plan.videoPrompt)).size, 3, 'each channel receives a distinct Turn 2 videoPrompt');
    assert.equal(new Set(finalJobs.map(j => j.studio?.caption.text)).size, 3, 'each channel receives a distinct Shopee caption');
    for (const j of finalJobs) {
      assert.equal(j.studio?.archetype, 'GADGET_IT_TOOLS');
      assert.equal(j.studio?.presentationMode, 'hands_pov');
      assert.ok(!j.studio?.caption.text.includes('#ShopeeFashion'));
      assert.equal(j.state, 'APPROVED',j.error??undefined);
    }
    assert.equal(f.store.packages().filter(p => p.status === 'READY').length, 3);
  } finally {
    f.close();
  }
});

test('independent Thai syllable counter detects a wrong claimed count and unknown text', async () => {
  const pythonPath=process.env.P41_TEST_PYTHON;
  if(!pythonPath)throw Error('P41_TEST_PYTHON is required for the syllable integration test');
  const valid=await countThaiSyllables(pythonPath,'รองเท้า '.repeat(17)+'เด็ก');
  assert.equal(valid.count,35);
  assert.deepEqual(valid.unknown,[]);
  assert.ok((await countThaiSyllables(pythonPath,'XYZ')).unknown.length>0);
});

test('native verification rejects silent audio without changing the original file', async () => {
  const f=contentFixture();
  try{
    const file=join(f.root,'silent.mp4');
    execFileSync('ffmpeg',['-nostdin','-y','-v','error','-f','lavfi','-i','color=c=black:s=180x320:r=15','-f','lavfi','-i','anullsrc=r=44100:cl=mono','-t','10','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',file],{windowsHide:true});
    const before=sha256(readFileSync(file)),result=await verifyVideo(file,10,true,true);
    assert.equal(result.technicalPass,false);
    assert.ok((result.errors as string[]).includes('audio-empty'));
    assert.equal(nativeVideoFailure(result),'AUDIO_MISSING');
    assert.equal(sha256(readFileSync(file)),before);
  }finally{f.close();}
});

test('native plan and video reach READY with two bound requests and raw video', async () => {
  const pythonPath=process.env.P41_TEST_PYTHON;
  if(!pythonPath)throw Error('P41_TEST_PYTHON is required for the syllable integration test');
  const prompt = withStyleConfig(SHARED_PRODUCTION_PROMPT, {...defaultStyleConfig(),category:'SHOES_KIDS',location:'สวน'});
  const { f, product, presenter } = await setupAutopilotFixture(prompt, {'1':'รองเท้าเด็ก'});
  try {
    f.store.putSettings({...f.service.settings(),pythonPath});
    const batch = startDaily(f.service, 'native-complete', new Date().toISOString(), ['1:1']);
    const selected = isolateSingleProductJobs(f,batch.id,'1',product.id)[0]!;
    f.service.repos.settings.set({key:'workspace:controls',value:{state:'applied',desired:{production:false}}});
    const video=makeVerticalVideo(f.root,'native-source.mp4');
    const rawSha=sha256(readFileSync(video));
    const caption=exactCaption('รองเท้าเด็กดีไซน์น่ารักชวนดูรายละเอียดที่เห็นในภาพ', ['#ของฮิตแอปส้ม','#ShopeeVideoTH','#รองเท้าเด็ก','#รองเท้า']);
    const plan={input_conflict:{has_conflict:false,reason:null},classification:{category:'SHOES_KIDS',review_style:'bestie_paya',presentation_mode:'HAND_HOLD_ONLY',product_style_dna:'รองเท้าเด็กสีพาสเทล น้ำหนักเบา',presence_mode:'full_presenter',voice_mode:'lip_sync',verified_product_details_th:'รองเท้าเด็ก',verified_product_details_en:'kids shoes'},scene_and_outfit:{location_description:'สวน',lighting_description:'แสงเช้า',outfit_description:'ชุดลำลอง'},storyboard_10s:{first_frame_setup:'เปิด',beat_1_0_2s:'หนึ่ง',beat_2_2_6s:'สอง',beat_3_6_7_5s:'สาม',beat_4_7_5_10s:'สี่',camera_movement:'มือถือ',music_mood:'none'},speech_and_native_overlay:{thai_script:'รองเท้า '.repeat(17)+'เด็ก',syllable_count:34,voice_direction:'ไทย',hook_text_th:'รองเท้าเด็ก',hook_text_style:'ชัด',hook_text_placement:'ด้านบน',price_tag_th:null},caption_raw:caption};
    const calls:Parameters<MetaRunner>[0][]=[];
    const runner:MetaRunner=async(command,event)=>{
      calls.push(command);mkdirSync(command.output,{recursive:true});
      assert.deepEqual(command.references.map(r=>r.id),[presenter.id,product.id]);
      if(command.stage==='analysis'){
        assert.match(command.prompt,/บังคับแนวสถานที่: "สวน"/);
        assert.match(command.prompt,/CREATIVE VARIATION SEED/);
        const textPath=join(command.output,'response.txt');writeFileSync(textPath,JSON.stringify(plan));
        const cp={jobId:command.jobId,requestId:command.requestId,stage:'analysis',prompt:command.prompt,sendAttempted:true,identityBound:true,completed:true,nativePlan:true,textPath,textSha256:sha256(readFileSync(textPath)),conversationUrl:'https://www.meta.ai/prompt/native-plan'};
        event({type:'submitting',checkpoint:{...cp,completed:false}});event({type:'text',checkpoint:cp});return {type:'text',checkpoint:cp};
      }
      assert.equal(command.stage,'ugc');assert.equal(command.videoOnly,true);assert.equal(command.conversationUrl,null);assert.match(command.prompt,/สถานที่จริงในไทย: สวน/);assert.doesNotMatch(command.prompt,/STYLE_CONFIG:/);
      const videoPath=join(command.output,'video.mp4');copyFileSync(video,videoPath);
      const cp={jobId:command.jobId,requestId:command.requestId,stage:'ugc',prompt:command.prompt,sendAttempted:true,identityBound:true,completed:true,downloadedPath:videoPath,downloadedSha256:rawSha,videoOnly:true,conversationUrl:'https://www.meta.ai/prompt/native-video'};
      event({type:'submitting',checkpoint:{...cp,completed:false}});event({type:'downloaded',checkpoint:cp});return {type:'downloaded',checkpoint:cp};
    };
    const first=new ContentCoordinator(f.service,runner,{autopilotPlanner:true,operatorJobId:selected.id});
    await first.tick(true);
    assert.equal(f.service.getJob(selected.id).stage,'ugc');
    // The model claimed 34; the independent counter's 35 is what must be stored.
    assert.equal(f.service.getJob(selected.id).studio?.nativePlan?.speech_and_native_overlay.syllable_count,35);
    assert.equal(f.service.getJob(selected.id).studio?.caption.text,caption);
    await first.stop();
    const coordinator=new ContentCoordinator(f.service,runner,{autopilotPlanner:true,operatorJobId:selected.id});
    for(let step=0;step<6;step++)await coordinator.tick(true);
    const job=f.service.getJob(selected.id);
    assert.deepEqual(calls.map(c=>c.stage),['analysis','ugc'],job.error??undefined);
    assert.equal(f.store.packages().length,1,JSON.stringify({state:job.state,error:job.error,technical:job.technical}));
    assert.equal(f.store.packages()[0]!.video.sha256,rawSha);
    assert.equal(job.studio?.caption.text,caption);
    assert.notEqual(calls[0]!.requestId,calls[1]!.requestId);
    await coordinator.stop();
  } finally {f.close();}
});

test('native planner repairs once in its original conversation, then holds on conflict', async () => {
  const prompt = withStyleConfig(SHARED_PRODUCTION_PROMPT, defaultStyleConfig());
  const { f, product, presenter } = await setupAutopilotFixture(prompt, {'1':'รองเท้าเด็ก'});
  try {
    const batch = startDaily(f.service, 'native-conflict', new Date().toISOString(), ['1:1']);
    const jobs = isolateSingleProductJobs(f, batch.id, '1', product.id);
    const selected = jobs[0]!;
    f.service.repos.settings.set({key:'workspace:controls',value:{state:'applied',desired:{production:false}}});
    const calls: Parameters<MetaRunner>[0][] = [];
    const runner: MetaRunner = async (command, event) => {
      calls.push(command);
      assert.equal(command.stage,'analysis');
      assert.deepEqual(command.references.map(r=>r.id),[presenter.id,product.id]);
      if(calls.length===2){
        assert.equal(command.analysisRepair,true);
        assert.equal(command.conversationUrl,'https://www.meta.ai/prompt/native-original');
        assert.equal(command.parentPrompt,calls[0]!.prompt);
      }
      mkdirSync(command.output,{recursive:true});
      const textPath=join(command.output,'response.txt');
      writeFileSync(textPath,calls.length===1?'not JSON':JSON.stringify({input_conflict:{has_conflict:true,reason:'ภาพไม่ตรง'}}));
      const cp={jobId:command.jobId,requestId:command.requestId,stage:'analysis',prompt:command.prompt,sendAttempted:true,identityBound:true,completed:true,nativePlan:true,textPath,textSha256:sha256(readFileSync(textPath)),conversationUrl:'https://www.meta.ai/prompt/native-original',...(command.analysisRepair?{analysisRepair:true}:{})};
      event({type:'submitting',checkpoint:{...cp,completed:false}});
      event({type:'text',checkpoint:cp});
      return {type:'text',checkpoint:cp};
    };
    const first=new ContentCoordinator(f.service,runner,{autopilotPlanner:true,operatorJobId:selected.id});
    await first.tick(true);
    assert.equal(calls.length,1,'original analysis was sent once');
    await first.stop();
    const coordinator=new ContentCoordinator(f.service,runner,{autopilotPlanner:true,operatorJobId:selected.id});
    const steps: unknown[]=[];
    for(let step=0;step<6;step++){await coordinator.tick(true);const j=f.service.getJob(selected.id);steps.push({state:j.state,stage:j.stage,error:j.error});}
    const details=f.service.getJob(selected.id);
    assert.equal(calls.length,2,JSON.stringify({steps,runs:f.store.runs(),batch:f.service.getBatchState(batch.id),runId:details.runId,dataCheck:details.studio?.dataCheck,ownership:coordinator.ownershipError}));
    assert.equal(f.service.getJob(selected.id).state,'NEEDS_FIX');
    assert.match(f.service.getJob(selected.id).error??'',/PAUSED_INPUT_CONFLICT/);
    assert.equal(f.store.packages().length,0);
    await coordinator.stop();
  } finally {f.close();}
});

test('native planner never asks for a second repair after two invalid responses', async () => {
  const { f, product } = await setupAutopilotFixture(withStyleConfig(SHARED_PRODUCTION_PROMPT,defaultStyleConfig()), {'1':'รองเท้าเด็ก'});
  try {
    const batch=startDaily(f.service,'native-invalid',new Date().toISOString(),['1:1']);
    const selected=isolateSingleProductJobs(f,batch.id,'1',product.id)[0]!;
    f.service.repos.settings.set({key:'workspace:controls',value:{state:'applied',desired:{production:false}}});
    let sends=0;
    const runner:MetaRunner=async(command,event)=>{
      sends++;assert.equal(command.stage,'analysis');mkdirSync(command.output,{recursive:true});
      const textPath=join(command.output,'response.txt');writeFileSync(textPath,'not JSON');
      const cp={jobId:command.jobId,requestId:command.requestId,stage:'analysis',prompt:command.prompt,sendAttempted:true,identityBound:true,completed:true,nativePlan:true,textPath,textSha256:sha256(readFileSync(textPath)),conversationUrl:'https://www.meta.ai/prompt/native-invalid',...(command.analysisRepair?{analysisRepair:true}:{})};
      event({type:'submitting',checkpoint:{...cp,completed:false}});event({type:'text',checkpoint:cp});return {type:'text',checkpoint:cp};
    };
    const coordinator=new ContentCoordinator(f.service,runner,{autopilotPlanner:true,operatorJobId:selected.id});
    for(let i=0;i<6;i++)await coordinator.tick(true);
    assert.equal(sends,2);
    assert.equal(f.service.getJob(selected.id).state,'NEEDS_FIX');
    assert.match(f.service.getJob(selected.id).error??'',/ROUND1_VALIDATION_FAILED/);
    await coordinator.stop();
  }finally{f.close();}
});

test('Turn 1 visual conflict gate stops each job with no video dispatch', async () => {
  const { f, product } = await setupAutopilotFixture(SHARED_PRODUCTION_PROMPT, {
    '1': 'กระทะเคลือบหินอ่อน 28 ซม.',
  });
  try {
    const batch = startDaily(f.service, 'autopilot-conflict', new Date().toISOString(), ['1:1']);
    const targetJobs = isolateSingleProductJobs(f, batch.id, '1', product.id);
    assert.equal(targetJobs.length, 3);

    let analysisCalls = 0;
    let ugcCalls = 0;
    const runner: MetaRunner = async (command, event) => {
      mkdirSync(command.output, { recursive: true });
      if (command.stage === 'analysis') {
        analysisCalls++;
        const text =
          analysisCalls === 1
            ? 'ขออภัย ระบบตอบเป็นข้อความธรรมดาไม่ใช่ JSON'
            : JSON.stringify({
                version: 2,
                conflict: true,
                conflictReason: 'ชื่อสินค้าเป็นกระทะแต่ภาพเป็นรองเท้าแตะ',
                archetype: 'FOOTWEAR',
                kidsFootwear: false,
                visualFacts: [],
              });
        const textPath = join(command.output, 'response.txt');
        writeFileSync(textPath, text);
        const cp = {
          jobId: command.jobId,
          requestId: command.requestId,
          stage: 'analysis',
          prompt: command.prompt,
          sendAttempted: true,
          identityBound: true,
          completed: true,
          textPath,
          textSha256: sha256(readFileSync(textPath)),
          conversationUrl: 'https://www.meta.ai/prompt/conflict-' + analysisCalls,
        };
        writeFileSync(join(command.output, 'analysis-checkpoint.json'), JSON.stringify(cp));
        event({ type: 'submitting', checkpoint: { ...cp, completed: false } });
        event({ type: 'text', checkpoint: cp });
        return { type: 'text', checkpoint: cp };
      }
      ugcCalls++;
      throw new Error('ugc must never be invoked when Turn 1 reports visual conflict');
    };

    const coordinator = new ContentCoordinator(f.service, runner, { autopilotPlanner: true });
    for (let step = 0; step < 6; step++) {
      await coordinator.tick();
    }

    assert.equal(analysisCalls, 4, 'three job-specific plans plus one correction');
    assert.equal(ugcCalls, 0, 'zero video generation calls on conflict');
    for (const j of targetJobs.map(t => f.service.getJob(t.id))) {
      assert.equal(j.state, 'NEEDS_FIX');
      assert.match(j.error ?? '', /ชื่อสินค้าเป็นกระทะแต่ภาพเป็นรองเท้าแตะ/);
      assert.equal(j.studio?.conflict, 'ชื่อสินค้าเป็นกระทะแต่ภาพเป็นรองเท้าแตะ');
    }
  } finally {
    f.close();
  }
});

test('10-Archetype Presenter vs Hands-On POV auto-switch, kids footwear chest-hold safety rule, and Mai-Yamok stripping', () => {
  assert.equal(PRODUCT_ARCHETYPES.length, 10);
  for (const handsMode of ['GADGET_IT_TOOLS', 'STATIONERY_FLAT_MISC', 'HOME_KITCHEN_CLEANING'] as const) {
    assert.equal(defaultPresentationMode(handsMode), 'hands_pov');
  }
  for (const presenterMode of [
    'FOOTWEAR',
    'APPAREL',
    'BAGS_ACCESSORIES',
    'BEAUTY_PERSONAL_CARE',
    'SPORTS_OUTDOOR_CAMP',
    'CONSUMABLES_HEALTH_PET_KIDS',
    'LARGE_INSITU_AUTO',
  ] as const) {
    assert.equal(defaultPresentationMode(presenterMode), 'presenter');
  }

  assert.equal(inferProductArchetype('สายชาร์จเร็ว USB Type-C'), 'GADGET_IT_TOOLS');
  assert.equal(inferProductArchetype('สมุดโน้ตสันห่วง ปากกาเจล'), 'STATIONERY_FLAT_MISC');
  assert.equal(inferProductArchetype('เซรั่มบำรุงผิวหน้า ครีมกันแดด'), 'BEAUTY_PERSONAL_CARE');
  assert.equal(inferProductArchetype('เต็นท์แคมป์ปิ้งพับได้'), 'SPORTS_OUTDOOR_CAMP');
  assert.equal(isKidsFootwearTitle('รองเท้าเด็กอนุบาล ลายหมี นุ่มเบา'), true);
  assert.equal(isKidsFootwearTitle('รองเท้าผ้าใบผู้หญิงสีขาว'), false);

  assert.equal(stripThaiMaiYamok('ใส่เดินชิลๆ เบาๆ สบายๆ ทุกวัน'), 'ใส่เดินชิลชิล เบาเบา สบายสบาย ทุกวัน');
  assert.ok(!stripThaiMaiYamok('ดีมากๆๆๆ').includes('ๆ'));

  const kidsPlan = parseAutopilotProductPlan(
    JSON.stringify({
      version: 1,
      conflict: false,
      conflictReason: null,
      archetype: 'FOOTWEAR',
      kidsFootwear: false,
      visualFacts: ['รองเท้าแตะรัดส้นเด็กสีชมพู', 'สายคาดนุ่ม'],
      variants: [
        {
          channelSlot: 1,
          presentationMode: 'presenter',
          location: 'ห้องนั่งเล่นพื้นไม้สะอาด',
          outfit: 'เสื้อยืดสีครีมสุภาพ',
          cameraFraming: 'มุมแนวตั้ง 9:16 ครึ่งตัว',
          singleAction: 'ถือรองเท้าเด็กคู่จริงระดับอกพลิกให้เห็นสายรัดส้น',
          speechTh: 'คู่นี้สีหวานน่ารัก ถือดูใกล้ๆ งานเย็บเรียบร้อยเบาๆ ดีเลย',
          hookTextTh: 'รองเท้าเด็กสีหวาน งานเนี๊ยบ',
          caption: exactCaption('รองเท้าเด็กรัดส้นสีชมพูทรงน่ารักงานเรียบร้อยใส่เดินเล่นสบายดูดีทุกมุม', [
            '#ของฮิตแอปส้ม',
            '#ShopeeFashion',
            '#รองเท้าเด็ก',
            '#แฟชั่นเด็ก',
          ]),
        },
      ],
    }),
    'รองเท้าเด็กอนุบาล ลายหมีสีชมพู',
  );
  assert.equal(kidsPlan.kidsFootwear, true, 'kids title enforces kidsFootwear safety flag even if model omitted it');
  assert.equal(kidsPlan.variants.length, 3, 'partial variant array deterministically expands to 3 channel slots');
  for (const v of kidsPlan.variants) {
    assert.ok(!v.speechTh.includes('ๆ'), 'parsed speechTh strips Mai-Yamok');
  }

  const kidsPrompt = compileAutopilotTurn2Prompt({
    productTitle: 'รองเท้าเด็กอนุบาล ลายหมีสีชมพู',
    plan: kidsPlan,
    variantIndex: 0,
    settings: { hookOverlay: true },
  });
  assert.ok(kidsPrompt.includes('ห้ามนำรองเท้าเด็กมาสวมเท้าผู้ใหญ่เด็ดขาด'));
  assert.ok(kidsPrompt.includes('พูดหน้ากล้องภาษาไทย'));

  const gadgetPlan = parseAutopilotProductPlan(
    JSON.stringify({
      version: 1,
      conflict: false,
      conflictReason: null,
      archetype: 'STATIONERY_FLAT_MISC',
      kidsFootwear: false,
      visualFacts: ['สมุดแพลนเนอร์ปกแข็งสีเขียว'],
      variants: [
        {
          channelSlot: 1,
          presentationMode: 'hands_pov',
          location: 'โต๊ะอ่านหนังสือไม้สีอ่อน',
          outfit: 'แขนเสื้อเชิ้ตสีขาว',
          cameraFraming: 'มุมกด 9:16 เห็นหน้ากระดาษชัด',
          singleAction: 'มือเปิดปกสมุดแพลนเนอร์ช้าๆ ให้เห็นเนื้อกระดาษด้านใน',
          speechTh: 'สมุดเล่มนี้กางได้สุดหน้า เขียนจดงานรายวันง่ายๆ สบายตาดีมาก',
          hookTextTh: 'สมุดกางสุดหน้า จดงานสบายตา',
          caption: exactCaption('สมุดแพลนเนอร์ปกแข็งกางเขียนง่ายกระดาษสะอาดตาจัดตารางงานได้เป็นระเบียบ', [
            '#ของเด็ดแอปส้ม',
            '#ShopeeVideoTH',
            '#สมุดแพลนเนอร์',
            '#เครื่องเขียน',
          ]),
        },
      ],
    }),
    'สมุดแพลนเนอร์ปกแข็ง A5',
  );
  const handsPrompt = compileAutopilotTurn2Prompt({
    productTitle: 'สมุดแพลนเนอร์ปกแข็ง A5',
    plan: gadgetPlan,
    variantIndex: 0,
    settings: { hookOverlay: true },
  });
  assert.ok(handsPrompt.includes('Hands-On POV'));
  assert.ok(handsPrompt.includes('เก็บใบหน้าและศีรษะอยู่นอกเฟรมตลอดคลิป'));
  assert.ok(handsPrompt.includes('Voiceover'));
  assert.ok(!handsPrompt.includes('#ShopeeFashion'));
});

test('downloaded Meta video is registered as-is with no burn-in, and legacy HOOK_OVERLAY settings change nothing', async () => {
  const { f, product } = await setupAutopilotFixture(SHARED_PRODUCTION_PROMPT, {
    '1': 'รองเท้าผ้าใบมินิมอลสีขาว',
    '2': 'รองเท้าผ้าใบมินิมอลสีดำ',
  });
  try {
    const rawSourceMp4 = makeVerticalVideo(f.root, 'source-360x640.mp4', 360, 640, 10);
    const rawSourceSha = sha256(readFileSync(rawSourceMp4));

    const batch = startDaily(f.service, 'autopilot-ffmpeg-hook', new Date().toISOString(), ['1:1']);
    const ch1Jobs = isolateSingleProductJobs(f, batch.id, '1', product.id);
    const ch1Job = ch1Jobs[0]!;
    for (const peer of ch1Jobs.slice(1)) {
      peer.state = 'CANCELLED';
      f.service.saveJob(peer);
    }

    const fashionCaption = exactCaption('รองเท้าผ้าใบสีขาวทรงคลีนใส่เดินสบายแมตช์ง่ายเข้ากับชุดลำลองได้ทุกโอกาส', [
      '#ของฮิตแอปส้ม',
      '#ShopeeFashion',
      '#รองเท้าผ้าใบ',
      '#แต่งตัวมินิมอล',
    ]);

    const runner: MetaRunner = async (command, event) => {
      mkdirSync(command.output, { recursive: true });
      if (command.stage === 'analysis') {
        const textPath = join(command.output, 'response.txt');
        writeFileSync(
          textPath,
          JSON.stringify({
            version: 2,
            conflict: false,
            conflictReason: null,
            archetype: 'FOOTWEAR',
            kidsFootwear: false,
            visualFacts: ['รองเท้าผ้าใบสีขาวทรงคลีน', 'พื้นยางสีครีม'],
            plan: {
                presentationMode: 'presenter',
                location: 'ทางเดินหน้าร้านคาเฟ่แสงธรรมชาติ',
                outfit: 'กางเกงขายาวสีเบจและเสื้อเชิ้ตสีฟ้าอ่อน',
                cameraFraming: 'มุมเฉียง 3/4 เต็มตัวเห็นรองเท้าขณะก้าวเดินชัดเจน',
                singleAction: 'ก้าวเดินช้าๆ 2 ก้าวแล้วหยุดยืนมุมเฉียงให้เห็นทรงรองเท้าชัด',
                speechTh: 'คู่นี้ทรงคลีนใส่เดินสบายมาก แมตช์ชุดไปเที่ยวหรือทำงานก็ลงตัว',
                hookTextTh: 'ทรงคลีนใส่ง่าย แมตช์ทุกลุค',
                caption: fashionCaption,
            },
          }),
        );
        const cp = {
          jobId: command.jobId,
          requestId: command.requestId,
          stage: 'analysis',
          prompt: command.prompt,
          sendAttempted: true,
          identityBound: true,
          completed: true,
          textPath,
          textSha256: sha256(readFileSync(textPath)),
          conversationUrl: 'https://www.meta.ai/prompt/hook-plan',
        };
        writeFileSync(join(command.output, 'analysis-checkpoint.json'), JSON.stringify(cp));
        event({ type: 'submitting', checkpoint: { ...cp, completed: false } });
        event({ type: 'text', checkpoint: cp });
        return { type: 'text', checkpoint: cp };
      }

      const videoPath = join(command.output, 'video.mp4');
      copyFileSync(rawSourceMp4, videoPath);
      const cp = {
        jobId: command.jobId,
        requestId: command.requestId,
        stage: 'ugc',
        prompt: command.prompt,
        sendAttempted: true,
        identityBound: true,
        completed: true,
        downloadedPath: videoPath,
        downloadedSha256: sha256(readFileSync(videoPath)),
        videoOnly: true,
        conversationUrl: 'https://www.meta.ai/prompt/hook-video',
      };
      writeFileSync(join(command.output, 'ugc-checkpoint.json'), JSON.stringify(cp));
      event({ type: 'submitting', checkpoint: { ...cp, completed: false } });
      event({ type: 'result', checkpoint: cp });
      return { type: 'result', checkpoint: cp };
    };

    const coordinator = new ContentCoordinator(f.service, runner, { autopilotPlanner: true });
    await coordinator.tick(true);
    await coordinator.tick(true);
    await coordinator.tick(true);

    const updated = f.service.getJob(ch1Job.id);
    assert.equal(updated.state, 'APPROVED');
    assert.equal(updated.studio?.rawVideoSha256, rawSourceSha, 'preserves original Meta video SHA-256');
    assert.equal(updated.studio?.hookBurnedAt, undefined, 'nothing is burned after download');

    const outDir = f.service.outputPath(updated);
    const rawSavedPath = join(outDir, 'video.mp4');
    assert.equal(existsSync(join(outDir, 'video-hooked.mp4')), false, 'no burn-in artifact is produced');
    assert.equal(existsSync(join(outDir, 'hook.ass')), false, 'no overlay script is produced');
    assert.equal(sha256(readFileSync(rawSavedPath)), rawSourceSha, 'registered file is the original Meta download');

    const videoAsset = f.store.asset(updated.videoAssetId!)!;
    assert.equal(videoAsset.path, rawSavedPath);
    assert.equal(videoAsset.sha256, rawSourceSha);
    assert.equal(updated.technical?.sha256, videoAsset.sha256);

    const verified = await verifyVideo(rawSavedPath, 10, true);
    assert.equal(verified.technicalPass, true);
    assert.equal(verified.audioStreams, 1);

    // Toggle HOOK_OVERLAY: OFF in a fresh fixture -> keeps raw video.mp4 directly without burning overlay
    const offSetup = await setupAutopilotFixture(
      compileAutopilotPrompt(SHARED_PRODUCTION_PROMPT, { hookOverlay: false }),
      { '1': 'รองเท้าผ้าใบมินิมอลสีดำ' },
    );
    try {
      const offBatch = startDaily(offSetup.f.service, 'autopilot-hook-off', new Date().toISOString(), ['1:1']);
      const offJobs = isolateSingleProductJobs(offSetup.f, offBatch.id, '1', offSetup.product.id);
      const offJob = offJobs[0]!;
      for (const peer of offJobs.slice(1)) {
        peer.state = 'CANCELLED';
        offSetup.f.service.saveJob(peer);
      }
      const offCoord = new ContentCoordinator(offSetup.f.service, runner, { autopilotPlanner: true });
      await offCoord.tick(true);
      await offCoord.tick(true);
      await offCoord.tick(true);

      const offUpdated = offSetup.f.service.getJob(offJob.id);
      assert.equal(offUpdated.state, 'APPROVED');
        assert.equal(offUpdated.studio?.hookBurnedAt, undefined);
      assert.equal(offUpdated.technical?.sha256, rawSourceSha, 'HOOK_OVERLAY: OFF registers raw video.mp4 directly');
      assert.equal(existsSync(join(offSetup.f.service.outputPath(offUpdated), 'video-hooked.mp4')), false);
    } finally {
      offSetup.f.close();
    }
  } finally {
    f.close();
  }
});

test('Concurrent account broker can plan the same product independently across channels', async () => {
  const { f, product } = await setupAutopilotFixture(SHARED_PRODUCTION_PROMPT, {
    '1': 'กระเป๋าสะพายไหล่ผ้าแคนวาส',
  });
  try {
    const batch = startDaily(f.service, 'autopilot-dedup', new Date().toISOString(), ['1:1']);
    const fullBatch = f.service.getBatch(batch.id);
    for (const j of fullBatch.jobs) {
      if (j.product.itemId === '1') {
        j.product.productAssetId = product.id;
      } else {
        j.state = 'CANCELLED';
      }
      f.service.saveJob(j);
    }

    const submittedItems: string[] = [];
    const brokerRunner: MetaRunner = Object.assign(
      (async (command, event) => {
        const job = f.service.getJob(command.jobId);
        submittedItems.push(`${job.product.itemId}:${job.channelId}:${command.stage}`);
        const cp = {
          jobId: command.jobId,
          requestId: command.requestId,
          stage: command.stage,
          prompt: command.prompt,
          sendAttempted: true,
          identityBound: true,
          conversationUrl: `https://www.meta.ai/prompt/dedup-${command.requestId}`,
        };
        event({ type: 'submitting', checkpoint: cp });
        event({ type: 'submitted', checkpoint: cp });
        return { type: 'waiting', checkpoint: cp };
      }) as MetaRunner,
      { accountBroker: true as const, close: async () => {} },
    );

    f.store.cache('production-queue-settings', {
      revision: 1,
      value: { concurrency: 3, batchSize: null, deviceOrder: [], channelOrder: {} },
    });
    const coordinator = new ContentCoordinator(f.service, brokerRunner, { autopilotPlanner: true });

    await coordinator.tick();
    await coordinator.tick();

    assert.deepEqual(
      submittedItems,
      ['1:channel-01:analysis', '1:channel-02:analysis'],
      'Each channel has its own job-specific analysis',
    );
  } finally {
    f.close();
  }
});

