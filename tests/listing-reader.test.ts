import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { readListingState, readListingChunk } from '../src/listing-reader.js';

let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });

test('current all-product container binds sibling sort and pagination to its grid', async () => {
  const page = await browser.newPage();
  try {
    await page.route('https://shopee.co.th/**', route => route.fulfill({ contentType: 'text/html', body: `
      <nav><a class="active">Home</a><a>All Products</a></nav>
      <div class="shop-decoration"><div data-sqe="item"><a href="https://shopee.co.th/product/999/99">Other</a></div></div>
      <div class="shop-page_product-list"><div class="shop-all-product-view">
        <fieldset class="shopee-sort-bar"><button aria-pressed="true">Latest</button></fieldset>
        <div class="shop-search-result-view"><div class="shop-search-result-view__item">
          <a href="https://shopee.co.th/product/1/7">Listing item</a></div></div>
        <div class="shopee-page-controller"><button class="shopee-button-solid--primary">3</button>
          <button class="shopee-icon-button--right" disabled>Next</button></div>
      </div></div>` }));
    // Requested page disagrees: the observed paginator must win over the URL.
    await page.goto('https://shopee.co.th/test?page=0&sortBy=ctime&tab=0');
    const state = await page.evaluate(readListingState);
    assert.equal(state.observedPageIndex, 2);
    assert.equal(state.nextDisabled, true);
    assert.equal(state.observedCardCount, 1);
    assert.equal(state.sortConfirmed, true);
    assert.equal(state.shopTab, 'home', 'mismatched requested page cannot elevate stale Home');
    const chunk = await page.evaluate(readListingChunk, { allowance: 1 });
    assert.equal(chunk.observedContext.pageIndex, 2);
    assert.deepEqual(chunk.cards.map(card => card.href), ['https://shopee.co.th/product/1/7']);
    assert.equal(chunk.extent.catalogEnd, true);
  } finally { await page.close(); }
});

