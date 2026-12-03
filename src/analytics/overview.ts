import type {EvidenceKind,EvidenceRow} from './contracts.js';
import type { SqliteDatabase } from '../storage/database.js';
import { qualifiedObservationSql } from '../storage/repositories.js';
import { releasedProductionJobSql } from '../content/production-status.js';
import type { ReportDescriptor, ReportMetric, SubmissionRow, PublicationRow } from './contracts.js';

// Project only report fields: raw receipts can contain private native evidence paths.
export const submitted = `WITH raw AS (
 SELECT package_id AS packageId, CASE WHEN json_valid(json) THEN json ELSE '{}' END AS doc
 FROM publication_receipts WHERE kind='submitted'
), facts AS (
 SELECT packageId,json_extract(doc,'$.sentAt') AS sentAt,
 nullif(json_extract(doc,'$.serial'),'') AS serial,nullif(json_extract(doc,'$.channelId'),'') AS channelId,
 nullif(json_extract(doc,'$.accountId'),'') AS accountId,nullif(json_extract(doc,'$.shopId'),'') AS shopId,
 nullif(json_extract(doc,'$.itemId'),'') AS itemId FROM raw
 WHERE json_extract(doc,'$.packageId')=packageId AND typeof(json_extract(doc,'$.sentAt'))='text'
 AND julianday(json_extract(doc,'$.sentAt')) IS NOT NULL
 AND substr(json_extract(doc,'$.sentAt'),1,10)=date(json_extract(doc,'$.sentAt'))
 AND substr(json_extract(doc,'$.sentAt'),-1)='Z'
), retained AS (
 SELECT * FROM facts GROUP BY packageId
 HAVING count(DISTINCT json_array(sentAt,serial,channelId,accountId,shopId,itemId))=1
)`;
// sentAt is an internal common event-time alias only; published API/CSV expose verifiedAt.
const published=`WITH raw AS (
 SELECT package_id packageId,CASE WHEN json_valid(json) THEN json ELSE '{}' END doc FROM publication_receipts WHERE kind='published'
), facts AS (
 SELECT packageId,json_extract(doc,'$.verifiedAt') sentAt,
 CASE WHEN typeof(json_extract(doc,'$.serial'))='text' THEN nullif(json_extract(doc,'$.serial'),'') END serial,
 CASE WHEN typeof(json_extract(doc,'$.channelId'))='text' THEN nullif(json_extract(doc,'$.channelId'),'') END channelId,
 CASE WHEN typeof(json_extract(doc,'$.accountId'))='text' THEN nullif(json_extract(doc,'$.accountId'),'') END accountId,
 CASE WHEN typeof(json_extract(doc,'$.shopId'))='text' THEN nullif(json_extract(doc,'$.shopId'),'') END shopId,
 CASE WHEN typeof(json_extract(doc,'$.itemId'))='text' THEN nullif(json_extract(doc,'$.itemId'),'') END itemId,
 json_extract(doc,'$.postId') postId FROM raw
 WHERE typeof(packageId)='text' AND trim(packageId)<>'' AND json_extract(doc,'$.packageId')=packageId AND typeof(json_extract(doc,'$.verifiedAt'))='text'
 AND julianday(json_extract(doc,'$.verifiedAt')) IS NOT NULL
 AND substr(json_extract(doc,'$.verifiedAt'),1,10)=date(json_extract(doc,'$.verifiedAt'))
 AND substr(json_extract(doc,'$.verifiedAt'),-1)='Z'
 AND typeof(json_extract(doc,'$.postId'))='text' AND trim(json_extract(doc,'$.postId'))<>''
), raw_counts AS MATERIALIZED (
 SELECT packageId,count(*) n FROM raw GROUP BY packageId
), retained AS (
 SELECT f.* FROM facts f JOIN raw_counts r ON r.packageId=f.packageId GROUP BY f.packageId
 HAVING count(DISTINCT json_array(sentAt,serial,channelId,accountId,shopId,itemId,postId))=1
 AND count(*)=max(r.n)
)`;
const within = `julianday(sentAt)>=julianday(@start) AND julianday(sentAt)<julianday(@end) AND julianday(sentAt)<=julianday(@asOf)`;
const submissionWithin=within+' AND (@serialEnabled=0 OR serial IS @serial) AND (@channelEnabled=0 OR channelId IS @channelId) AND (@accountEnabled=0 OR accountId IS @accountId)';
function submissionInterval(descriptor:ReportDescriptor,trend=false) {
  return {...interval(descriptor,trend),serial:descriptor.filters.serial??null,channelId:descriptor.filters.channelId??null,accountId:descriptor.filters.accountId??null,serialEnabled:descriptor.filters.serial===undefined?0:1,channelEnabled:descriptor.filters.channelId===undefined?0:1,accountEnabled:descriptor.filters.accountId===undefined?0:1};
}
export function interval(descriptor: ReportDescriptor, trend = false) {
  const from = trend ? descriptor.trendFrom : descriptor.from;
  return {start: (from ?? '0001-01-01')+'T00:00:00+07:00', end: nextDay(descriptor.to)+'T00:00:00+07:00', asOf:descriptor.asOf};
}
export function nextDay(day: string, offset = 1): string {
  const date = new Date(day+'T00:00:00Z'); date.setUTCDate(date.getUTCDate()+offset); return date.toISOString().slice(0,10);
}
export const unavailable = (reason: string): ReportMetric => ({value:null,coverage:'unavailable',reason,firstEvidenceAt:null,excludedRows:0});
const releases = `WITH retained AS (
 SELECT p.id, json_extract(p.json,'$.release.at') AS sentAt,j.id jobId,j.channel_id channelId,json_extract(j.json,'$.product.shopId') shopId,json_extract(j.json,'$.product.itemId') itemId FROM packages p
 JOIN jobs j INDEXED BY content_job_library_projection ON j.id=p.job_id
 JOIN assets a INDEXED BY content_asset_projection ON a.id=json_extract(j.json,'$.videoAssetId')
 WHERE json_extract(p.json,'$.jobId')=j.id AND json_extract(p.json,'$.id')=p.id
 AND json_extract(p.json,'$.video.sha256')=json_extract(a.json,'$.sha256')
 AND json_extract(a.json,'$.role')='video'
 AND ${releasedProductionJobSql('j')}
 AND julianday(json_extract(p.json,'$.release.at')) IS NOT NULL
 AND substr(json_extract(p.json,'$.release.at'),-1)='Z'
 AND substr(json_extract(p.json,'$.release.at'),1,10)=date(json_extract(p.json,'$.release.at'))
)`;
export function readReleases(db:SqliteDatabase, descriptor:ReportDescriptor) {
  const rows=db.prepare(releases.replace('retained AS (','retained AS MATERIALIZED (')+`
    SELECT 'count' kind,count(*) count,null at,null day FROM retained WHERE ${within}
    UNION ALL SELECT 'first',0,min(sentAt),null FROM retained WHERE julianday(sentAt)<=julianday(@asOf)
    UNION ALL SELECT 'total',count(*),null,null FROM packages
    UNION ALL SELECT 'valid',count(*),null,null FROM retained
    UNION ALL SELECT 'day',count,null,day FROM (SELECT date(sentAt,'+7 hours') day,count(*) count FROM retained WHERE ${within.replaceAll('@start','@trendStart')} GROUP BY day ORDER BY day DESC LIMIT 367)`).all({...interval(descriptor),trendStart:interval(descriptor,true).start}) as Array<{kind:string;count:number;at:string|null;day:string|null}>;
  const count=rows.find(r=>r.kind==='count')!.count,first=rows.find(r=>r.kind==='first')!.at,total=rows.find(r=>r.kind==='total')!.count,valid=rows.find(r=>r.kind==='valid')!.count;
  const days=rows.filter(r=>r.kind==='day').map(r=>({day:r.day!,count:r.count}));
  const metric:ReportMetric={value:count,coverage:'partial',reason:'นับชุดคลิปที่มีหลักฐานนำเข้าคลังและวิดีโอตรงกันจากประวัติที่ยังเก็บไว้ ไม่ใช่จำนวนไฟล์ที่มีอยู่ตอนนี้',firstEvidenceAt:first,excludedRows:total-valid};
  return {metric,days};
}
const discoveries=`WITH qualified AS (SELECT o.*,row_number() OVER(PARTITION BY o.shop_id,o.item_id ORDER BY julianday(o.observed_at),o.observation_id) position FROM observations o JOIN rounds r ON r.round_id=o.round_id WHERE ${qualifiedObservationSql} AND julianday(o.observed_at)<=julianday(@asOf)),
 retained AS (SELECT shop_id,item_id,observation_id id,round_id roundId,observed_at sentAt FROM qualified WHERE position=1)`;
