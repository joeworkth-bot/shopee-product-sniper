import { latestSlot } from '../host.js';

export function currentBangkokMidnight(now: Date): { id: string; at: number; nextAt: number } {
  return latestSlot(now, [0]);
}

export function delayUntilNextSlot(now: Date): number {
  return Math.max(1, currentBangkokMidnight(now).nextAt - now.getTime());
}

/** One current slot is considered on wake. Older missed days are never enumerated. */
export function currentSlotAfterWake(now: Date): { id: string; at: number; nextAt: number } {
  return currentBangkokMidnight(now);
}
