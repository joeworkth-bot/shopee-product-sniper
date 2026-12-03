import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { chromium, type Page } from 'playwright';
import { contentFixture, fixturePng } from './content-fixtures.js';
import { createApiServer } from '../src/api/server.js';
import { saveImage } from '../src/content/media.js';
import { startDaily } from '../src/content/daily.js';
import { renderProductionPrompt } from '../src/content/prompt-render.js';
import {
  SHARED_PRODUCTION_PROMPT,
  compileAutopilotPrompt,
  isLegacyStyleBuilderPrompt,
  parseAutopilotSettings,
} from '../src/content/production-prompt-20261013.js';
import { setChannelControl } from '../src/content/lifecycle.js';
import { defaultShopeePromptStudio, isShopeePromptStudio, parseShopeePromptStudio } from '../src/content/shopee-prompt-studio.js';

const legacyEditorPrompt = 'คำสั่งผลิตจากภาพสินค้าจริง ใช้เสียงภาษาไทยและอธิบายเฉพาะข้อมูลที่ยืนยันได้ '.repeat(6).trim();

async function closeReadyDrawer(page: Page) {
  const drawer = page.getByRole('dialog').last();
  const close = drawer.getByRole('button', { name: 'ปิดแผงจัดการ', exact: true });
  await close.waitFor();
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('dialog[open] button[aria-label="ปิดแผงจัดการ"]')];
    return buttons.length === 1 && !buttons[0]!.disabled;
  });
  await close.click();
  await drawer.waitFor({ state: 'detached' });
}

test('Autopilot settings parser and compiler round-trip Hook Overlay and legacy upgrade cleanly', () => {
  assert.deepEqual(parseAutopilotSettings(SHARED_PRODUCTION_PROMPT), { hookOverlay: true });
  assert.equal(compileAutopilotPrompt(SHARED_PRODUCTION_PROMPT, { hookOverlay: true }), SHARED_PRODUCTION_PROMPT);

  const toggledOff = compileAutopilotPrompt(SHARED_PRODUCTION_PROMPT, { hookOverlay: false });
  assert.ok(toggledOff.includes('HOOK_OVERLAY: OFF'));
  assert.deepEqual(parseAutopilotSettings(toggledOff), { hookOverlay: false });

  const legacyPrompt =
    '# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\n' +
    'PRODUCT_NAME: {product_name_from_system}\n' +
    '- คำสั่งเพิ่มเติมจากผู้ใช้: เรียกแทนตัวเองว่าแม่ค้า\n';
  assert.equal(isLegacyStyleBuilderPrompt(legacyPrompt), true);
  assert.equal(isLegacyStyleBuilderPrompt(SHARED_PRODUCTION_PROMPT), false);
  const upgraded = compileAutopilotPrompt(legacyPrompt, parseAutopilotSettings(legacyPrompt));
  assert.equal(isLegacyStyleBuilderPrompt(upgraded), false);
  assert.ok(upgraded.includes('AUTOPILOT_WORKFLOW: 2-TURN_PLANNER_VIDEO_V1'));
  assert.ok(!upgraded.includes('STORE_GUARDRAIL'));
});