export function readDiscoveries(db:SqliteDatabase, descriptor:ReportDescriptor):ReportMetric {
 const row=db.prepare(discoveries+` SELECT sum(CASE WHEN ${within} THEN 1 ELSE 0 END) n,min(sentAt) at FROM retained`).get(interval(descriptor)) as {n:number|null;at:string|null};
 return {value:row.n??0,coverage:'partial',reason:'รวมการสแกนปกติที่ผ่านเงื่อนไข ไม่แยกโทรศัพท์/ช่อง; วันพบครั้งแรกตามประวัติที่ยังเก็บไว้ ไม่ใช่วันลงขาย',firstEvidenceAt:row.at,excludedRows:0};
}
export function readEvidenceRows(db:SqliteDatabase,d:ReportDescriptor,kind:EvidenceKind,offset:number,limit:number):EvidenceRow[] {
 const fields=kind==='releases'?'id,sentAt at,shopId,itemId,channelId,jobId,null roundId':'id,sentAt at,shop_id shopId,item_id itemId,null channelId,null jobId,roundId';
 return db.prepare((kind==='releases'?releases:discoveries)+` SELECT ${fields} FROM retained WHERE ${within} ORDER BY julianday(sentAt) DESC,id LIMIT @limit OFFSET @offset`).all({...interval(d),limit,offset}) as EvidenceRow[];
}
function readReceiptSummary(db:SqliteDatabase,descriptor:ReportDescriptor,source:string,reason:string) {
  // One projected receipt snapshot feeds every aggregate; no raw receipt body leaves SQLite.
  const query=source.replace('raw AS (','raw AS MATERIALIZED (').replace('facts AS (','facts AS MATERIALIZED (').replace('retained AS (','retained AS MATERIALIZED (')+`, selected AS MATERIALIZED (SELECT * FROM retained WHERE ${submissionWithin})
    SELECT 'summary' kind,count(*) count,null at,null day,null serial,null channelId,null accountId FROM selected
    UNION ALL SELECT 'first',0,min(sentAt),null,null,null,null FROM retained WHERE julianday(sentAt)<=julianday(@asOf)
      AND (@serialEnabled=0 OR serial IS @serial) AND (@channelEnabled=0 OR channelId IS @channelId) AND (@accountEnabled=0 OR accountId IS @accountId)
    UNION ALL SELECT 'excluded',count(*),null,null,null,null,null FROM raw WHERE packageId NOT IN (SELECT packageId FROM retained)
    UNION ALL SELECT 'day',count,null,day,null,null,null FROM (
      SELECT date(sentAt,'+7 hours') day,count(*) count FROM retained
      WHERE ${submissionWithin.replaceAll('@start','@trendStart')} GROUP BY day ORDER BY day DESC LIMIT 367)
    UNION ALL SELECT 'channel',count,null,null,serial,channelId,accountId FROM (
      SELECT serial,channelId,accountId,count(*) count FROM selected
      GROUP BY serial,channelId,accountId ORDER BY count DESC,serial,channelId,accountId LIMIT 101)`;
  const rows=db.prepare(query).all({...submissionInterval(descriptor),trendStart:interval(descriptor,true).start}) as Array<{kind:string;count:number;at:string|null;day:string|null;serial:string|null;channelId:string|null;accountId:string|null}>;
  const summary=rows.find(row=>row.kind==='summary')!,first=rows.find(row=>row.kind==='first')!,excluded=rows.find(row=>row.kind==='excluded')!;
  const days=rows.filter(row=>row.kind==='day').map(row=>({day:row.day!,count:row.count}));
  const channels=rows.filter(row=>row.kind==='channel').map(row=>({serial:row.serial,channelId:row.channelId,accountId:row.accountId,count:row.count}));
  const metric: ReportMetric = {value:summary.count,coverage:'partial',reason,firstEvidenceAt:first.at,excludedRows:excluded.count};
  return {metric,days,channels};
}
export function readSubmissionRows(db: SqliteDatabase, descriptor: ReportDescriptor, offset: number, limit: number): SubmissionRow[] {
  return db.prepare(submitted+` SELECT packageId,sentAt,serial,channelId,accountId,shopId,itemId FROM retained WHERE ${submissionWithin} ORDER BY julianday(sentAt) DESC,packageId LIMIT @limit OFFSET @offset`).all({...submissionInterval(descriptor),offset,limit}) as SubmissionRow[];
}

