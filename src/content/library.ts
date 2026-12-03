import {createHash} from 'node:crypto';
import {statSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {ContentJob, ContentPackage,Batch,MetaRequest} from './contracts.js';
import { hydratePromptJson, type ContentStore } from './database.js';
import {contained,digest} from './media.js';
import {captionCheck} from './direct.js';
import {captionPolicyFor} from './prompt-presets.js';
import {validateShopeeCaption} from './shopee-caption.js';
import {isWorkspaceHidden} from './workspace-reset.js';
import {libraryCleared} from './lifecycle.js';

export type LibraryState='PREPARING'|'APPROVED'|'NEEDS_FIX'|'SUPERSEDED';
export interface LibraryEntry {
 usage?:{cycles:number;reuseCycles:number;sentCount:number;lastUsedAt:string|null};
 target?:{deviceId:string|null;accountId:string|null};
 publicationState?:string;
 id:string; batchId:string; localDate:string; revision:number; updatedAt:string; snapshotId:string;
 channel:{id:string;name:string;revision:number};
 product:{shopId:string;itemId:string;title:string;url:string;imageAssetId:string|null};
 video:{assetId:string;sha256:string;bytes:number;mime:string;downloadPath:string}|null;
 cover?:LibraryMedia;
 caption:{text:string;revision:number|null;valid:boolean};
 state:LibraryState; dataComplete:boolean; issues:string[]; packageId:string|null;
 production:{createdAt:string;videoReceivedAt:string|null;timeSource:'video_receipt'|'request_completed'|'unknown';sourceRequestId:string|null};
 source:{dailySetId:string;selectionRevisionId:string;sourceRoundId:string|null;observationId:string;dailyItemId:string};
}
export interface LibraryManifest {
 schemaVersion:1; kind:'video-library-preparation'; snapshotId:string; jobId:string; jobRevision:number; batchId:string; localDate:string;
 channel:LibraryEntry['channel']; product:LibraryEntry['product']; video:LibraryEntry['video']; cover?:LibraryMedia; caption:LibraryEntry['caption'];
 source:LibraryEntry['source']; production:LibraryEntry['production'];
 preparation:{complete:boolean;state:LibraryState;issues:string[]};
 release:{requiresHumanReview:false;kind:'human'|'automatic'|null;approved:boolean;packageId:string|null;requiresFreshnessRecheck:true};
 target:{deviceId:string|null;accountId:string|null}; phoneTransfer:'NOT_IMPLEMENTED';
}

function safeProductUrl(value:string):boolean {try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}}
type LibraryMedia=NonNullable<LibraryEntry['video']>;
type ProjectedAsset={id:string;role:string;jobId?:string;mime:string;sha256:string;path:string;bytes:number};
type ShopeeProjection={coverAssetId:string|null;coverRequired:number|null;archetype:string|null};
const shopeeProjection=(json:string)=>`CASE WHEN json_extract(${json},'$.studio.captionPolicy')='shopee120-v1' THEN json_extract(${json},'$.coverAssetId') END coverAssetId,
 CASE WHEN json_extract(${json},'$.studio.captionPolicy')='shopee120-v1' THEN json_extract(${json},'$.studio.shopeeCoverRequired') END coverRequired,
 CASE WHEN json_extract(${json},'$.studio.captionPolicy')='shopee120-v1' THEN json_extract(${json},'$.studio.archetype') END archetype`;
