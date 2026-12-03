import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { MICRO_BAHT_SCALE } from '../affiliate/contracts.js';
import type { ObservationRecord, ShopType } from '../storage/repositories.js';
import { displayedCount, exactDisplayed, hoursBetween } from './metrics.js';

export const SCORE_V2_VERSION = 'sniper-v2' as const;
export const DEFAULT_PLATFORM_CAP_THB = 225;

export const scoreV2WeightsSchema = z.object({
  commission: z.number().int().min(0).max(100),
  momentum: z.number().int().min(0).max(100),
  newness: z.number().int().min(0).max(100),
  trust: z.number().int().min(0).max(100),
  roi: z.number().int().min(0).max(100),
}).strict().refine(
  w => w.commission + w.momentum + w.newness + w.trust + w.roi === 100,
  'น้ำหนักทั้ง 5 เสาหลักต้องรวมเป็น 100%',
);

export type ScoreV2Weights = z.infer<typeof scoreV2WeightsSchema>;
export type ScoreV2PillarKey = keyof ScoreV2Weights;

export const scoreV2HardGatesSchema = z.object({
  minCommissionRateBps: z.number().int().min(0).max(10000).default(0),
  minEstCommThb: z.number().min(0).max(10000).default(0),
  minPrice: z.number().min(0).max(1000000).nullable().default(null),
  maxPrice: z.number().min(0).max(1000000).nullable().default(null),
  minRating: z.number().min(0).max(5).nullable().default(4.0),
  requireInStock: z.boolean().default(true),
}).strict().refine(
  g => g.minPrice === null || g.maxPrice === null || g.minPrice <= g.maxPrice,
  'ราคาต่ำสุดต้องไม่เกินราคาสูงสุด',
);

export type ScoreV2HardGates = z.infer<typeof scoreV2HardGatesSchema>;

export const DEFAULT_V2_WEIGHTS: ScoreV2Weights = {
  commission: 30,
  momentum: 30,
  newness: 20,
  trust: 10,
  roi: 10,
};

export const DEFAULT_V2_HARD_GATES: ScoreV2HardGates = {
  minCommissionRateBps: 0,
  minEstCommThb: 0,
  minPrice: null,
  maxPrice: null,
  minRating: 4.0,
  requireInStock: true,
};

export type ScoreV2PresetId = 'balanced' | 'high_commission' | 'new_drop_hunter' | 'proven_winner';

export interface ScoreV2Preset {
  readonly id: ScoreV2PresetId;
  readonly label: string;
  readonly description: string;
  readonly weights: ScoreV2Weights;
  readonly newProductPercent: number;
  readonly hardGates: ScoreV2HardGates;
}

export const SCORE_V2_PRESETS: readonly ScoreV2Preset[] = [
  {
    id: 'balanced',
    label: 'สมดุลทำเงิน (แนะนำ)',
    description: 'ชั่งน้ำหนักค่าคอมมิชชั่นและแรงขายเท่ากัน พร้อมดันสินค้ามาใหม่และอ้างอิงยอดจริง',
    weights: { commission: 30, momentum: 30, newness: 20, trust: 10, roi: 10 },
    newProductPercent: 70,
    hardGates: { ...DEFAULT_V2_HARD_GATES },
  },
  {
    id: 'high_commission',
    label: 'ล่าค่าคอมสูง',
    description: 'เน้นสินค้าที่ได้บาท/ออเดอร์และ % ExtraComm สูงสุด',
    weights: { commission: 45, momentum: 25, newness: 10, trust: 10, roi: 10 },
    newProductPercent: 60,
    hardGates: { ...DEFAULT_V2_HARD_GATES, minCommissionRateBps: 500, minEstCommThb: 15 },
  },
  {
    id: 'new_drop_hunter',
    label: 'ล่าสินค้ามาใหม่',
    description: 'ชิงจังหวะสินค้าลงขายใหม่ 24–72 ชม. ที่เริ่มมียอดขยับก่อนคู่แข่ง',
    weights: { commission: 20, momentum: 25, newness: 40, trust: 10, roi: 5 },
    newProductPercent: 85,
    hardGates: { ...DEFAULT_V2_HARD_GATES },
  },
  {
    id: 'proven_winner',
    label: 'เน้นขายดี + เคยได้เงินจริง',
    description: 'เน้นสินค้าที่ขายต่อเนื่องและมีประวัติปิดออเดอร์จริงจาก Shopee Video',
    weights: { commission: 20, momentum: 35, newness: 10, trust: 15, roi: 20 },
    newProductPercent: 50,
    hardGates: { ...DEFAULT_V2_HARD_GATES, minRating: 4.5 },
  },
] as const;

