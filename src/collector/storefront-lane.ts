import { normalizeProductTitle } from '../content/product-data.js';
import { resolveDateEvidence } from '../dates.js';
import { EXTRA_BADGE, identifier } from '../parsing.js';
import type {
  DiscoverySource,
  ObservationRecord,
  ShopType,
  StoreHybridConfig,
} from '../storage/repositories.js';
import { parseCommissionRateBps, type AffiliateShopOffer } from './affiliate-lane.js';

export const HYBRID_ADAPTER_VERSION = 'shopee-v2-hybrid-json-v1';
export type StorefrontEndpoint = 'rcmd_items' | 'search_items';

export interface StorePageBudget {
  isBaseline: boolean;
  maxPages: number;
  itemsPerPage: number;
}

/**
 * Deterministic Fixed Page/Call Budget per store (replaces variable "hunt 50 ExtraComm"):
 * - If itemsPerPage >= 60 (post P0-3 confirmation): 1 call = 60 items for both Baseline and Daily.
 * - If itemsPerPage = 30 (safe default): Baseline = baselinePages (default 2), Daily = dailyPages (default 1).
 */
export function computeStorePageBudget(
  config: Pick<StoreHybridConfig, 'baselinePages' | 'dailyPages' | 'baselineCompletedAt'>,
  itemsPerPage = 30,
): StorePageBudget {
  const safeLimit = itemsPerPage >= 60 ? 60 : Math.max(10, Math.min(60, Math.trunc(itemsPerPage)));
  const isBaseline = config.baselineCompletedAt === null;
  if (safeLimit >= 60) {
    return { isBaseline, maxPages: 1, itemsPerPage: 60 };
  }
  const maxPages = Math.max(1, Math.min(5, Math.trunc(isBaseline ? config.baselinePages : config.dailyPages)));
  return { isBaseline, maxPages, itemsPerPage: safeLimit };
}

export function buildStorefrontUrl(input: {
  shopId: string;
  offset: number;
  limit: number;
  endpoint?: StorefrontEndpoint;
}): string {
  if (!/^[1-9]\d*$/.test(input.shopId)) throw new Error('Invalid Shopee shopId');
  const offset = Math.max(0, Math.trunc(input.offset));
  const limit = Math.max(1, Math.min(60, Math.trunc(input.limit)));
  const endpoint = input.endpoint ?? 'rcmd_items';
  if (endpoint === 'search_items') {
    return `https://shopee.co.th/api/v4/shop/search_items?limit=${limit}&offset=${offset}&order=desc&shopid=${input.shopId}&sort_by=ctime`;
  }
  return `https://shopee.co.th/api/v4/shop/rcmd_items?bundle=shop_page_category_tab_main&limit=${limit}&offset=${offset}&shop_id=${input.shopId}&sort_type=2`;
}

export function canonicalProductUrl(shopId: string, itemId: string): string {
  return `https://shopee.co.th/product/${shopId}/${itemId}`;
}

export function canonicalImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9_-]{8,128}$/.test(trimmed)) {
    return `https://down-th.img.susercontent.com/file/${trimmed}`;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (!/(^|\.)(susercontent\.com|shopeemobile\.com|shopee\.co\.th)$/.test(url.hostname)) return null;
    const match = /^\/file\/([A-Za-z0-9_-]+)(?:@[^/]+)?$/.exec(url.pathname);
    if (match?.[1]) return `https://down-th.img.susercontent.com/file/${match[1]}`;
    return url.toString();
  } catch {
    return null;
  }
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parsePriceThb(item: Record<string, unknown>): number | null {
  const raw = asFiniteNumber(item.price_min ?? item.price);
  if (raw === null || raw < 0) return null;
  // Shopee Storefront JSON sends prices scaled by 1e5 (e.g. 59000000 = 590.00 THB).
  const thb = raw >= 100_000 ? raw / 100_000 : raw;
  return Math.round(thb * 100) / 100;
}

function parseRating(item: Record<string, unknown>): { rating: number | null; ratingCount: number | null } {
  const ir = item.item_rating && typeof item.item_rating === 'object' ? (item.item_rating as Record<string, unknown>) : null;
  const star = asFiniteNumber(ir?.rating_star ?? item.rating_star ?? item.rating);
  let count: number | null = null;
  if (Array.isArray(ir?.rating_count) && ir.rating_count.length > 0) {
    const total = asFiniteNumber(ir.rating_count[0]);
    if (total !== null && total >= 0) count = Math.trunc(total);
  } else {
    const rawCount = asFiniteNumber(ir?.rating_count ?? item.rating_count ?? item.cmt_count);
    if (rawCount !== null && rawCount >= 0) count = Math.trunc(rawCount);
  }
  return {
    rating: star !== null && star >= 0 && star <= 5 ? Math.round(star * 100) / 100 : null,
    ratingCount: count,
  };
}

