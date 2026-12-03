import type { ObservationRecord } from '../storage/repositories.js';

export const SCORE_VERSION = 'sniper-v1';
export interface ScoreWeights {store:number;live:number;acceleration:number;freshness:number}
export const DEFAULT_WEIGHTS:ScoreWeights={store:40,live:30,acceleration:20,freshness:10};
export type ScoreObservation = Pick<ObservationRecord, 'observationId' | 'roundId' | 'storeKey' | 'shopId' | 'itemId' | 'observedAt' | 'postedAt' | 'dateStatus' | 'dateIncomplete' | 'salesValue' | 'salesPrecision' | 'salesMetric' | 'salesSource' | 'extraComm'>;
export interface ScoreInput {
  current: ScoreObservation;
  previous?: ScoreObservation;
  beforePrevious?: ScoreObservation;
  storePeers: ScoreObservation[];
  livePeers: { current: ScoreObservation; previous: ScoreObservation }[];
  used: boolean;
  now: string;
  cadenceHours?: number;
  weights?: ScoreWeights;
}
export interface ScoreResult {
  version: typeof SCORE_VERSION;
  score: number;
  components: { store: number | null; live: number | null; acceleration: number | null; freshness: number | null };
  quality: Record<string, string | number | boolean | null>;
  reasons: string[];
  hot: boolean;
  complete: boolean;
  livePercentile: number | null;
  deltas: { previous: number | null; current: number | null };
}
