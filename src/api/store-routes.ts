import type {FastifyInstance,FastifyReply} from 'fastify';
import {z,ZodError} from 'zod';
import type {ApiServerOptions} from './server.js';
import {keySchema} from '../contracts.js';
import {createStoreOnboarding} from '../stores/onboarding.js';
import {bangkokDate} from '../core/use-events.js';
import {extractStoreLinks,StoreLinkError} from '../stores/link-resolver.js';
import {planDailyStoreQueue,updateScanPolicy} from '../core/store-workspace.js';
import {promptCategorySchema} from '../core/categories.js';

export function registerStoreRoutes(api:FastifyInstance,options:ApiServerOptions){
 const service=createStoreOnboarding(options.db,options.repos),id=z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),param=z.object({id}),storeParam=z.object({key:keySchema});
 const fail=(reply:FastifyReply,error:unknown)=>reply.code(error instanceof StoreLinkError&&error.code==='not-found'?404:error instanceof StoreLinkError&&['preview-changed','idempotency-conflict','identity-conflict'].includes(error.code)?409:error instanceof StoreLinkError||error instanceof ZodError?400:500).send({error:error instanceof StoreLinkError?error.code:error instanceof ZodError?'invalid-input':'internal-error'});
 api.get('/api/v1/store-onboardings',()=>({operations:service.list().map(({input,...op})=>op),lastError:service.lastError()??null,runtimeAvailable:!!options.storeWake}));
 api.delete('/api/v1/store-onboardings/last-error',()=>{service.clearLastError();return {ok:true};});
 api.post('/api/v1/store-onboardings',async(request,reply)=>{try{const body=z.object({input:z.string().trim().min(1).max(8192),actionId:id}).strict().parse(request.body);const operation=service.queue(body.input,body.actionId);options.storeWake?.();const {input,...visible}=operation;return reply.code(202).send({operation:visible});}catch(e){if(e instanceof StoreLinkError&&e.code==='choose-one-link')return reply.code(400).send({error:e.code,links:extractStoreLinks((request.body as {input?:string}).input??'')});return fail(reply,e);}});
 api.get('/api/v1/store-onboardings/:id',async(request,reply)=>{try{const op=service.get(param.parse(request.params).id);if(!op)throw new StoreLinkError('not-found');const {input,...visible}=op;return {operation:visible};}catch(e){return fail(reply,e);}});
 api.post('/api/v1/store-onboardings/:id/resume',async(request,reply)=>{try{z.object({sessionChecked:z.literal(true)}).strict().parse(request.body);const op=service.resume(param.parse(request.params).id);options.storeWake?.();const {input,...visible}=op;return {operation:visible};}catch(e){return fail(reply,e);}});
 api.get('/api/v1/store-onboardings/:id/products',async(request,reply)=>{try{const op=service.get(param.parse(request.params).id);if(!op)throw new StoreLinkError('not-found');const query=z.object({offset:z.coerce.number().int().min(0).default(0),limit:z.coerce.number().int().min(1).max(100).default(25)}).parse(request.query);const all=op.roundId?options.repos.observations.listForRound(op.roundId):[];const anchor=options.repos.rounds.latestNormal(),supplement=anchor&&options.repos.rounds.dailySupplementJobs(anchor.roundId).find(j=>j.roundId===op.roundId),selectionEligible=op.state==='COMPLETE'&&!!op.storeKey&&options.repos.stores.isActive(op.storeKey)&&anchor?.slot?.slice(0,10)===bangkokDate(new Date().toISOString())&&supplement?.status==='complete'&&all.some(o=>options.repos.observations.isQualified(o.observationId));return {purpose:(op.roundId&&options.repos.rounds.get(op.roundId)?.purpose)||'recovery',selectionEligible,items:all.slice(query.offset,query.offset+query.limit),total:all.length,nextOffset:query.offset+query.limit<all.length?query.offset+query.limit:null};}catch(e){return fail(reply,e);}});
 api.get('/api/v1/stores/lifecycle',()=>{
  const plan=planDailyStoreQueue(options.repos);
  const disabled=new Set(plan.policy.disabledStoreKeys);
  return {
   stores:options.repos.stores.list(true).map(s=>{
    const active=options.repos.stores.isActive(s.key);
    const scanEnabled=active&&!disabled.has(s.key);
    const queueOrder=plan.todayOrderByKey.get(s.key)??null;
    const nextRoundOrder=plan.waitingOrderByKey.get(s.key)??null;
    return {...s,active,scanEnabled,inTodayQueue:queueOrder!==null,queueOrder,nextRoundOrder};
   }),
   scanPolicy:{
    maxStoresPerDay:plan.policy.maxStoresPerDay,
    cooldownMode:plan.policy.cooldownMode,
    rotationCursor:plan.policy.rotationCursor,
    enabledCount:plan.enabledStores.length,
    todayQueueCount:plan.todayStores.length,
    waitingCount:plan.waitingStores.length
   }
  };
 });
 api.get('/api/v1/scan/policy',()=>{
  const plan=planDailyStoreQueue(options.repos);
  return {
   maxStoresPerDay:plan.policy.maxStoresPerDay,
   cooldownMode:plan.policy.cooldownMode,
   disabledStoreKeys:plan.policy.disabledStoreKeys,
   rotationCursor:plan.policy.rotationCursor,
   coverageMode:plan.policy.coverageMode,
   maxRequestsPerScoutWave:plan.policy.maxRequestsPerScoutWave,
   waveCooldownMinutes:plan.policy.waveCooldownMinutes,
   storefrontItemsPerPage:plan.policy.storefrontItemsPerPage,
   enabledCount:plan.enabledStores.length,
   todayQueueCount:plan.todayStores.length,
   waitingCount:plan.waitingStores.length
  };
 });
 api.patch('/api/v1/scan/policy',async(request,reply)=>{
  try{
   const body=z.object({
    maxStoresPerDay:z.number().int().min(1).max(500).optional(),
    cooldownMode:z.enum(['off','30-60','60-120','120-300']).optional(),
    storeKey:keySchema.optional(),
    scanEnabled:z.boolean().optional(),
    resetRotation:z.boolean().optional(),
    coverageMode:z.enum(['legacy_rotation','all_waves']).optional(),
    maxRequestsPerScoutWave:z.number().int().min(5).max(50).optional(),
    waveCooldownMinutes:z.number().int().min(0).max(120).optional(),
    storefrontItemsPerPage:z.union([z.literal(30),z.literal(60)]).optional()
   }).strict().parse(request.body);
   updateScanPolicy(options.repos,body);
   const plan=planDailyStoreQueue(options.repos);
   return {
    maxStoresPerDay:plan.policy.maxStoresPerDay,
    cooldownMode:plan.policy.cooldownMode,
    disabledStoreKeys:plan.policy.disabledStoreKeys,
    rotationCursor:plan.policy.rotationCursor,
    coverageMode:plan.policy.coverageMode,
    maxRequestsPerScoutWave:plan.policy.maxRequestsPerScoutWave,
    waveCooldownMinutes:plan.policy.waveCooldownMinutes,
    storefrontItemsPerPage:plan.policy.storefrontItemsPerPage,
    enabledCount:plan.enabledStores.length,
    todayQueueCount:plan.todayStores.length,
    waitingCount:plan.waitingStores.length
   };
  }catch(e){return fail(reply,e);}
 });
 api.get('/api/v1/stores/marketplace',()=>({stores:options.repos.stores.listMarketplace()}));
 api.patch('/api/v1/stores/:key/scan-config',async(request,reply)=>{
  try{
   const key=storeParam.parse(request.params).key;
   const body=z.object({
    baselinePages:z.number().int().min(1).max(5).optional(),
    dailyPages:z.number().int().min(1).max(5).optional(),
    watchIntraday:z.boolean().optional(),
    defaultPromptCategory:promptCategorySchema.nullable().optional(),
   }).strict().refine(b=>b.baselinePages!==undefined||b.dailyPages!==undefined||b.watchIntraday!==undefined||b.defaultPromptCategory!==undefined,{message:'invalid-input'}).parse(request.body);
   return {config:options.repos.stores.updateScanConfig(key,body)};
  }catch(e){
   if(e instanceof Error&&e.message==='Store missing')return reply.code(404).send({error:'not-found'});
   return fail(reply,e);
  }
 });
 api.patch('/api/v1/stores/:key/category',async(request,reply)=>{
  try{
   const key=storeParam.parse(request.params).key;
   const body=z.object({defaultPromptCategory:promptCategorySchema.nullable()}).strict().parse(request.body);
   const config=options.repos.stores.updateScanConfig(key,{defaultPromptCategory:body.defaultPromptCategory});
   return {storeKey:key,defaultPromptCategory:config.defaultPromptCategory,config};
  }catch(e){
   if(e instanceof Error&&e.message==='Store missing')return reply.code(404).send({error:'not-found'});
   return fail(reply,e);
  }
 });
 api.post('/api/v1/stores/:key/promote',async(request,reply)=>{
  try{
   const key=storeParam.parse(request.params).key;
   const store=options.repos.stores.promoteToTracked(key);
   return {store,config:options.repos.stores.config(key)??null};
  }catch(e){
   if(e instanceof Error&&e.message==='Store missing')return reply.code(404).send({error:'not-found'});
   if(e instanceof Error&&e.message==='Store limit exceeded')return reply.code(409).send({error:'store-limit'});
   return fail(reply,e);
  }
 });
 api.get('/api/v1/discovery/new-today',async(request,reply)=>{
  try{
   const q=z.object({date:z.iso.date().optional()}).strict().parse(request.query);
   const localDate=q.date??bangkokDate(new Date().toISOString());
   const entries=options.repos.discoveries.newOnBangkokDate(localDate);
   const stores=entries.map(e=>({...e,storeName:options.repos.stores.get(e.storeKey)?.name??e.storeKey}));
   return {
    localDate,
    totalNewProducts:stores.reduce((sum,s)=>sum+s.newFirstSeenCount,0),
    totalNewlyPosted24h:stores.reduce((sum,s)=>sum+s.newlyPosted24hCount,0),
    storesWithNewCount:stores.filter(s=>s.newFirstSeenCount>0).length,
    stores,
   };
  }catch(e){return fail(reply,e);}
 });
 api.post('/api/v1/stores/:key/remove-preview',async(request,reply)=>{try{const preview=service.removalPreview(storeParam.parse(request.params).key);const content=options.workspace?.store;const jobs=content?.allBatches().flatMap(b=>content.jobs(b.id)).filter(j=>j.product.shopId===preview.store.shopId);return {...preview,content:jobs?{jobs:jobs.length,clips:jobs.filter(j=>j.videoAssetId).length}:null};}catch(e){return fail(reply,e);}});
 api.post('/api/v1/stores/:key/archive',async(request,reply)=>{try{const body=z.object({token:z.string().length(64)}).strict().parse(request.body);return service.archive(storeParam.parse(request.params).key,body.token);}catch(e){return fail(reply,e);}});
 api.post('/api/v1/stores/:key/restore',async(request,reply)=>{try{return {store:service.restore(storeParam.parse(request.params).key)};}catch(e){return fail(reply,e);}});
}
