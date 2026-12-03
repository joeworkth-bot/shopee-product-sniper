import {SHOPEE_DEFAULT_TEMPLATES} from './shopee-turn-templates.js';
import {buildVariationSeed,hashString} from './variation-seed.js';

const marker = 'SHOPEE_VIDEO_PROMPT_STUDIO_V1\n';
export type Turn = 'planning' | 'cover' | 'video';
export type ShopeePromptStudio = {styles: Record<string, string>; customNote: string; templates: Record<Turn, string>};

export type ShopeeFxPresetId =
  | 'auto'
  | 'luxury_glow_minimal'
  | 'handwritten_doodle'
  | 'clean_minimal'
  | 'pop_stickers_text'
  | 'tech_spec'
  | 'fresh_taste'
  | 'fx_icons_no_text'
  | 'clean_raw_ugc';

export type ShopeeFxDensity = 'subtle' | 'balanced' | 'lively';

export type ShopeeColorPaletteId =
  | 'auto'
  | 'warm_ivory'
  | 'espresso_cream'
  | 'berry_soft'
  | 'sage_fresh'
  | 'cyber_slate'
  | 'contrast_lock';

export interface ShopeeColorPaletteMeta {
  readonly id: ShopeeColorPaletteId;
  readonly code: string;
  readonly title: string;
  readonly subtitle: string;
  readonly badge: string | null;
  readonly targetCondition: string;
  readonly textHex: string;
  readonly accentHex: string;
  readonly backdropHex: string;
  readonly swatches: readonly [string, string, string];
  readonly promptDirective: string;
}

export const SHOPEE_COLOR_PALETTES: readonly ShopeeColorPaletteMeta[] = [
  {
    id: 'auto',
    code: 'AUTO',
    title: 'วิเคราะห์คู่สีตามสีสินค้าอัตโนมัติ',
    subtitle: 'AI Smart Contrast',
    badge: 'แนะนำ',
    targetCondition: 'อ่านสีหลักของสินค้าและแสงฉากจากภาพ PRODUCT_REFERENCE แล้วจับคู่สีที่ตัวหนังสือคมชัด >= 4.5:1 อัตโนมัติ',
    textHex: '#FFFDF9',
    accentHex: '#B7FF3C',
    backdropHex: '#11161D',
    swatches: ['#FFFDF9', '#B7FF3C', '#11161D'],
    promptDirective: 'จับคู่สีตัวอักษร ป้ายคำเสริม และขอบ/กล่องรองหลังให้ตัดกับสีหลักสินค้าและแสงฉากจริง (Contrast >= 4.5:1) โดยไม่ใช้สีส้ม #EE4D2D ทับซ้อนโทนสีอินเทอร์เฟซแอป',
  },
  {
    id: 'warm_ivory',
    code: 'C1',
    title: 'ขาวงาช้าง & ทองแชมเปญ',
    subtitle: 'C1 · สินค้าเข้ม / ฉากมืด',
    badge: null,
    targetCondition: 'สินค้าสีดำ กรมท่า น้ำตาลเข้ม เทาเข้ม หรือฉากมู้ดอบอุ่น/เข้ม',
    textHex: '#FFFDF9',
    accentHex: '#F6D365',
    backdropHex: '#141414',
    swatches: ['#FFFDF9', '#F6D365', '#141414'],
    promptDirective: 'C1 Warm Ivory: ตัวอักษรหลักสีขาวงาช้าง (#FFFDF9) ไฮไลต์สีทองแชมเปญ (#F6D365) รองพื้นด้วยเงาดำฟุ้งหรือแถบดำโปร่งแสง (#141414 65%) ขับสินค้าสีเข้มให้ดูพรีเมียม',
  },
  {
    id: 'espresso_cream',
    code: 'C2',
    title: 'เอสเพรสโซเข้มบนแถบครีมนม',
    subtitle: 'C2 · สินค้าขาว-ครีม-เบจ / ฉากสว่าง',
    badge: null,
    targetCondition: 'สินค้าสีขาว ครีม เบจ ไม้สว่าง หรือฉากห้องสว่างคลีน (กันตัวหนังสือขาวจมพื้นขาว)',
    textHex: '#3B2B23',
    accentHex: '#C87D55',
    backdropHex: '#FFF8EE',
    swatches: ['#3B2B23', '#C87D55', '#FFF8EE'],
    promptDirective: 'C2 Espresso Cream: ตัวอักษรหลักสีน้ำตาลเอสเพรสโซเข้ม (#3B2B23) ไฮไลต์สีคาราเมลอุ่น (#C87D55) บนแถบป้ายครีมนม (#FFF8EE) แก้ปัญหาตัวหนังสือขาวจมบนสินค้า/ฉากสีขาว',
  },
  {
    id: 'berry_soft',
    code: 'C3',
    title: 'ขาว & ราสป์เบอร์รีละมุน',
    subtitle: 'C3 · สินค้าชมพู-ม่วง-โรสโกลด์',
    badge: null,
    targetCondition: 'สินค้าบิวตี้/แฟชั่นโทนชมพู แดงตุ่น ม่วงพาสเทล หรือโรสโกลด์',
    textHex: '#FFFFFF',
    accentHex: '#E84A7F',
    backdropHex: '#5E2B3B',
    swatches: ['#FFFFFF', '#E84A7F', '#5E2B3B'],
    promptDirective: 'C3 Berry Soft: ตัวอักษรหลักสีขาวสะอาด (#FFFFFF) ป้ายไฮไลต์สีชมพูราสป์เบอร์รี (#E84A7F) ตัดขอบ/ป้ายรองสีน้ำตาลอมชมพูเข้ม (#5E2B3B) กลมกลืนกับโทนผิวโดยไม่ทำให้สีสินค้าหมอง',
  },
  {
    id: 'sage_fresh',
    code: 'C4',
    title: 'ขาว & เหลืองเนยขอบเขียวเข้ม',
    subtitle: 'C4 · สินค้าเขียว-เหลือง-อาหาร',
    badge: null,
    targetCondition: 'สินค้าโทนเขียว เหลือง มัทฉะ ธรรมชาติ หรืออาหาร/เครื่องดื่ม',
    textHex: '#FFFFFF',
    accentHex: '#FFD166',
    backdropHex: '#1E352F',
    swatches: ['#FFFFFF', '#FFD166', '#1E352F'],
    promptDirective: 'C4 Sage Fresh: ตัวอักษรหลักสีขาว (#FFFFFF) คำเน้นสีเหลืองเนยสด (#FFD166) ตัดขอบ/ป้ายรองสีเขียวเข้ม (#1E352F) สดสะอาดและแยกชัดจากโทนสีส้มของอินเทอร์เฟซแอป',
  },
  {
    id: 'cyber_slate',
    code: 'C5',
    title: 'ขาว & ฟ้าไซอันบนป้ายกรมท่า',
    subtitle: 'C5 · สินค้าฟ้า-เงิน-เมทัลลิก',
    badge: null,
    targetCondition: 'สินค้าโทนฟ้า น้ำเงิน เงิน โลหะ หรือแกดเจ็ต/เครื่องใช้ไฟฟ้า',
    textHex: '#FFFFFF',
    accentHex: '#38BDF8',
    backdropHex: '#0F172A',
    swatches: ['#FFFFFF', '#38BDF8', '#0F172A'],
    promptDirective: 'C5 Cyber Slate: ตัวอักษรหลักสีขาวคม (#FFFFFF) คำเน้น/ไอคอนสีฟ้าสว่าง (#38BDF8) บนกล่องกรมท่าเข้มโปร่งแสง (#0F172A 78%) อ่านสเปกชัดบนพื้นผิวเงาสะท้อน',
  },
  {
    id: 'contrast_lock',
    code: 'C6',
    title: 'ขาว-เหลืองสดขอบดำคม',
    subtitle: 'C6 · สินค้าหลากสี / ลายพร้อย / ขายไว',
    badge: null,
    targetCondition: 'สินค้าหลายสี มีลวดลายเยอะ ฉากใช้งานจริง หรือเน้นหยุดนิ้วขายไว',
    textHex: '#FFFFFF',
    accentHex: '#FFE600',
    backdropHex: '#111111',
    swatches: ['#FFFFFF', '#FFE600', '#111111'],
    promptDirective: 'C6 Contrast Lock: ตัวอักษรหลักสีขาวหนา (#FFFFFF) คำเน้นสีเหลืองหยุดนิ้ว (#FFE600) ตัดขอบดำคมชัด (#111111) หรือแถบดำโค้งมน อ่านออก 100% บนพื้นหลังทุกลวดลาย',
  },
] as const;

export const SHOPEE_COLOR_PALETTE_MAP: Record<ShopeeColorPaletteId, ShopeeColorPaletteMeta> = Object.fromEntries(
  SHOPEE_COLOR_PALETTES.map(p => [p.id, p]),
) as Record<ShopeeColorPaletteId, ShopeeColorPaletteMeta>;

export interface ResolvedShopeeColorPalette {
  mode: ShopeeColorPaletteId;
  resolvedId: Exclude<ShopeeColorPaletteId, 'auto'>;
  meta: ShopeeColorPaletteMeta;
  resolvedMeta: ShopeeColorPaletteMeta;
  reason: string;
}

const isValidColorPaletteId = (v: string | undefined): v is ShopeeColorPaletteId =>
  Boolean(v && Object.hasOwn(SHOPEE_COLOR_PALETTE_MAP, v));

const matchColorPaletteFromText = (raw: string): Exclude<ShopeeColorPaletteId, 'auto'> | null => {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (/(?:หลากสี|หลายสี|ลายพร้อย|มัดย้อม|สายรุ้ง|\b(?:multicolor|multi[- ]?color|rainbow|patterned|prints?)\b)/iu.test(s)) return 'contrast_lock';
  if (/(?:ขาว|ครีม|เบจ|งาช้าง|ไข่ไก่|(?<!ข)นม|โอ๊ต|ไม้สว่าง|\b(?:white|cream|beige|ivory|oat(?:meal)?|off[- ]?white)\b)/iu.test(s)) return 'espresso_cream';
  if (/(?:ชมพู|ม่วง|โรส|พีช|เบอร์รี่|บานเย็น|\b(?:pink|rose|berry|lilac|lavender|magenta|peach)\b)/iu.test(s)) return 'berry_soft';
  if (/(?:เขียว|เหลือง|มัทฉะ|มะกอก|เลมอน|มินต์|\b(?:green|sage|olive|yellow|matcha|mint)\b)/iu.test(s)) return 'sage_fresh';
  if (/(?:ฟ้า|น้ำเงิน|คราม|เงิน|โลหะ|ไทเทเนียม|เมทัลลิก|สแตนเลส|\b(?:blue|navy|silver|titanium|metallic|chrome|cyan)\b)/iu.test(s)) return 'cyber_slate';
  if (/(?:ดำ|เทาเข้ม|โกโก้|ช็อกโกแลตเข้ม|น้ำตาลเข้ม|\b(?:black|charcoal|dark)\b)/iu.test(s)) return 'warm_ivory';
  return null;
};

export function resolveShopeeColorPalette(
  styles: Record<string, string> = {},
  detectedCategory?: string,
  dominantProductColor?: string | null,
  recommendedPalette?: string | null,
  productName?: string,
): ResolvedShopeeColorPalette {
  const rawMode: ShopeeColorPaletteId = isValidColorPaletteId(styles.color_palette) ? styles.color_palette : 'auto';
  if (rawMode !== 'auto') {
    const chosen = SHOPEE_COLOR_PALETTE_MAP[rawMode];
    return {
      mode: rawMode,
      resolvedId: rawMode,
      meta: chosen,
      resolvedMeta: chosen,
      reason: 'ผู้ใช้เลือกคู่สีเองจากแผงตั้งค่า',
    };
  }

  let resolvedId: Exclude<ShopeeColorPaletteId, 'auto'>;
  let reason: string;
  const fromDominant = dominantProductColor ? matchColorPaletteFromText(dominantProductColor) : null;
  const fromMeta = recommendedPalette && isValidColorPaletteId(recommendedPalette) && recommendedPalette !== 'auto'
    ? recommendedPalette
    : null;
  const fromName = productName ? matchColorPaletteFromText(productName) : null;

  if (fromDominant) {
    resolvedId = fromDominant;
    reason = `วิเคราะห์จากสีสินค้าจริง (${dominantProductColor})`;
  } else if (fromMeta) {
    resolvedId = fromMeta;
    reason = 'เลือกจากผลการวิเคราะห์คอนทราสต์ภาพของ Meta AI';
  } else if (fromName) {
    resolvedId = fromName;
    reason = 'อนุมานจากโทนสีในชื่อสินค้า';
  } else if (detectedCategory === 'GADGET_TECH') {
    resolvedId = 'cyber_slate';
    reason = 'ค่าแนะนำหมวดแกดเจ็ต/อิเล็กทรอนิกส์';
  } else if (detectedCategory === 'BEAUTY_CARE') {
    resolvedId = 'berry_soft';
    reason = 'ค่าแนะนำหมวดบิวตี้/สกินแคร์';
  } else if (detectedCategory === 'HOME_LIVING') {
    resolvedId = 'espresso_cream';
    reason = 'ค่าแนะนำหมวดของแต่งบ้านมินิมอล';
  } else if (detectedCategory === 'FOOD_CONSUMABLE') {
    resolvedId = 'sage_fresh';
    reason = 'ค่าแนะนำหมวดอาหาร/เครื่องดื่ม';
  } else if (detectedCategory?.startsWith('FASHION_')) {
    resolvedId = 'warm_ivory';
    reason = 'ค่าแนะนำหมวดแฟชั่น';
  } else {
    resolvedId = 'contrast_lock';
    reason = 'คู่สีคอนทราสต์ปลอดภัยสำหรับทุกสภาพแสง';
  }

  return {
    mode: 'auto',
    resolvedId,
    meta: SHOPEE_COLOR_PALETTE_MAP.auto,
    resolvedMeta: SHOPEE_COLOR_PALETTE_MAP[resolvedId],
    reason,
  };
}

export interface ShopeeFxPresetMeta {
  readonly id: ShopeeFxPresetId;
  readonly title: string;
  readonly subtitle: string;
  readonly badge: string | null;
  readonly description: string;
  readonly accent: 'lime' | 'cyan' | 'orange' | 'gold' | 'slate';
  readonly categoryHint: string;
  readonly coverDirective: string;
  readonly capabilities: readonly string[];
  readonly turn1Summary: string;
  readonly turn3Summary: string;
  readonly defaults: {
    readonly enabled: boolean;
    readonly shimmer: boolean;
    readonly doodles: boolean;
    readonly stickers: boolean;
    readonly sceneText: boolean;
  };
}

