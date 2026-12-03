import {z} from 'zod';
import {expandMaiYamok,repairShopeeCaption,validateShopeeCaption} from './shopee-caption.js';
import {
  renderShopeeTurn,
  resolveShopeeCoverConfig,
  resolveShopeeCreativeFxConfig,
  resolveShopeeSpeechBudget,
  SHOPEE_FX_ELEMENTS,
  SHOPEE_FX_PRESET_MAP,
  shopeePromptInputs,
  type ShopeeCreativeFxConfig,
  type ShopeePromptStudio,
} from './shopee-prompt-studio.js';

const text = z.string().trim().min(1);
const nullableText = z.string().nullable().optional().transform(v => v?.trim() || null);
const loosePrompt = z.string().nullable().optional().transform(v => v?.trim() ?? '');
const categories = ['FASHION_FOOTWEAR','FASHION_APPAREL_BAGS','BEAUTY_CARE','GADGET_TECH','HOME_LIVING','FOOD_CONSUMABLE','GENERAL'] as const;
const modes = ['WEAR_FULL_LOOK','FEET_CLOSEUP','POV_LOOK_DOWN','HAND_HOLD_ONLY','PRESENTER_DEMO','HANDS_POV_DEMO','PRODUCT_ONLY'] as const;
const fxPresetEnumValues = [
  'auto',
  'luxury_glow_minimal',
  'handwritten_doodle',
  'clean_minimal',
  'pop_stickers_text',
  'tech_spec',
  'fresh_taste',
  'fx_icons_no_text',
  'clean_raw_ugc',
] as const;
const colorPaletteEnumValues = [
  'auto',
  'warm_ivory',
  'espresso_cream',
  'berry_soft',
  'sage_fresh',
  'cyber_slate',
  'contrast_lock',
] as const;

const normLowerEnum = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s-]+/gu, '_') : v);
const presetAliases: Record<string, (typeof fxPresetEnumValues)[number]> = {
  p1: 'luxury_glow_minimal',
  p1_soft_glam: 'luxury_glow_minimal',
  soft_glam: 'luxury_glow_minimal',
  p2: 'handwritten_doodle',
  p2_trendy_doodle: 'handwritten_doodle',
  trendy_doodle: 'handwritten_doodle',
  p3: 'clean_minimal',
  p3_clean_minimal: 'clean_minimal',
  p4: 'pop_stickers_text',
  p4_problem_solver: 'pop_stickers_text',
  problem_solver: 'pop_stickers_text',
  p5: 'tech_spec',
  p5_tech_spec: 'tech_spec',
  p6: 'fresh_taste',
  p6_fresh_taste: 'fresh_taste',
};
const normPresetEnum = (v: unknown) => {
  const s = normLowerEnum(v);
  return typeof s === 'string' && Object.hasOwn(presetAliases, s) ? presetAliases[s]! : s;
};
const colorPaletteAliases: Record<string, (typeof colorPaletteEnumValues)[number]> = {
  c1: 'warm_ivory',
  c1_warm_ivory: 'warm_ivory',
  c2: 'espresso_cream',
  c2_espresso_cream: 'espresso_cream',
  c3: 'berry_soft',
  c3_berry_soft: 'berry_soft',
  c4: 'sage_fresh',
  c4_sage_fresh: 'sage_fresh',
  c5: 'cyber_slate',
  c5_cyber_slate: 'cyber_slate',
  c6: 'contrast_lock',
  c6_contrast_lock: 'contrast_lock',
};
const normColorPaletteEnum = (v: unknown) => {
  const s = normLowerEnum(v);
  return typeof s === 'string' && Object.hasOwn(colorPaletteAliases, s) ? colorPaletteAliases[s]! : s;
};

const creativeFxPlanSchema = z.object({
  recommended_preset: z.preprocess(normPresetEnum, z.enum(fxPresetEnumValues).catch('auto')).default('auto'),
  color_palette: z.preprocess(normColorPaletteEnum, z.enum(colorPaletteEnumValues).catch('auto')).default('auto'),
  visual_shimmer_fx: nullableText,
  handwritten_doodles: nullableText,
  icons_and_stickers: nullableText,
  scene_short_text_beats: z.preprocess(
    v => Array.isArray(v)
      ? v.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [],
    z.array(z.string()).max(4).default([]),
  ),
  negative_space_placement_lock: nullableText,
}).default({
  recommended_preset: 'auto',
  color_palette: 'auto',
  visual_shimmer_fx: null,
  handwritten_doodles: null,
  icons_and_stickers: null,
  scene_short_text_beats: [],
  negative_space_placement_lock: null,
});

export type ShopeeCreativeFxPlan = z.infer<typeof creativeFxPlanSchema>;

const schema = z.object({
  input_conflict:z.object({has_conflict:z.literal(false),reason:nullableText}),
  product_blueprint:z.object({
    detected_category:z.enum(categories),
    is_fashion_item:z.boolean(),
    dominant_product_color:nullableText,
    recommended_color_palette:z.preprocess(normColorPaletteEnum, z.enum(colorPaletteEnumValues).catch('auto')).default('auto'),
    visual_stopper:nullableText,
    buyer_pain_or_desire:nullableText,
    color_contrast_and_scale_lock:nullableText,
    product_style_dna:text,
    locked_presentation_mode:z.enum(modes),
    locked_scene_lighting_outfit_anchor:text,
  }),
  cover_plan:z.object({
    cover_preset_style:z.preprocess(normPresetEnum, z.enum(fxPresetEnumValues).catch('auto')).default('auto'),
    cover_color_palette:z.preprocess(normColorPaletteEnum, z.enum(colorPaletteEnumValues).catch('auto')).default('auto'),
    cover_headline_th:nullableText,
    cover_badge_or_subtext_th:nullableText,
    cover_generation_prompt:loosePrompt,
  }),
  first_frame_plan:z.object({starting_pose_and_camera:text,video_hook_overlay_th:nullableText,kinematic_bridge_to_video:text,first_frame_generation_prompt:text}),
  video_plan:z.object({thai_script:text,voice_prosody_direction:nullableText,video_generation_prompt:text}),
  creative_fx_plan:creativeFxPlanSchema,
  caption_raw:text,
});
export type ShopeeTurnPlan = z.infer<typeof schema>;
type PlanningResult =
  | {kind:'conflict';reason:string}
  | {kind:'invalid';errors:string[];thaiScriptCandidate?:string}
  | {kind:'valid';plan:ShopeeTurnPlan};

