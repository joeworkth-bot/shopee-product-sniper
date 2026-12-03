import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('historical accelerated and supplement flags cannot start a current candidate run', () => {
  const temp = mkdtempSync(join(tmpdir(), 'sniper-cli-historical-'));
  try {
    for (const [name, flag, value] of [
      ['accelerated', '--accelerated-start-in-minutes', '1'],
      ['supplement', '--supplement-campaign', 'old-campaign'],
    ] as const) {
      const data = join(temp, name);
      const child = spawnSync(process.execPath, [resolve('dist/src/cli.js'), 'watch', '--collector', 'extension',
        '--mode', 'foreground', '--rounds', '4', flag, value, '--data', data], {
        cwd: resolve('.'), encoding: 'utf8', timeout: 1_500, windowsHide: true,
      });
      assert.equal(child.error, undefined, `${flag} should be rejected immediately`);
      assert.equal(child.status, 1);
      assert.match(child.stderr, /Historical acceleration options are disabled for the current candidate/);
      assert.equal(existsSync(data), false, 'rejected historical option must not create runtime state');
    }
  } finally {
    assert.equal(dirname(resolve(temp)), resolve(tmpdir()));
    rmSync(temp, { recursive: true, force: true });
  }
});