export const SHOPEE_FX_PRESETS: readonly ShopeeFxPresetMeta[] = [
  {
    id: 'auto',
    title: 'อัตโนมัติตามการวิเคราะห์สินค้า',
    subtitle: 'Smart Auto Match',
    badge: 'แนะนำ',
    description: 'Meta AI วิเคราะห์หมวดสินค้า สีเด่นสินค้า แสงฉาก และจังหวะบทพูดในจังหวะที่ 1 แล้วเลือกจับคู่พรีเซ็ต + คู่สีหน้าปกและวิดีโอให้เข้ากันที่สุดอัตโนมัติ',
    accent: 'lime',
    categoryHint: 'ครอบคลุมครบทุกหมวดสินค้าใน Shopee',
    coverDirective: 'ออกแบบเลย์เอาต์ปกและฟอนต์ให้สอดคล้องกับหมวดและอารมณ์สินค้าโดยอัตโนมัติในกรอบ 3:4',
    capabilities: ['วิเคราะห์หมวด & สีสินค้า', 'ซิงก์ปก + คลิปเป็นชุดเดียว', 'Safe Zone Shopee 3:4 & 9:16'],
    turn1Summary: 'วิเคราะห์หมวดสินค้า + สีเด่นสินค้า + มู้ดฉาก แล้วจับคู่พรีเซ็ต คู่สี วาง cover_plan และ creative_fx_plan อัตโนมัติ',
    turn3Summary: 'ผสานเอฟเฟกต์แสง เส้นวาดมือ ไอคอน/สติ๊กเกอร์ และคำสั้น 2–3 คำใน Shopee Video Feed Safe Slots (สูงสุด 1–2 ชิ้น/จังหวะ)',
    defaults: {enabled: true, shimmer: true, doodles: true, stickers: true, sceneText: true},
  },
  {
    id: 'luxury_glow_minimal',
    title: 'พรีเมียมดูแพง ไอคอนมินิมอล & ประกายแสง',
    subtitle: 'P1 · Soft Glam & Luxury',
    badge: null,
    description: 'ประกายแสงวิ้งเล่นแสงบนผิววัสดุ แสงฟุ้งนุ่มลึก ไอคอนเส้นบางเรียบหรู และคำสั้นคลีนดูแพง เหมาะกับบิวตี้และเครื่องประดับ',
    accent: 'gold',
    categoryHint: 'บิวตี้ · สกินแคร์ · น้ำหอม · เครื่องประดับ · คอนแทคเลนส์',
    coverDirective: 'ปกแนวเคาน์เตอร์แบรนด์: ฟอนต์หัวเรียว/ไร้หัวโปร่งคมชัด คอนทราสต์หรูหรา ป้ายจุดขายทรงแคปซูลบางเรียบ',
    capabilities: ['ประกายแสงวัสดุ', 'แสงฟุ้งนุ่มลึก', 'ไอคอนเส้นบาง', 'ฟอนต์เพรียวหรู'],
    turn1Summary: 'เน้นมู้ดประกายแสงบนผิววัสดุ ป้ายแคปซูล/ไอคอนเส้นบางเรียบหรู และคำสั้นคลีนระดับเคาน์เตอร์แบรนด์',
    turn3Summary: 'สร้างแสงวิ้งละมุนเล่นแสงบนวัสดุสินค้า ไอคอนเส้นบางเรียบหรู และคำสั้นคลีนในพื้นที่ว่างฉากหลัง',
    defaults: {enabled: true, shimmer: true, doodles: false, stickers: true, sceneText: true},
  },
  {
    id: 'handwritten_doodle',
    title: 'ลายมือครีเอเตอร์ & เส้นวาดชี้ดีเทล',
    subtitle: 'P2 · Trendy Doodle',
    badge: null,
    description: 'เส้นวาดมือครีเอเตอร์ ลูกศรโค้งชี้จุดเด่นบนสินค้า วงกลมขีดเน้นงานจริง และคำสั้นสไตล์เพื่อนสนิทป้ายยาอย่างเป็นธรรมชาติ',
    accent: 'cyan',
    categoryHint: 'เสื้อผ้า · รองเท้า · กระเป๋า · แม่และเด็ก · สัตว์เลี้ยง · ของกุ๊กกิ๊ก',
    coverDirective: 'ปกแนวเพื่อนสาวป้ายยา: ฟอนต์หัวกลมอ้วนอ่านชัดจัดแนวนอนตรง 0° คู่ป้ายคำเสริมอบอุ่นน่าคลิก',
    capabilities: ['ลูกศรโค้งชี้ดีเทล', 'วงกลมขีดเน้น', 'ลายมือครีเอเตอร์', 'ฟอนต์หัวกลมอ้วน'],
    turn1Summary: 'เน้นเส้นวาดมือครีเอเตอร์ ลูกศรโค้งชี้จุดเด่นบนสินค้าจริง และคำสั้นสไตล์ลายมือตามจังหวะสาธิต',
    turn3Summary: 'วาดเส้น Doodle ครีเอเตอร์ ลูกศรชี้ดีเทลบนสินค้าจริง และคำสั้นลายมือในพื้นที่ว่างฉากหลัง',
    defaults: {enabled: true, shimmer: true, doodles: true, stickers: false, sceneText: true},
  },
  {
    id: 'clean_minimal',
    title: 'มินิมอลคาเฟ่ เส้นชี้บาง & ป้ายโปร่งแสง',
    subtitle: 'P3 · Clean Minimal',
    badge: null,
    description: 'เส้นชี้ดีเทลบางเฉียบมีจุดปลาย บอกวัสดุและขนาดแบบเรียบคลีน ป้ายเบลอโปร่งแสง และคำสั้นละมุนไม่แย่งความสวยของสินค้า',
    accent: 'cyan',
    categoryHint: 'ของแต่งบ้าน · เฟอร์นิเจอร์ · เครื่องนอน · โต๊ะทำงาน · แก้วมินิมอล',
    coverDirective: 'ปกแนวมินิมอลคาเฟ่: ฟอนต์ไร้หัวโปร่งสะอาด ไม่ตีขอบดำหนา ใช้เงาฟุ้งบางหรือป้ายครีม/โปร่งแสงละมุน',
    capabilities: ['เส้นชี้ Callout บางเฉียบ', 'ป้ายโปร่งแสงละมุน', 'ไร้ขอบดำหนา', 'คำสั้นมินิมอล'],
    turn1Summary: 'เน้นเส้น Callout บางเฉียบชี้วัสดุ/ขนาด ป้ายโปร่งแสงสะอาดตา และคำสั้นน้อยพองามไม่รกห้อง',
    turn3Summary: 'วางเส้น Callout บางเฉียบชี้รายละเอียดและคำสั้นคลีนมินิมอลในพื้นที่ว่างโดยคงโทนห้องสะอาดละมุน',
    defaults: {enabled: true, shimmer: false, doodles: true, stickers: false, sceneText: true},
  },
  {
    id: 'pop_stickers_text',
    title: 'ป้ายยาสดใส สติ๊กเกอร์ & ข้อความเด้ง',
    subtitle: 'P4 · Problem Solver & Pop',
    badge: null,
    description: 'พาดหัวหยุดนิ้วอ่านจบในเสี้ยววินาที สติ๊กเกอร์ป้ายยาสดใส ไอคอนจุดเด่น และคำสั้นเด้งรับบทพูด กระตุ้นยอดคลิกตัดสินใจไว',
    accent: 'orange',
    categoryHint: 'ของใช้ในบ้าน · ทำความสะอาด · จัดระเบียบ · เครื่องครัว · สินค้าแมส',
    coverDirective: 'ปกแนวหยุดนิ้วแก้ปัญหา: ฟอนต์หนาตันใหญ่ขอบเข้มหรือแถบทึบมุมมน อ่านจบใน 0.5 วินาทีบนช่อง 3:4',
    capabilities: ['พาดหัวหยุดนิ้วคมชัด', 'สติ๊กเกอร์ป้ายยา', 'ประกายวิ้งสดใส', 'คำสั้นเด้งรับบทพูด'],
    turn1Summary: 'ออกแบบคำหยุดนิ้วแก้ปัญหา สติ๊กเกอร์ป้ายยา ไอคอนหมวดสินค้า และคำสั้น 2–3 คำให้เด้งรับจุดขายทันที',
    turn3Summary: 'สั่งสร้างสติ๊กเกอร์ป้ายยา ไอคอนจุดเด่น และคำสั้นคอนทราสต์ชัดในพื้นที่ว่างฉากหลังไม่บังสินค้า',
    defaults: {enabled: true, shimmer: true, doodles: true, stickers: true, sceneText: true},
  },
  {
    id: 'tech_spec',
    title: 'แคตตาล็อกเทียบสเปก & ชี้ฟังก์ชันคมชัด',
    subtitle: 'P5 · Tech & Spec Card',
    badge: null,
    description: 'ชี้จุดฟังก์ชันการทำงาน ไอคอนสเปกแบต/วัตต์/กันน้ำ/วัสดุ และข้อความสรุปคุณสมบัติเป็นระเบียบช่วยคนดูตัดสินใจซื้อไว',
    accent: 'cyan',
    categoryHint: 'มือถือ · แกดเจ็ต · เครื่องใช้ไฟฟ้า · กีฬา · แคมป์ปิ้ง · ยานยนต์',
    coverDirective: 'ปกแนวแคตตาล็อกสเปก: ฟอนต์โมเดิร์นเหลี่ยมคมจัดระเบียบชัด คู่ป้ายระบุจุดเด่นหลักอ่านง่าย',
    capabilities: ['เส้นชี้ฟังก์ชัน', 'ไอคอนสเปกคมชัด', 'ป้ายตัวเลข/คุณสมบัติ', 'โทนเทคโมเดิร์น'],
    turn1Summary: 'วางเส้นชี้ฟังก์ชันการทำงาน ไอคอนสเปกสำคัญ และคำสั้นสรุปจุดขายเชิงเทคนิคที่เข้าใจง่าย',
    turn3Summary: 'วาดเส้นชี้จุดใช้งานจริง ไอคอนสเปกคมชัด และคำสั้นสรุปคุณสมบัติในพื้นที่ว่างอย่างเป็นระเบียบ',
    defaults: {enabled: true, shimmer: false, doodles: true, stickers: true, sceneText: true},
  },
  {
    id: 'fresh_taste',
    title: 'สายกินฉ่ำกรอบ ป้ายรสชาติ & เส้นแฉก',
    subtitle: 'P6 · Fresh Taste',
    badge: null,
    description: 'ฟอนต์หัวมนอิ่มฟูดูน่ากิน แสงเล่นความฉ่ำ/ความกรอบ ไอคอนรสชาติและกลิ่นหอม คู่คำสั้นปลุกความอยากกินตลอดคลิป',
    accent: 'lime',
    categoryHint: 'อาหาร · ขนม · กาแฟ · เครื่องดื่มชง · วัตถุดิบทำครัว · วิตามินชง',
    coverDirective: 'ปกแนวสายกินน่าอร่อย: ฟอนต์หัวมนอิ่มฟู ขอบนุ่มสีสดสะอาดชวนน้ำลายไหล ไม่บังเนื้ออาหาร',
    capabilities: ['ประกายแสงความฉ่ำ', 'ไอคอนรสชาติ/กลิ่น', 'คำสั้นชวนหิว', 'ฟอนต์อิ่มฟูดูน่ากิน'],
    turn1Summary: 'เน้นแสงเล่นเนื้อสัมผัสอาหาร/เครื่องดื่ม ไอคอนสื่อความสดกรอบหรือกลิ่นหอม และคำสั้นชวนหิว',
    turn3Summary: 'ขับความฉ่ำวาวบนอาหาร/เครื่องดื่มด้วยแสงธรรมชาติ ไอคอนเล็กน่ารัก และคำสั้นชวนชิมในพื้นที่ว่าง',
    defaults: {enabled: true, shimmer: true, doodles: false, stickers: true, sceneText: true},
  },
  {
    id: 'fx_icons_no_text',
    title: 'เอฟเฟกต์แสง ไอคอน & สติ๊กเกอร์ล้วน ไม่ใส่ข้อความไทย',
    subtitle: 'Visual FX Only',
    badge: 'ไร้ตัวหนังสือเพี้ยน 100%',
    description: 'ใช้เฉพาะประกายแสง เส้นวาดชี้ดีเทล ไอคอน และสติ๊กเกอร์ โดยห้ามสร้างตัวหนังสือลอยทับวิดีโอ 100% ไร้โอกาสตัวอักษรไทยเพี้ยน',
    accent: 'cyan',
    categoryHint: 'ใช้ได้ทุกหมวดเมื่อเน้นภาพสวยและกันตัวอักษรในวิดีโอเพี้ยน',
    coverDirective: 'ปกคงกฎหน้าปกตามปกติ ส่วนในตัววิดีโอ 0.16–10.0s ห้ามสร้างตัวหนังสือลอย 100%',
    capabilities: ['แสงวิ้ง & มู้ดภาพ', 'เส้นวาดชี้ดีเทล', 'ไอคอน & สติ๊กเกอร์', 'ห้ามข้อความลอย 100%'],
    turn1Summary: 'วางแผนเฉพาะประกายแสง เส้นวาดมือ ไอคอน และสติ๊กเกอร์ โดยตั้ง scene_short_text_beats เป็น [] เสมอ',
    turn3Summary: 'สร้างเฉพาะเอฟเฟกต์แสง เส้นวาด ไอคอน และสติ๊กเกอร์ ห้ามเพิ่มตัวหนังสือลอยทุกชนิด 100% (คงโลโก้จริงบนสินค้า)',
    defaults: {enabled: true, shimmer: true, doodles: true, stickers: true, sceneText: false},
  },
  {
    id: 'clean_raw_ugc',
    title: 'คลิปคลีนธรรมชาติ ปิดเอฟเฟกต์ทั้งหมด',
    subtitle: 'Clean Raw UGC',
    badge: null,
    description: 'ฟุตเทจสมาร์ตโฟนธรรมชาติล้วน คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% โดยไม่เพิ่มป้ายหรือเอฟเฟกต์ลอยทับวิดีโอ',
    accent: 'slate',
    categoryHint: 'เหมาะกับรีวิวเน้นความสมจริง 100% หรือแยกคุมปกต่างหาก',
    coverDirective: 'หน้าปกคงการตั้งค่าแยกตามสวิตช์ปก ส่วนตัววิดีโอเป็นฟุตเทจคลีนธรรมชาติ 100%',
    capabilities: ['ฟุตเทจสมาร์ตโฟนแท้', 'คงโลโก้จริงบนสินค้า 100%', 'ไร้กราฟิกลอยทับวิดีโอ'],
    turn1Summary: 'งดวางลูกเล่นกราฟิกเสริมในวิดีโอ โฟกัสมุมกล้อง แสงธรรมชาติ และการสาธิตสินค้าจริงตรงตาม PRODUCT_REFERENCE 100%',
    turn3Summary: 'ถ่ายทอดฟุตเทจคลีนธรรมชาติ คงโลโก้และลวดลายจริงบนตัวสินค้า 100% โดยไม่เพิ่มป้ายซับไตเติลหรือเอฟเฟกต์ลอยทับฉาก',
    defaults: {enabled: false, shimmer: false, doodles: false, stickers: false, sceneText: false},
  },
] as const;

export const SHOPEE_FX_PRESET_MAP: Record<ShopeeFxPresetId, ShopeeFxPresetMeta> = Object.fromEntries(
  SHOPEE_FX_PRESETS.map(p => [p.id, p]),
) as Record<ShopeeFxPresetId, ShopeeFxPresetMeta>;

export type ShopeeCoverElementKey = 'cover_fx_headline' | 'cover_fx_badge';

export interface ShopeeCoverElementMeta {
  readonly key: ShopeeCoverElementKey;
  readonly flag: 'allowHeadline' | 'allowBadge';
  readonly shortLabel: string;
  readonly title: string;
  readonly timingHint: string;
}

export const SHOPEE_COVER_ELEMENTS: readonly ShopeeCoverElementMeta[] = [
  {
    key: 'cover_fx_headline',
    flag: 'allowHeadline',
    shortLabel: 'พาดหัวปก 0°',
    title: 'พาดหัวหลักแนวนอน 0°',
    timingHint: '2–4 คำจัดกึ่งกลางภาพ เว้นเพดาน 25% และถุงขาวมุมขวาบน',
  },
  {
    key: 'cover_fx_badge',
    flag: 'allowBadge',
    shortLabel: 'ป้ายคำเสริม',
    title: 'ป้ายคำเสริมซ้อนกึ่งกลาง',
    timingHint: 'แถบคำเสริม 2–3 คำซ้อนใต้พาดหัวหลักเป็นกลุ่มเดียวกัน',
  },
] as const;

export type ShopeeFxElementKey =
  | 'video_fx_shimmer'
  | 'video_fx_doodles'
  | 'video_fx_stickers'
  | 'video_scene_text';

