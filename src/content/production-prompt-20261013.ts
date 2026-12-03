import { STYLE_MARKER } from './prompt-style-config.js';
import { isShopeePromptStudio } from './shopee-prompt-studio.js';
export const PRODUCT_NAME_SLOT = '{product_name_from_system}' as const;

export const PRODUCT_ARCHETYPES = [
  'FOOTWEAR',
  'APPAREL',
  'BAGS_ACCESSORIES',
  'BEAUTY_PERSONAL_CARE',
  'HOME_KITCHEN_CLEANING',
  'GADGET_IT_TOOLS',
  'SPORTS_OUTDOOR_CAMP',
  'CONSUMABLES_HEALTH_PET_KIDS',
  'LARGE_INSITU_AUTO',
  'STATIONERY_FLAT_MISC',
] as const;

export type ProductArchetype = (typeof PRODUCT_ARCHETYPES)[number];
export type PresentationMode = 'presenter' | 'hands_pov';

export interface AutopilotPromptSettings {
  hookOverlay: boolean;
}

export const DEFAULT_AUTOPILOT_SETTINGS: AutopilotPromptSettings = {
  hookOverlay: true,
};

export interface AutopilotChannelVariant {
  channelSlot: 1 | 2 | 3;
  presentationMode: PresentationMode;
  location: string;
  outfit: string;
  cameraFraming: string;
  singleAction: string;
  speechTh: string;
  hookTextTh: string;
  caption: string;
}

export interface AutopilotProductPlan {
  version: 1 | 2;
  sourceRequestId?: string;
  conflict: boolean;
  conflictReason: string | null;
  archetype: ProductArchetype;
  kidsFootwear: boolean;
  visualFacts: string[];
  variants: [AutopilotChannelVariant, ...AutopilotChannelVariant[]];
}

