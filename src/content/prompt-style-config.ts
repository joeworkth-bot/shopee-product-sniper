export const REVIEW_STYLE_IDS = [
  'bestie_paya',
  'practical_demo',
  'aesthetic_mood',
  'detail_inspector',
  'smart_deal_hunter',
  'pov_routine',
  'quick_verdict',
] as const;

export const CATEGORY_IDS = [
  'SHOES',
  'SHOES_KIDS',
  'CLOTHING',
  'BAGS',
  'OTHER_FASHION',
  'BEAUTY_PERSONAL',
  'GADGET_ELECTRONICS',
  'HOME_KITCHEN_LIVING',
  'FOOD_BEVERAGE',
  'STANDARD',
] as const;

export const STYLE_KEYS = [
  'category', 'review_style', 'presence', 'voice', 'scene_vibe', 'lighting', 'outfit_silhouette', 'color_palette',
  'camera_framing', 'camera_angle', 'camera_movement', 'hook_style', 'cta_style', 'speech_tone', 'music', 'text',
  'text_style', 'text_placement', 'price_mode',
  'location', 'outfit_top', 'outfit_bottom', 'outfit_shoes', 'opening', 'interaction', 'reaction', 'product_hero', 'cta', 'pricetag',
] as const;

export type StyleKey = typeof STYLE_KEYS[number];

type Field = {
  key: StyleKey;
  label: string;
  group: string;
  options?: readonly string[];
  legacy?: true;
};

/**
 * 19 canonical controls, all defaulting to `auto`.
 * Legacy keys stay parseable so stored channel revisions keep working; they are
 * hidden from the panel and carried through `compileActiveStyleOverrides`.
 */
