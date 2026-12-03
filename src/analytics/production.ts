import {randomUUID,createHash} from 'node:crypto';
import type {SqliteDatabase} from '../storage/database.js';
import type {ReportDescriptor} from './contracts.js';
import {interval} from './overview.js';

export interface CohortOutcomes {admitted:number;succeeded:number;failed:number;pending:number;cancelled:number;successRate:number|null;knownOutcomeCoverage:number|null;recoveredSuccess:number;firstPassSuccessRate:number|null;recoveredSuccessRate:number|null;recoveredFailed:number}
export interface DurationSummary {samples:number;medianMinutes:number|null;p90Minutes:number|null;crossDay:number;truncated:boolean}
export interface UploadTiming {
  tracedAdmissions:number;terminal:number;tracedTerminal:number;traceCoverage:number|null;
  firstPass:number;firstPassRate:number|null;
  wait:DurationSummary;ack:DurationSummary;
  open:Array<{cycleId:string;entityId:string;stage:'waiting'|'awaiting-ack';minutes:number}>;openTruncated:boolean;
}
export interface CauseIncident {id:string;scope:string;cause:string;label:string;cycleId:string|null;entityId:string;productId:string|null;channelId:string|null;openedAt:string;closedAt:string|null;outcome:string|null;minutes:number|null;openMinutes:number|null}
export interface CauseGroup {scope:string;cause:string;label:string;incidents:number;closed:number;open:number;recovered:number;skipped:number;requeued:number;cycles:number;products:number;channels:number;knownProductIncidents:number;knownChannelIncidents:number;durationSamples:number;invalidDurations:number;completedMinutes:number;medianMinutes:number|null;p90Minutes:number|null;openMinutes:number}
export interface CauseReport {startedAt:string|null;total:number;closed:number;open:number;truncated:boolean;items:CauseGroup[];details:CauseIncident[];detailsTruncated:boolean;reason:string}
export type PromptGrouping='prompt'|'product'|'store'|'day';
export interface PromptCycle {cycleId:string;entityId:string;admittedAt:string;admissionDay:string|null;hash:string|null;productId:string|null;shopId:string|null;outcome:'succeeded'|'failed'|'pending'|'cancelled';recovered:boolean;videoAt:string|null;releaseAt:string|null;videoMinutes:number|null;releaseMinutes:number|null}
export interface PromptOutcomeGroup extends CohortOutcomes {terminal:number;eligible:number;firstPassSucceeded:number;key:string;hash:string|null;productId:string|null;shopId:string|null;day:string|null;video:DurationSummary;release:DurationSummary}
export interface PromptAnalysis {cohortSize:number;knownPromptCycles:number;sourceTruncated:boolean;groupings:Array<{kind:PromptGrouping;total:number;rows:PromptOutcomeGroup[];truncated:boolean}>;details:PromptCycle[];detailsTruncated:boolean;reason:string}
export interface ActiveProduction {total:number;awaitingVideo:number;awaitingRelease:number;details:Array<CycleRow&{stage:'awaiting-video'|'awaiting-release'}>;detailsTruncated:boolean;reason:string}
export interface ProductionReport {
  activeProduction:ActiveProduction|null;
  crossDay:{items:Array<{kind:'video'|'release';direction:'in'|'out';cycles:number;truncated:boolean}>;reason:string}|null;
  promptAnalysis:PromptAnalysis|null;
  generation:GenerationReport;
  causes:CauseReport|null;
  uploadTiming:UploadTiming|null;
  durations:{video:DurationSummary;release:DurationSummary}|null;
  incidents:Array<{id:string;kind:string;entityId:string;openedAt:string;closedAt:string|null;minutes:number|null;reason:string}>;
  incidentsTruncated:boolean;
  prompts:Array<{hash:string|null;admitted:number;succeeded:number;failed:number;pending:number;successRate:number|null}>;
  promptGroupsTruncated:boolean;
  id:string;descriptor:ReportDescriptor;
  capture:{available:boolean;startedAt:string|null;reason:string};
  production:CohortOutcomes|null;upload:CohortOutcomes|null;
  events:{counts:Record<string,number>;total:number;items:Array<{id:string;kind:string;at:string;scope:string;cycleId:string|null;entityId:string;data:Record<string,string|number|null>}>;truncated:boolean};
}
/** Historical dimensions come from the cycle's captured admission, never live binding tables. */
export function productionEventFilter(alias='analytics_events',includeShop=true):string {
 const identity=`coalesce((SELECT admitted_identity.json FROM analytics_events admitted_identity WHERE admitted_identity.scope=${alias}.scope AND admitted_identity.cycle_id=${alias}.cycle_id AND admitted_identity.kind=${alias}.scope||'.admitted' AND julianday(admitted_identity.at)<=julianday(@asOf) ORDER BY admitted_identity.rowid LIMIT 1),${alias}.json)`;
 return `(@dimensionEnabled=0 OR ${alias}.kind NOT LIKE 'production.stop_%') AND (@serialEnabled=0 OR nullif(json_extract(${identity},'$.serial'),'') IS @serial) AND (@channelEnabled=0 OR nullif(json_extract(${identity},'$.channelId'),'') IS @channelId) AND (@accountEnabled=0 OR nullif(json_extract(${identity},'$.accountId'),'') IS @accountId) ${includeShop?`AND (@shopEnabled=0 OR substr(json_extract(${identity},'$.productId'),1,instr(json_extract(${identity},'$.productId'),':')-1) IS @shopId)`:''}`;
}
const padSeek=(iso:string,deltaMs:number)=>{const ms=Date.parse(iso);return Number.isFinite(ms)?new Date(Math.max(0,ms+deltaMs)).toISOString():iso;};
export function productionInterval(d:ReportDescriptor){
 const base=interval(d),endMs=Math.min(Date.parse(base.end),Date.parse(base.asOf));
 return {...base,startSeek:padSeek(base.start,-86400000),endSeek:Number.isFinite(endMs)?new Date(endMs+86400000).toISOString():base.end,shopId:d.filters.shopId??null,shopEnabled:d.filters.shopId===undefined?0:1,serial:d.filters.serial??null,channelId:d.filters.channelId??null,accountId:d.filters.accountId??null,serialEnabled:d.filters.serial===undefined?0:1,channelEnabled:d.filters.channelId===undefined?0:1,accountEnabled:d.filters.accountId===undefined?0:1,dimensionEnabled:Object.keys(d.filters).length?1:0};
}
const scopeInterval="at>=@startSeek AND at<@endSeek AND julianday(at)>=julianday(@start) AND julianday(at)<julianday(@end) AND julianday(at)<=julianday(@asOf) AND "+productionEventFilter();
const outcomesCte=`WITH admitted AS (SELECT rowid admissionRowId,cycle_id,at admittedAt,entity_id entityId,json identity FROM analytics_events WHERE kind=@scope||'.admitted' AND ${scopeInterval}),
    outcomes AS (SELECT a.admissionRowId,a.cycle_id,a.admittedAt,a.entityId,a.identity,
      (SELECT e.kind FROM analytics_events e WHERE e.cycle_id=a.cycle_id AND e.scope=@scope AND e.kind IN (@scope||'.succeeded',@scope||'.failed',@scope||'.cancelled') AND julianday(e.at)<=julianday(@asOf) ORDER BY e.rowid DESC LIMIT 1) outcome,
      EXISTS(SELECT 1 FROM analytics_events r WHERE r.scope=@scope AND r.cycle_id=a.cycle_id AND r.kind=@scope||'.retry_started' AND julianday(r.at)<=julianday(@asOf)) recovered FROM admitted a)
`;
function cohort(db:SqliteDatabase,descriptor:ReportDescriptor,scope:'production'|'upload'):CohortOutcomes {
  const sql=outcomesCte+`    SELECT count(*) admitted,
      coalesce(sum(outcome=@scope||'.succeeded'),0) succeeded,
      coalesce(sum(outcome=@scope||'.failed'),0) failed,
      coalesce(sum(outcome IS NULL),0) pending,
      coalesce(sum(outcome=@scope||'.cancelled'),0) cancelled,
      coalesce(sum(outcome=@scope||'.succeeded' AND recovered),0) recoveredSuccess,coalesce(sum(outcome=@scope||'.failed' AND recovered),0) recoveredFailed FROM outcomes`;
  const row=db.prepare(sql).get({...productionInterval(descriptor),scope}) as Omit<CohortOutcomes,'successRate'|'knownOutcomeCoverage'|'firstPassSuccessRate'|'recoveredSuccessRate'>;
  const terminal=row.succeeded+row.failed,eligible=row.admitted-row.cancelled;
  return {...row,firstPassSuccessRate:terminal?(row.succeeded-row.recoveredSuccess)/terminal*100:null,recoveredSuccessRate:row.recoveredSuccess+row.recoveredFailed?row.recoveredSuccess/(row.recoveredSuccess+row.recoveredFailed)*100:null,successRate:terminal?row.succeeded/terminal*100:null,knownOutcomeCoverage:eligible?terminal/eligible*100:null};
}
export function productionReport(db:SqliteDatabase|undefined,descriptor:ReportDescriptor,promptDetailLimit=100,summaryOnly=false):ProductionReport {
  const base:ProductionReport={id:randomUUID(),descriptor,activeProduction:null,crossDay:null,promptAnalysis:null,generation:readGeneration(db,descriptor),causes:null,uploadTiming:null,durations:null,incidents:[],incidentsTruncated:false,prompts:[],promptGroupsTruncated:false,capture:{available:false,startedAt:null,reason:'ยังไม่พบประวัติเหตุการณ์ที่เก็บต่อเนื่อง ข้อมูลเดิมไม่ถูกสร้างย้อนหลังจากตัวนับ'},production:null,upload:null,events:{counts:{},total:0,items:[],truncated:false}};
  if(!db)return base;
  try {return db.transaction(()=>{
    const capture=db.prepare('SELECT version,started_at FROM analytics_capture WHERE id=1').get() as {version:number;started_at:string}|undefined;
    if(!capture||capture.version!==1)return base;
    base.capture={available:true,startedAt:capture.started_at,reason:'สรุปเฉพาะรอบงานที่มีเหตุการณ์รับเข้าระบบตั้งแต่เริ่มเก็บประวัติ รอบเก่าที่ไม่ครบยังอยู่นอกตัวหาร; การลองใหม่เป็นการเริ่มปฏิบัติงาน ไม่ใช่การรับประกันว่า Meta หรือโทรศัพท์ทำสำเร็จ'};
    if(Object.keys(descriptor.filters).length)base.capture.reason+=' · ตัวกรองยึดเครื่อง/ช่อง/บัญชีที่บันทึกเมื่อรับรอบ: ฝั่งผลิตเป็นเครื่องที่วางแผน ฝั่งอัปโหลดเป็นเป้าหมายที่บันทึกในรอบ ไม่ใช้การผูกปัจจุบัน; เหตุหยุดผลิตส่วนกลางไม่แยกเครื่องจึงไม่รวมในมุมมองกรอง';
    base.production=cohort(db,descriptor,'production');base.upload=cohort(db,descriptor,'upload');
    if(summaryOnly)return base;
    base.crossDay={items:(['video','release'] as const).flatMap(kind=>(['in','out'] as const).map(direction=>{const n=(db.prepare(carrySamplesCte(kind,direction)+'SELECT count(*) n FROM carry_candidates').get(productionInterval(descriptor)) as {n:number}).n;return {kind,direction,cycles:Math.min(n,5000),truncated:n>5000};})),reason:'หน่วย: รอบผลิตไม่ซ้ำต่อปลายทาง · วันไทยรับเข้าแตกต่างจากวันได้รับวิดีโอครั้งแรก/ผลิตผ่านครั้งแรก; ขาเข้าเลือกตามวันได้รับผล ขาออกเลือกตามวันรับเข้าและต้องมีผลที่ทราบแล้วถึงข้อมูล ณ ไม่รวมงานค้างเป็นคำทำนาย ทั้งสองกลุ่มอาจซ้ำกันในช่วงหลายวัน ห้ามบวกหรือลบแทนยอดคงค้าง · สูงสุด5,000รอบต่อกลุ่ม ไม่สร้างประวัติเก่าย้อนหลัง'};
    base.causes=readCauses(db,descriptor);
    base.uploadTiming=readUploadTiming(db,descriptor);
    base.activeProduction=readActiveProduction(db,descriptor);
    base.durations={video:duration(db,descriptor,'production.video_received'),release:duration(db,descriptor,'production.succeeded')};
    const incidents=readIncidents(db,descriptor);base.incidentsTruncated=incidents.length>100;base.incidents=incidents.slice(0,100);
    base.promptAnalysis=readPromptAnalysis(db,descriptor,promptDetailLimit);
    const prompts=readPrompts(db,descriptor);base.promptGroupsTruncated=prompts.length>100;base.prompts=prompts.slice(0,100);
    const counts=db.prepare(`SELECT kind,count(*) n FROM analytics_events WHERE ${scopeInterval} AND scope IN ('production','upload') GROUP BY kind`).all(productionInterval(descriptor)) as {kind:string;n:number}[];
    base.events.counts=Object.fromEntries(counts.map(row=>[row.kind,row.n]));base.events.total=counts.reduce((n,row)=>n+row.n,0);
    const rows=db.prepare(`SELECT id,kind,at,scope,cycle_id cycleId,entity_id entityId,json FROM analytics_events WHERE ${scopeInterval} AND scope IN ('production','upload') ORDER BY rowid DESC LIMIT 101`).all(productionInterval(descriptor)) as Array<{id:string;kind:string;at:string;scope:string;cycleId:string|null;entityId:string;json:string}>;
    base.events.truncated=rows.length>100;base.events.items=rows.slice(0,100).map(({json,...row})=>({...row,data:JSON.parse(json)}));
    return base;
  })();}catch{return {...base,activeProduction:null,crossDay:null,promptAnalysis:null,causes:null,uploadTiming:null,durations:null,incidents:[],incidentsTruncated:false,prompts:[],promptGroupsTruncated:false,capture:{available:false,startedAt:null,reason:'อ่านประวัติเหตุการณ์ไม่ได้ กรุณาอ่านใหม่'},production:null,upload:null,events:{counts:{},total:0,items:[],truncated:false}};}
}