type ProjectedJob=Pick<ContentJob,'id'|'batchId'|'channelId'|'revision'|'state'|'createdAt'|'updatedAt'|'videoAssetId'>&{
 channel:Pick<ContentJob['channel'],'name'|'revision'|'deviceId'|'publishingAccountId'>;
 product:Pick<ContentJob['product'],'shopId'|'itemId'|'title'|'productUrl'|'productAssetId'|'observationId'|'dailyItemId'>;
 technical:Pick<NonNullable<ContentJob['technical']>,'technicalPass'|'sha256'>|null;
 plan:Pick<ContentJob['plan'],'caption'>;
 shopee?:ShopeeProjection;
 studio?:{caption:{text:string;revision:number|null;status:string};captionPolicy?:NonNullable<NonNullable<ContentJob['studio']>['captionPolicy']>;conflict?:string|null;videoRequestId?:string;videoReceivedAt?:string;sourceRoundId:string|null};
};
function revisionKey(j:Pick<ProjectedJob,'batchId'|'channelId'|'product'>):string{return j.batchId+'\0'+j.channelId+'\0'+j.product.shopId+'\0'+j.product.itemId;}
function packageMatches(p:ContentPackage,j:ProjectedJob,entry:Omit<LibraryEntry,'snapshotId'>):boolean {
 const coverMatches=entry.cover?p.cover?.sha256===entry.cover.sha256&&p.cover.file===(entry.cover.mime==='image/png'?'cover.png':'cover.jpg'):!p.cover;
 return p.status==='READY'&&p.jobId===j.id&&p.batchId===j.batchId&&p.channelId===j.channelId&&p.revision===j.revision&&p.localDate===entry.localDate&&p.video.sha256===entry.video?.sha256&&coverMatches&&p.caption===entry.caption.text&&p.product.shopId===j.product.shopId&&p.product.itemId===j.product.itemId&&p.product.url===j.product.productUrl&&['human','automatic'].includes(p.release.kind);
}

