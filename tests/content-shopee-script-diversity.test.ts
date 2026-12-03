import test from 'node:test';
import assert from 'node:assert/strict';
import {contentFixture,fixturePng} from './content-fixtures.js';
import {startDaily} from '../src/content/daily.js';
import {saveImage} from '../src/content/media.js';
import {jobIndex} from '../src/content/job-index.js';
import {renderProductionPrompt} from '../src/content/prompt-render.js';
import {buildShopeeScriptAvoidanceDirective,directProblems,prepareDirect} from '../src/content/direct.js';
import {productionRetryLatestFingerprint} from '../src/content/production-retry.js';
import {
  SHOPEE_SCRIPT_ARCS_13,
  SHOPEE_SPOKEN_CTAS_11,
  defaultShopeePromptStudio,
  hasLegacyShopeeDefaultTemplates,
  parseShopeePromptStudio,
  serializeShopeePromptStudio,
  shopeePromptInputs,
  validateShopeePromptStudio,
} from '../src/content/shopee-prompt-studio.js';
import {SHOPEE_DEFAULT_TEMPLATES} from '../src/content/shopee-turn-templates.js';
import {
  isKhaRiaoInappropriate,
  parseShopeePlan,
  stripSceneBeatMetaLeak,
} from '../src/content/shopee-turn-plan.js';

function makePlanPayload(overrides: {
  category?: 'FASHION_FOOTWEAR' | 'GADGET_TECH';
  headline?: string | null;
  subtext?: string | null;
  script?: string;
  beats?: string[];
  caption?: string;
}) {
  const category = overrides.category ?? 'FASHION_FOOTWEAR';
  const isFashion = category.startsWith('FASHION_');
  const headline = overrides.headline === undefined ? 'ทรงเรียบเนี๊ยบ ใส่ลุยสบาย' : overrides.headline;
  const subtext = overrides.subtext === undefined ? 'สายนุ่มไม่บาดเท้า' : overrides.subtext;
  return {
    input_conflict: {has_conflict: false, reason: null},
    product_blueprint: {
      detected_category: category,
      is_fashion_item: isFashion,
      dominant_product_color: 'สีดำด้าน',
      recommended_color_palette: 'warm_ivory',
      visual_stopper: 'ดีไซน์พื้นหนางานสานระบายอากาศตรงปก',
      buyer_pain_or_desire: 'สวมง่ายเดินคล่องทั้งวันในลุคประจำวัน',
      color_contrast_and_scale_lock: 'กางเกงยีนส์สีเข้มตัดกับตัวสินค้าในห้องสะอาดโปร่งโล่งตามสัดส่วนจริง',
      product_style_dna: 'รองเท้าแตะลุคลำลองวัสดุน้ำหนักเบา',
      locked_presentation_mode: isFashion ? 'HAND_HOLD_ONLY' : 'PRESENTER_DEMO',
      locked_scene_lighting_outfit_anchor: 'ห้องนั่งเล่นโทนสว่าง แสงธรรมชาติข้างหน้าต่าง เสื้อเชิ้ตขาวคู่กางเกงยีนส์เข้ม',
    },
    cover_plan: {
      cover_preset_style: isFashion ? 'handwritten_doodle' : 'tech_spec',
      cover_color_palette: isFashion ? 'warm_ivory' : 'cyber_slate',
      cover_headline_th: headline,
      cover_badge_or_subtext_th: subtext,
      cover_generation_prompt: 'Single continuous full-frame smartphone lens shot holding single hero item centered at 38%-76% height with 18% visible floor margin, empty top 25% ceiling and empty top-right shopping bag zone',
    },
    first_frame_plan: {
      starting_pose_and_camera: 'ถือสินค้าชัดเจนระดับอกในห้องสะอาดโปร่งโล่ง',
      video_hook_overlay_th: null,
      kinematic_bridge_to_video: 'เอียงมุมโชว์ผิววัสดุและรายละเอียดรอบชิ้นต่อเนื่อง',
      first_frame_generation_prompt: 'Single-pass 9:16 smartphone frame matching PRODUCT_REFERENCE 100% in minimalist room',
    },
    video_plan: {
      thai_script: overrides.script ?? 'เห็นทรงจริงคู่นี้แล้ววางไม่ลงเลย งานเย็บเรียบร้อยมาก พื้นรับส้นเต็มฝ่าเท้าใส่ลุยได้ทั้งวัน ลองกดเช็กสีและไซซ์ที่ถุงส้มซ้ายล่างดูนะ',
      voice_prosody_direction: 'น้ำเสียงคนใช้จริงเล่าให้ฟัง ชัดถ้อยชัดคำ เริ่มพูดทันทีไม่ถอนหายใจ และปิดปากยิ้มธรรมชาติท้ายคลิป',
      video_generation_prompt: '0.0-2.0s เอียงสินค้าโชว์จุดเด่น -> 2.0-6.5s หมุนมุมเช็กงานตัดเย็บในเฟรมเดิม -> 6.5-10.0s โชว์สินค้าเต็มทรงคมชัดพร้อมยิ้มเงียบธรรมชาติ',
    },
    creative_fx_plan: {
      recommended_preset: isFashion ? 'handwritten_doodle' : 'tech_spec',
      color_palette: isFashion ? 'warm_ivory' : 'cyber_slate',
      visual_shimmer_fx: null,
      handwritten_doodles: 'เส้นวาดบางชี้เข้าขอบดีเทลวัสดุสินค้าจริง',
      icons_and_stickers: 'ไอคอนมินิมอลโซนว่างบนซ้าย',
      scene_short_text_beats: overrides.beats ?? ['0.4-3.0s: วัสดุเบาสบาย', '3.2-6.5s: งานตรงปก'],
      negative_space_placement_lock: 'Shopee Video Feed Safe Slots: เว้นขอบบน 12% ขอบขวา 18% ขอบล่าง 26% โล่ง 100%',
    },
    caption_raw: overrides.caption ?? (
      isFashion
        ? 'รองเท้าใส่ลำลองงานเรียบร้อยน้ำหนักเบาสวมง่ายเข้ากับหลายชุดเช็กสีที่มีตอนนี้ได้เลย #ของฮิตแอปส้ม #ShopeeFashion #รองเท้าลำลอง #ใส่สบาย'
        : 'พาวเวอร์แบงค์ดีไซน์บางเบาพกสะดวกชาร์จได้คล่องตัวเหมาะกับการพกติดกระเป๋าทุกวัน #ของฮิตแอปส้ม #ShopeeVideoTH #พาวเวอร์แบงค์ #แกดเจ็ต'
    ),
  };
}

