import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,symlinkSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {contentFixture,fixtureCopy} from './content-fixtures.js';
import {createApiServer} from '../src/api/server.js';
import {sha256} from '../src/content/copy-review.js';
import {quarantineRequestSchema} from '../src/content/account-quarantine.js';
test('unknown direct video and caption requests retain quarantine identities',()=>{for(const stage of ['ugc','caption'])assert.equal(quarantineRequestSchema.safeParse({requestId:'r',jobId:'j',stage,promptHash:'a'.repeat(64),accountRef:'meta-main',sendAttempted:true,state:'unknown',createdAt:'2026-10-07T00:00:00.000Z'}).success,true);});
const record={version:1,accountRef:'meta-main',createdAt:'2026-10-06T00:00:00.000Z',requests:[{requestId:'old-request',jobId:'old-job',stage:'copy',promptHash:'a'.repeat(64),accountRef:'meta-main',sendAttempted:true,state:'unknown',createdAt:'2026-10-05T00:00:00.000Z'}]};
const execute=promisify(execFile);
test('native reset manifest is read-only, excludes Collector and refuses linked or non-production deletion',{timeout:30000},async()=>{const f=contentFixture();try{
 mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','openai.bin'),'old encrypted fixture');writeFileSync(join(f.root,'private','meta-main.bin'),'retain fixture');
 const collector=join(f.root,'state','runtime.sqlite');writeFileSync(collector,'retained Collector fixture');mkdirSync(join(f.root,'assets'));writeFileSync(join(f.root,'assets','old-image.png'),'old Content fixture');f.contentDb.close();
 const script=resolve('scripts/content/reset-studio.ps1'),args=['-NoProfile','-NonInteractive','-File',script,'-ContentRoot',f.root,'-ManifestOnly'];
 const {stdout}=await execute('powershell.exe',args,{windowsHide:true,timeout:20000});const manifest=JSON.parse(stdout.trim());assert.ok(manifest.targets.some((t:{path:string})=>t.path.endsWith('openai.bin')));assert.ok(manifest.targets.every((t:{path:string})=>!t.path.endsWith('meta-main.bin')));assert.ok(manifest.targets.some((t:{path:string})=>realpathSync.native(t.path)===realpathSync.native(join(f.root,'state','content.sqlite'))));assert.ok(manifest.targets.every((t:{path:string})=>realpathSync.native(t.path)!==realpathSync.native(collector)));assert.equal(readFileSync(collector,'utf8'),'retained Collector fixture');assert.ok(existsSync(join(f.root,'assets','old-image.png')));
 await assert.rejects(execute('powershell.exe',['-NoProfile','-NonInteractive','-File',script,'-ContentRoot',f.root,'-Apply','-ExpectedManifestHash',manifest.manifestHash],{windowsHide:true,timeout:20000}));assert.ok(existsSync(join(f.root,'state','content.sqlite')));
 const destination=join(f.root,'linked');mkdirSync(destination);symlinkSync(destination,join(f.root,'channels'),'junction');await assert.rejects(execute('powershell.exe',args,{windowsHide:true,timeout:20000}),error=>/Linked|linked|Reparse|reparse/.test(String((error as {stderr?:string}).stderr)));
 }finally{f.close();}});
test('quarantine persistence keeps only minimum identity and repeated reset cannot overwrite uncertainty',async()=>{const f=contentFixture();try{
 const module=await import('../src/content/account-quarantine.js');const persist=(module as unknown as {persistAccountQuarantine:(root:string,records:unknown[])=>Promise<void>}).persistAccountQuarantine;assert.equal(typeof persist,'function');
 await persist(f.root,record.requests);const path=join(f.root,'private','meta-account-quarantine.json'),first=readFileSync(path,'utf8');assert.deepEqual(JSON.parse(first).requests,record.requests);
 await persist(f.root,[]);assert.equal(readFileSync(path,'utf8'),first);
 await assert.rejects(persist(f.root,[{...record.requests[0],promptHash:'b'.repeat(64)}]),/identity|changed/);assert.equal(readFileSync(path,'utf8'),first);
 await assert.rejects(persist(f.root,[{...record.requests[0],prompt:'old full payload'}]));assert.equal(readFileSync(path,'utf8'),first);
 }finally{f.close();}});
test('minimum account quarantine fences new preparation/production after old Content is gone',async()=>{const f=contentFixture();try{
 const b=f.service.createBatch('reset-guard'),job=await fixtureCopy(f,b.jobs[0]!);mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-account-quarantine.json'),JSON.stringify(record));
 assert.throws(()=>f.service.start(b.id,'cannot-produce',[job.id]),/quarantine|บัญชี/);
 await assert.rejects(f.service.prepare(b.id,[b.jobs[1]!.id],'cannot-prepare'),/quarantine|บัญชี/);
 assert.deepEqual(f.store.requests(),[]);assert.equal(f.service.getJob(job.id).state,'READY');
 }finally{f.close();}});
test('malformed account quarantine fails closed but template settings remain editable',async()=>{const f=contentFixture();let api:ReturnType<typeof createApiServer>|undefined;try{
 mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-account-quarantine.json'),'{broken');f.contentDb.close();const token='quarantine-test-'.repeat(3);api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});const headers={authorization:'Bearer '+token};
 const status=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.equal(status.readiness.accountQuarantined,true);
 const saved=await api.inject({method:'PATCH',url:'/api/v1/content/prompt-templates',headers,payload:{expectedRevision:1,templates:status.settings.promptTemplates.templates}});assert.equal(saved.statusCode,200,saved.body);assert.deepEqual((await api.inject({url:'/api/v1/content/status',headers})).json().requests,[]);
 }finally{await api?.close();f.close();}});
test('manual resolution requires exact original prompt and completed conversation proof, never sends Meta',async()=>{const f=contentFixture();let api:ReturnType<typeof createApiServer>|undefined;try{
 const capturedPrompt='คำขอเดิม'.repeat(3100);assert.ok(Array.from(capturedPrompt).length>24000);mkdirSync(join(f.root,'private'));writeFileSync(join(f.root,'private','meta-account-quarantine.json'),JSON.stringify({...record,requests:[{...record.requests[0],promptHash:sha256(capturedPrompt)}]}));f.contentDb.close();const token='quarantine-proof-'.repeat(3);api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});const headers={authorization:'Bearer '+token};
 const q=await api.inject({url:'/api/v1/content/account/quarantine',headers});assert.equal(q.statusCode,200,q.body);
 const payload={expectedHash:q.json().hash,requestId:'old-request',capturedPrompt,conversationUrl:'https://www.meta.ai/prompt/proven-existing-result',completed:true};
 assert.equal((await api.inject({method:'POST',url:'/api/v1/content/account/quarantine/resolve',headers,payload:{...payload,capturedPrompt:'different'}})).statusCode,409);
 assert.equal((await api.inject({method:'POST',url:'/api/v1/content/account/quarantine/resolve',headers,payload})).statusCode,200);
 const status=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.equal(status.readiness.accountQuarantined,false);assert.deepEqual(status.requests,[]);assert.doesNotMatch(readFileSync(join(f.root,'private','meta-quarantine-resolutions.jsonl'),'utf8'),/original request text/);
 }finally{await api?.close();f.close();}});
