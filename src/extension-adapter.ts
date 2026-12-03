import type { Store } from './contracts.js';
import { CaptureError, pageUrl } from './scanner.js';
import type { CapturedPage, PageAdapter } from './scanner.js';
import type { ExtensionTransport } from './extension-transport.js';
import type { ExtensionResult, ListingCursor, StrictResult } from './extension-protocol.js';
import { productIdentity } from './parsing.js';

export interface ChunkTransport {
  request(storeKey: string, pageIndex: number, url: string, timeoutMs: number): Promise<ExtensionResult>;
  requestChunk?(store: Store, pageIndex: number, allowance: number, cursor: ListingCursor | null, timeoutMs: number): Promise<StrictResult>;
}

/** The extension supplies only a bounded DOM/React snapshot; it has no response-fact permission. */
export class ExtensionAdapter implements PageAdapter {
  constructor(
    private readonly transport: ChunkTransport,
    private readonly candidateMode = false,
  ) {}

  hasChunkSupport(): boolean {
    return this.candidateMode && typeof this.transport.requestChunk === 'function';
  }

  now(): number { return Date.now(); }
  delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }
  failureEvidence(_store: Store): Promise<null> { return Promise.resolve(null); }

  async load(store: Store, pageIndex: number, timeoutMs: number): Promise<CapturedPage> {
    let result: ExtensionResult;
    try { result = await this.transport.request(store.key, pageIndex, pageUrl(store, pageIndex), timeoutMs); }
    catch (error) {
      throw new CaptureError('navigation-failed', error instanceof Error ? error.message.slice(0, 2000) : 'Extension request failed');
    }

    if (result.version === 2) {
      return this.validateStrictAsPage(store, pageIndex, result);
    }

    const snapshot = result.snapshot;
    const location = new URL(snapshot.url);
    const expected = new URL(store.url);
    if (!snapshot.access && (location.origin !== expected.origin || location.pathname.replace(/\/$/, '') !== expected.pathname.replace(/\/$/, ''))) {
      throw new CaptureError('identity-mismatch', 'Extension returned a different store route');
    }
    if (store.shopId && snapshot.cards.some(card => productIdentity(card.href)?.shopId !== store.shopId)) {
      throw new CaptureError('identity-mismatch', 'Extension returned a different shop identity');
    }
    return {
      ...snapshot, facts: new Map(), capturedAt: result.capturedAt,
      ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
      resolvedShop: null, screenshot: null, renderComplete: result.renderComplete,
    };
  }

  async loadChunk(
    store: Store,
    pageIndex: number,
    allowance: number,
    cursor: ListingCursor | null,
    timeoutMs: number,
  ): Promise<StrictResult> {
    let result: ExtensionResult;
    try {
      result = typeof this.transport.requestChunk === 'function'
        ? await this.transport.requestChunk(store, pageIndex, allowance, cursor, timeoutMs)
        : await this.transport.request(store.key, pageIndex, pageUrl(store, pageIndex), timeoutMs);
    } catch (error) {
      if (error instanceof CaptureError) throw error;
      throw new CaptureError('navigation-failed', error instanceof Error ? error.message.slice(0, 2000) : 'Extension chunk request failed');
    }

    if (result.version !== 2) {
      throw new CaptureError('dom-changed', 'Legacy payload cannot be elevated to strict proof');
    }

    return this.validateStrictResult(store, pageIndex, result, true);
  }

  validateStrictResult(store: Store, pageIndex: number, result: StrictResult, allowFailure = false): StrictResult {
    const failure = Boolean(result.error && result.error !== 'none' && !(result.access && result.error === 'access-denied'));
    if (failure && !allowFailure) {
      const reason = result.error === 'wrong-shop' ? 'identity-mismatch'
        : result.error === 'sort-unverified' ? 'sort-unverified'
        : result.error === 'access-denied' ? 'access-denied'
        : result.error === 'deadline-exhausted' ? 'time-budget'
        : 'dom-changed';
      throw new CaptureError(reason, `Chunk reader reported error: ${result.error}`);
    }

    if (result.requestedShop.key !== store.key) {
      throw new CaptureError('identity-mismatch', 'Requested shop key does not match store');
    }

    const location = new URL(result.observedContext.url);
    const expected = new URL(store.url);
    const numericAlias=expected.pathname.replace(/\/$/,'')===`/shop/${store.shopId}`&&store.shopId===result.observedContext.shop.shopId
      && /^\/[\w.-]+\/?$/.test(location.pathname)&&!/^\/(buyer|product|search|verify|login|captcha)\/?$/.test(location.pathname)
      && result.observedContext.listingFound&&result.observedContext.sortConfirmed;
    if (!result.access && (location.origin !== expected.origin || !numericAlias&&location.pathname.replace(/\/$/, '') !== expected.pathname.replace(/\/$/, ''))) {
      throw new CaptureError('identity-mismatch', 'Extension returned a different store route');
    }

    if (store.shopId) {
      if (result.observedContext.shop.shopId && result.observedContext.shop.shopId !== store.shopId) {
        throw new CaptureError('identity-mismatch', 'Observed shopId does not match configured shop');
      }
      if (result.cards.some(card => productIdentity(card.href)?.shopId !== store.shopId)) {
        throw new CaptureError('identity-mismatch', 'Card shopId does not match configured shop');
      }
    }

    if (!result.access && !failure) {
      if (result.observedContext.pageIndex !== pageIndex) {
        throw new CaptureError('dom-changed', `Observed page index (${result.observedContext.pageIndex}) does not match requested page (${pageIndex})`);
      }
      if (!result.observedContext.sortConfirmed && !result.extent.empty) {
        throw new CaptureError('sort-unverified', 'Observed sort is not confirmed Latest');
      }
      if (!result.observedContext.listingFound && !result.extent.empty) {
        throw new CaptureError('dom-changed', 'Listing root was not found');
      }
    }

    if (result.cursor.in && result.cursor.in.pageIndex !== pageIndex) {
      throw new CaptureError('dom-changed', 'Stale cursor: cursor pageIndex does not match requested page');
    }

    if (result.cards.length > result.allowance) {
      throw new CaptureError('dom-changed', `Card count (${result.cards.length}) exceeds allowance (${result.allowance})`);
    }

    if (result.extent.catalogEnd && !result.extent.empty && result.extent.hasMoreOnPage) {
      throw new CaptureError('dom-changed', 'Unproven completion: catalogEnd claimed while page has more cards');
    }

    if (result.extent.pageExhausted && result.extent.hasMoreOnPage) {
      throw new CaptureError('dom-changed', 'Unproven completion: pageExhausted claimed while page has more cards');
    }

    return result;
  }

  private validateStrictAsPage(store: Store, pageIndex: number, result: StrictResult): CapturedPage {
    const validated = this.validateStrictResult(store, pageIndex, result);
    return {
      cards: validated.cards,
      access: validated.access,
      empty: validated.extent.empty,
      endEvidence: validated.extent.catalogEnd || (validated.extent.pageExhausted && !validated.extent.hasMoreOnPage),
      sortConfirmed: validated.observedContext.sortConfirmed,
      shopTab: validated.observedContext.shopTab,
      url: validated.observedContext.url,
      facts: new Map(),
      capturedAt: validated.capturedAt,
      ...(validated.diagnostics ? { diagnostics: validated.diagnostics } : {}),
      resolvedShop: validated.observedContext.shop.shopId,
      screenshot: null,
      renderComplete: validated.extent.pageExhausted || validated.extent.catalogEnd || Boolean(validated.access),
    };
  }
}
