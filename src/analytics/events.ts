import {createHash,randomUUID} from 'node:crypto';
import {releasedProductionJobSql} from '../content/production-status.js';
import type {SqliteDatabase} from '../storage/database.js';
import type {ContentJob,MetaRequest} from '../content/contracts.js';
import type {PublicationReceipt,SubmissionReceipt} from '../content/delivery.js';
import type {QueueItem} from '../android/contracts.js';

export interface EventIdentity {channelId?:string|null;serial?:string|null;accountId?:string|null;productId?:string|null;actor?:'automatic'|'human'|'unknown';number?:number;stage?:string;result?:string;promptHash?:string|null;bytes?:number;incidentId?:string;causeCode?:string;requestId?:string|null;invocationId?:string;confirmedAt?:string}
const known=new WeakSet<SqliteDatabase>();
export function initializeAnalyticsEvents(db:SqliteDatabase):void {
  db.transaction(()=>{
    db.exec(`CREATE TABLE IF NOT EXISTS analytics_capacity_history(sequence INTEGER PRIMARY KEY AUTOINCREMENT,effective_at TEXT NOT NULL,recorded_at TEXT NOT NULL,reason TEXT NOT NULL,clock_regressed INTEGER NOT NULL,json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS analytics_capacity_time ON analytics_capacity_history(effective_at,recorded_at);
      CREATE TRIGGER IF NOT EXISTS analytics_capacity_no_update BEFORE UPDATE ON analytics_capacity_history BEGIN SELECT RAISE(ABORT,'Analytics capacity history is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS analytics_capacity_no_delete BEFORE DELETE ON analytics_capacity_history BEGIN SELECT RAISE(ABORT,'Analytics capacity history is immutable'); END;
      CREATE TABLE IF NOT EXISTS analytics_capture(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,started_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS analytics_events(id TEXT PRIMARY KEY,kind TEXT NOT NULL,at TEXT NOT NULL,recorded_at TEXT NOT NULL,scope TEXT NOT NULL,cycle_id TEXT,entity_id TEXT NOT NULL,json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS analytics_event_time ON analytics_events(at,kind);
      CREATE INDEX IF NOT EXISTS analytics_event_cycle ON analytics_events(scope,cycle_id,kind);
      CREATE INDEX IF NOT EXISTS analytics_event_entity ON analytics_events(kind,entity_id);
      CREATE TABLE IF NOT EXISTS analytics_source_revisions(family TEXT PRIMARY KEY,revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO analytics_source_revisions VALUES('submissions',0),('cycles',0);
      CREATE TRIGGER IF NOT EXISTS analytics_submitted_insert AFTER INSERT ON publication_receipts BEGIN UPDATE analytics_source_revisions SET revision=revision+1 WHERE family='submissions'; END;
      CREATE TRIGGER IF NOT EXISTS analytics_submitted_update AFTER UPDATE ON publication_receipts BEGIN UPDATE analytics_source_revisions SET revision=revision+1 WHERE family='submissions'; END;
      CREATE TRIGGER IF NOT EXISTS analytics_submitted_delete AFTER DELETE ON publication_receipts BEGIN UPDATE analytics_source_revisions SET revision=revision+1 WHERE family='submissions'; END;
      CREATE TRIGGER IF NOT EXISTS analytics_cycle_insert AFTER INSERT ON analytics_events WHEN NEW.scope IN ('production','upload') BEGIN UPDATE analytics_source_revisions SET revision=revision+1 WHERE family='cycles'; END;
      CREATE TABLE IF NOT EXISTS analytics_health_samples(id TEXT PRIMARY KEY,at TEXT NOT NULL,json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS analytics_storage_samples(id TEXT PRIMARY KEY,at TEXT NOT NULL,json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS analytics_storage_current(id INTEGER PRIMARY KEY CHECK(id=1),at TEXT NOT NULL,json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS analytics_upload_cycles(package_id TEXT PRIMARY KEY,cycle_id TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS analytics_event_no_update BEFORE UPDATE ON analytics_events BEGIN SELECT RAISE(ABORT,'Analytics events are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS analytics_event_no_delete BEFORE DELETE ON analytics_events BEGIN SELECT RAISE(ABORT,'Analytics events are immutable'); END;`);
    db.prepare('INSERT OR IGNORE INTO analytics_capture VALUES(1,1,?)').run(new Date().toISOString());
  })();
  known.add(db);
}
function available(db:SqliteDatabase):boolean {
  if(known.has(db))return true;
  if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='analytics_capture'").get()){known.add(db);return true;}
  return false;
}
export function appendAnalyticsEvent(db:SqliteDatabase,key:string,kind:string,scope:'production'|'upload'|'storage'|'runtime'|'channel',cycleId:string|null,entityId:string,data:EventIdentity={},at=new Date().toISOString()):void {
  if(!available(db))return;
  const id=createHash('sha256').update(kind+':'+key).digest('hex');
  db.prepare('INSERT OR IGNORE INTO analytics_events VALUES(?,?,?,?,?,?,?,?)').run(id,kind,at,new Date().toISOString(),scope,cycleId,entityId,JSON.stringify(data));
}
function object(value:unknown):Record<string,unknown>{return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};}
const text=(value:unknown):string|null=>typeof value==='string'?value:null;
function productionIdentity(db:SqliteDatabase,jobId:string):EventIdentity {
  const row=db.prepare("SELECT json_extract(json,'$.channelId') channelId,json_extract(json,'$.channel.deviceId') serial,json_extract(json,'$.channel.publishingAccountId') accountId,json_extract(json,'$.studio.promptHash') promptHash,product_id productId FROM jobs WHERE id=?").get(jobId) as EventIdentity|undefined;
  return row?{channelId:row.channelId??null,serial:row.serial??null,accountId:row.accountId??null,productId:row.productId??null,promptHash:row.promptHash??null,actor:'automatic'}:{actor:'unknown'};
}
const causeCodes=new Set(['production-video','production-caption','production-release','production-preparation','upload-import-empty','upload-import-pending','upload-session-transport','upload-account-entry','upload-media-transfer','upload-compose','upload-product-attachment','upload-pre-post','upload-screen-recovery']);
const safeCause=(value:unknown)=>typeof value==='string'&&causeCodes.has(value)?value:'unknown';
function openIncident(db:SqliteDatabase,scope:'production'|'upload',incidentId:string,cycle:string|null,entity:string,cause:string,identity:EventIdentity,at:string):void {
 appendAnalyticsEvent(db,incidentId,scope+'.incident_opened',scope,cycle,entity,{...identity,incidentId,causeCode:safeCause(cause)},at);
}
function closeIncident(db:SqliteDatabase,scope:'production'|'upload',incidentId:string,result:string,at:string):void {
 const openId=createHash('sha256').update(scope+'.incident_opened:'+incidentId).digest('hex');
 const row=db.prepare("SELECT cycle_id,entity_id,json FROM analytics_events WHERE id=?").get(openId) as {cycle_id:string|null;entity_id:string;json:string}|undefined;
 if(!row)return;const data=JSON.parse(row.json) as EventIdentity;
 appendAnalyticsEvent(db,incidentId,scope+'.incident_closed',scope,row.cycle_id,row.entity_id,{...data,result},at);
}
/** Called after a cache write, inside its transaction. Only known semantic transitions are captured. */
export function captureAnalyticsCache(db:SqliteDatabase,key:string,before:unknown,after:unknown):void {
  if(!/^(production-recovery:|android-recovery:)/.test(key)||!available(db))return;
  const old=object(before),next=object(after),now=new Date().toISOString();
  if(key.startsWith('production-recovery:chain:')){
    const id=text(next.id),job=text(next.activeJobId);if(!id||!job)return;
    const identity=productionIdentity(db,job),emit=(suffix:string,kind:string,data:EventIdentity={},at=now)=>appendAnalyticsEvent(db,id+':'+suffix,'production.'+kind,'production',id,job,{...identity,...data},at);
    if(!text(old.id))emit('admitted','admitted',{result:'requests-v1'},text(next.createdAt)??now);
    const issue=object(next.issue),oldIssue=object(old.issue),issueId=text(issue.id);
    if(issueId&&issueId!==text(oldIssue.id))openIncident(db,'production',issueId,id,job,'production-'+String(issue.kind),identity,text(issue.at)??now);
    if(issueId&&text(issue.resolvedAt)&&!text(oldIssue.resolvedAt))closeIncident(db,'production',issueId,'requeued',text(issue.resolvedAt)!);

    const prior=object(old.reservation),reservation=object(next.reservation);
    if(text(reservation.commandId)&&reservation.commandId!==prior.commandId)emit(String(reservation.commandId),'retry_reserved',{number:Number(reservation.number),stage:text(reservation.kind)??'unknown'},text(reservation.at)??now);
    if(reservation.state==='activated'&&(prior.state!=='activated'||prior.commandId!==reservation.commandId))emit(String(reservation.commandId),'retry_activated',{number:Number(reservation.number),stage:text(reservation.kind)??'unknown'});
    if(next.state!==old.state&&['succeeded','failed','cancelled'].includes(String(next.state))){
      const qualified=next.state!=='succeeded'||!!db.prepare(`SELECT 1 FROM jobs j WHERE j.id=? AND ${releasedProductionJobSql('j')}`).get(job);
      emit(String(next.state),qualified?String(next.state):'release_unqualified',{stage:text(object(next.issue).kind)??'unknown'});
    }
  }
  if(key==='production-recovery:state'){
    const previous=object(old.stop),stop=object(next.stop),id=text(stop.id);
    if(id&&id!==previous.id)appendAnalyticsEvent(db,id,'production.stop_requested','production',null,id,{actor:'automatic'},text(stop.at)??now);
    if(id&&stop.applied===true&&(previous.applied!==true||previous.id!==id))appendAnalyticsEvent(db,id,'production.stop_applied','production',null,id,{actor:'automatic'});
    if(text(previous.id)&&!id)appendAnalyticsEvent(db,String(previous.id),'production.stop_cleared','production',null,String(previous.id),{actor:'unknown'});
  }
  if(key.startsWith('android-recovery:attempt:')){
    const id=text(next.packageId);if(!id)return;
    const cycle=uploadCycle(db,id),identity:EventIdentity={serial:text(next.serial),number:Number(next.retries),stage:text(next.stage)??'unknown',actor:'automatic'};
    const item=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='android_queue'").get()?db.prepare("SELECT json_extract(json,'$.serial') serial,json_extract(json,'$.channelId') channelId,json_extract(json,'$.accountId') accountId,json_extract(json,'$.shopId')||':'||json_extract(json,'$.itemId') productId FROM android_queue WHERE package_id=?").get(id) as EventIdentity|undefined:undefined;
    const incidentId=(cycle??id+':unbound')+':recovery';
    if(!Number(old.retries??0)&&Number(next.retries)>0)openIncident(db,'upload',incidentId,cycle,id,safeCause(next.causeCode),{...identity,...item},text(next.updatedAt)??now);
    if(next.disposition!==old.disposition&&['complete','skipped'].includes(String(next.disposition)))closeIncident(db,'upload',incidentId,next.disposition==='complete'?'recovered':'skipped',text(next.updatedAt)??now);

    if(Number(next.retries)>Number(old.retries??0))appendAnalyticsEvent(db,id+':'+now+':'+next.retries,'upload.retry_reserved','upload',cycle,id,identity,text(next.updatedAt)??now);
    if(next.disposition!==old.disposition&&next.disposition==='skipped')appendAnalyticsEvent(db,id+':'+now,'upload.failed','upload',cycle,id,identity,text(next.updatedAt)??now);
    if(next.disposition!==old.disposition&&next.disposition==='manual')appendAnalyticsEvent(db,id+':'+now,'upload.help_needed','upload',cycle,id,identity,text(next.updatedAt)??now);
  }
  if(key.startsWith('android-recovery:history:')){
    const entity=text(next.packageId);if(entity&&!text(old.archivedAt)){
      const open=db.prepare("SELECT json_extract(a.json,'$.incidentId') incidentId FROM analytics_events a WHERE a.kind='upload.incident_opened' AND a.entity_id=? AND NOT EXISTS(SELECT 1 FROM analytics_events c WHERE c.kind='upload.incident_closed' AND json_extract(c.json,'$.incidentId')=json_extract(a.json,'$.incidentId')) ORDER BY a.rowid DESC LIMIT 1").get(entity) as {incidentId:string}|undefined;
      if(open)closeIncident(db,'upload',open.incidentId,'requeued',text(next.archivedAt)??now);
    }
  }
  if(key.startsWith('android-recovery:phone:')){
    const serial=text(next.serial);if(!serial)return;
    if(next.held===true&&old.held!==true)appendAnalyticsEvent(db,serial+':'+next.revision,'upload.hold_applied','upload',null,serial,{serial,actor:'automatic'},text(next.updatedAt)??now);
    if(old.held===true&&next.held===false){
      const open=db.prepare("SELECT entity_id,id FROM analytics_events WHERE kind='upload.hold_applied' AND entity_id=? ORDER BY rowid DESC LIMIT 1").get(serial) as {id:string}|undefined;
      if(open)appendAnalyticsEvent(db,open.id,'upload.hold_cleared','upload',null,serial,{serial,actor:'unknown'},text(next.updatedAt)??now);
    }
  }
}
export function productionInvocation(db:SqliteDatabase,job:ContentJob,resume:boolean):{id:string;cycle:string|null;identity:EventIdentity} {
  const id=randomUUID(),mapping=db.prepare("SELECT c.json FROM meta_cache m JOIN meta_cache c ON c.key='production-recovery:chain:'||json_extract(m.json,'$') WHERE m.key=?").get('production-recovery:job:'+job.id) as {json:string}|undefined;
  const chain=mapping?object(JSON.parse(mapping.json)):{},cycle=text(chain.id),identity:EventIdentity={...productionIdentity(db,job.id),stage:job.stage,requestId:job.operationId??null,invocationId:id};
  const reservation=object(chain.reservation);
  if(!resume&&cycle&&reservation.state==='activated'&&Number(chain.retriesUsed)>0)
    appendAnalyticsEvent(db,String(reservation.commandId),'production.retry_started','production',cycle,job.id,{...identity,number:Number(chain.retriesUsed),stage:text(reservation.kind)??job.stage});
  appendAnalyticsEvent(db,id,resume?'production.check_started':'production.request_started','production',cycle,job.id,identity);
  return {id,cycle,identity};
}
export function productionRetryWork(db:SqliteDatabase,job:ContentJob,kind:'preparation'|'release'):void {
  if(!available(db))return;
  const row=db.prepare("SELECT c.json FROM meta_cache m JOIN meta_cache c ON c.key='production-recovery:chain:'||json_extract(m.json,'$') WHERE m.key=?").get('production-recovery:job:'+job.id) as {json:string}|undefined;
  if(!row)return;const chain=object(JSON.parse(row.json)),reservation=object(chain.reservation),cycle=text(chain.id);
  if(cycle&&reservation.state==='activated'&&reservation.kind===kind)
    appendAnalyticsEvent(db,String(reservation.commandId),'production.retry_started','production',cycle,job.id,{...productionIdentity(db,job.id),number:Number(reservation.number),stage:kind});
}
export function completeProductionInvocation(db:SqliteDatabase,job:ContentJob,invocation:ReturnType<typeof productionInvocation>,resume:boolean,result:string):void {
  appendAnalyticsEvent(db,invocation.id,resume?'production.check_completed':'production.request_completed','production',invocation.cycle,job.id,{...invocation.identity,result:['downloaded','text','result','waiting','blocked','invalid','submission_cancelled'].includes(result)?result:'other'});
}
function uploadCycle(db:SqliteDatabase,id:string):string|null {
  if(!available(db))return null;
  return (db.prepare('SELECT cycle_id FROM analytics_upload_cycles WHERE package_id=?').get(id) as {cycle_id:string}|undefined)?.cycle_id??null;
}
export function beginUploadCycle(db:SqliteDatabase,item:QueueItem,manual=false,at=new Date().toISOString()):void {
  if(!available(db))return;
  const cycle=item.packageId+':'+(manual?at:'initial');
  db.prepare('INSERT INTO analytics_upload_cycles VALUES(?,?) ON CONFLICT(package_id) DO UPDATE SET cycle_id=excluded.cycle_id').run(item.packageId,cycle);
  appendAnalyticsEvent(db,cycle,'upload.admitted','upload',cycle,item.packageId,{channelId:item.channelId,serial:item.serial,accountId:item.accountId,productId:item.shopId+':'+item.itemId,actor:manual?'human':'automatic',result:'execution-v1'},at);
}
/** Called only by the existing known-unsent suppression transaction. */
export function cancelUploadCycle(db:SqliteDatabase,item:QueueItem,at:string):void {
 const cycle=uploadCycle(db,item.packageId);if(!cycle)return;
 if(db.prepare("SELECT 1 FROM analytics_events WHERE scope='upload' AND cycle_id=? AND kind IN ('upload.succeeded','upload.failed','upload.cancelled')").get(cycle))return;
 appendAnalyticsEvent(db,cycle,'upload.cancelled','upload',cycle,item.packageId,{serial:item.serial,channelId:item.channelId,accountId:item.accountId,productId:item.shopId+':'+item.itemId,actor:'human',result:'suppressed'},at);
}
export function captureUploadState(db:SqliteDatabase,item:QueueItem,proof:SubmissionReceipt|PublicationReceipt):void {
  const cycle=uploadCycle(db,item.packageId);if(!cycle)return;
  const submitted='sentAt' in proof,at=submitted?proof.sentAt:proof.verifiedAt;
  if(!Number.isFinite(Date.parse(at)))throw Error('Invalid Analytics receipt time');
  appendAnalyticsEvent(db,cycle,'upload.succeeded','upload',cycle,item.packageId,{serial:item.serial,channelId:item.channelId,accountId:item.accountId,productId:item.shopId+':'+item.itemId,result:submitted?'submitted':'published'},at);
}
/** Each actual account-entry pass, including safe recovery re-entry; never a queue refresh or receipt replay. */
export function uploadExecutionStarted(db:SqliteDatabase,item:QueueItem):void {
  const cycle=uploadCycle(db,item.packageId);if(!cycle)return;
  appendAnalyticsEvent(db,randomUUID(),'upload.execution_started','upload',cycle,item.packageId,{serial:item.serial,channelId:item.channelId,accountId:item.accountId,productId:item.shopId+':'+item.itemId,stage:'account-entry'});
}
export function uploadRetryInvocation(db:SqliteDatabase,item:QueueItem,number:number):void {
  const cycle=uploadCycle(db,item.packageId);
  appendAnalyticsEvent(db,(cycle??item.packageId)+':'+number,'upload.retry_started','upload',cycle,item.packageId,{serial:item.serial,channelId:item.channelId,accountId:item.accountId,productId:item.shopId+':'+item.itemId,number,actor:'automatic'});
}

