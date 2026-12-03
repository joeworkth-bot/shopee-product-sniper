export type ReportPeriod = 'today' | 'yesterday' | '7d' | '30d' | 'custom' | 'all';
export interface ReportFilters {shopId?:string|null|undefined;serial?:string|null|undefined;channelId?:string|null|undefined;accountId?:string|null|undefined}
export interface ReportQuery extends ReportFilters { period: ReportPeriod; from?: string | undefined; to?: string | undefined }
export interface ReportDescriptor {
  definitionVersion: 'analytics-v1'; timeZone: 'Asia/Bangkok'; timeBasis: 'event';
  period: ReportPeriod; from: string | null; to: string; trendFrom: string | null; asOf: string;
  filters: ReportFilters;
}
export interface ReportMetric {
  value: number | null; coverage: 'partial' | 'unavailable'; reason: string;
  firstEvidenceAt: string | null; excludedRows: number;
}
export interface SubmissionRow {
  packageId: string; sentAt: string; serial: string | null; channelId: string | null;
  accountId: string | null; shopId: string | null; itemId: string | null;
}
export interface ReportDay { day: string; submitted: number | null; released: number | null }
export interface AnalyticsOverview {
  id: string; descriptor: ReportDescriptor;
  metrics: { published: ReportMetric; submitted: ReportMetric; released: ReportMetric; discovered: ReportMetric };
  days: ReportDay[]; trendTruncated: boolean;
  channels: Array<{serial: string | null; channelId: string | null; accountId:string|null; count: number}>;
  channelsTruncated: boolean;
}
export interface SubmissionDetail {
  report: string; descriptor: ReportDescriptor; total: number; items: SubmissionRow[]; nextOffset: number | null;
}
export interface CurrentCapacityItem {
  serial:string;deviceName:string;channelId:string;channelName:string;accountId:string;
  cap:number;quotaUsed:number;reserved:number;remaining:number;
  ready:number;inProgress:number;uncertain:number;blocked:number;
  enabled:boolean;paused:boolean;devicePaused:boolean;
  channelState:'DRAFT'|'ACTIVE'|'PAUSED'|'ARCHIVED';
  bindingCurrent:boolean;
}
export type NoReadyReason='awaiting-result'|'in-progress'|'blocked'|'no-queued-clips';
export interface NoReadyItem {serial:string;channelId:string;channelName:string;accountId:string;remaining:number;reason:NoReadyReason;label:string}
export interface CurrentTarget {
 asOf:string;available:boolean;state:'applied'|'applying'|'unavailable';unit:'products/day';productTarget:number|null;
 source:'configured'|'default'|null;revision:number|null;qualifiedChannels:number|null;potentialClipPairs:number|null;configuredUploadCap:number|null;reason:string;
}
export interface HistoricalCapacity {
 available:boolean;reason:string;coverage:'partial'|'unavailable';firstRecordedAt:string|null;
 totalCap:number|null;submitted:number|null;ratioPercent:number|null;totalDays:number|null;unknownDays:number|null;
 truncated:boolean;changesTruncated:boolean;
 days:Array<{day:string;cutoff:string;cap:number|null;submitted:number;unmatchedSubmitted:number;changes:number;reason:string|null}>;
 items:Array<{day:string;serial:string;channelId:string;accountId:string;cap:number;policyRevision:number;bindingRevision:number;effectiveAt:string}>;
 changes:Array<{sequence:number;effectiveAt:string;reason:string;policyRevision:number;dailyLimit:number;matchingTargets:number;targetsTruncated:boolean;targets:Array<{serial:string;channelId:string;accountId:string;applicable:boolean}>}>;
}
export interface UploadReport {
  target:CurrentTarget;
  output:AnalyticsOverview;
  capacity:{asOf:string;localDate:string;available:boolean;reason:string|null;items:CurrentCapacityItem[];truncated:boolean;
    summary:{configuredChannels:number|null;qualifiedChannels:number|null;configuredUploadCap:number|null};
    noReady:{count:number|null;eligibleChannels:number|null;excludedChannels:number|null;items:NoReadyItem[];groups:Array<{reason:NoReadyReason;label:string;count:number}>;truncated:boolean};
  };
  historicalCapacity:HistoricalCapacity;
}

export interface PublicationRow extends Omit<SubmissionRow,'sentAt'> {verifiedAt:string;postId:string}
export interface PublicationDetail extends Omit<SubmissionDetail,'items'> {items:PublicationRow[]}

export type EvidenceKind='releases'|'discoveries';
export interface EvidenceRow {id:string;at:string;shopId:string|null;itemId:string|null;channelId:string|null;jobId:string|null;roundId:string|null}
export interface EvidenceDetail {report:string;descriptor:ReportDescriptor;kind:EvidenceKind;total:number;items:EvidenceRow[];nextOffset:number|null}