export const STYLE_FIELDS: readonly Field[] = [
  {key:'category', label:'หมวดสินค้า', group:'สินค้าและผู้เล่า', options:['auto', ...CATEGORY_IDS]},
  {key:'review_style', label:'สไตล์การรีวิว', group:'สินค้าและผู้เล่า', options:['auto', ...REVIEW_STYLE_IDS]},
  {key:'presence', label:'การปรากฏตัว', group:'สินค้าและผู้เล่า', options:['auto','full_presenter','lower_body_focus','hands_only','product_only']},
  {key:'voice', label:'รูปแบบเสียง', group:'สินค้าและผู้เล่า', options:['auto','lip_sync','voiceover']},
  {key:'scene_vibe', label:'แนวสถานที่', group:'ฉากและชุด'},
  {key:'lighting', label:'โทนแสง', group:'ฉากและชุด', options:['auto','morning_sun','open_shade','warm_afternoon','bright_window_indoor']},
  {key:'outfit_silhouette', label:'โครงสร้างชุด', group:'ฉากและชุด'},
  {key:'color_palette', label:'โทนสีชุด', group:'ฉากและชุด', options:['auto','olive_sage','terracotta_warm','slate_blue','mauve_rose','butter_oat','navy_accent','burgundy_cream','mint_fresh','denim_classic','cocoa_earth','two_tone_stripe']},
  {key:'camera_framing', label:'ระยะภาพ', group:'กล้องและลำดับภาพ', options:['auto','low_3_4_hero','medium_full','waist_up','tabletop_pov','close_detail']},
  {key:'camera_angle', label:'มุมกล้อง', group:'กล้องและลำดับภาพ', options:['auto','eye_level','natural_3_4','slight_high_angle','low_3_4_footwear']},
  {key:'camera_movement', label:'การเคลื่อนกล้อง', group:'กล้องและลำดับภาพ', options:['auto','steady_handheld','slow_push_in','natural_follow','subtle_pan']},
  {key:'hook_style', label:'จังหวะเปิดคลิป', group:'กล้องและลำดับภาพ', options:['auto','paya_surprise','instant_use','detail_closeup','styling_check','value_highlight']},
  {key:'cta_style', label:'แนวคำชวนดูสินค้า', group:'กล้องและลำดับภาพ', options:['auto','tap_basket','check_variants','grab_deal','see_details','try_match']},
  {key:'speech_tone', label:'โทนเสียงพูด', group:'เสียงและข้อความ', options:['auto','paya_excited','friendly_warm','sweet_polite','crisp_confident']},
  {key:'music', label:'ดนตรี', group:'เสียงและข้อความ', options:['auto','off','upbeat_pop','acoustic_chill','lofi_modern','cafe_aesthetic']},
  {key:'text', label:'ข้อความบนคลิป', group:'เสียงและข้อความ', options:['auto','on','off']},
  {key:'text_style', label:'สไตล์ข้อความ', group:'เสียงและข้อความ', options:['auto','bold_clean_sans','minimal_modern','playful_creator']},
  {key:'text_placement', label:'ตำแหน่งข้อความ', group:'เสียงและข้อความ', options:['auto','top_center','upper_left','upper_right']},
  {key:'price_mode', label:'นโยบายราคา', group:'เสียงและข้อความ', options:['auto','off','soft_budget','exact_verified']},
  {key:'location', label:'สถานที่ (รุ่นเดิม)', group:'ฉากและชุด', legacy:true},
  {key:'outfit_top', label:'เสื้อท่อนบน (รุ่นเดิม)', group:'ฉากและชุด', legacy:true},
  {key:'outfit_bottom', label:'เสื้อผ้าท่อนล่าง (รุ่นเดิม)', group:'ฉากและชุด', legacy:true},
  {key:'outfit_shoes', label:'รองเท้าประกอบชุด (รุ่นเดิม)', group:'ฉากและชุด', legacy:true},
  {key:'opening', label:'ภาพเปิด (รุ่นเดิม)', group:'กล้องและลำดับภาพ', legacy:true},
  {key:'interaction', label:'การสาธิตสินค้า (รุ่นเดิม)', group:'กล้องและลำดับภาพ', legacy:true},
  {key:'reaction', label:'จังหวะรีแอ็กชัน (รุ่นเดิม)', group:'กล้องและลำดับภาพ', legacy:true},
  {key:'product_hero', label:'ภาพสินค้าช่วงท้าย (รุ่นเดิม)', group:'กล้องและลำดับภาพ', legacy:true},
  {key:'cta', label:'แนวคำชวนดู (รุ่นเดิม)', group:'เสียงและข้อความ', legacy:true},
  {key:'pricetag', label:'ป้ายราคา (รุ่นเดิม)', group:'เสียงและข้อความ', options:['auto','on','off'], legacy:true},
] as const;

export type PromptStyleConfig = Record<StyleKey, string>;
export const STYLE_MARKER = 'TWO_ROUND_NATIVE_VIDEO_V1';

export const CANONICAL_STYLE_KEYS = STYLE_FIELDS.filter(field => !field.legacy).map(field => field.key);
export const CANONICAL_STYLE_FIELDS = STYLE_FIELDS.filter(field => !field.legacy);

/** Old key names map onto the canonical key that absorbed their meaning. */
const LEGACY_ALIASES: ReadonlyArray<readonly [StyleKey, StyleKey]> = [
  ['scene_vibe', 'location'],
  ['outfit_silhouette', 'outfit_top'],
  ['outfit_silhouette', 'outfit_bottom'],
  ['hook_style', 'opening'],
  ['cta_style', 'cta'],
  ['price_mode', 'pricetag'],
];

export function defaultStyleConfig(): PromptStyleConfig {
  return Object.fromEntries(STYLE_FIELDS.map(field => [field.key, 'auto'])) as PromptStyleConfig;
}

const isSet = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value !== 'auto';

/**
 * Boundary validator: accepts a partial or legacy object and returns the full
 * 20-key configuration. Unknown keys are ignored, every stored key is checked
 * against its option list, and legacy aliases backfill the canonical key only
 * when the canonical key is absent.
 */
/** Keys whose value gates runtime behaviour: an unknown value must never leak in. */
const CRITICAL_ENUMS = new Set<StyleKey>(['category', 'review_style', 'presence', 'voice', 'music', 'text', 'price_mode']);

