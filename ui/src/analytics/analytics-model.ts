import type { LiteChannelStatus, LitePeriod } from '../../../src/analytics/lite-types';

export const litePeriods: ReadonlyArray<readonly [LitePeriod, string]> = [
  ['today', 'วันนี้'],
  ['yesterday', 'เมื่อวาน'],
  ['7d', '7 วัน'],
  ['30d', '30 วัน'],
  ['custom', 'กำหนดเอง'],
];

export interface AnalyticsRouteState {
  period: LitePeriod;
  from: string;
  to: string;
  channelId: string;
}

const VALID_PERIODS = new Set<string>(litePeriods.map(([id]) => id));

/** Parses `#analytics`, `#analytics/overview`, or any legacy `#analytics/*` hash safely. */
export function parseAnalyticsRoute(hash: string): AnalyticsRouteState {
  const [, search = ''] = hash.split('?');
  const params = new URLSearchParams(search);
  const rawPeriod = params.get('period');
  let period: LitePeriod = '7d';
  if (rawPeriod && VALID_PERIODS.has(rawPeriod)) {
    period = rawPeriod as LitePeriod;
  } else if (rawPeriod === 'all') {
    period = '30d';
  }
  const from = period === 'custom' ? (params.get('from') ?? '') : '';
  const to = period === 'custom' ? (params.get('to') ?? '') : '';
  const rawChannel = params.get('channelId')?.trim() ?? '';
  const channelId = /^[a-zA-Z0-9_.-]{1,100}$/.test(rawChannel) ? rawChannel : '';
  return { period, from, to, channelId };
}

export function buildLiteApiQuery(state: AnalyticsRouteState): string {
  const params = new URLSearchParams();
  params.set('period', state.period);
  if (state.period === 'custom') {
    if (state.from) params.set('from', state.from);
    if (state.to) params.set('to', state.to);
  }
  if (state.channelId) {
    params.set('channelId', state.channelId);
  }
  return params.toString();
}

export function buildAnalyticsHash(state: AnalyticsRouteState): string {
  return '#analytics/overview?' + buildLiteApiQuery(state);
}

export function periodLabel(period: LitePeriod): string {
  switch (period) {
    case 'today': return 'วันนี้';
    case 'yesterday': return 'เมื่อวาน';
    case '7d': return '7 วันล่าสุด';
    case '30d': return '30 วันล่าสุด';
    case 'custom': return 'ช่วงที่เลือก';
  }
}

export function formatInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('th-TH');
}

export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toFixed(1) + '%';
}

export function formatDiskGb(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

export function channelStatusMeta(status: LiteChannelStatus): { label: string; tone: 'ok' | 'warn' | 'muted' } {
  switch (status) {
    case 'active': return { label: 'พร้อมใช้งาน', tone: 'ok' };
    case 'paused': return { label: 'พักอยู่', tone: 'warn' };
    case 'disabled': return { label: 'ปิดใช้งาน', tone: 'muted' };
    case 'draft': return { label: 'ตั้งค่าไม่ครบ', tone: 'warn' };
    case 'archived': return { label: 'เก็บถาวร', tone: 'muted' };
  }
}

export function daysBetweenInclusive(from: string, to: string): number | null {
  const a = Date.parse(from + 'T00:00:00Z');
  const b = Date.parse(to + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) return null;
  return Math.round((b - a) / 86400000) + 1;
}
