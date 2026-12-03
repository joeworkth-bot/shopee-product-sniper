import {SHARED_PRODUCTION_PROMPT as CREATIVE_DIRECTOR_PROMPT} from './production-prompt-20261013.js';
import {isShopeePromptStudio,validateShopeePromptStudio} from './shopee-prompt-studio.js';
// Verbatim human-supplied Content Studio Prompt, 2026-10-13 (source hash tested).
// Keep the full creative workflow in the editable prompt; no channel-direction variables.
export const PRESET_IDS=['fashion-ugc'] as const;
export const MAX_PRODUCTION_PROMPT_CODE_POINTS=60000;
export const MAX_PRODUCTION_PROMPT_BYTES=160*1024;
export type PromptPresetId=typeof PRESET_IDS[number];
export interface ProductionPrompt {preset:PromptPresetId;text:string}
export const PRESET_CAPTION_POLICY='fashion150-v3' as const;
export const STATELESS_CAPTION_POLICY='stateless150-v2' as const;
export const PREVIOUS_PRESET_CAPTION_POLICY='social150-v1' as const;
export const SHOPEE_CAPTION_POLICY='shopee120-v1' as const;
export type CaptionPolicy=typeof PRESET_CAPTION_POLICY|typeof STATELESS_CAPTION_POLICY|typeof PREVIOUS_PRESET_CAPTION_POLICY|typeof SHOPEE_CAPTION_POLICY|'legacy140-v1';
export const UNIVERSAL_SHOPEE_DISCOVERY_TAGS=['#ของฮิตแอปส้ม','#ของเด็ดแอปส้ม','#ShopeeVideoTH','#ร้านเด็ดแอปส้ม','#ของปังดังในแอปส้ม'] as const;
export const FASHION_DISCOVERY_TAGS=['#ของฮิตแอปส้ม','#ของเด็ดแอปส้ม','#ShopeeVideoTH','#ร้านเด็ดแอปส้ม','#ของปังดังในแอปส้ม','#ShopeeFashion'] as const;
export const FASHION_ARCHETYPES=['FOOTWEAR','APPAREL','BAGS_ACCESSORIES'] as const;
export const FASHION_CAPTION_RULES=`เขียนแคปชั่นภาษาไทยสำหรับ Shopee Video 1 แบบจาก PRODUCT_NAME และ PRODUCT_REFERENCE ของคำขอปัจจุบัน โดยใช้ประเภทสินค้า จุดเด่นที่เห็นจริง และการใช้งานที่มีข้อมูลรองรับ
เปิดด้วยข้อความชวนสนใจ แล้วบอกจุดเด่นหรือประโยชน์ด้วยภาษาธรรมชาติ กระชับ อ่านง่าย ไม่ขายแข็งจนเกินไป เลือกแนวเล่าให้เข้ากับสินค้ารองเท้า กระเป๋า เสื้อผ้า หรือสินค้าแฟชั่นที่จำแนกไว้
ใช้เฉพาะข้อมูลที่ได้รับหรือเห็นจริง ห้ามแต่งราคา โปรโมชั่น ส่วนลด วัสดุ ความนุ่ม ความสบาย ผลลัพธ์ ประสบการณ์ใช้ หรือคุณสมบัติที่ไม่มีหลักฐาน ไม่ใช้ภาพที่สร้างขึ้นยืนยันคุณสมบัติจริง
สุ่มเลือกแฮชแท็กจากรายการนี้ให้ครบ 2 แท็ก โดยไม่ซ้ำกัน:
${FASHION_DISCOVERY_TAGS.join('\n')}
เพิ่มแฮชแท็กเกี่ยวกับสินค้าอีก 2–3 แท็ก จากประเภทสินค้า จุดเด่น หรือการใช้งานที่รองรับจริง ห้ามใช้แท็กไม่เกี่ยวข้องหรือซ้ำกัน รวมทั้งหมด 4–5 แท็ก
วางแฮชแท็กทั้งหมดท้ายแคปชั่น คั่นแต่ละแท็กด้วยช่องว่าง ไม่จำเป็นต้องพึ่ง Chat History เพื่อสุ่มเลือกชุดใหม่ในคำขอนี้
ความยาวรวมต้องอยู่ระหว่าง 140–150 ตัวอักษร และห้ามเกิน 150 เด็ดขาด นับ Unicode code points หลัง NFC และรวมช่องว่างซ้ำเป็นช่องว่างเดียว โดยนับสระ วรรณยุกต์ เครื่องหมาย # ตัวเลข เครื่องหมาย และช่องว่างทั้งหมด
ตรวจความยาวก่อนส่ง หากเกินให้ย่อข้อความหรือแท็กสินค้า หากยังเกินให้ลดแท็กสินค้าจาก 3 เหลือ 2 โดยคงแท็กสุ่มครบ 2 แท็ก หากสั้นกว่า 140 ให้เพิ่มรายละเอียดสินค้าที่รองรับจริงหรือคำชวนดูสินค้าอย่างเป็นธรรมชาติ ห้ามเติมคำซ้ำหรือแต่งข้อมูลเพื่อให้ครบจำนวน
ไม่ใส่ URL หรืออีโมจิ ส่งเฉพาะแคปชั่นพร้อมแฮชแท็กหนึ่งบรรทัดภายใน [POST_TEXT]...[/POST_TEXT] ตามรูปแบบรับผลของ Content Studio ไม่ใส่หัวข้อ เครื่องหมายคำพูด คำอธิบาย จำนวนตัวอักษร หรือตัวเลือกอื่น
แคปชั่นเป็นข้อความสำหรับโพสต์แยกจากบทพูด ห้ามอ่าน hashtag เป็นบทพูดหรือใส่แคปชั่นทั้งชุดลงในวิดีโอ`;
export const UNIVERSAL_CAPTION_RULES=`เขียนแคปชั่นภาษาไทยสำหรับ Shopee Video 1 แบบจาก PRODUCT_NAME และ PRODUCT_REFERENCE ของคำขอปัจจุบัน โดยใช้ประเภทสินค้า จุดเด่นที่เห็นจริง และการใช้งานในชีวิตประจำวันที่มีข้อมูลรองรับ
เปิดด้วยข้อความชวนสนใจ แล้วบอกจุดเด่นหรือประโยชน์ด้วยภาษาธรรมชาติ กระชับ อ่านง่าย ไม่ขายแข็งจนเกินไป เลือกแนวเล่าให้ตรงหมวดสินค้าจริง (เช่น ของใช้ในบ้าน แกตเจ็ต เครื่องมือ บิวตี้ กีฬา ของกินของใช้ หรืออุปกรณ์ทั่วไป)
ใช้เฉพาะข้อมูลที่ได้รับหรือเห็นจริง ห้ามแต่งราคา โปรโมชั่น ส่วนลด ผลลัพธ์เกินจริง สรรพคุณทางการแพทย์ หรือคุณสมบัติที่ไม่มีหลักฐาน และห้ามใช้แท็ก #ShopeeFashion เด็ดขาดสำหรับสินค้าที่ไม่ใช่แฟชั่น
สุ่มเลือกแฮชแท็กกลางของแอปส้มจากรายการนี้ให้ครบ 2 แท็ก โดยไม่ซ้ำกัน:
${UNIVERSAL_SHOPEE_DISCOVERY_TAGS.join('\n')}
เพิ่มแฮชแท็กเกี่ยวกับสินค้าอีก 2–3 แท็ก จากประเภทสินค้า จุดเด่น หรือการใช้งานที่รองรับจริง (ห้ามใช้ #ShopeeFashion) ห้ามใช้แท็กไม่เกี่ยวข้องหรือซ้ำกัน รวมทั้งหมด 4–5 แท็ก
วางแฮชแท็กทั้งหมดท้ายแคปชั่น คั่นแต่ละแท็กด้วยช่องว่าง ไม่จำเป็นต้องพึ่ง Chat History เพื่อสุ่มเลือกชุดใหม่ในคำขอนี้
ความยาวรวมต้องอยู่ระหว่าง 140–150 ตัวอักษร และห้ามเกิน 150 เด็ดขาด นับ Unicode code points หลัง NFC และรวมช่องว่างซ้ำเป็นช่องว่างเดียว โดยนับสระ วรรณยุกต์ เครื่องหมาย # ตัวเลข เครื่องหมาย และช่องว่างทั้งหมด
ตรวจความยาวก่อนส่ง หากเกินให้ย่อข้อความหรือแท็กสินค้า หากยังเกินให้ลดแท็กสินค้าจาก 3 เหลือ 2 โดยคงแท็กกลางครบ 2 แท็ก หากสั้นกว่า 140 ให้เพิ่มรายละเอียดสินค้าที่รองรับจริงหรือคำชวนดูสินค้าอย่างเป็นธรรมชาติ ห้ามเติมคำซ้ำหรือแต่งข้อมูลเพื่อให้ครบจำนวน
ไม่ใส่ URL หรืออีโมจิ ส่งเฉพาะแคปชั่นพร้อมแฮชแท็กหนึ่งบรรทัดภายใน [POST_TEXT]...[/POST_TEXT] ตามรูปแบบรับผลของ Content Studio ไม่ใส่หัวข้อ เครื่องหมายคำพูด คำอธิบาย จำนวนตัวอักษร หรือตัวเลือกอื่น
แคปชั่นเป็นข้อความสำหรับโพสต์แยกจากบทพูด ห้ามอ่าน hashtag เป็นบทพูดหรือใส่แคปชั่นทั้งชุดลงในวิดีโอ`;
export const LEGACY_CAPTION_POLICY='legacy140-v1' as const;
export const PROMPT_PRESETS=[{id:'fashion-ugc' as const,name:'อัตโนมัติทุกหมวดสินค้า (Full-Auto UGC)',shortName:'Full-Auto ทุกหมวด',description:'วางแผนจากภาพสินค้าจริงอัตโนมัติ 2 ขั้นตอน รองรับสินค้าทุกหมวดหมู่ พร้อมพาดหัว FFmpeg',prompt:CREATIVE_DIRECTOR_PROMPT}];
export function presetById(id:PromptPresetId){return PROMPT_PRESETS.find(p=>p.id===id)!;}
const LEGACY_DISCOVERY_TAG_BULLETS='  - #ของฮิตแอปส้ม\n  - #ของเด็ดแอปส้ม\n  - #ShopeeVideoTH\n  - #ร้านเด็ดแอปส้ม\n  - #ของปังดังในแอปส้ม';
const CURRENT_DISCOVERY_TAG_BULLETS=FASHION_DISCOVERY_TAGS.map(t=>`  - ${t}`).join('\n');
const LEGACY_DISCOVERY_TAG_INLINE='#ของฮิตแอปส้ม, #ของเด็ดแอปส้ม, #ShopeeVideoTH, #ร้านเด็ดแอปส้ม, #ของปังดังในแอปส้ม';
const CURRENT_DISCOVERY_TAG_INLINE=FASHION_DISCOVERY_TAGS.join(', ');
export function upgradeDiscoveryTags(text:string):string {
 if(isShopeePromptStudio(text))return text;
 if(/#ShopeeFashion\b/i.test(text))return text;
 const lf=text.replaceAll('\r\n','\n');
 if(!lf.includes(LEGACY_DISCOVERY_TAG_BULLETS)&&!lf.includes(LEGACY_DISCOVERY_TAG_INLINE))return text;
 return lf.replaceAll(LEGACY_DISCOVERY_TAG_BULLETS,CURRENT_DISCOVERY_TAG_BULLETS).replaceAll(LEGACY_DISCOVERY_TAG_INLINE,CURRENT_DISCOVERY_TAG_INLINE);
}
export function productionPrompt(channel:{productionPrompt?:ProductionPrompt|undefined}):ProductionPrompt {return channel.productionPrompt?{...channel.productionPrompt,text:upgradeDiscoveryTags(channel.productionPrompt.text)}:{preset:'fashion-ugc',text:presetById('fashion-ugc').prompt};}
export function validateProductionPrompt(text:string):void {
 if(Array.from(text.trim()).length<100)throw new Error('Prompt ต้องมีรายละเอียดอย่างน้อย 100 ตัวอักษร');
 if(Array.from(text).length>MAX_PRODUCTION_PROMPT_CODE_POINTS||new TextEncoder().encode(text).length>MAX_PRODUCTION_PROMPT_BYTES)throw new Error('Prompt เกิน 60,000 ตัวอักษร หรือ 160 KiB; ไม่มีการตัดข้อความ');
 if(isShopeePromptStudio(text)){validateShopeePromptStudio(text);return;}
 if(/\{\{[^{}]+\}\}/u.test(text))throw new Error('Prompt ไม่ใช้ตัวแปร {{…}}; ระบบแนบชื่อสินค้าและรูปให้อัตโนมัติ');
}
export function presetSnapshot(channel:{revision:number;productionPrompt?:ProductionPrompt|undefined}) {
 const prompt=productionPrompt(channel);
 validateProductionPrompt(prompt.text);
 const captionPolicy=isShopeePromptStudio(prompt.text)?SHOPEE_CAPTION_POLICY:(prompt.text.includes('M. SHOPEE VIDEO PRODUCT CAPTION')||prompt.text.includes('9) SHOPEE CAPTION + HASHTAGS — STRICT OUTPUT CONTRACT')||prompt.text.includes('10) SHOPEE CAPTION + HASHTAGS — STRICT OUTPUT CONTRACT'))?PRESET_CAPTION_POLICY:STATELESS_CAPTION_POLICY;
 return {presetId:prompt.preset,presetName:presetById(prompt.preset).name,template:prompt.text,templateRevision:channel.revision,captionPolicy};
}
export function captionPolicyFor(job:{studio?:{captionPolicy?:CaptionPolicy}}):CaptionPolicy{return job.studio?.captionPolicy??LEGACY_CAPTION_POLICY;}
export function captionTarget(policy:CaptionPolicy){return policy===SHOPEE_CAPTION_POLICY?{min:120,max:150}:policy===LEGACY_CAPTION_POLICY||policy===PRESET_CAPTION_POLICY?{min:140,max:150}:policy===PREVIOUS_PRESET_CAPTION_POLICY?{min:100,max:140}:{min:60,max:135};}
export function captionGuidance(policy:CaptionPolicy){const {min,max}=captionTarget(policy);return policy===PRESET_CAPTION_POLICY?'ต้องมี 140–150 ตัวอักษร · แท็กสุ่ม 2 + แท็กสินค้า 2–3 · รวมเว้นวรรค':policy===LEGACY_CAPTION_POLICY?'ต้องมี 140–150 ตัวอักษรรวม hashtag และเว้นวรรค':`เป้าหมาย ${min}–${max} · รวม hashtag และเว้นวรรคไม่เกิน 150`;}
