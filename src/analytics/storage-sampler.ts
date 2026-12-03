import {captureStorageScope,storageScopeMetrics,type FileReference,type StorageIdentity,type StorageScope,type StockGroup,type StorageAccount} from './storage-scope.js';
import {createHash} from 'node:crypto';
import {lstat,realpath,statfs} from 'node:fs/promises';
import {join,relative,resolve,sep} from 'node:path';
import type {ContentService} from '../content/service.js';
import type {ContentInventory,InventoryResponse,InventoryClip} from '../android/inventory.js';
import {contained} from '../content/media.js';
import {visibleContentJobSql} from '../content/workspace-reset.js';
import {releasedProductionJobSql} from '../content/production-status.js';
export interface MeasuredFile {references?:FileReference[];id:string;logicalId:string;jobId:string;channelId:string;kind:'source'|'package';status:'present'|'missing'|'inaccessible'|'untrusted'|'cleared';bytes:number|null;measuredAt:string;bucket:string;sent:boolean;cleanupPending:boolean}
export interface BacklogItem {serial?:string|null;accountId?:string|null;packageId:string;jobId:string;channelId:string;shopId:string;itemId:string;releasedAt:string;hours:number;bucket:'today'|'waiting'|'attention';reason:string}
export interface BacklogSnapshot {invalidItems?:StorageIdentity[];asOf:string;count:number;ready:number;waiting:number;attention:number;invalidTimes:number;oldestHours:number|null;truncated:boolean;items:BacklogItem[];reason:string}
export interface StorageSnapshot {scope?:StorageScope;accountRows?:StorageAccount[]|null;backlog?:BacklogSnapshot|null;version:1;startedAt:string;capturedAt:string;available:boolean;reason:string;truncated:boolean;files:MeasuredFile[];logicalClips:number;presentFiles:number;managedBytes:number;missingFiles:number;inaccessibleFiles:number;clearedFiles:number;freeBytes:number|null;capacityBytes:number|null;inventory:InventoryResponse|null;buckets:Record<string,number>|null}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const has=(s:ContentService,table:string)=>!!s.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
const prunedStorageDay=new WeakMap<object,string>();
const yieldTurn=()=>new Promise<void>(resolve=>setImmediate(resolve));
/** Bound large job-JSON projections before yielding; LIMIT on matched rows alone can still scan the whole registry. */
async function* registryIds(s:ContentService,table:'assets'|'packages'):AsyncGenerator<string[]>{
 const end=s.store.db.prepare(`SELECT id FROM ${table} ORDER BY id DESC LIMIT 1`).get() as {id:string}|undefined;if(!end)return;
 let cursor:string|undefined;
 while(true){
  const rows=s.store.db.prepare(`SELECT id FROM ${table} WHERE id<=?${cursor===undefined?'':' AND id>?'} ORDER BY id LIMIT 25`).all(end.id,...(cursor===undefined?[]:[cursor])) as {id:string}[];
  if(!rows.length)return;
  yield rows.map(r=>r.id);cursor=rows.at(-1)!.id;
  await new Promise<void>(resolve=>setImmediate(resolve));
 }
}
/** Runs in the owning runtime's sampler, never on report GET. No provider/native or directory enumeration. */
export async function sampleStorage(s:ContentService,inventory?:ContentInventory):Promise<StorageSnapshot>{
 const startedAt=new Date().toISOString(),db=s.store.db;
 // Refresh only this compact index as the registry grows, not the large job snapshots or unrelated tables.
 const hasReadEvidence=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='content_job_read_evidence'").get(),readIdx=hasReadEvidence?'INDEXED BY content_job_read_evidence':'';
 if(hasReadEvidence&&(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sqlite_stat1'").get()||!db.prepare("SELECT 1 FROM sqlite_stat1 WHERE idx='content_job_read_evidence'").get()))db.exec('ANALYZE content_job_read_evidence');
 const tombstones=new Set(has(s,'library_tombstones')?(db.prepare('SELECT job_id FROM library_tombstones').all() as {job_id:string}[]).map(r=>r.job_id):[]);
 const references:Array<StorageIdentity&{itemId:string|null;logicalId:string;jobId:string;channelId:string;path:string;kind:'source'|'package'}>=[];
 const sourceRefs:typeof references=[];
 for await(const ids of registryIds(s,'assets')){
  sourceRefs.push(...db.prepare(`SELECT json_extract(j.json,'$.channel.deviceId') serial,json_extract(j.json,'$.channel.publishingAccountId') accountId,json_extract(j.json,'$.product.shopId') shopId,json_extract(j.json,'$.product.itemId') itemId,a.id logicalId,j.id jobId,j.channel_id channelId,json_extract(a.json,'$.path') path,'source' kind FROM assets a CROSS JOIN jobs j ${readIdx} ON j.id=json_extract(a.json,'$.jobId') AND json_extract(j.json,'$.videoAssetId')=a.id WHERE a.id IN (${ids.map(()=>'?').join(',')}) AND json_extract(a.json,'$.role')='video' AND json_extract(a.json,'$.mime')='video/mp4' ORDER BY a.id LIMIT ?`).all(...ids,2001-sourceRefs.length) as typeof references);
  if(sourceRefs.length===2001)break;
 }
 const packages:Array<StorageIdentity&{itemId:string|null;logicalId:string;jobId:string;channelId:string;id:string;localDate:string}>=[];
 for await(const ids of registryIds(s,'packages')){
  packages.push(...db.prepare(`SELECT json_extract(j.json,'$.channel.deviceId') serial,json_extract(j.json,'$.channel.publishingAccountId') accountId,json_extract(j.json,'$.product.shopId') shopId,json_extract(j.json,'$.product.itemId') itemId,json_extract(j.json,'$.videoAssetId') logicalId,j.id jobId,j.channel_id channelId,p.id,json_extract(p.json,'$.localDate') localDate FROM packages p CROSS JOIN jobs j ${readIdx} ON j.id=p.job_id WHERE p.id IN (${ids.map(()=>'?').join(',')}) AND ${releasedProductionJobSql('j')} ORDER BY p.id LIMIT ?`).all(...ids,2001-packages.length) as typeof packages);
  if(packages.length===2001)break;
 }
 const packageRefs:typeof references=packages.map(p=>{const valid=[p.channelId,p.id].every(v=>/^[a-zA-Z0-9_.-]+$/.test(v)&&v!=='.'&&v!=='..')&&/^\d{4}-\d{2}-\d{2}$/.test(p.localDate);return {...p,kind:'package',path:valid?join(s.root,'channels',p.channelId,p.localDate,'ready',p.id,'video.mp4'):''};});
 const totalRefs=sourceRefs.length+packageRefs.length;
 if(totalRefs<=2000){references.push(...sourceRefs,...packageRefs);}
 else if(packageRefs.length===0){
  const live=sourceRefs.filter(r=>!tombstones.has(r.jobId)),dead=sourceRefs.filter(r=>tombstones.has(r.jobId));
  references.push(...(live.length>=2000?live:live.concat(dead)).slice(0,2000));
 }else{
  const liveSrc=sourceRefs.filter(r=>!tombstones.has(r.jobId)),livePkg=packageRefs.filter(r=>!tombstones.has(r.jobId));
  const deadSrc=sourceRefs.filter(r=>tombstones.has(r.jobId)),deadPkg=packageRefs.filter(r=>tombstones.has(r.jobId));
  const srcHalf=Math.min(liveSrc.length,1000+Math.max(0,1000-livePkg.length));
  const pkgHalf=Math.min(livePkg.length,2000-srcHalf);
  references.push(...liveSrc.slice(0,srcHalf),...livePkg.slice(0,pkgHalf));
  if(references.length<2000){
   const used=new Set(references);
   for(const r of [...liveSrc,...livePkg,...deadSrc,...deadPkg]){if(references.length>=2000)break;if(!used.has(r)){used.add(r);references.push(r);}}
  }
 }
 const truncated=totalRefs>2000;
 const sent=new Set((db.prepare("SELECT p.job_id FROM publication_receipts r JOIN packages p ON p.id=r.package_id WHERE r.kind IN ('submitted','published')").all() as {job_id:string}[]).map(r=>r.job_id));
 const pending=new Set(has(s,'android_queue')?(db.prepare("SELECT p.job_id FROM android_queue q JOIN packages p ON p.id=q.package_id WHERE json_extract(q.json,'$.cleanup')='PENDING'").all() as {job_id:string}[]).map(r=>r.job_id):[]);
 let counts:StorageSnapshot['buckets']=null,stock:InventoryResponse|null=null,clips:Record<string,InventoryClip>={},inventoryClassified=false;
 if(inventory){
  await yieldTurn();
  try{
   stock=inventory.read(startedAt);
   await yieldTurn();
   clips=inventory.clips(startedAt);
   counts={today:0,waiting:0,attention:0,history:0};for(const c of Object.values(clips))if(c.bucket in counts)counts[c.bucket]=(counts[c.bucket]??0)+1;inventoryClassified=true;
  }catch{/* inventory independent */}
 }
 let bindings=new Map<string,{serial:string;accountId:string}>();if(inventory)try{bindings=new Map(inventory.queue.bindings().map(b=>[b.value.channelId,b.value]));}catch{stock=null;counts=null;inventoryClassified=false;}
 const stockGroups=new Map<string,StockGroup>();let stockTruncated=false;
 if(inventoryClassified){
  const entries=Object.entries(clips);stockTruncated=entries.length>2000;
  const find=db.prepare(`SELECT j.channel_id channelId,json_extract(j.json,'$.product.shopId') shopId FROM jobs j ${readIdx} WHERE j.id=coalesce((SELECT job_id FROM packages WHERE id=?),?) LIMIT 1`);
  for(const [idx,[id,clip]] of entries.slice(0,2000).entries()){
   if(idx>0&&idx%50===0)await yieldTurn();
   const row=find.get(id,id) as {channelId:string;shopId:string|null}|undefined,binding=row?bindings.get(row.channelId):undefined,identity:StorageIdentity={channelId:row?.channelId??null,shopId:row?.shopId??null,serial:binding?.serial??null,accountId:binding?.accountId??null},key=JSON.stringify(identity),group=stockGroups.get(key)??{...identity,buckets:{}};group.buckets[clip.bucket]=(group.buckets[clip.bucket]??0)+1;stockGroups.set(key,group);
  }
 }
 const accounts:StorageAccount[]|null=stock?stock.accounts.map(a=>({channelId:a.channelId,serial:bindings.get(a.channelId)?.serial??null,accountId:a.accountId,name:a.name,active:a.active,dailyLimit:a.dailyLimit,today:a.today,used:a.used})):null;
 await yieldTurn();
 const backlog=inventory&&stock&&inventoryClassified?sampleBacklog(s,inventory,stock,clips,startedAt,bindings):null;

 const files:MeasuredFile[]=[],seen=new Map<string,MeasuredFile>(),canonicalRoot=await realpath(s.root);
 const sampledRefs=references.slice(0,2000),measuredStatuses=new Array<{key:string;status:MeasuredFile['status'];bytes:number|null}>(sampledRefs.length);
 let cursor=0;
 const worker=async()=>{
  while(cursor<sampledRefs.length){
   const idx=cursor++,ref=sampledRefs[idx]!;
   let status:MeasuredFile['status']='untrusted',bytes:number|null=null,key=ref.kind+':'+ref.jobId;
   try{
    if(typeof ref.path!=='string'||!ref.path)throw Error('untrusted');
    const path=contained(s.root,ref.path),rel=relative(resolve(s.root),path).split(sep).join('/');if(!/^(assets|channels)\//.test(rel)||!path.toLowerCase().endsWith('.mp4'))throw Error('untrusted');
    key=join(canonicalRoot,rel);
    try{const stat=await lstat(path),actual=await realpath(path),actualRel=relative(canonicalRoot,actual);if(stat.isSymbolicLink()||!stat.isFile()||actualRel.startsWith('..')||resolve(canonicalRoot,actualRel)!==actual)status='untrusted';else{key=actual;status='present';bytes=stat.size;}}
    catch(error){const code=(error as NodeJS.ErrnoException).code;status=code==='ENOENT'?(tombstones.has(ref.jobId)?'cleared':'missing'):'inaccessible';}
   }catch(error){status=(error as NodeJS.ErrnoException).code==='EACCES'?'inaccessible':'untrusted';}
   measuredStatuses[idx]={key,status,bytes};
  }
 };
 await Promise.all(Array.from({length:Math.min(16,Math.max(1,sampledRefs.length))},worker));
 for(const [idx,ref] of sampledRefs.entries()){
  const m=measuredStatuses[idx]!;let key=m.key;const status=m.status,bytes=m.bytes;
  key=process.platform==='win32'?key.toLowerCase():key;const reference:FileReference={logicalId:ref.logicalId,jobId:ref.jobId,channelId:ref.channelId,serial:ref.serial??null,accountId:ref.accountId??null,shopId:ref.shopId??null,itemId:ref.itemId??null,kind:ref.kind,bucket:clips[ref.jobId]?.bucket??'unclassified',sent:sent.has(ref.jobId),cleanupPending:pending.has(ref.jobId)};const existing=seen.get(key);if(existing){existing.references!.push(reference);existing.sent ||=reference.sent;existing.cleanupPending ||=reference.cleanupPending;if(existing.status==='cleared'&&status!=='cleared'){existing.status=status;existing.bytes=bytes;existing.measuredAt=new Date().toISOString();}continue;}
  const file:MeasuredFile={references:[reference],id:hash(key),logicalId:ref.logicalId,jobId:ref.jobId,channelId:ref.channelId,kind:ref.kind,status,bytes,measuredAt:new Date().toISOString(),bucket:clips[ref.jobId]?.bucket??'unclassified',sent:sent.has(ref.jobId),cleanupPending:pending.has(ref.jobId)};files.push(file);seen.set(key,file);
 }
 let freeBytes:number|null=null,capacityBytes:number|null=null;try{const volume=await statfs(s.root);if(Number.isSafeInteger(volume.bavail*volume.bsize))freeBytes=volume.bavail*volume.bsize;if(Number.isSafeInteger(volume.blocks*volume.bsize))capacityBytes=volume.blocks*volume.bsize;}catch{/* unknown volume */}
 const scope=captureStorageScope(files,inventoryClassified?[...stockGroups.values()]:null,accounts,stockTruncated);
 const snapshot:StorageSnapshot={scope,backlog,version:1,startedAt,capturedAt:new Date().toISOString(),available:true,reason:'วัดเฉพาะไฟล์วิดีโอที่ทะเบียนอ้างถึง; stat ยืนยันขนาด/การมีอยู่ ยังไม่ได้ตรวจ hash หรือเล่นวิดีโอซ้ำ; การอ่านไฟล์และทะเบียนเกิดในช่วงเวลาที่แสดง อาจมีงานเปลี่ยนระหว่างวัด',truncated,files,logicalClips:new Set(files.filter(f=>f.status==='present').map(f=>f.logicalId)).size,presentFiles:files.filter(f=>f.status==='present').length,managedBytes:files.reduce((n,f)=>n+(f.bytes??0),0),missingFiles:files.filter(f=>f.status==='missing').length,inaccessibleFiles:files.filter(f=>f.status==='inaccessible'||f.status==='untrusted').length,clearedFiles:files.filter(f=>f.status==='cleared').length,freeBytes,capacityBytes,inventory:stock,buckets:counts};
 Object.assign(snapshot,storageScopeMetrics(scope,{}));snapshot.truncated ||=stockTruncated;
 db.transaction(()=>{
  db.prepare('INSERT INTO analytics_storage_current VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at,json=excluded.json').run(snapshot.capturedAt,JSON.stringify(snapshot));
  const {files:_,inventory:__,backlog:___,...summary}=snapshot;
  db.prepare('INSERT OR IGNORE INTO analytics_storage_samples VALUES(?,?,?)').run(snapshot.capturedAt.slice(0,13),snapshot.capturedAt,JSON.stringify(summary));
  const day=snapshot.capturedAt.slice(0,10);
  if(prunedStorageDay.get(db)!==day){
   prunedStorageDay.set(db,day);
   db.prepare("DELETE FROM analytics_storage_samples WHERE julianday(at)<julianday(?,'-400 days')").run(snapshot.capturedAt);
  }
 })();
 return snapshot;
}
/** Capture registry age beside the canonical inventory classification before asynchronous file measurements. */
function sampleBacklog(s:ContentService,inventory:ContentInventory,stock:InventoryResponse,clips:Record<string,InventoryClip>,at:string,bindings:Map<string,{serial:string;accountId:string}>):BacklogSnapshot|null {
 try{
 const active=new Set(stock.accounts.filter(a=>a.active).map(a=>a.channelId));
 const pkgIdx=s.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='content_package_projection'").get()?'INDEXED BY content_package_projection':'';
 const rows=s.store.db.prepare(`SELECT p.id packageId,j.id jobId,j.channel_id channelId,json_extract(p.json,'$.product.shopId') shopId,json_extract(p.json,'$.product.itemId') itemId,json_extract(p.json,'$.release.at') releasedAt
 FROM packages p ${pkgIdx} CROSS JOIN jobs j ON j.id=p.job_id WHERE json_extract(p.json,'$.status')='READY'
 AND json_extract(p.json,'$.jobId')=j.id AND json_extract(p.json,'$.id')=p.id
 AND json_extract(p.json,'$.revision')=j.revision AND json_extract(p.json,'$.channelId')=j.channel_id
 AND json_extract(p.json,'$.product.shopId')||':'||json_extract(p.json,'$.product.itemId')=j.product_id
 AND NOT EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=p.id AND r.kind IN ('submitted','published','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=j.id) AND ${visibleContentJobSql()} AND ${releasedProductionJobSql('j')}
 ORDER BY julianday(json_extract(p.json,'$.release.at')),p.id LIMIT 2001`).all() as Array<Omit<BacklogItem,'hours'|'bucket'|'reason'>>;
 const result:BacklogSnapshot={invalidItems:[],asOf:at,count:0,ready:0,waiting:0,attention:0,invalidTimes:0,oldestHours:null,truncated:rows.length>2000,items:[],reason:'อายุ ณ เวลาจัดกลุ่มคลัง นับตั้งแต่หลักฐานผลิตผ่านเข้าคลัง; พร้อมส่งวันนี้แยกจากรอข้อมูล/ต้องจัดการ ไม่ใช่เวลาเริ่มคิวหรือคำรับประกันว่าพร้อมอัปโหลดทันที'};
 const reason={today:'คลังจัดกลุ่มพร้อมวันนี้',waiting:'รอข้อมูลสินค้าหรือความสด',attention:'ต้องตรวจคลิปหรือการรับเข้าคิว'};
 for(const row of rows.slice(0,2000)){
  const clip=clips[row.packageId],q=inventory.queue.item(row.packageId);
  if(!active.has(row.channelId)||!clip||clip.bucket==='history'||q&&(q.attemptId||['IN_PROGRESS','UNCERTAIN','SENT','VERIFIED','SUPPRESSED'].includes(q.state)))continue;
  const binding=bindings.get(row.channelId),identity:StorageIdentity={serial:binding?.serial??null,accountId:binding?.accountId??null,channelId:row.channelId,shopId:row.shopId};
  const time=Date.parse(row.releasedAt),hours=(Date.parse(at)-time)/3600000;
  if(typeof row.releasedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(row.releasedAt)||!row.releasedAt.endsWith('Z')||!Number.isFinite(time)||hours<0||new Date(time).toISOString().slice(0,10)!==row.releasedAt.slice(0,10)){result.invalidTimes++;result.invalidItems!.push(identity);continue;}
  const bucket=clip.bucket;result.items.push({...row,serial:identity.serial,accountId:identity.accountId,hours,bucket,reason:reason[bucket]});result.count++;
  if(bucket==='today')result.ready++;else result[bucket]++;
 }
 result.items.sort((a,b)=>b.hours-a.hours||a.packageId.localeCompare(b.packageId));result.oldestHours=result.items[0]?.hours??null;
 return result;
 }catch{return null;}
}
export function startStorageSampler(service:ContentService,inventory:ContentInventory):()=>Promise<void>{
 let closed=false,operation:Promise<unknown>|null=null;
 const tick=()=>{if(closed||operation)return;operation=sampleStorage(service,inventory).catch(error=>{console.warn('storage-sampler failed:',error instanceof Error?error.message:error);service.store.cache('analytics-storage:error',{at:new Date().toISOString(),message:error instanceof Error?error.message:'Storage sampling failed'});}).finally(()=>{operation=null;});};
 const timer=setInterval(tick,120000);timer.unref();tick();
 return async()=>{closed=true;clearInterval(timer);await operation;};
}
