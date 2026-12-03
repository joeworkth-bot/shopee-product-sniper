import type {InventoryClip} from '../android/inventory.js';
import {z} from 'zod';
import type {ContentJob,ContentPackage,MetaRequest,Batch} from './contracts.js';
import type {ContentStore} from './database.js';
import {AndroidQueue} from '../android/queue.js';
import type {QueueItem} from '../android/contracts.js';
import type {SubmissionReceipt,PublicationReceipt} from './delivery.js';
import {visibleContentJobSql} from './workspace-reset.js';
import {videoLibraryDiagnostics} from './library.js';
import {libraryCleared,channelControl} from './lifecycle.js';
import {identifier} from './contracts.js';
import {bangkokDate} from '../core/use-events.js';
import type {RecoveryAttempt} from '../android/recovery.js';

export const libraryWorkspaceQuery=z.object({search:z.string().max(200).default(''),day:z.union([z.enum(['all','today','previous']),z.iso.date()]).default('all'),dateFrom:z.iso.date().optional(),dateTo:z.iso.date().optional(),bucket:z.enum(['all','today','waiting','attention','history']).default('all'),channel:identifier.optional(),device:z.string().max(100).optional(),clip:identifier.optional(),state:z.enum(['RECEIVED','PREPARING','READY','IN_PROGRESS','SENT','VERIFIED','NEEDS_FIX','BLOCKED','UNCERTAIN','SUPPRESSED','FAILED','ATTENTION']).optional(),product:z.string().regex(/^\d+:\d+$/).optional(),cursor:z.coerce.number().int().min(0).default(0),limit:z.coerce.number().int().min(1).max(50).default(25)}).strict();
export type LibraryWorkspaceQuery=z.input<typeof libraryWorkspaceQuery>;
export interface LibraryWorkspaceRow {
 id:string;jobId:string|null;packageId:string|null;revision:number|null;localDate:string;
 product:{shopId:string;itemId:string;title:string;imageAssetId:string|null;imageUrl?:string|null};
 channel:{id:string;name:string;accountId:string|null};deviceId:string|null;state:string;error:string|null;
 receivedAt:string|null;receivedSource:'video_receipt'|'request_completed'|'unknown';postedAt:string|null;postedSource:'submitted'|'legacy_verified'|'unknown';
 inventory?:InventoryClip;queue:QueueItem|null;cleared:boolean;videoAvailable?:boolean;recoveryDisposition?:string|null;recoveryAttempt?:RecoveryAttempt|null;recoveryProgress?:{failed:number;limit:number}|null;
}
const attention=new Set(['NEEDS_FIX','BLOCKED','UNCERTAIN']);
const projection=`WITH queue_rows AS (__QUEUE_SOURCE__),controls_rows AS (__CONTROLS_SOURCE__),tombstone_rows AS (__TOMBSTONE_SOURCE__),data AS (
 SELECT j.id,j.batch_id,j.channel_id,j.revision,j.state job_state,
 json_extract(j.json,'$.product.shopId') shop_id,json_extract(j.json,'$.product.itemId') item_id,
 json_extract(j.json,'$.product.title') title,json_extract(j.json,'$.product.productAssetId') image_id,json_extract(j.json,'$.product.imageUrl') image_url,
 json_extract(j.json,'$.channel.name') channel_name,json_extract(j.json,'$.channel.publishingAccountId') account_id,
 json_extract(j.json,'$.channel.deviceId') serial,json_extract(j.json,'$.error') job_error,
 json_extract(j.json,'$.videoAssetId') video_id,json_extract(j.json,'$.technical.technicalPass') technical_pass,json_extract(j.json,'$.technical.sha256') video_sha,json_extract(j.json,'$.studio.videoReceivedAt') received,
 json_extract(j.json,'$.studio.videoRequestId') request_id,p.id package_id,p.json package_json,
 q.json queue_json,json_extract(b.json,'$.localDate') batch_date,
 (SELECT json FROM publication_receipts r WHERE r.package_id=p.id AND r.kind='submitted' ORDER BY r.rowid DESC LIMIT 1) submitted,
 (SELECT json FROM publication_receipts r WHERE r.package_id=p.id AND r.kind='published' ORDER BY r.rowid DESC LIMIT 1) published,
 (COALESCE(json_extract(q.json,'$.state'),'') NOT IN ('FAILED','SUPPRESSED') AND EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=p.id AND r.kind='uncertain')) uncertain,
 EXISTS(SELECT 1 FROM tombstone_rows t WHERE t.job_id=j.id) cleared
 FROM jobs j __JOBS_INDEX__ LEFT JOIN packages p ON p.job_id=j.id LEFT JOIN queue_rows q ON q.package_id=p.id LEFT JOIN batches b ON b.id=j.batch_id WHERE ${visibleContentJobSql()} AND (p.id IS NOT NULL OR (j.state='APPROVED' AND json_extract(j.json,'$.videoAssetId') IS NOT NULL AND json_extract(j.json,'$.technical.technicalPass')=1))
  AND (@clipFilter IS NULL OR j.id=@clipFilter) AND (@channelFilter IS NULL OR j.channel_id=@channelFilter) AND (@productFilter IS NULL OR j.product_id=@productFilter)
), jobs_rows AS (
 SELECT d.id,d.id job_id,d.package_id,d.revision,
 COALESCE(json_extract(d.queue_json,'$.admission.localDate'),json_extract(d.queue_json,'$.localDate'),d.batch_date,'') local_date,
 d.shop_id,d.item_id,d.title,d.image_id,d.image_url,d.channel_id,d.channel_name,
 COALESCE(json_extract(d.submitted,'$.accountId'),json_extract(d.queue_json,'$.accountId'),d.account_id) account_id,
 COALESCE(json_extract(d.submitted,'$.serial'),json_extract(d.queue_json,'$.serial'),d.serial) serial,
 CASE WHEN d.submitted IS NOT NULL THEN 'SENT' WHEN d.published IS NOT NULL THEN 'VERIFIED' WHEN d.uncertain THEN 'UNCERTAIN' ELSE COALESCE(json_extract(d.queue_json,'$.state'),'RECEIVED') END state,
 json_extract(d.queue_json,'$.error') error,
 CASE WHEN julianday(d.received) IS NOT NULL THEN d.received WHEN r.job_id=d.id AND julianday(json_extract(r.json,'$.updatedAt')) IS NOT NULL THEN json_extract(r.json,'$.updatedAt') ELSE NULL END received_at,
 CASE WHEN julianday(d.received) IS NOT NULL THEN 'video_receipt' WHEN r.job_id=d.id AND julianday(json_extract(r.json,'$.updatedAt')) IS NOT NULL THEN 'request_completed' ELSE 'unknown' END received_source,
 CASE WHEN julianday(json_extract(d.submitted,'$.sentAt')) IS NOT NULL THEN json_extract(d.submitted,'$.sentAt') WHEN julianday(json_extract(d.published,'$.verifiedAt')) IS NOT NULL THEN json_extract(d.published,'$.verifiedAt') ELSE NULL END posted_at,
 CASE WHEN julianday(json_extract(d.submitted,'$.sentAt')) IS NOT NULL THEN 'submitted' WHEN julianday(json_extract(d.published,'$.verifiedAt')) IS NOT NULL THEN 'legacy_verified' ELSE 'unknown' END posted_source,
 d.queue_json,d.cleared,d.video_id IS NOT NULL has_video
 FROM data d LEFT JOIN meta_requests r __REQUESTS_INDEX__ ON r.id=d.request_id AND r.stage='ugc' AND r.status='COMPLETED'
 WHERE (
   (d.job_state='APPROVED' AND d.technical_pass=1 AND EXISTS(SELECT 1 FROM assets a __ASSETS_INDEX__ WHERE a.id=d.video_id
     AND json_extract(a.json,'$.role')='video' AND json_extract(a.json,'$.mime')='video/mp4'
     AND json_extract(a.json,'$.jobId')=d.id AND json_extract(a.json,'$.sha256')=d.video_sha))
   OR (d.package_json IS NOT NULL
     AND json_extract(d.package_json,'$.jobId')=d.id AND json_extract(d.package_json,'$.revision')=d.revision
     AND json_extract(d.package_json,'$.channelId')=d.channel_id
     AND json_extract(d.package_json,'$.product.shopId')=d.shop_id AND json_extract(d.package_json,'$.product.itemId')=d.item_id
     AND json_extract(d.package_json,'$.release.kind') IN ('human','automatic')
     AND json_extract(d.package_json,'$.status') IN ('READY','SUPERSEDED')
     AND ((d.technical_pass=1 AND json_extract(d.package_json,'$.video.sha256')=d.video_sha
         AND EXISTS(SELECT 1 FROM assets a __ASSETS_INDEX__ WHERE a.id=d.video_id AND json_extract(a.json,'$.role')='video'
           AND json_extract(a.json,'$.mime')='video/mp4' AND json_extract(a.json,'$.jobId')=d.id AND json_extract(a.json,'$.sha256')=d.video_sha))
       OR d.submitted IS NOT NULL OR d.published IS NOT NULL OR d.uncertain))
 )
 AND (NOT d.cleared OR d.submitted IS NOT NULL OR d.published IS NOT NULL OR d.uncertain)
), orphan_data AS (
 SELECT q.*,p.job_id,p.json package_json,p.id package_id_found,
 (SELECT json FROM publication_receipts r WHERE r.package_id=q.package_id AND r.kind='submitted' ORDER BY r.rowid DESC LIMIT 1) submitted,
 (SELECT json FROM publication_receipts r WHERE r.package_id=q.package_id AND r.kind='published' ORDER BY r.rowid DESC LIMIT 1) published,
 (COALESCE(q.state,'') NOT IN ('FAILED','SUPPRESSED') AND EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=q.package_id AND r.kind='uncertain')) uncertain
 FROM queue_rows q LEFT JOIN packages p ON p.id=q.package_id
 WHERE NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id=p.job_id)
  AND (@clipFilter IS NULL OR p.job_id=@clipFilter) AND (@channelFilter IS NULL OR json_extract(q.json,'$.channelId')=@channelFilter) AND (@productFilter IS NULL OR (json_extract(q.json,'$.shopId')||':'||json_extract(q.json,'$.itemId'))=@productFilter)
), all_rows AS (
 SELECT * FROM jobs_rows UNION ALL
 SELECT 'queue:'||o.package_id,o.job_id,o.package_id,json_extract(o.package_json,'$.revision'),COALESCE(json_extract(o.json,'$.admission.localDate'),json_extract(o.json,'$.localDate')),
 json_extract(o.json,'$.shopId'),json_extract(o.json,'$.itemId'),COALESCE(json_extract(o.package_json,'$.product.title'),json_extract(o.json,'$.shopId')||':'||json_extract(o.json,'$.itemId')),NULL,NULL,
 json_extract(o.json,'$.channelId'),COALESCE((SELECT json_extract(c.json,'$.name') FROM channels c WHERE c.id=json_extract(o.json,'$.channelId')),json_extract(o.json,'$.channelId')),
 COALESCE(json_extract(o.submitted,'$.accountId'),json_extract(o.json,'$.accountId')),COALESCE(json_extract(o.submitted,'$.serial'),json_extract(o.json,'$.serial')),
 CASE WHEN o.submitted IS NOT NULL THEN 'SENT' WHEN o.published IS NOT NULL THEN 'VERIFIED' WHEN o.uncertain THEN 'UNCERTAIN' ELSE o.state END,
 json_extract(o.json,'$.error'),NULL,'unknown',
 CASE WHEN julianday(json_extract(o.submitted,'$.sentAt')) IS NOT NULL THEN json_extract(o.submitted,'$.sentAt') WHEN julianday(json_extract(o.published,'$.verifiedAt')) IS NOT NULL THEN json_extract(o.published,'$.verifiedAt') ELSE NULL END,
 CASE WHEN julianday(json_extract(o.submitted,'$.sentAt')) IS NOT NULL THEN 'submitted' WHEN julianday(json_extract(o.published,'$.verifiedAt')) IS NOT NULL THEN 'legacy_verified' ELSE 'unknown' END,
 o.json,0,0 FROM orphan_data o WHERE o.submitted IS NOT NULL OR o.published IS NOT NULL OR o.uncertain
 OR (json_extract(o.package_json,'$.release.kind') IN ('human','automatic') AND json_extract(o.package_json,'$.status') IN ('READY','SUPERSEDED')
   AND json_extract(o.package_json,'$.video.sha256')=json_extract(o.json,'$.videoSha256'))
)`;
interface SqlRow {id:string;job_id:string|null;package_id:string|null;revision:number|null;local_date:string;shop_id:string;item_id:string;title:string;image_id:string|null;image_url:string|null;channel_id:string;channel_name:string;account_id:string|null;serial:string|null;state:string;error:string|null;received_at:string|null;received_source:LibraryWorkspaceRow['receivedSource'];posted_at:string|null;posted_source:LibraryWorkspaceRow['postedSource'];queue_json:string|null;cleared:number;has_video:number}
/** SQL filters/counts/page precede hydration; never reads prompt-bearing jobs/packages into JS collections. */
export function libraryWorkspace(store:ContentStore,root:string,input:LibraryWorkspaceQuery={},at=new Date().toISOString(),inventory?:Record<string,InventoryClip>,precomputedQueueOrder?:string[],allRows=false){
 const q=libraryWorkspaceQuery.parse(input),today=bangkokDate(at),terms:string[]=[],args:Record<string,string|number>={};
 const exists=(name:string)=>!!store.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
 const source=projection.replace('__QUEUE_SOURCE__',exists('android_queue')?'SELECT package_id,state,json FROM android_queue':'SELECT NULL package_id,NULL state,NULL json WHERE 0').replace('__CONTROLS_SOURCE__',exists('channel_controls')?'SELECT channel_id,json FROM channel_controls':'SELECT NULL channel_id,NULL json WHERE 0').replace('__TOMBSTONE_SOURCE__',exists('library_tombstones')?'SELECT job_id FROM library_tombstones':'SELECT NULL job_id WHERE 0').replace('__JOBS_INDEX__',exists('content_job_library_projection')?'INDEXED BY content_job_library_projection':'').replace('__REQUESTS_INDEX__',exists('meta_request_projection')?'INDEXED BY meta_request_projection':'').replaceAll('__ASSETS_INDEX__',exists('content_asset_projection')?'INDEXED BY content_asset_projection':'');
 const add=(term:string,key:string,value:string)=>{terms.push(term);args[key]=value;};
 if(q.bucket!=='all'){if(!inventory)throw Error('Inventory classification required');const ids=Object.entries(inventory).filter(([,v])=>v.bucket===q.bucket).map(([id])=>id);if(q.bucket==='history'){terms.push("state IN ('SENT','VERIFIED','SUPPRESSED','FAILED')");}else{terms.push('(package_id IN (SELECT value FROM json_each(@inventoryIds)) OR job_id IN (SELECT value FROM json_each(@inventoryIds)))');args.inventoryIds=JSON.stringify(ids);}}
 if(q.clip)add('job_id=@clip','clip',q.clip);if(q.product)add("shop_id||':'||item_id=@product",'product',q.product);if(q.channel)add('channel_id=@channel','channel',q.channel);if(q.device)add('serial=@device','device',q.device);
 if(q.dateFrom||q.dateTo){if(!q.dateFrom||!q.dateTo||q.dateFrom>q.dateTo)throw Error('Invalid date range');add('local_date>=@dateFrom','dateFrom',q.dateFrom);add('local_date<=@dateTo','dateTo',q.dateTo);}else if(q.day!=='all')add(q.day==='previous'?'local_date<>@day':'local_date=@day','day',q.day==='today'||q.day==='previous'?today:q.day);
 if(q.search.trim())add("instr(lower(title||' '||shop_id||':'||item_id||' '||channel_name||' '||COALESCE(account_id,'')||' '||COALESCE(package_id,'')),@search)>0",'search',q.search.trim().toLocaleLowerCase('th'));
 const where=terms.length?' WHERE '+terms.join(' AND '):'',base=source+', filtered AS (SELECT * FROM all_rows'+where+')';
 // READY is a durable queue state, not a promise of today's inventory eligibility.
 // Use the same classification as row badges, before pagination/state filtering.
 const readyExpression=inventory?"state='READY' AND COALESCE(package_id,job_id) IN (SELECT value FROM json_each(@readyInventoryIds))":"state='READY'";
 if(inventory)args.readyInventoryIds=JSON.stringify(Object.entries(inventory).filter(([,clip])=>clip.bucket==='today').map(([id])=>id));
 const state=q.state?" WHERE "+(q.state==='ATTENTION'?"state IN ('NEEDS_FIX','BLOCKED','UNCERTAIN')":"state=@state"):'';const matchingArgs={...args,clipFilter:q.clip??null,channelFilter:q.channel??null,productFilter:q.product??null,...(q.state&&q.state!=='ATTENTION'?{state:q.state}:{})};
 const fields=['id','job_id','package_id','revision','local_date','shop_id','item_id','title','image_id','image_url','channel_id','channel_name','account_id','serial','state','error','received_at','received_source','posted_at','posted_source','queue_json','cleared','has_video'];
 const queueOrder=precomputedQueueOrder??(q.clip||q.state&&q.state!=='READY'||!exists('android_queue')||!exists('android_devices')?[]:new AndroidQueue(store,undefined,undefined,true).forecast(at).map(item=>item.packageId));args.queueOrder=JSON.stringify(queueOrder);
 const order=" ORDER BY (state='IN_PROGRESS') DESC,(state='READY') DESC,CASE WHEN state='READY' THEN COALESCE((SELECT CAST(key AS INTEGER) FROM json_each(@queueOrder) WHERE value=package_id),2147483647) ELSE 0 END,CASE WHEN state IN ('READY','IN_PROGRESS') THEN COALESCE(json_extract(queue_json,'$.rank'),0) ELSE 0 END,COALESCE(received_at,posted_at,local_date) DESC,id COLLATE NOCASE"+(allRows?'':' LIMIT @limit OFFSET @cursor');
 const channelsQuery=q.clip?"'[]'":q.channel||q.product?"(SELECT json_group_array(json_object('id',id,'name',name)) FROM (SELECT id,json_extract(c.json,'$.name') name FROM channels c WHERE NOT EXISTS(SELECT 1 FROM controls_rows cc WHERE cc.channel_id=c.id AND json_extract(cc.json,'$.state')='ARCHIVED') OR EXISTS(SELECT 1 FROM packages p WHERE json_extract(p.json,'$.channelId')=c.id) ORDER BY id))":"(SELECT json_group_array(json_object('id',id,'name',name)) FROM (SELECT id,json_extract(c.json,'$.name') name FROM channels c WHERE NOT EXISTS(SELECT 1 FROM controls_rows cc WHERE cc.channel_id=c.id AND json_extract(cc.json,'$.state')='ARCHIVED') OR EXISTS(SELECT 1 FROM all_rows r WHERE r.channel_id=c.id) UNION SELECT channel_id,channel_name FROM all_rows ORDER BY id))";
 const result=store.db.prepare(base+', matching AS (SELECT * FROM filtered'+state+`) SELECT
 (SELECT sum(CASE WHEN received_at IS NOT NULL OR queue_json IS NOT NULL OR has_video THEN 1 ELSE 0 END) FROM filtered) received,
 (SELECT sum(${readyExpression}) FROM filtered) ready,(SELECT sum(state='IN_PROGRESS') FROM filtered) active,
 (SELECT sum(state='SENT') FROM filtered) sent,(SELECT sum(state IN ('NEEDS_FIX','BLOCKED','UNCERTAIN')) FROM filtered) attention,
 (SELECT count(*) FROM matching) total,
 (SELECT json_group_array(json_object(`+fields.map(f=>"'"+f+"',"+f).join(',')+`)) FROM (SELECT * FROM matching`+order+`)) page_json,
 ${channelsQuery} channels_json`).get({...matchingArgs,queueOrder:args.queueOrder!,limit:q.limit,cursor:q.cursor}) as Record<'received'|'ready'|'active'|'sent'|'attention'|'total',number|null>&{page_json:string;channels_json:string};
 const summary=result,total=result.total??0,raw=JSON.parse(result.page_json) as SqlRow[];
 const page:LibraryWorkspaceRow[]=raw.map(r=>({id:r.id,jobId:r.job_id,packageId:r.package_id,revision:r.revision,localDate:r.local_date,product:{shopId:r.shop_id,itemId:r.item_id,title:r.title,imageAssetId:r.image_id,imageUrl:r.image_url??null},channel:{id:r.channel_id,name:r.channel_name,accountId:r.account_id},deviceId:r.serial,state:r.state,error:r.error,receivedAt:r.received_at,receivedSource:r.received_source,postedAt:r.posted_at,postedSource:r.posted_source,queue:r.queue_json?JSON.parse(r.queue_json) as QueueItem:null,cleared:!!r.cleared}));
 const pageJobIds=page.flatMap(r=>r.jobId&&!r.cleared?[r.jobId]:[]),diagById=pageJobIds.length?videoLibraryDiagnostics(store,root,pageJobIds):new Map();
 const channels=JSON.parse(result.channels_json) as {id:string;name:string}[];
 const recoveryLimit=store.cached<{value:{consecutiveProductFailureLimit:number}}>('android-recovery:policy')?.value.consecutiveProductFailureLimit??3;
 return {rows:page.map(r=>{const recoveryAttempt=r.packageId?store.cached<RecoveryAttempt>('android-recovery:attempt:'+r.packageId)??null:null,recoveryPhone=r.deviceId?store.cached<{failedProducts:string[]}>('android-recovery:phone:'+r.deviceId):null;return {...r,...(inventory?{inventory:inventory[r.packageId??r.jobId??'']??{bucket:'history' as const,reason:null,originalDate:r.localDate}}:{}),recoveryDisposition:recoveryAttempt?.disposition??null,recoveryAttempt,recoveryProgress:recoveryPhone?{failed:recoveryPhone.failedProducts.length,limit:recoveryLimit}:null,videoAvailable:!!diagById.get(r.jobId??'')?.video,issues:diagById.get(r.jobId??'')?.issues??[]};}),summary:{received:summary.received??0,ready:summary.ready??0,active:summary.active??0,sent:summary.sent??0,attention:summary.attention??0},total,nextCursor:!allRows&&q.cursor+q.limit<total?q.cursor+q.limit:null,channels,updatedAt:at};
}