export interface ShopeeFxElementMeta {
  readonly key: ShopeeFxElementKey;
  readonly flag: 'allowShimmer' | 'allowDoodles' | 'allowStickers' | 'allowSceneText';
  readonly shortLabel: string;
  readonly title: string;
  readonly timingHint: string;
  readonly turn1Field: 'visual_shimmer_fx' | 'handwritten_doodles' | 'icons_and_stickers' | 'scene_short_text_beats';
  readonly prohibitedLabel: string;
}

export const SHOPEE_FX_ELEMENTS: readonly ShopeeFxElementMeta[] = [
  {
    key: 'video_fx_shimmer',
    flag: 'allowShimmer',
    shortLabel: 'ประกายแสงวิ้ง',
    title: 'ประกายแสงวิ้งบนวัสดุ',
    timingHint: '0.5–6.5s เล่นแสงผิวสินค้าละมุน ไม่ฟุ้งรกห้อง',
    turn1Field: 'visual_shimmer_fx',
    prohibitedLabel: 'ห้ามใส่ประกายแสงวิ้งหรือโบเก้กากเพชรเสริม',
  },
  {
    key: 'video_fx_doodles',
    flag: 'allowDoodles',
    shortLabel: 'เส้นวาดชี้จุดเด่น',
    title: 'เส้นวาด & ลูกศรชี้จุดเด่นสินค้า',
    timingHint: '2.0–6.0s ลูกศรเส้นบางชี้เข้าหาดีเทลสินค้าจริง',
    turn1Field: 'handwritten_doodles',
    prohibitedLabel: 'ห้ามวาดเส้น Doodle หรือลูกศรชี้ใดๆ ในคลิป',
  },
  {
    key: 'video_fx_stickers',
    flag: 'allowStickers',
    shortLabel: 'สติ๊กเกอร์ & ไอคอน',
    title: 'สติ๊กเกอร์ & ไอคอนป้ายยา',
    timingHint: '2–3 ชิ้นเล็กคมชัดในพื้นที่ว่างด้านบน/ข้าง',
    turn1Field: 'icons_and_stickers',
    prohibitedLabel: 'ห้ามใส่สติ๊กเกอร์ ดาว หัวใจ หรือไอคอนกราฟิกลอยทุกชนิด',
  },
  {
    key: 'video_scene_text',
    flag: 'allowSceneText',
    shortLabel: 'ข้อความสั้น 2–3 คำ',
    title: 'ข้อความสั้นในพื้นที่ว่างฉากหลัง (2–3 คำ)',
    timingHint: 'วางเฉพาะ Negative Space ไม่บังหน้าหรือสินค้า',
    turn1Field: 'scene_short_text_beats',
    prohibitedLabel: 'ห้ามใส่ข้อความหรือตัวหนังสือลอยทุกชนิด 100%',
  },
] as const;

export interface ShopeeStyleField {
  readonly key: string;
  readonly section: string;
  readonly label: string;
  readonly options: readonly {readonly value: string; readonly label: string}[];
}

const field = (section: string, key: string, label: string, automatic: string, ...choices: [string, string][]): ShopeeStyleField => ({
  key,
  section,
  label,
  options: [['auto', 'อัตโนมัติ · ' + automatic] as const, ...choices].map(([value, optLabel]) => ({value, label: optLabel})),
});

export const SHOPEE_STYLE_GROUPS = [
  {label:'พรีเซ็ต & คู่สี', fields:[
    field('โหมดทำงานของระบบ','studio_mode','โหมดสั่งงานการผลิต','อัตโนมัติเต็มรูปแบบ (Full Auto AI)',['custom','กำหนดเอง (Custom Studio)']),
    field('พรีเซ็ตสไตล์และคู่สีตามสินค้า','video_fx_preset','พรีเซ็ตสไตล์หน้าปกและวิดีโอ','Smart Auto Match (วิเคราะห์ตามสินค้า)',['luxury_glow_minimal','P1 · พรีเมียมดูแพง ไอคอนมินิมอล & ประกายแสง'],['handwritten_doodle','P2 · ลายมือครีเอเตอร์ & เส้นวาดชี้ดีเทล'],['clean_minimal','P3 · มินิมอลคาเฟ่ เส้นชี้บาง & ป้ายโปร่งแสง'],['pop_stickers_text','P4 · ป้ายยาสดใส สติ๊กเกอร์ & ข้อความเด้ง'],['tech_spec','P5 · แคตตาล็อกเทียบสเปก & ชี้ฟังก์ชันคมชัด'],['fresh_taste','P6 · สายกินฉ่ำกรอบ ป้ายรสชาติ & เส้นแฉก'],['fx_icons_no_text','เอฟเฟกต์แสง ไอคอน & สติ๊กเกอร์ล้วน (ไม่ใส่ข้อความไทย)'],['clean_raw_ugc','คลิปคลีนธรรมชาติ ปิดเอฟเฟกต์ทั้งหมด']),
    field('พรีเซ็ตสไตล์และคู่สีตามสินค้า','color_palette','คู่สีตามสีสินค้าและแสงฉาก','วิเคราะห์คู่สีตามสีสินค้าอัตโนมัติ',['warm_ivory','C1 · ขาวงาช้าง & ทองแชมเปญ (สินค้าเข้ม)'],['espresso_cream','C2 · เอสเพรสโซเข้มบนแถบครีมนม (สินค้าขาว-ครีม)'],['berry_soft','C3 · ขาว & ราสป์เบอร์รีละมุน (สินค้าชมพู-ม่วง)'],['sage_fresh','C4 · ขาว & เหลืองเนยขอบเขียวเข้ม (สินค้าเขียว-อาหาร)'],['cyber_slate','C5 · ขาว & ฟ้าไซอันบนป้ายกรมท่า (สินค้าฟ้า-เทค)'],['contrast_lock','C6 · ขาว-เหลืองสดขอบดำคม (สินค้าหลากสี/ขายไว)']),
    field('ภาพหน้าปกต้นคลิป (0.00–0.15s · กรอบ 3:4)','cover_richness','ภาพหน้าปก Shopee Video','พาดหัว ป้ายจุดขาย และกราฟิกจัดเต็ม',['magazine','มินิมอลแมกกาซีน'],['detail','ซูมดีเทลและชี้จุดเด่น'],['clean','ภาพปกคลีนไม่มีข้อความ'],['skip','ไม่สร้างภาพปกแยก']),
    field('ภาพหน้าปกต้นคลิป (0.00–0.15s · กรอบ 3:4)','cover_graphic_style','สไตล์กราฟิกและฟอนต์บนปก','ออกแบบเข้าชุดกับสินค้า',['sticker','สดใส ป้ายสติกเกอร์และไอคอน'],['premium','พรีเมียมคอนทราสต์สูง'],['pastel','พาสเทลและลายมือ'],['minimal_glass','มินิมอลป้ายเบลอโปร่งแสง'],['spec_hud','การ์ดสเปกตัวเลขคมชัด']),
    field('ภาพหน้าปกต้นคลิป (0.00–0.15s · กรอบ 3:4)','cover_fx_headline','พาดหัวหลักบนปก 0°','เปิดพาดหัวแนวนอนตรงตามพรีเซ็ต',['on','เปิดพาดหัวแนวนอนตรง 0°'],['off','ปิดพาดหัวหลักบนปก']),
    field('ภาพหน้าปกต้นคลิป (0.00–0.15s · กรอบ 3:4)','cover_fx_badge','ป้ายคำเสริมซ้อนกึ่งกลางปก','เปิดป้ายคำเสริมตามพรีเซ็ต',['on','เปิดป้ายคำเสริมซ้อนใต้พาดหัว'],['off','ปิดป้ายคำเสริมบนปก']),
    field('เอฟเฟกต์ & กราฟิกในวิดีโอ Meta AI (0.16–10.0s)','video_graphic_fx','สวิตช์ลูกเล่นในวิดีโอ Meta AI','เปิดอัตโนมัติตามโหมดที่เลือก',['on','เปิดลูกเล่นในวิดีโอเสมอ'],['off','ปิดลูกเล่นทั้งหมด (คลิปคลีนธรรมชาติ)']),
    field('เอฟเฟกต์ & กราฟิกในวิดีโอ Meta AI (0.16–10.0s)','video_graphic_density','ระดับความจัดเต็มของลูกเล่น','สมดุลตามบุคลิกสินค้า',['subtle','น้อยพองาม · คลีนละมุนไม่แย่งซีนสินค้า'],['balanced','สมดุล · จังหวะพอดีรับกับบทพูด'],['lively','จัดเต็ม · ลูกเล่นคึกคักมีชีวิตชีวา']),
    field('เอฟเฟกต์ & กราฟิกในวิดีโอ Meta AI (0.16–10.0s)','video_scene_text','ข้อความสั้นในพื้นที่ว่างฉากหลัง (2–3 คำ)','ตามพรีเซ็ตที่เลือก',['on','อนุญาตคำสั้น 2–3 คำใน Negative Space'],['off','ห้ามเพิ่มข้อความไทยลอยในคลิป 100%']),
    field('เอฟเฟกต์ & กราฟิกในวิดีโอ Meta AI (0.16–10.0s)','video_fx_shimmer','เอฟเฟกต์แสงและมู้ดภาพ','ตามพรีเซ็ตที่เลือก',['on','เปิดประกายแสงวิ้ง & โฟกัสดึงสายตา'],['off','ปิดเอฟเฟกต์ประกายแสงเสริม']),
    field('เอฟเฟกต์ & กราฟิกในวิดีโอ Meta AI (0.16–10.0s)','video_fx_doodles','ลายมือและเส้นวาดครีเอเตอร์','ตามพรีเซ็ตที่เลือก',['on','เปิดเส้นวาดมือ & ลูกศรโค้งชี้ดีเทล'],['off','ปิดเส้นวาดมือ']),
    field('เอฟเฟกต์ & กราฟิกในวิดีโอ Meta AI (0.16–10.0s)','video_fx_stickers','ไอคอนและสติ๊กเกอร์ครีเอเตอร์','ตามพรีเซ็ตที่เลือก',['on','เปิดไอคอนจุดเด่น & สติ๊กเกอร์'],['off','ปิดไอคอนและสติ๊กเกอร์']),
  ]},
  {label:'ภาพ & มุมกล้อง', fields:[
    field('การนำเสนอและมุมกล้อง','presence_mode','ตัวละครและการนำเสนอ','เลือกตามสินค้า',['presenter','เห็นเต็มตัวหรือครึ่งตัว'],['hands','เห็นเฉพาะมือ'],['detail','โฟกัสจุดใช้งานหรือช่วงเท้า'],['product','เห็นเฉพาะสินค้า']),
    field('การนำเสนอและมุมกล้อง','visual_style','สไตล์ภาพวิดีโอ','เลือกตามสินค้า',['ugc','รีวิวมือถือสมจริง (UGC)'],['live','โต๊ะไลฟ์ขายของ'],['minimal','มินิมอลแสงสวย'],['studio','สตูดิโอสินค้าคมชัด']),
    field('การนำเสนอและมุมกล้อง','camera_style','มุมกล้องและการเคลื่อนไหว','เลือกตามรูปทรงสินค้า',['three_quarter','มุมเฉียง 3/4'],['handheld','มือถือถ่ายตามธรรมชาติ'],['fixed','ตั้งกล้องนิ่ง']),
    field('ฉากหลังและคอนทราสต์สินค้า','scene_context','ฉากสถานที่','เลือกตามสินค้า',['home','มุมใช้งานจริงในบ้าน'],['kitchen','ห้องครัวหรือโต๊ะอาหาร'],['vanity','โต๊ะเครื่องแป้งหรือหน้ากระจก'],['desk','โต๊ะทำงาน'],['outside','กึ่งกลางแจ้งแสงธรรมชาติ'],['live','โต๊ะไลฟ์ขายของ'],['custom','ระบุฉากเอง']),
    field('ฉากหลังและคอนทราสต์สินค้า','anti_repeat','ความหลากหลายระหว่างคลิป','กระจายฉาก ชุดตัดสีสินค้า มุมเปิด และปก',['fixed','ใช้ค่าที่ตั้งไว้คงที่']),
  ]},
  {label:'เสียง & บทพูด', fields:[
    field('ความเร็วและความยาวบทพูด','speaking_pace','ความเร็วการพูด','กระฉับกระเฉงทันใจคลิปสั้น',['normal','ปกติ · ฟังสบายชัดถ้อยคำ'],['brisk','กระฉับกระเฉง · จังหวะป้ายยาสนุก'],['creator_fast','เร็วสไตล์ครีเอเตอร์ · ฉับไวหยุดนิ้ว']),
    field('ความเร็วและความยาวบทพูด','script_length','ความยาวบทพูด','มาตรฐานพอดีคลิป 10 วินาที',['concise','สั้นกระชับ · ยิงประเด็นไว (3 วลี)'],['standard','มาตรฐาน · ครบ Hook-สาธิต-ชี้เป้า (3–4 วลี)'],['detailed','เนื้อหาแน่น · ขยี้จุดเด่นครบ (4–5 วลี)']),
    field('ความเร็วและความยาวบทพูด','voice_pace_polish','ความกระชับเสียงหลังผลิต (Lip-Sync ตรง)','คุมจังหวะจากบทพูดโดยไม่เร่งไฟล์',['subtle_105','กระชับขึ้น +5% · เสียงไม่เพี้ยน ปากตรงเป๊ะ'],['crisp_108','กระชับไวรัล +8% · พุ่งไวทันใจคนดู']),
    field('อารมณ์มนุษย์และเนื้อเสียง','voice_emotion','ระดับอารมณ์และความเป็นธรรมชาติ','มีอินเนอร์มนุษย์ตามสินค้า',['lively_bestie','เพื่อนสนิทป้ายยา · มีจังหวะเน้นคำสดใส'],['warm_genuine','คนใช้จริงเล่าให้ฟัง · จริงใจอบอุ่น'],['high_energy','เอเนอร์จี้พุ่งตื่นเต้น · ดึงหูตั้งแต่คำแรก'],['calm_trust','สุขุมน่าเชื่อถือ · ชัดเจนไม่เร่งเร้า']),
    field('อารมณ์มนุษย์และเนื้อเสียง','speech_tone','โทนการพูด','เลือกตามสินค้า',['excited','ป้ายยาตื่นเต้นจริงใจ'],['practical','รีวิวใช้งานจริง'],['soft','นุ่มนวลน่าเชื่อถือ'],['friendly','เป็นกันเองแบบวัยรุ่น'],['quick','ฟันธงกระชับ']),
    field('อารมณ์มนุษย์และเนื้อเสียง','voice_timbre','เนื้อเสียงผู้พูด','เลือกให้เข้ากับผู้รีวิว',['bright_woman','ผู้หญิงเสียงใสสดใส'],['soft_woman','ผู้หญิงเสียงนุ่มสุภาพ'],['warm_man','ผู้ชายเสียงทุ้มอบอุ่น'],['active_man','ผู้ชายเสียงกระฉับกระเฉง']),
    field('สำเนียง รูปแบบเสียง และดนตรี','thai_accent','สำเนียงภาษาไทย','กลางธรรมชาติ',['north','เหนือ'],['isan','อีสาน'],['south','ใต้']),
    field('สำเนียง รูปแบบเสียง และดนตรี','voice_delivery','รูปแบบเสียง','พากย์เสียงครีเอเตอร์เมื่อโชว์รองเท้า/มุมกว้าง · พูดขยับปากเมื่อโคลสอัปครึ่งบน',['lip_sync','พูดเองและขยับปาก'],['voiceover','เสียงบรรยายโดยไม่ขยับปาก']),
    field('สำเนียง รูปแบบเสียง และดนตรี','bgm_style','เพลงประกอบ','คลอเบา ๆ ตามอารมณ์สินค้า',['upbeat','สนุกจังหวะเร็ว'],['none','ไม่มีเพลง']),
  ]},
  {label:'กลยุทธ์ปิดการขาย', fields:[
    field('สไตล์ Hook หยุดนิ้ว (1.5–2 วินาทีแรก)','hook_angle','แนวเปิดเฟรมแรกและ Hook','เลือก Hook หยุดนิ้วตามจุดขายสินค้า',['problem','จี้จุด Pain Point · ปัญหาที่คนเจอบ่อย'],['wow_surprise','ว้าวเกินคาด · เห็นงานจริงแล้วประทับใจทันที'],['shopper_warning','คำเตือนสายช้อป · หยุดนิ้วก่อนพลาดของดี'],['bestie_paya','ป้ายยาเพื่อนสนิท · รีบบอกต่อของเด็ด'],['detail','ซูมดูดีเทลตรงปก · โชว์วัสดุและงานตัดเย็บ'],['result','โชว์ลุคหรือผลลัพธ์ทันที'],['question','เปิดด้วยคำถามชวนหยุดคิด']),
    field('การสาธิตและชี้เป้าปิดการขาย','demo_action','การสาธิตจากเฟรมแรกถึงเฟรมจบ','ขยับโชว์หลายมุมต่อเนื่อง (State-Lock)',['wear','สวมหรือใช้งานจริงตั้งแต่เฟรมแรก'],['hold','ถือโชว์และส่องดีเทลเท่านั้น']),
    field('การสาธิตและชี้เป้าปิดการขาย','closing_strategy','พูดว่าเหมาะกับใคร','พูดเมื่อช่วยตัดสินใจ',['target','ระบุกลุ่มเป้าหมาย'],['omit','ไม่พูดถึงกลุ่มเป้าหมาย']),
    field('กลยุทธ์ราคาและป้ายราคา','price_badge_mode','ป้ายราคาบนปกและคลิป','ไม่ติดป้ายราคา',['title_only','ติดป้ายเฉพาะราคาจริงในชื่อสินค้า']),
    field('กลยุทธ์ราคาและป้ายราคา','spoken_price','การพูดราคา','ไม่พูดราคา',['title_only','พูดเฉพาะราคาจริงในชื่อสินค้า']),
  ]},
] as const;