export const SHARED_PRODUCTION_PROMPT = `# ROLE: Full-Auto Shopee Video UGC Planner & Smartphone Video Generator (All Categories)
สร้างวิดีโอรีวิวสินค้าจริงแนวตั้ง 9:16 ความยาว 10 วินาที แบบครีเอเตอร์ไทยถ่ายด้วยสมาร์ตโฟนจริง (2-Turn Planner -> Video Pipeline) รองรับสินค้าทุกหมวดหมู่โดยอัตโนมัติ

## INPUT
AUTOPILOT_WORKFLOW: 2-TURN_PLANNER_VIDEO_V1
PRODUCT_NAME: {product_name_from_system}
JOB_INDEX: {job_index_from_system}
HOOK_OVERLAY: ON
- CHARACTER_REFERENCE: ภาพแนบที่ 1 (ใช้อ้างอิงตัวตนครีเอเตอร์ประจำช่อง หรือโทนผิวมือและแขนเสื้อในโหมด Hands-On POV)
- PRODUCT_REFERENCE: ภาพแนบที่ 2 (สินค้าจริงที่ต้องคงรูปทรง สี ลวดลาย โลโก้ สัดส่วน และรายละเอียดตามภาพต้นฉบับ 100%)

## 1) VISUAL GROUNDING & CONFLICT GATE
- ตรวจสอบ PRODUCT_NAME เทียบกับภาพสินค้าจริงก่อนเสมอ คำโฆษณาของผู้ขายในชื่อสินค้าไม่ใช่ข้อเท็จจริงที่ยืนยันแล้ว ห้ามนำคำอวดอ้าง ราคา ส่วนลด หรือคุณสมบัติที่มองไม่เห็นในภาพมาพูดหรือเขียนเอง
- หากชื่อสินค้ากับภาพสินค้าเป็นสินค้าคนละประเภทอย่างชัดเจน (เช่น ชื่อเป็นกระทะแต่ภาพเป็นรองเท้าแตะ) ให้หยุดสร้างวิดีโอและตอบเฉพาะ:
[INPUT_CONFLICT]อธิบายความขัดแย้งสั้น กระชับ ชัดเจน[/INPUT_CONFLICT]

## 2) 10 UNIVERSAL PRODUCT ARCHETYPES & AUTO PRESENTATION SWITCH
จำแนกสินค้าจากภาพจริงเข้าสู่ 1 ใน 10 หมวดหมู่ และเลือกโหมดการนำเสนออัตโนมัติตามธรรมชาติของสินค้า:
1. FOOTWEAR (รองเท้าผู้ใหญ่/รองเท้าเด็ก) -> โหมด presenter: รองเท้าผู้ใหญ่สวมใส่เดินหรือยืนมุมเฉียง 3/4 เห็นทรงชัด ห้ามยกพื้นรองเท้าตั้งฉากอัดหน้าเลนส์; กรณีรองเท้าเด็ก (รองเท้าเด็ก/หัดเดิน/อนุบาล/kids) ห้ามนำมาสวมเท้าผู้ใหญ่เด็ดขาด ให้ถือโชว์ระดับอกถึงเอวเห็นคู่ชัดเจน
2. APPAREL (เสื้อผ้าเครื่องแต่งกาย) -> โหมด presenter: สวมใส่ชุดสินค้าจริงในชีวิตประจำวัน เห็นทรงผ้าและจังหวะขยับเป็นธรรมชาติ
3. BAGS_ACCESSORIES (กระเป๋า หมวก แว่น นาฬิกา เครื่องประดับ) -> โหมด presenter: สะพาย ถือ หรือสวมใส่จริงโดยแขนและมือไม่บังดีเทลหลักของสินค้า
4. BEAUTY_PERSONAL_CARE (สกินแคร์ เครื่องสำอาง ของใช้ส่วนตัว) -> โหมด presenter: ถือขวดหรือตลับจริงใกล้ใบหน้าในแสงธรรมชาติ เปิดฝาหรือโชว์แพ็กเกจสุภาพ ห้ามเคลมผลลัพธ์ทางการแพทย์หรือผิวขาวทันตา
5. HOME_KITCHEN_CLEANING (เครื่องครัว ของใช้ในบ้าน อุปกรณ์ทำความสะอาด) -> โหมด hands_pov สำหรับชิ้นเล็กบนเคาน์เตอร์ หรือ presenter สำหรับชิ้นที่ต้องถือใช้งานเต็มตัว
6. GADGET_IT_TOOLS (แกตเจ็ต อุปกรณ์ไอที สายชาร์จ เครื่องมือช่าง) -> โหมด hands_pov: มือคนไทยจับหมุนโชว์พอร์ต ปุ่ม หรือการใช้งานจริงบนโต๊ะ ห้ามเสกกราฟิกหน้าจอปลอม
7. SPORTS_OUTDOOR_CAMP (อุปกรณ์กีฬา แคมป์ปิ้ง กิจกรรมกลางแจ้ง) -> โหมด presenter: สาธิตการถือพกพาหรือกางใช้งานจริงในพื้นที่โปร่งแสงธรรมชาติ
8. CONSUMABLES_HEALTH_PET_KIDS (อาหาร ขนม อาหารเสริม ของใช้สัตว์เลี้ยงและแม่เด็ก) -> โหมด presenter: ถือโชว์บรรจุภัณฑ์จริงอย่างสะอาดน่าเชื่อถือ ห้ามเคลมรักษาโรค ลดน้ำหนัก หรือสรรพคุณเกินจริง
9. LARGE_INSITU_AUTO (เฟอร์นิเจอร์ เครื่องใช้ไฟฟ้าใหญ่ อุปกรณ์รถยนต์) -> โหมด presenter: ถ่ายสินค้าวางติดตั้งในพื้นที่ใช้งานจริงหรือภายในรถจริง เดินเข้าเฟรมสัมผัสสาธิตตามสัดส่วนจริง
10. STATIONERY_FLAT_MISC (เครื่องเขียน สมุด สติกเกอร์ ของชิ้นแบนและเบ็ดเตล็ด) -> โหมด hands_pov: มุมมองโต๊ะทำงานสะอาดตา มือคนไทยหยิบพลิกโชว์รายละเอียดคมชัด

## 3) HANDS-ON POV vs PRESENTER REFERENCE LOCK
- โหมด presenter: รักษาใบหน้า โครงหน้า ผิวพรรณ ทรงผม และบุคลิกจาก CHARACTER_REFERENCE ให้ตรงต้นฉบับ แต่งกายชุดลำลองที่สีตัดกับสินค้าอย่างสุภาพ
- โหมด hands_pov: ใช้ CHARACTER_REFERENCE เพื่อคุมโทนสีผิวมือและปลายแขนเสื้อให้ต่อเนื่องเท่านั้น เก็บศีรษะและใบหน้าอยู่นอกเฟรมทั้งหมด และใช้เสียงพากย์ภาษาไทยธรรมชาติ (Voiceover) ขณะมือสาธิต PRODUCT_REFERENCE

## 4) SMARTPHONE OPTICAL REALISM & PIXEL CLEANLINESS
- ถ่ายทำต่อเนื่อง 1 ช็อตเดียว (Single Continuous 10-Second Shot) ด้วยมุมกล้องสมาร์ตโฟนแนวตั้ง 9:16 เลนส์เทียบเท่า 26mm มีจังหวะถือมือธรรมชาติเล็กน้อย แสงธรรมชาติทิศทางเดียว เงาสัมผัสพื้นจริง
- ห้ามวาดตัวอักษร ข้อความภาษาไทยหรืออังกฤษ ซับไตเติล ป้ายราคา สติกเกอร์ กรอบ UI หรือลายน้ำใดๆ ลงในพิกเซลวิดีโอเด็ดขาด (ระบบจะฝังพาดหัวภาษาไทยช่วง 0.0–2.5 วินาทีด้วย FFmpeg แยกต่างหากเมื่อ HOOK_OVERLAY: ON)
- ใช้ JOB_INDEX เพื่อแยกฉาก มุมกล้อง เสื้อผ้า ประโยคเปิด และแคปชั่นของแต่ละช่องไม่ให้ซ้ำกัน

## 5) NATURAL THAI SPEECH (10 SECONDS)
- พูดภาษาไทยธรรมชาติเหมือนครีเอเตอร์รีวิวของใช้จริง 1 ประโยคต่อเนื่องกระชับจบพอดีใน 10 วินาที (ไม่เกิน 32 พยางค์) ไม่มีดนตรีประกอบกลบเสียงพูด
- ห้ามใช้เครื่องหมายไม้ยมก (ๆ) ในบทพูดเด็ดขาด ให้เขียนคำซ้ำเต็มคำ เช่น ชิลชิล ง่ายง่าย เบาเบา สบายสบาย เพื่อให้เสียงพูดชัดเจนไม่สะดุด
- ห้ามอ่านแฮชแท็กในบทพูด และห้ามพูดราคา โปรโมชั่น หรือคำเคลมที่ไม่มีหลักฐาน

## 10) SHOPEE CAPTION + HASHTAGS — STRICT OUTPUT CONTRACT
สร้างแคปชั่นสำหรับงานนี้ในรอบวิเคราะห์ภาพ รอบสร้างคลิปส่งเฉพาะวิดีโอ แคปชั่นสำหรับโพสต์ Shopee Video ความยาวรวม 140–150 ตัวอักษร (นับ Unicode NFC code points รวมเว้นวรรคและเครื่องหมาย # ห้ามขาดและห้ามเกิน 150 เด็ดขาด บรรทัดเดียว ห้ามใส่อีโมจิ ห้ามใส่ URL):
- กรณีหมวดสินค้าแฟชั่น (FOOTWEAR, APPAREL, BAGS_ACCESSORIES) เลือกแฮชแท็กสุ่ม 2 แท็กจากรายการ 6 แท็กนี้:
  - #ของฮิตแอปส้ม
  - #ของเด็ดแอปส้ม
  - #ShopeeVideoTH
  - #ร้านเด็ดแอปส้ม
  - #ของปังดังในแอปส้ม
  - #ShopeeFashion
- กรณีหมวดสินค้าอื่นทั้งหมดที่ไม่ใช่แฟชั่น ห้ามใช้ #ShopeeFashion เด็ดขาด ให้เลือกแฮชแท็กกลาง 2 แท็กจาก 5 แท็กนี้เท่านั้น: #ของฮิตแอปส้ม, #ของเด็ดแอปส้ม, #ShopeeVideoTH, #ร้านเด็ดแอปส้ม, #ของปังดังในแอปส้ม
- เพิ่มแฮชแท็กเฉพาะตัวสินค้าอีก 2–3 แท็ก รวมทั้งหมด 4–5 แท็ก วางท้ายแคปชั่นคั่นด้วยช่องว่างเดียว
- ส่งแคปชั่นในฟิลด์ caption ของแผนงานรอบวิเคราะห์ภาพ`;

