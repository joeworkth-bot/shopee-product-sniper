// Explicitly authorized permanent removal of inactive backup/benchmark artifacts.
import {existsSync,lstatSync,realpathSync,readdirSync,readFileSync,writeFileSync,mkdirSync,unlinkSync,rmdirSync} from 'node:fs';
import {resolve,join,relative,isAbsolute,dirname,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {ownerPid} from '../../dist/src/runtime/supervisor.js';
const hash=x=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const root=realpathSync(resolve('.')),content=realpathSync('E:/ShopeeSniperV2'),operation=join(root,'data/operations/project-cleanup-day1-20261017');
const canon=p=>resolve(p).toLowerCase(),within=(p,base)=>{const r=relative(base,p);return r!==''&&!r.startsWith('..')&&!isAbsolute(r)};
const normalize=s=>s.replaceAll('\\','/').toLowerCase();
function processes(){const raw=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',"Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"],{encoding:'utf8',windowsHide:true,maxBuffer:10e6});return JSON.parse(raw).filter(p=>p.CommandLine).map(p=>({pid:p.ProcessId,command:normalize(p.CommandLine)}));}
function walk(base,visitor){if(!existsSync(base))return;for(const e of readdirSync(base,{withFileTypes:true})){const p=join(base,e.name),s=lstatSync(p);if(s.isSymbolicLink()){visitor(p,s,true);continue}if(e.isDirectory()){if(['node_modules','.git','profile','browser-profile','chrome-profile'].includes(e.name.toLowerCase()))continue;walk(p,visitor)}else if(e.isFile())visitor(p,s,false)}}
function runtimeGuard(){
 const state=join(root,'data/runtime');
 if(['.runtime-maintenance.json','.runtime-restore-request.json','.runtime-restore-request.claimed.json'].some(p=>existsSync(join(state,p))))throw Error('Runtime restore/maintenance active');
 const supervisor=ownerPid(state,'.runtime-supervisor-owner.json'),host=ownerPid(state,'.runtime-host-owner.json');if(!supervisor||!host)throw Error('Running owner unavailable');
 return {supervisor,host,identityHash:hash(readFileSync(join(state,'identity.local.json'),'utf8')),installationHash:hash(readFileSync(join(state,'autostart.local.json'),'utf8'))};
}
function live(){
 const headers={Authorization:'Bearer '+readFileSync(join(root,'data/runtime/api-token.local.txt'),'utf8').trim()};
 return Promise.all(['runtime-controls','workspace/overview','content/library-workspace?cursor=0&limit=1'].map(async p=>{const r=await fetch('http://127.0.0.1:17644/api/v1/'+p,{headers});if(!r.ok)throw Error('Live API unavailable '+p);return [p,await r.json()]})).then(v=>Object.fromEntries(v));
}
function references(){
 const refs=new Set();function collect(v){if(typeof v==='string'&&/^[A-Za-z]:[\\/]/.test(v)){const p=resolve(v);if(existsSync(p))refs.add(canon(p))}else if(Array.isArray(v))v.forEach(collect);else if(v&&typeof v==='object')Object.values(v).forEach(collect)}
 for(const p of ['config.local.json','data/runtime/autostart.local.json','data/runtime/identity.local.json'])collect(JSON.parse(readFileSync(join(root,p),'utf8')));
 for(const file of [join(content,'state/content.sqlite'),join(root,'data/runtime/runtime.sqlite')]){const db=new Database(file,{readonly:true});try{for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()){const columns=db.prepare(`PRAGMA table_info("${name}")`).all();for(const c of columns.filter(c=>c.name==='json'||c.name.endsWith('_json')))for(const r of db.prepare(`SELECT "${c.name}" value FROM "${name}" WHERE "${c.name}" IS NOT NULL`).all())try{collect(JSON.parse(r.value))}catch{throw Error('Invalid stored JSON '+name)}}}finally{db.close()}}
 return refs;
}
const backupSegment=/(?:^|[-_.])(backup(?:s)?|rollback|quarantine|rehearsal)(?:$|[-_.])/i;
function reason(p){
 if(within(p,join(content,'state/cleanup-backups')))return 'explicit backup/quarantine';
 const r=relative(root,p).split(sep),lower=r.map(s=>s.toLowerCase());
 if(lower[0]==='.playwright-cli')return 'closed CLI snapshots';
 if(lower[0]==='data'&&lower[1]==='bench')return 'synthetic benchmark output';
 if(lower[0]==='data'&&lower[1]==='operations'&&lower[2]==='retain-sent-reset-20261017'&&(['plan.json'].includes(lower.at(-1))||/\.(mjs|js)$/.test(p)))return 'completed one-shot reset raw-data backup/helpers';
 if(p===join(root,'integration-red.log'))return 'old integration log';
 if(/(?:\.bak|\.backup)(?:\.|$)/i.test(lower.at(-1)))return 'explicit backup file';
 if(lower.slice(0,-1).some((s,i)=>backupSegment.test(s)&&!(s==='backup'&&lower[i-1]==='src')||/^(?:source-before|source-baseline|baseline-source|baseline-sources|latest-baseline-source|baseline-files|restore-data|before)$/.test(s)))return 'backup/copy subtree';
 if(/(?:\.bak|\.backup|\.old|\.orig)(?:$|\.)|\.superseded(?:[-_.]|$)/i.test(lower.at(-1)))return 'superseded file copy';
 if(lower[0]==='data'&&lower[1]==='runtime'&&/^identity(?:\.superseded|-superseded)/.test(lower.at(-1)))return 'superseded signed identity';
 if(/\.(?:sqlite|db)(?:-(?:wal|shm))?$/.test(p)&&['output','data'].includes(lower[0])&&!(lower[0]==='data'&&['runtime','poc'].includes(lower[1])))return 'offline database copy';
 return null;
}
function assertAllowed(p){
 const bases=[join(root,'data'),join(root,'output'),join(root,'.playwright-cli'),join(content,'state/cleanup-backups')];
 if(p!==join(root,'integration-red.log')&&!bases.some(b=>within(p,b)))throw Error('Outside exact allowed roots '+p);
 if(!reason(p))throw Error('Unclassified target '+p);
 let q=p;while(q!==dirname(q)){if(existsSync(q)&&lstatSync(q).isSymbolicLink())throw Error('Linked target '+q);q=dirname(q)}
 if(realpathSync(p)!==resolve(p))throw Error('Noncanonical path '+p);
}
function processUses(p,ps){
 const n=normalize(p),rel=normalize(relative(root,p)),parts=rel.split('/');
 // Protect the whole artifact cohort when a process names that cohort, even if a nested backup is not on its command line.
 const cohort=['output','data'].includes(parts[0])?parts.slice(0,3).join('/'):rel;
 return ps.some(x=>x.command.includes(n)||rel.length>10&&x.command.includes(rel)||cohort.length>12&&x.command.includes(cohort));
}
const referenceDirectoryCache=new WeakMap();
function protectedByReference(p,refs){
 const n=canon(p),containers=new Set([root,content,join(content,'state'),join(root,'data'),join(root,'output'),join(root,'data/runtime'),join(root,'data/operations')].map(canon));
 let dirs=referenceDirectoryCache.get(refs);if(!dirs){dirs=[...refs].filter(r=>!containers.has(r)&&lstatSync(r).isDirectory());referenceDirectoryCache.set(refs,dirs)}
 return refs.has(n)||dirs.some(r=>within(n,r));
}
const dirsToScan=[join(root,'data'),join(root,'output'),join(root,'.playwright-cli'),join(content,'state/cleanup-backups')];
const [mode]=process.argv.slice(2);if(!['preview','refine','apply'].includes(mode))throw Error('Expected preview|refine|apply');
mkdirSync(operation,{recursive:true});const manifestPath=join(operation,'preview-approved.json');
if(mode==='preview'||mode==='refine'){
 const prior=mode==='refine'?JSON.parse(readFileSync(join(operation,'preview-reviewed.json'))):null;
 const guard=runtimeGuard(),ps=processes(),refs=references(),targets=prior?.targets??[],skipped=prior?.skipped??[],baseline=await live();
 const seen=new Set(targets.map(t=>t.path)),scanBases=mode==='refine'?[join(root,'data/operations/go-live-observation-190-20261012/restore-data'),join(root,'output/operations/performance-fullhd-20261013/baseline-sources')]:dirsToScan;
 for(const base of scanBases)walk(base,(p,s,linked)=>{const why=reason(p);if(!why||seen.has(p))return;if(linked||protectedByReference(p,refs)||processUses(p,ps)||s.mtimeMs>Date.now()-300000||p.endsWith('.partial')){skipped.push({path:p,why:linked?'link':protectedByReference(p,refs)?'live reference':processUses(p,ps)?'running process':'recent/partial writer'});return}assertAllowed(p);targets.push({path:p,bytes:s.size,mtimeMs:s.mtimeMs,why});seen.add(p)});
 const oldLog=join(root,'integration-red.log');if(existsSync(oldLog)&&!seen.has(oldLog)&&!processUses(oldLog,ps)){const s=lstatSync(oldLog);assertAllowed(oldLog);targets.push({path:oldLog,bytes:s.size,mtimeMs:s.mtimeMs,why:reason(oldLog)})}
 const db=new Database(join(content,'state/content.sqlite'),{readonly:true});const sent=db.prepare("SELECT * FROM android_queue WHERE state='SENT' ORDER BY package_id").all();db.close();
 const manifest={at:new Date().toISOString(),day1:'2026-10-17',root,content,guard,targets,skipped,baseline,sentIds:sent.map(r=>r.package_id),sentHash:hash(sent)};
 writeFileSync(manifestPath,JSON.stringify(manifest,null,2),{flag:'wx'});
 const byReason={};for(const t of targets){const g=byReason[t.why]??={files:0,bytes:0};g.files++;g.bytes+=t.bytes}console.log(JSON.stringify({files:targets.length,bytes:targets.reduce((s,t)=>s+t.bytes,0),byReason,skipped:skipped.length,manifestHash:hash(manifest)},null,2));
}else{
 const plan=JSON.parse(readFileSync(manifestPath));let ps=processes(),refs=references();const api=await live();
 if(plan.root!==root||plan.content!==content||hash(runtimeGuard())!==hash(plan.guard)||JSON.stringify(api['runtime-controls'].desired)!==JSON.stringify(plan.baseline['runtime-controls'].desired))throw Error('Runtime controls/owners/identity drift');
 const removed=[],failed=[],skipped=[];let fatal=null;
 // Keep a small deletion receipt; it contains paths/counts, never copied user data.
 try{for(const [i,t] of plan.targets.entries()){if(i%2000===0){if(hash(runtimeGuard())!==hash(plan.guard))throw Error('Runtime identity changed during cleanup');ps=processes();refs=references();writeFileSync(join(operation,'progress.json'),JSON.stringify({at:new Date().toISOString(),removed,failed,skipped},null,2));}try{if(!existsSync(t.path)){skipped.push({path:t.path,reason:'already absent'});continue}assertAllowed(t.path);const s=lstatSync(t.path);if(!s.isFile()||s.size!==t.bytes||s.mtimeMs!==t.mtimeMs||protectedByReference(t.path,refs)||processUses(t.path,ps)){skipped.push({path:t.path,reason:'changed or active'});continue}unlinkSync(t.path);removed.push(t)}catch(e){failed.push({path:t.path,error:e.message})}}}catch(e){fatal=e.message}
 const parents=new Set(removed.map(t=>dirname(t.path)));for(const p of [...parents].sort((a,b)=>b.length-a.length)){let q=p;while(dirsToScan.some(b=>within(q,b))){try{if(lstatSync(q).isSymbolicLink()||readdirSync(q).length)break;rmdirSync(q);q=dirname(q)}catch{break}}}
 const receipt={at:new Date().toISOString(),day1:plan.day1,previewHash:hash(plan),removed,failed,skipped,fatal,files:removed.length,bytes:removed.reduce((s,t)=>s+t.bytes,0)};
 writeFileSync(join(operation,'deleted.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
 const db=new Database(join(content,'state/content.sqlite'),{readonly:true});const sent=db.prepare(`SELECT * FROM android_queue WHERE package_id IN (${plan.sentIds.map(()=>'?').join(',')}) ORDER BY package_id`).all(...plan.sentIds);db.close();if(hash(sent)!==plan.sentHash)throw Error('Original SENT changed');
 console.log(JSON.stringify({files:receipt.files,bytes:receipt.bytes,failed:failed.length,skipped:skipped.length,originalSentUnchanged:true}));
 if(fatal)throw Error(fatal);
}
