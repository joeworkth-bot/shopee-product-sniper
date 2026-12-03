import { readDomSnapshot } from './dom.js';
import { readListingState, readListingChunk } from './listing-reader.js';
import { CollectorTrace } from './collector-diagnostics.js';
import { openCollectorTab } from './window-lifecycle.js';

const ORIGIN = 'http://127.0.0.1:17643';
const CLOCK_SKEW_MS = 30_000;
const MAX_BODY_BYTES = 2_000_000;
let running = false;
let wakeTimer = 0;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const hex = bytes => [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
const bytes = value => new TextEncoder().encode(value);
const fromHex = value => new Uint8Array(value.match(/../g).map(part => Number.parseInt(part, 16)));
async function sha256(value) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(value)))); }
async function signature(secretHex, method, path, timestamp, nonce, body) {
  const key = await crypto.subtle.importKey('raw', fromHex(secretHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const payload = `1\n${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${await sha256(body)}`;
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(payload))));
}
function equalHex(left, right) {
  if (!/^[a-f0-9]{64}$/i.test(left) || !/^[a-f0-9]{64}$/i.test(right)) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index++) mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return mismatch === 0;
}

async function signedFetch(pairing, method, path, body = '') {
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();
  const response = await fetch(`${ORIGIN}${path}`, {
    method, cache: 'no-store', ...(method === 'POST' ? { body } : {}),
    headers: {
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      'x-v2-extension-id': chrome.runtime.id,
      'x-v2-timestamp': timestamp, 'x-v2-nonce': nonce,
      'x-v2-signature': await signature(pairing.secretHex, method, path, timestamp, nonce, body),
    },
  });
  const raw = await response.text();
  const responseTime = response.headers.get('x-v2-timestamp') ?? '';
  const responseNonce = response.headers.get('x-v2-nonce') ?? '';
  const responseSignature = response.headers.get('x-v2-signature') ?? '';
  const expected = await signature(pairing.secretHex, 'RESPONSE', path, responseTime, responseNonce, raw);
  if (!/^\d{13}$/.test(responseTime) || Math.abs(Date.now() - Number(responseTime)) > CLOCK_SKEW_MS
    || !/^[0-9a-f-]{36}$/i.test(responseNonce) || !equalHex(responseSignature, expected)) {
    throw new Error('Invalid Host response signature');
  }
  return { status: response.status, raw };
}

function validPairing(value) {
  return value && value.extensionId === chrome.runtime.id && /^[a-f0-9]{64}$/i.test(value.secretHex);
}
function validJob(value) {
  if (!value) return false;
  if (value.version === 1) {
    if (!/^[0-9a-f-]{36}$/i.test(value.lease)
      || !/^[0-9a-f-]{36}$/i.test(value.requestId) || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(value.storeKey)
      || !Number.isInteger(value.pageIndex) || value.pageIndex < 0 || value.pageIndex > 99
      || !Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > 120_000
      || !Number.isInteger(value.minNavigationGapMs) || value.minNavigationGapMs < 0 || value.minNavigationGapMs > 60_000) return false;
    try {
      const url = new URL(value.url);
      return url.protocol === 'https:' && url.hostname === 'shopee.co.th' && !url.port && !url.username && !url.password
        && url.searchParams.get('sortBy') === 'ctime' && url.searchParams.has('page');
    } catch { return false; }
  }
  if (value.version === 2) {
    if (!/^[0-9a-f-]{36}$/i.test(value.lease)
      || !/^[0-9a-f-]{36}$/i.test(value.requestId) || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(value.storeKey)
      || !value.requestedShop || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(value.requestedShop.key)
      || !Number.isInteger(value.requestedPage) || value.requestedPage < 0 || value.requestedPage > 99
      || !Number.isInteger(value.allowance) || value.allowance < 0 || value.allowance > 30
      || !Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > 120_000
      || !Number.isInteger(value.minNavigationGapMs) || value.minNavigationGapMs < 0 || value.minNavigationGapMs > 60_000) return false;
    try {
      const url = new URL(value.url);
      return url.protocol === 'https:' && url.hostname === 'shopee.co.th' && !url.port && !url.username && !url.password
        && url.searchParams.get('sortBy') === 'ctime' && url.searchParams.has('page');
    } catch { return false; }
  }
  if (value.version === 3 && value.type === 'hybrid-json-fetch') {
    if (!/^[0-9a-f-]{36}$/i.test(value.lease)
      || !/^[0-9a-f-]{36}$/i.test(value.requestId)
      || !Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > 60_000) return false;
    try {
      const url = new URL(value.url);
      const allowedPath = url.pathname === '/api/v4/shop/rcmd_items'
        || url.pathname === '/api/v4/shop/search_items'
        || url.pathname === '/api/v4/shop/get_shop_base';
      return url.protocol === 'https:' && url.hostname === 'shopee.co.th'
        && !url.port && !url.username && !url.password && allowedPath;
    } catch { return false; }
  }
  return false;
}