test(
  'Legacy prompt remains editable and upgrades to the Shopee Studio with the existing character strip',
  { timeout: 60000 },
  async () => {
    const f = contentFixture();
    const token = 'autopilot-console-ui-token-'.repeat(3);
    const presenter = await saveImage(f.root, f.store, fixturePng, 'presenter');
    const allChannels = f.store.channels();
    f.store.putChannel({ ...allChannels[0]!, presenterAssetId: presenter.id, revision: allChannels[0]!.revision + 1 });
    f.store.putChannel({ ...allChannels[1]!, presenterAssetId: presenter.id, revision: allChannels[1]!.revision + 1 });

    const legacyText =
      '# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\n' +
      'PRODUCT_NAME: {product_name_from_system}\n' +
      'JOB_INDEX: {job_index_from_system}\n' +
      '- CHARACTER_REFERENCE: ภาพแนบที่ 1\n' +
      '- PRODUCT_REFERENCE: ภาพแนบที่ 2\n' +
      '- คำสั่งเพิ่มเติมจากผู้ใช้: เน้นแสงธรรมชาติหน้าร้าน\n' +
      '## 10) SHOPEE CAPTION + HASHTAGS — STRICT OUTPUT CONTRACT\n140–150';
    const ch0 = f.store.channels()[0]!;
    f.service.updateProductionPrompt(ch0.id, ch0.revision, { preset: 'fashion-ugc', text: legacyText });

    const api = createApiServer({
      db: f.db,
      repos: f.repos,
      contentRoot: f.root,
      token,
      allowedOrigins: ['http://127.0.0.1:5298'],
      commands: { scan: () => '', pause: () => '', resume: () => '' },
    });
    let vite: Awaited<ReturnType<typeof createServer>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const errors: string[] = [];
    try {
      const address = await api.listen({ host: '127.0.0.1', port: 0 });
      vite = await createServer({
        configFile: resolve('ui/vite.config.ts'),
        logLevel: 'silent',
        server: { host: '127.0.0.1', port: 5298, strictPort: true },
      });
      await vite.listen();
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', e => errors.push(e.message));

      await page.goto('http://127.0.0.1:5298/#production/settings/prompt');
      await page.getByLabel('API URL').fill(address);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');

      const editor = page.getByLabel('คำสั่งร่วมทุกช่อง (Prompt)', { exact: true });
      await editor.waitFor();

      assert.equal(await page.locator('.otile, .otabs, .stylecard').count(), 0, 'legacy 27-category style-builder tiles must be gone');
      await page.getByText('รูปตัวละครประจำช่องพร้อมใช้ 2/3 ช่อง', { exact: true }).waitFor();
      const manageLink = page.getByRole('link', { name: 'จัดการรูปตัวละครประจำช่อง', exact: true });
      assert.equal(await manageLink.getAttribute('href'), '#devices/channel/channel-01');

      assert.equal(await editor.inputValue(), legacyText);
      await editor.fill(legacyEditorPrompt);
      await page.getByRole('button', { name: 'บันทึกคำสั่งร่วมทุกช่อง', exact: true }).click();
      await page.getByText('บันทึกคำสั่งร่วมทุกช่องแล้ว', { exact: true }).waitFor();
      assert.ok(f.store.channels().every(ch => ch.productionPrompt?.text === legacyEditorPrompt));

      await page.getByRole('button', { name: 'โหลดแม่แบบ 3 จังหวะ', exact: true }).click();
      assert.equal(await editor.count(), 0);
      assert.equal(await page.getByRole('radio', { name: /อัตโนมัติ \(Full Auto AI\)/ }).getAttribute('aria-checked'), 'true');
      assert.equal(await page.getByLabel('ตั้งค่าแบบกำหนดเอง').count(), 0);
      await page.getByRole('radio', { name: /กำหนดเอง \(Custom\)/ }).click();
      assert.equal(await page.getByLabel('ตั้งค่าแบบกำหนดเอง').locator('.shopee-step-card').count(), 3);
      await page.getByRole('radio', { name: /อัตโนมัติ \(Full Auto AI\)/ }).click();
      assert.equal(await page.getByLabel('ตั้งค่าแบบกำหนดเอง').count(), 0);
      assert.ok(f.store.channels().every(ch => ch.productionPrompt?.text === legacyEditorPrompt));
      await page.getByRole('button', { name: 'บันทึกแม่แบบและสไตล์', exact: true }).click();
      await page.getByText('บันทึกคำสั่งร่วมทุกช่องแล้ว', { exact: true }).waitFor();
      assert.ok(f.store.channels().every(ch => isShopeePromptStudio(ch.productionPrompt?.text ?? '')));

      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      await vite?.close();
      await api.close();
      f.close();
    }
  },
);