/** New video assignment only; legacy job saves do not backfill missing receipt history. */
export function captureReceivedVideo(db:SqliteDatabase,job:ContentJob):void {
 if(!job.videoAssetId||!job.studio?.videoReceivedAt||!available(db))return;
 const asset=db.prepare("SELECT 1 FROM assets WHERE id=? AND json_extract(json,'$.jobId')=? AND json_extract(json,'$.role')='video'").get(job.videoAssetId,job.id);
 if(!asset)return;
 const mapping=db.prepare("SELECT json_extract(json,'$') id FROM meta_cache WHERE key=?").get('production-recovery:job:'+job.id) as {id:string}|undefined;
 appendAnalyticsEvent(db,job.videoAssetId,'production.video_received','production',mapping?.id??null,job.id,{...productionIdentity(db,job.id),result:'received'},job.studio.videoReceivedAt);
}

/** Runs in the request upsert transaction, before the worker callback can ACK. */
export function captureGenerationRequest(db:SqliteDatabase,before:MetaRequest|undefined,request:MetaRequest):void {
 if(!available(db))return;
 const cp=request.checkpoint,now=new Date().toISOString();
 if(!cp||cp.requestId!==request.id||cp.jobId!==request.jobId||cp.stage!==request.stage||typeof cp.prompt!=='string'||createHash('sha256').update(cp.prompt).digest('hex')!==request.promptHash)return;
 if(before&&(before.jobId!==request.jobId||before.stage!==request.stage||before.promptHash!==request.promptHash))return;
 const reservationId=createHash('sha256').update('production.request_reserved:'+request.id).digest('hex');
 if(!before&&request.status==='RESERVED'&&cp.sendAttempted===false){
  const mapping=db.prepare("SELECT c.json FROM meta_cache m JOIN meta_cache c ON c.key='production-recovery:chain:'||json_extract(m.json,'$') WHERE m.key=?").get('production-recovery:job:'+request.jobId) as {json:string}|undefined;
  const chain=mapping?object(JSON.parse(mapping.json)):{},cycle=text(chain.id);
  appendAnalyticsEvent(db,request.id,'production.request_reserved','production',cycle,request.jobId,{...productionIdentity(db,request.jobId),requestId:request.id,stage:request.stage},request.createdAt);
 }
 const row=db.prepare('SELECT cycle_id,entity_id,json FROM analytics_events WHERE id=?').get(reservationId) as {cycle_id:string|null;entity_id:string;json:string}|undefined;
 if(!row||row.entity_id!==request.jobId)return;
 const identity=JSON.parse(row.json) as EventIdentity;
 if(identity.stage!==request.stage||identity.requestId!==request.id)return;
 if(cp.sendAttempted===true)appendAnalyticsEvent(db,request.id,'production.request_attempted','production',row.cycle_id,request.jobId,identity,now);
 const seconds=cp.dispatchCompletedAt;
 if(cp.sendAttempted!==true||cp.identityBound!==true||typeof cp.conversationUrl!=='string'||!/^https:\/\/(www\.)?meta\.ai\/prompt\/[A-Za-z0-9_-]+\/?$/.test(cp.conversationUrl)||typeof seconds!=='number'||!Number.isFinite(seconds)||seconds<=0||seconds*1000>Date.parse(now)||seconds*1000<Date.parse(request.createdAt))return;
 const at=new Date(seconds*1000).toISOString();
 appendAnalyticsEvent(db,request.id,'production.request_submitted','production',row.cycle_id,request.jobId,{...identity,confirmedAt:now},at);
}


