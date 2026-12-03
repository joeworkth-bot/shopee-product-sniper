import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { requestSignature, validSignature } from '../src/extension-protocol.js';
import { ExtensionTransport } from '../src/extension-transport.js';

const extensionId = 'a'.repeat(32);
const secret = 'cd'.repeat(32);
async function signed(port: number, method: 'GET' | 'POST', path: string, body = '', overrides: Record<string, string> = {}) {
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, ...(method === 'POST' ? { body } : {}),
    headers: { Origin: `chrome-extension://${extensionId}`, 'x-v2-extension-id': extensionId,
      'x-v2-timestamp': timestamp, 'x-v2-nonce': nonce,
      'x-v2-signature': requestSignature(secret, method, path, timestamp, nonce, body), ...overrides },
  });
  const raw = await response.text();
  if (response.status === 200 || response.status === 204 || response.status === 428) {
    assert.equal(validSignature(secret, response.headers.get('x-v2-signature') ?? '', 'RESPONSE', path,
      response.headers.get('x-v2-timestamp') ?? '', response.headers.get('x-v2-nonce') ?? '', raw), true);
  }
  return { status: response.status, raw };
}

test('one authenticated job accepts one matching result; duplicate is idempotent and stale is fenced', async () => {
  const transport = new ExtensionTransport(extensionId, secret, 0);
  await transport.start();
  try {
    const pending = transport.request('pose', 0, 'https://shopee.co.th/poseehome.th?page=0&sortBy=ctime', 2000);
    const port = transport.boundPort;
    const first = await signed(port, 'GET', '/v1/job');
    assert.equal(first.status, 200);
    const job = JSON.parse(first.raw) as { lease: string; requestId: string; storeKey: string; pageIndex: number };
    assert.equal(job.lease, transport.lease);
    const redelivered = await signed(port, 'GET', '/v1/job');
    assert.equal(redelivered.status, 200);
    assert.equal(redelivered.raw, first.raw);
    const result = JSON.stringify({ version: 1, lease: job.lease, requestId: job.requestId,
      storeKey: job.storeKey, pageIndex: job.pageIndex, capturedAt: new Date().toISOString(), renderComplete: true,
      snapshot: { url: 'https://shopee.co.th/poseehome.th', access: null, empty: true,
        endEvidence: true, sortConfirmed: true, cards: [] } });
    assert.equal((await signed(port, 'POST', '/v1/result', result)).status, 200);
    assert.equal((await pending).requestId, job.requestId);
    const cached = (transport as unknown as { results: Map<string, string> }).results.get(job.requestId);
    assert.match(cached ?? '', /^[a-f0-9]{64}$/);
    assert.notEqual(cached, result, 'replay cache must retain a fixed-size hash, not the result body');
    const nextPending = transport.request('pose', 1, 'https://shopee.co.th/poseehome.th?page=1&sortBy=ctime', 2000);
    const nextJob = JSON.parse((await signed(port, 'GET', '/v1/job')).raw) as typeof job;
    assert.equal((await signed(port, 'POST', '/v1/result', result)).status, 200);
    assert.equal((await signed(port, 'POST', '/v1/result', result.replace('"empty":true', '"empty":false'))).status, 409);
    assert.equal((await signed(port, 'POST', '/v1/result', result.replace(job.lease, randomUUID()))).status, 409);
    const nextResult = JSON.stringify({ version: 1, lease: nextJob.lease, requestId: nextJob.requestId,
      storeKey: nextJob.storeKey, pageIndex: nextJob.pageIndex, capturedAt: new Date().toISOString(), renderComplete: true,
      snapshot: { url: 'https://shopee.co.th/poseehome.th', access: null, empty: true,
        endEvidence: true, sortConfirmed: true, cards: [] } });
    assert.equal((await signed(port, 'POST', '/v1/result', nextResult)).status, 200);
    assert.equal((await nextPending).requestId, nextJob.requestId);
  } finally { await transport.close(); }
});

