import {createHash} from 'node:crypto';
import type {ContentStore} from '../content/database.js';
import type {QueueItem} from '../android/contracts.js';
import type {AndroidNotice} from '../android/notifications.js';
import type {AndroidOperation} from '../android/management.js';
import type {RecoveryPhone} from '../android/recovery.js';
import {META_LIMIT_MESSAGE} from '../content/account-limit.js';
import type {ActionableIssue} from './workspace-summary.js';
import {z} from 'zod';

export interface IssueHistoryItem extends ActionableIssue {outcome:'acknowledged'|'closed';closedAt:string|null;closure?:'operator'|'rollover'}
export interface IssueHistoryPage {items:IssueHistoryItem[];nextCursor:string|null}
const calendar=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v);
const historyQuery=z.object({day:z.union([z.literal('all'),calendar]).default('all'),category:z.enum(['all','scan','content','android','system']).default('all'),search:z.string().max(200).default(''),limit:z.coerce.number().int().min(1).max(50).default(25),cursor:z.string().max(4096).optional()}).strict();
/** An old hold is history only when a durable, job-specific closure or rollover proves it. */
export const closedHeldJobSql=(j:string)=>`EXISTS(SELECT 1 FROM meta_cache m JOIN meta_cache c ON c.key='production-recovery:chain:'||json_extract(m.json,'$') WHERE m.key='production-recovery:job:'||${j}.id AND json_extract(c.json,'$.activeJobId')=${j}.id AND json_extract(c.json,'$.state')='cancelled' AND json_extract(c.json,'$.holdReason') IS NOT NULL AND json_extract(c.json,'$.issue') IS NULL AND (
 (${j}.state='FAILED' AND EXISTS(SELECT 1 FROM meta_cache f WHERE f.key IN ('permanent-failure:'||${j}.channel_id||':'||${j}.product_id,'permanent-failure-cleared:'||${j}.id) AND json_extract(f.json,'$.jobId')=${j}.id AND json_extract(f.json,'$.source')='production' AND json_extract(f.json,'$.previousChainState')='active')) OR
 (${j}.state='CANCELLED' AND EXISTS(SELECT 1 FROM meta_cache r WHERE r.key='production-rollover:job:'||${j}.id AND json_extract(r.json,'$.original.id')=${j}.id AND json_type(r.json,'$.newJobId')='text' AND length(json_extract(r.json,'$.newJobId'))>0 AND json_extract(r.json,'$.newJobId')<>${j}.id AND (EXISTS(SELECT 1 FROM jobs n WHERE n.id=json_extract(r.json,'$.newJobId') AND n.channel_id=${j}.channel_id AND n.product_id=${j}.product_id) OR (NOT EXISTS(SELECT 1 FROM jobs n WHERE n.id=json_extract(r.json,'$.newJobId')) AND EXISTS(SELECT 1 FROM meta_cache a,json_each(a.json,'$.result') x WHERE a.key='production-rollover:'||json_extract(r.json,'$.date') AND json_extract(x.value,'$.oldId')=${j}.id AND json_extract(x.value,'$.newId')=json_extract(r.json,'$.newJobId'))))))))`;
