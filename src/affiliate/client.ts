import {
  AffiliateError,
  bangkokDateFromUnixSec,
  bangkokDayRangeUnixSec,
} from './contracts.js';
import type {
  NormalizedCheckoutRecord,
  NormalizedDailyClickRecord,
  NormalizedOrderItemRecord,
  NormalizedOrderRecord,
  NormalizedValidationRecord,
} from './database.js';

export const ALLOWED_SHOPEE_HOST = 'affiliate.shopee.co.th';
export const ALLOWED_SHOPEE_PATHS = new Set([
  '/api/v3/user/profile',
  '/api/v3/report/list',
  '/api/v3/report/validation_detail/v2',
  '/api/v1/click_report/list',
  '/api/v1/affiliates/checkout/cap',
]);

export type ShopeeClientErrorKind = 'EXPIRED' | 'CAPTCHA' | 'ERROR';

export class ShopeeClientError extends Error {
  constructor(
    readonly kind: ShopeeClientErrorKind,
    readonly code: string,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'ShopeeClientError';
  }
}

export interface ShopeeUserProfile {
  affiliateId: string;
  userId: string | null;
  shopeeUserName: string;
  region: string | null;
  accountType: string | number | null;
}

export interface ShopeeClientOptions {
  fetchImpl?: typeof fetch | undefined;
  pageDelayMs?: (() => number) | undefined;
  timeoutMs?: number | undefined;
  maxConversionPages?: number | undefined;
  maxClickPagesPerDay?: number | undefined;
  maxValidationPages?: number | undefined;
}

export function assertAllowedShopeeUrl(urlString: string): URL {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    throw new AffiliateError(400, 'DISALLOWED_UPSTREAM_URL', 'URL ปลายทางไม่ถูกต้อง');
  }
  if (
    url.protocol !== 'https:'
    || url.hostname !== ALLOWED_SHOPEE_HOST
    || url.port !== ''
    || url.username !== ''
    || url.password !== ''
    || !ALLOWED_SHOPEE_PATHS.has(url.pathname)
  ) {
    throw new AffiliateError(400, 'DISALLOWED_UPSTREAM_URL', `ไม่อนุญาตให้เรียกปลายทาง ${url.origin}${url.pathname}`);
  }
  return url;
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function asInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return null;
}

function asUnixSec(value: unknown): number | null {
  const n = asInt(value);
  if (n === null || n <= 0) return null;
  return n > 1e12 ? Math.floor(n / 1000) : n;
}

function asMicroBaht(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value === 'string') {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return Math.round(n);
  }
  return null;
}

function asBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function trafficScopeFromSource(internalSource: string | null): 'shopee_video' | 'other_affiliate' {
  return internalSource === 'Shopeevideo-Shopee' ? 'shopee_video' : 'other_affiliate';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultPageDelay(): number {
  return 400 + Math.floor(Math.random() * 401);
}

export class ShopeeAffiliateClient {
  private readonly fetchImpl: typeof fetch;
  private readonly pageDelayMs: () => number;
  private readonly timeoutMs: number;
  private readonly maxConversionPages: number;
  private readonly maxClickPagesPerDay: number;
  private readonly maxValidationPages: number;

  constructor(options?: ShopeeClientOptions) {
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.pageDelayMs = options?.pageDelayMs ?? defaultPageDelay;
    this.timeoutMs = options?.timeoutMs ?? 15_000;
    this.maxConversionPages = options?.maxConversionPages ?? 100;
    this.maxClickPagesPerDay = options?.maxClickPagesPerDay ?? 20;
    this.maxValidationPages = options?.maxValidationPages ?? 50;
  }

  private async getJson(
    path: string,
    params: Record<string, string | number>,
    cookieHeader: string,
    csrfToken?: string | null,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const url = new URL(`https://${ALLOWED_SHOPEE_HOST}${path}`);
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
    assertAllowedShopeeUrl(url.toString());

    const headers: Record<string, string> = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      accept: 'application/json, text/plain, */*',
      'affiliate-program-type': '1',
      referer: 'https://affiliate.shopee.co.th/report/conversion_report',
      cookie: cookieHeader,
    };
    if (csrfToken) headers['x-csrftoken'] = csrfToken;

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: combinedSignal,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Network error';
      throw new ShopeeClientError('ERROR', 'NETWORK_ERROR', `เชื่อมต่อ Shopee Affiliate ไม่สำเร็จ: ${msg}`);
    }

    // Fail closed immediately on redirects to login/CAPTCHA without following.
    if (response.status >= 300 && response.status < 400) {
      const location = (response.headers.get('location') ?? '').toLowerCase();
      if (/captcha|verify|security|anti/.test(location)) {
        throw new ShopeeClientError('CAPTCHA', 'SHOPEE_CAPTCHA_REDIRECT', 'Shopee ขอตรวจ CAPTCHA — หยุดซิงก์ทันที', response.status);
      }
      throw new ShopeeClientError('EXPIRED', 'SHOPEE_LOGIN_REDIRECT', 'Cookie หมดอายุหรือถูกเปลี่ยนเส้นทางไปหน้าเข้าสู่ระบบ', response.status);
    }

    if (response.status === 401) {
      throw new ShopeeClientError('EXPIRED', 'HTTP_401', 'Cookie หมดอายุหรือไม่ได้รับอนุญาต (HTTP 401)', 401);
    }
    if (response.status === 403) {
      let bodyText = '';
      try { bodyText = await response.text(); } catch { /* ignore */ }
      if (bodyText.includes('90309999')) {
        throw new ShopeeClientError('CAPTCHA', 'SHOPEE_SAP_90309999', 'Shopee ส่งสัญญาณป้องกันอัตโนมัติ (90309999) — หยุดซิงก์ทันที', 403);
      }
      throw new ShopeeClientError('CAPTCHA', 'HTTP_403', 'Shopee ปฏิเสธคำขอ (HTTP 403 / CAPTCHA) — หยุดซิงก์ทันที', 403);
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = await response.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('non-object');
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      if (response.status >= 500) {
        throw new ShopeeClientError('ERROR', `HTTP_${response.status}`, `เซิร์ฟเวอร์ Shopee ตอบกลับผิดพลาด (HTTP ${response.status})`, response.status);
      }
      throw new ShopeeClientError('ERROR', 'INVALID_JSON', `คำตอบจาก Shopee ไม่ใช่ JSON (HTTP ${response.status})`, response.status);
    }

    const code = asInt(payload.code);
    const errNum = asInt(payload.error);
    if (errNum === 90309999 || code === 90309999) {
      throw new ShopeeClientError('CAPTCHA', 'SHOPEE_SAP_90309999', 'Shopee ส่งสัญญาณป้องกันอัตโนมัติ (90309999) — หยุดซิงก์ทันที', response.status);
    }
    if (code === 30001 || code === 30002) {
      throw new ShopeeClientError('EXPIRED', `SHOPEE_CODE_${code}`, `Cookie ของบัญชีนี้หมดอายุแล้ว (code ${code}) กรุณาคัดลอก Cookie ใหม่`, response.status);
    }
    if (!response.ok) {
      throw new ShopeeClientError('ERROR', `HTTP_${response.status}`, `Shopee ตอบกลับ HTTP ${response.status}`, response.status);
    }
    if (code !== null && code !== 0) {
      const msg = asString(payload.msg) ?? asString(payload.message) ?? `code ${code}`;
      if (/captcha|verify|risk/i.test(msg)) {
        throw new ShopeeClientError('CAPTCHA', `SHOPEE_CODE_${code}`, `Shopee ขอตรวจสอบความปลอดภัย (${msg})`, response.status);
      }
      if (/login|auth|session|cookie|unauthor/i.test(msg)) {
        throw new ShopeeClientError('EXPIRED', `SHOPEE_CODE_${code}`, `เซสชัน Shopee หมดอายุ (${msg})`, response.status);
      }
      throw new ShopeeClientError('ERROR', `SHOPEE_CODE_${code}`, `Shopee API ตอบกลับผิดพลาด: ${msg}`, response.status);
    }

    return payload;
  }

  async fetchProfile(cookieHeader: string, csrfToken?: string | null, signal?: AbortSignal): Promise<ShopeeUserProfile> {
    const payload = await this.getJson('/api/v3/user/profile', {}, cookieHeader, csrfToken, signal);
    const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<string, unknown>;
    const affiliateId = asString(data.affiliate_id);
    const shopeeUserName = asString(data.shopee_user_name) ?? asString(data.username) ?? asString(data.user_name);
    if (!affiliateId || !shopeeUserName) {
      throw new ShopeeClientError('EXPIRED', 'PROFILE_INCOMPLETE', 'ไม่สามารถยืนยันตัวตนบัญชี Shopee Affiliate จาก Cookie นี้ได้');
    }
    return {
      affiliateId,
      userId: asString(data.user_id),
      shopeeUserName,
      region: asString(data.region),
      accountType: typeof data.account_type === 'string' || typeof data.account_type === 'number' ? data.account_type : null,
    };
  }

  async fetchCheckoutCap(cookieHeader: string, csrfToken?: string | null, signal?: AbortSignal): Promise<number | null> {
    const payload = await this.getJson('/api/v1/affiliates/checkout/cap', {}, cookieHeader, csrfToken, signal);
    const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<string, unknown>;
    return asMicroBaht(data.checkout_cap ?? data.cap);
  }

  async fetchConversions(
    cookieHeader: string,
    rangeStartSec: number,
    rangeEndSec: number,
    options?: { csrfToken?: string | null | undefined; signal?: AbortSignal | undefined },
  ): Promise<{ checkouts: NormalizedCheckoutRecord[]; truncated: boolean }> {
    const pageSize = 50;
    const checkouts: NormalizedCheckoutRecord[] = [];
    let truncated = false;

    for (let pageNum = 1; pageNum <= this.maxConversionPages; pageNum++) {
      if (pageNum > 1) await sleep(this.pageDelayMs(), options?.signal);
      const payload = await this.getJson(
        '/api/v3/report/list',
        {
          version: 1,
          purchase_time_s: rangeStartSec,
          purchase_time_e: rangeEndSec,
          page_size: pageSize,
          page_num: pageNum,
        },
        cookieHeader,
        options?.csrfToken,
        options?.signal,
      );
      const data = (payload.data && typeof payload.data === 'object' ? payload.data : {}) as Record<string, unknown>;
      const list = Array.isArray(data.list) ? data.list : [];
      const totalCount = asInt(data.total_count);

      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const normalized = normalizeCheckout(raw as Record<string, unknown>);
        if (normalized) checkouts.push(normalized);
      }

      if (list.length < pageSize) break;
      if (totalCount !== null && pageNum * pageSize >= totalCount) break;
      if (pageNum === this.maxConversionPages) truncated = true;
    }

    return { checkouts, truncated };
  }

  async fetchDailyClicks(
    cookieHeader: string,
    localDates: string[],
    options?: { csrfToken?: string | null | undefined; signal?: AbortSignal | undefined },
  ): Promise<NormalizedDailyClickRecord[]> {
    const results: NormalizedDailyClickRecord[] = [];
    const pageSize = 100;

    for (let i = 0; i < localDates.length; i++) {
      const localDate = localDates[i]!;
      if (i > 0) await sleep(this.pageDelayMs(), options?.signal);
      const { startSec, endSec } = bangkokDayRangeUnixSec(localDate);
      const first = await this.getJson(
        '/api/v1/click_report/list',
        {
          click_time_s: startSec,
          click_time_e: endSec,
          page_size: pageSize,
          page_num: 1,
        },
        cookieHeader,
        options?.csrfToken,
        options?.signal,
      );
      const data = (first.data && typeof first.data === 'object' ? first.data : {}) as Record<string, unknown>;
      const firstList = Array.isArray(data.list) ? data.list : [];
      const totalCount = asInt(data.total_count) ?? firstList.length;

      let fetched = firstList.length;
      let videoClicks = countVideoClicks(firstList);
      let videoPartial = false;

      if (totalCount > fetched) {
        if (firstList.length > 0) {
          for (let pageNum = 2; pageNum <= this.maxClickPagesPerDay; pageNum++) {
            await sleep(this.pageDelayMs(), options?.signal);
            const next = await this.getJson(
              '/api/v1/click_report/list',
              {
                click_time_s: startSec,
                click_time_e: endSec,
                page_size: pageSize,
                page_num: pageNum,
              },
              cookieHeader,
              options?.csrfToken,
              options?.signal,
            );
            const nextData = (next.data && typeof next.data === 'object' ? next.data : {}) as Record<string, unknown>;
            const nextList = Array.isArray(nextData.list) ? nextData.list : [];
            fetched += nextList.length;
            videoClicks += countVideoClicks(nextList);
            if (nextList.length < pageSize || fetched >= totalCount) break;
          }
        }
        if (fetched < totalCount) videoPartial = true;
      }

      results.push({
        localDate,
        trafficScope: 'all_affiliate',
        clicksCount: totalCount,
        partial: false,
      });
      results.push({
        localDate,
        trafficScope: 'shopee_video',
        clicksCount: videoClicks,
        partial: videoPartial,
      });
    }

    return results;
  }

  async fetchValidations(
    cookieHeader: string,
    rangeStartSec: number,
    rangeEndSec: number,
    options?: { csrfToken?: string | null | undefined; signal?: AbortSignal | undefined },
  ): Promise<{ validations: NormalizedValidationRecord[]; truncated: boolean }> {
    const pageSize = 50;
    const validations: NormalizedValidationRecord[] = [];
    let truncated = false;

    for (let pageNum = 1; pageNum <= this.maxValidationPages; pageNum++) {
      if (pageNum > 1) await sleep(this.pageDelayMs(), options?.signal);
      const payload = await this.getJson(
        '/api/v3/report/validation_detail/v2',
        {
          start_time: rangeStartSec,
          end_time: rangeEndSec,
          page_size: pageSize,
          page_num: pageNum,
        },
        cookieHeader,
        options?.csrfToken,
        options?.signal,
      );
      const data = (payload.data && typeof payload.data === 'object' ? payload.data : {}) as Record<string, unknown>;
      const list = Array.isArray(data.list) ? data.list : [];
      const totalCount = asInt(data.total_count);

      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const normalized = normalizeValidation(raw as Record<string, unknown>);
        if (normalized) validations.push(normalized);
      }

      if (list.length < pageSize) break;
      if (totalCount !== null && pageNum * pageSize >= totalCount) break;
      if (pageNum === this.maxValidationPages) truncated = true;
    }

    return { validations, truncated };
  }
}

