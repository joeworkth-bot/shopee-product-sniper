import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { inTransaction, openDatabase, rollbackTo, schemaVersion, verifyIntegrity } from '../src/storage/database.js';
import { migrateTo } from '../src/storage/migrations.js';
import { createRepositories, type ObservationRecord } from '../src/storage/repositories.js';

function withTemporaryDatabase(run: (filename: string) => void): void {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'shopee-v2-storage-'));
  const filename = path.join(directory, 'business.db');
  try {
    run(filename);
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EPERM')) throw error;
    }
  }
}

function observation(overrides: Partial<ObservationRecord> = {}): ObservationRecord {
  return {
    observationId: 'obs-round-1-239503851-50804896584',
    roundId: 'round-1',
    storeKey: 'havaianas',
    shopId: '239503851',
    itemId: '50804896584',
    title: 'Example shoe',
    imageUrl: 'https://cf.shopee.co.th/file/example-image',
    productUrl: 'https://shopee.co.th/havaianas_officialshop/example-i.239503851.50804896584',
    observedAt: '2026-09-25T01:00:00.000Z',
    postedAt: '2026-09-20T01:00:00.000Z',
    price: 1290,
    rating: 4.8,
    salesValue: 123,
    salesRaw: '123',
    salesPrecision: 'exact',
    salesMetric: 'displayed',
    salesSource: 'dom',
    extraComm: true,
    identityEvidence: 'configured-shop',
    adapterVersion: 'shopee-v2-poc-4-react-dates',
    pageIndex: 0,
    cardText: 'Example shoe 123 sold',
    badge: 'ExtraCOMM',
    evidenceSource: 'react',
    rawCtime: 1758320400,
    historicalSold: null,
    periodSold: null,
    dateStatus: 'valid',
    dateSource: 'react',
    dateCandidates: [{
      source: 'react',
      raw: 1758320400,
      capturedAt: '2026-09-25T01:00:00.000Z',
      value: '2025-09-20T01:00:00.000Z',
      reason: 'valid',
      location: 'card.fiber[0].memoizedProps.item_data',
    }],
    dateIncomplete: false,
    ...overrides,
  };
}