function libraryMedia(root:string,id:string,role:'video'|'cover',asset?:ProjectedAsset):LibraryMedia|null{
 const mimes=role==='video'?['video/mp4']:['image/png','image/jpeg'];
 if(asset?.role!==role||asset.jobId!==id||!mimes.includes(asset.mime)||!/^[a-f0-9]{64}$/.test(asset.sha256))return null;
 try{const info=statSync(contained(root,asset.path));if(info.isFile()&&info.size===asset.bytes&&info.size>0)return {assetId:asset.id,sha256:asset.sha256,bytes:asset.bytes,mime:asset.mime,downloadPath:`/api/v1/content/assets/${encodeURIComponent(asset.id)}/media?download=1`};}catch{/* Missing or unsafe media remains visible for repair. */}
 return null;
}
function jobDiagnostics(root:string,j:Pick<ProjectedJob,'id'|'technical'|'plan'|'studio'|'product'|'shopee'>,asset?:ProjectedAsset,coverAsset?:ProjectedAsset):{video:LibraryEntry['video'];cover:LibraryMedia|null;caption:LibraryEntry['caption'];issues:string[]}{
 const issues:string[]=[],video=libraryMedia(root,j.id,'video',asset),cover=libraryMedia(root,j.id,'cover',coverAsset);
 if(!video)issues.push('VIDEO_UNAVAILABLE');
 if(j.technical?.technicalPass!==true)issues.push('VIDEO_CHECK_FAILED');
 if(video&&j.technical?.sha256!==video.sha256)issues.push('VIDEO_IDENTITY_MISMATCH');
 if((j.shopee?.coverRequired||j.shopee?.coverAssetId)&&!cover)issues.push('COVER_UNAVAILABLE');
 const text=j.studio?.caption.text??j.plan.caption;
 const policy=captionPolicyFor(j);
 const valid=policy==='shopee120-v1'?validateShopeeCaption(text,['FOOTWEAR','APPAREL','BAGS_ACCESSORIES'].includes(j.shopee?.archetype??'')).valid:captionCheck(text,[],policy).status==='valid';
 const caption={text,revision:j.studio?.caption.revision??null,valid:j.studio?j.studio.caption.status==='valid'&&j.plan.caption===text&&valid:text.trim().length>0&&Array.from(text.normalize('NFC')).length<=150};
 if(!caption.valid)issues.push('CAPTION_INVALID');
 if(!safeProductUrl(j.product.productUrl))issues.push('PRODUCT_LINK_INVALID');
 if(j.studio?.conflict)issues.push('SOURCE_CONFLICT');
 return {video,cover,caption,issues};
}
export function videoLibraryDiagnostics(store:ContentStore,root:string,jobIds:string[]):Map<string,{video:boolean;issues:string[]}>{
 const out=new Map<string,{video:boolean;issues:string[]}>();if(!jobIds.length)return out;
 const exists=(name:string)=>!!store.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
 const jobIndex=exists('content_job_library_projection')?'INDEXED BY content_job_library_projection':'',assetIndex=exists('content_asset_projection')?'INDEXED BY content_asset_projection':'';
 for(let i=0;i<jobIds.length;i+=500){
  const slice=jobIds.slice(i,i+500),marks=slice.map(()=>'?').join(',');
  const rows=store.db.prepare(`SELECT j.id,j.state,json_extract(j.json,'$.videoAssetId') videoAssetId,
   json_extract(j.json,'$.technical.technicalPass') technicalPass,json_extract(j.json,'$.technical.sha256') technicalSha,
   json_extract(j.json,'$.plan.caption') planCaption,json_extract(j.json,'$.product.productUrl') productUrl,
   json_extract(j.json,'$.studio') IS NOT NULL hasStudio,json_extract(j.json,'$.studio.caption.text') studioCaptionText,
   json_extract(j.json,'$.studio.caption.revision') studioCaptionRevision,json_extract(j.json,'$.studio.caption.status') studioCaptionStatus,
   json_extract(j.json,'$.studio.captionPolicy') studioCaptionPolicy,json_extract(j.json,'$.studio.conflict') studioConflict,
   ${shopeeProjection('j.json')},
   a.id assetId,json_extract(a.json,'$.role') assetRole,json_extract(a.json,'$.jobId') assetJobId,json_extract(a.json,'$.mime') assetMime,
   json_extract(a.json,'$.sha256') assetSha,json_extract(a.json,'$.path') assetPath,json_extract(a.json,'$.bytes') assetBytes,c.json coverJson
   FROM jobs j ${jobIndex} LEFT JOIN assets a ${assetIndex} ON a.id=json_extract(j.json,'$.videoAssetId')
   LEFT JOIN assets c ON c.id=CASE WHEN json_extract(j.json,'$.studio.captionPolicy')='shopee120-v1' THEN json_extract(j.json,'$.coverAssetId') END
   WHERE j.id IN (${marks})`).all(...slice) as Array<ShopeeProjection&{id:string;state:ContentJob['state'];videoAssetId:string|null;technicalPass:number|null;technicalSha:string|null;planCaption:string|null;productUrl:string;hasStudio:number;studioCaptionText:string|null;studioCaptionRevision:number|null;studioCaptionStatus:string|null;studioCaptionPolicy:NonNullable<ContentJob['studio']>['captionPolicy'];studioConflict:string|null;assetId:string|null;assetRole:string|null;assetJobId:string|null;assetMime:string|null;assetSha:string|null;assetPath:string|null;assetBytes:number|null;coverJson:string|null}>;
  for(const r of rows){
   if(isWorkspaceHidden(store,r.id)||libraryCleared(store,r.id)||!(r.videoAssetId||['NEEDS_REVIEW','NEEDS_FIX','APPROVED'].includes(r.state)))continue;
   const diag=jobDiagnostics(root,{id:r.id,shopee:r,technical:r.technicalPass!==null||r.technicalSha!==null?{technicalPass:r.technicalPass===1,sha256:r.technicalSha??''}:null,plan:{caption:r.planCaption??''},product:{shopId:'',itemId:'',title:'',productUrl:r.productUrl,productAssetId:null,observationId:'',dailyItemId:''},...(r.hasStudio?{studio:{caption:{text:r.studioCaptionText??'',revision:r.studioCaptionRevision??null,status:r.studioCaptionStatus??'pending'},...(r.studioCaptionPolicy?{captionPolicy:r.studioCaptionPolicy}:{}),...(r.studioConflict?{conflict:r.studioConflict}:{}),sourceRoundId:null}}:{})},r.assetId?{id:r.assetId,role:r.assetRole??'',...(r.assetJobId?{jobId:r.assetJobId}:{}),mime:r.assetMime??'',sha256:r.assetSha??'',path:r.assetPath??'',bytes:r.assetBytes??0}:undefined,r.coverJson?JSON.parse(r.coverJson) as ProjectedAsset:undefined);
   out.set(r.id,{video:!!diag.video,issues:diag.issues});
  }
 }
 return out;
}

