import {randomUUID} from 'node:crypto';
import type {ContentStore} from './database.js';
export interface MetaAccountLimit {id:string;active:boolean;source:'detected'|'operator-reported';reason:string;seenAt:string;clearedAt:string|null;requestId:string|null;conversationUrl:string|null}
const key='meta-account-limit-v1';
export const META_LIMIT_MESSAGE='Meta AI ติด limit — พักคิวแล้ว กรุณาอัปเกรดแผนหรือรอโควตากลับมา คลิปที่ได้แล้วยังตรวจและดาวน์โหลดได้';
export function accountLimit(store:ContentStore):MetaAccountLimit|null{return store.cached<MetaAccountLimit>(key)??null;}
export function assertNoAccountLimit(store:ContentStore):void{if(accountLimit(store)?.active)throw new Error(META_LIMIT_MESSAGE);}
export function markAccountLimit(store:ContentStore,source:MetaAccountLimit['source'],requestId:string|null=null,conversationUrl:string|null=null):MetaAccountLimit{
 const previous=accountLimit(store);if(previous?.active)return previous;
 const notice:MetaAccountLimit={id:randomUUID(),active:true,source,reason:META_LIMIT_MESSAGE,seenAt:new Date().toISOString(),clearedAt:null,requestId,conversationUrl};
 store.db.transaction(()=>{store.cache(key,notice);for(const run of store.runs().filter(r=>['RUNNING','WAITING_RESULTS'].includes(r.state))){run.state='PAUSED';store.putRun(run);const batch=store.batch(run.batchId);if(batch){batch.state='PAUSED';store.putBatch(batch);}}})();return notice;
}
export function clearAccountLimit(store:ContentStore,expectedId:string):MetaAccountLimit{
 const notice=accountLimit(store);if(!notice||notice.id!==expectedId)throw new Error('สถานะแจ้งเตือนเปลี่ยนแล้ว กรุณาโหลดใหม่');
 const next={...notice,active:false,clearedAt:notice.clearedAt??new Date().toISOString()};store.cache(key,next);return next;
}
