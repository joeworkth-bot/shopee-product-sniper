import {exactDelta,exactDisplayed,hoursBetween,comparableWindow} from '../core/metrics.js';
import type {ScoreObservation} from '../core/score-types.js';
import {productFailures,productionInterval,productionEventFilter,type ProductFailures} from './production.js';
import type {SqliteDatabase} from '../storage/database.js';
import type {ReportDescriptor} from './contracts.js';
import {qualifiedObservationSql} from '../storage/repositories.js';
import {releasedProductionJobSql} from '../content/production-status.js';
import {submitted} from './overview.js';
export type ProductView='discovered'|'listed'|'measured'|'policy'|'selected'|'received'|'released'|'submitted'|'opportunity';
export interface ProductRow {
 shopId:string;itemId:string;title:string|null;storeKey:string|null;firstSeenAt:string|null;observedAt:string|null;postedAt:string|null;
 score:number|null;scoreKind:'measured'|'policy'|'unknown';scoreVersion:string|null;scoredAt:string|null;complete:boolean;hot:boolean;fresh:boolean|null;
 selected:number|null;received:number|null;released:number|null;submitted:number|null;
}
export interface LeadTimeItem {dailySetId:string;shopId:string;itemId:string;channelId:string;packageId:string;discoveredAt:string;sourceObservedAt:string;sentAt:string;hours:number;crossDay:boolean}
export interface LeadTimeReport {available:boolean;endpointObjectives:number|null;samples:number|null;excluded:number|null;coveragePercent:number|null;medianHours:number|null;p90Hours:number|null;crossDay:number|null;truncated:boolean;items:LeadTimeItem[];detailsTruncated:boolean;reason:string}
export interface ConcentrationGroup {basis:'selected'|'released'|'submitted';total:number|null;observedTotal:number|null;top5ProductObjectives:number|null;top5StoreObjectives:number|null;top5ProductShare:number|null;top5StoreShare:number|null;sourceTruncated:boolean;productsTruncated:boolean;storesTruncated:boolean;products:Array<{shopId:string;itemId:string;objectives:number;share:number|null}>;stores:Array<{shopId:string;objectives:number;share:number|null}>;reason:string}
export interface ProductReport {
 concentration:ConcentrationGroup[];
 scoreVersion:string|undefined;scoreVersions:Array<{version:string|null;products:number}>;
 sales:SalesReport;failures:ProductFailures;leadTime:LeadTimeReport;
 id:string|null;expiresAt:string|null;scanCoverage:string;descriptor:ReportDescriptor;view:ProductView;available:{collector:boolean;content:boolean};coverage:string;truncated:boolean;
 total:number|null;rows:ProductRow[];nextOffset:number|null;
 summary:{discovered:number|null;listed:number|null;stores:number|null;listedStores:number|null;selected:number|null;released:number|null;submitted:number|null;top5SelectedShare:number|null};
 stores:Array<{shopId:string;storeKey:string|null;storeKeys:string[];discovered:number|null;listed:number|null;selected:number|null;released:number|null;submitted:number|null}>;
 scansTruncated:boolean;scanJobsTruncated:boolean;scanMissingJobs:null;
 scans:Array<{roundId:string;slot:string|null;status:string;expected:number;complete:number;partial:number;failed:number;queued:number;running:number;paused:number;startedAt:string|null;finishedAt:string|null}>;
 scanJobs:Array<{jobId:string;roundId:string;slot:string|null;storeKey:string;shopIds:string[];status:string;scheduledAt:string|null;startedAt:string|null;finishedAt:string|null}>;
}
const emptyRow=(id:string):ProductRow=>{const [shopId,itemId]=id.split(':');return {shopId:shopId!,itemId:itemId!,title:null,storeKey:null,firstSeenAt:null,observedAt:null,postedAt:null,score:null,scoreKind:'unknown',scoreVersion:null,scoredAt:null,complete:false,hot:false,fresh:null,selected:null,received:null,released:null,submitted:null};};
export function productReport(collector:SqliteDatabase,content:SqliteDatabase|undefined,d:ReportDescriptor,view:ProductView='discovered',offset=0,limit=50,scoreVersion?:string,summaryOnly=false,detailLimit=100):ProductReport {
 const emptySales:SalesReport={available:false,products:null,comparable:null,coveragePercent:null,classes:[],items:[],truncated:false,detailsTruncated:false,reason:''};
 const emptyLeadTime:LeadTimeReport={available:false,endpointObjectives:null,samples:null,excluded:null,coveragePercent:null,medianHours:null,p90Hours:null,crossDay:null,truncated:false,items:[],detailsTruncated:false,reason:''};
 const report:ProductReport={concentration:[],scoreVersion,scoreVersions:[],id:null,expiresAt:null,sales:summaryOnly?emptySales:readSales(collector,d,detailLimit),failures:productFailures(summaryOnly?undefined:content,d),leadTime:summaryOnly?emptyLeadTime:readLeadTime(collector,content,d,detailLimit),descriptor:d,view,scanCoverage:d.filters.shopId===undefined?'รอบ normal ในช่วงที่เลือก ทุกงานสแกนที่เก็บไว้ ไม่แยกโทรศัพท์/ช่อง':'รอบ normal เฉพาะงานที่มี observation ร้านนี้ในรอบและร้านตั้งค่าเดียวกัน; งานล้มเหลวที่ไม่มีหลักฐานร้านอาจระบุ shopId ไม่ได้ จึงไม่อยู่ในตัวหารนี้ ไม่ยืนยันความครบถ้วนทั้งร้าน',available:{collector:false,content:false},coverage:'ข้อมูลจากประวัติที่ยังเก็บไว้; วันพบครั้งแรกอาจไม่ใช่วันเริ่มขาย คะแนนเป็น projection ที่บันทึกไว้ ณ อ่าน ไม่ใช่อันดับย้อนหลังที่สร้างใหม่; ผลผลิตนับเฉพาะเป้าหมายที่มีเหตุการณ์รับเข้ารอบในช่วงที่เลือก ติดตามผลถึงเวลาอ่าน',truncated:false,total:0,rows:[],nextOffset:null,summary:{discovered:null,listed:null,stores:null,listedStores:null,selected:null,released:null,submitted:null,top5SelectedShare:null},stores:[],scans:[],scansTruncated:false,scanJobsTruncated:false,scanMissingJobs:null,scanJobs:[]};
 report.scanCoverage+=' · ตัวหารคืองานที่ยังเก็บไว้ ไม่ทราบจำนวนงานที่ไม่เคยสร้าง/ถูกลบหรือร้านที่คาดหมายตามการตั้งค่าเก่า; ไม่ใช้ร้านปัจจุบันเติมย้อนหลัง';
 report.coverage+=' · สินค้าพบใหม่/คะแนน/ยอดแสดง/รอบสแกนกรองเฉพาะรหัสร้าน ไม่แยกโทรศัพท์/ช่อง/บัญชี; ผลผลิตและความล้มเหลวใช้ตัวตนที่บันทึกในรอบ ส่วนเวลาพบถึงส่งใช้เป้าหมายใน snapshot งานเดิม';
 const all=new Map<string,ProductRow>(),args=productionInterval(d),inPeriod=(at:string|null)=>!!at&&Date.parse(at)>=Date.parse(args.start)&&Date.parse(at)<Date.parse(args.end)&&Date.parse(at)<=Date.parse(args.asOf);
 try{collector.transaction(()=>{
  const rows=collector.prepare(`WITH qualified AS (SELECT o.* FROM observations o JOIN rounds r ON r.round_id=o.round_id WHERE ${qualifiedObservationSql} AND (@shopEnabled=0 OR o.shop_id IS @shopId) AND julianday(o.observed_at)<=julianday(@asOf)),
  ranked AS (SELECT *,min(observed_at) OVER(PARTITION BY shop_id,item_id) first_seen,row_number() OVER(PARTITION BY shop_id,item_id ORDER BY observed_at DESC,observation_id DESC) n FROM qualified)
  SELECT q.*,p.score,p.scored_at,p.components_json,p.quality_json,v.version FROM ranked q LEFT JOIN score_projections p ON p.projection_id=(SELECT s.projection_id FROM score_projections s WHERE s.observation_id=q.observation_id AND julianday(s.scored_at)<=julianday(@asOf) ORDER BY s.scored_at DESC,s.projection_id DESC LIMIT 1) LEFT JOIN score_versions v ON v.score_version_id=p.score_version_id WHERE q.n=1 ORDER BY q.shop_id,q.item_id LIMIT 10001`).all(args) as Array<{shop_id:string;item_id:string;title:string|null;store_key:string;first_seen:string;observed_at:string;posted_at:string|null;date_status:string;date_incomplete:number;score:number|null;scored_at:string|null;components_json:string|null;quality_json:string|null;version:string|null}>;
  report.truncated=rows.length>10000;
  for(const row of rows.slice(0,10000)){
   const components=JSON.parse(row.components_json??'{}'),quality=JSON.parse(row.quality_json??'{}');
   all.set(row.shop_id+':'+row.item_id,{...emptyRow(row.shop_id+':'+row.item_id),title:row.title,storeKey:row.store_key,firstSeenAt:row.first_seen,observedAt:row.observed_at,postedAt:row.date_status==='valid'&&!row.date_incomplete?row.posted_at:null,score:row.score,scoreKind:quality.policy==='never-used'?'policy':row.score===null?'unknown':'measured',scoreVersion:row.version,scoredAt:row.scored_at,complete:components.complete===true,hot:quality.policy!=='never-used'&&components.hot===true,fresh:typeof quality.fresh==='boolean'?quality.fresh:null});
  }
  if(!summaryOnly){
   const scans=collector.prepare(`SELECT r.round_id roundId,r.slot,r.status,r.started_at startedAt,r.finished_at finishedAt,count(j.job_id) expected,coalesce(sum(j.status='complete'),0) complete,coalesce(sum(j.status='partial'),0) partial,coalesce(sum(j.status='failed'),0) failed,coalesce(sum(j.status='queued'),0) queued,coalesce(sum(j.status='running'),0) running,coalesce(sum(j.status='paused'),0) paused FROM rounds r LEFT JOIN jobs j ON j.round_id=r.round_id AND (@shopEnabled=0 OR EXISTS(SELECT 1 FROM observations evidence WHERE evidence.round_id=j.round_id AND evidence.store_key=j.store_key AND evidence.shop_id IS @shopId AND julianday(evidence.observed_at)<=julianday(@asOf))) WHERE r.purpose='normal' AND (@shopEnabled=0 OR j.job_id IS NOT NULL) AND julianday(coalesce(r.started_at,r.created_at))>=julianday(@start) AND julianday(coalesce(r.started_at,r.created_at))<julianday(@end) AND julianday(coalesce(r.started_at,r.created_at))<=julianday(@asOf) GROUP BY r.round_id ORDER BY julianday(coalesce(r.started_at,r.created_at)) DESC,r.round_id LIMIT 1001`).all(args) as ProductReport['scans'];
   report.scans=scans.slice(0,1000);report.scansTruncated=scans.length>1000;
   const jobs=collector.prepare(`SELECT j.job_id jobId,j.round_id roundId,r.slot,j.store_key storeKey,j.status,j.scheduled_at scheduledAt,j.started_at startedAt,j.finished_at finishedAt,(SELECT json_group_array(shop_id) FROM (SELECT DISTINCT o.shop_id FROM observations o WHERE o.round_id=j.round_id AND o.store_key=j.store_key AND julianday(o.observed_at)<=julianday(@asOf) ORDER BY o.shop_id)) observedShops FROM jobs j JOIN rounds r ON r.round_id=j.round_id WHERE r.purpose='normal' AND julianday(coalesce(r.started_at,r.created_at))>=julianday(@start) AND julianday(coalesce(r.started_at,r.created_at))<julianday(@end) AND julianday(coalesce(r.started_at,r.created_at))<=julianday(@asOf) AND (@shopEnabled=0 OR EXISTS(SELECT 1 FROM observations o WHERE o.round_id=j.round_id AND o.store_key=j.store_key AND o.shop_id IS @shopId AND julianday(o.observed_at)<=julianday(@asOf))) ORDER BY julianday(coalesce(r.started_at,r.created_at)) DESC,j.round_id,j.job_id LIMIT 5001`).all(args) as Array<Omit<ProductReport['scanJobs'][number],'shopIds'>&{observedShops:string}>;
   report.scanJobs=jobs.slice(0,5000).map(({observedShops,...job})=>({...job,shopIds:JSON.parse(observedShops)}));report.scanJobsTruncated=jobs.length>5000;
  }
  report.available.collector=true;
 })();}catch{all.clear();report.scans=[];report.scanJobs=[];report.scansTruncated=false;report.scanJobsTruncated=false;/* publish no rows from a failed source transaction */}
 if(content)try{const staged=new Map([...all].map(([key,row])=>[key,{...row}]));content.transaction(()=>{
  const rows=content.prepare(`${submitted}, admission_base AS MATERIALIZED (
   SELECT e.*,b.daily_set_id,j.product_id,j.channel_id,json_extract(j.json,'$.product.shopId') snapshotShop FROM analytics_events e JOIN jobs j INDEXED BY content_job_library_projection ON j.id=e.entity_id JOIN batches b ON b.id=j.batch_id WHERE e.kind='production.admitted' AND julianday(e.at)<=julianday(@asOf)
  ), admission_rows AS (SELECT *,row_number() OVER(PARTITION BY daily_set_id,product_id,channel_id ORDER BY julianday(at),id) position FROM admission_base), admitted AS (SELECT daily_set_id,product_id,channel_id FROM admission_rows WHERE position=1 AND julianday(at)>=julianday(@start) AND julianday(at)<julianday(@end) AND (@shopEnabled=0 OR snapshotShop IS @shopId) AND ${productionEventFilter('admission_rows',false)}), objectives AS (
   SELECT a.daily_set_id,a.product_id,a.channel_id,
    count(DISTINCT CASE WHEN julianday(json_extract(j.json,'$.studio.videoReceivedAt'))<=julianday(@asOf) AND EXISTS(SELECT 1 FROM assets video_asset INDEXED BY content_asset_projection WHERE video_asset.id=json_extract(j.json,'$.videoAssetId') AND json_extract(video_asset.json,'$.role')='video' AND json_extract(video_asset.json,'$.jobId')=j.id) THEN json_extract(j.json,'$.videoAssetId') END) received,
    max(CASE WHEN ${releasedProductionJobSql('j')} AND julianday(json_extract(p.json,'$.release.at'))<=julianday(@asOf) THEN 1 ELSE 0 END) released,
    max(CASE WHEN r.packageId IS NOT NULL AND r.shopId||':'||r.itemId=a.product_id AND r.channelId=a.channel_id AND r.accountId=json_extract(j.json,'$.channel.publishingAccountId') AND julianday(r.sentAt)<=julianday(@asOf) THEN 1 ELSE 0 END) sent
   FROM admitted a JOIN batches b ON b.daily_set_id=a.daily_set_id JOIN jobs j ON j.batch_id=b.id AND j.product_id=a.product_id AND j.channel_id=a.channel_id LEFT JOIN packages p ON p.job_id=j.id LEFT JOIN retained r ON r.packageId=p.id
   GROUP BY a.daily_set_id,a.product_id,a.channel_id)
  SELECT product_id,count(*) selected,sum(received) received,sum(released) released,sum(sent) submitted FROM objectives GROUP BY product_id ORDER BY product_id LIMIT 10001`).all(args) as Array<{product_id:string;selected:number;received:number;released:number;submitted:number}>;
  report.truncated ||=rows.length>10000;
  for(const row of staged.values())Object.assign(row,{selected:0,received:0,released:0,submitted:0});
  for(const row of rows.slice(0,10000)){const target=staged.get(row.product_id)??emptyRow(row.product_id);Object.assign(target,{selected:row.selected,received:row.received,released:row.released,submitted:row.submitted});staged.set(row.product_id,target);}
  })();
  all.clear();for(const [key,row] of staged)all.set(key,row);report.available.content=true;}catch{/* ledger missing is unknown, never zero */}
 const rows=[...all.values()],discovered=rows.filter(r=>inPeriod(r.firstSeenAt)),listed=rows.filter(r=>inPeriod(r.postedAt));
 if(report.available.collector){report.summary.discovered=discovered.length;report.summary.listed=listed.length;report.summary.stores=new Set(discovered.map(r=>r.shopId)).size;report.summary.listedStores=new Set(listed.map(r=>r.shopId)).size;}
 if(report.available.content){report.summary.selected=rows.reduce((n,r)=>n+(r.selected??0),0);report.summary.released=rows.reduce((n,r)=>n+(r.released??0),0);report.summary.submitted=rows.reduce((n,r)=>n+(r.submitted??0),0);report.summary.top5SelectedShare=report.summary.selected?rows.map(r=>r.selected??0).sort((a,b)=>b-a).slice(0,5).reduce((a,b)=>a+b,0)/report.summary.selected*100:null;}
 const stores=new Map<string,ProductReport['stores'][number]>();
 for(const row of rows){
  const store=stores.get(row.shopId)??{shopId:row.shopId,storeKey:null,storeKeys:[],discovered:report.available.collector?0:null,listed:report.available.collector?0:null,selected:report.available.content?0:null,released:report.available.content?0:null,submitted:report.available.content?0:null};
  if(row.storeKey&&!store.storeKeys.includes(row.storeKey))store.storeKeys.push(row.storeKey);
  if(store.discovered!==null&&inPeriod(row.firstSeenAt))store.discovered++;
  if(store.listed!==null&&inPeriod(row.postedAt))store.listed++;
  for(const key of ['selected','released','submitted'] as const)if(store[key]!==null)store[key]+=row[key]??0;
  stores.set(row.shopId,store);
 }
 report.stores=[...stores.values()].map(store=>{store.storeKeys.sort();store.storeKey=store.storeKeys[0]??null;return store;}).sort((a,b)=>(b.discovered??-1)-(a.discovered??-1)||a.shopId.localeCompare(b.shopId));
 report.concentration=(['selected','released','submitted'] as const).map(basis=>{
  const products=rows.filter(r=>(r[basis]??0)>0).map(r=>({shopId:r.shopId,itemId:r.itemId,objectives:r[basis]!})).sort((a,b)=>b.objectives-a.objectives||a.shopId.localeCompare(b.shopId)||a.itemId.localeCompare(b.itemId));
  const stores=report.stores.filter(r=>(r[basis]??0)>0).map(r=>({shopId:r.shopId,objectives:r[basis]!})).sort((a,b)=>b.objectives-a.objectives||a.shopId.localeCompare(b.shopId));
  const available=report.available.content,observedTotal=available?products.reduce((n,r)=>n+r.objectives,0):null,total=available&&!report.truncated?observedTotal:null,productTop=available?products.slice(0,5).reduce((n,r)=>n+r.objectives,0):null,storeTop=available?stores.slice(0,5).reduce((n,r)=>n+r.objectives,0):null;
  const share=(n:number|null)=>total!==null&&total>0&&n!==null?n/total*100:null;
  return {basis,total,observedTotal,top5ProductObjectives:productTop,top5StoreObjectives:storeTop,top5ProductShare:share(productTop),top5StoreShare:share(storeTop),sourceTruncated:report.truncated,productsTruncated:products.length>limit,storesTruncated:stores.length>limit,products:products.slice(0,limit).map(r=>({...r,share:share(r.objectives)})),stores:stores.slice(0,limit).map(r=>({...r,share:share(r.objectives)})),reason:'หน่วยเป้าหมายชุดงานประจำวัน × สินค้า × ช่อง ที่รับเข้าในช่วง ติดตามถึงข้อมูล ณ; ผลิตผ่าน/รับคำสั่งส่งใช้ประชากรปลายทางของเป้าหมายเดียวกัน แต่แยกตัวหารแต่ละผล ไม่ใช่จำนวนไฟล์หรือสินค้าพบใหม่ ไม่รวมสามประชากรเข้าด้วยกัน · กรองร้าน/เครื่อง/ช่อง/บัญชีตามรอบเดิม; ไม่ขึ้นกับมุมมองอันดับหรือรุ่นคะแนน · Top5เรียงจำนวนแล้วผูกลำดับด้วยรหัสเต็ม ร้านยึด shopId ไม่รวมชื่อที่เหมือนกัน'+(!available?' · อ่านแหล่งเป้าหมายไม่ได้ ไม่ใช่ศูนย์':report.truncated?' · ต้นทางถูกจำกัด จึงไม่ทราบตัวหารครบและไม่คำนวณสัดส่วน':total===0?' · ไม่มีตัวหารในประชากรที่บันทึกไว้ จึงไม่คำนวณ%':'')};
 });
 report.summary.top5SelectedShare=report.concentration[0]!.top5ProductShare;
 let chosen=rows.filter(r=>view==='discovered'?inPeriod(r.firstSeenAt):view==='listed'?inPeriod(r.postedAt):view==='measured'?r.scoreKind==='measured':view==='policy'?r.scoreKind==='policy':view==='opportunity'?r.score!==null&&r.released===0:(r[view]??0)>0);
 const versions=new Map<string|null,number>();for(const r of chosen)if(r.score!==null)versions.set(r.scoreVersion,(versions.get(r.scoreVersion)??0)+1);report.scoreVersions=[...versions].sort(([a],[b])=>(a??'').localeCompare(b??'')).map(([version,products])=>({version,products}));
 if(scoreVersion!==undefined)chosen=chosen.filter(r=>scoreVersion==='~missing'?r.scoreVersion===null:r.scoreVersion===scoreVersion);
 report.coverage+=' · อันดับคะแนนแยกกลุ่มตามรุ่นสูตร ไม่เปรียบเทียบคะแนนข้ามรุ่นหรือคะแนนนโยบายกับคะแนนวัดได้; รุ่นไม่ทราบเรียงตามรหัสสินค้า ไม่จัดอันดับคะแนน';
 chosen.sort((a,b)=>{const diff=view==='measured'||view==='policy'||view==='opportunity'?((a.scoreVersion??'').localeCompare(b.scoreVersion??'')||a.scoreKind.localeCompare(b.scoreKind)||((a.scoreVersion===null||b.scoreVersion===null)?0:(b.score??-1)-(a.score??-1))):view==='discovered'?Date.parse(b.firstSeenAt!)-Date.parse(a.firstSeenAt!):view==='listed'?Date.parse(b.postedAt!)-Date.parse(a.postedAt!):(b[view]??0)-(a[view]??0);return diff||a.shopId.localeCompare(b.shopId)||a.itemId.localeCompare(b.itemId);});
 const populationAvailable=['discovered','listed','measured','policy'].includes(view)?report.available.collector:view==='opportunity'?report.available.collector&&report.available.content:report.available.content;
 report.total=populationAvailable?chosen.length:null;report.rows=populationAvailable?chosen.slice(offset,offset+limit):[];report.nextOffset=populationAvailable&&offset+limit<chosen.length?offset+limit:null;
 if(report.truncated)report.coverage+=' จำกัดข้อมูลต้นทาง10,000แถวต่อแหล่ง; ยอดและอันดับครอบคลุมเฉพาะกลุ่มที่แสดง ไม่ใช่ทั้งหมด';
 return report;
}

