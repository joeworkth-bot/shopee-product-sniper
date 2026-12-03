import type {ContentPackage} from '../content/contracts.js';
import type {AndroidUsbTransport,DeliveryReceipt,DeviceBinding,PublicationReceipt,SubmissionReceipt} from '../content/delivery.js';
import type {AdbClient} from './adb.js';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {contained,digest} from '../content/media.js';
import {acquireLock,atomicJson} from '../files.js';
const safeId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const bindingSchema=z.object({channelId:safeId,serial:safeId,accountId:z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/)}).strict();
const receiptSchema=z.object({packageId:safeId,serial:safeId,remotePath:z.string(),sha256:sha,verifiedAt:z.iso.datetime()}).strict();
const nonempty=z.string().min(1).refine(value=>value.trim().length>0);
const submittedReceiptSchema=z.object({publicationKey:nonempty,packageId:safeId,channelId:safeId,accountId:bindingSchema.shape.accountId,
  serial:safeId,shopId:z.string().regex(/^\d+$/),itemId:z.string().regex(/^\d+$/),attemptId:nonempty.max(100),
  status:z.literal('SENT'),sentAt:z.iso.datetime(),evidence:z.array(nonempty).min(1)}).strict();
const recordSchema=z.object({version:z.literal(1),packageId:safeId,revision:z.number().int().positive(),sha256:sha,binding:bindingSchema,remotePath:z.string(),receipt:receiptSchema.nullable(),cleanupRequested:z.boolean().default(false),deleted:z.boolean()}).strict();
type TransferRecord=z.infer<typeof recordSchema>;
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const base='/sdcard/Movies/ShopeeSniperV2';
const album=(id:string)=>'sv'+hash(safeId.parse(id)).slice(0,12);
const remotePath=(id:string,revision:number,sum:string,serial:string,isolate=false)=>`${base}/${hash(serial).slice(0,16)}/${isolate?album(id)+'/':''}${id}_r${revision}_${sum.slice(0,16)}.mp4`;
export class UsbTransport implements AndroidUsbTransport {
  constructor(readonly adb:AdbClient,readonly root:string,readonly stateRoot:string,readonly isolate=false){}
  private file(id:string,target:DeviceBinding):string{
    safeId.parse(id);bindingSchema.parse(target);mkdirSync(this.stateRoot,{recursive:true});
    return contained(this.stateRoot,join(this.stateRoot,hash(JSON.stringify([id,target.channelId,target.serial,target.accountId]))+'.json'));
  }
  private load(id:string,target:DeviceBinding):TransferRecord|null{
    const file=this.file(id,target);if(!existsSync(file))return null;
    const record=recordSchema.parse(JSON.parse(readFileSync(file,'utf8')));
    if(record.packageId!==id||record.binding.channelId!==target.channelId||record.binding.serial!==target.serial||record.binding.accountId!==target.accountId
      ||record.remotePath!==remotePath(id,record.revision,record.sha256,target.serial,this.isolate))throw new Error('Transfer identity or path conflict');
    if(record.receipt&&(record.receipt.packageId!==id||record.receipt.serial!==target.serial
      ||record.receipt.sha256!==record.sha256||record.receipt.remotePath!==record.remotePath))throw new Error('Receipt identity conflict');
    return record;
  }
  private validate(content:ContentPackage,target:DeviceBinding):void{
    bindingSchema.parse(target);safeId.parse(content.id);safeId.parse(content.channelId);sha.parse(content.video.sha256);
    if(content.status!=='READY'||content.platform!=='shopee_video'||content.channelId!==target.channelId
      ||content.target.deviceId!==target.serial||content.target.accountId!==target.accountId
      ||!Number.isSafeInteger(content.revision)||content.revision<1)throw new Error('Delivery target binding conflict');
  }
  private async locked<T>(target:DeviceBinding,fn:()=>Promise<T>):Promise<T>{
    bindingSchema.parse(target);mkdirSync(this.stateRoot,{recursive:true});
    const release=acquireLock(this.stateRoot,`usb-${hash(target.serial)}.owner.json`);
    try{await this.adb.requireUsb(target.serial);return await fn();}finally{release();}
  }
  private async paths(target:DeviceBinding,create=false,id?:string):Promise<void>{
    const paths=['/sdcard/Movies',base,`${base}/${hash(target.serial).slice(0,16)}`,...(this.isolate&&id?[`${base}/${hash(target.serial).slice(0,16)}/${album(id)}`]:[])];
    const commands=paths.map((path,index)=>(create&&index>0?`mkdir -p ${path} && `:'')+`resolved=$(readlink -f ${path}) && [ "$resolved" = "${path.replace('/sdcard','/storage/emulated/0')}" ] && printf "%s\\n" "$resolved"`);
    const resolved=(await this.adb.forDevice(target.serial,['shell','sh','-c',`'${commands.join(' && ')}'`])).stdout.trim().split(/\r?\n/);
    if(resolved.length!==paths.length||paths.some((path,index)=>resolved[index]!==path.replace('/sdcard','/storage/emulated/0')))throw new Error('Android owned path redirected');
  }
  private async exists(serial:string,path:string):Promise<boolean>{
    const result=(await this.adb.forDevice(serial,['shell','sh','-c',`'if [ -e ${path} ] || [ -L ${path} ]; then printf exists; else printf missing; fi'`])).stdout.trim();
    if(result!=='exists'&&result!=='missing')throw new Error('Unknown remote file state');return result==='exists';
  }
  private async checksum(serial:string,path:string):Promise<string>{
    const expected=path.replace('/sdcard','/storage/emulated/0');
    const command=`resolved=$(readlink -f ${path}) && if [ "$resolved" = "${expected}" ]; then sha256sum ${path}; else printf redirected; fi`;
    const sum=(await this.adb.forDevice(serial,['shell','sh','-c',`'${command}'`],120000)).stdout.trim().split(/\s+/)[0];
    if(sum==='redirected')throw new Error('Android file path redirected');
    return sha.parse(sum);
  }
  private async inspect(record:TransferRecord):Promise<DeliveryReceipt|null>{
    await this.paths(record.binding);
    if(record.deleted||record.cleanupRequested)return null;
    if(!await this.exists(record.binding.serial,record.remotePath))return null;
    if(await this.checksum(record.binding.serial,record.remotePath)!==record.sha256)throw new Error('Remote video checksum conflict');
    if(!record.receipt){record.receipt={packageId:record.packageId,serial:record.binding.serial,remotePath:record.remotePath,sha256:record.sha256,verifiedAt:new Date().toISOString()};atomicJson(this.file(record.packageId,record.binding),record);}
    return record.receipt;
  }
  async transfer(content:ContentPackage,target:DeviceBinding):Promise<DeliveryReceipt>{
    content=structuredClone(content);target=structuredClone(target);
    this.validate(content,target);
    return this.locked(target,async()=>{
      const local=contained(this.root,join(this.root,'channels',content.channelId,content.localDate,'ready',content.id,'video.mp4'));
      if(!/^\d{4}-\d{2}-\d{2}$/.test(content.localDate)||!statSync(local).isFile()||statSync(local).size===0)throw new Error('Missing owned package video');
      if(await digest(local)!==content.video.sha256)throw new Error('Local video checksum conflict');
      let record=this.load(content.id,target);
      if(record&&(record.sha256!==content.video.sha256||record.revision!==content.revision||record.deleted||record.cleanupRequested))throw new Error('Transfer revision already reserved, deleted or pending cleanup');
      await this.paths(target,true,content.id);
      if(record){const ready=await this.inspect(record);if(ready)return ready;}
      else{
        record={version:1,packageId:content.id,revision:content.revision,sha256:content.video.sha256,binding:{...target},remotePath:remotePath(content.id,content.revision,content.video.sha256,target.serial,this.isolate),receipt:null,cleanupRequested:false,deleted:false};
        if(await this.exists(target.serial,record.remotePath))throw new Error('Unowned destination already exists');
        atomicJson(this.file(content.id,target),record);
      }
      const partial=record.remotePath+'.partial';
      if(await this.exists(target.serial,partial)){
        if(await this.checksum(target.serial,partial)!==record.sha256)throw new Error('Partial transfer checksum conflict; inspect before recovery');
      }else{
        await this.adb.forDevice(target.serial,['push',local,partial],120000);
        if(await this.checksum(target.serial,partial)!==record.sha256)throw new Error('Transferred video checksum conflict');
      }
      if(await digest(local)!==record.sha256)throw new Error('Local video changed during transfer');
      await this.paths(target);await this.adb.forDevice(target.serial,['shell','mv','-n','--',partial,record.remotePath]);
      const receipt=await this.inspect(record);if(!receipt)throw new Error('Transfer not verified');return receipt;
    });
  }
  async reconcile(packageId:string,target:DeviceBinding):Promise<DeliveryReceipt|null>{
    target=structuredClone(target);
    return this.locked(target,async()=>{const record=this.load(packageId,target);return record?this.inspect(record):null;});
  }
  /** Only an exact, durably committed acknowledged submission permits phone-copy cleanup. */
  async cleanupSubmitted(content:ContentPackage,target:DeviceBinding,receipt:SubmissionReceipt,hasSubmittedReceipt:(receipt:SubmissionReceipt)=>boolean,shouldDelete:()=>boolean=()=>true):Promise<void>{
    content=structuredClone(content);target=structuredClone(target);receipt=submittedReceiptSchema.parse(structuredClone(receipt));
    this.validate(content,target);
    if(receipt.packageId!==content.id||receipt.publicationKey!==content.publicationKey||receipt.channelId!==target.channelId
      ||receipt.accountId!==target.accountId||receipt.serial!==target.serial||receipt.shopId!==content.product.shopId
      ||receipt.itemId!==content.product.itemId||Date.parse(receipt.sentAt)>Date.now())throw new Error('Submission identity or time conflict');
    const requireReceipt=()=>{if(!hasSubmittedReceipt(receipt))throw new Error('Committed matching submission receipt required');};
    requireReceipt();
    await this.cleanupOwned(content,target,requireReceipt,shouldDelete);
  }
  /** Caller must check the authoritative publication ledger, never a UI toast. No CLI delete command. */
  async cleanupVerified(content:ContentPackage,target:DeviceBinding,proof:PublicationReceipt,hasVerifiedReceipt:(proof:PublicationReceipt)=>boolean,shouldDelete:()=>boolean=()=>true):Promise<void>{
    content=structuredClone(content);target=structuredClone(target);proof=structuredClone(proof);
    this.validate(content,target);
    if(!hasVerifiedReceipt(proof))throw new Error('Committed verified publication receipt required');
    if(proof.packageId!==content.id||proof.publicationKey!==content.publicationKey||proof.channelId!==target.channelId
      ||proof.accountId!==target.accountId||proof.shopId!==content.product.shopId||proof.itemId!==content.product.itemId
      ||!proof.postId||!proof.postUrl||!proof.evidence.length||!Number.isFinite(Date.parse(proof.verifiedAt)))throw new Error('Publication identity conflict');
    await this.cleanupOwned(content,target,()=>{if(!hasVerifiedReceipt(proof))throw new Error('Verified receipt changed');},shouldDelete);
  }
  private async cleanupOwned(content:ContentPackage,target:DeviceBinding,requireReceipt:()=>void,shouldDelete:()=>boolean):Promise<void>{
    await this.locked(target,async()=>{
      const record=this.load(content.id,target);if(!record?.receipt||record.sha256!==content.video.sha256||record.revision!==content.revision)throw new Error('Verified delivery receipt required');
      await this.paths(target);if(record.deleted)return;
      // Commit intent before remote deletion: lost ACK must never look like an upload to retry.
      if(!shouldDelete())throw Error('การลบอัตโนมัติปิดแล้ว · เก็บไฟล์ไว้');
      if(!record.cleanupRequested){record.cleanupRequested=true;atomicJson(this.file(content.id,target),record);}
      if(await this.exists(target.serial,record.remotePath)){
        if(await this.checksum(target.serial,record.remotePath)!==record.sha256)throw new Error('Cleanup checksum conflict');
        requireReceipt();
        if(!shouldDelete())throw Error('การลบอัตโนมัติปิดแล้ว · เก็บไฟล์ไว้');
        await this.adb.forDevice(target.serial,['shell','rm','--',record.remotePath]);
        if(await this.exists(target.serial,record.remotePath))throw new Error('Phone cleanup pending');
      }else{
        // A prior delete can succeed while its ACK is lost. Reconcile that intent, never re-upload.
        requireReceipt();
        if(!shouldDelete())throw Error('การลบอัตโนมัติปิดแล้ว · เก็บไฟล์ไว้');
      }
      record.deleted=true;atomicJson(this.file(content.id,target),record);
    });
  }
}
