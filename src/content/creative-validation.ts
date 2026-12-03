import { semanticPlanSchema, copyFor, DEFAULT_INFERENCE, type ApprovedFact, type InferenceConfig, type SemanticPlan } from './creative-plan.js';
import { categoryProfile, configurationIssues, type CreativeConfig, type ProviderCapabilities } from './creative-config.js';
import { fitSocial, normalizeCopy, validateMetaSocial, metaHashtags, SHOPEE_VIDEO_COPY_POLICY } from './social.js';
import type {Grounding} from './grounding.js';

export interface ValidationContext {config:CreativeConfig;duration:number;language:string;facts:ApprovedFact[];capabilities:ProviderCapabilities;inference?:InferenceConfig;grounding?:Grounding}
/** Thai grapheme estimate is provisional; never a whitespace word count or an audio-quality claim. */
export function speechSeconds(text:string,language:string,settings=DEFAULT_INFERENCE):number {
  const normalized=normalizeCopy(text);
  if(!normalized)return 0;
  const graphemes=[...new Intl.Segmenter(language==='English'||language==='en'?'en':'th',{granularity:'grapheme'}).segment(normalized)].filter(g=>!/^\s+$/u.test(g.segment)).length;
  return graphemes/(['English','en'].includes(language)?settings.englishGraphemesPerSecond:settings.thaiGraphemesPerSecond)+settings.pauseSeconds;
}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
export function validateCreative(raw:unknown,ctx:ValidationContext):SemanticPlan {
  const plan=semanticPlanSchema.parse(raw),errors=configurationIssues(ctx.config,ctx.duration,ctx.language,ctx.capabilities);
  const category=categoryProfile(ctx.config.category),copy=copyFor(ctx.language),facts=new Map(ctx.facts.map(f=>[f.id,f]));
  const free=!!ctx.grounding,visual=new Set(ctx.grounding?.analysis.observations.map(o=>o.id)??[]),known=(id:string)=>facts.has(id)||visual.has(id);
  if(!same(plan.creative,ctx.config))errors.push('config: planner changed requested controls');
  if(ctx.config.angle!=='auto'&&plan.primaryAngle!==ctx.config.angle)errors.push('angle: requested angle changed');
  if(ctx.config.hook!=='auto'&&plan.hook!==ctx.config.hook)errors.push('hook: requested hook changed');
  if(plan.segments.length!==ctx.duration/ctx.capabilities.segmentSeconds)errors.push('duration: segment count');
  if(new Set(plan.factIds).size!==plan.factIds.length||plan.factIds.some(id=>!known(id)))errors.push('facts: unknown/duplicate plan reference');
  const neutral=new Set<string>(Object.values(copy).map(normalizeCopy));
  function grounded(unit:{text:string;factIds:string[]},where:string):void {
    const text=normalizeCopy(unit.text);
    if(free){
      if(unit.factIds.some(id=>!known(id))||new Set(unit.factIds).size!==unit.factIds.length)errors.push(`${where}: unknown grounded source`);
      // Free wording is reviewed with its sources by the operator, never by a word blacklist.
    }
    else if(unit.factIds.length===0){if(!neutral.has(text))errors.push(`${where}: unsupported claim or unapproved wording`);}
    else if(unit.factIds.length!==1||!facts.has(unit.factIds[0]!)||text!==facts.get(unit.factIds[0]!)?.text)errors.push(`${where}: wording is not supported by its approved fact`);
    if(unit.factIds.some(id=>!plan.factIds.includes(id)))errors.push(`${where}: fact absent from plan references`);
  }
  grounded(plan.social.caption,'caption');
  if(!free&&plan.social.caption.factIds.length===0&&normalizeCopy(plan.social.caption.text)!==copy.caption)errors.push('caption: use approved caption wording');
  const strictCopy=ctx.grounding?.copyPolicy===SHOPEE_VIDEO_COPY_POLICY;
  if(strictCopy)validateMetaSocial(plan.social.caption.text,plan.social.hashtags);
  const allowedTags=strictCopy?metaHashtags(category.hashtags):category.hashtags;
  if(plan.social.hashtags.some(t=>!allowedTags.includes(t)))errors.push('social: unapproved hashtag');
  const fitted=fitSocial(plan.social.caption.text,plan.social.hashtags);
  plan.social.caption.text=fitted.caption;plan.social.hashtags=fitted.hashtags;
  if(!same(plan.startFrame.state,plan.segments[0]?.start))errors.push('start-frame: opening mismatch');
  const presentation=ctx.config.presentation;
  const framing=({model_wearing:'full',full_body:'full',feet_only:'feet',knee_down:'knee_down',holding:'face_and_product',pov:'pov',product_only:'product'} as const)[presentation];
  const motionSpace=presentation==='holding'?'hand_rotation':presentation==='product_only'?'product_rotation':'step';
  const expectedPose=presentation==='holding'?'holding':presentation==='product_only'?'product_display':['feet_only','knee_down','pov'].includes(presentation)?'feet_view':'standing';
  const ctaText=(text:string)=>text===copy[ctx.config.cta as Exclude<typeof ctx.config.cta,'none'>];
  if(ctx.config.voice!=='none'&&ctx.config.cta!=='none'&&!plan.segments.at(-1)!.dialogue.some(d=>free?d.intent==='cta':ctaText(d.text)))errors.push('cta: missing selected ending');
  if(free&&ctx.config.voice!=='none'&&ctx.config.cta!=='none'&&plan.segments.flatMap(s=>s.dialogue).filter(d=>d.intent==='cta').length!==1)errors.push('cta: exactly one final ending required');
  if(strictCopy&&ctx.config.voice!=='none'){
    const dialogue=plan.segments.flatMap(s=>s.dialogue),hooks=dialogue.filter(d=>d.intent==='hook'),details=dialogue.filter(d=>d.intent==='detail');
    if(hooks.length!==1||dialogue[0]?.intent!=='hook')errors.push('hook: exactly one opening first required');
    if(!details.length||details.some(d=>!d.factIds.length))errors.push('detail: required grounded product detail');
    if(new Set(dialogue.map(d=>normalizeCopy(d.text))).size!==dialogue.length)errors.push('dialogue: required parts must have different text');
  }
  if(plan.startFrame.motionSpace!==motionSpace)errors.push('start-frame: motion space does not match presentation');
  plan.segments.forEach((segment,i)=>{
    if(segment.index!==i+1||segment.seconds!==ctx.capabilities.segmentSeconds)errors.push('duration: segment index/seconds');
    if(segment.actions.some(a=>!category.presentations[presentation].actions.includes(a)))errors.push('action: incompatible presentation');
    for(const state of [segment.start,segment.end]){
      if(state.presenter!==(presentation==='product_only'?'absent':'reference')||state.framing!==framing)errors.push('state: presenter/framing conflict');
      if(state.pose!==expectedPose)errors.push('state: pose conflicts with presentation');
      if(['product_only','holding'].includes(presentation)&&state.feet!=='out_of_frame')errors.push('state: feet must be out of frame');
      if(['feet_only','knee_down','product_only'].includes(presentation)&&state.hands!=='out_of_frame')errors.push('state: hands must be out of frame');
      if(presentation==='holding'&&!['supporting_product','pointing_detail'].includes(state.hands))errors.push('state: held product needs hand support');
    }
    if(segment.actions.includes('angle_foot')&&segment.end.feet!=='one_angled'||segment.actions.includes('small_step')&&segment.end.feet!=='small_step_complete')errors.push('state: ending does not reflect foot action');
    if(segment.camera!==segment.start.camera||segment.camera!==segment.end.camera)errors.push('camera: state conflict');
    if(ctx.config.voice==='none'&&segment.dialogue.length)errors.push('voice: no-voice must have empty dialogue');
    if(ctx.config.voice!=='none'&&!segment.dialogue.length)errors.push('voice: missing dialogue');
    let seconds=0;
    segment.dialogue.forEach(unit=>{
      grounded(unit,`segment ${i+1}`);unit.text=normalizeCopy(unit.text);
      if(ctx.config.voice==='on_camera'&&unit.delivery!=='on_camera'||ctx.config.voice==='voice_over'&&unit.delivery!=='voice_over')errors.push('voice: contradictory delivery');
      seconds+=speechSeconds(unit.text,ctx.language,ctx.inference);
      if(/[,…]$|\.\.\.$/u.test(unit.text))errors.push('dialogue: incomplete phrase');
      if(i>0&&(unit.text===copy[plan.hook]||plan.segments[0]!.dialogue.some(d=>d.text===unit.text)))errors.push('continuity: repeated hook/dialogue');
      if(i===0&&plan.segments.length>1&&[copy.soft,copy.view_product,copy.check_details,copy.direct].includes(unit.text))errors.push('continuity: CTA belongs in final segment');
      if(ctx.config.cta==='none'&&[copy.soft,copy.view_product,copy.check_details,copy.direct].includes(unit.text))errors.push('cta: disabled');
      if([copy.soft,copy.view_product,copy.check_details,copy.direct].includes(unit.text)&&ctx.config.cta!=='none'&&unit.text!==copy[ctx.config.cta])errors.push('cta: selected style mismatch');
      if(!free&&unit.factIds.length===0&&![i===0?copy[plan.hook]:copy.continue,...(ctx.config.cta!=='none'&&i===plan.segments.length-1?[copy[ctx.config.cta]]:[])].includes(unit.text))errors.push('dialogue: non-factual wording does not match segment intent');
      if(free){
        if(!unit.intent)errors.push('cta: grounded dialogue intent required');
        if(unit.intent==='cta'&&(ctx.config.cta==='none'||i<plan.segments.length-1||unit!==segment.dialogue.at(-1)))errors.push('cta: disabled or before final segment');
        if(i>0&&unit.intent==='hook')errors.push('continuity: repeated hook intent');
      }
    });
    if(seconds>segment.seconds-0.5)errors.push(`speech: segment ${i+1} exceeds budget (${seconds.toFixed(1)}s estimate)`);
    if(i===0&&segment.continuesFrom!==null)errors.push('continuity: first segment cannot continue');
    if(i>0&&(segment.continuesFrom!==i||!same(segment.start,plan.segments[i-1]!.end)||segment.objective!=='continue_detail_close'))errors.push('continuity: start must consume prior end state');
    if(i===0&&segment.objective!==(plan.segments.length===1?'hook_demonstrate_close':'hook_reveal'))errors.push('objective: invalid opening');
  });
  if(errors.length)throw new Error([...new Set(errors)].join('; '));
  return plan;
}
