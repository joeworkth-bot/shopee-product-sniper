import { z } from 'zod';
import { CATEGORY_IDS, REVIEW_STYLE_IDS } from './prompt-style-config.js';

const nonempty = z.string().trim().min(1);
const PRESENCE_MODES = ['full_presenter', 'lower_body_focus', 'hands_only', 'product_only'] as const;
const VOICE_MODES = ['lip_sync', 'voiceover'] as const;
export const PRESENTATION_MODES = ['WEAR_FULL_LOOK', 'FEET_CLOSEUP', 'POV_LOOK_DOWN', 'HAND_HOLD_ONLY', 'STANDARD_DEMO'] as const;
export type PresentationMode = typeof PRESENTATION_MODES[number];

/** Tolerant text fields: a malformed optional value is sanitized, never a retry reason. */
const looseText = z.string().catch('').transform(value => value.trim());
const nullableText = z.string().nullable().catch(null).transform(value => value?.trim() || null);

export const roundOnePlanSchema = z.object({
  input_conflict: z.object({ has_conflict: z.boolean(), reason: z.string().nullable() }).catch({ has_conflict: false, reason: null }),
  classification: z.object({
    category: z.enum(CATEGORY_IDS).catch('STANDARD'),
    review_style: z.enum(REVIEW_STYLE_IDS).catch('bestie_paya'),
    presentation_mode: z.enum(PRESENTATION_MODES).catch('STANDARD_DEMO'),
    product_style_dna: looseText,
    presence_mode: z.enum(PRESENCE_MODES).catch('full_presenter'),
    voice_mode: z.enum(VOICE_MODES).catch('lip_sync'),
    verified_product_details_th: looseText,
    verified_product_details_en: looseText,
  }),
  scene_and_outfit: z.object({ location_description: looseText, lighting_description: looseText, outfit_description: looseText }),
  storyboard_10s: z.object({
    first_frame_setup: looseText,
    beat_1_0_2s: looseText,
    beat_2_2_6s: looseText,
    beat_3_6_7_5s: looseText,
    beat_4_7_5_10s: looseText,
    camera_movement: looseText,
    music_mood: looseText,
  }),
  speech_and_native_overlay: z.object({
    thai_script: nonempty,
    syllable_count: z.number().int().nonnegative().optional().default(0),
    voice_direction: looseText,
    hook_text_th: nullableText,
    hook_text_style: nullableText,
    hook_text_placement: nullableText,
    price_tag_th: nullableText,
  }),
  caption_raw: looseText,
});

export type RoundOnePlan = z.infer<typeof roundOnePlanSchema>;
export type RoundOneStatus = 'CONFLICT' | 'NEEDS_REPAIR' | 'PASS';

export type RoundOneConfig = {
  category?: string;
  review_style?: string;
  text?: string;
  /** Legacy HOOK_OVERLAY marker is still accepted for stored channel revisions. */
  hook_overlay?: string;
  price_mode?: string;
};

export type ParsedRoundOne =
  | { kind: 'conflict'; reason: string }
  | { kind: 'invalid'; errors: string[] }
  | { kind: 'plan'; plan: RoundOnePlan };

export type ValidatedRoundOne =
  | { status: 'CONFLICT'; reason: string }
  | { status: 'NEEDS_REPAIR'; errors: string[] }
  | { status: 'PASS'; plan: RoundOnePlan; caption: string; postText: string };

export const CAPTION_TAG_POOL = ['#ของฮิตแอปส้ม', '#ของเด็ดแอปส้ม', '#ShopeeVideoTH', '#ร้านเด็ดแอปส้ม', '#ของปังดังในแอปส้ม'] as const;
const DISCOVERY_TAGS = new Set(CAPTION_TAG_POOL.map(tag => tag.toLowerCase()));
const TAG_PATTERN = /#[\p{L}\p{M}\p{N}_]+/gu;
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+/giu;
const EMOJI_PATTERN = /\p{Extended_Pictographic}/gu;
const ZERO_WIDTH_PATTERN = /[\u200B-\u200D\uFE0F]/gu;

export const THAI_SCRIPT_MIN_CHARS = 45;
export const THAI_SCRIPT_MAX_CHARS = 140;
export const CAPTION_MIN_POINTS = 80;
export const CAPTION_MAX_POINTS = 220;

