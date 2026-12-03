import {captureCapacityChange} from '../analytics/capacity-history.js';
import {initializeJobIndexes,assignJobIndex} from './job-index.js';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Asset, Batch, Channel, ContentJob, ContentPackage, ContentSettings, ContentRun, MetaRequest } from './contracts.js';
import { configFor } from './creative-config.js';
import {initializeAnalyticsEvents,captureAnalyticsCache,captureReceivedVideo,captureGenerationRequest} from '../analytics/events.js';

export const PROMPT_BLOB_MIN_LEN = 2048;
const blobReadCache = new WeakMap<Database.Database, Map<string, string>>();
const blobStmts = new WeakMap<Database.Database, { get: Database.Statement<[string], { text: string }>; put: Database.Statement<[string, string, number, string]> }>();

function getBlobStmts(db: Database.Database) {
  let entry = blobStmts.get(db);
  if (!entry) {
    entry = {
      get: db.prepare('SELECT text FROM prompt_blobs WHERE sha256=?'),
      put: db.prepare('INSERT OR IGNORE INTO prompt_blobs(sha256,text,bytes,created_at) VALUES(?,?,?,?)'),
    };
    blobStmts.set(db, entry);
  }
  return entry;
}

function shouldBlobPromptKey(key: string, parentKey: string): boolean {
  return key === 'template' || key === 'videoPrompt' || key === 'prompt' || (key === 'text' && parentKey === 'productionPrompt');
}

function isBlobRef(value: unknown): value is { $promptBlob: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === '$promptBlob' && typeof (value as { $promptBlob: unknown }).$promptBlob === 'string' && /^[a-f0-9]{64}$/.test((value as { $promptBlob: string }).$promptBlob);
}

function dehydratePromptNode(node: unknown, key: string, parentKey: string, blobs: Map<string, string>): unknown {
  if (typeof node === 'string') {
    if (node.length >= PROMPT_BLOB_MIN_LEN && shouldBlobPromptKey(key, parentKey)) {
      const sha256 = createHash('sha256').update(node).digest('hex');
      blobs.set(sha256, node);
      return { $promptBlob: sha256 };
    }
    return node;
  }
  if (Array.isArray(node)) {
    let changed = false;
    const next = node.map(item => {
      const converted = dehydratePromptNode(item, '', parentKey, blobs);
      if (converted !== item) changed = true;
      return converted;
    });
    return changed ? next : node;
  }
  if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    let changed = false;
    let clone: Record<string, unknown> | undefined;
    for (const [childKey, childValue] of Object.entries(record)) {
      const converted = dehydratePromptNode(childValue, childKey, key, blobs);
      if (converted !== childValue) {
        if (!changed) {
          clone = { ...record };
          changed = true;
        }
        clone![childKey] = converted;
      }
    }
    return changed ? clone! : node;
  }
  return node;
}

function resolveBlobText(db: Database.Database, sha256: string): string {
  let cache = blobReadCache.get(db);
  if (!cache) {
    cache = new Map();
    blobReadCache.set(db, cache);
  }
  const hit = cache.get(sha256);
  if (hit !== undefined) {
    cache.delete(sha256);
    cache.set(sha256, hit);
    return hit;
  }
  const row = getBlobStmts(db).get.get(sha256);
  if (!row) throw new Error(`Missing prompt_blobs entry for sha256=${sha256}`);
  cache.set(sha256, row.text);
  if (cache.size > 256) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return row.text;
}

function hydratePromptNode(db: Database.Database, node: unknown): unknown {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = hydratePromptNode(db, node[i]);
    return node;
  }
  if (node && typeof node === 'object') {
    if (isBlobRef(node)) return resolveBlobText(db, node.$promptBlob);
    const record = node as Record<string, unknown>;
    for (const k of Object.keys(record)) record[k] = hydratePromptNode(db, record[k]);
    return record;
  }
  return node;
}

/** Replace oversized prompt fields with content-addressed `prompt_blobs` references losslessly. */
export function dehydratePromptJson(db: Database.Database, value: unknown): string {
  const blobs = new Map<string, string>();
  const converted = dehydratePromptNode(value, '', '', blobs);
  if (blobs.size > 0) {
    const { put } = getBlobStmts(db);
    const now = new Date().toISOString();
    const writeBlobs = () => {
      for (const [sha256, text] of blobs) put.run(sha256, text, Buffer.byteLength(text, 'utf8'), now);
    };
    if (db.inTransaction) writeBlobs();
    else db.transaction(writeBlobs)();
  }
  return JSON.stringify(converted);
}

