import { chromium } from 'playwright';
import type { BrowserContext, Page, Response } from 'playwright';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserMode, Config, Store } from './contracts.js';
import { readDomSnapshot } from './dom.js';
import { shopIdentity, structuredItems } from './parsing.js';
import type { RawCard, StructuredItem } from './parsing.js';
import { CaptureError, pageUrl } from './scanner.js';
import type { CapturedPage, PageAdapter } from './scanner.js';
import { acquireLock } from './files.js';

export async function openProfile(config: Config, mode: BrowserMode, profileDir: string): Promise<{ context: BrowserContext; close: () => Promise<void> }> {
  const release = acquireLock(profileDir, '.collector-owner.json');
  try {
    const context = await chromium.launchPersistentContext(profileDir, {
      channel: config.channel, headless: mode === 'headless',
      viewport: { width: 1440, height: 1000 }, locale: 'th-TH', timezoneId: 'Asia/Bangkok',
      args: mode === 'background' ? ['--start-minimized'] : [],
      acceptDownloads: false,
    });
    return { context, close: async () => { try { await context.close(); } finally { release(); } } };
  } catch (error) { release(); throw error; }
}

export class BrowserAdapter implements PageAdapter {
  constructor(private readonly page: Page, private readonly mode: BrowserMode, private readonly evidenceDir: string) {
    mkdirSync(evidenceDir, { recursive: true });
  }
  now(): number { return Date.now(); }
  async delay(ms: number): Promise<void> { await new Promise(resolve => setTimeout(resolve, ms)); }
  async failureEvidence(store: Store): Promise<string | null> { return this.screenshot(`${store.key}-failure-${Date.now()}.png`); }
  private async screenshot(filename: string): Promise<string | null> {
    try {
      await this.page.screenshot({ path: join(this.evidenceDir, filename), fullPage: true, timeout: 3000 });
      return filename;
    } catch { return null; }
  }

  async load(store: Store, pageIndex: number, timeoutMs: number): Promise<CapturedPage> {
    const deadline = Date.now() + timeoutMs;
    const facts = new Map<string, StructuredItem>();
    const pending = new Set<Promise<void>>();
    let resolvedShop: string | null = null;
    let requestSorted = false;
    let relevantDenied = false;
    let active = true;
    const handler = (response: Response) => {
      const url = new URL(response.url());
      if (url.hostname !== 'shopee.co.th' || !url.pathname.startsWith('/api/') || !/shop|search|recommend/.test(url.pathname)) return;
      if (response.status() === 403 || response.status() === 429) relevantDenied = true;
      if (!response.ok() || !/json/i.test(response.headers()['content-type'] ?? '')) return;
      if (Number(response.headers()['content-length'] ?? 0) > 5_000_000) return;
      const receivedAt = new Date().toISOString();
      const task = (async () => {
        try {
          const text = await response.text();
          if (!active || text.length > 5_000_000) return;
          const body: unknown = JSON.parse(text);
          const items = structuredItems(body, receivedAt);
          for (const fact of items) facts.set(`${fact.shopId}:${fact.itemId}`, fact);
          const mapped = shopIdentity(body, store);
          if (mapped) resolvedShop = mapped;
          if (items.length && (url.searchParams.get('sort_by') === 'ctime' || url.searchParams.get('sortBy') === 'ctime')) requestSorted = true;
        } catch { /* Unparseable response is not silently treated as successful extraction. */ }
      })();
      pending.add(task);
      void task.finally(() => pending.delete(task));
    };
    this.page.on('response', handler);
    try {
      if (this.mode === 'foreground') await this.page.bringToFront();
      const response = await this.page.goto(pageUrl(store, pageIndex), { waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()) });
      if (response && [403, 429].includes(response.status())) throw new CaptureError('access-denied', `Store navigation returned HTTP ${response.status()}`);
      if (response && response.status() >= 500) throw new CaptureError('navigation-failed', `Store navigation returned HTTP ${response.status()}`, true);
      let snapshot = await this.page.evaluate(readDomSnapshot);
      let cardsSince: number | null = null;
      const seenCards = new Map<string, RawCard>();
      let stableBottom = 0;
      let renderComplete = false;
      while (Date.now() < deadline) {
        snapshot = await this.page.evaluate(readDomSnapshot);
        for (const card of snapshot.cards) seenCards.set(card.href, card);
        if (snapshot.access || snapshot.empty) { renderComplete = snapshot.empty; break; }
        if (snapshot.cards.length) {
          cardsSince ??= Date.now();
          // Retain cards seen before a virtualized grid removes them. Scroll to load lazy badges.
          const bottom = await this.page.evaluate(() => {
            window.scrollBy(0, Math.max(300, window.innerHeight * 0.7));
            return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 5;
          });
          stableBottom = bottom ? stableBottom + 1 : 0;
          if (Date.now() - cardsSince >= 1500 && pending.size === 0 && stableBottom >= 3) { renderComplete = true; break; }
        }
        await this.delay(Math.min(250, Math.max(1, deadline - Date.now())));
      }
      snapshot = await this.page.evaluate(readDomSnapshot);
      for (const card of snapshot.cards) seenCards.set(card.href, card);
      snapshot.cards = [...seenCards.values()];
      if (!snapshot.access && relevantDenied && !snapshot.cards.length) snapshot.access = 'access-denied';
      if (!snapshot.access && !snapshot.empty && !snapshot.cards.length) throw new CaptureError('dom-changed', 'No product grid or positive empty-results evidence before timeout');
      const evidence = await this.screenshot(`${store.key}-page-${pageIndex}-${Date.now()}.png`);
      return { ...snapshot, facts, capturedAt: new Date().toISOString(), resolvedShop, screenshot: evidence, sortConfirmed: snapshot.sortConfirmed || requestSorted, renderComplete };
    } catch (error) {
      if (error instanceof CaptureError) throw error;
      if (this.page.isClosed()) throw new CaptureError('browser-closed', 'Browser was closed');
      const message = String(error);
      throw new CaptureError('navigation-failed', message.slice(0, 2000), /Timeout|net::ERR_(CONNECTION|TIMED_OUT|NETWORK|NAME)/.test(message));
    } finally {
      active = false;
      this.page.off('response', handler);
    }
  }
}