test(
  'editor previews exact transmitted Unicode text, shared save updates every channel and pending job shows the same renderer',
  { timeout: 60000 },
  async () => {
    const f = contentFixture();
    const token = 'shared-editor-fixture-token-'.repeat(3);
    const presenter = await saveImage(f.root, f.store, fixturePng, 'presenter');
    for (const c of f.store.channels()) f.store.putChannel({ ...c, presenterAssetId: presenter.id, revision: c.revision + 1 });
    const channel = f.store.channels()[0]!;
    f.service.updateProductionPrompt(channel.id, channel.revision, { preset: 'fashion-ugc', text: legacyEditorPrompt });
    const batch = startDaily(f.service, 'shared-editor', new Date().toISOString(), ['1:1']);
    f.service.pause(batch.id);
    const api = createApiServer({
      db: f.db,
      repos: f.repos,
      contentRoot: f.root,
      token,
      allowedOrigins: ['http://127.0.0.1:5298'],
      commands: { scan: () => '', pause: () => '', resume: () => '' },
    });
    let vite: Awaited<ReturnType<typeof createServer>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const errors: string[] = [];
    try {
      const address = await api.listen({ host: '127.0.0.1', port: 0 });
      vite = await createServer({
        configFile: resolve('ui/vite.config.ts'),
        logLevel: 'silent',
        server: { host: '127.0.0.1', port: 5298, strictPort: true },
      });
      await vite.listen();
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1536, height: 960 } });
      page.on('pageerror', e => errors.push(e.message));
      await page.goto('http://127.0.0.1:5298/#production/settings/prompt');
      await page.getByLabel('API URL').fill(address);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
      await page.getByLabel('คำสั่งร่วมทุกช่อง (Prompt)').waitFor();
      await page.getByText('ดู Prompt จริงที่จะส่ง Meta', { exact: true }).click();
      const title = 'ชื่อสินค้าที่ค่อนข้างยาว '.repeat(40);
      await page.getByLabel('ชื่อสินค้าสำหรับดู Prompt จริง').fill(title);
      const preview = page.getByLabel('Prompt จริงที่จะส่ง Meta', { exact: true });
      assert.equal(await preview.textContent(), renderProductionPrompt(title, legacyEditorPrompt));
      const updated = 'คำสั่งกลางใหม่\nใช้ชื่อสินค้าและภาพจริง พูดภาษาไทยและไม่เดาคุณสมบัติ '.repeat(5);
      await page.getByLabel('คำสั่งร่วมทุกช่อง (Prompt)').fill(updated);
      assert.equal(await preview.textContent(), renderProductionPrompt(title, updated));
      await page.getByRole('button', { name: 'บันทึกคำสั่งร่วมทุกช่อง', exact: true }).click();
      await page.getByText('บันทึกคำสั่งร่วมทุกช่องแล้ว', { exact: true }).waitFor();
      assert.ok(f.store.channels().every(c => c.productionPrompt?.text === updated));
      await closeReadyDrawer(page);
      await page.goto('http://127.0.0.1:5298/#devices/channel/channel-02');
      await page.waitForFunction(() => location.hash === '#devices/channel/channel-02');
      await page.getByRole('dialog', { name: 'จัดการช่อง', exact: true }).getByLabel('ชื่อช่อง').waitFor();
      assert.equal(await page.getByLabel('คำสั่งร่วมทุกช่อง (Prompt)').count(), 0);
      await page.getByRole('link', { name: 'ตั้งค่าคำสั่งร่วมทุกช่อง →' }).click();
      await page.waitForFunction(
        expected => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="คำสั่งร่วมทุกช่อง (Prompt)"]')?.value === expected,
        updated,
      );
      assert.equal(await page.getByLabel('คำสั่งร่วมทุกช่อง (Prompt)').inputValue(), updated);
      await closeReadyDrawer(page);
      const id = batch.jobs[0]!.id;
      const headers = { authorization: 'Bearer ' + token };
      const detail = await api.inject({ url: '/api/v1/content/production-workspace/detail/' + id, headers });
      assert.equal(detail.statusCode, 200);
      assert.equal(detail.json().prompt.text, renderProductionPrompt(batch.jobs[0]!.product.title, updated));
      await page.goto('http://127.0.0.1:5298/#production/job/' + id);
      const drawer = page.getByRole('dialog', { name: 'จัดการงานผลิต' });
      await drawer.getByRole('tab', { name: 'Prompt', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.production-job-detail .studio-prompt')?.textContent?.includes('คำสั่งกลางใหม่'));
      assert.equal(await drawer.locator('.studio-prompt').first().textContent(), detail.json().prompt.text);
      const newer = 'UPDATED_WHILE_DRAWER_OPEN\n' + updated;
      const current = f.store.channel('channel-02')!;
      const saved = await api.inject({
        method: 'PATCH',
        url: '/api/v1/content/channels/channel-02/production-prompt',
        headers: { ...headers, 'idempotency-key': 'open-preview-update' },
        payload: { revision: current.revision, productionPrompt: { preset: 'fashion-ugc', text: newer } },
      });
      assert.equal(saved.statusCode, 200, saved.body);
      await page.waitForFunction(() => document.querySelector('.production-job-detail .studio-prompt')?.textContent?.includes('UPDATED_WHILE_DRAWER_OPEN'));
      assert.equal(await drawer.locator('.studio-prompt').first().textContent(), renderProductionPrompt(batch.jobs[0]!.product.title, newer));
      await drawer.getByRole('link', { name: 'แก้คำสั่งร่วมทุกช่อง →' }).click();
      await page.waitForFunction(
        expected => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="คำสั่งร่วมทุกช่อง (Prompt)"]')?.value === expected,
        newer,
      );
      assert.equal(await page.getByLabel('คำสั่งร่วมทุกช่อง (Prompt)').inputValue(), newer);
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      await vite?.close();
      await api.close();
      f.close();
    }
  },
);