function countVideoClicks(list: unknown[]): number {
  let count = 0;
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (asString(r.internal_source) === 'Shopeevideo-Shopee') count++;
  }
  return count;
}

function extractInternalSource(raw: Record<string, unknown>): string | null {
  const direct = asString(raw.internal_source);
  if (direct) return direct;
  if (raw.referrer && typeof raw.referrer === 'object' && !Array.isArray(raw.referrer)) {
    const ref = raw.referrer as Record<string, unknown>;
    return asString(ref.internal_source) ?? asString(ref.channel);
  }
  return null;
}

function extractValidationMonth(raw: Record<string, unknown>): {
  month: string | null;
  cycle: string | null;
  periodStart: string | null;
  periodEnd: string | null;
} {
  const info = raw.report_payment_validation_info && typeof raw.report_payment_validation_info === 'object'
    ? raw.report_payment_validation_info as Record<string, unknown>
    : null;
  const month = asString(raw.estimated_validation_month)
    ?? asString(info?.estimated_validation_month)
    ?? asString(info?.validation_month);
  const cycle = asString(info?.validation_cycle) ?? asString(raw.validation_cycle);
  const periodStart = asString(info?.validation_period_start) ?? bangkokDateFromUnixSec(asInt(info?.start_time));
  const periodEnd = asString(info?.validation_period_end) ?? bangkokDateFromUnixSec(asInt(info?.end_time));
  return { month, cycle, periodStart, periodEnd };
}