export interface CommissionEconomics {
  price: number | null;
  platformRateBps: number | null;
  videoSellerRateBps: number | null;
  effectiveRateBps: number | null;
  platformCapThb: number;
  sellerCapThb: number | null;
  platformCommThb: number | null;
  sellerCommThb: number | null;
  estCommThb: number | null;
  isPlatformCapped: boolean;
  isSellerCapped: boolean;
}

export interface AffiliateProductRoi {
  orders: number;
  completedOrders: number;
  cancelledOrders: number;
  pendingOrders: number;
  netCommissionThb: number;
  cancelRate: number;
}

export interface V2DeltaIntervals {
  delta24h: number | null;
  delta24hRatePerDay: number | null;
  previousDelta24h: number | null;
  previousDelta24hRatePerDay: number | null;
  previousObservationId: string | null;
  beforePreviousObservationId: string | null;
  hoursSincePrevious: number | null;
}

export type ScoreV2Tier = 'S' | 'A' | 'B' | 'C' | 'D';

export interface ScoreV2Result {
  version: typeof SCORE_V2_VERSION;
  score: number;
  tier: ScoreV2Tier;
  pillars: Record<ScoreV2PillarKey, number | null>;
  weights: ScoreV2Weights;
  availableWeight: number;
  availablePillars: number;
  totalPillars: 5;
  confidence: `${number}/5`;
  missingPillars: ScoreV2PillarKey[];
  economics: CommissionEconomics;
  deltas: { previous: number | null; current: number | null; sold30d: number | null };
  affiliateRoi: AffiliateProductRoi | null;
  hardGateFailures: string[];
  passesHardGates: boolean;
  hot: boolean;
  breakout: boolean;
  complete: boolean;
  reasons: string[];
  quality: Record<string, string | number | boolean | null>;
}

