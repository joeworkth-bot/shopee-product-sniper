import test from 'node:test';
import assert from 'node:assert/strict';
import { presetById, validateProductionPrompt, presetSnapshot } from '../src/content/prompt-presets.js';
import { PRODUCT_ARCHETYPES, SHARED_PRODUCTION_PROMPT } from '../src/content/production-prompt-20261013.js';
import { contentFixture } from './content-fixtures.js';
import { createApiServer } from '../src/api/server.js';
import { openContentDatabase } from '../src/content/database.js';
import { creativeConfigSchema } from '../src/content/creative-config.js';

test('canonical Autopilot preset matches SHARED_PRODUCTION_PROMPT and retains strict caption policy', () => {
  const preset = presetById('fashion-ugc');
  const text = preset.prompt;
  assert.equal(text, SHARED_PRODUCTION_PROMPT);
  validateProductionPrompt(text);
  assert.equal(presetSnapshot({ revision: 1, productionPrompt: { preset: 'fashion-ugc', text } }).captionPolicy, 'fashion150-v3');
  assert.equal(preset.name, 'อัตโนมัติทุกหมวดสินค้า (Full-Auto UGC)');
  assert.equal(preset.shortName, 'Full-Auto ทุกหมวด');

  for (const requiredLine of [
    'AUTOPILOT_WORKFLOW: 2-TURN_PLANNER_VIDEO_V1',
    'PRODUCT_NAME: {product_name_from_system}',
    'JOB_INDEX: {job_index_from_system}',
    'HOOK_OVERLAY: ON',
    '10) SHOPEE CAPTION + HASHTAGS — STRICT OUTPUT CONTRACT',
    'CHARACTER_REFERENCE: ภาพแนบที่ 1',
    'PRODUCT_REFERENCE: ภาพแนบที่ 2',
  ]) {
    assert.ok(text.includes(requiredLine), `missing required line: ${requiredLine}`);
  }

  for (const archetype of PRODUCT_ARCHETYPES) {
    assert.ok(text.includes(archetype), `missing archetype: ${archetype}`);
  }

  for (const tag of [
    '#ของฮิตแอปส้ม',
    '#ของเด็ดแอปส้ม',
    '#ShopeeVideoTH',
    '#ร้านเด็ดแอปส้ม',
    '#ของปังดังในแอปส้ม',
    '#ShopeeFashion',
  ]) {
    assert.ok(text.includes(tag), `missing Shopee discovery tag: ${tag}`);
  }

  assert.ok(!text.includes('{{'), 'must not contain {{...}} template variables');
  assert.ok(!text.includes('FIRST FRAME OUTPUT RESTRICTION'), 'must not contain legacy internal first-frame essay');
  assert.ok(!text.includes('20 candidates'), 'must not contain legacy 20-candidate brainstorming');
});

test('Autopilot preset retains smartphone optical realism, Hands-On POV switch, FFmpeg hook cleanliness, and no-Mai-Yamok speech rules', () => {
  const text = presetById('fashion-ugc').prompt;
  for (const rule of [
    'Single Continuous 10-Second Shot',
    'Hands-On POV',
    '0.0–2.5',
    'FFmpeg',
    'ห้ามใช้เครื่องหมายไม้ยมก (ๆ)',
    '140–150',
  ]) {
    assert.ok(text.includes(rule), `missing Autopilot rule: ${rule}`);
  }
});

test('authenticated prompt-only update preserves absent/custom settings and old job snapshots with versioned idempotency', async () => {
  for (const custom of [false, true]) {
    const f = contentFixture();
    let api: ReturnType<typeof createApiServer> | undefined;
    let db: ReturnType<typeof openContentDatabase> | undefined;
    try {
      const channel = f.store.channels()[0]!;
      if (custom) {
        channel.duration = 20;
        channel.language = 'English';
        channel.audio = false;
        channel.subtitles = true;
        channel.creative = creativeConfigSchema.parse({ presentation: 'product_only', voice: 'none', cta: 'none' });
      } else {
        delete channel.creative;
      }
      f.store.db.prepare('UPDATE channels SET json=? WHERE id=?').run(JSON.stringify(channel), channel.id);
      f.service.createBatch('prompt-history-fixture');
      const oldJobs = f.store.db.prepare('SELECT * FROM jobs ORDER BY id').all();
      f.contentDb.close();
      const token = 'prompt-only-fixture-token-'.repeat(2);
      api = createApiServer({
        db: f.db,
        repos: f.repos,
        token,
        allowedOrigins: ['http://127.0.0.1:5173'],
        contentRoot: f.root,
        commands: { scan: () => '', pause: () => '', resume: () => '' },
      });
      db = openContentDatabase(f.root);
      const url = '/api/v1/content/channels/' + channel.id + '/production-prompt';
      const headers = { authorization: 'Bearer ' + token, 'idempotency-key': 'prompt-only-fixture-' + custom };
      const payload = { revision: channel.revision, productionPrompt: { preset: 'fashion-ugc', text: presetById('fashion-ugc').prompt } };
      assert.equal((await api.inject({ method: 'PATCH', url, payload })).statusCode, 401);
      assert.equal((await api.inject({ method: 'PATCH', url, headers: { ...headers, origin: 'https://foreign.example' }, payload })).statusCode, 403);
      assert.equal((await api.inject({ method: 'PATCH', url, headers: { authorization: 'Bearer ' + token }, payload })).statusCode, 400);
      for (const text of ['short', 'x'.repeat(60001)]) {
        assert.ok((await api.inject({ method: 'PATCH', url, headers, payload: { ...payload, productionPrompt: { ...payload.productionPrompt, text } } })).statusCode >= 400);
      }
      const result = await api.inject({ method: 'PATCH', url, headers, payload });
      assert.equal(result.statusCode, 200, result.body);
      const saved = result.json();
      assert.equal(saved.revision, channel.revision + 1);
      assert.deepEqual(saved.productionPrompt, payload.productionPrompt);
      const { productionPrompt, revision, updatedAt, ...rest } = saved;
      const { productionPrompt: oldPrompt, revision: oldRevision, updatedAt: oldAt, ...original } = channel;
      assert.deepEqual(rest, original);
      assert.deepEqual((await api.inject({ method: 'PATCH', url, headers, payload })).json(), saved);
      assert.equal((await api.inject({ method: 'PATCH', url, headers: { ...headers, 'idempotency-key': 'different-key' }, payload })).statusCode, 409);
      assert.equal((await api.inject({ method: 'PATCH', url, headers, payload: { ...payload, productionPrompt: { ...payload.productionPrompt, text: payload.productionPrompt.text + 'changed' } } })).statusCode, 409);
      assert.deepEqual(db.prepare('SELECT * FROM jobs ORDER BY id').all(), oldJobs);
      const history = db.prepare('SELECT json FROM channel_revisions WHERE id=? ORDER BY revision').all(channel.id) as { json: string }[];
      assert.ok(history.some(r => JSON.parse(r.json).revision === channel.revision));
      assert.ok(history.some(r => JSON.parse(r.json).revision === saved.revision));
    } finally {
      db?.close();
      await api?.close();
      f.close();
    }
  }
});
