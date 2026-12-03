import { z } from 'zod';

export const creativeConfigSchema=z.object({
  version:z.literal(1).default(1), category:z.literal('shoes').default('shoes'), provider:z.literal('meta').default('meta'),
  sellingStyle:z.enum(['ugc','soft_sell','direct_sell','lifestyle']).default('ugc'),
  angle:z.enum(['auto','design','color','feature','wearing_look','outfit_match','detail']).default('auto'),
  hook:z.enum(['auto','product_first','question','curiosity','reaction','feature_first','need_based']).default('auto'),
  presentation:z.enum(['model_wearing','feet_only','knee_down','full_body','holding','pov','product_only']).default('model_wearing'),
  voice:z.enum(['on_camera','voice_over','mixed','none']).default('on_camera'),
  personality:z.enum(['friendly','bright','confident','fashion','minimal','premium']).default('friendly'),
  energy:z.enum(['low','medium','high']).default('medium'),
  cta:z.enum(['none','soft','view_product','check_details','direct']).default('soft'),
}).strict();
export type CreativeConfig=z.infer<typeof creativeConfigSchema>;
export const DEFAULT_CREATIVE=creativeConfigSchema.parse({});

export interface ProviderCapabilities {
  id:string;version:number;segmentSeconds:number;durations:readonly number[];aspectRatio:string;
  references:readonly string[];maxReferences:number;startFrame:boolean;
  dialogue:'prompt_requested'|'unsupported';lipSync:'prompt_requested'|'unsupported';
  continuation:'unverified'|'start_frame';assembly:'unverified'|'provider';languages:readonly string[];
}
export const META_CAPABILITIES:ProviderCapabilities={id:'meta',version:1,segmentSeconds:10,durations:[10,20],aspectRatio:'9:16',
  references:['product','presenter','scene'],maxReferences:3,startFrame:true,dialogue:'prompt_requested',lipSync:'prompt_requested',
  continuation:'unverified',assembly:'unverified',languages:['ไทย','th','Thai','English','en']};
export function providerCapabilities(id:string):ProviderCapabilities {
  if(id!==META_CAPABILITIES.id)throw new Error('Unsupported creative provider');
  return structuredClone(META_CAPABILITIES);
}
export function executionBlock(cap:ProviderCapabilities,seconds:number):string|null {
  if(!cap.durations.includes(seconds))return 'Provider duration unsupported';
  if(seconds>cap.segmentSeconds && (cap.continuation==='unverified'||cap.assembly==='unverified'))
    return '20 วินาที: ดูแผนและ Prompt ได้ แต่ระงับการผลิตจนยืนยันการต่อเนื่องและประกอบคลิปผ่าน Meta';
  return null;
}
export interface CategoryProfile {id:string;version:number;anchors:readonly string[];hashtags:readonly string[];
  presentations:Record<CreativeConfig['presentation'],{frame:string;actions:readonly string[]}>}
const shoes:CategoryProfile={id:'shoes',version:1,
  anchors:['silhouette','toe shape','reference color','logo placement','upper / strap geometry','sole proportions','correct left/right shoe count'],
  hashtags:['#รองเท้า','#แฟชั่น'],presentations:{
    model_wearing:{frame:'Presenter wearing the reference shoes; shoes clearly visible, face visible for speech, room for one small step.',actions:['angle_foot','small_step','point_detail']},
    feet_only:{frame:'Both feet and shoes only; leave space for a foot angle. No upper body.',actions:['angle_foot','small_step']},
    knee_down:{frame:'Knee-down view of both legs and shoes; leave floor space.',actions:['angle_foot','small_step']},
    full_body:{frame:'Full body presenter with face and both shoes visible; simple outfit, room for one step.',actions:['small_step','angle_foot','point_detail']},
    holding:{frame:'Presenter holds one reference shoe stably; face and product visible; leave hand space to rotate.',actions:['rotate_held','point_detail']},
    pov:{frame:'Believable first-person view of hands, feet and shoes preparing a try-on; no extra limbs.',actions:['angle_foot','point_detail']},
    product_only:{frame:'Reference product alone with uncluttered space for a slow product rotation; no presenter.',actions:['rotate_product','detail_view']},
  }};
export function categoryProfile(id:string):CategoryProfile {if(id!==shoes.id)throw new Error('Unsupported category');return structuredClone(shoes);}
export function configFor(channel:{creative?:CreativeConfig|undefined;audio:boolean}):CreativeConfig {
  return creativeConfigSchema.parse(channel.creative??{...DEFAULT_CREATIVE,voice:channel.audio?'on_camera':'none'});
}
export function configurationIssues(config:CreativeConfig,duration:number,language:string,cap=providerCapabilities(config.provider)):string[] {
  const errors:string[]=[];
  if(!cap.durations.includes(duration))errors.push('Choose 10 or 20 seconds');
  if(!cap.languages.includes(language))errors.push('Unsupported planner language: use ไทย or English');
  if(['on_camera','mixed'].includes(config.voice)&&['feet_only','knee_down','pov','product_only'].includes(config.presentation))errors.push('ภาพไม่เห็นหน้าผู้พูด: เลือก Voice Over หรือ No Voice');
  if(config.voice!=='none'&&cap.dialogue==='unsupported')errors.push('Provider does not support dialogue');
  return errors;
}
