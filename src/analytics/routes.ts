import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z, ZodError } from 'zod';
import type { ApiServerOptions } from '../api/server.js';
import {AnalyticsExports,cycleCsv} from './exports.js';
import { liteAnalyticsCsv, readLiteAnalytics } from './lite.js';
import { AnalyticsError, AnalyticsService } from './service.js';
import { AnalyticsWorkerClient, type AnalyticsWorkerOptions } from './worker.js';

const query=z.object({period:z.enum(['today','yesterday','7d','30d','custom','all']).default('today'),from:z.string().optional(),to:z.string().optional()}).strict();
const liteQuery=z.object({
  period:z.enum(['today','yesterday','7d','30d','custom']).default('7d'),
  from:z.string().optional(),
  to:z.string().optional(),
  channelId:z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9_.-]+$/).optional(),
}).strict();
// Domain identifiers cannot contain "~"; this explicit token selects missing legacy identity.
const dimension=z.string().trim().min(1).max(100).regex(/^(?:[a-zA-Z0-9_.-]+|~missing)$/).transform(value=>value==='~missing'?null:value);
const uploadQuery=query.extend({serial:dimension.optional(),channelId:dimension.optional(),accountId:dimension.optional()});
const productQuery=uploadQuery.extend({shopId:z.string().trim().min(1).max(40).regex(/^(?:[0-9]+|~missing)$/).transform(value=>value==='~missing'?null:value).optional()});
const scoreVersion=z.string().min(1).max(200);
const detail=z.object({report:z.uuid(),offset:z.coerce.number().int().min(0).max(10_000_000).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
export function registerAnalyticsRoutes(api:FastifyInstance,options:ApiServerOptions,workerOptions?:AnalyticsWorkerOptions):void {
  const products=productQuery.extend({scoreVersion:scoreVersion.optional(),productReport:z.uuid().optional(),view:z.enum(['discovered','listed','measured','policy','selected','received','released','submitted','opportunity']).default('discovered'),offset:z.coerce.number().int().min(0).max(20000).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)});
  const cycleQuery=detail.extend({scope:z.enum(['production','upload']),outcome:z.enum(['all','succeeded','failed','pending','cancelled','terminal','eligible','first-pass','recovered-success','recovered-terminal','trace-terminal','execution-first-pass','active-video','active-release','duration-video','duration-release','duration-wait','duration-ack','carry-video-in','carry-video-out','carry-release-in','carry-release-out']).default('all')}).refine(input=>input.scope==='upload'?!['active-video','active-release','duration-video','duration-release','carry-video-in','carry-video-out','carry-release-in','carry-release-out'].includes(input.outcome):!['trace-terminal','execution-first-pass','duration-wait','duration-ack'].includes(input.outcome),{message:'upload trace population requires upload scope'});
  const collectorPath = options.db.name;
  const contentPath = options.workspace?.store.db.name;
  let worker: AnalyticsWorkerClient | undefined;
  let retiring: Promise<void> = Promise.resolve();
  let service: AnalyticsService | undefined;
  let exportsSvc: AnalyticsExports | undefined;
  const canUseWorker = () => Boolean(
    collectorPath && collectorPath !== ':memory:' && existsSync(collectorPath)
    && (!options.workspace?.store.db || (contentPath && contentPath !== ':memory:' && existsSync(contentPath))),
  );
  const getWorker = (): AnalyticsWorkerClient | undefined => {
    if (worker && worker.alive) return worker;
    if (worker) {
      const prev = worker;
      retiring = retiring.then(() => prev.close()).catch(() => {});
    }
    worker = undefined;
    if (!canUseWorker()) return undefined;
    worker = new AnalyticsWorkerClient(collectorPath, contentPath, workerOptions);
    return worker;
  };
  const getService = () => (service ??= new AnalyticsService(options.db, options.workspace?.store.db));
  const getExports = () => (exportsSvc ??= new AnalyticsExports(options.db, options.workspace?.store.db));
  api.addHook('onClose', async () => { await Promise.all([worker?.close(), retiring]); });
  api.get('/api/v1/analytics/lite',async (request,reply)=>{
    try{
      const q=liteQuery.parse(request.query);
      const w=getWorker();
      reply.header('cache-control','no-store');
      return w?await w.lite(q):readLiteAnalytics(options.db,options.workspace?.store.db,q);
    }catch(error){return failure(reply,error);}
  });
  api.get('/api/v1/analytics/lite/export.csv',async (request,reply)=>{
    try{
      const q=liteQuery.parse(request.query);
      const w=getWorker();
      const csv=w?await w.liteCsv(q):liteAnalyticsCsv(readLiteAnalytics(options.db,options.workspace?.store.db,q));
      const stamp=new Date(Date.now()+7*3600000).toISOString().slice(0,10);
      return reply.type('text/csv; charset=utf-8').header('content-disposition','attachment; filename=shopee-sniper-report-'+stamp+'.csv').header('cache-control','no-store').send(csv);
    }catch(error){return failure(reply,error);}
  });
  api.get('/api/v1/analytics/prepare',async (request,reply)=>{try{const {kind,view,scoreVersion:version,...period}=productQuery.extend({scoreVersion:scoreVersion.optional(),view:z.enum(['discovered','listed','measured','policy','selected','received','released','submitted','opportunity']).optional(),kind:z.enum(['overview','uploads','production','products','storage','system']).default('system')}).parse(request.query);if(kind!=='products'&&kind!=='storage'&&Object.hasOwn(period,'shopId'))throw new AnalyticsError(400,'unsupported-report-dimensions');if(kind!=='uploads'&&kind!=='production'&&kind!=='products'&&kind!=='storage'&&['serial','channelId','accountId'].some(k=>Object.hasOwn(period,k)))throw new AnalyticsError(400,'unsupported-report-dimensions');if(kind!=='products'&&(view||version!==undefined))throw new AnalyticsError(400,'unsupported-report-view');const w=getWorker();return w?await w.prepare(kind,period,view,version):getExports().prepare(kind,period,view,version);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/export.csv',async (request,reply)=>{try{const {report}=z.object({report:z.uuid()}).strict().parse(request.query);const w=getWorker();const stream=w?await w.exportStream(report):getExports().stream(report);return reply.type('text/csv; charset=utf-8').header('content-disposition','attachment; filename=analytics-'+report+'.csv').header('cache-control','no-store').send(stream);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/summary',async (request,reply)=>{try{const q=query.parse(request.query);const w=getWorker();return w?await w.summary(q):getService().summary(q);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/system',async (request,reply)=>{try{const q=query.parse(request.query);const w=getWorker();return w?await w.system(q):getService().system(q);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/storage',async (request,reply)=>{try{const q=productQuery.parse(request.query);const w=getWorker();return w?await w.storage(q):getService().storage(q);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/products',async (request,reply)=>{try{const {productReport,view,offset,limit,scoreVersion,...period}=products.parse(request.query);const w=getWorker();return w?await w.products(period,view,offset,limit,productReport,scoreVersion):getService().products(period,view,offset,limit,productReport,scoreVersion);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/cycles.csv',async (request,reply)=>{try{const input=cycleQuery.parse(request.query);if(input.offset!==0||input.limit!==50)throw new AnalyticsError(400,'csv-does-not-accept-pagination');const w=getWorker();const stream=w?await w.cycleCsv(input.report,input.scope,input.outcome):cycleCsv(getService(),input.report,input.scope,input.outcome);return reply.type('text/csv; charset=utf-8').header('cache-control','no-store').header('content-disposition','attachment; filename=analytics-cycles-'+input.report+'.csv').send(stream);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/cycles',async (request,reply)=>{try{const input=cycleQuery.parse(request.query);const w=getWorker();return w?await w.cycles(input.report,input.scope,input.outcome,input.offset,input.limit):getService().cycles(input.report,input.scope,input.outcome,input.offset,input.limit);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/production',async (request,reply)=>{
    try{const q=uploadQuery.parse(request.query);const w=getWorker();return w?await w.production(q):getService().production(q);}catch(error){return failure(reply,error);}
  });
  api.get('/api/v1/analytics/uploads',async (request,reply)=>{
    try {const q=uploadQuery.parse(request.query);const w=getWorker();return w?await w.uploads(q):getService().uploads(q);}catch(error){return failure(reply,error);}
  });
  api.get('/api/v1/analytics/overview',async (request,reply)=>{
    try {const q=query.parse(request.query);const w=getWorker();return w?await w.overview(q):getService().overview(q);} catch(error) {return failure(reply,error);}
  });
  for(const kind of ['releases','discoveries'] as const)api.get('/api/v1/analytics/'+kind,async (request,reply)=>{try{const input=detail.parse(request.query);const w=getWorker();return w?await w.evidence(input.report,kind,input.offset,input.limit):getService().evidence(input.report,kind,input.offset,input.limit);}catch(error){return failure(reply,error);}});
  api.get('/api/v1/analytics/publications',async (request,reply)=>{
    try{const input=detail.parse(request.query);const w=getWorker();return w?await w.publications(input.report,input.offset,input.limit):getService().publications(input.report,input.offset,input.limit);}catch(error){return failure(reply,error);}
  });
  api.get('/api/v1/analytics/submissions',async (request,reply)=>{
    try {const input=detail.parse(request.query);const w=getWorker();return w?await w.submissions(input.report,input.offset,input.limit):getService().submissions(input.report,input.offset,input.limit);} catch(error) {return failure(reply,error);}
  });
}
function failure(reply:import('fastify').FastifyReply,error:unknown) {
  if(error instanceof ZodError) return reply.code(400).send({error:'invalid-report-query'});
  if(error instanceof AnalyticsError) return reply.code(error.status).send({error:error.code});
  return reply.code(503).send({error:'report-source-unavailable'});
}
