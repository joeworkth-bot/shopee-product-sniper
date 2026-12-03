import type { Observation, SalesReading, Store } from './contracts.js';
import { readCtime, resolveDateEvidence } from './dates.js';

export const EXTRA_BADGE = '7r98q-lym849r9zstl4f';
// Full filename observed in manual Dream.shoes/POSE captures; retain the legacy fixture name.
const EXTRA_BADGE_FILES = new Set([EXTRA_BADGE, `th-11134258-${EXTRA_BADGE}`]);
export type RawScalar = string | number | null;
export interface StructuredItem {
  shopId: string;
  itemId: string;
  ctime: RawScalar;
  historicalSold: RawScalar;
  periodSold: RawScalar;
  capturedAt: string;
  source: 'response' | 'react';
}
export interface RawCard {
  href: string;
  title: string;
  text: string;
  images: { src: string; alt: string; title: string }[];
  structured: StructuredItem | null;
  reactProbe?: {
    version: 1;
    candidates: (StructuredItem & { location: string })[];
    missingShopId: number;
    mismatchedIdentity: number;
    unsupportedCtime: number;
    truncated: boolean;
    diagnostics?: {
      nodes: number; fibers: number; objects: number;
      limits: ('nodes' | 'fibers' | 'ancestors' | 'objects' | 'wrappers' | 'candidates' | 'read-error')[];
      shapes: { location: string; keys: string[] }[];
    } | undefined;
  } | undefined;
}

export function identifier(value: unknown): string | null {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  const text = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  return /^[1-9]\d*$/.test(text) ? text : null;
}

export function productIdentity(href: string): { shopId: string; itemId: string } | null {
  let url: URL;
  try { url = new URL(href, 'https://shopee.co.th'); } catch { return null; }
  if (url.hostname !== 'shopee.co.th' || url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const match = url.pathname.match(/^\/product\/([1-9]\d*)\/([1-9]\d*)\/?$/)
    ?? url.pathname.match(/-i\.([1-9]\d*)\.([1-9]\d*)$/);
  return match ? { shopId: match[1]!, itemId: match[2]! } : null;
}

export function salesReading(raw: unknown, metric: SalesReading['metric'], source: SalesReading['source']): SalesReading {
  const missing: SalesReading = { value: null, raw: typeof raw === 'string' || (typeof raw === 'number' && Number.isFinite(raw)) ? raw : null, precision: 'unknown', metric, source };
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? { value: raw, raw, precision: 'exact', metric, source } : missing;
  }
  if (typeof raw !== 'string') return missing;
  const match = raw.trim().match(/^(?:ขายแล้ว\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(พัน|หมื่น|แสน|ล้าน|k|m)?(\+)?\s*(?:ชิ้น)?$/i);
  if (!match) return missing;
  const unit = match[2]?.toLowerCase();
  const multiplier = ({ พัน: 1000, หมื่น: 10000, แสน: 100000, ล้าน: 1000000, k: 1000, m: 1000000 } as Record<string, number>)[unit ?? ''] ?? 1;
  const value = Number(match[1]!.replaceAll(',', '')) * multiplier;
  if (!Number.isSafeInteger(value) || value < 0) return missing;
  return { value, raw, precision: unit || match[3] || match[1]!.includes('.') ? 'rounded' : 'exact', metric, source };
}

/** Keep the visible label as evidence; an explicitly monthly/daily count stays a period count. */
export function displayedSales(text: string): SalesReading {
  const raw = text.match(/(?:^|\r?\n)[ \t]*(ขาย(?:แล้ว|ได้)\s*[^\r\n]+)/)?.[1]?.trim() ?? null;
  const periodSuffix = /\s*(?:\/\s*(?:เดือน|วัน)|ต่อ(?:เดือน|วัน))\s*$/;
  const metric = raw && periodSuffix.test(raw) ? 'period' : 'displayed';
  const valueText = raw?.replace(/^ขาย(?:แล้ว|ได้)\s*/, '').replace(periodSuffix, '') ?? null;
  return { ...salesReading(valueText, metric, 'dom'), raw };
}

export function postedAt(raw: unknown, capturedAt: string): string | null {
  return readCtime(raw, capturedAt).value;
}

export function extraBadge(card: RawCard): string | null {
  if (/\bextra\s*comm\b/i.test(card.text)) return 'text:ExtraCOMM';
  for (const image of card.images) {
    if (/\bextra\s*comm\b/i.test(`${image.alt} ${image.title}`)) return `label:${image.alt || image.title}`.slice(0, 2000);
    try {
      const url = new URL(image.src);
      // Accept one known CDN resize suffix, then require an exact badge filename.
      const file = (url.pathname.split('/').at(-1) ?? '').replace(/@resize_w[1-9]\d{0,3}_nl\.webp$/, '');
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port
        && (url.hostname === 'cf.shopee.co.th' || /(^|\.)susercontent\.com$/.test(url.hostname))
        && EXTRA_BADGE_FILES.has(file)) return url.toString().slice(0, 2000);
    } catch { /* Missing/lazy image URL is not evidence. */ }
  }
  return null;
}