export interface ScoreV2Input {
  current: ObservationRecord;
  history?: ObservationRecord[] | undefined;
  used: boolean;
  now: string;
  weights?: ScoreV2Weights | undefined;
  hardGates?: ScoreV2HardGates | undefined;
  affiliateRoi?: AffiliateProductRoi | null | undefined;
  platformCapThb?: number | undefined;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const clamp = (n: number, min = 0, max = 100): number => Math.max(min, Math.min(max, n));

function numericPeriodSold(row: ObservationRecord): number | null {
  if (typeof row.periodSold === 'number' && Number.isFinite(row.periodSold) && row.periodSold >= 0) {
    return row.periodSold;
  }
  if (typeof row.periodSold === 'string') {
    const trimmed = row.periodSold.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
  }
  return null;
}

/**
 * Separate Shopee Platform base commission cap (฿225 default checkout_cap)
 * from Seller/Brand ExtraComm (per-offer AMS cap or uncapped).
 * Never coerces missing rate or missing price to 0.
 */
export function computeCommissionEconomics(
  row: Pick<
    ObservationRecord,
    | 'price'
    | 'videoCommissionRateBps'
    | 'sellerCommissionRateBps'
    | 'defaultCommissionRateBps'
    | 'sellerCommissionCapThb'
    | 'platformCommissionCapThb'
  >,
  fallbackPlatformCapThb = DEFAULT_PLATFORM_CAP_THB,
): CommissionEconomics {
  const price = row.price !== null && Number.isFinite(row.price) && row.price > 0 ? row.price : null;
  const videoSellerRateBps = row.videoCommissionRateBps ?? row.sellerCommissionRateBps ?? null;
  const platformRateBps = row.defaultCommissionRateBps ?? null;
  const platformCapThb =
    row.platformCommissionCapThb !== null && row.platformCommissionCapThb !== undefined && row.platformCommissionCapThb > 0
      ? row.platformCommissionCapThb
      : fallbackPlatformCapThb;
  const sellerCapThb =
    row.sellerCommissionCapThb !== null && row.sellerCommissionCapThb !== undefined && row.sellerCommissionCapThb > 0
      ? row.sellerCommissionCapThb
      : null;

  const hasAnyRate = videoSellerRateBps !== null || platformRateBps !== null;
  const effectiveRateBps = hasAnyRate ? (videoSellerRateBps ?? 0) + (platformRateBps ?? 0) : null;

  if (price === null || !hasAnyRate) {
    return {
      price,
      platformRateBps,
      videoSellerRateBps,
      effectiveRateBps,
      platformCapThb,
      sellerCapThb,
      platformCommThb: null,
      sellerCommThb: null,
      estCommThb: null,
      isPlatformCapped: false,
      isSellerCapped: false,
    };
  }

  const rawPlatform = platformRateBps !== null ? price * (platformRateBps / 10_000) : 0;
  const rawSeller = videoSellerRateBps !== null ? price * (videoSellerRateBps / 10_000) : 0;
  const platformCommThb = platformRateBps !== null ? round2(Math.min(rawPlatform, platformCapThb)) : 0;
  const sellerCommThb = videoSellerRateBps !== null ? round2(Math.min(rawSeller, sellerCapThb ?? Infinity)) : 0;

  return {
    price,
    platformRateBps,
    videoSellerRateBps,
    effectiveRateBps,
    platformCapThb,
    sellerCapThb,
    platformCommThb: platformRateBps !== null ? platformCommThb : null,
    sellerCommThb: videoSellerRateBps !== null ? sellerCommThb : null,
    estCommThb: round2(platformCommThb + sellerCommThb),
    isPlatformCapped: platformRateBps !== null && rawPlatform > platformCapThb,
    isSellerCapped: videoSellerRateBps !== null && sellerCapThb !== null && rawSeller > sellerCapThb,
  };
}

/**
 * Find nearest comparable observation in [12h, 36h] window (and one prior [12h, 36h] interval)
 * decoupled from config_hash and scout_account_id while keeping salesSource+salesMetric identical.
 */
export function findV2DeltaIntervals(current: ObservationRecord, history: ObservationRecord[]): V2DeltaIntervals {
  const empty: V2DeltaIntervals = {
    delta24h: null,
    delta24hRatePerDay: null,
    previousDelta24h: null,
    previousDelta24hRatePerDay: null,
    previousObservationId: null,
    beforePreviousObservationId: null,
    hoursSincePrevious: null,
  };
  const currentExact = exactDisplayed(current);
  if (currentExact === null) return empty;

  const sorted = history
    .filter(o => o.observationId !== current.observationId && o.shopId === current.shopId && o.itemId === current.itemId)
    .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));

  const findNearestInWindow = (anchor: ObservationRecord, candidates: ObservationRecord[]): { obs: ObservationRecord; hours: number; delta: number } | null => {
    const anchorExact = exactDisplayed(anchor);
    if (anchorExact === null) return null;
    let best: { obs: ObservationRecord; hours: number; delta: number; dist: number } | null = null;
    for (const candidate of candidates) {
      const hours = hoursBetween(candidate.observedAt, anchor.observedAt);
      if (hours === null || hours < 12 || hours > 36) continue;
      if (candidate.salesSource !== anchor.salesSource || candidate.salesMetric !== anchor.salesMetric) continue;
      const beforeExact = exactDisplayed(candidate);
      if (beforeExact === null || anchorExact < beforeExact) continue;
      const dist = Math.abs(hours - 24);
      if (!best || dist < best.dist) {
        best = { obs: candidate, hours, delta: anchorExact - beforeExact, dist };
      }
    }
    return best ? { obs: best.obs, hours: best.hours, delta: best.delta } : null;
  };

  const prev = findNearestInWindow(current, sorted);
  if (!prev) return empty;

  const beforePrev = findNearestInWindow(
    prev.obs,
    sorted.filter(o => o.observationId !== prev.obs.observationId),
  );

  return {
    delta24h: prev.delta,
    delta24hRatePerDay: round2(prev.delta / (prev.hours / 24)),
    previousDelta24h: beforePrev ? beforePrev.delta : null,
    previousDelta24hRatePerDay: beforePrev ? round2(beforePrev.delta / (beforePrev.hours / 24)) : null,
    previousObservationId: prev.obs.observationId,
    beforePreviousObservationId: beforePrev ? beforePrev.obs.observationId : null,
    hoursSincePrevious: round2(prev.hours),
  };
}

