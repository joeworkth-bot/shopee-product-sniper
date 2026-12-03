import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { configSchema } from '../src/contracts.js';
import { atomicJson } from '../src/files.js';
import { loadRounds, storeObservations } from '../src/report.js';

test('installed extension popup reads MAIN-world React facts with a real action grant, exports and pauses', { timeout: 30000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'sniper-extension-browser-'));
  try {
    // Resolve source tooling from the repository; compiled tests remain under dist/tests.
    const moduleUrl = pathToFileURL(resolve('experiments/extension-probe/build.mjs')).href;
    const { buildExtension } = await import(moduleUrl) as { buildExtension: (target: string) => void };
    const bundle = join(temp, 'bundle');
    buildExtension(bundle);
    const context = await chromium.launchPersistentContext(join(temp, 'profile'), {
      channel: 'chromium', headless: true, acceptDownloads: true,
      ignoreDefaultArgs: ['--disable-extensions'],
      // Fixture profile only: permits CDP to load and invoke the actual extension action.
      args: ['--enable-unsafe-extension-debugging'],
    });
    context.setDefaultTimeout(5000);
    try {
      await context.route('https://shopee.co.th/**', async route => {
        const captcha = new URL(route.request().url()).pathname.startsWith('/verify/');
        await route.fulfill({ contentType: 'text/html', body: captcha
          ? '<!doctype html><meta charset="utf-8"><p>โปรดลองอีกครั้งในภายหลัง</p>'
          : `<!doctype html><meta charset="utf-8"><title>SYNTHETIC extension fixture</title>
            <button aria-pressed="true">ล่าสุด</button>
            <div class="shop-search-result-view"><div class="shop-search-result-view__item" id="card">
              <div data-sqe="item" id="inner"><a href="/product/1/2?tracking=secret"><span data-sqe="name">SYNTHETIC shoe</span></a><p>ExtraCOMM</p><p>ขายแล้ว 1.2พัน</p></div>
            </div></div><script>
              document.getElementById('card').__reactFiberFixture = {memoizedProps:{item:{shopid:1,itemid:2}}};
              document.getElementById('inner').__reactFiberFixture = {memoizedProps:{shopid:1,itemid:2,ctime:'1700000000',historical_sold:0,sold:9}};
            </script>` });
      });
      const page = context.pages()[0]!;
      await page.goto('https://shopee.co.th/fixture?page=0&token=secret');
      const browserCdp = await context.browser()!.newBrowserCDPSession();
      const { id } = await browserCdp.send('Extensions.loadUnpacked', { path: bundle });
      const { targetInfos } = await browserCdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
      const targets = targetInfos.filter(target => target.url === page.url());
      assert.equal(targets.length, 1);
      const targetInfo = targets[0]!;
      await browserCdp.send('Extensions.triggerAction', { id, targetId: targetInfo.targetId });
      // Chromium exposes toolbar popups as an "other" CDP target, not a Playwright page.
      // Exercise the same packaged popup document with the actual activeTab action grant.
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${id}/popup.html`);
      await page.bringToFront();
      await popup.getByRole('button', { name: 'อ่านหน้านี้ครั้งเดียว' }).click();
      await popup.locator('#download').waitFor({ state: 'visible' });
      const downloaded = popup.waitForEvent('download');
      await popup.locator('#download').click();
      const file = await downloaded;
      const saved = join(temp, 'probe.json');
      await file.saveAs(saved);
      const capture = JSON.parse(readFileSync(saved, 'utf8'));
      assert.doesNotMatch(JSON.stringify(capture), /tracking|secret|token/);
      assert.equal(capture.snapshot.cards[0].structured, null, 'legacy singular view must not hide multiple candidates');
      const candidates = capture.snapshot.cards[0].reactProbe.candidates;
      assert.equal(candidates.length, 2);
      assert.ok(candidates.every((fact: { historicalSold: unknown; periodSold: unknown }) => fact.historicalSold === null && fact.periodSold === null));
      assert.deepEqual(candidates.map((fact: { ctime: unknown }) => fact.ctime), [null, '1700000000']);
      assert.equal(candidates[1].location, 'inner[0].fiber[0].memoizedProps');
      assert.match(await popup.locator('#status').innerText(), /ยังไม่ยืนยันวันลง/);
      const config = configSchema.parse({ schemaVersion: 1, stores: [{ key: 'fixture', name: 'SYNTHETIC', url: 'https://shopee.co.th/fixture', shopId: '1' }] });
      const configPath = join(temp, 'config.json');
      atomicJson(configPath, config);
      const runImport = (file: string) => spawnSync(process.execPath, [
        resolve('experiments/extension-probe/import.mjs'), '--file', file, '--store', 'fixture',
        '--config', configPath, '--data', join(temp, 'data'),
      ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      const imported = runImport(saved);
      assert.equal(imported.status, 0, imported.stderr);
      const observation = storeObservations(loadRounds(join(temp, 'data'))[0]!, 'fixture')[0]!;
      assert.equal(observation.sales.value, 1200);
      assert.equal(observation.sales.metric, 'displayed');
      assert.equal(observation.sales.precision, 'rounded');
      assert.equal(observation.sales.source, 'dom');
      assert.equal(observation.postedAt, '2023-11-14T22:13:20.000Z');
      assert.equal(observation.evidence.adapterVersion, 'shopee-v2-poc-4-react-dates');
      assert.equal(observation.evidence.rawCtime, '1700000000');
      assert.deepEqual(observation.evidence.date!.candidates.map(fact => fact.reason), ['missing', 'valid']);
      await popup.close();

      await page.goto('https://shopee.co.th/verify/captcha?token=secret');
      await browserCdp.send('Extensions.triggerAction', { id, targetId: targetInfo.targetId });
      const guardPopup = await context.newPage();
      await guardPopup.goto(`chrome-extension://${id}/popup.html`);
      await page.bringToFront();
      await guardPopup.getByRole('button', { name: 'อ่านหน้านี้ครั้งเดียว' }).click();
      await guardPopup.locator('#download').waitFor({ state: 'visible' });
      assert.match(await guardPopup.locator('#status').innerText(), /captcha-required/);
      assert.equal(await guardPopup.getByRole('button', { name: 'อ่านหน้านี้ครั้งเดียว' }).isDisabled(), true);
      assert.equal(page.url(), 'https://shopee.co.th/verify/captcha?token=secret');
      const blockedDownload = guardPopup.waitForEvent('download');
      await guardPopup.locator('#download').click();
      const blockedFile = await blockedDownload;
      const blockedPath = join(temp, 'blocked.json');
      await blockedFile.saveAs(blockedPath);
      const blocked = JSON.parse(readFileSync(blockedPath, 'utf8'));
      assert.equal(blocked.snapshot.url, 'https://shopee.co.th/verify/captcha');
      assert.deepEqual(blocked.snapshot.cards, []);
      const importedBlock = runImport(blockedPath);
      assert.equal(importedBlock.status, 2, importedBlock.stderr);
      const rounds = loadRounds(join(temp, 'data'));
      assert.equal(rounds.length, 2);
      assert.ok(rounds.every(round => round.manifest.purpose === 'probe' && !round.complete));
    } finally { await context.close(); }
  } finally { assert.equal(dirname(resolve(temp)), resolve(tmpdir())); rmSync(temp, { recursive: true, force: true }); }
});