/** Single Persistent Tab JSON Runner: never steals OS window focus, auto-recovers discarded tabs, 0 retries on CAPTCHA. */
async function ensurePersistentShopeeTab() {
  const { persistentShopeeTabId } = await chrome.storage.session.get('persistentShopeeTabId');
  if (Number.isInteger(persistentShopeeTabId)) {
    try {
      const tab = await chrome.tabs.get(persistentShopeeTabId);
      if (tab?.id && !tab.discarded && typeof tab.url === 'string' && tab.url.startsWith('https://shopee.co.th/')) {
        return tab.id;
      }
      if (tab?.id && tab.discarded) {
        await chrome.tabs.reload(tab.id);
        return tab.id;
      }
    } catch {
      await chrome.storage.session.remove('persistentShopeeTabId');
    }
  }
  const tab = await chrome.tabs.create({ url: 'https://shopee.co.th/', active: false });
  if (!tab.id) throw new Error('Failed to open persistent Shopee tab');
  await chrome.storage.session.set({ persistentShopeeTabId: tab.id });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const cur = await chrome.tabs.get(tab.id);
      if (cur.status === 'complete') break;
    } catch { break; }
    await delay(300);
  }
  return tab.id;
}

async function runHybridJsonFetch(job) {
  const tabId = await ensurePersistentShopeeTab();
  const execResults = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [job.url, job.timeoutMs],
    func: async (targetUrl, timeoutMs) => {
      if (/\/(?:verify|captcha|(?:buyer\/)?login)(?:\/|$)/i.test(location.pathname)) {
        return { ok: false, status: 403, access: 'captcha-required', body: null };
      }
      const csrfMatch = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
      const csrf = csrfMatch ? decodeURIComponent(csrfMatch[1]) : '';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(targetUrl, {
          method: 'GET',
          credentials: 'include',
          headers: {
            accept: 'application/json',
            'x-api-source': 'pc',
            'x-shopee-language': 'th',
            'x-requested-with': 'XMLHttpRequest',
            ...(csrf ? { 'x-csrftoken': csrf } : {}),
          },
          signal: controller.signal,
        });
        if (res.redirected && /verify|captcha|login/i.test(res.url)) {
          return { ok: false, status: res.status, access: /login/i.test(res.url) ? 'login-required' : 'captcha-required', body: null };
        }
        if (res.status === 401) return { ok: false, status: 401, access: 'login-required', body: null };
        if (res.status === 403) return { ok: false, status: 403, access: 'captcha-required', body: null };
        const json = await res.json().catch(() => null);
        const errCode = json && typeof json === 'object' ? (json.error ?? json.code) : null;
        if (errCode === 90309999) return { ok: false, status: res.status, access: 'captcha-required', body: null };
        if (errCode === 30001 || errCode === 30002) return { ok: false, status: res.status, access: 'login-required', body: null };
        return { ok: res.ok && json !== null, status: res.status, access: null, body: json };
      } catch {
        return { ok: false, status: 0, access: null, body: null };
      } finally {
        clearTimeout(timer);
      }
    },
  });
  const outcome = execResults.find(item => item.frameId === 0)?.result ?? { ok: false, status: 0, access: null, body: null };
  return {
    version: 3,
    type: 'hybrid-json-result',
    lease: job.lease,
    requestId: job.requestId,
    capturedAt: new Date().toISOString(),
    ...outcome,
  };
}
function validCloseCommand(value) {
  return value && value.version === 1 && value.type === 'close-tab'
    && /^[0-9a-f-]{36}$/i.test(value.lease) && /^[0-9a-f-]{36}$/i.test(value.requestId);
}
async function closeControlledTab(pairing, command) {
  const { activeLease, controlledTabId } = await chrome.storage.session.get(['activeLease', 'controlledTabId']);
  if (activeLease?.expiresAt > Date.now()) throw new Error('Cannot close the controlled tab while a page lease is active');
  let outcome = 'already-closed';
  if (Number.isInteger(controlledTabId)) {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find(item => item.id === controlledTabId);
    if (tab) {
      let host = '';
      try { host = new URL(tab.url ?? '').hostname; } catch { /* Treat an unknown URL as no longer Collector-owned. */ }
      if (host === 'shopee.co.th') {
        await chrome.tabs.remove(controlledTabId);
        outcome = 'closed';
      } else outcome = 'released';
    }
    await chrome.storage.session.remove('controlledTabId');
  }
  const ack = JSON.stringify({ version: 1, type: 'close-ack', lease: command.lease,
    requestId: command.requestId, outcome });
  const response = await signedFetch(pairing, 'POST', '/v1/close-ack', ack);
  if (response.status !== 200) throw new Error(`Host rejected tab-close acknowledgement (${response.status})`);
  await chrome.storage.session.remove(['collectorErrorStage', 'collectorError']);
}
function cleanRoute(value, card = false) {
  try {
    const url = new URL(value);
    const allowed = url.hostname === 'shopee.co.th' || (card && (url.hostname === 'cf.shopee.co.th' || /(^|\.)susercontent\.com$/.test(url.hostname)));
    return url.protocol === 'https:' && allowed && !url.port && !url.username && !url.password ? `${url.origin}${url.pathname}` : '';
  } catch { return ''; }
}
function cleanFact(fact, withLocation = false) {
  const value = {
    shopId: String(fact.shopId), itemId: String(fact.itemId), ctime: fact.ctime ?? null,
    historicalSold: null, periodSold: null, source: 'react', capturedAt: fact.capturedAt,
  };
  return withLocation ? { ...value, location: String(fact.location).slice(0, 240) } : value;
}
function sanitizeSnapshot(snapshot) {
  const access = ['setup-required', 'login-required', 'captcha-required', 'access-denied'].includes(snapshot.access) ? snapshot.access : null;
  const cards = access ? [] : snapshot.cards.slice(0, 500).flatMap(card => {
    const href = cleanRoute(card.href, true);
    if (!href || !/\/product\/\d+\/\d+$|-i\.\d+\.\d+$/.test(new URL(href).pathname)) return [];
    const reactProbe = card.reactProbe ? {
      version: 1,
      candidates: card.reactProbe.candidates.slice(0, 8).map(fact => cleanFact(fact, true)),
      missingShopId: Math.min(256, Math.max(0, card.reactProbe.missingShopId | 0)),
      mismatchedIdentity: Math.min(256, Math.max(0, card.reactProbe.mismatchedIdentity | 0)),
      unsupportedCtime: Math.min(256, Math.max(0, card.reactProbe.unsupportedCtime | 0)),
      truncated: Boolean(card.reactProbe.truncated || card.reactProbe.candidates.length > 8),
      ...(card.reactProbe.diagnostics ? { diagnostics: {
        nodes: Math.min(64, Math.max(0, card.reactProbe.diagnostics.nodes | 0)),
        fibers: Math.min(256, Math.max(0, card.reactProbe.diagnostics.fibers | 0)),
        objects: Math.min(256, Math.max(0, card.reactProbe.diagnostics.objects | 0)),
        limits: card.reactProbe.diagnostics.limits.slice(0, 7),
        shapes: card.reactProbe.diagnostics.shapes.slice(0, 12).map(shape => ({
          location: String(shape.location).slice(0, 240), keys: shape.keys.slice(0, 16).map(key => String(key).slice(0, 40)),
        })),
      } } : {}),
    } : undefined;
    return [{
      href, title: String(card.title).slice(0, 500), text: String(card.text).slice(0, 6000),
      images: card.images.slice(0, 64).map(image => ({ src: cleanRoute(image.src, true),
        alt: String(image.alt).slice(0, 1000), title: String(image.title).slice(0, 1000) })),
      structured: card.structured ? cleanFact(card.structured) : null,
      ...(reactProbe ? { reactProbe } : {}),
    }];
  });
  return {
    url: cleanRoute(snapshot.url), access, empty: Boolean(snapshot.empty), endEvidence: Boolean(snapshot.endEvidence),
    sortConfirmed: Boolean(snapshot.sortConfirmed),
    shopTab: ['home', 'all-products', 'unknown', 'not-shop'].includes(snapshot.shopTab) ? snapshot.shopTab : 'unknown', cards,
  };
}