// This is a read model over durable receipts, not a second queue or a release action.
export function videoLibrary(store:ContentStore,root:string,jobIds?:string[]) {
 if(jobIds&&!jobIds.length)return {schemaVersion:1 as const,entries:[],summary:{total:0,ready:0,byChannel:[],byDailySet:[]}};
 const read=<T>(sql:string,args:string[])=>(store.db.prepare(sql).all(...args) as {json:string}[]).map(r=>hydratePromptJson<T>(store.db,r.json));
 const exists=(name:string)=>!!store.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
 const jobIndex=exists('content_job_library_projection')?'INDEXED BY content_job_library_projection':'';
 const reqIndex=exists('meta_request_projection')?'INDEXED BY meta_request_projection':'';
 const assetIndex=exists('content_asset_projection')?'INDEXED BY content_asset_projection':'';
 const marks=jobIds?.map(()=>'?').join(',')??'';
 const jobSql=`SELECT id,batch_id batchId,channel_id channelId,revision,state,
  json_extract(json,'$.createdAt') createdAt,json_extract(json,'$.updatedAt') updatedAt,
  json_extract(json,'$.videoAssetId') videoAssetId,json_extract(json,'$.technical.technicalPass') technicalPass,json_extract(json,'$.technical.sha256') technicalSha,
  json_extract(json,'$.plan.caption') planCaption,json_extract(json,'$.channel.name') channelName,json_extract(json,'$.channel.revision') channelRevision,
  json_extract(json,'$.channel.deviceId') deviceId,json_extract(json,'$.channel.publishingAccountId') publishingAccountId,
  json_extract(json,'$.product.shopId') shopId,json_extract(json,'$.product.itemId') itemId,json_extract(json,'$.product.title') title,
  json_extract(json,'$.product.productUrl') productUrl,json_extract(json,'$.product.productAssetId') productAssetId,
  json_extract(json,'$.product.observationId') observationId,json_extract(json,'$.product.dailyItemId') dailyItemId,
  json_extract(json,'$.studio') IS NOT NULL hasStudio,json_extract(json,'$.studio.caption.text') studioCaptionText,
  json_extract(json,'$.studio.caption.revision') studioCaptionRevision,json_extract(json,'$.studio.caption.status') studioCaptionStatus,
  json_extract(json,'$.studio.captionPolicy') studioCaptionPolicy,json_extract(json,'$.studio.conflict') studioConflict,
  ${shopeeProjection('json')},
  json_extract(json,'$.studio.videoRequestId') videoRequestId,json_extract(json,'$.studio.videoReceivedAt') videoReceivedAt,
  json_extract(json,'$.studio.sourceRoundId') sourceRoundId
  FROM jobs ${jobIndex} ${jobIds?`WHERE id IN (${marks})`:''}`;
 const rawJobs=store.db.prepare(jobSql).all(...(jobIds??[])) as Array<ShopeeProjection&{id:string;batchId:string;channelId:string;revision:number;state:ContentJob['state'];createdAt:string;updatedAt:string;videoAssetId:string|null;technicalPass:number|null;technicalSha:string|null;planCaption:string;channelName:string;channelRevision:number;deviceId:string|null;publishingAccountId:string|null;shopId:string;itemId:string;title:string;productUrl:string;productAssetId:string|null;observationId:string;dailyItemId:string;hasStudio:number;studioCaptionText:string|null;studioCaptionRevision:number|null;studioCaptionStatus:string|null;studioCaptionPolicy:NonNullable<ContentJob['studio']>['captionPolicy'];studioConflict:string|null;videoRequestId:string|null;videoReceivedAt:string|null;sourceRoundId:string|null}>;
 const jobs:ProjectedJob[]=rawJobs.map(r=>({
  id:r.id,batchId:r.batchId,channelId:r.channelId,revision:r.revision,state:r.state,createdAt:r.createdAt,updatedAt:r.updatedAt,videoAssetId:r.videoAssetId,shopee:r,
  channel:{name:r.channelName,revision:r.channelRevision,deviceId:r.deviceId,publishingAccountId:r.publishingAccountId},
  product:{shopId:r.shopId,itemId:r.itemId,title:r.title,productUrl:r.productUrl,productAssetId:r.productAssetId,observationId:r.observationId,dailyItemId:r.dailyItemId},
  technical:r.technicalPass!==null||r.technicalSha!==null?{technicalPass:r.technicalPass===1,sha256:r.technicalSha??''}:null,
  plan:{caption:r.planCaption??''},
  ...(r.hasStudio?{studio:{caption:{text:r.studioCaptionText??'',revision:r.studioCaptionRevision??null,status:r.studioCaptionStatus??'pending'},...(r.studioCaptionPolicy?{captionPolicy:r.studioCaptionPolicy}:{}),...(r.studioConflict?{conflict:r.studioConflict}:{}),...(r.videoRequestId?{videoRequestId:r.videoRequestId}:{}),...(r.videoReceivedAt?{videoReceivedAt:r.videoReceivedAt}:{}),sourceRoundId:r.sourceRoundId??null}}:{}),
 }));
 const batchIds=[...new Set(jobs.map(j=>j.batchId))],batchMarks=batchIds.map(()=>'?').join(',');
 const batches=jobIds?(batchIds.length?read<Batch>(`SELECT json FROM batches WHERE id IN (${batchMarks})`,batchIds):[]):store.allBatches();
 const packages=jobIds?read<ContentPackage>(`SELECT json FROM packages WHERE job_id IN (${marks})`,jobIds):store.packages();
 const requests=jobIds?read<MetaRequest>(`SELECT json FROM meta_requests WHERE job_id IN (${marks})`,jobIds):store.db.prepare(`SELECT id,json_extract(json,'$.jobId') jobId,stage,status,json_extract(json,'$.updatedAt') updatedAt FROM meta_requests ${reqIndex} WHERE stage='ugc' AND status='COMPLETED'`).all() as Array<Pick<MetaRequest,'id'|'jobId'|'stage'|'status'|'updatedAt'>>;
 const assetIds=[...new Set(jobs.flatMap(j=>[j.videoAssetId,j.shopee?.coverAssetId].filter((id):id is string=>!!id)))],assetMarks=assetIds.map(()=>'?').join(',');
 const assetById=new Map(assetIds.length?(store.db.prepare(`SELECT id,json_extract(json,'$.role') role,json_extract(json,'$.jobId') jobId,json_extract(json,'$.mime') mime,json_extract(json,'$.sha256') sha256,json_extract(json,'$.path') path,json_extract(json,'$.bytes') bytes FROM assets ${assetIndex} WHERE id IN (${assetMarks})`).all(...assetIds) as ProjectedAsset[]).map(a=>[a.id,a]):[]);
 const batchById=new Map(batches.map(b=>[b.id,b])),packagesByJob=new Map<string,ContentPackage[]>(),requestsByJob=new Map<string,typeof requests>(),latest=new Map<string,number>();
 for(const p of packages){const list=packagesByJob.get(p.jobId)??[];list.push(p);packagesByJob.set(p.jobId,list);}
 for(const r of requests){const list=requestsByJob.get(r.jobId)??[];list.push(r);requestsByJob.set(r.jobId,list);}
 for(const j of jobs)latest.set(revisionKey(j),Math.max(latest.get(revisionKey(j))??0,j.revision));
 const hasQueue=exists('android_queue');
 const entries=jobs.filter(j=>!isWorkspaceHidden(store,j.id)&&!libraryCleared(store,j.id)&&(j.videoAssetId||['NEEDS_REVIEW','NEEDS_FIX','APPROVED'].includes(j.state))).map(j=>{
  const {video,cover,caption,issues}=jobDiagnostics(root,j,j.videoAssetId?assetById.get(j.videoAssetId):undefined,j.shopee?.coverAssetId?assetById.get(j.shopee.coverAssetId):undefined);
  const maxRevision=jobIds?(store.db.prepare('SELECT max(revision) AS n FROM jobs WHERE batch_id=? AND channel_id=? AND product_id=?').get(j.batchId,j.channelId,j.product.shopId+':'+j.product.itemId) as {n:number}).n:(latest.get(revisionKey(j))??j.revision);
  const jobPackages=packagesByJob.get(j.id)??[];
  const superseded=j.revision<maxRevision||jobPackages.some(p=>p.status==='SUPERSEDED');
  const batch=batchById.get(j.batchId)!,request=(requestsByJob.get(j.id)??[]).find(r=>r.id===j.studio?.videoRequestId&&r.stage==='ugc'&&r.status==='COMPLETED');
  const received=j.studio?.videoReceivedAt,prior=request?.updatedAt,validTime=(t:string|undefined)=>!!t&&Number.isFinite(Date.parse(t));
  const production:LibraryEntry['production']={createdAt:j.createdAt,videoReceivedAt:validTime(received)?received!:validTime(prior)?prior!:null,timeSource:validTime(received)?'video_receipt':validTime(prior)?'request_completed':'unknown',sourceRequestId:request?.id??null};
  const source={dailySetId:batch.dailySetId,selectionRevisionId:batch.selectionRevisionId,sourceRoundId:j.studio?.sourceRoundId??null,observationId:j.product.observationId,dailyItemId:j.product.dailyItemId};
  const entry:Omit<LibraryEntry,'snapshotId'>={id:j.id,batchId:j.batchId,localDate:batch.localDate,revision:j.revision,updatedAt:j.updatedAt,production,source,channel:{id:j.channelId,name:j.channel.name,revision:j.channel.revision},product:{shopId:j.product.shopId,itemId:j.product.itemId,title:j.product.title,url:safeProductUrl(j.product.productUrl)?j.product.productUrl:'',imageAssetId:j.product.productAssetId},video,...(cover?{cover}:{}),caption,state:superseded?'SUPERSEDED':j.state==='NEEDS_FIX'||issues.length?'NEEDS_FIX':'PREPARING',dataComplete:issues.length===0,issues,packageId:null};
  const pkg=jobPackages.find(p=>packageMatches(p,j,entry));
  if(!superseded&&entry.dataComplete&&j.state==='APPROVED'&&pkg){
   try{const ready=contained(root,join(root,'channels',pkg.channelId,pkg.localDate,'ready',pkg.id,'package.json')),disk=JSON.parse(readFileSync(ready,'utf8')) as ContentPackage;
    if(JSON.stringify(disk)===JSON.stringify(pkg)&&statSync(contained(root,join(ready,'..','video.mp4'))).size===video!.bytes&&(!pkg.cover||statSync(contained(root,join(ready,'..',pkg.cover.file))).size===cover?.bytes)){entry.state='APPROVED';entry.packageId=pkg.id;}
   }catch{/* A committed package still being staged is not ready to hand off. */}
  }
  // Target and lineage changes also invalidate a previously displayed/downloaded manifest.
  const snapshotId=createHash('sha256').update(JSON.stringify([entry,j.channel.deviceId,j.channel.publishingAccountId,j.studio?.sourceRoundId,j.product.observationId,j.product.dailyItemId])).digest('hex');
  const target={deviceId:j.channel.deviceId??null,accountId:j.channel.publishingAccountId??null};
  // Publication proof belongs to the immutable job/package, even if its files are missing or superseded.
  const receipt=store.db.prepare("SELECT r.kind FROM publication_receipts r JOIN packages p ON r.package_id=p.id WHERE p.job_id=? AND r.kind IN ('submitted','published','uncertain') ORDER BY CASE r.kind WHEN 'submitted' THEN 0 WHEN 'published' THEN 1 ELSE 2 END LIMIT 1").get(j.id) as {kind:string}|undefined;
  const queued=hasQueue?store.db.prepare("SELECT q.state FROM android_queue q JOIN packages p ON q.package_id=p.id WHERE p.job_id=? ORDER BY CASE q.state WHEN 'IN_PROGRESS' THEN 0 WHEN 'UNCERTAIN' THEN 1 WHEN 'FAILED' THEN 2 WHEN 'SUPPRESSED' THEN 3 WHEN 'SENT' THEN 4 WHEN 'VERIFIED' THEN 5 ELSE 6 END LIMIT 1").get(j.id) as {state:string}|undefined:undefined;
  const protectedState=queued&&['IN_PROGRESS','UNCERTAIN','FAILED','SUPPRESSED','SENT','VERIFIED'].includes(queued.state)?queued.state:null;
  return {...entry,snapshotId,target,publicationState:receipt?.kind==='submitted'?'SENT':receipt?.kind==='published'?'VERIFIED':receipt?.kind==='uncertain'&&!['FAILED','SUPPRESSED'].includes(queued?.state??'')?'UNCERTAIN':protectedState??(entry.state==='APPROVED'?queued?.state??'RECEIVED':'PREPARING')};
 });
 const group=(key:(e:LibraryEntry)=>string)=>[...new Set(entries.map(key))].map(id=>{const items=entries.filter(e=>key(e)===id);return {id,total:items.length,ready:items.filter(e=>e.state==='APPROVED').length,needsFix:items.filter(e=>e.state==='NEEDS_FIX').length};});
 return {schemaVersion:1 as const,entries:entries.sort((a,b)=>b.localDate.localeCompare(a.localDate)||(b.production.videoReceivedAt??b.updatedAt).localeCompare(a.production.videoReceivedAt??a.updatedAt)||a.id.localeCompare(b.id)),summary:{total:entries.length,ready:entries.filter(e=>e.state==='APPROVED').length,byChannel:group(e=>e.channel.id),byDailySet:group(e=>e.source.dailySetId)}};
}

