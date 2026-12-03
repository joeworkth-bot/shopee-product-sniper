import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
  parseRoundOneResponse, planRoundOneResponse, validateRoundOnePlan,
  buildRoundTwoPrompt, sanitizeVisualText, sanitizeCaption, sanitizeThaiScript,
  CATEGORY_VIDEO_LOCKS, PRESENTATION_MODES, type RoundOnePlan,
} from '../src/content/round-one-plan.js';
import { buildRoundOnePrompt } from '../src/content/round-one-template.js';
import { CATEGORY_IDS, legacyHookOverlay, parseStyleConfig } from '../src/content/prompt-style-config.js';
import { buildVariationSeed, VARIATION_COMBINATIONS } from '../src/content/variation-seed.js';

const TAGS = '#ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้าเด็ก #รองเท้าวิ่ง';
const SCRIPT = 'นี่คือรองเท้าเด็กที่นุ่มสบาย ใส่แล้วเดินสนุกทุกวัน ดีไซน์น่ารักใช้งานง่ายและเหมาะกับทุกกิจกรรม';

function captionOf(points = 145): string {
  return `${'ก'.repeat(points - Array.from(TAGS).length - 1)} ${TAGS}`;
}

function planOf(overrides: {
  classification?: Partial<RoundOnePlan['classification']>;
  speech?: Partial<RoundOnePlan['speech_and_native_overlay']>;
  caption?: string;
  storyboard?: Partial<RoundOnePlan['storyboard_10s']>;
  scene?: Partial<RoundOnePlan['scene_and_outfit']>;
} = {}): RoundOnePlan {
  return {
    input_conflict: { has_conflict: false, reason: null },
    classification: {
      category: 'SHOES', review_style: 'bestie_paya', presentation_mode: 'WEAR_FULL_LOOK',
      product_style_dna: 'รองเท้าเด็กสีพาสเทล น่ารัก น้ำหนักเบา',
      presence_mode: 'full_presenter', voice_mode: 'lip_sync',
      verified_product_details_th: 'รองเท้าเด็ก', verified_product_details_en: 'kids shoes',
      ...overrides.classification,
    },
    scene_and_outfit: { location_description: 'บ้าน', lighting_description: 'แสงเช้า', outfit_description: 'ชุดลำลอง', ...overrides.scene },
    storyboard_10s: {
      first_frame_setup: 'เปิด', beat_1_0_2s: 'หนึ่ง', beat_2_2_6s: 'สอง',
      beat_3_6_7_5s: 'สาม', beat_4_7_5_10s: 'สี่', camera_movement: 'มือถือ',
      music_mood: 'ดนตรีอะคูสติกป็อปฟีลกู๊ดคลอเบาๆ ใต้เสียงพูด', ...overrides.storyboard,
    },
    speech_and_native_overlay: {
      thai_script: SCRIPT, syllable_count: 35, voice_direction: 'ไทย',
      hook_text_th: null, hook_text_style: null, hook_text_placement: null, price_tag_th: null,
      ...overrides.speech,
    },
    caption_raw: overrides.caption ?? captionOf(),
  };
}