/** Values the old panel allowed that no longer exist as options. */
const LEGACY_VALUES: Partial<Record<StyleKey, Record<string, string>>> = {
  music: {on: 'auto'},
  pricetag: {on: 'auto'},
};

/**
 * Normalises a stored configuration.
 *
 * `read` (default) accepts anything an older revision can contain without
 * throwing: unknown critical enums fall back to `auto`, while descriptive
 * fields keep their free text so operator wording survives.
 * `write` rejects an unknown value for a critical key, for a panel or API that
 * is about to persist a user choice.
 */
export function normalizeStyleConfig(raw: unknown, mode: 'read' | 'write' = 'read'): PromptStyleConfig {
  const values = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const config = defaultStyleConfig();
  for (const field of STYLE_FIELDS) {
    const value = values[field.key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      if (mode === 'write') throw Error(`การตั้งค่า ${field.label} ไม่ถูกต้อง`);
      continue;
    }
    if (!value.trim() || /[\r\n]/u.test(value) || Array.from(value).length > 200) {
      if (mode === 'write') throw Error(`การตั้งค่า ${field.label} ไม่ถูกต้อง`);
      continue;
    }
    const resolved = LEGACY_VALUES[field.key]?.[value] ?? value;
    if (field.options && !field.options.includes(resolved)) {
      if (mode === 'write' && CRITICAL_ENUMS.has(field.key)) {
        throw Error(`การตั้งค่า ${field.label} ต้องเป็นค่าที่กำหนดไว้`);
      }
      if (CRITICAL_ENUMS.has(field.key)) continue;
    }
    config[field.key] = resolved;
  }
  for (const [canonical, legacy] of LEGACY_ALIASES) {
    if (!isSet(config[canonical]) && isSet(config[legacy])) config[canonical] = config[legacy]!;
  }
  return config;
}

/** Legacy hook marker still present in stored channel templates. */
export function legacyHookOverlay(template: string): boolean {
  return /^HOOK_OVERLAY:\s*ON\s*$/imu.test(template);
}

/**
 * Hook text is mandatory only when the channel explicitly keeps HOOK_OVERLAY:ON
 * and clip text is enabled. `text:on` alone permits overlay text but never
 * forces the planner to invent a Thai hook, and `text:off` always wins.
 */
export function hookTextRequired(config: { text?: string; hookOverlay?: boolean } = {}): boolean {
  return config.hookOverlay === true && (config.text ?? 'auto') !== 'off';
}