test('loopback rejects foreign origin, bad signature, replayed nonce, wrong route and occupied port', async () => {
  const transport = new ExtensionTransport(extensionId, secret, 0);
  await transport.start();
  try {
    const port = transport.boundPort;
    const preflight = await fetch(`http://127.0.0.1:${port}/v1/job`, { method: 'OPTIONS',
      headers: { Origin: `chrome-extension://${extensionId}`, 'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-v2-extension-id,x-v2-timestamp,x-v2-nonce,x-v2-signature' } });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-v2-signature/);
    assert.equal((await signed(port, 'GET', '/v1/job', '', { Origin: 'chrome-extension://' + 'b'.repeat(32) })).status, 403);
    assert.equal((await signed(port, 'GET', '/v1/job', '', { 'x-v2-signature': '0'.repeat(64) })).status, 401);
    assert.equal((await signed(port, 'GET', '/wrong')).status, 403);
    const at = String(Date.now()); const nonce = randomUUID();
    const headers = { Origin: `chrome-extension://${extensionId}`, 'x-v2-extension-id': extensionId,
      'x-v2-timestamp': at, 'x-v2-nonce': nonce,
      'x-v2-signature': requestSignature(secret, 'GET', '/v1/job', at, nonce, '') };
    await fetch(`http://127.0.0.1:${port}/v1/job`, { headers });
    const replay = await fetch(`http://127.0.0.1:${port}/v1/job`, { headers });
    assert.equal(replay.status, 409);
    const occupied = new ExtensionTransport(extensionId, secret, port);
    await assert.rejects(occupied.start(), /EADDRINUSE/);
  } finally { await transport.close(); }
});

test('transport timeout cannot accept a late result or overlap another active job', async () => {
  const transport = new ExtensionTransport(extensionId, secret, 0);
  await transport.start();
  try {
    const pending = transport.request('pose', 0, 'https://shopee.co.th/poseehome.th?page=0&sortBy=ctime', 40);
    assert.throws(() => transport.request('pose', 1, 'https://shopee.co.th/poseehome.th?page=1&sortBy=ctime', 40), /one extension page/);
    const job = JSON.parse((await signed(transport.boundPort, 'GET', '/v1/job')).raw) as { lease: string; requestId: string };
    await assert.rejects(pending, /timed out/);
    const late = JSON.stringify({ version: 1, lease: job.lease, requestId: job.requestId, storeKey: 'pose', pageIndex: 0,
      capturedAt: new Date().toISOString(), renderComplete: true,
      snapshot: { url: 'https://shopee.co.th/poseehome.th', access: null, empty: true,
        endEvidence: true, sortConfirmed: true, cards: [] } });
    assert.equal((await signed(transport.boundPort, 'POST', '/v1/result', late)).status, 409);
  } finally { await transport.close(); }
});

test('a dormant extension may poll late and still receive the full capture deadline', async () => {
  const transport = new ExtensionTransport(extensionId, secret, 0, 2500);
  await transport.start();
  try {
    const observed = transport.request('pose', 0, 'https://shopee.co.th/poseehome.th?page=0&sortBy=ctime', 100)
      .then(result => ({ result, error: null as Error | null }), error => ({ result: null, error: error as Error }));
    await new Promise(resolveDelay => setTimeout(resolveDelay, 1700));
    const job = JSON.parse((await signed(transport.boundPort, 'GET', '/v1/job')).raw) as {
      lease: string; requestId: string; storeKey: string; pageIndex: number;
    };
    const result = JSON.stringify({ version: 1, lease: job.lease, requestId: job.requestId,
      storeKey: job.storeKey, pageIndex: job.pageIndex, capturedAt: new Date().toISOString(), renderComplete: true,
      snapshot: { url: 'https://shopee.co.th/poseehome.th', access: null, empty: true,
        endEvidence: true, sortConfirmed: true, cards: [] } });
    assert.equal((await signed(transport.boundPort, 'POST', '/v1/result', result)).status, 200);
    const settled = await observed;
    assert.equal(settled.error, null);
    assert.equal(settled.result?.requestId, job.requestId);
  } finally { await transport.close(); }
});

