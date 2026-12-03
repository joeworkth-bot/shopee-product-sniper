import { z } from 'zod';
import { idSchema, keySchema, sessionLineageSchema, storeSchema } from '../contracts.js';

export const apiStoreSchema = storeSchema.extend({ shopId: idSchema });
export const storeUpdateSchema = storeSchema.partial().strict().refine(value => Object.keys(value).length > 0);
export const settingsUpdateSchema = z.object({
  dailyTarget: z.number().int().min(1).max(50).optional(),
  scheduleHours: z.tuple([z.literal(0)]).optional(),
}).strict().refine(value => Object.keys(value).length > 0);
export const resumeSchema = sessionLineageSchema.extend({ roundId: z.string().min(1).max(150) }).strict();
export const scanSessionResumeSchema=z.object({roundId:z.string().min(1).max(150),actionId:z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),sessionChecked:z.literal(true),expectedFence:z.enum(['login-required','captcha-required','access-denied']),expectedAttempts:z.number().int().nonnegative()}).strict();
export const scanRetrySchema=z.object({roundId:z.string().min(1).max(150),storeKeys:z.array(keySchema).min(1).max(100),actionId:z.string().regex(/^[A-Za-z0-9_-]{8,128}$/)}).strict();
export const backupIdSchema = z.string().uuid();
export const restoreCommandSchema = z.object({ backupId: backupIdSchema,
  confirmation: z.string().uuid() }).strict().refine(value => value.backupId === value.confirmation,
    { message: 'Restore confirmation must match backup ID', path: ['confirmation'] });
export const diagnosticRetentionSchema = z.object({ dryRun: z.boolean().default(true) }).strict();
export const pageSchema = z.object({
  roundId: z.string().min(1).max(150),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();
export const storeKeySchema = z.object({ key: keySchema }).strict();
export const observationIdSchema = z.object({ observationId: z.string().min(1).max(300) }).strict();
export const useCommandSchema = z.object({ observationId: z.string().min(1).max(300), actionId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/) }).strict();
export const undoCommandSchema = z.object({ actionId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/), reason: z.string().max(500).nullable().optional() }).strict();
export const useEventIdSchema = z.object({ eventId: z.string().min(1).max(300) }).strict();
export const useHistorySchema = z.object({ shopId: idSchema, itemId: idSchema, limit: z.coerce.number().int().min(1).max(100).default(50) }).strict();
export const shortlistCommandSchema = z.object({ observationId: z.string().min(1).max(300), note: z.string().max(1000).nullable().optional() }).strict();
export const shortlistQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }).strict();
export const dailyItemIdSchema = z.object({ dailyItemId: z.string().min(1).max(300) }).strict();
export const withdrawalSchema = z.object({ kind: z.enum(['product-removed', 'extra-comm-disappeared']),
  verifiedAt: z.string().min(1).max(50), reference: z.string().trim().min(1).max(300) }).strict();
export type ResumeCommand = z.infer<typeof resumeSchema>;