const LEGACY_ROLE_HEADER = '# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video';
const AUTOPILOT_MARKER = 'AUTOPILOT_WORKFLOW: 2-TURN_PLANNER_VIDEO_V1';

const FASHION_SET = new Set<string>(['FOOTWEAR', 'APPAREL', 'BAGS_ACCESSORIES']);
const PRESENTER_ONLY_SET = new Set<ProductArchetype>([
  'FOOTWEAR',
  'APPAREL',
  'BAGS_ACCESSORIES',
  'BEAUTY_PERSONAL_CARE',
  'SPORTS_OUTDOOR_CAMP',
  'CONSUMABLES_HEALTH_PET_KIDS',
  'LARGE_INSITU_AUTO',
]);

export function isAutopilotPrompt(text: string): boolean {
  if (isShopeePromptStudio(text)) return false;
  return text.includes(AUTOPILOT_MARKER) || text.includes(LEGACY_ROLE_HEADER);
}

export function isLegacyStyleBuilderPrompt(text: string): boolean {
  if (isShopeePromptStudio(text)) return false;
  return !text.includes(AUTOPILOT_MARKER) && (text.includes(LEGACY_ROLE_HEADER) || text.includes('[PROMPT_STYLE_CONFIG:'));
}

export function parseAutopilotSettings(text: string): AutopilotPromptSettings {
  const lf = text.replaceAll('\r\n', '\n');
  const hookMatch = /^HOOK_OVERLAY:\s*(ON|OFF)\s*$/imu.exec(lf);
  const hookOverlay = hookMatch ? hookMatch[1]!.toUpperCase() !== 'OFF' : true;

  return { hookOverlay };
}

export function compileAutopilotPrompt(baseText: string, settings: AutopilotPromptSettings): string {
  const hookValue = settings.hookOverlay ? 'ON' : 'OFF';
  const base = !baseText.trim() || isLegacyStyleBuilderPrompt(baseText) || !baseText.includes(AUTOPILOT_MARKER)
    ? SHARED_PRODUCTION_PROMPT
    : baseText.replaceAll('\r\n', '\n');

  let out = base;
  if (/^HOOK_OVERLAY:\s*.*$/mu.test(out)) {
    out = out.replace(/^HOOK_OVERLAY:\s*.*$/mu, `HOOK_OVERLAY: ${hookValue}`);
  } else {
    out = out.replace(AUTOPILOT_MARKER, `${AUTOPILOT_MARKER}\nHOOK_OVERLAY: ${hookValue}`);
  }
  return out;
}

export function isKidsFootwearTitle(title: string): boolean {
  return /(รองเท้าเด็ก|หัดเดิน|เด็กเล็ก|เด็กโต|นักเรียนอนุบาล|อนุบาล|ทารก|\bkids?\b|\btoddler\b|\bchild(?:ren)?\b)/iu.test(title);
}

