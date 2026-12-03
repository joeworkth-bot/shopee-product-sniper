import type { ObservationRecord } from '../storage/repositories.js';
import { DEFAULT_POLICY, isV2Policy, type PolicyDraft, type ScorePolicy } from './score-policy.js';

export interface SelectionCandidate {
  observation: ObservationRecord;
  firstSeenAt: string | null;
  lastEffectiveUseAt: string | null;
  score: number;
  scoreComplete: boolean;
  storePeerCount: number;
  livePeerCount: number;
  beforePreviousAt: string | null;
  previousDelta: number | null;
  currentDelta: number | null;
  hot: boolean;
  useCycles?: number;
  passesHardGates?: boolean;
}
export interface RankedSelection { candidate: SelectionCandidate; group: 'new' | 'accelerating' | 'used' }

export function selectionMixTargets(target: number, newProductPercent: number) {
  const newTarget = Math.round(target * newProductPercent / 100);
  return { newTarget, reuseTarget: target - newTarget };
}

export function eligibleUsed(
  candidate: SelectionCandidate,
  at: string,
  policy: PolicyDraft | ScorePolicy = DEFAULT_POLICY,
): boolean {
  const usedAt = candidate.lastEffectiveUseAt ? Date.parse(candidate.lastEffectiveUseAt) : NaN;
  const now = Date.parse(at);
  const baseEligible =
    (policy.maxUseCycles === null || (candidate.useCycles ?? 1) < policy.maxUseCycles)
    && Number.isFinite(usedAt)
    && Number.isFinite(now)
    && now - usedAt >= policy.cooldownHours * 3_600_000;
  if (!baseEligible) return false;

  if (isV2Policy(policy)) {
    // sniper-v2 removes the 10-peer-per-store lock and evaluates reuse via 5-pillar score + hard gates.
    return candidate.scoreComplete && candidate.passesHardGates !== false;
  }

  return candidate.scoreComplete
    && candidate.storePeerCount + 1 >= 10
    && candidate.livePeerCount + 1 >= 10
    && candidate.beforePreviousAt !== null
    && Date.parse(candidate.beforePreviousAt) >= usedAt
    && candidate.previousDelta !== null
    && candidate.currentDelta !== null
    && candidate.currentDelta > 0;
}

function identityOrder(a: SelectionCandidate, b: SelectionCandidate): number {
  return a.observation.shopId < b.observation.shopId ? -1 : a.observation.shopId > b.observation.shopId ? 1
    : a.observation.itemId < b.observation.itemId ? -1 : a.observation.itemId > b.observation.itemId ? 1 : 0;
}

export function rankCandidates(
  candidates: SelectionCandidate[],
  at: string,
  policy: PolicyDraft | ScorePolicy = DEFAULT_POLICY,
): RankedSelection[] {
  const v2 = isV2Policy(policy);
  const eligible = candidates.flatMap<RankedSelection>(candidate => {
    if (!candidate.lastEffectiveUseAt) {
      if (v2 && candidate.passesHardGates === false) return [];
      return [{ candidate, group: 'new' as const }];
    }
    return eligibleUsed(candidate, at, policy)
      ? [{ candidate, group: candidate.hot ? 'accelerating' as const : 'used' as const }]
      : [];
  });
  return eligible.sort((a, b) => {
    if (a.group === 'new' && b.group !== 'new') return -1;
    if (b.group === 'new' && a.group !== 'new') return 1;
    if (v2) {
      // sniper-v2 ranks both New and Reuse pools internally by 0-100 Commercial Opportunity Score.
      if (a.candidate.score !== b.candidate.score) return b.candidate.score - a.candidate.score;
      const aTime = Date.parse(a.candidate.observation.postedAt ?? a.candidate.firstSeenAt ?? '');
      const bTime = Date.parse(b.candidate.observation.postedAt ?? b.candidate.firstSeenAt ?? '');
      const safeA = Number.isFinite(aTime) ? aTime : -Infinity;
      const safeB = Number.isFinite(bTime) ? bTime : -Infinity;
      if (safeA !== safeB) return safeB - safeA;
      return identityOrder(a.candidate, b.candidate);
    }
    if (a.group === 'new' && b.group === 'new') {
      const ap = a.candidate.observation.postedAt;
      const bp = b.candidate.observation.postedAt;
      if (ap && !bp) return -1;
      if (bp && !ap) return 1;
      const aTime = Date.parse(ap ?? a.candidate.firstSeenAt ?? '');
      const bTime = Date.parse(bp ?? b.candidate.firstSeenAt ?? '');
      const safeA = Number.isFinite(aTime) ? aTime : -Infinity;
      const safeB = Number.isFinite(bTime) ? bTime : -Infinity;
      if (safeA !== safeB) return safeB - safeA;
    } else if (a.candidate.score !== b.candidate.score) return b.candidate.score - a.candidate.score;
    return identityOrder(a.candidate, b.candidate);
  });
}
