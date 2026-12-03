import { createHash } from 'node:crypto';
import type { CollectorEvent, Config, Observation, StopReason, Store } from './contracts.js';
import type { DomSnapshot } from './dom.js';
import { displayedSales, extraBadge, normalizeCard, productIdentity } from './parsing.js';
import type { StructuredItem } from './parsing.js';
import type { CollectorDiagnostics } from './collector-diagnostics.js';
import type { ListingCursor, StrictResult } from './extension-protocol.js';

export interface CapturedPage extends DomSnapshot {
  facts: Map<string, StructuredItem>;
  capturedAt: string;
  resolvedShop: string | null;
  screenshot: string | null;
  renderComplete: boolean;
  diagnostics?: CollectorDiagnostics;
}
export class CaptureError extends Error {
  constructor(public readonly reason: StopReason, message: string, public readonly retryable = false) { super(message); }
}
export interface PageAdapter {
  load(store: Store, pageIndex: number, timeoutMs: number): Promise<CapturedPage>;
  loadChunk?(store: Store, pageIndex: number, allowance: number, cursor: ListingCursor | null, timeoutMs: number): Promise<StrictResult>;
  hasChunkSupport?(): boolean;
  now(): number;
  delay(ms: number): Promise<void>;
  failureEvidence(store: Store): Promise<string | null>;
}
/** One instance is shared by every store in a Worker round. No browser request is made while waiting. */
export class NavigationPacer {
  private lastCompletedAt: number | null = null;
  constructor(private readonly gapMs: number) {
    if (!Number.isInteger(gapMs) || gapMs < 0) throw new Error('Invalid navigation gap');
  }
  async wait(adapter: Pick<PageAdapter, 'now' | 'delay'>): Promise<void> {
    if (this.lastCompletedAt === null) return;
    const remaining = this.lastCompletedAt + this.gapMs - adapter.now();
    if (remaining > 0) await adapter.delay(remaining);
  }
  completed(at: number): void { this.lastCompletedAt = at; }
}
/** A separate, auditable cooldown between stores. It never changes page pacing inside a store. */
export class InterStorePacer {
  private hasCompletedStore = false;
  constructor(private readonly gapMs: number) {
    if (!Number.isInteger(gapMs) || gapMs < 0) throw new Error('Invalid inter-store cooldown');
  }
  async waitBeforeNext(adapter: Pick<PageAdapter, 'delay'>): Promise<void> {
    if (this.hasCompletedStore && this.gapMs > 0) await adapter.delay(this.gapMs);
  }
  completedStore(): void { this.hasCompletedStore = true; }
}
export function pageUrl(store: Store, pageIndex: number): string {
  const url = new URL(store.url);
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/$/, '');
  url.searchParams.set('page', String(pageIndex));
  url.searchParams.set('sortBy', 'ctime');
  url.searchParams.set('tab', '0');
  return url.toString();
}

