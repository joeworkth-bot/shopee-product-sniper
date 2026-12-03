import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { EXTENSION_PORT } from '../src/extension-protocol.js';
import { ExtensionTransport } from '../src/extension-transport.js';

async function pairingCode(child: ReturnType<typeof spawn>): Promise<string> {
 return new Promise<string>((resolveCode,rejectCode)=>{
  let output='',stderr='',settled=false;const fail=(reason:string)=>{if(settled)return;settled=true;clearTimeout(timer);rejectCode(new Error(reason+'; bounded stderr: '+stderr));};
  const timer=setTimeout(()=>fail('Pairing code timeout after existing 5000ms; exit='+child.exitCode),5000);
  child.stderr?.setEncoding('utf8');child.stderr?.on('data',chunk=>{stderr=(stderr+String(chunk)).slice(-8192);});
  child.stdout!.setEncoding('utf8');child.stdout!.on('data',chunk=>{output=(output+String(chunk)).slice(-8192);const match=output.match(/pairing code: (\d{8})/);if(match&&!settled){settled=true;clearTimeout(timer);resolveCode(match[1]!);}});
  child.once('error',error=>fail('Pairing child error: '+error.message));child.once('close',(code,signal)=>fail('Pairing child closed before code: '+code+'/'+signal));
 });
}

test('pairing server stops after five wrong codes without persisting a secret', { timeout: 10_000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'sniper-pairing-limit-'));
  const child = spawn(process.execPath, [resolve('dist/src/cli.js'), 'pair-extension', '--data', join(temp, 'data')], {
    cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const exited = new Promise<number | null>(resolveExit => child.once('exit', resolveExit));
  try {
    const code = await pairingCode(child);
    const extensionId = 'a'.repeat(32);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await fetch(`http://127.0.0.1:${EXTENSION_PORT}/v1/pair`, { method: 'POST',
        headers: { Origin: `chrome-extension://${extensionId}`, 'content-type': 'application/json' },
        body: JSON.stringify({ code: code === '00000000' ? '00000001' : '00000000', extensionId }) });
      assert.equal(response.status, 401);
    }
    assert.equal(await exited, 1);
    assert.equal(existsSync(join(temp, 'data', 'extension-collector', 'pairing.json')), false);
  } finally {
    if (child.exitCode === null) child.kill();
    assert.equal(dirname(resolve(temp)), resolve(tmpdir())); rmSync(temp, { recursive: true, force: true });
  }
});