function scoreCommissionPillar(econ: CommissionEconomics): number | null {
  if (econ.estCommThb === null && econ.effectiveRateBps === null) return null;
  const ratePct = econ.effectiveRateBps !== null ? econ.effectiveRateBps / 100 : null;
  const rateScore =
    ratePct !== null
      ? clamp((ratePct / 15) * 85 + (ratePct > 15 ? Math.min(15, (ratePct - 15) * 1.5) : 0))
      : null;
  if (econ.estCommThb === null) return rateScore === null ? null : round2(rateScore);
  // Diminishing returns curve: ฿10->20, ฿25->43, ฿50->67, ฿100->89, ฿150->96, ฿225->99.3
  const bahtScore = clamp(100 * (1 - Math.exp(-econ.estCommThb / 45)));
  return round2(rateScore !== null ? 0.65 * bahtScore + 0.35 * rateScore : bahtScore);
}

function scoreMomentumPillar(
  row: ObservationRecord,
  intervals: V2DeltaIntervals,
): { score: number | null; hot: boolean; breakout: boolean; sold30d: number | null } {
  const sold30d = numericPeriodSold(row);
  const lifetime = displayedCount(row);
  const delta24h = intervals.delta24hRatePerDay;
  const prevDelta24h = intervals.previousDelta24hRatePerDay;

  if (delta24h === null && sold30d === null && lifetime === null) {
    return { score: null, hot: false, breakout: false, sold30d: null };
  }

  const deltaScore = delta24h === null ? null : delta24h <= 0 ? 5 : clamp(18 + 24 * Math.log2(delta24h + 1));
  const sold30dScore = sold30d === null ? null : sold30d <= 0 ? 5 : clamp(12 * Math.log2(sold30d + 1));
  const lifetimeFallback = lifetime === null ? null : lifetime <= 0 ? 5 : clamp(10 * Math.log2(lifetime + 1), 0, 80);

  let base: number;
  if (deltaScore !== null && sold30dScore !== null) {
    base = 0.65 * deltaScore + 0.35 * sold30dScore;
  } else if (deltaScore !== null) {
    base = deltaScore;
  } else if (sold30dScore !== null) {
    base = sold30dScore;
  } else {
    base = lifetimeFallback!;
  }

  let bonus = 0;
  let breakout = false;
  let hot = false;
  if (prevDelta24h !== null && delta24h !== null) {
    if (prevDelta24h === 0 && delta24h > 0) {
      breakout = true;
      bonus = 15;
    } else if (prevDelta24h > 0 && delta24h / prevDelta24h >= 1.5 && delta24h >= 3) {
      hot = true;
      bonus = 12;
    }
  } else if (sold30d !== null && sold30d >= 30 && row.postedAt && row.dateStatus === 'valid' && !row.dateIncomplete) {
    const ageH = hoursBetween(row.postedAt, row.observedAt);
    if (ageH !== null && ageH <= 168) {
      hot = true;
      bonus = 10;
    }
  }

  return { score: round2(clamp(base + bonus)), hot, breakout, sold30d };
}

function scoreNewnessPillar(
  row: ObservationRecord,
  now: string,
  used: boolean,
  delta24h: number | null,
  sold30d: number | null,
): number | null {
  if (!row.postedAt || row.dateStatus !== 'valid' || row.dateIncomplete) return null;
  const ageHours = (Date.parse(now) - Date.parse(row.postedAt)) / 3_600_000;
  if (!Number.isFinite(ageHours) || ageHours < 0) return null;

  let base: number;
  if (ageHours <= 24) base = 100;
  else if (ageHours <= 72) base = 85;
  else if (ageHours <= 168) base = 68;
  else if (ageHours <= 336) base = 45;
  else if (ageHours <= 720) base = 22;
  else base = 5;

  // Early-breakout bonus for brand-new drops (<=7d) already proving real sales
  const earlyBreakout = ageHours <= 168 && ((delta24h ?? 0) > 0 || (sold30d ?? 0) >= 5);
  if (earlyBreakout) base += 15;
  if (!used) base += 5;

  return round2(clamp(base));
}

