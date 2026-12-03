import {historicalCapacity} from './capacity-history.js';
import type {EvidenceKind,EvidenceDetail} from './contracts.js';
import {readEvidenceRows} from './overview.js';
import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../storage/database.js';
import type { AnalyticsOverview, ReportDescriptor, ReportQuery, SubmissionDetail,PublicationDetail,UploadReport } from './contracts.js';
import {systemReport} from './system.js';
import {storageReport} from './storage.js';
import {productReport,type ProductView} from './products.js';
import {currentCapacity,currentTarget} from './uploads.js';
import {productionReport,readCycles} from './production.js';
import { nextDay, readSubmissions, readSubmissionRows, readPublications, readPublicationRows, readReleases, readDiscoveries, unavailable } from './overview.js';

export class AnalyticsError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
function day(at: Date) { return new Date(at.getTime()+7*3600000).toISOString().slice(0,10); }
function validDate(value: string | undefined): value is string {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value+'T00:00:00Z')) && new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value && value>='1900-01-01' && value<'9999-01-01';
}
function describe(query: ReportQuery, now: Date): ReportDescriptor {
  const today = day(now);
  let to=today, from:string|null=today;
  if(query.period==='custom') {
    if(!validDate(query.from)||!validDate(query.to)||query.from>query.to||query.to>today) throw new AnalyticsError(400,'invalid-report-period');
    from=query.from;to=query.to;
  } else {
    if(query.from!==undefined||query.to!==undefined) throw new AnalyticsError(400,'unexpected-report-dates');
    if(query.period==='all') from=null;
    if(query.period==='yesterday') from=to=nextDay(today,-1);
    if(query.period==='7d') from=nextDay(today,-6);
    if(query.period==='30d') from=nextDay(today,-29);
  }
  const filters=Object.fromEntries(Object.entries({shopId:query.shopId,serial:query.serial,channelId:query.channelId,accountId:query.accountId}).filter(([,value])=>value!==undefined));
  return {definitionVersion:'analytics-v1',timeZone:'Asia/Bangkok',timeBasis:'event',period:query.period,from,to,trendFrom:query.period==='today'?nextDay(today,-6):from,asOf:now.toISOString(),filters};
}
/** Covers inserts, updates and deletes on this connection AND other connections.
 * Called inside a read transaction after establishing the database snapshot. */