const closedHeldAtSql=(j:string)=>`CASE WHEN ${j}.state='FAILED' THEN (SELECT json_extract(f.json,'$.at') FROM meta_cache f WHERE f.key IN ('permanent-failure:'||${j}.channel_id||':'||${j}.product_id,'permanent-failure-cleared:'||${j}.id) AND json_extract(f.json,'$.jobId')=${j}.id LIMIT 1) ELSE (SELECT json_extract(a.json,'$.at') FROM meta_cache r JOIN meta_cache a ON a.key='production-rollover:'||json_extract(r.json,'$.date') WHERE r.key='production-rollover:job:'||${j}.id AND EXISTS(SELECT 1 FROM json_each(a.json,'$.result') x WHERE json_extract(x.value,'$.oldId')=${j}.id AND json_extract(x.value,'$.newId')=json_extract(r.json,'$.newJobId'))) END`;
/** Retained outcomes only; a missing current issue is never evidence of resolution. */
const closedFailedIssueSql=(c:string)=>`json_extract(${c}.json,'$.issue.resolvedAt') IS NOT NULL OR (json_extract(${c}.json,'$.state')='failed' AND json_extract(${c}.json,'$.activeJobId')=json_extract(${c}.json,'$.issue.jobId') AND ${c}.key='production-recovery:chain:'||(SELECT json_extract(m.json,'$') FROM meta_cache m WHERE m.key='production-recovery:job:'||json_extract(${c}.json,'$.issue.jobId')) AND EXISTS(SELECT 1 FROM jobs j JOIN meta_cache f ON f.key='permanent-failure:'||j.channel_id||':'||j.product_id WHERE j.id=json_extract(${c}.json,'$.issue.jobId') AND j.state='FAILED' AND json_extract(f.json,'$.jobId')=j.id AND json_extract(f.json,'$.source')='production') AND NOT EXISTS(SELECT 1 FROM meta_cache s,json_each(s.json,'$.stop.failedJobIds') x WHERE s.key='production-recovery:state' AND x.value=json_extract(${c}.json,'$.issue.jobId')))`;
export function closedRecoveryIssue(store:ContentStore,jobId:string,stoppedIds?:ReadonlySet<string>):boolean {
 if(stoppedIds?stoppedIds.has(jobId):store.db.prepare("SELECT 1 FROM meta_cache s,json_each(s.json,'$.stop.failedJobIds') x WHERE s.key='production-recovery:state' AND x.value=?").get(jobId))return false;
 return !!store.db.prepare("SELECT 1 FROM meta_cache m JOIN meta_cache c ON c.key='production-recovery:chain:'||json_extract(m.json,'$') JOIN jobs j ON j.id=json_extract(c.json,'$.activeJobId') JOIN meta_cache f ON f.key='permanent-failure:'||j.channel_id||':'||j.product_id WHERE m.key='production-recovery:job:'||? AND j.id=? AND json_extract(c.json,'$.state')='failed' AND json_extract(c.json,'$.issue.jobId')=j.id AND j.state='FAILED' AND json_extract(f.json,'$.jobId')=j.id AND json_extract(f.json,'$.source')='production'").get(jobId,jobId);
}
export function issueHistory(store:ContentStore,raw:unknown):IssueHistoryPage {
 const q=historyQuery.parse(raw),cursor=q.cursor?z.object({day:z.string(),category:z.string(),search:z.string(),stamp:z.number().finite(),id:z.string().max(256)}).strict().parse(JSON.parse(Buffer.from(q.cursor,'base64url').toString())):null;
 if(cursor&&(cursor.day!==q.day||cursor.category!==q.category||cursor.search!==q.search))throw Error('History cursor filter conflict');
 const sql=`WITH records AS (
 SELECT 'android:'||id id,'android' category,json_extract(json,'$.at') at,'โทรศัพท์หรือคิวอัปโหลด' title,json_extract(json,'$.message') reason,json json,'acknowledged' outcome
 FROM android_notices WHERE json_extract(json,'$.kind')='action' AND json_extract(json,'$.acknowledged')=1
 UNION ALL SELECT 'job:'||json_extract(c.json,'$.issue.jobId'),'content',json_extract(c.json,'$.issue.at'),json_extract(c.json,'$.issue.productTitle')||' · '||json_extract(c.json,'$.issue.channelName'),json_extract(c.json,'$.issue.reason'),json_set(json_extract(c.json,'$.issue'),'$.resolvedAt',coalesce(json_extract(c.json,'$.issue.resolvedAt'),(SELECT json_extract(f.json,'$.at') FROM jobs j JOIN meta_cache f ON f.key='permanent-failure:'||j.channel_id||':'||j.product_id WHERE j.id=json_extract(c.json,'$.issue.jobId')),json_extract(c.json,'$.issue.at'))),'closed'
 FROM meta_cache c WHERE c.key>='production-recovery:chain:' AND c.key<'production-recovery:chain;' AND (${closedFailedIssueSql('c')})
 UNION ALL SELECT 'job:'||j.id,'content',${closedHeldAtSql('j')},json_extract(j.json,'$.product.title')||' · '||json_extract(j.json,'$.channel.name'),json_extract(j.json,'$.error'),json_object('jobId',j.id,'at',${closedHeldAtSql('j')},'resolvedAt',${closedHeldAtSql('j')},'batchDate',(SELECT json_extract(b.json,'$.localDate') FROM batches b WHERE b.id=j.batch_id),'channelName',json_extract(j.json,'$.channel.name'),'productId',j.product_id,'closure',CASE WHEN j.state='FAILED' THEN 'operator' ELSE 'rollover' END),'closed'
 FROM meta_cache c CROSS JOIN jobs j ON j.id=json_extract(c.json,'$.activeJobId') WHERE c.key>='production-recovery:chain:' AND c.key<'production-recovery:chain;' AND c.key='production-recovery:chain:'||(SELECT json_extract(m.json,'$') FROM meta_cache m WHERE m.key='production-recovery:job:'||j.id) AND json_extract(c.json,'$.state')='cancelled' AND json_extract(c.json,'$.holdReason') IS NOT NULL AND ${closedHeldJobSql('j')}
 ), dated AS (SELECT *,coalesce(julianday(at),0) stamp FROM records)
 SELECT * FROM dated WHERE (?='all' OR date(at,'+7 hours')=?) AND (?='all' OR category=?) AND instr(lower(coalesce(title,'')||' '||coalesce(reason,'')||' '||json),lower(?))>0
 AND (? IS NULL OR stamp<? OR (stamp=? AND id<?)) ORDER BY stamp DESC,id DESC LIMIT ?`;
 const rows=store.db.prepare(sql).all(q.day,q.day,q.category,q.category,q.search,cursor?.stamp??null,cursor?.stamp??0,cursor?.stamp??0,cursor?.id??'',q.limit+1) as {id:string;category:string;at:string|null;title:string;reason:string;json:string;outcome:IssueHistoryItem['outcome'];stamp:number}[];
 const page=rows.slice(0,q.limit),last=page.at(-1);
 return {items:page.map(r=>{const d=JSON.parse(r.json);return {id:r.id,title:r.title,reason:r.reason,href:r.category==='content'?'#production/job/'+encodeURIComponent(d.jobId):'#devices',outcome:r.outcome,closedAt:r.outcome==='closed'?d.resolvedAt:null,...(d.closure?{closure:d.closure}:{}),...(r.at||d.closure?{production:{...(r.at?{at:r.at}:{}),...(r.category==='content'?{batchDate:d.batchDate,productId:d.productId,deviceId:d.deviceId,accountId:d.accountId,channelName:d.channelName,retriesUsed:d.retriesUsed,maxRetries:d.maxRetries}:{})}}:{})};}),nextCursor:rows.length>q.limit&&last?Buffer.from(JSON.stringify({day:q.day,category:q.category,search:q.search,stamp:last.stamp,id:last.id})).toString('base64url'):null};
}