test('opens a file-backed V2 database with WAL, foreign keys, and a stable schema version', () => {
  withTemporaryDatabase(filename => {
    const db = openDatabase(filename);
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(db.pragma('synchronous', { simple: true }), 2);
    assert.equal(schemaVersion(db), 8);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observations'").get());
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scout_accounts'").get());
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='product_catalog'").get());
    db.close();

    const reopened = openDatabase(filename);
    assert.equal(schemaVersion(reopened), 8);
    assert.equal(reopened.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(reopened.pragma('synchronous', { simple: true }), 2);
    reopened.close();
    assert.ok(readFileSync(filename).length > 0);
  });
});

test('rolls an isolated database back transactionally without touching V1 data', () => {
  withTemporaryDatabase(filename => {
    const db = openDatabase(filename);
    const repositories = createRepositories(db);
    repositories.settings.set({ key: 'language', value: { locale: 'th-TH' } });
    assert.equal(repositories.settings.get('language')?.value.locale, 'th-TH');

    rollbackTo(db, 1);
    assert.equal(schemaVersion(db), 1);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_ingest_state'").get(), undefined);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='observations'").get());
    assert.equal(repositories.settings.get('language')?.value.locale, 'th-TH');

    migrateTo(db, 2);
    assert.equal(schemaVersion(db), 2);
    assert.equal(repositories.settings.get('language')?.value.locale, 'th-TH');
    rollbackTo(db, 1);

    rollbackTo(db, 0);

    assert.equal(schemaVersion(db), 0);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='stores'").get(), undefined);
    db.close();
  });
});

test('rolls back a repository transaction and exposes every V2 capability through repositories', () => {
  withTemporaryDatabase(filename => {
    const db = openDatabase(filename);
    const repositories = createRepositories(db);
    assert.throws(() => inTransaction(db, () => {
      repositories.settings.set({ key: 'will-rollback', value: { enabled: true } });
      throw new Error('abort test transaction');
    }), /abort test transaction/);
    assert.equal(repositories.settings.get('will-rollback'), undefined);
    verifyIntegrity(db);

    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
    assert.deepEqual(tables, [
      'attempts', 'backup_metadata', 'cohorts', 'daily_items','daily_score_snapshots', 'daily_selection_revisions', 'daily_sets', 'jobs', 'observations',
      'product_catalog', 'rounds', 'runtime_ingest_receipts', 'runtime_ingest_state', 'runtime_observation_origin', 'runtime_scan_events', 'runtime_store_ends', 'scan_store_discoveries', 'schema_migrations','score_policies', 'score_projections', 'score_versions', 'scout_accounts', 'scout_alerts', 'settings', 'shortlists', 'stores', 'use_event_cohorts', 'use_events',
    ]);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
    assert.deepEqual(indexes, [
      'attempts_job_idx', 'daily_items_set_status_idx', 'jobs_round_status_idx', 'observations_observed_at_idx', 'observations_product_desc_idx', 'observations_product_idx',
      'observations_round_store_idx', 'product_catalog_category_score_idx', 'product_catalog_posted_idx', 'product_catalog_source_seen_idx', 'product_catalog_store_seen_idx', 'runtime_receipts_job_idx', 'runtime_scan_events_page_idx', 'scan_store_discoveries_store_idx', 'score_projections_observation_idx', 'scout_accounts_affiliate_uq', 'scout_accounts_priority_idx', 'scout_accounts_user_uq', 'scout_alerts_active_idx', 'shortlist_status_idx', 'use_events_product_idx',
    ]);
    assert.deepEqual(Object.keys(repositories).sort(), [
      'attempts', 'backups', 'catalog', 'cohorts', 'dailyItems', 'dailySets', 'discoveries', 'jobs', 'observations', 'rounds',
      'runtime', 'scanEvents', 'scoreProjections', 'scoreVersions', 'settings', 'shortlists', 'stores', 'useEvents',
    ].sort());
    db.close();
  });
});

test('round-trips immutable observation facts and provenance without converting unknown to zero', () => {
  withTemporaryDatabase(filename => {
    const db = openDatabase(filename);
    const repositories = createRepositories(db);
    repositories.stores.create({
      key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas_officialshop',
      shopId: '239503851', limit: 50, traits: ['many-extra'],
    });
    repositories.rounds.create({
      roundId: 'round-1', purpose: 'normal', status: 'running', slot: '2026-09-25-08',
      startedAt: '2026-09-25T01:00:00.000Z', configHash: 'config', candidateId: 'candidate',
      sourceHash: 'source', buildHash: 'build', policyHash: 'policy', accountRef: 'account',
      profileRef: 'profile', sessionEpoch: 'session',
    });
    repositories.observations.insert(observation());
    const stored = repositories.observations.get('obs-round-1-239503851-50804896584');
    assert.deepEqual(stored, observation());

    const unknown = observation({
      observationId: 'obs-round-1-239503851-40058215466', itemId: '40058215466',
      salesValue: null, salesRaw: 'ขายแล้วหลายพันชิ้น', salesPrecision: 'unknown',
      salesSource: 'dom', salesMetric: 'displayed', postedAt: null, dateStatus: 'missing',
      dateSource: 'none', dateCandidates: [], rawCtime: null,
    });
    repositories.observations.insert(unknown);
    assert.equal(repositories.observations.get(unknown.observationId)?.salesValue, null);
    assert.equal(repositories.observations.get(unknown.observationId)?.salesPrecision, 'unknown');
    assert.throws(() => repositories.observations.insert(observation({
      observationId: 'obs-round-1-239503851-conflict', itemId: 'conflict', dateStatus: 'conflict', dateSource: 'react',
    })), /CHECK|constraint/i);
    assert.throws(() => repositories.observations.insert(observation()), /UNIQUE|unique|constraint/i);
    db.close();
  });
});

test('enforces repository-level foreign keys and logical job attempt uniqueness', () => {
  withTemporaryDatabase(filename => {
    const db = openDatabase(filename);
    const repositories = createRepositories(db);
    repositories.stores.create({
      key: 'havaianas', name: 'Havaianas', url: 'https://shopee.co.th/havaianas_officialshop',
      shopId: '239503851', limit: 50, traits: [],
    });
    repositories.rounds.create({
      roundId: 'round-1', purpose: 'normal', status: 'running', slot: null,
      startedAt: '2026-09-25T01:00:00.000Z', configHash: 'config', candidateId: null,
      sourceHash: null, buildHash: null, policyHash: null, accountRef: null,
      profileRef: null, sessionEpoch: null,
    });
    repositories.jobs.create({
      jobId: 'job-1', roundId: 'round-1', storeKey: 'havaianas', status: 'queued',
      scheduledAt: '2026-09-25T01:00:00.000Z',
    });
    repositories.attempts.create({ attemptId: 'attempt-1', jobId: 'job-1', attemptNo: 1, status: 'running' });
    assert.throws(() => repositories.attempts.create({ attemptId: 'attempt-2', jobId: 'job-1', attemptNo: 1, status: 'queued' }), /UNIQUE|unique|constraint/i);
    assert.throws(() => repositories.jobs.create({
      jobId: 'job-2', roundId: 'round-1', storeKey: 'missing-store', status: 'queued', scheduledAt: null,
    }), /FOREIGN KEY|foreign key|constraint/i);
    db.close();
  });
});