/** State transition writes belong to the source owner's transaction, never a reporting GET. */
export function captureAdmissionPause(db:SqliteDatabase,before:{enabled:boolean;productionEnabled:boolean;publishingEnabled:boolean},after:{enabled:boolean;productionEnabled:boolean;publishingEnabled:boolean},actor:'human'|'unknown'='unknown'):void {
 for(const [scope,key] of [['production','productionEnabled'],['upload','publishingEnabled']] as const){
  const was=before.enabled&&before[key],now=after.enabled&&after[key];if(was===now)continue;
  setAnalyticsPause(db,scope,'admission',!now,actor==='human'?'operator':'unknown');
 }
}
export function setAnalyticsPause(db:SqliteDatabase,scope:'production'|'upload'|'runtime',basis:'admission'|'runtime',paused:boolean,cause:'operator'|'maintenance'|'unknown',serial:string|null=null):void {
 if(!available(db))return;
 db.transaction(()=>{
  const entity=JSON.stringify([scope,basis,serial]),opened=db.prepare("SELECT o.id FROM analytics_events o WHERE o.kind='pause.opened' AND o.scope=? AND o.entity_id=? AND NOT EXISTS(SELECT 1 FROM analytics_events c WHERE c.kind='pause.closed' AND c.entity_id=o.id) ORDER BY o.rowid DESC LIMIT 1").get(scope,entity) as {id:string}|undefined;
  if(paused){if(opened)return;appendAnalyticsEvent(db,randomUUID(),'pause.opened',scope,null,entity,{actor:cause==='operator'?'human':'unknown',stage:basis,causeCode:cause,serial});}
  else if(opened)appendAnalyticsEvent(db,opened.id,'pause.closed',scope,null,opened.id,{stage:basis});
 })();
}


/** Channel/source identity closes the original opening even after target remapping. */
export function captureChannelPause(db:SqliteDatabase,channelId:string,source:'lifecycle'|'binding',paused:boolean,identity:{serial:string|null;accountId:string|null},actor:'human'|'unknown'='unknown'):void {
 if(!available(db))return;
 db.transaction(()=>{
  const entity=JSON.stringify(['channel','admission',channelId,source]),old=db.prepare("SELECT o.id FROM analytics_events o WHERE o.kind='pause.opened' AND o.scope='channel' AND o.entity_id=? AND NOT EXISTS(SELECT 1 FROM analytics_events c WHERE c.kind='pause.closed' AND c.entity_id=o.id) LIMIT 1").get(entity) as {id:string}|undefined;
  if(paused){if(old)return;appendAnalyticsEvent(db,randomUUID(),'pause.opened','channel',null,entity,{channelId,...identity,actor,stage:'admission',causeCode:actor==='human'?'operator':'unknown',result:source});}
  else if(old)appendAnalyticsEvent(db,old.id,'pause.closed','channel',null,old.id,{stage:'admission',result:source});
 })();
}
