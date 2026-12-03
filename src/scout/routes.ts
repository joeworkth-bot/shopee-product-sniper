import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z, ZodError } from 'zod';
import { ShopeeAffiliateClient } from '../affiliate/client.js';
import type { DpapiBackend } from '../affiliate/dpapi.js';
import type { ApiServerOptions } from '../api/server.js';
import { ScoutAlertDispatcher, type TelegramSendInput } from '../core/notifications.js';
import {
  scoutAuthModeSchema,
  scoutIdSchema,
  scoutNotificationPreferencesSchema,
  ScoutError,
  telegramConfigInputSchema,
} from './contracts.js';
import { ScoutPoolManager, type MonetizationIdentitySnapshot } from './pool.js';
import { ScoutSecretVault } from './vault.js';

export interface ScoutServerHooks {
  fetchImpl?: typeof fetch | undefined;
  dpapiBackend?: DpapiBackend | undefined;
  sendWindows?: ((message: string) => Promise<void>) | undefined;
  sendTelegram?: ((input: TelegramSendInput) => Promise<void>) | undefined;
  launchChrome?: ((chromePath: string, args: string[]) => Promise<number>) | undefined;
  chromePath?: string | undefined;
  failoverCooldownMs?: (() => number) | undefined;
  monetizationIdentities?: (() => MonetizationIdentitySnapshot) | undefined;
  now?: (() => Date) | undefined;
}

const PREFIX = '/api/v1/scouts';
const idempotencyKeySchema = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/);

const createScoutBodySchema = z.object({
  scoutId: scoutIdSchema.optional(),
  label: z.string().trim().min(1).max(100),
  authMode: scoutAuthModeSchema,
  priorityOrder: z.number().int().min(0).max(1000).optional(),
}).strict();

const updateScoutBodySchema = z.object({
  revision: z.number().int().positive(),
  label: z.string().trim().min(1).max(100).optional(),
  priorityOrder: z.number().int().min(0).max(1000).optional(),
  status: z.enum(['READY', 'DISABLED']).optional(),
  proxyUrl: z.string().max(512).nullable().optional(),
}).strict().refine(
  b => b.label !== undefined || b.priorityOrder !== undefined || b.status !== undefined || b.proxyUrl !== undefined,
  { message: 'ต้องระบุฟิลด์ที่ต้องการอัปเดตอย่างน้อยหนึ่งรายการ' },
);

const reorderScoutsBodySchema = z.object({
  orderedIds: z.array(scoutIdSchema).min(1).max(100),
}).strict();

const saveCookieBodySchema = z.object({
  revision: z.number().int().positive(),
  cookieInput: z.string().min(1),
}).strict();

const deleteCookieBodySchema = z.object({
  revision: z.number().int().positive(),
}).strict();

const markReadyBodySchema = z.object({
  confirmManualCheck: z.boolean().optional(),
}).strict().default({});

const updateNotificationBodySchema = scoutNotificationPreferencesSchema.extend({
  revision: z.number().int().positive(),
}).strict();

const alertListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