export function pagedVideoLibrary(store:ContentStore,root:string,q:{search?:string;date?:string;channel?:string;device?:string;state?:string;cursor?:number;limit?:number}={}){
 const offset=q.cursor??0,limit=q.limit??20;if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>50)throw Error('Invalid library page');
 const jobIndex=store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='content_job_library_projection'").get()?'INDEXED BY content_job_library_projection':'';
 const args:string[]=[],clauses=["(json_extract(j.json,'$.videoAssetId') IS NOT NULL OR j.state IN ('NEEDS_REVIEW','NEEDS_FIX','APPROVED'))"];
 if(q.search){clauses.push("(lower(json_extract(j.json,'$.product.title')) LIKE ? OR j.product_id LIKE ? OR lower(json_extract(j.json,'$.plan.caption')) LIKE ?)");args.push('%'+q.search.toLocaleLowerCase()+'%','%'+q.search+'%','%'+q.search.toLocaleLowerCase()+'%');}
 if(q.date){clauses.push("json_extract(b.json,'$.localDate')=?");args.push(q.date);}if(q.channel){clauses.push('j.channel_id=?');args.push(q.channel);}if(q.device){clauses.push("json_extract(j.json,'$.channel.deviceId')=?");args.push(q.device);}
 const candidates=store.db.prepare(`SELECT j.id,j.product_id AS productId FROM jobs j ${jobIndex} JOIN batches b ON j.batch_id=b.id WHERE ${clauses.join(' AND ')} ORDER BY json_extract(b.json,'$.localDate') DESC,j.rowid DESC`).all(...args) as {id:string;productId:string}[];
 const eligible=candidates.filter(j=>!libraryCleared(store,j.id));
 // State filters inspect current committed media/package evidence. Unfiltered pages only read media on the requested product page.
 const matching=q.state?videoLibrary(store,root,eligible.map(j=>j.id)).entries.filter(e=>q.state==='READY'?e.state==='APPROVED'&&!['SENT','VERIFIED','UNCERTAIN','IN_PROGRESS','SUPPRESSED','BLOCKED'].includes(e.publicationState??''):['SENT','VERIFIED','UNCERTAIN'].includes(q.state!)?e.publicationState===q.state:e.state===q.state):null;
 const selected=matching?eligible.filter(c=>matching.some(e=>e.id===c.id)):eligible,products=[...new Set(selected.map(j=>j.productId))],pageProducts=new Set(products.slice(offset,offset+limit)),ids=selected.filter(j=>pageProducts.has(j.productId)).map(j=>j.id);
 const entries=matching?matching.filter(e=>ids.includes(e.id)):videoLibrary(store,root,ids).entries;
 const channels=store.db.prepare(`SELECT DISTINCT channel_id AS id,json_extract(json,'$.channel.name') AS name FROM jobs ${jobIndex} ORDER BY name`).all() as {id:string;name:string}[];
 return {entries,totalProducts:products.length,totalClips:selected.length,nextCursor:offset+limit<products.length?offset+limit:null,channels,updatedAt:new Date().toISOString()};
}