test(
  'lazy full-profile read failure and retry retain unsaved Prompt until explicit conflict reload',
  { timeout: 60000 },
  async () => {
    const f = contentFixture();
    const token = 'shared-read-error-fixture-'.repeat(3);
    const channel = f.store.channels()[0]!;
    f.service.updateProductionPrompt(channel.id, channel.revision, { preset: 'fashion-ugc', text: legacyEditorPrompt });
    const api = createApiServer({
      db: f.db,
      repos: f.repos,
      contentRoot: f.root,
      token,
      allowedOrigins: ['http://127.0.0.1:5298'],
      commands: { scan: () => '', pause: () => '', resume: () => '' },
    });
    let vite: Awaited<ReturnType<typeof createServer>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      const address = await api.listen({ host: '127.0.0.1', port: 0 });
      vite = await createServer({
        configFile: resolve('ui/vite.config.ts'),
        logLevel: 'silent',
        server: { host: '127.0.0.1', port: 5298, strictPort: true },
      });
      await vite.listen();
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto('http://127.0.0.1:5298/#production/settings/prompt');
      await page.getByLabel('API URL').fill(address);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
      const input = page.getByLabel('คำสั่งร่วมทุกช่อง (Prompt)');
      const edited = 'UNSAVED_LOCAL\nใช้สินค้าจริงและพูดภาษาไทย '.repeat(6);
      await input.fill(edited);
      const lifecyclePoll = page.waitForResponse(r => r.url().includes('/content/android?summary=1'), { timeout: 22000 });
      setChannelControl(f.store, 'channel-02', 0, 'ACTIVE');
      await lifecyclePoll;
      await page.waitForTimeout(250);
      assert.equal(await input.inputValue(), edited, 'new ACTIVE preferred channel must not replace the loaded anchor or erase its draft');
      await page.route('**/api/v1/content/channels/channel-01', r =>
        r.fulfill({ status: 503, json: { error: 'fixture full-profile unavailable' } }),
      );
      const c = f.store.channel('channel-01')!;
      f.store.putChannel({ ...c, name: 'changed externally', revision: c.revision + 1 });
      await page.getByRole('alert').filter({ hasText: 'fixture full-profile unavailable' }).waitFor({ timeout: 22000 });
      assert.equal(await input.inputValue(), edited);
      assert.equal(await page.getByRole('button', { name: 'บันทึกคำสั่งร่วมทุกช่อง', exact: true }).isDisabled(), true);
      await page.unroute('**/api/v1/content/channels/channel-01');
      await page.getByRole('button', { name: 'อ่านสถานะใหม่', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'Prompt หรือโปรไฟล์ต้นทางเปลี่ยนแล้ว' }).waitFor();
      assert.equal(await input.inputValue(), edited);
      assert.equal(await page.getByRole('button', { name: 'บันทึกคำสั่งร่วมทุกช่อง', exact: true }).isDisabled(), true);
      await page.getByRole('button', { name: 'อ่านฉบับล่าสุดแทนฟอร์มนี้', exact: true }).click();
      await page.waitForFunction(
        expected => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="คำสั่งร่วมทุกช่อง (Prompt)"]')?.value === expected,
        legacyEditorPrompt,
      );
      assert.equal(await input.inputValue(), legacyEditorPrompt);
    } finally {
      await browser?.close();
      await vite?.close();
      await api.close();
      f.close();
    }
  },
);

