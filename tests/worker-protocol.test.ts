import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRuntimeEnvelope, parseRuntimeAck } from '../src/runtime/worker-protocol.js';

const base = { schemaVersion: 1, type: 'event', jobId: 'job-1', roundId: 'round-1', attemptId: 'attempt-1', generation: 1, token: '14ae840b-5eef-4bfc-b673-04797663af35', sequence: 1 };
const event = { type: 'store-start', storeKey: 'havaianas', at: '2026-09-25T01:00:00.000Z' };

test('runtime envelope reuses collector event validation and rejects malformed/schema mismatch', () => {
  assert.equal(parseRuntimeEnvelope({ ...base, event }).sequence, 1);
  for (const changed of [{ schemaVersion: 2 }, { sequence: 0 }, { token: 'secret' }, { extra: 1 }]) {
    assert.throws(() => parseRuntimeEnvelope({ ...base, event, ...changed }), /Invalid runtime message/);
  }
  assert.throws(() => parseRuntimeEnvelope({ ...base, event: { ...event, storeKey: '' } }), /Invalid runtime message/);
});

test('runtime ACK requires exact strict identity and sequence fields', () => {
  const ack = { schemaVersion: 1, type: 'ack', jobId: 'job-1', attemptId: 'attempt-1', generation: 1, sequence: 1 };
  assert.deepEqual(parseRuntimeAck(ack), ack);
  assert.throws(() => parseRuntimeAck({ ...ack, generation: 0 }), /Invalid runtime ACK/);
  assert.throws(() => parseRuntimeAck({ ...ack, token: base.token }), /Invalid runtime ACK/);
});
