import { acceleration, displayedCount, exactDelta, freshnessLimit, freshnessPoints, hoursBetween, percentile } from './metrics.js';
import { DEFAULT_WEIGHTS, SCORE_VERSION, type ScoreInput, type ScoreResult } from './score-types.js';

export function scoreProduct(input: ScoreInput): ScoreResult {
  const { current, previous, beforePrevious, used, now } = input;
  const weights=input.weights??DEFAULT_WEIGHTS;
  const cadence = input.cadenceHours ?? 24;
  const freshHours = hoursBetween(current.observedAt, now);
  const fresh = freshHours !== null ? freshHours <= freshnessLimit(cadence) : current.observedAt === now;
  const reasons: string[] = [];
  const quality: ScoreResult['quality'] = { fresh, freshnessHours: freshHours, cadenceHours: cadence };
  if (!used) return { version: SCORE_VERSION, score: 100, components: { store: null, live: null, acceleration: null, freshness: null },
    quality: { ...quality, policy: 'never-used' }, reasons: ['ยังไม่เคยใช้'], hot: false, complete: true, livePercentile: null, deltas: { previous: null, current: null } };

  const datePoints = freshnessPoints(current.postedAt, current.observedAt, current.dateStatus, current.dateIncomplete);
  const ageHours = current.postedAt && Date.parse(current.observedAt) >= Date.parse(current.postedAt)
    ? (Date.parse(current.observedAt) - Date.parse(current.postedAt)) / 3_600_000 : null;
  const count = displayedCount(current);
  const storeRate = count !== null && ageHours !== null ? count / Math.max(ageHours / 24, 0.25) : null;
  const storePeers = input.storePeers.filter(row => row.storeKey === current.storeKey && row.observationId !== current.observationId)
    .map(row => { const sales = displayedCount(row); const age = row.postedAt && Date.parse(row.observedAt) >= Date.parse(row.postedAt)
      ? (Date.parse(row.observedAt) - Date.parse(row.postedAt)) / 3_600_000 : null;
      return sales !== null && age !== null && row.dateStatus === 'valid' && !row.dateIncomplete ? sales / Math.max(age / 24, 0.25) : null; })
    .filter((value): value is number => value !== null);
  const storePercentile = storeRate !== null && current.dateStatus === 'valid' && !current.dateIncomplete ? percentile(storeRate, storePeers) : null;
  const currentDelta = exactDelta(previous, current, cadence);
  const previousDelta = previous ? exactDelta(beforePrevious, previous, cadence) : null;
  const liveRate = currentDelta ? currentDelta.delta / currentDelta.days : null;
  const peerRates = input.livePeers.filter(pair => pair.current.observationId !== current.observationId && pair.current.storeKey === current.storeKey
    && pair.current.roundId === current.roundId && pair.previous.roundId === previous?.roundId)
    .map(pair => exactDelta(pair.previous, pair.current, cadence)).filter((value): value is { delta: number; days: number } => value !== null)
    .map(value => value.delta / value.days);
  const livePercentile = liveRate === null ? null : percentile(liveRate, peerRates);
  const accel = acceleration(previousDelta, currentDelta);
  const components = { store: storePercentile === null ? null : storePercentile * (weights.store / 100),
    live: livePercentile === null ? null : livePercentile * (weights.live / 100),
    acceleration: accel.points===null?null:accel.points*(weights.acceleration/20),
    freshness: datePoints===null?null:datePoints*(weights.freshness/10) };
  if (components.store === null) reasons.push('store-baseline-unknown');
  if (components.live === null) reasons.push('live-baseline-or-delta-unknown');
  if (components.acceleration === null) reasons.push('acceleration-interval-unknown');
  if (components.freshness === null) reasons.push('posted-at-unknown');
  if (accel.started) reasons.push('เริ่มมียอดขาย');
  if (!fresh) reasons.push('snapshot-stale');
  const complete = Object.values(components).every(value => value !== null) && fresh;
  const hot = fresh && previousDelta !== null && currentDelta !== null && livePercentile !== null && livePercentile >= 80
    && accel.ratio !== null && accel.ratio >= 1.5 && previousDelta.delta >= 5 && currentDelta.delta >= 5;
  return { version: SCORE_VERSION, score: Object.values(components).reduce<number>((total, value) => total + (value ?? 0), 0),
    components, quality: { ...quality, storePeerCount: storePeers.length, livePeerCount: peerRates.length, storePercentile,
      livePercentile, accelerationRatio: accel.ratio, postedAtStatus: current.dateStatus }, reasons, hot, complete, livePercentile,
    deltas: { previous: previousDelta?.delta ?? null, current: currentDelta?.delta ?? null } };
}
