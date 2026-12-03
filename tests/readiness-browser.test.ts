import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, type Browser } from 'playwright';
import { readinessChromeArguments } from '../src/runtime/autostart.js';

const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms));
async function until(check: () => boolean, timeout = 15000) {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error('Isolated Chrome readiness timeout'); await pause(50); }
}
async function exit(child: ChildProcess): Promise<void> {
  await until(() => child.exitCode !== null || child.signalCode !== null);
  assert.equal(child.exitCode, 0);
}

test('quiet Chrome readiness starts without tabs and repeated launches preserve existing user pages', { timeout: 45000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'v2-quiet-readiness-'));
  const extra = ['--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0'];
  const launch = (args: string[]) => spawn(chromium.executablePath(), [...args, ...extra], { windowsHide: true, stdio: 'ignore' });
  const children: ChildProcess[] = [];
  let browser: Browser | undefined;
  try {
    const child = launch(readinessChromeArguments(directory)); children.push(child);
    await until(() => existsSync(join(directory, 'DevToolsActivePort')));
    const port = Number(readFileSync(join(directory, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0]!;
    assert.equal(context.pages().length, 0, 'Cold readiness must not open a blank tab');
    const blank = await context.newPage();
    const work = await context.newPage(); await work.goto('data:text/html,<title>Existing work</title><input value="retain me">');
    const pages = new Set(context.pages());
    // Demonstrate the old launch's real extra-tab effect in this disposable profile.
    const extraPage = context.waitForEvent('page');
    const oldLaunch = launch(['--user-data-dir=' + directory, '--profile-directory=Profile 2', 'about:blank']); children.push(oldLaunch);
    const oldBlank = await extraPage; await exit(oldLaunch);
    assert.equal(oldBlank.url(), 'about:blank'); assert.equal(context.pages().length, 3); await oldBlank.close();
    let unexpectedPages = 0; context.on('page', () => { unexpectedPages++; });
    for (let i = 0; i < 3; i++) {
      const again = launch(readinessChromeArguments(directory)); children.push(again); await exit(again);
    }
    await pause(500);
    assert.equal(unexpectedPages, 0); assert.deepEqual(new Set(context.pages()), pages);
    assert.equal(blank.isClosed(), false); assert.equal(blank.url(), 'about:blank');
    assert.equal(await work.locator('input').inputValue(), 'retain me');
  } finally {
    if (browser) { const session = await browser.newBrowserCDPSession(); await session.send('Browser.close').catch(() => {}); await browser.close(); }
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await until(() => children.every(child => child.exitCode !== null || child.signalCode !== null));
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