export function scalar(value: unknown): RawScalar {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) ? value : null;
}

/** Only export product facts, never cookies, headers, account details or full response bodies. */
export function structuredItems(body: unknown, capturedAt: string): StructuredItem[] {
  const queue: unknown[] = [body];
  const result = new Map<string, StructuredItem>();
  for (let i = 0; i < queue.length && i < 20000; i++) {
    const node = queue[i];
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) { queue.push(...node.slice(0, 1000)); continue; }
    const record = node as Record<string, unknown>;
    const shopId = identifier(record.shopid ?? record.shop_id);
    const itemId = identifier(record.itemid ?? record.item_id);
    if (shopId && itemId && 'ctime' in record) {
      const entry: StructuredItem = {
        shopId, itemId, ctime: scalar(record.ctime), historicalSold: null,
        periodSold: null, capturedAt, source: 'response',
      };
      const key = `${shopId}:${itemId}`;
      const old = result.get(key);
      result.set(key, old ? {
        ...old, ctime: entry.ctime ?? old.ctime,
      } : entry);
    }
    if (queue.length < 20000) queue.push(...Object.values(record).filter(v => v && typeof v === 'object'));
  }
  return [...result.values()];
}

export function shopIdentity(body: unknown, store: Store): string | null {
  const expected = new URL(store.url).pathname.slice(1).toLowerCase();
  const data = body && typeof body === 'object' ? (body as Record<string, unknown>)['data'] : null;
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const account = record['account'];
  const username = record['username'] ?? (account && typeof account === 'object' ? (account as Record<string, unknown>)['username'] : null);
  return typeof username === 'string' && username.toLowerCase() === expected ? identifier(record['shopid'] ?? record['shop_id']) : null;
}

export function normalizeCard(card: RawCard, store: Store, capturedAt: string, pageIndex: number, response: StructuredItem | undefined, resolvedShop: string | null): Observation | null {
  const ids = productIdentity(card.href);
  const badge = extraBadge(card);
  if (!ids || !badge) return null;
  const expectedShop = store.shopId ?? resolvedShop;
  if (expectedShop && ids.shopId !== expectedShop) return null;
  const matches = (item: StructuredItem | undefined | null) => item?.shopId === ids.shopId && item.itemId === ids.itemId;
  const network = matches(response) ? response! : null;
  const react = card.reactProbe ? card.reactProbe.candidates.filter(matches)
    : matches(card.structured) ? [card.structured!] : [];
  // Structured facts may provide a date; the user-selected sales source is the visible card only.
  const date = resolveDateEvidence([...(network ? [network] : []), ...react]
    .map(fact => ({ raw: fact.ctime, source: fact.source, capturedAt: fact.capturedAt,
      ...('location' in fact ? { location: fact.location as string } : {}) })), capturedAt,
    Boolean(card.reactProbe?.truncated || card.reactProbe?.unsupportedCtime));
  const chosen = date.candidates.find(candidate => candidate.source === date.source && candidate.reason === 'valid');
  const sales = displayedSales(card.text);
  const image = card.images.find(img => {
    try {
      const u = new URL(img.src);
      return u.protocol === 'https:' && /(^|\.)susercontent\.com$/.test(u.hostname)
        && !u.pathname.includes(EXTRA_BADGE) && !/promotion-label|extra\s*comm/i.test(img.alt);
    } catch { return false; }
  });
  const priceRaw = card.text.match(/฿\s*([\d,]+(?:\.\d+)?)/)?.[1];
  const ratingRaw = card.text.match(/^(\d\.\d)\s*$/m)?.[1];
  return {
    ...ids, title: card.title.trim() || null, imageUrl: image?.src ?? null,
    productUrl: `https://shopee.co.th/product/${ids.shopId}/${ids.itemId}`,
    observedAt: capturedAt,
    postedAt: date.postedAt,
    price: priceRaw ? Number(priceRaw.replaceAll(',', '')) : null,
    rating: ratingRaw && Number(ratingRaw) <= 5 ? Number(ratingRaw) : null,
    sales, extraComm: true,
    identityEvidence: store.shopId ? 'configured-shop' : resolvedShop ? 'shop-response' : 'card-only',
    evidence: {
      adapterVersion: card.reactProbe ? 'shopee-v2-poc-4-react-dates' : 'shopee-v2-poc-3-date-evidence', pageIndex, cardText: card.text.slice(0, 6000), badge,
      source: date.source === 'none' ? 'dom' : date.source, rawCtime: chosen?.raw ?? null, date,
      historicalSold: null, periodSold: null,
    },
  };
}
