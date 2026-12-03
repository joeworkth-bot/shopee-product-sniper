export type LitePeriod = 'today' | 'yesterday' | '7d' | '30d' | 'custom';

export type LiteChannelStatus = 'active' | 'paused' | 'disabled' | 'draft' | 'archived';

export interface LiteQuery {
  period: LitePeriod;
  from?: string | undefined;
  to?: string | undefined;
  channelId?: string | undefined;
}

export interface LiteChannelOption {
  channelId: string;
  channelName: string;
  deviceName: string | null;
  accountId: string | null;
  status: LiteChannelStatus;
}

export interface LiteChannelRow {
  channelId: string;
  channelName: string;
  deviceName: string | null;
  serial: string | null;
  accountId: string | null;
  status: LiteChannelStatus;
  uploaded: number;
  produced: number;
  todayCap: number | null;
  todayUsed: number | null;
  todayRemaining: number | null;
  readyNow: number | null;
  inProgressNow: number;
  attentionNow: number;
}

export interface LiteDailyPoint {
  date: string;
  uploaded: number | null;
  produced: number | null;
}

export interface LiteSuccessMetric {
  succeeded: number;
  failed: number;
  pending: number;
  ratePercent: number | null;
}

export interface LiteAnalyticsReport {
  range: {
    period: LitePeriod;
    from: string;
    to: string;
    trendFrom: string;
    trendTo: string;
    today: string;
    asOf: string;
    channelId: string | null;
    channelName: string | null;
  };
  availability: {
    collector: boolean;
    content: boolean;
  };
  kpis: {
    uploaded: number | null;
    produced: number | null;
    scannedProducts: number | null;
    scannedStores: number | null;
    productionSuccess: LiteSuccessMetric | null;
    uploadSuccess: LiteSuccessMetric | null;
    todayUploaded: number | null;
    todayReserved: number | null;
    todayCap: number | null;
    todayReady: number | null;
    dailyProductTarget: number | null;
  };
  daily: LiteDailyPoint[];
  channels: LiteChannelRow[];
  channelOptions: LiteChannelOption[];
  health: {
    publishingEnabled: boolean | null;
    readyNow: number | null;
    inProgressNow: number | null;
    attentionNow: number | null;
    activeChannels: number | null;
    pausedChannels: number | null;
    pausedDevices: number | null;
    diskFreeBytes: number | null;
    diskTotalBytes: number | null;
  };
}