const emojiStripRe = /(?:[#*0-9]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200B-\u200D\uFE0E\uFE0F])/gu;
const defectTermEn = '(?:split[- ]?screens?|two[- ]?panels?|dual[- ]?panels?|dual[- ]?frames?|collages?|picture[- ]in[- ]picture|insets?|montages?|multi[- ]?panels?)';
const defectTermTh = '(?:ตัดแปะ(?:หลายช่อง|สองช่อง)?|แบ่งครึ่ง(?:จอ|ภาพ)|คอลลาจ(?:หลายช่อง)?|ภาพซ้อน|สองช่อง|หลายช่อง|อินเซ็ต|มอนทาจ)';
const anyDefectTerm = `(?:${defectTermEn}|${defectTermTh})(?![a-z-])`;
const coverDefectRe = new RegExp(`\\b${defectTermEn}\\b|${defectTermTh}`, 'iu');
const enVerbOpt = '(?:\\s+(?:use|using|create|creating|make|making|include|including|add|adding|render|rendering|show|showing))?';
const enArtOpt = '(?:\\s+(?:a|an|any|the))?';
const enNegWord = `(?:no|neither|not${enVerbOpt}${enArtOpt}|do\\s+not${enVerbOpt}${enArtOpt}|don't${enVerbOpt}${enArtOpt}|without(?:\\s+use\\s+of|${enVerbOpt})${enArtOpt}|avoid(?:ing)?${enArtOpt}|never${enVerbOpt}${enArtOpt}|free\\s+(?:of|from)${enArtOpt}|zero)`;
const enMod = '(?:(?:a|an|the|any|photo|image|picture|frame|corner|side|split|multi|dual|grid|box|panel|view|layout|style|effect|screen)\\s+){0,2}';
const enSuffixWord = '(?:layouts?|styles?|effects?|compositions?|framings?|views?|panels?|boxes?|photos?|images?|frames?)';
const enPosTail = '(?:of|showing|with|at|on|in|for|featuring|displaying|comparing|to\\s+show|that\\s+shows?)';
const enFirstItem = `${enMod}${anyDefectTerm}(?:\\s+${enSuffixWord})*(?!\\s+${enSuffixWord}\\b)`;
const enContItem = `${enMod}${anyDefectTerm}(?:\\s+${enSuffixWord})*(?!\\s+(?:${enSuffixWord}|${enPosTail})\\b)`;
const thNegWord = '(?:ห้าม(?:มี|ทำ|ใช้|สั่ง|วาง|แบ่ง|ใส่)?|ไม่(?:มี|ทำ|ใช้|ใช่|เป็น|เอา|สั่ง|วาง|แบ่ง|ใส่)?|ไร้(?:การ|ภาพ|กรอบ)?|หลีกเลี่ยง(?:การ|แบบ|ภาพ)?|งด(?:การ|ทำ|ใช้|วาง|ใส่)?)';
const thMod = '(?:(?:การ|แบบ|ภาพ|รูป|กรอบ|ช่อง|จัดวาง|ทำเป็น|แบ่งเป็น|วางเป็น|ใส่เป็น|ทำภาพ|ใส่กรอบ|วางกรอบ)\\s*){0,2}';
const thPosTail = '(?:โชว์|แสดง|เปรียบเทียบ|ซ้ายขวา|บนล่าง|ตรงมุม|มุมขวา|มุมซ้าย|ด้านบน|ด้านล่าง|ของสินค้า|ของรองเท้า)';
const thItem = `${thMod}${anyDefectTerm}`;
const thContItem = `${thMod}${anyDefectTerm}(?!\\s*${thPosTail})`;
const negatedDefectEnRe = new RegExp(
  `\\b${enNegWord}\\s+${enFirstItem}(?:\\s*,\\s*${enNegWord}\\s+${enFirstItem}|\\s*(?:,\\s*)?(?:\\/|\\bor\\b|\\bnor\\b)\\s*(?:${enNegWord}\\s+|(?:a|an|any)\\s+)?${enContItem}|\\s+\\band\\b\\s+(?:${enNegWord}\\s+)?${enContItem}|\\s*,\\s*\\band\\b\\s+${enNegWord}\\s+${enFirstItem}|\\s*,\\s*(?!\\band\\b)${enContItem})*`,
  'giu',
);
const negatedDefectThRe = new RegExp(
  `${thNegWord}\\s*${thItem}(?:\\s*(?:,|และ)?\\s*${thNegWord}\\s*${thItem}|\\s*(?:,|\\/|หรือ)\\s*(?!(?:แต่|พร้อม|โดย))${thContItem}|\\s+(?!(?:แต่|พร้อม|โดย|และ))${thContItem})*(?:\\s*เด็ดขาด)?`,
  'giu',
);
const catalogueOpeningRe = /^(?:สวัสดี(?:ค่ะ|ครับ|นะคะ|ทุกคน)?\s*)?(?:วันนี้(?:จะ|ขอ|พา(?:มา)?)?มารีวิว|มารีวิว|ขอแนะนำ|(?:คู่|ใบ|ตัว|ชิ้น|รุ่น|อัน)นี้สวยมาก(?:เลย)?(?:ค่ะ|ครับ|นะ)|สินค้า(?:ชิ้น|ตัว|รุ่น)?นี้(?:ดี|สวย|น่าใช้)มาก)/u;

export function stripNegatedCoverDefects(value: string): string {
  return value
    .replace(negatedDefectEnRe, ' ')
    .replace(negatedDefectThRe, ' ')
    .replace(/(?:\s*,\s*){2,}/gu, ', ')
    .replace(/\(\s*\)/gu, ' ')
    .replace(/\s+([,.;:)!?])/gu, '$1')
    .replace(/^[,\s;:-]+|[,\s;:-]+$/gu, '')
    .replace(/[\t ]{2,}/gu, ' ')
    .trim();
}

/**
 * Strip banned physical basket / finger-pointing cues AND remove any accidental
 * `รูปลักษณ์สินค้า:` prose or blanket logo-erasing commands (`ไร้โลโก้ฝังในพิกเซล`, `ZERO text`, `ZERO typography`)
 * that would cause Meta AI to erase or hallucinate authentic brand logos on PRODUCT_REFERENCE.
 */
export function sanitizeShopeeVisual(value: string): string {
  return value
    .replace(/รูปลักษณ์สินค้า\s*:[^\n.;]+/giu, ' ')
    .replace(/(?:หรือ\s*)?(?:ไร้|ไม่มี|ห้าม(?:มี|วาด|ใส่)?)\s*โลโก้(?:ใดๆ)?(?:\s*ฝังในพิกเซล)?/gu, ' ')
    .replace(/\b(?:zero|no)\s+(?:text(?:\s*,?\s*zero\s+typography)?|typography|logos?(?:\s+in\s+pixels?)?)\b/giu, ' ')
    .replace(/(?:(?:และ\s*)?(?:โดย\s*)?(?:ไม่\s*มี|ห้าม\s*มี|ไร้|ไม่|ห้าม)\s*)?(?:ชี้\s*(?:ตะกร้า[^\s,.;:()"'“”‘’]*|ถุงส้ม[^\s,.;:()"'“”‘’]*|นิ้ว(?:\s*(?:ไป[^\s,.;:()"'“”‘’]*|ลง[^\s,.;:()"'“”‘’]*|ที่[^\s,.;:()"'“”‘’]*))?|ไปที่มุม[^\s,.;:()"'“”‘’]*|ลงมุม[^\s,.;:()"'“”‘’]*|มุม[^\s,.;:()"'“”‘’]*)|ก้มมองปุ่ม[^\s,.;:()"'“”‘’]*|กด\s*(?:ตะกร้า[^\s,.;:()"'“”‘’]*|ถุงส้ม[^\s,.;:()"'“”‘’]*|ปุ่ม[^\s,.;:()"'“”‘’]*)|ตะกร้า[^\s,.;:()"'“”‘’]*|ถุงส้ม[^\s,.;:()"'“”‘’]*|ปุ่มกด[^\s,.;:()"'“”‘’]*)(?:\s*ในฉาก(?:หลัง)?)?/gu,' ')
    .replace(/(?:\s*,\s*){2,}/gu, ', ')
    .replace(/\s+([,.;:)!?])/gu,'$1')
    .replace(/^[,\s;:-]+|[,\s;:-]+$/gu, '')
    .replace(/[\t ]{2,}/gu,' ')
    .trim();
}

const presenterModeSet = new Set(['WEAR_FULL_LOOK', 'PRESENTER_DEMO']);
const noFaceModeSet = new Set(['FEET_CLOSEUP', 'POV_LOOK_DOWN', 'HANDS_POV_DEMO', 'HAND_HOLD_ONLY', 'PRODUCT_ONLY']);

function cleanPunctuationSpaces(value: string): string {
  return value
    .replace(/(?:\s*,\s*){2,}/gu, ', ')
    .replace(/\s+([,.;:)!?])/gu, '$1')
    .replace(/^[,\s;:+•-]+|[,\s;:+•-]+$/gu, '')
    .replace(/[\t ]{2,}/gu, ' ')
    .trim();
}

const lowerFootwearModeSet = new Set(['FEET_CLOSEUP', 'POV_LOOK_DOWN']);

/**
 * Fix common Thai portmanteau typos on Shopee cover graphics (e.g. `ขาเพรียว` -> `ขาเรียว`).
 */
export function fixShopeeCoverThaiCopy(value: string): string {
  return value.replace(/ขาเพรียว/gu, 'ขาเรียว');
}

/**
 * Rewrite Turn-1 layout instructions that push cover typography into Shopee's cropped top 12.5% edge,
 * the top-right shopping bag icon zone, or unreadable tiny side margins, while keeping negated guards intact.
 */
export function sanitizeCoverLayoutHazards(value: string): string {
  return cleanPunctuationSpaces(
    value
      .replace(
        /(?<!\b(?:no|not|never|without|avoid)\s+)(?:\bin\s+(?:a\s+)?)?\bdiagonal\s+(?:dynamic\s+)?layout\b/giu,
        'in a straight horizontal centered lockup well below the top quarter',
      )
      .replace(
        /(?<!(?:ไม่|ห้าม|ไร้|หลีกเลี่ยง)\s*)(?:พาดหัวเฉียงไดนามิก|วางเฉียง(?:ไดนามิก)?)/gu,
        'พาดหัวแนวนอนตรงจัดกึ่งกลาง',
      )
      .replace(
        /(?<!\b(?:no|not|never|without|avoid|clear\s+of|leave|keep(?:\s+the)?)\s+)\b(?:(?:in|at)\s+(?:the\s+)?)(?:upper\s+zone|top(?:\s+edge|\s+right|\s+corner)?|upper[- ]right(?:\s+corner)?)\b(?!\s+(?:shopping\s+bag|icon|margin|safe\s+zone|empty|clear))/giu,
        'horizontally centered in the upper-middle safe zone leaving the top 25% ceiling and top-right icon corner completely empty',
      )
      .replace(
        /(?<!(?:ไม่|ห้าม|ไร้|เว้น|หลีกเลี่ยง|ห่างจาก|ถุงช้อปปิ้ง)\s*(?:[^,.;()\n]{0,24}))(?:(?:วาง|จัด(?:วาง)?|อยู่|ใส่)(?:ข้อความ|พาดหัว|ป้าย)?\s*(?:ใน|ตรง|ที่|ชิด)?\s*(?:โซนบนสุด|ชิด?ขอบบน|มุมขวาบน)|โซนบนสุด|ชิดขอบบน)(?!\s*(?:โล่ง|ว่าง|ปลอดภัย))/gu,
        'กึ่งกลางช่วงกลางค่อนบนโดยเว้นเพดานด้านบนและโซนถุงช้อปปิ้งมุมขวาบนโล่ง',
      )
      .replace(
        /(?<!\b(?:no|not|never|without|avoid)\s+)\b(?:at\s+the\s+side|in\s+(?:the\s+)?empty\s+side\s+space)\b/giu,
        'stacked directly centered below the main headline',
      ),
  );
}

/**
 * Strip upper-body garments, chin, and upside-down hair cues in `FEET_CLOSEUP` / `POV_LOOK_DOWN`
 * so lower-footwear covers/first-frames never draw dangling upside-down hair/shirts or pull wide waist-to-floor framing.
 */
export function stripUpperBodyForLowerFootwearMode(value: string): string {
  const upperNoun = '(?:knit\\s+polo\\s+top|polo\\s+top|short[- ]sleeve\\s+top|long[- ]sleeve\\s+top|square[- ]neck\\s+blouse|cropped\\s+(?:light\\s+)?(?:shirt|jacket)|blouse|cardigan|vest|shirt|jacket|top)';
  const adjMods = '(?:(?:[a-z0-9-]+\\s+){0,5})';
  const lowerLookahead = '(?=[^,.;()\\n]*?\\b(?:jeans|pants|trousers|skirt|shorts|leggings|joggers|culottes|hem)\\b)';
  const upperBridge = '(?:\\s+(?:layered\\s+over\\s+(?:a\\s+)?top|over\\s+[^,.;()\\n]{0,40}?\\btop))?\\s+(?:and|with)\\s+';
  return cleanPunctuationSpaces(
    value
      .replace(
        new RegExp(`(?<!\\b(?:no|without|never|zero|avoid)\\s+(?:[^,.;()\\n]{0,80}))\\b(?:(?:a|the)\\s+reviewer\\s+)?(?:in|wearing)\\s+${adjMods}${upperNoun}${upperBridge}${lowerLookahead}`, 'giu'),
        'wearing ',
      )
      .replace(
        new RegExp(`(?<!\\b(?:no|without|never|zero|avoid)\\s+(?:[^,.;()\\n]{0,80}))\\b${adjMods}${upperNoun}${upperBridge}${lowerLookahead}`, 'giu'),
        '',
      )
      .replace(
        /(?<!\b(?:no|without|never|zero|avoid)\s+(?:[^,.;()\n]{0,80}))\b(?:and|with)\s+(?:[a-z0-9-]+\s+){0,5}\b(?:vest|shirt|blouse|cardigan|jacket)\b(?:\s+tones?)?\b(?=\s+(?:contrasting|matching)|[,.;]|$)/giu,
        '',
      )
      .replace(/\bComplete outfit visible at ankles:/giu, 'Lower-body outfit visible at ankles:')
      .replace(
        /(?<!\b(?:no|without|never|zero|avoid)\s+(?:[^.;()\n]{0,80}\b(?:or|nor)\s+|[^,.;()\n]{0,40}))\b(?:upside[- ]down\s+hair|long\s+hair)\b/giu,
        '',
      )
      .replace(
        /(?<!(?:ไม่|ห้าม|ไร้|ไม่มี)(?:[^,.;()\n]{0,45}))(?:(?:ใส่|สวม|สวมใส่)\s*)?(?:เสื้อ(?:เชิ้ต|โปโล|คาร์ดิแกน|กั๊ก|เวสต์|เบลาส์|แจ็กเก็ต|แขนสั้น|แขนยาว|ครอป|ผ้านิต|ท่อนบน|ตัวบน)?|คาร์ดิแกน|แจ็กเก็ต)[^,.;()\n]{0,45}?(?:สวมทับ[^,.;()\n]{0,30}?)?(?:คู่กับ|แมตช์กับ|และ|กับ)\s*(?=(?:กางเกง|กระโปรง|ชายกางเกง|ปลายขา))/gu,
        '',
      )
      .replace(
        /(?<!(?:ไม่|ห้าม|ไร้|ไม่มี)(?:[^,.;()\n]{0,45}))(?:และ|คู่กับ)\s*เสื้อ(?:เชิ้ต|โปโล|คาร์ดิแกน|กั๊ก|เวสต์|เบลาส์|แจ็กเก็ต|แขนสั้น|แขนยาว|ครอป|ผ้านิต|ท่อนบน|ตัวบน)?[^,.;()\n]{0,45}?(?=[,.;()\s]|$)/gu,
        '',
      ),
  );
}

