import {rolloverDailyProduction} from '../content/daily-rollover.js';
import {replenishRetiredProducts,isProductRetired} from '../content/product-retirement.js';
import {isUnknownProviderFailure} from '../content/permanent-failure.js';
import {UploadRecovery,recoveryPolicySchema} from './recovery.js';
import {PhoneGallery,galleryPolicy,setGalleryPolicy} from './gallery.js';
import {compactChannel} from '../content/job-summary.js';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {join} from 'node:path';
import {homedir} from 'node:os';
import type {ContentService} from '../content/service.js';
import {identifier,settingsSchema,RESULT_RECEIVE_DEADLINE_SECONDS} from '../content/contracts.js';
import {setChannelControl,channelControl} from '../content/lifecycle.js';
import {LibraryClear} from '../content/library-clear.js';
import {hydratePromptJson} from '../content/database.js';
import {AdbClient,executeFile,readAdbTransportInventory} from './adb.js';
import {AndroidQueue,testWindowInputSchema,completionWindowInputSchema} from './queue.js';
import {AndroidCoordinator} from './coordinator.js';
import {AndroidManagement} from './management.js';
import {AndroidNotifications} from './notifications.js';
import {productUsage} from '../content/discovery.js';
import {startDaily} from '../content/daily.js';
import {bangkokDate} from '../core/use-events.js';
import {createHash} from 'node:crypto';
import {deviceSchema,androidPolicySchema,bindingSchema,accountUsername,uploadOrderSchema,workDelayPresetSchema,WORK_DELAY_PRESETS} from './contracts.js';
import type {SqliteDatabase} from '../storage/database.js';
import {AndroidPublishingRuntime} from './publisher.js';
import {assertAccountAvailable} from '../content/account-quarantine.js';
import {assertNoAccountLimit} from '../content/account-limit.js';
import {setupDiagnostics} from './setup-diagnostics.js';
import {ContentInventory} from './inventory.js';
import {dailyProductionPairs} from '../content/daily.js';
import {libraryWorkspace,libraryWorkspaceQuery} from '../content/library-workspace.js';
import {freezeDailyProductSetCarryover} from '../content/daily-product-set-plan.js';
import {WarmupRuntime,warmupPolicySchema,warmupChannelConfigSchema} from './warmup.js';
import {engagementPolicySchema,readEngagementPolicy,writeEngagementPolicy} from './engagement-policy.js';
import {acknowledgeEngagementUnknown,engagementCycleDate} from './engagement-scheduler.js';
import {EngagementRunner} from './engagement-runner.js';