test(
  'P48 saved channel config (video_graphic_fx=off + legacy overlay_beats template) migrates cleanly and saves across all channels',
  { timeout: 60000 },
  async () => {
    const f = contentFixture();
    const token = 'p48-channel-upgrade-token-'.repeat(3);
    const p48SavedRaw = `SHOPEE_VIDEO_PROMPT_STUDIO_V1\n${JSON.stringify({
      styles: {
        presence_mode: 'auto',
        visual_style: 'auto',
        camera_style: 'auto',
        scene_context: 'auto',
        speaking_pace: 'creator_fast',
        script_length: 'detailed',
        voice_pace_polish: 'subtle_105',
        voice_emotion: 'lively_bestie',
        cover_richness: 'auto',
        video_overlay_text: 'none',
        video_graphic_fx: 'off',
        video_graphic_theme: 'auto',
        video_graphic_density: 'balanced',
      },
      customNote: '',
      templates: {
        planning:
          '# ROLE: Autonomous Shopee Video Conversion Director, Sales Psychologist & Coupled First-Frame-to-Video Architect\nPRODUCT_NAME: {{PRODUCT_NAME}}\n{{USER_DIRECTIVES}}\n{{VARIATION_SEED}}\n{{CUSTOM_NOTE}}\n"verified_product_visuals_th_en"\n"overlay_beats"\n{\n  "caption_raw": "แคปชั่นภาษาไทยชวนคลิกพร้อมแฮชแท็ก 4-5 แท็ก ความยาวรวม 120-150 ตัวอักษร NFC บรรทัดเดียว"\n}',
        cover:
          '# ROLE: Shopee Video Thumbnail & Graphic Cover Artist\nPRODUCT_NAME: {{PRODUCT_NAME}}\n### COVER ARTWORK & GRAPHIC SPECIFICATION\n{{COVER_PROMPT_FROM_JSON}}',
        video:
          '# ROLE: AI Creative Director + Thai UGC Content Generator สำหรับ Shopee Video\nZERO burned-in text or subtitles\n{{FIRST_FRAME_PROMPT_FROM_JSON}}\n{{VIDEO_PROMPT_FROM_JSON}}\n→ Return ONLY the Final ~10s 9:16 Video with Expressive Thai Audio',
      },
    })}`;
    const ch0 = f.store.channels()[0]!;
    f.service.updateProductionPrompt(ch0.id, ch0.revision, { preset: 'fashion-ugc', text: p48SavedRaw });
    const api = createApiServer({
      db: f.db,
      repos: f.repos,
      contentRoot: f.root,
      token,
      allowedOrigins: ['http://127.0.0.1:5299'],
      commands: { scan: () => '', pause: () => '', resume: () => '' },
    });
    let vite: Awaited<ReturnType<typeof createServer>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const errors: string[] = [];
    try {
      const address = await api.listen({ host: '127.0.0.1', port: 0 });
      vite = await createServer({
        configFile: resolve('ui/vite.config.ts'),
        logLevel: 'silent',
        server: { host: '127.0.0.1', port: 5299, strictPort: true },
      });
      await vite.listen();
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.on('pageerror', e => errors.push(e.message));
      await page.goto('http://127.0.0.1:5299/#production/settings/prompt');
      await page.getByLabel('API URL').fill(address);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
      await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
      await page.getByText('ตั้งค่าสไตล์การผลิต').waitFor();

      const customSteps = page.getByLabel('ตั้งค่าแบบกำหนดเอง');
      await customSteps.waitFor();
      assert.match(await customSteps.textContent() ?? '', /มีค่าปรับแต่งเสริมจากรุ่นก่อน/);

      const fxSwitch = customSteps.getByRole('switch', { name: 'สวิตช์ลูกเล่นในวิดีโอ Meta AI' });
      const presetGroup = customSteps.getByRole('radiogroup', { name: 'พรีเซ็ตลูกเล่นวิดีโอ Meta AI' });
      assert.equal(await fxSwitch.getAttribute('aria-checked'), 'false');
      assert.equal(await presetGroup.locator('[aria-checked="true"]').count(), 0);

      // Turn Master Switch ON -> defaults cleanly to Smart Auto Match
      await fxSwitch.click();
      assert.equal(await fxSwitch.getAttribute('aria-checked'), 'true');
      assert.equal(
        await presetGroup.locator('.shopee-preset-tile[data-preset="auto"]').getAttribute('aria-checked'),
        'true',
      );

      // Legacy extra overrides can be cleaned in 1 click without losing active FX or pace
      await page.getByRole('button', { name: 'ล้างค่าเสริมรุ่นเก่า', exact: true }).click();
      assert.equal(await page.getByText(/มีค่าปรับแต่งเสริมจากรุ่นก่อน/).count(), 0);

      await page.getByRole('button', { name: 'บันทึกแม่แบบและสไตล์', exact: true }).click();
      await page.getByText('บันทึกคำสั่งร่วมทุกช่องแล้ว', { exact: true }).waitFor();

      for (const ch of f.store.channels()) {
        const savedText = ch.productionPrompt?.text ?? '';
        assert.equal(isShopeePromptStudio(savedText), true);
        assert.doesNotMatch(savedText, /verified_product_visuals_th_en|overlay_beats|Verify First Frame Quality Gate|เบลอเชื่อมหัวกับขารองเท้า/);
        const parsed = parseShopeePromptStudio(savedText);
        assert.deepEqual(parsed.templates, defaultShopeePromptStudio().templates);
        assert.equal(parsed.styles.video_fx_preset, 'auto');
        assert.equal(parsed.styles.video_graphic_fx, 'auto');
        assert.equal(parsed.styles.script_length, 'auto');
        assert.equal(parsed.styles.voice_pace_polish, 'auto');
        assert.equal(parsed.styles.video_graphic_density, 'auto');
        assert.equal(parsed.styles.speaking_pace, 'creator_fast');
      }
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      await vite?.close();
      await api.close();
      f.close();
    }
  },
);