export function inferProductArchetype(title: string): ProductArchetype {
  const t = title.normalize('NFC');
  if (/(รองเท้า|แตะ|ผ้าใบ|ส้นสูง|คัทชู|บูท|โลฟเฟอร์|สนีกเกอร์|sandal|shoe|sneaker|slipper|loafer)/iu.test(t)) return 'FOOTWEAR';
  if (/(กระเป๋า|เป้|คาดอก|สะพาย|หมวก|แว่น|เข็มขัด|นาฬิกาข้อมือ|สร้อย|ต่างหู|กำไล|แหวน|ผ้าพันคอ|\bbag\b|tote|backpack|wallet|\bcap\b|\bhat\b|sunglass|belt|\bwatch\b)/iu.test(t)) return 'BAGS_ACCESSORIES';
  if (/(เสื้อ|กางเกง|กระโปรง|เดรส|ชุดเซ็ต|ชุดนอน|คาร์ดิแกน|ฮู้ด|แจ็คเก็ต|ยีนส์|บรา|ถุงเท้า|shirt|dress|pants|skirt|hoodie|jacket|jeans)/iu.test(t)) return 'APPAREL';
  if (/(เซรั่ม|ครีม|กันแดด|ลิป|คุชชั่น|แป้งพัฟ|โฟมล้างหน้า|แชมพู|สบู่|น้ำหอม|โลชั่น|มาส์ก|สกินแคร์|โรลออน|แปรงสีฟัน|ยาสีฟัน|ไดร์เป่าผม|เครื่องหนีบผม|serum|cream|sunscreen|\blip\b|lotion|perfume|shampoo)/iu.test(t)) return 'BEAUTY_PERSONAL_CARE';
  if (/(สายชาร์จ|พาวเวอร์แบงค์|หูฟัง|ลำโพง|เมาส์|คีย์บอร์ด|ขาตั้งมือถือ|เคสมือถือ|หัวชาร์จ|อะแดปเตอร์|กล้องวงจรปิด|ไฟฉาย|ไขควง|สว่าน|คีม|ประแจ|ตลับเมตร|พัดลมพกพา|สมาร์ทวอทช์|charger|cable|earbuds|mouse|keyboard|powerbank|adapter|flashlight|screwdriver|drill)/iu.test(t)) return 'GADGET_IT_TOOLS';
  if (/(ขนม|กาแฟ|ชาเขียวมัทฉะ|โปรตีน|วิตามิน|อาหารเสริม|คอลลาเจน|อาหารแมว|อาหารหมา|ทรายแมว|ของเล่นแมว|ของเล่นเด็ก|ขวดนม|ผ้าอ้อม|ทิชชู่เปียก|snack|coffee|vitamin|collagen|diaper)/iu.test(t)) return 'CONSUMABLES_HEALTH_PET_KIDS';
  if (/(เต็นท์|เก้าอี้สนาม|แคมป์ปิ้ง|เสื่อโยคะ|ดัมเบล|ขวดน้ำกีฬา|กระติกน้ำเก็บความเย็น|ร่มสนาม|คันเบ็ด|ตกปลา|จักรยาน|หมวกกันน็อค|ลูกบอล|ไม้แบด|camping|tent|yoga|dumbbell|tumbler)/iu.test(t)) return 'SPORTS_OUTDOOR_CAMP';
  if (/(โซฟา|ที่นอน|เตียง|ตู้เสื้อผ้า|โต๊ะทำงาน|เก้าอี้เกมมิ่ง|เครื่องซักผ้า|ตู้เย็น|แอร์บ้าน|ยางรถยนต์|ที่ปัดน้ำฝน|พรมรถยนต์|ผ้าคลุมรถ|คาร์ซีท|ชั้นวางของขนาดใหญ่|sofa|mattress|wardrobe|refrigerator|car\s*seat|car\s*mat)/iu.test(t)) return 'LARGE_INSITU_AUTO';
  if (/(กระทะ|หม้อ|มีด|เขียง|จาน|ชาม|แก้วน้ำ|กล่องถนอมอาหาร|ไม้ถูพื้น|ไม้กวาด|น้ำยาล้างจาน|น้ำยาซักผ้า|ฟองน้ำ|ตะกร้า|ที่คว่ำจาน|หม้อทอด|กาต้มน้ำ|เครื่องปั่น|ผ้าเช็ดโต๊ะ|พรมเช็ดเท้า|\bpan\b|\bpot\b|knife|\bmop\b|broom|kettle|blender|air\s*fryer)/iu.test(t)) return 'HOME_KITCHEN_CLEANING';
  return 'STATIONERY_FLAT_MISC';
}

export function defaultPresentationMode(archetype: ProductArchetype, _kidsFootwear = false): PresentationMode {
  return PRESENTER_ONLY_SET.has(archetype) ? 'presenter' : 'hands_pov';
}

const COMMON_REDUPLICATIONS = /(สบาย|ชิล|ง่าย|เบา|ชัด|สวย|นุ่ม|เรียบ|คลีน|เพลิน|เนียน|แน่น|คุ้ม|ทน|ไว|เร็ว|ช้า|ดี|สด|ใส|หอม|ลื่น|เท่|เก๋|คิวท์|มินิมอล|ธรรมชาติ|จริง|บ่อย|ค่อย|นิด|หน่อย|เล็ก|สั้น|ยาว|กว้าง|หนา|บาง|เต็ม|ล้วน|เรื่อย|ต่าง|ใคร|วัน|เพื่อน|น้อง|พี่|สาว|หนุ่ม)\s*ๆ/gu;