/** Restore content-addressed `$promptBlob` references in parsed JSON payloads. */
export function hydratePromptJson<T>(db: Database.Database, rawJson: string): T {
  const parsed = JSON.parse(rawJson) as unknown;
  if (!rawJson.includes('"$promptBlob"')) return parsed as T;
  return hydratePromptNode(db, parsed) as T;
}

/** Read adapter only. Never migrate job snapshots or stored revision JSON in place. */
function channelDefaults(channel:Channel):Channel {
  const creative=configFor(channel);
  return {...channel,angle:channel.angle??'การแต่งตัวประจำวัน',duration:channel.duration===20?20:10,creative,imageFirst:true,audio:creative.voice!=='none'};
}

export function openContentDatabase(root: string): Database.Database {
  mkdirSync(join(root, 'state'), { recursive: true });
  const db = new Database(join(root, 'state', 'content.sqlite'));
  try {
  db.pragma('page_size = 16384');
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode=WAL'); db.pragma('synchronous=NORMAL'); db.pragma('foreign_keys=ON'); db.pragma('temp_store=MEMORY'); db.pragma('cache_size = -131072'); db.pragma('mmap_size = 268435456');
  db.exec(`CREATE TABLE IF NOT EXISTS content_settings (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS channel_revisions (id TEXT NOT NULL,revision INTEGER NOT NULL,json TEXT NOT NULL,PRIMARY KEY(id,revision));
    CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY,daily_set_id TEXT NOT NULL,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY,batch_id TEXT NOT NULL REFERENCES batches(id),channel_id TEXT NOT NULL,product_id TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,json TEXT NOT NULL,UNIQUE(batch_id,channel_id,product_id,revision));
    CREATE INDEX IF NOT EXISTS content_job_state ON jobs(state,batch_id);
    CREATE INDEX IF NOT EXISTS content_job_canonical_revision ON jobs(batch_id,json_extract(json,'$.channelId'),json_extract(json,'$.product.shopId'),json_extract(json,'$.product.itemId'),json_extract(json,'$.revision'));
    CREATE INDEX IF NOT EXISTS content_job_updated ON jobs(json_extract(json,'$.updatedAt'));
    CREATE INDEX IF NOT EXISTS content_job_video_asset ON jobs(json_extract(json,'$.videoAssetId'),id);
    CREATE INDEX IF NOT EXISTS content_job_conversation ON jobs(json_extract(json,'$.conversationUrl'));
    CREATE INDEX IF NOT EXISTS content_job_checkpoint_conversation ON jobs(json_extract(json,'$.checkpoint.conversationUrl'));
    CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS packages (id TEXT PRIMARY KEY,job_id TEXT NOT NULL UNIQUE,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY,type TEXT NOT NULL,package_id TEXT NOT NULL,json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY,operation TEXT NOT NULL,result_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta_requests (id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id),stage TEXT NOT NULL,status TEXT NOT NULL,json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS meta_request_state ON meta_requests(status);
    CREATE INDEX IF NOT EXISTS meta_request_job ON meta_requests(job_id);
    CREATE INDEX IF NOT EXISTS meta_request_conversation ON meta_requests(json_extract(json,'$.checkpoint.conversationUrl'));
    CREATE TABLE IF NOT EXISTS meta_cache (key TEXT PRIMARY KEY,json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS meta_cache_key_nocase ON meta_cache(key COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS content_runs (id TEXT PRIMARY KEY,batch_id TEXT NOT NULL REFERENCES batches(id),json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS plan_history (id TEXT PRIMARY KEY,job_id TEXT NOT NULL,json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_claims (daily_set_id TEXT NOT NULL,product_id TEXT NOT NULL,channel_id TEXT NOT NULL,job_id TEXT NOT NULL,PRIMARY KEY(daily_set_id,product_id,channel_id));
    CREATE TABLE IF NOT EXISTS publication_receipts (id TEXT PRIMARY KEY,package_id TEXT NOT NULL,kind TEXT NOT NULL,json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS publication_receipt_package_kind ON publication_receipts(package_id,kind);
    CREATE TABLE IF NOT EXISTS product_publications (identity TEXT PRIMARY KEY,package_id TEXT NOT NULL,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS prompt_blobs (sha256 TEXT PRIMARY KEY,text TEXT NOT NULL,bytes INTEGER NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS production_queue_claims_archive (id TEXT PRIMARY KEY,device_id TEXT NOT NULL,job_id TEXT NOT NULL,settled_at TEXT NOT NULL,json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS production_queue_claims_archive_settled ON production_queue_claims_archive(settled_at DESC);`);
  const readIndex="CREATE INDEX content_job_read_evidence ON jobs(id,channel_id,product_id,revision,json_extract(json,'$.videoAssetId'),json_extract(json,'$.technical.technicalPass'),json_extract(json,'$.technical.sha256'),json_extract(json,'$.channel.deviceId'),json_extract(json,'$.channel.publishingAccountId'),json_extract(json,'$.product.shopId'),json_extract(json,'$.product.itemId'))";
  const existing=db.prepare("SELECT sql FROM sqlite_schema WHERE name='content_job_read_evidence'").get() as {sql:string}|undefined;
  if(existing&&existing.sql!==readIndex)throw Error('Content read evidence index definition mismatch');
  if(!existing)db.exec(readIndex);
  // Without statistics SQLite prefers the primary key and re-reads each large frozen plan.
  if(!existing||!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sqlite_stat1'").get()||!db.prepare("SELECT 1 FROM sqlite_stat1 WHERE idx='content_job_read_evidence'").get())db.exec('ANALYZE content_job_read_evidence');
  if(!db.prepare("SELECT 1 FROM sqlite_stat1 WHERE idx='content_job_canonical_revision'").get())db.exec('ANALYZE content_job_canonical_revision');
  if(!db.prepare("SELECT 1 FROM sqlite_stat1 WHERE idx='content_job_video_asset'").get())db.exec('ANALYZE content_job_video_asset');
  const projections:[string,string][]=[
    ['content_job_library_projection',"CREATE INDEX content_job_library_projection ON jobs(id,batch_id,channel_id,product_id,revision,state,json_extract(json,'$.product.shopId'),json_extract(json,'$.product.itemId'),json_extract(json,'$.product.rank'),json_extract(json,'$.product.title'),json_extract(json,'$.product.productAssetId'),json_extract(json,'$.product.imageUrl'),json_extract(json,'$.product.productUrl'),json_extract(json,'$.product.observationId'),json_extract(json,'$.product.dailyItemId'),json_extract(json,'$.product.claims'),json_extract(json,'$.channel.name'),json_extract(json,'$.channel.revision'),json_extract(json,'$.channel.publishingAccountId'),json_extract(json,'$.channel.deviceId'),json_extract(json,'$.error'),json_extract(json,'$.videoAssetId'),json_extract(json,'$.sceneAssetId'),json_extract(json,'$.technical.technicalPass'),json_extract(json,'$.technical.sha256'),json_extract(json,'$.studio.presetId'),json_extract(json,'$.studio.templateRevision'),json_extract(json,'$.studio.videoReceivedAt'),json_extract(json,'$.studio.videoRequestId'),json_extract(json,'$.studio.sourceRoundId'),json_extract(json,'$.studio.caption.text'),json_extract(json,'$.studio.caption.revision'),json_extract(json,'$.studio.caption.status'),json_extract(json,'$.studio.captionPolicy'),json_extract(json,'$.studio.conflict'),json_extract(json,'$.studio') IS NOT NULL,json_extract(json,'$.plan.caption'),json_extract(json,'$.createdAt'),json_extract(json,'$.updatedAt'),json_extract(json,'$.stage'),json_extract(json,'$.runId'),json_extract(json,'$.submissions'),json_extract(json,'$.operationId'),json_extract(json,'$.checkpoint.conversationUrl'),json_extract(json,'$.checkpoint.sendAttempted'),json_extract(json,'$.checkpoint.downloadedPath') IS NOT NULL,json_extract(json,'$.checkpoint.textPath') IS NOT NULL,json_extract(json,'$.checkpoint.completedInvalid'),json_extract(json,'$.checkpoint') IS NOT NULL)"],
    ['content_job_overview',"CREATE INDEX content_job_overview ON jobs(batch_id,channel_id,product_id,revision,id,state,json_extract(json,'$.videoAssetId'),json_extract(json,'$.technical.technicalPass'),json_extract(json,'$.technical.sha256'),json_extract(json,'$.studio.videoReceivedAt'),json_extract(json,'$.channel.publishingAccountId'),json_extract(json,'$.updatedAt'),json_extract(json,'$.operationId'),json_extract(json,'$.runId'),json_extract(json,'$.error'),json_extract(json,'$.stage'),json_extract(json,'$.submissions'),json_extract(json,'$.checkpoint.sendAttempted'),json_extract(json,'$.checkpoint') IS NOT NULL)"],
    ['content_job_product',"CREATE INDEX content_job_product ON jobs(product_id,batch_id,channel_id,revision,id,state)"],
    ['meta_request_projection',"CREATE INDEX meta_request_projection ON meta_requests(id,job_id,stage,status,json_extract(json,'$.jobId'),json_extract(json,'$.updatedAt'),json_extract(json,'$.promptHash'),json_type(json,'$.checkpoint.conversationUrl'),json_extract(json,'$.checkpoint.conversationUrl'),json_extract(json,'$.recovery.exhausted'))"],
    ['meta_request_fence_projection',"CREATE INDEX meta_request_fence_projection ON meta_requests(json_extract(json,'$.recovery.scope'),job_id,status,json_extract(json,'$.recovery')) WHERE (status IN ('SUBMITTING','SUBMITTED','WAITING','DOWNLOADED') OR json_extract(json,'$.recovery.scope')='account') AND (json_extract(json,'$.recovery.scope')='account' OR json_extract(json,'$.checkpoint.blockedCode') IS NOT NULL OR json_extract(json,'$.checkpoint.inputConflict')=1)"],
    ['meta_cache_recovery_chain',"CREATE INDEX meta_cache_recovery_chain ON meta_cache(json_extract(json,'$.state'),json_extract(json,'$.sequence'),COALESCE(json_extract(json,'$.outcomeSequence'),json_extract(json,'$.sequence')),json_extract(json,'$.issue') IS NOT NULL,json_extract(json,'$.issue.resolvedAt')) WHERE key LIKE 'production-recovery:chain:%'"],
    ['content_asset_projection',"CREATE INDEX content_asset_projection ON assets(id,json_extract(json,'$.role'),json_extract(json,'$.mime'),json_extract(json,'$.jobId'),json_extract(json,'$.sha256'),json_extract(json,'$.path'),json_extract(json,'$.bytes'))"],
    ['publication_receipt_account_product',"CREATE INDEX publication_receipt_account_product ON publication_receipts(kind,json_extract(CASE WHEN json_valid(json) THEN json END,'$.accountId'),json_extract(CASE WHEN json_valid(json) THEN json END,'$.shopId'),json_extract(CASE WHEN json_valid(json) THEN json END,'$.itemId'),package_id)"],
    ['publication_receipt_daily_usage',"CREATE INDEX publication_receipt_daily_usage ON publication_receipts(kind,package_id,json_extract(CASE WHEN json_valid(json) THEN json END,'$.packageId'),json_extract(CASE WHEN json_valid(json) THEN json END,'$.accountId'),json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt'),json_extract(CASE WHEN json_valid(json) THEN json END,'$.verifiedAt'))"],
    ['content_package_ready_path',"CREATE INDEX content_package_ready_path ON packages(job_id,lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.video.file')),json_extract(json,'$.video.sha256'))"],
    ['content_package_projection',"CREATE INDEX content_package_projection ON packages(json_extract(json,'$.status'),job_id,id,json_extract(json,'$.channelId'),json_extract(json,'$.localDate'),json_extract(json,'$.release.at'),json_extract(json,'$.product.shopId'),json_extract(json,'$.product.itemId'),json_extract(json,'$.lineage.dailySetId'),json_extract(json,'$.revision'),json_extract(json,'$.jobId'),json_extract(json,'$.id'))"],
    ['content_asset_video_path',"CREATE INDEX content_asset_video_path ON assets(json_extract(json,'$.role'),lower(replace(json_extract(json,'$.path'),char(92),'/')),replace(json_extract(json,'$.path'),char(92),'/'),lower(json_extract(json,'$.path')),id)"],
    ['content_job_cover_asset',"CREATE INDEX content_job_cover_asset ON jobs(json_extract(json,'$.coverAssetId'),id)"],
    ['content_package_channel_product',"CREATE INDEX content_package_channel_product ON packages(json_extract(json,'$.channelId'),(json_extract(json,'$.product.shopId')||':'||json_extract(json,'$.product.itemId')),job_id,id)"],
    ['publication_receipt_channel_product',"CREATE INDEX publication_receipt_channel_product ON publication_receipts(kind,json_extract(CASE WHEN json_valid(json) THEN json END,'$.channelId'),json_extract(CASE WHEN json_valid(json) THEN json END,'$.shopId'),json_extract(CASE WHEN json_valid(json) THEN json END,'$.itemId'),package_id)"],
    ['content_job_downloaded_path',"CREATE INDEX content_job_downloaded_path ON jobs(lower(replace(json_extract(json,'$.checkpoint.downloadedPath'),char(92),'/')))"],
    ['content_package_video_path_lookup',"CREATE INDEX content_package_video_path_lookup ON packages(lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.video.file')),job_id)"],
    ['content_package_cover_path_lookup',"CREATE INDEX content_package_cover_path_lookup ON packages(lower(json_extract(json,'$.channelId')||'/'||json_extract(json,'$.localDate')||'/ready/'||id||'/'||json_extract(json,'$.cover.file')),job_id)"],
    ['publication_receipt_sent_day',"CREATE INDEX publication_receipt_sent_day ON publication_receipts(kind,json_extract(CASE WHEN json_valid(json) THEN json END,'$.sentAt'),package_id)"],
    ['publication_receipt_verified_day',"CREATE INDEX publication_receipt_verified_day ON publication_receipts(kind,json_extract(CASE WHEN json_valid(json) THEN json END,'$.verifiedAt'),package_id)"],
  ];
  for(const [name,sql] of projections){
    const current=db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(name) as {sql:string}|undefined;
    if(!current||current.sql!==sql){db.exec(`DROP INDEX IF EXISTS ${name}; ${sql}; ANALYZE ${name}`);}
  }
  initializeAnalyticsEvents(db);
  if(!db.prepare("SELECT 1 FROM sqlite_stat1 WHERE idx='analytics_event_time'").get())db.exec('ANALYZE analytics_event_time');
  initializeJobIndexes(db);
  if(Number(db.pragma('user_version',{simple:true}))<3)db.pragma('user_version=3');
  return db;
  } catch(error) {db.close();throw error;}
}
export class ContentStore {
  constructor(readonly db: Database.Database) {}
  private one<T>(sql: string, ...values: (string | number)[]): T | undefined { const row = this.db.prepare(sql).get(...values) as {json:string} | undefined; return row ? hydratePromptJson<T>(this.db, row.json) : undefined; }
  private many<T>(sql: string, ...values: string[]): T[] { return (this.db.prepare(sql).all(...values) as {json:string}[]).map(row => hydratePromptJson<T>(this.db, row.json)); }
  channels(): Channel[] { return this.many<Channel>('SELECT json FROM channels ORDER BY id').map(channelDefaults); }
  channel(id: string): Channel | undefined { const channel=this.one<Channel>('SELECT json FROM channels WHERE id=?',id);return channel?channelDefaults(channel):undefined; }
  channelHistory(id: string): Channel[] { return this.many('SELECT json FROM channel_revisions WHERE id=? ORDER BY revision DESC',id); }
  putChannel(channel: Channel): void { this.db.transaction(() => { const payload = dehydratePromptJson(this.db, channel); this.db.prepare('INSERT INTO channel_revisions VALUES(?,?,?)').run(channel.id,channel.revision,payload); this.db.prepare('INSERT INTO channels VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,json=excluded.json').run(channel.id,channel.revision,payload); captureCapacityChange(this.db,'channel'); })(); }
  settings(): ContentSettings | undefined { return this.one('SELECT json FROM content_settings WHERE id=1'); }
  putSettings(value: ContentSettings): void { this.db.prepare('INSERT INTO content_settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(JSON.stringify(value)); }
  batches(): Batch[] { return this.many('SELECT json FROM batches ORDER BY rowid DESC LIMIT 60'); }
  allBatches(): Batch[] { return this.many('SELECT json FROM batches ORDER BY rowid'); }
  batch(id: string): Batch | undefined { const b = this.one<Batch>('SELECT json FROM batches WHERE id=?',id); return b ? {...b,jobs:this.jobs(id)} : undefined; }
  byDailySet(id: string): Batch | undefined { const b = this.one<Batch>("SELECT json FROM batches WHERE daily_set_id=? AND COALESCE(json_extract(json,'$.purpose'),'daily')<>'rollover' ORDER BY rowid DESC LIMIT 1",id); return b ? this.batch(b.id) : undefined; }
  putBatch(b: Batch): void { this.db.prepare('INSERT INTO batches VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(b.id,b.dailySetId,JSON.stringify({...b,jobs:[]})); }
  jobs(batchId: string): ContentJob[] { return this.many('SELECT json FROM jobs WHERE rowid IN (SELECT rowid FROM jobs WHERE batch_id=?) ORDER BY rowid',batchId); }
  job(id: string): ContentJob | undefined { return this.one('SELECT json FROM jobs WHERE id=?',id); }
  putJob(j: ContentJob): void {
    this.db.transaction(()=>{
      if(j.studio&&!this.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(j.id))assignJobIndex(this.db,j.id);
      const prior=j.videoAssetId&&j.studio?.videoReceivedAt?this.db.prepare("SELECT json_extract(json,'$.videoAssetId') asset FROM jobs WHERE id=?").get(j.id) as {asset:string|null}|undefined:undefined;
      this.db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,state=excluded.state,json=excluded.json').run(j.id,j.batchId,j.channelId,`${j.product.shopId}:${j.product.itemId}`,j.revision,j.state,dehydratePromptJson(this.db,j));
      if(j.videoAssetId&&j.studio?.videoReceivedAt&&prior?.asset!==j.videoAssetId)captureReceivedVideo(this.db,j);
    })();
  }
  asset(id: string): Asset | undefined { return this.one('SELECT json FROM assets WHERE id=?',id); }
  putAsset(a: Asset): void { this.db.prepare('INSERT INTO assets VALUES(?,?)').run(a.id,JSON.stringify(a)); }
  packages(): ContentPackage[] { return this.many('SELECT json FROM packages ORDER BY rowid DESC'); }
  package(id: string): ContentPackage | undefined { return this.one('SELECT json FROM packages WHERE id=?',id); }
  packageByJob(jobId: string): ContentPackage | undefined { return this.one('SELECT json FROM packages WHERE job_id=?',jobId); }
  putPackage(p: ContentPackage): void { this.db.prepare('INSERT INTO packages VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(p.id,p.jobId,JSON.stringify(p)); }
  runs(batchId?:string):ContentRun[] {return batchId?this.many('SELECT json FROM content_runs WHERE batch_id=? ORDER BY rowid',batchId):this.many('SELECT json FROM content_runs ORDER BY rowid');}
  run(id:string):ContentRun|undefined {return this.one('SELECT json FROM content_runs WHERE id=?',id);}
  putRun(run:ContentRun):void {this.db.prepare('INSERT INTO content_runs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(run.id,run.batchId,JSON.stringify(run));}
  request(id:string):MetaRequest|undefined {return this.one('SELECT json FROM meta_requests WHERE id=?',id);}
  requests():MetaRequest[] {return this.many('SELECT json FROM meta_requests ORDER BY rowid');}
  requestPeers(jobId:string):{promptHash:string;conversationUrl:string|null}[] {
    return this.db.prepare("SELECT json_extract(json,'$.promptHash') promptHash,CASE WHEN json_type(json,'$.checkpoint.conversationUrl')='text' THEN json_extract(json,'$.checkpoint.conversationUrl') END conversationUrl FROM meta_requests INDEXED BY meta_request_projection WHERE json_extract(json,'$.jobId') IS NOT ? ORDER BY rowid").all(jobId) as {promptHash:string;conversationUrl:string|null}[];
  }
  putRequest(r:MetaRequest):void {this.db.transaction(()=>{const before=this.request(r.id);this.db.prepare('INSERT INTO meta_requests VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,json=excluded.json').run(r.id,r.jobId,r.stage,r.status,dehydratePromptJson(this.db,r));captureGenerationRequest(this.db,before,r);})();}
  cached<T>(key:string):T|undefined{return this.one('SELECT json FROM meta_cache WHERE key=?',key);}
  cache(key:string,value:unknown):void{
    const serialized=dehydratePromptJson(this.db,value);
    if(!/^(production-recovery:|android-recovery:)/.test(key)){this.db.prepare('INSERT INTO meta_cache VALUES(?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json').run(key,serialized);return;}
    this.db.transaction(()=>{const before=this.cached<unknown>(key);this.db.prepare('INSERT INTO meta_cache VALUES(?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json').run(key,serialized);captureAnalyticsCache(this.db,key,before,value);})();
  }
}