test('P59 template purges literal cliché copy anchors, enforces scriptArc/spokenCta, and auto-upgrades P56 defaults', () => {
  const planning = SHOPEE_DEFAULT_TEMPLATES.planning;
  assert.doesNotMatch(planning, /ใช้ "ขาเรียว" เสมอ|เช่น 'ขาเรียวทันตา'|ทรงสวย ขับขาเรียว|คำสั้น 2-3 คำในพื้นที่ว่างฉากหลัง|คำสั้นจุดขาย 2-3 คำในพื้นที่ว่างฉากหลัง/u);
  assert.match(planning, /VARIATION_SEED\.scriptArc/);
  assert.match(planning, /VARIATION_SEED\.spokenCta/);

  // Existing required template invariants stay intact
  assert.match(planning, /Visual Image Reference Authority 100%/);
  assert.match(planning, /Single continuous full-frame smartphone lens shot/);
  assert.match(planning, /โซนถุงช้อปปิ้งมุมขวาบน/);
  assert.match(planning, /dominant_product_color/);
  assert.match(planning, /NO waist-up portrait cutaways/);
  assert.match(planning, /"นุ่มนุ่ม".*"ชัดชัด"/u);
  assert.doesNotMatch(planning, /"นุ่ม นุ่ม"|"ชัด ชัด"/u);
  assert.match(planning, /ไม่ถอนหายใจ[\s\S]*ไม่หัวเราะ/u);

  const p56SavedRaw = `SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles: {color_palette: 'espresso_cream'},
    customNote: '',
    templates: {
      planning: '# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\ndominant_product_color\nใช้ "ขาเรียว" เสมอ ห้ามเขียน "ขาเพรียว"\n  "caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
      cover: SHOPEE_DEFAULT_TEMPLATES.cover,
      video: SHOPEE_DEFAULT_TEMPLATES.video,
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(p56SavedRaw), true);
  const upgraded = parseShopeePromptStudio(p56SavedRaw);
  assert.equal(upgraded.templates.planning, SHOPEE_DEFAULT_TEMPLATES.planning);
  assert.equal(upgraded.styles.color_palette, 'espresso_cream');
  assert.doesNotThrow(() => validateShopeePromptStudio(serializeShopeePromptStudio(upgraded)));

  const customP59Raw = `SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
    styles: {},
    customNote: '',
    templates: {
      ...SHOPEE_DEFAULT_TEMPLATES,
      planning: `${SHOPEE_DEFAULT_TEMPLATES.planning}\n# CUSTOM_OPERATOR_RULE`,
    },
  })}`;
  assert.equal(hasLegacyShopeeDefaultTemplates(customP59Raw), false);
  assert.match(parseShopeePromptStudio(customP59Raw).templates.planning, /# CUSTOM_OPERATOR_RULE$/);
});

test('P59 prime-modulus scriptArc (13) and spokenCta (11) escape the 6-channel +6 modulo trap', () => {
  assert.equal(SHOPEE_SCRIPT_ARCS_13.length, 13);
  assert.equal(SHOPEE_SPOKEN_CTAS_11.length, 11);
  for (const text of [...SHOPEE_SCRIPT_ARCS_13, ...SHOPEE_SPOKEN_CTAS_11]) {
    assert.doesNotMatch(text, /ขาเรียว|ขาเพรียว|หยุดก่อน|ตะกร้า|ลิงก์|ชี้เป้า|ๆ|[0-9]/u, text);
  }

  const studio = defaultShopeePromptStudio();
  const title = 'รองเท้าบูทสั้นสไตล์ฝรั่งเศส';
  const consecArcs = new Set<string>();
  const consecCtas = new Set<string>();
  const consecFramings = new Set<string>();
  const consecCameras = new Set<string>();
  for (let index = 1; index <= 13; index++) {
    const seed = JSON.parse(shopeePromptInputs(studio, title, index).VARIATION_SEED) as Record<string, string>;
    consecArcs.add(seed.scriptArc!);
    if (index <= 11) consecCtas.add(seed.spokenCta!);
    if (index <= 4) {
      consecFramings.add(seed.footwearOrDetailFraming!);
      consecCameras.add(seed.openingCamera!);
    }
  }
  assert.equal(consecArcs.size, 13);
  assert.equal(consecCtas.size, 11);
  assert.equal(consecFramings.size, 4);
  assert.equal(consecCameras.size, 4);

  // +6 round-robin stride for a single channel must still hit all 4/11/13 variants
  const strideFramings = new Set<string>();
  const strideCameras = new Set<string>();
  const strideCtas = new Set<string>();
  const strideArcs = new Set<string>();
  for (let k = 0; k < 13; k++) {
    const idx = 1 + k * 6;
    const seed = JSON.parse(shopeePromptInputs(studio, title, idx).VARIATION_SEED) as Record<string, string>;
    strideArcs.add(seed.scriptArc!);
    if (k < 11) strideCtas.add(seed.spokenCta!);
    if (k < 4) {
      strideFramings.add(seed.footwearOrDetailFraming!);
      strideCameras.add(seed.openingCamera!);
    }
  }
  assert.equal(strideFramings.size, 4);
  assert.equal(strideCameras.size, 4);
  assert.equal(strideCtas.size, 11);
  assert.equal(strideArcs.size, 13);
});

test('P59 prepareDirect injects cross-channel directPeers and recent same-channel anti-duplication memory without perturbing 3-arg previews or latestFingerprint', async () => {
  const f = contentFixture();
  try {
    const presenter = await saveImage(f.root, f.store, fixturePng, 'presenter');
    const product = await saveImage(f.root, f.store, fixturePng, 'product');
    const studioText = serializeShopeePromptStudio(defaultShopeePromptStudio());
    for (const c of f.store.channels()) {
      f.service.updateChannel(c.id, c.revision, {
        name: c.name,
        style: c.style,
        angle: c.angle,
        duration: 10,
        language: 'ไทย',
        audio: true,
        imageFirst: true,
        subtitles: false,
        presenterAssetId: presenter.id,
      });
    }
    const ch1 = f.store.channels()[0]!;
    f.service.updateProductionPrompt(ch1.id, ch1.revision, {preset: 'fashion-ugc', text: studioText});

    const batch = startDaily(f.service, 'p59-anti-dup', new Date().toISOString(), ['1:1', '1:2']);
    const ch1Job1 = batch.jobs.find(j => j.channelId === 'channel-01' && j.product.itemId === '1')!;
    const ch2Job1 = batch.jobs.find(j => j.channelId === 'channel-02' && j.product.itemId === '1')!;
    const ch1Job2 = batch.jobs.find(j => j.channelId === 'channel-01' && j.product.itemId === '2')!;
    for (const j of [ch1Job1, ch2Job1, ch1Job2]) {
      j.product.productAssetId = product.id;
      f.service.saveJob(j);
    }

    // Before any completed peer or prior channel plans exist, prepareDirect matches 3-arg renderProductionPrompt identically
    await prepareDirect(f.service, ch1Job1);
    const ch1Idx = jobIndex(f.store.db, ch1Job1.id)!;
    assert.equal(ch1Job1.plan.videoPrompt, renderProductionPrompt(ch1Job1.product.title, ch1Job1.studio!.template, ch1Idx));
    assert.equal(buildShopeeScriptAvoidanceDirective(f.service, ch1Job1), undefined);
    assert.deepEqual(directProblems(f.service, ch1Job1), []);

    // Record baseline retry fingerprint for ch2Job1 before ch1Job1 saves its plan
    const fpBefore = productionRetryLatestFingerprint(f.service, ch2Job1);

    const parsedPlan = parseShopeePlan(
      JSON.stringify(makePlanPayload({
        headline: 'หนังนิ่ม ทรงมินิมอล',
        script: 'ใครหาคัทชูใส่ทำงานทั้งวันต้องดูคู่นี้เลย งานหนังนิ่มรับอุ้งเท้าดีมาก แมตช์สแลคหรือยีนส์ก็เข้าชุดง่าย แวะเช็กสีและไซซ์ที่ถุงส้มซ้ายล่างได้เลย',
      })),
      ch1Job1.product.title,
      ch1Idx,
      false,
    );
    assert.equal(parsedPlan.kind, 'valid', JSON.stringify(parsedPlan));
    if (parsedPlan.kind !== 'valid') return;
    ch1Job1.studio!.shopeePlan = parsedPlan.plan;
    f.service.saveJob(ch1Job1);

    // Same-product peer channel receives ANTI-DUPLICATION MEMORY with ch1Job1's headline & script
    await prepareDirect(f.service, ch2Job1);
    assert.match(ch2Job1.plan.videoPrompt, /ANTI-DUPLICATION MEMORY/u);
    assert.match(ch2Job1.plan.videoPrompt, /หนังนิ่ม ทรงมินิมอล/u);
    assert.match(ch2Job1.plan.videoPrompt, /ใครหาคัทชูใส่ทำงานทั้งวันต้องดูคู่นี้เลย/u);
    assert.deepEqual(directProblems(f.service, ch2Job1), []);
    assert.equal(productionRetryLatestFingerprint(f.service, ch2Job1), fpBefore);

    // Subsequent different product on channel-01 receives recent same-channel opening phrase & headline
    await prepareDirect(f.service, ch1Job2);
    assert.match(ch1Job2.plan.videoPrompt, /ANTI-DUPLICATION MEMORY/u);
    assert.match(ch1Job2.plan.videoPrompt, /ใครหาคัทชูใส่ทำงานทั้งวันต้องดูคู่นี้เลย/u);
    assert.match(ch1Job2.plan.videoPrompt, /หนังนิ่ม ทรงมินิมอล/u);
    assert.deepEqual(directProblems(f.service, ch1Job2), []);
  } finally {
    f.close();
  }
});

test('P59 strips leaked schema placeholder words from scene_short_text_beats and guards against inappropriate ขาเรียว usage', () => {
  assert.equal(stripSceneBeatMetaLeak('0.4-3.0s: พื้นนุ่มเด้ง ในพื้นที่ว่างฉากหลัง'), '0.4-3.0s: พื้นนุ่มเด้ง');
  assert.equal(stripSceneBeatMetaLeak('3.2-6.5s: คำสั้นจุดขาย งานหนังเนี๊ยบ Negative Space'), '3.2-6.5s: งานหนังเนี๊ยบ');
  assert.equal(stripSceneBeatMetaLeak('0.4-3.0s: ในพื้นที่ว่างฉากหลัง'), '');

  const studio = defaultShopeePromptStudio();
  const beatCleanResult = parseShopeePlan(
    JSON.stringify(makePlanPayload({
      beats: ['0.4-3.0s: พื้นนุ่มเด้ง ในพื้นที่ว่างฉากหลัง', '3.2-6.5s: คำสั้นจุดขาย งานหนังเนี๊ยบ Negative Space'],
    })),
    'รองเท้าลำลองแฟชั่น',
    1,
    false,
    studio.styles,
  );
  assert.equal(beatCleanResult.kind, 'valid', JSON.stringify(beatCleanResult));
  if (beatCleanResult.kind === 'valid') {
    assert.deepEqual(beatCleanResult.plan.creative_fx_plan.scene_short_text_beats, [
      '0.4-3.0s: พื้นนุ่มเด้ง',
      '3.2-6.5s: งานหนังเนี๊ยบ',
    ]);
  }

  const inappropriateCases = [
    {title: 'MAGO รองเท้าแตะผู้ชาย รุ่น WICKER 2', category: 'FASHION_FOOTWEAR' as const},
    {title: 'รองเท้าเด็กอนุบาลพื้นยางกันลื่น', category: 'FASHION_FOOTWEAR' as const},
    {title: 'รองเท้าใส่ในบ้านผ้านุ่ม', category: 'FASHION_FOOTWEAR' as const},
    {title: 'พาวเวอร์แบงค์ชาร์จไว', category: 'GADGET_TECH' as const},
  ];
  for (const item of inappropriateCases) {
    assert.equal(isKhaRiaoInappropriate(item.title, item.category), true, item.title);
    const badRaw = JSON.stringify(makePlanPayload({
      category: item.category,
      headline: 'ขาเรียวทันตา ใส่สบาย',
      script: 'เห็นคู่นี้แล้วชอบมาก ใส่แล้วดูขาเรียวทันที พื้นรับน้ำหนักได้ดีเลย กดดูรายละเอียดที่ถุงส้มซ้ายล่างได้เลย',
      beats: ['0.4-3.0s: ขับขาเรียวชัด', '3.2-6.5s: ใส่สบายทุกวัน'],
    }));
    const rejected = parseShopeePlan(badRaw, item.title, 1, false, studio.styles);
    assert.equal(rejected.kind, 'invalid', `${item.title} should reject ขาเรียว before repair`);

    const healed = parseShopeePlan(badRaw, item.title, 1, true, studio.styles);
    assert.equal(healed.kind, 'valid', `${item.title} should auto-heal on repaired=true`);
    if (healed.kind === 'valid') {
      assert.doesNotMatch(healed.plan.cover_plan.cover_headline_th ?? '', /ขาเรียว|ขาเพรียว/u);
      assert.doesNotMatch(healed.plan.video_plan.thai_script, /ขาเรียว|ขาเพรียว/u);
      assert.doesNotMatch(healed.plan.creative_fx_plan.scene_short_text_beats.join(' '), /ขาเรียว|ขาเพรียว/u);
    }
  }

  for (const womenTitle of ['รองเท้าผ้าใบสีขาวครีม', 'รองเท้าแตะ ADDA'] as const) {
    assert.equal(isKhaRiaoInappropriate(womenTitle, 'FASHION_FOOTWEAR'), false);
    const womenOk = parseShopeePlan(
      JSON.stringify(makePlanPayload({
        category: 'FASHION_FOOTWEAR',
        headline: 'ทรงสวย ขาเรียวชัด',
        script: 'ใครชอบทรงหัวมนต้องลองคู่นี้ ใส่แล้วดูขาเรียวเข้าชุดง่าย พื้นรองรับฝ่าเท้าดีมาก จิ้มเช็กสีในถุงส้มซ้ายล่างได้เลย',
      })),
      womenTitle,
      1,
      false,
      studio.styles,
    );
    assert.equal(womenOk.kind, 'valid', womenTitle);
  }
});