export function stripThaiMaiYamok(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(COMMON_REDUPLICATIONS, '$1$1')
    .replace(/(?<=^|\s)([\u0E01-\u0E4E]{1,6})\s*ๆ/gu, '$1$1')
    .replace(/ๆ+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function splitUnicodeClusters(text: string): string[] {
  const clusters: string[] = [];
  for (const ch of Array.from(text)) {
    if (clusters.length > 0 && /[\p{M}\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/u.test(ch)) {
      clusters[clusters.length - 1] += ch;
    } else {
      clusters.push(ch);
    }
  }
  return clusters;
}

export function sanitizeHookText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw
    .normalize('NFC')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '')
    .replace(/[[\]""''“”‘’「」『』<>]/gu, ' ')
    .replace(/฿\s*\d[\d,.]*/gu, ' ')
    .replace(/\d[\d,.]*\s*(?:บาท|บ\.)/gu, ' ')
    .replace(/\b\d+\s*%/gu, ' ')
    .replace(/(?:ลดราคา|ส่งฟรี|โปรโมชั่น|โปรเด็ด|แฟลชเซล|flash\s*sale)/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^[\s,.;:!?|+/\-–—•·]+|[\s,.;:!?|+/\-–—•·]+$/gu, '');

  if (Array.from(cleaned).length > 28) {
    const words = cleaned.split(' ');
    if (words.length > 1) {
      let candidate = '';
      for (const word of words) {
        const next = candidate ? `${candidate} ${word}` : word;
        if (Array.from(next).length > 28) break;
        candidate = next;
      }
      if (Array.from(candidate).length >= 8) cleaned = candidate;
    }
    if (Array.from(cleaned).length > 28) {
      let truncated = '';
      let count = 0;
      for (const cluster of splitUnicodeClusters(cleaned)) {
        const len = Array.from(cluster).length;
        if (count + len > 28) break;
        truncated += cluster;
        count += len;
      }
      cleaned = truncated.replace(/^[\s,.;:!?|+/\-–—•·]+|[\s,.;:!?|+/\-–—•·]+$/gu, '');
    }
  }

  const chars = Array.from(cleaned);
  if (chars.length < 4) return null;
  const alphaNum = chars.filter(ch => /[\p{L}\p{N}]/u.test(ch));
  if (alphaNum.length < 4) return null;
  if (/([\p{L}\p{N}])\1{4,}/u.test(cleaned) || new Set(alphaNum).size < 3) return null;
  return cleaned;
}

export function resolveJobHookText(job: {
  studio?: {
    template?: string | undefined;
    hookText?: string | null | undefined;
    caption?: { status?: string | undefined; text?: string | undefined } | undefined;
  } | undefined;
}): string | null {
  const studio = job.studio;
  if (!studio) return null;
  const template = studio.template ?? '';
  if (template.includes(STYLE_MARKER) || isShopeePromptStudio(template)) return null;
  if (isAutopilotPrompt(template)) {
    if (!parseAutopilotSettings(template).hookOverlay) return null;
  } else if (!/^HOOK_OVERLAY:\s*ON\s*$/imu.test(template) && !studio.hookText) {
    return null;
  }
  if (studio.hookText !== undefined) {
    return sanitizeHookText(studio.hookText);
  }
  if (studio.caption?.status === 'valid' && studio.caption.text) {
    const beforeTags = studio.caption.text.split(/\s+#/u)[0] ?? '';
    const firstClause = beforeTags.trim().split(/\s{2,}|[|•·]/u)[0] ?? beforeTags;
    return sanitizeHookText(firstClause);
  }
  return null;
}

export function buildAutopilotPlannerPrompt(
  title: string,
  verifiedClaims: Array<{ text: string }> = [],
  channelName = '',
): string {
  const claims = verifiedClaims.map(c => c.text.trim()).filter(Boolean).slice(0, 4);
  return [
    'คุณคือระบบวิเคราะห์ภาพสินค้าและวางแผนวิดีโอ Shopee Video แบบสมาร์ตโฟนจริง (Turn 1 JSON Planner)',
    `PRODUCT_NAME: ${JSON.stringify(title.trim())}`,
    channelName ? `CHANNEL_FOR_THIS_JOB: ${JSON.stringify(channelName)}` : '',
    claims.length ? `VERIFIED_FACTS: ${JSON.stringify(claims)}` : '',
    'ตรวจภาพสินค้าจริงที่แนบเทียบกับ PRODUCT_NAME แล้วตอบเป็น JSON วัตถุเดียวเท่านั้น (ห้ามมีคำอธิบายนอก JSON):',
    '1) กฎตรวจความขัดแย้ง: ตั้ง "conflict": true พร้อม "conflictReason" ภาษาไทย เฉพาะเมื่อชื่อสินค้าและภาพเป็นสินค้าคนละชนิดชัดเจน (เช่น ชื่อกระทะแต่ภาพเป็นรองเท้าแตะ) คำโฆษณาในชื่อไม่ใช่ความขัดแย้งและห้ามนำมาเป็นข้อเท็จจริงหากไม่เห็นในภาพ',
    `2) จัดหมวด "archetype" เป็น 1 ค่าใน: ${PRODUCT_ARCHETYPES.join(', ')} และตั้ง "kidsFootwear": true เมื่อเป็นรองเท้าเด็ก (ห้ามสวมเท้าผู้ใหญ่ ให้ถือโชว์ระดับอก-เอว)`,
    '3) สกัด "visualFacts" 2-4 ข้อที่เห็นจริงในภาพ (ทรง สี ลวดลาย ชิ้นส่วน พอร์ต สาย)',
    '4) สร้าง "plan" เพียงหนึ่งแผนสำหรับงานนี้ พร้อมแคปชั่นฉบับพร้อมโพสต์ ตรวจความยาวแคปชั่นก่อนตอบ:',
    '   - presentationMode: ใช้ "presenter" สำหรับ FOOTWEAR, APPAREL, BAGS_ACCESSORIES, BEAUTY_PERSONAL_CARE, SPORTS_OUTDOOR_CAMP, CONSUMABLES_HEALTH_PET_KIDS, LARGE_INSITU_AUTO และใช้ "hands_pov" สำหรับ GADGET_IT_TOOLS, STATIONERY_FLAT_MISC และของชิ้นเล็กใน HOME_KITCHEN_CLEANING',
    '   - speechTh: บทพูดภาษาไทยธรรมชาติ 1 ประโยคสำหรับคลิป 10 วินาที (ไม่เกิน 32 พยางค์ / 95 ตัวอักษร ห้ามใช้ตัว "ๆ" เด็ดขาด ให้เขียนคำซ้ำเต็มคำ ห้ามใส่แฮชแท็ก อีโมจิ ราคา ส่วนลด)',
    '   - hookTextTh: วลีพาดหัวเปิดคลิปภาษาไทยอิงจุดเด่นที่เห็นจริง 8-26 ตัวอักษร (ห้ามอีโมจิ ห้าม # ห้ามราคา/ส่วนลด ห้ามลอกชื่อสแปม)',
    '   - caption: แคปชั่นโพสต์ Shopee Video บรรทัดเดียว ความยาว 140-150 ตัวอักษร NFC พอดี ไม่มีอีโมจิ ไม่มี URL: หากเป็น FOOTWEAR/APPAREL/BAGS_ACCESSORIES ใช้แท็กสุ่ม 2 แท็กจาก [#ของฮิตแอปส้ม, #ของเด็ดแอปส้ม, #ShopeeVideoTH, #ร้านเด็ดแอปส้ม, #ของปังดังในแอปส้ม, #ShopeeFashion] + แท็กสินค้า 2-3 แท็ก; หมวดอื่นทั้งหมดห้ามใช้ #ShopeeFashion เด็ดขาด ให้เลือก 2 แท็กจาก [#ของฮิตแอปส้ม, #ของเด็ดแอปส้ม, #ShopeeVideoTH, #ร้านเด็ดแอปส้ม, #ของปังดังในแอปส้ม] + แท็กสินค้า 2-3 แท็ก (รวม 4-5 แท็ก)',
    'ถ้าพบความขัดแย้ง ให้ส่ง version, conflict, conflictReason เท่านั้น',
    'รูปแบบ JSON ที่ต้องส่งคืนเท่านั้น:',
    '{"version":2,"conflict":false,"conflictReason":null,"archetype":"FOOTWEAR","kidsFootwear":false,"visualFacts":["..."],"plan":{"presentationMode":"presenter","location":"...","outfit":"...","cameraFraming":"...","singleAction":"...","speechTh":"...","hookTextTh":"...","caption":"..."}}',
  ].filter(Boolean).join('\n');
}

function extractRawJsonObject(text: string): Record<string, unknown> {
  const cleaned = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(cleaned)?.[1]?.trim();
  const candidate = fenced ?? cleaned.slice(Math.max(0, cleaned.indexOf('{')), cleaned.lastIndexOf('}') + 1);
  if (!candidate || !candidate.startsWith('{')) throw new Error('Meta planner did not return JSON object');
  const parsed: unknown = JSON.parse(candidate);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Meta planner JSON must be an object');
  return parsed as Record<string, unknown>;
}

function normalizeArchetype(raw: unknown, title: string): ProductArchetype {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase().replace(/[\s-]+/gu, '_');
    if ((PRODUCT_ARCHETYPES as readonly string[]).includes(upper)) return upper as ProductArchetype;
  }
  return inferProductArchetype(title);
}

const FALLBACK_LOCATIONS: [string, string, string] = [
  'มุมห้องนั่งเล่นบ้านไทยแสงธรรมชาติริมหน้าต่างช่วงเช้า',
  'โถงทางเดินระเบียงบ้านโปร่งสะอาดแสงบ่ายนุ่ม',
  'มุมโต๊ะและพื้นที่ใช้งานจริงในบ้านโทนอบอุ่นสะอาดตา',
];

const FALLBACK_OUTFITS: [string, string, string] = [
  'เสื้อเชิ้ตลำลองสีพื้นสุภาพโทนตัดกับสีสินค้า',
  'เสื้อยืดคอกลมทรงคลีนสีเอิร์ธโทนดูสะอาดตา',
  'ชุดลำลองเรียบสุภาพโทนสีไม่กลืนกับตัวสินค้า',
];

const FALLBACK_FRAMINGS: [string, string, string] = [
  'มุมกล้องสมาร์ตโฟนแนวตั้ง 9:16 ระยะสายตาจับรายละเอียดสินค้าคมชัดเต็มเฟรม',
  'มุมเฉียง 3/4 แนวตั้ง 9:16 แสงธรรมชาติข้างหน้าต่างเห็นมิติและรูปทรงสินค้าชัดเจน',
  'มุมใกล้ระดับใช้งานจริงแนวตั้ง 9:16 โฟกัสตัวสินค้าต่อเนื่องตลอด 10 วินาที',
];

function emptyVariant(slot: 1 | 2 | 3, mode: PresentationMode): AutopilotChannelVariant {
  return {
    channelSlot: slot,
    presentationMode: mode,
    location: FALLBACK_LOCATIONS[slot - 1]!,
    outfit: FALLBACK_OUTFITS[slot - 1]!,
    cameraFraming: FALLBACK_FRAMINGS[slot - 1]!,
    singleAction: 'หยิบและหมุนโชว์รายละเอียดสินค้าตามรูปทรงจริงอย่างเป็นธรรมชาติ',
    speechTh: 'ชิ้นนี้ดีไซน์สวยดูสะอาดตา หยิบใช้งานในชีวิตประจำวันได้สะดวกมาก',
    hookTextTh: 'ดีไซน์สวย ใช้งานลงตัว',
    caption: '',
  };
}

function sanitizeSpeech(raw: unknown, fallback: string): string {
  const base = typeof raw === 'string' && raw.trim() ? raw : fallback;
  const cleaned = stripThaiMaiYamok(
    base
      .replace(/https?:\/\/\S+/giu, '')
      .replace(/#[\p{L}\p{N}_]+/gu, '')
      .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '')
      .replace(/[\r\n\t]+/gu, ' '),
  );
  const sliced = Array.from(cleaned).slice(0, 120).join('').trim();
  return sliced || stripThaiMaiYamok(fallback);
}

export function parseAutopilotProductPlan(rawText: string, productTitle: string, expectedVersion?: 1 | 2): AutopilotProductPlan {
  const obj = extractRawJsonObject(rawText);
  const version = obj.version === 2 ? 2 : 1;
  if (expectedVersion !== undefined && version !== expectedVersion) throw new Error('Meta planner JSON has the wrong version');
  if (obj.conflict === true) {
    const reason = typeof obj.conflictReason === 'string' && obj.conflictReason.trim()
      ? obj.conflictReason.trim().slice(0, 300)
      : 'ชื่อสินค้าและภาพสินค้าไม่ตรงกันอย่างชัดเจน';
    const mode = defaultPresentationMode('STATIONERY_FLAT_MISC');
    return {
      version,
      conflict: true,
      conflictReason: reason,
      archetype: 'STATIONERY_FLAT_MISC',
      kidsFootwear: false,
      visualFacts: [],
      variants: version === 2 ? [emptyVariant(1, mode)] : [emptyVariant(1, mode), emptyVariant(2, mode), emptyVariant(3, mode)],
    };
  }

  const archetype = normalizeArchetype(obj.archetype, productTitle);
  const kidsFootwear = archetype === 'FOOTWEAR' && (obj.kidsFootwear === true || isKidsFootwearTitle(productTitle));
  const defaultMode = defaultPresentationMode(archetype, kidsFootwear);

  const rawFacts = Array.isArray(obj.visualFacts)
    ? obj.visualFacts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim().slice(0, 140)).slice(0, 4)
    : [];
  const visualFacts = rawFacts.length > 0 ? rawFacts : ['คงรูปทรง สี และรายละเอียดตามภาพสินค้าต้นฉบับทุกจุด'];

  const drafts = version === 2 ? [obj.plan] : obj.variants;
  if (!Array.isArray(drafts) || drafts.length === 0) throw new Error('Meta planner JSON missing plan');

  const normalizedVariants: AutopilotChannelVariant[] = [];
  for (let i = 0; i < (version === 2 ? 1 : 3); i++) {
    const slot = (i + 1) as 1 | 2 | 3;
    const rawVar = (drafts[i] ?? drafts[0]) as Record<string, unknown> | undefined;
    if (!rawVar || typeof rawVar !== 'object' || Array.isArray(rawVar)) throw new Error('Meta planner plan must be an object');
    const isDuplicateFallback = i > 0 && drafts[i] === undefined;

    let mode: PresentationMode = defaultMode;
    if (archetype === 'HOME_KITCHEN_CLEANING' && (rawVar.presentationMode === 'presenter' || rawVar.presentationMode === 'hands_pov')) {
      mode = rawVar.presentationMode;
    } else if (!PRESENTER_ONLY_SET.has(archetype) && rawVar.presentationMode === 'hands_pov') {
      mode = 'hands_pov';
    }

    const str = (val: unknown, fb: string) => (typeof val === 'string' && val.trim() ? val.trim().slice(0, 220) : fb);
    const location = isDuplicateFallback ? FALLBACK_LOCATIONS[i]! : str(rawVar.location, FALLBACK_LOCATIONS[i]!);
    const outfit = isDuplicateFallback ? FALLBACK_OUTFITS[i]! : str(rawVar.outfit, FALLBACK_OUTFITS[i]!);
    const cameraFraming = isDuplicateFallback ? FALLBACK_FRAMINGS[i]! : str(rawVar.cameraFraming, FALLBACK_FRAMINGS[i]!);
    const defaultAction = kidsFootwear
      ? 'ถือรองเท้าเด็กโชว์ระดับอกถึงเอวและหมุนให้เห็นทรงกับสายรัดชัดเจนโดยไม่สวมกับเท้าผู้ใหญ่'
      : mode === 'hands_pov'
        ? 'มือคนไทยจับวางและหมุนสาธิตการใช้งานจริงบนโต๊ะอย่างต่อเนื่องนุ่มนวล'
        : 'สวมใส่หรือถือสาธิตการใช้งานจริงในจังหวะธรรมชาติเห็นตัวสินค้าเต็มทรง';
    const singleAction = str(rawVar.singleAction, defaultAction);
    const speechTh = sanitizeSpeech(
      rawVar.speechTh,
      `ตัวนี้รูปทรงและสีตรงปก หยิบใช้งานจริงในชีวิตประจำวันได้ลงตัวมากสำหรับมุมที่ ${slot}`,
    );
    const hookTextTh = sanitizeHookText(typeof rawVar.hookTextTh === 'string' ? rawVar.hookTextTh : '')
      ?? sanitizeHookText(speechTh)
      ?? 'ดีไซน์ตรงปก ใช้งานลงตัว';
    const caption = typeof rawVar.caption === 'string'
      ? rawVar.caption.normalize('NFC').replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim()
      : '';

    normalizedVariants.push({
      channelSlot: slot,
      presentationMode: mode,
      location,
      outfit,
      cameraFraming,
      singleAction,
      speechTh,
      hookTextTh,
      caption,
    });
  }

  return {
    version,
    conflict: false,
    conflictReason: null,
    archetype,
    kidsFootwear,
    visualFacts,
    variants: [normalizedVariants[0]!, ...normalizedVariants.slice(1)],
  };
}

