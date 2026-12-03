import {useEffect,useMemo,useSyncExternalStore} from 'react';
import {ApiError,type LocalApi,type RuntimeControls,type RuntimeControlCommand,type RuntimeCommandReceipt} from '../api';
import {readResource,type ReadResource} from '../read-resources';
export type RuntimeStage='scan'|'production'|'upload';
interface State {data:RuntimeControls|null;pending:boolean;unknown:boolean;stale:boolean;error:string}
const stores=new WeakMap<LocalApi,RuntimeController>();
const unknownMessage='ยังยืนยันผลคำสั่งไม่ได้ · ตรวจคำสั่งเดิม · อ่านสถานะล่าสุดก่อนเปลี่ยนอีกครั้ง';
const actualActive=(data:RuntimeControls)=>Object.values(data.actual).some(stage=>['running','scanning','producing','uploading','in_progress'].includes(stage.state.toLowerCase()));
export class RuntimeController {
 private state:State={data:null,pending:false,unknown:false,stale:false,error:''};
 private listeners=new Set<()=>void>();private release:(()=>void)|null=null;private reading:Promise<void>|null=null;
 private uncertain:RuntimeControlCommand|null=null;private resource:ReadResource<RuntimeControls>;
 constructor(private api:LocalApi){this.resource=readResource(api,'/api/v1/runtime-controls');}
 snapshot=()=>this.state;
 private publish(next:Partial<State>){this.state={...this.state,...next};for(const listener of this.listeners)listener();}
 accept=(data:RuntimeControls)=>{if(this.state.data===data||this.state.data&&data.revision<this.state.data.revision)return;this.publish({data,stale:false});};
 private sync=()=>{const value=this.resource.snapshot();if(value.data)this.accept(value.data);this.publish({stale:value.stale,error:this.uncertain?unknownMessage:value.error});if(this.uncertain&&!value.loading&&!value.error)void this.read();};
 subscribe=(listener:()=>void)=>{this.listeners.add(listener);if(this.listeners.size===1)this.release=this.resource.subscribe(this.sync,{core:true,active:actualActive});return()=>{this.listeners.delete(listener);if(!this.listeners.size){this.release?.();this.release=null;}};};
 private exactReceipt(receipt:RuntimeCommandReceipt,command:RuntimeControlCommand){const saved=receipt.command;return receipt.recorded&&receipt.actionId===command.actionId&&saved?.actionId===command.actionId&&saved.stage===command.stage&&saved.enabled===command.enabled&&saved.revision===command.revision;}
 private async commandReceipt(actionId:string){const resource=readResource<RuntimeCommandReceipt>(this.api,'/api/v1/runtime-controls/commands/'+encodeURIComponent(actionId)),release=resource.subscribe(()=>{});try{return await resource.refresh();}finally{release();}}
 read=():Promise<void>=>{
  if(typeof document!=='undefined'&&document.hidden)return Promise.resolve();
  if(this.reading)return this.reading;
  this.reading=(async()=>{
   try{
    if(this.uncertain){const command=this.uncertain,receipt=await this.commandReceipt(command.actionId);if(!receipt||typeof document!=='undefined'&&document.hidden||!this.exactReceipt(receipt,command)){this.publish({unknown:true,error:unknownMessage});return;}
     this.resource.invalidate(false);const latest=await this.resource.refresh(),snapshot=this.resource.snapshot();if(!latest||snapshot.error||snapshot.stale){this.publish({unknown:true,stale:true,error:unknownMessage});return;}
     this.accept(latest);if(this.uncertain===command)this.uncertain=null;this.publish({unknown:false,error:''});return;
    }
    await this.resource.refresh();this.sync();
   }catch(error){this.publish({stale:true,unknown:!!this.uncertain,error:this.uncertain?unknownMessage:error instanceof Error?error.message:'อ่านสถานะไม่สำเร็จ'});}
   finally{this.reading=null;}
  })();return this.reading;
 };
 toggle=async(stage:RuntimeStage)=>{
  const current=this.state.data,at=current?Date.parse(current.updatedAt):NaN;
  if(!current||this.state.pending||this.state.stale||this.state.unknown||current.state==='applying'||!Number.isFinite(at)||Date.now()-at>45000)return;
  const command:RuntimeControlCommand={stage,enabled:!current.desired[stage],revision:current.revision,actionId:crypto.randomUUID()};this.publish({pending:true,error:''});
  try{const data=await this.api.setRuntimeControl(command.stage,command.enabled,command.revision,command.actionId);this.resource.accept(data);this.accept(data);this.uncertain=null;this.publish({unknown:false,error:''});}
  catch(error){const definite=error instanceof ApiError&&error.status>=400&&error.status<500;if(definite){await this.resource.refresh();this.publish({error:error.message});}else{this.uncertain=command;this.publish({unknown:true,error:unknownMessage});await this.read();}}
  finally{this.publish({pending:false});}
 };
}
export function runtimeController(api:LocalApi){let value=stores.get(api);if(!value){value=new RuntimeController(api);stores.set(api,value);}return value;}
const empty:State={data:null,pending:false,unknown:false,stale:false,error:''};const noSubscribe=()=>()=>{},emptySnapshot=()=>empty,noToggle=async(_stage:RuntimeStage)=>{},noRead=async()=>{};
export function useRuntimeControls(api:LocalApi|null,seed?:RuntimeControls|null,enabled=true){const controller=useMemo(()=>api&&enabled?runtimeController(api):null,[api,enabled]);const state=useSyncExternalStore(controller?.subscribe??noSubscribe,controller?.snapshot??emptySnapshot,controller?.snapshot??emptySnapshot);useEffect(()=>{if(seed)controller?.accept(seed);},[controller,seed]);return {...state,toggle:controller?.toggle??noToggle,reread:controller?.read??noRead};}
