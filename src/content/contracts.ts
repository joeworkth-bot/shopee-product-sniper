import type {AdaptiveReceivePolicy} from './result-poll-policy.js';
import { z } from 'zod';
import { creativeConfigSchema, type CategoryProfile, type ProviderCapabilities } from './creative-config.js';
import { factSchema, inferenceSchema, semanticPlanSchema } from './creative-plan.js';
import { analysisSchema, groundingSchema } from './grounding.js';
import {promptOverridesSchema,promptTemplateSettingsSchema,effectiveTemplateSchema,type EffectiveTemplateSnapshot} from './prompt-templates.js';
import {promptBundleSchema,type PromptBundleOutput} from './prompt-bundle.js';
import {MAX_PRODUCTION_PROMPT_CODE_POINTS,type PromptPresetId,type CaptionPolicy} from './prompt-presets.js';

export const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const RESULT_RECEIVE_DEADLINE_SECONDS=600;
export const channelSchema = z.object({
  name: z.string().trim().min(1).max(100), style: z.string().max(2000).default('UGC'),
  angle: z.string().trim().min(1).max(1000).default('การแต่งตัวประจำวัน'),
  avatarAssetId: identifier.nullable().default(null), presenterAssetId: identifier.nullable().default(null),
  duration: z.union([z.literal(10),z.literal(20)]).default(10), imageFirst: z.boolean().default(true),
  creative: creativeConfigSchema.optional(),
  promptOverrides:promptOverridesSchema.optional(),
  productionPrompt:z.object({preset:z.literal('fashion-ugc'),text:z.string().min(100).refine(text=>Array.from(text).length<=MAX_PRODUCTION_PROMPT_CODE_POINTS,'Prompt เกิน 60,000 ตัวอักษร')}).strict().optional(),
  language: z.string().min(1).max(50).default('ไทย'), audio: z.boolean().default(true), subtitles: z.boolean().default(true),
  metaAccountId: z.literal('meta-main').default('meta-main'),
  deviceId: z.string().max(100).nullable().default(null), publishingAccountId: z.string().max(100).nullable().default(null),
}).strict();
export type ChannelConfig = z.infer<typeof channelSchema>;
export interface Channel extends ChannelConfig { id: string; revision: number; updatedAt: string }
export const settingsSchema = z.object({
  pythonPath: z.string().min(1).max(1024),
  waitSeconds: z.number().int().min(30).max(3600), headed: z.boolean(),
  resultCheckMaxRetries: z.number().int().min(0).max(10).default(3),
  resultCheckDelaySeconds: z.number().int().min(30).max(RESULT_RECEIVE_DEADLINE_SECONDS).default(180),
  inference: inferenceSchema.optional(),
  promptTemplates:promptTemplateSettingsSchema.optional(),
  directPrompt: z.object({revision:z.number().int().positive(),template:z.string().min(100).max(24000)}).strict().optional(),
}).strict();
export type ContentSettings = Omit<z.infer<typeof settingsSchema>,'resultCheckDelaySeconds'|'resultCheckMaxRetries'> & {resultCheckDelaySeconds?:number;resultCheckMaxRetries?:number};
export interface ProductSnapshot { observationId: string; dailyItemId: string; shopId: string; itemId: string; rank: number;
  title: string; productUrl: string; imageUrl: string | null; observedAt: string; productAssetId: string | null;
  claims: Array<{text: string; source: string}> }
