import type {ActionableIssue} from '../../../src/core/workspace-summary.js';
import {bangkokToday} from '../display-time.js';
export function issueDay(issue:ActionableIssue):string|null {const at=issue.production?.at;return at&&/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(at)&&Number.isFinite(Date.parse(at))?bangkokToday(new Date(at)):null;}
export function dailyIssues(issues:ActionableIssue[],day:string){return {current:issues.filter(i=>day==='all'||issueDay(i)===day),outside:issues.filter(i=>day!=='all'&&issueDay(i)!==day)};}
export type IssueCategory='all'|'scan'|'content'|'android'|'system';
export const issueCategories=[{id:'all',label:'ทั้งหมด'},{id:'scan',label:'สแกน'},{id:'content',label:'คอนเทนต์'},{id:'android',label:'โทรศัพท์และอัปโหลด'},{id:'system',label:'ระบบ'}] as const;
export function issueCategory(issue:ActionableIssue):Exclude<IssueCategory,'all'>{
 if(issue.id.startsWith('scan:'))return 'scan';
 if(issue.id.startsWith('job:')||issue.id.startsWith('production-stop:'))return 'content';
 if(['android:','upload:','phone:'].some(prefix=>issue.id.startsWith(prefix)))return 'android';
 return 'system';
}
export function filteredIssues(issues:ActionableIssue[],category:IssueCategory,search:string){
 const term=search.trim().toLocaleLowerCase('th');
 return issues.filter(i=>(category==='all'||issueCategory(i)===category)&&(!term||[i.title,i.reason,i.originalReason??'',i.id,i.production?.deviceName??'',i.production?.accountId??'',i.production?.batchDate??''].join(' ').toLocaleLowerCase('th').includes(term)));
}

export function issuePriority(issue:ActionableIssue):'urgent'|'action'{return issue.priority??(issue.id.startsWith('production-stop:')||issue.id==='content-recovery'?'urgent':'action');}
export function orderedIssues(issues:ActionableIssue[]){return [...issues].sort((a,b)=>Number(issuePriority(b)==='urgent')-Number(issuePriority(a)==='urgent')||(Date.parse(b.production?.at??'')||0)-(Date.parse(a.production?.at??'')||0));}