function duration(db:SqliteDatabase,d:ReportDescriptor,kind:string):DurationSummary {
 return durationSummary(db,d,kind==='production.video_received'?'video':'release');
}
function readIncidents(db:SqliteDatabase,d:ReportDescriptor):ProductionReport['incidents'] {
 const rows=db.prepare(`SELECT a.id,a.kind,a.scope,a.entity_id entityId,a.at openedAt FROM analytics_events a WHERE a.kind IN ('production.stop_applied','upload.hold_applied') AND ${scopeInterval.replaceAll('at>=@startSeek','a.at>=@startSeek').replaceAll('at<@endSeek','a.at<@endSeek').replaceAll('julianday(at)','julianday(a.at)').replaceAll('analytics_events.','a.')} ORDER BY a.rowid DESC LIMIT 101`).all(productionInterval(d)) as Array<{id:string;kind:string;scope:string;entityId:string;openedAt:string}>;
 const close=db.prepare('SELECT kind,scope,entity_id entityId,at FROM analytics_events WHERE id=?');
 const time=(value:string)=>{const n=Date.parse(value);return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)&&Number.isFinite(n)&&new Date(n).toISOString()===value?n:null;};
 return rows.map(({scope,...row})=>{
  const expectedScope=row.kind==='production.stop_applied'?'production':'upload',kind=expectedScope==='production'?'production.stop_cleared':'upload.hold_cleared',key=expectedScope==='production'?row.entityId:row.id;
  const end=close.get(createHash('sha256').update(kind+':'+key).digest('hex')) as {kind:string;scope:string;entityId:string;at:string}|undefined;
  const a=time(row.openedAt),b=end?time(end.at):null;
  if(a===null||scope!==expectedScope||!row.entityId.trim()||(end&&(b===null||b<a||end.kind!==kind||end.scope!==scope||end.entityId!==row.entityId)))return {...row,closedAt:null,minutes:null,reason:'ตัวตนเหตุปลดหรือหลักฐานเวลาไม่สอดคล้อง ยังไม่ทราบระยะเวลา ไม่ใช่0นาที'};
  const closedAt=b!==null&&b<=Date.parse(d.asOf)?end!.at:null;
  return {...row,closedAt,minutes:((closedAt?b!:Date.parse(d.asOf))-a)/60000,reason:closedAt?'เวลาถึงเหตุปลดที่ตรงกับเหตุเปิดเดียวกัน ไม่ใช่เวลาหยุดรวมระบบ':'ยังไม่พบเหตุปลดที่ตรงกันภายในเวลารายงาน แสดงเวลาที่ผ่านไปถึง asOf ไม่ใช่ระยะเวลากู้คืนที่จบแล้ว'};
 });
}
function readPrompts(db:SqliteDatabase,d:ReportDescriptor):ProductionReport['prompts'] {
 const rows=db.prepare(`WITH a AS (SELECT cycle_id,json_extract(json,'$.promptHash') hash FROM analytics_events WHERE kind='production.admitted' AND ${scopeInterval}),
 o AS (SELECT hash,(SELECT e.kind FROM analytics_events e WHERE e.scope='production' AND e.cycle_id=a.cycle_id AND e.kind IN ('production.succeeded','production.failed','production.cancelled') AND julianday(e.at)<=julianday(@asOf) ORDER BY e.rowid DESC LIMIT 1) outcome FROM a)
 SELECT hash,count(*) admitted,coalesce(sum(outcome='production.succeeded'),0) succeeded,coalesce(sum(outcome='production.failed'),0) failed,coalesce(sum(outcome IS NULL),0) pending FROM o GROUP BY hash ORDER BY admitted DESC,hash LIMIT 101`).all(productionInterval(d)) as Array<Omit<ProductionReport['prompts'][number],'successRate'>>;
 return rows.map(r=>({...r,successRate:r.succeeded+r.failed?r.succeeded/(r.succeeded+r.failed)*100:null}));
}