test('a Latest control outside the listing cannot validate its sort', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<button aria-pressed="true">Latest</button>
      <div class="shop-search-result-view"><div data-sqe="item"><a href="https://shopee.co.th/product/1/7">Item</a></div></div>`);
    assert.equal((await page.evaluate(readListingState)).sortConfirmed, false);
    assert.equal((await page.evaluate(readListingChunk, { allowance: 1 })).observedContext.sortConfirmed, false);
  } finally { await page.close(); }
});

test('a short listing with an enabled Next is not catalog exhaustion', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(generate60CardsHtml(10));
    const result = await page.evaluate(readListingChunk, { allowance: 30 });
    assert.equal(result.cards.length, 10);
    assert.equal(result.extent.pageExhausted, true);
    assert.equal(result.extent.catalogEnd, false);
  } finally { await page.close(); }
});

function generate60CardsHtml(count = 60, options: { hasRecommendations?: boolean; nextDisabled?: boolean; omitNext?: boolean } = {}) {
  const cardsHtml = Array.from({ length: count }, (_, i) => {
    const id = i + 1;
    return `
      <div class="shop-search-result-view__item" id="card-${id}" style="width: 100px; height: 100px;">
        <div data-sqe="item">
          <a href="https://shopee.co.th/product/1/${id}">
            <span data-sqe="name">Product ${id}</span>
          </a>
          <p>ขายแล้ว ${id * 10} ชิ้น</p>
        </div>
      </div>
    `;
  }).join('');

  const recsHtml = options.hasRecommendations ? `
    <div class="st-recommendations" id="recommendations" style="width: 500px; height: 200px;">
      <h2>Recommended for you</h2>
      <div class="shop-search-result-view__item" id="rec-1" style="width: 100px; height: 100px;">
        <a href="https://shopee.co.th/product/999/9991"><span data-sqe="name">Rec 1</span></a>
        <button class="shopee-icon-button--right">Next Rec</button>
      </div>
    </div>
  ` : '';

  const nextAttr = options.nextDisabled ? 'disabled="disabled"' : '';
  const nextButton = options.omitNext ? '' : `<button class="shopee-page-controller__next-btn" ${nextAttr}>Next</button>`;

  return `
    <!doctype html>
    <html>
    <head><meta charset="utf-8"></head>
    <body style="margin: 0; padding: 0;">
      <nav>
        <button aria-selected="true" class="active">สินค้าทั้งหมด</button>
      </nav>
      <div class="shop-search-result-view" style="width: 800px; min-height: 1000px;">
        <div class="shopee-sort-by-options">
          <button class="shopee-sort-by-options__option--selected" aria-pressed="true">ล่าสุด</button>
        </div>
        <div class="shopee-page-controller">
          <button class="shopee-button-solid--primary" aria-current="page">1</button>
          ${nextButton}
        </div>
        <div class="product-grid">
          ${cardsHtml}
        </div>
      </div>
      ${recsHtml}
    </body>
    </html>
  `;
}

function canonicalQueryListingHtml(options: { latest?: boolean; ambiguous?: boolean } = {}) {
  const latest = options.latest ?? true;
  const grid = `<div class="shop-search-result-view" style="width:800px;min-height:400px">
    <div class="shop-search-result-view__item" style="width:100px;height:100px"><div data-sqe="item">
      <a href="https://shopee.co.th/product/1/7"><span data-sqe="name">Canonical query item</span></a>
    </div></div></div>`;
  return `<!doctype html><body><nav>
    <button style="width:100px;height:30px" aria-current="page" class="active">Home</button>
    <button style="width:100px;height:30px" aria-current="false">All Products</button>
    </nav><div class="shop-page-product">
      <button style="width:100px;height:30px" aria-pressed="${latest ? 'true' : 'false'}" class="${latest ? 'shopee-sort-by-options__option--selected' : ''}">Latest</button>
      <button style="width:100px;height:30px" aria-pressed="${latest ? 'false' : 'true'}">Popular</button>${grid}${options.ambiguous ? grid : ''}
      <button style="width:40px;height:30px" class="shopee-button-solid--primary" aria-current="page">1</button>
    </div></body>`;
}

test('canonical query + unique listing + Latest establishes listing context despite stale Home styling', async () => {
  const page = await browser.newPage();
  try {
    await page.route('https://shopee.co.th/**', route => route.fulfill({
      contentType: 'text/html', body: canonicalQueryListingHtml(),
    }));
    await page.goto('https://shopee.co.th/poseehome.th?page=0&sortBy=ctime&tab=0');
    const state = await page.evaluate(readListingState);
    assert.equal(state.shopTab, 'all-products', JSON.stringify(state));
    assert.equal(state.listingFound, true);
    assert.equal(state.sortConfirmed, true);
    assert.equal(state.observedPageIndex, 0);
    const chunk = await page.evaluate(readListingChunk, { allowance: 1, cursor: null });
    assert.equal(chunk.status, 'ok');
    assert.equal(chunk.observedContext.shopTab, 'all-products');
    assert.equal(chunk.cards.length, 1);
  } finally { await page.close(); }
});

test('query-only context never elevates base Home, Popular, or ambiguous grids', async () => {
  for (const scenario of ['base', 'popular', 'ambiguous'] as const) {
    const page = await browser.newPage();
    try {
      await page.route('https://shopee.co.th/**', route => route.fulfill({
        contentType: 'text/html',
        body: canonicalQueryListingHtml({ latest: scenario !== 'popular', ambiguous: scenario === 'ambiguous' }),
      }));
      const url = scenario === 'base'
        ? 'https://shopee.co.th/poseehome.th'
        : 'https://shopee.co.th/poseehome.th?page=0&sortBy=ctime&tab=0';
      await page.goto(url);
      const state = await page.evaluate(readListingState);
      assert.equal(state.shopTab, 'home', scenario);
      if (scenario === 'popular') assert.equal(state.sortConfirmed, false);
      if (scenario === 'ambiguous') assert.equal(state.listingAmbiguous, true);
    } finally { await page.close(); }
  }
});

test('A2: readListingState performs lightweight inspection without reading card details', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60, { hasRecommendations: true }));

    const state = await page.evaluate(readListingState);
    assert.equal(state.access, null);
    assert.equal(state.shopTab, 'all-products');
    assert.equal(state.sortConfirmed, true);
    assert.equal(state.listingFound, true);
    assert.equal(state.listingAmbiguous, false);
    assert.equal(state.observedPageIndex, 0);
    // Recommendations excluded: exactly 60 cards counted in the shop listing
    assert.equal(state.observedCardCount, 60);
    assert.equal(state.empty, false);
    assert.equal(state.hasNext, true);
    assert.equal(state.nextDisabled, false);
  } finally {
    await page.close();
  }
});

test('A3: document-level empty text without a shop listing root remains unknown', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><body><h1>no products found</h1></body>');
    const state = await page.evaluate(readListingState);
    assert.equal(state.listingFound, false);
    assert.equal(state.empty, false);
    const result = await page.evaluate(readListingChunk, { allowance: 10, cursor: null });
    assert.equal(result.status, 'missing-listing');
    assert.equal(result.extent.empty, false);
    assert.equal(result.extent.catalogEnd, false);
  } finally {
    await page.close();
  }
});

test('A3: empty listing is only recognized inside an observed product grid', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(`<!doctype html><nav><button aria-pressed="true" class="active">สินค้าทั้งหมด</button></nav>
      <div class="shop-search-result-view"><button aria-pressed="true">ล่าสุด</button>
        <div class="shopee-search-empty-result-section">ไม่พบสินค้า</div></div>`);
    const state = await page.evaluate(readListingState);
    assert.equal(state.listingFound, true);
    assert.equal(state.shopTab, 'all-products');
    assert.equal(state.sortConfirmed, true);
    assert.equal(state.empty, true);
    const result = await page.evaluate(readListingChunk, { allowance: 10, cursor: null });
    assert.equal(result.status, 'ok');
    assert.equal(result.extent.empty, true);
    assert.equal(result.extent.catalogEnd, true);
  } finally {
    await page.close();
  }
});

test('A2: recommendations and external Next buttons outside the grid are excluded', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    // Listing next is disabled, but recommendations section has a button called Next
    await page.setContent(generate60CardsHtml(10, { hasRecommendations: true, nextDisabled: true }));

    const state = await page.evaluate(readListingState);
    assert.equal(state.observedCardCount, 10);
    assert.equal(state.nextDisabled, true, 'recommendation Next button must not mark listing Next as enabled');
    assert.equal(state.hasNext, false);
    assert.equal(state.endEvidence, true);
  } finally {
    await page.close();
  }
});

test('A2: populated listing without a paginator remains open for direct page query', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(30, { omitNext: true }));

    const state = await page.evaluate(readListingState);
    assert.equal(state.observedCardCount, 30);
    assert.equal(state.hasNext, false);
    assert.equal(state.nextDisabled, false);
    assert.equal(state.endEvidence, false);

    const chunk = await page.evaluate(readListingChunk, { allowance: 30, cursor: null });
    assert.equal(chunk.status, 'ok');
    assert.equal(chunk.extent.hasMoreOnPage, false);
    assert.equal(chunk.extent.pageExhausted, true);
    assert.equal(chunk.extent.catalogEnd, false);
  } finally {
    await page.close();
  }
});

test('A2: a fully read partial listing is positive final-page evidence without a paginator', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(25, { omitNext: true }));

    const state = await page.evaluate(readListingState);
    assert.equal(state.observedCardCount, 25);
    assert.equal(state.nextDisabled, false);
    assert.equal(state.endEvidence, false, 'lightweight state cannot claim completion before the page is read');

    const chunk = await page.evaluate(readListingChunk, { allowance: 30, cursor: null });
    assert.equal(chunk.status, 'ok');
    assert.equal(chunk.cards.length, 25);
    assert.equal(chunk.extent.hasMoreOnPage, false);
    assert.equal(chunk.extent.pageExhausted, true);
    assert.equal(chunk.extent.catalogEnd, true);
  } finally {
    await page.close();
  }
});

test('A2: 60-card grid reads incrementally in true order without skipping items (30 + 30)', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    // Install spy in window to track exact extraction invocations
    await page.evaluate(() => {
      (window as any).__extractedSpies = [];
      (window as any).__detailedReadSpy = (id: string, idx: number) => {
        (window as any).__extractedSpies.push({ id, idx });
      };
    });

    // Chunk 1: allowance = 30, no cursor
    const chunk1 = await page.evaluate(readListingChunk, { allowance: 30, cursor: null });
    assert.equal(chunk1.status, 'ok');
    assert.equal(chunk1.cards.length, 30);
    assert.equal(chunk1.cursor.out?.cardOffset, 30);
    assert.equal(chunk1.cursor.out?.lastItemId, '30');
    assert.equal(chunk1.extent.hasMoreOnPage, true);
    assert.equal(chunk1.extent.pageExhausted, false);
    // Check order 1..30
    assert.deepEqual(
      chunk1.cards.map(c => c.href),
      Array.from({ length: 30 }, (_, i) => `https://shopee.co.th/product/1/${i + 1}`)
    );

    const spies1 = await page.evaluate(() => (window as any).__extractedSpies);
    assert.equal(spies1.length, 30, 'Chunk 1 must perform exactly 30 detailed reads, never 60');

    // Reset spy for Chunk 2
    await page.evaluate(() => { (window as any).__extractedSpies = []; });

    // Chunk 2: allowance = 30, cursor from chunk 1
    const chunk2 = await page.evaluate(readListingChunk, { allowance: 30, cursor: chunk1.cursor.out });
    assert.equal(chunk2.status, 'ok');
    assert.equal(chunk2.cards.length, 30);
    assert.equal(chunk2.cursor.out?.cardOffset, 60);
    assert.equal(chunk2.cursor.out?.lastItemId, '60');
    assert.equal(chunk2.extent.hasMoreOnPage, false);
    assert.equal(chunk2.extent.pageExhausted, true);
    // Check order 31..60
    assert.deepEqual(
      chunk2.cards.map(c => c.href),
      Array.from({ length: 30 }, (_, i) => `https://shopee.co.th/product/1/${i + 31}`)
    );

    const spies2 = await page.evaluate(() => (window as any).__extractedSpies);
    assert.equal(spies2.length, 30, 'Chunk 2 must perform exactly 30 detailed reads, never reading earlier cards');

    // Verify all 60 items read with zero duplicates and zero skipped
    const allHrefs = [...chunk1.cards, ...chunk2.cards].map(c => c.href);
    assert.equal(new Set(allHrefs).size, 60);
  } finally {
    await page.close();
  }
});

