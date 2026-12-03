import {randomUUID,createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {z} from 'zod';
import {channelSchema,identifier,type Channel} from '../content/contracts.js';
import type {ContentService} from '../content/service.js';
import {channelControl,setChannelControl,ensureLifecycle} from '../content/lifecycle.js';
import {presetById,validateProductionPrompt,productionPrompt} from '../content/prompt-presets.js';
import {AndroidQueue} from './queue.js';
import {AndroidCoordinator} from './coordinator.js';
import {inspectAndroid,type AndroidInspection} from './inspection.js';
import {inspectAccount,listAccounts,selectAccount,type AccountProof} from './accounts.js';
import {accountUsername} from './contracts.js';
import {dailyEligibleItems} from '../content/daily.js';
export interface AndroidOperation {id:string;kind:string;state:'RUNNING'|'COMPLETE'|'NEEDS_ACTION';serial:string;createdAt:string;updatedAt:string;error:string|null;proof:AccountProof|null;inspection:AndroidInspection|null;result:unknown}
export class AndroidManagement {
 private pending=new Set<Promise<unknown>>();private closing=false;
 private rememberProof(proof:AccountProof,version:string|null){
  const suffix=proof.serial+':'+proof.accountId,key='android-switch-capability:v2:'+suffix,bindingHash=bindingFingerprint(this.queue.bindings().map(b=>b.value),proof.serial);
  if(proof.switchingVerified&&validSwitchCapability(proof.capability,proof.accountId))this.service.store.cache(key,{...proof.capability,version:2,serial:proof.serial,accountId:proof.accountId,bindingHash,verifiedAt:proof.verifiedAt,appVersion:version} satisfies SwitchingEvidence);
  const ready=validSwitchEvidence(this.service.store.cached<SwitchingEvidence>(key),proof.serial,proof.accountId,bindingHash);
  this.service.store.cache('account-proof:'+suffix,{...proof,switchingVerified:ready});
 }
 constructor(readonly service:ContentService,readonly queue:AndroidQueue,readonly coordinator:AndroidCoordinator){ensureLifecycle(service.store);for(const op of this.operations())if(op.state==='RUNNING'){op.state='NEEDS_ACTION';op.error='โปรแกรมหยุดระหว่างดำเนินการ ตรวจสถานะและบัญชีใหม่ก่อนดำเนินการต่อ';this.save(op);}}
 operations():AndroidOperation[]{return this.service.store.db.prepare("SELECT json FROM content_operations WHERE kind>='android-' AND kind<'android.' AND (rowid IN (SELECT rowid FROM content_operations WHERE kind>='android-' AND kind<'android.' ORDER BY rowid DESC LIMIT 100) OR json_extract(json,'$.state') IN ('RUNNING','NEEDS_ACTION')) ORDER BY rowid DESC").all().map(r=>JSON.parse((r as {json:string}).json) as AndroidOperation);}
 operation(id:string):AndroidOperation{identifier.parse(id);const row=this.service.store.db.prepare('SELECT json FROM content_operations WHERE id=? AND kind LIKE ?').get(id,'android-%') as {json:string}|undefined;if(!row)throw Error('Operation missing');return JSON.parse(row.json) as AndroidOperation;}
 save(op:AndroidOperation){op.updatedAt=new Date().toISOString();this.service.store.db.prepare('INSERT INTO content_operations VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(op.id,'android-'+op.kind,JSON.stringify(op));}
 private begin(commandId:string,kind:string,serial:string,body:unknown):{op:AndroidOperation;fresh:boolean}{
  identifier.parse(commandId);const hash=createHash('sha256').update(JSON.stringify([kind,serial,body])).digest('hex'),store=this.service.store;
  return store.db.transaction(()=>{const old=store.cached<{hash:string;id:string}>('android-command:'+commandId);if(old){if(old.hash!==hash)throw Error('Idempotency command conflict');return {op:this.operation(old.id),fresh:false};}
   const op:AndroidOperation={id:randomUUID(),kind,state:'RUNNING',serial,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),error:null,proof:null,inspection:null,result:null};this.save(op);store.cache('android-command:'+commandId,{hash,id:op.id});return {op,fresh:true};}).immediate();
 }
 inspect(commandId:string,serial:string,onboarding=false,accountId?:string):AndroidOperation {
  if(this.closing)throw Error('Android management is stopping');
  const {op,fresh}=this.begin(commandId,onboarding?'onboarding':'inspect',serial,{serial,onboarding,accountId});if(!fresh)return op;
  const work=(async()=>{try{
   op.proof=await this.coordinator.inspectPhone(serial,async phone=>{op.inspection=await inspectAndroid(this.coordinator.adb,serial);return accountId?selectAccount(phone,accountId):onboarding?listAccounts(phone):inspectAccount(phone);});
   this.service.store.db.transaction(()=>{this.service.store.cache('device-inspection:'+serial,{inspection:op.inspection,proof:op.proof});this.rememberProof(op.proof!,op.inspection!.shopee.version);
    const c=this.service.store.channels().find(c=>c.deviceId===serial&&c.publishingAccountId===op.proof!.accountId);if(c&&!this.queue.bindings().some(b=>b.value.channelId===c.id))this.queue.putBinding(0,{channelId:c.id,channelRevision:c.revision,serial,accountId:op.proof!.accountId,order:Math.max(0,...this.queue.bindings().filter(b=>b.value.serial===serial).map(b=>b.value.order))+1,enabled:true,paused:false});op.state='COMPLETE';this.save(op);
   })();
  }catch(e){op.state='NEEDS_ACTION';op.error=e instanceof Error?e.message:'Phone inspection failed';}finally{this.save(op);}})();this.pending.add(work);void work.finally(()=>this.pending.delete(work));return op;
 }
 readiness(c:Channel){const control=channelControl(this.service.store,c.id),binding=this.queue.bindings().find(b=>b.value.channelId===c.id),proof=c.deviceId&&c.publishingAccountId?this.service.store.cached<AccountProof>('account-proof:'+c.deviceId+':'+c.publishingAccountId):undefined;const missing:string[]=[];
  if(!c.presenterAssetId||!this.service.store.asset(c.presenterAssetId)||!existsSync(this.service.store.asset(c.presenterAssetId)?.path??''))missing.push('รูปตัวละคร');
  try{validateProductionPrompt(productionPrompt(c).text);}catch{missing.push('Prompt');}
  if(!binding)missing.push('การผูกบัญชีและโทรศัพท์');if(!proof||proof.accountId!==c.publishingAccountId)missing.push('ตรวจบัญชีบนโทรศัพท์');
  if(c.deviceId&&!this.queue.switchingReady(c.deviceId))missing.push('ทดสอบสลับบัญชีจริงบน Shopee เวอร์ชันปัจจุบัน');
  return {control,binding:binding??null,ready:missing.length===0,missing};
 }
 status(includeQueue=true){return {policy:this.queue.policy(),uploadOrder:this.queue.uploadOrder(),devices:this.queue.devices().map(d=>({...d,inspection:this.service.store.cached('device-inspection:'+d.value.serial)??null,busy:this.coordinator.isBusy(d.value.serial),queueState:this.queue.deviceState(d.value.serial),uploadProgress:this.queue.uploadProgress(d.value.serial)})),channels:this.service.store.channels().map(c=>({channel:c,...this.readiness(c)})),queue:includeQueue?this.queue.items():[],operations:includeQueue?this.operations():[]};}
 finalize(commandId:string,raw:unknown):AndroidOperation {
  const body=z.object({operationId:identifier,accountId:accountUsername,name:z.string().trim().min(1).max(100),presenterAssetId:identifier,prompt:z.string().min(100).max(64000),order:z.number().int().min(1).max(100),expectedChannelRevision:z.number().int().min(0).default(0),expectedControlRevision:z.number().int().min(0).default(0),expectedBindingRevision:z.number().int().min(0).default(0)}).strict().parse(raw),inspection=this.operation(body.operationId);
  return this.launch(commandId,'finalize',inspection.serial,body,async()=>{if(inspection.state!=='COMPLETE'||!inspection.proof||!inspection.proof.accounts.includes(body.accountId)||Date.now()-Date.parse(inspection.proof.verifiedAt)>300000)throw Error('ตรวจบัญชีใหม่ก่อนเพิ่มช่อง');validateProductionPrompt(body.prompt);const asset=this.service.store.asset(body.presenterAssetId);if(asset?.role!=='presenter'||!existsSync(asset.path))throw Error('Presenter image missing');
   return this.coordinator.inspectPhone(inspection.serial,async phone=>{const proof=await selectAccount(phone,body.accountId);return this.service.store.db.transaction(()=>{
    const existing=this.service.store.channels().find(c=>c.publishingAccountId===proof.accountId);if(existing&&channelControl(this.service.store,existing.id).state!=='ARCHIVED')throw Error('บัญชีนี้มีช่องอยู่แล้ว');if(existing&&(existing.revision!==body.expectedChannelRevision||channelControl(this.service.store,existing.id).revision!==body.expectedControlRevision||(this.queue.bindings().find(b=>b.value.channelId===existing.id)?.revision??0)!==body.expectedBindingRevision))throw Error('ช่องเดิมเปลี่ยน กรุณาอ่านสรุปใหม่ก่อนคืนช่อง');
    const priorConfig=existing?Object.fromEntries(Object.entries(existing).filter(([key])=>!['id','revision','updatedAt'].includes(key))):{};const id=existing?.id??randomUUID(),config=channelSchema.parse({...priorConfig,name:body.name,presenterAssetId:body.presenterAssetId,productionPrompt:this.service.sharedProductionPrompt()??{preset:'fashion-ugc',text:body.prompt},subtitles:false,deviceId:proof.serial,publishingAccountId:proof.accountId});
    const next:Channel={...config,id,revision:(existing?.revision??0)+1,updatedAt:new Date().toISOString()};this.service.store.putChannel(next);
    const oldBinding=this.queue.bindings().find(b=>b.value.channelId===id);this.queue.putBinding(oldBinding?.revision??0,{channelId:id,channelRevision:oldBinding?.value.serial===proof.serial?oldBinding.value.channelRevision:next.revision,serial:proof.serial,accountId:proof.accountId,order:body.order,enabled:true,paused:false});
    setChannelControl(this.service.store,id,channelControl(this.service.store,id).revision,'ACTIVE');this.service.store.cache('device-inspection:'+proof.serial,{inspection:inspection.inspection,proof});this.rememberProof(proof,inspection.inspection?.shopee.version??null);return {channelId:id,restored:!!existing};
   }).immediate();});
  });
 }
 move(commandId:string,id:string,raw:unknown){const body=z.object({operationId:identifier,channelRevision:z.number().int().positive(),bindingRevision:z.number().int().positive(),controlRevision:z.number().int().min(0),order:z.number().int().min(1).max(100)}).strict().parse(raw),inspection=this.operation(body.operationId);
  return this.launch(commandId,'move',inspection.serial,{id,...body},async()=>{const channel=this.service.store.channel(id),control=channelControl(this.service.store,id),binding=this.queue.bindings().find(b=>b.value.channelId===id);if(!channel||!binding||channel.revision!==body.channelRevision||binding.revision!==body.bindingRevision||control.revision!==body.controlRevision||control.state!=='PAUSED')throw Error('พักช่องและอ่าน revision ใหม่ก่อนย้ายเครื่อง');if(this.queue.items().some(p=>p.channelId===id&&(['IN_PROGRESS','UNCERTAIN'].includes(p.state)||['VERIFIED','SENT'].includes(p.state)&&p.cleanup==='PENDING')))throw Error('ตรวจผลงานที่ส่งหรือยังไม่ทราบผลก่อนย้ายเครื่อง');if(inspection.state!=='COMPLETE'||!inspection.proof?.accounts.includes(channel.publishingAccountId!)||Date.now()-Date.parse(inspection.proof.verifiedAt)>300000)throw Error('ตรวจบัญชีเดิมบนเครื่องปลายทางใหม่');return this.coordinator.inspectPhone(inspection.serial,async phone=>{const proof=await selectAccount(phone,channel.publishingAccountId!);return this.service.store.db.transaction(()=>{const current=this.service.store.channel(id)!,b=this.queue.bindings().find(b=>b.value.channelId===id)!;if(current.revision!==body.channelRevision||b.revision!==body.bindingRevision||channelControl(this.service.store,id).revision!==body.controlRevision||this.queue.items().some(p=>p.channelId===id&&(['IN_PROGRESS','UNCERTAIN'].includes(p.state)||['VERIFIED','SENT'].includes(p.state)&&p.cleanup==='PENDING')))throw Error('Binding changed during verification');const next={...current,revision:current.revision+1,deviceId:proof.serial,updatedAt:new Date().toISOString()};this.service.store.putChannel(next);this.queue.putBinding(b.revision,{...b.value,channelRevision:next.revision,serial:proof.serial,order:body.order});this.rememberProof(proof,inspection.inspection?.shopee.version??null);this.service.store.cache('device-inspection:'+proof.serial,{inspection:inspection.inspection,proof});return {channelId:id,serial:proof.serial,state:'PAUSED',existingJobsRetainOriginalTarget:true};}).immediate();});});
 }

 setState(id:string,revision:number,state:'ACTIVE'|'PAUSED'){
  const c=this.service.store.channel(id);if(!c)throw Error('Channel missing');if(state==='ACTIVE'&&!this.readiness(c).ready)throw Error('ตั้งค่าและตรวจบัญชีให้ครบก่อนเปิดช่อง');
  if(channelControl(this.service.store,id).state==='ARCHIVED')throw Error('คืนช่องผ่านการตรวจบัญชีใหม่ในขั้นตอนเพิ่มช่อง');
  return setChannelControl(this.service.store,id,revision,state,'human');
 }
 defaults(){return {prompt:presetById('fashion-ugc').prompt};}
 preview(operationId:string,accountId:string){const op=this.operation(operationId);accountUsername.parse(accountId);if(op.state!=='COMPLETE'||!op.proof?.accounts.includes(accountId)||Date.now()-Date.parse(op.proof.verifiedAt)>300000)throw Error('ตรวจบัญชีก่อนดูสรุป');const existing=this.service.store.channels().find(c=>c.publishingAccountId===accountId),daily=this.service.selection.read(new Date().toISOString()),deferred=new Date(Date.now()+7*3600000).getUTCHours()>=23,round=daily.sourceRoundId?this.service.repos.rounds.get(daily.sourceRoundId):null,awaitingScan=!round||round.purpose!=='normal'||!daily.items.some(i=>this.service.repos.observations.isQualified(i.observationId))||daily.status==='closed';
  const missing=awaitingScan?0:dailyEligibleItems(this.service,daily).filter(i=>!existing||!this.service.store.db.prepare('SELECT 1 FROM studio_claims WHERE daily_set_id=? AND product_id=? AND channel_id=?').get(daily.dailySetId,i.shopId+':'+i.itemId,existing.id)&&!this.queue.suppressed(daily.dailySetId!,i.shopId+':'+i.itemId,existing.id)).length;
  return {serial:op.serial,accountId,restore:existing&&channelControl(this.service.store,existing.id).state==='ARCHIVED'?existing:null,expectedChannelRevision:existing?.revision??0,expectedControlRevision:existing?channelControl(this.service.store,existing.id).revision:0,expectedBindingRevision:existing?this.queue.bindings().find(b=>b.value.channelId===existing.id)?.revision??0:0,duplicate:!!existing&&channelControl(this.service.store,existing.id).state!=='ARCHIVED',missing:deferred?0:missing,deferred,awaitingScan,verificationExpiresAt:new Date(Date.parse(op.proof.verifiedAt)+300000).toISOString()};
 }
 launch(commandId:string,kind:string,serial:string,body:unknown,fn:()=>Promise<unknown>){if(this.closing)throw Error('Management stopping');const {op,fresh}=this.begin(commandId,kind,serial,body);if(!fresh)return op;const work=(async()=>{try{op.result=await fn();op.state='COMPLETE';}catch(e){op.state='NEEDS_ACTION';op.error=(e as Error).message;}finally{this.save(op);}})();this.pending.add(work);void work.finally(()=>this.pending.delete(work));return op;}
 async stop(){this.closing=true;await Promise.allSettled([...this.pending]);}
}
import {bindingFingerprint,validSwitchCapability,validSwitchEvidence,type SwitchingEvidence} from './compatibility.js';