export function stripScaleInflationForPresenter(value: string): string {
  return cleanPunctuationSpaces(
    value
      .replace(/(?:พร้อม(?:ล็อก|คุม)?|with)?\s*สัดส่วนสินค้า(?:เด่น)?(?:\s*(?:ประมาณ\s*)?~?\s*\d{2}(?:\s*[-–]\s*\d{2})?\s*%(?:\s*(?:ของเฟรม|of\s+(?:the\s+)?frame))?)?/giu, ' ')
      .replace(/(?:(?:at|about|around)\s+)?~?\s*(?:\d{2}\s*[-–]\s*\d{2}\s*%(?:\s*(?:ของเฟรม|of\s+(?:the\s+)?frame))?|(?:2[0-9]|3[0-9]|4[0-9]|50)\s*%\s*(?:ของเฟรม|of\s+(?:the\s+)?frame))/giu, ' real-world proportions ')
      .replace(/\b(?:showing\s+(?:the\s+)?product\s+)?(?:very\s+|prominently\s+)?large\s+in\s+(?:the\s+)?center\b/giu, 'at natural real-world scale in frame'),
  );
}

export function stripFacePhrasesForNoFaceMode(value: string): string {
  return cleanPunctuationSpaces(
    value
      .replace(/(?<!\b(?:no|without(?:\s+showing)?|never(?:\s+showing)?|hide|hiding|hidden|omit(?:ting)?)\s+)\b(?:(?:with|and)\s+)?(?:full\s+head\s+to\s+chin(?:\s+visible)?|(?:complete|smiling|happy|friendly|natural|presenter(?:'s)?|model(?:'s)?)\s+face(?:\s+(?:visible|expression))?|face\s+visible(?:\s+at\s+top)?|head[- ]to[- ]toe)\b/giu, ' ')
      .replace(/(?<!\b(?:no|without|never)\s+)(?:,?\s*\b(?:with|and)\s+)?(?:(?:a|an|the)\s+)?(?:(?:presenter|reviewer|creator|model)(?:'s)?\s+)?(?:mouth\s+closed(?:\s+in\s+a\s+[\w\s-]{0,30}?smile|\s+smiling(?:\s+naturally)?)?|(?:calm\s+|silent\s+|natural\s+|relaxed\s+|closed[- ]lip\s+|closed[- ]mouth\s+){1,4}smile(?:\s+at\s+the\s+end)?)\b/giu, ' ')
      .replace(/(?:และ\s*|พร้อม\s*)?(?<!(?:ไม่\s*(?:แสดง|มี|เห็น|โชว์)?|ห้าม\s*(?:แสดง|มี|เห็น|นำ)?|ไร้|ปราศจาก)\s*)(?:เห็น\s*)?ใบหน้า(?:ผู้รีวิว|ตัวละคร)?(?:ครบ(?:ศีรษะถึงคาง)?|ยิ้ม|ชัดเจน)?/gu, ' ')
      .replace(/(?:(?:แล้ว|พร้อม|ด้วย|โดย)\s*)?(?<!(?:ไม่|ห้าม|ไร้)\s*)(?:ผู้รีวิว\s*)?(?:เงียบด้วยรอยยิ้ม(?:เป็น)?ธรรมชาติ|ปิดปากยิ้ม(?:เป็น)?ธรรมชาติ(?:ผ่อนคลาย|เงียบ(?:ๆ|เงียบ)?)?|รอยยิ้ม(?:เงียบ)?(?:เป็น)?ธรรมชาติ)/gu, ' '),
  );
}

function scrubBreathSighCue(value: string): string {
  return cleanPunctuationSpaces(
    value
      .replace(/(?:พร้อม|และ)?\s*(?:การ)?(?:ทอด|เว้น)จังหวะหายใจ(?:สั้นกระชับ)?/gu, 'แบ่งวรรคคำกระชับชัดเจน')
      .replace(/(?:โดย\s*)?(?:ไม่|ห้าม|ไร้)\s*ถอนหายใจ(?:\s*(?:หรือ|และ)\s*สูดลม(?:หายใจ)?(?:\s*ต้นคลิป)?)?(?:\s*ต้นคลิป)?/gu, ' ')
      .replace(/โดยไม่\s+หรือสูดลม(?:หายใจ)?(?:\s*ต้นคลิป)?/gu, ' ')
      .replace(/(?:พร้อม|แบบ)?\s*ถอนหายใจ(?:\s*เบา(?:ๆ|เบา))?(?:\s*ต้นคลิป)?/gu, ' '),
  );
}

export function resolveEffectiveVoiceDelivery(
  styles: Record<string, string>,
  detectedCategory: string,
  presentationMode: string,
): 'voiceover' | 'lip_sync' {
  if (noFaceModeSet.has(presentationMode) || styles.voice_delivery === 'voiceover') return 'voiceover';
  if (styles.voice_delivery === 'lip_sync') return 'lip_sync';
  if (detectedCategory === 'FASHION_FOOTWEAR' || presentationMode === 'WEAR_FULL_LOOK') return 'voiceover';
  return 'lip_sync';
}

function scrubLipSyncCueForVoiceover(value: string, noFace = false): string {
  const enReplacement = noFace
    ? 'creator voiceover off-camera without showing face'
    : 'creator voiceover with calm closed-mouth smile without lip-sync';
  const thReplacement = noFace
    ? 'ใช้เสียงบรรยายนอกจอโดยไม่แสดงใบหน้า'
    : 'ปิดปากยิ้มธรรมชาติผ่อนคลายโดยไม่ขยับปากพูด';
  return cleanPunctuationSpaces(
    value
      .replace(/(?<!(?:\b(?:no|not|never|zero|without|avoid|prevent)(?:\s+[\w-]+){0,3}|(?:ไม่|ห้าม|ไร้)(?:ต้อง|สั่ง|มี|ให้|การ)?(?:\s*(?:ขยับปาก(?:พูด)?|พูด|ใช้))?)\s*)\b(?:lip[- ]?sync(?:ing)?|(?:talking|speaking)\s+(?:directly\s+)?to\s+(?:the\s+)?camera)\b/giu, enReplacement)
      .replace(/(?<!(?:ไม่|ห้าม|ไร้)(?:ต้อง|สั่ง|มี|ให้|การ)?\s*)(?:ขยับปาก(?:พูด|ตามบท|ตามเสียง)(?:ตามบท|หน้ากล้อง)?|พูดขยับปาก(?:หน้ากล้อง)?|พูดหน้ากล้อง(?:พร้อมขยับปาก)?)/gu, thReplacement),
  );
}

const pixelTextStop = '(?:->|[→,.;\\n()[\\]|/]|\\b\\d+(?:\\.\\d+)?\\s*[–-]\\s*\\d+(?:\\.\\d+)?\\s*s\\b|\\s+\\b(?:and\\s+(?:natural|soft|warm|bright|clean|handheld|smooth|subtle|camera|presenter|creator|model|she|he|her|his|the\\b)|while\\b|then\\b)|\\s+(?:พร้อม(?:ถือ|ขยับ|หมุน|ก้าว|โชว์|ยิ้ม)|แล้ว|จากนั้น|โดยมี))';
const pixelTextClauseTail = `(?:(?!${pixelTextStop}).)*`;
const enNonNegWord = '(?!\\b(?:no|not|never|zero|without|free|non)\\b)[a-z0-9-]+';
const enPixelTextVerbRe = new RegExp(
  `(?:,\\s*)?(?<!\\b(?:no|not|never|without|avoid|do\\s+not|don't)\\s+)\\b(?:with|add(?:ing)?|includ(?:e|ing)|featur(?:e|ing)|show(?:ing)?)\\s+(?:${enNonNegWord}\\s+){0,5}(?:text(?:\\s+overlay)?|on[- ]screen\\s+text|headline|hook\\s+text|caption|subtitles?|typography)\\b(?!\\s*[- ]?free\\b|\\s+(?:on\\s+the\\s+product|from\\s+PRODUCT_REFERENCE))${pixelTextClauseTail}`,
  'giu',
);
const enPixelTextLabelRe = new RegExp(
  `(?:,\\s*)?(?<!\\b(?:no|without|zero|free\\s+of|free\\s+from)\\s+)\\b(?:text\\s+overlay|on[- ]screen\\s+text|headline\\s+text|hook\\s+text|burned[- ]in\\s+(?:text|subtitles?)|subtitles?)\\s*(?:[:'“"‘]${pixelTextClauseTail}|(?:at|in|on|across|near)\\s+${pixelTextClauseTail})`,
  'giu',
);
const thPixelTextRe = new RegExp(
  `(?:,\\s*)?(?<!(?:ไม่|ห้าม|ไร้|ปราศจาก|คง)\\s*)(?:พร้อม|ใส่|มี|วาง|เขียน|พิมพ์|ขึ้น|แสดง)\\s*(?!ไม่มี|ไร้)(?:ข้อความ|ตัวหนังสือ|ตัวอักษร|พาดหัว|ป้ายข้อความ|สติ๊กเกอร์ข้อความ|ซับไตเติล)(?!\\s*(?:ที่มีอยู่จริง|จริงบน|บนตัวสินค้า|ตาม\\s*PRODUCT_REFERENCE))${pixelTextClauseTail}`,
  'gu',
);

export function cleanCleanFirstFramePrompt(value: string): string {
  const withoutPixelText = value
    .replace(enPixelTextVerbRe, ' ')
    .replace(enPixelTextLabelRe, ' ')
    .replace(thPixelTextRe, ' ')
    .replace(/(?:\s*,\s*){2,}/gu, ', ')
    .replace(/^[,\s;:-]+|[,\s;:-]+$/gu, '');
  return sanitizeShopeeVisual(withoutPixelText);
}

function trimThaiCodePoints(raw: string, limit: number): string {
  const expanded = expandMaiYamok(raw.normalize('NFC'), '')
    .replace(/(?:https?:\/\/|www\.)\S+/giu, ' ')
    .replace(emojiStripRe, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (Array.from(expanded).length <= limit) return expanded;
  const words = [...new Intl.Segmenter('th', {granularity: 'word'}).segment(expanded)];
  const graphemes = new Intl.Segmenter('th', {granularity: 'grapheme'});
  const kept: string[] = [];
  let acc = '';
  for (const w of words) {
    if (Array.from(acc + w.segment).length > limit) break;
    kept.push(w.segment);
    acc += w.segment;
  }
  while (kept.length > 1 && [...graphemes.segment(kept.at(-1)!.trim())].length === 1) {
    kept.pop();
  }
  const trimmed = kept.join('').trim();
  return trimmed.length >= Math.min(4, limit) ? trimmed : Array.from(expanded).slice(0, limit).join('').trim();
}

const thWordSegmenter = new Intl.Segmenter('th', {granularity: 'word'});
const isShortThaiWord = (word: string | undefined): word is string =>
  Boolean(word && /^[ก-๙]+$/u.test(word) && Array.from(word).length <= 8);

function collapseSpacedThaiReduplication(parts: string[]): string[] {
  if (parts.length < 2) return parts;
  const segmented = parts.map(token => [...thWordSegmenter.segment(token)].map(s => s.segment).filter(Boolean));
  const out: string[] = [parts[0]!];
  const outWords: string[][] = [[...segmented[0]!]];
  for (let i = 1; i < parts.length; i++) {
    const cur = parts[i]!;
    const curW = segmented[i]!;
    const prevW = outWords.at(-1)!;
    const prevLast = prevW.at(-1);
    const curFirst = curW[0];
    if (isShortThaiWord(prevLast) && prevLast === curFirst && prevW.at(-2) !== prevLast && curW[1] !== curFirst) {
      out[out.length - 1] += cur;
      prevW.push(...curW);
    } else {
      out.push(cur);
      outWords.push([...curW]);
    }
  }
  return out;
}

function repairThaiPhrases(raw: string, minPhrases = 3, maxPhrases = 4): string {
  const cleaned = expandMaiYamok(raw.normalize('NFC'), '')
    .replace(/(?:https?:\/\/|www\.)\S+/giu, ' ')
    .replace(/#[\p{L}\p{M}\p{N}_]+/gu, ' ')
    .replace(emojiStripRe, ' ')
    .replace(/[ๆ0-9฿%#|/\\,.;:!?()[\]{}"'“”‘’—–-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const parts = collapseSpacedThaiReduplication(cleaned.split(' ').filter(Boolean));
  if (parts.length >= minPhrases && parts.length <= maxPhrases) return parts.join(' ');
  if (parts.length > maxPhrases) {
    const target = maxPhrases;
    const grouped = Array.from({length: target}, (_, i) =>
      parts.slice(Math.floor(i * parts.length / target), Math.floor((i + 1) * parts.length / target)).join(''),
    ).filter(Boolean);
    return grouped.join(' ');
  }
  const segments = [...thWordSegmenter.segment(parts.join(''))]
    .map(s => s.segment.trim()).filter(Boolean);
  if (segments.length < minPhrases) return parts.join(' ');
  const target = segments.length >= 4 ? Math.min(4, maxPhrases) : minPhrases;
  return Array.from({length: target}, (_, i) =>
    segments.slice(Math.floor(i * segments.length / target), Math.floor((i + 1) * segments.length / target)).join(''),
  ).filter(Boolean).join(' ');
}

const khaRiaoRe = /ขาเรียว|ขาเพรียว/u;
const khaRiaoPhraseRe = /ขับขาเรียว|ขาเรียว(?:ทันตา|สวย|ยาว)?|ขาเพรียว(?:ทันตา)?/gu;
const menKidsIndoorFootwearRe = /(?:รองเท้า|แตะ|ผ้าใบ|บูท|คัทชู|สลิปเปอร์|ลำลอง)[^\n]{0,24}?(?:ผู้ชาย|สำหรับชาย|เด็กชาย|เด็กหญิง|เด็กเล็ก)|ผู้ชาย|\bmen(?:'s)?\b|รองเท้าเด็ก|สำหรับเด็ก|รองเท้าใส่ในบ้าน/iu;

export function stripSceneBeatMetaLeak(raw: string): string {
  const trimmed = raw.normalize('NFC').replace(/\s+/gu, ' ').trim();
  const match = /^(\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?\s*s\s*:\s*)(.*)$/iu.exec(trimmed);
  const prefix = match?.[1] ?? '';
  const body = (match ? match[2]! : trimmed)
    .replace(/<[^>]+>/gu, ' ')
    .replace(/คำสั้นจุดขาย(?:\s*\d+\s*[-–]\s*\d+\s*คำ)?/gu, ' ')
    .replace(/คำสั้น\s*\d+\s*[-–]\s*\d+\s*คำ/gu, ' ')
    .replace(/(?:ใน)?พื้นที่ว่าง(?:ฉากหลัง)?/gu, ' ')
    .replace(/\bNegative\s+Space\b/giu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[,\s:;.-]+|[,\s:;.-]+$/gu, '')
    .trim();
  if (!body) return '';
  return prefix ? `${prefix.trim()} ${body}` : body;
}

export function isKhaRiaoInappropriate(productName: string, detectedCategory: string): boolean {
  if (khaRiaoRe.test(productName)) return false;
  if (detectedCategory !== 'FASHION_FOOTWEAR' && detectedCategory !== 'FASHION_APPAREL_BAGS') return true;
  return menKidsIndoorFootwearRe.test(productName);
}

function normalizeCreativeFxPlan(
  fxPlan: ShopeeCreativeFxPlan,
  fxCfg: ShopeeCreativeFxConfig,
  speech: string,
  visualStopper: string | null,
): ShopeeCreativeFxPlan {
  if (!fxCfg.enabled) {
    return {
      recommended_preset: 'clean_raw_ugc',
      color_palette: fxCfg.colorPalette.resolvedId,
      visual_shimmer_fx: null,
      handwritten_doodles: null,
      icons_and_stickers: null,
      scene_short_text_beats: [],
      negative_space_placement_lock: null,
    };
  }

  const cleanField = (val: string | null, limit = 160): string | null => {
    if (!val) return null;
    const cleaned = sanitizeShopeeVisual(trimThaiCodePoints(val.replace(/#[\p{L}\p{M}\p{N}_]+/gu, ' '), limit));
    return cleaned || null;
  };

  const shimmer = fxCfg.allowShimmer ? cleanField(fxPlan.visual_shimmer_fx) : null;
  const doodles = fxCfg.allowDoodles ? cleanField(fxPlan.handwritten_doodles) : null;
  const stickers = fxCfg.allowStickers ? cleanField(fxPlan.icons_and_stickers) : null;

  let shortBeats: string[] = [];
  if (fxCfg.allowSceneText) {
    const maxBeats = fxCfg.density === 'subtle' ? 2 : 3;
    shortBeats = fxPlan.scene_short_text_beats
      .map(b => sanitizeShopeeVisual(trimThaiCodePoints(stripSceneBeatMetaLeak(b).replace(/#[\p{L}\p{M}\p{N}_]+/gu, ' '), 44)))
      .filter(Boolean)
      .slice(0, maxBeats);
    if (!shortBeats.length) {
      const phrases = speech.split(' ').map(p => p.trim()).filter(Boolean);
      const p1 = sanitizeShopeeVisual(trimThaiCodePoints(visualStopper || phrases[0] || 'งานจริงตรงปก', 18));
      const p2 = sanitizeShopeeVisual(trimThaiCodePoints(phrases[1] || 'ดีเทลสวยคุ้ม', 18));
      if (p1) shortBeats.push(`0.4-3.0s: ${p1}`);
      if (p2 && maxBeats >= 2) shortBeats.push(`3.2-6.8s: ${p2}`);
    }
  }

  return {
    recommended_preset: fxPlan.recommended_preset,
    color_palette: fxCfg.colorPalette.resolvedId,
    visual_shimmer_fx: shimmer,
    handwritten_doodles: doodles,
    icons_and_stickers: stickers,
    scene_short_text_beats: shortBeats,
    negative_space_placement_lock: cleanField(
      fxPlan.negative_space_placement_lock ??
        'Shopee Video Feed Safe Slots: เว้นขอบบน 12% ขอบขวา 18% และขอบล่าง 26% โล่ง 100%; เส้นวาดชี้เข้าหาขอบนอกสินค้าจริง ส่วนสติ๊กเกอร์และคำสั้นวางเฉพาะพื้นที่ว่างฉากหลัง (Negative Space) สูงสุด 1–2 ชิ้นต่อจังหวะ ห้ามบังใบหน้า ปาก มือ หรือเนื้อสินค้าเด็ดขาด',
      220,
    ),
  };
}

function normalizeRawPlanInput(rawData: unknown): {normalized: unknown; thaiScriptCandidate?: string} {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return {normalized: rawData};
  }
  const obj: Record<string, unknown> = {...(rawData as Record<string, unknown>)};
  if (obj.input_conflict === undefined || obj.input_conflict === null) {
    obj.input_conflict = {has_conflict: false, reason: null};
  } else if (typeof obj.input_conflict === 'object' && !Array.isArray(obj.input_conflict)) {
    const ic = obj.input_conflict as Record<string, unknown>;
    const rawFlag = typeof ic.has_conflict === 'string' ? ic.has_conflict.trim().toLowerCase() : ic.has_conflict;
    const normalizedFlag = rawFlag === true || rawFlag === 'true'
      ? true
      : rawFlag === false || rawFlag === 'false' || rawFlag === undefined || rawFlag === null
        ? false
        : ic.has_conflict;
    obj.input_conflict = {...ic, has_conflict: normalizedFlag, reason: ic.reason ?? null};
  }
  if (obj.product_blueprint && typeof obj.product_blueprint === 'object' && !Array.isArray(obj.product_blueprint)) {
    const pb: Record<string, unknown> = {...(obj.product_blueprint as Record<string, unknown>)};
    if (typeof pb.detected_category === 'string') {
      pb.detected_category = pb.detected_category.trim().toUpperCase().replace(/[\s-]+/gu, '_');
    }
    if (typeof pb.locked_presentation_mode === 'string') {
      pb.locked_presentation_mode = pb.locked_presentation_mode.trim().toUpperCase().replace(/[\s-]+/gu, '_');
    }
    if (typeof pb.is_fashion_item !== 'boolean' && typeof pb.detected_category === 'string' && (categories as readonly string[]).includes(pb.detected_category)) {
      pb.is_fashion_item = pb.detected_category.startsWith('FASHION_');
    }
    delete pb.verified_product_visuals_th_en;
    obj.product_blueprint = pb;
  }
  let thaiScriptCandidate: string | undefined;
  if (obj.video_plan && typeof obj.video_plan === 'object' && !Array.isArray(obj.video_plan)) {
    const vp = obj.video_plan as Record<string, unknown>;
    if (typeof vp.thai_script === 'string' && /[ก-๙]/u.test(vp.thai_script)) {
      thaiScriptCandidate = expandMaiYamok(vp.thai_script.normalize('NFC'), '').replace(/\s+/gu, ' ').trim();
    }
  }
  return {normalized: obj, ...(thaiScriptCandidate ? {thaiScriptCandidate} : {})};
}

export function parseShopeePlan(raw:string, productName:string, index:number, repaired:boolean, styles:Record<string,string>={}, requireNoFace=false): PlanningResult {
  let data: unknown;
  try {
    const extracted = /\x60\x60\x60(?:json)?\s*([\s\S]*?)\x60\x60\x60/iu.exec(raw)?.[1] ?? raw.slice(raw.indexOf('{'),raw.lastIndexOf('}')+1);
    try {
      data = JSON.parse(extracted);
    } catch {
      data = JSON.parse(extracted.replace(/,(\s*[}\]])/gu, '$1'));
    }
  } catch {
    return {kind:'invalid',errors:['ส่ง JSON ก้อนเดียวตาม schema']};
  }
  if (data && typeof data === 'object' && 'input_conflict' in data) {
    const rawConflict = data.input_conflict as {has_conflict?:unknown;reason?:unknown}|null;
    const conflictFlag = typeof rawConflict?.has_conflict === 'string'
      ? rawConflict.has_conflict.trim().toLowerCase() === 'true'
      : rawConflict?.has_conflict === true;
    if (rawConflict && typeof rawConflict === 'object' && conflictFlag) {
      const reason = typeof rawConflict.reason === 'string' && rawConflict.reason.trim();
      return {kind:'conflict',reason:reason || 'ข้อมูลชื่อสินค้าและภาพขัดแย้งกัน'};
    }
  }
  const {normalized, thaiScriptCandidate: initialThaiCandidate} = normalizeRawPlanInput(data);
  const result = schema.safeParse(normalized);
  if (!result.success) {
    return {
      kind:'invalid',
      errors:result.error.issues.map(issue => issue.path.join('.') + ': ' + issue.message),
      ...(initialThaiCandidate ? {thaiScriptCandidate: initialThaiCandidate} : {}),
    };
  }
  const plan = result.data;
  const {product_blueprint: blueprint, first_frame_plan: frame, video_plan: video} = plan;
  const errors: string[] = [];
  const budget = resolveShopeeSpeechBudget(styles);
  const fxCfg = resolveShopeeCreativeFxConfig(
    styles,
    blueprint.detected_category,
    plan.creative_fx_plan.recommended_preset,
    blueprint.dominant_product_color,
    blueprint.recommended_color_palette,
    productName,
  );
  const coverCfg = resolveShopeeCoverConfig(
    styles,
    blueprint.detected_category,
    blueprint.dominant_product_color,
    plan.cover_plan.cover_preset_style !== 'auto' ? plan.cover_plan.cover_preset_style : plan.creative_fx_plan.recommended_preset,
    plan.cover_plan.cover_color_palette !== 'auto' ? plan.cover_plan.cover_color_palette : blueprint.recommended_color_palette,
    productName,
  );
  plan.cover_plan.cover_preset_style = coverCfg.resolvedPreset;
  plan.cover_plan.cover_color_palette = coverCfg.colorPalette.resolvedId;
  blueprint.recommended_color_palette = coverCfg.colorPalette.resolvedId;

  const fashion = blueprint.detected_category.startsWith('FASHION_');
  blueprint.is_fashion_item = fashion;

  const presence:Record<string,readonly typeof modes[number][]>={
    product:['PRODUCT_ONLY'],
    hands:['HANDS_POV_DEMO','HAND_HOLD_ONLY'],
    detail:['FEET_CLOSEUP','POV_LOOK_DOWN','HANDS_POV_DEMO','HAND_HOLD_ONLY','PRODUCT_ONLY'],
    presenter:['WEAR_FULL_LOOK','PRESENTER_DEMO','HAND_HOLD_ONLY'],
  };
  const baseAllowed = styles.presence_mode && presence[styles.presence_mode] ? presence[styles.presence_mode]! : modes;
  const enforceNoFace = requireNoFace && styles.presence_mode !== 'presenter';
  const allowedByPresence = enforceNoFace ? baseAllowed.filter(m => !presenterModeSet.has(m)) : baseAllowed;
  const holdRequired = styles.demo_action === 'hold' && styles.presence_mode !== 'product';
  if (!allowedByPresence.includes(blueprint.locked_presentation_mode)) {
    if (repaired) blueprint.locked_presentation_mode = (holdRequired || enforceNoFace) && allowedByPresence.includes('HAND_HOLD_ONLY') ? 'HAND_HOLD_ONLY' : allowedByPresence[0]!;
    else errors.push(enforceNoFace ? 'locked_presentation_mode ต้องเป็นโหมดไร้ใบหน้าบนงานลองใหม่ (HAND_HOLD_ONLY / FEET_CLOSEUP / POV_LOOK_DOWN / HANDS_POV_DEMO / PRODUCT_ONLY)' : 'locked_presentation_mode ต้องตรงกับตัวเลือกการนำเสนอ');
  }
  if (holdRequired && blueprint.locked_presentation_mode !== 'HAND_HOLD_ONLY') {
    if (repaired) blueprint.locked_presentation_mode = 'HAND_HOLD_ONLY';
    else errors.push('locked_presentation_mode ต้องถือสินค้าในท่าเดิมตลอดคลิป');
  }

  const isPresenterMode = presenterModeSet.has(blueprint.locked_presentation_mode);
  const isNoFaceMode = noFaceModeSet.has(blueprint.locked_presentation_mode);
  const isLowerFootwearMode = lowerFootwearModeSet.has(blueprint.locked_presentation_mode);
  const normalizeVisualMode = (raw: string, forCover = false): string => {
    let out = raw;
    if (isPresenterMode) out = stripScaleInflationForPresenter(out);
    if (isNoFaceMode && (!forCover || blueprint.locked_presentation_mode !== 'HANDS_POV_DEMO')) {
      out = stripFacePhrasesForNoFaceMode(out);
    }
    if (isLowerFootwearMode) {
      out = stripUpperBodyForLowerFootwearMode(out);
    }
    return out;
  };

  blueprint.product_style_dna = sanitizeShopeeVisual(expandMaiYamok(blueprint.product_style_dna, '')) || blueprint.product_style_dna;
  for (const key of ['visual_stopper', 'buyer_pain_or_desire', 'color_contrast_and_scale_lock'] as const) {
    if (blueprint[key]) {
      const cleaned = sanitizeShopeeVisual(expandMaiYamok(blueprint[key]!, ''));
      blueprint[key] = (key === 'color_contrast_and_scale_lock' && isPresenterMode
        ? stripScaleInflationForPresenter(cleaned)
        : key === 'color_contrast_and_scale_lock' && isLowerFootwearMode
          ? stripUpperBodyForLowerFootwearMode(cleaned)
          : cleaned) || null;
    }
  }

  const coverSafeSuffix = 'Single continuous camera shot (full-frame smartphone lens) at natural real-world human and product proportions matching single hero pair/item from PRODUCT_REFERENCE 100% including authentic on-product brand logos only, hero product centered at 38%-76% height with at least 18% visible floor margin below soles/product, straight horizontal centered Thai headline lockup leaving top 25% ceiling, bottom 18% floor, left/right 15% margins, top-right shopping bag icon zone and bottom-left view counter completely empty, never covering face or product.';
  plan.cover_plan.cover_generation_prompt = normalizeVisualMode(
    sanitizeCoverLayoutHazards(fixShopeeCoverThaiCopy(stripNegatedCoverDefects(sanitizeShopeeVisual(plan.cover_plan.cover_generation_prompt)))),
    true,
  ) || (plan.cover_plan.cover_generation_prompt ? coverSafeSuffix : '');

  if (styles.cover_richness === 'clean') {
    if (repaired) {
      plan.cover_plan.cover_headline_th = null;
      plan.cover_plan.cover_badge_or_subtext_th = null;
    } else if (plan.cover_plan.cover_headline_th || plan.cover_plan.cover_badge_or_subtext_th) {
      errors.push('cover_plan: โหมดปกคลีนต้องตั้ง cover_headline_th และ cover_badge_or_subtext_th เป็น null');
    }
  } else if (!coverCfg.skip) {
    if (!coverCfg.allowHeadline) plan.cover_plan.cover_headline_th = null;
    if (!coverCfg.allowBadge) plan.cover_plan.cover_badge_or_subtext_th = null;
    if (coverCfg.cleanPhotoOnly) {
      plan.cover_plan.cover_generation_prompt = cleanCleanFirstFramePrompt(plan.cover_plan.cover_generation_prompt)
        || plan.cover_plan.cover_generation_prompt;
    } else {
      for (const [key, limit] of [['cover_headline_th', 28], ['cover_badge_or_subtext_th', 36]] as const) {
        const rawText = plan.cover_plan[key];
        if (!rawText) continue;
        const expanded = fixShopeeCoverThaiCopy(
          expandMaiYamok(rawText.normalize('NFC'), '')
            .replace(emojiStripRe, ' ')
            .replace(/\s+/gu, ' ')
            .trim(),
        );
        const hasUrl = /https?:\/\/|www\./iu.test(expanded);
        const len = Array.from(expanded).length;
        if (!hasUrl && len > limit && len <= limit + 6) {
          plan.cover_plan[key] = trimThaiCodePoints(expanded, limit) || null;
        } else if (hasUrl || len > limit) {
          if (repaired) plan.cover_plan[key] = !hasUrl && key === 'cover_headline_th' ? trimThaiCodePoints(expanded, limit) || null : null;
          else errors.push(`cover_plan.${key}: ข้อความปกต้องสั้นกระชับไม่เกิน ${limit} ตัวอักษร ไร้ลิงก์/อีโมจิ/ไม้ยมก`);
        } else {
          plan.cover_plan[key] = expanded || null;
        }
      }
    }
  }

  if (styles.cover_richness !== 'skip') {
    if (!plan.cover_plan.cover_generation_prompt) {
      errors.push('cover_plan.cover_generation_prompt ต้องมีรายละเอียดภาพปก');
    } else if (coverDefectRe.test(plan.cover_plan.cover_generation_prompt)) {
      if (repaired) {
        plan.cover_plan.cover_generation_prompt = plan.cover_plan.cover_generation_prompt
          .replace(new RegExp(coverDefectRe.source, 'giu'), 'single continuous camera shot')
          .replace(/\s+/gu, ' ')
          .trim() + '. ' + coverSafeSuffix;
      } else {
        errors.push('cover_plan.cover_generation_prompt: ห้ามสั่งแบ่งครึ่งภาพ คอลลาจ หรือตัดแปะหลายช่อง ต้องเป็นภาพถ่ายมุมกล้องเดียวต่อเนื่อง');
      }
    }
  }

  frame.starting_pose_and_camera = normalizeVisualMode(sanitizeShopeeVisual(frame.starting_pose_and_camera))
    || (isNoFaceMode ? 'มุมกล้องถ่ายช่วงใช้งานจริงเห็นสินค้าชัด 100% ไม่แสดงใบหน้า' : '');
  frame.kinematic_bridge_to_video = normalizeVisualMode(sanitizeShopeeVisual(frame.kinematic_bridge_to_video))
    || (isNoFaceMode ? 'ขยับองศาสินค้าเล่นแสงธรรมชาติอย่างต่อเนื่องในมุมกล้องเดิมโดยไม่แสดงใบหน้า' : '');
  frame.first_frame_generation_prompt = normalizeVisualMode(cleanCleanFirstFramePrompt(frame.first_frame_generation_prompt))
    || (isNoFaceMode ? 'Single-pass 9:16 smartphone detail shot matching PRODUCT_REFERENCE 100% without face or floating overlay' : '');
  if (frame.video_hook_overlay_th) {
    frame.video_hook_overlay_th = sanitizeShopeeVisual(trimThaiCodePoints(frame.video_hook_overlay_th, 24)) || null;
  }
  for (const key of ['starting_pose_and_camera','kinematic_bridge_to_video','first_frame_generation_prompt'] as const) {
    if (!frame[key]) errors.push('first_frame_plan.' + key + ' ต้องมีรายละเอียดภาพที่ใช้ได้');
  }

  const rawSpeech = video.thai_script.normalize('NFC').replace(/\s+/gu,' ').trim();
  const hasHardSpeechViolation = /[0-9฿%]|https?:\/\/|www\./iu.test(rawSpeech);
  const canLocalHealSpeech = repaired || (!hasHardSpeechViolation && /[ก-๙]/u.test(rawSpeech));
  const speech = canLocalHealSpeech ? repairThaiPhrases(rawSpeech, budget.minPhrases, budget.maxPhrases) : rawSpeech;
  const phraseCount = speech.split(' ').filter(Boolean).length;
  if (/[ๆ0-9฿%#]|https?:\/\/|\p{Extended_Pictographic}/iu.test(speech) || !/[ก-๙]/u.test(speech) || phraseCount < budget.minPhrases || phraseCount > budget.maxPhrases) {
    errors.push(`thai_script: ใช้คำอ่านภาษาไทยและแบ่งเป็น ${budget.minPhrases}–${budget.maxPhrases} วลี`);
  } else if (!repaired && catalogueOpeningRe.test(speech)) {
    errors.push('thai_script: ห้ามเปิดคลิปด้วยประโยคแคตตาล็อกเรียบๆ (เช่น คู่นี้สวยมาก/วันนี้มารีวิว/ขอแนะนำ) ต้องเปิดด้วย Hook หยุดนิ้วใน 1.5–2 วินาทีแรก');
  }
  video.thai_script = speech;
  if (video.voice_prosody_direction) {
    const cleanedProsody = scrubBreathSighCue(sanitizeShopeeVisual(expandMaiYamok(video.voice_prosody_direction, '')));
    video.voice_prosody_direction = (isNoFaceMode ? stripFacePhrasesForNoFaceMode(cleanedProsody) : cleanedProsody) || null;
  }
  video.video_generation_prompt = normalizeVisualMode(sanitizeShopeeVisual(video.video_generation_prompt.replaceAll(rawSpeech,'').replaceAll(speech,'')));
  if (!video.video_generation_prompt) errors.push('video_plan ต้องระบุการเคลื่อนไหวต่อจากเฟรมแรก');

  if (isKhaRiaoInappropriate(productName, blueprint.detected_category)) {
    const hasInappropriateKhaRiao =
      khaRiaoRe.test(video.thai_script) ||
      khaRiaoRe.test(plan.cover_plan.cover_headline_th ?? '') ||
      khaRiaoRe.test(plan.cover_plan.cover_badge_or_subtext_th ?? '') ||
      plan.creative_fx_plan.scene_short_text_beats.some(beat => khaRiaoRe.test(beat));
    if (hasInappropriateKhaRiao) {
      if (!repaired) {
        errors.push('thai_script/cover_plan: ห้ามใช้คำว่า "ขาเรียว" กับสินค้าผู้ชาย รองเท้าเด็ก รองเท้าใส่ในบ้าน หรือสินค้าหมวดอื่นที่ไม่ใช่แฟชั่นเสริมทรง ให้ชูจุดเด่นจริงของตัวสินค้าแทน');
      } else {
        if (plan.cover_plan.cover_headline_th && khaRiaoRe.test(plan.cover_plan.cover_headline_th)) {
          plan.cover_plan.cover_headline_th = trimThaiCodePoints(
            plan.cover_plan.cover_headline_th.replace(khaRiaoPhraseRe, 'ทรงสวยใส่สบาย'),
            28,
          ) || null;
        }
        if (plan.cover_plan.cover_badge_or_subtext_th && khaRiaoRe.test(plan.cover_plan.cover_badge_or_subtext_th)) {
          plan.cover_plan.cover_badge_or_subtext_th = trimThaiCodePoints(
            plan.cover_plan.cover_badge_or_subtext_th.replace(khaRiaoPhraseRe, 'ทรงสวยใส่สบาย'),
            36,
          ) || null;
        }
        if (khaRiaoRe.test(video.thai_script)) {
          video.thai_script = repairThaiPhrases(
            video.thai_script.replace(khaRiaoPhraseRe, 'ทรงสวยเข้าชุดง่าย'),
            budget.minPhrases,
            budget.maxPhrases,
          );
        }
        plan.creative_fx_plan = {
          ...plan.creative_fx_plan,
          scene_short_text_beats: plan.creative_fx_plan.scene_short_text_beats.map(beat =>
            beat.replace(khaRiaoPhraseRe, 'ทรงสวยใส่สบาย'),
          ),
        };
        if (blueprint.visual_stopper && khaRiaoRe.test(blueprint.visual_stopper)) {
          blueprint.visual_stopper = blueprint.visual_stopper.replace(khaRiaoPhraseRe, 'ทรงสวยตรงปก').trim() || null;
        }
      }
    }
  }

  plan.creative_fx_plan = normalizeCreativeFxPlan(plan.creative_fx_plan, fxCfg, video.thai_script, blueprint.visual_stopper);

  const normalizedCaption = expandMaiYamok(plan.caption_raw.normalize('NFC'), '')
    .replace(emojiStripRe, '')
    .replace(/#\s+(?=[\p{L}\p{M}\p{N}_])/gu, '#')
    .replace(/\s+/gu, ' ')
    .trim();
  const rawBodyCodePoints = Array.from(normalizedCaption.replace(/#[\p{L}\p{M}\p{N}_]+/gu, '').trim()).length;
  const canAutoHealCaption = repaired || (rawBodyCodePoints >= 25 && /[ก-ฮ]/u.test(normalizedCaption) && !/https?:\/\/|www\./iu.test(normalizedCaption));
  plan.caption_raw = !validateShopeeCaption(normalizedCaption, fashion).valid && canAutoHealCaption
    ? repairShopeeCaption(normalizedCaption, productName, fashion, index)
    : normalizedCaption;
  const captionCheck = validateShopeeCaption(plan.caption_raw, fashion);
  if (!captionCheck.valid) errors.push(captionCheck.error ?? 'caption_raw ไม่ผ่านเงื่อนไข');
  const finalThaiCandidate = /[ก-๙]/u.test(speech) ? speech : initialThaiCandidate;
  return errors.length
    ? {kind:'invalid', errors, ...(finalThaiCandidate ? {thaiScriptCandidate: finalThaiCandidate} : {})}
    : {kind:'valid', plan};
}

function buildTurn3CreativeFxBlock(
  fxCfg: ShopeeCreativeFxConfig,
  fxPlan: ShopeeCreativeFxPlan,
  stripAnchor: (s: string) => string,
): string {
  if (!fxCfg.enabled) {
    return 'โหมดคลิปคลีนธรรมชาติ (Clean Raw UGC): ห้ามใส่ประกายกากเพชรเสริม ห้ามวาดเส้น Doodle/ลูกศร ห้ามใส่สติ๊กเกอร์/ไอคอนลอย และห้ามใส่ข้อความหรือตัวหนังสือลอยทับฉากทุกชนิด 100% คงไว้เฉพาะโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% (เพียงแต่ไม่เพิ่มป้ายซับไตเติลลอยทับฉาก)';
  }

  const resolvedMeta = SHOPEE_FX_PRESET_MAP[fxCfg.resolvedPreset];
  const shimmerFallback =
    fxCfg.resolvedPreset === 'luxury_glow_minimal'
      ? 'ประกายแสงวิ้งละมุนเล่นแสงเฉพาะบนผิววัสดุสินค้า'
      : fxCfg.resolvedPreset === 'fresh_taste'
        ? 'แสงธรรมชาติขับความฉ่ำวาวหรือความกรอบน่ากินบนผิวอาหารและเครื่องดื่ม'
        : 'ประกายแสงวิ้งเล่นแสงธรรมชาติเฉพาะบนวัสดุสินค้า';
  const doodlesFallback =
    fxCfg.resolvedPreset === 'clean_minimal'
      ? 'เส้นชี้ดีเทลบางเฉียบมีจุดปลายชี้วัสดุและสัดส่วนบนตัวสินค้าจริง'
      : fxCfg.resolvedPreset === 'tech_spec'
        ? 'เส้นชี้ตำแหน่งฟังก์ชันการทำงานและจุดเด่นสเปกบนตัวสินค้าจริง'
        : 'เส้นวาดมือครีเอเตอร์และลูกศรโค้งวาดมือชี้เน้นดีเทลบนตัวสินค้าจริง';
  const stickersFallback =
    fxCfg.resolvedPreset === 'luxury_glow_minimal'
      ? 'ไอคอนมินิมอลเส้นบางขนาดเล็กเรียบหรูในพื้นที่ว่างฉากหลัง'
      : fxCfg.resolvedPreset === 'tech_spec'
        ? 'ไอคอนสเปกคมชัดสื่อคุณสมบัติหลักในพื้นที่ว่างฉากหลัง'
        : fxCfg.resolvedPreset === 'fresh_taste'
          ? 'ไอคอนเล็กสื่อรสชาติ ความสดกรอบ หรือกลิ่นหอมในพื้นที่ว่างฉากหลัง'
          : 'สติ๊กเกอร์ป้ายยาและไอคอนสื่อจุดเด่นขนาดเล็กพอเหมาะไม่รกจอ';

  const lines: string[] = [
    `ลูกเล่นเชิงภาพในวิดีโอ Meta AI (โหมด ${resolvedMeta.title} · ระดับ${fxCfg.densityLabel}): คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%`,
    `- คู่สีลูกเล่นและคำสั้น (${fxCfg.colorPalette.resolvedMeta.code}): ${fxCfg.colorPalette.resolvedMeta.promptDirective}`,
  ];

  if (fxCfg.allowShimmer) {
    lines.push(`- เอฟเฟกต์แสงและมู้ดภาพ: ${sanitizeShopeeVisual(stripAnchor(fxPlan.visual_shimmer_fx || shimmerFallback))} (ช่วง 0.5–6.5s เล่นแสงเฉพาะผิววัสดุสินค้าละมุน ไม่โปรยละอองฟุ้งรกเต็มฉาก)`);
  }
  if (fxCfg.allowDoodles) {
    lines.push(`- ลายมือและเส้นวาดครีเอเตอร์: ${sanitizeShopeeVisual(stripAnchor(fxPlan.handwritten_doodles || doodlesFallback))} (จำกัด 1–2 เส้นบางคมชัดช่วง 2.0–6.0s ชี้จากพื้นที่ว่างข้างสินค้าเข้าหาจุดเด่นบนตัวสินค้าจริงโดยไม่ทับเนื้อสินค้า ห้ามวาดเส้นหลุดไปทางเสื้อผ้า ประตู หรือผนังว่างเปล่าเด็ดขาด)`);
  }
  if (fxCfg.allowStickers) {
    lines.push(`- ไอคอนและสติ๊กเกอร์ครีเอเตอร์: ${sanitizeShopeeVisual(stripAnchor(fxPlan.icons_and_stickers || stickersFallback))} (จำกัด 2–3 ชิ้นขนาดเล็กคมชัดในพื้นที่ว่างโซนบนหรือด้านข้าง ไม่ลอยเกะกะกลางจอ)`);
  }
  if (fxCfg.allowSceneText && fxPlan.scene_short_text_beats.length > 0) {
    const styleNote = fxCfg.resolvedPreset === 'handwritten_doodle'
      ? 'สไตล์ลายมือครีเอเตอร์อ่านชัด'
      : fxCfg.resolvedPreset === 'luxury_glow_minimal' || fxCfg.resolvedPreset === 'clean_minimal'
        ? 'สไตล์มินิมอลสะอาดตา'
        : fxCfg.resolvedPreset === 'tech_spec'
          ? 'สไตล์แคตตาล็อกสเปกคมชัด'
          : fxCfg.resolvedPreset === 'fresh_taste'
            ? 'สไตล์สายกินหัวมนอ่านชัด'
            : 'สไตล์ครีเอเตอร์ป้ายยาคมชัด';
    const joinedBeats = fxPlan.scene_short_text_beats
      .map(b => sanitizeShopeeVisual(stripAnchor(b)))
      .filter(Boolean)
      .join(' | ');
    lines.push(`- ข้อความสั้นกระชับในพื้นที่ว่างฉากหลัง (Negative Space 2–3 คำ ${styleNote}): ${joinedBeats}`);
  } else if (!fxCfg.allowSceneText) {
    lines.push('- กติกาห้ามข้อความลอย 100%: ไม่ใส่ข้อความหรือตัวหนังสือลอยทับฉากทุกชนิด ใช้เฉพาะลูกเล่นที่เปิดใช้งานเท่านั้น (คงไว้เฉพาะโลโก้และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%)');
  }
  const prohibited = SHOPEE_FX_ELEMENTS
    .filter(el => el.key !== 'video_scene_text' && !fxCfg[el.flag])
    .map(el => el.prohibitedLabel);
  if (prohibited.length > 0) {
    lines.push(`- กติกาห้ามลูกเล่นที่สั่งปิดเด็ดขาด: ${prohibited.join(' · ')}`);
  }
  const placementDefault = fxCfg.allowDoodles
    ? 'เส้นวาดชี้จากพื้นที่ว่างเข้าหาขอบนอกสินค้าจริงอย่างชัดเจน ส่วนสติ๊กเกอร์และคำสั้นวางเฉพาะพื้นที่ว่างฉากหลังโซนบน/ข้าง (Negative Space) ห้ามบังใบหน้า ปาก มือ หรือเนื้อสินค้าเด็ดขาด'
    : 'จัดวางลูกเล่นและคำสั้นเฉพาะในพื้นที่ว่างฉากหลังโซนบน/ข้าง (Negative Space) กลมกลืนกับแสงและการเคลื่อนไหวจริง ห้ามบังใบหน้า ปาก มือ หรือตัวสินค้าเด็ดขาด';
  lines.push(
    `- กฎพื้นที่ปลอดภัย Negative Space: ${sanitizeShopeeVisual(stripAnchor(fxPlan.negative_space_placement_lock || placementDefault))} (Shopee Video 9:16 Feed Safe Slots: เว้นขอบบน 12% ขอบขวา 18% และโซนอินเทอร์เฟซด้านล่าง 26% โล่ง 100% · จำกัดขึ้นพร้อมกันไม่เกิน 1–2 ชิ้นต่อจังหวะ)`,
  );
  return lines.join('\n');
}

export function renderShopeeMedia(studio:ShopeePromptStudio, productName:string, index:number, plan:ShopeeTurnPlan) {
  const inputs = shopeePromptInputs(studio,productName,index);
  const {product_blueprint:blueprint,first_frame_plan:frame,video_plan:video,cover_plan:cover} = plan;
  const anchor = sanitizeShopeeVisual(blueprint.locked_scene_lighting_outfit_anchor);
  const stripAnchor = (s: string) => anchor ? s.replaceAll(anchor, '').trim() : s.trim();
  const contrastLine = blueprint.color_contrast_and_scale_lock
    ? `\nล็อกคอนทราสต์สีชุด-ฉากและสัดส่วนสินค้า: ${sanitizeShopeeVisual(stripAnchor(blueprint.color_contrast_and_scale_lock))}`
    : '';
  const stopperLine = blueprint.visual_stopper
    ? `\nจุดหยุดสายตาของสินค้า: ${sanitizeShopeeVisual(stripAnchor(blueprint.visual_stopper))}`
    : '';
  const isNoFace = noFaceModeSet.has(blueprint.locked_presentation_mode);
  const effectiveVoice = resolveEffectiveVoiceDelivery(
    studio.styles,
    blueprint.detected_category,
    blueprint.locked_presentation_mode,
  );
  const scrubVoice = (s: string) => {
    const out = effectiveVoice === 'voiceover' ? scrubLipSyncCueForVoiceover(s, isNoFace) : s;
    return isNoFace ? stripFacePhrasesForNoFaceMode(out) : out;
  };
  const productOnly = blueprint.locked_presentation_mode === 'PRODUCT_ONLY' ? '\nโหมดเห็นเฉพาะสินค้า: ห้ามแสดงใบหน้า ตัวคน หรือมือในเฟรมตลอดคลิป ใช้เสียงบรรยายนอกจอ' : '';
  const charRefAuthority = isNoFace
    ? 'ภาพแนบที่ 1 CHARACTER_REFERENCE (โหมดไร้ใบหน้า: ห้ามแสดงใบหน้าในเฟรม)'
    : 'ภาพแนบที่ 1 CHARACTER_REFERENCE';
  const productAuthorityLine = `อ้างอิงสินค้าต้นฉบับจากภาพแนบใหม่ในคำขอนี้ (Visual Image Reference Authority 100% · ${charRefAuthority} + ภาพแนบที่ 2 PRODUCT_REFERENCE คัดเฉพาะคู่เอกสีเดียว): ยึดรูปทรง สี พื้นผิว สายคาด จี้ชาร์ม และคงโลโก้และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% ห้ามดึงทรงหรือกราฟิกที่เพี้ยนจากภาพหน้าปกก่อนหน้า ห้ามนำลายน้ำร้านหรือกรอบตกแต่งโฆษณาในฉากหลังมาสกรีนทับสินค้าเรียบ และห้ามขยายสินค้าใหญ่ผิดสัดส่วน`;
  const cameraContinuityLine = 'ล็อกเฟรมต่อเนื่อง 0.0–10.0s: รักษาระยะกล้องเดิมให้เห็นตัวสินค้าอยู่ในเฟรมครบ 100% ตลอดทั้งคลิป (NO waist-up portrait cutaways) ในฉากที่สะอาดโปร่งโล่งไร้สิ่งของวางเกะกะ';
  const voiceDeliveryLine = effectiveVoice === 'voiceover'
    ? (isNoFace
      ? 'รูปแบบเสียงบรรยายนอกจอ (Creator Voiceover — ไม่แสดงใบหน้า): เสียงบรรยายโดยไม่ขยับปากตลอด 0.0–10.0s รักษาระยะโฟกัสที่ตัวสินค้าคมชัด 100% จนจบคลิป'
      : 'รูปแบบเสียงพากย์ครีเอเตอร์ทับภาพ (Creator Voiceover — NO Lip-Sync Cutaway): เสียงบรรยายโดยไม่ขยับปากตลอด 0.0–10.0s ผู้รีวิวปิดปากยิ้มธรรมชาติผ่อนคลายโดยไม่ขยับปากพูดแข่งกับกล้อง ห้ามซูมหรือตัดภาพไปครึ่งตัวบนช่วง 06.0–10.0s เด็ดขาด รักษาระยะกล้องให้เห็นรองเท้า/สินค้าคมชัดครบ 100% จนจบคลิป')
    : 'รูปแบบเสียงพูดหน้ากล้อง (In-Frame Lip-Sync — ห้ามตัดซูมหลุดสินค้า): พูดเองและขยับปากตามจังหวะธรรมชาติในมุมกล้องเดิมโดยต้องเห็นตัวสินค้าอยู่ในเฟรมครบ 100% ตลอด 0.0–10.0s';
  const cleanedProductTitle = sanitizeShopeeVisual(stripAnchor(productName)) || 'สินค้าตามภาพ PRODUCT_REFERENCE';
  const safeProductName = JSON.stringify(cleanedProductTitle);
  const lock = `สถานะสินค้าตลอดคลิป: ${blueprint.locked_presentation_mode}${productOnly}
ฉาก แสง และชุดเดียวกันตลอด: ${anchor}${contrastLine}${stopperLine}
ท่ากับกล้องที่ 0.0s: ${scrubVoice(frame.starting_pose_and_camera)}
ขยับต่อจากท่านี้ที่ 0.0–2.0s: ${scrubVoice(frame.kinematic_bridge_to_video)}
${productAuthorityLine}`;
  const extraFor = (turn:'cover'|'video') => {
    const tpl = studio.templates[turn];
    const parts = [
      turn === 'video' && !tpl.includes('{{PRODUCT_NAME}}') && safeProductName ? 'ชื่อสินค้าอ้างอิง (PRODUCT_NAME): ' + safeProductName : '',
      !tpl.includes('{{USER_DIRECTIVES}}') && inputs.USER_DIRECTIVES ? 'ตั้งค่าจากแผงควบคุม:\n' + sanitizeShopeeVisual(stripAnchor(inputs.USER_DIRECTIVES)) : '',
      !tpl.includes('{{CUSTOM_NOTE}}') && inputs.CUSTOM_NOTE ? 'คำสั่งเสริม: ' + sanitizeShopeeVisual(stripAnchor(inputs.CUSTOM_NOTE)) : '',
    ].filter(Boolean);
    return parts.length ? '\n' + parts.join('\n') : '';
  };
  const price = /(?:ราคา\s*[\d,]+(?:\.\d+)?|[\d,]+(?:\.\d+)?\s*(?:บาท|฿)|฿\s*[\d,]+(?:\.\d+)?)/u.exec(productName)?.[0];
  const badge = studio.styles.price_badge_mode === 'title_only' && price ? 'ป้ายราคาใช้ได้เฉพาะ ' + price : 'ไม่มีป้ายราคา';
  const spoken = studio.styles.spoken_price === 'title_only' && price ? 'พูดราคาได้เฉพาะ ' + price : 'ห้ามพูดราคา';
  const firstFrameRule = 'กติกาเฟรมตั้งต้น Single-Pass (0.0s): สร้างเฟรมแรกเพียงครั้งเดียวด้วยสัดส่วนสรีระและสินค้าตามจริง (ห้ามครอปขยายเฉพาะสินค้าหรือแก้ไขซ้ำ) คงโลโก้และจี้ชาร์มจริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% (ไม่เพิ่มป้ายซับไตเติลหรือสติ๊กเกอร์ลอยทับเฟรมตั้งต้น)';
  const prosodyTail = isNoFace
    ? ' (เริ่มพูดคำแรกทันทีโดยไม่ถอนหายใจต้นคลิป และเมื่อพูดจบก่อน 9.5s ให้จบเสียงอย่างนุ่มนวลเงียบสงบ ไม่หัวเราะท้ายคลิป)'
    : ' (เริ่มพูดคำแรกทันทีโดยไม่ถอนหายใจต้นคลิป และเมื่อพูดจบก่อน 9.5s ให้ปิดปากยิ้มธรรมชาติเงียบๆ ไม่หัวเราะท้ายคลิป)';
  const prosody = scrubVoice(scrubBreathSighCue(sanitizeShopeeVisual(stripAnchor(video.voice_prosody_direction || resolveShopeeSpeechBudget(studio.styles).emotionHint))))
    + prosodyTail;

  const fxCfg = resolveShopeeCreativeFxConfig(
    studio.styles,
    blueprint.detected_category,
    plan.creative_fx_plan?.recommended_preset,
    blueprint.dominant_product_color,
    blueprint.recommended_color_palette ?? plan.creative_fx_plan?.color_palette,
    productName,
  );
  const coverCfg = resolveShopeeCoverConfig(
    studio.styles,
    blueprint.detected_category,
    blueprint.dominant_product_color,
    cover.cover_preset_style ?? plan.creative_fx_plan?.recommended_preset,
    cover.cover_color_palette ?? blueprint.recommended_color_palette,
    productName,
  );
  const normalizedFx = normalizeCreativeFxPlan(
    plan.creative_fx_plan ?? {
      recommended_preset: 'auto',
      color_palette: 'auto',
      visual_shimmer_fx: null,
      handwritten_doodles: null,
      icons_and_stickers: null,
      scene_short_text_beats: [],
      negative_space_placement_lock: null,
    },
    fxCfg,
    video.thai_script,
    blueprint.visual_stopper,
  );
  const creativeFxBlock = buildTurn3CreativeFxBlock(fxCfg, normalizedFx, stripAnchor);

  const coverCopyLines: string[] = [];
  if (!coverCfg.skip && !coverCfg.cleanPhotoOnly) {
    const headline = cover.cover_headline_th?.trim();
    if (coverCfg.allowHeadline) {
      if (headline && !cover.cover_generation_prompt.includes(headline)) {
        coverCopyLines.push(`พาดหัวหลักบนปก (จัดวางแนวนอนตรง 0° กึ่งกลางภาพ 1 บรรทัด เว้นเพดานด้านบนสุด 25% ขอบล่าง 18% ขอบซ้ายขวา 15% และเว้นโซนถุงช้อปปิ้งมุมขวาบนโล่ง 100% ไม่ทับใบหน้าหรือสินค้า): "${fixShopeeCoverThaiCopy(headline)}"`);
      }
    } else {
      coverCopyLines.push('กติกาห้ามพาดหัวหลักบนปก: ห้ามวาดข้อความพาดหัวหลักทับภาพปก (ปิดพาดหัว 0° ตามสวิตช์ผู้ใช้)');
    }
    const subtext = cover.cover_badge_or_subtext_th?.trim();
    if (coverCfg.allowBadge) {
      if (subtext && !cover.cover_generation_prompt.includes(subtext)) {
        coverCopyLines.push(`ป้ายจุดขายเสริมบนปก (วางเป็นแถบขนาดกลางอ่านง่ายซ้อนกึ่งกลางติดใต้พาดหัวหลักเป็นกลุ่มเดียวกัน ห้ามแยกไปมุมข้างหรือทับตัวสินค้า): "${fixShopeeCoverThaiCopy(subtext)}"`);
      }
    } else {
      coverCopyLines.push('กติกาห้ามป้ายคำเสริมบนปก: ห้ามวาดแถบป้ายคำเสริมรองใต้พาดหัว (ปิดป้ายคำเสริมตามสวิตช์ผู้ใช้)');
    }
  }
  const coverCopyBlock = coverCopyLines.length ? '\n' + coverCopyLines.join('\n') : '';
  const coverText = coverCfg.cleanPhotoOnly
    ? 'ปกคลีนธรรมชาติ: คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% (เพียงแต่ไม่เพิ่มพาดหัว ป้ายราคา หรือสติกเกอร์ลอยทับปก)'
    : `คู่สีและสไตล์ตัวอักษรหน้าปก (${coverCfg.colorPalette.resolvedMeta.code}): ${coverCfg.colorPalette.resolvedMeta.promptDirective} · ${SHOPEE_FX_PRESET_MAP[coverCfg.resolvedPreset].coverDirective} · ${badge} · ${productAuthorityLine}`;
  const isLowerFootwear = lowerFootwearModeSet.has(blueprint.locked_presentation_mode);
  const rawCoverBase = sanitizeCoverLayoutHazards(fixShopeeCoverThaiCopy(sanitizeShopeeVisual(stripAnchor(cover.cover_generation_prompt))));
  const coverBasePrompt = coverCfg.cleanPhotoOnly
    ? cleanCleanFirstFramePrompt(rawCoverBase) || rawCoverBase
    : rawCoverBase;
  const cleanedCoverPrompt = isLowerFootwear ? stripUpperBodyForLowerFootwearMode(coverBasePrompt) : coverBasePrompt;
  const strippedCoverContrast = isLowerFootwear && contrastLine ? stripUpperBodyForLowerFootwearMode(contrastLine) : '';
  const coverContrastLine = isLowerFootwear
    ? (strippedCoverContrast ? '\n' + strippedCoverContrast : '')
    : contrastLine;
  const videoExtra = extraFor('video');
  const rawStrippedVideoMotion = stripAnchor(video.video_generation_prompt);
  const baseCleanedMotion = cleanCleanFirstFramePrompt(rawStrippedVideoMotion) || sanitizeShopeeVisual(rawStrippedVideoMotion);
  const cleanedVideoMotion = scrubVoice(baseCleanedMotion);
  const cleanedFirstFramePrompt = scrubVoice(cleanCleanFirstFramePrompt(stripAnchor(frame.first_frame_generation_prompt)));

  return {
    cover:renderShopeeTurn(studio,'cover',{...inputs,PRODUCT_NAME:safeProductName,COVER_PROMPT_FROM_JSON:cleanedCoverPrompt+coverCopyBlock+(coverContrastLine ? coverContrastLine : '')+'\n'+coverText+extraFor('cover')}),
    video:renderShopeeTurn(studio,'video',{
      ...inputs,
      PRODUCT_NAME:safeProductName,
      FIRST_FRAME_PROMPT_FROM_JSON:lock+'\n'+cleanedFirstFramePrompt+'\n'+firstFrameRule+'\nไม่มีป้ายราคา',
      VIDEO_PROMPT_FROM_JSON:lock+'\n'+cameraContinuityLine+'\n'+voiceDeliveryLine+'\n'+cleanedVideoMotion+'\n'+creativeFxBlock+'\nกำกับน้ำเสียงและอารมณ์ผู้พูด: '+prosody+'\n'+spoken+videoExtra+'\nบทพูดสำหรับเสียงเท่านั้น ห้ามแสดงเป็นกราฟิก: '+video.thai_script,
    }),
  };
}
