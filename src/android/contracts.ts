import {z} from 'zod';
import {identifier} from '../content/contracts.js';

export const iso=z.iso.datetime();
export const checksum=z.string().regex(/^[a-f0-9]{64}$/);
export const usbSerial=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
export const accountUsername=z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/);
import {WORK_DELAY_PRESETS} from './work-delay.js';
export {WORK_DELAY_PRESETS} from './work-delay.js';
export const workDelayPresetSchema=z.enum(['continuous','1-5','5-10','10-15']);
export type WorkDelayPreset=z.infer<typeof workDelayPresetSchema>;
export const MAX_SHOPEE_DAILY_VIDEO_LIMIT=50;
export const androidPolicySchema=z.object({enabled:z.boolean(),productionEnabled:z.boolean(),publishingEnabled:z.boolean(),
 timezone:z.literal('Asia/Bangkok'),startHour:z.literal(5),endHour:z.literal(23),dailyLimit:z.number().int().min(1).max(MAX_SHOPEE_DAILY_VIDEO_LIMIT),
 minDelaySeconds:z.number().int().min(0).max(900),maxDelaySeconds:z.number().int().min(0).max(900),
 operationSeconds:z.literal(900)}).strict().refine(v=>v.minDelaySeconds<=v.maxDelaySeconds,'Delay range invalid')
 .refine(v=>v.minDelaySeconds>=300&&v.maxDelaySeconds<=600||Object.values(WORK_DELAY_PRESETS).some(p=>p.minDelaySeconds===v.minDelaySeconds&&p.maxDelaySeconds===v.maxDelaySeconds),'Unsupported delay range');
export type AndroidPolicy=z.infer<typeof androidPolicySchema>;
export const uploadOrderSchema=z.object({batchSize:z.union([z.literal(5),z.literal(10),z.literal(15),z.literal(20),z.literal(25),z.literal(30),z.literal(35),z.literal(40),z.literal(45),z.literal(50),z.null()])}).strict();
export type UploadOrder=z.infer<typeof uploadOrderSchema>;
export const DEFAULT_ANDROID_POLICY:Readonly<AndroidPolicy>=Object.freeze({enabled:false,productionEnabled:false,publishingEnabled:false,
 timezone:'Asia/Bangkok',startHour:5,endHour:23,dailyLimit:20,minDelaySeconds:300,maxDelaySeconds:600,operationSeconds:900});
export const deviceSchema=z.object({serial:usbSerial,name:z.string().trim().min(1).max(100),systemPort:z.number().int().min(8200).max(8299),paused:z.boolean()}).strict();
export type AndroidDevice=z.infer<typeof deviceSchema>;
export const bindingSchema=z.object({channelId:identifier,channelRevision:z.number().int().positive(),serial:usbSerial,
 accountId:accountUsername,order:z.number().int().min(1).max(100),enabled:z.boolean(),paused:z.boolean()}).strict();
export type AndroidBinding=z.infer<typeof bindingSchema>;
export const candidateSchema=z.object({packageId:identifier,sourceHash:checksum,channelId:identifier,channelRevision:z.number().int().positive(),
 serial:usbSerial,accountId:accountUsername,dailySetId:identifier,localDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
 shopId:z.string().regex(/^\d+$/),itemId:z.string().regex(/^\d+$/),videoSha256:checksum,freshnessAt:iso,readyAt:iso,rank:z.number().int().nonnegative()}).strict();
export type QueueCandidate=z.infer<typeof candidateSchema>;
export type QueueState='READY'|'IN_PROGRESS'|'UNCERTAIN'|'SENT'|'VERIFIED'|'BLOCKED'|'SUPPRESSED'|'FAILED';
export interface QueueItem extends QueueCandidate {state:QueueState;attemptId:string|null;cooldownSeconds:number|null;error:string|null;cleanup:'NONE'|'PENDING'|'COMPLETE';cleanupAfterSubmission?:true;updatedAt:string;admission?:{localDate:string;observationId:string;verifiedAt:string};uploadTurn?:{id:string;revision:number}}
export interface AndroidLease {packageId:string;serial:string;token:string;startedAt:string;deadlineAt:string;reconcile:boolean;testWindowRevision?:number;completionWindowRevision?:number}

export function validTime(at:string):number {iso.parse(at);const n=Date.parse(at);if(!Number.isFinite(n))throw Error('Invalid Android clock');return n;}
export function inPublishingWindow(at:string):boolean {const local=new Date(validTime(at)+7*3600000);return local.getUTCHours()>=5&&local.getUTCHours()<23;}
