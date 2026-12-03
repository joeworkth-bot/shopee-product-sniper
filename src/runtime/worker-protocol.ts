import { z } from 'zod';
import { eventSchema } from '../contracts.js';

const identity = {
  schemaVersion: z.literal(1),
  jobId: z.string().min(1).max(200),
  attemptId: z.string().min(1).max(200),
  generation: z.number().int().positive(),
  sequence: z.number().int().positive(),
};

const runtimeEnvelopeSchema = z.object({
  ...identity,
  type: z.literal('event'),
  roundId: z.string().min(1).max(200),
  token: z.string().uuid(),
  event: eventSchema,
}).strict();

const runtimeAckSchema = z.object({ ...identity, type: z.literal('ack') }).strict();

export type RuntimeEnvelope = z.infer<typeof runtimeEnvelopeSchema>;
export type RuntimeAck = z.infer<typeof runtimeAckSchema>;

export function parseRuntimeEnvelope(raw: unknown): RuntimeEnvelope {
  const parsed = runtimeEnvelopeSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid runtime message');
  return parsed.data;
}

export function parseRuntimeAck(raw: unknown): RuntimeAck {
  const parsed = runtimeAckSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid runtime ACK');
  return parsed.data;
}
