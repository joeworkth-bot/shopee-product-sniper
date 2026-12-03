import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createApiServer } from '../src/api/server.js';
import { validateBackup } from '../src/backup/manifest.js';
import { restoreRuntime, resumeAfterRestore } from '../src/backup/restore.js';
import { createSelectionService } from '../src/core/selection-service.js';
import {bangkokDate} from '../src/core/use-events.js';
import { openDatabase, inTransaction } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { beginRuntimeAttempt, createRuntimeReceiver } from '../src/runtime/ingestion.js';
import { ensureCurrentRound, manualResume, nextRunnableJob, pauseQueue, queueBlockedByPriorRound } from '../src/runtime/jobs.js';
import {consumeScanDispatch,nextScanDispatch} from '../src/runtime/scan-recovery.js';
import { maintenanceRequested } from '../src/runtime/maintenance.js';
import { allRows } from './backup-fixture.js';
import { fixtureObservation, newAttempt, runtimeEnvelope, systemHarness } from './helpers/system-harness.js';

test('partial → auth pause → checked Resume → facts/selection/use/Undo → backup/restore/reopen', {timeout: 30_000}, async () => {
  const h = systemHarness(); let api: ReturnType<typeof createApiServer> | undefined;
  try {
    const at = new Date().toISOString(); const round = ensureCurrentRound(h.db, h.repos,
      {id: bangkokDate(at)+'-00', at: Date.parse(at)}, ['fixture-store'], h.identity);
    const jobId = `${round.roundId}:fixture-store`;
    const observations = [fixtureObservation('1', at, 'exact'), fixtureObservation('2', at, 'rounded'),
      fixtureObservation('3', at, 'unknown')];
    const first = newAttempt(); const firstAttempt = inTransaction(h.db,()=>{consumeScanDispatch(h.repos,round.roundId,jobId);return beginRuntimeAttempt(h.db, h.repos,
      {jobId, ...first, expectedRoundId: round.roundId, expectedPurpose: 'normal',
        expectedConfigHash: h.identity.configHash, expectedSessionEpoch: h.identity.sessionEpoch});});
    const send = (attemptId: string, token: string, generation: number, sequence: number, event: unknown) =>
      createRuntimeReceiver(h.db, h.repos).accept(runtimeEnvelope(round.roundId, jobId, attemptId, token, generation, sequence, event));
    const handshake = {type: 'handshake', at, handshake: {extensionId: 'a'.repeat(32), buildHash: h.identity.buildHash,
      candidateId: h.identity.candidateId, receivedAt: at}};
    const page = {type: 'page', storeKey: 'fixture-store', at, pageIndex: 0, cardCount: 3, fingerprint: 'fixture-page',
      sortConfirmed: true, observations, roundedCards: 1, screenshot: null};
    send(first.attemptId, first.token, firstAttempt.generation, 1, handshake);
    send(first.attemptId, first.token, firstAttempt.generation, 2, page);
    send(first.attemptId, first.token, firstAttempt.generation, 3, {type: 'store-end', storeKey: 'fixture-store', at,
      status: 'partial', reason: 'dom-changed', count: 3, pages: 1, detail: '', screenshot: null});
    send(first.attemptId, first.token, firstAttempt.generation, 4, {type: 'round-end', at, paused: false});
    assert.equal(h.repos.rounds.get(round.roundId)?.status, 'partial');
    assert.equal(nextRunnableJob(h.repos, round.roundId)?.jobId,jobId);
    assert.equal(nextScanDispatch(h.repos,round.roundId)?.phase,'automatic-recovery','ordinary partial offers one recovery before an account pause');
    pauseQueue(h.db, h.repos, round.roundId, 'captcha-required');
    assert.equal(queueBlockedByPriorRound(h.repos), true);
    assert.throws(() => manualResume(h.db, h.repos, round.roundId, 'wrong-epoch', h.identity.accountRef,
      h.identity.profileRef), /session/);
    assert.equal(h.repos.rounds.get(round.roundId)?.status, 'paused');
    manualResume(h.db, h.repos, round.roundId, h.identity.sessionEpoch, h.identity.accountRef, h.identity.profileRef);
    assert.equal(nextRunnableJob(h.repos, round.roundId)?.jobId, jobId);
    const second = newAttempt(); const secondAttempt = inTransaction(h.db,()=>{consumeScanDispatch(h.repos,round.roundId,jobId);return beginRuntimeAttempt(h.db, h.repos,
      {jobId, ...second, expectedRoundId: round.roundId, expectedPurpose: 'normal',
        expectedConfigHash: h.identity.configHash, expectedSessionEpoch: h.identity.sessionEpoch});});
    assert.throws(() => send(first.attemptId, first.token, firstAttempt.generation, 5, page), /stale/);
    send(second.attemptId, second.token, secondAttempt.generation, 1, handshake);
    send(second.attemptId, second.token, secondAttempt.generation, 2, page);
    send(second.attemptId, second.token, secondAttempt.generation, 3, {type: 'store-end', storeKey: 'fixture-store', at,
      status: 'complete', reason: 'end-of-results', count: 3, pages: 1, detail: '', screenshot: null,runComplete:true});
    send(second.attemptId, second.token, secondAttempt.generation, 4, {type: 'round-end', at, paused: false});
    assert.equal(h.repos.rounds.get(round.roundId)?.status, 'complete');
    assert.equal(h.repos.observations.listForRound(round.roundId).length, 3, 'replay must not duplicate facts');

    // A later probe can contain tempting facts but must not become the normal selection source.
    h.repos.rounds.create({roundId: 'fixture-probe', purpose: 'probe', status: 'complete', slot: null, startedAt: at,
      finishedAt: at, configHash: null, candidateId: null, sourceHash: null, buildHash: null, policyHash: null,
      accountRef: null, profileRef: null, sessionEpoch: null});
    const copied = h.repos.observations.listForRound(round.roundId)[0]!;
    h.repos.observations.insert({...copied, observationId: 'probe-observation', roundId: 'fixture-probe', itemId: '999',
      productUrl: 'https://shopee.co.th/product/123/999', title: 'Probe only'});
    assert.equal(h.repos.rounds.latestCompleteNormal()?.roundId, round.roundId);
    h.repos.settings.set({key: 'api:daily-target', value: {count: 3}});
    const selected = createSelectionService(h.db, h.repos).refresh();
    assert.equal(selected.items.length, 3);
    assert.equal(selected.items.some(item => item.observationId === 'probe-observation'), false);

    api = createApiServer({db: h.db, repos: h.repos, token: h.token, allowedOrigins: [], commands: {
      scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed',
    }});
    const headers = {authorization: `Bearer ${h.token}`};
    const post = (url: string, payload: Record<string, unknown>) => api!.inject({method: 'POST', url, headers, payload});
    const products = (await api.inject({method: 'GET', url: `/api/v1/products?roundId=${round.roundId}`, headers})).json();
    assert.deepEqual(products.items.map((item: {salesPrecision: string}) => item.salesPrecision).sort(), ['exact', 'rounded', 'unknown']);
    assert.equal(products.items.find((item: {itemId: string}) => item.itemId === '3').salesValue, null);
    assert.equal(products.items.find((item: {itemId: string}) => item.itemId === '2').salesRaw, '2k+');
    const observationId = selected.items[0]!.observationId;
    const used = (await post('/api/v1/use-events', {observationId, actionId: 'system_use_0001'})).json().event;
    assert.equal((await post('/api/v1/use-events', {observationId, actionId: 'system_use_0001'})).json().event.useEventId, used.useEventId);
    const undoUrl = `/api/v1/use-events/${used.useEventId}/undo`;
    const undone = (await post(undoUrl, {actionId: 'system_undo_0001'})).json().event;
    assert.equal((await post(undoUrl, {actionId: 'system_undo_0001'})).json().event.useEventId, undone.useEventId);
    const before = allRows(h.db);
    const backup = (await post('/api/v1/backups', {})).json().manifest as {backupId: string; database: string};
    await validateBackup(join(h.directory, 'backups', backup.backupId));
    h.repos.settings.set({key: 'after-backup', value: {mustDisappear: true}});
    await api.close(); api = undefined; h.db.close();
    const restored = await restoreRuntime(h.directory, backup.backupId);
    assert.equal(maintenanceRequested(h.directory), true);
    assert.ok(restored.safetyId);
    await resumeAfterRestore(h.directory);
    assert.equal(maintenanceRequested(h.directory), false);
    const reopened = openDatabase(h.filename);
    try {
      assert.deepEqual(allRows(reopened), before);
      const reread = createRepositories(reopened);
      assert.equal(reread.rounds.latestCompleteNormal()?.roundId, round.roundId);
      assert.equal(reread.observations.listForRound('fixture-probe').length, 1);
      assert.equal(reread.useEvents.listForProduct('123', selected.items[0]!.itemId).length, 2);
      assert.equal(reread.settings.get('after-backup'), undefined);
    } finally { reopened.close(); }
  } finally { await api?.close(); h.cleanup(); }
});
