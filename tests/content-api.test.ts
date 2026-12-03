import assert from 'node:assert/strict';
import test from 'node:test';
test('production controls expose exhausted original identity hold without releasing or resending',async()=>{
 for(const conversationUrl of [null,'https://www.meta.ai/prompt/unbound-original']){
 const f=contentFixture(),token='production-stall-auth-fixture-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5173'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{
  await api.ready();const batch=f.service.createBatch('unknown-stock-status'),job=f.service.getJob(batch.jobs[0]!.id),at=new Date().toISOString();
  job.state='DEFERRED';job.operationId='original-stall-request';job.submissions=1;job.checkpoint={jobId:job.id,requestId:job.operationId,stage:job.stage,prompt:'immutable prompt',sendAttempted:true,conversationUrl,identityBound:false};f.service.saveJob(job);
  f.store.putRequest({id:job.operationId,jobId:job.id,stage:job.stage,attempt:1,status:'WAITING',promptHash:'fixture',checkpoint:job.checkpoint,createdAt:at,updatedAt:at,recovery:{checks:3,exhausted:true,nextCheckAt:null,scope:'job',reason:'original identity missing'}});
  f.repos.settings.set({key:'workspace:controls',value:{revision:1,state:'applied',desired:{scan:true,production:true,upload:false}}});
  const before=f.store.request(job.operationId),oldJob=f.store.job(job.id),response=await api.inject({url:'/api/v1/runtime-controls',headers:{authorization:'Bearer '+token}});
  assert.equal(response.statusCode,200);assert.equal(response.json().actual.production.state,'blocked');assert.match(response.json().actual.production.reason,/รอระบุคำขอ Meta เดิม/);
  assert.deepEqual(f.store.request(job.operationId),before);assert.deepEqual(f.store.job(job.id),oldJob);
 }finally{await api.close();f.close();}
 }
});
import {createApiServer} from '../src/api/server.js';
import {contentFixture} from './content-fixtures.js';
import {join} from 'node:path';
import {writeFileSync,readFileSync,existsSync,mkdirSync} from 'node:fs';
import {acquireLock} from '../src/files.js';
import {presetById} from '../src/content/prompt-presets.js';
import {openContentDatabase,ContentStore} from '../src/content/database.js';
function server(){const f=contentFixture(),token='content-auth-token-'.repeat(3);f.contentDb.close();const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5173'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});return {f,api,headers:{authorization:'Bearer '+token}};}

test('profile-only save preserves raw Prompt and unknown legacy fields, rejects stale revisions, and cannot change bindings',async()=>{
 const f=contentFixture(),c=f.store.channels()[0]!,raw={...c,productionPrompt:{preset:'fashion-ugc' as const,text:presetById('fashion-ugc').prompt},legacyField:{keep:'original'},revision:c.revision+1};
 delete (raw as Partial<typeof raw>).avatarAssetId;f.store.putChannel(raw);
 const token='profile-preservation-fixture-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5173'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}}),headers={authorization:'Bearer '+token,'idempotency-key':'profile-only-fixture'},url='/api/v1/content/channels/'+c.id+'/profile';
 try{
 const payload={revision:raw.revision,name:'New display name',presenterAssetId:null};assert.equal((await api.inject({method:'PATCH',url,payload})).statusCode,401);
 assert.equal((await api.inject({method:'PATCH',url,headers,payload:{...payload,deviceId:'foreign-device'}})).statusCode,400);
 const saved=await api.inject({method:'PATCH',url,headers,payload});assert.equal(saved.statusCode,200,saved.body);const result=saved.json();const {name,revision,updatedAt,...rest}=result,{name:oldName,revision:oldRevision,updatedAt:oldAt,...before}=raw;
 assert.deepEqual(rest,before);assert.equal(result.name,'New display name');assert.deepEqual((await api.inject({method:'PATCH',url,headers,payload})).json(),result);
 assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,'idempotency-key':'new-stale-profile'},payload})).statusCode,409);
 const prompt='NEW_SHARED_PROMPT\n'+raw.productionPrompt.text,updated=await api.inject({method:'PATCH',url:'/api/v1/content/channels/'+c.id+'/production-prompt',headers:{...headers,'idempotency-key':'newer-shared-prompt'},payload:{revision:result.revision,productionPrompt:{preset:'fashion-ugc',text:prompt}}});assert.equal(updated.statusCode,200,updated.body);
 assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,'idempotency-key':'profile-after-new-prompt'},payload:{...payload,revision:result.revision}})).statusCode,409);
 const latest=updated.json();const rename=await api.inject({method:'PATCH',url,headers:{...headers,'idempotency-key':'fresh-profile-after-new-prompt'},payload:{revision:latest.revision,name:'Fresh rename',presenterAssetId:null}});assert.equal(rename.statusCode,200,rename.body);assert.equal(rename.json().productionPrompt.text,prompt);assert.deepEqual(rename.json().legacyField,raw.legacyField);assert.equal('avatarAssetId' in rename.json(),false,'profile save must not insert defaults into old snapshots');assert.equal(f.store.requests().length,0);
 }finally{await api.close();f.close();}
});