test('A2: lazy cards arriving after the first bounded chunk cannot produce false page exhaustion', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(30));
    const lazyCards = Array.from({ length: 30 }, (_, i) => {
      const id = i + 31;
      return `<div class="shop-search-result-view__item" id="card-${id}" style="width:100px;height:100px">
        <div data-sqe="item"><a href="https://shopee.co.th/product/1/${id}"><span data-sqe="name">Product ${id}</span></a></div>
      </div>`;
    }).join('');
    await page.evaluate((html) => {
      const lastCard = document.querySelector<HTMLElement>('#card-30');
      if (!lastCard) throw new Error('Fixture boundary card is missing');
      lastCard.scrollIntoView = () => {
        document.querySelector('.product-grid')!.insertAdjacentHTML('beforeend', html);
      };
    }, lazyCards);

    const firstChunk = await page.evaluate(readListingChunk, { allowance: 30, cursor: null });
    assert.equal(firstChunk.cards.length, 30);
    assert.equal(await page.locator('#card-60').count(), 1, 'scrolling the bounded chunk boundary exposes the lazy cards');
    assert.equal(firstChunk.extent.hasMoreOnPage, true, 'the stale pre-scroll candidate list must not close the page');
    assert.equal(firstChunk.extent.pageExhausted, false);

    const secondChunk = await page.evaluate(readListingChunk, { allowance: 30, cursor: firstChunk.cursor.out });
    assert.equal(secondChunk.status, 'ok');
    assert.deepEqual(secondChunk.cards.map(card => card.href),
      Array.from({ length: 30 }, (_, i) => `https://shopee.co.th/product/1/${i + 31}`));
    assert.equal(secondChunk.extent.pageExhausted, true);
  } finally {
    await page.close();
  }
});

