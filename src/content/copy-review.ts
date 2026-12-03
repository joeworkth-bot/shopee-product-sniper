import {createHash} from 'node:crypto';
import type {ContentPlan} from './contracts.js';
import {normalizeCopy} from './social.js';
export function ctaText(plan:ContentPlan):string {return plan.promptBundle?.output.cta??plan.creative?.semantic.segments.flatMap(s=>s.dialogue).filter(d=>d.intent==='cta').map(d=>d.text).join(' ' )??'';}
/** Detect the same ending despite whitespace, punctuation and Thai polite suffixes. */
export function ctaKey(text:string):string {
 return normalizeCopy(text).toLocaleLowerCase('th').replace(/[\p{P}\p{S}\s]/gu,'').replace(/(?:(?:นะคะ|นะครับ|ครับผม|ค่ะ|ครับ|คะ|นะ|จ้ะ|จ้า))+$/u,'');
}
export function duplicateCta(a:ContentPlan,b:ContentPlan):boolean {const key=ctaKey(ctaText(a));return !!key&&key===ctaKey(ctaText(b));}
export const sha256=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export function copyReviewHash(plan:ContentPlan):string {
 if(plan.promptBundle)return sha256(JSON.stringify({...plan,grounding:plan.grounding?{...plan.grounding,review:undefined}:undefined}));
 return sha256(JSON.stringify({semantic:plan.creative?.semantic,grounding:plan.grounding?{...plan.grounding,review:undefined}:undefined,script:plan.script,caption:plan.caption,imagePrompt:plan.imagePrompt,videoPrompts:plan.creative?.videoPrompts}));
}