async function waitForNavigationTurn(minGapMs, deadline) {
  const stored = await chrome.storage.session.get('lastShopNavigationAt');
  const last = Number(stored.lastShopNavigationAt);
  const jitter = Math.floor(Math.random() * 2000) + 500; // 0.5-2.5s random jitter
  const remaining = Number.isFinite(last) ? last + minGapMs + jitter - Date.now() : 0;
  if (remaining > 0) {
    if (Date.now() + remaining >= deadline) return false;
    await delay(remaining);
  }
  return Date.now() < deadline;
}
async function markShopNavigation() {
  await chrome.storage.session.set({ lastShopNavigationAt: Date.now() });
}
async function tabContext(tabId) {
  if (!tabId) return {};
  try {
    const tab = await chrome.tabs.get(tabId);
    try { return { url: tab.url, windowFocused: (await chrome.windows.get(tab.windowId)).focused }; }
    catch { return { url: tab.url }; }
  } catch { return {}; }
}
async function tracedAction(trace, tabId, action, run) {
  const before = await tabContext(tabId);
  await trace.record(action, 'before', before.url, { windowFocused: before.windowFocused });
  try {
    const result = await run();
    const latestOutcome = action === 'latest' && result && typeof result === 'object' && typeof result.clicked === 'boolean' ? result : null;
    const skipped = result === false || latestOutcome?.clicked === false;
    const after = await tabContext(tabId ?? result?.id);
    await trace.record(action, skipped ? 'skipped' : 'after', after.url,
      { windowFocused: after.windowFocused, ...(latestOutcome?.clicked === false ? { latestSkipReason: latestOutcome.reason } : {}) });
    return latestOutcome ? latestOutcome.clicked : result;
  } catch (error) {
    const failed = await tabContext(tabId);
    await trace.record(action, 'error', failed.url, { windowFocused: failed.windowFocused });
    throw error;
  }
}
async function observeSnapshot(trace, snapshot) {
  await trace.record('observe', 'state', snapshot.url, { access: snapshot.access,
    shopTab: snapshot.shopTab, sortConfirmed: snapshot.sortConfirmed, cardCount: snapshot.cards.length });
}
async function observeListingState(trace, state) {
  await trace.record('observe', 'state', state.url, {
    access: state.access, shopTab: state.shopTab, sortConfirmed: state.sortConfirmed,
    cardCount: state.observedCardCount, pageIndex: state.observedPageIndex,
  });
}
async function focusOwnedWindow(tab, trace) {
  const before = await chrome.windows.get(tab.windowId);
  await trace.record('focus-window', 'before', tab.url, { windowFocused: before.focused });
  const after = before.focused ? before : await chrome.windows.update(tab.windowId, { focused: true });
  await trace.record('focus-window', 'after', tab.url, { windowFocused: after.focused });
  if (!after.focused) throw new Error('Chrome window did not gain focus');
}
async function controlledTab(job, deadline, trace) {
  const url = job.url;
  const stored = await chrome.storage.session.get('controlledTabId');
  let tab = null;
  let sameStoreReuse = false;
  let reusableListing = false;
  if (Number.isInteger(stored.controlledTabId)) {
    try { tab = await chrome.tabs.get(stored.controlledTabId); }
    catch (error) {
      if (!/^No tab with id:/i.test(String(error instanceof Error ? error.message : error))) throw error;
      await chrome.storage.session.remove('controlledTabId');
    }
  }
  if (tab?.id) {
    await focusOwnedWindow(tab, trace);
    await trace.record('reuse-tab', 'before', tab.url);
    if (cleanRoute(tab.url)) {
      try {
        const before = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: readListingState });
        const snapshot = before.find(item => item.frameId === 0)?.result;
        if (snapshot) {
          await observeListingState(trace, snapshot);
          reusableListing = (snapshot.shopTab === 'all-products' || snapshot.shopTab === 'not-shop')
            && snapshot.sortConfirmed && snapshot.listingFound && snapshot.observedPageIndex === 0;
          if (snapshot.access) return { tabId: tab.id, blockedSnapshot: snapshot, sameStoreReuse: false };
        }
      } catch { await trace.record('observe', 'error', tab.url); }
    }
    tab = await chrome.tabs.update(tab.id, { active: true });
    let needsNavigation = true;
    try {
      const currentUrlObj = new URL(tab.url);
      const requestedUrlObj = new URL(url);
      sameStoreReuse = currentUrlObj.hostname === requestedUrlObj.hostname && currentUrlObj.pathname === requestedUrlObj.pathname;
      const isFreshScan = job.version === 2 ? job.requestedPage === 0 && !job.cursor : job.pageIndex === 0;
      const needsDirectStart = isFreshScan && (!matchesRequestedPage(tab.url, url) || currentUrlObj.hash !== '' || !reusableListing);
      const needsRequestedPage = !matchesRequestedPage(tab.url, url);
      needsNavigation = !sameStoreReuse || needsRequestedPage || needsDirectStart;
    } catch { sameStoreReuse = false; }
    if (needsNavigation) {
      if (!await waitForNavigationTurn(job.minNavigationGapMs, deadline)) throw new Error('Navigation pacing exhausted the job deadline');
      tab = await tracedAction(trace, tab.id, 'open-url', () => chrome.tabs.update(tab.id, { url, active: true }));
      await markShopNavigation();
      sameStoreReuse = false;
    }
  } else {
    if (!await waitForNavigationTurn(job.minNavigationGapMs, deadline)) throw new Error('Navigation pacing exhausted the job deadline');
    tab = await tracedAction(trace, null, 'open-url', () => openCollectorTab(chrome, url));
    // Persist ownership before focus/readiness checks can fail.
    await chrome.storage.session.set({ controlledTabId: tab.id });
    await focusOwnedWindow(tab, trace);
    await markShopNavigation();
  }
  if (!tab.id) throw new Error('No controlled tab');
  return { tabId: tab.id, blockedSnapshot: null, sameStoreReuse };
}
function matchesRequestedPage(currentUrl, requestedUrl) {
  const current = new URL(currentUrl);
  const requested = new URL(requestedUrl);
  const numericAlias=/^\/shop\/[1-9]\d*\/?$/.test(requested.pathname)&&/^\/[\w.-]+\/?$/.test(current.pathname)&&!/^\/(buyer|product|search|verify|login|captcha)\/?$/.test(current.pathname);
  return current.hostname === requested.hostname && (current.pathname === requested.pathname||numericAlias)
    && current.searchParams.get('page') === requested.searchParams.get('page')
    && current.searchParams.get('sortBy') === requested.searchParams.get('sortBy')
    && current.searchParams.get('tab') === requested.searchParams.get('tab');
}
function isInitialStoreShell(currentUrl, requestedUrl) {
  const current = new URL(currentUrl);
  const requested = new URL(requestedUrl);
  return current.origin === requested.origin && current.pathname === requested.pathname
    && current.search === '' && requested.searchParams.get('page') === '0'
    && requested.searchParams.get('sortBy') === 'ctime';
}
async function waitForLoad(tabId, url, deadline, trace, sameStoreReuse = false) {
  let lastState = '';
  while (Date.now() < deadline) {
    try {
      const state = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN',
        func: () => ({ ready: document.readyState, url: location.href,
          visibility: document.visibilityState, focused: document.hasFocus() }) });
      const documentState = state.find(item => item.frameId === 0)?.result;
      if (documentState) {
        const key = JSON.stringify([cleanRoute(documentState.url), documentState.ready,
          documentState.visibility, documentState.focused]);
        if (key !== lastState) {
          lastState = key;
          await trace.record('observe', 'state', documentState.url, { readyState: documentState.ready,
            visibilityState: documentState.visibility, documentFocused: documentState.focused });
        }
      }
      if (documentState && ['interactive', 'complete'].includes(documentState.ready)) {
        const current = new URL(documentState.url);
        const requested = new URL(url);
        const isSameStore = current.hostname === requested.hostname && current.pathname === requested.pathname;
        if (current.hostname === 'shopee.co.th' && (matchesRequestedPage(documentState.url, url)
          || (sameStoreReuse && isSameStore)
          || isInitialStoreShell(documentState.url, url)
          || /\/(?:verify|captcha|(?:buyer\/)?login)(?:\/|$)/i.test(current.pathname))) return;
      }
    } catch { /* Navigation can temporarily destroy the execution context. */ }
    await delay(Math.min(500, Math.max(1, deadline - Date.now())));
  }
  throw new Error('Navigation timed out');
}
async function scanUntil(tabId, requestedUrl, until, seenCards, trace) {
  let snapshot;
  let cardsSince = null;
  let stableBottom = 0;
  let renderComplete = false;
  let lastState = '';
  while (Date.now() < until) {
    const executions = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: readDomSnapshot });
    snapshot = executions.find(item => item.frameId === 0)?.result;
    if (!snapshot) throw new Error('No MAIN-world snapshot');
    const stateKey = JSON.stringify([snapshot.url, snapshot.access, snapshot.shopTab, snapshot.sortConfirmed, snapshot.cards.length]);
    if (stateKey !== lastState) { lastState = stateKey; await observeSnapshot(trace, snapshot); }
    if (snapshot.access) break;
    if (snapshot.empty && snapshot.shopTab === 'not-shop') { renderComplete = true; break; }
    const current = new URL(snapshot.url);
    const requested = new URL(requestedUrl);
    if (current.origin !== requested.origin || current.pathname !== requested.pathname) {
      await delay(Math.min(250, Math.max(1, until - Date.now())));
      continue;
    }
    if ((snapshot.shopTab !== 'all-products' && snapshot.shopTab !== 'not-shop') || !snapshot.sortConfirmed) {
      await delay(Math.min(250, Math.max(1, until - Date.now())));
      continue;
    }
    if (snapshot.empty) { renderComplete = true; break; }
    if (!matchesRequestedPage(snapshot.url, requestedUrl)) {
      await delay(Math.min(500, Math.max(1, until - Date.now())));
      continue;
    }
    for (const card of snapshot.cards) seenCards.set(card.href, card);
    if (snapshot.cards.length) {
      cardsSince ??= Date.now();
      const scroll = await tracedAction(trace, tabId, 'scroll', () => chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => {
        const scrollAmount = Math.max(200, window.innerHeight * (0.5 + Math.random() * 0.4));
        window.scrollBy({ top: scrollAmount, behavior: 'smooth' });
        return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 5;
      } }));
      const bottom = scroll.find(item => item.frameId === 0)?.result === true;
      stableBottom = bottom ? stableBottom + 1 : 0;
      if (Date.now() - cardsSince >= 1_500 && stableBottom >= 2) { renderComplete = true; break; }
    }
    await delay(Math.min(800 + Math.floor(Math.random() * 700), Math.max(1, until - Date.now())));
  }
  if (!snapshot) return { snapshot: null, renderComplete };
  const finalExecutions = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: readDomSnapshot });
  const finalSnapshot = finalExecutions.find(item => item.frameId === 0)?.result;
  if (finalSnapshot) {
    snapshot = finalSnapshot;
    await observeSnapshot(trace, snapshot);
    if ((snapshot.shopTab === 'all-products' || snapshot.shopTab === 'not-shop')
      && snapshot.sortConfirmed && matchesRequestedPage(snapshot.url, requestedUrl)) {
      for (const card of snapshot.cards) seenCards.set(card.href, card);
    }
  }
  snapshot.cards = [...seenCards.values()];
  return { snapshot, renderComplete };
}
async function capture(job, trace) {
  const navigationStartedAt = Date.now();
  const deadline = navigationStartedAt + job.timeoutMs;
  const { tabId, blockedSnapshot, sameStoreReuse } = await controlledTab(job, deadline, trace);
  if (blockedSnapshot) return captureResult(job, blockedSnapshot, false, trace);
  await waitForLoad(tabId, job.url, deadline, trace, sameStoreReuse);
  const seenCards = new Map();
  const scan = await scanUntil(tabId, job.url, transitionDeadline(deadline), seenCards, trace);
  if (!scan.snapshot) throw new Error('No snapshot');
  return captureResult(job, scan.snapshot, scan.renderComplete, trace);
}
async function captureResult(job, snapshot, renderComplete, trace) {
  const cleaned = sanitizeSnapshot(snapshot);
  if (!cleaned.url) throw new Error('Unrecognized Shopee page');
  await trace.finish('returned');
  return {
    version: 1, lease: job.lease, requestId: job.requestId, storeKey: job.storeKey, pageIndex: job.pageIndex,
    capturedAt: new Date().toISOString(), renderComplete, snapshot: cleaned, diagnostics: trace.value(),
  };
}

