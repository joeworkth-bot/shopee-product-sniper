import type { RawCard } from './parsing.js';

export interface ListingState {
  access: 'setup-required' | 'login-required' | 'captcha-required' | 'access-denied' | null;
  url: string;
  shopTab: 'home' | 'all-products' | 'unknown' | 'not-shop';
  sortConfirmed: boolean;
  listingFound: boolean;
  listingAmbiguous: boolean;
  observedPageIndex: number;
  observedCardCount: number;
  empty: boolean;
  endEvidence: boolean;
  hasNext: boolean;
  nextDisabled: boolean;
}

export interface ListingCursor {
  pageIndex: number;
  cardOffset: number;
  lastItemId?: string;
  pageFingerprint?: string;
}

export interface ReadChunkOptions {
  allowance: number;
  cursor?: ListingCursor | null;
  detailedReadSpy?: (itemId: string, cardIndex: number) => void;
}

export interface ReadChunkResult {
  status: 'ok' | 'missing-listing' | 'ambiguous-listing' | 'stale-cursor' | 'reordered-cards' | 'access-denied';
  error: string | null;
  observedContext: {
    shopTab: 'home' | 'all-products' | 'unknown' | 'not-shop';
    sortConfirmed: boolean;
    listingFound: boolean;
    pageIndex: number;
    url: string;
  };
  cards: RawCard[];
  cursor: {
    in: ListingCursor | null;
    out: ListingCursor | null;
  };
  allowance: number;
  extractedCount: number;
  extent: {
    hasMoreOnPage: boolean;
    pageExhausted: boolean;
    catalogEnd: boolean;
    empty: boolean;
  };
  access: 'setup-required' | 'login-required' | 'captcha-required' | 'access-denied' | null;
  observedAt: string;
  capturedAt: string;
}