function normalizeCheckout(raw: Record<string, unknown>): NormalizedCheckoutRecord | null {
  const checkoutId = asString(raw.checkout_id) ?? asString(raw.conversion_id);
  if (!checkoutId) return null;

  const purchaseTime = asUnixSec(raw.purchase_time);
  const rawCompleteTime = asUnixSec(raw.checkout_complete_time) ?? asUnixSec(raw.complete_time);
  const rawOrders = Array.isArray(raw.orders) ? raw.orders : [];
  const orders: NormalizedOrderRecord[] = [];
  let maxOrderCompleteTime: number | null = null;

  for (const rawOrder of rawOrders) {
    if (!rawOrder || typeof rawOrder !== 'object') continue;
    const o = rawOrder as Record<string, unknown>;
    const orderId = asString(o.order_id) ?? asString(o.order_sn);
    if (!orderId) continue;
    const orderCompleteTime = asUnixSec(o.complete_time);
    if (orderCompleteTime && orderCompleteTime > 0 && (maxOrderCompleteTime === null || orderCompleteTime > maxOrderCompleteTime)) {
      maxOrderCompleteTime = orderCompleteTime;
    }
    const rawItems = Array.isArray(o.items) ? o.items : [];
    const items: NormalizedOrderItemRecord[] = [];
    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const it = rawItem as Record<string, unknown>;
      const shopId = asString(it.shop_id) ?? '0';
      const itemId = asString(it.item_id) ?? '0';
      const modelId = asString(it.model_id) ?? '0';
      items.push({
        orderId,
        checkoutId,
        shopId,
        shopName: asString(it.shop_name),
        itemId,
        itemName: asString(it.item_name),
        modelId,
        imgCode: asString(it.img_code) ?? asString(it.item_image),
        qty: asInt(it.qty) ?? asInt(it.quantity) ?? 1,
        itemPriceMicro: asMicroBaht(it.item_price),
        actualAmountMicro: asMicroBaht(it.actual_amount),
        refundedAmountMicro: asMicroBaht(it.refunded_amount),
        itemCommissionMicro: asMicroBaht(it.item_commission),
        cappedBrandCommissionMicro: asMicroBaht(it.capped_brand_commission ?? it.brand_commission),
        brandCommissionRate: asInt(it.brand_commission_rate),
        platformCommissionRate: asInt(it.platform_commission_rate),
        attributionType: asInt(it.attribution_type),
        globalCategoryLv1: asString(it.global_category_lv1),
        globalCategoryLv2: asString(it.global_category_lv2),
        globalCategoryLv3: asString(it.global_category_lv3),
        isFraud: asBool(it.is_fraud),
        fraudStatus: asInt(it.fraud_status),
      });
    }
    orders.push({
      orderId,
      checkoutId,
      orderSn: asString(o.order_sn),
      orderStatus: asString(o.order_status),
      displayOrderStatus: asInt(o.display_order_status),
      shopeeOrderStatus: asInt(o.shopee_order_status),
      shopType: asInt(o.shop_type),
      cancelReason: asString(o.cancel_reason),
      completeTime: orderCompleteTime,
      completeLocalDate: bangkokDateFromUnixSec(orderCompleteTime),
      fraudCompleteTime: asUnixSec(o.fraud_complete_time),
      affiliateTransactionId: asString(o.affiliate_transaction_id),
      isAmsCapped: asBool(o.is_ams_capped),
      isFixedFee: asBool(o.is_fixed_fee),
      items,
    });
  }

  const checkoutCompleteTime = rawCompleteTime && rawCompleteTime > 0 ? rawCompleteTime : maxOrderCompleteTime;
  const internalSource = extractInternalSource(raw);
  const validationMeta = extractValidationMonth(raw);

  return {
    checkoutId,
    purchaseTime,
    purchaseLocalDate: bangkokDateFromUnixSec(purchaseTime),
    checkoutCompleteTime,
    completeLocalDate: bangkokDateFromUnixSec(checkoutCompleteTime),
    clickTime: asUnixSec(raw.click_time),
    clickId: asString(raw.click_id),
    checkoutStatus: asString(raw.checkout_status) ?? deriveCheckoutStatusFromOrders(orders),
    conversionStatus: asInt(raw.conversion_status),
    internalSource,
    trafficScope: trafficScopeFromSource(internalSource),
    referrerJson: raw.referrer !== undefined && raw.referrer !== null ? JSON.stringify(raw.referrer) : null,
    userStatus: asString(raw.user_status),
    device: asString(raw.device),
    attributionType: asInt(raw.attribution_type),
    grossCommissionMicro: asMicroBaht(raw.gross_commission),
    cappedCommissionMicro: asMicroBaht(raw.capped_commission),
    totalBrandCommissionMicro: asMicroBaht(raw.total_brand_commission),
    estimatedTotalCommissionMicro: asMicroBaht(raw.estimated_total_commission),
    affiliateNetCommissionMicro: asMicroBaht(raw.affiliate_net_commission),
    eligibleSellerCommissionMicro: asMicroBaht(raw.eligible_seller_commission),
    checkoutCapMicro: asMicroBaht(raw.checkout_cap),
    isShopeeCapped: asBool(raw.is_shopee_capped),
    estimatedValidationMonth: validationMeta.month,
    validationInfoJson: raw.report_payment_validation_info ? JSON.stringify(raw.report_payment_validation_info) : null,
    sourceKind: 'cookie_sync',
    orders,
  };
}