test('A2: allowance bounds and remaining=0 perform strictly bounded reads', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    await page.evaluate(() => {
      (window as any).__extractedSpies = [];
      (window as any).__detailedReadSpy = (id: string, idx: number) => {
        (window as any).__extractedSpies.push({ id, idx });
      };
    });

    // 1. remaining = 0 / allowance = 0
    const zeroChunk = await page.evaluate(readListingChunk, { allowance: 0, cursor: null });
    assert.equal(zeroChunk.status, 'ok');
    assert.equal(zeroChunk.cards.length, 0);
    assert.equal(zeroChunk.extent.hasMoreOnPage, true);
    const zeroSpies = await page.evaluate(() => (window as any).__extractedSpies);
    assert.equal(zeroSpies.length, 0, 'allowance=0 must perform zero detailed card reads');

    // 2. allowance = 1
    const oneChunk = await page.evaluate(readListingChunk, { allowance: 1, cursor: null });
    assert.equal(oneChunk.cards.length, 1);
    assert.equal(oneChunk.cards[0]!.href, 'https://shopee.co.th/product/1/1');
    const oneSpies = await page.evaluate(() => (window as any).__extractedSpies);
    assert.equal(oneSpies.length, 1, 'allowance=1 must perform exactly 1 detailed card read');

    // 3. allowance = 24
    await page.evaluate(() => { (window as any).__extractedSpies = []; });
    const twentyFourChunk = await page.evaluate(readListingChunk, { allowance: 24, cursor: null });
    assert.equal(twentyFourChunk.cards.length, 24);
    const tfSpies = await page.evaluate(() => (window as any).__extractedSpies);
    assert.equal(tfSpies.length, 24, 'allowance=24 must perform exactly 24 detailed card reads');
  } finally {
    await page.close();
  }
});

