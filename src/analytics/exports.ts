import {productionEventFilter,productionInterval,readCycles,type CycleRow,type CycleDetail} from './production.js';
import {randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import type {SqliteDatabase} from '../storage/database.js';
import type {ReportDescriptor,ReportQuery} from './contracts.js';
import {AnalyticsService,AnalyticsError,revision,type SummarySource} from './service.js';
import type {ProductView} from './products.js';
import {interval} from './overview.js';
export type ReportKind='overview'|'uploads'|'production'|'products'|'storage'|'system';
type Cell=string|number|boolean|null;
export interface ReportSection {title:string;columns:string[];rows:Cell[][];note:string}
export interface PreparedReport {sources?:SummarySource[];id:string;kind:ReportKind;descriptor:ReportDescriptor;title:string;summary:string[];sections:ReportSection[];expiresAt:string;printLimit:number}
interface Stored {evidenceTotals:{releases:number|null;discoveries:number|null};report:PreparedReport;sections:ReportSection[];service:AnalyticsService;receiptId:string|null;receiptTotal:number|null;publicationTotal:number|null;eventRevision:string|null}
/** Every string is quoted; spreadsheet formulas are inert even after leading whitespace. */
export function csvCell(value:Cell):string{
 if(value===null)return '""';if(typeof value!=='string')return String(value);
 const protectedValue=/^[\s\uFEFF]*[=+@-]/u.test(value)||/^[\t\r]/.test(value)?"'"+value:value;
 return '"'+protectedValue.replaceAll('"','""')+'"';
}
const line=(cells:Cell[])=>cells.map(csvCell).join(',')+'\r\n';
const number=(value:number|null)=>value===null?'ไม่ทราบ':value.toLocaleString('th-TH');
const cycleColumns=['cycleId','entityId','admittedAt','outcome','recovered','channelId','serial','productId','startedAt','completedAt','minutes','crossDay','measuredAsOf'];
const cycleCells=(r:CycleRow):Cell[]=>[r.cycleId,r.entityId,r.admittedAt,r.outcome,r.recovered,r.channelId,r.serial,r.productId,r.startedAt??null,r.completedAt??null,r.minutes??null,r.crossDay??null,r.measuredAsOf??null];
function *cyclePopulationRows(page:(offset:number)=>Pick<CycleDetail,'descriptor'|'total'|'items'|'nextOffset'|'sampleLimit'|'truncated'>,scope:string,outcome:string):Generator<string>{
 let offset=0,result=page(offset);
 yield line(['cycle_population',scope,outcome,'total',result.total,'sample_limit',result.sampleLimit,'truncated',result.truncated]);
 yield line(['definition',result.descriptor.definitionVersion,'asOf',result.descriptor.asOf,'filters',JSON.stringify(result.descriptor.filters),'sample_note','duration populations are the exact latest 5000 summary samples; carry populations are the exact latest 5000 cross-day cycles selected by endpoint (in) or admission (out); active populations are pending admissions measured through asOf, not completed durations; other populations include all matching admissions']);
 yield line(cycleColumns);
 while(true){for(const row of result.items)yield line(cycleCells(row));if(result.nextOffset===null)break;if(!result.items.length)throw Error('Report pagination changed');offset=result.nextOffset;result=page(offset);}
}
/** Authenticated frozen report token is revalidated for every streamed page. */
export function cycleCsv(service:AnalyticsService,id:string,scope:'production'|'upload',outcome:string):Readable {
 service.cycles(id,scope,outcome,0,1);
 return Readable.from((function *(){yield '\uFEFF';yield*cyclePopulationRows(offset=>service.cycles(id,scope,outcome,offset,1000),scope,outcome);})());
}
export class AnalyticsExports {
 private reports=new Map<string,Stored>();
 constructor(private collector:SqliteDatabase,private content:SqliteDatabase|undefined,private now:()=>Date=()=>new Date()){}
 prepare(kind:ReportKind,query:ReportQuery,view:ProductView='discovered',scoreVersion?:string):PreparedReport{return this.collector.transaction(()=>this.content?this.content.transaction(()=>this.build(kind,query,view,scoreVersion))():this.build(kind,query,view,scoreVersion))();}
 private build(kind:ReportKind,query:ReportQuery,view:ProductView,scoreVersion?:string):PreparedReport{
  const at=this.now();for(const [id,value] of this.reports)if(Date.parse(value.report.expiresAt)<=at.getTime())this.reports.delete(id);while(this.reports.size>=5)this.reports.delete(this.reports.keys().next().value!);
  const service=new AnalyticsService(this.collector,this.content,()=>at),descriptor=service.descriptor(query),sections:ReportSection[]=[],summary:string[]=[];
  let receiptId:string|null=null,receiptTotal:number|null=null,publicationTotal:number|null=null,eventRevision:string|null=null;const evidenceTotals={releases:null as number|null,discoveries:null as number|null};let sources:SummarySource[]=[];
  const add=(title:string,columns:string[],rows:Cell[][],note='')=>sections.push({title,columns,rows,note});
  add('ขอบเขตรายงาน',['นิยาม','เขตเวลา','เริ่ม','สิ้นสุด','ข้อมูล ณ','ตัวกรอง'],[[descriptor.definitionVersion,descriptor.timeZone,descriptor.from,descriptor.to,descriptor.asOf,JSON.stringify(descriptor.filters)]],'แต่ละแหล่งข้อมูลมีขอบเขตหลักฐานของตน; ประวัติเก่าที่ไม่มีหลักฐานไม่ใช่ศูนย์');
  if(kind==='overview'||kind==='uploads'){
   const upload=kind==='uploads'?service.uploads(query):null,data=upload?.output??service.overview(query);receiptId=data.id;receiptTotal=data.metrics.submitted.value;publicationTotal=data.metrics.published.value;
   if(kind==='overview'){evidenceTotals.releases=data.metrics.released.value;evidenceTotals.discoveries=data.metrics.discovered.value;add('ขอบเขตรายละเอียดผลิตผ่านและพบใหม่',['ชนิด','จำนวน'],[['releases',evidenceTotals.releases],['discoveries',evidenceTotals.discoveries]],'CSVรวมผู้ประกอบยอดครบทุกหน้า; หน้าพิมพ์สรุปยอดเท่านั้น');}
   add('ผลผลิตตามหลักฐาน',['ตัวชี้วัด','จำนวน','ความครอบคลุม','คำอธิบาย'],Object.entries(data.metrics).map(([key,m])=>[key,m.value,m.coverage,m.reason]));
   summary.push('รับคำสั่งส่งแล้ว '+number(data.metrics.submitted.value)+' ชุดคลิป; ผลิตผ่านเข้าคลัง '+number(data.metrics.released.value)+' ชุดคลิป; เพิ่งพบ '+number(data.metrics.discovered.value)+' สินค้า; ยืนยันเผยแพร่แล้ว '+number(data.metrics.published.value)+' ชุดคลิป (อาจซ้ำกับรับคำสั่งส่ง ห้ามบวกรวม)');
   add('แนวโน้มรายวัน',['วันไทย','รับคำสั่งส่ง','ผลิตผ่าน'],data.days.map(r=>[r.day,r.submitted,r.released]),(data.trendTruncated?'กราฟล่าสุด366วัน; ยอดสรุปรวมทั้งช่วง':'วันนี้ยังไม่จบวัน')+' · ช่องว่างก่อนเริ่มเก็บประวัติเป็นไม่ทราบ ไม่ใช่0');
   if(upload){
    const h=upload.historicalCapacity;
    add('เพดานย้อนหลังและสัดส่วนยอดส่ง',['อ่านได้','เริ่มเก็บ','วันในช่วง','วันขาดประวัติ','เพดานรวมช่อง-วัน','รับคำสั่งส่ง','ยอดส่งต่อเพดาน%','ความครอบคลุม','จำกัดต้นทาง','จำกัดประวัติเปลี่ยน'],[[h.available,h.firstRecordedAt,h.totalDays,h.unknownDays,h.totalCap,h.submitted,h.ratioPercent,h.coverage,h.truncated,h.changesTruncated]],h.reason);
    add('เพดานรายวันย้อนหลัง',['วันไทย','ตัดยอด','เพดาน','รับคำสั่งส่ง','ยอดส่งตัวตนไม่ตรง','เปลี่ยนค่าตั้ง','เหตุไม่ทราบ'],h.days.map(d=>[d.day,d.cutoff,d.cap,d.submitted,d.unmatchedSubmitted,d.changes,d.reason]),h.reason);
    add('ช่อง-วันประกอบเพดาน',['วันไทย','เครื่อง','ช่อง','บัญชี','เพดาน','รุ่นนโยบาย','รุ่นผูกช่อง','ค่าตั้งมีผลเมื่อ'],h.items.map(r=>[r.day,r.serial,r.channelId,r.accountId,r.cap,r.policyRevision,r.bindingRevision,r.effectiveAt]),h.truncated?'จำกัด366วันหรือ10,000ช่อง-วัน ไม่สรุปยอดรวมจากส่วนย่อย':'ช่อง ACTIVE ผูกตรงและเปิดตามนโยบาย ณ เวลาตัดยอด ไม่ใช่ความพร้อมส่งจริง');
    add('การเปลี่ยนเพดานและตัวตนในช่วง',['ลำดับ','มีผลเมื่อ','เหตุ','รุ่นนโยบาย','เพดานต่อช่อง','ช่องผ่านการตั้งค่า','จำกัดตัวตน','ตัวตนที่เก็บ'],h.changes.map(r=>[r.sequence,r.effectiveAt,r.reason,r.policyRevision,r.dailyLimit,r.matchingTargets,r.targetsTruncated,JSON.stringify(r.targets)]),h.changesTruncated?'แสดง1,000การเปลี่ยนแรกและตัวตนรวม10,000รายการ; สรุปเพดานใช้ประวัติที่อ่านครบ':'ไม่บวกเพดานทุกการเปลี่ยนเข้าด้วยกัน');
    const t=upload.target,n=upload.capacity.noReady;
    add('เป้าหมายและเพดานปัจจุบัน',['ข้อมูล ณ','เป้าสินค้า/วัน','สถานะ','ช่องผ่านการตั้งค่า','เพดานคู่งาน','เพดานคลิป/วันรวมช่องพัก'],[[t.asOf,t.productTarget,t.state,t.qualifiedChannels,t.potentialClipPairs,t.configuredUploadCap]],t.reason+'; ปัจจุบันซิงก์ตัวเลขเป้าสินค้าไปเพดานต่อบัญชี หน่วยต่างกัน');
    add('โควตาเหลือแต่ไม่มี READY ปัจจุบัน',['ช่องที่พบ','ช่องเปิดตามการตั้งค่าและนโยบาย','แยกช่องพัก/ปิด/ผูกไม่ตรง'],[[n.count,n.eligibleChannels,n.excludedChannels]],'สถานะคิว ไม่ใช่การตรวจ USB/เวลา/คูลดาวน์/สิทธิ์/ความสด; ไม่ใช่ผลิตล้มเหลว');
    add('กลุ่มเหตุในคิวปัจจุบัน',['เหตุ','ชื่อ','ช่อง'],n.groups.map(r=>[r.reason,r.label,r.count]),'ลำดับยังไม่ทราบผล→กำลังส่ง→ติดขัด→ไม่พบคลิป');
    add('ช่องที่มีโควตาแต่ไม่มี READY',['เครื่อง','ช่อง','บัญชี','โควตาเหลือ','เหตุ','ชื่อ'],n.items.map(r=>[r.serial,r.channelId,r.accountId,r.remaining,r.reason,r.label]),n.truncated?'100ช่องแรก; ยอดสรุปรวมทุกช่องในตัวกรอง':'ค่าปัจจุบันตามตัวกรอง แม้ช่วงรายงานย้อนหลัง');
   }
   if(upload)add('เพดานและคลังปัจจุบัน',['เครื่อง','ช่อง','บัญชี','เพดานที่ตั้ง','ใช้รวมจอง','จอง','เหลือ','READY','IN_PROGRESS','UNCERTAIN','BLOCKED'],upload.capacity.items.map(r=>[r.serial,r.channelId,r.accountId,r.cap,r.quotaUsed,r.reserved,r.remaining,r.ready,r.inProgress,r.uncertain,r.blocked]),upload.capacity.available?'สถานะปัจจุบัน ณ '+upload.capacity.asOf+'; ไม่ใช่เพดานย้อนหลังหรือขีดจำกัดทางการของแพลตฟอร์ม':upload.capacity.reason??'ไม่พร้อม');
  }else if(kind==='production'){
   const data=service.production(query,5000);eventRevision=this.content?this.content.transaction(()=>revision(this.content!,'cycles'))():null;
   if(data.crossDay)add('งานผลิตข้ามวัน',['ปลายทาง','มุมมอง','รอบผลิต','จำกัดประชากร'],data.crossDay.items.map(r=>[r.kind,r.direction,r.cycles,r.truncated]),data.crossDay.reason);
   const prompts=data.promptAnalysis;
   add('สถานะการเปรียบเทียบฉบับคำสั่งผลิต',['อ่านได้','รอบในประชากรที่อ่าน','ทราบรุ่น','จำกัดต้นทาง','จำกัดรายละเอียด'],[[prompts!==null,prompts?.cohortSize??null,prompts?.knownPromptCycles??null,prompts?.sourceTruncated??null,prompts?.detailsTruncated??null]],prompts?.reason??'ยังอ่านประวัติคำสั่งผลิตไม่ได้ ไม่ใช่0รอบ');
   if(prompts){for(const grouping of prompts.groupings)add('ผลฉบับคำสั่งผลิต '+grouping.kind,['hashเมื่อรับเข้า','สินค้า','ร้าน','วันรับเข้าไทย','รับเข้า','สำเร็จ','ล้มเหลว','ค้าง','ยกเลิก','ตัวหารรู้ผล','ตัวหารไม่ยกเลิก','รู้ผล%','สำเร็จ%','ผ่านครั้งแรกตัวตั้ง','ผ่านครั้งแรก%','สำเร็จหลังกู้คืน','ตัวอย่างรับวิดีโอ','กลางวิดีโอนาที','p90วิดีโอนาที','ตัวอย่างผลิตผ่าน','กลางผลิตผ่านนาที','p90ผลิตผ่านนาที'],grouping.rows.map(r=>[r.hash,grouping.kind==='product'?r.productId:'รวมสินค้า',grouping.kind==='product'||grouping.kind==='store'?r.shopId:'รวมร้าน',grouping.kind==='day'?r.day:'รวมวันในช่วง',r.admitted,r.succeeded,r.failed,r.pending,r.cancelled,r.terminal,r.eligible,r.knownOutcomeCoverage,r.successRate,r.firstPassSucceeded,r.firstPassSuccessRate,r.recoveredSuccess,r.video.samples,r.video.medianMinutes,r.video.p90Minutes,r.release.samples,r.release.medianMinutes,r.release.p90Minutes]),prompts.reason+(grouping.truncated?' · จำกัดกลุ่มรายละเอียด':''));
    add('รอบประกอบการเปรียบเทียบฉบับคำสั่งผลิต',['รอบ','งาน','hashเมื่อรับเข้า','สินค้า','ร้าน','รับเข้า','วันรับเข้าไทย','ผล','เริ่มลองใหม่','ได้รับวิดีโอ','ผลิตผ่าน','นาทีถึงวิดีโอ','นาทีถึงผลิตผ่าน'],prompts.details.map(r=>[r.cycleId,r.entityId,r.hash,r.productId,r.shopId,r.admittedAt,r.admissionDay,r.outcome,r.recovered,r.videoAt,r.releaseAt,r.videoMinutes,r.releaseMinutes]),prompts.reason+(prompts.detailsTruncated?' · รายละเอียดเป็นบางส่วน':''));
   }
   const generation=data.generation,gc=generation.cohort;
   add('คำขอที่ยืนยันส่งจริง',['อ่านได้','ส่งในช่วง','จำกัดต้นทาง','จำกัดรายละเอียด'],[[generation.available,generation.sent,generation.truncated,generation.detailsTruncated]],generation.reason);
   add('คำขอแยกขั้นตอน',['ขั้นตอน','ส่งในช่วง'],generation.stages.map(r=>[r.stage,r.sent]));
   add('คำขอต่อรอบผลิตผ่านในกลุ่มเดียวกัน',['รับเข้ารอบ','รุ่นเก็บหลักฐานครบ','คำขอส่งในกลุ่ม','ผลิตผ่าน','ล้มเหลว','ค้าง','ยกเลิก','จองยังไม่เริ่มส่ง','เริ่มส่งแต่ยืนยันไม่ได้','เรียกงานไร้สายหลักฐาน','คำขอต่อรอบผลิตผ่าน'],[[gc?.admitted??null,gc?.traced??null,gc?.sent??null,gc?.released??null,gc?.failed??null,gc?.pending??null,gc?.cancelled??null,gc?.reservedUnsent??null,gc?.unknownAttempts??null,gc?.unmatchedInvocations??null,gc?.requestsPerRelease??null]],'ยังไม่คำนวณเมื่อมีรอบรุ่นเก่า/หลักฐานไม่ครบ/จำกัดต้นทาง หรือไม่มีรอบผลิตผ่าน; รวมคำขอของงานค้างและยกเลิกในกลุ่มด้วย');
   add('คำขอในกลุ่มรับเข้าแยกขั้นตอน',['ขั้นตอน','คำขอส่งในกลุ่ม'],(gc?.stages??[]).map(r=>[r.stage,r.sent]),'คำขอถึงasOfจากกลุ่มรับเข้าเดียวกับตัวหารผลิตผ่าน ไม่ใช่คำขอเฉพาะวันที่ส่ง');
   add('หลักฐานคำขอส่งจริง',['requestId','งาน','รอบ','ขั้นตอน','กดส่งเสร็จ','พบหลักฐานยืนยัน'],generation.items.map(r=>[r.requestId,r.jobId,r.cycleId,r.stage,r.sentAt,r.confirmedAt]),generation.detailsTruncated?'100คำขอล่าสุดจากต้นทางที่อ่านได้; ใช้เหตุการณ์เต็มสำหรับประวัติทั้งหมด':'ไม่รวม raw prompt/path/URLแชท');
   add('ผลของรอบงานที่รับเข้าในช่วง',['ขอบเขต','รับเข้า','สำเร็จ','ล้มเหลว','ค้าง','ยกเลิก','อัตราสำเร็จ','รู้ผลแล้ว%','สำเร็จหลังลองใหม่'],(['production','upload'] as const).map(key=>{const r=data[key];return [key,r?.admitted??null,r?.succeeded??null,r?.failed??null,r?.pending??null,r?.cancelled??null,r?.successRate??null,r?.knownOutcomeCoverage??null,r?.recoveredSuccess??null];}),data.capture.reason);
   const active=data.activeProduction;
   add('งานผลิตที่ยังรอผล · เวลาที่ผ่านไป',['อ่านได้','รอบที่ยังรอ','รอวิดีโอ','รอผลิตผ่าน','จำกัดรายละเอียด'],[[active!==null,active?.total??null,active?.awaitingVideo??null,active?.awaitingRelease??null,active?.detailsTruncated??null]],active?.reason??'ยังอ่านประวัติงานที่รอผลไม่ได้ ไม่ใช่0รอบ');
   if(active)add('ตัวอย่างงานผลิตที่ยังรอผล',['รอบ','งาน','สินค้า','ช่อง','เครื่อง','รับเข้า','ข้อมูล ณ','ขั้น','นาทีผ่านไป'],active.details.map(r=>[r.cycleId,r.entityId,r.productId,r.channelId,r.serial,r.admittedAt,r.measuredAsOf??null,r.stage,r.minutes??null]),active.reason+(active.detailsTruncated?' · ตัวอย่างล่าสุด100รอบ; ประชากร active-video/active-release ใน CSV ครบทุกแถว':''));
   if(data.uploadTiming){
    const t=data.uploadTiming;
    add('ผ่านครั้งแรกอัปโหลดที่เก็บการเริ่มทำครบ',['รับเข้าในรุ่นเก็บการเริ่มทำ','รู้ผลทั้งหมด','รู้ผลที่เก็บครบ','ครอบคลุม%','ผ่านครั้งเดียว','ผ่านครั้งเดียว%'],[[t.tracedAdmissions,t.terminal,t.tracedTerminal,t.traceCoverage,t.firstPass,t.firstPassRate]],'หนึ่ง account-entry execution และไม่มีการจองลองใหม่/ขอคนช่วย; เก่า/ไม่เริ่มทำอยู่นอกตัวหาร');
    add('เวลาอัปโหลด',['ช่วง','ตัวอย่าง','กลางนาที','p90นาที','ข้ามวัน','จำกัดล่าสุด5000'],(['wait','ack'] as const).map(kind=>{const r=t[kind];return [kind,r.samples,r.medianMinutes,r.p90Minutes,r.crossDay,r.truncated];}),'wait=รับเข้า→เริ่มทำ; ack=เริ่มทำ→รับคำสั่งส่ง รวมลองใหม่; publication-only ไม่ใช่ ACK');
    add('อัปโหลดที่ยังไม่รู้ผล',['รอบ','ชุดคลิป','ขั้น','นาทีที่ผ่านไป'],t.open.map(r=>[r.cycleId,r.entityId,r.stage,r.minutes]),t.openTruncated?'ล่าสุด100รอบ; ไม่รวมในเวลาที่จบแล้ว':'ไม่รวมในเวลาที่จบแล้ว');
   }
   add('เหตุการณ์ในช่วง',['ชนิด','จำนวน'],Object.entries(data.events.counts).map(([k,n])=>[k,n]),'วันที่เกิดเหตุการณ์ต่างจากวันรับเข้ารอบ');
   if(data.causes){const c=data.causes;
    add('อันดับสาเหตุและเวลาจัดการ',['ขอบเขต','รหัส','หมวด','เหตุ','ปิด','เปิด','รอบไม่ซ้ำ','สินค้าไม่ซ้ำ','ช่องไม่ซ้ำ','รู้สินค้าเหตุ','รู้ช่องเหตุ','จบACK','ข้าม','นำกลับคิว','ตัวอย่างเวลา','เวลาไม่ครบ','รวมเวลาปิดนาที','กลางนาที','p90นาที','เวลารอเหตุเปิดนาที'],c.items.map(r=>[r.scope,r.cause,r.label,r.incidents,r.closed,r.open,r.cycles,r.products,r.channels,r.knownProductIncidents,r.knownChannelIncidents,r.recovered,r.skipped,r.requeued,r.durationSamples,r.invalidDurations,r.completedMinutes,r.medianMinutes,r.p90Minutes,r.openMinutes]),c.reason+(c.truncated?' จำกัด5,000เหตุล่าสุด เป็นบางส่วน':''));
    add('หลักฐานเหตุที่มีรหัสสาเหตุ',['เหตุ','ขอบเขต','รหัส','รอบ','งาน','สินค้า','ช่อง','เปิด','ปิด','ปลายทาง','นาทีจบ','นาทีรอ'],c.details.map(r=>[r.id,r.scope,r.cause,r.cycleId,r.entityId,r.productId,r.channelId,r.openedAt,r.closedAt,r.outcome,r.minutes,r.openMinutes]),c.detailsTruncated?'100เหตุล่าสุด; ประวัติเหตุการณ์ CSVด้านล่างยังส่งออกตามช่วงทั้งหมด':'เวลาเปิด/ปิดเป็นเหตุการณ์ ไม่ใช่เวลาระบบหยุดแบบหักซ้อน');
   }
   add('ช่วงหยุด/พักเครื่อง',['ชนิด','ขอบเขต','เริ่ม','จบ','นาที','ขอบเขตเวลา'],data.incidents.map(r=>[r.kind,r.entityId,r.openedAt,r.closedAt,r.minutes,r.reason]),data.incidentsTruncated?'ล่าสุด100เหตุ; เหตุเปิดไม่นับเป็น MTTR ที่เสร็จแล้ว':'เหตุเปิดแสดง elapsed ถึงข้อมูล ณ');
   summary.push(data.capture.reason);
  }else if(kind==='products'){
   const data=service.products(query,view,0,20000,undefined,scoreVersion,10000);
   add('รุ่นสูตรคะแนนที่เลือก',['ตัวกรองรุ่น','รุ่น','สินค้าในกลุ่มก่อนกรองรุ่น'],data.scoreVersions.map(r=>[scoreVersion??'ทุกรุ่นแยกกลุ่ม',r.version,r.products]),'ไม่เปรียบเทียบคะแนนข้ามรุ่น; ไม่ทราบรุ่นไม่จัดอันดับตัวเลข');
   add('สถานะประชากรสินค้า',['มุมมอง','จำนวนสินค้า','อ่านแหล่งสแกนได้','อ่านแหล่งผลิตได้'],[[view,data.total,data.available.collector,data.available.content]],data.total===null?'ยังไม่ทราบจำนวนของมุมมองนี้ แหล่งข้อมูลไม่พร้อม ไม่ใช่0สินค้า':data.coverage);
   add('สินค้าในมุมมอง '+view,['ร้าน','สินค้า','ชื่อ','คะแนน','ชนิดคะแนน','รุ่นคะแนน','พบครั้งแรก','วันลงขาย','เป้าหมายผลิต','ได้รับคลิป','ผลิตผ่าน','ส่งแล้ว'],data.rows.map(r=>[r.shopId,r.itemId,r.title,r.score,r.scoreKind,r.scoreVersion,r.firstSeenAt,r.postedAt,r.selected,r.received,r.released,r.submitted]),data.coverage);
   for(const group of data.concentration){
    add('การกระจุกตัว '+group.basis,['ประชากร','ตัวหารครบ','จำนวนที่พบในต้นทาง','Top5สินค้าเป้าหมาย','Top5สินค้า%','Top5ร้านเป้าหมาย','Top5ร้าน%','จำกัดต้นทาง'],[[group.basis,group.total,group.observedTotal,group.top5ProductObjectives,group.top5ProductShare,group.top5StoreObjectives,group.top5StoreShare,group.sourceTruncated]],group.reason);
    add('สินค้าประกอบการกระจุกตัว '+group.basis,['ร้าน','สินค้า','เป้าหมาย','ส่วนแบ่ง%'],group.products.map(r=>[r.shopId,r.itemId,r.objectives,r.share]),group.reason+(group.productsTruncated?' · รายละเอียดเป็นบางส่วนในขอบเขตที่อ่าน':''));
    add('ร้านประกอบการกระจุกตัว '+group.basis,['ร้าน','เป้าหมาย','ส่วนแบ่ง%'],group.stores.map(r=>[r.shopId,r.objectives,r.share]),group.reason+(group.storesTruncated?' · รายละเอียดเป็นบางส่วนในขอบเขตที่อ่าน':''));
   }
   const sales=data.sales;
   add('ความครอบคลุมยอดแสดงที่เปรียบเทียบได้',['อ่านได้','สินค้าสังเกตล่าสุดในช่วง','เปรียบเทียบได้','ครอบคลุม%','จำกัดต้นทาง','จำกัดตัวอย่างพิมพ์'],[[sales.available,sales.products,sales.comparable,sales.coveragePercent,sales.truncated,sales.detailsTruncated]],sales.reason);
   add('คุณภาพคู่ข้อมูลยอดแสดง',['รหัส','คุณภาพ','สินค้า'],sales.classes.map(r=>[r.quality,r.label,r.products]),'จัดกลุ่มสินค้าล่าสุดแบบไม่ซ้ำ; ตัวหารคือสินค้าที่มีการสังเกตปกติในช่วง ไม่ใช่สินค้าทุกร้าน');
   add('หลักฐานคู่ยอดแสดง',['ร้าน','สินค้า','observationId','previousObservationId','เวลาล่าสุด','เวลาก่อน','ยอดล่าสุด','ยอดก่อน','precisionล่าสุด','precisionก่อน','metricล่าสุด','metricก่อน','sourceล่าสุด','sourceก่อน','ชั่วโมง','ค่าต่างที่เปรียบเทียบได้','คุณภาพ'],sales.items.map(r=>[r.shopId,r.itemId,r.observationId,r.previousObservationId,r.observedAt,r.previousAt,r.value,r.previousValue,r.precision,r.previousPrecision,r.metric,r.previousMetric,r.source,r.previousSource,r.hours,r.delta,r.qualityLabel]),sales.reason+(sales.truncated?' · 10,000สินค้าแรกในต้นทาง ไม่ใช่ทั้งหมด':''));
   const failures=data.failures;
   add('ขอบเขตสินค้าล้มเหลวข้ามช่อง',['ต้นทางพร้อม','รอบที่อ่าน','รอบตัวตนไม่ครบ','สินค้าข้ามหลายช่อง','กลุ่มสินค้า/ฝั่งงานมีล้มเหลว','จำกัดรอบ','จำกัดกลุ่ม','จำกัดหลักฐาน'],[[failures.available,failures.capturedCycles,failures.excludedIdentity,failures.crossChannelProducts,failures.totalGroups,failures.truncated,failures.groupsTruncated,failures.detailsTruncated]],failures.reason);
   add('ผลแยกช่องของสินค้าที่พบล้มเหลว',['สินค้า','ขอบเขต','ช่อง','สำเร็จ','ล้มเหลว','ค้าง','ยกเลิก'],failures.items.flatMap(r=>r.channelDetails.map(c=>[r.productId,r.scope,c.channelId,c.succeeded,c.failed,c.pending,c.cancelled])),'ครบทุกกลุ่มสินค้า/ฝั่งงานในต้นทางที่อ่าน; นับรอบที่รับเข้าช่วงเดียวกัน');
   add('สินค้าล้มเหลวข้ามช่อง',['สินค้า','ขอบเขต','รับเข้ารอบ','สำเร็จ','ล้มเหลว','ค้าง','ยกเลิก','ช่องที่ล้มเหลว','ช่องที่มีรอบ','ข้ามหลายช่อง','ล้มเหลวจากงานรู้ผล%','รู้ผลแล้ว%'],failures.items.map(r=>[r.productId,r.scope,r.admitted,r.succeeded,r.failed,r.pending,r.cancelled,r.failedChannels,r.channels,r.crossChannel,r.failureRate,r.knownOutcomeCoverage]),failures.reason+(failures.truncated?' จำกัด5,000รอบต่อขอบเขต เป็นบางส่วน':'')+(failures.groupsTruncated?' 100กลุ่มแรก':''));
   add('หลักฐานรอบสินค้าที่พบความล้มเหลว',['รอบ','สินค้า','ช่อง','ขอบเขต','รับเข้า','ผลปลายทาง','งาน'],failures.details.map(r=>[r.cycleId,r.productId,r.channelId,r.scope,r.admittedAt,r.outcome,r.entityId]),failures.detailsTruncated?'100รอบแรก; ไม่ใช่หลักฐานทั้งหมดในกลุ่ม':'ตัวตนจากเหตุการณ์รับเข้ารอบ ไม่ใช่การผูกช่องปัจจุบัน');
   const lead=data.leadTime;
   add('เวลาพบปกติถึง ACK แรก',['ต้นทางพร้อม','เป้าหมายมีACKแรก','ตัวอย่างครบ','ไม่รวม','ครอบคลุม%','กลางชั่วโมง','p90ชั่วโมง','ข้ามวัน','จำกัดต้นทาง'],[[lead.available,lead.endpointObjectives,lead.samples,lead.excluded,lead.coveragePercent,lead.medianHours,lead.p90Hours,lead.crossDay,lead.truncated]],lead.reason);
   add('สายหลักฐานพบถึง ACK',['ชุดงาน','ร้าน','สินค้า','ช่อง','ชุดคลิป','พบปกติครั้งแรก','ข้อมูลที่ใช้ผลิต','ACKแรก','ชั่วโมง','ข้ามวัน'],lead.items.map(r=>[r.dailySetId,r.shopId,r.itemId,r.channelId,r.packageId,r.discoveredAt,r.sourceObservedAt,r.sentAt,r.hours,r.crossDay]),'CSVรวมตัวอย่างที่คำนวณได้ในขอบเขต; หน้าพิมพ์100ตัวอย่างแรก'+(lead.truncated?' ต้นทางจำกัดเป็นบางส่วน':''));
   add('ความครอบคลุมงานสแกน',['รอบ','สถานะ','เริ่ม','สิ้นสุด','งานที่ยังเก็บไว้ในขอบเขต','ครบ','บางส่วน','ล้มเหลว','logical slot','รอคิว','กำลังทำ','พัก'],data.scans.map(r=>[r.roundId,r.status,r.startedAt,r.finishedAt,r.expected,r.complete,r.partial,r.failed,r.slot,r.queued,r.running,r.paused]),data.scanCoverage+' · สูงสุด1000รอบล่าสุด'+(data.scansTruncated?' · ต้นทางมีมากกว่านี้':''));
   add('หลักฐานงานสแกนรายร้าน',['jobId','roundId','logical slot','ร้านตั้งค่า','shopIdจากหลักฐาน','สถานะ','กำหนดเริ่ม','เริ่มจริง','จบจริง'],data.scanJobs.map(j=>[j.jobId,j.roundId,j.slot,j.storeKey,JSON.stringify(j.shopIds),j.status,j.scheduledAt,j.startedAt,j.finishedAt]),'ครบทุกงานในขอบเขตที่อ่าน สูงสุด5000งาน; ไม่พบshopIdไม่ใช่ร้านไม่มีสินค้าใหม่'+(data.scanJobsTruncated?' · ต้นทางมีมากกว่านี้':''));
   add('ร้าน',['shopId','ร้านตั้งค่าจากหลักฐานล่าสุด','สินค้าเพิ่งพบ','สินค้ามีวันลงใหม่','เป้าหมายผลิต','ผลิตผ่าน','ส่งแล้ว'],data.stores.map(r=>[r.shopId,JSON.stringify(r.storeKeys),r.discovered,r.listed,r.selected,r.released,r.submitted]),'ครบทุก shopId ในต้นทางที่อ่านได้; ชื่อ/รหัสร้านตั้งค่าไม่ใช่ตัวตนร้าน; พบครั้งแรกและวันลงขายคนละประชากร หน่วยสินค้าและเป้าหมายผลิตต่างกัน');
   summary.push('เป้าหมายผลิตที่มีหลักฐาน '+number(data.summary.selected)+'; ผ่าน '+number(data.summary.released)+'; รับคำสั่งส่ง '+number(data.summary.submitted));
  }else if(kind==='storage'){
   const data=service.storage(query),c=data.current;
   add('ไดรฟ์รวมและยอดล้างทั้งระบบ',['วัดเมื่อ','ไดรฟ์ว่างbytes','ความจุbytes','ไฟล์ล้างในช่วง','bytesล้างในช่วง'],[[data.volume?.capturedAt??null,data.volume?.freeBytes??null,data.volume?.capacityBytes??null,data.removed?.files??null,data.removed?.bytes??null]],'ไม่แยกเครื่อง/ช่อง/ร้าน; ไม่กระจายค่ารวมเข้าตัวกรอง');
   add('การวัดพื้นที่ล่าสุด',['วัดเมื่อ','คลิป','ไฟล์','ขนาด bytes','ไดรฟ์ว่าง bytes','ไฟล์หาย','ตรวจไม่ได้','ล้างแล้ว'],[[c?.capturedAt??null,c?.logicalClips??null,c?.presentFiles??null,c?.managedBytes??null,c?.freeBytes??null,c?.missingFiles??null,c?.inaccessibleFiles??null,c?.clearedFiles??null]],(c?.reason??data.reason)+(c?.truncated?' จำกัด2000อ้างอิง':'')+(data.stale?' ผลวัดเก่า':''));
   add('อายุคลิปผลิตผ่านยังไม่ส่ง',['จัดกลุ่มเมื่อ','รวม','พร้อมส่งวันนี้','รอข้อมูล','ต้องจัดการ','เก่าสุดชั่วโมง','เวลาไม่ถูกต้อง','ขอบเขตจำกัด2000'],[[c?.backlog?.asOf??null,c?.backlog?.count??null,c?.backlog?.ready??null,c?.backlog?.waiting??null,c?.backlog?.attention??null,c?.backlog?.oldestHours??null,c?.backlog?.invalidTimes??null,c?.backlog?.truncated??null]],c?.backlog?.reason??'ยังไม่มีผลจัดกลุ่มอายุคลิป ไม่ใช่ศูนย์');
   add('อันดับคลิปผลิตผ่านยังไม่ส่ง',['ชุดคลิป','งาน','ช่อง','ร้าน','สินค้า','ผลิตผ่าน','อายุชั่วโมง','กลุ่ม','คำอธิบาย'],(c?.backlog?.items??[]).map(r=>[r.packageId,r.jobId,r.channelId,r.shopId,r.itemId,r.releasedAt,r.hours,r.bucket,r.reason]),'อายุ ณ รอบวัด ไม่ตามเวลาที่เปิดรายงาน; ตัดหลักฐานส่ง/ไม่ทราบผลส่งออก'+(c?.backlog?.truncated?' จำกัด2000ทะเบียนเป็นบางส่วน':''));
   add('ไฟล์ที่วัด',['รหัสไฟล์','คลิป','งาน','ช่อง','สำเนา','สถานะ','bytes','วัดเมื่อ','มีหลักฐานส่ง','รอล้างมือถือ'],(c?.files??[]).map(f=>[f.id,f.logicalId,f.jobId,f.channelId,f.kind,f.status,f.bytes,f.measuredAt,f.sent,f.cleanupPending]),'ไม่มีเส้นทางส่วนตัว; จำนวนคลิปต่างจากสำเนาไฟล์');
   add('ตัวตนที่อ้างไฟล์ในตัวกรอง',['ไฟล์','คลิป','งาน','เครื่องตามsnapshotงาน','ช่อง','บัญชีตามsnapshotงาน','ร้าน','สินค้า'],(c?.files??[]).flatMap(f=>(f.references??[]).map(r=>[f.id,r.logicalId,r.jobId,r.serial,r.channelId,r.accountId,r.shopId,r.itemId])),'หลายคลิปอ้างไฟล์เดียวได้; ขนาดไฟล์อยู่ในตารางไฟล์และรวมครั้งเดียว ไม่บวกbytesตามจำนวนตัวตน');
   add('ประวัติการวัด',['วัดเมื่อ','คลิป','ไฟล์','bytes','ไดรฟ์ว่าง bytes','รุ่นมิติที่เก็บ'],data.history.map(h=>[h.capturedAt,h.logicalClips,h.presentFiles,h.managedBytes,h.freeBytes,h.dimensionVersion]),(data.historyTruncated?'366จุดล่าสุด':'จุดแรกของแต่ละชั่วโมง ไม่ใช่การวัดต่อเนื่อง')+' · ช่องว่างมิติในรอบเก่าเป็นไม่ทราบ ไม่ใช่0');summary.push(data.reason);
  }else{
   const data=service.system(query),digest=service.summary(query);sources=digest.statements.map(s=>s.source);
   summary.push(digest.label,digest.reason,...digest.statements.map(s=>s.text+' · '+s.reason));
   add('สรุปและต้นทางตัวชี้วัด',['id','metric','value','unit','coverage','text','reason','numerator','denominator','source'],digest.statements.map(s=>[s.id,s.metric,s.value,s.unit,s.coverage,s.text,s.reason,s.numerator,s.denominator,s.source.href]),digest.reason);

   add('ช่วงสังเกตระบบ',['เริ่ม','สิ้นสุด','นาทีมีหลักฐาน','พร้อมกู้คืนคอนเทนต์','ยังไม่พร้อม','ไม่ทราบ','ครอบคลุม%'],[[data.windowStart,data.windowEnd,data.available?data.observedMinutes:null,data.available?data.contentReadyMinutes:null,data.available?data.contentUnreadyMinutes:null,data.unobservedMinutes,data.observationCoverage]],data.reason);
   const comparison=data.comparison;
   add('เทียบช่วงก่อนบนประชากรสังเกตร่วม',['อ่านได้','รุ่นนิยาม','เริ่มปัจจุบัน','จบปัจจุบัน','เริ่มก่อนหน้า','จบก่อนหน้า','นาทีคู่ร่วม','ครอบคลุมร่วม%','ตัวอย่างไม่ใช้','จำกัดต้นทาง','จำกัดรายละเอียด'],[[comparison.available,comparison.definition,comparison.currentStart,comparison.currentEnd,comparison.priorStart,comparison.priorEnd,comparison.matchedMinutes,comparison.commonCoveragePercent,comparison.invalidSamples,comparison.truncated,comparison.detailsTruncated]],comparison.reason);
   add('ผลเทียบช่วงก่อน',['ตัวชี้วัด','ชื่อ','หน่วย','เทียบได้','ปัจจุบันในคู่ร่วม','ก่อนหน้าในคู่ร่วม','ต่าง','หน่วยความต่าง','เปลี่ยน%เมื่อฐานก่อนมากกว่า0','เหตุ'],comparison.rows.map(r=>[r.id,r.label,r.unit,r.available,r.current,r.prior,r.difference,r.differenceUnit,r.changePercent,r.reason]),'อัตราเปลี่ยนเป็นจุดเปอร์เซ็นต์ ไม่ใช่เปอร์เซ็นต์เติบโต; ตัวหารคือช่วงสังเกตร่วม ไม่ใช่ยอดทั้งช่วง');
   add('คู่ช่วงสังเกตที่เทียบ',['เริ่มปัจจุบัน','จบปัจจุบัน','เริ่มก่อนหน้า','จบก่อนหน้า','นาที'],comparison.segments.map(r=>[r.currentStart,r.currentEnd,r.priorStart,r.priorEnd,r.minutes]),comparison.detailsTruncated?'100คู่แรก; ผลรวมใช้คู่ที่อ่านครบภายในขอบเขตต้นทาง':comparison.reason);
   const cp=data.collectorPauses,sw=data.schedule;
   add('พักรับงานสแกนตามหลักฐาน',['อ่านได้','เริ่มพบหลักฐาน','นาทีรวมไม่ซ้ำ','ผู้ใช้','เหตุล้มเหลวที่ทราบ','ไม่ทราบ','ยังไม่พบปิด','ผิดรูป','จำกัดต้นทาง','จำกัดรายละเอียด'],[[cp.available,cp.firstEvidenceAt,cp.minutes,cp.operatorMinutes,cp.failureMinutes,cp.unknownMinutes,cp.openIntervals,cp.invalid,cp.truncated,cp.detailsTruncated]],cp.reason);
   add('หลักฐานพักสแกน',['เหตุ','รอบปกติ','เริ่มหลังตัดช่วง','จบหลังตัดช่วง','นาที','ยังไม่พบปิด','สาเหตุ'],cp.items.map(r=>[r.id,r.roundId,r.start,r.end,r.minutes,r.open,r.cause]),cp.reason);
   add('นอกเวลาอัปโหลดที่สังเกตจริง',['อ่านได้','นาทีคู่ตัวอย่างเทียบได้','นาทีนอกเวลาตามนโยบาย','ตัวอย่างขาดหรือผิดรูป','จำกัดต้นทาง','จำกัดรายละเอียด'],[[sw.available,sw.observedMinutes,sw.outsideMinutes,sw.invalidSamples,sw.truncated,sw.detailsTruncated]],sw.reason);
   add('คู่ตัวอย่างนอกเวลาอัปโหลด',['เริ่ม','จบ','นาที','ลายนิ้วมือนโยบาย'],sw.items.map(r=>[r.start,r.end,r.minutes,r.fingerprint]),sw.reason);
   const safety=data.safety;
   add('ขอบเขตเวลาหยุดที่มีหลักฐาน',['อ่านได้','เริ่ม','สิ้นสุด','เริ่มเก็บ','นาทีก่อนเริ่มเก็บ','เปิดที่ตรวจ','ช่วงผิดรูป','จำกัดต้นทาง','จำกัดขอบเขต','จำกัดรายละเอียด'],[[safety.available,safety.windowStart,safety.windowEnd,safety.captureStart,safety.preCaptureMinutes,safety.capturedOpenings,safety.invalidIntervals,safety.truncated,safety.groupsTruncated,safety.detailsTruncated]],safety.reason);
   add('เวลาหยุดรวมแยกขอบเขต',['ขอบเขต','เครื่อง / ช่อง / บัญชี','นาทีรวมไม่ซ้ำ','นาทีอัตโนมัติ','นาทีผู้ใช้','นาทีบำรุงรักษา','นาทีไม่ทราบผู้สั่ง','ฐานเวลา','ช่วง','ยังไม่พบปิด'],safety.groups.map(r=>[r.scope,r.scope==='channel'?JSON.stringify([r.serial,r.channelId,r.accountId]):r.serial,r.minutes,r.automaticMinutes,r.operatorMinutes,r.maintenanceMinutes,r.unknownMinutes,r.basis,r.intervals,r.openIntervals]),'สูงสุด100ขอบเขต จาก5000เหตุการณ์เปิดแรกที่อ่านได้; ห้ามรวมเวลาข้ามเครื่องหรือบวกหมวดผู้สั่งที่อาจซ้อนกัน');
   add('หลักฐานช่วงหยุด',['id','ขอบเขต','เครื่อง','เริ่มหลังตัดช่วง','สิ้นสุดหลังตัดช่วง','ยังไม่พบปิด','นาที','ผู้สั่ง','ฐานเวลา'],safety.details.map(r=>[r.id,r.scope,r.serial,r.start,r.end,r.open,r.minutes,r.attribution,r.basis]),'100ช่วงล่าสุดในต้นทางที่อ่านได้ ไม่ใช่ประวัติทั้งหมด; ไม่พบปิดคิดถึง asOf ไม่ได้ยืนยันสถานะเครื่องปัจจุบัน');
   add('ตัวตนช่องที่พักรับงาน',['เหตุ','เครื่องเดิม','ช่อง','บัญชีเดิม','ผู้สั่ง','ฐานเวลา'],safety.details.filter(r=>r.scope==='channel').map(r=>[r.id,r.serial,r.channelId,r.accountId,r.attribution,r.basis]),'ตัวตนจากเหตุเปิดเดิม ไม่ย้ายย้อนหลังตามการผูกปัจจุบัน');
   add('ขอบเขตประวัติ',['แหล่ง','เริ่มเก็บ','หมายเหตุ'],data.sources.map(r=>[r.name,r.start,r.reason]));
   summary.push(data.reason);
  }
  const report:PreparedReport={sources,id:randomUUID(),kind,descriptor,title:'รายงาน '+kind+' · '+(descriptor.from??'ประวัติที่เก็บไว้')+' ถึง '+descriptor.to,summary,sections:sections.map(s=>({...s,rows:s.rows.slice(0,100),note:s.note+(s.rows.length>100?' · หน้าพิมพ์/ตัวอย่าง100แถวแรกจาก '+s.rows.length+' แถว; CSVรวมทั้งหมดในขอบเขตนี้':'')})),expiresAt:new Date(at.getTime()+600000).toISOString(),printLimit:100};
  this.reports.set(report.id,{evidenceTotals,report,sections,service,receiptId,receiptTotal,publicationTotal,eventRevision});return structuredClone(report);
 }
 private get(id:string):Stored{const entry=this.reports.get(id);if(!entry||Date.parse(entry.report.expiresAt)<=this.now().getTime())throw new AnalyticsError(409,'report-expired');return entry;}
 stream(id:string):Readable{
  const entry=this.get(id);if(entry.receiptId&&entry.receiptTotal!==null)entry.service.submissions(entry.receiptId,0,1);
  if(entry.receiptId&&entry.publicationTotal!==null)entry.service.publications(entry.receiptId,0,1);
  if(entry.receiptId&&entry.report.kind==='overview')for(const kind of ['releases','discoveries'] as const)if(entry.evidenceTotals[kind]!==null)entry.service.evidence(entry.receiptId,kind,0,1);
  if(entry.report.kind==='production'&&this.content&&entry.eventRevision!==revision(this.content,'cycles'))throw new AnalyticsError(409,'report-source-changed');
  return Readable.from(this.rows(entry));
 }
 private *rows(entry:Stored):Generator<string>{
  yield '\uFEFF';yield line(['report_id',entry.report.id,'kind',entry.report.kind,'expires',entry.report.expiresAt]);for(const sentence of entry.report.summary)yield line(['สรุป',sentence]);
  for(const section of entry.sections){yield line([section.title,section.note]);yield line(section.columns);for(const row of section.rows)yield line(row);}
  if(entry.receiptId&&entry.report.kind==='overview')for(const kind of ['releases','discoveries'] as const){yield line([kind==='releases'?'หลักฐานผลิตผ่านทั้งหมด':'หลักฐานพบสินค้าใหม่ทั้งหมด','ครบทุกหน้าจากประชากรเดียวกับยอดสรุป; ข้อมูลเปลี่ยนต้องจัดทำใหม่']);yield line(['evidenceId','at','shopId','itemId','channelId','jobId','roundId']);const total=entry.evidenceTotals[kind];if(total===null)yield line(['แหล่งข้อมูลไม่พร้อม']);else for(let offset=0;offset<total;){const page=entry.service.evidence(entry.receiptId,kind,offset,1000);for(const row of page.items)yield line([row.id,row.at,row.shopId,row.itemId,row.channelId,row.jobId,row.roundId]);if(!page.items.length)throw Error('Report pagination changed');offset+=page.items.length;}}
  if(entry.receiptId){
   yield line(['รายการยืนยันเผยแพร่ทั้งหมด','เวลา verifiedAt คือเวลาตรวจยืนยัน ไม่ใช่เวลาโพสต์; อาจซ้ำกับรับคำสั่งส่ง']);yield line(['publishedPackageId','verifiedAt','serial','channelId','accountId','shopId','itemId','postId']);
   if(entry.publicationTotal===null)yield line(['แหล่งข้อมูลไม่พร้อม']);else for(let offset=0;offset<entry.publicationTotal;){const page=entry.service.publications(entry.receiptId,offset,1000);for(const row of page.items)yield line([row.packageId,row.verifiedAt,row.serial,row.channelId,row.accountId,row.shopId,row.itemId,row.postId]);if(!page.items.length)throw Error('Report pagination changed');offset+=page.items.length;}
  }
  if(entry.receiptId){yield line(['รายการรับคำสั่งส่งทั้งหมด','ถ้าแหล่งเปลี่ยนระหว่างอ่าน การดาวน์โหลดจะยุติ ต้องเตรียมรายงานใหม่']);yield line(['packageId','sentAt','serial','channelId','accountId','shopId','itemId']);if(entry.receiptTotal===null)yield line(['แหล่งข้อมูลไม่พร้อม']);else for(let offset=0;offset<entry.receiptTotal;){const page=entry.service.submissions(entry.receiptId,offset,1000);for(const row of page.items)yield line([row.packageId,row.sentAt,row.serial,row.channelId,row.accountId,row.shopId,row.itemId]);if(!page.items.length)throw Error('Report pagination changed');offset+=page.items.length;}}
  if(entry.report.kind==='production'&&this.content&&entry.eventRevision){
   for(const scope of ['production','upload'] as const)for(const outcome of scope==='production'?['all','active-video','active-release','duration-video','duration-release','carry-video-in','carry-video-out','carry-release-in','carry-release-out']:['all','duration-wait','duration-ack']){
    yield*cyclePopulationRows(offset=>this.content!.transaction(()=>{if(revision(this.content!,'cycles')!==entry.eventRevision)throw new AnalyticsError(409,'report-source-changed');return {descriptor:entry.report.descriptor,...readCycles(this.content!,entry.report.descriptor,scope,outcome,offset,1000)};})(),scope,outcome);
   }
   yield line(['ประวัติเหตุการณ์ทั้งหมดในช่วง']);yield line(['id','kind','at','scope','cycleId','entityId','serial','channelId','accountId','stage','result','incidentId','causeCode','requestId','invocationId','confirmedAt','productId','promptHash']);let offset=0;
   while(true){const batch=this.content.transaction(()=>{if(revision(this.content!,'cycles')!==entry.eventRevision)throw new AnalyticsError(409,'report-source-changed');return this.content!.prepare(`SELECT id,kind,at,scope,cycle_id,entity_id,json FROM analytics_events WHERE scope IN ('production','upload') AND julianday(at)>=julianday(@start) AND julianday(at)<julianday(@end) AND julianday(at)<=julianday(@asOf) AND ${productionEventFilter()} ORDER BY rowid LIMIT 1000 OFFSET @offset`).all({...productionInterval(entry.report.descriptor),offset}) as Array<{id:string;kind:string;at:string;scope:string;cycle_id:string|null;entity_id:string;json:string}>;})();for(const row of batch){const data=JSON.parse(row.json);yield line([row.id,row.kind,row.at,row.scope,row.cycle_id,row.entity_id,data.serial??null,data.channelId??null,data.accountId??null,data.stage??null,data.result??null,data.incidentId??null,data.causeCode??null,data.requestId??null,data.invocationId??null,data.confirmedAt??null,typeof data.productId==='string'&&/^\d+:\d+$/.test(data.productId)?data.productId:null,typeof data.promptHash==='string'&&/^[a-f0-9]{64}$/.test(data.promptHash)?data.promptHash:null]);}if(batch.length<1000)break;offset+=batch.length;
   }
  }
 }
}