function shopTypeScore(shopType: ShopType | null | undefined): number | null {
  if (!shopType) return null;
  if (shopType === 'mall') return 100;
  if (shopType === 'preferred_plus') return 85;
  if (shopType === 'preferred') return 72;
  return 45;
}

function priceBandScore(price: number | null): number | null {
  if (price === null || !Number.isFinite(price) || price <= 0) return null;
  if (price >= 150 && price <= 1200) return 100;
  if ((price >= 80 && price < 150) || (price > 1200 && price <= 2500)) return 75;
  if (price < 80 || (price > 2500 && price <= 5000)) return 45;
  return 20;
}

function scoreTrustPillar(row: ObservationRecord): number | null {
  const parts: Array<{ value: number; weight: number }> = [];

  if (row.rating !== null && Number.isFinite(row.rating) && row.rating > 0) {
    const r = row.rating;
    const quality = r >= 4.9 ? 100 : r >= 4.7 ? 88 : r >= 4.5 ? 72 : r >= 4.0 ? 48 : 15;
    const volumeFactor =
      row.ratingCount !== null && row.ratingCount !== undefined && row.ratingCount >= 0
        ? Math.min(1, Math.log10(row.ratingCount + 1) / 2.2)
        : 0.6;
    parts.push({ value: clamp(0.65 * quality + 0.35 * (volumeFactor * 100)), weight: 0.45 });
  }

  const tier = shopTypeScore(row.shopType);
  if (tier !== null) parts.push({ value: tier, weight: 0.25 });

  const band = priceBandScore(row.price);
  if (band !== null) parts.push({ value: band, weight: 0.30 });

  if (parts.length === 0) return null;
  const totalW = parts.reduce((sum, p) => sum + p.weight, 0);
  return round2(parts.reduce((sum, p) => sum + p.value * p.weight, 0) / totalW);
}

function scoreAffiliateRoiPillar(roi: AffiliateProductRoi | null | undefined): number | null {
  if (!roi || roi.orders <= 0) return null;
  if (roi.cancelRate > 0.5 || (roi.completedOrders === 0 && roi.cancelledOrders >= 2)) {
    return round2(clamp(35 - roi.cancelRate * 30, 10, 35));
  }
  const volumeLift = Math.min(35, 14 * Math.log2(roi.completedOrders + 1));
  const commLift = Math.min(25, 25 * (1 - Math.exp(-Math.max(0, roi.netCommissionThb) / 80)));
  const cancelPenalty = roi.cancelRate * 40;
  return round2(clamp(55 + volumeLift + commLift - cancelPenalty, 15, 100));
}

export function evaluateHardGates(
  row: ObservationRecord,
  econ: CommissionEconomics,
  gates: ScoreV2HardGates = DEFAULT_V2_HARD_GATES,
): string[] {
  const failures: string[] = [];
  if (!row.extraComm) failures.push('ไม่พบ ExtraCOMM');
  if (gates.requireInStock && row.stock !== null && row.stock !== undefined && row.stock <= 0) {
    failures.push('สินค้าหมดสต็อก (stock = 0)');
  }
  if (gates.minCommissionRateBps > 0 && econ.effectiveRateBps !== null && econ.effectiveRateBps < gates.minCommissionRateBps) {
    failures.push(`ค่าคอม ${(econ.effectiveRateBps / 100).toFixed(1)}% ต่ำกว่าเกณฑ์ ${(gates.minCommissionRateBps / 100).toFixed(1)}%`);
  }
  if (gates.minEstCommThb > 0 && econ.estCommThb !== null && econ.estCommThb < gates.minEstCommThb) {
    failures.push(`คาดการณ์ค่าคอม ฿${econ.estCommThb.toFixed(2)} ต่ำกว่าเกณฑ์ ฿${gates.minEstCommThb}`);
  }
  if (gates.minPrice !== null && row.price !== null && row.price < gates.minPrice) {
    failures.push(`ราคา ฿${row.price} ต่ำกว่าช่วงเป้าหมาย ฿${gates.minPrice}`);
  }
  if (gates.maxPrice !== null && row.price !== null && row.price > gates.maxPrice) {
    failures.push(`ราคา ฿${row.price} สูงกว่าช่วงเป้าหมาย ฿${gates.maxPrice}`);
  }
  // Never penalize brand-new 0-review items: rating gate applies ONLY when ratingCount >= 5.
  if (
    gates.minRating !== null
    && row.rating !== null
    && row.ratingCount !== null
    && row.ratingCount !== undefined
    && row.ratingCount >= 5
    && row.rating < gates.minRating
  ) {
    failures.push(`คะแนนร้าน/สินค้า ${row.rating.toFixed(1)} ต่ำกว่าเกณฑ์ ${gates.minRating.toFixed(1)}`);
  }
  return failures;
}