test('A2: stale cursor page mismatch is rejected immediately', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    // Page in DOM is 0 (button "1" active), but cursor is for page 1
    const staleResult = await page.evaluate(readListingChunk, {
      allowance: 30,
      cursor: { pageIndex: 1, cardOffset: 0 },
    });
    assert.equal(staleResult.status, 'stale-cursor');
    assert.equal(staleResult.cards.length, 0);
    assert.match(staleResult.error ?? '', /does not match observed page/);
  } finally {
    await page.close();
  }
});

test('A2: access barriers return immediately with zero cards and no detailed reads', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(`
      <!doctype html>
      <html>
      <body>
        <div class="captcha-box">
          <p>ยืนยันว่าคุณเป็นมนุษย์</p>
          <iframe src="https://shopee.co.th/verify/captcha/iframe" style="width: 300px; height: 300px;"></iframe>
        </div>
      </body>
      </html>
    `);

    const state = await page.evaluate(readListingState);
    assert.equal(state.access, 'captcha-required');

    const chunk = await page.evaluate(readListingChunk, { allowance: 30 });
    assert.equal(chunk.status, 'access-denied');
    assert.equal(chunk.access, 'captcha-required');
    assert.equal(chunk.cards.length, 0);
  } finally {
    await page.close();
  }
});

test('A2: Ambiguous listing roots (multiple grids) return ambiguous-listing status and 0 cards', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    const html = `
      <!doctype html>
      <html>
      <body style="margin:0;padding:0;">
        <nav><button aria-selected="true" class="active">สินค้าทั้งหมด</button></nav>
        <div class="shop-page-product">
          <div class="shop-search-result-view" id="grid1" style="width:100px;height:100px;">
            <div class="shop-search-result-view__item">
              <a href="https://shopee.co.th/product/1/1"><span data-sqe="name">P1</span></a>
            </div>
          </div>
          <div class="shop-search-result-view" id="grid2" style="width:100px;height:100px;">
            <div class="shop-search-result-view__item">
              <a href="https://shopee.co.th/product/1/2"><span data-sqe="name">P2</span></a>
            </div>
          </div>
        </div>
      </body>
      </html>
    `;
    await page.setContent(html);

    const state = await page.evaluate(readListingState);
    assert.equal(state.listingAmbiguous, true);
    assert.equal(state.listingFound, false);

    const chunk = await page.evaluate(readListingChunk, { allowance: 30, cursor: null });
    assert.equal(chunk.status, 'ambiguous-listing');
    assert.equal(chunk.cards.length, 0);
  } finally {
    await page.close();
  }
});

