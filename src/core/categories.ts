import { z } from 'zod';

export const PROMPT_CATEGORIES = [
  'FASHION_FOOTWEAR',
  'FASHION_APPAREL_BAGS',
  'BEAUTY_CARE',
  'GADGET_TECH',
  'HOME_LIVING',
  'FOOD_CONSUMABLE',
  'GENERAL',
] as const;

export type PromptCategory = (typeof PROMPT_CATEGORIES)[number];
export type PromptCategorySource = 'manual' | 'shopee_catid' | 'keyword' | 'store_default' | 'fallback';

export const promptCategorySchema = z.enum(PROMPT_CATEGORIES);

export interface PromptCategoryMeta {
  readonly id: PromptCategory;
  readonly label: string;
  readonly shortLabel: string;
  readonly icon: 'footwear' | 'apparel' | 'beauty' | 'gadget' | 'home' | 'food' | 'general';
}

export const PROMPT_CATEGORY_META: readonly PromptCategoryMeta[] = [
  { id: 'FASHION_FOOTWEAR', label: 'รองเท้า', shortLabel: 'รองเท้า', icon: 'footwear' },
  { id: 'FASHION_APPAREL_BAGS', label: 'เสื้อผ้า / กระเป๋า / แฟชั่น', shortLabel: 'เสื้อผ้า/กระเป๋า', icon: 'apparel' },
  { id: 'BEAUTY_CARE', label: 'บิวตี้ / สกินแคร์', shortLabel: 'บิวตี้', icon: 'beauty' },
  { id: 'GADGET_TECH', label: 'แกดเจ็ต / ไอที', shortLabel: 'แกดเจ็ต', icon: 'gadget' },
  { id: 'HOME_LIVING', label: 'ของใช้ / แต่งบ้าน', shortLabel: 'ของใช้บ้าน', icon: 'home' },
  { id: 'FOOD_CONSUMABLE', label: 'อาหาร / เครื่องดื่ม', shortLabel: 'อาหาร', icon: 'food' },
  { id: 'GENERAL', label: 'ทั่วไป', shortLabel: 'ทั่วไป', icon: 'general' },
] as const;

export const PROMPT_CATEGORY_MAP = Object.fromEntries(
  PROMPT_CATEGORY_META.map(m => [m.id, m]),
) as Record<PromptCategory, PromptCategoryMeta>;

export function isPromptCategory(value: unknown): value is PromptCategory {
  return typeof value === 'string' && Object.hasOwn(PROMPT_CATEGORY_MAP, value);
}

export function normalizePromptCategory(value: string | null | undefined): PromptCategory | null {
  if (!value) return null;
  const upper = value.trim().toUpperCase();
  return isPromptCategory(upper) ? upper : null;
}

// Known Shopee Thailand L1/L2 numeric category IDs mapped to canonical V2 prompt categories.
const SHOPEE_CATID_MAP: Readonly<Record<string, PromptCategory>> = {
  // Footwear (Women Shoes / Men Shoes)
  '100533': 'FASHION_FOOTWEAR',
  '100534': 'FASHION_FOOTWEAR',
  '100557': 'FASHION_FOOTWEAR',
  '100558': 'FASHION_FOOTWEAR',
  '100559': 'FASHION_FOOTWEAR',
  '100560': 'FASHION_FOOTWEAR',
  '100561': 'FASHION_FOOTWEAR',
  '100562': 'FASHION_FOOTWEAR',
  '100563': 'FASHION_FOOTWEAR',
  '100564': 'FASHION_FOOTWEAR',
  // Apparel, Bags & Fashion Accessories
  '100017': 'FASHION_APPAREL_BAGS',
  '100011': 'FASHION_APPAREL_BAGS',
  '100009': 'FASHION_APPAREL_BAGS',
  '100535': 'FASHION_APPAREL_BAGS',
  '100536': 'FASHION_APPAREL_BAGS',
  '100631': 'FASHION_APPAREL_BAGS',
  '100632': 'FASHION_APPAREL_BAGS',
  // Beauty & Personal Care
  '100630': 'BEAUTY_CARE',
  '100665': 'BEAUTY_CARE',
  '100666': 'BEAUTY_CARE',
  '100667': 'BEAUTY_CARE',
  '100668': 'BEAUTY_CARE',
  // Mobile, Gadgets, Computers, Audio & Cameras
  '100013': 'GADGET_TECH',
  '100010': 'GADGET_TECH',
  '100532': 'GADGET_TECH',
  '100644': 'GADGET_TECH',
  '100635': 'GADGET_TECH',
  // Home, Kitchen & Living
  '100636': 'HOME_LIVING',
  '100637': 'HOME_LIVING',
  '100638': 'HOME_LIVING',
  // Food, Snacks & Beverages
  '100629': 'FOOD_CONSUMABLE',
  '100656': 'FOOD_CONSUMABLE',
};

