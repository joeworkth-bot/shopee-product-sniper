import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { contentFixture } from './content-fixtures.js';
import { createApiServer } from '../src/api/server.js';
import {
  defaultShopeePromptStudio,
  isShopeePromptStudio,
  parseShopeePromptStudio,
  previewShopeePrompts,
  serializeShopeePromptStudio,
} from '../src/content/shopee-prompt-studio.js';
import { STYLE_MARKER } from '../src/content/prompt-style-config.js';

test('Streamlined Full-Auto console, 3-step Custom studio, unified Prompt Studio drawer and templates share one saved draft', {timeout: 90000}, async () => {
  const f = contentFixture();
  const token = 'style-panel-test-token-'.repeat(3);
  const api = createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://127.0.0.1:5397'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const address = await api.listen({host:'127.0.0.1',port:0});
    vite = await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5397,strictPort:true}});
    await vite.listen();
    browser = await chromium.launch({headless:true});
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('http://127.0.0.1:5397/#production/settings/prompt');
    await page.getByLabel('API URL').fill(address);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
    await page.getByText('ตั้งค่าสไตล์การผลิต').waitFor();

    // Default loads in calm Full Auto AI mode with 1-screen summary + 3 quick overrides and NO nested custom step cards
    const modeSwitchGroup = page.getByRole('radiogroup', {name:'โหมดสั่งงานการผลิต'});
    const autoModeCard = modeSwitchGroup.getByRole('radio', {name:/อัตโนมัติ \(Full Auto AI\)/});
    const customModeCard = modeSwitchGroup.getByRole('radio', {name:/กำหนดเอง \(Custom\)/});
    assert.equal(await autoModeCard.getAttribute('aria-checked'), 'true');
    assert.equal(await page.getByLabel('ตั้งค่าแบบกำหนดเอง').count(), 0);
    const autoRegion = page.getByRole('region', {name:'สรุปและปรับแต่งด่วนในโหมดอัตโนมัติ'});
    assert.equal(await autoRegion.isVisible(), true);
    assert.doesNotMatch(await page.locator('.shopee-style-panel').textContent() ?? '', /[\u{1F300}-\u{1FAFF}]/u);

    // Quick override in Full Auto stays in Full Auto while updating summary immediately, and toggling back restores clean state without forcing sub-elements
    const quickCoverGroup = autoRegion.getByRole('radiogroup', {name:'หน้าปกต้นคลิป'});
    await quickCoverGroup.locator('[data-cover-mode="clean"]').click();
    assert.equal(await autoModeCard.getAttribute('aria-checked'), 'true');
    assert.match(await autoRegion.textContent() ?? '', /ปกภาพคลีน/);
    await quickCoverGroup.locator('[data-cover-mode="graphic"]').click();

    const quickTextSwitch = autoRegion.getByRole('switch', {name:'ข้อความสั้นในคลิป'});
    assert.equal(await quickTextSwitch.getAttribute('aria-checked'), 'true');
    await quickTextSwitch.click();
    assert.equal(await quickTextSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(await autoModeCard.getAttribute('aria-checked'), 'true');
    await quickTextSwitch.click();
    assert.equal(await quickTextSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(await page.getByRole('button', {name:'คืนค่าเริ่มต้น Full Auto'}).count(), 0);
    await quickTextSwitch.click();
    assert.equal(await quickTextSwitch.getAttribute('aria-checked'), 'false');

    // Switch into Custom -> reveals 3 flat, focused Step Cards (zero sub-tab maze, zero redundant presets)
    await customModeCard.click();
    assert.equal(await customModeCard.getAttribute('aria-checked'), 'true');
    const customSteps = page.getByLabel('ตั้งค่าแบบกำหนดเอง');
    assert.equal(await customSteps.isVisible(), true);
    assert.equal(await customSteps.locator('.shopee-step-card').count(), 3);
    assert.equal(await page.getByRole('tablist', {name:'หมวดสไตล์'}).count(), 0);

    // Step 1: 7 curated SVG presets (Auto + P1..P6) + 7 color swatches + Cover 3-way & 2 chips + Video FX & 4 chips
    const presetGroup = customSteps.getByRole('radiogroup', {name:'พรีเซ็ตลูกเล่นวิดีโอ Meta AI'});
    const colorGroup = customSteps.getByRole('radiogroup', {name:'คู่สีตามสีสินค้าและแสงฉาก'});
    assert.equal(await presetGroup.getByRole('radio').count(), 7);
    assert.equal(await presetGroup.locator('svg').count(), 7);
    assert.equal(await colorGroup.getByRole('radio').count(), 7);
    assert.equal(await customSteps.locator('[data-preset="clean_raw_ugc"], [data-preset="fx_icons_no_text"]').count(), 0);
    assert.equal(await customSteps.getByLabel('รูปแบบกราฟิกและฟอนต์บนปก').count(), 0);

    // Keyboard navigation on radio group works cleanly
    await presetGroup.getByRole('radio').first().focus();
    await presetGroup.getByRole('radio').first().press('ArrowRight');
    assert.equal(await presetGroup.getByRole('radio').nth(1).getAttribute('aria-checked'), 'true');

    // Step 1 also cuts redundant density radio pills, and selecting P1 then switching back to Full Auto must not poison Full Auto with doodles='off'
    assert.equal(await customSteps.getByRole('group', {name:'ระดับความจัดเต็มของลูกเล่น'}).count(), 0);
    await presetGroup.locator('[data-preset="luxury_glow_minimal"]').click();
    assert.equal(await customSteps.locator('[data-fx-key="video_fx_doodles"]').getAttribute('aria-checked'), 'false');
    await autoModeCard.click();
    await customModeCard.click();
    await presetGroup.locator('[data-preset="auto"]').click();
    assert.equal(await customSteps.locator('[data-fx-key="video_fx_doodles"]').getAttribute('aria-checked'), 'true');

    // Select C2 Espresso Cream & P4 Pop Stickers -> then toggle floating text OFF and Cover headline OFF
    await colorGroup.locator('[data-palette="espresso_cream"]').click();
    await presetGroup.locator('[data-preset="pop_stickers_text"]').click();
    const sceneTextSwitch = customSteps.locator('[data-fx-key="video_scene_text"]');
    assert.equal(await sceneTextSwitch.getAttribute('aria-checked'), 'true');
    await sceneTextSwitch.click();
    assert.equal(await sceneTextSwitch.getAttribute('aria-checked'), 'false');

    const coverHeadSwitch = customSteps.locator('[data-cover-fx-key="cover_fx_headline"]');
    const coverBadgeSwitch = customSteps.locator('[data-cover-fx-key="cover_fx_badge"]');
    await coverHeadSwitch.click();
    assert.equal(await coverHeadSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(await coverBadgeSwitch.getAttribute('aria-checked'), 'true');

    // Cover Price switch disables cleanly when Cover is clean/skip, and stays enabled in graphic mode
    const coverPriceSwitch = customSteps.getByRole('switch', {name:'ติดป้ายราคาบนปก'});
    assert.equal(await coverPriceSwitch.isDisabled(), false);
    await customSteps.getByRole('radiogroup', {name:'หน้าปกต้นคลิป'}).locator('[data-cover-mode="clean"]').click();
    assert.equal(await coverPriceSwitch.isDisabled(), true);
    await customSteps.getByRole('radiogroup', {name:'หน้าปกต้นคลิป'}).locator('[data-cover-mode="graphic"]').click();
    await coverHeadSwitch.click(); // restore headline OFF + badge ON
    assert.equal(await coverPriceSwitch.isDisabled(), false);

    // Master Video FX OFF -> disables FX; Master ON -> restores cleanly
    const fxMasterSwitch = customSteps.getByRole('switch', {name:'สวิตช์ลูกเล่นในวิดีโอ Meta AI'});
    await fxMasterSwitch.click();
    assert.equal(await fxMasterSwitch.getAttribute('aria-checked'), 'false');
    await fxMasterSwitch.click();
    assert.equal(await fxMasterSwitch.getAttribute('aria-checked'), 'true');

    // Step 2: scene_context custom inline validation (aria-invalid + aria-describedby + inline alert) + preview sync
    const sceneGroup = customSteps.getByRole('group', {name:'ฉากสถานที่', exact:true});
    assert.equal(await sceneGroup.getByRole('radio').count(), 4);
    assert.equal(await page.getByLabel('ฉากที่กำหนดเอง').count(), 0);
    const save = page.getByRole('button', {name:'บันทึกแม่แบบและสไตล์'});
    assert.equal(await save.isDisabled(), false);
    await sceneGroup.getByRole('radio', {name:'ระบุฉากเอง', exact:true}).check();
    assert.equal(await save.isDisabled(), true);
    const customSceneInput = page.getByLabel('ฉากที่กำหนดเอง');
    assert.equal(await customSceneInput.getAttribute('aria-invalid'), 'true');
    const errId = await customSceneInput.getAttribute('aria-describedby');
    assert.ok(errId);
    assert.match(await page.locator(`#${errId}`).textContent() ?? '', /ระบุฉากที่ต้องการ/);
    await customSceneInput.fill('สวนริมบ้าน');
    assert.equal(await customSceneInput.getAttribute('aria-invalid'), null);
    assert.equal(await save.isDisabled(), false);

    // Step 3: 2 primary pill groups + 4 clean select dropdowns update live speech budget pill cleanly
    const meterPill = page.getByLabel('งบพยางค์ปัจจุบัน');
    assert.match(await meterPill.textContent() ?? '', /40–48 พยางค์/);
    await customSteps.getByLabel('ความเร็วการพูด', {exact:true}).selectOption('creator_fast');
    assert.match(await meterPill.textContent() ?? '', /44–54 พยางค์/);
    await customSteps.getByLabel('โทนอารมณ์ผู้พูด', {exact:true}).selectOption('lively_bestie');
    await customSteps.getByLabel('แนวเปิดคลิป (Hook)', {exact:true}).selectOption('problem');

    // Unified collapsible Advanced drawer: Blueprint + Preview + Template Editor (single Save button in footer)
    await page.getByText('ดูตัวอย่าง & ปรับแต่ง Prompt ขั้นสูง', {exact:true}).click();
    await page.getByLabel('คำสั่งเสริมพิเศษสำหรับล็อตนี้ (ไม่บังคับ)').fill('เน้นรายละเอียดตามภาพจริง');
    const blueprint = page.getByLabel('สรุปแผนคำสั่ง Meta AI รายจังหวะ');
    await blueprint.waitFor();
    assert.match(await blueprint.textContent() ?? '', /PRODUCT_REFERENCE 100%/);

    await page.getByRole('tab', {name:'ตัวอย่างคำสั่ง', exact:true}).click();
    await page.getByLabel('ชื่อสินค้าสำหรับดูตัวอย่าง').fill('เสื้อผ้าลินิน');
    const preview = page.getByLabel('ตัวอย่างคำสั่งที่จะส่งให้ Meta AI');
    assert.match(await preview.textContent() ?? '', /เสื้อผ้าลินิน/);
    assert.match(await preview.textContent() ?? '', /สวนริมบ้าน/);
    assert.match(await preview.textContent() ?? '', /เน้นรายละเอียดตามภาพจริง/);
    await page.getByRole('tab', {name:'2. สร้างหน้าปก', exact:true}).click();
    assert.match(await preview.textContent() ?? '', /9:16/);
    await page.getByRole('tab', {name:'3. สร้างวิดีโอ', exact:true}).click();
    assert.match(await preview.textContent() ?? '', /STEP A/);

    await page.getByRole('tab', {name:'แก้ไขแม่แบบ', exact:true}).click();
    await page.getByRole('tab', {name:'3. สร้างวิดีโอ', exact:true}).click();
    assert.equal(await page.getByRole('button', {name:'บันทึกแม่แบบ', exact:true}).count(), 0, 'duplicate template save button must not exist');
    const video = page.getByLabel('แม่แบบ 3. สร้างวิดีโอ');
    const defaults = defaultShopeePromptStudio();
    const original = defaults.templates.video;
    await video.fill('invalid template without variables');
    assert.equal(await video.getAttribute('aria-invalid'), 'true');
    const tplErrId = await video.getAttribute('aria-describedby');
    assert.ok(tplErrId);
    assert.match(await page.locator(`#${tplErrId}`).textContent() ?? '', /ตัวแปร/);
    await video.fill(original + '\nทดสอบการบันทึก');
    assert.equal(await video.getAttribute('aria-invalid'), null);
    await video.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(0, 0));
    await page.getByRole('button', {name:'{{FIRST_FRAME_PROMPT_FROM_JSON}}', exact:true}).click();
    assert.equal(await video.inputValue(), '{{FIRST_FRAME_PROMPT_FROM_JSON}}' + original + '\nทดสอบการบันทึก');
    assert.equal(await save.isDisabled(), false);
    await save.click();
    await page.getByText('บันทึกคำสั่งร่วมทุกช่องแล้ว').waitFor();
    assert.equal(await save.isDisabled(), true);

    const saved = parseShopeePromptStudio(f.store.channel('channel-01')!.productionPrompt!.text);
    assert.equal(saved.styles.scene_context, 'custom');
    assert.equal(saved.styles.custom_scene, 'สวนริมบ้าน');
    assert.equal(saved.styles.color_palette, 'espresso_cream');
    assert.equal(saved.styles.speaking_pace, 'creator_fast');
    assert.equal(saved.styles.voice_emotion, 'lively_bestie');
    assert.equal(saved.styles.hook_angle, 'problem');
    assert.equal(saved.styles.cover_fx_headline, 'off');
    assert.equal(saved.customNote, 'เน้นรายละเอียดตามภาพจริง');
    assert.equal(saved.templates.video, await video.inputValue());

    await page.getByRole('tab', {name:'ตัวอย่างคำสั่ง', exact:true}).click();
    await page.getByRole('tab', {name:'3. สร้างวิดีโอ', exact:true}).click();
    assert.equal(await preview.textContent(), previewShopeePrompts(saved, 'เสื้อผ้าลินิน').video);
    await page.getByRole('tab', {name:'แก้ไขแม่แบบ', exact:true}).click();
    await page.getByRole('tab', {name:'3. สร้างวิดีโอ', exact:true}).click();
    await page.getByRole('button', {name:'คืนค่าเริ่มต้นทั้งสามแม่แบบ', exact:true}).click();
    assert.equal(await video.inputValue(), original);

    // Visual brand floor & touch target check: all visible text >= 12px and interactive controls >= 44px height
    const a11yViolations = await page.evaluate(() => {
      const root = document.querySelector('.production-shared-prompt');
      if (!root) return ['missing .production-shared-prompt'];
      const violations: string[] = [];
      for (const el of root.querySelectorAll<HTMLElement>('*')) {
        const text = Array.from(el.childNodes)
          .filter(n => n.nodeType === Node.TEXT_NODE)
          .map(n => n.textContent?.trim() ?? '')
          .join('');
        if (!text) continue;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
        const px = parseFloat(style.fontSize);
        if (px < 12) violations.push(`font:${el.tagName}.${el.className}:${px}px:${text.slice(0, 20)}`);
      }
      for (const ctrl of root.querySelectorAll<HTMLElement>('.shopee-mode-card, .shopee-reset-auto-btn, .shopee-seg-btn, .shopee-chip-switch, .shopee-preset-tile, .shopee-palette-pill, .shopee-style-pills label, .shopee-select-field select')) {
        const rect = ctrl.getBoundingClientRect();
        if (rect.height > 0 && rect.height < 44) violations.push(`target:${ctrl.className}:${rect.height}px`);
      }
      return violations;
    });
    assert.deepEqual(a11yViolations, []);

    // Desktop 1440x900 and Mobile 390x844 horizontal scroll check
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.setViewportSize({width:390,height:844});
    await video.scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await page.evaluate(() => {
      const studio = document.querySelector('.shopee-prompt-studio')!;
      return studio.scrollWidth <= studio.clientWidth + 1;
    }), true);

    // Cover Skip from Custom mode persists cleanly
    await customSteps.getByRole('radiogroup', {name:'หน้าปกต้นคลิป'}).locator('[data-cover-mode="skip"]').click();
    await page.getByRole('tab', {name:'ตัวอย่างคำสั่ง', exact:true}).click();
    await page.getByRole('tab', {name:'2. สร้างหน้าปก', exact:true}).click();
    assert.equal(await preview.textContent(), 'ข้ามการสร้างหน้าปกตามที่ตั้งไว้');
    await save.click();
    await page.getByText('บันทึกคำสั่งร่วมทุกช่องแล้ว').waitFor();
    assert.equal(await save.isDisabled(), true);
    const restored = parseShopeePromptStudio(f.store.channel('channel-01')!.productionPrompt!.text);
    assert.equal(restored.styles.cover_richness, 'skip');
    assert.deepEqual(restored.templates, defaults.templates);

    // Switching back to Full Auto preserves cover/effect switches until Reset button is clicked
    await page.setViewportSize({width:1440,height:900});
    await autoModeCard.click();
    assert.equal(await page.getByLabel('ตั้งค่าแบบกำหนดเอง').count(), 0);
    assert.equal(await quickCoverGroup.locator('[data-cover-mode="skip"]').getAttribute('aria-checked'), 'true');
    await page.getByRole('button', {name:'คืนค่าเริ่มต้น Full Auto'}).click();
    assert.equal(await quickCoverGroup.locator('[data-cover-mode="graphic"]').getAttribute('aria-checked'), 'true');
    assert.equal(await quickTextSwitch.getAttribute('aria-checked'), 'true');

    // Custom preset -> Master FX OFF -> Full Auto -> Master FX ON must restore Smart Auto Match (never leak Custom preset into Full Auto)
    await customModeCard.click();
    await presetGroup.locator('[data-preset="pop_stickers_text"]').click();
    await fxMasterSwitch.click();
    assert.equal(await fxMasterSwitch.getAttribute('aria-checked'), 'false');
    await autoModeCard.click();
    await autoRegion.getByRole('switch', {name:'สวิตช์ลูกเล่นในวิดีโอ Meta AI'}).click();
    assert.doesNotMatch(await autoRegion.textContent() ?? '', /ป้ายยาสดใส/);
    await customModeCard.click();
    assert.equal(await presetGroup.locator('[data-preset="auto"]').getAttribute('aria-checked'), 'true');
    await page.getByRole('button', {name:'คืนค่าเริ่มต้น Full Auto'}).click();

    // Switching to another Production Settings tab must restore normal 760px wide drawer width
    const widthOnPrompt = await page.evaluate(() => document.querySelector('dialog[open]')!.getBoundingClientRect().width);
    assert.equal(Math.round(widthOnPrompt), 940);
    await page.getByRole('navigation', {name:'หมวดตั้งค่าการผลิต'}).getByRole('button', {name:'คิวผลิต'}).click();
    const widthOnQueue = await page.evaluate(() => document.querySelector('dialog[open]')!.getBoundingClientRect().width);
    assert.equal(Math.round(widthOnQueue), 760);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await vite?.close();
    await api.close();
    f.close();
  }
});

