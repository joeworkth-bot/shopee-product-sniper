import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_STYLE_KEYS,
  compileActiveStyleOverrides,
  defaultStyleConfig,
  normalizeStyleConfig,
  parseStyleConfig,
  withStyleConfig,
} from '../src/content/prompt-style-config.js';

const LEGACY_ROW = {
  category: 'SHOES',
  presence: 'full_presenter',
  voice: 'lip_sync',
  location: 'ทางเดินห้าง',
  lighting: 'morning_sun',
  outfit_top: 'เสื้อเชิ้ตขาว',
  outfit_bottom: 'กางเกงยีนส์',
  outfit_shoes: 'ส้นต่ำ',
  color_palette: 'denim_classic',
  camera_framing: 'medium_full',
  camera_angle: 'eye_level',
  camera_movement: 'steady_handheld',
  opening: 'paya_surprise',
  interaction: 'ยกโชว์',
  reaction: 'พยักหน้า',
  product_hero: 'หมุนช้า',
  cta: 'tap_basket',
  speech_tone: 'paya_excited',
  music: 'off',
  text: 'off',
  text_style: 'bold_clean_sans',
  text_placement: 'top_center',
  pricetag: 'off',
};

test('defaults expose exactly 19 canonical controls, all auto', () => {
  const config = defaultStyleConfig();
  assert.equal(CANONICAL_STYLE_KEYS.length, 19);
  for (const key of CANONICAL_STYLE_KEYS) assert.equal(config[key], 'auto');
});

test('a stored 23-key revision normalizes onto the canonical contract', () => {
  const config = normalizeStyleConfig(LEGACY_ROW);
  assert.equal(config.scene_vibe, 'ทางเดินห้าง');
  assert.equal(config.outfit_silhouette, 'เสื้อเชิ้ตขาว');
  assert.equal(config.hook_style, 'paya_surprise');
  assert.equal(config.cta_style, 'tap_basket');
  assert.equal(config.price_mode, 'off');
  assert.equal(config.review_style, 'auto');
  assert.equal(config.outfit_bottom, 'กางเกงยีนส์');
});

test('canonical values win over legacy aliases', () => {
  const config = normalizeStyleConfig({scene_vibe: 'cozy_home', location: 'ห้าง'});
  assert.equal(config.scene_vibe, 'cozy_home');
});

const OLD_23_PANEL_ROW = {
  category: 'BAGS',
  presence: 'full_presenter',
  voice: 'lip_sync',
  location: 'ทางเดินในห้างสรรพสินค้าช่วงเช้า',
  lighting: 'แสงธรรมชาติยามเช้าเฉียงนุ่ม',
  outfit_top: 'เสื้อเชิ้ตผ้าฝ้ายสีขาว',
  outfit_bottom: 'กางเกงผ้าลินินสีเบจ',
  outfit_shoes: 'รองเท้าผ้าใบสีขาว',
  color_palette: 'โทนสีเอิร์ธโทนอบอุ่น',
  camera_framing: 'มุมใกล้ระดับอกเห็นกระเป๋าเต็มใบ',
  camera_angle: 'มุมเฉียง 3/4 ระดับสายตา',
  camera_movement: 'ถือมือสมาร์ตโฟนนิ่งเล็กน้อย',
  opening: 'ชูกระเป๋าให้เห็นทรงเต็มใบ',
  interaction: 'สะพายไหล่แล้วหมุนตัวช้า ๆ',
  reaction: 'พยักหน้ายิ้มพอใจ',
  product_hero: 'วางกระเป๋าบนโต๊ะไม้',
  cta: 'ชวนกดดูในตะกร้า',
  speech_tone: 'เป็นกันเองอบอุ่น',
  music: 'on',
  text: 'off',
  text_style: 'ตัวหนาอ่านง่าย',
  text_placement: 'มุมซ้ายบน',
  pricetag: 'on',
};

test('an old 23-key stored row reads without throwing and keeps descriptive wording', () => {
  const config = normalizeStyleConfig(OLD_23_PANEL_ROW);
  assert.equal(config.category, 'BAGS');
  assert.equal(config.music, 'auto');
  assert.equal(config.price_mode, 'auto');
  assert.equal(config.text, 'off');
  assert.equal(config.scene_vibe, 'ทางเดินในห้างสรรพสินค้าช่วงเช้า');
  assert.equal(config.outfit_silhouette, 'เสื้อเชิ้ตผ้าฝ้ายสีขาว');
  assert.equal(config.hook_style, 'ชูกระเป๋าให้เห็นทรงเต็มใบ');
  assert.equal(config.cta_style, 'ชวนกดดูในตะกร้า');
  assert.equal(config.lighting, 'แสงธรรมชาติยามเช้าเฉียงนุ่ม');
  assert.equal(config.text_style, 'ตัวหนาอ่านง่าย');
  assert.equal(config.text_placement, 'มุมซ้ายบน');
  assert.equal(config.review_style, 'auto');
  assert.doesNotThrow(() => withStyleConfig('existing prompt', config));
});

test('saving still rejects an unknown critical value and newline injection', () => {
  assert.throws(() => normalizeStyleConfig({review_style: 'not_a_style'}, 'write'), /สไตล์การรีวิว/);
  assert.throws(() => normalizeStyleConfig({music: 'loud'}, 'write'), /ดนตรี/);
  assert.throws(() => normalizeStyleConfig({category: 'NOT_A_THING'}, 'write'), /หมวดสินค้า/);
  assert.throws(() => normalizeStyleConfig({scene_vibe: 'ห้องนอน\nบ้าน'}, 'write'), /แนวสถานที่/);
  assert.doesNotThrow(() => normalizeStyleConfig({scene_vibe: 'ห้องนอน\nบ้าน'}));
});

test('reading a corrupt critical value falls back to auto instead of throwing', () => {
  const config = normalizeStyleConfig({review_style: 'not_a_style', category: 'OLD_CATEGORY', music: 'on'});
  assert.equal(config.review_style, 'auto');
  assert.equal(config.category, 'auto');
  assert.equal(config.music, 'auto');
});

test('stored marker keeps only explicitly set keys and round-trips', () => {
  const template = withStyleConfig('BASE', {...defaultStyleConfig(), review_style: 'quick_verdict', price_mode: 'off'});
  assert.match(template, /"review_style":"quick_verdict"/);
  assert.doesNotMatch(template, /"category":"auto"/);
  const parsed = parseStyleConfig(template);
  assert.equal(parsed.review_style, 'quick_verdict');
  assert.equal(parsed.price_mode, 'off');
  assert.equal(parsed.category, 'auto');
});

test('legacy hook marker and invalid stored JSON map to a safe configuration', () => {
  assert.equal(parseStyleConfig('HOOK_OVERLAY: OFF').text, 'off');
  assert.throws(() => parseStyleConfig('PROMPT_STYLE_CONFIG: {broken'), /การตั้งค่าสไตล์ไม่ถูกต้อง/);
  const lines = compileActiveStyleOverrides({...defaultStyleConfig(), text: 'off', price_mode: 'off', music: 'off'});
  assert.match(lines, /ปิดการแสดงข้อความ/);
  assert.match(lines, /ห้ามพูดราคา/);
  assert.match(lines, /ปิดเพลงประกอบ/);
});