export async function libraryManifest(store:ContentStore,root:string,id:string,expectedSnapshot:string):Promise<LibraryManifest> {
 const entry=videoLibrary(store,root,[id]).entries.find(e=>e.id===id);
 if(!entry)throw new Error('Library clip not found');
 if(entry.snapshotId!==expectedSnapshot)throw new Error('Library snapshot changed; reload');
 if(!entry.dataComplete||entry.state!=='APPROVED')throw new Error('Clip data incomplete or superseded');
 const job=store.job(id)!,batch=store.batch(job.batchId)!,asset=store.asset(entry.video!.assetId)!;
 if(await digest(contained(root,asset.path))!==entry.video!.sha256)throw new Error('Video checksum changed');
 const packaged=contained(root,join(root,'channels',entry.channel.id,entry.localDate,'ready',entry.packageId!,'video.mp4'));
 if(await digest(packaged)!==entry.video!.sha256)throw new Error('Package video checksum changed');
 if(entry.cover){
  const cover=store.asset(entry.cover.assetId),pkg=store.package(entry.packageId!);
  if(!cover||await digest(contained(root,cover.path))!==entry.cover.sha256)throw Error('Cover checksum changed');
  if(!pkg?.cover||!['cover.png','cover.jpg'].includes(pkg.cover.file)||await digest(contained(root,join(packaged,'..',pkg.cover.file)))!==entry.cover.sha256)throw Error('Package cover checksum changed');
 }
 // Recheck after asynchronous file verification so edits cannot mix caption/video versions.
 if(videoLibrary(store,root).entries.find(e=>e.id===id)?.snapshotId!==expectedSnapshot)throw new Error('Library snapshot changed; reload');
 return {schemaVersion:1,kind:'video-library-preparation',snapshotId:entry.snapshotId,jobId:id,jobRevision:job.revision,batchId:job.batchId,localDate:entry.localDate,channel:entry.channel,product:entry.product,video:entry.video,...(entry.cover?{cover:entry.cover}:{}),caption:entry.caption,
  source:entry.source,production:entry.production,
  preparation:{complete:entry.dataComplete,state:entry.state,issues:entry.issues},release:{requiresHumanReview:false,kind:store.packages().find(p=>p.id===entry.packageId)?.release.kind??null,approved:entry.state==='APPROVED',packageId:entry.packageId,requiresFreshnessRecheck:true},target:{deviceId:job.channel.deviceId,accountId:job.channel.publishingAccountId},phoneTransfer:'NOT_IMPLEMENTED'};
}