function parseShopType(item: Record<string, unknown>, fallback?: ShopType | null): ShopType | null {
  if (item.is_official_shop === true || item.is_official_shop === 1) return 'mall';
  if (item.is_preferred_plus_seller === true || item.is_preferred_plus_seller === 1) return 'preferred_plus';
  if (item.shopee_verified === true || item.shopee_verified === 1) return 'preferred';
  if (fallback) return fallback;
  if ('is_official_shop' in item || 'shopee_verified' in item) return 'standard';
  return null;
}

function parseCategoryPath(item: Record<string, unknown>): string[] | null {
  const raw = Array.isArray(item.fe_categories) ? item.fe_categories : Array.isArray(item.categories) ? item.categories : null;
  if (!raw || raw.length === 0) return null;
  const names = raw
    .map(entry => {
      if (typeof entry === 'string') return entry.trim();
      if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const name = rec.display_name ?? rec.name;
        return typeof name === 'string' ? name.trim() : '';
      }
      return '';
    })
    .filter(Boolean);
  return names.length > 0 ? names : null;
}

function detectItemExtraCommBadge(item: Record<string, unknown>): string | null {
  if (item.extra_comm === true || item.has_extra_comm === true) return 'json:extra_comm';
  const overlay = item.overlay_image && typeof item.overlay_image === 'object' ? JSON.stringify(item.overlay_image) : '';
  if (overlay.includes(EXTRA_BADGE)) return `overlay:${EXTRA_BADGE}`;
  const rawBadges = JSON.stringify(item.shopee_verified_label ?? item.label_ids ?? item.item_card_display_badge ?? '');
  if (rawBadges.includes(EXTRA_BADGE) || /extra\s*comm/i.test(rawBadges)) return 'badge:ExtraCOMM';
  const itemComm = parseCommissionRateBps(item.seller_commission_rate ?? item.video_commission_rate ?? item.commission_rate);
  if (itemComm !== null && itemComm > 0) return `json:comm_${itemComm}bps`;
  return null;
}

export interface NormalizeStorefrontContext {
  roundId: string;
  storeKey: string;
  expectedShopId?: string | null;
  pageIndex: number;
  observedAt: string;
  discoverySource: DiscoverySource;
  scoutAccountId?: string | null;
  shopOffer?: AffiliateShopOffer | null;
  platformCapThb?: number | null;
  identityEvidence?: 'configured-shop' | 'shop-response';
}

export interface NormalizedStorefrontPage {
  observations: ObservationRecord[];
  rawItemCount: number;
  skippedNonExtraComm: number;
  noMore: boolean;
}

/**
 * Extracts raw items from Shopee `rcmd_items` (`data.items`) or `search_items` (`items`) JSON
 * and normalizes ExtraComm-verified products into canonical ObservationRecords without fabricating missing facts.
 */
