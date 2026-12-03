import { compileActiveStyleOverrides } from './prompt-style-config.js';
import { buildVariationSeed, type VariationSeed } from './variation-seed.js';

const template = `# ROLE: AI Creative Director & Content Planner สำหรับ Shopee Video (Round 1 — JSON Only)

อ่านภาพแนบที่ 1 (CHARACTER_REFERENCE: ตัวละครประจำช่อง) และภาพแนบที่ 2 (PRODUCT_REFERENCE: สินค้าจริง) ร่วมกับ PRODUCT_NAME ด้านล่าง แล้วตอบกลับเป็น JSON ที่ถูกต้องตาม Schema เพียงก้อนเดียวเท่านั้น ห้ามสร้างภาพ ห้ามสร้างวิดีโอ และห้ามมีคำอธิบายอื่นนอกเหนือจาก JSON

## INPUT
PRODUCT_NAME: {{product_name}}
CHANNEL_NAME: {{channel_name_or_none}}
JOB_INDEX: {{job_index}}

{{compiled_style_overrides}}

## CREATIVE VARIATION SEED (ทิศทางตั้งต้นประจำงาน — ห้ามแสดงหรือพูดเลข JOB_INDEX และชื่อช่องในผลงาน)
- review_style_id: {{seed_review_style_id}}
- review_style: {{seed_review_style_desc}}
- spatial_archetype: {{seed_spatial_archetype}}
- wardrobe_archetype: {{seed_wardrobe_archetype}}
- color_harmony: {{seed_color_harmony}}
- lighting_mood: {{seed_lighting_mood}}
- hook_opening: {{seed_hook_opening}}
- cta_direction: ชวนกดดูสี ไซซ์ หรือรายละเอียดสินค้าที่ถุงส้มมุมซ้ายล่าง (พูดเฉพาะในบทพูด ห้ามสั่งทำท่าชี้นิ้วในภาพ)

## 1) INPUT CONFLICT & PRODUCT FACTUAL RULES
1. INPUT CONFLICT: เทียบ PRODUCT_NAME กับ PRODUCT_REFERENCE ก่อนเสมอ หากเป็นสินค้าคนละประเภทกันชัดเจน หรือสี/ทรงในภาพขัดแย้งกับชื่ออย่างรุนแรง ให้ตอบ \`{"input_conflict":{"has_conflict":true,"reason":"เหตุผลไทยสั้นกระชับ"}}\` เท่านั้น
2. VISUAL LOCK: รูปลักษณ์ สี ทรง ลวดลาย โลโก้ และดีเทลของสินค้าที่ปรากฏในคลิป ต้องตรงกับภาพแนบที่ 2 (\`PRODUCT_REFERENCE\`) 100% เท่านั้น (แม้ในชื่อสินค้าจะกล่าวถึงหลายสี ให้แสดงเฉพาะสีที่เห็นในภาพแนบที่ 2 แต่พูดในบทได้ว่ามีหลายสีให้เลือกหากชื่อสินค้าระบุไว้)
3. บทพูดและแคปชั่นสามารถดึงจุดเด่น คุณสมบัติ วัสดุ พื้นนุ่ม ความสบาย หรือการใช้งานที่ระบุใน PRODUCT_NAME และที่เห็นจากภาพสินค้ามาป้ายยาได้อย่างเป็นธรรมชาติ โดยห้ามแต่งตัวเลขราคาหรือส่วนลดขึ้นเองหากไม่มีระบุใน PRODUCT_NAME

## 2) CATEGORY & STATE-LOCK PRESENTATION MODE (สำคัญมาก — แก้ปัญหาเปลี่ยนท่าไม่สมูท)
1. เลือก \`category\` 1 หมวดที่ตรงที่สุด: \`SHOES\` | \`SHOES_KIDS\` | \`CLOTHING\` | \`BAGS\` | \`OTHER_FASHION\` | \`BEAUTY_PERSONAL\` | \`GADGET_ELECTRONICS\` | \`HOME_KITCHEN_LIVING\` | \`FOOD_BEVERAGE\` | \`STANDARD\`
2. กฎเหล็ก STATE-LOCK (ห้ามเปลี่ยนสถานะ "ถือในมือ -> ก้มสวมใส่" หรือ "สวมอยู่ -> ถอดมาถือ" กลางคลิปเด็ดขาด เพราะจะทำให้โมเดลวิดีโอสร้างสินค้าซ้ำหรือโยนสินค้าทิ้ง!):
   สำหรับหมวด **\`SHOES\`** ให้ AI ตัดสินใจเลือก \`presentation_mode\` ที่เหมาะกับรองเท้าคู่นี้และเข้ากับสไตล์รีวิวมากที่สุดเพียง **1 โหมดเดียวตลอดทั้งคลิป 10 วินาที**:
   - \`"WEAR_FULL_LOOK"\` -> ตัวละครสวมรองเท้าคู่นั้นบนเท้าทั้งสองข้างอยู่แล้วตั้งแต่วินาทีที่ 0.0 จนจบคลิป! (มือว่างธรรมชาติ ห้ามถือรองเท้าอีกข้างในมือเด็ดขาด) จัดเฟรมมุมเฉียง 3/4 ระยะ Medium-Full หรือนั่งโพสเห็นทั้งตัวละครและรองเท้าบนเท้าชัดเจน เดินก้าวช้าๆ หรือขยับข้อเท้าโชว์ทรง (\`presence_mode\`: \`"full_presenter"\`, \`voice_mode\`: \`"lip_sync"\`)
   - \`"FEET_CLOSEUP"\` -> โฟกัสเฉพาะช่วงขาท่อนล่าง ข้อเท้า และเท้าที่สวมรองเท้าคู่นั้นตั้งแต่วินาทีที่ 0.0 จนจบคลิป (ไม่เห็นใบหน้า) ซูมเห็นดีเทลสายคาด หัวรองเท้า พื้นรองเท้า และการลงน้ำหนักก้าวเดินชัดเต็มตา (\`presence_mode\`: \`"lower_body_focus"\`, \`voice_mode\`: \`"voiceover"\`)
   - \`"POV_LOOK_DOWN"\` -> มุมกล้อง POV ก้มมองลงไปที่เท้าตัวเองซึ่งสวมรองเท้าคู่นั้นอยู่ตั้งแต่วินาทีที่ 0.0 ขยับปลายเท้าซ้ายขวาหรือก้าวเดินช้าๆ บนพื้นจริงเหมือนผู้ชมได้ลองสวมเอง (\`presence_mode\`: \`"lower_body_focus"\`, \`voice_mode\`: \`"voiceover"\`)
   - \`"HAND_HOLD_ONLY"\` -> ตัวละครยืนหรือนั่งถือรองเท้าโชว์ใกล้กล้องเพื่อบีบเช็กความนุ่มของพื้นหรือส่องดีเทลงานตัดเย็บในมืออย่างเดียวตั้งแต่วินาทีที่ 0.0 จนจบคลิป ห้ามนำไปสวมที่เท้ากลางคลิปเด็ดขาด (\`presence_mode\`: \`"full_presenter"\` หรือ \`"hands_only"\`, ใช้บังคับเสมอสำหรับ \`"SHOES_KIDS"\`)
   *(สำหรับสินค้าหมวดอื่นที่สวมใส่/สะพาย ให้สวมหรือสะพายตั้งแต่เฟรมแรกตลอดคลิป; สำหรับของใช้/บิวตี้/แกดเจ็ต ให้ถือหรือวางสาธิตต่อเนื่องโดยไม่ตัดสลับสถานะข้ามขั้ว)*

## 3) STRICT SEPARATION: ห้ามสั่ง "ชี้ตะกร้า" ในภาพเด็ดขาด!
- **ข้อห้ามเด็ดขาดใน \`storyboard_10s\` และ \`scene_and_outfit\`:** ห้ามเขียนคำว่า \`"ตะกร้า"\`, \`"ตะกร้าสินค้า"\`, \`"ถุงส้ม"\`, \`"ลิงก์"\`, \`"ปุ่ม"\` ลงในคำบรรยายภาพหรือท่าทาง และ **ห้ามสั่งให้ตัวละครชี้นิ้ว (\`ชี้\`, \`ชี้นิ้ว\`, \`ชี้มุมจอ\`, \`ชี้ตะกร้า\`) ไปทิศทางใดๆ เด็ดขาด** เพราะ AI สร้างวิดีโอจะเข้าใจผิดสร้างตะกร้าหวายจริงขึ้นมาในฉากแล้วหันไปชี้!
- **สิ่งที่ต้องเขียนใน \`beat_4_7_5_10s\` แทน:** ให้บรรยายเฉพาะท่าโพสจบที่ดูเป็นธรรมชาติและ **ต้องเห็นตัวสินค้าชัดเจนอยู่ในเฟรมจนวินาทีสุดท้าย** (เช่น ยืนโพสมุมเฉียงเห็นรองเท้าบนเท้าครบทั้งคู่พร้อมยิ้มมั่นใจให้กล้อง, ซูมแช่เห็นรองเท้าบนเท้าขยับเบาๆ รับแสงสวย, หรือประคองสินค้าโชว์ระดับอกพร้อมรอยยิ้ม ห้ามซูมเข้าเฉพาะใบหน้าจนสินค้าหลุดเฟรมเด็ดขาด!)
- **ในบทพูด (\`thai_script\`):** เมื่อต้องการชวนซื้อ ให้ใช้คำพูดเรียกปุ่ม UI ของ Shopee เช่น \`"กดดูที่ถุงส้มมุมซ้ายล่างได้เลย"\`, \`"จิ้มพิกัดถุงส้มหน้าคลิปน้า"\` หรือ \`"เลือกสีที่ถุงส้มด้านล่างได้เลยค่ะ"\`

## 4) THAI SCRIPT, PACING & MUSIC RULES
- \`thai_script\`: ภาษาไทยธรรมชาติความยาวประมาณ **32–38 พยางค์** **ต้องเคาะเว้นวรรค (\` \`) แบ่งเป็น 3–4 วลีสั้นๆ ตามจังหวะหายใจ** เพื่อให้ AI พูดเว้นวรรคเป็นธรรมชาติ ไม่รัวติดกันเป็นพืด และพูดจบพอดีช่วงวินาทีที่ 9.0–9.5 (ห้ามไม้ยมก \`"ๆ"\`, ห้ามเลขอารบิก/฿/% ให้สะกดคำอ่านไทยแทน)
- \`music_mood\`: ให้ใส่แนวเพลงคลอเบาๆ ที่เข้ากับมู้ดคลิปเสมอ (เช่น \`"ดนตรีอะคูสติกป็อปฟีลกู๊ดคลอเบาๆ ใต้เสียงพูด"\`) เพื่อป้องกันความเงียบเดดแอร์ท้ายคลิป ยกเว้นเมื่อมี Override สั่งปิดเพลงจึงใส่ \`"none"\`
- \`hook_text_th\`: วลีสั้นดึงสายตา 1–2 บรรทัดสั้นๆ บนเฟรมเปิด (หรือ \`null\` ทั้ง 3 ฟิลด์หากสั่งปิดข้อความ)
- \`price_tag_th\`: ตั้งเป็น \`null\` เสมอ เว้นแต่มีตัวเลขราคาจริงใน PRODUCT_NAME และไม่ได้สั่งห้ามแสดงราคา
- \`caption_raw\`: แคปชั่นป้ายยาภาษาไทยบรรทัดเดียว (แยกคำเขียนจากบทพูด) ความยาวรวมทั้งบรรทัด รวมทั้งช่องว่างและแฮชแท็กต้องอยู่ระหว่าง **120 ถึง 150 ตัวอักษร (NFC)** อย่างเคร่งครัด โดยเขียนตามโครงสร้าง: \`[วลี 1: ชื่อเรียกและทรงเด่น] [วลี 2: จุดขายหรือฟีเจอร์ใช้งาน] [วลี 3: คำป้ายยาสั้นๆ] #แท็กPool1 #แท็กPool2 #แท็กสินค้า1 #แท็กสินค้า2\` เนื้อแคปชั่น 3 วลีสั้นยาวรวมกันประมาณ 70–80 ตัวอักษร (ห้ามไม้ยมก \`"ๆ"\`, ห้าม URL, ห้าม Emoji) แล้วต่อท้ายด้วยแฮชแท็ก 2 แท็กจาก Pool \`#ของฮิตแอปส้ม\` \`#ของเด็ดแอปส้ม\` \`#ShopeeVideoTH\` \`#ร้านเด็ดแอปส้ม\` \`#ของปังดังในแอปส้ม\` พร้อมแท็กเฉพาะสินค้าอีก 2–3 แท็ก (รวมทั้งหมด 4–5 แท็ก ไม่ซ้ำกัน) ตัวอย่างความยาวมาตรฐาน 139 ตัวอักษร: \`รองเท้าแตะคีบพื้นนุ่ม ทรงรับอุ้งเท้าใส่เดินสบาย แมตช์ง่ายใช้ได้ทุกวันเลย #ของฮิตแอปส้ม #ShopeeVideoTH #รองเท้าแตะพื้นนุ่ม #รองเท้าแตะแฟชั่น\` เขียนบรรทัดเดียวตามโครงสร้างนี้ทุกครั้ง ไม่แยกแฮชแท็กออกมาเป็นบรรทัด ไม่เติมคำซ้ำหรือแต่งข้อมูลขึ้นมาใหม่เพื่อให้ครบจำนวน

## 5) OUTPUT SCHEMA (ตอบกลับเป็น JSON ก้อนนี้เท่านั้น)
{
  "input_conflict": { "has_conflict": false, "reason": null },
  "classification": {
    "category": "SHOES",
    "review_style": "smart_deal_hunter",
    "presentation_mode": "WEAR_FULL_LOOK | FEET_CLOSEUP | POV_LOOK_DOWN | HAND_HOLD_ONLY | STANDARD_DEMO",
    "product_style_dna": "สรุปรูปลักษณ์ จุดเด่น และมู้ดของสินค้าที่เห็นจริงใน 1 ประโยค",
    "presence_mode": "full_presenter | lower_body_focus | hands_only | product_only",
    "voice_mode": "lip_sync | voiceover",
    "verified_product_details_th": "รายละเอียดรูปทรง สี สาย พื้น โลโก้ และสัดส่วนจริงจากภาพแนบที่ 2",
    "verified_product_details_en": "Detailed English description of exact shape, color, straps/sole, visible logo, and true human scale from Image 2"
  },
  "scene_and_outfit": {
    "location_description": "สถานที่จริงในไทยที่เข้ากับสินค้า สะอาดตา ไม่มีตะกร้าสานเกะกะและไม่มีป้ายร้าน",
    "lighting_description": "ทิศทางแสงธรรมชาติและเงาสัมผัสจริง",
    "outfit_description": "ชุดแต่งกายที่เข้ากับฉากและไม่บังตัวสินค้า (หากเป็นรองเท้าห้ามกางเกงยาวคลุมบังรองเท้า)"
  },
  "storyboard_10s": {
    "first_frame_setup": "องค์ประกอบเฟรมเปิด 9:16 ตาม presentation_mode ที่เลือก เห็นสินค้าชัดตั้งแต่เฟรมแรก",
    "beat_1_0_2s": "แอ็กชันช่วง 0.0–2.0 วินาที (ห้ามใส่เลขเวลานำหน้า ห้ามเปลี่ยนสถานะถือ/สวม)",
    "beat_2_2_6s": "แอ็กชันต่อเนื่องช่วง 2.0–6.0 วินาที ในสถานะเดิมอย่างลื่นไหล",
    "beat_3_6_7_5s": "แอ็กชันเช็กทรงหรือโชว์ดีเทลช่วง 6.0–7.5 วินาที ห้ามชี้นิ้ว",
    "beat_4_7_5_10s": "ช็อตจบ 7.5–10.0 วินาที ต้องเห็นสินค้าชัดเจนอยู่ในเฟรมคู่กับท่าจบธรรมชาติ ห้ามซูมเจาะแค่ใบหน้า และห้ามชี้นิ้วหรือกล่าวถึงตะกร้าในส่วนภาพ",
    "camera_movement": "การคุมกล้องสมาร์ตโฟนต่อเนื่องโดยรักษาระยะให้เห็นสินค้าจนจบคลิป",
    "music_mood": "แนวเพลงคลอเบาๆ ใต้เสียงพูด หรือ none เมื่อสั่งปิด"
  },
  "speech_and_native_overlay": {
    "thai_script": "บทพูดไทย 32–38 พยางค์ เว้นวรรคแบ่งจังหวะหายใจ 3–4 ช่วง พูดชวนกดถุงส้มมุมซ้ายล่างได้ธรรมชาติ",
    "syllable_count": 35,
    "voice_direction": "โทนเสียงและจังหวะพูดความเร็วปกติธรรมชาติ จบภายใน 9.5 วินาที",
    "hook_text_th": "วลีพาดหัวสั้น 1–2 บรรทัด หรือ null",
    "hook_text_style": "สไตล์ฟอนต์ไทยอ่านง่ายและสีแถบรอง หรือ null",
    "hook_text_placement": "ตำแหน่งวางด้านบน Safe Zone ไม่บังหน้าและสินค้า หรือ null",
    "price_tag_th": null
  },
  "caption_raw": "แคปชั่นภาษาไทยบรรทัดเดียวพร้อมแฮชแท็ก 4–5 แท็ก"
}
`;