const STUDIO_EFFECT_SWITCH_KEYS = new Set([
  'cover_fx_headline',
  'cover_fx_badge',
  'video_graphic_fx',
  'video_fx_shimmer',
  'video_fx_doodles',
  'video_fx_stickers',
  'video_scene_text',
]);

export function isCustomStudioMode(styles: Record<string, string> = {}): boolean {
  if (styles.studio_mode === 'custom') return true;
  if (styles.studio_mode === 'auto') return false;
  return Object.entries(styles).some(
    ([key, value]) =>
      key !== 'studio_mode' &&
      key !== 'custom_scene' &&
      !STUDIO_EFFECT_SWITCH_KEYS.has(key) &&
      Boolean(value && value !== 'auto'),
  );
}

export function isFullAutoStudioStyles(styles: Record<string, string> = {}): boolean {
  return !isCustomStudioMode(styles);
}

export function hasNonDefaultStudioEffects(styles: Record<string, string> = {}): boolean {
  for (const key of STUDIO_EFFECT_SWITCH_KEYS) {
    const val = styles[key];
    if (val && val !== 'auto') return true;
  }
  if (styles.cover_richness && styles.cover_richness !== 'auto') return true;
  return false;
}

export function applyFullAutoStudioStyles(
  styles: Record<string, string> = {},
  options: {resetEffects?: boolean} = {},
): Record<string, string> {
  const next: Record<string, string> = {};
  const preserveCleanOff = !options.resetEffects && styles.video_fx_preset === 'clean_raw_ugc';
  for (const group of SHOPEE_STYLE_GROUPS) {
    for (const f of group.fields) {
      const keepEffectSwitch = !options.resetEffects && (
        STUDIO_EFFECT_SWITCH_KEYS.has(f.key) ||
        (f.key === 'cover_richness' && (styles[f.key] === 'clean' || styles[f.key] === 'skip'))
      );
      if (preserveCleanOff && f.key === 'video_graphic_fx') {
        next[f.key] = 'off';
      } else if (keepEffectSwitch && styles[f.key]) {
        next[f.key] = styles[f.key]!;
      } else {
        next[f.key] = 'auto';
      }
    }
  }
  next.studio_mode = 'auto';
  return next;
}

export interface ShopeeSpeechBudget {
  targetMin: number;
  targetMax: number;
  minAccept: number;
  maxAccept: number;
  minRepairAccept: number;
  maxRepairAccept: number;
  minPhrases: number;
  maxPhrases: number;
  paceKey: 'normal' | 'brisk' | 'creator_fast';
  lengthKey: 'concise' | 'standard' | 'detailed';
  paceLabel: string;
  lengthLabel: string;
  emotionHint: string;
  paceFactor: number;
}

export function resolveShopeeSpeechBudget(styles: Record<string, string> = {}): ShopeeSpeechBudget {
  const paceKey: 'normal' | 'brisk' | 'creator_fast' =
    styles.speaking_pace === 'normal' ? 'normal'
      : styles.speaking_pace === 'creator_fast' || styles.speech_tone === 'quick' ? 'creator_fast'
        : 'brisk';
  const lengthKey: 'concise' | 'standard' | 'detailed' =
    styles.script_length === 'concise' ? 'concise'
      : styles.script_length === 'detailed' ? 'detailed'
        : 'standard';

  const matrix: Record<typeof paceKey, Record<typeof lengthKey, {targetMin: number; targetMax: number; minAccept: number; maxAccept: number; minPhrases: number; maxPhrases: number}>> = {
    normal: {
      concise: {targetMin: 28, targetMax: 34, minAccept: 22, maxAccept: 42, minPhrases: 3, maxPhrases: 4},
      standard: {targetMin: 34, targetMax: 42, minAccept: 28, maxAccept: 50, minPhrases: 3, maxPhrases: 4},
      detailed: {targetMin: 40, targetMax: 48, minAccept: 32, maxAccept: 56, minPhrases: 3, maxPhrases: 5},
    },
    brisk: {
      concise: {targetMin: 32, targetMax: 40, minAccept: 26, maxAccept: 48, minPhrases: 3, maxPhrases: 4},
      standard: {targetMin: 40, targetMax: 48, minAccept: 30, maxAccept: 56, minPhrases: 3, maxPhrases: 4},
      detailed: {targetMin: 46, targetMax: 56, minAccept: 36, maxAccept: 64, minPhrases: 3, maxPhrases: 5},
    },
    creator_fast: {
      concise: {targetMin: 36, targetMax: 44, minAccept: 28, maxAccept: 52, minPhrases: 3, maxPhrases: 4},
      standard: {targetMin: 44, targetMax: 54, minAccept: 32, maxAccept: 62, minPhrases: 3, maxPhrases: 5},
      detailed: {targetMin: 52, targetMax: 62, minAccept: 40, maxAccept: 70, minPhrases: 4, maxPhrases: 5},
    },
  };
  const cell = matrix[paceKey][lengthKey];
  const paceLabel = paceKey === 'normal' ? 'ปกติฟังสบาย (~4.2 พยางค์/วินาที)'
    : paceKey === 'creator_fast' ? 'เร็วฉับไวสไตล์ครีเอเตอร์ (~5.8 พยางค์/วินาที)'
      : 'กระฉับกระเฉงทันใจคลิปสั้น (~4.9 พยางค์/วินาที)';
  const lengthLabel = lengthKey === 'concise' ? 'สั้นกระชับยิงประเด็นไว'
    : lengthKey === 'detailed' ? 'เนื้อหาแน่นครบทุกจุดเด่น'
      : 'มาตรฐานพอดีคลิป 10 วินาที';
  const emotionMap: Record<string, string> = {
    lively_bestie: 'อินเนอร์เพื่อนสนิทป้ายยา สดใสเป็นธรรมชาติ มีจังหวะเน้นเสียงสูงช่วงคำเปิดและคำสำคัญ ไม่ลากเสียงเอื่อย',
    warm_genuine: 'น้ำเสียงคนใช้จริงเล่าให้ฟัง จริงใจ อบอุ่น น่าเชื่อถือ มีจังหวะทอดเสียงเป็นมนุษย์',
    high_energy: 'พลังเสียงพุ่งตื่นเต้นตั้งแต่วินาทีแรก กระตุ้นความสนใจแบบครีเอเตอร์สายช้อปตัวท็อป',
    calm_trust: 'น้ำเสียงสุขุมมั่นใจ ชัดถ้อยชัดคำ เน้นความน่าเชื่อถือและคุณภาพงานจริง',
  };
  const emotionHint = emotionMap[styles.voice_emotion ?? ''] ?? 'น้ำเสียงมนุษย์พูดคุยจริงที่มีชีวิตชีวา เน้นคำสำคัญช่วง Hook และจุดขาย แบ่งวรรคคำกระชับชัดเจน เริ่มพูดทันทีไม่ถอนหายใจต้นคลิป ไม่แบนราบเหมือนอ่านโพย';
  const paceFactor = styles.voice_pace_polish === 'subtle_105' ? 1.05
    : styles.voice_pace_polish === 'crisp_108' ? 1.08
      : 1;
  return {
    ...cell,
    minRepairAccept: Math.max(20, cell.minAccept - 6),
    maxRepairAccept: cell.maxAccept + 8,
    paceKey,
    lengthKey,
    paceLabel,
    lengthLabel,
    emotionHint,
    paceFactor,
  };
}

function resolveCategoryFallbackPreset(
  styles: Record<string, string>,
  detectedCategory?: string,
): Exclude<ShopeeFxPresetId, 'auto' | 'clean_raw_ugc' | 'fx_icons_no_text'> {
  if (detectedCategory === 'BEAUTY_CARE' || styles.cover_graphic_style === 'premium') return 'luxury_glow_minimal';
  if (detectedCategory === 'GADGET_TECH' || styles.cover_graphic_style === 'spec_hud') return 'tech_spec';
  if (detectedCategory === 'HOME_LIVING' || styles.cover_graphic_style === 'minimal_glass' || styles.visual_style === 'minimal') return 'clean_minimal';
  if (detectedCategory === 'FOOD_CONSUMABLE') return 'fresh_taste';
  if (detectedCategory === 'FASHION_FOOTWEAR' || detectedCategory === 'FASHION_APPAREL_BAGS' || styles.hook_angle === 'detail' || styles.cover_graphic_style === 'pastel') {
    return 'handwritten_doodle';
  }
  if (styles.speech_tone === 'excited' || styles.speaking_pace === 'creator_fast' || styles.cover_graphic_style === 'sticker') {
    return 'pop_stickers_text';
  }
  return 'pop_stickers_text';
}

export interface ShopeeCoverConfig {
  skip: boolean;
  cleanPhotoOnly: boolean;
  allowHeadline: boolean;
  allowBadge: boolean;
  allowPriceBadge: boolean;
  richnessMode: 'auto' | 'magazine' | 'detail' | 'clean' | 'skip';
  graphicStyle: string;
  resolvedPreset: Exclude<ShopeeFxPresetId, 'auto'>;
  colorPalette: ResolvedShopeeColorPalette;
  summaryTitle: string;
  summarySub: string;
  planningDirective: string;
}

export function resolveShopeeCoverConfig(
  styles: Record<string, string> = {},
  detectedCategory?: string,
  dominantProductColor?: string | null,
  recommendedPreset?: string | null,
  recommendedPalette?: string | null,
  productName?: string,
): ShopeeCoverConfig {
  const rawRichness = styles.cover_richness;
  const richnessMode: ShopeeCoverConfig['richnessMode'] =
    rawRichness === 'skip' || rawRichness === 'clean' || rawRichness === 'magazine' || rawRichness === 'detail'
      ? rawRichness
      : 'auto';
  const skip = richnessMode === 'skip';
  const allowHeadline = !skip && richnessMode !== 'clean' && styles.cover_fx_headline !== 'off';
  const allowBadge = !skip && richnessMode !== 'clean' && styles.cover_fx_badge !== 'off';
  const cleanPhotoOnly = !skip && (richnessMode === 'clean' || (!allowHeadline && !allowBadge));
  const allowPriceBadge = !skip && !cleanPhotoOnly && styles.price_badge_mode === 'title_only';

  const rawPreset: ShopeeFxPresetId = isValidPresetId(styles.video_fx_preset) ? styles.video_fx_preset : 'auto';
  const resolvedPreset: Exclude<ShopeeFxPresetId, 'auto'> =
    rawPreset !== 'auto' && rawPreset !== 'clean_raw_ugc' && rawPreset !== 'fx_icons_no_text'
      ? rawPreset
      : recommendedPreset && isValidPresetId(recommendedPreset) && recommendedPreset !== 'auto' && recommendedPreset !== 'clean_raw_ugc' && recommendedPreset !== 'fx_icons_no_text'
        ? recommendedPreset
        : resolveCategoryFallbackPreset(styles, detectedCategory);

  const colorPalette = resolveShopeeColorPalette(
    styles,
    detectedCategory,
    dominantProductColor,
    recommendedPalette,
    productName,
  );
  const graphicStyle = styles.cover_graphic_style && styles.cover_graphic_style !== 'auto' ? styles.cover_graphic_style : 'auto';

  let summaryTitle = 'เปิด · ปกกราฟิกกรอบ 3:4';
  let summarySub = 'พาดหัว 0° + ป้ายคำเสริม · เว้นเพดาน 25%';
  if (skip) {
    summaryTitle = 'ปิด · ข้ามหน้าปกแยก';
    summarySub = 'ใช้เฟรมเปิด 0.0s ของวิดีโอโดยตรง';
  } else if (cleanPhotoOnly) {
    summaryTitle = 'เปิด · ปกภาพคลีน (0.00–0.15s)';
    summarySub = 'ไร้ตัวหนังสือทับปก · ยึด PRODUCT_REFERENCE 100%';
  } else if (allowHeadline && !allowBadge) {
    summaryTitle = 'เปิด · ปกพาดหัวเดี่ยวกรอบ 3:4';
    summarySub = 'พาดหัวแนวนอน 0° เท่านั้น (ปิดป้ายเสริม)';
  } else if (!allowHeadline && allowBadge) {
    summaryTitle = 'เปิด · ปกป้ายจุดขายเดี่ยว 3:4';
    summarySub = 'ป้ายคำเสริมกึ่งกลางเท่านั้น (ปิดพาดหัว)';
  }

  let planningDirective: string;
  if (skip) {
    planningDirective = 'ภาพหน้าปกต้นคลิป (0.00–0.15s) — ข้ามการสร้างภาพปกแยก (cover_richness=skip: ให้ cover_headline_th=null, cover_badge_or_subtext_th=null, cover_generation_prompt="" )';
  } else if (cleanPhotoOnly) {
    planningDirective = 'ภาพหน้าปกต้นคลิป (0.00–0.15s · กรอบ 3:4) — โหมดภาพปกคลีนไร้ตัวหนังสือ (ต้องตั้ง cover_headline_th=null และ cover_badge_or_subtext_th=null ห้ามวาดข้อความ พาดหัว หรือป้ายราคาทับปก คงโลโก้จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%)';
  } else {
    const presetCover =
      rawPreset !== 'auto' && rawPreset !== 'clean_raw_ugc' && rawPreset !== 'fx_icons_no_text'
        ? SHOPEE_FX_PRESET_MAP[resolvedPreset].coverDirective
        : 'ออกแบบเลย์เอาต์ปกเข้าชุดกับพรีเซ็ตและหมวดสินค้าอัตโนมัติ';
    const elementRule = [
      allowHeadline ? 'เปิดพาดหัวหลัก cover_headline_th (แนวนอนตรง 0° กึ่งกลาง 2–4 คำ)' : 'ปิดพาดหัวหลัก (ต้องตั้ง cover_headline_th=null)',
      allowBadge ? 'เปิดป้ายคำเสริม cover_badge_or_subtext_th (ซ้อนกึ่งกลางใต้พาดหัว 2–3 คำ)' : 'ปิดป้ายคำเสริม (ต้องตั้ง cover_badge_or_subtext_th=null)',
      allowPriceBadge ? 'ติดป้ายเฉพาะราคาจริงในชื่อสินค้า' : 'ไม่ติดป้ายราคาบนปก',
    ].join(' + ');
    planningDirective = `ภาพหน้าปกต้นคลิป (0.00–0.15s · กรอบ 3:4) — ${presetCover} · ${elementRule} · คู่สีปก: ${colorPalette.resolvedMeta.promptDirective} · เว้นเพดานบน 25% ขอบล่าง 18% ขอบข้าง 15% โซนถุงช้อปปิ้งมุมขวาบน และมุมซ้ายล่างยอดวิวโล่ง 100%`;
  }

  return {
    skip,
    cleanPhotoOnly,
    allowHeadline,
    allowBadge,
    allowPriceBadge,
    richnessMode,
    graphicStyle,
    resolvedPreset,
    colorPalette,
    summaryTitle,
    summarySub,
    planningDirective,
  };
}