// Specific non-footwear item keywords evaluated BEFORE generic footwear keywords so items like
// "กระเป๋าใส่รองเท้า", "ตัวติดรองเท้า Jibbitz", "สเปรย์กันน้ำรองเท้า", "HAVAIANAS Mini Bag",
// "ถุงเท้า", and "หมวก" inside footwear shops never misclassify as FASHION_FOOTWEAR.
const NON_FOOTWEAR_ACCESSORY_PATTERNS: ReadonlyArray<{ category: PromptCategory; pattern: RegExp }> = [
  {
    category: 'FASHION_APPAREL_BAGS',
    pattern: /(?:กระเป๋า(?:ใส่รองเท้า|สะพาย|เป้|ผ้า|ถือ|สตางค์|คาดเอว|ตังค์|โท้ท)?|ถุงผ้า|ถุงเท้า|หมวก(?:แก๊ป|บักเก็ต|ไหมพรม)?|ตัวติดรองเท้า|จี้ติดรองเท้า|พวงกุญแจ|เข็มขัด|แว่นตา|แว่นกันแดด|ผ้าพันคอ|เสื้อ(?:ยืด|เชิ้ต|คลุม|ฮู้ด|กล้าม|ครอป|แขนยาว|กันหนาว)?|กางเกง(?:ยีนส์|ขาสั้น|ขายาว|วอร์ม)?|เดรส|กระโปรง|ชุดเซ็ต|ชุดนอน|\b(?:mini\s*bag|tote\s*bag|crossbody|shoulder\s*bag|backpack|handbag|pouch|wallet|purse|bag|socks?|cap|hat|beanie|bucket\s*hat|jibbitz|shoe\s*charms?|charms?|keychain|belt|sunglasses|t-?shirt|shirt|hoodie|jacket|sweater|dress|skirt|pants|jeans|shorts|apparel|clothing)\b)/iu,
  },
  {
    category: 'HOME_LIVING',
    pattern: /(?:น้ำยา(?:เช็ด|ซัก|ทำความสะอาด|เคลือบ)รองเท้า|สเปรย์(?:กันน้ำ|ดับกลิ่น|ทำความสะอาด)|โฟม(?:เช็ด|ทำความสะอาด)รองเท้า|แปรงขัดรองเท้า|กล่อง(?:ใส่รองเท้า|เก็บของ|จัดระเบียบ)|ที่ดันทรงรองเท้า|แผ่นรอง(?:ส้น|เท้า|รองเท้า)|เชือกรองเท้า|ชั้นวางรองเท้า|\b(?:shoe\s*(?:cleaner|spray|foam|brush|box|rack|tree|care|lace|laces)|waterproof\s*spray|insole|deodorizer)\b)/iu,
  },
];

