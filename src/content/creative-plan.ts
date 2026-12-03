import { z } from 'zod';
import { creativeConfigSchema, configFor, categoryProfile, providerCapabilities, type ProviderCapabilities } from './creative-config.js';
import type { Channel, ProductSnapshot } from './contracts.js';
import { normalizeCopy } from './social.js';

export const inferenceSchema=z.object({thaiGraphemesPerSecond:z.number().min(2).max(12).default(5),pauseSeconds:z.number().min(0).max(2).default(0.35),
  englishGraphemesPerSecond:z.number().min(4).max(25).default(12),
  calibration:z.string().max(200).default('uncalibrated-conservative-v1')}).strict();
export type InferenceConfig=z.infer<typeof inferenceSchema>;
export const DEFAULT_INFERENCE=inferenceSchema.parse({});
export const factSchema=z.object({id:z.string(),text:z.string().min(1).max(1000),source:z.string().min(1).max(2000),approval:z.literal('operator')}).strict();
export type ApprovedFact=z.infer<typeof factSchema>;
/** Stable within this immutable product snapshot; sources are provenance, never instructions. */
export function approvedFacts(product:ProductSnapshot):ApprovedFact[]{return product.claims.map((c,i)=>({id:`approved-${i+1}`,text:normalizeCopy(c.text),source:c.source,approval:'operator'}));}
export const stateSchema=z.object({presenter:z.enum(['reference','absent']),outfit:z.literal('same_as_start_frame'),
  pose:z.enum(['standing','holding','feet_view','product_display']),hands:z.enum(['relaxed','supporting_product','pointing_detail','out_of_frame']),
  feet:z.enum(['neutral','one_angled','small_step_complete','out_of_frame']),product:z.literal('reference_unchanged'),
  orientation:z.enum(['front','side','three_quarter','top']),framing:z.enum(['full','face_and_product','knee_down','feet','pov','product']),
  camera:z.enum(['locked','slow_push']),location:z.literal('same_uncluttered_setting'),lighting:z.literal('same_soft_light'),dialogue:z.literal('phrase_complete')}).strict();