function readLeadTime(collector:SqliteDatabase,content:SqliteDatabase|undefined,d:ReportDescriptor,detailLimit=100):LeadTimeReport {
 const reason='เลือกวันตาม ACK แรกของเป้าหมายชุดงาน/สินค้า/ช่อง จากประวัติที่ยังเก็บไว้; วัดจากการพบปกติครั้งแรกที่ยังมีหลักฐาน ไม่ใช่วันลงขายหรือเวลาเผยแพร่ · ไม่รวมช่วงที่ไม่มีสายหลักฐานสแกน→งาน→ชุดคลิปตรงกัน ประวัติที่ลบไปอาจทำให้เวลาเริ่มต้นจริงก่อนหน้านี้ ไม่อ้างความครบถ้วนของประวัติทั้งหมด';
 const empty:LeadTimeReport={available:false,endpointObjectives:null,samples:null,excluded:null,coveragePercent:null,medianHours:null,p90Hours:null,crossDay:null,truncated:false,items:[],detailsTruncated:false,reason:'ข้อมูลสแกนหรือหลักฐาน ACK ไม่พร้อม; ระยะเวลาที่ยังยืนยันไม่ได้ไม่ใช่ศูนย์ · '+reason};
 if(!content)return empty;
 try{return collector.transaction(()=>content.transaction(()=>{
  const args=productionInterval(d);
  const firstRows=collector.prepare(`SELECT o.shop_id shopId,o.item_id itemId,min(o.observed_at) discoveredAt FROM observations o JOIN rounds r ON r.round_id=o.round_id WHERE ${qualifiedObservationSql} AND (@shopEnabled=0 OR o.shop_id IS @shopId) AND julianday(o.observed_at)<=julianday(@asOf) GROUP BY o.shop_id,o.item_id ORDER BY o.shop_id,o.item_id LIMIT 10001`).all(productionInterval(d)) as Array<{shopId:string;itemId:string;discoveredAt:string}>;
  const first=new Map(firstRows.slice(0,10000).map(r=>[r.shopId+':'+r.itemId,r.discoveredAt]));
  const rows=content.prepare(`${submitted}, objective_base AS MATERIALIZED (
   SELECT b.daily_set_id dailySetId,j.product_id productId,j.channel_id channelId,j.id jobId,p.id packageId,r.sentAt,r.shopId,r.itemId,r.channelId receiptChannel,r.accountId,
    json_extract(j.json,'$.channel.deviceId') jobSerial,json_extract(j.json,'$.product.shopId') jobShop,json_extract(j.json,'$.channel.publishingAccountId') jobAccount,json_extract(j.json,'$.createdAt') createdAt,
    json_extract(p.json,'$.jobId') packageJob,json_extract(p.json,'$.id') packageIdentity,json_extract(p.json,'$.channelId') packageChannel,
    json_extract(p.json,'$.product.shopId')||':'||json_extract(p.json,'$.product.itemId') packageProduct,
    json_extract(p.json,'$.lineage.dailySetId') lineageSet,json_extract(p.json,'$.lineage.sourceRoundId') sourceRoundId,json_extract(p.json,'$.lineage.observationId') observationId,
    json_extract(j.json,'$.product.observationId') jobObservation
   FROM retained r JOIN packages p ON p.id=r.packageId JOIN jobs j INDEXED BY content_job_library_projection ON j.id=p.job_id JOIN batches b ON b.id=j.batch_id WHERE julianday(r.sentAt)<=julianday(@asOf)
  ), objectives AS (
   SELECT *,row_number() OVER(PARTITION BY dailySetId,productId,channelId ORDER BY julianday(sentAt),packageId) position FROM objective_base
  ) SELECT * FROM objectives WHERE position=1 AND (@shopEnabled=0 OR jobShop IS @shopId) AND (@serialEnabled=0 OR jobSerial IS @serial) AND (@channelEnabled=0 OR channelId IS @channelId) AND (@accountEnabled=0 OR jobAccount IS @accountId) AND julianday(sentAt)>=julianday(@start) AND julianday(sentAt)<julianday(@end) ORDER BY julianday(sentAt) DESC,packageId LIMIT 10001`).all(args) as Array<{dailySetId:string;productId:string;channelId:string;jobId:string;packageId:string;sentAt:string;shopId:string|null;itemId:string|null;receiptChannel:string|null;accountId:string|null;jobAccount:string|null;createdAt:string;packageJob:string;packageIdentity:string;packageChannel:string;packageProduct:string;lineageSet:string;sourceRoundId:string;observationId:string;jobObservation:string}>;
  const observation=collector.prepare(`SELECT o.shop_id shopId,o.item_id itemId,o.round_id roundId,o.observed_at observedAt FROM observations o JOIN rounds r ON r.round_id=o.round_id WHERE o.observation_id=? AND ${qualifiedObservationSql}`);
  const values:LeadTimeItem[]=[];const measured=rows.slice(0,10000);
  for(const row of measured){
   if(!row.dailySetId||row.lineageSet!==row.dailySetId||!row.observationId||row.jobObservation!==row.observationId||row.packageIdentity!==row.packageId||row.packageJob!==row.jobId||row.packageChannel!==row.channelId||row.receiptChannel!==row.channelId||!row.accountId||row.accountId!==row.jobAccount||!row.shopId||!row.itemId||row.shopId+':'+row.itemId!==row.productId||row.packageProduct!==row.productId)continue;
   const o=observation.get(row.observationId) as {shopId:string;itemId:string;roundId:string;observedAt:string}|undefined,discoveredAt=first.get(row.productId);
   if(!o||!discoveredAt||o.shopId+':'+o.itemId!==row.productId||o.roundId!==row.sourceRoundId)continue;
   const instants=[discoveredAt,o.observedAt,row.createdAt,row.sentAt];
   if(instants.some(at=>typeof at!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(at)||!at.endsWith('Z')||!Number.isFinite(Date.parse(at))||new Date(at).toISOString().slice(0,10)!==at.slice(0,10)))continue;
   const times=instants.map(Date.parse);
   if(times.some(n=>!Number.isFinite(n))||times.some((n,i)=>i>0&&n<times[i-1]!))continue;
   const hours=(times[3]!-times[0]!)/3600000,day=(at:number)=>new Date(at+7*3600000).toISOString().slice(0,10);
   values.push({dailySetId:row.dailySetId,shopId:row.shopId,itemId:row.itemId,channelId:row.channelId,packageId:row.packageId,discoveredAt,sourceObservedAt:o.observedAt,sentAt:row.sentAt,hours,crossDay:day(times[0]!)!==day(times[3]!)});
  }
  const sorted=values.map(v=>v.hours).sort((a,b)=>a-b),n=sorted.length;values.sort((a,b)=>b.hours-a.hours||a.packageId.localeCompare(b.packageId));
  return {available:true,endpointObjectives:measured.length,samples:n,excluded:measured.length-n,coveragePercent:measured.length?n/measured.length*100:null,medianHours:n?(sorted[Math.floor((n-1)/2)]!+sorted[Math.ceil((n-1)/2)]!)/2:null,p90Hours:n?sorted[Math.ceil(n*.9)-1]!:null,crossDay:values.filter(v=>v.crossDay).length,truncated:rows.length>10000||firstRows.length>10000,items:values.slice(0,detailLimit),detailsTruncated:values.length>detailLimit,reason};
 })())();}catch{return empty;}
}