const hashCache=new Map<string,string>();
const hash=(key:string)=>{let v=hashCache.get(key);if(!v){if(hashCache.size>50000)hashCache.clear();v=createHash('sha256').update(key).digest('hex');hashCache.set(key,v);}return v;};
/** Read-only projection. Historical notices/receipts are retained, never acknowledged by a read. */
export function importantAndroidIssues(store:ContentStore):{notices:AndroidNotice[];issues:ActionableIssue[]} {
 const rows=<T>(sql:string)=>{try{return (store.db.prepare(sql).all() as {json:string}[]).map(r=>JSON.parse(r.json) as T);}catch{return [];}};
 const notices=rows<AndroidNotice>("SELECT json FROM android_notices WHERE json_extract(json,'$.kind')='action' AND coalesce(json_extract(json,'$.acknowledged'),0)=0");
 const queue=rows<QueueItem>("SELECT json FROM android_queue WHERE state IN ('BLOCKED','UNCERTAIN') OR (state IN ('SENT','VERIFIED') AND json_extract(json,'$.cleanup')='PENDING' AND json_extract(json,'$.error') IS NOT NULL)");
 const devices=rows<{name:string;serial:string;paused:boolean}>('SELECT json FROM android_devices');
 let operations:Array<Pick<AndroidOperation,'id'|'kind'|'state'|'serial'|'updatedAt'|'error'>>=[];
 try{operations=store.db.prepare("SELECT id,json_extract(json,'$.kind') kind,json_extract(json,'$.state') state,json_extract(json,'$.serial') serial,json_extract(json,'$.updatedAt') updatedAt,json_extract(json,'$.error') error FROM content_operations WHERE kind>='android-' AND kind<'android.' ORDER BY rowid DESC").all() as typeof operations;}catch{}
 const phones=rows<RecoveryPhone>("SELECT json FROM meta_cache WHERE key>='android-recovery:phone:' AND key<'android-recovery:phone;'");
 const represented=new Set<string>(),issues:ActionableIssue[]=[];
 for(const item of queue){
  const cleanup=['SENT','VERIFIED'].includes(item.state)&&item.cleanup==='PENDING'&&!!item.error;
  const device=devices.find(d=>d.serial===item.serial),uncertain=item.state==='UNCERTAIN';
  issues.push({id:'upload:'+item.packageId,title:uncertain?'ตรวจผลอัปโหลดเดิม':cleanup?'ลบสำเนาบนโทรศัพท์ไม่สำเร็จ':'อัปโหลดต้องตรวจสอบ',
   reason:item.error??(uncertain?'ยังยืนยันผลส่งไม่ได้ เปิดดูผลเดิมก่อนทำต่อ':'งานหยุดก่อนส่ง ตรวจโทรศัพท์และบัญชี'),
   href:'#library/clip/'+encodeURIComponent(item.packageId),priority:uncertain?'urgent':'action',actionLabel:uncertain?'ตรวจผลเดิม':'เปิดคลิป',
   nextAction:uncertain?'ตรวจผลเดิมบนโทรศัพท์ก่อน ห้ามส่งซ้ำ':cleanup?'ตรวจการลบสำเนา คลิปที่ส่งแล้วไม่ต้องอัปโหลดใหม่':'ตรวจสาเหตุและบัญชี ก่อนนำงานกลับเข้าคิว',
   production:{at:item.updatedAt,batchDate:item.localDate,productId:item.shopId+':'+item.itemId,deviceId:item.serial,deviceName:device?.name??null,accountId:item.accountId}});
 }
 const latestOperations=new Map<string,typeof operations[number]>();
 for(const phone of phones){
  if(phone.held)issues.push({id:'phone:hold:'+phone.serial,title:'พักโทรศัพท์และการผลิตอัตโนมัติ',reason:phone.reason??'อัปโหลดล้มเหลวติดต่อกันครบเกณฑ์',href:'#devices',priority:'urgent',actionLabel:'ตรวจโทรศัพท์ที่พัก',nextAction:'ตรวจสาเหตุบนโทรศัพท์ ก่อนปลดพักและเปิดการผลิตอีกครั้ง',...(phone.updatedAt?{production:{at:phone.updatedAt,deviceId:phone.serial,deviceName:devices.find(d=>d.serial===phone.serial)?.name??null}}:{})});
 }
 for(const op of operations){const key=op.serial+':'+op.kind;if(!latestOperations.has(key))latestOperations.set(key,op);}
 for(const op of latestOperations.values())if(op.state==='NEEDS_ACTION'){
  const device=devices.find(d=>d.serial===op.serial);
  // A queue incident already directs the operator to this same phone.
  if(issues.some(i=>i.production?.deviceId===op.serial))continue;
  issues.push({id:'phone:'+op.serial+':'+op.kind,title:'ตรวจโทรศัพท์ · '+(device?.name??op.serial),reason:op.error??'ตรวจบัญชีและหน้าจอบนโทรศัพท์',href:'#devices',priority:'action',actionLabel:'เปิดโทรศัพท์และช่อง',nextAction:'เปิดหน้าโปรไฟล์บัญชีบนโทรศัพท์ แล้วตรวจการเชื่อมต่ออีกครั้ง',production:{at:op.updatedAt,deviceId:op.serial,deviceName:device?.name??null}});
 }
 if(!notices.length)return {notices:[],issues};
 // All event IDs, including ones older than the UI history window. Revalidated and
 // cleanup-complete events describe history; they are never an outstanding action.
 try{for(const event of store.db.prepare('SELECT id FROM android_events').all() as {id:string}[])represented.add(hash(event.id));}catch{}
 try{for(const item of store.db.prepare('SELECT package_id FROM android_queue').all() as {package_id:string}[]){
  for(const prefix of ['post-','recovery-skip-','cleanup-','submission-cleanup-','handoff-'])represented.add(hash(prefix+item.package_id));
 }}catch{}
 for(const phone of phones)for(let revision=1;revision<=phone.revision;revision++)represented.add(hash('recovery-hold-'+phone.serial+'-'+revision));
 for(const op of operations)represented.add(hash('operation-'+op.id));
 const batchRows=store.db.prepare("SELECT json_extract(json,'$.localDate') localDate,json_extract(json,'$.dailySetId') dailySetId FROM batches").all() as {localDate:string;dailySetId?:string|null}[];
 const days=new Set(batchRows.map(b=>b.localDate)),sets=new Set(batchRows.flatMap(b=>b.dailySetId?[b.dailySetId]:[]));
 const representedDevices=devices.filter(device=>!device.paused||issues.some(i=>i.production?.deviceId===device.serial)),messages=new Set<string>();
 for(const n of notices){
  messages.add(n.message);
  // These are repeated scheduler admission diagnostics. The current Meta blocker
  // and real failed jobs are projected separately; stock shortage is ordinary waiting.
  const utcDay=n.at.slice(0,10),bkkDay=new Date(Date.parse(n.at)+7*3600000).toISOString().slice(0,10);
  if(n.message==='สินค้าเข้าเกณฑ์ไม่พอเติมสต็อก'){represented.add(hash('inventory-'+utcDay));represented.add(hash('inventory-'+bkkDay));}
  if(n.message===META_LIMIT_MESSAGE||n.message==='บัญชี Meta อยู่ใน quarantine: ตรวจและจัดการคำขอเดิมก่อนเตรียมหรือผลิต'){represented.add(hash('inventory-'+utcDay+'-'+n.message));represented.add(hash('inventory-'+bkkDay+'-'+n.message));}
 }
 if(messages.has('สินค้าเข้าเกณฑ์ไม่พอเติมสต็อก'))for(const day of days)represented.add(hash('inventory-'+day));
 for(const msg of [META_LIMIT_MESSAGE,'บัญชี Meta อยู่ใน quarantine: ตรวจและจัดการคำขอเดิมก่อนเตรียมหรือผลิต'])if(messages.has(msg)){
  for(const day of days)represented.add(hash('inventory-'+day+'-'+msg));
  for(const set of sets)represented.add(hash('production-'+set+'-'+msg));
 }
 for(const device of representedDevices)for(const msg of messages)represented.add(hash('device-'+device.serial+'-'+msg));
 return {notices:notices.filter(n=>!represented.has(n.id)),issues};
}
