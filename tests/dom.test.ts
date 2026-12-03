import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { readDomSnapshot } from '../src/dom.js';
import { normalizeCard } from '../src/parsing.js';
import { observationSchema, storeSchema } from '../src/contracts.js';

let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });
const store = storeSchema.parse({ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1' });

test('legacy snapshot uses canonical query and listing structure instead of stale Home styling', async () => {
  const page = await browser.newPage();
  try {
    const html = `<!doctype html><nav><button style="width:100px;height:30px" aria-current="page" class="active">Home</button>
      <button style="width:100px;height:30px" aria-current="false">All Products</button></nav><div class="shop-page-product">
      <button style="width:100px;height:30px" aria-pressed="true" class="shopee-sort-by-options__option--selected">Latest</button>
      <div class="shop-search-result-view"><div class="shop-search-result-view__item" style="width:100px;height:100px">
      <div data-sqe="item"><a href="https://shopee.co.th/product/1/2"><span data-sqe="name">Item</span></a></div>
      </div></div></div>`;
    await page.route('https://shopee.co.th/**', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('https://shopee.co.th/fixture?page=0&sortBy=ctime&tab=0');
    const canonical = await page.evaluate(readDomSnapshot);
    assert.equal(canonical.shopTab, 'all-products', JSON.stringify(canonical));
    await page.goto('https://shopee.co.th/fixture');
    assert.equal((await page.evaluate(readDomSnapshot)).shopTab, 'home');
  } finally { await page.close(); }
});

async function sample(scenario: string) {
  const page = await browser.newPage();
  try {
    // No external requests or user profiles. Exercise the serialized, self-contained reader.
    await page.route('**/*', route => route.abort());
    await page.setContent(`<button aria-pressed="true">ล่าสุด</button>
      <div class="shop-search-result-view"><div class="shop-search-result-view__item" id="card">
      <div data-sqe="item" id="inner"><a id="anchor" href="https://shopee.co.th/product/1/2">
      <span data-sqe="name">SYNTHETIC shoe</span></a><p>ExtraCOMM</p><p>ขายแล้ว 682 ชิ้น</p></div></div></div>`);
    await page.evaluate(scenario => {
      const card = document.getElementById('card')! as HTMLElement & Record<string, unknown>;
      const inner = document.getElementById('inner')! as HTMLElement & Record<string, unknown>;
      const anchor = document.getElementById('anchor')! as HTMLElement & Record<string, unknown>;
      const item = { shopid: 1, itemid: 2, ctime: 1700000000, historical_sold: 999999 };
      type Fiber = { memoizedProps: unknown; return?: Fiber; stateNode?: Element };
      const fiber: Fiber = { memoizedProps: { item } };
      card.dataset.accessorCalls = '0';
      if (scenario.startsWith('accessor-')) {
        const field = scenario.slice('accessor-'.length);
        const countCall = () => { card.dataset.accessorCalls = String(Number(card.dataset.accessorCalls) + 1); };
        const unreadable = (target: object, key: string, setterOnly = false) => Object.defineProperty(target, key, {
          enumerable: true, configurable: true,
          ...(setterOnly ? { set: countCall } : { get() { countCall(); return 1700000100; } }),
        });
        const localItem = { ...item };
        const localProps = { item_data: localItem };
        const localFiber: Fiber = { memoizedProps: localProps, return: fiber };
        card['__reactFiberFixture'] = localFiber;
        // A readable candidate must not conceal an unreadable, potentially conflicting one.
        anchor['__reactFiberFixture'] = fiber;
        if (field === 'ctime-setter') unreadable(localItem, 'ctime', true);
        else if (['ctime', 'shopid', 'itemid'].includes(field)) unreadable(localItem, field);
        else if (field === 'item_data') unreadable(localProps, field);
        else if (field === 'react-key') unreadable(card, '__reactFiberFixture');
        else unreadable(localFiber, field);
      }
      else if (scenario === 'inner') inner['__reactFiberFixture'] = fiber;
      else if (scenario === 'observed-item-data') {
        let chain: Fiber = { memoizedProps: { item_data: item }, stateNode: card };
        for (let i = 0; i < 40; i++) chain = { memoizedProps: { item_data: { ...item } }, return: chain };
        anchor['__reactFiberFixture'] = chain;
      }
      else if (scenario === 'anchor') anchor['__reactFiberFixture'] = fiber;
      else if (scenario === 'rich-card') {
        anchor['__reactFiberFixture'] = fiber;
        for (let i = 0; i < 24; i++) inner.appendChild(document.createElement('span'));
      }
      else if (scenario === 'fiber-rich-card') {
        anchor['__reactFiberFixture'] = fiber;
        for (let i = 0; i < 40; i++) {
          const span = document.createElement('span') as HTMLSpanElement & Record<string, unknown>;
          span['__reactFiberFixture'] = { memoizedProps: {}, return: { memoizedProps: {}, return: fiber } };
          inner.appendChild(span);
        }
      }
      else if (scenario === 'direct') card['__reactFiberFixture'] = { memoizedProps: item };
      else if (scenario === 'parent') card['__reactFiberFixture'] = {
        memoizedProps: { item: { shopid: 1, itemid: 2 } }, return: fiber,
      };
      else if (scenario === 'string') card['__reactFiberFixture'] = { memoizedProps: { data: { item_basic: { ...item, ctime: '1700000000' } } } };
      else if (scenario === 'invalid') card['__reactFiberFixture'] = { memoizedProps: { item: { ...item, ctime: 'not-a-date' } } };
      else if (scenario === 'invalid-then-valid') card['__reactFiberFixture'] = {
        memoizedProps: { item: { ...item, ctime: 'not-a-date' } }, return: fiber,
      };
      else if (scenario === 'unsupported') card['__reactFiberFixture'] = {
        memoizedProps: { item: { ...item, ctime: { secret: 'must-not-export' } } }, return: fiber,
      };
      else if (scenario === 'getter') {
        Object.defineProperty(item, 'ctime', { get() { throw new Error('must-not-invoke'); } });
        card['__reactFiberFixture'] = fiber;
      }
      else if (scenario === 'missing-shop') card['__reactFiberFixture'] = { memoizedProps: { item: { itemid: 2, ctime: item.ctime } } };
      else if (scenario === 'wrong-shop') card['__reactFiberFixture'] = { memoizedProps: { item: { ...item, shopid: 3 } } };
      else if (scenario === 'wrong-item') card['__reactFiberFixture'] = { memoizedProps: { item: { ...item, itemid: 3 } } };
      else if (scenario === 'candidate-budget' || scenario === 'fiber-budget') {
        let chain: Fiber = fiber;
        for (let i = 0; i < (scenario === 'candidate-budget' ? 9 : 61); i++) {
          chain = { memoizedProps: scenario === 'candidate-budget' ? { ...item, ctime: 1700000000 + i } : {}, return: chain };
        }
        card['__reactFiberFixture'] = chain;
      }
      else if (scenario === 'conflict') {
        card['__reactFiberFixture'] = fiber;
        inner['__reactFiberFixture'] = { memoizedProps: { item: { ...item, ctime: 1700000100 } } };
      } else if (scenario === 'cycle') { fiber.return = fiber; card['__reactFiberFixture'] = fiber; }
      else if (scenario === 'budget') {
        card['__reactFiberFixture'] = fiber;
        for (let i = 0; i < 100; i++) inner.appendChild(document.createElement('span'));
      } else if (scenario === 'outside') {
        card['__reactFiberFixture'] = { memoizedProps: {}, return: { ...fiber, stateNode: card.parentElement! } };
      } else card['__reactFiberFixture'] = fiber;
    }, scenario);
    const snapshot = await page.evaluate(readDomSnapshot);
    assert.equal(snapshot.cards.length, 1, 'nested card wrappers must not duplicate products');
    const card = snapshot.cards[0]!;
    // Chromium and Node clocks may differ by a few milliseconds; a fixture observation must follow its page capture.
    const captureTimes = [...(card.structured ? [card.structured.capturedAt] : []),
      ...(card.reactProbe?.candidates.map(candidate => candidate.capturedAt) ?? [])].map(Date.parse);
    const observedAt = new Date(Math.max(Date.now(), ...captureTimes)).toISOString();
    const observation = normalizeCard(card, store, observedAt, 0, undefined, null)!;
    observationSchema.parse(observation);
    assert.equal(observation.sales.value, 682);
    assert.equal(observation.evidence.historicalSold, null);
    const accessorCalls = await page.locator('#card').getAttribute('data-accessor-calls');
    return { card, observation, accessorCalls: Number(accessorCalls) };
  } finally { await page.close(); }
}

for (const scenario of ['outer', 'inner', 'anchor', 'rich-card', 'fiber-rich-card', 'direct', 'parent', 'string', 'cycle', 'invalid-then-valid', 'observed-item-data']) {
  test(`DOM ctime: ${scenario} keeps explicit identity and a valid date`, async () => {
    const { observation } = await sample(scenario);
    assert.equal(observation.postedAt, '2023-11-14T22:13:20.000Z');
    assert.equal(observation.evidence.date!.status, 'valid');
    if (scenario === 'string') assert.equal(observation.evidence.rawCtime, '1700000000');
  });
}
for (const scenario of ['missing-shop', 'wrong-shop', 'wrong-item', 'outside', 'getter']) {
  test(`DOM ctime: ${scenario} cannot supply a date`, async () => {
    assert.equal((await sample(scenario)).observation.postedAt, null);
  });
}
// Regression: collapsing accessor descriptors into "absent" lets another date pass as complete.
for (const field of ['ctime', 'ctime-setter', 'shopid', 'itemid', 'item_data', 'memoizedProps', 'return', 'stateNode', 'react-key']) {
  test(`DOM ctime: unreadable ${field} blocks a readable fallback without invoking accessors`, async () => {
    const { card, observation, accessorCalls } = await sample(`accessor-${field}`);
    assert.equal(accessorCalls, 0);
    assert.ok(card.reactProbe!.candidates.some(candidate => candidate.ctime === 1700000000));
    assert.equal(observation.postedAt, null);
    assert.equal(observation.evidence.date!.incomplete, true);
    assert.equal(observation.evidence.date!.status, 'invalid');
    assert.equal(card.reactProbe!.truncated, true);
    assert.deepEqual(card.reactProbe!.diagnostics!.limits, ['read-error']);
    assert.equal(card.structured, null);
  });
}
test('DOM ctime preserves invalid scalar evidence', async () => {
  const { observation } = await sample('invalid');
  assert.equal(observation.evidence.date!.status, 'invalid');
  assert.equal(observation.evidence.date!.candidates[0]!.raw, 'not-a-date');
});
test('DOM ctime does not silently choose between conflicting React dates', async () => {
  const { observation } = await sample('conflict');
  assert.equal(observation.postedAt, null);
  assert.equal(observation.evidence.date!.status, 'conflict');
  assert.equal(observation.evidence.date!.candidates.length, 2);
});
test('DOM ctime cannot trust a date from an incomplete bounded traversal', async () => {
  for (const scenario of ['budget', 'candidate-budget', 'fiber-budget', 'unsupported']) {
    const { card, observation } = await sample(scenario);
    assert.equal(observation.postedAt, null, scenario);
    assert.equal(observation.evidence.date!.incomplete, true, scenario);
    assert.ok(card.reactProbe!.candidates.length <= 8);
    assert.doesNotMatch(JSON.stringify(card), /must-not-export/);
  }
});
test('DOM diagnostics count unbound identities but never synthesize a shop ID', async () => {
  const { card, observation } = await sample('missing-shop');
  assert.equal(card.reactProbe!.missingShopId, 1);
  assert.deepEqual(card.reactProbe!.candidates, []);
  assert.equal(card.structured, null);
  assert.equal(observation.evidence.date!.status, 'missing');
});
test('v4 schema rejects duplicate locations, hidden inference and tampered incomplete dates', async () => {
  const { observation } = await sample('parent');
  assert.equal(observation.evidence.date!.candidates.length, 2);
  const noLocation = structuredClone(observation);
  delete noLocation.evidence.date!.candidates[0]!.location;
  assert.equal(observationSchema.safeParse(noLocation).success, false);
  const duplicate = structuredClone(observation);
  duplicate.evidence.date!.candidates[1]!.location = duplicate.evidence.date!.candidates[0]!.location;
  assert.equal(observationSchema.safeParse(duplicate).success, false);
  const incomplete = structuredClone(observation);
  incomplete.evidence.date!.incomplete = true;
  assert.equal(observationSchema.safeParse(incomplete).success, false);
});
