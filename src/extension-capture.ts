import type { DomSnapshot } from './dom.js';

export interface ExtensionCapture {
  schemaVersion: 1;
  source: 'extension-manual-v1';
  purpose: 'probe';
  capturedAt: string;
  pageIndex: number;
  snapshot: DomSnapshot;
}

export function createExtensionCapture(snapshot: DomSnapshot, capturedAt: string): ExtensionCapture {
  const page = new URL(snapshot.url);
  if (page.protocol !== 'https:' || page.hostname !== 'shopee.co.th' || page.port || page.username || page.password) {
    throw new Error('Open a Shopee Thailand store tab');
  }
  const index = page.searchParams.get('page') ?? '0';
  if (!snapshot.access && index !== '0') throw new Error('This probe accepts only the first store page');
  const route = (value: string) => {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.port || url.username || url.password) return '';
      if (url.hostname !== 'shopee.co.th' && url.hostname !== 'cf.shopee.co.th' && !/(^|\.)susercontent\.com$/.test(url.hostname)) return '';
      return `${url.origin}${url.pathname}`;
    } catch { return ''; }
  };
  if (snapshot.cards.length > 500) throw new Error('Too many cards for a one-page probe');
  const cards = snapshot.access ? [] : snapshot.cards.map(card => ({
    href: route(card.href), title: card.title.slice(0, 500), text: card.text.slice(0, 6000),
    images: card.images.slice(0, 64).map(image => ({ src: route(image.src), alt: image.alt.slice(0, 1000), title: image.title.slice(0, 1000) })),
    structured: card.structured ? {
      shopId: card.structured.shopId, itemId: card.structured.itemId,
      ctime: card.structured.ctime, historicalSold: null, periodSold: null,
      capturedAt: card.structured.capturedAt, source: 'react' as const,
    } : null,
    ...(card.reactProbe ? { reactProbe: {
      version: 1 as const, missingShopId: card.reactProbe.missingShopId,
      mismatchedIdentity: card.reactProbe.mismatchedIdentity, unsupportedCtime: card.reactProbe.unsupportedCtime,
      truncated: card.reactProbe.truncated || card.reactProbe.candidates.length > 8,
      ...(card.reactProbe.diagnostics ? { diagnostics: {
        nodes: card.reactProbe.diagnostics.nodes, fibers: card.reactProbe.diagnostics.fibers, objects: card.reactProbe.diagnostics.objects,
        limits: card.reactProbe.diagnostics.limits.slice(0, 7),
        shapes: card.reactProbe.diagnostics.shapes.slice(0, 12).map(shape => ({ location: shape.location, keys: shape.keys.slice(0, 16) })),
      } } : {}),
      candidates: card.reactProbe.candidates.slice(0, 8).map(fact => ({
        shopId: fact.shopId, itemId: fact.itemId, ctime: fact.ctime, source: 'react' as const,
        capturedAt: fact.capturedAt, location: fact.location,
        historicalSold: null, periodSold: null,
      })),
    } } : {}),
  }));
  return {
    schemaVersion: 1, source: 'extension-manual-v1', purpose: 'probe', capturedAt, pageIndex: 0,
    snapshot: { cards, access: snapshot.access, empty: snapshot.empty, endEvidence: snapshot.endEvidence,
      sortConfirmed: snapshot.sortConfirmed, url: route(snapshot.url) },
  };
}