/** Hash-only projections preserve admission composition without hydrating mutable Prompt/job payloads. */
function readPromptAnalysis(db:SqliteDatabase,d:ReportDescriptor,detailLimit:number):PromptAnalysis {
 const limit=Number.isInteger(detailLimit)?Math.max(1,Math.min(5000,detailLimit)):100;
 const raw=db.prepare(outcomesCte+`SELECT cycle_id cycleId,entityId,admittedAt,json_extract(identity,'$.promptHash') hash,json_extract(identity,'$.productId') productId,outcome,recovered,
 (SELECT strftime('%Y-%m-%dT%H:%M:%fZ',min(julianday(e.at))) FROM analytics_events e WHERE e.scope='production' AND e.cycle_id=o.cycle_id AND e.kind='production.video_received' AND julianday(e.at) BETWEEN julianday(o.admittedAt) AND julianday(@asOf)) videoAt,
 (SELECT strftime('%Y-%m-%dT%H:%M:%fZ',min(julianday(e.at))) FROM analytics_events e WHERE e.scope='production' AND e.cycle_id=o.cycle_id AND e.kind='production.succeeded' AND julianday(e.at) BETWEEN julianday(o.admittedAt) AND julianday(@asOf)) releaseAt
 FROM outcomes o ORDER BY admissionRowId DESC LIMIT 5001`).all({...productionInterval(d),scope:'production'}) as Array<{cycleId:string;entityId:string;admittedAt:string;hash:unknown;productId:unknown;outcome:string|null;recovered:number;videoAt:string|null;releaseAt:string|null}>;
 const sourceTruncated=raw.length>5000,day=(at:string|null)=>{const n=at===null?NaN:Date.parse(at);return Number.isFinite(n)?new Date(n+7*3600000).toISOString().slice(0,10):null;};
 const cycles:PromptCycle[]=raw.slice(0,5000).map(r=>{
  const productId=typeof r.productId==='string'&&/^\d+:\d+$/.test(r.productId)?r.productId:null;
  const minutes=(end:string|null)=>{const n=end===null?NaN:(Date.parse(end)-Date.parse(r.admittedAt))/60000;return Number.isFinite(n)&&n>=0?n:null;};
  return {cycleId:r.cycleId,entityId:r.entityId,admittedAt:r.admittedAt,admissionDay:day(r.admittedAt),hash:typeof r.hash==='string'&&/^[a-f0-9]{64}$/.test(r.hash)?r.hash:null,productId,shopId:productId?.split(':')[0]??null,outcome:r.outcome==='production.succeeded'?'succeeded':r.outcome==='production.failed'?'failed':r.outcome==='production.cancelled'?'cancelled':'pending',recovered:!!r.recovered,videoAt:r.videoAt,releaseAt:r.releaseAt,videoMinutes:minutes(r.videoAt),releaseMinutes:minutes(r.releaseAt)};
 });
 const duration=(items:PromptCycle[],kind:'video'|'release'):DurationSummary=>{
  const samples=items.filter(r=>r[kind==='video'?'videoMinutes':'releaseMinutes']!==null),values=samples.map(r=>r[kind==='video'?'videoMinutes':'releaseMinutes']!).sort((a,b)=>a-b),n=values.length;
  return {samples:n,medianMinutes:n&&!sourceTruncated?(values[Math.floor((n-1)/2)]!+values[Math.ceil((n-1)/2)]!)/2:null,p90Minutes:n&&!sourceTruncated?values[Math.ceil(n*.9)-1]!:null,crossDay:samples.filter(r=>day(r[kind==='video'?'videoAt':'releaseAt'])!==r.admissionDay).length,truncated:sourceTruncated};
 };
 const groupings:PromptAnalysis['groupings']=(['prompt','product','store','day'] as const).map(kind=>{
  const groups=new Map<string,{hash:string|null;productId:string|null;shopId:string|null;day:string|null;items:PromptCycle[]}>();
  for(const item of cycles){const dimensions={hash:item.hash,productId:kind==='product'?item.productId:null,shopId:kind==='store'||kind==='product'?item.shopId:null,day:kind==='day'?item.admissionDay:null},key=JSON.stringify(dimensions),group=groups.get(key)??{...dimensions,items:[]};group.items.push(item);groups.set(key,group);}
  const rows:PromptOutcomeGroup[]=[...groups].map(([key,{items,...identity}])=>{
   const succeeded=items.filter(r=>r.outcome==='succeeded').length,failed=items.filter(r=>r.outcome==='failed').length,cancelled=items.filter(r=>r.outcome==='cancelled').length,pending=items.length-succeeded-failed-cancelled,recoveredSuccess=items.filter(r=>r.outcome==='succeeded'&&r.recovered).length,recoveredFailed=items.filter(r=>r.outcome==='failed'&&r.recovered).length,terminal=succeeded+failed,eligible=items.length-cancelled;
   return {key,...identity,terminal,eligible,firstPassSucceeded:succeeded-recoveredSuccess,admitted:items.length,succeeded,failed,pending,cancelled,recoveredSuccess,recoveredFailed,successRate:terminal&&!sourceTruncated?succeeded/terminal*100:null,firstPassSuccessRate:terminal&&!sourceTruncated?(succeeded-recoveredSuccess)/terminal*100:null,recoveredSuccessRate:recoveredSuccess+recoveredFailed&&!sourceTruncated?recoveredSuccess/(recoveredSuccess+recoveredFailed)*100:null,knownOutcomeCoverage:eligible&&!sourceTruncated?terminal/eligible*100:null,video:duration(items,'video'),release:duration(items,'release')};
  }).sort((a,b)=>Number(a.hash===null)-Number(b.hash===null)||(kind==='product'?Number(a.productId===null)-Number(b.productId===null):kind==='store'?Number(a.shopId===null)-Number(b.shopId===null):kind==='day'?Number(a.day===null)-Number(b.day===null):0)||b.admitted-a.admitted||a.key.localeCompare(b.key));
  return {kind,total:rows.length,rows:rows.slice(0,limit),truncated:rows.length>limit};
 });
 return {cohortSize:cycles.length,knownPromptCycles:cycles.filter(r=>r.hash!==null).length,sourceTruncated,groupings,details:cycles.slice(0,limit),detailsTruncated:cycles.length>limit,reason:'กลุ่มรอบผลิตที่รับเข้าในช่วง ติดตามถึงข้อมูล ณ; ฉบับคำสั่งยึด hash เมื่อรับเข้า ไม่อ่าน Prompt ปัจจุบันหรือรวมการลองใหม่เป็นรอบใหม่ · แยกสินค้า/ร้าน/วันรับเข้าไทยเพื่อเห็นส่วนผสมตัวอย่าง ไม่พิสูจน์ว่าคำสั่งทำให้คุณภาพหรือผลดีขึ้น · สำเร็จ/ผ่านครั้งแรกใช้ตัวหารงานรู้ผล ไม่รวมงานค้างหรือยกเลิก; ความครอบคลุมใช้รอบไม่ยกเลิก · เวลาวัดจากรับเข้าไปยังผลครั้งแรกที่ถูกต้อง แสดงเฉพาะช่วงที่จบแล้วพร้อมจำนวนตัวอย่าง · รุ่น/ตัวตนที่ขาดเป็นไม่ทราบ ไม่สร้างย้อนหลัง; มิติที่ไม่ใช้แยกกลุ่มคือรวม ไม่ใช่ข้อมูลสูญหาย'+(sourceTruncated?' · จำกัด5,000รอบรับเข้าล่าสุด ประชากรเป็นบางส่วน จึงไม่คำนวณอัตรา/ค่ามัธยฐาน/p90ทั้งช่วง':'')};
}