test('preset API returns one combined full prompt and saves only versioned channel settings with strict bounds',async()=>{
 const {f,api,headers}=server();try{
 const path='/api/v1/content/prompt-presets';assert.equal((await api.inject({url:path})).statusCode,401);const presets=(await api.inject({url:path,headers})).json();assert.deepEqual(presets.presets.map((p:{id:string})=>p.id),['fashion-ugc']);assert.deepEqual(presets.caption,{target:[140,150],maximum:150,hashtags:[4,5]});
 const status=(await api.inject({url:'/api/v1/content/status',headers})).json(),{id,revision,updatedAt,...config}=status.channels[0],url='/api/v1/content/channels/'+id;
 const prompt={preset:'fashion-ugc',text:presetById('fashion-ugc').prompt};const payload={revision,config:{...config,productionPrompt:prompt,duration:20,language:'English',audio:false}};
 assert.equal((await api.inject({method:'PATCH',url,payload})).statusCode,401);assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,origin:'https://foreign.example'},payload})).statusCode,403);
 for(const text of ['x'.repeat(60001),'ก'.repeat(55000),prompt.text+'{{channel_angle}}'])assert.equal((await api.inject({method:'PATCH',url,headers,payload:{revision,config:{...config,productionPrompt:{...prompt,text}}}})).statusCode>=400,true);
 const saved=await api.inject({method:'PATCH',url,headers,payload});assert.equal(saved.statusCode,200,saved.body);assert.deepEqual(saved.json().productionPrompt,prompt);assert.equal(saved.json().duration,10);assert.equal(saved.json().language,'ไทย');assert.equal(saved.json().audio,true);assert.equal((await api.inject({method:'PATCH',url,headers,payload})).statusCode,409,'stale revision must not overwrite a newer prompt');
 const after=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.ok(after.channels.every((channel:{productionPrompt:unknown})=>JSON.stringify(channel.productionPrompt)===JSON.stringify(prompt)));assert.deepEqual(after.requests,[]);
 }finally{await api.close();f.close();}
});
test('channel Prompt save supports code points and large JSON while retaining byte, envelope, auth and revision fences',async()=>{
 const {f,api,headers}=server();try{
  const status=(await api.inject({url:'/api/v1/content/status',headers})).json(),{id,revision,updatedAt,...config}=status.channels[0],url='/api/v1/content/channels/'+id;
  const text='𐐀'.repeat(17000)+' สร้างคลิปภาษาไทยจากชื่อสินค้าและรูปอ้างอิง';assert.ok(text.length>30000);assert.ok(Array.from(text).length<60000);assert.ok(Buffer.byteLength(text)>65536&&Buffer.byteLength(text)<160*1024);
  const payload={revision,config:{...config,productionPrompt:{preset:'fashion-ugc',text}}};
  assert.equal((await api.inject({method:'PATCH',url,payload})).statusCode,401);assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,origin:'https://foreign.example'},payload})).statusCode,403);
  const accepted=await api.inject({method:'PATCH',url,headers,payload});assert.equal(accepted.statusCode,200,accepted.body);const saved=accepted.json();assert.equal(saved.productionPrompt.text,text);
  for(const invalid of ['x'.repeat(60001),'ก'.repeat(55000)]){const bad=await api.inject({method:'PATCH',url,headers,payload:{revision:saved.revision,config:{...config,productionPrompt:{preset:'fashion-ugc',text:invalid}}}});assert.ok(bad.statusCode>=400);}
  const oversized={revision:saved.revision,config:{...config,productionPrompt:{preset:'fashion-ugc',text:'x'.repeat(200*1024)}}};assert.equal((await api.inject({method:'PATCH',url,headers,payload:oversized})).statusCode,413);
  assert.equal((await api.inject({method:'PATCH',url,headers,payload})).statusCode,409);
  assert.equal((await api.inject({method:'PATCH',url:'/api/v1/content/settings',headers,payload:{...status.settings,padding:'x'.repeat(40000)}})).statusCode,413,'unrelated JSON routes retain32KiB limit');
  const after=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.deepEqual(after.channels[0],saved);assert.deepEqual(after.requests,[]);
 }finally{await api.close();f.close();}
});
test('Meta-only settings reject removed providers; authenticated readonly probe never claims live verification',async()=>{
 const {f,api,headers}=server();try{
 assert.equal((await api.inject({url:'/api/v1/content/status'})).statusCode,401);const status=(await api.inject({url:'/api/v1/content/status',headers})).json();
 for(const field of [{openai:{model:'old'}},{ai:{enabled:true}},{model:'qwen'},{ollamaUrl:'http://localhost:11434'}])assert.equal((await api.inject({method:'PATCH',url:'/api/v1/content/settings',headers,payload:{...status.settings,...field}})).statusCode,400);
 assert.equal((await api.inject({method:'PATCH',url:'/api/v1/content/settings',headers,payload:{...status.settings,waitSeconds:30}})).statusCode,200);
 for(const url of ['/api/v1/content/ai-status','/api/v1/content/openai-check'])assert.equal((await api.inject({url,headers})).statusCode,404);
 assert.equal((await api.inject({method:'POST',url:'/api/v1/content/openai/key',headers,payload:{key:'fixture'}})).statusCode,404);
 const payload={...status.settings,pythonPath:import.meta.filename};assert.equal((await api.inject({method:'POST',url:'/api/v1/content/connection-check',payload})).statusCode,401);
 assert.equal((await api.inject({method:'POST',url:'/api/v1/content/connection-check',headers:{...headers,origin:'https://foreign.example'},payload})).statusCode,403);
 const check=await api.inject({method:'POST',url:'/api/v1/content/connection-check',headers,payload});assert.equal(check.statusCode,200);assert.equal(check.json().python.fileExists,true);assert.equal(check.json().meta.liveVerified,false);
 const after=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.equal(after.settings.pythonPath,status.settings.pythonPath);assert.equal(after.capabilities.id,'meta');assert.deepEqual(after.requests,[]);
 }finally{await api.close();f.close();}
});
test('auth API creates60 immutable jobs; start requires explicit valid selected IDs',async()=>{
 const {f,api,headers}=server();try{const h={...headers,'idempotency-key':'api_create_001'},created=await api.inject({method:'POST',url:'/api/v1/content/batches',headers:h,payload:{}});assert.equal(created.statusCode,200,created.body);const b=created.json();assert.equal(b.jobs.length,60);
 assert.equal((await api.inject({method:'POST',url:'/api/v1/content/batches',headers:h,payload:{}})).json().id,b.id);
 const url='/api/v1/content/batches/'+b.id+'/start',startHeaders={...headers,'idempotency-key':'api_start_001'};
 for(const payload of [{},{jobIds:[]},{jobIds:[b.jobs[0].id,b.jobs[0].id]}])assert.equal((await api.inject({method:'POST',url,headers:startHeaders,payload})).statusCode,400);
 assert.equal((await api.inject({method:'POST',url,headers:startHeaders,payload:{jobIds:[b.jobs[0].id]}})).statusCode,409);
 const preflight=await api.inject({method:'OPTIONS',url,headers:{origin:'http://127.0.0.1:5173','access-control-request-method':'POST','access-control-request-headers':'idempotency-key'}});assert.equal(preflight.statusCode,204);assert.match(String(preflight.headers['access-control-allow-headers']),/Idempotency-Key/);
 }finally{await api.close();f.close();}
});
test('unavailable Content disk does not prevent Collector API startup',async()=>{
 const f=contentFixture(),path=join(f.root,'not-a-directory');writeFileSync(path,'fixture');const token='isolation-token-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:path,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{assert.equal((await api.inject({url:'/api/v1/content/status',headers:{authorization:'Bearer '+token}})).statusCode,503);assert.equal((await api.inject({url:'/api/v1/daily',headers:{authorization:'Bearer '+token}})).statusCode,200);}finally{await api.close();f.close();}
});


