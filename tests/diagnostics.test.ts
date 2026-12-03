import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyDiagnosticRetention, fullTraceEnabled, persistDiagnostic, sanitizeDiagnostic } from '../src/runtime/diagnostics.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'v2-diagnostics-'));
  for (const name of ['diagnostics/logs', 'diagnostics/traces', 'diagnostics/screenshots', 'diagnostics/evidence',
    'backups/manual', 'restore-operations/op', 'profile', 'rounds']) mkdirSync(join(root, name), {recursive: true});
  const write = (relative: string, bytes: number, ageDays: number) => {
    const path = join(root, relative); writeFileSync(path, 'x'.repeat(bytes));
    const at = new Date(Date.UTC(2026, 8, 25) - ageDays * 86_400_000); utimesSync(path, at, at); return path;
  };
  return {root, write, cleanup: () => rmSync(root, {recursive: true, force: true})};
}

test('retention dry-run and cleanup enforce age then aggregate size without leaving the diagnostic root', () => {
  const f = fixture();
  try {
    const old = f.write('diagnostics/logs/old.log', 8, 15);
    const oldest = f.write('diagnostics/traces/oldest.json', 7, 10);
    const newFile = f.write('diagnostics/screenshots/new.png', 6, 1);
    const active = f.write('diagnostics/logs/current.active', 5, 30);
    const business = [f.write('backups/manual/snapshot.sqlite', 9, 30), f.write('restore-operations/op/original.sqlite', 9, 30),
      f.write('profile/Cookies', 9, 30), f.write('rounds/events.jsonl', 9, 30), f.write('diagnostics/evidence/acceptance.png', 9, 30)];
    const preview = applyDiagnosticRetention(f.root, {dryRun: true, now: new Date('2026-09-25T00:00:00Z'), maxBytes: 11});
    assert.deepEqual(preview.removed.map(item => [item.path, item.reason]), [
      ['logs\\old.log', 'expired'], ['traces\\oldest.json', 'size-cap'],
    ]);
    assert.equal(preview.protected.includes('logs\\current.active'), true);
    assert.equal(preview.retainedBytes, 11); assert.equal(preview.capSatisfied, true);
    assert.ok(existsSync(old)); assert.ok(existsSync(oldest));
    const applied = applyDiagnosticRetention(f.root, {dryRun: false, now: new Date('2026-09-25T00:00:00Z'), maxBytes: 11});
    assert.equal(applied.dryRun, false); assert.equal(existsSync(old), false); assert.equal(existsSync(oldest), false);
    assert.ok(existsSync(newFile)); assert.ok(existsSync(active)); for (const path of business) assert.ok(existsSync(path));
  } finally { f.cleanup(); }
});

test('active diagnostics remain protected and can leave the size cap explicitly unsatisfied', () => {
  const f = fixture();
  try {
    const active = f.write('diagnostics/traces/collector.json', 20, 30);
    const outside = f.write('backups/manual/snapshot.sqlite', 2, 1);
    const result = applyDiagnosticRetention(f.root, {dryRun: false, now: new Date('2026-09-25T00:00:00Z'), maxBytes: 1, activePaths: [active]});
    assert.equal(result.capSatisfied, false); assert.equal(result.retainedBytes, 20); assert.ok(existsSync(active));
    assert.throws(() => applyDiagnosticRetention(f.root, {activePaths: [outside]}), /outside/);
    f.write('diagnostics/logs/second.log', 1, 1);
    assert.throws(() => applyDiagnosticRetention(f.root, {dryRun: false, maxEntries: 1}), /entry limit/);
    assert.ok(existsSync(active));
    rmSync(join(f.root, 'diagnostics'), {recursive: true}); writeFileSync(join(f.root, 'diagnostics'), 'not-a-directory');
    assert.throws(() => applyDiagnosticRetention(f.root), /real directory/);
  } finally { f.cleanup(); }
});

test('directory links and full trace input fail closed or remain protected', t => {
  const f = fixture();
  try {
    const outside = join(f.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'secret.txt'), 'keep');
    const link = join(f.root, 'diagnostics/logs/linked');
    try {
      symlinkSync(outside, link, 'junction');
      const result = applyDiagnosticRetention(f.root, {dryRun: false, now: new Date('2026-09-25T00:00:00Z'), maxBytes: 0});
      assert.equal(result.protected.includes('logs\\linked'), true); assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'keep');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      t.diagnostic('Windows policy denied junction creation; outside-root active path rejection remains covered');
    }
    assert.equal(fullTraceEnabled({V2_FULL_TRACE: '1'}), true);
    assert.equal(fullTraceEnabled({V2_FULL_TRACE: 'true'}), false);
    const sanitized = sanitizeDiagnostic({authorization: 'Bearer secret', cookie: 'a=b',
      url: 'https://shopee.co.th/store?page=2&token=secret#private', profilePath: 'C:\\Users\\A\\profile\\Cookies',
      prose: 'Authorization: Bearer abc cookie=session123 open https://user:pass@shopee.co.th/a?token=private#x',
      headers: 'Cookie: SID=abc; PREF="private value"\nSet-Cookie: AUTH=xyz; HttpOnly; Secure'}) as Record<string, string>;
    assert.equal(sanitized.authorization, '[redacted]'); assert.equal(sanitized.cookie, '[redacted]');
    assert.equal(sanitized.url, 'https://shopee.co.th/store'); assert.equal(sanitized.profilePath, '[redacted-path]');
    assert.equal(sanitized.prose, 'Authorization: Bearer [redacted] cookie=[redacted] open https://shopee.co.th/a');
    assert.equal(sanitized.headers, 'Cookie: [redacted]\nSet-Cookie: [redacted]');
    assert.throws(() => persistDiagnostic(f.root, 'traces', 'full.json', sanitized, {}), /not enabled/);
    const trace = persistDiagnostic(f.root, 'traces', 'full.json', {token: 'secret', url: 'https://shopee.co.th/a?q=private#x'}, {V2_FULL_TRACE: '1'});
    assert.deepEqual(JSON.parse(readFileSync(trace, 'utf8')), {token: '[redacted]', url: 'https://shopee.co.th/a'});
    assert.throws(() => persistDiagnostic(f.root, 'logs', '../escape.json', {}), /filename/);
  } finally { f.cleanup(); }
});

test('cleanup fails closed when an allowed ancestor becomes a junction after scanning', t => {
  const f = fixture();
  try {
    const target = f.write('diagnostics/logs/delete.log', 4, 30);
    const outside = join(f.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'delete.log'), 'keep');
    const originalLogs = join(f.root, 'diagnostics/logs-original');
    try {
      assert.throws(() => applyDiagnosticRetention(f.root, {dryRun: false, maxBytes: 0, checkpoint: point => {
        if (point !== 'scanned') return;
        renameSync(join(f.root, 'diagnostics/logs'), originalLogs);
        symlinkSync(outside, join(f.root, 'diagnostics/logs'), 'junction');
      }}), /ancestor changed/);
      assert.ok(existsSync(join(outside, 'delete.log'))); assert.ok(existsSync(join(originalLogs, 'delete.log')));
      assert.equal(existsSync(target), true, 'lexical target now names outside file but must remain present');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      t.diagnostic('Windows policy denied junction creation');
    }
  } finally { f.cleanup(); }
});