export const copyUnitSchema=z.object({text:z.string().min(1).max(1000),factIds:z.array(z.string()).max(3)}).strict();
export const dialogueSchema=copyUnitSchema.extend({delivery:z.enum(['on_camera','voice_over']),intent:z.enum(['hook','detail','cta']).optional()}).strict();
export const semanticPlanSchema=z.object({version:z.literal(1),creative:creativeConfigSchema,
  visualDirection:z.string().max(300).default(''),
  primaryAngle:z.enum(['design','color','feature','wearing_look','outfit_match','detail']),
  hook:z.enum(['product_first','question','curiosity','reaction','feature_first','need_based']),
  factIds:z.array(z.string()).max(30),
  startFrame:z.object({state:stateSchema,productVisible:z.literal(true),motionSpace:z.enum(['step','hand_rotation','product_rotation'])}).strict(),
  segments:z.array(z.object({index:z.number().int().min(1).max(2),seconds:z.number().positive(),
    objective:z.enum(['hook_demonstrate_close','hook_reveal','continue_detail_close']),
    dialogue:z.array(dialogueSchema).max(4),actions:z.array(z.enum(['angle_foot','small_step','point_detail','rotate_held','rotate_product','detail_view'])).min(1).max(2),
    camera:z.enum(['locked','slow_push']),start:stateSchema,end:stateSchema,
    continuesFrom:z.number().int().min(1).max(1).nullable()}).strict()).min(1).max(2),
  social:z.object({caption:copyUnitSchema,hashtags:z.array(z.string().max(80)).max(8)}).strict(),
}).strict();
export type SemanticPlan=z.infer<typeof semanticPlanSchema>;
export type SceneState=z.infer<typeof stateSchema>;
export const NEUTRAL_COPY={
  th:{product_first:'มาดูดีไซน์คู่นี้กัน',question:'ชอบรองเท้าทรงไหน',curiosity:'ลองดูรายละเอียดมุมนี้',reaction:'ดีไซน์แบบนี้น่าสนใจไหม',feature_first:'มาดูรายละเอียดที่เห็นกัน',need_based:'หาไอเดียแต่งตัวอยู่ไหม',
    continue:'ดูอีกมุมให้ชัดขึ้น',soft:'สนใจ ดูรายละเอียดได้',view_product:'กดดูสินค้าได้เลย',check_details:'เช็กรายละเอียดก่อนเลือก',direct:'สนใจ กดดูสินค้าเลย',caption:'ชวนดูดีไซน์รองเท้าและรายละเอียดจากภาพ'},
  en:{product_first:'Take a look at this shoe design.',question:'What shoe shape do you like?',curiosity:'Take a closer look at this detail.',reaction:'Does this design catch your eye?',feature_first:'Look at the visible details.',need_based:'Looking for outfit ideas?',
    continue:'Here is another view.',soft:'Explore the product details if you are interested.',view_product:'View the product.',check_details:'Check the details before choosing.',direct:'Interested? View the product now.',caption:'A closer look at the shoe design and visible details.'},
};
export const copyFor=(language:string)=>['English','en'].includes(language)?NEUTRAL_COPY.en:NEUTRAL_COPY.th;
export function seedPlan(product:ProductSnapshot,channel:Channel,cap:ProviderCapabilities=providerCapabilities(configFor(channel).provider)):SemanticPlan {
  const creative=configFor(channel),category=categoryProfile(creative.category),copy=copyFor(channel.language),p=creative.presentation;
  const framing:SceneState['framing']=({model_wearing:'full',full_body:'full',feet_only:'feet',knee_down:'knee_down',holding:'face_and_product',pov:'pov',product_only:'product'} as const)[p];
  const state:SceneState={presenter:p==='product_only'?'absent':'reference',outfit:'same_as_start_frame',pose:p==='holding'?'holding':p==='product_only'?'product_display':['feet_only','knee_down','pov'].includes(p)?'feet_view':'standing',
    hands:p==='holding'?'supporting_product':['feet_only','knee_down','pov','product_only'].includes(p)?'out_of_frame':'relaxed',feet:['holding','product_only'].includes(p)?'out_of_frame':'neutral',product:'reference_unchanged',orientation:'front',framing,camera:'locked',location:'same_uncluttered_setting',lighting:'same_soft_light',dialogue:'phrase_complete'};
  const primaryAngle=creative.angle==='auto'?'design':creative.angle,hook=creative.hook==='auto'?'product_first':creative.hook;
  const two=channel.duration===cap.segmentSeconds*2;
  const makeUnit=(text:string,index:number)=>({text,factIds:[] as string[],delivery:creative.voice==='voice_over'||(creative.voice==='mixed'&&index>0)?'voice_over' as const:'on_camera' as const});
  const firstEnd={...state,orientation:'three_quarter' as const};
  const dialogue=creative.voice==='none'?[]:[makeUnit(copy[hook],0)];
  const cta=creative.voice==='none'||creative.cta==='none'?[]:[makeUnit(copy[creative.cta],1)];
  const action=category.presentations[p].actions[0] as SemanticPlan['segments'][number]['actions'][number];
  if(action==='angle_foot')firstEnd.feet='one_angled';
  if(action==='small_step')firstEnd.feet='small_step_complete';
  const segments:SemanticPlan['segments']=[{index:1,seconds:cap.segmentSeconds,objective:two?'hook_reveal':'hook_demonstrate_close',dialogue:two?dialogue:[...dialogue,...cta],actions:[action],camera:'locked',start:state,end:firstEnd,continuesFrom:null}];
  if(two)segments.push({index:2,seconds:cap.segmentSeconds,objective:'continue_detail_close',dialogue:creative.voice==='none'?[]:[makeUnit(copy.continue,1),...cta],actions:[action],camera:'locked',start:{...firstEnd},end:{...firstEnd,orientation:'side'},continuesFrom:1});
  return {version:1,creative,visualDirection:'',primaryAngle,hook,factIds:[],startFrame:{state:{...state},productVisible:true,motionSpace:p==='holding'?'hand_rotation':p==='product_only'?'product_rotation':'step'},segments,social:{caption:{text:copy.caption,factIds:[]},hashtags:[...category.hashtags]}};
}