const GENERAL_KEYWORD_PATTERNS: ReadonlyArray<{ category: PromptCategory; pattern: RegExp }> = [
  {
    category: 'BEAUTY_CARE',
    pattern: /(?:สกินแคร์|เซรั่ม|ครีม(?:บำรุง|กันแดด|ทาหน้า|ทามือ|อาบน้ำ)?|กันแดด|โลชั่น|ลิป(?:สติก|กลอส|บาล์ม|ทินท์)?|มาสคาร่า|อายไลเนอร์|บลัชออน|รองพื้น|คุชชั่น|แป้งพัฟ|คลีนซิ่ง|โฟมล้างหน้า|โทนเนอร์|มาส์กหน้า|น้ำหอม|แชมพู|ครีมนวด|ทรีทเม้นท์|เครื่องสำอาง|\b(?:skincare|serum|sunscreen|spf\d+|lotion|cream|cleanser|toner|moisturizer|lip\s*(?:stick|gloss|balm|tint)|cushion|foundation|blush|mascara|eyeliner|perfume|shampoo|conditioner|makeup|cosmetic|beauty)\b)/iu,
  },
  {
    category: 'GADGET_TECH',
    pattern: /(?:หูฟัง|ลำโพง|พาวเวอร์แบงค์|สายชาร์จ|หัวชาร์จ|อะแดปเตอร์|คีย์บอร์ด|เมาส์|สมาร์ทวอทช์|นาฬิกาอัจฉริยะ|เคส(?:มือถือ|ไอโฟน|ไอแพด)|ฟิล์มกระจก|ขาตั้ง(?:มือถือ|กล้อง)|ไมโครโฟน|ไฟวงแหวน|กล้อง(?:วงจรปิด|ดิจิตอล)|พัดลมพกพา|เครื่องฟอกอากาศ|\b(?:earbuds?|headphone|bluetooth|speaker|power\s*bank|charger|cable|usb-?c|keyboard|mouse|smartwatch|phone\s*case|tripod|microphone|webcam|gadget|tech|electronic|wireless|anker|baseus|ugreen)\b)/iu,
  },
  {
    category: 'FOOD_CONSUMABLE',
    pattern: /(?:ขนม|ของกิน|อาหาร|เครื่องดื่ม|กาแฟ|ชาเขียว|มัทฉะ|โกโก้|นมผง|เวย์โปรตีน|คอลลาเจน|วิตามิน|อาหารเสริม|ซอส|น้ำพริก|น้ำจิ้ม|บะหมี่|มาม่า|ถั่ว|อัลมอนด์|ช็อกโกแลต|คุกกี้|ผลไม้อบแห้ง|\b(?:snack|coffee|matcha|tea|cocoa|protein|whey|collagen|vitamin|supplement|chocolate|cookie|candy|sauce|noodle|food|drink|beverage)\b)/iu,
  },
  {
    category: 'HOME_LIVING',
    pattern: /(?:หมอน|ผ้าห่ม|ผ้าปูที่นอน|ผ้าเช็ดตัว|แก้วน้ำ|กระติกน้ำ|ขวดน้ำ|กล่องข้าว|กระทะ|หม้อทอด|เครื่องปั่น|โคมไฟ|พรม|ผ้าม่าน|ไม้แขวนเสื้อ|ชั้นวางของ|ตะกร้าผ้า|ถังขยะ|น้ำยาซักผ้า|น้ำยาปรับผ้านุ่ม|เทียนหอม|ก้านไม้หอม|\b(?:pillow|blanket|bedsheet|towel|tumbler|thermos|bottle|lunch\s*box|frying\s*pan|air\s*fryer|blender|lamp|rug|curtain|storage\s*box|organizer|hanger|diffuser|candle|kitchen|home\s*decor)\b)/iu,
  },
  {
    category: 'FASHION_FOOTWEAR',
    pattern: /(?:รองเท้า|แตะ|ผ้าใบ|คัทชู|ส้นสูง|ส้นตึก|ส้นเตี้ย|บูท|โลฟเฟอร์|รัดส้น|หัวโต|ลำลอง|เปิดส้น|สวม|\b(?:sandals?|slippers?|slides?|sneakers?|shoes?|boots?|loafers?|clogs?|heels?|flats?|mules?|flip[- ]?flops?|espadrilles?|footwear)\b)/iu,
  },
  {
    category: 'FASHION_APPAREL_BAGS',
    pattern: /(?:แฟชั่น|เครื่องแต่งกาย|เครื่องประดับ|สร้อย|แหวน|ต่างหู|กำไล|นาฬิกาข้อมือ|กระเป๋า|เสื้อผ้า|\b(?:fashion|apparel|accessory|accessories|jewelry|necklace|bracelet|earrings?|watch)\b)/iu,
  },
];

