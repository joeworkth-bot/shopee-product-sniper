import {z} from 'zod';
import {sha256} from './copy-review.js';
export const TEMPLATE_KEYS=['ref','video','caption'] as const;
export const TEMPLATE_VARIABLES=['product_name','product_url','product_analysis','channel_name','channel_style','duration_seconds'] as const;
export type TemplateValues=Record<typeof TEMPLATE_VARIABLES[number],string>;
const instruction=z.string().trim().min(1).max(3000).superRefine((text,ctx)=>{
 for(const m of text.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g))if(!TEMPLATE_VARIABLES.includes(m[1] as typeof TEMPLATE_VARIABLES[number]))ctx.addIssue({code:'custom',message:'Unknown variable: '+m[1]});
 if(/\{\{|\}\}/.test(text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g,'')))ctx.addIssue({code:'custom',message:'Malformed template variable'});
});
export const promptTemplatesSchema=z.object({ref:instruction,video:instruction,caption:instruction}).strict();
export const promptOverridesSchema=promptTemplatesSchema.partial();
export type PromptTemplates=z.infer<typeof promptTemplatesSchema>;
export const promptTemplateSettingsSchema=z.object({version:z.literal(1),revision:z.number().int().positive(),templates:promptTemplatesSchema}).strict();
export type PromptTemplateSettings=z.infer<typeof promptTemplateSettingsSchema>;
export const DEFAULT_PROMPT_TEMPLATES:PromptTemplates={
 ref:'เตรียม Prompt ภาษาอังกฤษสำหรับภาพ Ref แนวตั้ง 9:16 ของ {{product_name}} ตามสไตล์ {{channel_style}} ใช้รูปสินค้าจริงและรูปพิธีกรตามบทบาท รักษาทรง สี ลาย โลโก้ สายและพื้นรองเท้า จัดฉาก แสง มุมกล้อง และท่าให้เห็นสินค้าชัด พร้อมพื้นที่เคลื่อนไหว ไม่ใส่ข้อความโฆษณาในภาพ',
 video:'เตรียม Prompt ภาษาอังกฤษสำหรับวิดีโอแนวตั้ง 9:16 ยาว {{duration_seconds}} วินาที ของ {{product_name}} ช่อง {{channel_name}} สไตล์ {{channel_style}} ใช้ภาพ Ref เป็นภาพเริ่มต้น ระบุการเคลื่อนไหวรองเท้าและกล้อง เมื่อเปิดเสียงให้มีบทพูดภาษาไทยที่จบในเวลาและ CTA ต่างจากช่องอื่น ใช้เฉพาะรายละเอียดที่ยืนยัน ไม่อ้างความนุ่ม/สบาย/กันลื่นหรือประสบการณ์ที่ไม่ทราบ',
 caption:'เขียนแคปชันภาษาไทยของ {{product_name}} ตามสไตล์ {{channel_style}} พร้อม 3–4 แฮชแท็กที่เกี่ยวข้อง รวมช่องว่างและแท็ก 140–150 Unicode code points ให้มีรายละเอียดที่ยืนยันและคำเชิญชวน ไม่ซ้ำ caption/CTA หรือแฮชแท็กช่องอื่นของสินค้านี้ ห้ามเติมคำซ้ำเพื่อให้ครบความยาว ลิงก์สินค้าเป็นบริบท ไม่ใส่ในแคปชันเว้นแต่ผู้ใช้สั่ง',
};
export const effectiveTemplateSchema=z.object({version:z.literal(1),platform:z.literal('shopee_video'),category:z.literal('shoes'),globalRevision:z.number().int().positive(),channelRevision:z.number().int().positive(),templates:promptTemplatesSchema,hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export type EffectiveTemplateSnapshot=z.infer<typeof effectiveTemplateSchema>;
export function templateSettings(value?:PromptTemplateSettings):PromptTemplateSettings{return value?promptTemplateSettingsSchema.parse(value):{version:1,revision:1,templates:{...DEFAULT_PROMPT_TEMPLATES}};}
export function resolvePromptTemplates(settings:{promptTemplates?:PromptTemplateSettings|undefined},channel:{revision:number;promptOverrides?:z.infer<typeof promptOverridesSchema>|undefined}):EffectiveTemplateSnapshot{
 const global=templateSettings(settings.promptTemplates),overrides=promptOverridesSchema.parse(channel.promptOverrides??{});
 const templates=promptTemplatesSchema.parse({...global.templates,...Object.fromEntries(Object.entries(overrides).filter(([,value])=>value!==undefined))});
 const snapshot={version:1 as const,platform:'shopee_video' as const,category:'shoes' as const,globalRevision:global.revision,channelRevision:channel.revision,templates};
 return {...snapshot,hash:sha256(JSON.stringify(snapshot))};
}
export function validateTemplateSnapshot(raw:unknown):EffectiveTemplateSnapshot{const value=effectiveTemplateSchema.parse(raw);const {hash,...fields}=value;if(sha256(JSON.stringify(fields))!==hash)throw new Error('Template snapshot hash changed');return value;}
export function renderPromptTemplate(template:string,values:TemplateValues):string{
 const parsed=instruction.parse(template);
 return parsed.replace(/\{\{\s*([^{}]+?)\s*\}\}/g,(_m,key:typeof TEMPLATE_VARIABLES[number])=>{if(typeof values[key]!=='string')throw new Error('Missing template value: '+key);return values[key];});
}
export function renderTemplates(snapshot:EffectiveTemplateSnapshot,values:TemplateValues):PromptTemplates{
 validateTemplateSnapshot(snapshot);return {ref:renderPromptTemplate(snapshot.templates.ref,values),video:renderPromptTemplate(snapshot.templates.video,values),caption:renderPromptTemplate(snapshot.templates.caption,values)};
}