test('A2: Repeated readiness polling does not perform detailed card extraction or fiber inspection', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    await page.evaluate(() => {
      (window as any).__extractedSpies = [];
      (window as any).__detailedReadSpy = (id: string, idx: number) => {
        (window as any).__extractedSpies.push({ id, idx });
      };
    });

    for (let i = 0; i < 5; i++) {
      const state = await page.evaluate(readListingState);
      assert.equal(state.listingFound, true);
      assert.equal(state.observedCardCount, 60);
    }

    const spies = await page.evaluate(() => (window as any).__extractedSpies);
    assert.equal(spies.length, 0, 'Lightweight readiness polling must perform zero detailed card reads');
  } finally {
    await page.close();
  }
});

test('A2: A rich product card can retain one complete identity-matched anchor ctime', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(1));
    await page.evaluate(() => {
      const item = document.querySelector('.shop-search-result-view__item')!;
      const anchor = item.querySelector('a')! as HTMLAnchorElement & Record<string, unknown>;
      anchor['__reactFiberFixture'] = { memoizedProps: { shopid: 1, itemid: '1', ctime: 1700000000 } };
      for (let i = 0; i < 24; i++) item.appendChild(document.createElement('span'));
    });

    const chunk = await page.evaluate(readListingChunk, { allowance: 1, cursor: null });
    assert.equal(chunk.status, 'ok');
    assert.equal(chunk.cards.length, 1);
    assert.equal(chunk.cards[0]!.reactProbe?.truncated, false);
    assert.equal(chunk.cards[0]!.structured?.ctime, 1700000000);
  } finally {
    await page.close();
  }
});

test('A2: Distinct React branches stay bounded without invalidating an ordinary rich card', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(1));
    await page.evaluate(() => {
      const item = document.querySelector('.shop-search-result-view__item')!;
      const anchor = item.querySelector('a')! as HTMLAnchorElement & Record<string, unknown>;
      const shared = { memoizedProps: { shopid: 1, itemid: '1', ctime: 1700000000 } };
      anchor['__reactFiberFixture'] = shared;
      for (let i = 0; i < 40; i++) {
        const span = document.createElement('span') as HTMLSpanElement & Record<string, unknown>;
        span['__reactFiberFixture'] = { memoizedProps: {}, return: { memoizedProps: {}, return: shared } };
        item.appendChild(span);
      }
    });

    const chunk = await page.evaluate(readListingChunk, { allowance: 1, cursor: null });
    assert.equal(chunk.status, 'ok');
    assert.equal(chunk.cards.length, 1);
    assert.equal(chunk.cards[0]!.reactProbe?.truncated, false);
    assert.equal(chunk.cards[0]!.structured?.ctime, 1700000000);
  } finally {
    await page.close();
  }
});

test('A2: Multi-chunk read where total duration exceeds 30 seconds preserves valid per-card capturedAt timestamps', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    await page.evaluate(() => {
      document.querySelectorAll('.shop-search-result-view__item').forEach((item, idx) => {
        (item as any).__reactFiberFixture = {
          memoizedProps: { shopid: 1, itemid: String(idx + 1), ctime: 1700000000 + idx },
        };
      });
    });

    const chunk1 = await page.evaluate(readListingChunk, { allowance: 30, cursor: null });
    assert.equal(chunk1.status, 'ok');
    assert.equal(chunk1.cards.length, 30);
    // Compare timestamps from the same browser clock; Node's clock can differ by 1 ms on Windows.
    const chunk1Time = await page.evaluate(() => Date.now());

    for (const card of chunk1.cards) {
      assert.ok(card.reactProbe?.candidates);
      assert.ok(card.structured);
      const cardAge = chunk1Time - Date.parse(card.structured!.capturedAt);
      assert.ok(cardAge >= 0 && cardAge <= 5000, `Card capturedAt must match read time: ${cardAge}ms`);
    }

    await page.evaluate(() => {
      const realNow = Date.now;
      const offset = 35_000;
      const fakeNow = () => realNow() + offset;
      const OriginalDate = Date;
      class PatchedDate extends OriginalDate {
        constructor(...args: any[]) {
          if (args.length === 0) super(fakeNow());
          else super(...(args as [any]));
        }
        static override now() { return fakeNow(); }
      }
      (window as any).Date = PatchedDate;
    });

    const chunk2 = await page.evaluate(readListingChunk, { allowance: 30, cursor: chunk1.cursor.out });
    assert.equal(chunk2.status, 'ok');
    assert.equal(chunk2.cards.length, 30);

    const chunk2CaptureTime = Date.parse(chunk2.cards[0]!.structured!.capturedAt);
    const chunk1CaptureTime = Date.parse(chunk1.cards[0]!.structured!.capturedAt);
    const gap = chunk2CaptureTime - chunk1CaptureTime;
    assert.ok(gap >= 30_000, `Total elapsed time across chunks must exceed 30s (measured ${gap}ms)`);

    for (const card of chunk2.cards) {
      const diff = Math.abs(Date.parse(card.structured!.capturedAt) - chunk2CaptureTime);
      assert.ok(diff <= 5000, 'Chunk 2 cards must have timestamps from chunk 2, not chunk 1');
    }
  } finally {
    await page.close();
  }
});