const uploadTracesCte=outcomesCte+`, traces AS (
 SELECT o.*,json_extract(identity,'$.result')='execution-v1' traced,
 (SELECT min(julianday(e.at)) FROM analytics_events e WHERE e.scope='upload' AND e.cycle_id=o.cycle_id AND e.kind='upload.execution_started' AND julianday(e.at) BETWEEN julianday(o.admittedAt) AND julianday(@asOf)) started,
 (SELECT min(julianday(e.at)) FROM analytics_events e WHERE e.scope='upload' AND e.cycle_id=o.cycle_id AND e.kind='upload.succeeded' AND json_extract(e.json,'$.result')='submitted' AND julianday(e.at) BETWEEN julianday(o.admittedAt) AND julianday(@asOf)) ack,
 (SELECT count(*) FROM analytics_events e WHERE e.scope='upload' AND e.cycle_id=o.cycle_id AND e.kind='upload.execution_started' AND julianday(e.at) BETWEEN julianday(o.admittedAt) AND julianday(@asOf)) executions,
 EXISTS(SELECT 1 FROM analytics_events e WHERE e.scope='upload' AND e.cycle_id=o.cycle_id AND e.kind IN ('upload.retry_started','upload.retry_reserved','upload.help_needed','upload.failed') AND julianday(e.at) BETWEEN julianday(o.admittedAt) AND julianday(@asOf)) recovery
 FROM outcomes o), eligible AS (SELECT *,outcome IN ('upload.succeeded','upload.failed') terminal,traced AND executions>0 complete FROM traces) `;
export type DurationKind='video'|'release'|'wait'|'ack';
/** The bounded sample population is shared by summary, drawer and CSV. */
function durationSamplesCte(kind:DurationKind):string {
 const upload=kind==='wait'||kind==='ack';
 const source=upload
  ? `SELECT o.*,${kind==='wait'?'julianday(admittedAt)':'started'} sampleStart,${kind==='wait'?'started':'ack'} sampleEnd FROM eligible o WHERE traced`
  : `SELECT o.*,julianday(admittedAt) sampleStart,(SELECT min(julianday(e.at)) FROM analytics_events e WHERE e.scope='production' AND e.cycle_id=o.cycle_id AND e.kind='${kind==='video'?'production.video_received':'production.succeeded'}' AND julianday(e.at) BETWEEN julianday(o.admittedAt) AND julianday(@asOf)) sampleEnd FROM outcomes o`;
 return (upload?uploadTracesCte:outcomesCte)+`, duration_source AS (${source}), duration_candidates AS (
 SELECT *,strftime('%Y-%m-%dT%H:%M:%fZ',sampleStart) startedAt,strftime('%Y-%m-%dT%H:%M:%fZ',sampleEnd) completedAt,(sampleEnd-sampleStart)*1440 minutes,date(sampleEnd,'+7 hours')<>date(sampleStart,'+7 hours') crossDay FROM duration_source WHERE sampleEnd>=sampleStart ORDER BY ${upload?'admittedAt DESC,cycle_id':'admissionRowId DESC'} LIMIT 5001), duration_samples AS (SELECT * FROM duration_candidates LIMIT 5000) `;
}
function durationSummary(db:SqliteDatabase,d:ReportDescriptor,kind:DurationKind):DurationSummary {
 const rows=db.prepare(durationSamplesCte(kind)+'SELECT minutes,crossDay FROM duration_candidates').all({...productionInterval(d),scope:kind==='wait'||kind==='ack'?'upload':'production'}) as {minutes:number;crossDay:number}[];
 const values=rows.slice(0,5000).sort((a,b)=>a.minutes-b.minutes),n=values.length;
 return {samples:n,medianMinutes:n?(values[Math.floor((n-1)/2)]!.minutes+values[Math.ceil((n-1)/2)]!.minutes)/2:null,p90Minutes:n?values[Math.ceil(n*.9)-1]!.minutes:null,crossDay:values.reduce((sum,r)=>sum+r.crossDay,0),truncated:rows.length>5000};
}
/** Endpoint and admission populations intentionally overlap for multi-day selections. */
function carrySamplesCte(kind:'video'|'release',direction:'in'|'out'):string {
 const endpoint=kind==='video'?'production.video_received':'production.succeeded';
 const selected=direction==='in'?'sampleEnd':'sampleStart';
 return `WITH carry_admitted AS (SELECT cycle_id,entity_id entityId,at admittedAt,json identity FROM analytics_events WHERE kind='production.admitted' AND scope='production' AND julianday(at)<=julianday(@asOf) AND ${productionEventFilter()}),
 carry_source AS (SELECT a.*,julianday(admittedAt) sampleStart,(SELECT min(julianday(e.at)) FROM analytics_events e WHERE e.scope='production' AND e.cycle_id=a.cycle_id AND e.kind='${endpoint}' AND julianday(e.at) BETWEEN julianday(a.admittedAt) AND julianday(@asOf)) sampleEnd FROM carry_admitted a),
 carry_candidates AS (SELECT *,strftime('%Y-%m-%dT%H:%M:%fZ',sampleStart) startedAt,strftime('%Y-%m-%dT%H:%M:%fZ',sampleEnd) completedAt,(sampleEnd-sampleStart)*1440 minutes,1 crossDay FROM carry_source WHERE sampleEnd>=sampleStart AND date(sampleEnd,'+7 hours')<>date(sampleStart,'+7 hours') AND ${selected}>=julianday(@start) AND ${selected}<julianday(@end) ORDER BY ${selected} DESC,cycle_id LIMIT 5001),carry_samples AS (SELECT * FROM carry_candidates LIMIT 5000) `;
}
/** Open production intervals share the captured admission cohort, never completed samples. */
const activeProductionCte=outcomesCte+`, active_production AS (
 SELECT o.*,(SELECT min(julianday(e.at)) FROM analytics_events e WHERE e.scope='production' AND e.cycle_id=o.cycle_id AND e.kind='production.video_received' AND julianday(e.at) BETWEEN julianday(o.admittedAt) AND julianday(@asOf)) videoAt
 FROM outcomes o WHERE outcome IS NULL) `;
