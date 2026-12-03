import type { RawCard } from './parsing.js';
export type { ListingState, ListingCursor, ReadChunkOptions, ReadChunkResult } from './listing-reader.js';

export interface DomSnapshot {
  cards: RawCard[];
  access: 'setup-required' | 'login-required' | 'captcha-required' | 'access-denied' | null;
  empty: boolean;
  endEvidence: boolean;
  sortConfirmed: boolean;
  shopTab?: 'home' | 'all-products' | 'unknown' | 'not-shop' | undefined;
  url: string;
}

/** Runs in the page. Keep self-contained: no imported runtime helpers. */
export function readDomSnapshot(): DomSnapshot {
  const text = document.body?.innerText ?? '';
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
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
  const rawShopTab: NonNullable<DomSnapshot['shopTab']> = !hasHome && !hasProducts ? 'not-shop'
    : homeActive === productsActive ? 'unknown' : (productsActive ? 'all-products' : 'home');
  let access: DomSnapshot['access'] = null;
  if (/เลือกภาษา|select (?:your )?language/i.test(text) && /English/.test(text) && /ไทย/.test(text)) access = 'setup-required';
  else if (/\/verify\/traffic\/error(?:[/?#]|$)/i.test(location.href)) access = 'access-denied';
  else if (/\/(?:verify|captcha)(?:[/?#]|$)/i.test(location.href)
    || [...document.querySelectorAll('iframe[src*="captcha"]')].some(visible)
    || /verify you are human|ยืนยันว่าคุณเป็นมนุษย์/i.test(text)) access = 'captcha-required';
  else if (/\/(?:buyer\/)?login(?:[/?#]|$)/i.test(location.href)
    || [...document.querySelectorAll('input[type="password"]')].some(visible)) access = 'login-required';
  else if (/access denied|request blocked|การเข้าถึงถูกปฏิเสธ/i.test(text)) access = 'access-denied';
  if (access) return { cards: [], access, empty: false, endEvidence: false, sortConfirmed: false, shopTab: rawShopTab, url: location.href };

  const excluded = '.shop-decoration,.image-carousel,[class*="shop-decoration"],[class*="carousel"],[class*="recommend"],section[aria-label*="recommend" i],.st-recommendations,#recommendations';
  const productListingCandidate = document.querySelector('.shop-page-product');
  const productListing = productListingCandidate && !productListingCandidate.closest(excluded) ? productListingCandidate : null;
  const gridCandidate = productListing ? productListing.querySelector('.shop-search-result-view') : document.querySelector('.shop-search-result-view');
  const grid = gridCandidate && !gridCandidate.closest(excluded) ? gridCandidate : null;
  const elements = [...(grid
    ? grid.querySelectorAll('.shop-search-result-view__item,[data-sqe="item"],div[role="group"][aria-label^="Product card"]')
    : document.querySelectorAll('.shop-search-result-view__item,[data-sqe="item"],div.col-xs-2-4,div[role="group"][aria-label^="Product card"]'))]
    .filter(el => !el.closest(excluded) && visible(el));
  const unique = elements.filter(el => !elements.some(other => other !== el && other.contains(el)));
  const cards: RawCard[] = [];
  for (const element of unique) {
    const anchor = element.matches('a') ? element as HTMLAnchorElement : element.querySelector<HTMLAnchorElement>('a[href*="-i."],a[href*="/product/"]');
    if (!anchor) continue;
    const identity = anchor.pathname.match(/\/product\/(\d+)\/(\d+)/) ?? anchor.pathname.match(/-i\.(\d+)\.(\d+)/);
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
    // Read data properties only. Never invoke getters or dump React/account state.
    const own = (value: object, name: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(value, name);
      // An unreadable accessor is not an absent field: another candidate cannot prove completeness.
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
      if (identity && item === identity[2]) {
        if (rawShop === undefined || rawShop === null) reactProbe.missingShopId++;
        else if (shop !== identity[1]) reactProbe.mismatchedIdentity++;
        else {
          const raw = own(value, 'ctime');
          const supported = raw === undefined || raw === null || (typeof raw === 'string' && raw.length <= 200)
            || (typeof raw === 'number' && Number.isFinite(raw));
          if (!supported) reactProbe.unsupportedCtime++;
          else if (!reactProbe.candidates.some(candidate => candidate.ctime === (raw ?? null))) {
            // Identical scalar copies cannot conflict; retain the first explicit location for that raw value.
            if (reactProbe.candidates.length >= 8) limited('candidates');
            else reactProbe.candidates.push({ shopId: shop!, itemId: item, ctime: raw ?? null,
              historicalSold: null, periodSold: null, source: 'react', capturedAt, location });
          }
        }
      } else if (rawItem !== undefined) reactProbe.mismatchedIdentity++;
      // Only explicitly supported product wrappers; no children, arrays, sibling fibers or global stores.
      for (const key of ['item', 'item_basic', 'item_data', 'data', 'product', 'cardProps']) {
        const child = own(value, key);
        if (!record(child) || objects.has(child)) continue;
        if (depth >= 3) { limited('wrappers'); continue; }
        inspect(child, `${location}.${key}`, depth + 1);
      }
    };
    const nodes: { node: Element; label: string }[] = [{ node: element, label: 'card' }];
    if (anchor !== element) nodes.push({ node: anchor, label: 'anchor' });
    // TreeWalker keeps enumeration bounded even if a page inserts a huge subtree.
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
          // Do not read grid/page host props beyond this product's DOM boundary.
          if (stateNode instanceof Element && !element.contains(stateNode)) break;
          fibers.add(fiber);
          inspect(own(fiber, 'memoizedProps'), `${label}.fiber[${depth}].memoizedProps`);
          fiber = own(fiber, 'return'); depth++;
        }
      } catch { limited('read-error'); }
    }
    diagnostics.nodes = nodes.length; diagnostics.fibers = fibers.size; diagnostics.objects = objects.size;
    // Compatibility view only; the normalizer uses every bounded candidate above.
    const structured = !reactProbe.truncated && !reactProbe.unsupportedCtime && reactProbe.candidates.length === 1
      ? (({ location: _location, ...fact }) => fact)(reactProbe.candidates[0]!) : null;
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
  const empty = cards.length === 0 && (
    [...document.querySelectorAll('.shopee-search-empty-result-section,[data-sqe="no-match"],.empty-result')].some(visible)
    || /^(?:ไม่พบสินค้า|ไม่พบผลการค้นหา|ไม่มีสินค้า|no products found|no results found)\s*$/im.test(text)
  );
  const next = [...document.querySelectorAll('.shopee-mini-page-controller__next-btn,.shopee-icon-button--right,button[aria-label="Next"],button[aria-label="หน้าถัดไป"]')].find(visible);
  const disabled = next && (next.hasAttribute('disabled') || next.getAttribute('aria-disabled') === 'true' || /(?:--disabled|is-disabled)/.test(next.className));
  const sortScope: ParentNode = productListing ?? document;
  const selectedSort = [...sortScope.querySelectorAll('.shopee-sort-by-options__option--selected,[aria-pressed="true"],[aria-selected="true"]')]
    .some(el => visible(el) && /^(ล่าสุด|ใหม่ล่าสุด|latest|newest)$/i.test((el.textContent ?? '').trim()));
  const route = new URL(location.href);
  const routeEntries = [...route.searchParams];
  const routePage = route.searchParams.get('page');
  const canonicalQuery = route.hash === '' && routeEntries.length === 3
    && route.searchParams.get('sortBy') === 'ctime' && route.searchParams.get('tab') === '0'
    && routePage !== null && /^\d{1,2}$/.test(routePage);
  const shopTab: NonNullable<DomSnapshot['shopTab']> = rawShopTab === 'all-products'
    || (canonicalQuery && Boolean(productListing || grid) && selectedSort) ? 'all-products' : rawShopTab;
  return { cards, access, empty, endEvidence: empty || Boolean(disabled), sortConfirmed: selectedSort, shopTab, url: location.href };
}
