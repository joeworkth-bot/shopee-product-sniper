import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VARIATION_COMBINATIONS,
  buildVariationSeed,
  seedKey,
} from '../src/content/variation-seed.js';

test('the seed space is exactly 27,720 combinations and none repeat', () => {
  assert.equal(VARIATION_COMBINATIONS, 27720);
  const seen = new Set<string>();
  for (let index = 1; index <= VARIATION_COMBINATIONS; index++) seen.add(seedKey(buildVariationSeed('สินค้าทดสอบ', index)));
  assert.equal(seen.size, VARIATION_COMBINATIONS);
});

test('the same product and job index always produce the same seed', () => {
  const first = buildVariationSeed('กระเป๋าผ้าแคนวาส', 42);
  const second = buildVariationSeed('กระเป๋าผ้าแคนวาส', 42);
  assert.deepEqual(first, second);
  assert.equal(first.review_style_id.length > 0, true);
  assert.equal(first.cta_direction.length > 0, true);
});

test('different products shift the seed offset instead of replaying the same plan', () => {
  const a = Array.from({length: 7}, (_, i) => buildVariationSeed('สินค้าเอ', i + 1).review_style_id);
  const b = Array.from({length: 7}, (_, i) => buildVariationSeed('สินค้าบี', i + 1).review_style_id);
  assert.notDeepEqual(a, b);
  assert.equal(new Set(a).size, 7);
  assert.equal(new Set(b).size, 7);
});

test('an empty or invalid product name still yields a usable seed', () => {
  const seed = buildVariationSeed('', 1);
  assert.equal(seed.review_style_id.length > 0, true);
  assert.equal(buildVariationSeed('สินค้า', Number.NaN).review_style_id, buildVariationSeed('สินค้า', 1).review_style_id);
});