export function tierFromV2Score(score: number): ScoreV2Tier {
  if (score >= 82) return 'S';
  if (score >= 68) return 'A';
  if (score >= 52) return 'B';
  if (score >= 35) return 'C';
  return 'D';
}

export function scoreProductV2(input: ScoreV2Input): ScoreV2Result {
  const weights = input.weights ?? DEFAULT_V2_WEIGHTS;
  const hardGates = input.hardGates ?? DEFAULT_V2_HARD_GATES;
  const { current, used, now } = input;
  const econ = computeCommissionEconomics(current, input.platformCapThb ?? DEFAULT_PLATFORM_CAP_THB);
  const intervals = findV2DeltaIntervals(current, input.history ?? []);

  const commission = scoreCommissionPillar(econ);
  const momentumOut = scoreMomentumPillar(current, intervals);
  const newness = scoreNewnessPillar(current, now, used, intervals.delta24h, momentumOut.sold30d);
  const trust = scoreTrustPillar(current);
  const roi = scoreAffiliateRoiPillar(input.affiliateRoi ?? null);

  const pillars: Record<ScoreV2PillarKey, number | null> = {
    commission,
    momentum: momentumOut.score,
    newness,
    trust,
    roi,
  };

  let weightedSum = 0;
  let availableWeight = 0;
  let availablePillars = 0;
  const missingPillars: ScoreV2PillarKey[] = [];
  const reasons: string[] = [];

  for (const key of ['commission', 'momentum', 'newness', 'trust', 'roi'] as const) {
    const val = pillars[key];
    if (val === null) {
      missingPillars.push(key);
    } else {
      availablePillars++;
      weightedSum += val * weights[key];
      availableWeight += weights[key];
    }
  }

  const score = availableWeight > 0 ? round2(clamp(weightedSum / availableWeight)) : 0;
  const tier = tierFromV2Score(score);
  const hardGateFailures = evaluateHardGates(current, econ, hardGates);
  const freshHours = hoursBetween(current.observedAt, now);
  const fresh = freshHours !== null ? freshHours <= 30 : current.observedAt === now;

  if (commission === null) reasons.push('commission-rate-unknown');
  if (momentumOut.score === null) reasons.push('sales-momentum-unknown');
  if (newness === null) reasons.push('posted-at-unknown');
  if (trust === null) reasons.push('trust-signals-unknown');
  if (roi === null) reasons.push('affiliate-roi-untested');
  if (momentumOut.breakout) reasons.push('เริ่มมียอดขาย');
  if (momentumOut.hot) reasons.push('ยอดขายเร่งตัว');
  if (!fresh) reasons.push('snapshot-stale');

  return {
    version: SCORE_V2_VERSION,
    score,
    tier,
    pillars,
    weights,
    availableWeight,
    availablePillars,
    totalPillars: 5,
    confidence: `${availablePillars}/5`,
    missingPillars,
    economics: econ,
    deltas: {
      previous: intervals.previousDelta24h,
      current: intervals.delta24h,
      sold30d: momentumOut.sold30d,
    },
    affiliateRoi: input.affiliateRoi ?? null,
    hardGateFailures,
    passesHardGates: hardGateFailures.length === 0,
    hot: momentumOut.hot || momentumOut.breakout,
    breakout: momentumOut.breakout,
    complete: availableWeight > 0 && fresh,
    reasons,
    quality: {
      formula: SCORE_V2_VERSION,
      tier,
      confidence: `${availablePillars}/5`,
      availablePillars,
      availableWeight,
      fresh,
      freshnessHours: freshHours,
      estCommThb: econ.estCommThb,
      effectiveRateBps: econ.effectiveRateBps,
      postedAtStatus: current.dateStatus,
      sold30d: momentumOut.sold30d,
      delta24h: intervals.delta24h,
      affiliateOrders: input.affiliateRoi?.orders ?? 0,
    },
  };
}

