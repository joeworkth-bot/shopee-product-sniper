import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import type { SqliteDatabase } from '../storage/database.js';
import type { Repositories } from '../storage/repositories.js';
import { DEFAULT_WEIGHTS, SCORE_VERSION } from './score-types.js';
import {
  DEFAULT_V2_HARD_GATES,
  DEFAULT_V2_WEIGHTS,
  SCORE_V2_PRESETS,
  SCORE_V2_VERSION,
  scoreV2HardGatesSchema,
  scoreV2WeightsSchema,
  type ScoreV2HardGates,
  type ScoreV2PresetId,
  type ScoreV2Weights,
} from './score-v2.js';
import { bangkokDate } from './use-events.js';

const v1WeightsSchema = z.object({
  store: z.number().int().min(0).max(100),
  live: z.number().int().min(0).max(100),
  acceleration: z.number().int().min(0).max(100),
  freshness: z.number().int().min(0).max(100),
}).strict().refine(w => Object.values(w).reduce((a, b) => a + b, 0) === 100, 'น้ำหนักต้องรวมเป็น 100%');

const v2PresetSchema = z.enum(['balanced', 'high_commission', 'new_drop_hunter', 'proven_winner']);

const v1DraftSchema = z.object({
  formulaVersion: z.literal(SCORE_VERSION).optional(),
  weights: v1WeightsSchema,
  cooldownHours: z.number().int().positive().max(87600),
  maxUseCycles: z.number().int().positive().nullable(),
  newProductPercent: z.number().int().min(0).max(100).nullable().optional(),
}).strict();

const v2DraftSchema = z.object({
  formulaVersion: z.literal(SCORE_V2_VERSION),
  weights: v1WeightsSchema.optional(),
  v2Weights: scoreV2WeightsSchema,
  v2Preset: v2PresetSchema.nullable().optional(),
  hardGates: scoreV2HardGatesSchema.optional(),
  cooldownHours: z.number().int().positive().max(87600),
  maxUseCycles: z.number().int().positive().nullable(),
  newProductPercent: z.number().int().min(0).max(100).nullable().optional(),
}).strict();

export const policyDraftSchema = z.union([v2DraftSchema, v1DraftSchema]);
export type PolicyDraft = z.infer<typeof policyDraftSchema>;

export interface ScorePolicy {
  policyId: string;
  revision: number;
  effectiveLocalDate: string;
  formulaVersion: string;
  weights: { store: number; live: number; acceleration: number; freshness: number };
  v2Weights?: ScoreV2Weights | undefined;
  v2Preset?: ScoreV2PresetId | null | undefined;
  hardGates?: ScoreV2HardGates | undefined;
  cooldownHours: number;
  maxUseCycles: number | null;
  newProductPercent?: number | null | undefined;
}

export const DEFAULT_POLICY: ScorePolicy = {
  policyId: 'default-sniper-v1',
  revision: 0,
  effectiveLocalDate: '1970-01-01',
  formulaVersion: SCORE_VERSION,
  weights: DEFAULT_WEIGHTS,
  cooldownHours: 48,
  maxUseCycles: null,
};

export const DEFAULT_V2_POLICY: ScorePolicy = {
  policyId: 'default-sniper-v2',
  revision: 0,
  effectiveLocalDate: '1970-01-01',
  formulaVersion: SCORE_V2_VERSION,
  weights: DEFAULT_WEIGHTS,
  v2Weights: DEFAULT_V2_WEIGHTS,
  v2Preset: 'balanced',
  hardGates: DEFAULT_V2_HARD_GATES,
  cooldownHours: 48,
  maxUseCycles: null,
  newProductPercent: 70,
};

export function isV2Policy(policy: { formulaVersion?: string | undefined } | null | undefined): boolean {
  return policy?.formulaVersion === SCORE_V2_VERSION;
}

