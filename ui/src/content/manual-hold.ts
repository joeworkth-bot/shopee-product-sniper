import {useMemo,useSyncExternalStore} from 'react';
import {ApiError,type LocalApi} from '../api.js';
import {invalidateApiReads,readResource} from '../read-resources.js';

export interface ManualHoldPreview {fingerprint:string;requestId:string;outcome:'unknown';jobIds:string[];productId:string;dailySetId:string;title:string;localDate:string;channels:Array<{jobId:string;channelId:string;name:string}>}
export interface ManualHoldResult {outcome:'unknown';requestId:string;jobIds:string[];productId:string;dailySetId:string;at:string}
export interface ManualHoldAvailability {available:boolean;reason:string|null;preview:ManualHoldPreview|null}
export interface ManualHoldReceipt {actionId:string;recorded:boolean;command:{requestHash:string;result:ManualHoldResult}|null}
interface HoldBody {fingerprint:string;operatorNotFound:true;acknowledgeUnknown:true}
interface Command {actionId:string;body:HoldBody;hash:string;preview:ManualHoldPreview}
export interface ManualHoldState {availability:ManualHoldAvailability|null;previewAt:number|null;stale:boolean;reading:boolean;pending:boolean;unknown:boolean;error:string;result:ManualHoldResult|null}
const empty:ManualHoldState={availability:null,previewAt:null,stale:false,reading:false,pending:false,unknown:false,error:'',result:null};
const stores=new WeakMap<LocalApi,Map<string,ManualHoldController>>();
const unknownMessage='ยังไม่ทราบผลคำสั่ง · ตรวจใบรับคำสั่งเดิมก่อน ไม่ส่งคำสั่งซ้ำ';
const visible=()=>typeof document==='undefined'||!document.hidden;
const localDay=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const sortedIds=(ids:string[])=>[...ids].sort();
function exactResult(result:ManualHoldResult|null|undefined,preview:ManualHoldPreview){return !!result&&result.outcome==='unknown'&&result.requestId===preview.requestId&&result.productId===preview.productId&&result.dailySetId===preview.dailySetId&&Array.isArray(result.jobIds)&&JSON.stringify(sortedIds(result.jobIds))===JSON.stringify(sortedIds(preview.jobIds))&&Number.isFinite(Date.parse(result.at));}
export async function manualHoldRequestHash(id:string,body:HoldBody){const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([id,body])));return Array.from(new Uint8Array(digest),value=>value.toString(16).padStart(2,'0')).join('');}
export function manualHoldPreviewLifetime(at=Date.now()){const local=new Date(at+7*3600000),midnight=Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate()+1)-7*3600000;return Math.max(0,Math.min(45000,midnight-at));}