test('automatic collector package polls one signed job and returns a sanitized MAIN-world snapshot', { timeout: 240_000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'sniper-collector-extension-'));
  let transport: ExtensionTransport | null = null;
  try {
    const moduleUrl = pathToFileURL(resolve('experiments/collector-extension/build.mjs')).href;
    const { buildCollectorExtension } = await import(moduleUrl) as { buildCollectorExtension: (target: string) => void };
    const bundle = join(temp, 'bundle');
    buildCollectorExtension(bundle);
    const buildIdentity = JSON.parse(readFileSync(join(bundle, 'build-identity.json'), 'utf8')) as {
      buildHash: string; candidateId: string;
    };
    const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8')) as {
      permissions: string[]; host_permissions: string[]; background: { service_worker: string; type: string };
    };
    assert.deepEqual(manifest.permissions, ['alarms', 'storage', 'scripting']);
    assert.deepEqual(manifest.host_permissions, ['https://shopee.co.th/*', `http://127.0.0.1:${EXTENSION_PORT}/*`]);
    assert.deepEqual(manifest.background, { service_worker: 'service-worker.js', type: 'module' });

    const context = await chromium.launchPersistentContext(join(temp, 'profile'), {
      channel: 'chromium', headless: true, ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-unsafe-extension-debugging', '--host-resolver-rules=MAP shopee.co.th 127.0.0.1', '--no-proxy-server'],
    });
    context.setDefaultTimeout(5_000);
    const shopeeNavigationCommits: string[] = [];
    context.on('page', page => page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      try { if (new URL(frame.url()).hostname === 'shopee.co.th') shopeeNavigationCommits.push(frame.url()); } catch { /* Ignore non-URLs. */ }
    }));
    try {
      const fixtureHtml = `<!doctype html>
        <meta charset="utf-8"><title>SYNTHETIC automatic collector fixture</title><h1 class="shop-page__info-name">SYNTHETIC verified shop</h1>
        <nav><button aria-pressed="true" class="active">สินค้าทั้งหมด</button></nav>
        <div class="shop-all-product-view"><button aria-pressed="true">ล่าสุด</button>
        <div class="shop-search-result-view" id="grid"><div class="shop-search-result-view__item">
          <div data-sqe="item" id="inner-1"><a href="/product/1/2?tracking=secret"><span data-sqe="name">SYNTHETIC shoe one</span></a><p>ExtraCOMM</p><p>ขายแล้ว 1.2พัน</p></div>
        </div></div></div><div style="height:2400px"></div><script async src="/slow-script.js"></script><script>
          document.getElementById('inner-1').__reactFiberFixture = {memoizedProps:{shopid:1,itemid:2,ctime:'1700000000',historical_sold:999,sold:9}};
          let virtualized = false;
          addEventListener('scroll', () => {
            if (virtualized) return; virtualized = true;
            document.getElementById('grid').innerHTML = '<div class="shop-search-result-view__item"><div data-sqe="item" id="inner-2"><a href="/product/1/3?tracking=secret"><span data-sqe="name">SYNTHETIC shoe two</span></a><p>ExtraCOMM</p><p>ขายแล้ว 8 ชิ้น</p></div></div>';
            document.getElementById('inner-2').__reactFiberFixture = {memoizedProps:{shopid:1,itemid:3,ctime:'1700000001',historical_sold:888,sold:8}};
          });
        </script>`;
      const recoveredHtml = fixtureHtml.replace('<title>SYNTHETIC automatic collector fixture</title>',
        '<title>SYNTHETIC automatic collector fixture</title><script>window.fixtureNavigation = 2;</script>');
      const recoveryShell = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC shop shell</title>
        <h1>Marshmellow Official Store</h1><button aria-pressed="true">ล่าสุด</button>
        <div class="shop-search-result-view"></div><script>window.fixtureNavigation = 1;</script>`;
      const captchaFixture = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC challenge</title>
        <h1>Verify you are human</h1><script>window.fixtureNavigation = 1;</script>`;
      const emptyFixture = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC empty shop</title>
        <h1>Marshmellow Official Store</h1><nav><button aria-pressed="true" class="active">สินค้าทั้งหมด</button></nav>
        <div class="shop-search-result-view"><button aria-pressed="true">ล่าสุด</button>
          <div class="shopee-search-empty-result-section">ไม่พบสินค้า</div></div>
        <script>window.fixtureNavigation = 1;</script>`;
      const secondPageHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC page two</title>
        <div class="shop-all-product-view"><button aria-pressed="true">ล่าสุด</button><div class="shop-search-result-view">
          <div class="shop-search-result-view__item"><div data-sqe="item">
            <a href="/product/1/4"><span data-sqe="name">SYNTHETIC page-two shoe</span></a>
            <p>ExtraCOMM</p><p>ขายแล้ว 4 ชิ้น</p>
          </div></div></div></div>`;
      const unsortedHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC unsorted shop</title>
        <button aria-pressed="true" id="popular">ยอดนิยม</button><button aria-pressed="false" id="latest">ล่าสุด</button>
        <div class="shop-search-result-view" id="grid"><div class="shop-search-result-view__item"><div data-sqe="item">
          <a href="/product/1/5"><span data-sqe="name">Old order</span></a><p>ExtraCOMM</p>
        </div></div></div><script>
          window.fixtureLatestClicks = 0;
          document.getElementById('latest').onclick = () => {
            window.fixtureLatestClicks++;
            document.getElementById('popular').setAttribute('aria-pressed', 'false');
            document.getElementById('latest').setAttribute('aria-pressed', 'true');
            setTimeout(() => { document.getElementById('grid').innerHTML =
              '<div class="shop-search-result-view__item"><div data-sqe="item"><a href="/product/1/6"><span data-sqe="name">Latest order</span></a><p>ExtraCOMM</p></div></div>';
            }, 100);
          };
        </script>`;
      const homeHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC shop home</title>
        <h1>Souta.shoes</h1><nav><a href="#home" id="home" aria-current="page">หน้าแรก</a>
          <a href="#all" id="all" aria-current="false">สินค้าทั้งหมด</a></nav>
        <button aria-pressed="true">ล่าสุด</button>
        <div class="shop-search-result-view" id="recommendations"><div class="shop-search-result-view__item"><div data-sqe="item">
          <a href="/product/1/70"><span data-sqe="name">Homepage recommendation must be discarded</span></a></div></div></div>
        <main id="content"></main><script>
          window.fixtureAllClicks = 0; window.fixtureLatestClicks = 0; window.fixtureHomePageClicks = 0;
          window.fixtureNavigationTimes = { loaded: Date.now(), all: null, latest: null, page: null };
          document.getElementById('all').onclick = event => {
            event.preventDefault(); window.fixtureAllClicks++; window.fixtureNavigationTimes.all = Date.now();
            document.getElementById('home').setAttribute('aria-current', 'false');
            document.getElementById('all').setAttribute('aria-current', 'page');
            document.getElementById('recommendations').remove();
            document.getElementById('content').innerHTML =
              '<div class="shop-page-product"><button aria-pressed="true" id="popular">ยอดนิยม</button><button aria-pressed="false" id="latest">ล่าสุด</button>' +
              '<div class="shop-search-result-view" id="grid"><div class="shop-search-result-view__item"><div data-sqe="item"><a href="/product/1/7"><span data-sqe="name">Popular product</span></a></div></div></div>' +
              '<button class="shopee-button-no-outline" id="page-two">2</button></div>';
            document.getElementById('latest').onclick = () => {
              window.fixtureLatestClicks++; window.fixtureNavigationTimes.latest = Date.now();
              document.getElementById('popular').setAttribute('aria-pressed', 'false');
              document.getElementById('latest').setAttribute('aria-pressed', 'true');
              const url = new URL(location.href); url.searchParams.set('page', '0'); history.replaceState({}, '', url);
              setTimeout(() => { document.getElementById('grid').innerHTML =
                '<div class="shop-search-result-view__item"><div data-sqe="item"><a href="/product/1/8"><span data-sqe="name">Latest product</span></a></div></div>';
              }, 100);
            };
            document.getElementById('page-two').onclick = () => {
              window.fixtureHomePageClicks++; window.fixtureNavigationTimes.page = Date.now();
              const url = new URL(location.href); url.searchParams.set('page', '1'); history.pushState({}, '', url);
              document.getElementById('grid').innerHTML =
                '<div class="shop-search-result-view__item"><div data-sqe="item"><a href="/product/1/10"><span data-sqe="name">Second page after tab setup</span></a></div></div>';
            };
          };
        </script>`;
      const redirectedHomeHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC redirected shop home</title>
        <h1>MAGO FOOTWEAR</h1><button aria-pressed="true" id="popular">ยอดนิยม</button>
        <button aria-pressed="false" id="latest">ล่าสุด</button>
        <div class="shop-search-result-view" id="grid"><div class="shop-search-result-view__item"><div data-sqe="item">
          <a href="/product/1/20"><span data-sqe="name">Popular item must be discarded</span></a></div></div></div>
        <script>
          history.replaceState({}, '', '/fixture-redirect#product_list');
          document.getElementById('latest').onclick = () => {
            document.getElementById('popular').setAttribute('aria-pressed', 'false');
            document.getElementById('latest').setAttribute('aria-pressed', 'true');
            history.pushState({}, '', '/fixture-redirect?page=0&sortBy=ctime&tab=0');
            document.getElementById('grid').innerHTML = '<div class="shop-search-result-view__item"><div data-sqe="item">' +
              '<a href="/product/1/21"><span data-sqe="name">Latest item</span></a><p>ExtraCOMM</p></div></div>';
          };
        </script>`;
      const stalledHomeHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC stalled shop home</title>
        <h1>Stalled Store</h1><nav><a href="#home" aria-current="page">หน้าแรก</a>
        <a href="#all" id="all" aria-current="false">สินค้าทั้งหมด</a></nav>
        <div class="shop-search-result-view"><div class="shop-search-result-view__item"><div data-sqe="item">
          <a href="/product/1/99"><span data-sqe="name">Home card must not be captured</span></a></div></div></div>
        <script>window.fixtureAllClicks = 0; document.getElementById('all').onclick = event => {
          event.preventDefault(); window.fixtureAllClicks++;
        };</script>`;
      const queryListingHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC query listing</title>
        <nav><button aria-current="page" class="active">Home</button>
          <button aria-current="false">All Products</button></nav>
        <div class="shop-page-product"><button aria-pressed="true" class="shopee-sort-by-options__option--selected">Latest</button>
          <div class="shop-search-result-view"><div class="shop-search-result-view__item"><div data-sqe="item">
            <a href="/product/1/102"><span data-sqe="name">Query-only listing product</span></a><p>ExtraCOMM</p>
          </div></div></div><button class="shopee-button-solid--primary" aria-current="page">1</button></div>`;
      const uiFirstHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC UI pagination</title>
        <nav><a aria-current="page">สินค้าทั้งหมด</a></nav>
        <div class="shop-page-product"><button aria-pressed="true">ล่าสุด</button><div class="shop-search-result-view" id="grid">
          <div class="shop-search-result-view__item"><div data-sqe="item"><a href="/product/1/9"><span data-sqe="name">First page</span></a></div></div>
        </div><button class="shopee-button-solid shopee-button-solid--primary">1</button>
        <button class="shopee-button-no-outline" id="page-two">2</button></div><script>
          window.fixturePageClicks = 0;
          document.getElementById('page-two').onclick = () => {
            window.fixturePageClicks++;
            history.pushState({}, '', '/fixture-ui-pages?page=1&sortBy=ctime&tab=0');
            document.getElementById('grid').innerHTML =
              '<div class="shop-search-result-view__item"><div data-sqe="item"><a href="/product/1/10"><span data-sqe="name">Second page</span></a></div></div>';
          };
        </script>`;
      const noLatestHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC missing sort</title>
        <div class="shop-page-product"><button aria-pressed="true">ยอดนิยม</button>
          <div class="shop-search-result-view"><div class="shop-search-result-view__item"><div data-sqe="item">
            <a href="/product/1/30"><span data-sqe="name">Product</span></a></div></div></div>
        </div>`;
      const spaHtml = `<!doctype html><meta charset="utf-8"><title>SYNTHETIC SPA pagination</title>
        <h1>SPA Store</h1><nav><a href="#all" id="all" aria-current="page">สินค้าทั้งหมด</a></nav>
        <div class="shop-page-product"><button aria-pressed="true">ล่าสุด</button><div class="shop-search-result-view" id="grid">
          <div class="shop-search-result-view__item"><div data-sqe="item"><a href="/product/1/100"><span data-sqe="name">SPA page 0</span></a></div></div>
        </div><button class="shopee-button-solid shopee-button-solid--primary">1</button>
        <button class="shopee-button-no-outline" id="page-two">2</button></div><script>
          window.fixtureSpaClicks = 0;
          document.getElementById('page-two').onclick = () => {
            window.fixtureSpaClicks++;
            document.querySelector('.shopee-button-solid--primary').className = 'shopee-button-no-outline';
            document.getElementById('page-two').className = 'shopee-button-solid shopee-button-solid--primary';
            history.pushState({}, '', '/fixture-spa?page=1&sortBy=ctime&tab=0');
            document.getElementById('grid').innerHTML =
              '<div class="shop-search-result-view__item"><div data-sqe="item"><a href="/product/1/101"><span data-sqe="name">SPA page 1</span></a></div></div>';
          };
        </script>`;
      await context.route('https://shopee.co.th/**', route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/fixture-sw.js') return route.fulfill({ contentType: 'application/javascript', body:
          `let recoveryNavigations = 0;
          let slowRecoveryNavigations = 0;
          self.addEventListener('fetch', event => {
            if (new URL(event.request.url).pathname === '/slow-script.js') {
              event.respondWith(new Promise(resolve => setTimeout(() => resolve(new Response('', {headers:{'content-type':'application/javascript'}})), 12000)));
            } else if (event.request.mode === 'navigate') {
              const path = new URL(event.request.url).pathname;
              let body = ${JSON.stringify(fixtureHtml)};
              if (path === '/fixture-recovery') body = ++recoveryNavigations === 1 ? ${JSON.stringify(recoveryShell)} : ${JSON.stringify(recoveredHtml)};
              else if (path === '/fixture-slow-recovery') {
                const attempt = ++slowRecoveryNavigations;
                const delayedBody = attempt === 1 ? ${JSON.stringify(recoveryShell)} : ${JSON.stringify(recoveredHtml)};
                event.respondWith(new Promise(resolve => setTimeout(() => resolve(new Response(delayedBody,
                  {headers:{'content-type':'text/html; charset=utf-8'}})), attempt === 1 ? 4_000 : 0)));
                return;
              }
              else if (path === '/fixture-hydrating') body = ${JSON.stringify(spaHtml.replace('<script>', '<script>document.querySelector(".shop-page-product").hidden = true; setTimeout(() => { document.querySelector(".shop-page-product").hidden = false; }, 600);'))};
              else if (path === '/fixture-captcha') body = ${JSON.stringify(captchaFixture)};
              else if (path === '/fixture-timeout') body = '<script>history.replaceState({}, "", "/unexpected?token=secret")</script>';
              else if (path === '/fixture-empty') body = ${JSON.stringify(emptyFixture)};
              else if (path === '/fixture-unsorted') body = ${JSON.stringify(unsortedHtml)};
              else if (path === '/fixture-home') body = ${JSON.stringify(homeHtml)};
              else if (path === '/fixture-stalled-home') body = ${JSON.stringify(stalledHomeHtml)};
              else if (path === '/fixture-query-listing') body = ${JSON.stringify(queryListingHtml)};
              else if (path === '/fixture-redirect') body = ${JSON.stringify(redirectedHomeHtml)};
              else if (path === '/fixture-ui-pages') {
                body = new URL(event.request.url).searchParams.get('page') === '1'
                  ? ${JSON.stringify(secondPageHtml)} : ${JSON.stringify(uiFirstHtml)};
              }
              else if (path === '/fixture-spa') {
                body = new URL(event.request.url).searchParams.get('page') === '1'
                  ? ${JSON.stringify(secondPageHtml)} : ${JSON.stringify(spaHtml)};
              }
              else if (path === '/fixture-no-latest') body = ${JSON.stringify(noLatestHtml)};
              else if (path === '/fixture-pages') {
                const page = new URL(event.request.url).searchParams.get('page');
                event.respondWith(new Promise(resolve => setTimeout(() => resolve(new Response(
                  page === '1' ? ${JSON.stringify(secondPageHtml)} : ${JSON.stringify(fixtureHtml)},
                  {headers:{'content-type':'text/html; charset=utf-8'}})), page === '1' ? 2_000 : 0)));
                return;
              }
              event.respondWith(new Response(body, {headers:{'content-type':'text/html; charset=utf-8'}}));
            }
          });` });
        return route.fulfill({ contentType: 'text/html', body: fixtureHtml });
      });
      const browserCdp = await context.browser()!.newBrowserCDPSession();
      const { id } = await browserCdp.send('Extensions.loadUnpacked', { path: bundle }) as { id: string };
      assert.match(id, /^[a-p]{32}$/);
      const worker = context.serviceWorkers().find(item => item.url().startsWith(`chrome-extension://${id}/`))
        ?? await context.waitForEvent('serviceworker', { predicate: item => item.url().startsWith(`chrome-extension://${id}/`) });
      const wakeAlarm = await worker.evaluate(async () => {
        const api = (globalThis as unknown as { chrome: { alarms: { get: (name: string) => Promise<{ periodInMinutes: number } | undefined> } } }).chrome;
        return api.alarms.get('collector-wake');
      });
      assert.ok(wakeAlarm?.periodInMinutes !== undefined && wakeAlarm.periodInMinutes >= 0.4 && wakeAlarm.periodInMinutes <= 0.7, `Alarm period ${wakeAlarm?.periodInMinutes} should be within randomized range [0.4, 0.7]`);
      await worker.evaluate(async () => {
        const api = (globalThis as unknown as { chrome: { runtime: { openOptionsPage: () => Promise<void> } } }).chrome;
        await api.runtime.openOptionsPage();
      });
      await new Promise(resolveDelay => setTimeout(resolveDelay, 300));
      const optionsPage = context.pages().find(page => page.url() === `chrome-extension://${id}/options.html`);
      assert.ok(optionsPage);
      const pair = spawn(process.execPath, [resolve('dist/src/cli.js'), 'pair-extension', '--data', join(temp, 'data')], {
        cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      const pairExited = new Promise<number | null>(resolveExit => pair.once('exit', resolveExit));
      const code = await pairingCode(pair);
      await optionsPage.locator('#code').fill(code);
      await optionsPage.getByRole('button', { name: 'จับคู่กับ Host ในเครื่อง' }).click();
      await optionsPage.locator('#status').filter({ hasText: 'จับคู่สำเร็จ' }).waitFor();
      const pairExit = await pairExited;
      assert.equal(pairExit, 0);
      const pairing = JSON.parse(readFileSync(join(temp, 'data', 'extension-collector', 'pairing.json'), 'utf8')) as {
        extensionId: string; secretHex: string;
      };
      assert.equal(pairing.extensionId, id);
      assert.match(pairing.secretHex, /^[a-f0-9]{64}$/);
      transport = new ExtensionTransport(id, pairing.secretHex, EXTENSION_PORT, 70_000, 1_000,
        buildIdentity.buildHash, buildIdentity.candidateId);
      await transport.start();
      const jobUrl = 'https://shopee.co.th/fixture?page=0&sortBy=ctime&token=secret';
      const fixturePage = await context.newPage();
      await fixturePage.goto(jobUrl, { waitUntil: 'domcontentloaded' });
      assert.equal(await fixturePage.title(), 'SYNTHETIC automatic collector fixture');
      await fixturePage.evaluate(async () => {
        await navigator.serviceWorker.register('/fixture-sw.js', { scope: '/' });
        await navigator.serviceWorker.ready;
      });
      await fixturePage.close();
      await optionsPage.evaluate(async () => {
        const api = (globalThis as unknown as { chrome: { runtime: { sendMessage: (value: unknown) => Promise<unknown> } } }).chrome;
        await api.runtime.sendMessage({ type: 'paired' });
      });
      assert.equal((await transport.waitForHandshake(5_000)).buildHash, buildIdentity.buildHash);
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
      await transport.close();
      transport = new ExtensionTransport(id, pairing.secretHex, EXTENSION_PORT, 70_000, 1_000,
        buildIdentity.buildHash, buildIdentity.candidateId);
      await transport.start();
      assert.equal((await transport.waitForHandshake(7_000)).buildHash, buildIdentity.buildHash,
        'the loaded extension must handshake again with a quickly restarted candidate Host');

      const pending = transport.request('fixture', 0, jobUrl, 30_000);
      const result = await pending.catch(async error => {
        const state = await worker.evaluate(async () => {
          const api = (globalThis as unknown as { chrome: {
            storage: { session: { get: (key: string) => Promise<unknown> } };
            tabs: { query: (value: unknown) => Promise<unknown> };
          } }).chrome;
          return { error: await api.storage.session.get(['collectorErrorStage', 'collectorError', 'controlledTabId', 'controlledTabRemoved'] as unknown as string), tabs: await api.tabs.query({}) };
        });
        throw new Error(`${String(error)}; extension state=${JSON.stringify(state)}; pages=${JSON.stringify(context.pages().map(page => page.url()))}`);
      });
      assert.equal(result.renderComplete, true);
      let liveDocument = context.pages().find(page => new URL(page.url()).hostname === 'shopee.co.th');
      assert.equal(await liveDocument?.evaluate(() => document.readyState), 'interactive',
        'collector must capture a rendered shop while a noncritical resource delays the load event');
      assert.equal(result.snapshot.url, 'https://shopee.co.th/fixture');
      assert.ok(result.diagnostics, 'returned captures must include their action timeline');
      assert.ok(result.diagnostics.entries.some(entry => entry.action === 'focus-window' && entry.phase === 'after'
        && entry.windowFocused === true), 'the foreground collector must focus its Chrome window');
      assert.ok(result.diagnostics.entries.some(entry => entry.action === 'observe' && entry.visibilityState === 'visible'),
        'readiness observations must retain visibility without raw page content');
      assert.equal(result.diagnostics.status, 'returned');
      // latest is not clicked if sortConfirmed is already true
      // assert.ok(result.diagnostics.entries.some(entry => entry.action === 'latest' && entry.phase === 'after'));
      assert.doesNotMatch(JSON.stringify(result.diagnostics), /tracking|token|secret|\?|#/);
      assert.equal(result.snapshot.sortConfirmed, true);
      assert.equal(result.snapshot.cards.length, 2);
      const card = result.snapshot.cards[0]!;
      assert.equal(card.href, 'https://shopee.co.th/product/1/2');
      assert.doesNotMatch(JSON.stringify(result.snapshot), /tracking|token|secret/);
      // Millisecond timestamps can legitimately contain 999. Assert the forbidden sales fields directly.
      for(const captured of result.snapshot.cards){
        assert.equal(captured.structured?.historicalSold,null);
        assert.equal(captured.structured?.periodSold,null);
        for(const candidate of captured.reactProbe?.candidates??[]){assert.equal(candidate.historicalSold,null);assert.equal(candidate.periodSold,null);}
      }
      assert.equal(card.reactProbe?.candidates[0]?.ctime, '1700000000');
      assert.equal(card.reactProbe?.candidates[0]?.historicalSold, null);
      assert.equal(card.reactProbe?.candidates[0]?.periodSold, null);
      assert.deepEqual(result.snapshot.cards.map(item => item.href), [
        'https://shopee.co.th/product/1/2', 'https://shopee.co.th/product/1/3',
      ]);
      const repeated = await transport.request('fixture', 0, jobUrl, 30_000);
      assert.equal(repeated.snapshot.cards.some(item => item.href.endsWith('/1/3')), true);
      console.log('--- Requesting fixture-pages 0 ---');
      const firstPage = await transport.request('fixture-pages', 0,
        'https://shopee.co.th/fixture-pages?page=0&sortBy=ctime&tab=0', 30_000);
      assert.deepEqual(firstPage.snapshot.cards.map(item => item.href), [
        'https://shopee.co.th/product/1/2', 'https://shopee.co.th/product/1/3',
      ]);
      console.log('--- Requesting fixture-pages 1 ---');
      const secondPage = await transport.request('fixture-pages', 1,
        'https://shopee.co.th/fixture-pages?page=1&sortBy=ctime&tab=0', 30_000);
      assert.deepEqual(secondPage.snapshot.cards.map(item => item.href), ['https://shopee.co.th/product/1/4'],
        'missing page controls must use the canonical requested page URL');
      assert.equal(secondPage.renderComplete, true);
      assert.ok(secondPage.diagnostics?.entries.some(entry => entry.action === 'open-url' && entry.phase === 'after'));
      assert.equal(secondPage.diagnostics?.entries.some(entry => entry.action === 'page'), false);
      console.log('--- Requesting fixture-ui-pages 0 ---');
      const uiFirst = await transport.request('fixture-ui-pages', 0,
        'https://shopee.co.th/fixture-ui-pages?page=0&sortBy=ctime&tab=0', 30_000);
      assert.deepEqual(uiFirst.snapshot.cards.map(item => item.href), ['https://shopee.co.th/product/1/9']);
      console.log('--- Requesting fixture-ui-pages 1 ---');
      const uiSecond = await transport.request('fixture-ui-pages', 1,
        'https://shopee.co.th/fixture-ui-pages?page=1&sortBy=ctime&tab=0', 30_000);
      assert.deepEqual(uiSecond.snapshot.cards.map(item => item.href), ['https://shopee.co.th/product/1/4'],
        `page two must load only from its canonical query URL; result=${JSON.stringify({
          renderComplete: uiSecond.renderComplete, shopTab: uiSecond.snapshot.shopTab,
          url: uiSecond.snapshot.url, sortConfirmed: uiSecond.snapshot.sortConfirmed,
          cards: uiSecond.snapshot.cards.map(item => item.href),
          browser: await liveDocument?.evaluate(() => ({
            url: location.href, homeClicks: (window as unknown as { fixtureAllClicks?: number }).fixtureAllClicks,
            pageClicks: (window as unknown as { fixtureHomePageClicks?: number }).fixtureHomePageClicks,
            latestClicks: (window as unknown as { fixtureLatestClicks?: number }).fixtureLatestClicks,
            listing: document.querySelector('.shop-page-product')?.textContent,
          })),
        })}`);
      assert.equal(uiSecond.snapshot.shopTab, 'all-products');
      assert.deepEqual(uiSecond.diagnostics?.entries.filter(entry => entry.phase === 'after'
        && ['open-url', 'all-products', 'latest', 'page'].includes(entry.action)).map(entry => entry.action), ['open-url']);
      assert.equal(uiSecond.diagnostics?.entries.some(entry => entry.action === 'page'), false);
      assert.equal(liveDocument?.url(), 'https://shopee.co.th/fixture-ui-pages?page=1&sortBy=ctime&tab=0');
      console.log('--- Requesting fixture-spa 0 ---');
      const spaFirst = await transport.request('fixture-spa', 0,
        'https://shopee.co.th/fixture-spa?page=0&sortBy=ctime&tab=0', 30_000);
      assert.deepEqual(spaFirst.snapshot.cards.map(item => item.href), ['https://shopee.co.th/product/1/100']);
      console.log('--- Requesting fixture-spa 1 ---');
      const spaSecond = await transport.request('fixture-spa', 1,
        'https://shopee.co.th/fixture-spa?page=1&sortBy=ctime&tab=0', 30_000);
      assert.deepEqual(spaSecond.snapshot.cards.map(item => item.href), ['https://shopee.co.th/product/1/4']);
      assert.ok(spaSecond.diagnostics?.entries.some(entry => entry.action === 'open-url' && entry.phase === 'after'));
      assert.equal(spaSecond.diagnostics?.entries.some(entry => entry.action === 'page'), false);
      assert.equal(liveDocument?.url(), 'https://shopee.co.th/fixture-spa?page=1&sortBy=ctime&tab=0');

      const noLatest = await transport.request('fixture-no-latest', 0,
        'https://shopee.co.th/fixture-no-latest?page=0&sortBy=ctime&tab=0', 8_000);
      assert.equal(noLatest.snapshot.cards.length, 0);
      assert.equal(noLatest.diagnostics?.entries.some(entry => ['latest', 'all-products', 'refresh'].includes(entry.action)), false);
      for (const path of ['fixture-unsorted', 'fixture-home', 'fixture-redirect', 'fixture-recovery', 'fixture-slow-recovery']) {
        const stopped = await transport.request(path, 0,
          'https://shopee.co.th/' + path + '?page=0&sortBy=ctime&tab=0', 8_000);
        assert.equal(stopped.snapshot.cards.length, 0, path + ': unready/Popular cards must not be captured');
        assert.equal(stopped.renderComplete, false);
        assert.equal(stopped.diagnostics?.entries.some(entry => ['latest', 'all-products', 'refresh'].includes(entry.action)), false,
          path + ': direct flow never clicks setup controls or retries navigation');
      }
      await assert.rejects(transport.request('fixture-timeout', 0,
        'https://shopee.co.th/fixture-timeout?page=0&sortBy=ctime', 2500), /timed out/);
      const failedTrace = await worker.evaluate(async () => {
        const api = (globalThis as unknown as { chrome: { storage: { local: { get: (key: string) => Promise<Record<string, unknown>> } } } }).chrome;
        return (await api.storage.local.get('lastCaptureDiagnostics')).lastCaptureDiagnostics as { status: string; storeKey: string };
      });
      assert.equal(failedTrace.status, 'capture-error');
      assert.equal(failedTrace.storeKey, 'fixture-timeout');
      assert.doesNotMatch(JSON.stringify(failedTrace), /token|secret|\?|#/);
      const emptyUrl = 'https://shopee.co.th/fixture-empty?page=0&sortBy=ctime';
      const empty = await transport.request('fixture-empty', 0, emptyUrl, 30_000);
      assert.equal(empty.snapshot.empty, true);
      assert.equal(await liveDocument?.evaluate(() => (window as unknown as { fixtureNavigation?: number }).fixtureNavigation), 1,
        'a verified empty result is returned without refresh');

      const strictEmpty = await transport.requestChunk({ key: 'fixture-empty',
        url: 'https://shopee.co.th/fixture-empty', shopId: '1' }, 0, 30, null, 30_000);
      assert.equal(strictEmpty.cards.length, 0);
      assert.equal(strictEmpty.observedContext.shop.shopId, null,
        'an empty listing must not echo the requested shop ID as if a product identity had been observed');

      const stalled = await transport.requestChunk({ key: 'fixture-stalled-home',
        url: 'https://shopee.co.th/fixture-stalled-home', shopId: '1' }, 0, 30, null, 12_000);
      assert.equal(stalled.error, 'missing-listing');
      assert.equal(stalled.access, null);
      assert.equal(stalled.cards.length, 0, 'the home card cannot become a listing observation');
      assert.equal(stalled.observedContext.shopTab, 'home');
      assert.equal(stalled.diagnostics?.status, 'returned');
      assert.equal(stalled.diagnostics?.entries.some(entry => ['all-products', 'latest', 'refresh'].includes(entry.action)), false);
      liveDocument = context.pages().find(page => new URL(page.url()).pathname === '/fixture-stalled-home');
      assert.equal(await liveDocument?.evaluate(() => (window as unknown as { fixtureAllClicks: number }).fixtureAllClicks), 0,
        'direct listing navigation must not click through a home fallback');

      const queryListing = await transport.requestChunk({ key: 'fixture-query-listing',
        url: 'https://shopee.co.th/fixture-query-listing', shopId: '1' }, 0, 1, null, 12_000);
      assert.equal(queryListing.error, 'none');
      assert.equal(queryListing.observedContext.shopTab, 'all-products');
      assert.equal(queryListing.observedContext.sortConfirmed, true);
      assert.equal(queryListing.observedContext.listingFound, true);
      assert.deepEqual(queryListing.cards.map(card => card.href), ['https://shopee.co.th/product/1/102']);
      assert.equal(queryListing.diagnostics?.entries.some(entry =>
        ['all-products', 'latest', 'refresh'].includes(entry.action)), false,
      'query-only listing proof must not click setup controls or refresh');

      const redirectedStrict = await transport.requestChunk({ key: 'fixture-redirect',
        url: 'https://shopee.co.th/fixture-redirect', shopId: '1' }, 0, 30, null, 8_000);
      assert.equal(redirectedStrict.cards.length, 0);
      assert.equal(redirectedStrict.error, 'sort-unverified');
      assert.equal(redirectedStrict.diagnostics?.entries.some(entry => ['all-products', 'latest', 'refresh'].includes(entry.action)), false);

      const hydrating = await transport.requestChunk({ key: 'fixture-hydrating',
        url: 'https://shopee.co.th/fixture-hydrating', shopId: '1' }, 0, 1, null, 12_000);
      assert.equal(hydrating.error, 'none', 'direct URL must wait for lazy DOM readiness');
      assert.equal(hydrating.cards.length, 1);
      assert.equal(hydrating.diagnostics?.entries.some(entry => ['all-products', 'latest', 'refresh'].includes(entry.action)), false);

      const continued = await transport.requestChunk({ key: 'fixture-hydrating',
        url: 'https://shopee.co.th/fixture-hydrating', shopId: '1' }, 0, 1, hydrating.cursor.out, 12_000);
      assert.equal(continued.error, 'none');
      assert.equal(continued.cards.length, 0, 'an exhausted same-page cursor must not reread the first card');
      assert.equal(continued.diagnostics?.entries.some(entry => entry.action === 'open-url'), false,
        'same-page continuation must not navigate or reset the cursor');

      const spaStore = { key: 'fixture-spa', url: 'https://shopee.co.th/fixture-spa', shopId: '1' };
      const strictFirst = await transport.requestChunk(spaStore, 0, 1, null, 12_000);
      assert.equal(strictFirst.error, 'none');
      const strictNext = await transport.requestChunk(spaStore, 1, 1, null, 12_000);
      assert.equal(strictNext.error, 'none');
      assert.equal(strictNext.cards[0]?.href, 'https://shopee.co.th/product/1/4');
      assert.ok(strictNext.diagnostics?.entries.some(entry => entry.action === 'open-url' && entry.phase === 'after'));
      assert.equal(strictNext.diagnostics?.entries.some(entry => entry.action === 'page'), false);
      liveDocument = context.pages().find(page => new URL(page.url()).pathname === '/fixture-spa');
      await liveDocument!.evaluate(() => history.replaceState({}, '', '/fixture-spa#product_list'));
      const freshAgain = await transport.requestChunk(spaStore, 0, 1, null, 12_000);
      assert.equal(freshAgain.error, 'none');
      assert.equal(freshAgain.cards[0]?.href, 'https://shopee.co.th/product/1/100');
      assert.equal(liveDocument!.url(), 'https://shopee.co.th/fixture-spa?page=0&sortBy=ctime&tab=0');
      assert.ok(freshAgain.diagnostics?.entries.some(entry => entry.action === 'open-url' && entry.phase === 'after'));

      console.log('--- Requesting strictChunk fixture 0 ---');
      const chunkPending = transport.requestChunk({ key: 'fixture', url: jobUrl, shopId: null }, 0, 30, null, 30_000);
      const chunkResult = await chunkPending.catch(async error => {
        const state = await worker.evaluate(async () => {
          const api = (globalThis as unknown as { chrome: {
            storage: { session: { get: (key: string) => Promise<unknown> } };
            tabs: { query: (value: unknown) => Promise<unknown> };
          } }).chrome;
          return { error: await api.storage.session.get(['collectorErrorStage', 'collectorError', 'controlledTabId', 'controlledTabRemoved'] as unknown as string), tabs: await api.tabs.query({}) };
        });
        throw new Error(`${String(error)}; extension state=${JSON.stringify(state)}; pages=${JSON.stringify(context.pages().map(page => page.url()))}`);
      });
      assert.equal(chunkResult.version, 2);assert.equal(chunkResult.shopName,'SYNTHETIC verified shop','name captured from the verified store header in MAIN world');
      assert.equal(chunkResult.requestedShop.key, 'fixture');
      assert.equal(chunkResult.requestedPage, 0);
      assert.equal(chunkResult.observedContext.shopTab, 'all-products');
      assert.equal(chunkResult.observedContext.shop.shopId, '1',
        'the numeric observed shop ID must come from the actual product-card identity');
      assert.equal(chunkResult.observedContext.sortConfirmed, true);
      assert.equal(chunkResult.observedContext.listingFound, true);
      assert.equal(chunkResult.cards.length, 1);
      assert.equal(chunkResult.cards[0]!.href, 'https://shopee.co.th/product/1/2');
      assert.equal(chunkResult.cursor.out?.cardOffset, 1);
      assert.equal(chunkResult.cursor.out?.lastItemId, '2');
      assert.equal(chunkResult.error, 'none');
      assert.equal(chunkResult.access, null);

      let readyToClose: Record<string, unknown> = {};
      for (let attempt = 0; attempt < 20; attempt++) {
        readyToClose = await worker.evaluate(async () => {
          const api = (globalThis as unknown as { chrome: {
            storage: { session: { get: (keys: string[]) => Promise<Record<string, unknown>> } };
          } }).chrome;
          return api.storage.session.get(['activeLease', 'controlledTabId']);
        });
        if (!readyToClose.activeLease) break;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 50));
      }
      assert.equal(readyToClose.activeLease, undefined);
      const controlledTabId = readyToClose.controlledTabId as number;
      const userOwnedTab = await context.newPage();
      await userOwnedTab.goto('about:blank');
      const navigationsBeforeClose = shopeeNavigationCommits.length;
      assert.equal(await transport.requestControlledTabClose(5_000), 'closed');
      assert.equal(shopeeNavigationCommits.length, navigationsBeforeClose,
        'closing the completed run must not navigate to or reload a Shopee page');
      assert.equal(userOwnedTab.isClosed(), false, 'terminal cleanup must leave a user-owned tab open');
      const afterClose = await worker.evaluate(async () => {
        const api = (globalThis as unknown as { chrome: {
          storage: { session: { get: (keys: string[]) => Promise<Record<string, unknown>> } };
          tabs: { query: (query: Record<string, never>) => Promise<Array<{ id?: number }>> };
        } }).chrome;
        const state = await api.storage.session.get(['controlledTabId']);
        return { controlledTabId: state.controlledTabId, tabs: await api.tabs.query({}) };
      });
      assert.equal(afterClose.controlledTabId, undefined);
      assert.equal((afterClose.tabs as Array<{ id?: number }>).some(tab => tab.id === controlledTabId), false,
        'only the stored Collector-owned tab is closed');

      const captchaUrl = 'https://shopee.co.th/fixture-captcha?page=0&sortBy=ctime';
      const captcha = await transport.request('fixture-captcha', 0, captchaUrl, 30_000);
      assert.equal(captcha.snapshot.access, 'captcha-required');
      assert.ok(captcha.diagnostics?.entries.some(entry => entry.action === 'observe' && entry.access === 'captcha-required'));
      assert.equal(captcha.diagnostics?.entries.some(entry => ['latest', 'all-products', 'page', 'refresh', 'scroll'].includes(entry.action)), false);
      const savedTrace = await worker.evaluate(async () => {
        const api = (globalThis as unknown as { chrome: { storage: { local: { get: (key: string) => Promise<Record<string, unknown>> } } } }).chrome;
        return (await api.storage.local.get('lastCaptureDiagnostics')).lastCaptureDiagnostics;
      });
      assert.deepEqual(savedTrace, captcha.diagnostics, 'last trace survives without depending on Host delivery');
      assert.ok(captcha.diagnostics?.entries.some(entry => entry.action === 'open-url' && entry.phase === 'after'),
        'a separately requested fresh capture begins with its page-zero URL navigation');
      liveDocument = context.pages().find(page => new URL(page.url()).hostname === 'shopee.co.th');
      assert.equal(liveDocument?.isClosed(), false, 'without terminal success the CAPTCHA page remains open');
      assert.equal(new URL(liveDocument!.url()).pathname, '/fixture-captcha');
      assert.equal(userOwnedTab.isClosed(), false);
      assert.equal(await liveDocument?.evaluate(() => (window as unknown as { fixtureNavigation?: number }).fixtureNavigation), 1,
        'an access page is returned without refresh');
      const strictBlocked = await transport.requestChunk({ key: 'fixture-empty',
        url: 'https://shopee.co.th/fixture-empty', shopId: '1' }, 0, 1, null, 12_000);
      assert.equal(strictBlocked.access, 'captcha-required');
      assert.equal(strictBlocked.cards.length, 0);
      assert.equal(strictBlocked.diagnostics?.entries.some(entry => ['open-url', 'latest', 'all-products', 'page', 'refresh'].includes(entry.action)), false);
      const alreadyBlocked = await transport.request('fixture-empty', 0, emptyUrl, 30_000);
      assert.equal(alreadyBlocked.snapshot.access, 'captcha-required');
      assert.equal(alreadyBlocked.diagnostics?.entries.some(entry => entry.action === 'open-url'), false,
        'a barrier observed in the existing tab must stop before any navigation');
      let settled: Record<string, unknown> = {};
      for (let attempt = 0; attempt < 20; attempt++) {
        settled = await worker.evaluate(async () => {
          const api = (globalThis as unknown as { chrome: {
            storage: { session: { get: (keys: string[]) => Promise<Record<string, unknown>> } };
            tabs: { query: (query: Record<string, never>) => Promise<Array<{ id?: number; url?: string; active: boolean }>> };
          } }).chrome;
          return { ...await api.storage.session.get(['activeLease', 'controlledTabId']), tabs: await api.tabs.query({}) };
        });
        if (!settled.activeLease) break;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 50));
      }
      assert.equal(settled.activeLease, undefined);
      assert.equal(Number.isInteger(settled.controlledTabId), true);
      const controlledTab = (settled.tabs as Array<{ id?: number; url?: string; active: boolean }>).find(tab =>
        tab.id === settled.controlledTabId);
      assert.equal(controlledTab?.active, true, 'the reused extension-owned shop tab must be foreground-active');
      const controlled = context.pages().filter(page => new URL(page.url()).hostname === 'shopee.co.th');
      assert.equal(controlled.length, 1, 'same-URL jobs must reuse the extension-owned tab');
    } finally {
      await transport?.close(); transport = null;
      await context.close();
    }
  } finally {
    assert.equal(dirname(resolve(temp)), resolve(tmpdir()));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('direct navigation failure is attempted once without a fallback retry', async () => {
  const source = readFileSync('experiments/collector-extension/service-worker.js', 'utf8');
  const body = source.slice(source.indexOf('async function controlledTab('), source.indexOf('function matchesRequestedPage('));
  let navigations = 0;
  const tab = { id: 7, url: 'https://shopee.co.th/fixture#product_list' };
  const api = {
    storage: { session: { get: async () => ({ controlledTabId: 7 }) } },
    tabs: { get: async () => tab, update: async (_id: number, options: { url?: string }) => {
      if (options.url) { navigations++; throw new Error('navigation failed'); }
      return tab;
    } },
    scripting: { executeScript: async () => [{ frameId: 0, result: { access: null, shopTab: 'home' } }] },
  };
  const run = new Function('chrome', 'focusOwnedWindow', 'cleanRoute', 'observeListingState', 'readListingState',
    'waitForNavigationTurn', 'tracedAction', 'markShopNavigation', 'matchesRequestedPage',
    body + '; return controlledTab;')(
      api, async () => {}, () => true, async () => {}, () => {}, async () => true,
      async (_trace: unknown, _tab: unknown, _action: unknown, action: () => Promise<unknown>) => action(),
      async () => {}, () => false,
    ) as (job: unknown, deadline: number, trace: unknown) => Promise<unknown>;
  await assert.rejects(run({ version: 2, requestedPage: 0, cursor: null,
    url: 'https://shopee.co.th/fixture?page=0&sortBy=ctime&tab=0', minNavigationGapMs: 0 },
  Date.now() + 5000, { record: async () => {} }), /navigation failed/);
  assert.equal(navigations, 1);
});