const activeProductionColumns=`cycle_id cycleId,entityId,admittedAt,outcome,recovered,json_extract(identity,'$.channelId') channelId,json_extract(identity,'$.serial') serial,json_extract(identity,'$.productId') productId,admittedAt startedAt,@asOf measuredAsOf,CASE WHEN julianday(@asOf)>=julianday(admittedAt) THEN (julianday(@asOf)-julianday(admittedAt))*1440 ELSE NULL END minutes,date(@asOf,'+7 hours')<>date(admittedAt,'+7 hours') crossDay`;
function readActiveProduction(db:SqliteDatabase,d:ReportDescriptor):ActiveProduction {
 const args={...productionInterval(d),scope:'production'},counts=db.prepare(activeProductionCte+`SELECT count(*) total,coalesce(sum(videoAt IS NULL),0) awaitingVideo,coalesce(sum(videoAt IS NOT NULL),0) awaitingRelease FROM active_production`).get(args) as Pick<ActiveProduction,'total'|'awaitingVideo'|'awaitingRelease'>;
 const details=db.prepare(activeProductionCte+`SELECT ${activeProductionColumns},CASE WHEN videoAt IS NULL THEN 'awaiting-video' ELSE 'awaiting-release' END stage FROM active_production ORDER BY admissionRowId DESC LIMIT 100`).all(args) as ActiveProduction['details'];
 return {...counts,details,detailsTruncated:counts.total>details.length,reason:'รอบผลิตที่รับเข้าในช่วงและยังไม่มีผลสำเร็จ/ล้มเหลว/ยกเลิกถึงข้อมูล ณ · นาทีผ่านไปจากเวลารับเข้า รวมเวลารอและลองใหม่ แยกรอวิดีโอครั้งแรกกับได้รับวิดีโอแล้วรอผลิตผ่าน ไม่ใช่เวลาทำงาน Meta หรือคำทำนาย ไม่รวมในค่ามัธยฐาน/p90ของช่วงที่จบแล้ว · ตัวตนยึดเมื่อรับเข้า; ไม่สร้างงานเก่าที่ไม่มีหลักฐานเวลา'};
}
export interface CycleRow {cycleId:string;entityId:string;admittedAt:string;outcome:string|null;recovered:number;channelId:string|null;serial:string|null;productId:string|null;startedAt?:string;completedAt?:string;minutes?:number|null;measuredAsOf?:string;crossDay?:number}
export interface CycleDetail {report:string;descriptor:ReportDescriptor;scope:'production'|'upload';outcome:string;total:number;items:CycleRow[];nextOffset:number|null;sampleLimit:number|null;truncated:boolean}
export function readCycles(db:SqliteDatabase,d:ReportDescriptor,scope:'production'|'upload',outcome:string,offset:number,limit:number):Omit<CycleDetail,'report'|'descriptor'|'scope'|'outcome'>{
 if(scope==='production'&&(outcome==='active-video'||outcome==='active-release')){
  const args={...productionInterval(d),scope},where=outcome==='active-video'?'videoAt IS NULL':'videoAt IS NOT NULL',count=db.prepare(activeProductionCte+`SELECT count(*) n FROM active_production WHERE ${where}`).get(args) as {n:number};
  const items=db.prepare(activeProductionCte+`SELECT ${activeProductionColumns} FROM active_production WHERE ${where} ORDER BY admissionRowId DESC LIMIT @limit OFFSET @offset`).all({...args,limit,offset}) as CycleRow[];
  return {total:count.n,items,nextOffset:offset+items.length<count.n?offset+items.length:null,sampleLimit:null,truncated:false};
 }
 if(scope==='production'&&/^carry-(video|release)-(in|out)$/.test(outcome)){
  const [,kind,direction]=outcome.split('-') as [string,'video'|'release','in'|'out'],cte=carrySamplesCte(kind,direction),args=productionInterval(d);
  const count=(db.prepare(cte+'SELECT count(*) n FROM carry_candidates').get(args) as {n:number}).n,total=Math.min(count,5000);
  const items=db.prepare(cte+`SELECT cycle_id cycleId,entityId,admittedAt,(SELECT e.kind FROM analytics_events e WHERE e.scope='production' AND e.cycle_id=carry_samples.cycle_id AND e.kind IN ('production.succeeded','production.failed','production.cancelled') AND julianday(e.at)<=julianday(@asOf) ORDER BY e.rowid DESC LIMIT 1) outcome,EXISTS(SELECT 1 FROM analytics_events e WHERE e.scope='production' AND e.cycle_id=carry_samples.cycle_id AND e.kind='production.retry_started' AND julianday(e.at)<=julianday(@asOf)) recovered,json_extract(identity,'$.channelId') channelId,json_extract(identity,'$.serial') serial,json_extract(identity,'$.productId') productId,startedAt,completedAt,minutes,crossDay FROM carry_samples LIMIT @limit OFFSET @offset`).all({...args,limit,offset}) as CycleRow[];
  return {total,items,nextOffset:offset+items.length<total?offset+items.length:null,sampleLimit:5000,truncated:count>5000};
 }
 if(outcome.startsWith('duration-')){
  const kind=outcome.slice(9) as DurationKind,cte=durationSamplesCte(kind),args={...productionInterval(d),scope};
  const count=db.prepare(cte+'SELECT count(*) n FROM duration_candidates').get(args) as {n:number};
  const total=Math.min(count.n,5000),items=db.prepare(cte+`SELECT cycle_id cycleId,entityId,admittedAt,outcome,recovered,json_extract(identity,'$.channelId') channelId,json_extract(identity,'$.serial') serial,json_extract(identity,'$.productId') productId,startedAt,completedAt,minutes,crossDay FROM duration_samples ORDER BY admittedAt DESC,cycle_id LIMIT @limit OFFSET @offset`).all({...args,limit,offset}) as CycleRow[];
  return {total,items,nextOffset:offset+items.length<total?offset+items.length:null,sampleLimit:5000,truncated:count.n>5000};
 }
 const args={...productionInterval(d),scope,outcome},cte=scope==='upload'?uploadTracesCte:outcomesCte,table=scope==='upload'?'eligible':'outcomes';
 const where=`WHERE (@outcome='all' OR outcome=@scope||'.'||@outcome OR (@outcome='pending' AND outcome IS NULL)
 OR (@outcome='terminal' AND outcome IN (@scope||'.succeeded',@scope||'.failed'))
 OR (@outcome='eligible' AND (outcome IS NULL OR outcome<>@scope||'.cancelled'))
 OR (@outcome='first-pass' AND outcome=@scope||'.succeeded' AND NOT recovered)
 OR (@outcome='recovered-success' AND recovered AND outcome=@scope||'.succeeded')
 OR (@outcome='recovered-terminal' AND recovered AND outcome IN (@scope||'.succeeded',@scope||'.failed'))
 ${scope==='upload'?"OR (@outcome='trace-terminal' AND terminal AND complete) OR (@outcome='execution-first-pass' AND complete AND outcome='upload.succeeded' AND executions=1 AND NOT recovery)":''})`;

 const total=(db.prepare(cte+'SELECT count(*) n FROM '+table+' '+where).get(args) as {n:number}).n;
 const items=db.prepare(cte+`SELECT cycle_id cycleId,entityId,admittedAt,outcome,recovered,json_extract(identity,'$.channelId') channelId,json_extract(identity,'$.serial') serial,json_extract(identity,'$.productId') productId FROM ${table} ${where} ORDER BY admittedAt DESC,cycle_id LIMIT @limit OFFSET @offset`).all({...args,limit,offset}) as CycleRow[];
 return {total,items,nextOffset:offset+items.length<total?offset+items.length:null,sampleLimit:null,truncated:false};
}