async function readTabListingState(tabId) {
  const executions = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: readListingState });
  const result = executions.find(item => item.frameId === 0)?.result;
  if (!result) throw new Error('No listing state result');
  return result;
}

async function waitForStateCondition(tabId, deadline, predicate) {
  while (Date.now() < deadline) {
    try {
      const state = await readTabListingState(tabId);
      if (predicate(state)) return state;
    } catch { /* Navigation may temporarily interrupt scripting */ }
    await delay(100);
  }
  return null;
}

function transitionDeadline(jobDeadline) {
  // Leave time to return the observed failure and its trace to the Host.
  return Math.max(Date.now() + 1, Math.min(jobDeadline - 4_000, Date.now() + 30_000));
}

async function strictTransitionFailure(job, state, error, trace) {
  await trace.finish('returned');
  const url = cleanRoute(state.url) || cleanRoute(job.url);
  const parsedUrl = new URL(url);
  return {
    version: 2, lease: job.lease, requestId: job.requestId, storeKey: job.storeKey,
    requestedShop: job.requestedShop, requestedPage: job.requestedPage,
    observedContext: {
      shop: { origin: parsedUrl.origin, pathname: parsedUrl.pathname, shopId: null },
      shopTab: state.shopTab, sort: state.sortConfirmed ? 'latest' : 'other',
      sortConfirmed: state.sortConfirmed, listingFound: state.listingFound,
      pageIndex: state.observedPageIndex, url,
    },
    cursor: { in: job.cursor ?? null, out: job.cursor ?? null }, allowance: job.allowance,
    cards: [], observedAt: new Date().toISOString(), capturedAt: new Date().toISOString(),
    extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: false },
    access: state.access, error: state.access ? 'access-denied' : error,
    diagnostics: trace.value(),
  };
}