test('direct Meta credential save is authenticated, encrypted, validated and fenced',{skip:process.platform!=='win32'},async()=>{
 const {f,api,headers}=server(),url='/api/v1/content/account/credentials',payload={datr:'fixture-direct-datr',ectoSession:'fixture-direct-session'};
 try{
 const python=process.env.V2_TEST_PYTHON??['C:/Data/ShopeeSniper/python-venv/Scripts/python.exe','E:/metaai-test/.venv/Scripts/python.exe'].find(p=>existsSync(p))??'C:/Data/ShopeeSniper/python-venv/Scripts/python.exe';assert.ok(existsSync(python),'Python required for credential integration test');
 const status=(await api.inject({url:'/api/v1/content/status',headers})).json();
 assert.equal((await api.inject({method:'PATCH',url:'/api/v1/content/settings',headers,payload:{...status.settings,pythonPath:python}})).statusCode,200);
 assert.equal((await api.inject({method:'POST',url,payload})).statusCode,401);
 assert.equal((await api.inject({method:'POST',url,headers:{...headers,origin:'https://foreign.example'},payload})).statusCode,403);
 const saved=await api.inject({method:'POST',url,headers,payload});assert.equal(saved.statusCode,200,saved.body);assert.deepEqual(saved.json(),{configured:true});
 const path=join(f.root,'private','meta-main.bin'),cipher=readFileSync(path);assert.equal(cipher.includes(Buffer.from(payload.datr)),false);assert.equal(cipher.includes(Buffer.from(payload.ectoSession)),false);
 for(const bad of [{...payload,datr:' '},{...payload,ectoSession:'bad\nsession'},{...payload,ectoSession:'x'.repeat(16385)}]){const r=await api.inject({method:'POST',url,headers,payload:bad});assert.equal(r.statusCode,400);assert.equal(r.body.includes(payload.datr),false);assert.deepEqual(readFileSync(path),cipher);}
 const after=await api.inject({url:'/api/v1/content/status',headers});assert.equal(after.json().readiness.credentials,true);assert.equal(after.body.includes(payload.datr),false);assert.equal(after.body.includes(payload.ectoSession),false);
 const credentialRevision=(await api.inject({url:'/api/v1/content/android',headers})).json().credentialRevision,keyedHeaders={...headers,'idempotency-key':'credential-once'},keyedPayload={...payload,revision:credentialRevision};const keyed=await api.inject({method:'POST',url,headers:keyedHeaders,payload:keyedPayload});assert.equal(keyed.statusCode,200,keyed.body);const once=readFileSync(path);assert.deepEqual((await api.inject({method:'POST',url,headers:keyedHeaders,payload:keyedPayload})).json(),{configured:true});assert.deepEqual(readFileSync(path),once,'replay must not invoke encryption again');assert.equal((await api.inject({method:'POST',url,headers:{...headers,'idempotency-key':'credential-stale'},payload:keyedPayload})).statusCode,409);assert.equal((await api.inject({method:'POST',url,headers:keyedHeaders,payload:{...keyedPayload,datr:'changed'}})).statusCode,409);assert.deepEqual(readFileSync(path),once);
 const release=acquireLock(join(f.root,'state'),'.meta-main-owner.json');try{assert.equal((await api.inject({method:'POST',url,headers,payload})).statusCode,409);}finally{release();}
 mkdirSync(join(f.root,'private'),{recursive:true});writeFileSync(join(f.root,'private','meta-account-quarantine.json'),'{broken');
 assert.equal((await api.inject({method:'POST',url,headers,payload})).statusCode,409);assert.deepEqual(readFileSync(path),once);
 }finally{await api.close();f.close();}
});

