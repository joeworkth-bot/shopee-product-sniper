import { z } from 'zod';
import { isValidAutoSyncTimeIct } from './types.js';
export * from './types.js';

export const affiliateAccountOriginSchema = z.enum(['v2', 'external']);
export const affiliateSessionStatusSchema = z.enum([
  'not_configured',
  'connected',
  'expired',
  'captcha',
  'mismatch',
  'error',
]);
export const trafficScopeSchema = z.enum(['shopee_video', 'all_affiliate']);
export const dateBasisSchema = z.enum(['purchase_time', 'complete_time']);
export const accountGroupFilterSchema = z.enum(['all', 'v2', 'external']);
export const dashboardPeriodSchema = z.enum(['today', 'yesterday', '7d', '30d', 'this_month', 'custom']);
export const orderStatusFilterSchema = z.enum(['all', 'pending', 'completed', 'cancelled']);
export const attributionFilterSchema = z.enum(['all', 'direct', 'indirect']);
export const syncTriggerKindSchema = z.enum(['manual', 'scheduled', 'verify']);
export const syncAccountStateSchema = z.enum(['QUEUED', 'SYNCING', 'DONE', 'EXPIRED', 'CAPTCHA', 'ERROR']);
export const linkEvidenceSchema = z.enum(['exact_username_match', 'operator_confirmed', 'v2_seed']);
export const affiliateAccountIdSchema = z.string().regex(/^[a-zA-Z0-9:_-]{1,100}$/);

export const syncSettingsSchema = z.object({
  autoSyncEnabled: z.boolean().default(false),
  autoSyncTimeIct: z.string().refine(isValidAutoSyncTimeIct, {
    message: 'เวลาซิงก์อัตโนมัติต้องอยู่ในรูปแบบ HH:MM และอยู่นอกช่วง 00:00–00:30 (เวลาไทย)',
  }).default('06:30'),
  initialLookbackDays: z.literal(30).default(30),
  refreshLookbackDays: z.literal(14).default(14),
  revision: z.number().int().positive().default(1),
}).strict();
