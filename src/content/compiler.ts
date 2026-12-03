import { categoryProfile, configFor, providerCapabilities, type CreativeConfig, type ProviderCapabilities } from './creative-config.js';
import { approvedFacts, DEFAULT_INFERENCE, type InferenceConfig, type SemanticPlan } from './creative-plan.js';
import { validateCreative } from './creative-validation.js';
import { fitSocial } from './social.js';
import type { Channel, ContentPlan, ProductSnapshot } from './contracts.js';
import {validateBinding,type Grounding} from './grounding.js';
import {validatePromptBundle} from './prompt-bundle.js';

export const COMPILER_VERSION=1;
const actions:Record<string,string>={angle_foot:'Angle one foot to show the shoe.',small_step:'Take one small controlled step.',point_detail:'Point once to a visible product detail.',rotate_held:'Slowly rotate the held shoe.',rotate_product:'Slowly rotate the product.',detail_view:'Hold a clear detail view.'};
const state=(s:SemanticPlan['startFrame']['state'])=>`frame=${s.framing}; pose=${s.pose}; hands=${s.hands}; feet=${s.feet}; angle=${s.orientation}`;
export function compileVoice(voice:CreativeConfig['voice'],dialogue:SemanticPlan['segments'][number]['dialogue'],language:string,cap:ProviderCapabilities):string {
  if(voice==='none')return 'Silent video. No speech, narration, vocalization or mouth-speaking animation.';
  if(cap.dialogue==='unsupported')throw new Error('Provider does not support dialogue');
  return `Speak only the exact dialogue in ${language}. ${dialogue.some(d=>d.delivery==='on_camera')&&cap.lipSync!=='unsupported'?'Visible presenter speaks on-camera units; request synchronized lip movement.':''} ${dialogue.some(d=>d.delivery==='voice_over')?'Narration units are off-camera voice-over; no mouth movement for those units.':''}`;
}
export function compilePlan(raw:unknown,product:ProductSnapshot,channel:Channel,model:string,
  metadata:{attempts:number;failures:string[];fallback:boolean;inference:InferenceConfig}={attempts:0,failures:[],fallback:false,inference:DEFAULT_INFERENCE},grounding?:Grounding):ContentPlan {
  const config=configFor(channel),cap=providerCapabilities(config.provider),category=categoryProfile(config.category),facts=approvedFacts(product);
  const bound=grounding?validateBinding(grounding,product,channel):undefined;
  const plan=validateCreative(raw,{config,duration:channel.duration,language:channel.language,facts,capabilities:cap,inference:metadata.inference,...(bound?{grounding:bound}:{})});
  const identity=config.presentation==='product_only'?'Product reference is authoritative. No presenter.':'Presenter reference fixes identity; product reference fixes product appearance.';
  const fidelity=`Preserve ${category.anchors.join(', ')}. No invented features, claims, logos, anatomy or product substitution.`;
  const imagePrompt=[`FORMAT: ${cap.aspectRatio} start frame.`, `REFERENCE PRIORITY: ${identity}`,
    `PRESENTATION: ${category.presentations[config.presentation].frame}`,`CREATIVE: ${plan.primaryAngle}; ${config.sellingStyle}; ${config.personality}; ${config.energy} energy.`,
    `OPENING STATE: ${state(plan.startFrame.state)}.`,`MOTION SPACE: ${plan.startFrame.motionSpace.replaceAll('_',' ')}; prepare ${actions[plan.segments[0]!.actions[0]!]}`,
    `FIDELITY: ${fidelity}`, plan.visualDirection?`DIRECTION: ${plan.visualDirection}`:'', 'No captions, prices or promotional text in the still image.'].filter(Boolean).join('\n');
  const videoPrompts=plan.segments.map(segment=>{
    const dialogue=segment.dialogue.map(d=>`[${d.delivery==='on_camera'?'Visible presenter':'Narration'}] ${JSON.stringify(d.text)}`).join('\n');
    const audio=compileVoice(config.voice,segment.dialogue,channel.language,cap);
    return [`FORMAT: Vertical ${cap.aspectRatio}, one ${segment.seconds}-second segment (${segment.index}/${plan.segments.length}).`,
      `REFERENCE PRIORITY: ${identity} Use the start-frame image as the opening visual.`,
      `OPENING STATE: ${state(segment.start)}.`,segment.continuesFrom?`CONTINUITY: consume segment ${segment.continuesFrom} end state above. No new hook or reintroduction. Do not generate independently; continuation reference/assembly must be supported before execution.`:'',
      `PRESENTATION: ${config.presentation}; ${config.sellingStyle}; ${config.personality}; ${config.energy} energy. Main angle: ${plan.primaryAngle}. Hook: ${segment.index===1?plan.hook:'none'}. CTA: ${segment.index===plan.segments.length?config.cta:'none'}.`,
      `ACTIONS: ${segment.actions.map((a,i)=>`${i+1}. ${actions[a]}`).join(' ')}`,
      `CAMERA: ${segment.camera.replaceAll('_',' ')}; no cuts or scene changes.`,
      dialogue?`EXACT DIALOGUE:\n${dialogue}`:'',`VOICE: ${audio}`,
      `TEXT: ${channel.subtitles&&config.voice!=='none'?'Subtitles only from exact dialogue, correctly spelled.':'No subtitles or text overlays.'}`,
      `ENDING: ${state(segment.end)}. Finish spoken phrases.`, plan.visualDirection?`DIRECTION: ${plan.visualDirection}`:'',
      `FIDELITY: ${fidelity} Same outfit, setting, light. No extra claims or personal experience.`].filter(Boolean).join('\n');
  });
  const social=fitSocial(plan.social.caption.text,plan.social.hashtags),script=plan.segments.flatMap(s=>s.dialogue.map(d=>d.text)).join('\n');
  return {script,caption:social.text,imagePrompt,videoPrompt:videoPrompts[0]!,scenes:plan.segments.map(s=>({description:s.objective,seconds:s.seconds})),
    subtitles:channel.subtitles?plan.segments.flatMap(s=>s.dialogue.map(d=>d.text)):[],model,
    creative:{version:1,compilerVersion:bound?2:COMPILER_VERSION,config,category,provider:cap,facts,semantic:plan,videoPrompts,social,
      metadata:{...metadata,category:category.id,angle:plan.primaryAngle,hook:plan.hook,presentation:config.presentation,duration:channel.duration,segmentCount:plan.segments.length,characters:social.characters,outcome:bound?'grounded_review_required':metadata.fallback?'fallback_review_required':'validated'}},...(bound?{grounding:bound}:{})};
}
/** Recompile at mutation/submission boundaries; snapshots may never bypass the validator. */
export function validateCompiled(plan:ContentPlan,product:ProductSnapshot,channel:Channel):ContentPlan {
  if(plan.promptBundle)return validatePromptBundle(plan,product,channel);
  if(!plan.creative)throw new Error('Legacy prompt: create a new job revision before generation');
  const rebuilt=compilePlan(plan.creative.semantic,product,channel,plan.model,plan.creative.metadata,plan.grounding);
  if(JSON.stringify(rebuilt)!==JSON.stringify(plan))throw new Error('Creative snapshot or compiled prompt mismatch; regenerate the plan');
  return rebuilt;
}