function deriveCheckoutStatusFromOrders(orders: NormalizedOrderRecord[]): string | null {
  if (!orders.length) return null;
  const statuses = orders.map(o => (o.orderStatus ?? '').toUpperCase()).filter(Boolean);
  if (!statuses.length) return null;
  if (statuses.every(s => s === 'CANCEL' || s === 'CANCELLED' || s === 'INVALID')) return 'CANCELLED';
  if (statuses.some(s => s === 'COMPLETED')) return 'COMPLETED';
  return statuses[0] ?? null;
}

function normalizeValidation(raw: Record<string, unknown>): NormalizedValidationRecord | null {
  const checkoutId = asString(raw.checkout_id) ?? asString(raw.conversion_id);
  if (!checkoutId) return null;
  const internalSource = extractInternalSource(raw);
  const validationMeta = extractValidationMonth(raw);
  const rawOrders = Array.isArray(raw.orders) ? raw.orders : [];
  const firstOrder = rawOrders[0] && typeof rawOrders[0] === 'object' ? rawOrders[0] as Record<string, unknown> : null;
  return {
    checkoutId,
    purchaseTime: asUnixSec(raw.purchase_time),
    checkoutCompleteTime: asUnixSec(raw.checkout_complete_time) ?? asUnixSec(raw.complete_time),
    checkoutStatus: asString(raw.checkout_status),
    conversionStatus: asInt(raw.conversion_status),
    internalSource,
    trafficScope: trafficScopeFromSource(internalSource),
    estimatedValidationMonth: validationMeta.month,
    validationCycle: validationMeta.cycle,
    validationPeriodStart: validationMeta.periodStart,
    validationPeriodEnd: validationMeta.periodEnd,
    estimatedTotalCommissionMicro: asMicroBaht(raw.estimated_total_commission),
    affiliateNetCommissionMicro: asMicroBaht(raw.affiliate_net_commission),
    totalBrandCommissionMicro: asMicroBaht(raw.total_brand_commission),
    orderCount: rawOrders.length || (asInt(raw.order_count) ?? 0),
    orderSnSample: asString(raw.order_sn) ?? asString(firstOrder?.order_sn),
  };
}