test('Channel with STYLE_MARKER upgrades directly into Full-Auto Shopee console + 3-step Custom studio with Save enabled', {timeout: 90000}, async () => {
  const f = contentFixture();
  const token = 'style-marker-upgrade-token-'.repeat(3);
  const ch0 = f.store.channels()[0]!;
  f.service.updateProductionPrompt(ch0.id, ch0.revision, {
    preset: 'fashion-ugc',
    text: '# ROLE: Legacy Two-Round Prompt\nPRODUCT_NAME: {product_name_from_system}\n' +
      'สร้างวิดีโอรีวิวสินค้าจริงแนวตั้ง 9:16 พร้อมเสียงภาษาไทย\n' +
      STYLE_MARKER + '\nPROMPT_STYLE_CONFIG: {"text":"on","price_mode":"off","use_link_perks":"off"}',
  });
  const api = createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://127.0.0.1:5398'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const address = await api.listen({host:'127.0.0.1',port:0});
    vite = await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5398,strictPort:true}});
    await vite.listen();
    browser = await chromium.launch({headless:true});
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('http://127.0.0.1:5398/#production/settings/prompt');
    await page.getByLabel('API URL').fill(address);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
    await page.getByText('ตั้งค่าสไตล์การผลิต').waitFor();
    assert.equal(await page.getByRole('radio', {name:/อัตโนมัติ \(Full Auto AI\)/}).getAttribute('aria-checked'), 'true');
    await page.getByRole('radio', {name:/กำหนดเอง \(Custom\)/}).click();
    assert.equal(await page.getByLabel('ตั้งค่าแบบกำหนดเอง').locator('.shopee-step-card').count(), 3);
    const save = page.getByRole('button', {name:'บันทึกแม่แบบและสไตล์'});
    assert.equal(await save.isDisabled(), false);
    await save.click();
    await page.getByText('บันทึกคำสั่งร่วมทุกช่องแล้ว').waitFor();
    assert.equal(await save.isDisabled(), true);
    assert.equal(isShopeePromptStudio(f.store.channel('channel-01')!.productionPrompt!.text), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await vite?.close();
    await api.close();
    f.close();
  }
});

