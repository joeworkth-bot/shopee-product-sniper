import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {ContentStore} from '../content/database.js';
import type {AdbClient} from './adb.js';
import type {AndroidQueue} from './queue.js';

const uri={image:'content://media/external/images/media',video:'content://media/external/video/media'} as const;
type Media={kind:keyof typeof uri;id:number;bytes:number|null;modified:number|null};
type Plan={id:string;serial:string;deviceRevision:number;fingerprint:string;files:Media[];createdAt:string};
export interface GalleryOperation {id:string;planId:string;serial:string;state:'RUNNING'|'COMPLETE'|'NEEDS_ACTION'|'UNKNOWN';deleted:number;remaining:number|null;error:string|null;pending:Media[];updatedAt:string}
const fingerprint=(files:Media[])=>createHash('sha256').update(JSON.stringify(files)).digest('hex');
export function galleryPolicy(store:ContentStore):{revision:number;value:{afterPost:boolean}}{return store.cached('android-gallery:policy')??{revision:1,value:{afterPost:false}};}
export function setGalleryPolicy(store:ContentStore,revision:number,raw:unknown){const value=z.object({afterPost:z.boolean()}).strict().parse(raw);if(galleryPolicy(store).revision!==revision)throw Error('ค่าการลบเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');const next={revision:revision+1,value};store.cache('android-gallery:policy',next);return next;}
/** Numeric MediaStore projection: no user filenames, filesystem globs, recursive deletes or permission bypass. */
export function parseMediaRows(text:string,kind:Media['kind']):Media[]{
 if(text.trim()==='No result found.')return [];
 const rows=text.trim().split(/\r?\n/).map(line=>{const m=line.match(/^Row: \d+ _id=(\d+), _size=(\d+|NULL), date_modified=(\d+|NULL)$/);if(!m)throw Error('อ่านคลังไม่ได้ หรือ Android ไม่อนุญาต · '+line.slice(0,180));const id=Number(m[1]),bytes=m[2]==='NULL'?null:Number(m[2]),modified=m[3]==='NULL'?null:Number(m[3]);if(!Number.isSafeInteger(id)||id<1||(bytes!==null&&!Number.isSafeInteger(bytes))||(modified!==null&&!Number.isSafeInteger(modified)))throw Error('MediaStore identity is unknown');return {kind,id,bytes,modified};});
 if(rows.length>100000||new Set(rows.map(r=>r.id)).size!==rows.length)throw Error('MediaStore inventory is ambiguous');return rows;
}
export class PhoneGallery {
 private active=new Set<string>();private operations=new Set<Promise<void>>();private closing=false;
 constructor(readonly store:ContentStore,readonly queue:AndroidQueue,readonly adb:AdbClient,readonly busy:(serial:string)=>boolean,readonly owned:<T>(serial:string,fn:()=>Promise<T>)=>Promise<T>){}
 private guard(serial:string,revision:number,checkBusy=true){if(this.closing)throw Error('ระบบกำลังหยุด');const d=this.queue.devices().find(d=>d.value.serial===serial);if(!d||d.revision!==revision||!d.value.paused)throw Error('พักโทรศัพท์ที่เลือกและอ่านสถานะล่าสุดก่อนลบ');if(checkBusy&&this.busy(serial)||this.queue.deviceState(serial).lease||this.queue.items().some(j=>j.serial===serial&&['IN_PROGRESS','UNCERTAIN'].includes(j.state)))throw Error('รอการอัปโหลดจบและตรวจงานที่ไม่ทราบผลก่อนลบคลัง');return d;}
 private async read(serial:string):Promise<Media[]>{await this.adb.requireUsb(serial);const files:Media[]=[];for(const kind of ['image','video'] as const){const r=await this.adb.forDevice(serial,['shell','content','query','--uri',uri[kind],'--projection','_id:_size:date_modified'],30000);if(r.stderr.trim())throw Error('Android ไม่อนุญาตให้อ่านคลัง · '+r.stderr.slice(0,180));files.push(...parseMediaRows(r.stdout,kind));}return files.sort((a,b)=>a.kind.localeCompare(b.kind)||a.id-b.id);}
 async preview(serial:string,revision:number){const d=this.guard(serial,revision),files=await this.read(serial);this.guard(serial,revision);const plan:Plan={id:randomUUID(),serial,deviceRevision:revision,fingerprint:fingerprint(files),files,createdAt:new Date().toISOString()};this.store.cache('android-gallery:plan:'+plan.id,plan);return {id:plan.id,serial,name:d.value.name,deviceRevision:revision,images:files.filter(f=>f.kind==='image').length,videos:files.filter(f=>f.kind==='video').length,bytes:files.reduce((n,f)=>n+(f.bytes??0),0),createdAt:plan.createdAt};}
 operation(id:string):GalleryOperation {const op=this.store.cached<GalleryOperation>('android-gallery:operation:'+id);if(!op)throw Error('ไม่พบคำสั่งลบคลัง');if(op.state==='RUNNING'&&!this.active.has(id)){op.state='UNKNOWN';op.error='ระบบเริ่มใหม่ระหว่างลบ · ตรวจคลังใหม่ก่อนดำเนินการ';this.save(op);}return op;}
 command(id:string){const command=this.store.cached<{id:string}>('android-gallery:command:'+id);if(!command)throw Error('ยังไม่พบคำสั่งเดิม · ห้ามส่งคำสั่งลบซ้ำโดยยังไม่ตรวจคลัง');return this.operation(command.id);}
 private save(op:GalleryOperation){op.updatedAt=new Date().toISOString();this.store.cache('android-gallery:operation:'+op.id,op);}
 start(commandId:string,planId:string,deviceRevision:number){
  const prior=this.store.cached<{planId:string;deviceRevision:number;id:string}>('android-gallery:command:'+commandId);if(prior){if(prior.planId!==planId||prior.deviceRevision!==deviceRevision)throw Error('Idempotency command conflict');return this.operation(prior.id);}
  const plan=this.store.cached<Plan>('android-gallery:plan:'+planId),age=plan?Date.now()-Date.parse(plan.createdAt):NaN;if(!plan||plan.deviceRevision!==deviceRevision||!Number.isFinite(age)||age<0||age>300000)throw Error('ข้อมูลคลังหมดอายุ กรุณาตรวจคลังใหม่');this.guard(plan.serial,deviceRevision);
  if(this.store.cached('android-gallery:used-plan:'+planId))throw Error('แผนนี้เริ่มลบแล้ว · ตรวจสถานะคำสั่งเดิม');
  const op:GalleryOperation={id:randomUUID(),planId,serial:plan.serial,state:'RUNNING',deleted:0,remaining:null,error:null,pending:[],updatedAt:new Date().toISOString()};
  this.store.db.transaction(()=>{this.save(op);this.store.cache('android-gallery:command:'+commandId,{planId,deviceRevision,id:op.id});this.store.cache('android-gallery:used-plan:'+planId,op.id);}).immediate();this.active.add(op.id);
  const work=this.execute(plan,op);this.operations.add(work);void work.finally(()=>{this.active.delete(op.id);this.operations.delete(work);});return {...op};
 }
 private async execute(plan:Plan,op:GalleryOperation){let deleting=false;try{await this.owned(plan.serial,async()=>{
  this.guard(plan.serial,plan.deviceRevision,false);if(fingerprint(await this.read(plan.serial))!==plan.fingerprint)throw Error('คลังเปลี่ยนหลังตรวจ กรุณาตรวจใหม่ก่อนลบ');
  for(const kind of ['image','video'] as const){const files=plan.files.filter(f=>f.kind===kind);for(let offset=0;offset<files.length;offset+=50){this.guard(plan.serial,plan.deviceRevision,false);const chunk=files.slice(offset,offset+50),before=await this.read(plan.serial);this.guard(plan.serial,plan.deviceRevision,false);if(!chunk.every(f=>before.some(b=>b.kind===f.kind&&b.id===f.id&&b.bytes===f.bytes&&b.modified===f.modified)))throw Error('ไฟล์เปลี่ยนระหว่างลบ หยุดเพื่อตรวจคลังใหม่');op.pending=chunk;this.save(op);deleting=true;
    const selection="'("+chunk.map(f=>`(_id=${f.id} AND ${f.bytes===null?'_size IS NULL':`_size=${f.bytes}`} AND ${f.modified===null?'date_modified IS NULL':`date_modified=${f.modified}`})`).join(' OR ')+")'";
    const result=await this.adb.forDevice(plan.serial,['shell','content','delete','--uri',uri[kind],'--where',selection],30000);if(result.stderr.trim()||result.stdout.trim())throw Error('Android ลบคลังไม่สำเร็จ · '+(result.stderr||result.stdout).slice(0,180));
    const after=await this.read(plan.serial);if(chunk.some(f=>after.some(a=>a.kind===f.kind&&a.id===f.id)))throw Error('ยังพบไฟล์หลังคำสั่งลบ · หยุดตรวจ');op.deleted+=chunk.length;op.pending=[];this.save(op);deleting=false;
  }}op.remaining=(await this.read(plan.serial)).length;op.state='COMPLETE';this.save(op);
 });}catch(e){op.state=deleting?'UNKNOWN':'NEEDS_ACTION';op.error=e instanceof Error?e.message:'ลบคลังไม่สำเร็จ';try{const current=await this.read(plan.serial);op.remaining=current.length;op.deleted=plan.files.filter(f=>!current.some(c=>c.kind===f.kind&&c.id===f.id)).length;}catch{/* Unknown is never zero. */}this.save(op);}}
 async stop(){this.closing=true;await Promise.allSettled([...this.operations]);}
}