export interface ShopeeCreativeFxConfig {
  enabled: boolean;
  preset: ShopeeFxPresetId;
  resolvedPreset: Exclude<ShopeeFxPresetId, 'auto'>;
  presetMeta: ShopeeFxPresetMeta;
  colorPalette: ResolvedShopeeColorPalette;
  density: ShopeeFxDensity;
  densityLabel: string;
  allowShimmer: boolean;
  allowDoodles: boolean;
  allowStickers: boolean;
  allowSceneText: boolean;
  planningDirective: string;
  paceFactor: number;
}

const isValidPresetId = (v: string | undefined): v is ShopeeFxPresetId =>
  Boolean(v && Object.hasOwn(SHOPEE_FX_PRESET_MAP, v));

export function resolveShopeeCreativeFxConfig(
  styles: Record<string, string> = {},
  detectedCategory?: string | undefined,
  recommendedPreset?: string | null | undefined,
  dominantProductColor?: string | null | undefined,
  recommendedPalette?: string | null | undefined,
  productName?: string | undefined,
): ShopeeCreativeFxConfig {
  const paceFactor = resolveShopeeSpeechBudget(styles).paceFactor;
  const rawPreset: ShopeeFxPresetId = isValidPresetId(styles.video_fx_preset) ? styles.video_fx_preset : 'auto';
  const explicitlyOff = styles.video_graphic_fx === 'off' || rawPreset === 'clean_raw_ugc';
  const colorPalette = resolveShopeeColorPalette(
    styles,
    detectedCategory,
    dominantProductColor,
    recommendedPalette,
    productName,
  );

  const density: ShopeeFxDensity =
    styles.video_graphic_density === 'subtle' ? 'subtle'
      : styles.video_graphic_density === 'lively' ? 'lively'
        : (rawPreset === 'luxury_glow_minimal' || rawPreset === 'clean_minimal') && (!styles.video_graphic_density || styles.video_graphic_density === 'auto') ? 'subtle'
          : (rawPreset === 'pop_stickers_text' || rawPreset === 'fresh_taste') && (!styles.video_graphic_density || styles.video_graphic_density === 'auto') ? 'lively'
            : 'balanced';

  const densityLabel =
    density === 'subtle' ? 'น้อยพองาม (คลีนละมุน ไม่แย่งซีนสินค้า)'
      : density === 'lively' ? 'จัดเต็ม (มีชีวิตชีวา ดึงสายตาต่อเนื่อง)'
        : 'สมดุล (จังหวะพอดีกลมกลืนกับบทพูด)';

  if (explicitlyOff) {
    const cleanMeta = SHOPEE_FX_PRESET_MAP.clean_raw_ugc;
    return {
      enabled: false,
      preset: 'clean_raw_ugc',
      resolvedPreset: 'clean_raw_ugc',
      presetMeta: cleanMeta,
      colorPalette,
      density,
      densityLabel,
      allowShimmer: false,
      allowDoodles: false,
      allowStickers: false,
      allowSceneText: false,
      planningDirective: 'ลูกเล่นเชิงภาพในวิดีโอ Meta AI — ปิดใช้งานทั้งหมด (โหมด Clean Raw UGC: ต้องตั้ง visual_shimmer_fx=null, handwritten_doodles=null, icons_and_stickers=null และ scene_short_text_beats=[] เสมอ ห้ามเพิ่มป้ายซับไตเติล กราฟิก หรือสติ๊กเกอร์ลอยทับฉาก และคงโลโก้และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%)',
      paceFactor,
    };
  }

  let resolvedPreset: Exclude<ShopeeFxPresetId, 'auto'>;
  if (rawPreset !== 'auto') {
    resolvedPreset = rawPreset;
  } else if (
    recommendedPreset &&
    isValidPresetId(recommendedPreset) &&
    recommendedPreset !== 'auto' &&
    recommendedPreset !== 'clean_raw_ugc'
  ) {
    resolvedPreset = recommendedPreset;
  } else {
    resolvedPreset = resolveCategoryFallbackPreset(styles, detectedCategory);
  }

  const baseMeta = SHOPEE_FX_PRESET_MAP[rawPreset];
  const resolvedMeta = SHOPEE_FX_PRESET_MAP[resolvedPreset];
  const baseDefaults = rawPreset === 'auto' ? resolvedMeta.defaults : baseMeta.defaults;

  const allowShimmer = styles.video_fx_shimmer === 'on' ? true
    : styles.video_fx_shimmer === 'off' ? false
      : baseDefaults.shimmer;
  const allowDoodles = styles.video_fx_doodles === 'on' ? true
    : styles.video_fx_doodles === 'off' ? false
      : baseDefaults.doodles;
  const allowStickers = styles.video_fx_stickers === 'on' ? true
    : styles.video_fx_stickers === 'off' ? false
      : baseDefaults.stickers;
  const allowSceneText = styles.video_scene_text === 'on' ? true
    : styles.video_scene_text === 'off' ? false
      : rawPreset === 'auto' ? true : baseDefaults.sceneText;

  if (!allowShimmer && !allowDoodles && !allowStickers && !allowSceneText) {
    const cleanMeta = SHOPEE_FX_PRESET_MAP.clean_raw_ugc;
    return {
      enabled: false,
      preset: rawPreset,
      resolvedPreset: 'clean_raw_ugc',
      presetMeta: cleanMeta,
      colorPalette,
      density,
      densityLabel,
      allowShimmer: false,
      allowDoodles: false,
      allowStickers: false,
      allowSceneText: false,
      planningDirective: 'ลูกเล่นเชิงภาพในวิดีโอ Meta AI — ปิดองค์ประกอบย่อยทั้งหมด (ต้องตั้ง visual_shimmer_fx=null, handwritten_doodles=null, icons_and_stickers=null และ scene_short_text_beats=[] เสมอ คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% โดยไม่เพิ่มป้ายซับไตเติลหรือเอฟเฟกต์ลอยทับฉาก)',
      paceFactor,
    };
  }

  const activeParts: string[] = [];
  const disabledParts: string[] = [];
  if (allowShimmer) activeParts.push('ประกายแสงวิ้งบนผิวสินค้าช่วง 0.5–6.5s');
  else disabledParts.push('ปิด visual_shimmer_fx=null (ห้ามใส่ประกายแสงเสริม)');
  if (allowDoodles) activeParts.push('เส้นวาดมือ 1–2 เส้นช่วง 2.0–6.0s ชี้เข้าหาดีเทลสินค้าจริง (ห้ามชี้เสื้อผ้าหรือประตู)');
  else disabledParts.push('ปิด handwritten_doodles=null (ห้ามวาดลูกศรหรือเส้น Doodle)');
  if (allowStickers) activeParts.push('ไอคอนและสติ๊กเกอร์ขนาดเล็ก 2–3 ชิ้นในพื้นที่ว่าง');
  else disabledParts.push('ปิด icons_and_stickers=null (ห้ามใส่สติ๊กเกอร์หรือไอคอนลอย)');
  if (allowSceneText) {
    activeParts.push('ข้อความสั้น 2–3 คำในพื้นที่ว่างฉากหลัง (Negative Space ห้ามบังใบหน้า ปาก มือ หรือตัวสินค้า)');
  } else {
    disabledParts.push('ห้ามใส่ข้อความหรือตัวหนังสือลอยทุกชนิด 100% (ตั้ง scene_short_text_beats เป็น [])');
  }

  const modeTitle = rawPreset === 'auto'
    ? `Smart Auto Match (วิเคราะห์เลือกโหมดอัตโนมัติให้เข้ากับสินค้า)`
    : `${baseMeta.title} (${baseMeta.subtitle})`;
  const disabledClause = disabledParts.length ? ` · องค์ประกอบที่สั่งปิด (ต้องเป็น null / [] เสมอ): ${disabledParts.join(' + ')}` : '';
  const feedSafeRule = 'Shopee Video 9:16 Feed Safe Slots: เว้นขอบบน 12% (แท็บ/เหรียญซ้ายบน) แถบปุ่มขวา 18% และโซนอินเทอร์เฟซด้านล่าง 26% โล่ง 100% · จำกัดขึ้นพร้อมกันไม่เกิน 1–2 ชิ้นต่อจังหวะ';

  return {
    enabled: true,
    preset: rawPreset,
    resolvedPreset,
    presetMeta: baseMeta,
    colorPalette,
    density,
    densityLabel,
    allowShimmer,
    allowDoodles,
    allowStickers,
    allowSceneText,
    planningDirective: `ลูกเล่นเชิงภาพในวิดีโอ Meta AI (0.16–10.0s) — เปิดโหมด "${modeTitle}" ระดับความจัดเต็ม: ${densityLabel} · คู่สีลูกเล่น: ${colorPalette.resolvedMeta.promptDirective} · องค์ประกอบที่เปิดใช้งาน: ${activeParts.join(' + ')}${disabledClause} · ${feedSafeRule} · คงโลโก้และลวดลายจริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%`,
    paceFactor,
  };
}

export interface ShopeeActiveFxSummary {
  activeCount: number;
  stageTitle: string;
  stageSub: string;
  activeShortLabels: string[];
  disabledShortLabels: string[];
}

export function describeShopeeActiveFxSummary(fxCfg: ShopeeCreativeFxConfig): ShopeeActiveFxSummary {
  if (!fxCfg.enabled) {
    return {
      activeCount: 0,
      stageTitle: 'ปิด · คลิปคลีนธรรมชาติ',
      stageSub: 'คงโลโก้จริงบนตัวสินค้า 100%',
      activeShortLabels: [],
      disabledShortLabels: SHOPEE_FX_ELEMENTS.map(e => e.shortLabel),
    };
  }
  const activeShortLabels: string[] = [];
  const disabledShortLabels: string[] = [];
  for (const el of SHOPEE_FX_ELEMENTS) {
    if (fxCfg[el.flag]) activeShortLabels.push(el.shortLabel);
    else disabledShortLabels.push(el.shortLabel);
  }
  const activeCount = activeShortLabels.length;
  let stageTitle: string;
  if (fxCfg.preset === 'pop_stickers_text' && fxCfg.allowStickers && !fxCfg.allowSceneText) {
    stageTitle = 'เปิด · ป้ายยาสดใส สติ๊กเกอร์ & ไอคอน';
  } else if (
    (fxCfg.presetMeta.title.includes('สติ๊กเกอร์') && !fxCfg.allowStickers) ||
    (fxCfg.presetMeta.title.includes('ลายมือ') && !fxCfg.allowDoodles)
  ) {
    stageTitle = `เปิด · ${activeShortLabels.join(' & ')} (กำหนดเอง)`;
  } else {
    stageTitle = `เปิด · ${fxCfg.presetMeta.title}`;
  }
  const stageSub = fxCfg.allowSceneText
    ? `เปิด ${activeCount}/4 ลูกเล่น · คำสั้น 2–3 คำใน Negative Space`
    : `เปิด ${activeCount}/4 ลูกเล่น · ปลอดข้อความไทยลอย 100%`;
  return {activeCount, stageTitle, stageSub, activeShortLabels, disabledShortLabels};
}

export interface ShopeeBlueprintStageSummary {
  turn: Turn;
  badge: string;
  windowLabel: string;
  title: string;
  headline: string;
  bullets: string[];
}

