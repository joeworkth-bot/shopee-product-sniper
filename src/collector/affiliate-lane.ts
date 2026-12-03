import { ShopeeClientError } from '../affiliate/client.js';
import type { ShopType } from '../storage/repositories.js';

export const AFFILIATE_LANE_HOST = 'affiliate.shopee.co.th';
export const AFFILIATE_LANE_ALLOWED_PATHS = new Set([
  '/api/v3/offer/shop/list',
  '/api/v3/offer/shop',
  '/api/v1/affiliates/checkout/cap',
]);

export interface AffiliateShopOffer {
  shopId: string;
  shopName: string;
  shopUrl: string;
  offerId: string | null;
  sellerCommissionRateBps: number | null;
  videoCommissionRateBps: number | null;
  defaultCommissionRateBps: number | null;
  sellerCommissionCapThb: number | null;
  shopRating: number | null;
  totalSold: number | null;
  followerCount: number | null;
  shopType: ShopType | null;
}

export interface AffiliateShopListPage {
  shops: AffiliateShopOffer[];
  totalCount: number | null;
  hasMore: boolean;
}

export interface AffiliateLaneOptions {
  fetchImpl?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  return null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const cleaned = value.trim().replace(/[%฿,\s]/g, '');
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * Normalizes Shopee commission rates into integer basis points (e.g. 7% -> 700 bps).
 * Handles `"7%"`, `0.07` (fraction), `7` (percent), or `7000` (1e5-scaled: 7000/100000 = 7%).
 * Never coerces null/missing values to 0.
 */
export function parseCommissionRateBps(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.endsWith('%')) {
      const pct = Number(trimmed.slice(0, -1).trim());
      return Number.isFinite(pct) && pct >= 0 ? Math.round(pct * 100) : null;
    }
  }
  const n = asNumber(raw);
  if (n === null || n < 0) return null;
  if (n === 0) return 0;
  // Shopee offer API commonly returns 1e5-scaled integers (e.g., 7000 = 7%, 100000 = 100%)
  // or decimal fractions (0.07 = 7%) or plain percentages (7 = 7%).
  if (n <= 1) return Math.round(n * 10_000);
  if (n <= 100) return Math.round(n * 100);
  if (n <= 100_000) return Math.round((n / 100_000) * 10_000);
  return null;
}

function parseCapThb(raw: unknown): number | null {
  const n = asNumber(raw);
  if (n === null || n <= 0) return null;
  // Shopee checkout_cap / offer cap in micro-baht (1e5 = 1 THB, e.g. 22_500_000 = 225 THB)
  return n >= 100_000 ? Math.round((n / 100_000) * 100) / 100 : Math.round(n * 100) / 100;
}

function parseShopType(raw: Record<string, unknown>): ShopType | null {
  if (raw.is_official_shop === true || raw.is_official_shop === 1 || raw.shop_type === 1 || raw.shop_type === 'mall') return 'mall';
  if (raw.is_preferred_plus_seller === true || raw.is_preferred_plus_seller === 1 || raw.shop_type === 2 || raw.shop_type === 'preferred_plus') return 'preferred_plus';
  if (raw.shopee_verified === true || raw.shopee_verified === 1 || raw.shop_type === 3 || raw.shop_type === 'preferred') return 'preferred';
  if (raw.shop_type !== undefined && raw.shop_type !== null) return 'standard';
  return null;
}

export function assertAllowedAffiliateLaneUrl(urlString: string): URL {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    throw new ShopeeClientError('ERROR', 'DISALLOWED_URL', 'URL ปลายทาง Affiliate Lane ไม่ถูกต้อง');
  }
  if (
    url.protocol !== 'https:'
    || url.hostname !== AFFILIATE_LANE_HOST
    || url.port !== ''
    || url.username !== ''
    || url.password !== ''
    || !AFFILIATE_LANE_ALLOWED_PATHS.has(url.pathname)
  ) {
    throw new ShopeeClientError('ERROR', 'DISALLOWED_URL', `ไม่อนุญาตให้เรียก ${url.origin}${url.pathname}`);
  }
  return url;
}

