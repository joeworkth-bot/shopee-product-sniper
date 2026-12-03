import type {ReportFilters} from './contracts.js';
import type {MeasuredFile,StorageSnapshot} from './storage-sampler.js';
export interface StorageIdentity {serial:string|null;channelId:string|null;accountId:string|null;shopId:string|null}
export interface FileReference extends StorageIdentity {channelId:string;logicalId:string;jobId:string;itemId:string|null;kind:'source'|'package';bucket:string;sent:boolean;cleanupPending:boolean}
export interface StorageAccount {serial:string|null;channelId:string;accountId:string;name:string;active:boolean;dailyLimit:number;today:number;used?:number}
type Metrics=Pick<StorageSnapshot,'logicalClips'|'presentFiles'|'managedBytes'|'missingFiles'|'inaccessibleFiles'|'clearedFiles'>;
interface Group extends StorageIdentity,Metrics {}
export interface StockGroup extends StorageIdentity {buckets:Record<string,number>}
export interface StorageScope {version:1;groups:Group[];sharedFiles:Array<{groups:number[];status:MeasuredFile['status'];bytes:number|null}>;sharedClips:number[][];stock:StockGroup[]|null;stockTruncated:boolean;accounts:StorageAccount[]|null}
const zero=():Metrics=>({logicalClips:0,presentFiles:0,managedBytes:0,missingFiles:0,inaccessibleFiles:0,clearedFiles:0});
const identity=(r:StorageIdentity):StorageIdentity=>({serial:r.serial,channelId:r.channelId,accountId:r.accountId,shopId:r.shopId});
export function storageMatches(r:StorageIdentity,f:ReportFilters):boolean {return (['serial','channelId','accountId','shopId'] as const).every(k=>f[k]===undefined||r[k]===f[k]);}
function addFile(m:Metrics,status:MeasuredFile['status'],bytes:number|null,factor=1){if(status==='present'){m.presentFiles+=factor;m.managedBytes+=(bytes??0)*factor;}else if(status==='missing')m.missingFiles+=factor;else if(status==='cleared')m.clearedFiles+=factor;else m.inaccessibleFiles+=factor;}
/** Compact hourly union statistics; only shared files/clips need overlap corrections. */
export function captureStorageScope(files:MeasuredFile[],stock:StockGroup[]|null,accounts:StorageAccount[]|null,stockTruncated:boolean):StorageScope {
 const groups:Group[]=[],keys=new Map<string,number>(),clips=new Map<string,Set<number>>(),groupClips=new Map<number,Set<string>>(),sharedFiles:StorageScope['sharedFiles']=[];
 const group=(r:StorageIdentity)=>{const i=identity(r),key=JSON.stringify(i);let index=keys.get(key);if(index===undefined){index=groups.length;keys.set(key,index);groups.push({...i,...zero()});}return index;};
 for(const file of files){const ids=new Set<number>();for(const ref of file.references??[]){const index=group(ref);ids.add(index);if(file.status==='present'){const own=groupClips.get(index)??new Set<string>();own.add(ref.logicalId);groupClips.set(index,own);const shared=clips.get(ref.logicalId)??new Set<number>();shared.add(index);clips.set(ref.logicalId,shared);}}
  for(const index of ids)addFile(groups[index]!,file.status,file.bytes);if(ids.size>1)sharedFiles.push({groups:[...ids],status:file.status,bytes:file.bytes});
 }
 for(const [index,ids] of groupClips)groups[index]!.logicalClips=ids.size;
 return {version:1,groups,sharedFiles,sharedClips:[...clips.values()].filter(ids=>ids.size>1).map(ids=>[...ids]),stock,accounts,stockTruncated};
}
export function storageScopeMetrics(scope:StorageScope,filters:ReportFilters):Metrics {
 const total=zero(),selected=new Set<number>();scope.groups.forEach((g,i)=>{if(storageMatches(g,filters)){selected.add(i);for(const k of Object.keys(total) as Array<keyof Metrics>)total[k]+=g[k];}});
 for(const file of scope.sharedFiles){const count=file.groups.filter(i=>selected.has(i)).length;if(count>1)addFile(total,file.status,file.bytes,1-count);}
 for(const groups of scope.sharedClips){const count=groups.filter(i=>selected.has(i)).length;if(count>1)total.logicalClips-=count-1;}return total;
}
/** Pure projection over facts already captured by the owning sampler. */
export function projectStorageScope(snapshot:StorageSnapshot,filters:ReportFilters):StorageSnapshot|null {
 const scope=snapshot.scope;if(scope?.version!==1)return null;
 const files=(snapshot.files??[]).flatMap(file=>{const refs=(file.references??[]).filter(r=>storageMatches(r,filters));if(!refs.length)return [];return [{...file,...refs[0]!,references:refs,sent:refs.some(r=>r.sent),cleanupPending:refs.some(r=>r.cleanupPending)}];});
 const stock=scope.stock?.filter(g=>storageMatches(g,filters))??null,buckets:Record<string,number>|null=stock?{today:0,waiting:0,attention:0,history:0}:null;
 if(buckets)for(const group of stock!)for(const [key,value] of Object.entries(group.buckets))if(key in buckets)buckets[key]=(buckets[key]??0)+value;
 const accountRows=stock===null?null:scope.accounts?.filter(a=>storageMatches({...a,shopId:null},{serial:filters.serial,channelId:filters.channelId,accountId:filters.accountId})).map(a=>{const own=stock?.filter(g=>g.channelId===a.channelId&&g.accountId===a.accountId)??[],today=own.reduce((n,g)=>n+(g.buckets.today??0),0);return {...a,today};});
 let backlog=snapshot.backlog;
 if(backlog){const items=backlog.items.filter(r=>storageMatches({serial:r.serial??null,channelId:r.channelId,accountId:r.accountId??null,shopId:r.shopId},filters)),invalid=(backlog.invalidItems??[]).filter(r=>storageMatches(r,filters));backlog={...backlog,items,count:items.length,ready:items.filter(r=>r.bucket==='today').length,waiting:items.filter(r=>r.bucket==='waiting').length,attention:items.filter(r=>r.bucket==='attention').length,oldestHours:items.length?Math.max(...items.map(r=>r.hours)):null,invalidTimes:invalid.length,invalidItems:invalid};}
 return {...snapshot,...storageScopeMetrics(scope,filters),files,inventory:null,accountRows:accountRows??null,buckets,...(backlog===undefined?{}:{backlog}),truncated:snapshot.truncated||scope.stockTruncated,freeBytes:null,capacityBytes:null,reason:snapshot.reason+' · ไฟล์ใช้เป้าหมายจาก ข้อมูลที่บันทึกกับงานเดิม; คลังและอายุค้างใช้ การผูกเครื่องและบัญชีที่ตัวทำงานบันทึกขณะจัดกลุ่ม ไม่ใช้การผูกเครื่องปัจจุบันมาแทนประวัติ; เพดานเป็นทั้งบัญชี ไม่ใช่เพดานร้าน'};
}