test('account limit notification is authenticated, durable and explicit clear never starts generation',async()=>{
 const {f,api,headers}=server();try{
 const url='/api/v1/content/account/limit';assert.equal((await api.inject({method:'POST',url,payload:{}})).statusCode,401);assert.equal((await api.inject({method:'POST',url,headers:{...headers,origin:'https://foreign.example'},payload:{}})).statusCode,403);
 const response=await api.inject({method:'POST',url,headers,payload:{conversationUrl:'https://www.meta.ai/prompt/operator-context'}});assert.equal(response.statusCode,200);const notice=response.json();assert.equal(notice.source,'operator-reported');assert.equal(notice.requestId,null);
 assert.equal((await api.inject({url:'/api/v1/content/status',headers})).json().accountLimit.id,notice.id);
 assert.equal((await api.inject({method:'POST',url:'/api/v1/content/daily/start',headers:{...headers,'idempotency-key':'quota-start'},payload:{}})).statusCode,409);
 const clear=url+'/clear';assert.equal((await api.inject({method:'POST',url:clear,headers,payload:{expectedId:notice.id,upgraded:false}})).statusCode,400);assert.equal((await api.inject({method:'POST',url:clear,headers,payload:{expectedId:'00000000-0000-4000-8000-000000000000',upgraded:true}})).statusCode,409);
 assert.equal((await api.inject({method:'POST',url:clear,headers,payload:{expectedId:notice.id,upgraded:true}})).statusCode,200);const status=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.equal(status.accountLimit.active,false);assert.deepEqual(status.requests,[]);assert.deepEqual(status.runs,[]);
 }finally{await api.close();f.close();}
});
test('result-check timer is authenticated, bounded and editable with an unresolved request',async()=>{
 const {f,api,headers}=server();try{const status=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.equal(status.settings.resultCheckDelaySeconds,180);const b=(await api.inject({method:'POST',url:'/api/v1/content/batches',headers:{...headers,'idempotency-key':'timer-batch'},payload:{}})).json();const db=openContentDatabase(f.root);try{new ContentStore(db).putRequest({id:'timer-request',jobId:b.jobs[0].id,stage:'ugc',attempt:1,status:'WAITING',promptHash:'fixture',checkpoint:null,createdAt:'now',updatedAt:'now'});}finally{db.close();}const url='/api/v1/content/settings/result-check';assert.equal((await api.inject({method:'PATCH',url,payload:{delaySeconds:90}})).statusCode,401);assert.equal((await api.inject({method:'PATCH',url,headers:{...headers,origin:'https://foreign.example'},payload:{delaySeconds:90}})).statusCode,403);for(const delaySeconds of [0,29,601,1.5])assert.equal((await api.inject({method:'PATCH',url,headers,payload:{delaySeconds}})).statusCode,400);assert.equal((await api.inject({method:'PATCH',url,headers,payload:{delaySeconds:90}})).statusCode,200);const after=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.equal(after.settings.resultCheckDelaySeconds,90);assert.equal(after.settings.pythonPath,status.settings.pythonPath);assert.deepEqual(after.channels,status.channels);assert.equal(after.requests.length,1);}finally{await api.close();f.close();}
});


