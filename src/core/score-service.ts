import { randomUUID } from 'node:crypto';
import { inTransaction, type SqliteDatabase } from '../storage/database.js';
import type { Repositories, ScoreProjectionRecord, ObservationRecord } from '../storage/repositories.js';
import { scoreProduct } from './score.js';
import { SCORE_VERSION, type ScoreResult } from './score-types.js';
import { createScorePolicyService, isV2Policy, type ScorePolicy } from './score-policy.js';
import {
  DEFAULT_V2_HARD_GATES,
  DEFAULT_V2_WEIGHTS,
  SCORE_V2_VERSION,
  readAffiliateRoiMap,
  scoreProductV2,
  type AffiliateProductRoi,
  type ScoreV2Result,
} from './score-v2.js';

export type UnifiedScoreResult = (Omit<ScoreResult, 'version'> & {
  version: typeof SCORE_VERSION | typeof SCORE_V2_VERSION;
  v2?: ScoreV2Result | undefined;
});

function v2ToUnified(v2: ScoreV2Result): UnifiedScoreResult {
  return {
    version: SCORE_V2_VERSION,
    score: v2.score,
    components: {
      store: v2.pillars.commission,
      live: v2.pillars.momentum,
      acceleration: v2.pillars.newness,
      freshness: v2.pillars.trust,
    },
    quality: v2.quality,
    reasons: v2.reasons,
    hot: v2.hot,
    complete: v2.complete,
    livePercentile: null,
    deltas: { previous: v2.deltas.previous, current: v2.deltas.current },
    v2,
  };
}

