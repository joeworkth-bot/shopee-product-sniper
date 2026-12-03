import type { LocalApi } from '../api';
export type { Channel, ContentJob, ContentPlan, ContentSettings, Batch, ContentPackage, ContentRun } from '../../../src/content/contracts';
export type EngagementChannelLimitMode = 'minutes' | 'dailyUploads' | 'customClips';
export type EngagementPolicy = {
  mode: 'off' | 'betweenUploads' | 'scheduled';
  startMode: 'fixed' | 'afterUpload';
  startTime: string;
  endTime: string;
  minSeconds: number;
  maxSeconds: number;
  channelLimitMode?: EngagementChannelLimitMode;
  channelMinutes: number;
  channelMaxClips?: number;
  comments: string[];
};
export class ContentApi {
  constructor(readonly api:LocalApi) {}
  get<T>(path:string):Promise<T> {return this.api.request('/api/v1/content'+path);}
  post<T>(path:string,body:unknown={},key?:string):Promise<T> {return this.api.request('/api/v1/content'+path,{method:'POST',body:JSON.stringify(body),...(key?{headers:{'idempotency-key':key}}:{})});}
  patch<T>(path:string,body:unknown,key?:string):Promise<T> {return this.api.request('/api/v1/content'+path,{method:'PATCH',body:JSON.stringify(body),...(key?{headers:{'idempotency-key':key}}:{})});}
  resumeEngagement<T=unknown>(serial:string,deviceRevision:number,key='engagement-resume-'+crypto.randomUUID()):Promise<T> {return this.post(`/android/engagement/${encodeURIComponent(serial)}/resume`,{deviceRevision},key);}
  async upload(file:File,role:string):Promise<{id:string}> {
    if(file.size>12*1024*1024)throw Error('รูปต้องไม่เกิน 12 MB');
    const base64=await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]!);reader.onerror=reject;reader.readAsDataURL(file);});
    return this.post('/assets',{base64,role});
  }
}
