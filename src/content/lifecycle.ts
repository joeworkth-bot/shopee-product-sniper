import {captureChannelPause} from '../analytics/events.js';
import {captureCapacityChange} from '../analytics/capacity-history.js';
import type {ContentStore} from './database.js';
import {identifier} from './contracts.js';
export type ChannelLifecycle='DRAFT'|'ACTIVE'|'PAUSED'|'ARCHIVED';
export interface ChannelControl {channelId:string;revision:number;state:ChannelLifecycle;updatedAt:string}
const initialized=new WeakSet<object>();
export function ensureLifecycle(store:ContentStore):void {
 if(initialized.has(store.db))return;
 store.db.exec(`CREATE TABLE IF NOT EXISTS channel_controls(channel_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS library_tombstones(job_id TEXT PRIMARY KEY,json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS content_operations(id TEXT PRIMARY KEY,kind TEXT NOT NULL,json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS content_operation_summary ON content_operations(kind,id,json_extract(json,'$.kind'),json_extract(json,'$.state'),json_extract(json,'$.serial'),json_extract(json,'$.updatedAt'),json_extract(json,'$.error'));`);
 store.db.exec('CREATE TABLE IF NOT EXISTS channel_control_revisions(channel_id TEXT NOT NULL,revision INTEGER NOT NULL,json TEXT NOT NULL,PRIMARY KEY(channel_id,revision));');
   // A caller-visible rollback can revert these DDL statements. Only cache the
  // initialization once it is committed outside a running transaction.
  if(!store.db.inTransaction)initialized.add(store.db);
}
export function channelControl(store:ContentStore,id:string):ChannelControl {
 ensureLifecycle(store);const row=store.db.prepare('SELECT json FROM channel_controls WHERE channel_id=?').get(id) as {json:string}|undefined;
 if(row)return JSON.parse(row.json) as ChannelControl;
 const c=store.channel(id);if(!c)throw Error('Channel missing');
 return {channelId:id,revision:0,state:c.deviceId&&c.publishingAccountId?'ACTIVE':'DRAFT',updatedAt:c.updatedAt};
}
export function setChannelControl(store:ContentStore,id:string,revision:number,state:ChannelLifecycle,actor:'human'|'unknown'='unknown'):ChannelControl {
 identifier.parse(id);return store.db.transaction(()=>{const old=channelControl(store,id);if(old.revision!==revision)throw Error('Channel lifecycle revision conflict');
 const next={channelId:id,revision:revision+1,state,updatedAt:new Date().toISOString()};
 store.db.prepare('INSERT INTO channel_controls VALUES(?,?,?) ON CONFLICT(channel_id) DO UPDATE SET revision=excluded.revision,json=excluded.json').run(id,next.revision,JSON.stringify(next));store.db.prepare('INSERT INTO channel_control_revisions VALUES(?,?,?)').run(id,next.revision,JSON.stringify(next));if((old.state==='ACTIVE'&&state==='PAUSED')||(old.state==='PAUSED'&&state!=='PAUSED')){const channel=store.channel(id)!;captureChannelPause(store.db,id,'lifecycle',state==='PAUSED',{serial:channel.deviceId??null,accountId:channel.publishingAccountId??null},actor);}if(state==='ARCHIVED'){const channel=store.channel(id)!;captureChannelPause(store.db,id,'binding',false,{serial:channel.deviceId??null,accountId:channel.publishingAccountId??null},actor);}captureCapacityChange(store.db,'lifecycle');return next;
 }).immediate();
}
export function managedChannels(store:ContentStore):boolean {ensureLifecycle(store);return !!store.db.prepare('SELECT 1 FROM channel_controls LIMIT 1').get();}
export function productionChannels(store:ContentStore){return store.channels().filter(c=>!managedChannels(store)||channelControl(store,c.id).state==='ACTIVE');}
export function libraryCleared(store:ContentStore,id:string):boolean {ensureLifecycle(store);return !!store.db.prepare('SELECT 1 FROM library_tombstones WHERE job_id=?').get(id);}