function graphemes(value: string): string[] {
  try {
    return [...new Intl.Segmenter('th', { granularity: 'grapheme' }).segment(value)].map(part => part.segment);
  } catch {
    return Array.from(value);
  }
}

export function thaiCharacterCount(value: string): number {
  return Array.from(value).filter(char => /[\u0E00-\u0E7F]/u.test(char)).length;
}

/** Remove values the model must not speak: URLs, hashtags, emoji, zero-width marks and mai-yamok. */
export function sanitizeThaiScript(value: string): string {
  return value.normalize('NFC')
    .replace(URL_PATTERN, ' ')
    .replace(TAG_PATTERN, ' ')
    .replace(EMOJI_PATTERN, ' ')
    .replace(ZERO_WIDTH_PATTERN, '')
    .replace(/ๆ/gu, '')
    .replace(/[฿%]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function trimThaiScript(value: string): string {
  if (thaiCharacterCount(value) <= THAI_SCRIPT_MAX_CHARS) return value;
  let count = 0;
  let output = '';
  for (const part of graphemes(value)) {
    const added = thaiCharacterCount(part);
    if (count + added > THAI_SCRIPT_MAX_CHARS) break;
    output += part;
    count += added;
  }
  output = output.trimEnd();
  const lastSpace = output.lastIndexOf(' ');
  return (lastSpace > output.length * 0.6 ? output.slice(0, lastSpace) : output).trim();
}

/** Strip visual commands that make the video model create baskets or point at UI. */
export function sanitizeVisualText(value: string): string {
  const fallback = 'โพสโชว์สินค้าในเฟรมอย่างเป็นธรรมชาติ';
  let output = value.normalize('NFC')
    .replace(URL_PATTERN, ' ')
    .replace(EMOJI_PATTERN, ' ')
    .replace(/(?:พร้อม)?(?:หันไป)?(?:ชี้นิ้ว|ชี้)(?:ไปที่|ไปยัง|ที่)?[^,.;\n]*/gu, fallback)
    .replace(/ตะกร้า[^\s,.;\n]*/gu, ' ')
    .replace(/ถุงส้ม[^\s,.;\n]*/gu, ' ')
    .replace(/(?:ถุง|กระเป๋า)ช้อปปิ้ง[^\s,.;\n]*/gu, ' ')
    .replace(/(?:ลิงก์|ปุ่ม)[^\s,.;\n]*/gu, ' ')
    .replace(/ชี้/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!output || /(?:ชี้|ตะกร้า|ถุงส้ม)/u.test(output)) output = fallback;
  return output;
}

export function sanitizeCaption(raw: string, fallbackBody = ''): string {
  const normalized = raw.normalize('NFC')
    .replace(URL_PATTERN, ' ')
    .replace(EMOJI_PATTERN, ' ')
    .replace(ZERO_WIDTH_PATTERN, '')
    .replace(/ๆ/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const rawTags = normalized.match(TAG_PATTERN) ?? [];
  let body = normalized.replace(TAG_PATTERN, ' ').replace(/\s+/gu, ' ').trim() || fallbackBody.trim();
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const tag of rawTags) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(tag);
  }
  const pool = unique.filter(tag => DISCOVERY_TAGS.has(tag.toLowerCase())).slice(0, 2);
  for (const candidate of CAPTION_TAG_POOL) {
    if (pool.length >= 2) break;
    if (!pool.some(tag => tag.toLowerCase() === candidate.toLowerCase())) pool.push(candidate);
  }
  const others = unique.filter(tag => !DISCOVERY_TAGS.has(tag.toLowerCase())).slice(0, Math.max(0, 5 - pool.length));
  let tags = [...pool, ...others].slice(0, 5);
  const assemble = () => [body, ...tags].filter(Boolean).join(' ').replace(/\s+/gu, ' ').trim();
  if (Array.from(assemble()).length > CAPTION_MAX_POINTS) {
    while (Array.from(assemble()).length > CAPTION_MAX_POINTS && tags.length > 2) tags = tags.slice(0, -1);
    const tagsText = tags.join(' ');
    const available = Math.max(0, CAPTION_MAX_POINTS - Array.from(tagsText).length - 1);
    const chars = Array.from(body);
    if (chars.length > available) body = chars.slice(0, available).join('').trimEnd();
  }
  return assemble();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeRawPlan(value: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(value);
  const speech = isRecord(copy.speech_and_native_overlay) ? copy.speech_and_native_overlay : undefined;
  if (speech && typeof speech.thai_script === 'string') speech.thai_script = trimThaiScript(sanitizeThaiScript(speech.thai_script));
  if (typeof copy.caption_raw === 'string') copy.caption_raw = sanitizeCaption(copy.caption_raw);
  const scene = isRecord(copy.scene_and_outfit) ? copy.scene_and_outfit : undefined;
  if (scene && typeof scene.location_description === 'string') scene.location_description = sanitizeVisualText(scene.location_description);
  const storyboard = isRecord(copy.storyboard_10s) ? copy.storyboard_10s : undefined;
  if (storyboard) {
    for (const key of ['first_frame_setup', 'beat_1_0_2s', 'beat_2_2_6s', 'beat_3_6_7_5s', 'beat_4_7_5_10s'] as const) {
      if (typeof storyboard[key] === 'string') storyboard[key] = sanitizeVisualText(storyboard[key]);
    }
  }
  return copy;
}

/** Parse only: JSON + tolerant schema + conflict. Missing core fields are the only shape retry. */
export function parseRoundOneResponse(raw: string): ParsedRoundOne {
  let parsed: unknown;
  try {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw)?.[1];
    const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
    const value = fenced ?? (start >= 0 && end > start ? raw.slice(start, end + 1) : raw);
    parsed = JSON.parse(value);
  } catch {
    return { kind: 'invalid', errors: ['JSON: ไม่สามารถอ่านผลเป็น JSON ได้'] };
  }
  if (isRecord(parsed)) {
    const conflict = parsed.input_conflict as { has_conflict?: unknown; reason?: unknown } | undefined;
    if (conflict?.has_conflict === true) {
      const reason = typeof conflict.reason === 'string' && conflict.reason.trim();
      return { kind: 'conflict', reason: reason || 'ข้อมูลชื่อสินค้าและภาพขัดแย้งกัน' };
    }
  }
  if (!isRecord(parsed)) return { kind: 'invalid', errors: ['JSON: ผลลัพธ์ต้องเป็น object'] };
  const input = sanitizeRawPlan(parsed);
  const missing: string[] = [];
  if (!isRecord(input.classification)) missing.push('classification');
  if (!isRecord(input.scene_and_outfit)) missing.push('scene_and_outfit');
  if (!isRecord(input.storyboard_10s)) missing.push('storyboard_10s');
  const speech = isRecord(input.speech_and_native_overlay) ? input.speech_and_native_overlay : undefined;
  if (typeof speech?.thai_script !== 'string' || !speech.thai_script.trim()) missing.push('speech_and_native_overlay.thai_script');
  if (missing.length) return { kind: 'invalid', errors: missing.map(field => `${field}: ฟิลด์บังคับหายไป`) };
  const result = roundOnePlanSchema.safeParse(input);
  if (!result.success) return { kind: 'invalid', errors: result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`) };
  return { kind: 'plan', plan: result.data };
}

function titlePrices(productName: string): number[] {
  return [...productName.matchAll(/(?:฿\s*(\d[\d,.]*)|(\d[\d,.]*)\s*(?:บาท|฿)|ราคา\s*(\d[\d,.]*))/gu)]
    .map(match => Number((match[1] ?? match[2] ?? match[3] ?? '').replace(/,/gu, '')))
    .filter(value => Number.isFinite(value) && value > 0);
}

function tagPrice(tag: string): number | undefined {
  const match = /^(?:฿\s*)?(\d[\d,]*(?:\.\d+)?)\s*(?:บาท|฿)?\s*\.?-?$/u.exec(tag.trim());
  if (!match) return undefined;
  const value = Number(match[1]!.replace(/,/gu, ''));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function explicitPrice(value: string): boolean {
  return /(?:฿\s*\d|\d[\d,.]*\s*(?:บาท|฿))/u.test(value);
}

function sanitizeHooks(plan: RoundOnePlan, textMode: string): void {
  const speech = plan.speech_and_native_overlay;
  const hooks = [speech.hook_text_th, speech.hook_text_style, speech.hook_text_placement];
  const present = hooks.filter(value => value !== null).length;
  const malformed = speech.hook_text_th !== null
    && (/https?:\/\/|www\.|#|\p{Extended_Pictographic}/iu.test(speech.hook_text_th) || speech.hook_text_th.split(/\r?\n/u).length > 2);
  if (textMode === 'off' || (present !== 0 && present !== 3) || malformed) {
    speech.hook_text_th = null;
    speech.hook_text_style = null;
    speech.hook_text_placement = null;
  }
}

/** Validate and auto-sanitize. Retry only for missing core fields or a forbidden/fabricated price. */
export function validateRoundOnePlan(plan: RoundOnePlan, productName: string, config: RoundOneConfig = {}): ValidatedRoundOne {
  if (plan.input_conflict.has_conflict) {
    return { status: 'CONFLICT', reason: plan.input_conflict.reason?.trim() || 'ข้อมูลชื่อสินค้าและภาพขัดแย้งกัน' };
  }
  const errors: string[] = [];
  const c = plan.classification, speech = plan.speech_and_native_overlay;
  const category = config.category ?? 'auto', reviewStyle = config.review_style ?? 'auto';
  const textMode = config.text ?? 'auto', priceMode = config.price_mode ?? 'auto';
  if (category !== 'auto' && CATEGORY_IDS.includes(category as typeof CATEGORY_IDS[number])) c.category = category as typeof c.category;
  if (reviewStyle !== 'auto' && REVIEW_STYLE_IDS.includes(reviewStyle as typeof REVIEW_STYLE_IDS[number])) c.review_style = reviewStyle as typeof c.review_style;
  sanitizeHooks(plan, textMode);
  speech.thai_script = trimThaiScript(sanitizeThaiScript(speech.thai_script));
  if (!speech.thai_script) return { status: 'NEEDS_REPAIR', errors: ['thai_script: ฟิลด์บังคับหายไป'] };
  const fallbackCaption = `${productName} รายละเอียดสินค้าและตัวเลือกที่น่าสนใจ`;
  let caption = sanitizeCaption(plan.caption_raw, fallbackCaption);
  const nameEvidence = titlePrices(productName);
  let priceTag = speech.price_tag_th;
  const priceMention = explicitPrice(speech.thai_script) || explicitPrice(caption) || priceTag !== null;
  if (priceMode === 'off' && priceMention) errors.push('price: ตั้งค่าไว้ห้ามพูดหรือติดป้ายราคา');
  else if (priceMention && nameEvidence.length === 0) errors.push('price: พบราคาแต่ไม่มีหลักฐานราคาใน PRODUCT_NAME');
  else if (priceTag !== null) {
    const price = tagPrice(priceTag);
    if (priceMode === 'soft_budget' || !price || !nameEvidence.includes(price)) priceTag = null;
  }
  speech.price_tag_th = priceMode === 'soft_budget' ? null : priceTag;
  caption = sanitizeCaption(caption, fallbackCaption);
  if (errors.length) return { status: 'NEEDS_REPAIR', errors };
  return { status: 'PASS', plan, caption, postText: `[POST_TEXT]\n${caption}\n[/POST_TEXT]` };
}

/** Convenience for the coordinator: parse, then validate, keeping one call site. */
export function planRoundOneResponse(raw: string, productName: string, config: RoundOneConfig = {}):
  | { kind: 'conflict'; reason: string }
  | { kind: 'invalid'; errors: string[] }
  | { kind: 'valid'; plan: RoundOnePlan; caption: string; postText: string } {
  const parsed = parseRoundOneResponse(raw);
  if (parsed.kind === 'conflict') return { kind: 'conflict', reason: parsed.reason };
  if (parsed.kind === 'invalid') return { kind: 'invalid', errors: parsed.errors };
  const validated = validateRoundOnePlan(parsed.plan, productName, config);
  if (validated.status === 'CONFLICT') return { kind: 'conflict', reason: validated.reason };
  if (validated.status === 'NEEDS_REPAIR') return { kind: 'invalid', errors: validated.errors };
  return { kind: 'valid', plan: validated.plan, caption: validated.caption, postText: validated.postText };
}

export const CATEGORY_VIDEO_LOCKS: Record<RoundOnePlan['classification']['category'], string> = {
  SHOES_KIDS: 'ให้ตัวละครถือรองเท้าเด็กจากภาพแนบที่ 2 โชว์ด้วยมืออย่างเป็นธรรมชาติ เห็นดีเทลชัดตั้งแต่ First Frame จนจบวิดีโอ ห้ามสวมบนเท้าผู้ใหญ่',
  SHOES: 'ปฏิบัติตาม presentation_mode ที่เลือกไว้อย่างเคร่งครัดตลอด 10 วินาที และรักษารองเท้าจากภาพที่ 2 ให้เห็นชัด ไม่หลุดเฟรม',
  BAGS: 'สะพายหรือถือกระเป๋าจากภาพที่ 2 ตามดีไซน์สายจริง เห็นเต็มใบไม่ถูกแขนบัง สายรับน้ำหนักสมจริงตลอดคลิป',
  CLOTHING: 'สวมเสื้อผ้าจากภาพที่ 2 เป็นชุดหลักตลอดคลิป ห้ามเปลี่ยนทรง ความยาว คอเสื้อ สีหรือลาย ชิ้นประกอบห้ามบังสินค้าส่วนสำคัญ',
  OTHER_FASHION: 'สวมเครื่องประดับหรือแอกเซสซอรีจากภาพที่ 2 ในตำแหน่งใช้งานจริง โฟกัสบริเวณที่สวม ไม่มีชิ้นอื่นแย่งความเด่น',
  BEAUTY_PERSONAL: 'ใช้สินค้าจากภาพที่ 2 กับผิวหรือร่างกายตามวิธีใช้บนฉลาก เห็นเนื้อสัมผัส ปริมาณ และบรรจุภัณฑ์ตรงรุ่น ห้ามแต่งผลก่อน–หลัง ห้ามเคลมสรรพคุณหรือผลลัพธ์ที่ไม่มีหลักฐาน',
  GADGET_ELECTRONICS: 'ถือหรือวางอุปกรณ์จากภาพที่ 2 ให้เห็นพอร์ต ปุ่ม จอ และขนาดจริงเทียบมือ สาธิตเฉพาะการทำงานที่เห็นยืนยันได้ ห้ามประดิษฐ์ฟังก์ชัน ตัวเลขสเปก หรือผลทดสอบ',
  HOME_KITCHEN_LIVING: 'วางหรือใช้งานสินค้าจากภาพที่ 2 ในพื้นที่ใช้สอยจริงตามหมวด เห็นสัดส่วนเทียบของใช้รอบตัว ห้ามสร้างผลลัพธ์การใช้งานหรือความทนทานที่ไม่มีหลักฐาน',
  FOOD_BEVERAGE: 'โชว์บรรจุภัณฑ์และตัวสินค้าจากภาพที่ 2 ตรงรุ่น ปริมาณ และสี ห้ามแต่งรสชาติ ส่วนผสม หรือสรรพคุณสุขภาพเกินข้อความบนฉลาก',
  STANDARD: 'ถือ สวม หรือสาธิตสินค้าจากภาพที่ 2 เฉพาะวิธีใช้ที่เห็นยืนยันได้จากรูปลักษณ์ ห้ามประดิษฐ์กลไกหรือผลลัพธ์ปลอม',
};

const PRESENTATION_LOCKS: Record<PresentationMode, string> = {
  WEAR_FULL_LOOK: 'CRITICAL STATE LOCK: The presenter is ALREADY wearing the exact pair of shoes on BOTH feet from 0.0s to 10.0s. Hands MUST remain empty (NEVER hold an extra third shoe in hands, NEVER drop or put on shoes mid-clip). Keep the worn shoes visible inside the frame all the way until 10.0s; NEVER zoom into a tight face-only shot at the end.',
  FEET_CLOSEUP: 'CRITICAL STATE LOCK: Lower-leg and feet focus ONLY from 0.0s to 10.0s (no face shown, off-screen Thai voiceover). Both feet are ALREADY wearing the exact shoes from 0.0s, stepping and flexing naturally to showcase fit and sole cushioning.',
  POV_LOOK_DOWN: 'CRITICAL STATE LOCK: First-person POV camera looking down at the wearer\'s own feet ALREADY wearing the exact shoes from 0.0s to 10.0s (no face shown, off-screen Thai voiceover), stepping and angling feet naturally on the floor.',
  HAND_HOLD_ONLY: 'CRITICAL STATE LOCK: Presenter holds and inspects the product in hands from 0.0s to 10.0s (gently pressing the cushioned sole / rotating slightly to show details). NEVER drop the shoe and NEVER switch to wearing it on feet mid-clip.',
  STANDARD_DEMO: 'CRITICAL STATE LOCK: Keep one product state for the entire 10 seconds (hold, wear, or demonstrate). NEVER switch between holding and wearing mid-clip, and keep the product fully visible until 10.0s.',
};

export function buildRoundTwoPrompt(plan: RoundOnePlan, settings: {textEnabled: boolean; priceTagEnabled: boolean; styleConfig?: Record<string,string>}): string {
  const c = plan.classification, s = plan.scene_and_outfit, b = plan.storyboard_10s, v = plan.speech_and_native_overlay;
  const stripTs = (t: string) => t.replace(/^\s*\d+(\.\d+)?\s*[–-]\s*\d+(\.\d+)?\s*s\s*:?\s*/iu, '');
  const firstFrame = sanitizeVisualText(b.first_frame_setup);
  const beats = [b.beat_1_0_2s, b.beat_2_2_6s, b.beat_3_6_7_5s, b.beat_4_7_5_10s].map(beat => sanitizeVisualText(stripTs(beat)));
  const location = sanitizeVisualText(s.location_description);
  const outfit = sanitizeVisualText(s.outfit_description);
  const presentation = (c.presentation_mode ?? 'STANDARD_DEMO') as PresentationMode;
  const presentationLock = PRESENTATION_LOCKS[presentation] ?? PRESENTATION_LOCKS.STANDARD_DEMO;
  let overlay: string;
  if (!settings.textEnabled) {
    overlay = '- ห้ามวางข้อความหรือกราฟิกตัวอักษรใดๆ ทับภาพ ยกเว้นโลโก้เดิมบนสินค้า';
  } else {
    const parts: string[] = [];
    if (v.hook_text_th) parts.push(`- วางข้อความภาษาไทยบนภาพเปิด "${v.hook_text_th}" ${v.hook_text_style} ตำแหน่ง ${v.hook_text_placement} เว้นขอบด้านขวาและด้านล่างของ Shopee Video UI ไม่บังหน้า มือ หรือสินค้า นิ่งคมชัด สระวรรณยุกต์ครบช่วงเปิด 2–3 วินาที ห้ามซับไตเติลตามเสียงพูด`);
    else parts.push('- ห้ามแสดงข้อความพาดหัว');
    if (settings.priceTagEnabled && v.price_tag_th) parts.push(`- แสดงป้ายราคา "${v.price_tag_th}" ใน Safe Zone ไม่บังสินค้า`);
    else parts.push('- ห้ามแสดงตัวเลขราคาหรือป้ายโปรโมชันบนภาพ');
    overlay = parts.join('\n');
  }
  const musicOff = settings.styleConfig?.music === 'off';
  const music = musicOff ? 'none' : (b.music_mood && b.music_mood !== 'none' ? b.music_mood : 'ดนตรีอะคูสติกป็อปฟีลกู๊ดคลอเบาๆ ใต้เสียงพูด');
  return `# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\r\n\r\nสร้าง First Frame 9:16 และวิดีโอจริงแนวตั้ง 9:16 ประมาณ 10 วินาที พร้อมเสียงพูดภาษาไทยแบบอัตโนมัติในคำขอเดียว ไม่ถามเพิ่ม ไม่แสดงบทวิเคราะห์หรือแคปชั่น และไม่หยุดเพียงภาพนิ่ง First Frame\r\n\r\n- CHARACTER_REFERENCE: ภาพแนบที่ 1 — ตัวละครประจำช่อง\r\n- PRODUCT_REFERENCE: ภาพแนบที่ 2 — สินค้าจริง (หลักฐานรูปลักษณ์สูงสุด)\r\n\r\n### FIRST FRAME OUTPUT RESTRICTION — INTERNAL USE ONLY\r\n- ต้องสร้างภาพ First Frame 9:16 จริงขึ้นมาก่อนตามข้อกำหนด Identity Lock, Product Accuracy, Locked Scene & Outfit, Framing, Visual Realism, Hook Text และ Quality Gate\r\n- ใช้ First Frame ที่สร้างขึ้นนี้เป็น Internal Reference สำหรับเริ่มต้นสร้างวิดีโอเท่านั้น (อนุญาตให้ปรากฏเป็นเฟรมเริ่มต้นตามธรรมชาติภายในวิดีโอที่สร้างเสร็จ)\r\n- ต้องนำ First Frame ที่สร้างเสร็จไปใช้เป็น Starting Reference สำหรับ Generate Actual Video ต่อเนื่องโดยอัตโนมัติทันที\r\n- กฎสำคัญสูงสุด: การซ่อน First Frame ไม่ให้ส่งแยกออกมาใน Output สุดท้าย ต้องไม่ทำให้ข้ามขั้นตอนการสร้างภาพอ้างอิง First Frame จริง หรือลดทอนความแม่นยำและความต่อเนื่องของวิดีโอโดยเด็ดขาด\r\n\r\n## 1) IDENTITY & PRODUCT AUTHORITY LOCK\r\n- Character (ภาพแนบที่ 1): รักษาคนเดิมจาก CHARACTER_REFERENCE ทั้งใบหน้า โครงหน้า ตา จมูก ปาก โทนผิว ทรงผม อายุ และรูปร่างตลอดทั้ง First Frame และทุกเฟรมของวิดีโอ\r\n- Product Authority (ภาพแนบที่ 2): รักษาสินค้าตรง PRODUCT_REFERENCE 100% ห้ามเปลี่ยนสี รุ่น ลวดลาย โลโก้ สัดส่วน ห้ามเกิด Product Morphing และห้ามหมุนเปิดด้านที่ไม่มีข้อมูลในภาพอ้างอิง\r\n- รายละเอียดสินค้าที่ยืนยันแล้ว: ${c.verified_product_details_th} | ${c.verified_product_details_en}\r\n- กฎบังคับเฉพาะหมวด ${c.category}: ${CATEGORY_VIDEO_LOCKS[c.category]}\r\n- PRESENTATION MODE (${presentation}): ${presentationLock}\r\n\r\n## 2) LOCKED SCENE, OUTFIT & NATURAL CAMERA REALISM (FIRST FRAME + VIDEO)\r\n- สถานที่จริงในไทย: ${location} (โครงสร้างพื้นที่สมจริง ไม่มีป้ายร้าน โลโก้อื่น หรือตัวอักษรสุ่มในฉาก ไม่ใช่ CGI หรือสตูดิโอแต่งเกินจริง)\r\n- แสงและเงา: ${s.lighting_description} (คน สินค้า และฉากรับแสงจากทิศทางเดียวกัน มีเงาสัมผัสจริงที่นิ้วมือ เท้า และจุดวางสินค้า)\r\n- ชุดแต่งกายคงเดิมตั้งแต่ First Frame จนจบคลิป: ${outfit}\r\n- กฎห้ามตีความคำพูดเป็นวัตถุและท่าทางผิดเพี้ยน (STRICT VISUAL GUARDRAIL): ห้ามสร้างตะกร้าสาน ตะกร้าหวาย ตะกร้าช้อปปิ้ง หรือถุงส้มใดๆ ไว้ในฉากหลังเด็ดขาด (NO physical baskets or shopping bags in scene) ห้ามตัวละครหันหลังให้กล้องหรือทำท่าชี้นิ้วไปที่สิ่งของในฉากหรือมุมจอ (NO pointing fingers) และเมื่อพูดประโยคสุดท้ายจบให้ยิ้มสงบเป็นธรรมชาติค้างไว้จนจบวินาทีที่ 10.0 ห้ามเพิ่มเสียงหัวเราะ เสียงถอนหายใจ หรือเสียงพูดนอกสคริปต์ต่อท้ายเด็ดขาด\r\n- ความสมจริงของภาพและใบหน้า: Authentic Thai UGC handheld smartphone footage ผิวมี Texture ธรรมชาติไม่ติด Beauty Filter มีการกะพริบตา หายใจ และสีหน้าสัมพันธ์กับคำพูด ขอบสินค้าและพื้นผิวคงรูปข้ามเฟรม (Temporal Stability) ห้ามนิ้วเกิน ห้ามสินค้าลอยหรือซ้ำสองชิ้น ห้ามเท้าไถล เมื่อใบหน้าปรากฏต้องเห็นครบทั้งศีรษะ หน้าผาก และคาง (Face-Safe Lock) และสินค้าต้องอยู่ในเฟรมชัดเจนต่อเนื่องตั้งแต่ต้นจนจบ\r\n\r\n## 3) FIRST FRAME COMPOSITION & HOOK TEXT OVERLAY\r\n- การจัดวางภาพ First Frame 9:16 ตั้งต้น: ${firstFrame}\r\n${overlay}\r\n\r\n## 4) ~10-SECOND 9:16 VIDEO STORYBOARD (CONTINUING SEAMLESSLY FROM FIRST FRAME)\r\nใช้ภาพ First Frame ที่สร้างไว้เป็นจุดเริ่มต้นที่วินาที 0.0 แล้วเคลื่อนไหวต่อเนื่องตามลำดับต่อไปนี้:\r\n- 0.0–2.0s (Hook): ${beats[0]}\r\n- 2.0–6.0s (Primary Interaction): ${beats[1]}\r\n- 6.0–7.5s (Reaction / Fit Check): ${beats[2]}\r\n- 7.5–10.0s (Product Hero + CTA): ${beats[3]}\r\n- ช่วง 7.5–10.0s ต้องคงสินค้าไว้ในเฟรมจนวินาทีที่ 10.0 ห้ามซูมเข้าเฉพาะใบหน้าจนสินค้าหลุดเฟรม และให้ยิ้มสงบเป็นธรรมชาติโดยไม่มีเสียงหัวเราะหรือเสียงนอกสคริปต์\r\n- การคุมกล้องต่อเนื่อง: ${b.camera_movement}\r\n\r\n## 5) THAI SPEECH, LIP-SYNC & AUDIO\r\n- โหมดเสียง (${c.voice_mode}): ${v.voice_direction} พูดด้วยความเร็วปกติแบบ Creator ไทยเป็นธรรมชาติ ไม่ช้าเนือยและไม่เร่งรัว (เมื่อเห็นใบหน้าต้องทำ Thai Lip-Sync ขยับปากตรงพยางค์ที่พูดจริง เมื่อไม่เห็นหน้าใช้เสียงบรรยายชัดเจน)\r\n- บทพูดภาษาไทยที่ต้องพูดให้ครบทุกคำและจบคำสุดท้ายภายในวินาทีที่ 9.5:\r\n"${v.thai_script}"\r\n- เพลงประกอบคลอเบาๆ ใต้เสียงพูด: ${music}\r\n- เสียงพูดต้องจบไม่เกิน 9.5s และมีเพลงหรือแอมเบียนซ์คลอต่อเนื่องถึง 10.0s ห้ามปล่อยช่วงท้ายเป็นเดดแอร์ (เว้นแต่ Override สั่งปิดเพลง)\r\n\r\n## 6) INTERNAL EXECUTION & QUALITY GATE (MANDATORY SEQUENCE)\r\nLock Character (Image 1) + Lock Product Authority (Image 2)\r\n→ Create 9:16 Product-Readable Face-Safe First Frame Image with Locked Outfit, Locked Thai Location${settings.textEnabled ? ' & Hook Text' : ' (no text overlay)'}\r\n→ Check First Frame Quality Gate: Product Accuracy / Correct Anatomical Wearing & Orientation / Sweet Spot Hero Scale / Complete Face / ${settings.textEnabled ? 'Thai Hook Text Legibility' : 'No Text Overlay'} (หากภาพ First Frame ยังผิดเพี้ยนให้ปรับแก้ก่อนนำไปทำวิดีโอ)\r\n→ Keep First Frame Internal (Do NOT stop at still image)\r\n→ Generate Actual ~10s 9:16 Video Using the Created First Frame as Starting Reference + Preserve PRODUCT_REFERENCE as Product Authority\r\n→ Check Temporal Stability / Hands & Feet Physics / Thai Lip-Sync / Complete Speech Before 9.5s\r\n→ Return ONLY the Final ~10s 9:16 Video with Thai Audio`;
}
