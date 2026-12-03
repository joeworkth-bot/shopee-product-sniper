import type { ScoreObservation } from './score-types.js';

export function hoursBetween(from: string, to: string): number | null {
  const hours = (Date.parse(to) - Date.parse(from)) / 3_600_000;
  return Number.isFinite(hours) && hours > 0 ? hours : null;
}

export function freshnessLimit(cadenceHours = 24): number {
  if (!Number.isFinite(cadenceHours) || cadenceHours <= 0) throw new RangeError('Invalid cadence');
  return cadenceHours + 6;
}

export function comparableWindow(hours: number, cadenceHours = 24): boolean {
  return hours >= cadenceHours / 2 && hours <= freshnessLimit(cadenceHours);
}

export function isComparableSalesSource(row: Pick<ScoreObservation, 'salesSource' | 'salesMetric'>): boolean {
  return (row.salesSource === 'dom' && row.salesMetric === 'displayed')
    || (row.salesSource === 'response' && row.salesMetric === 'lifetime');
}

export function exactDisplayed(row: ScoreObservation): number | null {
  return isComparableSalesSource(row) && row.salesPrecision === 'exact'
    && row.salesValue !== null && Number.isFinite(row.salesValue) && row.salesValue >= 0 ? row.salesValue : null;
}

export function displayedCount(row: ScoreObservation): number | null {
  return isComparableSalesSource(row) && row.salesPrecision !== 'unknown'
    && row.salesValue !== null && Number.isFinite(row.salesValue) && row.salesValue >= 0 ? row.salesValue : null;
}

export function exactDelta(previous: ScoreObservation | undefined, current: ScoreObservation, cadenceHours = 24): { delta: number; days: number } | null {
  if (!previous || previous.shopId !== current.shopId || previous.itemId !== current.itemId) return null;
  if (previous.salesSource !== current.salesSource || previous.salesMetric !== current.salesMetric) return null;
  const before = exactDisplayed(previous);
  const after = exactDisplayed(current);
  const hours = hoursBetween(previous.observedAt, current.observedAt);
  if (before === null || after === null || hours === null || !comparableWindow(hours, cadenceHours) || after < before) return null;
  return { delta: after - before, days: hours / 24 };
}

export function percentile(value: number, peers: number[]): number | null {
  if (!Number.isFinite(value) || peers.length === 0) return null;
  if (value === 0) return 0;
  return 100 * (peers.filter(peer => peer < value).length + 0.5 * peers.filter(peer => peer === value).length) / peers.length;
}

export function acceleration(previous: { delta: number; days: number } | null, current: { delta: number; days: number } | null): { points: number | null; ratio: number | null; started: boolean } {
  if (!previous || !current) return { points: null, ratio: null, started: false };
  if (previous.delta === 0) return { points: 0, ratio: current.delta > 0 ? null : 1, started: current.delta > 0 };
  const ratio = (current.delta / current.days) / (previous.delta / previous.days);
  const base = ratio <= 1 ? 0 : ratio < 1.5 ? (ratio - 1) * 20 : ratio < 2 ? 10 + (ratio - 1.5) * 10 : ratio < 3 ? 15 + (ratio - 2) * 5 : 20;
  return { points: base * Math.min(1, previous.delta / 5, current.delta / 5), ratio, started: false };
}

export function freshnessPoints(postedAt: string | null, observedAt: string, dateStatus: string, incomplete: boolean): number | null {
  if (!postedAt || dateStatus !== 'valid' || incomplete) return null;
  const age = (Date.parse(observedAt) - Date.parse(postedAt)) / 3_600_000;
  if (!Number.isFinite(age) || age < 0) return null;
  return age <= 24 ? 10 : age <= 72 ? 8 : age <= 168 ? 6 : age <= 336 ? 3 : 0;
}