test('round one prompt is link-free and carries the state-lock mode', () => {
  const prompt = buildRoundOnePrompt({
    productName: 'รองเท้าเด็ก', channelName: 'ช่องหนึ่ง', jobIndex: 42,
    styleConfig: { text: 'off' },
  });
  for (const id of CATEGORY_IDS) assert.ok(prompt.includes(id), id);
  assert.match(prompt, /presentation_mode/u);
  assert.match(prompt, /WEAR_FULL_LOOK/u);
  assert.match(prompt, /CREATIVE VARIATION SEED/u);
  assert.match(prompt, /review_style_id: /u);
  assert.match(prompt, /HARD USER OVERRIDES/u);
  assert.match(prompt, /ปิดการแสดงข้อความ/u);
  assert.doesNotMatch(prompt, /PRODUCT_LINK|link_intelligence|use_link_perks|ข้อมูลเสริมจากลิงก์/u);
  assert.doesNotMatch(prompt, /STORE_RULES|STRICT CLAIM FILTER/u);
  assert.doesNotMatch(prompt, /\{\{/u);
  assert.throws(() => buildRoundOnePrompt({ productName: '', channelName: '', jobIndex: 1, styleConfig: {} }), /product name/u);
  assert.throws(() => buildRoundOnePrompt({ productName: 'x', channelName: '', jobIndex: 0, styleConfig: {} }), /job index/u);
});

test('the planner receives the frozen seed without a raw config dump', () => {
  const seed = buildVariationSeed('รองเท้าเด็ก', 42);
  const prompt = buildRoundOnePrompt({ productName: 'รองเท้าเด็ก', channelName: '', jobIndex: 42, styleConfig: {}, seed });
  assert.match(prompt, new RegExp(`review_style_id: ${seed.review_style_id}`, 'u'));
  assert.ok(!prompt.includes('"category":"auto"'));
  assert.doesNotMatch(prompt, /PROMPT_STYLE_CONFIG/u);
  assert.equal(VARIATION_COMBINATIONS, 27720);
});

test('parse accepts a link-free plan and rejects only missing core fields', () => {
  const parsed = parseRoundOneResponse('```json\n' + JSON.stringify(planOf()) + '\n```');
  assert.equal(parsed.kind, 'plan');
  assert.equal(parseRoundOneResponse('{').kind, 'invalid');
  for (const field of ['classification', 'scene_and_outfit', 'storyboard_10s'] as const) {
    const broken = planOf() as unknown as Record<string, unknown>;
    delete broken[field];
    assert.equal(parseRoundOneResponse(JSON.stringify(broken)).kind, 'invalid', field);
  }
  const noScript = planOf() as unknown as Record<string, unknown>;
  (noScript.speech_and_native_overlay as Record<string, unknown>).thai_script = '   ';
  assert.equal(parseRoundOneResponse(JSON.stringify(noScript)).kind, 'invalid');
  assert.deepEqual(parseRoundOneResponse('{"input_conflict":{"has_conflict":true,"reason":"รูปไม่ตรง"}}'), { kind: 'conflict', reason: 'รูปไม่ตรง' });
  assert.equal(parseRoundOneResponse('{"input_conflict":{"has_conflict":true}}').kind, 'conflict');
});

test('conflict pauses immediately in parse and validate', () => {
  const conflicted = planOf();
  conflicted.input_conflict = { has_conflict: true, reason: 'ชื่อกับรูปคนละชนิด' };
  assert.deepEqual(validateRoundOnePlan(conflicted, 'รองเท้า'), { status: 'CONFLICT', reason: 'ชื่อกับรูปคนละชนิด' });
  assert.deepEqual(planRoundOneResponse(JSON.stringify(conflicted), 'รองเท้า'), { kind: 'conflict', reason: 'ชื่อกับรูปคนละชนิด' });
});

test('thai script and caption are sanitized instead of triggering a retry', () => {
  const dirty = planOf({
    speech: { thai_script: 'น่ารักๆ 😍 ดูที่ https://x.test #ดี ราคา 99 บาท' },
    caption: 'แคปชั่นสวย 😍 https://x.test #ของฮิตแอปส้ม #รองเท้าเด็ก #รองเท้าวิ่ง',
  });
  const parsed = parseRoundOneResponse(JSON.stringify(dirty));
  assert.equal(parsed.kind, 'plan');
  if (parsed.kind !== 'plan') return;
  assert.doesNotMatch(parsed.plan.speech_and_native_overlay.thai_script, /ๆ|😍|https?:|#/u);
  assert.doesNotMatch(parsed.plan.caption_raw, /😍|https?:/u);
  assert.ok((parsed.plan.caption_raw.match(/#ของฮิตแอปส้ม/gu) ?? []).length >= 1);
});

test('caption auto-adds a second pool tag and trims only when over 220 points', () => {
  const onePool = sanitizeCaption(`${'ก'.repeat(60)} #ของฮิตแอปส้ม #รองเท้าเด็ก #รองเท้าวิ่ง`);
  const pool = onePool.match(/#(?:ของฮิตแอปส้ม|ของเด็ดแอปส้ม|ShopeeVideoTH|ร้านเด็ดแอปส้ม|ของปังดังในแอปส้ม)/giu) ?? [];
  assert.ok(pool.length >= 2, onePool);
  const long = sanitizeCaption(`${'ก'.repeat(300)} ${TAGS}`);
  assert.ok(Array.from(long).length <= 220);
  assert.equal(validateRoundOnePlan(planOf({ caption: 'สั้น' }), 'รองเท้าเด็ก').status, 'PASS');
  assert.equal(validateRoundOnePlan(planOf({ caption: captionOf(145) }), 'รองเท้าเด็ก').status, 'PASS');
});

test('retry is limited to price when the setting forbids speaking it', () => {
  const named = planOf({ speech: { price_tag_th: '39 บาท' } });
  assert.equal(validateRoundOnePlan(named, 'รองเท้าเด็ก ราคา 39 บาท').status, 'PASS');
  const namedWithoutEvidence = planOf({ speech: { price_tag_th: '599.-' } });
  assert.equal(validateRoundOnePlan(namedWithoutEvidence, 'รองเท้าเด็ก ราคา 39 บาท').status, 'PASS');
  assert.equal(namedWithoutEvidence.speech_and_native_overlay.price_tag_th, null);
  const forbidden = planOf({ speech: { price_tag_th: '39 บาท' } });
  assert.equal(validateRoundOnePlan(forbidden, 'รองเท้าเด็ก ราคา 39 บาท', { price_mode: 'off' }).status, 'NEEDS_REPAIR');
  const spoken = planOf({ speech: { thai_script: `${SCRIPT} ราคา 99 บาท` } });
  assert.equal(validateRoundOnePlan(spoken, 'รองเท้าเด็ก', { price_mode: 'off' }).status, 'NEEDS_REPAIR');
  assert.equal(validateRoundOnePlan(planOf(), 'รองเท้าเด็ก', { price_mode: 'off' }).status, 'PASS');
});

test('hook and category mismatches are normalized rather than triggering a retry', () => {
  const partial = planOf({ speech: { hook_text_th: 'รองเท้าเด็ก' } });
  const partialResult = validateRoundOnePlan(partial, 'รองเท้าเด็ก');
  assert.equal(partialResult.status, 'PASS');
  assert.equal(partial.speech_and_native_overlay.hook_text_style, null);
  const off = planOf({ speech: { hook_text_th: 'รองเท้าเด็ก', hook_text_style: 'ชัด', hook_text_placement: 'บน' } });
  assert.equal(validateRoundOnePlan(off, 'รองเท้าเด็ก', { text: 'off' }).status, 'PASS');
  assert.equal(off.speech_and_native_overlay.hook_text_th, null);
  const coerced = planOf();
  assert.equal(validateRoundOnePlan(coerced, 'รองเท้าเด็ก', { category: 'BAGS', review_style: 'quick_verdict' }).status, 'PASS');
  assert.equal(coerced.classification.category, 'BAGS');
  assert.equal(coerced.classification.review_style, 'quick_verdict');
  assert.equal(legacyHookOverlay('HOOK_OVERLAY: ON\nbody'), true);
  const styleConfig = parseStyleConfig('PROMPT_STYLE_CONFIG: {"text":"on"}\nTWO_ROUND_NATIVE_VIDEO_V1\nHOOK_OVERLAY: OFF');
  assert.equal(styleConfig.text, 'on');
});

test('visual sanitizer removes basket and pointing commands before Round 2', () => {
  const dirty = 'นางแบบหันไปชี้ตะกร้าสินค้า แล้วชี้นิ้วไปที่ถุงส้มมุมซ้ายล่าง';
  const clean = sanitizeVisualText(dirty);
  assert.doesNotMatch(clean, /ตะกร้า|ถุงส้ม|ชี้/u);
  assert.match(clean, /โพสโชว์สินค้าในเฟรมอย่างเป็นธรรมชาติ/u);
  const plan = planOf({
    storyboard: { beat_4_7_5_10s: 'นางแบบหันไปชี้ตะกร้าสินค้าพร้อมหัวเราะ' },
    scene: { location_description: 'ฉากมีตะกร้าหวายวางข้างหลัง' },
  });
  const prompt = buildRoundTwoPrompt(plan, { textEnabled: true, priceTagEnabled: false });
  assert.doesNotMatch(prompt, /นางแบบหันไปชี้ตะกร้า|ฉากมีตะกร้าหวาย/u);
  assert.match(prompt, /STRICT VISUAL GUARDRAIL/u);
});

test('round two injects every presentation state lock and keeps the product in frame', () => {
  const expected: Record<string, RegExp> = {
    WEAR_FULL_LOOK: /Hands MUST remain empty.*NEVER zoom into a tight face-only shot/u,
    FEET_CLOSEUP: /Lower-leg and feet focus ONLY/u,
    POV_LOOK_DOWN: /First-person POV camera looking down/u,
    HAND_HOLD_ONLY: /NEVER switch to wearing it on feet mid-clip/u,
    STANDARD_DEMO: /Keep one product state for the entire 10 seconds/u,
  };
  for (const mode of PRESENTATION_MODES) {
    const plan = planOf({ classification: { presentation_mode: mode as RoundOnePlan['classification']['presentation_mode'] } });
    const prompt = buildRoundTwoPrompt(plan, { textEnabled: true, priceTagEnabled: false });
    assert.match(prompt, new RegExp(`PRESENTATION MODE \\(${mode}\\)`, 'u'));
    assert.match(prompt, expected[mode]!, mode);
    assert.match(prompt, /ห้ามซูมเข้าเฉพาะใบหน้าจนสินค้าหลุดเฟรม/u);
  }
});

test('music none falls back to audible bed unless an override disables music', () => {
  const plan = planOf({ storyboard: { music_mood: 'none' } });
  const prompt = buildRoundTwoPrompt(plan, { textEnabled: true, priceTagEnabled: false });
  assert.match(prompt, /ดนตรีอะคูสติกป็อปฟีลกู๊ดคลอเบาๆ/u);
  assert.match(prompt, /ห้ามปล่อยช่วงท้ายเป็นเดดแอร์/u);
  const off = buildRoundTwoPrompt(plan, { textEnabled: true, priceTagEnabled: false, styleConfig: { music: 'off' } });
  assert.match(off, /เพลงประกอบคลอเบาๆ ใต้เสียงพูด: none/u);
});

test('round two keeps the first-frame sequence and category lock', () => {
  const result = validateRoundOnePlan(planOf(), 'รองเท้าเด็ก');
  assert.equal(result.status, 'PASS');
  if (result.status !== 'PASS') return;
  const prompt = buildRoundTwoPrompt(result.plan, { textEnabled: true, priceTagEnabled: false });
  assert.match(prompt, /FIRST FRAME OUTPUT RESTRICTION — INTERNAL USE ONLY/u);
  assert.match(prompt, /Create 9:16 Product-Readable Face-Safe First Frame Image/u);
  assert.match(prompt, /Generate Actual ~10s 9:16 Video Using the Created First Frame/u);
  assert.match(prompt, /ห้ามแสดงตัวเลขราคาหรือป้ายโปรโมชันบนภาพ/u);
  assert.equal(prompt.split('กฎบังคับเฉพาะหมวด').length - 1, 1);
  assert.deepEqual(Object.keys(CATEGORY_VIDEO_LOCKS).sort(), [...CATEGORY_IDS].sort());
});

test('round two prompt matches the readable fixture snapshot line by line', () => {
  const result = validateRoundOnePlan(planOf(), 'รองเท้าเด็ก');
  if (result.status !== 'PASS') throw Error('invalid fixture');
  const prompt = buildRoundTwoPrompt(result.plan, { textEnabled: true, priceTagEnabled: false }).replace(/\r\n/gu, '\n');
  const snapshot = readFileSync('tests/fixtures/round-two-prompt-reference.txt', 'utf8').replace(/\r\n/gu, '\n');
  assert.deepEqual(prompt.split('\n'), snapshot.split('\n'), 'prompt changed — review tests/fixtures/round-two-prompt-reference.txt diff');
});

test('sanitizers are idempotent and leave no mai-yamok or emoji', () => {
  const once = sanitizeThaiScript('สวยๆ 😍 มาก');
  assert.equal(sanitizeThaiScript(once), once);
  assert.doesNotMatch(once, /ๆ|😍/u);
  assert.equal(sanitizeCaption('ข้อความ'), sanitizeCaption(sanitizeCaption('ข้อความ')));
});