export function revision(db: SqliteDatabase,family:'submissions'|'cycles'='submissions'): string {
  db.prepare('SELECT count(*) FROM sqlite_schema').get();
  if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='analytics_source_revisions'").get()){
    const row=db.prepare('SELECT revision FROM analytics_source_revisions WHERE family=?').get(family) as {revision:number}|undefined;
    if(row)return JSON.stringify([family,db.pragma('schema_version',{simple:true}),row.revision]);
  }
  return JSON.stringify([db.pragma('data_version',{simple:true}),db.pragma('schema_version',{simple:true}),(db.prepare('SELECT total_changes() n').get() as {n:number}).n]);
}
/** Conservative cross-source guard: product reports also read mutable jobs/assets/scores. */
function productRevision(db:SqliteDatabase):string {
 db.prepare('SELECT count(*) FROM sqlite_schema').get();
 return JSON.stringify([db.pragma('data_version',{simple:true}),db.pragma('schema_version',{simple:true}),(db.prepare('SELECT total_changes() n').get() as {n:number}).n]);
}
const productSignature=(d:ReportDescriptor,view:ProductView,scoreVersion?:string)=>JSON.stringify([d.period,d.from,d.to,d.filters,view,scoreVersion]);
export interface SummarySource {metric:string;tab:'overview'|'uploads'|'production'|'products'|'storage'|'system';href:string}
export interface SummaryStatement {id:string;metric:string;value:number|null;unit:string;coverage:'partial'|'unavailable';text:string;reason:string;source:SummarySource;numerator:number|null;denominator:number|null}
export interface AnalyticsSummary {descriptor:ReportDescriptor;label:string;reason:string;statements:SummaryStatement[]}
interface Snapshot {evidence:Record<EvidenceKind,{revision:string|null;total:number|null}>;publication:{revision:string|null;total:number|null};descriptor:ReportDescriptor;revision:string|null;total:number|null;created:number}
export class AnalyticsService {
  private snapshots=new Map<string,Snapshot>();
  private productReports=new Map<string,{descriptor:ReportDescriptor;view:ProductView;scoreVersion:string|undefined;collectorRevision:string;contentRevision:string|null;created:number}>();
  private cycleReports=new Map<string,{descriptor:ReportDescriptor;revision:string;created:number}>();
  constructor(private collector:SqliteDatabase, private content:SqliteDatabase|undefined, private now:()=>Date=()=>new Date()) {}
  descriptor(query:ReportQuery){return describe(query,this.now());}
  system(query:ReportQuery){return systemReport(this.content,describe(query,this.now()),this.collector);}
  storage(query:ReportQuery){return storageReport(this.content,describe(query,this.now()));}
  summary(query:ReportQuery):AnalyticsSummary {
    const at=this.now(),service=new AnalyticsService(this.collector,this.content,()=>at),descriptor=service.descriptor(query);
    const read=()=>{
      const overview=service.overview(query),production=productionReport(this.content,descriptor,100,true),products=productReport(this.collector,this.content,descriptor,'discovered',0,50,undefined,true),storage=service.storage(query),system=service.system(query),statements:SummaryStatement[]=[];
      const parameters=descriptor.from?new URLSearchParams({period:'custom',from:descriptor.from,to:descriptor.to}):new URLSearchParams({period:'all'});
      const count=(value:number|null)=>value===null?'ยังไม่ทราบ':value.toLocaleString('th-TH');
      const add=(id:string,metric:string,tab:SummarySource['tab'],value:number|null,unit:string,label:string,reason:string,numerator:number|null=null,denominator:number|null=null)=>{statements.push({id,metric,value,unit,coverage:value===null?'unavailable':'partial',text:label+': '+count(value)+' '+unit,reason,source:{metric,tab,href:'#analytics/'+tab+'?'+parameters},numerator,denominator});};
      add('submitted','U01','uploads',overview.metrics.submitted.value,'ชุดคลิป','รับคำสั่งส่งอัปโหลดในช่วง',overview.metrics.submitted.reason+' · ไม่ใช่การยืนยันเผยแพร่สาธารณะ');
      add('published','U02','uploads',overview.metrics.published.value,'ชุดคลิป','ยืนยันเผยแพร่ตามหลักฐานในช่วง',overview.metrics.published.reason+' · อาจซ้ำกับรับคำสั่งส่ง ห้ามบวกรวม');
      add('released','P02','overview',overview.metrics.released.value,'ชุดคลิป','ผลิตผ่านเข้าคลังในช่วง',overview.metrics.released.reason);
      add('discovered','S01','products',overview.metrics.discovered.value,'สินค้า','เพิ่งพบปกติครั้งแรกจากประวัติที่ยังเก็บ',overview.metrics.discovered.reason+' · ไม่ใช่วันเริ่มขาย');
      add('listed','S02','products',products.summary.listed,'สินค้า','มีวันลงขายที่ผ่านตรวจในช่วง',products.coverage+(products.truncated?' · ต้นทางมีขอบเขตบางส่วน':''));
      for(const [scope,metric,label] of [['production','P05','ผลิตผ่าน'],['upload','U08','อัปโหลดมีผลสำเร็จตามหลักฐาน']] as const){
        const cohort=production[scope],terminal=cohort?cohort.succeeded+cohort.failed:null;
        add(scope+'-success',metric,'production',cohort?.successRate??null,'%',label+'ในรอบที่รู้ผล',production.capture.reason+' · สำเร็จ '+count(cohort?.succeeded??null)+' / รู้ผล '+count(terminal)+' รอบ; ค้าง '+count(cohort?.pending??null)+' / ยกเลิก '+count(cohort?.cancelled??null)+' รอบ; รู้ผลครอบคลุม '+count(cohort?.knownOutcomeCoverage??null)+'%',cohort?.succeeded??null,terminal);
      }
      add('requests','P04','production',production.generation.available?production.generation.sent:null,'คำขอ','คำขอที่ยืนยันส่งจริงในช่วง',production.generation.reason+(production.generation.truncated?' · ต้นทางมีขอบเขตบางส่วน':''));
      add('storage-clips','C01','storage',storage.current?.available?storage.current.logicalClips:null,'คลิป','คลิปที่วัดว่ายังมีไฟล์ในผลวัดล่าสุด',storage.reason+' · ผลวัด ณ '+(storage.current?.capturedAt??'ยังไม่มี')+'; สถานะล่าสุด ไม่ใช่ยอดรวมช่วงวัน'+(storage.stale?' · ผลวัดเก่า':''));
      add('storage-bytes','C02','storage',storage.current?.available?storage.current.managedBytes:null,'bytes','พื้นที่ไฟล์ที่วัดพบล่าสุด',storage.reason+' · ณ '+(storage.current?.capturedAt??'ยังไม่มี')+'; ไฟล์จริงนับครั้งเดียว ไม่ใช่พื้นที่เพิ่มในช่วงวัน');
      add('observed','H02','system',system.available?system.observedMinutes:null,'นาที','ช่วงเวลาระบบที่มีหลักฐานสังเกตต่อเนื่อง',system.reason+' · ความครอบคลุม '+count(system.observationCoverage)+'%; ไม่ทราบ '+count(system.unobservedMinutes)+' นาที ไม่ใช่ความพร้อมโทรศัพท์');
      return {descriptor,label:query.period==='today'||query.period==='yesterday'?'สรุปรายวัน':query.period==='7d'?'สรุป 7 วันย้อนหลัง':'สรุปช่วงที่เลือก',reason:'สรุปจากหลักฐานที่ยังเก็บไว้ ไม่ทราบไม่ใช่ศูนย์; '+(descriptor.to===day(at)?'วันนี้ยังไม่จบวัน · ':'')+'7 วันหมายถึงช่วงย้อนหลังรวมวันนี้ ไม่ใช่สัปดาห์ปฏิทิน; '+(descriptor.from?'ลิงก์ต้นทางเปิดข้อมูลล่าสุดในช่วงวันเดียวกัน':'ลิงก์ประวัติทั้งหมดเปิดข้อมูลที่ยังเก็บไว้ ณ เวลาคลิก จึงอาจมีข้อมูลใหม่')+' ไม่ใช่การย้อนอ่าน asOf ชุดนี้',statements};
    };
    return this.collector.transaction(()=>this.content?this.content.transaction(read)():read())();
  }
  products(query:ReportQuery,view:ProductView='discovered',offset=0,limit=50,id?:string,scoreVersion?:string,detailLimit=100){
    const existing=id?this.productReports.get(id):undefined;
    if(id&&(!existing||Date.now()-existing.created>600000))throw new AnalyticsError(409,'report-expired');
    const descriptor=existing?.descriptor??describe(query,this.now());
    if(existing&&productSignature(describe(query,new Date(descriptor.asOf)),view,scoreVersion)!==productSignature(descriptor,existing.view,existing.scoreVersion))throw new AnalyticsError(400,'report-query-mismatch');
    const read=()=>{
      const collectorRevision=productRevision(this.collector),contentRevision=this.content?productRevision(this.content):null;
      if(existing&&(existing.collectorRevision!==collectorRevision||existing.contentRevision!==contentRevision))throw new AnalyticsError(409,'report-source-changed');
      const report=productReport(this.collector,this.content,descriptor,view,offset,limit,scoreVersion,false,detailLimit),reportId=id??randomUUID(),created=existing?.created??Date.now();
      if(!existing){for(const [key,value] of this.productReports)if(Date.now()-value.created>600000)this.productReports.delete(key);while(this.productReports.size>=100)this.productReports.delete(this.productReports.keys().next().value!);this.productReports.set(reportId,{descriptor,view,scoreVersion,collectorRevision,contentRevision,created});}
      return {...report,id:reportId,expiresAt:new Date(created+600000).toISOString()};
    };
    return this.collector.transaction(()=>this.content?this.content.transaction(read)():read())();
  }
  production(query:ReportQuery,promptDetailLimit=100){
    const descriptor=describe(query,this.now());if(!this.content)return productionReport(undefined,descriptor);
    return this.content.transaction(()=>{const source=revision(this.content!,'cycles'),report=productionReport(this.content,descriptor,promptDetailLimit);if(report.capture.available){for(const [key,value] of this.cycleReports)if(Date.now()-value.created>600000)this.cycleReports.delete(key);while(this.cycleReports.size>=100)this.cycleReports.delete(this.cycleReports.keys().next().value!);this.cycleReports.set(report.id,{descriptor,revision:source,created:Date.now()});}return report;})();
  }
  cycles(id:string,scope:'production'|'upload',outcome:string,offset:number,limit:number){
    const snapshot=this.cycleReports.get(id);if(!snapshot||Date.now()-snapshot.created>600000)throw new AnalyticsError(409,'report-expired');if(!this.content)throw new AnalyticsError(503,'report-source-unavailable');
    return this.content.transaction(()=>{if(revision(this.content!,'cycles')!==snapshot.revision)throw new AnalyticsError(409,'report-source-changed');return {report:id,descriptor:snapshot.descriptor,scope,outcome,...readCycles(this.content!,snapshot.descriptor,scope,outcome,offset,limit)};})();
  }
  uploads(query:ReportQuery):UploadReport {
   const read=()=>{
    const output=this.overview(query);
    if(Object.keys(output.descriptor.filters).length){
      output.metrics.released=unavailable('ตัวกรองนี้ใช้กับหลักฐานอัปโหลดเท่านั้น');
      output.metrics.discovered=unavailable('การสแกนไม่แยกตามเครื่อง/ช่องอัปโหลด');
    }
    const capacity=currentCapacity(this.content,output.descriptor.asOf,output.descriptor.filters);
    return {output,capacity,target:currentTarget(this.collector,capacity),historicalCapacity:historicalCapacity(this.content,output.descriptor)};
   };return this.content?this.content.transaction(read)():read();
  }
  overview(query:ReportQuery):AnalyticsOverview {
    const now=this.now(),descriptor=describe(query,now),id=randomUUID();
    for(const [key,value] of this.snapshots) if(now.getTime()-value.created>10*60_000) this.snapshots.delete(key);
    while(this.snapshots.size>=100) this.snapshots.delete(this.snapshots.keys().next().value!);
    const report:AnalyticsOverview={id,descriptor,metrics:{submitted:unavailable('คลังคอนเทนต์ไม่พร้อม'),released:unavailable('กำลังเตรียมข้อมูลผลิตผ่านเข้าคลัง'),discovered:unavailable('กำลังเตรียมข้อมูลสินค้าที่เพิ่งพบ'),published:unavailable('คลังคอนเทนต์ไม่พร้อม')},days:[],channels:[],trendTruncated:false,channelsTruncated:false};
    let sourceRevision:string|null=null,publishedRevision:string|null=null;const evidence:Snapshot['evidence']={releases:{revision:null,total:null},discoveries:{revision:null,total:null}};
    let submissionDays:Array<{day:string;count:number}>=[],releaseDays:Array<{day:string;count:number}>=[];
    if(this.content) try {
      this.content.transaction(()=>{
        const captured=revision(this.content!),submissions=readSubmissions(this.content!,descriptor);
        report.metrics.submitted=submissions.metric;submissionDays=submissions.days;
        report.channels=submissions.channels.slice(0,100);report.channelsTruncated=submissions.channels.length>100;sourceRevision=captured;
      })();
    } catch { report.metrics.submitted=unavailable('อ่านหลักฐานรับคำสั่งส่งไม่ได้ กรุณาลองอ่านใหม่'); }
    if(this.content)try{this.content.transaction(()=>{publishedRevision=revision(this.content!);report.metrics.published=readPublications(this.content!,descriptor).metric;})();}catch{report.metrics.published=unavailable('อ่านหลักฐานยืนยันเผยแพร่ไม่ได้ กรุณาลองอ่านใหม่');}
    if(this.content) try {
      this.content.transaction(()=>{const captured=allRevision(this.content!),released=readReleases(this.content!,descriptor);evidence.releases={revision:captured,total:released.metric.value};report.metrics.released=released.metric;releaseDays=released.days;})();
    } catch {report.metrics.released=unavailable('อ่านหลักฐานผลิตผ่านเข้าคลังไม่ได้');}
    try {report.metrics.discovered=this.collector.transaction(()=>{const captured=allRevision(this.collector),metric=readDiscoveries(this.collector,descriptor);evidence.discoveries={revision:captured,total:metric.value};return metric;})();}
    catch {report.metrics.discovered=unavailable('อ่านประวัติการสแกนไม่ได้');}
    const days=new Set([...submissionDays,...releaseDays].map(row=>row.day));
    if(descriptor.trendFrom) {
      let cursor=descriptor.to;
      for(let n=0;n<366&&cursor>=descriptor.trendFrom;n++,cursor=nextDay(cursor,-1)) days.add(cursor);
      report.trendTruncated=cursor>=descriptor.trendFrom;
    }
    report.trendTruncated||=days.size>366||submissionDays.length>366||releaseDays.length>366;
    const submissionsByDay=new Map(submissionDays.map(row=>[row.day,row.count])),releasesByDay=new Map(releaseDays.map(row=>[row.day,row.count]));
    // Generic event-ledger initialization cannot attest per-metric continuity or reset gaps.
    // Calendar-only dates remain unknown until source-specific coverage is available.
    report.days=[...days].sort().slice(-366).map(day=>({day,submitted:report.metrics.submitted.value===null?null:submissionsByDay.get(day)??null,released:report.metrics.released.value===null?null:releasesByDay.get(day)??null}));
    this.snapshots.set(id,{evidence,publication:{revision:publishedRevision,total:report.metrics.published.value},descriptor,revision:sourceRevision,total:report.metrics.submitted.value,created:now.getTime()});
    return report;
  }
  submissions(id:string,offset:number,limit:number):SubmissionDetail {
    const snapshot=this.snapshots.get(id);
    if(!snapshot||this.now().getTime()-snapshot.created>10*60_000) throw new AnalyticsError(409,'report-expired');
    if(!this.content||snapshot.revision===null||snapshot.total===null) throw new AnalyticsError(503,'report-source-unavailable');
    return this.content.transaction(()=>{
      if(revision(this.content!)!==snapshot.revision) throw new AnalyticsError(409,'report-source-changed');
      const items=readSubmissionRows(this.content!,snapshot.descriptor,offset,limit);
      return {report:id,descriptor:snapshot.descriptor,total:snapshot.total!,items,nextOffset:offset+items.length<snapshot.total!?offset+items.length:null};
    })();
  }
  publications(id:string,offset:number,limit:number):PublicationDetail {
    const snapshot=this.snapshots.get(id);
    if(!snapshot||this.now().getTime()-snapshot.created>600000)throw new AnalyticsError(409,'report-expired');
    if(!this.content||snapshot.publication.revision===null||snapshot.publication.total===null)throw new AnalyticsError(503,'report-source-unavailable');
    return this.content.transaction(()=>{
      if(revision(this.content!)!==snapshot.publication.revision)throw new AnalyticsError(409,'report-source-changed');
      const items=readPublicationRows(this.content!,snapshot.descriptor,offset,limit),total=snapshot.publication.total!;
      return {report:id,descriptor:snapshot.descriptor,total,items,nextOffset:offset+items.length<total?offset+items.length:null};
    })();
  }

  evidence(id:string,kind:EvidenceKind,offset:number,limit:number):EvidenceDetail {
   const snapshot=this.snapshots.get(id);if(!snapshot||this.now().getTime()-snapshot.created>600000)throw new AnalyticsError(409,'report-expired');
   const db=kind==='releases'?this.content:this.collector,source=snapshot.evidence[kind];if(!db||source.revision===null||source.total===null)throw new AnalyticsError(503,'report-source-unavailable');
   return db.transaction(()=>{if(allRevision(db)!==source.revision)throw new AnalyticsError(409,'report-source-changed');const items=readEvidenceRows(db,snapshot.descriptor,kind,offset,limit),total=source.total!;return {report:id,kind,descriptor:snapshot.descriptor,total,items,nextOffset:offset+items.length<total?offset+items.length:null};})();
  }

}

function allRevision(db:SqliteDatabase):string {db.prepare('SELECT count(*) FROM sqlite_schema').get();return JSON.stringify([db.pragma('schema_version',{simple:true}),db.pragma('data_version',{simple:true}),(db.prepare('SELECT total_changes() n').get() as {n:number}).n]);}