test('A2: Displaced or removed lastItemId triggers reordered-cards without guessing cursor forward', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    const result = await page.evaluate(readListingChunk, {
      allowance: 30,
      cursor: { pageIndex: 0, cardOffset: 30, lastItemId: '999' },
    });
    assert.equal(result.status, 'reordered-cards');
    assert.equal(result.cards.length, 0);
    assert.match(result.error ?? '', /Cursor continuity lost/);
  } finally {
    await page.close();
  }
});

test('A2: allowance=31 is strictly bounded to at most 30 cards', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    const chunk = await page.evaluate(readListingChunk, { allowance: 31, cursor: null });
    assert.equal(chunk.status, 'ok');
    assert.equal(chunk.cards.length, 30, 'allowance=31 must extract at most 30 cards');
    assert.equal(chunk.allowance, 30);
  } finally {
    await page.close();
  }
});

test('A2: cursor lastItemId at a different offset is rejected instead of skipping cards', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    const result = await page.evaluate(readListingChunk, {
      allowance: 30,
      cursor: { pageIndex: 0, cardOffset: 30, lastItemId: '20' },
    });
    assert.equal(result.status, 'reordered-cards');
    assert.equal(result.cards.length, 0);
    assert.equal(result.extent.pageExhausted, false);
  } finally {
    await page.close();
  }
});

test('A2: cursor offset beyond the observed listing is rejected, not clamped to false page exhaustion', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));

    const result = await page.evaluate(readListingChunk, {
      allowance: 30,
      cursor: { pageIndex: 0, cardOffset: 500 },
    });
    assert.equal(result.status, 'stale-cursor');
    assert.equal(result.cards.length, 0);
    assert.equal(result.extent.pageExhausted, false);
  } finally {
    await page.close();
  }
});

test('A2: changed cards before the cursor are rejected even when its last item stays at the same offset', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));
    const firstChunk = await page.evaluate(readListingChunk, { allowance: 30, cursor: null });

    await page.locator('#card-1 a').evaluate(anchor => {
      (anchor as HTMLAnchorElement).href = 'https://shopee.co.th/product/1/101';
    });

    const result = await page.evaluate(readListingChunk, { allowance: 30, cursor: firstChunk.cursor.out });
    assert.equal(result.status, 'reordered-cards');
    assert.equal(result.cards.length, 0);
    assert.equal(result.extent.pageExhausted, false);
  } finally {
    await page.close();
  }
});

test('A2: virtualized replacement of the processed window stops instead of skipping the missing cursor boundary', async () => {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(generate60CardsHtml(60));
    const firstChunk = await page.evaluate(readListingChunk, { allowance: 30, cursor: null });
    assert.equal(firstChunk.cards.length, 30);

    const nextWindow = Array.from({ length: 30 }, (_, i) => {
      const id = i + 31;
      return `<div class="shop-search-result-view__item" style="width:100px;height:100px">
        <div data-sqe="item"><a href="https://shopee.co.th/product/1/${id}"><span data-sqe="name">Product ${id}</span></a></div>
      </div>`;
    }).join('');
    await page.locator('.product-grid').evaluate((grid, html) => { grid.innerHTML = html; }, nextWindow);

    const result = await page.evaluate(readListingChunk, { allowance: 30, cursor: firstChunk.cursor.out });
    assert.equal(result.status, 'reordered-cards');
    assert.equal(result.cards.length, 0);
    assert.equal(result.extent.pageExhausted, false);
    assert.match(result.error ?? '', /last item 30/);
  } finally {
    await page.close();
  }
});