export function readSubmissions(db:SqliteDatabase,descriptor:ReportDescriptor){
 return readReceiptSummary(db,descriptor,submitted,'นับจากหลักฐานรับคำสั่งส่งที่ยังเก็บไว้ ประวัติที่ลบหรือก่อนเริ่มเก็บยังยืนยันความครบถ้วนไม่ได้');
}
export function readPublications(db:SqliteDatabase,descriptor:ReportDescriptor){
 return readReceiptSummary(db,descriptor,published,'นับชุดคลิปจากหลักฐานยืนยันเผยแพร่ที่ยังเก็บไว้ตามเวลาตรวจยืนยัน ไม่ใช่เวลาโพสต์หรือการตรวจว่ายังเปิดดูได้ตอนนี้; อาจซ้ำกับยอดรับคำสั่งส่ง จึงห้ามบวกสองยอดตรงๆ');
}
export function readPublicationRows(db:SqliteDatabase,descriptor:ReportDescriptor,offset:number,limit:number):PublicationRow[]{
 return db.prepare(published+` SELECT packageId,sentAt verifiedAt,serial,channelId,accountId,shopId,itemId,postId FROM retained WHERE ${submissionWithin} ORDER BY julianday(sentAt) DESC,packageId LIMIT @limit OFFSET @offset`).all({...submissionInterval(descriptor),offset,limit}) as PublicationRow[];
}
