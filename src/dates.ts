import { z } from 'zod';

const clockSchema = z.iso.datetime();
const rawSchema = z.union([z.string(), z.number().finite(), z.null()]);
const sourceSchema = z.enum(['response', 'react']);
const reasonSchema = z.enum(['valid', 'missing', 'invalid-value', 'future-or-wrong-unit', 'invalid-capture-time']);
export const dateLocationSchema = z.string().max(160).regex(/^(card|anchor|inner\[\d{1,2}\])\.fiber\[\d{1,2}\]\.memoizedProps(?:\.(item|item_basic|item_data|data|product|cardProps)){0,3}$/);
export interface DateInput { raw: string | number | null; source: 'response' | 'react'; capturedAt: string; location?: string | undefined }
export const dateEvidenceSchema = z.object({
  policy: z.literal('ctime-unix-seconds-v1'),
  status: z.enum(['valid', 'missing', 'invalid', 'conflict']),
  postedAt: clockSchema.nullable(),
  source: z.enum(['response', 'react', 'none']),
  incomplete: z.literal(true).optional(),
  candidates: z.array(z.object({
    source: sourceSchema, raw: rawSchema, capturedAt: z.string().max(100),
    value: clockSchema.nullable(), reason: reasonSchema, location: dateLocationSchema.optional(),
  }).strict()).max(9),
}).strict();
export type DateEvidence = z.infer<typeof dateEvidenceSchema>;

/** Validate only the explicit ctime/seconds contract. Never guess units or first-seen dates. */
export function readCtime(raw: unknown, capturedAt: string): { value: string | null; reason: z.infer<typeof reasonSchema> } {
  if (raw === null || raw === undefined) return { value: null, reason: 'missing' };
  if (!clockSchema.safeParse(capturedAt).success) return { value: null, reason: 'invalid-capture-time' };
  const seconds = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return { value: null, reason: 'invalid-value' };
  const millis = seconds * 1000;
  if (millis > Date.parse(capturedAt)) return { value: null, reason: 'future-or-wrong-unit' };
  return { value: new Date(millis).toISOString(), reason: 'valid' };
}

/** Callers must filter candidates by full shop:item identity before resolving dates. */
export function resolveDateEvidence(inputs: DateInput[], observedAt: string, incomplete = false): DateEvidence {
  const observationClockValid = clockSchema.safeParse(observedAt).success;
  const candidates: DateEvidence['candidates'] = inputs.map(input => {
    const reading = readCtime(input.raw, input.capturedAt);
    const invalidClock = !observationClockValid || !clockSchema.safeParse(input.capturedAt).success
      || Date.parse(input.capturedAt) > Date.parse(observedAt);
    return { ...input, ...(invalidClock ? { value: null, reason: 'invalid-capture-time' as const } : reading) };
  });
  const valid = candidates.filter(candidate => candidate.reason === 'valid');
  const conflict = new Set(valid.map(candidate => candidate.value)).size > 1;
  // Prefer response only when both valid candidates agree; invalid response cannot mask React.
  const chosen = conflict || incomplete ? undefined : valid.find(candidate => candidate.source === 'response') ?? valid[0];
  return {
    policy: 'ctime-unix-seconds-v1',
    status: conflict ? 'conflict' : chosen ? 'valid' : incomplete || candidates.some(c => c.reason !== 'missing') ? 'invalid' : 'missing',
    postedAt: chosen?.value ?? null, source: chosen?.source ?? 'none', candidates,
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}