export const planSchema = z.object({ script: z.string().max(10000), caption: z.string().max(5000),
  imagePrompt: z.string().max(30000), videoPrompt: z.string().max(120000),
  scenes: z.array(z.object({ description: z.string().max(2000), seconds: z.number().positive().max(30) }).strict()).max(12),
  subtitles: z.array(z.string().max(500)).max(60), model: z.string().max(160),
  creative:z.object({version:z.literal(1),compilerVersion:z.number(),config:creativeConfigSchema,
    category:z.custom<CategoryProfile>(v=>!!v&&typeof v==='object'),provider:z.custom<ProviderCapabilities>(v=>!!v&&typeof v==='object'),
    facts:z.array(factSchema),semantic:semanticPlanSchema,videoPrompts:z.array(z.string().max(30000)).min(1).max(2),
    social:z.object({caption:z.string(),hashtags:z.array(z.string()),text:z.string(),characters:z.number()}).strict(),
    metadata:z.object({attempts:z.number().int().min(0).max(3),failures:z.array(z.string().max(1000)).max(3),fallback:z.boolean(),inference:inferenceSchema,
      category:z.string(),angle:z.string(),hook:z.string(),presentation:z.string(),duration:z.number(),segmentCount:z.number(),characters:z.number(),outcome:z.string()}).strict(),
  }).strict().optional(),
  grounding: groundingSchema.optional(),
  promptBundle:promptBundleSchema.optional(),
}).strict();
export type ContentPlan = z.infer<typeof planSchema>;
export type JobState = 'DRAFT' | 'PREPARING' | 'READY' | 'QUEUED' | 'SUBMITTING' | 'SUBMITTED' | 'WAITING' | 'DEFERRED' | 'DOWNLOADED' | 'NEEDS_REVIEW' | 'NEEDS_FIX' | 'APPROVED' | 'BLOCKED' | 'CANCELLED' | 'FAILED';
export interface ContentJob { id: string; batchId: string; channelId: string; revision: number; state: JobState;
  studio?: { version: 2; workflow:'meta-direct-v1'; sourceRoundId: string; template:string; templateRevision:number; imageSha256?: string; presenterSha256?:string; promptHash?:string; inputHash?:string; freshnessAt?: string; freshnessObservationId?:string;
    dataCheck?:import('./product-data.js').ProductDataCheck;
    presetId?:PromptPresetId;presetName?:string;captionPolicy?:CaptionPolicy;
    archetype?:string|undefined;presentationMode?:'presenter'|'hands_pov'|undefined;hookText?:string|null|undefined;hookBurnedAt?:string|null|undefined;rawVideoSha256?:string|undefined;plannedCaption?:string|null|undefined;planCacheKey?:string|undefined;variantSlot?:1|2|3|undefined;variationSeed?:import('./variation-seed.js').VariationSeed;
    nativePlan?:import('./round-one-plan.js').RoundOnePlan;nativePlanRequestId?:string;nativePostText?:string;nativeRepair?:{parentPrompt:string;conversationUrl:string;errors:string[]};
    shopeePlan?:import('./shopee-turn-plan.js').ShopeeTurnPlan;shopeeCoverRequired?:boolean;shopeeParentRequestId?:string;
    caption:{text:string;characters:number;status:'pending'|'valid'|'invalid';revision:number;repairAttempted:boolean;error:string|null;warning?:string|null;sourceRequestId?:string};videoReceivedAt?:string; videoRequestId?:string;videoConversationUrl?:string;conflict?:string };
  promptTemplates?:EffectiveTemplateSnapshot;
  promptDraft?:{output:PromptBundleOutput;requestId:string;error:string};
  creativeDraft?: {semantic:z.infer<typeof semanticPlanSchema>;grounding:z.infer<typeof groundingSchema>;inference:z.infer<typeof inferenceSchema>;error:string};
  stage: MetaStage; product: ProductSnapshot; channel: Channel; plan: ContentPlan; planLocked: boolean;
  analysis?: {data:z.infer<typeof analysisSchema>;requestId:string;imageSha256:string};
  operationId?: string; runId?: string; corrections?: Partial<Record<MetaStage,number>>;
  conversationUrl: string | null; sceneAssetId: string | null; videoAssetId: string | null;
  coverAssetId?: string | null;
  error: string | null; technical: Record<string, unknown> | null; review: Record<string, unknown> | null;
  createdAt: string; updatedAt: string; submissions: number; checkpoint: Record<string, unknown> | null }
export interface Batch { id: string; dailySetId: string; selectionRevisionId: string; localDate: string;
  purpose?: 'daily'|'rollover';
  sourceRoundId?: string;
  state: 'DRAFT' | 'PREPARING' | 'READY' | 'RUNNING' | 'PAUSED' | 'WAITING_RESULTS' | 'COMPLETE_WITH_ISSUES' | 'COMPLETE'; createdAt: string; jobs: ContentJob[] }
export interface Asset { id: string; role: 'product' | 'presenter' | 'avatar' | 'scene' | 'cover' | 'video'; path: string; mime: string; sha256: string; bytes: number; jobId: string | null; sourceUrl?: string }
export type MetaStage = 'analysis' | 'copy' | 'image' | 'cover' | 'video' | 'ugc' | 'caption';
export interface ContentRun {id:string;batchId:string;kind:'prepare'|'produce';jobIds:string[];state:'RUNNING'|'PAUSED'|'WAITING_RESULTS'|'COMPLETE_WITH_ISSUES'|'COMPLETE';createdAt:string}
export type ResultObservation='no_response'|'no_cover'|'no_video'|'response_in_progress'|'history_unreadable'|'unclassified';
export interface OriginalReadRecovery {attempts:number;maxAttempts:3;startedAt:string;deadline:string;state:'scheduled'|'checking'|'exhausted'|'resolved'}
export interface RequestRecovery {originalRead?:OriginalReadRecovery;observation?:ResultObservation;windowStartedAt?:string;windowDeadline?:string;windowSeconds?:number;maxChecks?:number;checks:number;nextCheckAt:string|null;exhausted:boolean;reason:string;scope:'job'|'account';manual?:boolean}
export interface MetaRequest {receivePolicy?:AdaptiveReceivePolicy;resolution?:{kind:'result_deadline';observation:'no_response'|'no_cover'|'no_video'|'response_in_progress';providerOutcome:'unknown';receiptId:string;at:string};id:string;jobId:string;stage:MetaStage;attempt:number;status:'RESERVED'|'SUBMITTING'|'SUBMITTED'|'WAITING'|'BLOCKED'|'COMPLETED'|'INVALID'|'FAILED';promptHash:string;checkpoint:Record<string,unknown>|null;createdAt:string;updatedAt:string;recovery?:RequestRecovery}
export interface ContentPackage { schemaVersion: 1; id: string; jobId: string; batchId: string; channelId: string; revision: number;
  lineage?: { dailySetId: string; sourceRoundId: string; observationId: string; dailyItemId: string };
  localDate: string; platform: 'shopee_video'; publicationKey: string; video: {file: 'video.mp4'; sha256: string; duration: number};
  cover?: {file:'cover.png'|'cover.jpg'; sha256:string};
  product: {shopId: string; itemId: string; title: string; url: string}; caption: string;
  release: {kind: 'human' | 'automatic'; at: string}; target: {deviceId: string | null; accountId: string | null}; status: 'READY' | 'SUPERSEDED' }