test('idle 204 never closes a tab; an explicit terminal close requires its signed matching acknowledgement', async () => {
  const transport = new ExtensionTransport(extensionId, secret, 0);
  await transport.start();
  try {
    const port = transport.boundPort;
    assert.equal((await signed(port, 'GET', '/v1/job')).status, 204,
      'no pending page job must retain the existing idle response');

    const closing = transport.requestControlledTabClose(2000);
    const response = await signed(port, 'GET', '/v1/job');
    assert.equal(response.status, 200);
    const command = JSON.parse(response.raw) as {
      version: number; type: string; lease: string; requestId: string;
    };
    assert.deepEqual(command, { version: 1, type: 'close-tab', lease: transport.lease, requestId: command.requestId });
    assert.match(command.requestId, /^[0-9a-f-]{36}$/i);

    const staleAck = JSON.stringify({ version: 1, type: 'close-ack', lease: command.lease,
      requestId: randomUUID(), outcome: 'closed' });
    assert.equal((await signed(port, 'POST', '/v1/close-ack', staleAck)).status, 409);
    const ack = JSON.stringify({ version: 1, type: 'close-ack', lease: command.lease,
      requestId: command.requestId, outcome: 'closed' });
    assert.equal((await signed(port, 'POST', '/v1/close-ack', ack)).status, 200);
    assert.equal(await closing, 'closed');
    assert.equal((await signed(port, 'GET', '/v1/job')).status, 204);
  } finally { await transport.close(); }
});

test('requestChunk delivers version 2 jobs, enforces allowance limits, and version-fences results', async () => {
  const transport = new ExtensionTransport(extensionId, secret, 0);
  await transport.start();
  try {
    const port = transport.boundPort;
    const store = { key: 'pose', url: 'https://shopee.co.th/poseehome.th', shopId: '1' };

    // Allowance bounds
    assert.throws(() => transport.requestChunk(store, 0, -1, null, 2000), /Allowance must be between 0 and 30/);
    assert.throws(() => transport.requestChunk(store, 0, 31, null, 2000), /Allowance must be between 0 and 30/);

    // Version 2 job delivery
    const chunkPending = transport.requestChunk(store, 0, 15, { pageIndex: 0, cardOffset: 0 }, 2000);
    const jobRes = await signed(port, 'GET', '/v1/job');
    assert.equal(jobRes.status, 200);
    const job = JSON.parse(jobRes.raw);
    assert.equal(job.version, 2);
    assert.equal(job.allowance, 15);
    assert.equal(job.requestedPage, 0);
    assert.deepEqual(job.cursor, { pageIndex: 0, cardOffset: 0 });

    // Version fencing: Posting v1 result to v2 pending job must be rejected with 409
    const legacyResult = JSON.stringify({
      version: 1,
      lease: job.lease,
      requestId: job.requestId,
      storeKey: job.storeKey,
      pageIndex: 0,
      capturedAt: new Date().toISOString(),
      renderComplete: true,
      snapshot: { url: store.url, access: null, empty: true, endEvidence: true, sortConfirmed: true, cards: [] },
    });
    assert.equal((await signed(port, 'POST', '/v1/result', legacyResult)).status, 409);

    // Matching v2 strict result accepted
    const capturedAt = new Date().toISOString();
    const strictResult = JSON.stringify({
      version: 2,
      lease: job.lease,
      requestId: job.requestId,
      storeKey: job.storeKey,
      requestedShop: { key: 'pose', shopId: '1', url: store.url },
      requestedPage: 0,
      observedContext: {
        shop: { origin: 'https://shopee.co.th', pathname: '/poseehome.th', shopId: '1' },
        shopTab: 'all-products',
        sort: 'latest',
        sortConfirmed: true,
        listingFound: true,
        pageIndex: 0,
        url: store.url,
      },
      cursor: {
        in: { pageIndex: 0, cardOffset: 0 },
        out: { pageIndex: 0, cardOffset: 0 },
      },
      allowance: 15,
      cards: [],
      observedAt: capturedAt,
      capturedAt,
      extent: { hasMoreOnPage: false, pageExhausted: true, catalogEnd: true, empty: true },
      access: null,
      error: 'none',
    });
    assert.equal((await signed(port, 'POST', '/v1/result', strictResult)).status, 200);
    const resolved = await chunkPending;
    assert.equal(resolved.version, 2);
    assert.equal(resolved.requestId, job.requestId);
    assert.equal(resolved.allowance, 15);

    // Duplicate delivery of identical strict result payload is idempotent (status 200)
    assert.equal((await signed(port, 'POST', '/v1/result', strictResult)).status, 200);
  } finally {
    await transport.close();
  }
});