export function buildShopeeBlueprintSummary(
  studio: ShopeePromptStudio,
  productName = 'สินค้าตัวอย่างประจำช่อง',
): ShopeeBlueprintStageSummary[] {
  const fx = resolveShopeeCreativeFxConfig(studio.styles, undefined, undefined, undefined, undefined, productName);
  const coverCfg = resolveShopeeCoverConfig(studio.styles, undefined, undefined, undefined, undefined, productName);
  const speech = resolveShopeeSpeechBudget(studio.styles);
  const coverStyle = studio.styles.cover_graphic_style ?? 'auto';
  const hookAngle = studio.styles.hook_angle ?? 'auto';

  const hookLabels: Record<string, string> = {
    auto: 'วิเคราะห์เลือก Hook หยุดนิ้วตามจุดขายสินค้าอัตโนมัติ',
    problem: 'จี้จุด Pain Point คนซื้อใน 1.5 วินาทีแรก',
    wow_surprise: 'เปิดด้วยความว้าวเกินคาดเมื่อเห็นงานจริง',
    shopper_warning: 'คำเตือนสายช้อปให้หยุดดูก่อนพลาดของเด็ด',
    bestie_paya: 'ป้ายยาเพื่อนสนิทแบบคนกันเอง',
    detail: 'ซูมดีเทลวัสดุและงานตัดเย็บตรงปกทันที',
    result: 'โชว์ลุคหรือผลลัพธ์เมื่อใช้งานจริงทันที',
    question: 'เปิดด้วยคำถามชวนหยุดคิด',
  };

  const coverTitle =
    coverCfg.skip ? 'ข้ามการสร้างภาพปกแยก (ใช้เฟรมเปิดวิดีโอโดยตรง)'
      : coverCfg.cleanPhotoOnly ? 'ภาพหน้าปกสมาร์ตโฟนคลีน ไร้ข้อความบนปก (ฝังช่วง 0.00–0.15s)'
        : coverCfg.allowHeadline && !coverCfg.allowBadge ? 'ภาพหน้าปกพาดหัวเดี่ยวกรอบ 3:4 (ฝังช่วง 0.00–0.15s)'
          : !coverCfg.allowHeadline && coverCfg.allowBadge ? 'ภาพหน้าปกป้ายจุดขายเดี่ยวกรอบ 3:4 (ฝังช่วง 0.00–0.15s)'
            : 'ภาพหน้าปกกราฟิก 9:16 ในกรอบปลอดภัย 3:4 (ฝังช่วง 0.00–0.15s)';

  const coverStyleText =
    coverStyle === 'sticker' ? 'สไตล์สติ๊กเกอร์สดใส + ไอคอน'
      : coverStyle === 'premium' ? 'สไตล์พรีเมียมคอนทราสต์สูง'
        : coverStyle === 'pastel' ? 'สไตล์พาสเทลละมุน + ลายมือ'
          : coverStyle === 'minimal_glass' ? 'สไตล์มินิมอลป้ายโปร่งแสง'
            : coverStyle === 'spec_hud' ? 'สไตล์การ์ดสเปกตัวเลขคมชัด'
              : 'ออกแบบกราฟิกปกเข้าชุดกับพรีเซ็ตและคู่สีสินค้าอัตโนมัติ';

  const paletteLabel = coverCfg.colorPalette.mode === 'auto'
    ? `Auto Contrast (${coverCfg.colorPalette.resolvedMeta.code}: ${coverCfg.colorPalette.resolvedMeta.title})`
    : `${coverCfg.colorPalette.resolvedMeta.code}: ${coverCfg.colorPalette.resolvedMeta.title}`;

  return [
    {
      turn: 'planning',
      badge: 'TURN 1 · PLANNING JSON',
      windowLabel: 'วิเคราะห์ก่อนสร้างสื่อ',
      title: 'วิเคราะห์หมวดสินค้า + จับคู่สี + ล็อกชุดฉาก + วางแผนหน้าปก & วิดีโอ',
      headline: `วิเคราะห์ "${productName}" จากภาพ PRODUCT_REFERENCE 100% โดยไม่เขียนบรรยายหน้าตา/โลโก้ซ้ำยาวๆ`,
      bullets: [
        `คู่สีตัวอักษร & กราฟิก: ${paletteLabel} (สงวนสีส้ม #EE4D2D เฉพาะถุงส้ม)`,
        `Hook: ${hookLabels[hookAngle] ?? hookLabels.auto} · งบบทพูด ${speech.targetMin}–${speech.targetMax} พยางค์ (${speech.minPhrases}–${speech.maxPhrases} วลี)`,
        fx.enabled
          ? `วางแผน creative_fx_plan (${describeShopeeActiveFxSummary(fx).stageTitle.replace(/^เปิด · /, '')} · ${fx.density === 'subtle' ? 'น้อยพองาม' : fx.density === 'lively' ? 'จัดเต็ม' : 'สมดุล'})`
          : 'โหมด Clean Raw UGC: ปิด creative_fx_plan เสริมทั้งหมด เน้นฟุตเทจสมาร์ตโฟนธรรมชาติ',
      ],
    },
    {
      turn: 'cover',
      badge: 'TURN 2 · COVER 0.00–0.15s',
      windowLabel: coverCfg.skip ? 'ข้ามจังหวะที่ 2' : '0.00–0.15s ต้นคลิป',
      title: coverTitle,
      headline: coverCfg.skip
        ? 'ส่งต่อจากจังหวะวางแผนเข้าสู่การสร้างวิดีโอในจังหวะที่ 3 ทันที'
        : `${coverStyleText} · ยึดสินค้าช่วงกลาง 38%–76% เว้นเพดาน 25% & ถุงช้อปปิ้งมุมขวาบน`,
      bullets: coverCfg.skip
        ? ['ลดเวลาผลิต 1 เทิร์น เหมาะกับช่องที่ต้องการขึ้นฟุตเทจวิดีโอทันที']
        : [
            'ล็อกรูปลักษณ์และคงโลโก้แบรนด์จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%',
            coverCfg.cleanPhotoOnly
              ? 'ปิดข้อความและป้ายราคาบนปก (ภาพปกคลีน 100%)'
              : `${coverCfg.allowHeadline ? 'พาดหัวแนวนอน 0°' : 'ปิดพาดหัว'} + ${coverCfg.allowBadge ? 'ป้ายคำเสริมซ้อนกึ่งกลาง' : 'ปิดป้ายเสริม'} · ฝัง 0.00–0.15s`,
          ],
    },
    {
      turn: 'video',
      badge: 'TURN 3 · VIDEO & NATIVE FX',
      windowLabel: '0.0s เฟรมแรก → 0.16–10.0s',
      title: fx.enabled
        ? `วิดีโอ 10s + ${describeShopeeActiveFxSummary(fx).stageTitle.replace(/^เปิด · /, '')} + เสียงพูดไทยสะอาดชัด`
        : 'วิดีโอสมาร์ตโฟนคลีนธรรมชาติ 10s (Clean Raw UGC) + เสียงพูดไทยสะอาดชัด',
      headline: fx.enabled
        ? (fx.preset === 'pop_stickers_text' && fx.allowStickers && !fx.allowSceneText
          ? 'สร้างเฉพาะสติ๊กเกอร์ ไอคอน และแสงวิ้งในพื้นที่ว่างฉากหลัง (ปลอดข้อความไทยลอย 100%)'
          : fx.presetMeta.turn3Summary)
        : 'คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% (เพียงแต่ไม่เพิ่มป้ายซับไตเติลลอยทับฉาก)',
      bullets: [
        'STEP A (0.0s Single-Pass): เฟรมตั้งต้นสัดส่วนจริง ตรง PRODUCT_REFERENCE 100% (ไม่ครอปขยายแก้ซ้ำ) ไร้ป้ายทับเฟรม',
        fx.enabled
          ? `STEP B (0.16–10.0s · Feed Safe Slots): ${[
              fx.allowShimmer ? 'ประกายแสง 0.5–6.5s' : null,
              fx.allowDoodles ? 'เส้นวาดชี้สินค้า 2.0–6.0s' : null,
              fx.allowStickers ? 'ไอคอน & สติ๊กเกอร์' : null,
              fx.allowSceneText ? 'คำสั้น 2–3 คำใน Negative Space' : 'ปลอดข้อความไทยลอย 100%',
            ].filter(Boolean).join(' + ')} (ตัวที่ปิดถูกห้ามเด็ดขาด)`
          : 'STEP B (0.16–10.0s): สินค้าอยู่ในเฟรม 100% ต่อเนื่องไร้กราฟิกซ้อนทับ คงโลโก้จริง 100%',
        `เริ่มพูดทันที (ไม่ถอนหายใจ) ${speech.paceLabel}${speech.paceFactor > 1 ? ` + กระชับหลังผลิต ${Math.round((speech.paceFactor - 1) * 100)}%` : ''} · จบก่อน 9.5s ยิ้มเงียบธรรมชาติ`,
      ],
    },
  ];
}

const thGraphemes = new Intl.Segmenter('th', {granularity: 'grapheme'});
const thWords = new Intl.Segmenter('th', {granularity: 'word'});
const graphemeLen = (s: string) => [...thGraphemes.segment(s)].length;

export function findThaiHighlightRange(
  headline: string,
  emphasis: string | null | undefined,
): {before: string; hit: string; after: string} | null {
  const cleanHead = headline.normalize('NFC').trim();
  const cleanEmp = (emphasis ?? '').normalize('NFC').trim();
  if (!cleanHead || !cleanEmp) return null;
  const clusters = [...thGraphemes.segment(cleanHead)];
  if (!clusters.length) return null;
  const words = [...thWords.segment(cleanHead)];
  const boundaries = new Set<number>([0, cleanHead.length]);
  for (const c of clusters) boundaries.add(c.index);
  const wordBounds = new Set<number>([0, cleanHead.length]);
  for (const w of words) wordBounds.add(w.index);
  let rawIdx = -1;
  let bestTier = 0;
  let searchFrom = 0;
  while (searchFrom <= cleanHead.length - cleanEmp.length) {
    const pos = cleanHead.indexOf(cleanEmp, searchFrom);
    if (pos < 0) break;
    const end = pos + cleanEmp.length;
    const gStart = boundaries.has(pos);
    const gEnd = boundaries.has(end);
    const wStart = wordBounds.has(pos);
    const wEnd = wordBounds.has(end);
    const spaceBefore = pos === 0 || /\s/u.test(cleanHead[pos - 1]!);
    const spaceAfter = end === cleanHead.length || /\s/u.test(cleanHead[end]!);
    let tier = 1;
    if (wStart && wEnd && spaceBefore && spaceAfter) tier = 6;
    else if (wStart && wEnd && (spaceBefore || spaceAfter)) tier = 5;
    else if (wStart && wEnd) tier = 4;
    else if ((wStart || wEnd) && gStart && gEnd) tier = 3;
    else if (gStart && gEnd) tier = 2;
    if (tier > bestTier) {
      bestTier = tier;
      rawIdx = pos;
      if (tier === 6) break;
    }
    searchFrom = pos + 1;
  }
  if (rawIdx < 0) return null;
  const rawEnd = rawIdx + cleanEmp.length;
  let startIdx = clusters.findIndex(c => c.index + c.segment.length > rawIdx);
  let endIdx = -1;
  for (let i = clusters.length - 1; i >= 0; i--) {
    if (clusters[i]!.index < rawEnd) {
      endIdx = i;
      break;
    }
  }
  if (startIdx < 0 || endIdx < startIdx) return null;
  if (startIdx > 0 && /^[\u0E40-\u0E44]$/u.test(clusters[startIdx - 1]!.segment)) {
    startIdx--;
  }
  if (endIdx + 1 < clusters.length && /^[\u0E40-\u0E44]$/u.test(clusters[endIdx]!.segment)) {
    endIdx++;
  }
  let snappedStart = clusters[startIdx]!.index;
  const lastCluster = clusters[endIdx]!;
  let snappedEnd = lastCluster.index + lastCluster.segment.length;
  for (const w of words) {
    const wEnd = w.index + w.segment.length;
    if (!/[ก-๙]/u.test(w.segment) || graphemeLen(w.segment) > 14) continue;
    if (snappedStart < wEnd && snappedEnd > w.index && (snappedStart > w.index || snappedEnd < wEnd)) {
      snappedStart = Math.min(snappedStart, w.index);
      snappedEnd = Math.max(snappedEnd, wEnd);
    }
  }
  return {
    before: cleanHead.slice(0, snappedStart),
    hit: cleanHead.slice(snappedStart, snappedEnd),
    after: cleanHead.slice(snappedEnd),
  };
}

const fields = SHOPEE_STYLE_GROUPS.flatMap(group => [...group.fields]);
const validFieldMap = new Map(fields.map(f => [f.key, new Set(f.options.map(o => o.value))]));
const common = ['PRODUCT_NAME','USER_DIRECTIVES','VARIATION_SEED','CUSTOM_NOTE'];
export const SHOPEE_TEMPLATE_VARIABLES: Record<Turn, readonly string[]> = {
  planning: common,
  cover: [...common, 'COVER_PROMPT_FROM_JSON'],
  video: [...common, 'FIRST_FRAME_PROMPT_FROM_JSON', 'VIDEO_PROMPT_FROM_JSON'],
};
const turns = ['planning', 'cover', 'video'] as const;
const required = {planning:['PRODUCT_NAME','USER_DIRECTIVES','VARIATION_SEED','CUSTOM_NOTE'],cover:['COVER_PROMPT_FROM_JSON'],video:['FIRST_FRAME_PROMPT_FROM_JSON','VIDEO_PROMPT_FROM_JSON']};
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const studioSchema = {
  parse(raw: unknown): ShopeePromptStudio {
    if (!isPlainObject(raw)) throw Error('รูปแบบ Prompt Studio ไม่ถูกต้อง');
    const keys = Object.keys(raw);
    if (keys.length !== 3 || !keys.every(k => k === 'styles' || k === 'customNote' || k === 'templates')) throw Error('รูปแบบ Prompt Studio ไม่ถูกต้อง');
    const { styles, customNote, templates } = raw;
    if (!isPlainObject(styles) || typeof customNote !== 'string' || !isPlainObject(templates)) throw Error('รูปแบบ Prompt Studio ไม่ถูกต้อง');
    const parsedStyles: Record<string, string> = {};
    for (const [k, v] of Object.entries(styles)) {
      if (typeof v !== 'string') throw Error('รูปแบบ Prompt Studio ไม่ถูกต้อง');
      parsedStyles[k] = v;
    }
    const tplKeys = Object.keys(templates);
    if (tplKeys.length !== 3 || typeof templates.planning !== 'string' || typeof templates.cover !== 'string' || typeof templates.video !== 'string') throw Error('รูปแบบ Prompt Studio ไม่ถูกต้อง');
    return { styles: parsedStyles, customNote, templates: { planning: templates.planning, cover: templates.cover, video: templates.video } };
  },
};
const variablePattern = /\{\{\s*([^{}]+?)\s*\}\}/gu;

function isLegacySystemTemplate(turn: Turn, tpl: string): boolean {
  const trimmed = tpl.trim();
  if (turn === 'planning') {
    const isP44 = trimmed.startsWith('# ROLE: Autonomous Shopee Video Creative Director & Coupled First-Frame-to-Video Architect')
      && trimmed.endsWith('"caption_raw": "แคปชั่นภาษาไทยพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}');
    const isP48 = trimmed.startsWith('# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect')
      && trimmed.endsWith('"caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}')
      && (trimmed.includes('"verified_product_visuals_th_en"') || trimmed.includes('"overlay_beats"'));
    const isP49 = trimmed.startsWith('# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect')
      && trimmed.endsWith('"caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}')
      && (trimmed.includes('พร้อมล็อกสัดส่วนสินค้าเด่น 25-40% ของเฟรม') || trimmed.includes('การทอดจังหวะหายใจสั้นกระชับ'));
    const isP53 = trimmed.startsWith('# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect')
      && trimmed.endsWith('"caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}')
      && (!trimmed.includes('Smart Creator Voiceover')
        || trimmed.includes('ผู้รีวิวปิดปากยิ้มผ่อนคลายธรรมชาติ ห้ามสั่งขยับปากพูด Lip-sync เด็ดขาด)** เพื่อไม่ให้โมเดลซูมเจาะครึ่งตัวบน')
        || !trimmed.includes('โซนถุงช้อปปิ้งมุมขวาบน'));
    const isP55 = trimmed.startsWith('# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect')
      && trimmed.endsWith('"caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}')
      && !trimmed.includes('dominant_product_color');
    const isP56 = trimmed.startsWith('# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect')
      && trimmed.endsWith('"caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}')
      && !trimmed.includes('VARIATION_SEED.scriptArc');
    const isP59 = trimmed.startsWith('# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect')
      && trimmed.endsWith('"caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}')
      && trimmed.includes('เห็นใบหน้าใน `WEAR_FULL_LOOK` / `PRESENTER_DEMO` / `HAND_HOLD_ONLY`');
    return isP44 || isP48 || isP49 || isP53 || isP55 || isP56 || isP59;
  }
  if (turn === 'cover') {
    return trimmed.startsWith('# ROLE: Shopee Video Thumbnail & Graphic Cover Artist')
      && trimmed.endsWith('### COVER ARTWORK & GRAPHIC SPECIFICATION\n{{COVER_PROMPT_FROM_JSON}}')
      && (!trimmed.includes('คงโลโก้แบรนด์และตัวอักษรที่มีอยู่จริงบนตัวสินค้า')
        || trimmed.includes('หรือเบลอเชื่อมหัวกับขารองเท้าโดยไม่มีลำตัวจริง')
        || trimmed.includes('เว้นขอบบนสุด 14% และขอบล่างสุด 14%')
        || trimmed.includes('(`WEAR_FULL_LOOK`, `PRESENTER_DEMO`, `HAND_HOLD_ONLY`)')
        || !trimmed.includes('โซนถุงช้อปปิ้งมุมขวาบน')
        || !trimmed.includes('Shopee Color Contrast'));
  }
  const isP44Video = trimmed.startsWith('# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video')
    && trimmed.endsWith('→ Return ONLY the Final ~10s 9:16 Video with Thai Audio')
    && trimmed.includes('Clean Safe-Zone Hook Text Only');
  const isP48Video = trimmed.startsWith('# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video')
    && trimmed.endsWith('→ Return ONLY the Final ~10s 9:16 Video with Expressive Thai Audio')
    && (trimmed.includes('ZERO burned-in text or subtitles') || trimmed.includes('ห้ามวาดข้อความ ตัวหนังสือ พาดหัว ซับไตเติล สติ๊กเกอร์ หรือโลโก้ใดๆ'));
  const isP49Video = trimmed.startsWith('# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video')
    && trimmed.endsWith('→ Return ONLY the Final ~10s 9:16 Video with Expressive Thai Audio')
    && trimmed.includes('Verify First Frame Quality Gate');
  const isP53Video = trimmed.startsWith('# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video')
    && trimmed.endsWith('→ Return ONLY the Final ~10s 9:16 Video with Clean Expressive Thai Audio')
    && !trimmed.includes('ภาพแนบที่ 1 (CHARACTER_REFERENCE');
  const isP55Video = trimmed.startsWith('# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video')
    && trimmed.endsWith('→ Return ONLY the Final ~10s 9:16 Video with Clean Expressive Thai Audio')
    && !trimmed.includes('Shopee Video Feed Safe Slots');
  const isP59Video = trimmed.startsWith('# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video')
    && trimmed.endsWith('→ Return ONLY the Final ~10s 9:16 Video with Clean Expressive Thai Audio')
    && (trimmed.includes('(`HAND_HOLD_ONLY` / `WEAR_FULL_LOOK` / `PRESENTER_DEMO`)') || trimmed.includes('(`WEAR_FULL_LOOK`, `PRESENTER_DEMO`, `HAND_HOLD_ONLY`)'));
  const isP61Video = trimmed.startsWith('# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video')
    && trimmed.endsWith('→ Return ONLY the Final ~10s 9:16 Video with Clean Expressive Thai Audio')
    && (!trimmed.includes('เพิกเฉยต่อภาพแนบที่ 1 โดยสิ้นเชิง')
      || trimmed.includes('Keep Face Out of Frame in No-Face/Product-Only Modes'));
  return isP44Video || isP48Video || isP49Video || isP53Video || isP55Video || isP59Video || isP61Video;
}