/** Lightweight page state check. Runs in page context. Keeps reads cheap: NO full card/fiber/date reads. */
export function readListingState(): ListingState {
  const text = document.body?.innerText ?? '';
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };

  let access: ListingState['access'] = null;
  if (/เลือกภาษา|select (?:your )?language/i.test(text) && /English/.test(text) && /ไทย/.test(text)) access = 'setup-required';
  else if (/\/verify\/traffic\/error(?:[/?#]|$)/i.test(location.href)) access = 'access-denied';
  else if (/\/(?:verify|captcha)(?:[/?#]|$)/i.test(location.href)
    || [...document.querySelectorAll('iframe[src*="captcha"]')].some(visible)
    || /verify you are human|ยืนยันว่าคุณเป็นมนุษย์/i.test(text)) access = 'captcha-required';
  else if (/\/(?:buyer\/)?login(?:[/?#]|$)/i.test(location.href)
    || [...document.querySelectorAll('input[type="password"]')].some(visible)) access = 'login-required';
  else if (/access denied|request blocked|การเข้าถึงถูกปฏิเสธ/i.test(text)) access = 'access-denied';

  const tabElements = [...document.querySelectorAll('a,button,[role="tab"],[role="button"],li,div,span')]
    .filter(el => visible(el) && /^(หน้าแรก|สินค้าทั้งหมด|home|all products)$/i.test((el.textContent ?? '').trim()));
  const activeTab = (label: RegExp) => tabElements.some(el => {
    if (!label.test((el.textContent ?? '').trim())) return false;
    let current: Element | null = el;
    for (let depth = 0; current && depth < 3; depth++, current = current.parentElement) {
      const attrs = ['aria-current', 'aria-selected', 'aria-pressed', 'data-active', 'data-state'];
      if (attrs.some(name => {
        const value = current!.getAttribute(name)?.trim().toLowerCase();
        return name === 'data-state' ? value === 'active' || value === 'selected'
          : value === 'true' || (name === 'aria-current' && Boolean(value) && value !== 'false' && value !== 'none');
      })) return true;
      if (/(^|[-_\s])(active|selected|current|on)([-_\s]|$)/i.test(current.getAttribute('class') ?? '')) return true;
      if (/^(?:rgb\(238,\s*77,\s*45\)|rgb\(255,\s*87,\s*34\)|#ee4d2d|#ff5722)$/i.test(getComputedStyle(current).color)) return true;
    }
    return false;
  });
  const hasHome = tabElements.some(el => /^(หน้าแรก|home)$/i.test((el.textContent ?? '').trim()));
  const hasProducts = tabElements.some(el => /^(สินค้าทั้งหมด|all products)$/i.test((el.textContent ?? '').trim()));
  const homeActive = activeTab(/^(หน้าแรก|home)$/i);
  const productsActive = activeTab(/^(สินค้าทั้งหมด|all products)$/i);
  const rawShopTab: ListingState['shopTab'] = !hasHome && !hasProducts ? 'not-shop'
    : homeActive === productsActive ? 'unknown' : (productsActive ? 'all-products' : 'home');

  if (access) {
    return {
      access, url: location.href, shopTab: rawShopTab, sortConfirmed: false, listingFound: false, listingAmbiguous: false,
      observedPageIndex: 0, observedCardCount: 0, empty: false, endEvidence: false, hasNext: false, nextDisabled: false,
    };
  }

  const excluded = '.shop-decoration,.image-carousel,[class*="shop-decoration"],[class*="carousel"],[class*="recommend"],section[aria-label*="recommend" i],.st-recommendations,#recommendations';
  // The current storefront keeps sort and pagination beside the grid in this container.
    const containers = [...document.querySelectorAll('.shop-page-product,.shop-all-product-view')]
      .filter(el => visible(el) && !el.closest(excluded));
    const productListings = containers.filter(el => !containers.some(other => other !== el && el.contains(other)));
  const grids = [...document.querySelectorAll('.shop-search-result-view')].filter(el => !el.closest(excluded) && visible(el));
  let listingRoot: Element | null = null;
  let listingAmbiguous = false;

  if (productListings.length > 1 || grids.length > 1
      || (productListings.length === 1 && grids.length === 1 && !productListings[0]!.contains(grids[0]!))) {
    listingAmbiguous = true;
  } else if (productListings.length === 1 && grids.length <= 1) {
    listingRoot = productListings[0]!;
  } else if (grids.length === 1) {
    listingRoot = grids[0]!;
  }

  const listingFound = Boolean(listingRoot && !listingAmbiguous);
  const findSort = (scope: ParentNode) => [...scope.querySelectorAll('.shopee-sort-by-options__option--selected,[aria-pressed="true"],[aria-selected="true"]')]
    .some(el => visible(el) && !el.closest(excluded) && /^(ล่าสุด|ใหม่ล่าสุด|latest|newest)$/i.test((el.textContent ?? '').trim()));
  const selectedSort = Boolean(listingRoot && findSort(listingRoot));

  let observedPageIndex = 0;
  let hasNext = false;
  let nextDisabled = false;

  if (listingRoot) {
    const activePageButton = [...listingRoot.querySelectorAll('button.shopee-button-solid--primary,[aria-current="page"],.shopee-button--active,[data-active="true"]')]
      .find(el => visible(el) && /^\d+$/.test((el.textContent ?? '').trim()));
    if (activePageButton) {
      observedPageIndex = Math.max(0, parseInt(activePageButton.textContent!.trim(), 10) - 1);
    } else {
      const miniCurrent = listingRoot.querySelector('.shopee-mini-page-controller__current');
      if (miniCurrent && visible(miniCurrent) && /^\d+$/.test(miniCurrent.textContent?.trim() ?? '')) {
        observedPageIndex = Math.max(0, parseInt(miniCurrent.textContent!.trim(), 10) - 1);
      } else {
        const urlPage = new URL(location.href).searchParams.get('page');
        if (urlPage && /^\d+$/.test(urlPage)) observedPageIndex = parseInt(urlPage, 10);
      }
    }

    const nextBtn = [...listingRoot.querySelectorAll('.shopee-mini-page-controller__next-btn,.shopee-icon-button--right,button[aria-label="Next"],button[aria-label="หน้าถัดไป"],.shopee-page-controller__next-btn')]
      .find(el => visible(el) && !el.closest(excluded));
    if (nextBtn) {
      nextDisabled = nextBtn.hasAttribute('disabled') || nextBtn.getAttribute('aria-disabled') === 'true' || /(?:--disabled|is-disabled)/.test(nextBtn.className);
      hasNext = !nextDisabled;
    }
  }

  const route = new URL(location.href);
  const routeEntries = [...route.searchParams];
  const routePage = route.searchParams.get('page');
  const canonicalQuery = route.hash === '' && routeEntries.length === 3
    && route.searchParams.get('sortBy') === 'ctime' && route.searchParams.get('tab') === '0'
    && routePage !== null && /^\d{1,2}$/.test(routePage) && Number(routePage) === observedPageIndex;
  const shopTab: ListingState['shopTab'] = rawShopTab === 'all-products'
    || (canonicalQuery && listingFound && !listingAmbiguous && selectedSort) ? 'all-products' : rawShopTab;

  const cardElements = listingRoot ? [...listingRoot.querySelectorAll('.shop-search-result-view__item,[data-sqe="item"],div[role="group"][aria-label^="Product card"]')]
    .filter(el => !el.closest(excluded) && visible(el)) : [];
  const uniqueCardElements = cardElements.filter(el => !cardElements.some(other => other !== el && other.contains(el)));
  const observedCardCount = uniqueCardElements.length;

  const empty = listingFound && observedCardCount === 0 && Boolean(listingRoot && (
    [...listingRoot.querySelectorAll('.shopee-search-empty-result-section,[data-sqe="no-match"],.empty-result')].some(visible)
    || /(?:^|\n)(?:ไม่พบสินค้า|ไม่พบผลการค้นหา|ไม่มีสินค้า|no products found|no results found)\s*(?:\n|$)/im.test(listingRoot.textContent ?? '')
  ));
  const endEvidence = empty || (listingFound && nextDisabled && observedCardCount > 0);

  return {
    access, url: location.href, shopTab, sortConfirmed: selectedSort, listingFound, listingAmbiguous,
    observedPageIndex, observedCardCount, empty, endEvidence, hasNext, nextDisabled,
  };
}

/** Detailed card chunk reader. Runs in page context. Bounded strictly by allowance. Completely self-contained. */
export async function readListingChunk(options: ReadChunkOptions): Promise<ReadChunkResult> {
  const observedAt = new Date().toISOString();
  const text = document.body?.innerText ?? '';
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };

  let access: ListingState['access'] = null;
  if (/เลือกภาษา|select (?:your )?language/i.test(text) && /English/.test(text) && /ไทย/.test(text)) access = 'setup-required';
  else if (/\/verify\/traffic\/error(?:[/?#]|$)/i.test(location.href)) access = 'access-denied';
  else if (/\/(?:verify|captcha)(?:[/?#]|$)/i.test(location.href)
    || [...document.querySelectorAll('iframe[src*="captcha"]')].some(visible)
    || /verify you are human|ยืนยันว่าคุณเป็นมนุษย์/i.test(text)) access = 'captcha-required';
  else if (/\/(?:buyer\/)?login(?:[/?#]|$)/i.test(location.href)
    || [...document.querySelectorAll('input[type="password"]')].some(visible)) access = 'login-required';
  else if (/access denied|request blocked|การเข้าถึงถูกปฏิเสธ/i.test(text)) access = 'access-denied';

  const tabElements = [...document.querySelectorAll('a,button,[role="tab"],[role="button"],li,div,span')]
    .filter(el => visible(el) && /^(หน้าแรก|สินค้าทั้งหมด|home|all products)$/i.test((el.textContent ?? '').trim()));
  const activeTab = (label: RegExp) => tabElements.some(el => {
    if (!label.test((el.textContent ?? '').trim())) return false;
    let current: Element | null = el;
    for (let depth = 0; current && depth < 3; depth++, current = current.parentElement) {
      const attrs = ['aria-current', 'aria-selected', 'aria-pressed', 'data-active', 'data-state'];
      if (attrs.some(name => {
        const value = current!.getAttribute(name)?.trim().toLowerCase();
        return name === 'data-state' ? value === 'active' || value === 'selected'
          : value === 'true' || (name === 'aria-current' && Boolean(value) && value !== 'false' && value !== 'none');
      })) return true;
      if (/(^|[-_\s])(active|selected|current|on)([-_\s]|$)/i.test(current.getAttribute('class') ?? '')) return true;
      if (/^(?:rgb\(238,\s*77,\s*45\)|rgb\(255,\s*87,\s*34\)|#ee4d2d|#ff5722)$/i.test(getComputedStyle(current).color)) return true;
    }
    return false;
  });
  const hasHome = tabElements.some(el => /^(หน้าแรก|home)$/i.test((el.textContent ?? '').trim()));
  const hasProducts = tabElements.some(el => /^(สินค้าทั้งหมด|all products)$/i.test((el.textContent ?? '').trim()));
  const homeActive = activeTab(/^(หน้าแรก|home)$/i);
  const productsActive = activeTab(/^(สินค้าทั้งหมด|all products)$/i);
  const rawShopTab: ListingState['shopTab'] = !hasHome && !hasProducts ? 'not-shop'
    : homeActive === productsActive ? 'unknown' : (productsActive ? 'all-products' : 'home');

  const excluded = '.shop-decoration,.image-carousel,[class*="shop-decoration"],[class*="carousel"],[class*="recommend"],section[aria-label*="recommend" i],.st-recommendations,#recommendations';
  let listingRoot: Element | null = null;
  let listingAmbiguous = false;

  if (!access) {
    // The current storefront keeps sort and pagination beside the grid in this container.
    const containers = [...document.querySelectorAll('.shop-page-product,.shop-all-product-view')]
      .filter(el => visible(el) && !el.closest(excluded));
    const productListings = containers.filter(el => !containers.some(other => other !== el && el.contains(other)));
    const grids = [...document.querySelectorAll('.shop-search-result-view')].filter(el => !el.closest(excluded) && visible(el));
    if (productListings.length > 1 || grids.length > 1
      || (productListings.length === 1 && grids.length === 1 && !productListings[0]!.contains(grids[0]!))) {
      listingAmbiguous = true;
    } else if (productListings.length === 1 && grids.length <= 1) {
      listingRoot = productListings[0]!;
    } else if (grids.length === 1) {
      listingRoot = grids[0]!;
    }
  }

  const listingFound = Boolean(listingRoot && !listingAmbiguous);
  const findSort = (scope: ParentNode) => [...scope.querySelectorAll('.shopee-sort-by-options__option--selected,[aria-pressed="true"],[aria-selected="true"]')]
    .some(el => visible(el) && !el.closest(excluded) && /^(ล่าสุด|ใหม่ล่าสุด|latest|newest)$/i.test((el.textContent ?? '').trim()));
  const selectedSort = Boolean(listingRoot && findSort(listingRoot));

  let observedPageIndex = 0;
  let hasNext = false;
  let nextDisabled = false;

  if (listingRoot) {
    const activePageButton = [...listingRoot.querySelectorAll('button.shopee-button-solid--primary,[aria-current="page"],.shopee-button--active,[data-active="true"]')]
      .find(el => visible(el) && /^\d+$/.test((el.textContent ?? '').trim()));
    if (activePageButton) {
      observedPageIndex = Math.max(0, parseInt(activePageButton.textContent!.trim(), 10) - 1);
    } else {
      const miniCurrent = listingRoot.querySelector('.shopee-mini-page-controller__current');
      if (miniCurrent && visible(miniCurrent) && /^\d+$/.test(miniCurrent.textContent?.trim() ?? '')) {
        observedPageIndex = Math.max(0, parseInt(miniCurrent.textContent!.trim(), 10) - 1);
      } else {
        const urlPage = new URL(location.href).searchParams.get('page');
        if (urlPage && /^\d+$/.test(urlPage)) observedPageIndex = parseInt(urlPage, 10);
      }
    }

    const nextBtn = [...listingRoot.querySelectorAll('.shopee-mini-page-controller__next-btn,.shopee-icon-button--right,button[aria-label="Next"],button[aria-label="หน้าถัดไป"],.shopee-page-controller__next-btn')]
      .find(el => visible(el) && !el.closest(excluded));
    if (nextBtn) {
      nextDisabled = nextBtn.hasAttribute('disabled') || nextBtn.getAttribute('aria-disabled') === 'true' || /(?:--disabled|is-disabled)/.test(nextBtn.className);
      hasNext = !nextDisabled;
    }
  }

  const route = new URL(location.href);
  const routeEntries = [...route.searchParams];
  const routePage = route.searchParams.get('page');
  const canonicalQuery = route.hash === '' && routeEntries.length === 3
    && route.searchParams.get('sortBy') === 'ctime' && route.searchParams.get('tab') === '0'
    && routePage !== null && /^\d{1,2}$/.test(routePage) && Number(routePage) === observedPageIndex;
  const shopTab: ListingState['shopTab'] = rawShopTab === 'all-products'
    || (canonicalQuery && listingFound && !listingAmbiguous && selectedSort) ? 'all-products' : rawShopTab;

  const cardElements = listingRoot ? [...listingRoot.querySelectorAll('.shop-search-result-view__item,[data-sqe="item"],div[role="group"][aria-label^="Product card"]')]
    .filter(el => !el.closest(excluded) && visible(el)) : [];
  const uniqueCardElements = cardElements.filter(el => !cardElements.some(other => other !== el && other.contains(el)));
  const observedCardCount = uniqueCardElements.length;

  const empty = !access && listingFound && observedCardCount === 0 && Boolean(listingRoot && (
    [...listingRoot.querySelectorAll('.shopee-search-empty-result-section,[data-sqe="no-match"],.empty-result')].some(visible)
    || /(?:^|\n)(?:ไม่พบสินค้า|ไม่พบผลการค้นหา|ไม่มีสินค้า|no products found|no results found)\s*(?:\n|$)/im.test(listingRoot.textContent ?? '')
  ));
  const endEvidence = !access && (empty || (listingFound && nextDisabled && observedCardCount > 0));

  const state: ListingState = {
    access, url: location.href, shopTab, sortConfirmed: selectedSort, listingFound, listingAmbiguous,
    observedPageIndex, observedCardCount, empty, endEvidence, hasNext, nextDisabled,
  };

  const allowance = Math.max(0, Math.min(30, Math.floor(options.allowance ?? 0)));
  const inCursor: ListingCursor | null = options.cursor ? {
    pageIndex: options.cursor.pageIndex,
    cardOffset: options.cursor.cardOffset,
    ...(options.cursor.lastItemId ? { lastItemId: options.cursor.lastItemId } : {}),
    ...(options.cursor.pageFingerprint ? { pageFingerprint: options.cursor.pageFingerprint } : {}),
  } : null;

  const defaultContext = {
    shopTab: state.shopTab, sortConfirmed: state.sortConfirmed,
    listingFound: state.listingFound, pageIndex: state.observedPageIndex, url: state.url,
  };

  if (state.access) {
    return {
      status: 'access-denied', error: `Access barrier: ${state.access}`,
      observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
      allowance, extractedCount: 0,
      extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: false },
      access: state.access, observedAt, capturedAt: new Date().toISOString(),
    };
  }

  if (state.listingAmbiguous) {
    return {
      status: 'ambiguous-listing', error: 'Multiple ambiguous listing roots detected outside exclusions',
      observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
      allowance, extractedCount: 0,
      extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: false },
      access: null, observedAt, capturedAt: new Date().toISOString(),
    };
  }

  if (!state.listingFound) {
    return {
      status: 'missing-listing', error: 'Shop product listing root not found',
      observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
      allowance, extractedCount: 0,
      extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: state.empty },
      access: null, observedAt, capturedAt: new Date().toISOString(),
    };
  }

  if (inCursor && inCursor.pageIndex !== state.observedPageIndex) {
    return {
      status: 'stale-cursor', error: `Cursor page (${inCursor.pageIndex}) does not match observed page (${state.observedPageIndex})`,
      observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
      allowance, extractedCount: 0,
      extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: state.empty },
      access: null, observedAt, capturedAt: new Date().toISOString(),
    };
  }

  interface CardCandidate {
    element: Element;
    anchor: HTMLAnchorElement;
    shopId: string;
    itemId: string;
  }
  const collectCandidates = (): CardCandidate[] => {
    const rawElements = [...listingRoot!.querySelectorAll('.shop-search-result-view__item,[data-sqe="item"],div[role="group"][aria-label^="Product card"]')]
      .filter(el => !el.closest(excluded) && visible(el));
    const uniqueElements = rawElements.filter(el => !rawElements.some(other => other !== el && other.contains(el)));
    const found: CardCandidate[] = [];
    for (const element of uniqueElements) {
      const anchor = element.matches('a') ? element as HTMLAnchorElement : element.querySelector<HTMLAnchorElement>('a[href*="-i."],a[href*="/product/"]');
      if (!anchor) continue;
      const match = anchor.pathname.match(/\/product\/(\d+)\/(\d+)/) ?? anchor.pathname.match(/-i\.(\d+)\.(\d+)/);
      if (!match || !match[1] || !match[2]) continue;
      found.push({ element, anchor, shopId: match[1], itemId: match[2] });
    }
    return found;
  };
  let candidates = collectCandidates();
  const isFinalPartialPage = (pageDone: boolean) => pageDone && !state.hasNext
    && state.observedCardCount > 0 && state.observedCardCount < 30;

  // A compact deterministic fingerprint binds a continuation cursor to the
  // exact ordered product identities already passed. This is a stale-DOM guard,
  // not a cryptographic integrity check; the authenticated protocol protects
  // transport and accidental listing changes are the concern here.
  const prefixFingerprint = (end: number, source = candidates): string => {
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    let characterIndex = 0;
    for (const candidate of source.slice(0, end)) {
      const identity = `${candidate.shopId.length}:${candidate.shopId}:${candidate.itemId.length}:${candidate.itemId};`;
      for (let i = 0; i < identity.length; i++) {
        const code = identity.charCodeAt(i);
        first = Math.imul(first ^ code, 0x01000193) >>> 0;
        second = Math.imul(second ^ (code + characterIndex), 0x85ebca6b) >>> 0;
        characterIndex++;
      }
    }
    return `v1-${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`;
  };

  // Continuity and cursor validation
  let startOffset = 0;
  if (inCursor) {
    startOffset = inCursor.cardOffset;
    if (startOffset > candidates.length) {
      return {
        status: 'stale-cursor', error: `Cursor offset ${startOffset} exceeds observed candidate count ${candidates.length}`,
        observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
        allowance, extractedCount: 0,
        extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: state.empty },
        access: null, observedAt, capturedAt: new Date().toISOString(),
      };
    }
    if (inCursor.lastItemId) {
      const lastPos = candidates.findIndex(c => c.itemId === inCursor.lastItemId);
      if (lastPos === -1 || lastPos + 1 !== startOffset) {
        return {
          status: 'reordered-cards', error: `Cursor continuity lost: last item ${inCursor.lastItemId} does not end at offset ${startOffset}`,
          observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
          allowance, extractedCount: 0,
          extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: state.empty },
          access: null, observedAt, capturedAt: new Date().toISOString(),
        };
      }
    }
    if (startOffset > 0 && !inCursor.pageFingerprint) {
      return {
        status: 'stale-cursor', error: 'Continuation cursor has no page fingerprint',
        observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
        allowance, extractedCount: 0,
        extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: state.empty },
        access: null, observedAt, capturedAt: new Date().toISOString(),
      };
    }
    if (inCursor.pageFingerprint && inCursor.pageFingerprint !== prefixFingerprint(startOffset)) {
      return {
        status: 'reordered-cards', error: 'Cursor continuity lost: passed listing prefix has changed',
        observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
        allowance, extractedCount: 0,
        extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: state.empty },
        access: null, observedAt, capturedAt: new Date().toISOString(),
      };
    }
  }

  if (allowance === 0) {
    const hasMore = startOffset < candidates.length;
    const pageDone = !hasMore && (candidates.length > 0 || state.empty);
    const catalogEnd = Boolean(state.endEvidence || (pageDone && state.nextDisabled) || isFinalPartialPage(pageDone));
    return {
      status: 'ok', error: null, observedContext: defaultContext, cards: [],
      cursor: { in: inCursor, out: inCursor }, allowance: 0, extractedCount: 0,
      extent: { hasMoreOnPage: hasMore, pageExhausted: pageDone, catalogEnd, empty: state.empty },
      access: null, observedAt, capturedAt: new Date().toISOString(),
    };
  }

  let extractionEnd = Math.min(startOffset + allowance, candidates.length);
  const expectedChunkPrefix = prefixFingerprint(extractionEnd);
  const listingRootForMutation = listingRoot!;
  let lastMutationAt = Date.now();
  const mutationObserver = new MutationObserver(() => { lastMutationAt = Date.now(); });
  mutationObserver.observe(listingRootForMutation, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['href'],
  });
  try { candidates[extractionEnd - 1]?.element.scrollIntoView({ block: 'nearest' }); }
  catch { /* Headless environments may omit scrollIntoView. */ }
  await new Promise<void>(resolve => {
    const startedAt = Date.now();
    const poll = () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 1_500 || (elapsed >= 300 && Date.now() - lastMutationAt >= 200)) {
        mutationObserver.disconnect();
        resolve();
        return;
      }
      setTimeout(poll, 50);
    };
    setTimeout(poll, 50);
  });

  const refreshedCandidates = collectCandidates();
  if (refreshedCandidates.length < extractionEnd || prefixFingerprint(extractionEnd, refreshedCandidates) !== expectedChunkPrefix) {
    return {
      status: 'reordered-cards', error: 'Listing changed while settling the bounded chunk boundary',
      observedContext: defaultContext, cards: [], cursor: { in: inCursor, out: inCursor },
      allowance, extractedCount: 0,
      extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: state.empty },
      access: null, observedAt, capturedAt: new Date().toISOString(),
    };
  }
  candidates = refreshedCandidates;
  extractionEnd = Math.min(startOffset + allowance, candidates.length);
  const sliceToExtract = candidates.slice(startOffset, extractionEnd);
  const cards: RawCard[] = [];

  for (let i = 0; i < sliceToExtract.length; i++) {
    const candidate = sliceToExtract[i]!;
    const element = candidate.element;
    const anchor = candidate.anchor;

    // Spy hook for fixture verification of bounded detailed reads
    if (typeof options.detailedReadSpy === 'function') {
      options.detailedReadSpy(candidate.itemId, startOffset + i);
    }
    const windowSpy = (window as unknown as { __detailedReadSpy?: (id: string, idx: number) => void }).__detailedReadSpy;
    if (typeof windowSpy === 'function') {
      windowSpy(candidate.itemId, startOffset + i);
    }

    const reactProbe: NonNullable<RawCard['reactProbe']> = {
      version: 1, candidates: [], missingShopId: 0, mismatchedIdentity: 0, unsupportedCtime: 0, truncated: false,
    };
    const capturedAt = new Date().toISOString();
    const diagnostics: NonNullable<NonNullable<RawCard['reactProbe']>['diagnostics']> = { nodes: 0, fibers: 0, objects: 0, limits: [], shapes: [] };
    reactProbe.diagnostics = diagnostics;

    const limited = (reason: typeof diagnostics.limits[number]) => {
      reactProbe.truncated = true;
      if (!diagnostics.limits.includes(reason)) diagnostics.limits.push(reason);
    };

    const own = (value: object, name: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(value, name);
      if (descriptor && !('value' in descriptor)) { limited('read-error'); return undefined; }
      return descriptor?.value;
    };
    const record = (value: unknown): value is object => Boolean(value) && typeof value === 'object';
    const id = (value: unknown): string | null => {
      if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
      const raw = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
      return /^[1-9]\d*$/.test(raw) ? raw : null;
    };

    const objects = new Set<object>();
    const inspect = (value: unknown, location: string, depth = 0): void => {
      if (!record(value) || objects.has(value) || value instanceof Node) return;
      if (objects.size >= 256) { limited('objects'); return; }
      objects.add(value);
      if (diagnostics.shapes.length < 12) {
        const keys = Object.keys(value).filter(key => /^[a-zA-Z_][\w]{0,39}$/.test(key)
          && /item|product|card|data|ctime|shop/i.test(key) && !/token|secret|password|cookie|account/i.test(key)).slice(0, 16);
        if (keys.length) diagnostics.shapes.push({ location, keys });
      }
      const rawShop = own(value, 'shopid') ?? own(value, 'shop_id');
      const rawItem = own(value, 'itemid') ?? own(value, 'item_id');
      const shop = id(rawShop); const item = id(rawItem);
      if (item === candidate.itemId) {
        if (rawShop === undefined || rawShop === null) reactProbe.missingShopId++;
        else if (shop !== candidate.shopId) reactProbe.mismatchedIdentity++;
        else {
          const raw = own(value, 'ctime');
          const supported = raw === undefined || raw === null || (typeof raw === 'string' && raw.length <= 200)
            || (typeof raw === 'number' && Number.isFinite(raw));
          if (!supported) reactProbe.unsupportedCtime++;
          else if (!reactProbe.candidates.some(c => c.ctime === (raw ?? null))) {
            if (reactProbe.candidates.length >= 8) limited('candidates');
            else reactProbe.candidates.push({ shopId: shop!, itemId: item, ctime: raw ?? null,
              historicalSold: null, periodSold: null, source: 'react', capturedAt, location });
          }
        }
      } else if (rawItem !== undefined) reactProbe.mismatchedIdentity++;

      for (const key of ['item', 'item_basic', 'item_data', 'data', 'product', 'cardProps']) {
        const child = own(value, key);
        if (!record(child) || objects.has(child)) continue;
        if (depth >= 3) { limited('wrappers'); continue; }
        inspect(child, `${location}.${key}`, depth + 1);
      }
    };

    const nodes: { node: Element; label: string }[] = [{ node: element, label: 'card' }];
    if (anchor !== element) nodes.push({ node: anchor, label: 'anchor' });
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
    let nextNode: Node | null;
    let innerIndex = 0;
    while ((nextNode = walker.nextNode())) {
      if (nextNode === anchor) continue;
      // Real product cards commonly contain more than six descendants. Keep the
      // traversal bounded, but large enough to complete one ordinary card.
      if (nodes.length >= 64) { limited('nodes'); break; }
      nodes.push({ node: nextNode as Element, label: `inner[${innerIndex++}]` });
    }

    const fibers = new Set<object>();
    for (const { node, label } of nodes) {
      if (node.closest(excluded)) continue;
      try {
        const key = Object.keys(node).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
        let fiber = key ? own(node, key) : undefined;
        let depth = 0;
        while (record(fiber) && !fibers.has(fiber)) {
          if (depth >= 60) { limited('ancestors'); break; }
          if (fibers.size >= 256) { limited('fibers'); break; }
          const stateNode = own(fiber, 'stateNode');
          if (stateNode instanceof Element && !element.contains(stateNode)) break;
          fibers.add(fiber);
          inspect(own(fiber, 'memoizedProps'), `${label}.fiber[${depth}].memoizedProps`);
          fiber = own(fiber, 'return'); depth++;
        }
      } catch { limited('read-error'); }
    }
    diagnostics.nodes = nodes.length; diagnostics.fibers = fibers.size; diagnostics.objects = objects.size;

    const structured = !reactProbe.truncated && !reactProbe.unsupportedCtime && reactProbe.candidates.length === 1
      ? (({ location: _loc, ...fact }) => fact)(reactProbe.candidates[0]!) : null;
    const aria = element.getAttribute('aria-label') ?? '';
    const name = element.querySelector<HTMLElement>('[data-sqe="name"],.line-clamp-2,.whitespace-normal');

    cards.push({
      href: anchor.href,
      title: aria.startsWith('Product card:') ? aria.slice('Product card:'.length).trim() : (name?.innerText ?? anchor.innerText.split('\n')[0] ?? '').trim(),
      text: (element as HTMLElement).innerText.slice(0, 6000),
      images: [...element.querySelectorAll('img')].map(img => ({ src: img.currentSrc || img.src, alt: img.alt, title: img.title })),
      structured, reactProbe,
    });
  }

  const newOffset = startOffset + cards.length;
  const lastCard = sliceToExtract.at(-1);
  const outCursor: ListingCursor = {
    pageIndex: state.observedPageIndex,
    cardOffset: newOffset,
    ...(lastCard ? { lastItemId: lastCard.itemId } : (inCursor?.lastItemId ? { lastItemId: inCursor.lastItemId } : {})),
    pageFingerprint: prefixFingerprint(newOffset),
  };

  const hasMoreOnPage = newOffset < candidates.length;
  const pageExhausted = !hasMoreOnPage && (candidates.length > 0 || state.empty);
  const catalogEnd = Boolean(state.endEvidence || (pageExhausted && state.nextDisabled) || isFinalPartialPage(pageExhausted));

  return {
    status: 'ok', error: null, observedContext: defaultContext, cards,
    cursor: { in: inCursor, out: outCursor }, allowance, extractedCount: cards.length,
    extent: { hasMoreOnPage, pageExhausted, catalogEnd, empty: state.empty },
    access: null, observedAt, capturedAt: new Date().toISOString(),
  };
}