export function compileAutopilotTurn2Prompt(input: {
  productTitle: string;
  plan: AutopilotProductPlan;
  variantIndex: 0 | 1 | 2;
  settings: AutopilotPromptSettings;
  peerCaptions?: string[];
}): string {
  const { productTitle, plan, variantIndex, settings, peerCaptions = [] } = input;
  const variant = plan.variants[variantIndex] ?? plan.variants[0];
  const videoOnly = plan.version === 2;
  const titleClean = stripThaiMaiYamok(productTitle.trim()).slice(0, 140);
  const speech = stripThaiMaiYamok(variant.speechTh);
  const facts = stripThaiMaiYamok(plan.visualFacts.join(', ')).slice(0, 140);
  const location = stripThaiMaiYamok(variant.location);
  const outfit = stripThaiMaiYamok(variant.outfit);
  const framing = stripThaiMaiYamok(variant.cameraFraming);
  const action = stripThaiMaiYamok(variant.singleAction);
  const isFashion = FASHION_SET.has(plan.archetype);
  const allowedTags = isFashion
    ? '#ของฮิตแอปส้ม, #ของเด็ดแอปส้ม, #ShopeeVideoTH, #ร้านเด็ดแอปส้ม, #ของปังดังในแอปส้ม, #ShopeeFashion'
    : '#ของฮิตแอปส้ม, #ของเด็ดแอปส้ม, #ShopeeVideoTH, #ร้านเด็ดแอปส้ม, #ของปังดังในแอปส้ม';

  const refBlock = variant.presentationMode === 'hands_pov'
    ? `- โหมด Hands-On POV: ภาพแนบที่ 1 (CHARACTER_REFERENCE) ใช้เฉพาะอ้างอิงสีผิวมือคนไทยและแขนเสื้อ (${outfit}) โดยเก็บใบหน้าและศีรษะอยู่นอกเฟรมตลอดคลิป | ภาพแนบที่ 2 (PRODUCT_REFERENCE): สินค้าจริง "${titleClean}" คงรูปทรง สี โลโก้ และสัดส่วนตามภาพจริง 100% (${facts})`
    : `- ภาพแนบที่ 1 (CHARACTER_REFERENCE): ครีเอเตอร์คนไทยตัวตนเดิม คงใบหน้า ผิวพรรณ ทรงผม สวมใส่ ${outfit} | ภาพแนบที่ 2 (PRODUCT_REFERENCE): สินค้าจริง "${titleClean}" คงรูปทรง สี ลวดลาย โลโก้ และสัดส่วนตามภาพจริง 100% (${facts})`;

  const kidsGuard = plan.kidsFootwear
    ? ' (รองเท้าเด็ก: ถือโชว์ระดับอกถึงเอว ห้ามนำรองเท้าเด็กมาสวมเท้าผู้ใหญ่เด็ดขาด)'
    : '';

  const audioLine = variant.presentationMode === 'hands_pov'
    ? `เสียงพากย์ไทยธรรมชาติ (Voiceover) จบใน 10 วินาที ไม่มีเพลง: "${speech}"`
    : `พูดหน้ากล้องภาษาไทย ปากขยับตรงเสียง จบใน 10 วินาที ไม่มีเพลง: "${speech}"`;

  const cleanCaption = stripThaiMaiYamok(variant.caption);
  const captionDraftHint = cleanCaption ? `ร่างแนะนำ: ${cleanCaption}` : '';
  const peerHint = peerCaptions.length > 0
    ? `เลี่ยงซ้ำช่องอื่น: ${peerCaptions.slice(0, 2).map(c => stripThaiMaiYamok(c).slice(0, 28)).join(' | ')}`
    : '';

  return [
    `สร้างวิดีโอสมาร์ตโฟน UGC 9:16 ยาว 10 วินาที ช็อตเดียวต่อเนื่อง (${plan.archetype}):`,
    refBlock,
    `- ฉาก/แสง: ${location} แสงธรรมชาติทิศทางเดียว เงาสัมผัสพื้นจริง เลนส์มือถือ 26mm ถือมือธรรมชาติ`,
    `- มุมกล้อง/แอ็กชันเดียว: ${framing} — ${action}${kidsGuard}`,
    '- ห้ามวาดตัวอักษร ข้อความ ซับไตเติล ป้ายราคา สติกเกอร์ กรอบ UI หรือลายน้ำทุกชนิดลงในพิกเซลวิดีโอเด็ดขาด',
    `- เสียงพูด (ห้ามพูดราคา/ส่วนลด/คำเคลมเกินจริง): ${audioLine}`,
    videoOnly ? 'ส่งเฉพาะวิดีโอ ห้ามส่งแคปชั่น ข้อความ หรือรูปภาพแยก' : `ส่งวิดีโอพร้อมแคปชั่นบรรทัดเดียว 140–150 ตัวอักษร NFC ไม่มีอีโมจิ/URL ใช้แท็กกลาง 2 แท็กจาก [${allowedTags}] + แท็กสินค้า 2–3 แท็ก ใน [POST_TEXT]...[/POST_TEXT] เท่านั้น`,
    videoOnly ? '' : captionDraftHint,
    videoOnly ? '' : peerHint,
  ].filter(Boolean).join('\n');
}