test('off-page production detail preserves timeout resolution and bounded recovery context',async()=>{
 const f=contentFixture(),token='deadline-detail-fixture-'.repeat(3),api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:['http://127.0.0.1:5173'],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
 try{await api.ready();const batch=f.service.createBatch('deadline-detail'),j=f.service.getJob(batch.jobs[0]!.id),at=new Date().toISOString();j.state='NEEDS_FIX';j.error='result deadline';j.operationId='detail-deadline';f.service.saveJob(j);
 const resolution={kind:'result_deadline' as const,observation:'no_response' as const,providerOutcome:'unknown' as const,receiptId:'deadline-receipt',at};
 f.store.putRequest({id:j.operationId,jobId:j.id,stage:j.stage,attempt:1,status:'FAILED',promptHash:'fixture',checkpoint:null,createdAt:at,updatedAt:at,resolution,recovery:{checks:3,exhausted:true,nextCheckAt:null,scope:'job',reason:'result timeout'}});
 const response=await api.inject({url:'/api/v1/content/production-workspace/detail/'+j.id,headers:{authorization:'Bearer '+token}});assert.equal(response.statusCode,200);const body=response.json();assert.deepEqual(body.requests[0].resolution,resolution);assert.equal(body.production.resultWait.exhausted,true);assert.equal(body.production.resultWait.checks,3);assert.equal(body.production.publicStatus,'ATTENTION');assert.equal('prompt' in body.requests[0],false);
 }finally{await api.close();f.close();}
});