const LEGACY_SHOPEE_STYLE_ALIASES: Record<string, Record<string, string>> = {
  cover_richness: {full: 'auto', rich: 'auto'},
  scene_context: {cafe: 'outside', studio: 'home'},
  visual_style: {luxury: 'minimal'},
};

const RETIRED_LEGACY_STYLE_KEYS = new Set([
  'video_overlay_text',
  'video_graphic_theme',
  'video_overlay_style',
]);

function normalizeShopeeStyles(rawStyles: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawStyles)) {
    if (RETIRED_LEGACY_STYLE_KEYS.has(key)) continue;
    const aliasMap = LEGACY_SHOPEE_STYLE_ALIASES[key];
    const mapped = aliasMap && Object.hasOwn(aliasMap, value) ? aliasMap[value]! : value;
    if (key === 'custom_scene' || validFieldMap.get(key)?.has(mapped)) {
      next[key] = mapped;
    }
  }

  const rawTheme = rawStyles.video_graphic_theme;
  if (!next.video_fx_preset && rawTheme) {
    if (rawTheme === 'bright_paya' || rawTheme === 'maximal') {
      next.video_fx_preset = 'pop_stickers_text';
      if (rawTheme === 'maximal' && !next.video_graphic_density) next.video_graphic_density = 'lively';
    } else if (rawTheme === 'luxury') {
      next.video_fx_preset = 'luxury_glow_minimal';
    } else if (rawTheme === 'minimal') {
      next.video_fx_preset = 'luxury_glow_minimal';
      if (!next.video_graphic_density) next.video_graphic_density = 'subtle';
    }
  }

  const rawOverlayStyle = rawStyles.video_overlay_style;
  if ((!next.video_fx_preset || next.video_fx_preset === 'auto') && rawOverlayStyle) {
    if (rawOverlayStyle === 'handwritten') next.video_fx_preset = 'handwritten_doodle';
    else if (rawOverlayStyle === 'minimal') next.video_fx_preset = 'luxury_glow_minimal';
  }

  const rawOverlayText = rawStyles.video_overlay_text;
  if (rawOverlayText === 'none' || rawOverlayText === 'off') {
    if (rawStyles.video_graphic_fx === undefined || rawStyles.video_graphic_fx === 'off') {
      next.video_graphic_fx = 'off';
      next.video_fx_preset ??= 'clean_raw_ugc';
    } else {
      next.video_scene_text ??= 'off';
    }
  } else if (rawOverlayText && ['full', 'hook', 'short', 'headline', 'on', 'auto'].includes(rawOverlayText)) {
    next.video_scene_text ??= 'auto';
  }

  if (next.video_graphic_fx === 'off' && !rawStyles.video_fx_preset) {
    next.video_fx_preset = 'clean_raw_ugc';
  } else if (next.video_fx_preset === 'clean_raw_ugc' && !rawStyles.video_graphic_fx) {
    next.video_graphic_fx = 'off';
  }

  return next;
}

export function hasLegacyShopeeDefaultTemplates(text: string): boolean {
  if (!isShopeePromptStudio(text)) return false;
  try {
    const raw = studioSchema.parse(JSON.parse(text.slice(marker.length)));
    return turns.some(t => isLegacySystemTemplate(t, raw.templates[t]));
  } catch {
    return false;
  }
}

export function hasLegacyShopeeStyleAliases(text: string): boolean {
  if (!isShopeePromptStudio(text)) return false;
  try {
    const raw = studioSchema.parse(JSON.parse(text.slice(marker.length)));
    const normalized = normalizeShopeeStyles(raw.styles);
    const rawKeys = Object.keys(raw.styles);
    const normKeys = Object.keys(normalized);
    if (rawKeys.length !== normKeys.length) return true;
    return rawKeys.some(k => raw.styles[k] !== normalized[k]);
  } catch {
    return false;
  }
}

export function defaultShopeePromptStudio(): ShopeePromptStudio {
  return {styles:Object.fromEntries(fields.map(f => [f.key,'auto'])),customNote:'',templates:{...SHOPEE_DEFAULT_TEMPLATES}};
}

export const isShopeePromptStudio = (text: string) => text.startsWith(marker);
export const serializeShopeePromptStudio = (studio: ShopeePromptStudio) => marker + JSON.stringify(studio);

export function parseShopeePromptStudio(text: string): ShopeePromptStudio {
  if (!isShopeePromptStudio(text)) throw Error('รูปแบบ Prompt Studio ไม่ถูกต้อง');
  const parsed = studioSchema.parse(JSON.parse(text.slice(marker.length)));
  return {
    ...parsed,
    styles: normalizeShopeeStyles(parsed.styles),
    templates: {
      planning: isLegacySystemTemplate('planning', parsed.templates.planning) ? SHOPEE_DEFAULT_TEMPLATES.planning : parsed.templates.planning,
      cover: isLegacySystemTemplate('cover', parsed.templates.cover) ? SHOPEE_DEFAULT_TEMPLATES.cover : parsed.templates.cover,
      video: isLegacySystemTemplate('video', parsed.templates.video) ? SHOPEE_DEFAULT_TEMPLATES.video : parsed.templates.video,
    },
  };
}

export function validateShopeePromptStudio(text: string): void {
  const studio = parseShopeePromptStudio(text);
  const {styles, templates} = studio;
  for (const [key, value] of Object.entries(styles)) {
    if (key === 'custom_scene') continue;
    if (!fields.find(f => f.key === key)?.options.some(option => option.value === value)) throw Error('ตัวเลือกสไตล์ไม่ถูกต้อง');
  }
  if (styles.scene_context === 'custom' && !styles.custom_scene?.trim()) throw Error('ระบุฉากที่ต้องการ');
  for (const turn of turns) {
    const variables = [...templates[turn].matchAll(variablePattern)].map(match => match[1]!);
    if (!templates[turn].trim() || variables.some(key => !SHOPEE_TEMPLATE_VARIABLES[turn].includes(key)) ||
      required[turn].some(key => !variables.includes(key))) throw Error('แม่แบบมีตัวแปรไม่ถูกต้องหรือไม่ครบ');
  }
  const sample = previewShopeePrompts(studio, 'ก'.repeat(500));
  const extraInputs = shopeePromptInputs(studio, 'ก'.repeat(500), 1);
  for (const turn of turns) {
    const extra = turn === 'planning' ? '' :
      (turn === 'video' && !templates[turn].includes('{{PRODUCT_NAME}}') ? '\nชื่อสินค้าอ้างอิง (PRODUCT_NAME): ' + extraInputs.PRODUCT_NAME : '') +
      (!templates[turn].includes('{{USER_DIRECTIVES}}') && extraInputs.USER_DIRECTIVES ? '\nตั้งค่าจากแผงควบคุม:\n' + extraInputs.USER_DIRECTIVES : '') +
      (!templates[turn].includes('{{CUSTOM_NOTE}}') && extraInputs.CUSTOM_NOTE ? '\nคำสั่งเสริม: ' + extraInputs.CUSTOM_NOTE : '');
    const candidate = sample[turn] + extra;
    const limitPoints = turn === 'planning' ? 60000 : 56000;
    const limitBytes = turn === 'planning' ? 160 * 1024 : 150 * 1024;
    if (Array.from(candidate).length > limitPoints || new TextEncoder().encode(candidate).length > limitBytes) {
      throw Error('Prompt เกิน 60,000 ตัวอักษร หรือ 160 KiB; ไม่มีการตัดข้อความ');
    }
  }
}

const layouts = [
  'พาดหัวแนวนอนบรรทัดเดียวจัดกึ่งกลางช่วงกลางค่อนบน (ต่ำลงมาจากขอบบนอย่างน้อย 1 ใน 4 ของภาพ) ซ้อนป้ายรองตรงกลางด้านล่าง เว้นเพดานด้านบนและโซนถุงช้อปปิ้งมุมขวาบนโล่ง',
  'ป้ายพาดหัวแถบสีทึบโค้งมนแนวนอนจัดกึ่งกลางภาพ (โซนกลางค่อนบน เว้นระยะห่างจากขอบบนและมุมขวาบนชัดเจน) ตัวอักษรหนาอ่านชัดเต็มตา',
  'พาดหัวตัวหนาขอบ Stroke คมชัดแนวนอนกึ่งกลางช่วงล่างค่อนกลาง (สำหรับภาพที่มีใบหน้าผู้รีวิวด้านบน) เว้นพื้นที่สินค้าและขอบล่างโล่ง',
  'พาดหัวมินิมอลแมกกาซีนแนวนอนบรรทัดเดียวกึ่งกลางภาพ คอนทราสต์สูง เว้นขอบซ้ายขวาอย่างน้อย 15% ไม่ชิดมุมขวาบน',
  'ชุดข้อความกึ่งกลาง 2 ชั้น (พาดหัวหลักตัวใหญ่ 1 บรรทัด + แถบคำเสริมขนาดกลางอ่านง่ายซ้อนติดกันด้านล่าง) ในพื้นที่ว่างเหนือหรือใต้สินค้า',
];
const openingCameras = ['มุมเฉียงระดับสินค้า','มุมระดับสายตา','โคลสอัปจุดใช้งาน','มุมกว้างก่อนขยับ'];
const footwearDetailModes = [
  'HAND_HOLD_ONLY (โหมดไร้ใบหน้า ถือรองเท้าหรือสินค้าดีเทลเล็กด้วยมือระดับอกหรือหน้าตักโดยไม่แสดงใบหน้า โชว์ทรง สายคาด โลโก้ และจี้ชาร์มชัดเต็มพิกเซล)',
  'FEET_CLOSEUP (โคลสอัปช่วงข้อเท้าถึงรองเท้าสวมจริงไร้ใบหน้า เห็นวัสดุและดีเทลคมชัด)',
  'POV_LOOK_DOWN (มุมก้มมองรองเท้าสวมจริงไร้ใบหน้า เห็นรูปทรงและพื้นผิวชัดเจน)',
  'WEAR_FULL_LOOK (นั่ง 3/4 มุมกว้างสมส่วนเห็นครบศีรษะ-ลำตัว-ขา-รองเท้าในเฟรมเดียว)',
] as const;

const noFaceFootwearDetailModes = [
  ...footwearDetailModes.slice(0, 3),
  'HANDS_POV_DEMO (โหมดไร้ใบหน้า เห็นเฉพาะมือจับ/วางคู่สินค้าคมชัดเต็มเฟรม)',
] as const;
export const SHOPEE_SCRIPT_ARCS_13 = [
  'เปิดด้วยคำถามถึงปัญหาหรือความลังเลของคนใช้งานจริง -> พาเช็กดีเทลบนชิ้นจริง -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดด้วยความรู้สึกแรกที่ได้จับและลองสวมหรือถือใช้งานจริง -> โชว์วัสดุกับทรงรอบด้าน -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดจากสถานการณ์เร่งรีบหรือวันทำงานที่ต้องหยิบใช้ประจำ -> ชูจุดช่วยให้คล่องตัวสบายขึ้น -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดแบบซูมให้เห็นผิวสัมผัส ลายตัดเย็บ หรือกลไกเฉพาะชิ้น -> อธิบายความต่างจากงานทั่วไป -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดด้วยไอเดียจับคู่สไตล์การแต่งตัวหรือมุมใช้งานจริงในบ้าน -> ชูความคุ้มค่าที่หยิบใช้ได้บ่อย -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดจากเสียงรีวิวหรือเหตุผลที่หลายคนมองข้ามก่อนตัดสินใจ -> พาดูคำตอบจากงานจริง -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดด้วยจังหวะใช้งานจริงในวันเดินเยอะหรือวันที่ต้องพึ่งความทนทาน -> ย้ำจุดรับแรงและงานประกอบ -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดเล่าแบบเพื่อนสายช่างเลือกที่เช็กความละเอียดก่อนสั่ง -> ชี้ให้เห็นจุดที่ทำถึงเกินราคา -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดด้วยผลลัพธ์ลุคโดยรวมเมื่อลองเทียบกับของเดิมที่เคยมี -> เจาะจุดเด่นเฉพาะตัวสินค้า -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดแบบทดลองมุมใช้งานจริงหน้ากล้องให้ดูความยืดหยุ่นและความสมดุล -> สรุปโอกาสใช้งานที่ลงตัว -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดจากโมเมนต์แกะกล่องแล้วสะดุดตากับสีสันหรืออะไหล่ตกแต่ง -> เชื่อมเข้าฟีลตอนใช้งานจริง -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดเจาะกลุ่มคนที่กำลังมองหาของใช้คู่ใจประจำวัน -> ชูจุดแข็งเรื่องน้ำหนักเบาและเก็บงานเรียบร้อย -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
  'เปิดชวนเปรียบเทียบจุดเล็กน้อยที่เปลี่ยนความรู้สึกตอนใช้งานได้ชัดเจน -> สรุปเหตุผลที่หยิบใช้ซ้ำทุกสัปดาห์ -> ปิดจบตามสำนวนถุงส้มที่กำหนด',
] as const;
export const SHOPEE_SPOKEN_CTAS_11 = [
  'แวะเลือกสีที่ชอบในถุงส้มมุมซ้ายล่างได้เลยนะ',
  'เช็กแบบและไซซ์ที่มีตอนนี้ได้ที่ถุงส้มซ้ายล่างเลย',
  'กดดูตัวเลือกทั้งหมดที่ถุงส้มมุมซ้ายล่างก่อนนะ',
  'ใครเล็งโทนนี้ไว้กดดูรายละเอียดที่ถุงส้มซ้ายล่างได้เลย',
  'ปักหมุดถุงส้มมุมซ้ายล่างไว้ให้เลือกสีสะดวกแล้วนะ',
  'ลองจิ้มดูสต็อกล่าสุดในถุงส้มมุมซ้ายล่างได้เลย',
  'ดูรูปครบทุกมุมกับขนาดที่มีในถุงส้มซ้ายล่างนะ',
  'ถ้าชอบสไตล์นี้แวะกดเช็กในถุงส้มมุมซ้ายล่างดูได้',
  'มีครบหลายเฉดให้เทียบกันในถุงส้มมุมซ้ายล่างเลยนะ',
  'กดเข้าถุงส้มซ้ายล่างไปดูไซซ์ที่ตรงใจได้เลย',
  'ทิ้งพิกัดไว้ในถุงส้มมุมซ้ายล่างแล้วลองกดดูนะ',
] as const;
const fxDirectiveManagedKeys = new Set([
  'studio_mode',
  'color_palette',
  'cover_fx_headline',
  'cover_fx_badge',
  'video_graphic_fx',
  'video_fx_preset',
  'video_graphic_density',
  'video_scene_text',
  'video_fx_shimmer',
  'video_fx_doodles',
  'video_fx_stickers',
  'voice_pace_polish',
]);