export function createScoreService(db: SqliteDatabase, repos: Repositories, contentRoot?: string) {
  const policies = createScorePolicyService(db, repos);
  const versionName = (policy: ScorePolicy) => {
    const base = isV2Policy(policy) ? SCORE_V2_VERSION : SCORE_VERSION;
    return policy.revision === 0 ? base : `${base}:policy:${policy.revision}`;
  };

  // A context belongs to one synchronous read only; never retain it after a write
  // or across asynchronous work. Cohort-filtered repository queries stay canonical.
  const createReadContext = () => {
    const observations = new Map<string, ObservationRecord | undefined>();
    const qualified = new Map<string, boolean>();
    const histories = new Map<string, ObservationRecord[]>();
    const v2Histories = new Map<string, ObservationRecord[]>();
    const peers = new Map<string, ObservationRecord[]>();
    const uses = new Map<string, ReturnType<typeof repos.useEvents.lastEffectiveUse>>();
    const pairs = new Map<string, Array<{ current: ObservationRecord; previous: ObservationRecord }>>();
    let affiliateRoiMap: Map<string, AffiliateProductRoi> | undefined;

    const memo = <T>(values: Map<string, T>, key: string, read: () => T): T => {
      if (!values.has(key)) values.set(key, read());
      return values.get(key)!;
    };
    const peerRows = (roundId: string, storeKey: string) =>
      memo(peers, JSON.stringify([roundId, storeKey]), () => repos.observations.scorePeers(roundId, storeKey));

    return {
      observe: (o: ObservationRecord) => { observations.set(o.observationId, o); },
      get: (id: string) => memo(observations, id, () => repos.observations.get(id)),
      qualified: (id: string) => memo(qualified, id, () => repos.observations.isQualified(id)),
      history: (o: ObservationRecord, limit = 3) =>
        memo(histories, JSON.stringify([o.shopId, o.itemId, o.observedAt, o.roundId, limit]), () =>
          repos.observations.scoreHistory(o.shopId, o.itemId, o.observedAt, o.roundId, limit)),
      v2History: (o: ObservationRecord, limit = 8) =>
        memo(v2Histories, JSON.stringify([o.shopId, o.itemId, o.observedAt, limit]), () =>
          repos.observations.v2History(o.shopId, o.itemId, o.observedAt, limit)),
      affiliateRoi: (shopId: string, itemId: string): AffiliateProductRoi | null => {
        if (!affiliateRoiMap) affiliateRoiMap = readAffiliateRoiMap(contentRoot);
        return affiliateRoiMap.get(`${shopId}:${itemId}`) ?? null;
      },
      lastUse: (shopId: string, itemId: string) =>
        memo(uses, JSON.stringify([shopId, itemId]), () => repos.useEvents.lastEffectiveUse(shopId, itemId)),
      peers: peerRows,
      livePeers: (roundId: string, previousRoundId: string | undefined, storeKey: string) =>
        previousRoundId
          ? memo(pairs, JSON.stringify([roundId, previousRoundId, storeKey]), () => {
              const currentRound = repos.rounds.get(roundId);
              const previousRound = repos.rounds.get(previousRoundId);
              const sameLineage =
                !!currentRound && !!previousRound
                && currentRound.sourceHash === previousRound.sourceHash
                && currentRound.configHash === previousRound.configHash;
              const prior = new Map(peerRows(previousRoundId, storeKey).map(o => [JSON.stringify([o.shopId, o.itemId]), o]));
              return peerRows(roundId, storeKey).flatMap(o => {
                const previous = prior.get(JSON.stringify([o.shopId, o.itemId]));
                return previous && (sameLineage || (!!o.adapterVersion && previous.adapterVersion === o.adapterVersion && previous.salesSource === o.salesSource && previous.salesMetric === o.salesMetric))
                  ? [{ current: o, previous }]
                  : [];
              });
            })
          : [],
    };
  };

  const evaluateV2 = (
    current: ObservationRecord,
    at = new Date().toISOString(),
    policy = policies.active(at),
    context = createReadContext(),
    usedOverride?: boolean,
  ): ScoreV2Result => {
    const used = usedOverride ?? (context.lastUse(current.shopId, current.itemId) !== null);
    const history = context.v2History(current, 8);
    const affiliateRoi = context.affiliateRoi(current.shopId, current.itemId);
    return scoreProductV2({
      current,
      history,
      used,
      now: at,
      weights: policy.v2Weights ?? DEFAULT_V2_WEIGHTS,
      hardGates: policy.hardGates ?? DEFAULT_V2_HARD_GATES,
      affiliateRoi,
    });
  };

  const evaluate = (
    observationId: string,
    at = new Date().toISOString(),
    policy = policies.active(at),
    context = createReadContext(),
  ): UnifiedScoreResult => {
    const current = context.get(observationId);
    if (!current || !context.qualified(observationId)) throw Error('Score requires complete normal observation');
    const used = context.lastUse(current.shopId, current.itemId) !== null;
    if (isV2Policy(policy)) {
      return v2ToUnified(evaluateV2(current, at, policy, context, used));
    }
    if (!used) {
      return scoreProduct({ current, storePeers: [], livePeers: [], used, now: at, weights: policy.weights });
    }
    const history = context.history(current);
    const previous = history[1];
    return scoreProduct({
      current,
      ...(previous ? { previous } : {}),
      ...(history[2] ? { beforePrevious: history[2] } : {}),
      storePeers: context.peers(current.roundId, current.storeKey),
      livePeers: context.livePeers(current.roundId, previous?.roundId, current.storeKey),
      used,
      now: at,
      weights: policy.weights,
    });
  };

  return {
    evaluate,
    evaluateV2,
    createReadContext,
    read(observationId: string): ScoreProjectionRecord | undefined {
      const version = repos.scoreVersions.getByVersion(versionName(policies.active()));
      return version ? repos.scoreProjections.get(observationId, version.scoreVersionId) : undefined;
    },
    recompute(
      observationId: string,
      at = new Date().toISOString(),
      policy = policies.active(at),
      context = createReadContext(),
    ): ScoreProjectionRecord {
      return inTransaction(db, () => {
        const current = context.get(observationId);
        if (!current) throw new Error('Observation missing');
        if (!context.qualified(observationId)) throw new Error('Score requires complete normal round');

        if (isV2Policy(policy)) {
          const v2Hist = context.v2History(current, 8);
          if (v2Hist[0]?.observationId !== observationId) throw new Error('Score requires latest observation');
          const used = context.lastUse(current.shopId, current.itemId) !== null;
          const v2 = evaluateV2(current, at, policy, context, used);
          let version = repos.scoreVersions.getByVersion(versionName(policy));
          if (!version) {
            version = {
              scoreVersionId: randomUUID(),
              version: versionName(policy),
              rules: {
                formulaVersion: SCORE_V2_VERSION,
                v2Weights: v2.weights,
                hardGates: policy.hardGates ?? DEFAULT_V2_HARD_GATES,
                policyId: policy.policyId,
              },
            };
            repos.scoreVersions.create(version);
          }
          const record: ScoreProjectionRecord = {
            projectionId: repos.scoreProjections.get(observationId, version.scoreVersionId)?.projectionId ?? randomUUID(),
            observationId,
            scoreVersionId: version.scoreVersionId,
            score: v2.score,
            components: {
              ...v2.pillars,
              tier: v2.tier,
              confidence: v2.confidence,
              missingPillars: v2.missingPillars,
              estCommThb: v2.economics.estCommThb,
              effectiveRateBps: v2.economics.effectiveRateBps,
              hardGateFailures: v2.hardGateFailures,
              passesHardGates: v2.passesHardGates,
              reasons: v2.reasons,
              hot: v2.hot,
              breakout: v2.breakout,
              complete: v2.complete,
              deltas: { previous: v2.deltas.previous, current: v2.deltas.current },
            },
            quality: v2.quality,
            scoredAt: at,
          };
          repos.scoreProjections.replace(record);
          repos.catalog.updateV2Score(current.shopId, current.itemId, v2.score, v2.tier, v2.economics.estCommThb);
          return record;
        }

        const history = context.history(current, 3);
        if (history[0]?.observationId !== observationId) throw new Error('Score requires latest observation');
        const previous = history[1];
        const used = context.lastUse(current.shopId, current.itemId) !== null;
        const peers = used ? context.peers(current.roundId, current.storeKey) : [];
        const livePeers = used ? context.livePeers(current.roundId, previous?.roundId, current.storeKey) : [];
        const result = scoreProduct({
          current,
          ...(previous ? { previous } : {}),
          ...(history[2] ? { beforePrevious: history[2] } : {}),
          storePeers: peers,
          livePeers,
          used,
          now: at,
          weights: policy.weights,
        });
        let version = repos.scoreVersions.getByVersion(versionName(policy));
        if (!version) {
          version = {
            scoreVersionId: randomUUID(),
            version: versionName(policy),
            rules: { cadenceHours: 24, weights: Object.values(policy.weights), policyId: policy.policyId },
          };
          repos.scoreVersions.create(version);
        }
        const record: ScoreProjectionRecord = {
          projectionId: repos.scoreProjections.get(observationId, version.scoreVersionId)?.projectionId ?? randomUUID(),
          observationId,
          scoreVersionId: version.scoreVersionId,
          score: result.score,
          components: {
            ...result.components,
            reasons: result.reasons,
            hot: result.hot,
            complete: result.complete,
            deltas: result.deltas,
          },
          quality: result.quality,
          scoredAt: at,
        };
        repos.scoreProjections.replace(record);
        return record;
      });
    },
  };
}