/** A pending/unknown mutation belongs to the API and job, independently of a drawer lease. */
export class ManualHoldController {
 private state:ManualHoldState={...empty};private listeners=new Set<()=>void>();private command:Command|null=null;private reading:Promise<void>|null=null;private freshnessTimer:ReturnType<typeof setTimeout>|null=null;
 constructor(private api:LocalApi,readonly jobId:string){}
 snapshot=()=>this.state;
 private publish(next:Partial<ManualHoldState>){this.state={...this.state,...next};for(const listener of this.listeners)listener();}
 subscribe=(listener:()=>void)=>{this.listeners.add(listener);if(this.state.unknown&&!this.state.pending)void this.readReceipt();return()=>{this.listeners.delete(listener);};};
 private path(suffix:string){return '/api/v1/content/jobs/'+encodeURIComponent(this.jobId)+'/manual-hold'+suffix;}
 private async get<T>(path:string){
  if(!visible())throw new Error('แท็บถูกซ่อน · อ่านเงื่อนไขใหม่เมื่อกลับมา');
  const resource=readResource<T>(this.api,path),release=resource.subscribe(()=>{});
  try{const data=await resource.refresh(),state=resource.snapshot();if(!visible()||!data||state.error||state.stale||state.loading)throw new Error(state.error||'อ่านข้อมูลไม่สำเร็จ · อ่านเงื่อนไขใหม่');return data;}
  finally{release();}
 }
 private expirePreview(){if(this.freshnessTimer)clearTimeout(this.freshnessTimer);this.freshnessTimer=setTimeout(()=>{this.freshnessTimer=null;this.publish({stale:true});},manualHoldPreviewLifetime());(this.freshnessTimer as unknown as {unref?:()=>void}).unref?.();}
 invalidatePreview=()=>{if(this.state.availability?.preview&&!this.state.pending&&!this.state.unknown&&!this.state.result)this.publish({stale:true});};
 preview=():Promise<void>=>{
  if(this.state.pending||this.state.unknown||this.state.result)return Promise.resolve();if(this.reading)return this.reading;
  this.publish({reading:true,stale:true,error:''});
  this.reading=(async()=>{try{const availability=await this.get<ManualHoldAvailability>(this.path('/preview'));if(availability.available&&availability.preview?.localDate!==localDay()){this.publish({availability,previewAt:Date.now(),stale:true,error:'ชุดนี้เป็นคนละวันแล้ว · อ่านเงื่อนไขใหม่'});return;}this.publish({availability,previewAt:Date.now(),stale:false,error:''});this.expirePreview();}catch(error){this.publish({stale:true,error:error instanceof Error?error.message:'อ่านเงื่อนไขไม่สำเร็จ'});}finally{this.reading=null;this.publish({reading:false});}})();return this.reading;
 };
 confirm=async(operatorNotFound:boolean,acknowledgeUnknown:boolean)=>{
  const preview=this.state.availability?.preview,age=this.state.previewAt===null?Infinity:Date.now()-this.state.previewAt;
  if(preview&&preview.localDate!==localDay()){this.publish({stale:true,error:'ชุดนี้เป็นคนละวันแล้ว · อ่านเงื่อนไขใหม่'});return;}
  if(!operatorNotFound||!acknowledgeUnknown||!preview||!this.state.availability?.available||this.state.stale||this.state.error||this.state.reading||this.state.pending||this.state.unknown||this.state.result||age>45000||preview.localDate!==localDay()||!visible())return;
  this.publish({pending:true,error:''});let uncertain=false;
  try{
   const body:HoldBody={fingerprint:preview.fingerprint,operatorNotFound:true,acknowledgeUnknown:true},command:Command={actionId:crypto.randomUUID(),body,hash:await manualHoldRequestHash(this.jobId,body),preview};this.command=command;
   const result=await this.api.request<ManualHoldResult>(this.path(''),{method:'POST',headers:{'idempotency-key':command.actionId},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
   if(!exactResult(result,preview))throw new Error('ผลคำสั่งไม่ตรงกับสินค้าที่ตรวจไว้');
   this.accept(result);
  }catch(error){
   const definite=error instanceof ApiError&&error.status>=400&&error.status<500;
   if(definite){this.command=null;this.publish({stale:true,error:error.message});}
   else if(this.command){uncertain=true;this.publish({unknown:true,error:unknownMessage});}
   else this.publish({stale:true,error:error instanceof Error?error.message:'เตรียมคำสั่งไม่สำเร็จ'});
  }finally{this.publish({pending:false});}
  if(uncertain&&this.listeners.size&&visible())await this.readReceipt();
 };
 private accept(result:ManualHoldResult){if(this.freshnessTimer)clearTimeout(this.freshnessTimer);this.freshnessTimer=null;invalidateApiReads(this.api,false);this.publish({result,unknown:false,error:'',stale:true});}
 readReceipt=():Promise<void>=>{
  if(!this.state.unknown||!this.command||this.state.pending||!visible())return Promise.resolve();if(this.reading)return this.reading;
  const command=this.command;this.publish({reading:true});
  this.reading=(async()=>{try{const receipt=await this.get<ManualHoldReceipt>(this.path('/commands/'+encodeURIComponent(command.actionId)));if(this.command!==command)return;
   if(receipt.recorded!==true||receipt.actionId!==command.actionId||receipt.command?.requestHash!==command.hash||!exactResult(receipt.command?.result,command.preview)){this.publish({unknown:true,error:unknownMessage});return;}
   this.accept(receipt.command!.result);
  }catch{if(this.command===command)this.publish({unknown:true,error:unknownMessage});}finally{this.reading=null;this.publish({reading:false});}})();return this.reading;
 };
}
export function manualHoldController(api:LocalApi,id:string){let scope=stores.get(api);if(!scope){scope=new Map();stores.set(api,scope);}let controller=scope.get(id);if(!controller){controller=new ManualHoldController(api,id);scope.set(id,controller);}return controller;}
export function useManualHold(api:LocalApi,id:string){const controller=useMemo(()=>manualHoldController(api,id),[api,id]);const state=useSyncExternalStore(controller.subscribe,controller.snapshot,controller.snapshot);return {...state,preview:controller.preview,confirm:controller.confirm,readReceipt:controller.readReceipt,invalidatePreview:controller.invalidatePreview};}