export function normalizeStorefrontPage(
  payload: Record<string, unknown>,
  ctx: NormalizeStorefrontContext,
): NormalizedStorefrontPage {
  const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<string, unknown>;
  const rawItems = Array.isArray(data.items)
    ? data.items
    : Array.isArray(payload.items)
      ? payload.items
      : [];
  const noMore = Boolean(data.no_more === true || payload.nomore === true || rawItems.length === 0);

  const observations: ObservationRecord[] = [];
  let skippedNonExtraComm = 0;

  const shopHasVerifiedOffer = Boolean(
    ctx.shopOffer && (
      (ctx.shopOffer.videoCommissionRateBps !== null && ctx.shopOffer.videoCommissionRateBps > 0)
      || (ctx.shopOffer.sellerCommissionRateBps !== null && ctx.shopOffer.sellerCommissionRateBps > 0)
    ),
  );

  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const outer = entry as Record<string, unknown>;
    const item = (outer.item_basic && typeof outer.item_basic === 'object'
      ? { ...outer, ...(outer.item_basic as Record<string, unknown>) }
      : outer) as Record<string, unknown>;

    const shopId = identifier(item.shopid ?? item.shop_id ?? ctx.expectedShopId);
    const itemId = identifier(item.itemid ?? item.item_id);
    if (!shopId || !itemId) continue;
    if (ctx.expectedShopId && shopId !== ctx.expectedShopId) continue;

    const itemBadge = detectItemExtraCommBadge(item);
    const badge = itemBadge ?? (shopHasVerifiedOffer ? `affiliate_offer:${ctx.shopOffer!.offerId ?? ctx.shopOffer!.shopId}` : null);
    if (!badge) {
      skippedNonExtraComm++;
      continue;
    }

    const rawCtime = typeof item.ctime === 'number' || typeof item.ctime === 'string' ? item.ctime : null;
    const date = resolveDateEvidence(
      rawCtime !== null ? [{ source: 'response', raw: rawCtime, capturedAt: ctx.observedAt }] : [],
      ctx.observedAt,
      false,
    );

    const histRaw = asFiniteNumber(item.historical_sold);
    const hasExactLifetime = histRaw !== null && Number.isSafeInteger(histRaw) && histRaw >= 0;
    const periodRaw = asFiniteNumber(item.sold);
    const periodSold = periodRaw !== null && Number.isSafeInteger(periodRaw) && periodRaw >= 0 ? periodRaw : null;

    const { rating, ratingCount } = parseRating(item);
    const rawStock = asFiniteNumber(item.stock ?? item.normal_stock);
    const stock = rawStock !== null && rawStock >= 0 ? Math.trunc(rawStock) : null;

    const rawTitle = typeof item.name === 'string' ? normalizeProductTitle(item.name) : null;
    const title = rawTitle && rawTitle.length > 0 ? rawTitle : null;
    const rawImages = Array.isArray(item.images) ? item.images : [];
    const imageUrl = canonicalImageUrl(item.image ?? rawImages[0]);

    const itemSellerBps = parseCommissionRateBps(item.seller_commission_rate ?? item.commission_rate);
    const itemVideoBps = parseCommissionRateBps(item.shopee_video_discovery_commission_rate ?? item.video_commission_rate);
    const sellerBps = itemSellerBps ?? ctx.shopOffer?.sellerCommissionRateBps ?? null;
    const videoBps = itemVideoBps ?? ctx.shopOffer?.videoCommissionRateBps ?? sellerBps;

    const catId = identifier(item.catid ?? item.cat_id);
    const categoryPath = parseCategoryPath(item);

    observations.push({
      observationId: `${ctx.roundId}:${shopId}:${itemId}`,
      roundId: ctx.roundId,
      storeKey: ctx.storeKey,
      shopId,
      itemId,
      title,
      imageUrl,
      productUrl: canonicalProductUrl(shopId, itemId),
      observedAt: ctx.observedAt,
      postedAt: date.postedAt,
      price: parsePriceThb(item),
      rating,
      salesValue: hasExactLifetime ? histRaw : null,
      salesRaw: hasExactLifetime ? histRaw : null,
      salesPrecision: hasExactLifetime ? 'exact' : 'unknown',
      salesMetric: hasExactLifetime ? 'lifetime' : 'unknown',
      salesSource: hasExactLifetime ? 'response' : 'none',
      extraComm: true,
      identityEvidence: ctx.identityEvidence ?? (ctx.expectedShopId ? 'configured-shop' : 'shop-response'),
      adapterVersion: HYBRID_ADAPTER_VERSION,
      pageIndex: ctx.pageIndex,
      cardText: title ? title.slice(0, 6000) : '',
      badge: badge.slice(0, 2000),
      evidenceSource: 'response',
      rawCtime,
      historicalSold: hasExactLifetime ? histRaw : null,
      periodSold,
      dateStatus: date.status,
      dateSource: date.source,
      dateCandidates: date.candidates.map(c => ({
        source: c.source,
        raw: c.raw,
        capturedAt: c.capturedAt,
        value: c.value,
        reason: c.reason,
      })),
      dateIncomplete: Boolean(date.incomplete),
      discoverySource: ctx.discoverySource,
      videoCommissionRateBps: videoBps,
      sellerCommissionRateBps: sellerBps,
      defaultCommissionRateBps: ctx.shopOffer?.defaultCommissionRateBps ?? null,
      sellerCommissionCapThb: ctx.shopOffer?.sellerCommissionCapThb ?? null,
      platformCommissionCapThb: ctx.platformCapThb ?? null,
      stock,
      ratingCount,
      shopeeCatId: catId,
      categoryPath,
      shopType: parseShopType(item, ctx.shopOffer?.shopType ?? null),
      offerId: ctx.shopOffer?.offerId ?? null,
      scoutAccountId: ctx.scoutAccountId ?? null,
    });
  }

  return {
    observations,
    rawItemCount: rawItems.length,
    skippedNonExtraComm,
    noMore,
  };
}