async function observedAfterTransition(tabId, deadline, predicate, fallback, trace) {
  const matched = await waitForStateCondition(tabId, transitionDeadline(deadline), predicate);
  if (matched) return { state: matched, confirmed: true };
  try {
    const state = await readTabListingState(tabId);
    await observeListingState(trace, state);
    return { state, confirmed: predicate(state) };
  } catch {
    await trace.record('observe', 'error', fallback.url);
    return { state: fallback, confirmed: false };
  }
}

async function strictCapture(job, trace) {
  const navigationStartedAt = Date.now();
  const deadline = navigationStartedAt + job.timeoutMs;
  const { tabId, blockedSnapshot, sameStoreReuse } = await controlledTab(job, deadline, trace);
  if (blockedSnapshot) {
    await trace.finish('returned');
    const cleaned = sanitizeSnapshot(blockedSnapshot);
    const parsedUrl = new URL(cleanRoute(cleaned.url) || job.url);
    return {
      version: 2, lease: job.lease, requestId: job.requestId, storeKey: job.storeKey,
      requestedShop: job.requestedShop, requestedPage: job.requestedPage,
      observedContext: {
        shop: { origin: parsedUrl.origin, pathname: parsedUrl.pathname, shopId: null },
        shopTab: cleaned.shopTab ?? 'not-shop', sort: 'unknown', sortConfirmed: false,
        listingFound: false, pageIndex: 0, url: cleanRoute(cleaned.url) || job.url,
      },
      cursor: { in: job.cursor ?? null, out: job.cursor ?? null }, allowance: job.allowance,
      cards: [], observedAt: new Date().toISOString(), capturedAt: new Date().toISOString(),
      extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: false },
      access: cleaned.access, error: 'access-denied', diagnostics: trace.value(),
    };
  }

  await waitForLoad(tabId, job.url, deadline, trace, sameStoreReuse);
  let state = await readTabListingState(tabId);
  await observeListingState(trace, state);

  if (state.access) {
    await trace.finish('returned');
    const parsedUrl = new URL(cleanRoute(state.url) || job.url);
    return {
      version: 2, lease: job.lease, requestId: job.requestId, storeKey: job.storeKey,
      requestedShop: job.requestedShop, requestedPage: job.requestedPage,
      observedContext: {
        shop: { origin: parsedUrl.origin, pathname: parsedUrl.pathname, shopId: null },
        shopTab: state.shopTab, sort: 'unknown', sortConfirmed: false,
        listingFound: false, pageIndex: 0, url: cleanRoute(state.url) || job.url,
      },
      cursor: { in: job.cursor ?? null, out: job.cursor ?? null }, allowance: job.allowance,
      cards: [], observedAt: new Date().toISOString(), capturedAt: new Date().toISOString(),
      extent: { hasMoreOnPage: false, pageExhausted: false, catalogEnd: false, empty: false },
      access: state.access, error: 'access-denied', diagnostics: trace.value(),
    };
  }

  // Direct URL entry: wait for DOM hydration, never click All Products/Latest.
  const listingReady = s => (s.shopTab === 'all-products' || s.shopTab === 'not-shop')
    && s.sortConfirmed && s.listingFound && !s.listingAmbiguous
    && (s.observedCardCount > 0 || s.empty);
  if (!listingReady(state)) {
    const transition = await observedAfterTransition(tabId, deadline,
      s => s.access !== null || listingReady(s), state, trace);
    state = transition.state;
    await observeListingState(trace, state);
  }
  if (state.access) return strictTransitionFailure(job, state, 'access-denied', trace);
  if (state.shopTab !== 'all-products' && state.shopTab !== 'not-shop') {
    return strictTransitionFailure(job, state, 'missing-listing', trace);
  }
  if (!state.sortConfirmed) return strictTransitionFailure(job, state, 'sort-unverified', trace);
  if (!listingReady(state)) return strictTransitionFailure(job, state,
    state.listingAmbiguous ? 'ambiguous-listing' : 'missing-listing', trace);

  if (state.observedPageIndex !== job.requestedPage) {
    return strictTransitionFailure(job, state, 'wrong-page', trace);
  }
  if (!state.listingFound && !state.empty) {
    throw new Error(state.listingAmbiguous ? 'Ambiguous listing root' : 'Listing root not found');
  }
  if (!state.sortConfirmed) {
    throw new Error('Sort order Latest could not be confirmed');
  }

  // Execute incremental reader with allowance and cursor
  const executions = await chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN',
    args: [{ allowance: job.allowance, cursor: job.cursor ?? null }],
    func: readListingChunk,
  });
  const chunk = executions.find(item => item.frameId === 0)?.result;
  if (!chunk) throw new Error('No chunk result from listing reader');

  await trace.finish('returned');
  const cleaned = sanitizeSnapshot({
    url: chunk.observedContext.url, access: chunk.access, empty: chunk.extent.empty,
    endEvidence: chunk.extent.catalogEnd, sortConfirmed: chunk.observedContext.sortConfirmed,
    shopTab: chunk.observedContext.shopTab, cards: chunk.cards,
  });
  const parsedUrl = new URL(cleanRoute(chunk.observedContext.url) || job.url);
  const nameRead=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:()=>{
    const header=document.querySelector('.shop-page__info-name,.shop-page__info h1,.shop-page__info h2,[data-testid="shop-name"]');
    const name=header?.textContent?.trim()||document.querySelector('meta[property="og:title"]')?.getAttribute('content')?.split(/[,|]/)[0]?.trim();
    return name&&name.length<=200?name:null;
  }});
  const shopName=nameRead.find(item=>item.frameId===0)?.result;
  const errorCode = chunk.status === 'ok' ? 'none' : chunk.status;
  const productShopIds = new Set();
  for (const card of cleaned.cards) {
    try {
      const path = new URL(card.href).pathname;
      const identity = path.match(/\/product\/(\d+)\/(\d+)/) || path.match(/-i\.(\d+)\.(\d+)/);
      if (identity?.[1]) productShopIds.add(identity[1]);
    } catch { /* Invalid card identities are rejected by the Host schema. */ }
  }
  const observedShopId = productShopIds.size === 1 ? [...productShopIds][0] : null;

  return {
    version: 2, lease: job.lease, requestId: job.requestId, storeKey: job.storeKey,
    ...(typeof shopName==='string'&&shopName?{shopName}:{}),
    requestedShop: job.requestedShop, requestedPage: job.requestedPage,
    observedContext: {
      shop: { origin: parsedUrl.origin, pathname: parsedUrl.pathname, shopId: observedShopId },
      shopTab: chunk.observedContext.shopTab,
      sort: chunk.observedContext.sortConfirmed ? 'latest' : 'other',
      sortConfirmed: chunk.observedContext.sortConfirmed,
      listingFound: chunk.observedContext.listingFound,
      pageIndex: chunk.observedContext.pageIndex,
      url: cleanRoute(chunk.observedContext.url) || cleanRoute(job.url),
    },
    cursor: chunk.cursor, allowance: job.allowance, cards: cleaned.cards,
    observedAt: chunk.observedAt || new Date().toISOString(),
    capturedAt: chunk.capturedAt || new Date().toISOString(),
    extent: chunk.extent, access: chunk.access, error: errorCode,
    diagnostics: trace.value(),
  };
}

