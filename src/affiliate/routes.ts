import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z, ZodError } from 'zod';
import type { ApiServerOptions } from '../api/server.js';
import {
  AffiliateError,
  accountGroupFilterSchema,
  affiliateAccountIdSchema,
  attributionFilterSchema,
  bangkokToday,
  dashboardPeriodSchema,
  dateBasisSchema,
  isValidAutoSyncTimeIct,
  orderStatusFilterSchema,
  trafficScopeSchema,
} from './contracts.js';
import { AffiliateStore, openAffiliateDatabase } from './database.js';
import { AffiliateCookieVault, parseShopeeCookieInput, type DpapiBackend } from './dpapi.js';
import { ShopeeAffiliateClient } from './client.js';
import { AffiliateSyncCoordinator } from './sync.js';
import { AffiliateQueryService } from './service.js';

export interface AffiliateServerHooks {
  fetchImpl?: typeof fetch | undefined;
  accountJitterMs?: (() => number) | undefined;
  pageDelayMs?: (() => number) | undefined;
  now?: (() => Date) | undefined;
  dpapiBackend?: DpapiBackend | undefined;
  disableScheduler?: boolean | undefined;
}

const PREFIX = '/api/v1/shopee-dashboard';
const idempotencyKeySchema = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/);

const baseDashboardQuerySchema = z.object({
  period: dashboardPeriodSchema.default('7d'),
  from: z.string().optional(),
  to: z.string().optional(),
  trafficScope: trafficScopeSchema.default('shopee_video'),
  dateBasis: dateBasisSchema.default('purchase_time'),
  accountGroup: accountGroupFilterSchema.default('all'),
  accountId: affiliateAccountIdSchema.optional(),
}).strict();