export async function collectStore(store: Store, config: Config, adapter: PageAdapter, emit: (event: CollectorEvent) => Promise<void>, pacer?: NavigationPacer): Promise<boolean> {
  const started = adapter.now();
  const deadline = started + config.storeBudgetMs;
  const iso = () => new Date(adapter.now()).toISOString();
  await emit({ type: 'store-start', storeKey: store.key, at: iso() });
  const products = new Map<string, Observation>();
  const pagesSeen = new Set<string>();
  let pages = 0;
  let retries = 0;
  let reason: StopReason = 'page-budget';
  let detail = '';
  let screenshot: string | null = null;
  let allSorted = true;

  const loadChunk = adapter.loadChunk?.bind(adapter);
  const useChunks = typeof loadChunk === 'function'
    && (typeof adapter.hasChunkSupport !== 'function' || adapter.hasChunkSupport());

  if (useChunks && loadChunk) {
    for (let index = 0; index < config.maxPages; index++) {
      let cursor: ListingCursor | null = null;
      let pageStartedAt: string | null = null;
      let pageCapturedAt: string | null = null;
      let pageCardsCount = 0;
      let pageRoundedCards = 0;
      let pageSortConfirmed = true;
      let captureExtent: NonNullable<Extract<CollectorEvent, { type: 'page' }>['captureExtent']> = 'partial';
      const chunkReads: NonNullable<Extract<CollectorEvent, { type: 'page' }>['chunkReads']> = [];
      const pageIdentities: Array<{ shopId: string; itemId: string }> = [];
      const pageObservations: Observation[] = [];
      let pageEmpty = false;
      let pageDone = false;

      while (!pageDone) {
        const remaining = store.limit - products.size;
        if (remaining <= 0) {
          reason = 'limit-reached';
          break;
        }
        const allowance = Math.min(30, remaining);

        let chunk: StrictResult | undefined;
        for (;;) {
          if (deadline - adapter.now() <= 0) { reason = 'time-budget'; break; }
          if (pacer) await pacer.wait(adapter);
          const remainingTime = deadline - adapter.now();
          if (remainingTime <= 0) { reason = 'time-budget'; break; }
          try {
            pageStartedAt ??= iso();
            chunk = await loadChunk(store, index, allowance, cursor, Math.min(config.pageTimeoutMs, remainingTime));
            pacer?.completed(adapter.now());
            break;
          } catch (error) {
            pacer?.completed(adapter.now());
            if (!(error instanceof CaptureError)) throw error;
            reason = error.reason;
            detail = error.message.slice(0, 2000);
            if (['setup-required', 'login-required', 'captcha-required', 'access-denied'].includes(error.reason) || !error.retryable || retries >= 2) break;
            const wait = [30000, 120000][retries++]!;
            if (adapter.now() + wait >= deadline) { reason = 'time-budget'; break; }
            await adapter.delay(wait);
          }
        }
        if (!chunk) break;

        const readProof = {
          requestId: chunk.requestId,
          allowance: chunk.allowance,
          cardCount: chunk.cards.length,
          acceptedCount: 0,
          cursorInOffset: chunk.cursor.in?.cardOffset ?? null,
          cursorOutOffset: chunk.cursor.out?.cardOffset ?? null,
          hasMoreOnPage: chunk.extent.hasMoreOnPage,
          pageExhausted: chunk.extent.pageExhausted,
          catalogEnd: chunk.extent.catalogEnd,
          empty: chunk.extent.empty,
        };
        chunkReads.push(readProof);

        if (chunk.diagnostics) {
          await emit({ type: 'diagnostic', storeKey: store.key, at: chunk.capturedAt, pageIndex: index, diagnostics: chunk.diagnostics });
        }
        if (chunk.access) {
          reason = chunk.access;
          const location = new URL(chunk.observedContext.url);
          detail = `Access guard reported ${reason} at ${location.origin}${location.pathname}`.slice(0, 2000);
          break;
        }

        if (chunk.error && chunk.error !== 'none') {
          if (chunk.error === 'wrong-shop') reason = 'identity-mismatch';
          else if (chunk.error === 'sort-unverified') reason = 'sort-unverified';
          else if (chunk.error === 'access-denied') reason = 'access-denied';
          else if (chunk.error === 'deadline-exhausted') reason = 'time-budget';
          else reason = 'dom-changed';
          detail = `Chunk reader reported error: ${chunk.error}`;
          break;
        }

        if (chunk.cards.length > allowance) {
          reason = 'dom-changed';
          detail = `Chunk cards count (${chunk.cards.length}) exceeds allowance (${allowance})`;
          break;
        }
        if (chunk.allowance !== allowance) {
          reason = 'dom-changed';
          detail = `Chunk allowance (${chunk.allowance}) does not match requested allowance (${allowance})`;
          break;
        }

        if (cursor === null) {
          if (chunk.cursor.in !== null) {
            reason = 'dom-changed';
            detail = 'Initial chunk cursor.in must be null';
            break;
          }
        } else {
          if (!chunk.cursor.in
            || chunk.cursor.in.pageIndex !== cursor.pageIndex
            || chunk.cursor.in.cardOffset !== cursor.cardOffset
            || chunk.cursor.in.lastItemId !== cursor.lastItemId) {
            reason = 'dom-changed';
            detail = 'Discontinuous or stale cursor.in received';
            break;
          }
        }

        if (!chunk.access) {
          if (chunk.observedContext.pageIndex !== index) {
            reason = 'dom-changed';
            detail = `Observed page (${chunk.observedContext.pageIndex}) does not match requested page (${index})`;
            break;
          }
          if (store.shopId && chunk.observedContext.shop.shopId && chunk.observedContext.shop.shopId !== store.shopId) {
            reason = 'identity-mismatch';
            detail = 'Observed shopId does not match configured store';
            break;
          }
          if (chunk.observedContext.shopTab !== 'all-products') {
            reason = 'dom-changed';
            detail = `Observed shopTab (${chunk.observedContext.shopTab}) is not all-products`;
            break;
          }
          if (!chunk.observedContext.sortConfirmed) {
            reason = 'sort-unverified';
            detail = 'Observed sort is not confirmed Latest';
            break;
          }
          if (!chunk.observedContext.listingFound) {
            reason = 'dom-changed';
            detail = 'Observed listing root was not found';
            break;
          }
          if (chunk.extent.empty && (!chunk.extent.catalogEnd || chunk.extent.hasMoreOnPage || chunk.cards.length > 0)) {
            reason = 'dom-changed';
            detail = 'Empty result lacks a valid exhausted-listing proof';
            break;
          }
        }

        if (adapter.now() > deadline) { reason = 'time-budget'; break; }

        pageCapturedAt ??= chunk.capturedAt;
        pageSortConfirmed &&= chunk.observedContext.sortConfirmed;
        allSorted &&= chunk.observedContext.sortConfirmed;
        pageCardsCount += chunk.cards.length;
        pageRoundedCards += chunk.cards.filter(c => displayedSales(c.text).precision === 'rounded').length;

        let identityMismatch = false;
        for (const card of chunk.cards) {
          const id = productIdentity(card.href);
          if (!id) continue;
          const expectedShop = store.shopId ?? chunk.observedContext.shop.shopId;
          if (expectedShop && id.shopId !== expectedShop) {
            reason = 'identity-mismatch';
            detail = 'Unexpected shop identity inside the store product grid';
            identityMismatch = true;
            break;
          }
          pageIdentities.push(id);
          const key = `${id.shopId}:${id.itemId}`;
          if (products.has(key) || !extraBadge(card)) continue;
          const observation = normalizeCard(card, store, chunk.capturedAt, index, undefined, chunk.observedContext.shop.shopId);
          if (!observation) continue;
          products.set(key, observation);
          pageObservations.push(observation);
          readProof.acceptedCount++;
          if (products.size >= store.limit) break;
        }
        if (identityMismatch) break;

        if (chunk.extent.empty && chunk.cards.length === 0) {
          pageEmpty = true;
          reason = 'end-of-results';
          captureExtent = 'catalog-end';
          pageDone = true;
          break;
        }

        if (products.size >= store.limit) {
          reason = 'limit-reached';
          captureExtent = 'target-boundary';
          pageDone = true;
          break;
        }

        if (chunk.extent.catalogEnd) {
          reason = 'end-of-results';
          captureExtent = 'catalog-end';
          pageDone = true;
          break;
        }

        if (chunk.extent.pageExhausted || !chunk.extent.hasMoreOnPage) {
          captureExtent = 'page-exhausted';
          pageDone = true;
          break;
        }

        if (!chunk.cursor.out) {
          reason = 'dom-changed';
          detail = 'Extension reported hasMoreOnPage but gave no out cursor';
          break;
        }
        cursor = chunk.cursor.out;
      }

      if (['setup-required', 'login-required', 'captcha-required', 'access-denied', 'time-budget', 'identity-mismatch'].includes(reason) && pageCardsCount === 0) {
        break;
      }

      if (pageCardsCount === 0 && !pageEmpty) {
        if (!detail && !['setup-required', 'login-required', 'captcha-required', 'access-denied', 'time-budget'].includes(reason)) {
          reason = 'dom-changed';
        }
        break;
      }

      if (pageCapturedAt) {
        if (pageCardsCount > 0 && pageIdentities.length === 0) {
          reason = 'dom-changed';
          detail = 'Product cards have no valid Shopee identity';
          break;
        }
        const fingerprint = createHash('sha256').update(pageIdentities.map(id => `${id.shopId}:${id.itemId}`).sort().join('|')).digest('hex');
        if (pageIdentities.length > 0 && pagesSeen.has(fingerprint)) {
          reason = 'repeated-page';
          break;
        }
        if (pageIdentities.length > 0) pagesSeen.add(fingerprint);
        pages++;
        await emit({
          type: 'page', storeKey: store.key, at: pageCapturedAt,
          startedAt: pageStartedAt ?? pageCapturedAt, finishedAt: iso(), pageIndex: index,
          cardCount: pageCardsCount, fingerprint, sortConfirmed: pageSortConfirmed, observations: pageObservations,
          roundedCards: pageRoundedCards,
          captureExtent, chunkReads,
          screenshot,
        });
      }

      if (products.size >= store.limit) { reason = 'limit-reached'; break; }
      if (['setup-required', 'login-required', 'captcha-required', 'access-denied', 'repeated-page', 'identity-mismatch', 'dom-changed', 'time-budget', 'sort-unverified'].includes(reason)) {
        break;
      }
      if (pages >= 5 && products.size === 0) {
        reason = 'no-extra-comm';
        detail = 'No ExtraComm products found in first 5 pages';
        break;
      }
      if (reason === 'end-of-results') {
        break;
      }
      reason = 'page-budget';
    }
  } else {
    for (let index = 0; index < config.maxPages; index++) {
      let page: CapturedPage | undefined;
      let pageStartedAt: string | null = null;
      for (;;) {
        if (deadline - adapter.now() <= 0) { reason = 'time-budget'; break; }
        if (pacer) await pacer.wait(adapter);
        const remaining = deadline - adapter.now();
        if (remaining <= 0) { reason = 'time-budget'; break; }
        try {
          pageStartedAt ??= iso();
          page = await adapter.load(store, index, Math.min(config.pageTimeoutMs, remaining));
          pacer?.completed(adapter.now());
          break;
        } catch (error) {
          pacer?.completed(adapter.now());
          if (!(error instanceof CaptureError)) throw error;
          reason = error.reason;
          detail = error.message.slice(0, 2000);
          if (['setup-required', 'login-required', 'captcha-required', 'access-denied'].includes(error.reason) || !error.retryable || retries >= 2) break;
          const wait = [30000, 120000][retries++]!;
          if (adapter.now() + wait >= deadline) { reason = 'time-budget'; break; }
          await adapter.delay(wait);
        }
      }
      if (!page) break;
      if (page.diagnostics) await emit({ type: 'diagnostic', storeKey: store.key, at: page.capturedAt,
        pageIndex: index, diagnostics: page.diagnostics });
      screenshot = page.screenshot;
      if (page.access) {
        reason = page.access;
        const location = new URL(page.url);
        detail = `Access guard reported ${reason} at ${location.origin}${location.pathname}`.slice(0, 2000);
        break;
      }
      if (adapter.now() > deadline) { reason = 'time-budget'; break; }
      allSorted &&= page.sortConfirmed;
      const identities = page.cards.map(c => productIdentity(c.href)).filter(id => id !== null);
      const expectedShop = store.shopId ?? page.resolvedShop;
      if (expectedShop && identities.some(id => id.shopId !== expectedShop)) {
        reason = 'identity-mismatch'; detail = 'Unexpected shop identity inside the store product grid'; break;
      }
      const fingerprint = createHash('sha256').update(identities.map(id => `${id.shopId}:${id.itemId}`).sort().join('|')).digest('hex');
      if (!page.cards.length) { reason = page.empty ? 'end-of-results' : 'dom-changed'; break; }
      if (!identities.length) { reason = 'dom-changed'; detail = 'Product cards have no valid Shopee identity'; break; }
      if (pagesSeen.has(fingerprint)) { reason = 'repeated-page'; break; }
      pagesSeen.add(fingerprint);
      pages++;
      const observations: Observation[] = [];
      for (const card of page.cards) {
        const id = productIdentity(card.href);
        const key = id ? `${id.shopId}:${id.itemId}` : '';
        if (products.has(key) || !extraBadge(card)) continue;
        const observation = normalizeCard(card, store, page.capturedAt, index, page.facts.get(key), page.resolvedShop);
        if (!observation) continue;
        products.set(key, observation);
        observations.push(observation);
        if (products.size >= store.limit) break;
      }
      await emit({
        type: 'page', storeKey: store.key, at: page.capturedAt,
        startedAt: pageStartedAt ?? page.capturedAt, finishedAt: iso(), pageIndex: index,
        cardCount: page.cards.length, fingerprint, sortConfirmed: page.sortConfirmed, observations,
        roundedCards: page.cards.filter(c => displayedSales(c.text).precision === 'rounded').length,
        captureExtent: 'unverified', chunkReads: [],
        screenshot,
      });
      if (!page.renderComplete) { reason = 'dom-changed'; detail = 'Page did not finish rendering within its time budget'; break; }
      if (products.size >= store.limit) { reason = 'limit-reached'; break; }
      if (pages >= 5 && products.size === 0) {
        reason = 'no-extra-comm';
        detail = 'No ExtraComm products found in first 5 pages';
        break;
      }
      if (page.endEvidence) { reason = 'end-of-results'; break; }
      reason = 'page-budget';
    }
  }

  const complete = (reason === 'limit-reached' || reason === 'end-of-results') && allSorted;
  if ((reason === 'limit-reached' || reason === 'end-of-results') && !allSorted) {
    reason = 'sort-unverified';
    detail = 'Newest-first ordering was not confirmed in the page or request';
  }
  const paused = ['setup-required', 'login-required', 'captcha-required', 'access-denied'].includes(reason);
  const status = paused ? 'paused' : complete ? 'complete' : products.size ? 'partial' : 'failed';
  if (status !== 'complete') screenshot = await adapter.failureEvidence(store).catch(() => null) ?? screenshot;

  const runComplete = complete;
  const targetMet: boolean = runComplete && reason === 'limit-reached';
  const catalogExhausted: boolean | 'unknown' = (runComplete && reason === 'end-of-results') ? true : 'unknown';

  await emit({
    type: 'store-end', storeKey: store.key, at: iso(),
    status, reason, count: products.size, pages, detail, screenshot,
    targetMet, catalogExhausted, runComplete,
  });
  return paused;
}
