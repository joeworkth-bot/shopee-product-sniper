/** Browser-safe, bounded metadata only. No network, page text, headers or raw errors. */
export const diagnosticActions = ['job', 'reuse-tab', 'open-url', 'focus-window', 'all-products', 'latest', 'page', 'refresh', 'observe', 'scroll', 'finish'] as const;
export const diagnosticPhases = ['before', 'after', 'skipped', 'state', 'error'] as const;
export const diagnosticAccess = ['setup-required', 'login-required', 'captcha-required', 'access-denied'] as const;
export const diagnosticTabs = ['home', 'all-products', 'unknown', 'not-shop'] as const;
type Action = typeof diagnosticActions[number];
type Phase = typeof diagnosticPhases[number];
interface State {
  access?: typeof diagnosticAccess[number] | null | undefined;
  shopTab?: typeof diagnosticTabs[number] | undefined;
  sortConfirmed?: boolean | undefined;
  cardCount?: number | undefined;
  readyState?: 'loading' | 'interactive' | 'complete' | undefined;
  windowFocused?: boolean | undefined;
  visibilityState?: 'visible' | 'hidden' | 'prerender' | undefined;
  documentFocused?: boolean | undefined;
  latestSkipReason?: 'listing-missing' | 'option-missing' | 'option-unavailable' | 'deadline-exhausted' | 'script-no-result' | undefined;
}
export interface DiagnosticEntry extends State {
  sequence: number; at: string; elapsedMs: number; action: Action; phase: Phase;
  route: string | null; pageIndex: number | null; latestRequested: boolean; tabIndex: number | null;
}
export interface CollectorDiagnostics {
  version: 1; requestId: string; storeKey: string; pageIndex: number;
  status: 'running' | 'returned' | 'capture-error'; dropped: number; storageWriteFailed: boolean;
  entries: DiagnosticEntry[];
}
function locationMetadata(value?: string) {
  const empty = { route: null, pageIndex: null, latestRequested: false, tabIndex: null };
  try {
    const url = new URL(value ?? '');
    if (url.protocol !== 'https:' || url.hostname !== 'shopee.co.th' || url.port || url.pathname.length > 1900) return empty;
    const index = (key: string) => {
      const raw = url.searchParams.get(key);
      return raw !== null && /^\d{1,2}$/.test(raw) ? Number(raw) : null;
    };
    return { route: `${url.origin}${url.pathname}`, pageIndex: index('page'), latestRequested: url.searchParams.get('sortBy') === 'ctime', tabIndex: index('tab') };
  } catch { return empty; }
}

export class CollectorTrace {
  private readonly started = performance.now();
  private sequence = 0;
  private readonly data: CollectorDiagnostics;
  constructor(job: Pick<CollectorDiagnostics, 'requestId' | 'storeKey' | 'pageIndex'>,
    private readonly persist: (value: CollectorDiagnostics) => Promise<void>) {
    this.data = { version: 1, requestId: job.requestId, storeKey: job.storeKey, pageIndex: job.pageIndex,
      status: 'running', dropped: 0, storageWriteFailed: false, entries: [] };
  }
  value(): CollectorDiagnostics { return structuredClone(this.data); }
  async record(action: Action, phase: Phase, url?: string, state: State = {}): Promise<void> {
    const entry: DiagnosticEntry = { sequence: ++this.sequence, at: new Date().toISOString(),
      elapsedMs: Math.max(0, Math.floor(performance.now() - this.started)), action, phase, ...locationMetadata(url) };
    if (state.access === null || diagnosticAccess.includes(state.access!)) entry.access = state.access!;
    if (diagnosticTabs.includes(state.shopTab!)) entry.shopTab = state.shopTab!;
    if (typeof state.sortConfirmed === 'boolean') entry.sortConfirmed = state.sortConfirmed;
    if (Number.isInteger(state.cardCount) && state.cardCount! >= 0) entry.cardCount = Math.min(500, state.cardCount!);
    if (['loading', 'interactive', 'complete'].includes(state.readyState!)) entry.readyState = state.readyState!;
    if (typeof state.windowFocused === 'boolean') entry.windowFocused = state.windowFocused;
    if (['visible', 'hidden', 'prerender'].includes(state.visibilityState!)) entry.visibilityState = state.visibilityState!;
    if (typeof state.documentFocused === 'boolean') entry.documentFocused = state.documentFocused;
    if (['listing-missing', 'option-missing', 'option-unavailable', 'deadline-exhausted', 'script-no-result'].includes(state.latestSkipReason!)) {
      entry.latestSkipReason = state.latestSkipReason!;
    }
    // Keep the initial job context and a tail including the last action/failure.
    if (this.data.entries.length === 128) { this.data.entries.splice(1, 1); this.data.dropped++; }
    this.data.entries.push(entry);
    try { await this.persist(this.value()); } catch { this.data.storageWriteFailed = true; }
  }
  async finish(status: 'returned' | 'capture-error'): Promise<void> {
    this.data.status = status;
    await this.record('finish', status === 'returned' ? 'after' : 'error');
  }
}
