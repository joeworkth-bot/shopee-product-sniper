import {
  MICRO_BAHT_SCALE,
  type AccountGroupFilter,
  type AffiliateAccountOrigin,
  type AffiliateSessionStatus,
  type DashboardPeriod,
  type DateBasis,
  type HaloClassification,
  type SyncAccountState,
  type TrafficScope,
} from '../../../src/affiliate/types';

export const shopeeTabs = [
  ['overview', 'ภาพรวมรายช่อง'],
  ['orders', 'คำสั่งซื้อ'],
  ['products', 'สินค้าและร้านทำเงิน'],
  ['validations', 'รอบตรวจสอบยอด'],
  ['connections', 'เชื่อมต่อ Cookie รายช่อง'],
] as const;

export type ShopeeTab = typeof shopeeTabs[number][0];

export const shopeePeriods: Array<[DashboardPeriod, string]> = [
  ['today', 'วันนี้'],
  ['yesterday', 'เมื่อวาน'],
  ['7d', '7 วัน'],
  ['30d', '30 วัน'],
  ['this_month', 'เดือนนี้'],
  ['custom', 'กำหนดเอง'],
];

export const accountGroupOptions: Array<[AccountGroupFilter, string]> = [
  ['all', 'ทั้งหมด'],
  ['v2', 'บัญชีในระบบ'],
  ['external', 'บัญชีนอกระบบ'],
];

export const accountOriginLabel = (origin: AffiliateAccountOrigin): string =>
  origin === 'v2' ? 'บัญชีในระบบ' : 'บัญชีนอกระบบ';

export interface ShopeeRouteState {
  tab: ShopeeTab;
  period: DashboardPeriod;
  from: string;
  to: string;
  scope: TrafficScope;
  basis: DateBasis;
  group: AccountGroupFilter;
  account: string;
}

export function parseShopeeRoute(hash: string): ShopeeRouteState {
  const [pathPart = '', queryPart = ''] = hash.replace(/^#/, '').split('?');
  const segments = pathPart.split('/');
  const rawTab = segments[1];
  const tab = shopeeTabs.find(([id]) => id === rawTab)?.[0] ?? 'overview';

  const params = new URLSearchParams(queryPart);
  const period = shopeePeriods.find(([id]) => id === params.get('period'))?.[0] ?? '7d';
  const scope: TrafficScope = params.get('scope') === 'all_affiliate' ? 'all_affiliate' : 'shopee_video';
  const basis: DateBasis = params.get('basis') === 'complete_time' ? 'complete_time' : 'purchase_time';
  const rawGroup = params.get('group');
  const group: AccountGroupFilter = rawGroup === 'v2' || rawGroup === 'external' ? rawGroup : 'all';

  return {
    tab,
    period,
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
    scope,
    basis,
    group,
    account: params.get('account') ?? '',
  };
}

export function buildShopeeHash(state: ShopeeRouteState): string {
  const params = new URLSearchParams();
  params.set('period', state.period);
  if (state.period === 'custom' && state.from && state.to) {
    params.set('from', state.from);
    params.set('to', state.to);
  }
  params.set('scope', state.scope);
  params.set('basis', state.basis);
  params.set('group', state.group);
  if (state.account) params.set('account', state.account);
  return `#shopee-dashboard/${state.tab}?${params.toString()}`;
}

export function buildApiQuery(state: ShopeeRouteState, extra?: Record<string, string | number | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  params.set('period', state.period);
  if (state.period === 'custom' && state.from && state.to) {
    params.set('from', state.from);
    params.set('to', state.to);
  }
  params.set('trafficScope', state.scope);
  params.set('dateBasis', state.basis);
  params.set('accountGroup', state.group);
  if (state.account) params.set('accountId', state.account);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== '') params.set(k, String(v));
    }
  }
  return params;
}

export function formatBaht(micro: number | null | undefined): string {
  if (micro === null || micro === undefined || !Number.isFinite(micro)) return '—';
  const baht = micro / MICRO_BAHT_SCALE;
  return '฿' + baht.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatBahtNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return '฿' + value.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('th-TH');
}

export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%';
}

export function sessionStatusInfo(status: AffiliateSessionStatus): { label: string; tone: 'ok' | 'muted' | 'warn' | 'danger' } {
  switch (status) {
    case 'connected': return { label: 'เชื่อมต่อแล้ว', tone: 'ok' };
    case 'not_configured': return { label: 'ยังไม่ใส่ Cookie', tone: 'muted' };
    case 'expired': return { label: 'Cookie หมดอายุ', tone: 'warn' };
    case 'captcha': return { label: 'ติด CAPTCHA', tone: 'danger' };
    case 'mismatch': return { label: 'บัญชีไม่ตรงช่อง', tone: 'danger' };
    case 'error': return { label: 'ซิงก์ขัดข้อง', tone: 'warn' };
  }
}

export function syncStateInfo(state: SyncAccountState): { label: string; tone: 'ok' | 'muted' | 'warn' | 'danger' | 'info' } {
  switch (state) {
    case 'QUEUED': return { label: 'รอคิว', tone: 'muted' };
    case 'SYNCING': return { label: 'กำลังซิงก์…', tone: 'info' };
    case 'DONE': return { label: 'สำเร็จ', tone: 'ok' };
    case 'EXPIRED': return { label: 'Cookie หมดอายุ', tone: 'warn' };
    case 'CAPTCHA': return { label: 'ติด CAPTCHA', tone: 'danger' };
    case 'ERROR': return { label: 'ผิดพลาด', tone: 'danger' };
  }
}

export function orderStatusInfo(status: string | null | undefined): { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted' } {
  const upper = (status ?? '').toUpperCase();
  if (upper === 'COMPLETED' || upper === 'VALIDATED' || upper === 'PAID') return { label: 'สำเร็จ', tone: 'ok' };
  if (upper === 'CANCEL' || upper === 'CANCELLED' || upper === 'INVALID' || upper === 'FRAUD') return { label: 'ยกเลิก', tone: 'danger' };
  if (!upper) return { label: 'ไม่ระบุ', tone: 'muted' };
  return { label: 'รอดำเนินการ', tone: 'warn' };
}

export function classificationInfo(cls: HaloClassification): { label: string; tone: 'ok' | 'info' | 'muted' } {
  switch (cls) {
    case 'direct_hit': return { label: 'ตรงคลิปที่โพสต์', tone: 'ok' };
    case 'same_shop_spillover': return { label: 'ร้านเดียวกัน', tone: 'info' };
    case 'cross_shop_halo': return { label: 'สินค้านอกร้านที่ติดตาม', tone: 'muted' };
  }
}
