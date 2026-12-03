import type {Daily,Job,Round,Store} from './api';
import {actionableIssues} from '../../src/core/workspace-summary';
export {actionableIssues};
import type {AndroidStatus} from './content/android-status';
import type {Channel,ContentSettings} from './content/api';
import type {dailyStatus} from '../../src/content/daily';
import type {RecoveryNotice} from '../../src/content/recovery';
import type {MetaAccountLimit} from '../../src/content/account-limit';
export type WorkspacePage='overview'|'scan'|'production'|'library'|'upload'|'devices'|'warmup'|'engagement'|'issues'|'settings'|'analytics'|'shopee-dashboard';
export const navigation=[{id:'overview',label:'ภาพรวม'},{id:'scan',label:'สแกนสินค้า'},{id:'production',label:'ผลิตคอนเทนต์'},{id:'library',label:'คลังวิดีโอและอัปโหลด'},{id:'devices',label:'โทรศัพท์และช่อง'},{id:'warmup',label:'วอร์มช่อง'},{id:'engagement',label:'เพิ่มการมีส่วนร่วม'},{id:'analytics',label:'สถิติและรายงาน'},{id:'shopee-dashboard',label:'Shopee Dashboard'},{id:'issues',label:'งานต้องจัดการ'},{id:'settings',label:'ตั้งค่าระบบ'}] as const;
export interface ContentStatus {notices?:RecoveryNotice[];accountLimit?:MetaAccountLimit|null;channels:Channel[];settings:ContentSettings;recoveryError:string|null;readiness:{credentials:boolean;python:boolean;accountQuarantined:boolean}}
export type ContentDaily=ReturnType<typeof dailyStatus>;
export interface WorkspaceSnapshot {stores:Store[]|null;progress:{round:Round|null;stores:Job[]}|null;daily:Daily|null;content:ContentStatus|null;production:ContentDaily|null;android:AndroidStatus|null}
export const emptySnapshot:WorkspaceSnapshot={stores:null,progress:null,daily:null,content:null,production:null,android:null};
export function pageFromHash(hash:string):WorkspacePage {
 const value=hash.replace(/^#/,'').split(/[/?]/)[0]??'';
 const aliases:Record<string,WorkspacePage>={products:'scan',studio:'overview',review:'library',queue:'library',upload:'library',connections:'settings'};
 return aliases[value]??(navigation.some(n=>n.id===value)?value as WorkspacePage:'overview');
}
export function bangkokDay(now=new Date()):string {return new Date(now.getTime()+7*3600000).toISOString().slice(0,10);}
export function workspaceCounts(s:WorkspaceSnapshot,day=bangkokDay()) {
 const queue=s.android?.queue??[],jobs=s.production?.jobs??[];
 const counts={scanned:s.progress?s.progress.stores.reduce((n,j)=>n+j.observationCount,0):null,selected:s.daily?.selectedCount??null,target:s.daily?.targetCount??null,
  received:s.production?jobs.filter(j=>('publicStatus' in j&&j.publicStatus?j.publicStatus==='SENT_TO_LIBRARY':j.state==='APPROVED'&&!!j.videoAssetId&&j.technical?.technicalPass===true)).length:null,planned:s.production?jobs.length:null,
  ready:s.android?queue.filter(j=>j.state==='READY'&&(j.admission?.localDate??j.localDate)===day).length:null,
  sent:s.android?(s.android.submissions??[]).filter(r=>bangkokDay(new Date(r.sentAt))===day).length:null,
  historicalVerified:s.android?s.android.receipts.filter(r=>bangkokDay(new Date(r.verifiedAt))===day).length:null};
 return counts as typeof counts & {workTotal?:number|null;workPending?:number|null;productionPending?:number|null;uploadPending?:number|null};
}

export function canonicalWorkspaceHash(hash:string):{hash:string;moved:boolean}{
 if(hash==='#analytics')return {hash:'#analytics/overview',moved:false};
 if(/^#shopee-dashboard(?:\?.*)?$/.test(hash)){const q=hash.includes('?')?hash.slice(hash.indexOf('?')):'';return {hash:'#shopee-dashboard/overview'+q,moved:false};}
 if(hash==='#connections'||/^#settings\/(general|connections)(?:$|[/?])/.test(hash))return {hash:'#settings/overview',moved:true};
 if(hash==='#settings/score')return {hash:'#scan/settings/rules',moved:true};
 const aliases:Record<string,string>={review:'library',queue:'library',upload:'library',products:'scan',studio:'overview'};
 const match=hash.match(/^#([^/]+)(.*)$/);if(match&&aliases[match[1]!])return {hash:'#'+aliases[match[1]!]!+match[2],moved:false};
 return {hash,moved:false};
}
