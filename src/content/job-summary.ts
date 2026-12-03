import type {ContentJob} from './contracts.js';
import {PROMPT_PRESETS} from './prompt-presets.js';
import {productionPublicStatus,type ProductionPublicStatus,type ProductionStatusContext} from './production-status.js';

/** Explicit list boundary: immutable prompts/credentials/media bodies never leave through this DTO. */
export interface JobListSummary {
 id:string;revision:number;state:ContentJob['state'];publicStatus?:ProductionPublicStatus;stage:string;updatedAt:string;
 product:{shopId:string;itemId:string;title:string};channel:{id:string;name:string;deviceId:string|null;accountId:string|null};
 promptPresetName:string;videoAssetId:string|null;videoReceivedAt:string|null;
}
export function jobSummary(job:ContentJob,context:ProductionStatusContext={}):JobListSummary {
 return {id:job.id,revision:job.revision,state:job.state,publicStatus:productionPublicStatus(job,context),stage:job.stage,updatedAt:job.updatedAt,
  product:{shopId:job.product.shopId,itemId:job.product.itemId,title:job.product.title},
  channel:{id:job.channelId,name:job.channel.name,deviceId:job.channel.deviceId??null,accountId:job.channel.publishingAccountId??null},
  promptPresetName:job.studio?.presetName??PROMPT_PRESETS.find(p=>p.id===job.studio?.presetId)?.name??'ไม่ระบุพรีเซ็ต',
  videoAssetId:job.videoAssetId,videoReceivedAt:job.studio?.videoReceivedAt??null};
}
export function compactChannel<T extends {productionPrompt?:unknown;promptOverrides?:unknown;creative?:unknown}>(channel:T){
 const {productionPrompt:_,promptOverrides:__,creative:___,...metadata}=channel;return metadata;
}