function matchPathText(categoryPath: string[] | null | undefined): PromptCategory | null {
  if (!categoryPath || categoryPath.length === 0) return null;
  const joined = categoryPath.join(' / ');
  if (/(?:รองเท้า|\bshoes?\b|\bfootwear\b)/iu.test(joined)) return 'FASHION_FOOTWEAR';
  if (/(?:กระเป๋า|เสื้อผ้า|แฟชั่น|\bbags?\b|\bapparel\b|\bclothing\b|\baccessories\b|\bfashion\b)/iu.test(joined)) return 'FASHION_APPAREL_BAGS';
  if (/(?:ความงาม|สกินแคร์|เครื่องสำอาง|\bbeauty\b|\bpersonal\s*care\b|\bskincare\b)/iu.test(joined)) return 'BEAUTY_CARE';
  if (/(?:มือถือ|คอมพิวเตอร์|อิเล็กทรอนิกส์|กล้อง|แกดเจ็ต|\bmobile\b|\bgadgets?\b|\bcomputers?\b|\belectronics?\b|\baudio\b)/iu.test(joined)) return 'GADGET_TECH';
  if (/(?:บ้าน|เครื่องใช้ในบ้าน|ห้องครัว|\bhome\b|\bliving\b|\bkitchen\b|\bappliances?\b)/iu.test(joined)) return 'HOME_LIVING';
  if (/(?:อาหาร|เครื่องดื่ม|ขนม|\bfood\b|\bbeverages?\b|\bgrocer)/iu.test(joined)) return 'FOOD_CONSUMABLE';
  return null;
}

export interface CategoryClassificationInput {
  title?: string | null | undefined;
  shopeeCatId?: string | null | undefined;
  categoryPath?: string[] | null | undefined;
  storeDefaultCategory?: string | null | undefined;
  manualCategory?: string | null | undefined;
}

export interface CategoryClassificationResult {
  category: PromptCategory;
  source: PromptCategorySource;
  label: string;
}

/**
 * Precedence: Manual Product Override > Specific Non-Footwear Title Guard > Shopee CatID / Path > Title Keyword > Store Default > GENERAL.
 */
export function classifyProductCategory(input: CategoryClassificationInput): CategoryClassificationResult {
  const manual = normalizePromptCategory(input.manualCategory);
  if (manual) {
    return { category: manual, source: 'manual', label: PROMPT_CATEGORY_MAP[manual].label };
  }

  const title = (input.title ?? '').trim();

  // 1. Specific non-footwear items (bags, socks, hats, charms, shoe care) override broad footwear shop/category tags.
  if (title) {
    for (const rule of NON_FOOTWEAR_ACCESSORY_PATTERNS) {
      if (rule.pattern.test(title)) {
        return { category: rule.category, source: 'keyword', label: PROMPT_CATEGORY_MAP[rule.category].label };
      }
    }
  }

  // 2. Shopee numeric category ID or category breadcrumb path.
  const catId = input.shopeeCatId ? String(input.shopeeCatId).trim() : '';
  const fromCatId = catId ? SHOPEE_CATID_MAP[catId] ?? null : null;
  const fromPath = fromCatId ?? matchPathText(input.categoryPath);
  if (fromPath) {
    return { category: fromPath, source: 'shopee_catid', label: PROMPT_CATEGORY_MAP[fromPath].label };
  }

  // 3. Title keyword classification across all 6 domain categories.
  if (title) {
    for (const rule of GENERAL_KEYWORD_PATTERNS) {
      if (rule.pattern.test(title)) {
        return { category: rule.category, source: 'keyword', label: PROMPT_CATEGORY_MAP[rule.category].label };
      }
    }
  }

  // 4. Store default prompt category.
  const storeDefault = normalizePromptCategory(input.storeDefaultCategory);
  if (storeDefault) {
    return { category: storeDefault, source: 'store_default', label: PROMPT_CATEGORY_MAP[storeDefault].label };
  }

  // 5. Safe fallback.
  return { category: 'GENERAL', source: 'fallback', label: PROMPT_CATEGORY_MAP.GENERAL.label };
}