const ordersQuerySchema = baseDashboardQuerySchema.extend({
  status: orderStatusFilterSchema.default('all'),
  attributionType: attributionFilterSchema.default('all'),
  shopId: z.string().trim().min(1).max(40).regex(/^[0-9]+$/).optional(),
  search: z.string().trim().max(120).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

const productsQuerySchema = baseDashboardQuerySchema.extend({
  view: z.enum(['products', 'stores']).default('products'),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

const validationsQuerySchema = baseDashboardQuerySchema.extend({
  month: z.string().trim().min(1).max(40).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

const createExternalBodySchema = z.object({
  displayLabel: z.string().trim().min(1).max(100),
}).strict();

const updateAccountBodySchema = z.object({
  revision: z.number().int().positive(),
  displayLabel: z.string().trim().min(1).max(100).optional(),
  archived: z.boolean().optional(),
}).strict().refine(b => b.displayLabel !== undefined || b.archived !== undefined, {
  message: 'ต้องระบุชื่อหรือสถานะเก็บถาวรอย่างน้อยหนึ่งรายการ',
});

const saveCookieBodySchema = z.object({
  revision: z.number().int().positive(),
  cookieInput: z.string().min(1),
  confirmUsername: z.string().trim().max(120).optional(),
}).strict();

const deleteCookieQuerySchema = z.object({
  revision: z.coerce.number().int().positive().optional(),
}).strict();

const deleteCookieBodySchema = z.object({
  revision: z.number().int().positive(),
}).strict();

const updateSettingsBodySchema = z.object({
  revision: z.number().int().positive(),
  autoSyncEnabled: z.boolean(),
  autoSyncTimeIct: z.string().refine(isValidAutoSyncTimeIct, {
    message: 'เวลาซิงก์อัตโนมัติต้องอยู่ในรูปแบบ HH:MM และอยู่นอกช่วง 00:00–00:30 (เวลาไทย)',
  }),
}).strict();

const triggerSyncBodySchema = z.object({
  accountIds: z.array(affiliateAccountIdSchema).min(1).max(100).optional(),
  lookbackDays: z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(90)]).optional(),
}).strict().default({});

function requireIdempotencyKey(headers: Record<string, unknown>): string {
  const raw = headers['idempotency-key'];
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) {
    throw new AffiliateError(400, 'MISSING_IDEMPOTENCY_KEY', 'ต้องระบุส่วนหัว Idempotency-Key ให้ถูกต้อง');
  }
  return parsed.data;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sendFailure(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ZodError) {
    return reply.code(400).send({
      error: 'INVALID_REQUEST',
      message: error.issues[0]?.message ?? 'ข้อมูลคำขอไม่ถูกต้อง',
    });
  }
  if (error instanceof AffiliateError) {
    return reply.code(error.status).send({
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  if (error instanceof Error && (error.message === 'SETTINGS_REVISION_CONFLICT' || error.message === 'ACCOUNT_REVISION_CONFLICT')) {
    return reply.code(409).send({ error: 'REVISION_CONFLICT', message: 'ข้อมูลถูกแก้ไขแล้ว กรุณารีเฟรช' });
  }
  if (error instanceof Error && error.message === 'ACCOUNT_NOT_FOUND') {
    return reply.code(404).send({ error: 'ACCOUNT_NOT_FOUND', message: 'ไม่พบบัญชีที่ระบุ' });
  }
  return reply.code(500).send({ error: 'AFFILIATE_INTERNAL_ERROR', message: 'เกิดข้อผิดพลาดภายในระบบ Shopee Dashboard' });
}

export function registerAffiliateUnavailableRoutes(api: FastifyInstance): void {
  const unavailable = async (_req: unknown, reply: FastifyReply) =>
    reply.code(503).send({ error: 'affiliate-storage-unavailable', message: 'ระบบจัดเก็บ Shopee Dashboard ยังไม่พร้อมใช้งาน' });
  for (const path of ['/overview', '/orders', '/orders/export.csv', '/products', '/validations', '/connections', '/sync/:operationId']) {
    api.get(PREFIX + path, unavailable);
  }
  for (const path of ['/accounts/external', '/connections/:accountId/cookie', '/sync']) {
    api.post(PREFIX + path, unavailable);
  }
  for (const path of ['/accounts/:accountId', '/settings']) {
    api.patch(PREFIX + path, unavailable);
  }
  api.delete(PREFIX + '/connections/:accountId/cookie', unavailable);
}

export function registerAffiliateRoutes(api: FastifyInstance, options: ApiServerOptions, contentRoot: string): void {
  const hooks = options.affiliate;
  const now = hooks?.now ?? (() => new Date());
  const db = openAffiliateDatabase(contentRoot);
  const store = new AffiliateStore(db);
  const contentStore = options.workspace?.store;

  const vault = new AffiliateCookieVault(contentRoot, {
    resolvePythonPath: () => {
      try {
        return contentStore?.settings()?.pythonPath ?? null;
      } catch {
        return null;
      }
    },
    ...(hooks?.dpapiBackend ? { backend: hooks.dpapiBackend } : {}),
  });

  const client = new ShopeeAffiliateClient({
    ...(hooks?.fetchImpl ? { fetchImpl: hooks.fetchImpl } : {}),
    ...(hooks?.pageDelayMs ? { pageDelayMs: hooks.pageDelayMs } : {}),
  });

  const coordinator = new AffiliateSyncCoordinator({
    store,
    vault,
    client,
    contentStore,
    scanState: options.scanState,
    now,
    ...(hooks?.accountJitterMs ? { accountJitterMs: hooks.accountJitterMs } : {}),
  });

  const service = new AffiliateQueryService({
    store,
    contentStore,
    collectorDb: options.db,
    syncChannels: () => coordinator.syncV2ChannelsFromContentStore(),
    activeSync: () => coordinator.getActiveOperation(),
    now,
  });

  if (!hooks?.disableScheduler) {
    coordinator.startScheduler();
  }

  api.addHook('onClose', async () => {
    coordinator.stopScheduler();
    try {
      await coordinator.waitForIdle();
    } catch { /* ignore on shutdown */ }
    db.close();
  });

  api.get(PREFIX + '/overview', (request, reply) => {
    try {
      const q = baseDashboardQuerySchema.parse(request.query);
      return service.getOverview(q);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.get(PREFIX + '/orders', (request, reply) => {
    try {
      const q = ordersQuerySchema.parse(request.query);
      return service.getOrders(q);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.get(PREFIX + '/orders/export.csv', (request, reply) => {
    try {
      const q = ordersQuerySchema.parse(request.query);
      const stream = service.streamOrdersCsv(q);
      const stamp = bangkokToday(now());
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="shopee-dashboard-orders-${stamp}.csv"`)
        .header('cache-control', 'no-store')
        .send(stream);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.get(PREFIX + '/products', (request, reply) => {
    try {
      const q = productsQuerySchema.parse(request.query);
      return service.getProducts(q);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.get(PREFIX + '/validations', (request, reply) => {
    try {
      const q = validationsQuerySchema.parse(request.query);
      return service.getValidations(q);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.get(PREFIX + '/connections', (_request, reply) => {
    try {
      return service.getConnections();
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(PREFIX + '/accounts/external', (request, reply) => {
    try {
      const key = requireIdempotencyKey(request.headers as Record<string, unknown>);
      const body = createExternalBodySchema.parse(request.body);
      const hash = sha256Hex(JSON.stringify(['create-external', body]));
      const prior = store.lookupCommand(key);
      if (prior) {
        if (prior.operation !== 'create-external' || prior.hash !== hash) {
          throw new AffiliateError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key ซ้ำกับคำขออื่น');
        }
        return JSON.parse(prior.resultJson);
      }
      const nowIso = now().toISOString();
      const accountId = `ext:${randomUUID().slice(0, 12)}`;
      const account = store.createExternalAccount(accountId, body.displayLabel, nowIso);
      const result = { account };
      store.saveCommand(key, 'create-external', hash, result, nowIso);
      return reply.code(201).send(result);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.patch(PREFIX + '/accounts/:accountId', (request, reply) => {
    try {
      const key = requireIdempotencyKey(request.headers as Record<string, unknown>);
      const { accountId } = z.object({ accountId: affiliateAccountIdSchema }).parse(request.params);
      const body = updateAccountBodySchema.parse(request.body);
      const hash = sha256Hex(JSON.stringify(['update-account', accountId, body]));
      const prior = store.lookupCommand(key);
      if (prior) {
        if (prior.operation !== 'update-account' || prior.hash !== hash) {
          throw new AffiliateError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key ซ้ำกับคำขออื่น');
        }
        return JSON.parse(prior.resultJson);
      }
      const existing = store.account(accountId);
      if (!existing) throw new AffiliateError(404, 'ACCOUNT_NOT_FOUND', 'ไม่พบบัญชีที่ระบุ');
      if (existing.accountOrigin === 'v2') {
        throw new AffiliateError(400, 'V2_ACCOUNT_MANAGED_BY_DEVICES', 'บัญชีในระบบจัดการชื่อและสถานะได้จากหน้า โทรศัพท์และช่อง');
      }
      const nowIso = now().toISOString();
      const account = store.updateAccountMeta(accountId, body.revision, {
        displayLabel: body.displayLabel,
        archived: body.archived,
      }, nowIso);
      const result = { account };
      store.saveCommand(key, 'update-account', hash, result, nowIso);
      return result;
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(PREFIX + '/connections/:accountId/cookie', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    try {
      const key = requireIdempotencyKey(request.headers as Record<string, unknown>);
      const { accountId } = z.object({ accountId: affiliateAccountIdSchema }).parse(request.params);
      const body = saveCookieBodySchema.parse(request.body);
      // Hash only sanitized cookie prefix + revision so raw cookies never touch SQLite command ledger.
      const parsedPreview = parseShopeeCookieInput(body.cookieInput);
      const hash = sha256Hex(JSON.stringify(['save-cookie', accountId, body.revision, parsedPreview.sha256Prefix, body.confirmUsername ?? null]));
      const prior = store.lookupCommand(key);
      if (prior) {
        if (prior.operation !== 'save-cookie' || prior.hash !== hash) {
          throw new AffiliateError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key ซ้ำกับคำขออื่น');
        }
        return JSON.parse(prior.resultJson);
      }
      const saved = await coordinator.saveCookieForAccount(accountId, {
        cookieInput: body.cookieInput,
        revision: body.revision,
        confirmUsername: body.confirmUsername,
      });
      store.saveCommand(key, 'save-cookie', hash, saved, now().toISOString());
      return saved;
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.delete(PREFIX + '/connections/:accountId/cookie', async (request, reply) => {
    try {
      const key = requireIdempotencyKey(request.headers as Record<string, unknown>);
      const { accountId } = z.object({ accountId: affiliateAccountIdSchema }).parse(request.params);
      const queryRev = deleteCookieQuerySchema.parse(request.query).revision;
      const bodyRev = request.body !== undefined && request.body !== null ? deleteCookieBodySchema.parse(request.body).revision : undefined;
      const revision = bodyRev ?? queryRev;
      if (!revision) {
        throw new AffiliateError(400, 'MISSING_REVISION', 'ต้องระบุ revision ของบัญชีเพื่อลบ Cookie');
      }
      const hash = sha256Hex(JSON.stringify(['delete-cookie', accountId, revision]));
      const prior = store.lookupCommand(key);
      if (prior) {
        if (prior.operation !== 'delete-cookie' || prior.hash !== hash) {
          throw new AffiliateError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key ซ้ำกับคำขออื่น');
        }
        return JSON.parse(prior.resultJson);
      }
      const account = await coordinator.deleteCookieForAccount(accountId, revision);
      const result = { account, historyPreserved: true };
      store.saveCommand(key, 'delete-cookie', hash, result, now().toISOString());
      return result;
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.patch(PREFIX + '/settings', (request, reply) => {
    try {
      const key = requireIdempotencyKey(request.headers as Record<string, unknown>);
      const body = updateSettingsBodySchema.parse(request.body);
      const hash = sha256Hex(JSON.stringify(['update-settings', body]));
      const prior = store.lookupCommand(key);
      if (prior) {
        if (prior.operation !== 'update-settings' || prior.hash !== hash) {
          throw new AffiliateError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key ซ้ำกับคำขออื่น');
        }
        return JSON.parse(prior.resultJson);
      }
      const syncSettings = store.putSettings(body.revision, {
        autoSyncEnabled: body.autoSyncEnabled,
        autoSyncTimeIct: body.autoSyncTimeIct,
      });
      const result = { syncSettings };
      store.saveCommand(key, 'update-settings', hash, result, now().toISOString());
      return result;
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(PREFIX + '/sync', (request, reply) => {
    try {
      const body = triggerSyncBodySchema.parse(request.body ?? {});
      const operation = coordinator.startSync({
        accountIds: body.accountIds,
        lookbackDays: body.lookbackDays,
        triggerKind: 'manual',
      });
      return reply.code(202).send(operation);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.get(PREFIX + '/sync/:operationId', (request, reply) => {
    try {
      const { operationId } = z.object({ operationId: z.string().uuid() }).parse(request.params);
      const operation = coordinator.getOperation(operationId);
      if (!operation) {
        throw new AffiliateError(404, 'SYNC_OPERATION_NOT_FOUND', 'ไม่พบสถานะการซิงก์ที่ระบุ');
      }
      return operation;
    } catch (error) {
      return sendFailure(reply, error);
    }
  });
}