export function normalizePolicyDraft(draft: PolicyDraft, revision: number, effectiveLocalDate: string): ScorePolicy {
  if (draft.formulaVersion === SCORE_V2_VERSION) {
    return {
      policyId: randomUUID(),
      revision,
      effectiveLocalDate,
      formulaVersion: SCORE_V2_VERSION,
      weights: draft.weights ?? DEFAULT_WEIGHTS,
      v2Weights: draft.v2Weights,
      v2Preset: draft.v2Preset ?? null,
      hardGates: draft.hardGates ?? DEFAULT_V2_HARD_GATES,
      cooldownHours: draft.cooldownHours,
      maxUseCycles: draft.maxUseCycles,
      newProductPercent: draft.newProductPercent === undefined ? 70 : draft.newProductPercent,
    };
  }
  return {
    policyId: randomUUID(),
    revision,
    effectiveLocalDate,
    formulaVersion: SCORE_VERSION,
    weights: draft.weights,
    cooldownHours: draft.cooldownHours,
    maxUseCycles: draft.maxUseCycles,
    ...(draft.newProductPercent !== undefined ? { newProductPercent: draft.newProductPercent } : {}),
  };
}

export function createScorePolicyService(db: SqliteDatabase, repos: Repositories) {
  const revision = () => Number(repos.settings.get('score-policy:revision')?.value.revision ?? 0);
  const rows = () =>
    (db.prepare('SELECT json,cancelled FROM score_policies ORDER BY revision').all() as { json: string; cancelled: number }[])
      .map(r => ({ ...(JSON.parse(r.json) as ScorePolicy), cancelled: !!r.cancelled }));
  const active = (at = new Date().toISOString()): ScorePolicy =>
    rows().filter(p => !p.cancelled && p.effectiveLocalDate <= bangkokDate(at)).at(-1) ?? DEFAULT_POLICY;
  const read = (at = new Date().toISOString()) => ({
    revision: revision(),
    active: active(at),
    pending: rows().filter(p => !p.cancelled && p.effectiveLocalDate > bangkokDate(at)).at(-1) ?? null,
    history: rows(),
    presets: SCORE_V2_PRESETS,
    defaultV2: DEFAULT_V2_POLICY,
  });

  function command(expected: number, key: string, body: unknown, run: () => void, at: string) {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw Error('Invalid action id');
    const hash = createHash('sha256').update(JSON.stringify([expected, body])).digest('hex');
    return db.transaction(() => {
      const old = repos.settings.get('score-policy:command:' + key)?.value;
      if (old) {
        if (old.hash !== hash) throw Error('Action id conflict');
        return old.result as ReturnType<typeof read>;
      }
      if (revision() !== expected) throw Error('Score policy revision conflict');
      run();
      repos.settings.set({ key: 'score-policy:revision', value: { revision: expected + 1 } });
      const result = read(at);
      repos.settings.set({ key: 'score-policy:command:' + key, value: { hash, result } });
      return result;
    })();
  }

  return {
    active,
    read,
    forSet: (id: string, at: string) =>
      (repos.settings.get('daily-policy:' + id)?.value.policy as unknown as ScorePolicy | undefined) ?? active(at),
    pin: (id: string, at: string) => {
      const key = 'daily-policy:' + id;
      if (!repos.settings.get(key)) repos.settings.set({ key, value: { policy: active(at) } });
      return repos.settings.get(key)!.value.policy as unknown as ScorePolicy;
    },
    save: (draft: unknown, expected: number, key: string, at = new Date().toISOString(), immediate = false) => {
      const value = policyDraftSchema.parse(draft);
      return command(expected, key, immediate ? { ...value, immediate: true } : value, () => {
        const today = bangkokDate(at);
        if (immediate) {
          db.prepare('UPDATE score_policies SET cancelled=1 WHERE cancelled=0 AND effective_date>=?').run(today);
          const policy = normalizePolicyDraft(value, expected + 1, today);
          db.prepare('INSERT INTO score_policies(policy_id,revision,effective_date,json) VALUES(?,?,?,?)').run(
            policy.policyId, policy.revision, today, JSON.stringify(policy),
          );
        } else {
          db.prepare('UPDATE score_policies SET cancelled=1 WHERE cancelled=0 AND effective_date>?').run(today);
          const tomorrow = bangkokDate(new Date(Date.parse(at) + 86400000).toISOString());
          const policy = normalizePolicyDraft(value, expected + 1, tomorrow);
          db.prepare('INSERT INTO score_policies(policy_id,revision,effective_date,json) VALUES(?,?,?,?)').run(
            policy.policyId, policy.revision, tomorrow, JSON.stringify(policy),
          );
        }
      }, at);
    },
    cancel: (expected: number, key: string, at = new Date().toISOString()) =>
      command(expected, key, { cancel: true }, () => {
        db.prepare('UPDATE score_policies SET cancelled=1 WHERE cancelled=0 AND effective_date>?').run(bangkokDate(at));
      }, at),
  };
}