/** Prospective trace marker prevents legacy admissions from becoming complete traces on receipt replay. */
function readUploadTiming(db:SqliteDatabase,d:ReportDescriptor):UploadTiming {
 const args={...productionInterval(d),scope:'upload'},cte=uploadTracesCte;
 const row=db.prepare(cte+`SELECT coalesce(sum(traced),0) tracedAdmissions,coalesce(sum(terminal),0) terminal,
 coalesce(sum(terminal AND complete),0) tracedTerminal,
 coalesce(sum(complete AND outcome='upload.succeeded' AND executions=1 AND NOT recovery),0) firstPass FROM eligible`).get(args) as {tracedAdmissions:number;terminal:number;tracedTerminal:number;firstPass:number};
 const measure=(kind:'wait'|'ack')=>durationSummary(db,d,kind);
 const open=db.prepare(cte+`SELECT cycle_id cycleId,entityId,CASE WHEN started IS NULL THEN 'waiting' ELSE 'awaiting-ack' END stage,(julianday(@asOf)-coalesce(started,julianday(admittedAt)))*1440 minutes FROM eligible WHERE traced AND outcome IS NULL AND ack IS NULL ORDER BY admittedAt DESC,cycle_id LIMIT 101`).all(args) as UploadTiming['open'];
 return {...row,traceCoverage:row.terminal?row.tracedTerminal/row.terminal*100:null,firstPassRate:row.tracedTerminal?row.firstPass/row.tracedTerminal*100:null,wait:measure('wait'),ack:measure('ack'),open:open.slice(0,100),openTruncated:open.length>100};
}

const causeLabels:Record<string,string>={
 'production-video':'ผลิตวิดีโอ','production-caption':'จัดทำแคปชัน','production-release':'นำคลิปเข้าคลัง','production-preparation':'เตรียมงานผลิต',
 'upload-import-empty':'นำเข้าสินค้าแล้วไม่พบรายการ','upload-import-pending':'นำเข้าสินค้ายังไม่เสร็จ','upload-session-transport':'การเชื่อมต่อเซสชันโทรศัพท์',
 'upload-account-entry':'เข้า/เลือกบัญชี','upload-media-transfer':'เตรียมส่งไฟล์เข้ามือถือ','upload-compose':'เตรียมหน้าสร้างโพสต์','upload-product-attachment':'แนบสินค้า','upload-pre-post':'ตรวจขั้นก่อนส่ง','upload-screen-recovery':'รายงานหน้าจอและเปิด Shopee ใหม่',unknown:'ไม่มีรหัสสาเหตุที่ระบุได้'};
function readCauses(db:SqliteDatabase,d:ReportDescriptor):CauseReport {
 const rows=db.prepare(`SELECT a.id,a.scope,a.cycle_id cycleId,a.entity_id entityId,a.at openedAt,a.json,
 (SELECT c.json FROM analytics_events c WHERE c.kind=a.scope||'.incident_closed' AND c.scope=a.scope AND c.cycle_id IS a.cycle_id AND c.entity_id=a.entity_id AND json_extract(c.json,'$.incidentId')=json_extract(a.json,'$.incidentId') AND julianday(c.at)<=julianday(@asOf) ORDER BY c.rowid LIMIT 1) closeJson,
 (SELECT c.at FROM analytics_events c WHERE c.kind=a.scope||'.incident_closed' AND c.scope=a.scope AND c.cycle_id IS a.cycle_id AND c.entity_id=a.entity_id AND json_extract(c.json,'$.incidentId')=json_extract(a.json,'$.incidentId') AND julianday(c.at)<=julianday(@asOf) ORDER BY c.rowid LIMIT 1) closedAt
 FROM analytics_events a WHERE a.kind IN ('production.incident_opened','upload.incident_opened') AND ${scopeInterval.replaceAll('at>=@startSeek','a.at>=@startSeek').replaceAll('at<@endSeek','a.at<@endSeek').replaceAll('julianday(at)','julianday(a.at)').replaceAll('analytics_events.','a.')} ORDER BY a.rowid DESC LIMIT 5001`).all(productionInterval(d)) as Array<{id:string;scope:string;cycleId:string|null;entityId:string;openedAt:string;json:string;closeJson:string|null;closedAt:string|null}>;
 const details:CauseIncident[]=rows.slice(0,5000).map(({json,closeJson,...row})=>{
  const data=JSON.parse(json),close=closeJson?JSON.parse(closeJson):null,code=typeof data.causeCode==='string'&&Object.hasOwn(causeLabels,data.causeCode)&&data.causeCode.startsWith(row.scope+'-')?data.causeCode:'unknown';
  const duration=row.closedAt?(Date.parse(row.closedAt)-Date.parse(row.openedAt))/60000:null;
  return {...row,cause:code,label:causeLabels[code]!,productId:typeof data.productId==='string'?data.productId:null,channelId:typeof data.channelId==='string'?data.channelId:null,outcome:row.closedAt?(['recovered','skipped','requeued'].includes(close?.result)?close.result:'unknown'):null,minutes:duration!==null&&Number.isFinite(duration)&&duration>=0?duration:null,openMinutes:row.closedAt?null:Math.max(0,(Date.parse(d.asOf)-Date.parse(row.openedAt))/60000)};
 });
 const groups=new Map<string,CauseIncident[]>();for(const r of details){const key=r.scope+':'+r.cause;const items=groups.get(key)??[];items.push(r);groups.set(key,items);}
 const unique=(items:CauseIncident[],key:'cycleId'|'productId'|'channelId')=>new Set(items.map(r=>r[key]).filter(Boolean)).size;
 const items:CauseGroup[]=[...groups.values()].map(items=>{
  const first=items[0]!,closed=items.filter(r=>r.closedAt!==null),values=closed.map(r=>r.minutes).filter((n):n is number=>n!==null).sort((a,b)=>a-b),n=values.length;
  return {scope:first.scope,cause:first.cause,label:first.label,incidents:items.length,closed:closed.length,open:items.length-closed.length,recovered:items.filter(r=>r.outcome==='recovered').length,skipped:items.filter(r=>r.outcome==='skipped').length,requeued:items.filter(r=>r.outcome==='requeued').length,cycles:unique(items,'cycleId'),products:unique(items,'productId'),channels:unique(items,'channelId'),knownProductIncidents:items.filter(r=>r.productId).length,knownChannelIncidents:items.filter(r=>r.channelId).length,durationSamples:n,invalidDurations:closed.length-n,completedMinutes:values.reduce((a,b)=>a+b,0),medianMinutes:n?(values[Math.floor((n-1)/2)]!+values[Math.ceil((n-1)/2)]!)/2:null,p90Minutes:n?values[Math.ceil(n*.9)-1]!:null,openMinutes:items.reduce((sum,r)=>sum+(r.openMinutes??0),0)};
 }).sort((a,b)=>b.completedMinutes-a.completedMinutes||b.incidents-a.incidents||a.scope.localeCompare(b.scope)||a.cause.localeCompare(b.cause));
 const startedAt=(db.prepare("SELECT min(at) at FROM analytics_events WHERE kind IN ('production.incident_opened','upload.incident_opened') AND julianday(at)<=julianday(?)").get(d.asOf) as {at:string|null}).at;
 return {startedAt,total:details.length,closed:details.filter(r=>r.closedAt!==null).length,open:details.filter(r=>r.closedAt===null).length,truncated:rows.length>5000,items,details:details.slice(0,100),detailsTruncated:details.length>100,reason:'การผลิตนับเฉพาะเหตุล้มเหลวสุดท้ายที่เปิดปัญหา; อัปโหลดนับเหตุที่เริ่มจองกู้คืน ไม่ใช่ข้อผิดพลาดทุกครั้ง · อันดับจากเหตุที่เปิดในช่วงที่เลือก ติดตามถึงข้อมูล ณ; จำนวนนาทีรวมเป็นนาทีต่อเหตุ ไม่ใช่เวลาระบบหยุดแบบหักเหตุซ้อน รหัสเป็นหมวดที่บันทึกขณะเกิดเหตุ ไม่ใช่การพิสูจน์ต้นเหตุ; นำกลับคิว/ข้ามงานคือปิดการจัดการ ไม่ใช่กู้คืนสำเร็จ เหตุเก่าไม่ได้สร้างรหัสย้อนหลังจากข้อความหรือค่าปัจจุบัน'};
}

