import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/storage/database.js';
import { FULL_PLAN, SMOKE_PLAN, assertBenchDatabasePath, datasetShape, freshBenchDirectory,
  hashDataset, requestBenchCancellation, roundIdAt, seedSynthetic, slotAt } from '../bench/seed.js';

test('benchmark target is a fresh direct child of ignored V2 data/bench, never runtime/V1/link paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'v2-bench-safety-'));
  try {
    const first = freshBenchDirectory(root, 'safe-run-001');
    assert.equal(assertBenchDatabasePath(root, first.databasePath), first.databasePath);
    assert.throws(() => freshBenchDirectory(root, 'safe-run-001'), /exist/);
    writeFileSync(join(first.directory, 'checkpoint.json'), JSON.stringify({stage: 'seeding'}));
    assert.equal(requestBenchCancellation(root, 'safe-run-001'), true);
    assert.equal(requestBenchCancellation(root, 'safe-run-001'), false);
    assert.throws(() => requestBenchCancellation(root, '../runtime'), /Invalid benchmark run ID/);
    for (const unsafe of [join(root, 'data', 'runtime', 'runtime.sqlite'),
      join(root, '..', 'runtime.sqlite'), join(root, 'data', 'bench', '..', 'runtime', 'runtime.sqlite'),
      join(root, 'data', 'bench', 'safe-run-001', 'other.sqlite')])
      assert.throws(() => assertBenchDatabasePath(root, unsafe), /Benchmark database/);
    assert.throws(() => freshBenchDirectory(root, '../runtime'), /Invalid benchmark run ID/);

    const outside = mkdtempSync(join(tmpdir(), 'v2-bench-outside-'));
    try {
      const linked = join(root, 'data', 'bench', 'linked-run');
      try {
        symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
        assert.throws(() => assertBenchDatabasePath(root, join(linked, 'runtime.sqlite')), /link/);
      } catch (error) {
        // Some Windows accounts cannot create links; path traversal and exclusive-run checks above still apply.
        if (!(error instanceof Error) || !('code' in error) || !['EPERM', 'EACCES'].includes(String(error.code))) throw error;
      }
    } finally { rmSync(outside, {recursive: true, force: true}); }
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('fixed seed yields the same logical SQLite hash and exact daily cardinalities in separate temp runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'v2-bench-repeat-'));
  const hashes: string[] = [];
  try {
    const plan = {...SMOKE_PLAN, seed: 42};
    for (const runId of ['repeat-a', 'repeat-b']) {
      const paths = freshBenchDirectory(root, runId);
      const db = openDatabase(paths.databasePath);
      try {
        await seedSynthetic(db, paths.directory, plan, () => false, () => undefined);
        assert.deepEqual(datasetShape(db, plan), {stores: 2, rounds: 2, jobs: 4, observations: 12,
          distinctProductsPerDay: 6, malformedGroups: 0});
        hashes.push(await hashDataset(db, () => false));
        const first = db.prepare('SELECT shop_id, item_id, purpose FROM observations JOIN rounds USING(round_id) LIMIT 1')
          .get() as {shop_id: string; item_id: string; purpose: string};
        assert.match(`${first.shop_id}:${first.item_id}`, /^\d+:\d+$/);
        assert.equal(first.purpose, 'normal');
      } finally { db.close(); }
    }
    assert.equal(hashes[0], hashes[1]);
    assert.equal(FULL_PLAN.stores * FULL_PLAN.productsPerStore * FULL_PLAN.days, 2_190_000);
    assert.equal(Date.parse(slotAt(plan, 1)) - Date.parse(slotAt(plan, 0)), 86_400_000);
    assert.match(roundIdAt(plan, 1), /^synthetic-\d{4}-\d{2}-\d{2}-00$/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