function normalizeShopOffer(raw: Record<string, unknown>): AffiliateShopOffer | null {
  const shopId = asString(raw.shop_id ?? raw.shopid);
  if (!shopId || !/^[1-9]\d*$/.test(shopId)) return null;
  const shopName = asString(raw.shop_name ?? raw.name ?? raw.offer_name) ?? `Shop ${shopId}`;
  const rawSlug = asString(raw.shop_username ?? raw.username);
  const shopUrl = rawSlug && /^[A-Za-z0-9._-]+$/.test(rawSlug)
    ? `https://shopee.co.th/${rawSlug}`
    : `https://shopee.co.th/shop/${shopId}`;
  const sellerRate = parseCommissionRateBps(
    raw.commission_rate ?? raw.seller_commission_rate ?? raw.max_commission_rate ?? raw.offer_commission_rate,
  );
  const videoRate = parseCommissionRateBps(
    raw.shopee_video_discovery_commission_rate ?? raw.video_commission_rate,
  );
  const defaultRate = parseCommissionRateBps(raw.default_commission_rate ?? raw.platform_commission_rate);
  const cap = parseCapThb(raw.commission_cap ?? raw.max_commission_cap ?? raw.offer_cap);
  const rating = asNumber(raw.shop_rating ?? raw.rating_star ?? raw.rating);
  const sold = asNumber(raw.total_sold ?? raw.sold ?? raw.item_sold);
  const followers = asNumber(raw.follower_count ?? raw.followers);
  return {
    shopId,
    shopName: shopName.slice(0, 200),
    shopUrl,
    offerId: asString(raw.offer_id ?? raw.commission_offer_id),
    sellerCommissionRateBps: sellerRate,
    videoCommissionRateBps: videoRate ?? sellerRate,
    defaultCommissionRateBps: defaultRate,
    sellerCommissionCapThb: cap,
    shopRating: rating !== null && rating >= 0 && rating <= 5 ? Math.round(rating * 100) / 100 : null,
    totalSold: sold !== null && sold >= 0 ? Math.trunc(sold) : null,
    followerCount: followers !== null && followers >= 0 ? Math.trunc(followers) : null,
    shopType: parseShopType(raw),
  };
}

/**
 * Lane 1 Direct HTTP Affiliate client (verified 0-SAP in Phase 0).
 * Strictly read-only, 0 retries on CAPTCHA/EXPIRED, never sends `list_type` to `offer/shop/list`.
 */