export interface ProductFailureRow {productId:string;scope:'production'|'upload';admitted:number;succeeded:number;failed:number;pending:number;cancelled:number;failedChannels:number;channels:number;crossChannel:boolean;failureRate:number|null;knownOutcomeCoverage:number|null;channelDetails:Array<{channelId:string;succeeded:number;failed:number;pending:number;cancelled:number}>}
export interface ProductFailureDetail {cycleId:string;productId:string;channelId:string;scope:'production'|'upload';admittedAt:string;outcome:string|null;entityId:string}
export interface ProductFailures {available:boolean;capturedCycles:number|null;excludedIdentity:number|null;crossChannelProducts:number|null;totalGroups:number|null;items:ProductFailureRow[];details:ProductFailureDetail[];truncated:boolean;groupsTruncated:boolean;detailsTruncated:boolean;reason:string}
/** Same admission cohort/outcome semantics as cycle contributors; only captured identity is projected. */
export function productFailures(db:SqliteDatabase|undefined,d:ReportDescriptor):ProductFailures {
 const reason='เลือกชุดรอบที่รับเข้าในช่วงวัน และติดตามผลถึงข้อมูล ณ; ผลิตกับอัปโหลดแยกกัน · ข้ามหลายช่องหมายถึงล้มเหลวปลายทางอย่างน้อย 2 ช่องที่ทราบรหัส ไม่ใช่การพิสูจน์ว่าสินค้าเป็นต้นเหตุ การลองใหม่/รับคิวใหม่ช่องเดิมเพิ่มรอบได้ แต่ไม่เพิ่มจำนวนช่อง · งานค้างไม่ใช่ล้มเหลว ประวัติก่อนเริ่มเก็บและตัวตนที่ขาดไม่ถูกสร้างย้อนหลัง';
 const empty:ProductFailures={available:false,capturedCycles:null,excludedIdentity:null,crossChannelProducts:null,totalGroups:null,items:[],details:[],truncated:false,groupsTruncated:false,detailsTruncated:false,reason:'ประวัติรอบงานไม่พร้อม ยังไม่ทราบจำนวน ไม่ใช่ศูนย์ · '+reason};if(!db)return empty;
 try{return db.transaction(()=>{
  if(!db.prepare('SELECT 1 FROM analytics_capture WHERE id=1 AND version=1').get())return empty;
  const groups=new Map<string,ProductFailureDetail[]>(),details:ProductFailureDetail[]=[];let capturedCycles=0,excludedIdentity=0,truncated=false;
  for(const scope of ['production','upload'] as const){
   const rows=db.prepare(outcomesCte+`SELECT cycle_id cycleId,admittedAt,entityId,outcome,json_extract(identity,'$.productId') productId,json_extract(identity,'$.channelId') channelId FROM outcomes ORDER BY admittedAt DESC,cycle_id LIMIT 5001`).all({...productionInterval(d),scope}) as Array<Omit<ProductFailureDetail,'scope'>>;
   truncated ||=rows.length>5000;
   for(const row of rows.slice(0,5000)){
    capturedCycles++;
    if(typeof row.productId!=='string'||!/^\d+:\d+$/.test(row.productId)||typeof row.channelId!=='string'||!row.channelId.trim()||!row.cycleId){excludedIdentity++;continue;}
    const detail={...row,scope},key=scope+':'+row.productId;details.push(detail);const group=groups.get(key)??[];group.push(detail);groups.set(key,group);
   }
  }
  const items:ProductFailureRow[]=[];
  for(const group of groups.values()){
   const head=group[0]!,count=(value:string)=>group.filter(r=>r.outcome===head.scope+'.'+value).length,failed=count('failed');if(!failed)continue;
   const succeeded=count('succeeded'),cancelled=count('cancelled'),pending=group.filter(r=>r.outcome===null).length,byChannel=new Map<string,ProductFailureDetail[]>();for(const r of group){const own=byChannel.get(r.channelId)??[];own.push(r);byChannel.set(r.channelId,own);}
   const channelDetails=[...byChannel].sort(([a],[b])=>a.localeCompare(b)).map(([channelId,own])=>({channelId,succeeded:own.filter(r=>r.outcome===head.scope+'.succeeded').length,failed:own.filter(r=>r.outcome===head.scope+'.failed').length,pending:own.filter(r=>r.outcome===null).length,cancelled:own.filter(r=>r.outcome===head.scope+'.cancelled').length}));
   const failedChannels=channelDetails.filter(r=>r.failed>0).length;
   items.push({productId:head.productId,scope:head.scope,admitted:group.length,succeeded,failed,pending,cancelled,failedChannels,channels:byChannel.size,crossChannel:failedChannels>=2,failureRate:failed/(succeeded+failed)*100,knownOutcomeCoverage:group.length-cancelled?(succeeded+failed)/(group.length-cancelled)*100:null,channelDetails});
  }
  items.sort((a,b)=>b.failedChannels-a.failedChannels||b.failed-a.failed||a.scope.localeCompare(b.scope)||a.productId.localeCompare(b.productId));
  const failing=new Set(items.map(r=>r.scope+':'+r.productId)),relevant=details.filter(r=>failing.has(r.scope+':'+r.productId)).sort((a,b)=>Date.parse(b.admittedAt)-Date.parse(a.admittedAt)||a.scope.localeCompare(b.scope)||a.cycleId.localeCompare(b.cycleId));
  return {available:true,capturedCycles,excludedIdentity,crossChannelProducts:new Set(items.filter(r=>r.crossChannel).map(r=>r.productId)).size,totalGroups:items.length,items,details:relevant,truncated,groupsTruncated:false,detailsTruncated:false,reason};
 })();}catch{return empty;}
}