async function loadBuildIdentity() {
  try {
    const url = typeof chrome !== 'undefined' && chrome.runtime?.getURL
      ? chrome.runtime.getURL('build-identity.json')
      : './build-identity.json';
    const res = await fetch(url);
    if (res.ok) return await res.json();
  } catch { /* ignore */ }
  return null;
}

let handshakeCompleted = false;

async function ensureHandshake(pairing) {
  if (handshakeCompleted) return;
  const buildIdentity = await loadBuildIdentity();
  if (!buildIdentity?.buildHash) {
    throw new Error('Extension build identity missing');
  }
  const body = JSON.stringify({
    version: 1,
    extensionId: chrome.runtime.id,
    buildHash: buildIdentity.buildHash,
    candidateId: buildIdentity.candidateId ?? 'shopee-v2-poc-candidate',
    timestamp: new Date().toISOString(),
  });
  const response = await signedFetch(pairing, 'POST', '/v1/handshake', body);
  if (response.status === 200) {
    handshakeCompleted = true;
  } else if (response.status === 409) {
    throw new Error('Host rejected extension build handshake (build mismatch)');
  } else {
    throw new Error(`Host rejected extension handshake (${response.status})`);
  }
}

async function sendResult(pairing, result) {
  const body = JSON.stringify(result);
  if (bytes(body).byteLength > MAX_BODY_BYTES) throw new Error('Result body exceeds size cap');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await signedFetch(pairing, 'POST', '/v1/result', body);
      if (response.status !== 200) throw new Error(`Host rejected result (${response.status})`);
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}
function schedule(ms = 500) {
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(() => { void poll(); }, ms);
}
async function poll() {
  if (running) return;
  running = true;
  let stage = 'pairing';
  let trace;
  try {
    const { pairing } = await chrome.storage.local.get('pairing');
    if (!validPairing(pairing)) return;
    const { activeLease } = await chrome.storage.session.get('activeLease');
    if (activeLease?.expiresAt > Date.now()) { schedule(2_000); return; }
    if (activeLease) await chrome.storage.session.remove('activeLease');
    stage = 'handshake';
    await ensureHandshake(pairing);
    stage = 'job';
    const response = await signedFetch(pairing, 'GET', '/v1/job');
    if (response.status === 204) { schedule(); return; }
    if (response.status !== 200 || bytes(response.raw).byteLength > MAX_BODY_BYTES) throw new Error(`Invalid Host job response (${response.status})`);
    const job = JSON.parse(response.raw);
    if (validCloseCommand(job)) {
      stage = 'close';
      await closeControlledTab(pairing, job);
      schedule(50);
      return;
    }
    if (!validJob(job)) throw new Error('Invalid Host job');
    if (job.version === 3 && job.type === 'hybrid-json-fetch') {
      await chrome.storage.session.set({ activeLease: {
        lease: job.lease, requestId: job.requestId, storeKey: job.storeKey ?? 'hybrid', pageIndex: 0,
        expiresAt: Date.now() + job.timeoutMs + 1_500,
      } });
      stage = 'capture';
      const result = await runHybridJsonFetch(job);
      stage = 'result';
      await sendResult(pairing, result);
      await chrome.storage.session.remove(['activeLease', 'collectorErrorStage', 'collectorError']);
      schedule(50);
      return;
    }
    const jobPageIndex = job.version === 2 ? job.requestedPage : job.pageIndex;
    await chrome.storage.session.set({ activeLease: {
      lease: job.lease, requestId: job.requestId, storeKey: job.storeKey, pageIndex: jobPageIndex,
      expiresAt: Date.now() + job.timeoutMs + 1_500,
    } });
    stage = 'capture';
    trace = new CollectorTrace({ ...job, pageIndex: jobPageIndex }, value => chrome.storage.local.set({ lastCaptureDiagnostics: value }));
    await trace.record('job', 'before', job.url);
    const result = job.version === 2 ? await strictCapture(job, trace) : await capture(job, trace);
    stage = 'result';
    await sendResult(pairing, result);
    await chrome.storage.session.remove(['activeLease', 'collectorErrorStage', 'collectorError']);
    schedule(50);
  } catch (error) {
    handshakeCompleted = false;
    if (trace && stage === 'capture') await trace.finish('capture-error');
    // Stay quiet and retry at the next bounded wake. Access pages are returned once by capture, never reloaded here.
    const message = String(error instanceof Error ? error.message : error).replace(/https?:\/\/\S+/g, '[url]').slice(0, 160);
    await chrome.storage.session.set({ collectorErrorStage: stage, collectorError: message });
    schedule(2_000);
  } finally { running = false; }
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  void chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  void chrome.alarms.create('collector-wake', { periodInMinutes: 0.4 + Math.random() * 0.3 });
  void chrome.runtime.openOptionsPage();
  void poll();
});
chrome.runtime.onStartup.addListener(() => {
  void chrome.alarms.get('collector-wake').then(alarm => {
    if (!alarm) return chrome.alarms.create('collector-wake', { periodInMinutes: 0.4 + Math.random() * 0.3 });
  });
  void poll();
});
chrome.runtime.onMessage.addListener(message => { if (message?.type === 'paired') void poll(); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'collector-wake') void poll(); });
chrome.tabs.onRemoved.addListener(tabId => {
  void chrome.storage.session.get('controlledTabId').then(value => {
    if (value.controlledTabId === tabId) return chrome.storage.session.set({ controlledTabRemoved: tabId })
      .then(() => chrome.storage.session.remove('controlledTabId'));
  });
});
chrome.action.onClicked.addListener(() => { void chrome.runtime.openOptionsPage(); });