export class AffiliateLaneClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: AffiliateLaneOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private async getJson(
    path: string,
    params: Record<string, string | number | undefined>,
    cookieHeader: string,
    csrfToken?: string | null,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const url = new URL(`https://${AFFILIATE_LANE_HOST}${path}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    assertAllowedAffiliateLaneUrl(url.toString());

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          cookie: cookieHeader,
          accept: 'application/json, text/plain, */*',
          'affiliate-program-type': '1',
          referer: `https://${AFFILIATE_LANE_HOST}/offer/brand_offer`,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          ...(csrfToken ? { 'x-csrftoken': csrfToken } : {}),
        },
        signal: controller.signal,
      });
    } catch (error) {
      throw new ShopeeClientError('ERROR', 'NETWORK_ERROR', error instanceof Error ? error.message : 'เชื่อมต่อ Shopee Affiliate ไม่สำเร็จ');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location') ?? '';
      if (/verify|captcha|traffic/i.test(loc)) {
        throw new ShopeeClientError('CAPTCHA', 'CAPTCHA_REDIRECT', 'Shopee เปลี่ยนเส้นทางไปหน้าตรวจสอบความปลอดภัย', response.status);
      }
      throw new ShopeeClientError('EXPIRED', 'LOGIN_REDIRECT', 'เซสชัน Scout หมดอายุ (redirect)', response.status);
    }
    if (response.status === 401) {
      throw new ShopeeClientError('EXPIRED', 'HTTP_401', 'Cookie ของบัญชีสแกนหมดอายุแล้ว (HTTP 401)', 401);
    }
    if (response.status === 403) {
      throw new ShopeeClientError('CAPTCHA', 'HTTP_403', 'Shopee บล็อกคำขอ (HTTP 403) — พักบัญชีสแกนนี้ทันที', 403);
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = await response.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('non-object');
      payload = parsed as Record<string, unknown>;
    } catch {
      throw new ShopeeClientError('ERROR', `INVALID_JSON_${response.status}`, `คำตอบจาก Shopee ไม่ใช่ JSON (HTTP ${response.status})`, response.status);
    }

    const code = asNumber(payload.code);
    const errNum = asNumber(payload.error);
    if (errNum === 90309999 || code === 90309999) {
      throw new ShopeeClientError('CAPTCHA', 'SHOPEE_SAP_90309999', 'Shopee ส่งรหัสป้องกันอัตโนมัติ (90309999)', response.status);
    }
    if (code === 30001 || code === 30002) {
      throw new ShopeeClientError('EXPIRED', `SHOPEE_CODE_${code}`, `Cookie ของบัญชีสแกนหมดอายุ (code ${code})`, response.status);
    }
    if (!response.ok) {
      throw new ShopeeClientError('ERROR', `HTTP_${response.status}`, `Shopee ตอบกลับ HTTP ${response.status}`, response.status);
    }
    if (code !== null && code !== 0) {
      const msg = asString(payload.msg ?? payload.message) ?? `code ${code}`;
      if (/captcha|verify|risk/i.test(msg)) {
        throw new ShopeeClientError('CAPTCHA', `SHOPEE_CODE_${code}`, `Shopee ขอตรวจสอบความปลอดภัย (${msg})`, response.status);
      }
      if (/login|auth|session|cookie|unauthor/i.test(msg)) {
        throw new ShopeeClientError('EXPIRED', `SHOPEE_CODE_${code}`, `เซสชันหมดอายุ (${msg})`, response.status);
      }
      throw new ShopeeClientError('ERROR', `SHOPEE_CODE_${code}`, `Shopee API error: ${msg}`, response.status);
    }
    return payload;
  }

  /** Fetches Thailand ExtraComm Marketplace shops (sort_type: 1=Latest, 2=Highest Comm %, NO list_type!). */
  async fetchShopOfferList(
    cookieHeader: string,
    options: { sortType?: 1 | 2; pageOffset?: number; pageLimit?: number; keyword?: string; shopType?: number; csrfToken?: string | null; signal?: AbortSignal } = {},
  ): Promise<AffiliateShopListPage> {
    const pageOffset = Math.max(0, Math.trunc(options.pageOffset ?? 0));
    const pageLimit = Math.max(1, Math.min(50, Math.trunc(options.pageLimit ?? 20)));
    const payload = await this.getJson(
      '/api/v3/offer/shop/list',
      {
        sort_type: options.sortType ?? 1,
        page_offset: pageOffset,
        page_limit: pageLimit,
        ...(options.keyword ? { keyword: options.keyword } : {}),
        ...(options.shopType !== undefined ? { shop_type: options.shopType } : {}),
      },
      cookieHeader,
      options.csrfToken,
      options.signal,
    );
    const data = (payload.data && typeof payload.data === 'object' ? payload.data : {}) as Record<string, unknown>;
    const rawList = Array.isArray(data.list) ? data.list : [];
    const shops = rawList
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map(normalizeShopOffer)
      .filter((item): item is AffiliateShopOffer => item !== null);
    const totalCount = asNumber(data.total_count ?? data.total);
    const hasMore = totalCount !== null ? pageOffset + shops.length < totalCount : shops.length >= pageLimit;
    return { shops, totalCount: totalCount !== null ? Math.trunc(totalCount) : null, hasMore };
  }

  /** Fetches single-store ExtraComm % and shop stats (~165ms, 0 SAP). Returns null if shop has no active offer. */
  async fetchShopOffer(
    cookieHeader: string,
    shopId: string,
    options: { csrfToken?: string | null | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<AffiliateShopOffer | null> {
    if (!/^[1-9]\d*$/.test(shopId)) {
      throw new ShopeeClientError('ERROR', 'INVALID_SHOP_ID', 'shopId ไม่ถูกต้อง');
    }
    const payload = await this.getJson(
      '/api/v3/offer/shop',
      { shop_id: shopId },
      cookieHeader,
      options.csrfToken,
      options.signal,
    );
    const data = (payload.data && typeof payload.data === 'object' ? payload.data : null) as Record<string, unknown> | null;
    if (!data) return null;
    const rawShop = (data.shop_offer && typeof data.shop_offer === 'object'
      ? { ...data, ...(data.shop_offer as Record<string, unknown>) }
      : data) as Record<string, unknown>;
    return normalizeShopOffer({ shop_id: shopId, ...rawShop });
  }

  /** Reads the account's Shopee Platform Base commission checkout cap in THB (e.g. 225.00). */
  async fetchPlatformCapThb(
    cookieHeader: string,
    options: { csrfToken?: string | null | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<number | null> {
    const payload = await this.getJson('/api/v1/affiliates/checkout/cap', {}, cookieHeader, options.csrfToken, options.signal);
    const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<string, unknown>;
    return parseCapThb(data.checkout_cap ?? data.cap);
  }
}
