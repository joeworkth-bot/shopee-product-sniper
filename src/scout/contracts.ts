import { z } from 'zod';

export const MAX_SCOUT_COOKIE_BYTES = 128 * 1024;
export const MAX_PROXY_URL_BYTES = 512;
export const MIN_FAILOVER_COOLDOWN_MS = 30_000;
export const MAX_FAILOVER_COOLDOWN_MS = 60_000;

export const scoutIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{1,48}$/, {
  message: 'รหัสบัญชีสแกนต้องเป็น a-z, 0-9, _ หรือ - ความยาว 2–49 ตัวอักษร',
});

export const scoutStatusSchema = z.enum([
  'READY',
  'ACTIVE',
  'CAPTCHA_REQUIRED',
  'EXPIRED',
  'COOLDOWN',
  'DISABLED',
]);
export type ScoutStatus = z.infer<typeof scoutStatusSchema>;

export const scoutAuthModeSchema = z.enum(['browser_profile', 'dpapi_cookie']);
export type ScoutAuthMode = z.infer<typeof scoutAuthModeSchema>;

export const scoutAlertKindSchema = z.enum([
  'scout_captcha',
  'scout_expired',
  'all_scouts_exhausted',
  'scout_recovered',
  'new_products',
  'test',
]);
export type ScoutAlertKind = z.infer<typeof scoutAlertKindSchema>;

export const scoutAlertSeveritySchema = z.enum(['urgent', 'warning', 'info']);
export type ScoutAlertSeverity = z.infer<typeof scoutAlertSeveritySchema>;

export const deliveryStatusSchema = z.enum(['PENDING', 'SENT', 'FAILED', 'SKIPPED']);
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;

export interface ScoutAccount {
  scoutId: string;
  label: string;
  priorityOrder: number;
  authMode: ScoutAuthMode;
  profileDir: string | null;
  cookieConfigured: boolean;
  cookieSha256Prefix: string | null;
  cookieUpdatedAt: string | null;
  shopeeUserId: string | null;
  verifiedUsername: string | null;
  shopeeAffiliateId: string | null;
  hasAffiliateAccess: boolean;
  proxyConfigured: boolean;
  proxyScheme: string | null;
  proxyHostMasked: string | null;
  status: ScoutStatus;
  captchaAt: string | null;
  captchaStoreKey: string | null;
  captchaReason: string | null;
  cooldownUntil: string | null;
  lastUsedAt: string | null;
  lastVerifiedAt: string | null;
  dailyRequests: number;
  dailyRequestsDate: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ScoutAlert {
  alertId: string;
  kind: ScoutAlertKind;
  severity: ScoutAlertSeverity;
  scoutId: string | null;
  title: string;
  message: string;
  acknowledged: boolean;
  windowsStatus: DeliveryStatus | null;
  telegramStatus: DeliveryStatus | null;
  createdAt: string;
  acknowledgedAt: string | null;
}

export const scoutNotificationPreferencesSchema = z.object({
  windowsToastEnabled: z.boolean(),
  telegramEnabled: z.boolean(),
  notifyOnScoutCaptcha: z.boolean(),
  notifyOnAllExhausted: z.boolean(),
  notifyOnNewProducts: z.boolean(),
}).strict();
export type ScoutNotificationPreferences = z.infer<typeof scoutNotificationPreferencesSchema>;

export const DEFAULT_SCOUT_NOTIFICATION_PREFERENCES: ScoutNotificationPreferences = {
  windowsToastEnabled: true,
  telegramEnabled: false,
  notifyOnScoutCaptcha: true,
  notifyOnAllExhausted: true,
  notifyOnNewProducts: true,
};

export interface ScoutNotificationSettings extends ScoutNotificationPreferences {
  revision: number;
  telegramConfigured: boolean;
  telegramChatIdMasked: string | null;
}

export type ScoutFailoverResult =
  | {
    outcome: 'failover';
    failedScoutId: string;
    failedStatus: 'CAPTCHA_REQUIRED' | 'EXPIRED';
    nextScoutId: string;
    cooldownMs: number;
    cooldownUntil: string;
    reason: string;
    alertId: string;
  }
  | {
    outcome: 'exhausted';
    failedScoutId: string;
    failedStatus: 'CAPTCHA_REQUIRED' | 'EXPIRED';
    reason: 'all-scouts-exhausted';
    alertId: string;
  };

export class ScoutError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ScoutError';
  }
}

export function normalizeShopeeUsername(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.trim().replace(/^@+/, '').toLowerCase();
  return cleaned.length > 0 ? cleaned : null;
}

export function maskChatId(chatId: string | null | undefined): string | null {
  if (!chatId) return null;
  const trimmed = chatId.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) return '***';
  return `***${trimmed.slice(-4)}`;
}

const ALLOWED_PROXY_SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

export interface ParsedProxyUrl {
  normalizedUrl: string;
  scheme: string;
  hostMasked: string;
}

/** Validates an optional HTTP/HTTPS/SOCKS5 proxy URL and returns a credential-free display mask. */
export function parseProxyUrl(rawInput: string): ParsedProxyUrl {
  if (typeof rawInput !== 'string') {
    throw new ScoutError(400, 'INVALID_PROXY_URL', 'รูปแบบ Proxy URL ไม่ถูกต้อง');
  }
  if (Buffer.byteLength(rawInput, 'utf8') > MAX_PROXY_URL_BYTES) {
    throw new ScoutError(400, 'INVALID_PROXY_URL', 'Proxy URL ยาวเกิน 512 ไบต์');
  }
  if (/[\x00-\x1f\x7f\s]/.test(rawInput.trim())) {
    throw new ScoutError(400, 'INVALID_PROXY_URL', 'Proxy URL มีอักขระควบคุมหรือช่องว่างที่ไม่อนุญาต');
  }
  let url: URL;
  try {
    url = new URL(rawInput.trim());
  } catch {
    throw new ScoutError(400, 'INVALID_PROXY_URL', 'Proxy URL ไม่ถูกต้อง (รองรับ http://, https://, socks5://, socks5h://)');
  }
  if (!ALLOWED_PROXY_SCHEMES.has(url.protocol) || !url.hostname) {
    throw new ScoutError(400, 'INVALID_PROXY_URL', 'รองรับเฉพาะโปรโตคอล http, https, socks5 หรือ socks5h');
  }
  if (url.pathname && url.pathname !== '/') {
    throw new ScoutError(400, 'INVALID_PROXY_URL', 'Proxy URL ต้องไม่ระบุ path เพิ่มเติม');
  }
  const scheme = url.protocol.slice(0, -1);
  const host = url.hostname;
  const maskedHost = /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    ? `${host.split('.').slice(0, 3).join('.')}.***`
    : host;
  const portSuffix = url.port ? `:${url.port}` : '';
  return {
    normalizedUrl: url.toString().replace(/\/$/, ''),
    scheme,
    hostMasked: `${maskedHost}${portSuffix}`,
  };
}

export const telegramConfigInputSchema = z.object({
  botToken: z.string().trim().min(10).max(200).regex(/^\d+:[A-Za-z0-9_-]{20,}$/, {
    message: 'รูปแบบ Telegram Bot Token ไม่ถูกต้อง',
  }),
  chatId: z.string().trim().min(1).max(64).regex(/^-?\d+$|^@[A-Za-z0-9_]{5,}$/, {
    message: 'รูปแบบ Telegram Chat ID ไม่ถูกต้อง',
  }),
}).strict();
