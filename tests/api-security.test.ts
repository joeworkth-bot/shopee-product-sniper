import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApiServer, listenApi } from '../src/api/server.js';
import { openDatabase } from '../src/storage/database.js';
import { createRepositories } from '../src/storage/repositories.js';
import { apiOptionsFromEnvironment } from '../src/runtime/launcher.js';

test('launcher requires a strong local API token and an explicit HTTP loopback UI origin', () => {
  assert.throws(() => apiOptionsFromEnvironment({}), /token/i);
  assert.throws(() => apiOptionsFromEnvironment({ V2_API_TOKEN: 'x'.repeat(64), V2_UI_ORIGIN: 'https://remote.example' }), /origin/i);
  assert.throws(() => apiOptionsFromEnvironment({ V2_API_TOKEN: 'x'.repeat(64), V2_API_PORT: '70000' }), /port/i);
  const options = apiOptionsFromEnvironment({ V2_API_TOKEN: 'x'.repeat(64), V2_UI_ORIGIN: 'http://127.0.0.1:5173' });
  assert.equal(options.port, 17644);
  assert.deepEqual(options.allowedOrigins, ['http://127.0.0.1:17644', 'http://localhost:17644', 'http://127.0.0.1:5173']);
});

test('API rejects missing/wrong token and foreign origins without exposing the secret', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-api-security-'));
  const db = openDatabase(join(dir, 'runtime.sqlite'));
  const token = 'a'.repeat(64);
  const api = createApiServer({ db, repos: createRepositories(db), token, allowedOrigins: ['http://127.0.0.1:5173'],
    commands: { scan: () => 'queued', pause: () => 'paused', resume: () => 'resumed' } });
  try {
    const missing = await api.inject({ method: 'GET', url: '/api/v1/status' });
    assert.equal(missing.statusCode, 401);
    const foreign = await api.inject({ method: 'GET', url: '/api/v1/status', headers: { authorization: `Bearer ${token}`, origin: 'https://attacker.example' } });
    assert.equal(foreign.statusCode, 403);
    const valid = await api.inject({ method: 'GET', url: '/api/v1/status', headers: { authorization: `Bearer ${token}`, origin: 'http://127.0.0.1:5173' } });
    assert.equal(valid.statusCode, 200);
    assert.equal(valid.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');
    const preflight = await api.inject({ method: 'OPTIONS', url: '/api/v1/status', headers: { origin: 'http://127.0.0.1:5173', 'access-control-request-method': 'GET' } });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-max-age'], '300');
    const foreignPreflight=await api.inject({method:'OPTIONS',url:'/api/v1/status',headers:{origin:'https://attacker.example','access-control-request-method':'GET'}});
    assert.equal(foreignPreflight.statusCode,403);assert.equal(foreignPreflight.headers['access-control-max-age'],undefined);
    const cachedOriginNoToken=await api.inject({method:'GET',url:'/api/v1/status',headers:{origin:'http://127.0.0.1:5173'}});
    assert.equal(cachedOriginNoToken.statusCode,401);
    const rebinding = await api.inject({ method: 'GET', url: '/api/v1/status', headers: { authorization: `Bearer ${token}`, host: 'evil.example' } });
    assert.equal(rebinding.statusCode, 403);
    for (const response of [missing, foreign, valid]) assert.equal(response.body.includes(token), false);
    assert.throws(() => listenApi(api, { host: '0.0.0.0', port: 0 }), /loopback/i);
    const address = await listenApi(api, { host: '127.0.0.1', port: 0 });
    assert.match(address, /^http:\/\/127\.0\.0\.1:/);
  } finally { await api.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