test('extension handshake verifies build hash, candidate ID, and nonce replay, and resolves waitForHandshake', async () => {
  const expectedBuildHash = '1234567890abcdef'.repeat(4);
  const expectedCandidateId = 'shopee-v2-poc-candidate';
  const transport = new ExtensionTransport(extensionId, secret, 0, 70_000, 15_000, expectedBuildHash, expectedCandidateId);
  await transport.start();
  try {
    const port = transport.boundPort;
    const handshakePromise = transport.waitForHandshake();

    // 1. Mismatched buildHash returns 409
    const badHashBody = JSON.stringify({
      version: 1,
      extensionId,
      buildHash: 'a'.repeat(64),
      candidateId: expectedCandidateId,
      timestamp: new Date().toISOString(),
    });
    const badHashRes = await signed(port, 'POST', '/v1/handshake', badHashBody);
    assert.match(transport.handshakeRejection??'',/build mismatch/);
    assert.equal(badHashRes.status, 409);

    // 2. Mismatched candidateId returns 409
    const badCandidateBody = JSON.stringify({
      version: 1,
      extensionId,
      buildHash: expectedBuildHash,
      candidateId: 'wrong-candidate',
      timestamp: new Date().toISOString(),
    });
    const badCandidateRes = await signed(port, 'POST', '/v1/handshake', badCandidateBody);
    assert.match(transport.handshakeRejection??'',/candidate mismatch/);
    assert.equal(badCandidateRes.status, 409);

    // 3. Valid handshake returns 200 and resolves waitForHandshake
    const validBody = JSON.stringify({
      version: 1,
      extensionId,
      buildHash: expectedBuildHash,
      candidateId: expectedCandidateId,
      timestamp: new Date().toISOString(),
    });
    const validRes = await signed(port, 'POST', '/v1/handshake', validBody);
    assert.equal(transport.handshakeRejection,null);
    assert.equal(validRes.status, 200);
    const ack = JSON.parse(validRes.raw) as { status: string; expectedBuildHash: string };
    assert.equal(ack.status, 'accepted');
    assert.equal(ack.expectedBuildHash, expectedBuildHash);

    const observed = await handshakePromise;
    assert.equal(observed.extensionId, extensionId);
    assert.equal(observed.buildHash, expectedBuildHash);
    assert.equal(observed.candidateId, expectedCandidateId);
  } finally {
    await transport.close();
  }
});

test('a restarted candidate Host requires its own signed handshake before serving jobs', async () => {
  const expectedBuildHash = '1234567890abcdef'.repeat(4);
  const expectedCandidateId = 'shopee-v2-poc-candidate';
  const first = new ExtensionTransport(extensionId, secret, 0, 70_000, 15_000, expectedBuildHash, expectedCandidateId);
  await first.start();
  const port = first.boundPort;
  const body = JSON.stringify({ version: 1, extensionId, buildHash: expectedBuildHash,
    candidateId: expectedCandidateId, timestamp: new Date().toISOString() });
  try {
    assert.equal((await signed(port, 'POST', '/v1/handshake', body)).status, 200);
  } finally { await first.close(); }
  const second = new ExtensionTransport(extensionId, secret, port, 70_000, 15_000, expectedBuildHash, expectedCandidateId);
  await second.start();
  try {
    const before = await signed(port, 'GET', '/v1/job');
    assert.equal(before.status, 428, 'a cached handshake from the prior Host must not authorize this Host');
    assert.equal(JSON.parse(before.raw).error, 'handshake-required');
    const freshHandshake = second.waitForHandshake(2_000);
    assert.equal((await signed(port, 'POST', '/v1/handshake', body)).status, 200);
    assert.equal((await freshHandshake).buildHash, expectedBuildHash);
    assert.equal((await signed(port, 'GET', '/v1/job')).status, 204);
  } finally { await second.close(); }
});