export function parseStyleConfig(template: string): PromptStyleConfig {
  const match = /^PROMPT_STYLE_CONFIG: (.+)$/mu.exec(template);
  if (!match) {
    const config = defaultStyleConfig();
    if (/^HOOK_OVERLAY:\s*OFF\s*$/imu.test(template)) config.text = 'off';
    return config;
  }
  let data: unknown;
  try {
    data = JSON.parse(match[1]!);
  } catch {
    throw Error('การตั้งค่าสไตล์ไม่ถูกต้อง');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('การตั้งค่าสไตล์ไม่ถูกต้อง');
  return normalizeStyleConfig(data);
}

/** Persist only the keys the operator actually set, so stored prompts stay small. */
export function withStyleConfig(template: string, config: PromptStyleConfig): string {
  const normalized = template
    .replace(/^TWO_ROUND_NATIVE_VIDEO_V1\s*$/gmu, '')
    .replace(/^PROMPT_STYLE_CONFIG: .*$/gmu, '')
    .trimEnd();
  const active = Object.fromEntries(Object.entries(normalizeStyleConfig(config, 'write')).filter(([, value]) => value !== 'auto'));
  const output = `${normalized}\n${STYLE_MARKER}\nPROMPT_STYLE_CONFIG: ${JSON.stringify(active)}\n`;
  parseStyleConfig(output);
  return output;
}

export function compileActiveStyleOverrides(config: PromptStyleConfig | Record<string, string> = {}): string {
  const resolved = normalizeStyleConfig(config);
  const lines: string[] = [];
  const push = (value: string | undefined, line: string) => { if (isSet(value)) lines.push(line.replace('{v}', value!)); };

  push(resolved.category, '- หมวดสินค้าบังคับ: "{v}"');
  push(resolved.review_style, '- สไตล์การรีวิวบังคับ: "{v}"');
  push(resolved.presence, '- รูปแบบการปรากฏตัวผู้รีวิว: "{v}"');
  push(resolved.voice, '- รูปแบบเสียงพูด: "{v}"');
  push(resolved.scene_vibe, '- บังคับแนวสถานที่: "{v}"');
  push(resolved.lighting, '- บังคับโทนแสง: "{v}"');
  push(resolved.outfit_silhouette, '- บังคับโครงสร้างชุด: "{v}"');
  push(resolved.outfit_top, '- บังคับเสื้อท่อนบน: "{v}"');
  push(resolved.outfit_bottom, '- บังคับท่อนล่าง: "{v}"');
  if (isSet(resolved.color_palette)) lines.push(`- บังคับโทนสีชุด: "${resolved.color_palette}" (ห้ามกลืนกับสีหลักของสินค้า)`);
  push(resolved.camera_framing, '- บังคับระยะกล้องเฟรมเปิด: "{v}"');
  push(resolved.camera_angle, '- บังคับมุมกล้อง: "{v}"');
  push(resolved.camera_movement, '- บังคับการเคลื่อนกล้อง: "{v}"');
  push(resolved.hook_style, '- บังคับจังหวะเปิด 0–2s: "{v}"');
  push(resolved.interaction, '- บังคับท่าสาธิต 2–6s: "{v}"');
  push(resolved.reaction, '- บังคับรีแอ็กชัน 6–7.5s: "{v}"');
  push(resolved.product_hero, '- บังคับช็อตจบ 7.5–10s: "{v}"');
  push(resolved.cta_style, '- บังคับแนว CTA ปิดท้าย: "{v}"');
  if (isSet(resolved.speech_tone)) lines.push(`- บังคับโทนน้ำเสียง: "${resolved.speech_tone}" (ความเร็วพูดปกติธรรมชาติ จบทัน 9.5s)`);

  if (resolved.music === 'off' || resolved.music === 'none') {
    lines.push('- เพลงประกอบ: ปิดเพลงประกอบ (ตั้ง music_mood เป็น "none")');
  } else if (isSet(resolved.music)) {
    lines.push(`- บังคับแนวเพลงประกอบ: "${resolved.music}"`);
  }

  if (resolved.text === 'off') {
    lines.push('- ข้อความพาดหัวบนคลิป: ปิดการแสดงข้อความ (ตั้ง hook_text_th, hook_text_style, hook_text_placement เป็น null ทั้งหมด)');
  } else {
    push(resolved.text_style, '- บังคับสไตล์ฟอนต์ Hook Text: "{v}"');
    push(resolved.text_placement, '- บังคับตำแหน่งวาง Hook Text: "{v}"');
  }

  if (resolved.price_mode === 'off') {
    lines.push('- กฎราคา: ห้ามพูดราคาและห้ามติดป้ายราคาเด็ดขาด (ตั้ง price_tag_th เป็น null)');
  } else if (resolved.price_mode === 'exact_verified') {
    lines.push('- กฎราคา: หากมีราคาขายจริงระบุใน PRODUCT_NAME ให้ใส่ป้าย price_tag_th (เช่น "499.-") และกล่าวถึงราคาเป็นคำอ่านไทยได้');
  } else {
    lines.push('- กฎราคา: หากมีราคาจริงระบุใน PRODUCT_NAME สามารถพูดเป็นงบคุ้มค่า (เช่น "งบสี่ร้อยกว่าบาท") หรือบอกราคาจริงเป็นคำอ่านไทย และใส่ price_tag_th เฉพาะเมื่อเป็นราคาเดียวที่ชัดเจน');
  }


  return lines.length > 0
    ? `=== HARD USER OVERRIDES (บังคับใช้เหนือค่า Seed อัตโนมัติ) ===\n${lines.join('\n')}`
    : '=== โหมดอัตโนมัติเต็มรูปแบบ (ยึดตาม Product Style DNA + CREATIVE VARIATION SEED ด้านล่าง) ===';
}