export type SalesQuality='comparable'|'no-baseline'|'ambiguous-time'|'invalid-time'|'non-displayed'|'rounded'|'unknown'|'invalid-value'|'non-comparable-window'|'reset';
export const salesQualityLabels:Record<SalesQuality,string>={comparable:'เปรียบเทียบได้','no-baseline':'ยังไม่มีครั้งก่อน','ambiguous-time':'เวลาซ้ำแยกครั้งไม่ได้','invalid-time':'วันเวลาไม่สมบูรณ์','non-displayed':'แหล่งหรือความหมายยอดขายต่างกัน',rounded:'ยอดปัดเศษ',unknown:'ไม่ทราบยอด', 'invalid-value':'ค่าตัวเลขไม่สมบูรณ์','non-comparable-window':'ห่างนอกช่วง12–30ชั่วโมง',reset:'ยอดลดลง/อาจรีเซ็ต'};
export interface SalesItem {shopId:string;itemId:string;storeKey:string;observationId:string;previousObservationId:string|null;observedAt:string;previousAt:string|null;value:number|null;previousValue:number|null;precision:string;previousPrecision:string|null;metric:string;previousMetric:string|null;source:string;previousSource:string|null;hours:number|null;delta:number|null;quality:SalesQuality;qualityLabel:string}
export interface SalesReport {available:boolean;products:number|null;comparable:number|null;coveragePercent:number|null;classes:Array<{quality:SalesQuality;label:string;products:number}>;items:SalesItem[];truncated:boolean;detailsTruncated:boolean;reason:string}
function readSales(collector:SqliteDatabase,d:ReportDescriptor,detailLimit=100):SalesReport {
 const reason='ยอดแสดงกรองเฉพาะรหัสร้าน ไม่แยกโทรศัพท์/ช่อง/บัญชี · สินค้าที่มีการสังเกตปกติล่าสุดในช่วงที่เลือก เทียบกับครั้งก่อนหน้าที่ใกล้ที่สุดในประวัติที่ยังเก็บไว้ ไม่ข้ามครั้งที่คุณภาพไม่พอ; ใช้ตัวเลขยอดแสดงหน้าสินค้าที่อ่านได้แน่นอนทั้งสองครั้ง ห่างกัน12–30ชั่วโมงและยอดไม่ลดลง ค่าต่างคือยอดแสดงที่เปลี่ยนระหว่างสองเวลา ไม่ใช่ยอดขายประจำวัน รายได้ ค่าคอมมิชชัน หรือผลจากวิดีโอ ห้ามรวมค่าต่างต่างช่วงเป็นยอดขายรวม ประวัติที่ลบ/ไม่เก็บทำให้ความครอบคลุมเป็นบางส่วน';
 const empty:SalesReport={available:false,products:null,comparable:null,coveragePercent:null,classes:[],items:[],truncated:false,detailsTruncated:false,reason};
 try{return collector.transaction(()=>{
  const args=productionInterval(d);
  const projection=(alias:string)=>`json_object('observationId',${alias}.observation_id,'roundId',${alias}.round_id,'storeKey',${alias}.store_key,'shopId',${alias}.shop_id,'itemId',${alias}.item_id,'observedAt',${alias}.observed_at,'postedAt',${alias}.posted_at,'dateStatus',${alias}.date_status,'dateIncomplete',${alias}.date_incomplete,'salesValue',${alias}.sales_value,'salesPrecision',${alias}.sales_precision,'salesMetric',${alias}.sales_metric,'salesSource',${alias}.sales_source,'extraComm',${alias}.extra_comm)`;
  const rows=collector.prepare(`WITH qualified AS (
   SELECT o.*,count(*) OVER(PARTITION BY o.shop_id,o.item_id,julianday(o.observed_at)) sameTime
   FROM observations o JOIN rounds r ON r.round_id=o.round_id WHERE ${qualifiedObservationSql} AND (@shopEnabled=0 OR o.shop_id IS @shopId) AND julianday(o.observed_at)<=julianday(@asOf) AND julianday(o.observed_at)<julianday(@end)
  ), ordered AS (
   SELECT q.*,lag(observation_id) OVER(PARTITION BY shop_id,item_id ORDER BY julianday(observed_at),observation_id) previousId,row_number() OVER(PARTITION BY shop_id,item_id ORDER BY julianday(observed_at) DESC,observation_id DESC) position FROM qualified q
  ) SELECT ${projection('c')} currentJson,CASE WHEN p.observation_id IS NOT NULL THEN ${projection('p')} END previousJson,c.sameTime currentCount,p.sameTime previousCount
   FROM ordered c LEFT JOIN qualified p ON p.observation_id=c.previousId WHERE c.position=1 AND julianday(c.observed_at)>=julianday(@start) ORDER BY c.shop_id,c.item_id LIMIT 10001`).all(args) as Array<{currentJson:string;previousJson:string|null;currentCount:number;previousCount:number|null}>;
  const items:SalesItem[]=[],counts=new Map<SalesQuality,number>();
  const validTime=(at:string)=>/^\d{4}-\d{2}-\d{2}T/.test(at)&&at.endsWith('Z')&&Number.isFinite(Date.parse(at))&&new Date(at).toISOString().slice(0,10)===at.slice(0,10);
  for(const row of rows.slice(0,10000)){
   const c=JSON.parse(row.currentJson) as ScoreObservation,p=row.previousJson?JSON.parse(row.previousJson) as ScoreObservation:undefined;
   let quality:SalesQuality='comparable';const hours=p?hoursBetween(p.observedAt,c.observedAt):null;
   if(row.currentCount>1||(row.previousCount??0)>1)quality='ambiguous-time';
   else if(!validTime(c.observedAt)||(p&&!validTime(p.observedAt)))quality='invalid-time';
   else if(!p)quality='no-baseline';
   else if([c,p].some(o=>!((o.salesSource==='dom'&&o.salesMetric==='displayed')||(o.salesSource==='response'&&o.salesMetric==='lifetime')))||c.salesSource!==p.salesSource||c.salesMetric!==p.salesMetric)quality='non-displayed';
   else if([c,p].some(o=>o.salesPrecision==='unknown'))quality='unknown';
   else if([c,p].some(o=>o.salesPrecision==='rounded'))quality='rounded';
   else if([c,p].some(o=>exactDisplayed(o)===null))quality='invalid-value';
   else if(hours===null||!comparableWindow(hours,24))quality='non-comparable-window';
   else if(c.salesValue!<p.salesValue!)quality='reset';
   const measured=quality==='comparable'?exactDelta(p,c,24):null;
   if(quality==='comparable'&&!measured)quality='invalid-value';
   counts.set(quality,(counts.get(quality)??0)+1);
   items.push({shopId:c.shopId,itemId:c.itemId,storeKey:c.storeKey,observationId:c.observationId,previousObservationId:p?.observationId??null,observedAt:c.observedAt,previousAt:p?.observedAt??null,value:c.salesValue,previousValue:p?.salesValue??null,precision:c.salesPrecision,previousPrecision:p?.salesPrecision??null,metric:c.salesMetric,previousMetric:p?.salesMetric??null,source:c.salesSource,previousSource:p?.salesSource??null,hours,delta:measured?.delta??null,quality,qualityLabel:salesQualityLabels[quality]});
  }
  const comparable=counts.get('comparable')??0;
  return {available:true,products:items.length,comparable,coveragePercent:items.length?comparable/items.length*100:null,classes:(Object.keys(salesQualityLabels) as SalesQuality[]).map(quality=>({quality,label:salesQualityLabels[quality],products:counts.get(quality)??0})),items:items.slice(0,detailLimit),truncated:rows.length>10000,detailsTruncated:items.length>detailLimit,reason};
 })();}catch{return empty;}
}