export interface GenerationItem {requestId:string;jobId:string;cycleId:string|null;stage:string;sentAt:string;confirmedAt:string}
export interface GenerationReport {available:boolean;sent:number|null;stages:Array<{stage:string;sent:number}>;truncated:boolean;detailsTruncated:boolean;items:GenerationItem[];cohort:{admitted:number;traced:number;sent:number;released:number;failed:number;pending:number;cancelled:number;stages:Array<{stage:string;sent:number}>;reservedUnsent:number;unknownAttempts:number;unmatchedInvocations:number;requestsPerRelease:number|null}|null;reason:string}
function readGeneration(db:SqliteDatabase|undefined,d:ReportDescriptor):GenerationReport {
 const reason='นับคำขอไม่ซ้ำเมื่อมีเวลากดส่งเสร็จและพบข้อความในแชทที่ผูกกับคำขอแล้ว เลือกวันตามเวลากดส่งและต้องพบหลักฐานยืนยันไม่เกินเวลาตัดรายงาน การจอง/เริ่มเรียก worker/ตรวจผลเดิมไม่นับเป็นส่งจริง; ข้อมูลเก่าไม่มีหลักฐานครบไม่สร้างย้อนหลัง อัตราคำขอต่อคลิปใช้คำขอทั้งหมดถึงเวลาตัดรายงานจากรอบผลิตที่รับเข้าในช่วงเดียวกัน หารรอบที่ผลิตผ่าน มีงานค้าง/ยกเลิกแสดงแยก ไม่ใช่ต้นทุนเงินจริงหรือจำนวนคลิปไม่ซ้ำข้ามรอบ';
 const empty:GenerationReport={available:false,sent:null,stages:[],truncated:false,detailsTruncated:false,items:[],cohort:null,reason};if(!db)return empty;
 try{return db.transaction(()=>{
  const args=productionInterval(d),cohorts=db.prepare(outcomesCte+'SELECT * FROM outcomes ORDER BY admittedAt,cycle_id LIMIT 5001').all({...args,scope:'production'}) as Array<{cycle_id:string;admittedAt:string;identity:string;outcome:string|null}>;
  const rows=db.prepare(`SELECT id,kind,at,cycle_id cycle,entity_id entity,json FROM analytics_events WHERE scope='production' AND kind IN ('production.request_reserved','production.request_attempted','production.request_submitted','production.request_started','production.check_started') AND julianday(at)<=julianday(@asOf) AND ${productionEventFilter()} ORDER BY rowid LIMIT 20001`).all(productionInterval(d)) as Array<{id:string;kind:string;at:string;cycle:string|null;entity:string;json:string}>;
  const admissions=cohorts.slice(0,5000),selected=new Map(admissions.map(a=>[a.cycle_id,a])),requests=new Map<string,{reserved:(typeof rows)[number];data:{requestId:string;stage:string};attempted:boolean;proof:GenerationItem|null}>(),invocations:Array<{cycle:string|null;requestId:string|null}>=[];
  const time=(at:unknown)=>typeof at==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(at)&&at.endsWith('Z')&&Number.isFinite(Date.parse(at))&&new Date(at).toISOString().slice(0,10)===at.slice(0,10)?Date.parse(at):NaN;
  const stages=new Set(['ugc','caption','video','image','analysis','copy']);let invalid=0;
  // Reservations are immutable lineage anchors, never reconstructed from the current job mapping.
  for(const row of rows.slice(0,20000))if(row.kind==='production.request_reserved'){
   const data=JSON.parse(row.json) as {requestId?:string;stage?:string};if(!data.requestId||!data.stage||!stages.has(data.stage)||!Number.isFinite(time(row.at))||requests.has(data.requestId)){invalid++;continue;}requests.set(data.requestId,{reserved:row,data:{requestId:data.requestId,stage:data.stage},attempted:false,proof:null});
  }
  for(const row of rows.slice(0,20000)){
   const data=JSON.parse(row.json) as {requestId?:string;stage?:string;confirmedAt?:string};
   if(row.kind==='production.request_started'||row.kind==='production.check_started'){invocations.push({cycle:row.cycle,requestId:data.requestId??null});continue;}
   if(row.kind==='production.request_reserved')continue;
   const request=data.requestId?requests.get(data.requestId):undefined;
   if(!request||request.reserved.cycle!==row.cycle||request.reserved.entity!==row.entity||request.data.stage!==data.stage){if(row.cycle&&selected.has(row.cycle))invalid++;continue;}
   if(row.kind==='production.request_attempted'){request.attempted=true;continue;}
   const at=time(row.at),confirmed=time(data.confirmedAt);
   if(!Number.isFinite(at)||!Number.isFinite(confirmed)||at<time(request.reserved.at)||confirmed<at||confirmed>Date.parse(d.asOf)){if(confirmed<=Date.parse(d.asOf)||!Number.isFinite(confirmed))invalid++;continue;}
   if(request.proof){invalid++;continue;}
   request.proof={requestId:request.data.requestId,jobId:row.entity,cycleId:row.cycle,stage:request.data.stage,sentAt:row.at,confirmedAt:data.confirmedAt!};
  }
  const all=[...requests.values()],proofs=all.flatMap(r=>r.proof?[r.proof]:[]),items=proofs.filter(p=>time(p.sentAt)>=Date.parse(args.start)&&time(p.sentAt)<Date.parse(args.end)).sort((a,b)=>b.sentAt.localeCompare(a.sentAt)||a.requestId.localeCompare(b.requestId));
  const cohortRequests=all.filter(r=>r.reserved.cycle&&selected.has(r.reserved.cycle)&&time(r.reserved.at)>=time(selected.get(r.reserved.cycle)!.admittedAt));
  const tracked=admissions.filter(a=>(JSON.parse(a.identity) as {result?:string}).result==='requests-v1').length;
  const requestKeys=new Set(cohortRequests.map(r=>JSON.stringify([r.reserved.cycle,r.data.requestId])));
  const unmatched=invocations.filter(i=>i.cycle&&selected.has(i.cycle)&&(!i.requestId||!requestKeys.has(JSON.stringify([i.cycle,i.requestId])))).length;
  const invoked=new Set(invocations.map(i=>JSON.stringify([i.cycle,i.requestId])));
  const unknown=cohortRequests.filter(r=>(r.attempted||invoked.has(JSON.stringify([r.reserved.cycle,r.data.requestId])))&&!r.proof).length;
  const cohortStageCounts=new Map<string,number>();for(const r of cohortRequests)if(r.proof)cohortStageCounts.set(r.data.stage,(cohortStageCounts.get(r.data.stage)??0)+1);
  const cohort={stages:[...cohortStageCounts].sort(([a],[b])=>a.localeCompare(b)).map(([stage,sent])=>({stage,sent})),admitted:admissions.length,traced:tracked,sent:cohortRequests.filter(r=>r.proof).length,released:admissions.filter(a=>a.outcome==='production.succeeded').length,failed:admissions.filter(a=>a.outcome==='production.failed').length,pending:admissions.filter(a=>!a.outcome).length,cancelled:admissions.filter(a=>a.outcome==='production.cancelled').length,reservedUnsent:cohortRequests.filter(r=>!r.attempted&&!r.proof&&!invoked.has(JSON.stringify([r.reserved.cycle,r.data.requestId]))).length,unknownAttempts:unknown,unmatchedInvocations:unmatched,requestsPerRelease:null as number|null};
  const truncated=cohorts.length>5000||rows.length>20000;
  if(!truncated&&!invalid&&!unknown&&!unmatched&&tracked===admissions.length&&cohort.released>0)cohort.requestsPerRelease=cohort.sent/cohort.released;
  const stageCounts=new Map<string,number>();for(const item of items)stageCounts.set(item.stage,(stageCounts.get(item.stage)??0)+1);
  return {available:true,sent:items.length,stages:[...stageCounts].sort(([a],[b])=>a.localeCompare(b)).map(([stage,sent])=>({stage,sent})),truncated,detailsTruncated:items.length>100,items:items.slice(0,100),cohort,reason:reason+(invalid?' · มีหลักฐานผิดรูป/จับคู่ไม่ได้ '+invalid+' รายการ จึงไม่คำนวณอัตรา':'')};
 })();}catch{return empty;}
}