test('P55 channel without studio_mode stays in Full Auto when quick FX switch is toggled OFF', {timeout: 60000}, async () => {
  const f = contentFixture();
  const token = 'p55-quick-switch-token-'.repeat(3);
  const p55 = defaultShopeePromptStudio();
  delete p55.styles.studio_mode;
  const ch0 = f.store.channels()[0]!;
  f.service.updateProductionPrompt(ch0.id, ch0.revision, { preset: 'fashion-ugc', text: serializeShopeePromptStudio(p55) });

  const api = createApiServer({db:f.db,repos:f.repos,contentRoot:f.root,token,allowedOrigins:['http://127.0.0.1:5399'],commands:{scan:()=>'',pause:()=>'',resume:()=>''}});
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const address = await api.listen({host:'127.0.0.1',port:0});
    vite = await createServer({configFile:resolve('ui/vite.config.ts'),logLevel:'silent',server:{host:'127.0.0.1',port:5399,strictPort:true}});
    await vite.listen();
    browser = await chromium.launch({headless:true});
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('http://127.0.0.1:5399/#production/settings/prompt');
    await page.getByLabel('API URL').fill(address);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').fill(token);
    await page.getByLabel('รหัสเชื่อมต่อระบบ (Local token)').press('Enter');
    await page.getByText('ตั้งค่าสไตล์การผลิต').waitFor();

    const autoModeCard = page.locator('[data-studio-mode="auto"]');
    const customModeCard = page.locator('[data-studio-mode="custom"]');
    assert.equal(await autoModeCard.getAttribute('aria-checked'), 'true');
    await page.getByRole('switch', {name:'สวิตช์ลูกเล่นในวิดีโอ Meta AI'}).click();
    assert.equal(await autoModeCard.getAttribute('aria-checked'), 'true', 'must stay in Full Auto mode');
    assert.equal(await customModeCard.getAttribute('aria-checked'), 'false');
    assert.equal(await page.getByLabel('ตั้งค่าแบบกำหนดเอง').count(), 0);
    await page.getByRole('button', {name:'บันทึกแม่แบบและสไตล์'}).click();
    await page.getByText('บันทึกคำสั่งร่วมทุกช่องแล้ว').waitFor();
    const saved = parseShopeePromptStudio(f.store.channel('channel-01')!.productionPrompt!.text);
    assert.equal(saved.styles.studio_mode, 'auto');
    assert.equal(saved.styles.video_graphic_fx, 'off');
    assert.equal(saved.styles.video_fx_preset, 'clean_raw_ugc');
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await vite?.close();
    await api.close();
    f.close();
  }
});