export function buildRoundOnePrompt(input: {
  productName: string;
  channelName: string;
  jobIndex: number;
  styleConfig: Record<string, string>;
  seed?: VariationSeed;
}): string {
  if (!Number.isSafeInteger(input.jobIndex) || input.jobIndex < 1) throw new Error('Invalid job index');
  if (!input.productName.trim()) throw new Error('Missing product name');
  const seed = input.seed ?? buildVariationSeed(input.productName, input.jobIndex);
  const values: Record<string, string> = {
    product_name: JSON.stringify(input.productName),
    channel_name_or_none: JSON.stringify(input.channelName || 'none'),
    job_index: String(input.jobIndex),
    compiled_style_overrides: compileActiveStyleOverrides(input.styleConfig),
    seed_review_style_id: seed.review_style_id,
    seed_review_style_desc: seed.review_style_desc,
    seed_spatial_archetype: seed.spatial_archetype,
    seed_wardrobe_archetype: seed.wardrobe_archetype,
    seed_color_harmony: seed.color_harmony,
    seed_lighting_mood: seed.lighting_mood,
    seed_hook_opening: seed.hook_opening,
  };
  return template.replace(/\{\{(product_name|channel_name_or_none|job_index|compiled_style_overrides|seed_review_style_id|seed_review_style_desc|seed_spatial_archetype|seed_wardrobe_archetype|seed_color_harmony|seed_lighting_mood|seed_hook_opening)\}\}/gu, (_, key: string) => values[key]!);
}