function requireIdempotencyKey(headers: Record<string, unknown>): string {
  const parsed = idempotencyKeySchema.safeParse(headers['idempotency-key']);
  if (!parsed.success) {
    throw new ScoutError(400, 'MISSING_IDEMPOTENCY_KEY', 'ต้องระบุส่วนหัว Idempotency-Key ให้ถูกต้อง');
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
  if (error instanceof ScoutError) {
    return reply.code(error.status).send({
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  return reply.code(500).send({
    error: 'SCOUT_INTERNAL_ERROR',
    message: 'เกิดข้อผิดพลาดภายในระบบจัดการบัญชีสแกน',
  });
}

export function registerScoutUnavailableRoutes(api: FastifyInstance): void {
  const unavailable = async (_req: unknown, reply: FastifyReply) =>
    reply.code(503).send({
      error: 'scout-storage-unavailable',
      message: 'ระบบจัดเก็บข้อมูลลับบัญชีสแกนยังไม่พร้อมใช้งาน (ไม่พบ contentRoot)',
    });
  for (const path of ['', '/alerts', '/notifications']) {
    api.get(PREFIX + path, unavailable);
  }
  for (const path of [
    '',
    '/reorder',
    '/:scoutId/cookie',
    '/:scoutId/open-profile',
    '/:scoutId/mark-ready',
    '/alerts/:alertId/acknowledge',
    '/notifications/telegram',
    '/notifications/test',
  ]) {
    api.post(PREFIX + path, unavailable);
  }
  for (const path of ['/:scoutId', '/notifications']) {
    api.patch(PREFIX + path, unavailable);
  }
  for (const path of ['/:scoutId/cookie', '/notifications/telegram']) {
    api.delete(PREFIX + path, unavailable);
  }
}

export function registerScoutRoutes(api: FastifyInstance, options: ApiServerOptions, contentRoot: string): void {
  const hooks = options.scout;
  const now = hooks?.now ?? (() => new Date());
  const vault = new ScoutSecretVault(contentRoot, {
    ...(hooks?.dpapiBackend ? { backend: hooks.dpapiBackend } : {}),
  });
  const alerts = new ScoutAlertDispatcher(options.db, options.repos, {
    vault,
    sendWindows: hooks?.sendWindows,
    sendTelegram: hooks?.sendTelegram,
    fetchImpl: hooks?.fetchImpl,
    now,
  });
  const affiliateClient = new ShopeeAffiliateClient({
    fetchImpl: hooks?.fetchImpl,
  });
  const pool = new ScoutPoolManager(options.db, options.repos, {
    contentRoot,
    contentStore: options.workspace?.store,
    vault,
    alerts,
    affiliateClient,
    monetizationIdentities: hooks?.monetizationIdentities,
    launchChrome: hooks?.launchChrome,
    chromePath: hooks?.chromePath,
    failoverCooldownMs: hooks?.failoverCooldownMs,
    now,
  });

  const handleIdempotent = async <T>(
    key: string,
    requestHash: string,
    execute: () => Promise<T>,
  ): Promise<T> => {
    const settingKey = `scout-cmd:${key}`;
    const existing = options.repos.settings.get(settingKey)?.value as { hash?: unknown; response?: unknown } | undefined;
    if (existing) {
      if (existing.hash !== requestHash) {
        throw new ScoutError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key นี้ถูกใช้กับคำขออื่นแล้ว');
      }
      return existing.response as T;
    }
    const response = await execute();
    options.repos.settings.set({
      key: settingKey,
      value: { hash: requestHash, response: response as never, at: now().toISOString() },
    });
    return response;
  };

  api.get(PREFIX, async (_req, reply) => {
    try {
      return pool.poolSummary();
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(PREFIX, async (req, reply) => {
    try {
      const body = createScoutBodySchema.parse(req.body);
      const scout = pool.createScout(body);
      return reply.code(201).send({ scout });
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.patch(`${PREFIX}/:scoutId`, async (req, reply) => {
    try {
      const { scoutId } = z.object({ scoutId: scoutIdSchema }).parse(req.params);
      const body = updateScoutBodySchema.parse(req.body);
      const scout = await pool.updateScout(scoutId, body.revision, {
        label: body.label,
        priorityOrder: body.priorityOrder,
        status: body.status,
        proxyUrl: body.proxyUrl,
      });
      return { scout };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(`${PREFIX}/reorder`, async (req, reply) => {
    try {
      const { orderedIds } = reorderScoutsBodySchema.parse(req.body);
      const scouts = pool.store.reorder(orderedIds);
      return { scouts };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(`${PREFIX}/:scoutId/cookie`, { bodyLimit: 256 * 1024 }, async (req, reply) => {
    try {
      const idempotencyKey = requireIdempotencyKey(req.headers as Record<string, unknown>);
      const { scoutId } = z.object({ scoutId: scoutIdSchema }).parse(req.params);
      const body = saveCookieBodySchema.parse(req.body);
      const reqHash = sha256Hex(`${scoutId}:${body.revision}:${sha256Hex(body.cookieInput)}`);
      const result = await handleIdempotent(idempotencyKey, reqHash, async () => {
        const scout = await pool.saveScoutCookie(scoutId, body.revision, body.cookieInput);
        return { scout };
      });
      return result;
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.delete(`${PREFIX}/:scoutId/cookie`, async (req, reply) => {
    try {
      const { scoutId } = z.object({ scoutId: scoutIdSchema }).parse(req.params);
      const body = deleteCookieBodySchema.parse(req.body);
      const scout = await pool.deleteScoutCookie(scoutId, body.revision);
      return { scout };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(`${PREFIX}/:scoutId/open-profile`, async (req, reply) => {
    try {
      const { scoutId } = z.object({ scoutId: scoutIdSchema }).parse(req.params);
      return await pool.openScoutProfile(scoutId);
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(`${PREFIX}/:scoutId/mark-ready`, async (req, reply) => {
    try {
      const { scoutId } = z.object({ scoutId: scoutIdSchema }).parse(req.params);
      const body = markReadyBodySchema.parse(req.body ?? {});
      const scout = await pool.verifyAndMarkReady(scoutId, {
        confirmManualCheck: body.confirmManualCheck === true,
      });
      return { scout };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.get(`${PREFIX}/alerts`, async (req, reply) => {
    try {
      const q = alertListQuerySchema.parse(req.query);
      return { alerts: alerts.listAlerts(q.limit) };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(`${PREFIX}/alerts/:alertId/acknowledge`, async (req, reply) => {
    try {
      const { alertId } = z.object({ alertId: z.string().trim().min(1).max(128) }).parse(req.params);
      return { alert: alerts.acknowledge(alertId) };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.get(`${PREFIX}/notifications`, async (_req, reply) => {
    try {
      return { settings: alerts.getSettings() };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.patch(`${PREFIX}/notifications`, async (req, reply) => {
    try {
      const body = updateNotificationBodySchema.parse(req.body);
      const { revision, ...prefs } = body;
      return { settings: alerts.updateSettings(revision, prefs) };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(`${PREFIX}/notifications/telegram`, async (req, reply) => {
    try {
      const idempotencyKey = requireIdempotencyKey(req.headers as Record<string, unknown>);
      const body = telegramConfigInputSchema.parse(req.body);
      const reqHash = sha256Hex(`tg:${sha256Hex(body.botToken)}:${body.chatId}`);
      return await handleIdempotent(idempotencyKey, reqHash, async () => {
        const settings = await alerts.saveTelegramConfig(body);
        return { settings };
      });
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.delete(`${PREFIX}/notifications/telegram`, async (_req, reply) => {
    try {
      const settings = await alerts.deleteTelegramConfig();
      return { settings };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });

  api.post(`${PREFIX}/notifications/test`, async (_req, reply) => {
    try {
      const alert = await alerts.sendTest();
      return { alert };
    } catch (error) {
      return sendFailure(reply, error);
    }
  });
}