export interface ShopeePromptInputOptions {
  revision?: number;
  requireNoFace?: boolean;
}

export function shopeePromptInputs(studio: ShopeePromptStudio, productName: string, index: number, options?: ShopeePromptInputOptions) {
  const coverCfg = resolveShopeeCoverConfig(studio.styles, undefined, undefined, undefined, undefined, productName);
  const selected = fields.flatMap(f => {
    if (fxDirectiveManagedKeys.has(f.key)) return [];
    if (f.key === 'price_badge_mode' && (coverCfg.skip || coverCfg.cleanPhotoOnly)) return [];
    const value = studio.styles[f.key];
    const option = value && value !== 'auto' ? f.options.find(o => o.value === value) : undefined;
    return option ? [f.label + ' — ' + (value === 'custom' ? studio.styles.custom_scene?.trim() : option.label)] : [];
  });
  const revOffset = Math.max(0, (options?.revision ?? 1) - 1);
  const rotIndex = index + revOffset;
  const requireNoFace = !!options?.requireNoFace && studio.styles.presence_mode !== 'presenter';
  if (requireNoFace) {
    selected.push('โหมดไร้ใบหน้าสำหรับงานลองใหม่ (NO-FACE RETRY): งานก่อนหน้าไม่ผ่านหรือถูกปฏิเสธใบหน้า ห้ามเลือก WEAR_FULL_LOOK หรือ PRESENTER_DEMO และห้ามแสดงใบหน้าคนจริงในเฟรม ให้ใช้ HAND_HOLD_ONLY / FEET_CLOSEUP / POV_LOOK_DOWN / HANDS_POV_DEMO / PRODUCT_ONLY เท่านั้น');
  }
  const seed = buildVariationSeed(productName, rotIndex);
  const position = (hashString(productName) % 1000) + rotIndex;
  const step4 = Math.abs(position + Math.floor(rotIndex / 6)) % 4;
  const arcIdx = Math.abs(hashString('arc:' + productName) + rotIndex * 5) % SHOPEE_SCRIPT_ARCS_13.length;
  const ctaIdx = Math.abs(hashString('cta:' + productName) + rotIndex * 3) % SHOPEE_SPOKEN_CTAS_11.length;
  const autoFraming = (!studio.styles.presence_mode || studio.styles.presence_mode === 'auto')
    && (!studio.styles.demo_action || studio.styles.demo_action === 'auto');
  const framingPool = requireNoFace ? noFaceFootwearDetailModes : footwearDetailModes;
  const variation = studio.styles.anti_repeat === 'fixed' ? 'ใช้ทิศทางคงที่ตามตัวเลือก' :
    JSON.stringify({
      ...seed,
      openingCamera:openingCameras[step4],
      coverLayout:layouts[Math.abs(position + Math.floor(rotIndex / 5)) % layouts.length],
      scriptArc:SHOPEE_SCRIPT_ARCS_13[arcIdx],
      spokenCta:SHOPEE_SPOKEN_CTAS_11[ctaIdx],
      ...(autoFraming || requireNoFace ? {footwearOrDetailFraming:framingPool[step4]} : {}),
    })
      .replace(/ตะกร้า(?:สินค้า)?|ลิงก์แนบ|ลิงก์/gu,'ถุงส้มมุมซ้ายล่าง')
      .replace(/ชี้เป้า/gu,'แนะนำ')
      .replace(/ๆ/gu,'');
  return {PRODUCT_NAME:JSON.stringify(productName),USER_DIRECTIVES:selected.join('\n'),VARIATION_SEED:variation,CUSTOM_NOTE:studio.customNote.trim()};
}

const productionRules = 'ผลิตสำหรับ Shopee Video 9:16 เท่านั้น ยึดภาพ PRODUCT_REFERENCE เป็นหลักฐานรูปลักษณ์และโลโก้จริงบนตัวสินค้า 100% ห้ามแต่งราคา ดัดแปลงโลโก้เดิม หรืออ้างสรรพคุณเกินจริง';
const planningSafetyGuard = 'กติกาโครงสร้างภาพและฟุตเทจบังคับ: ภาพหน้าปกต้องบรรยายเชิงบวกเป็น Single continuous full-frame smartphone lens shot มุมกล้องเดียวต่อเนื่องตามสัดส่วนมนุษย์จริง 100% จัดวางตัวสินค้าช่วงกลางภาพ 38%–76% เว้นพื้นด้านล่างอย่างน้อย 18% ไม่ให้ตาราง 3:4 ตัดปลายรองเท้า เว้นเพดานบนสุด 25% ขอบล่าง 18% ขอบซ้ายขวา 15% โซนถุงช้อปปิ้งมุมขวาบน และมุมซ้ายล่างตัวเลขยอดวิวโล่งสะอาด 100% วางพาดหัวแนวนอนตรง 0° จัดกึ่งกลางซ้อนป้ายรองตรงกลางไม่เอียงไม่ทับหน้าหรือสินค้า · ห้ามบรรยายหน้าตาหรือโลโก้สินค้าซ้ำยาวๆ ให้ยึดสินค้าคู่เอกจาก PRODUCT_REFERENCE ตรงต้นฉบับ 100% โดยไม่ดึงลายน้ำร้านจากฉากหลัง · โหมดเห็นผู้รีวิวใช้ชุดบน-ล่างสีตัดสินค้า ส่วน FEET_CLOSEUP/POV_LOOK_DOWN ระบุเฉพาะปลายขากางเกง/กระโปรง ข้อเท้า และรองเท้า ห้ามใส่เสื้อ/คาง/ผม · คงโลโก้จริงบนตัวสินค้า 100% และสินค้าอยู่ในเฟรมตลอด 0.0–10.0s';
const coverSafetyGuard = 'กติกาปกบังคับ: Single continuous full-frame smartphone lens shot มุมกล้องเดียวต่อเนื่องเต็มเฟรมตามสัดส่วนมนุษย์จริง 100% (โหมดเห็นผู้รีวิวใส่ชุดบน-ล่างครบสีตัดสินค้า; โหมด FEET_CLOSEUP/POV_LOOK_DOWN เห็นเฉพาะปลายขากางเกง/กระโปรง ข้อเท้า และรองเท้า ห้ามมีเสื้อ คาง หรือเส้นผม) ในฉากสะอาดโปร่งโล่งมินิมอล; ยึดสินค้าคู่เอกและคงโลโก้จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% โดยไม่นำลายน้ำร้านในฉากหลังมาสกรีนซ้ำ; จัดตัวสินค้าอยู่กลางภาพ 38%–76% เหลือพื้นด้านล่างใต้สินค้า/พื้นรองเท้าอย่างน้อย 18% และจัดพาดหัวแนวนอนตรง 0° กึ่งกลางภาพเว้นเพดานด้านบนสุด 25% ขอบล่าง 18% ขอบซ้ายขวา 15% โซนถุงช้อปปิ้งมุมขวาบน และมุมซ้ายล่างตัวเลขยอดวิวโล่ง 100% ไม่ทับใบหน้าหรือสินค้า';

export function renderShopeeTurn(studio: ShopeePromptStudio, turn: Turn, values: Record<string,string>): string {
  const budget = resolveShopeeSpeechBudget(studio.styles);
  const fxCfg = resolveShopeeCreativeFxConfig(studio.styles);
  const coverCfg = resolveShopeeCoverConfig(studio.styles);
  const autoVoiceDirective = !studio.styles.voice_delivery || studio.styles.voice_delivery === 'auto'
    ? 'รูปแบบเสียงอัตโนมัติ (Smart Creator Voiceover) — สำหรับหมวดรองเท้า (FASHION_FOOTWEAR) หรือโหมดมุมกว้างเต็มตัว (WEAR_FULL_LOOK) ให้ใช้เสียงพากย์ครีเอเตอร์ทับภาพ (Creator Voiceover โดยกรณีเห็นผู้รีวิวให้ปิดปากยิ้มธรรมชาติ ไม่ขยับปากพูด Lip-sync และกรณีโหมดไร้ใบหน้าใช้เสียงบรรยายนอกจอไร้ใบหน้า ห้ามกล่าวถึงปากหรือรอยยิ้มในเฟรม) เพื่อป้องกันกล้องตัดซูมครึ่งตัวบนช่วง 06.0–09.0s จนรองเท้าหรือสินค้าหลุดเฟรม'
    : '';
  const autoFootwearFramingDirective = (!studio.styles.presence_mode || studio.styles.presence_mode === 'auto')
    && (!studio.styles.demo_action || studio.styles.demo_action === 'auto')
    ? 'โหมดนำเสนออัตโนมัติสำหรับรองเท้าและสินค้าดีเทลเล็ก — ไม่ยึดติดแค่ WEAR_FULL_LOOK เพียงโหมดเดียว ให้กระจายเลือก HAND_HOLD_ONLY, FEET_CLOSEUP หรือ POV_LOOK_DOWN ควบคู่กับ WEAR_FULL_LOOK ตาม VARIATION_SEED เพื่อให้เห็นทรง สายคาด โลโก้ และจี้ชาร์มคมชัดเต็มพิกเซล'
    : '';
  const colorDirective = coverCfg.colorPalette.mode === 'auto'
    ? 'คู่สีหน้าปก & กราฟิก — วิเคราะห์สีหลักของสินค้าและแสงฉากจากภาพ PRODUCT_REFERENCE เพื่อเลือกจาก C1 warm_ivory | C2 espresso_cream | C3 berry_soft | C4 sage_fresh | C5 cyber_slate | C6 contrast_lock (Contrast >= 4.5:1; สินค้าสีขาว/ครีมใช้ C2 espresso_cream ห้ามใช้ตัวอักษรขาวจมพื้นขาว และสงวนสีส้ม #EE4D2D ไว้เฉพาะบริบทถุงส้ม)'
    : `คู่สีหน้าปก & กราฟิก (ผู้ใช้ล็อกไว้) — ใช้ ${coverCfg.colorPalette.resolvedMeta.promptDirective}`;
  const scriptDiversityDirective = studio.styles.anti_repeat !== 'fixed'
    ? 'ความหลากหลายของบทพูดและคำต้องห้ามซ้ำซาก — เดินเรื่องตาม VARIATION_SEED.scriptArc และปิดท้ายตาม VARIATION_SEED.spokenCta เท่านั้น ห้ามใช้คำโหลติดปากอย่าง "ขาเรียว", "ขับขาเรียว", "ขาเรียวทันตา", "พื้นนุ่ม โปร่งสบาย", "นุ่มเด้ง สบายเท้า"'
      + (studio.styles.hook_angle === 'shopper_warning' ? '' : ', "หยุดก่อน", "หยุดเลื่อนก่อน"')
      + ' หรือคำซ้ำเทียมอย่าง "นุ่มนุ่ม" / "ชัดชัด" เป็นค่าเริ่มต้น'
    : '';
  const planningDirectives = [
    values.USER_DIRECTIVES,
    autoVoiceDirective,
    autoFootwearFramingDirective,
    scriptDiversityDirective,
    `งบบทพูดและจังหวะเสียง — ความยาวเป้าหมาย ${budget.targetMin}–${budget.targetMax} พยางค์ แบ่ง ${budget.minPhrases}–${budget.maxPhrases} วลี จังหวะ${budget.paceLabel} (${budget.lengthLabel})`,
    `ทิศทางอารมณ์เสียงพูด — ${budget.emotionHint}`,
    coverCfg.planningDirective,
    colorDirective,
    fxCfg.planningDirective,
  ].filter(Boolean).join('\n');
  const turnValues = turn === 'planning' ? {...values, USER_DIRECTIVES: planningDirectives} : values;
  const body = studio.templates[turn].replace(variablePattern, (_, key: string) => turnValues[key] ?? '');
  if (turn === 'cover' && studio.styles.cover_richness === 'skip') return '';
  const rules = turn === 'planning'
    ? 'ค่าเริ่มต้นคือปกกราฟิกในกรอบ 3:4 เฟรมแรกสัดส่วนสมจริงแบบ Single-Pass คงโลโก้จริงบนสินค้าคู่เอกตาม PRODUCT_REFERENCE 100% วางแผน cover_plan และ creative_fx_plan เฉพาะตัวที่เปิดและตั้งตัวที่ปิดเป็น null/[] และไม่พูดหรือติดป้ายราคา เว้นแต่เลือกตัวเลือกอื่น. ใช้ค่าจากแผงตั้งค่าก่อนคำสั่งเสริม'
    : turn === 'cover' ? 'ส่งเฉพาะรูปปกใหม่แนวตั้ง 9:16 หนึ่งภาพ (PNG หรือ JPEG) โดยคงรูปลักษณ์และโลโก้จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100%'
    : 'สร้าง Internal First Frame 9:16 สัดส่วนสมจริงเพียงครั้งเดียวโดยไม่ครอปขยายแก้ซ้ำ แล้วส่งเฉพาะวิดีโอ 9:16 ต่อเนื่อง ~10 วินาทีที่เห็นสินค้าอยู่ในเฟรม 100% พร้อมลูกเล่นเฉพาะที่เปิดใน STEP B และเสียงไทยสะอาดชัดไร้เสียงถอนหายใจ/หัวเราะท้ายคลิป';
  const guard = turn === 'planning'
    ? (!body.includes('Single continuous full-frame smartphone lens shot') ? '\n' + planningSafetyGuard : '')
    : turn === 'cover'
      ? (!body.includes('Single continuous full-frame smartphone lens shot') ? '\n' + coverSafetyGuard : '')
      : '';
  return body + '\n\n' + productionRules + '\n' + rules + guard;
}

export function previewShopeePrompts(studio: ShopeePromptStudio, productName: string): Record<Turn, string> {
  const inputs = shopeePromptInputs(studio,productName,1);
  const fxCfg = resolveShopeeCreativeFxConfig(studio.styles, undefined, undefined, undefined, undefined, productName);
  const coverCfg = resolveShopeeCoverConfig(studio.styles, undefined, undefined, undefined, undefined, productName);
  const paletteLabel = `${coverCfg.colorPalette.resolvedMeta.code} (${coverCfg.colorPalette.resolvedMeta.title})`;
  const sampleFxLine = fxCfg.enabled
    ? `[คำสั่งวิดีโอ 3 จังหวะ + ลูกเล่น Meta AI โหมด "${fxCfg.presetMeta.title}" · คู่สี ${paletteLabel} (${fxCfg.densityLabel}) ใน Shopee Video Feed Safe Slots + เสียงพูดไทยจากผลการวางแผน]`
    : '[คำสั่งวิดีโอสมาร์ตโฟนคลีนธรรมชาติ (Clean Raw UGC — คงโลโก้ ลวดลาย และตัวอักษรที่มีอยู่จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% เพียงแต่ไม่เพิ่มป้ายซับไตเติลลอยทับฉาก) + เสียงพูดไทยจากผลการวางแผน]';
  return {
    planning:renderShopeeTurn(studio,'planning',inputs),
    cover:renderShopeeTurn(studio,'cover',{...inputs,COVER_PROMPT_FROM_JSON:`[คำสั่งสร้างปก 9:16 กรอบปลอดภัย 3:4 · ${coverCfg.summaryTitle} · คู่สี ${paletteLabel} · ยึด PRODUCT_REFERENCE 100% จากผลการวางแผน]`}),
    video:renderShopeeTurn(studio,'video',{
      ...inputs,
      FIRST_FRAME_PROMPT_FROM_JSON:'[คำสั่งเฟรมแรกตั้งต้น 0.0s ยึดรูปลักษณ์และคงโลโก้จริงบนตัวสินค้าตาม PRODUCT_REFERENCE 100% โดยไม่เพิ่มป้ายซับไตเติลลอยทับเฟรมแรก]',
      VIDEO_PROMPT_FROM_JSON:sampleFxLine,
    }),
  };
}