export function registerAndroidRoutes(api:FastifyInstance,service:ContentService,collector:SqliteDatabase,recoveryReady:()=>boolean=()=>true,warmServices=false){
 const store=service.store,queue=new AndroidQueue(store,undefined,()=>service.repos.settings.get('workspace:target')?.value.state==='applying'||service.repos.settings.get('workspace:controls')?.value.state==='applying'),adbDefault=join(homedir(),'AppData','Local','Shopee Product Sniper','tools','android-sdk','platform-tools','adb.exe');
 const tools=()=>store.cached<{adbPath:string;appiumEndpoint:string}>('android-tools')??{adbPath:process.env.V2_ANDROID_ADB??adbDefault,appiumEndpoint:'http://127.0.0.1:4731'};
 const adb=new AdbClient((args,timeout)=>executeFile(tools().adbPath,args,timeout),()=>readAdbTransportInventory()),coordinator=new AndroidCoordinator(queue,adb,service.root,tools().appiumEndpoint),management=new AndroidManagement(service,queue,coordinator),clear=new LibraryClear(service,queue),notices=new AndroidNotifications(store);
 const recovery=new UploadRecovery(store);
 const gallery=new PhoneGallery(store,queue,adb,s=>coordinator.isBusy(s),(serial,fn)=>coordinator.inspectPhone(serial,fn));
 const publisher=new AndroidPublishingRuntime(service,collector,queue,coordinator,(key,message)=>notices.add(key,message));
 const warmup=new WarmupRuntime(service,queue,coordinator,(key,message)=>notices.add(key,message));
 const engagement=new EngagementRunner(service,queue,coordinator,publisher.publisher,(key,message)=>notices.add(key,message));
 const inventory=new ContentInventory(service,queue,publisher,(noticeKey,message)=>notices.add(noticeKey,message));
 const toolsRevision=()=>store.cached<number>('android-tools-revision')??1;
 const connectionRevision=()=>store.cached<number>('android-system-connection-revision')??1,resultRevision=()=>store.cached<number>('android-system-result-revision')??1;
 const prefix='/api/v1/content',params=(raw:unknown)=>z.object({id:identifier}).parse(raw).id,key=(req:any)=>identifier.parse(req.headers['idempotency-key']);
 const handle=(fn:(req:any)=>unknown)=>async(req:any,reply:any)=>{try{const result=await fn(req);if(result&&typeof result==='object'&&'state' in result&&result.state==='RUNNING')reply.code(202);return result;}catch(e){return reply.code(e instanceof z.ZodError?400:409).send({error:e instanceof Error?e.message:'Android operation failed'});}};
 const command=(req:any,scope:string,fn:()=>unknown)=>store.db.transaction(()=>{const id=key(req),hash=createHash('sha256').update(JSON.stringify([scope,req.params,req.body])).digest('hex'),old=store.cached<{hash:string;result:unknown}>('android-mutation:'+id);if(old){if(old.hash!==hash)throw Error('Idempotency command conflict');return old.result;}const result=fn();store.cache('android-mutation:'+id,{hash,result});return result;}).immediate();
 api.get(prefix+'/android/warmup',handle(()=>warmup.status()));
 api.get(prefix+'/android/engagement',handle(()=>({policy:readEngagementPolicy(store),workDelay:queue.policy().value,executionReady:true,devices:engagement.devices()})));
 api.patch(prefix+'/android/engagement/policy',handle(req=>command(req,'engagement-policy',()=>{const body=z.object({revision:z.number().int().positive(),value:engagementPolicySchema}).strict().parse(req.body);return writeEngagementPolicy(store,body.revision,body.value);})));
  api.post(prefix+'/android/engagement/:serial/resume',handle(async req=>{
  const serial=z.object({serial:z.string().min(1).max(100)}).parse(req.params).serial;
  const {deviceRevision}=z.object({deviceRevision:z.number().int().positive()}).strict().parse(req.body);
  usb=undefined;
  await updateUsb();
  const out=command(req,'engagement-resume',()=>{
   const now=new Date().toISOString(),device=queue.devices().find(d=>d.value.serial===serial);
   if(!device||device.revision!==deviceRevision)throw Error('สถานะเครื่องเปลี่ยนแล้ว กรุณาตรวจใหม่');
   if(coordinator.isBusy(serial)||queue.deviceState(serial).lease||queue.deviceItems(serial,'IN_PROGRESS','UNCERTAIN').length)throw Error('ตรวจผลการกดหัวใจ คอมเมนต์ และอัปโหลดที่ค้างก่อนทำต่อ');
   if(recovery.phone(serial).held)throw Error('พักเครื่องรอตรวจอัปโหลด กรุณาปลดพักในหน้าโทรศัพท์');
   const revision=device.value.paused?queue.putDevice(device.revision,{...device.value,paused:false},'human').revision:device.revision;
   if(engagement.requiresInspection(serial,now)){
    const connected=!!usb&&!usb.error&&usb.devices.some(d=>d.serial===serial&&d.connection==='USB'&&d.state==='DEVICE');
    engagement.resume(serial,revision,{connected,checkedAt:usb?.checkedAt??new Date(0).toISOString()},now);
   }else if(engagement.devices(now).find(d=>d.serial===serial)?.state!=='COMPLETED'){
    store.db.prepare('DELETE FROM meta_cache WHERE key=?').run('android-engagement:runner:'+serial);
   }
   const policy=readEngagementPolicy(store).value;
   if(policy.mode==='scheduled'&&policy.startMode==='afterUpload'&&engagement.devices(now).find(d=>d.serial===serial)?.message==='มีผลอัปโหลดที่ยังไม่ทราบ')acknowledgeEngagementUnknown(store,serial,engagementCycleDate(policy,now),now);
   return engagement.devices(now).find(d=>d.serial===serial)??engagement.status(serial);
  });
  engagement.tick();
  return engagement.devices().find(d=>d.serial===serial)??engagement.status(serial)??out;
 }));
api.patch(prefix+'/android/warmup/policy',handle(req=>command(req,'warmup-policy',()=>{const body=z.object({revision:z.number().int().positive(),value:warmupPolicySchema}).strict().parse(req.body);return warmup.setPolicy(body.revision,body.value);})));
 api.patch(prefix+'/android/warmup/channels/:id',handle(req=>command(req,'warmup-channel',()=>{const id=params(req.params),body=z.object({revision:z.number().int().positive(),value:warmupChannelConfigSchema}).strict().parse(req.body);return warmup.setChannelConfig(id,body.revision,body.value);})));
 api.post(prefix+'/android/warmup/start',handle(req=>warmup.startManual(key(req),req.body)));
 api.post(prefix+'/android/warmup/stop',handle(req=>command(req,'warmup-stop',()=>{const body=z.object({serial:z.string().min(1).max(100).optional()}).strict().parse(req.body??{});return warmup.stopActive(body.serial);})));
 api.get(prefix+'/android/recovery-policy',handle(()=>recovery.status()));
 api.get(prefix+'/android/gallery-policy',handle(()=>galleryPolicy(store)));
 api.patch(prefix+'/android/gallery-policy',handle(req=>command(req,'phone-gallery-policy',()=>{const b=z.object({revision:z.number().int().positive(),value:z.object({afterPost:z.boolean()}).strict()}).strict().parse(req.body);return setGalleryPolicy(store,b.revision,b.value);}))); 
 api.post(prefix+'/android/gallery/:serial/preview',handle(req=>{const serial=z.object({serial:z.string().min(1).max(100)}).parse(req.params).serial,b=z.object({deviceRevision:z.number().int().positive()}).strict().parse(req.body);return gallery.preview(serial,b.deviceRevision);}));
 api.post(prefix+'/android/gallery/clear',handle(req=>{const b=z.object({planId:identifier,deviceRevision:z.number().int().positive(),confirmEraseAll:z.literal(true)}).strict().parse(req.body);return gallery.start(key(req),b.planId,b.deviceRevision);}));
 api.get(prefix+'/android/gallery/operations/:id',handle(req=>gallery.operation(params(req.params))));
 api.get(prefix+'/android/gallery/commands/:id',handle(req=>gallery.command(params(req.params))));
 api.patch(prefix+'/android/recovery-policy',handle(req=>command(req,'upload-recovery-policy',()=>{const body=z.object({revision:z.number().int().positive(),value:recoveryPolicySchema}).strict().parse(req.body);return recovery.setPolicy(body.revision,body.value);}))); 
 api.post(prefix+'/android/recovery/:serial/resume',handle(req=>command(req,'upload-recovery-resume',()=>{
  const serial=z.object({serial:z.string().min(1).max(100)}).parse(req.params).serial,body=z.object({revision:z.number().int().positive(),deviceRevision:z.number().int().positive(),checked:z.literal(true)}).strict().parse(req.body);
  const held=recovery.phone(serial),device=queue.devices().find(d=>d.value.serial===serial);if(!device||device.revision!==body.deviceRevision||!held.held||held.revision!==body.revision)throw Error('สถานะพักเปลี่ยนแล้ว กรุณาอ่านค่าล่าสุด');
  if(coordinator.isBusy(serial)||queue.deviceState(serial).lease||queue.deviceItems(serial,'IN_PROGRESS','UNCERTAIN').length>0)throw Error('ตรวจงานที่กำลังทำหรือยังไม่ทราบผลก่อนปลดพัก');
  if(!queue.switchingReady(serial)||!usb||usb.error||Date.now()-Date.parse(usb.checkedAt)>15000||!usb.devices.some(d=>d.serial===serial&&d.connection==='USB'&&d.state==='DEVICE'))throw Error('ตรวจ USB และบัญชีของเครื่องใหม่ก่อนปลดพัก');
  const checked=store.cached<{inspection:{shopee:{version:string|null}};proof:{serial:string;accountId:string;username:string;verifiedAt:string}}>('device-inspection:'+serial),proof=checked?.proof;
  if(!checked?.inspection.shopee.version||!proof||proof.serial!==serial||proof.username!==proof.accountId||!Number.isFinite(Date.parse(proof.verifiedAt))||Date.now()-Date.parse(proof.verifiedAt)<0||Date.now()-Date.parse(proof.verifiedAt)>300000||!queue.bindings().some(b=>b.value.serial===serial&&b.value.accountId===proof.accountId&&b.value.enabled&&!b.value.paused))throw Error('ตรวจบัญชีบนเครื่องนี้ใหม่ก่อนปลดพัก');
  return recovery.resume(queue,serial,body.revision,body.deviceRevision);
 })));
 api.get(prefix+'/android/completion-window',handle(()=>queue.completionWindow()));
 api.post(prefix+'/android/completion-window',handle(req=>command(req,'completion-window',()=>{const body=z.object({revision:z.number().int().positive(),value:completionWindowInputSchema.nullable()}).strict().parse(req.body);return queue.setCompletionWindow(body.revision,body.value);})));
 api.get(prefix+'/android/test-window',handle(()=>queue.testWindow()));
 api.get(prefix+'/android/upload-order',handle(()=>queue.uploadOrder()));
 api.patch(prefix+'/android/work-delay',handle(req=>command(req,'work-delay',()=>{
  const body=z.object({revision:z.number().int().positive(),preset:workDelayPresetSchema}).strict().parse(req.body);
  if(service.repos.settings.get('workspace:controls')?.value.state==='applying'||service.repos.settings.get('workspace:target')?.value.state==='applying')throw Error('รอปรับใช้ค่าร่วมก่อน');
  const p=WORK_DELAY_PRESETS[body.preset];
  return queue.setWorkDelay(body.revision,p.minDelaySeconds,p.maxDelaySeconds);
 })));
 api.patch(prefix+'/android/upload-order',handle(req=>command(req,'upload-order',()=>{const body=z.object({revision:z.number().int().positive(),value:uploadOrderSchema}).strict().parse(req.body);return queue.setUploadOrder(body.revision,body.value);}))); 
 api.patch(prefix+'/android/test-window',handle(req=>command(req,'test-window',()=>{if(!recoveryReady())throw Error('Content recovery needs attention');const body=z.object({revision:z.number().int().positive(),value:testWindowInputSchema.nullable()}).strict().parse(req.body);return queue.setTestWindow(body.revision,body.value);}))); 
 api.get(prefix+'/android/system/diagnostics',handle(()=>setupDiagnostics(service.root,service.settings().pythonPath,tools())));
 let usb:{checkedAt:string;devices:Awaited<ReturnType<typeof readAdbTransportInventory>>;error:string|null}|undefined,usbRead:Promise<void>|undefined;
 const updateUsb=async()=>{if(!queue.devices().length||usb&&Date.now()-Date.parse(usb.checkedAt)<10000)return;if(!usbRead)usbRead=(async()=>{try{usb={checkedAt:new Date().toISOString(),devices:await readAdbTransportInventory(),error:null};}catch{usb={checkedAt:new Date().toISOString(),devices:[],error:'อ่านการเชื่อมต่อ USB ไม่ได้'};}})().finally(()=>{usbRead=undefined;});await usbRead;};
 api.get(prefix+'/android',handle(async(req)=>{
  const query=z.object({summary:z.enum(['1']).optional(),view:z.enum(['devices']).optional()}).refine(value=>!(value.summary&&value.view),'Choose one Android read projection').parse(req.query),summary=query.summary==='1',devicesView=query.view==='devices';
  if(summary)void updateUsb();else await updateUsb();
  const status=management.status(!summary),channelQueue:Record<string,{ready:number;verified:number;uncertain:number;active:boolean;verifiedItems:Array<{packageId:string;localDate:string;shopId:string;itemId:string;cleanup:string}>}>={};
  if(devicesView){
   for(const row of status.channels)channelQueue[row.channel.id]={ready:0,verified:0,uncertain:0,active:false,verifiedItems:[]};
   for(const item of status.queue){const value=channelQueue[item.channelId]??={ready:0,verified:0,uncertain:0,active:false,verifiedItems:[]};if(item.state==='READY')value.ready++;if(item.state==='VERIFIED'){value.verified++;value.verifiedItems.push({packageId:item.packageId,localDate:item.localDate,shopId:item.shopId,itemId:item.itemId,cleanup:item.cleanup});}if(item.state==='UNCERTAIN')value.uncertain++;if(['IN_PROGRESS','UNCERTAIN'].includes(item.state))value.active=true;}
  }
  const submissions=summary||devicesView?[]:(store.db.prepare("SELECT json FROM publication_receipts WHERE kind='submitted'").all() as {json:string}[]).map(r=>JSON.parse(r.json) as {channelId?:string});
  const submissionCounts:Record<string,number>={};
  if(devicesView)for(const row of store.db.prepare("SELECT json_extract(json,'$.channelId') channel_id,count(*) n FROM publication_receipts WHERE kind='submitted' GROUP BY json_extract(json,'$.channelId')").all() as {channel_id:string|null;n:number}[])if(row.channel_id)submissionCounts[row.channel_id]=row.n;
  const lightweight=summary||devicesView,blockedQueue=summary?(store.db.prepare("SELECT json FROM android_queue WHERE state='BLOCKED' ORDER BY rowid").all() as {json:string}[]).map(r=>JSON.parse(r.json) as import('./contracts.js').QueueItem):[];
  return {...status,queue:devicesView?[]:summary?blockedQueue:status.queue,...(devicesView?{channelQueue,submissionCounts}:{}),recovery:recovery.status(status.devices.map(d=>d.value.serial)),galleryPolicy:galleryPolicy(store),channels:lightweight?status.channels.map(c=>({...c,channel:compactChannel(c.channel)})):status.channels,devices:status.devices.map(d=>{const found=usb?.devices.find(v=>v.serial===d.value.serial);return {...d,usb:{state:!usb||usb.error?'UNKNOWN':found?.connection==='USB'&&found.state==='DEVICE'?'CONNECTED':found?.state==='UNAUTHORIZED'?'UNAUTHORIZED':'DISCONNECTED',checkedAt:usb?.checkedAt??null,error:usb?.error??null}};}),productUsage:lightweight?{}:Object.fromEntries([...new Map(status.queue.map(j=>[j.shopId+':'+j.itemId,j])).values()].map(j=>[j.shopId+':'+j.itemId,productUsage(service.repos,store,j.shopId,j.itemId)])),tools:tools(),toolsRevision:toolsRevision(),connectionRevision:connectionRevision(),resultRevision:resultRevision(),credentialRevision:store.cached<number>('android-meta-credential-revision')??1,receipts:lightweight?[]:(store.db.prepare("SELECT json FROM publication_receipts WHERE kind='published'").all() as {json:string}[]).map(r=>JSON.parse(r.json)),submissions,backlog:lightweight?[]:(store.db.prepare("SELECT json FROM packages p WHERE json_extract(p.json,'$.status')='READY' AND json_extract(p.json,'$.localDate')<? AND NOT EXISTS(SELECT 1 FROM android_queue q WHERE q.package_id=p.id) AND NOT EXISTS(SELECT 1 FROM publication_receipts r WHERE r.package_id=p.id AND r.kind IN ('uncertain','published','submitted')) AND NOT EXISTS(SELECT 1 FROM library_tombstones t WHERE t.job_id=p.job_id) ORDER BY p.rowid DESC").all(bangkokDate(new Date().toISOString())) as {json:string}[]).map(r=>JSON.parse(r.json)),notificationSettings:notices.settings(),notificationError:store.cached('android-notification-error')??null,notices:notices.list()};
 }));
 api.patch(prefix+'/android/system/connection',handle(req=>command(req,'system-connection',()=>{const body=z.object({revision:z.number().int().positive(),value:settingsSchema}).strict().parse(req.body);if(body.revision!==connectionRevision())throw Error('Connection revision conflict');if(service.preparing.size||store.runs().some(r=>r.state==='RUNNING')||service.hasUnresolvedJobs())throw Error('พักและจัดการงานค้างก่อนเปลี่ยนการเชื่อมต่อ');const current=service.settings();if(body.value.directPrompt&&JSON.stringify(body.value.directPrompt)!==JSON.stringify(current.directPrompt)||body.value.promptTemplates&&JSON.stringify(body.value.promptTemplates)!==JSON.stringify(current.promptTemplates))throw Error('แก้โปรไฟล์/Prompt ผ่านฟอร์มแยก');store.putSettings({...current,...body.value,resultCheckDelaySeconds:current.resultCheckDelaySeconds??180,resultCheckMaxRetries:current.resultCheckMaxRetries??3,promptTemplates:current.promptTemplates!});store.cache('android-system-connection-revision',body.revision+1);return service.settings();})));
 api.patch(prefix+'/android/system/result-check',handle(req=>command(req,'system-result-check',()=>{const body=z.object({revision:z.number().int().positive(),delaySeconds:z.number().int().min(30).max(RESULT_RECEIVE_DEADLINE_SECONDS),maxChecks:z.number().int().min(0).max(10).optional()}).strict().parse(req.body);if(body.revision!==resultRevision())throw Error('Result check revision conflict');store.putSettings({...service.settings(),resultCheckDelaySeconds:body.delaySeconds,resultCheckMaxRetries:body.maxChecks??service.settings().resultCheckMaxRetries??3});for(const row of store.db.prepare("SELECT json FROM meta_requests WHERE status IN ('SUBMITTING','SUBMITTED','WAITING') AND json_extract(json,'$.recovery.scope')='job' AND coalesce(json_extract(json,'$.recovery.exhausted'),0)=0 AND json_extract(json,'$.recovery.windowDeadline') IS NULL AND json_extract(json,'$.recovery.nextCheckAt') IS NOT NULL ORDER BY rowid").all() as {json:string}[]){const r=hydratePromptJson<import('../content/contracts.js').MetaRequest>(store.db,row.json);if(r.recovery?.scope==='job'&&!r.recovery.exhausted&&!r.recovery.windowDeadline&&r.recovery.nextCheckAt){r.recovery.nextCheckAt=new Date(Date.now()+body.delaySeconds*1000).toISOString();store.putRequest(r);}}store.cache('android-system-result-revision',body.revision+1);return {delaySeconds:body.delaySeconds,maxChecks:body.maxChecks??service.settings().resultCheckMaxRetries??3};})));
 api.patch(prefix+'/android/notifications',handle(req=>command(req,'notifications',()=>{const body=z.object({revision:z.number().int().positive(),value:z.unknown()}).strict().parse(req.body);return notices.setSettings(body.revision,body.value); })));
 api.get(prefix+'/android/devices/discover',handle(async()=>({devices:await adb.devices()})));
 api.post(prefix+'/android/devices',handle(req=>command(req,'device',()=>{const body=z.object({revision:z.number().int().min(0),device:deviceSchema}).strict().parse(req.body);if(coordinator.isBusy(body.device.serial)&&queue.devices().find(d=>d.value.serial===body.device.serial)?.value.systemPort!==body.device.systemPort)throw Error('รอจุดปลอดภัยก่อนเปลี่ยนพอร์ต');return queue.putDevice(body.revision,body.device,'human');})));
 api.patch(prefix+'/android/policy',handle(req=>{
  const body=z.object({revision:z.number().int().positive(),value:androidPolicySchema}).strict().parse(req.body);
  if(body.value.dailyLimit!==Number(service.repos.settings.get('api:daily-target')?.value.count??20))throw Error('ปรับเพดานผ่านเป้ารายวันส่วนกลาง');
  const id=key(req),hash=createHash('sha256').update(JSON.stringify(body)).digest('hex'),commandKey='controls-legacy:'+id,prior=service.repos.settings.get(commandKey)?.value;
  if(prior&&prior.hash!==hash)throw Error('Policy action conflict');
  const cached=store.cached<{hash:string;result:unknown}>('android-mutation:'+id);if(cached){if(cached.hash!==hash)throw Error('Policy action conflict');const controls=service.repos.settings.get('workspace:controls')?.value;if(controls?.state==='applying'&&controls.legacyActionId===id)service.repos.settings.set({key:'workspace:controls',value:{...controls,state:'applied'}});return cached.result;}
  if(!prior){if(queue.policy().revision!==body.revision)throw Error('Policy revision conflict');const current=service.repos.settings.get('workspace:controls')?.value;if(current?.state==='applying')throw Error('รอปรับใช้ค่าร่วมก่อน');collector.transaction(()=>{service.repos.settings.set({key:'workspace:controls',value:{revision:Number(current?.revision??0)+1,state:'applying',legacyActionId:id,legacyPolicy:body.value,desired:{scan:(current?.desired as {scan?:boolean}|undefined)?.scan??true,production:body.value.enabled&&body.value.productionEnabled,upload:body.value.enabled&&body.value.publishingEnabled}}});service.repos.settings.set({key:commandKey,value:{hash}});})();}
  const result=store.db.transaction(()=>{const currentPolicy=queue.policy(),result=prior&&currentPolicy.revision!==body.revision&&JSON.stringify(currentPolicy.value)===JSON.stringify(body.value)?currentPolicy:queue.setPolicy(body.revision,body.value);store.cache('android-mutation:'+id,{hash,result});return result;})();
  const current=service.repos.settings.get('workspace:controls')!.value;service.repos.settings.set({key:'workspace:controls',value:{...current,state:'applied'}});return result;
 }));
 api.patch(prefix+'/android/tools',handle(req=>command(req,'tools',()=>{if(queue.policy().value.publishingEnabled||queue.devices().some(d=>coordinator.isBusy(d.value.serial)))throw Error('พักระบบโพสต์ก่อนเปลี่ยนเครื่องมือ');const body=z.object({revision:z.number().int().positive(),value:z.object({adbPath:z.string().min(1).max(1024),appiumEndpoint:z.string().refine(s=>{try{const u=new URL(s);return u.protocol==='http:'&&u.hostname==='127.0.0.1'&&!u.username&&!u.password&&!u.search&&!u.hash&&!!u.port&&u.pathname==='/';}catch{return false;}})}).strict()}).strict().parse(req.body);if(body.revision!==toolsRevision())throw Error('Tools revision conflict');store.cache('android-tools',body.value);store.cache('android-tools-revision',body.revision+1);coordinator.endpoint=body.value.appiumEndpoint;return body.value;})));
 api.post(prefix+'/android/devices/:id/inspect',handle(async req=>{const body=z.object({resumeUpload:z.boolean().optional()}).strict().parse(req.body??{}),serial=params(req.params);const commandId=key(req);if(store.cached('android-command:'+commandId))return management.inspect(commandId,serial);if(body.resumeUpload)await publisher.finishUnacknowledged(serial,true);return management.inspect(key(req),serial);}));
 api.post(prefix+'/android/onboarding',handle(req=>{const body=z.object({serial:identifier,accountId:accountUsername.optional()}).strict().parse(req.body);return management.inspect(key(req),body.serial,true,body.accountId);}));
 api.post(prefix+'/android/onboarding/:id/preview',handle(req=>management.preview(params(req.params),z.object({accountId:accountUsername}).strict().parse(req.body).accountId)));
 api.post(prefix+'/android/channels/:id/move',handle(req=>management.move(key(req),params(req.params),req.body)));
 api.get(prefix+'/android/operations/:id',handle(req=>management.operation(params(req.params))));
 api.post(prefix+'/android/onboarding/finalize',{bodyLimit:96*1024},handle(req=>management.finalize(key(req),req.body)));
 api.patch(prefix+'/android/channels/:id/state',handle(req=>command(req,'channel-state',()=>{const body=z.object({revision:z.number().int().min(0),state:z.enum(['ACTIVE','PAUSED'])}).strict().parse(req.body);return management.setState(params(req.params),body.revision,body.state);}))); 
 api.patch(prefix+'/android/bindings/:id',handle(req=>command(req,'binding',()=>{const body=z.object({revision:z.number().int().positive(),value:bindingSchema}).strict().parse(req.body),old=queue.bindings().find(b=>b.value.channelId===params(req.params));if(!old||params(req.params)!==body.value.channelId||old.value.serial!==body.value.serial||old.value.accountId!==body.value.accountId||old.value.channelRevision!==body.value.channelRevision)throw Error('ย้ายเครื่องผ่านการตรวจ binding ใหม่เท่านั้น');return queue.putBinding(body.revision,body.value,'human');})));
 api.post(prefix+'/android/devices/:id/order',handle(req=>command(req,'order',()=>{const body=z.object({deviceRevision:z.number().int().positive(),channelIds:z.array(identifier).max(100)}).strict().parse(req.body),serial=params(req.params),device=queue.devices().find(d=>d.value.serial===serial),bindings=queue.bindings().filter(b=>b.value.serial===serial&&channelControl(store,b.value.channelId).state!=='ARCHIVED');if(!device||device.revision!==body.deviceRevision||new Set(body.channelIds).size!==bindings.length||body.channelIds.length!==bindings.length||bindings.some(b=>!body.channelIds.includes(b.value.channelId)))throw Error('Device order revision conflict');if(coordinator.isBusy(serial))throw Error('รอจุดปลอดภัยก่อนจัดลำดับ');for(const b of bindings)store.db.prepare('UPDATE android_bindings SET revision=?,json=? WHERE channel_id=?').run(b.revision+1,JSON.stringify({...b.value,order:body.channelIds.indexOf(b.value.channelId)+1}),b.value.channelId);for(const b of bindings)store.db.prepare('INSERT INTO android_binding_revisions VALUES(?,?,?)').run(b.value.channelId,b.revision+1,JSON.stringify({...b.value,order:body.channelIds.indexOf(b.value.channelId)+1}));queue.putDevice(device.revision,device.value);return {ordered:body.channelIds};})));
 api.post(prefix+'/android/queue/:id/reconcile',handle(req=>{const id=params(req.params),item=queue.item(id);if(!item)throw Error('Queue item missing');return management.launch(key(req),'reconcile',item.serial,{id},()=>publisher.reconcile(id));}));
 api.post(prefix+'/android/queue/:id/revalidate',handle(async req=>{if(!recoveryReady())throw Error('Content recovery needs attention; queue admission is stopped');const body=z.object({expectedUpdatedAt:z.iso.datetime().nullable(),resumeInterrupted:z.boolean().optional().default(false)}).strict().parse(req.body),id=params(req.params),item=queue.item(id),device=item?queue.devices().find(d=>d.value.serial===item.serial):undefined;if(body.resumeInterrupted&&device?.value.paused){await updateUsb();if(!usb||usb.error||Date.now()-Date.parse(usb.checkedAt)>15000||!usb.devices.some(d=>d.serial===device.value.serial&&d.connection==='USB'&&d.state==='DEVICE'))throw Error('เชื่อมต่อ USB ของเครื่องที่หยุดก่อนนำกลับเข้าคิว');}return command(req,'queue-revalidate',()=>publisher.revalidate(id,body.expectedUpdatedAt,undefined,body.resumeInterrupted));}));
 api.post(prefix+'/android/queue/:id/remove',handle(req=>command(req,'queue-remove',()=>{
  const id=params(req.params),body=z.object({expectedUpdatedAt:z.iso.datetime()}).strict().parse(req.body),item=queue.item(id);
  if(!item||item.updatedAt!==body.expectedUpdatedAt)throw Error('สถานะคิวเปลี่ยนแล้ว กรุณาอ่านข้อมูลล่าสุด');
  if(!['READY','BLOCKED'].includes(item.state)||item.attemptId||queue.deviceState(item.serial).lease?.packageId===id||store.db.prepare("SELECT 1 FROM publication_receipts WHERE package_id=? AND kind IN ('uncertain','post-intent','submitted','published')").get(id))throw Error('นำออกได้เฉพาะงานที่ยังไม่เริ่มส่ง');
  queue.suppress(item.dailySetId,item.shopId+':'+item.itemId,item.channelId,key(req));
  return {packageId:id,state:queue.item(id)?.state??'SUPPRESSED'};
 })));
 api.post(prefix+'/android/queue/:id/finalize-exhausted',handle(req=>command(req,'queue-finalize-exhausted',()=>{
  const id=params(req.params),body=z.object({expectedUpdatedAt:z.iso.datetime(),deviceRevision:z.number().int().positive()}).strict().parse(req.body),item=queue.item(id),device=item?queue.devices().find(d=>d.value.serial===item.serial):undefined;
  if(!item||item.updatedAt!==body.expectedUpdatedAt||!device||device.revision!==body.deviceRevision)throw Error('สถานะคิวหรือโทรศัพท์เปลี่ยนแล้ว กรุณาอ่านข้อมูลล่าสุด');
  if(coordinator.isBusy(item.serial)||queue.deviceState(item.serial).lease)throw Error('รอโทรศัพท์ว่างก่อนปิดงานเดิม');
  const result=recovery.finalizeBlockedExhausted(item);queue.suppress(item.dailySetId,item.shopId+':'+item.itemId,item.channelId,key(req));
  return {packageId:id,state:queue.item(id)?.state??'SUPPRESSED',serial:item.serial,newHold:result.newHold,phone:result.phone};
 })));
 const bulkFilterSchema=libraryWorkspaceQuery.omit({cursor:true,limit:true,clip:true});
 const bulkEntrySchema=z.object({packageId:identifier,expectedUpdatedAt:z.iso.datetime().nullable(),title:z.string(),serial:z.string().nullable()}).strict();
 const bulkPreview=(raw:unknown)=>{const filters=bulkFilterSchema.parse(raw),at=new Date().toISOString(),clips=inventory.clips(at),queueOrder=filters.state&&filters.state!=='READY'?[]:queue.forecast(at).map(item=>item.packageId),rows=libraryWorkspace(store,service.root,filters,at,clips,queueOrder,true).rows.filter(row=>filters.state==='FAILED'||row.queue?.state!=='FAILED'&&row.state!=='FAILED');
  const eligible:Array<z.infer<typeof bulkEntrySchema>>=[],rejected:Array<{packageId:string|null;title:string;reason:string}>=[];
  for(const row of rows){const productId=row.product.shopId+':'+row.product.itemId;let reason:string|null=null;if(!row.packageId)reason='ยังไม่มีแพ็กเกจอัปโหลด';else if(row.cleared||!row.videoAvailable)reason='ไฟล์วิดีโอไม่พร้อม';else if(!row.deviceId||!row.channel.accountId)reason='ปลายทางหรือบัญชียังไม่พร้อม';else if(row.queue)reason=recovery.requeueEligibility(row.queue).reason;else if(row.state!=='RECEIVED')reason='สถานะนี้นำกลับคิวไม่ได้';else if(isUnknownProviderFailure(store,row.channel.id,productId))reason='งานมีหลักฐานการส่งหรือผลยังไม่แน่ชัด';else if(isProductRetired(store,productId))reason='สินค้านี้พักใช้ทุกช่องอยู่';if(reason)rejected.push({packageId:row.packageId,title:row.product.title,reason});else eligible.push({packageId:row.packageId!,expectedUpdatedAt:row.queue?.updatedAt??null,title:row.product.title,serial:row.deviceId});}
  const token=createHash('sha256').update(JSON.stringify([filters,eligible])).digest('hex');return {token,filters,eligible,rejected,total:rows.length,uploadEnabled:queue.policy().value.publishingEnabled};};
 api.post(prefix+'/android/queue/requeue-preview',handle(req=>bulkPreview(z.object({filters:bulkFilterSchema}).strict().parse(req.body).filters)));
 api.post(prefix+'/android/queue/requeue-all',handle(async req=>{if(!recoveryReady())throw Error('Content recovery needs attention; queue admission is stopped');const body=z.object({filters:bulkFilterSchema,token:z.string().regex(/^[a-f0-9]{64}$/),entries:z.array(bulkEntrySchema).max(5000),resumeDevices:z.boolean().default(true)}).strict().parse(req.body),expected=createHash('sha256').update(JSON.stringify([body.filters,body.entries])).digest('hex');if(expected!==body.token)throw Error('รายการยืนยันไม่ตรงกับรายการตัวอย่าง');await updateUsb();return command(req,'queue-requeue-all',()=>{const succeeded:Array<{packageId:string;resumedDevice:boolean}>=[],rejected:Array<{packageId:string;reason:string}>=[];for(const entry of body.entries)try{const item=queue.item(entry.packageId),serial=item?.serial??entry.serial,device=serial?queue.devices().find(d=>d.value.serial===serial):undefined;if(body.resumeDevices&&device?.value.paused&&(!usb||usb.error||Date.now()-Date.parse(usb.checkedAt)>15000||!usb.devices.some(d=>d.serial===serial&&d.connection==='USB'&&d.state==='DEVICE')))throw Error('โทรศัพท์ไม่ได้เชื่อมต่อ USB');const result=publisher.revalidate(entry.packageId,entry.expectedUpdatedAt,undefined,body.resumeDevices);succeeded.push({packageId:entry.packageId,resumedDevice:'resumedDevice' in result&&result.resumedDevice===true});}catch(e){rejected.push({packageId:entry.packageId,reason:e instanceof Error?e.message:'นำกลับคิวไม่สำเร็จ'});}return {succeeded,rejected,uploadEnabled:queue.policy().value.publishingEnabled};});}));
 api.post(prefix+'/android/channels/:id/remove-preview',handle(req=>{const id=params(req.params);return {control:channelControl(store,id),...clear.preview({channelId:id,removeChannel:true})};}));
 api.post(prefix+'/android/channels/:id/remove',handle(req=>{const body=z.object({revision:z.number().int().min(0),token:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body),id=params(req.params),scope={channelId:id,removeChannel:true},commandId=key(req),hash=createHash('sha256').update(JSON.stringify([id,body])).digest('hex'),prior=store.cached<{hash:string;operationId:string}>('remove-command:'+commandId);if(prior){if(prior.hash!==hash)throw Error('Removal command conflict');return clear.operation(prior.operationId);}const op=store.db.transaction(()=>{if(clear.preview(scope).token!==body.token)throw Error('ดูรายการลบใหม่ก่อนยืนยัน');setChannelControl(store,id,body.revision,'ARCHIVED','human');const created=clear.execute(scope,body.token,commandId,true);store.cache('remove-command:'+commandId,{hash,operationId:created.id});return created;}).immediate();return clear.process(op);}));
 const scopeSchema=z.object({channelId:identifier.optional(),publishedOnly:z.boolean().optional(),jobId:identifier.optional()}).strict();
 api.post(prefix+'/library/clear-preview',handle(req=>clear.preview(scopeSchema.parse(req.body??{}))));
 api.post(prefix+'/library/clear',handle(req=>{const body=z.object({scope:scopeSchema,token:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body);if(body.scope.jobId)return clear.execute(body.scope,body.token,key(req));const op=clear.execute(body.scope,body.token,key(req),true);void clear.resumeCooperatively().catch(e=>notices.add('cleanup-'+op.id,e instanceof Error?e.message:'Cleanup failed'));return op;}));
 api.get(prefix+'/library/clear-operations/:id',handle(req=>clear.operation(params(req.params))));
 api.post(prefix+'/android/notices/:id/acknowledge',handle(req=>command(req,'notice',()=>{notices.acknowledge(params(req.params));return {acknowledged:true};})));
 let timer:ReturnType<typeof setTimeout>|undefined,busy=false,closing=false,lastRefillKey='',lastRefill:{created:number;reason:string|null}={created:0,reason:null},lastEventRowid=0,lastTickStamp='',lastTickCheckedAt=0,nextTickDueAt=0;
 const androidTickStamp=()=>{
  const nowIso=new Date().toISOString(),day=bangkokDate(nowIso),target=service.repos.settings.get('workspace:target')?.value,controls=service.repos.settings.get('workspace:controls')?.value,round=service.repos.rounds.latestNormal();
  return [store.db.pragma('data_version',{simple:true}),(store.db.prepare('SELECT total_changes() c').get() as {c:number}).c,day,new Date(Date.now()+7*3600000).getUTCHours()>=23?1:0,recoveryReady()?1:0,target?.revision??0,target?.state??'',controls?.revision??0,controls?.state??'',round?.roundId??'',round?.status??'',coordinator.isBusy('')?1:0].join(':');
 };
 const nextAndroidWakeAt=()=>{
  let min=Date.now()+30000;
  try{
   for(const row of store.db.prepare("SELECT json_extract(json,'$.nextEligibleAt') at FROM android_device_state WHERE json_extract(json,'$.nextEligibleAt') IS NOT NULL").all() as {at:string}[]){
    const ms=Date.parse(row.at);if(Number.isFinite(ms)&&ms<min)min=ms;
   }
   if(store.db.prepare("SELECT 1 FROM android_queue WHERE state IN ('READY','IN_PROGRESS') LIMIT 1").get())return Date.now();
  }catch{/* ignore */}
  return min;
 };
 const tick=async()=>{if(busy||closing)return;const nowMs=Date.now(),curStamp=androidTickStamp();if(lastTickStamp&&curStamp===lastTickStamp&&nowMs-lastTickCheckedAt<30000&&nowMs<nextTickDueAt)return;lastTickStamp='';busy=true;try{
  if(!recoveryReady()){notices.tick();return;}if(rolloverDailyProduction(service)){freezeDailyProductSetCarryover(service);const stamp=store.db.prepare("SELECT count(*) c,coalesce(max(rowid),0) m FROM meta_cache WHERE (key>='product-retirement:' AND key<'product-retirement;') OR (key>='product-restored:' AND key<'product-restored;') OR (key>='product-restored-day:' AND key<'product-restored-day;')").get() as {c:number;m:number},refillKey=stamp.c===0?'none':[bangkokDate(new Date().toISOString()),stamp.c,stamp.m,service.repos.rounds.latestNormal()?.roundId??'',service.repos.settings.get('workspace:target')?.value.revision??0,service.repos.settings.get('workspace:target')?.value.state??'',service.repos.settings.get('workspace:controls')?.value.state??''].join(':'),refill=refillKey==='none'?{created:0,reason:null}:refillKey===lastRefillKey?lastRefill:(lastRefillKey=refillKey,lastRefill=replenishRetiredProducts(service));if(refill.reason)notices.add('retirement-refill-'+bangkokDate(new Date().toISOString())+'-'+refill.reason,refill.reason);}const policy=queue.policy().value;if(policy.enabled&&(policy.productionEnabled||policy.publishingEnabled))await inventory.admit();if(policy.enabled&&policy.productionEnabled&&rolloverDailyProduction(service)){const now=new Date().toISOString(),daily=service.selection.read(now);
   const scanReady=daily.readiness.state==='ready'||daily.readiness.state==='partial-ready';
   if(daily.dailySetId&&daily.localDate===bangkokDate(now)&&scanReady){const ready=store.channels().filter(c=>{const r=management.readiness(c);return r.control.state==='ACTIVE'&&r.ready;}).map(c=>c.id);
    const pairs=dailyProductionPairs(service,inventory,ready,now);
    const fingerprint=createHash('sha256').update(JSON.stringify([daily.dailySetId,daily.selectionRevisionId,service.repos.settings.get('workspace:target')?.value.revision??0,pairs])).digest('hex');
    if(Object.values(pairs).some(keys=>keys.length)&&new Date(Date.now()+7*3600000).getUTCHours()<23)try{assertAccountAvailable(service.root);assertNoAccountLimit(store);startDaily(service,'auto-'+fingerprint,now,undefined,Object.keys(pairs),{daily,purpose:'daily',pairs});}catch(e){notices.add('production-'+daily.dailySetId+'-'+(e as Error).message,(e as Error).message);}
   }
  }
  publisher.tick(false);warmup.tick();engagement.tick();void clear.resumeCooperatively({background:true}).catch(e=>notices.add('cleanup-runtime',e instanceof Error?e.message:'Cleanup failed'));const maxEventRowid=(store.db.prepare('SELECT coalesce(max(rowid),0) m FROM android_events').get() as {m:number}).m;if(maxEventRowid<lastEventRowid)lastEventRowid=0;if(maxEventRowid>lastEventRowid){for(const row of store.db.prepare('SELECT json FROM android_events WHERE rowid>? ORDER BY rowid DESC LIMIT 200').all(lastEventRowid) as {json:string}[]){const event=JSON.parse(row.json) as {id:string;kind:string;error:string|null};if(Boolean(event.error)||['blocked','uncertain','failed'].includes(event.kind))notices.add(event.id,event.error??'ต้องจัดการคิวโพสต์');}lastEventRowid=maxEventRowid;}
  const now=new Date().toISOString();if(new Date(Date.now()+7*3600000).getUTCHours()>=23){const day=bangkokDate(now),sent=(store.db.prepare("SELECT count(*) n FROM android_queue WHERE state IN ('VERIFIED','SENT') AND COALESCE(json_extract(json,'$.admission.localDate'),json_extract(json,'$.localDate'))=?").get(day) as {n:number}).n,uncertain=(store.db.prepare("SELECT count(*) n FROM android_queue WHERE state='UNCERTAIN'").get() as {n:number}).n;notices.add('summary-'+day,'สรุปวันนี้: ส่งอัปโหลดแล้ว '+sent+' คลิป · ยังไม่ทราบผล '+uncertain+' คลิป','summary');}
  for(const op of store.db.prepare("SELECT id,json_extract(json,'$.error') error FROM content_operations WHERE kind>='android-' AND kind<'android.' AND json_extract(json,'$.state')='NEEDS_ACTION'").all() as {id:string;error:string|null}[])notices.add('operation-'+op.id,op.error??'ต้องตรวจโทรศัพท์');
  notices.tick();lastTickCheckedAt=Date.now();nextTickDueAt=nextAndroidWakeAt();lastTickStamp=androidTickStamp();
 }finally{busy=false;}};
 api.addHook('onReady',async()=>{if(warmServices)void coordinator.startServices().catch(()=>api.log.warn('Android local service startup failed; inspect setup diagnostics before using phones'));void updateUsb();const schedule=()=>{if(closing)return;timer=setTimeout(()=>{void tick().catch(e=>notices.add('runtime-'+(e as Error).message,(e as Error).message)).finally(schedule);},3000);timer.unref();};schedule();});
 const stop=async()=>{closing=true;if(timer)clearTimeout(timer);await clear.stop();await gallery.stop();const publishing=publisher.stop();const warming=warmup.stop();const engaging=engagement.stop();await publishing;await warming;await engaging;await coordinator.stop();await management.stop();await notices.stop();};api.addHook('onClose',stop);
 return {queue,coordinator,management,clear,notices,publisher,warmup,engagement,inventory,stop,usb:async()=>{void updateUsb();return queue.devices().map(d=>({serial:d.value.serial,connected:!!usb&&!usb.error&&usb.devices.some(v=>v.serial===d.value.serial&&v.connection==='USB'&&v.state==='DEVICE')}));}};
}