/**
 * Read-only aggregate lookup into state/affiliate.sqlite for Shopee Video conversions.
 * Fails gracefully to an empty map if affiliate.sqlite is absent or unreadable.
 */
export function readAffiliateRoiMap(contentRoot?: string | null): Map<string, AffiliateProductRoi> {
  const result = new Map<string, AffiliateProductRoi>();
  if (!contentRoot) return result;
  const dbPath = join(contentRoot, 'state', 'affiliate.sqlite');
  if (!existsSync(dbPath)) return result;

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = db.prepare(`
      SELECT
        i.shop_id AS shopId,
        i.item_id AS itemId,
        COUNT(DISTINCT i.affiliate_account_id || ':' || i.order_id) AS orders,
        COUNT(DISTINCT CASE
          WHEN i.is_fraud = 0 AND (
            UPPER(COALESCE(o.order_status, c.checkout_status, '')) IN ('COMPLETED', 'VALIDATED', 'PAID')
            OR c.conversion_status = 2
          ) THEN i.affiliate_account_id || ':' || i.order_id
        END) AS completedOrders,
        COUNT(DISTINCT CASE
          WHEN i.is_fraud = 1 OR (
            UPPER(COALESCE(o.order_status, c.checkout_status, '')) IN ('CANCEL', 'CANCELLED', 'INVALID', 'FRAUD')
            OR c.conversion_status = 3
          ) THEN i.affiliate_account_id || ':' || i.order_id
        END) AS cancelledOrders,
        SUM(CASE
          WHEN i.is_fraud = 0 AND NOT (
            UPPER(COALESCE(o.order_status, c.checkout_status, '')) IN ('CANCEL', 'CANCELLED', 'INVALID', 'FRAUD')
            OR c.conversion_status = 3
          ) THEN COALESCE(i.capped_brand_commission_micro, i.item_commission_micro, 0)
          ELSE 0
        END) AS netCommMicro
      FROM affiliate_order_items i
      LEFT JOIN affiliate_orders o
        ON o.affiliate_account_id = i.affiliate_account_id AND o.order_id = i.order_id
      LEFT JOIN affiliate_checkouts c
        ON c.affiliate_account_id = i.affiliate_account_id AND c.checkout_id = i.checkout_id
      WHERE c.traffic_scope = 'shopee_video' OR c.internal_source = 'Shopeevideo-Shopee'
      GROUP BY i.shop_id, i.item_id
    `).all() as Array<{
      shopId: string;
      itemId: string;
      orders: number;
      completedOrders: number;
      cancelledOrders: number;
      netCommMicro: number | null;
    }>;

    for (const r of rows) {
      const orders = Number(r.orders) || 0;
      if (orders <= 0) continue;
      const completedOrders = Number(r.completedOrders) || 0;
      const cancelledOrders = Number(r.cancelledOrders) || 0;
      result.set(`${r.shopId}:${r.itemId}`, {
        orders,
        completedOrders,
        cancelledOrders,
        pendingOrders: Math.max(0, orders - completedOrders - cancelledOrders),
        netCommissionThb: round2((Number(r.netCommMicro) || 0) / MICRO_BAHT_SCALE),
        cancelRate: round2(cancelledOrders / orders),
      });
    }
  } catch {
    // Graceful read-only fallback: absence or lock on affiliate.sqlite never blocks scoring.
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return result;
}
