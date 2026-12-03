import assert from 'node:assert/strict';
import test from 'node:test';
import { configSchema, manifestSchema } from '../src/contracts.js';
import type { CollectorEvent, Observation } from '../src/contracts.js';
import { comparable, coverageReport, markdownReport } from '../src/report.js';
import type { Audit, RoundEvidence } from '../src/report.js';
import { CANDIDATE_ID, hashConfig, hashJson, latestSlot } from '../src/host.js';
import { normalizeCard, structuredItems } from '../src/parsing.js';

const config = configSchema.parse({ schemaVersion: 1, scheduleHours: [8, 20], stores: Array.from({ length: 5 }, (_, i) => ({
  key: `store-${i}`, name: `SYNTHETIC ${i}`, url: `https://shopee.co.th/store_${i}`, shopId: String(i + 1), limit: 5,
  traits: ['many-extra', 'few-extra', 'multi-page', 'rounded-sales', 'exact-sales'],
})) });

function fixture(): { rounds: RoundEvidence[]; audits: Audit[] } {
  const audits: Audit[] = [];
  const rounds = Array.from({ length: 4 }, (_, roundIndex): RoundEvidence => {
    const at = new Date(Date.parse('2026-09-21T01:00:00Z') + roundIndex * 12 * 3600000).toISOString();
    const roundId = `synthetic-${roundIndex}`;
    const events: CollectorEvent[] = [];
    for (const store of config.stores) {
      const observations: Observation[] = Array.from({ length: 5 }, (_, j) => {
        const fact = structuredItems({ shopid: store.shopId, itemid: j + 1, historical_sold: 100 + roundIndex, ctime: 1700000000 }, at)[0];
        const o = normalizeCard({ href: `https://shopee.co.th/product/${store.shopId}/${j + 1}`, title: 'SYNTHETIC', text: `ExtraCOMM\nขายแล้ว ${100 + roundIndex} ชิ้น`, images: [], structured: null }, store, at, 0, fact, null)!;
        audits.push({ roundId, storeKey: store.key, productKey: `${o.shopId}:${o.itemId}`, observationHash: hashJson(o), identityMatches: true, extraCommMatches: true, note: 'SYNTHETIC UNIT TEST ONLY', at });
        return o;
      });
      events.push({ type: 'page', storeKey: store.key, at, pageIndex: 0, cardCount: 5, fingerprint: 'synthetic', sortConfirmed: true, observations, roundedCards: 1, screenshot: null });
      events.push({ type: 'page', storeKey: store.key, at, pageIndex: 1, cardCount: 1, fingerprint: 'synthetic-next', sortConfirmed: true, observations: [], roundedCards: 0, screenshot: null });
      events.push({ type: 'store-end', storeKey: store.key, at, status: 'complete', reason: 'end-of-results', count: 5, pages: 2, detail: '', screenshot: null });
    }
    events.push({ type: 'round-end', at, paused: false });
    return { manifest: { schemaVersion: 1, roundId, startedAt: at, mode: 'headless', purpose: 'normal', config, configHash: hashConfig(config), slot: latestSlot(new Date(at), config.scheduleHours).id, environment: { node: 'SYNTHETIC', platform: 'SYNTHETIC' } }, events, corrupt: false, complete: true };
  });
  return { rounds, audits };
}
function auditsFor(rounds: RoundEvidence[]): Audit[] {
  return rounds.flatMap(round => round.events
    .filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page')
    .flatMap(event => event.observations.map(observation => ({ roundId: round.manifest.roundId, storeKey: event.storeKey,
      productKey: `${observation.shopId}:${observation.itemId}`, observationHash: hashJson(observation),
      identityMatches: true, extraCommMatches: true, note: 'SYNTHETIC UNIT TEST ONLY', at: round.manifest.startedAt }))));
}
test('no evidence is inconclusive, never zero or an automatic pass', () => {
  const report = coverageReport([], [], config, 'headless');
  assert.equal(report.status, 'inconclusive'); assert.equal(report.ctime.percent, null); assert.equal(report.comparableSales.percent, null);
});
test('four distinct real-cadence slots, valid coverage and audits can pass the gate calculation', () => {
  const { rounds, audits } = fixture();
  const report = coverageReport(rounds, audits, config, 'headless');
  assert.equal(report.status, 'pass'); assert.equal(report.ctime.total, 100); assert.equal(report.comparableSales.total, 25);
});
test('approved 10-minute campaign counts four real rounds only with coherent timing and order', () => {
  const { rounds } = fixture();
  const first = Date.parse('2026-09-23T07:00:00.000Z');
  rounds.forEach((round, index) => {
    const at = new Date(first + index * 600000).toISOString();
    round.manifest.startedAt = at;
    round.manifest.slot = `rapid-20260923070000-${index + 1}`;
    round.manifest.accelerated = { campaignId: 'rapid-20260923070000', ordinal: index + 1, scheduledAt: at, intervalMinutes: 10 };
    for (const event of round.events) {
      event.at = at;
      if (event.type === 'page') for (const observation of event.observations) observation.observedAt = at;
    }
  });
  const rapidAudits = rounds.flatMap(round => round.events.filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page')
    .flatMap(event => event.observations.map(observation => ({ roundId: round.manifest.roundId, storeKey: event.storeKey,
      productKey: `${observation.shopId}:${observation.itemId}`, observationHash: hashJson(observation),
      identityMatches: true, extraCommMatches: true, note: 'SYNTHETIC UNIT TEST ONLY', at: round.manifest.startedAt }))));
  const report = coverageReport(rounds, rapidAudits, config, 'headless');
  assert.equal(report.normalSlots.length, 4);
  assert.equal(report.status, 'pass', report.reasons.join('; '));
  const bad = structuredClone(rounds);
  bad[2]!.manifest.startedAt = new Date(first + 11 * 60000).toISOString();
  assert.equal(coverageReport(bad, rapidAudits, config, 'headless').status, 'fail');
});
test('one linked normal supplement counts complete ordinals 1,2,3,5 while retaining failed ordinal 4', () => {
  const { rounds } = fixture();
  const campaignId = 'rapid-20260923070000';
  const first = Date.parse('2026-09-23T07:00:00.000Z');
  const retime = (round: RoundEvidence, at: string) => {
    round.manifest.startedAt = at;
    for (const event of round.events) {
      event.at = at;
      if (event.type === 'page') for (const observation of event.observations) observation.observedAt = at;
    }
  };
  rounds.forEach((round, index) => {
    const at = new Date(first + index * 600000).toISOString();
    retime(round, at);
    round.manifest.slot = `${campaignId}-${index + 1}`;
    round.manifest.accelerated = { campaignId, ordinal: index + 1, scheduledAt: at, intervalMinutes: 10 };
  });
  const replacement = structuredClone(rounds[3]!);
  const replacementAt = new Date(first + 60 * 60000).toISOString();
  replacement.manifest.roundId = 'synthetic-supplement';
  replacement.manifest.slot = `${campaignId}-5`;
  replacement.manifest.accelerated = { campaignId, ordinal: 5, replacementFor: 4, scheduledAt: replacementAt, intervalMinutes: 10 };
  retime(replacement, replacementAt);
  rounds[3]!.complete = false;
  rounds[3]!.events = rounds[3]!.events.filter(event => event.type !== 'round-end'
    && !('storeKey' in event && event.storeKey === 'store-4'));
  const selected = [...rounds.slice(0, 3), replacement];
  const audits = selected.flatMap(round => round.events.filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page')
    .flatMap(event => event.observations.map(observation => ({ roundId: round.manifest.roundId, storeKey: event.storeKey,
      productKey: `${observation.shopId}:${observation.itemId}`, observationHash: hashJson(observation),
      identityMatches: true, extraCommMatches: true, note: 'SYNTHETIC UNIT TEST ONLY', at: round.manifest.startedAt }))));
  const report = coverageReport([...rounds, replacement], audits, config, 'headless');
  assert.equal(report.status, 'pass');
  assert.deepEqual(report.normalSlots, [`${campaignId}-1`, `${campaignId}-2`, `${campaignId}-3`, `${campaignId}-5`]);
  assert.equal(report.replacement?.excludedRoundId, rounds[3]!.manifest.roundId);
  const paused = structuredClone(replacement); paused.complete = false;
  const pausedReport = coverageReport([...rounds, paused], audits, config, 'headless');
  assert.equal(pausedReport.status, 'fail');
  assert.equal(pausedReport.completeNormalRounds, 3);
  assert.ok(!pausedReport.reasons.some(reason => reason.includes('รอบเสริมต้องผูก')));
  const sixth = structuredClone(replacement);
  const sixthAt = new Date(first + 70 * 60000).toISOString();
  sixth.manifest.roundId = 'synthetic-supplement-after-challenge';
  sixth.manifest.slot = `${campaignId}-6`;
  sixth.manifest.accelerated = { campaignId, ordinal: 6, replacementFor: 4, retryOf: 5, scheduledAt: sixthAt, intervalMinutes: 10 };
  retime(sixth, sixthAt);
  const sixthAudits = sixth.events.filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page')
    .flatMap(event => event.observations.map(observation => ({ roundId: sixth.manifest.roundId, storeKey: event.storeKey,
      productKey: `${observation.shopId}:${observation.itemId}`, observationHash: hashJson(observation),
      identityMatches: true, extraCommMatches: true, note: 'SYNTHETIC UNIT TEST ONLY', at: sixthAt })));
  const reportSixth = coverageReport([...rounds, paused, sixth], [...audits, ...sixthAudits], config, 'headless');
  assert.equal(reportSixth.status, 'pass');
  assert.deepEqual(reportSixth.normalSlots, [`${campaignId}-1`, `${campaignId}-2`, `${campaignId}-3`, `${campaignId}-6`]);
  assert.equal(reportSixth.replacement?.priorFailedRoundId, paused.manifest.roundId);
  const falseFifth = structuredClone(paused); falseFifth.complete = true;
  assert.equal(coverageReport([...rounds, falseFifth, sixth], [...audits, ...sixthAudits], config, 'headless').status, 'fail');
  const failedSixth = structuredClone(sixth); failedSixth.complete = false;
  const seventh = structuredClone(sixth);
  const seventhAt = new Date(first + 80 * 60000).toISOString();
  seventh.manifest.roundId = 'synthetic-supplement-after-empty-grid';
  seventh.manifest.slot = `${campaignId}-7`;
  seventh.manifest.accelerated = { campaignId, ordinal: 7, replacementFor: 4, retryOf: 6, scheduledAt: seventhAt, intervalMinutes: 10 };
  retime(seventh, seventhAt);
  const seventhAudits = seventh.events.filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page')
    .flatMap(event => event.observations.map(observation => ({ roundId: seventh.manifest.roundId, storeKey: event.storeKey,
      productKey: `${observation.shopId}:${observation.itemId}`, observationHash: hashJson(observation),
      identityMatches: true, extraCommMatches: true, note: 'SYNTHETIC UNIT TEST ONLY', at: seventhAt })));
  const reportSeventh = coverageReport([...rounds, paused, failedSixth, seventh], [...audits, ...sixthAudits, ...seventhAudits], config, 'headless');
  assert.equal(reportSeventh.status, 'pass');
  assert.deepEqual(reportSeventh.normalSlots, [`${campaignId}-1`, `${campaignId}-2`, `${campaignId}-3`, `${campaignId}-7`]);
  assert.equal(reportSeventh.replacement?.priorFailedRoundId, failedSixth.manifest.roundId);
  const falseSixth = structuredClone(failedSixth); falseSixth.complete = true;
  assert.equal(coverageReport([...rounds, paused, falseSixth, seventh], [...audits, ...seventhAudits], config, 'headless').status, 'fail');
  const falseOldPass = structuredClone(rounds); falseOldPass[3]!.complete = true;
  assert.equal(coverageReport([...falseOldPass, replacement], audits, config, 'headless').status, 'fail');
  const tooLate = structuredClone(replacement);
  tooLate.manifest.startedAt = new Date(first + 3 * 3600000).toISOString();
  tooLate.manifest.accelerated!.scheduledAt = tooLate.manifest.startedAt;
  assert.equal(coverageReport([...rounds, tooLate], audits, config, 'headless').status, 'fail');
});
test('restored daily watcher becomes the selected cohort after an earlier accelerated campaign', () => {
  const { rounds, audits } = fixture();
  rounds.forEach((round, index) => {
    const at = new Date(Date.parse('2026-09-23T07:00:00Z') + index * 600000).toISOString();
    round.manifest.startedAt = at;
    round.manifest.slot = `rapid-20260923070000-${index + 1}`;
    round.manifest.accelerated = { campaignId: 'rapid-20260923070000', ordinal: index + 1,
      scheduledAt: at, intervalMinutes: 10 };
  });
  const daily = fixture().rounds[0]!;
  daily.manifest.startedAt = '2026-09-23T13:00:00.000Z';
  daily.manifest.slot = latestSlot(new Date(daily.manifest.startedAt), config.scheduleHours).id;
  const report = coverageReport([...rounds, daily], audits, config, 'headless');
  assert.equal(report.normalSchedule, 'daily-08-20');
  assert.deepEqual(report.normalSlots, ['2026-09-23-20']);
});
test('four midnight Bangkok rounds select one daily slot and report the configured schedule', () => {
  const midnightConfig = { ...config, scheduleHours: [0] };
  const { rounds } = fixture();
  const first = Date.parse('2026-09-23T17:00:00Z');
  rounds.forEach((round, index) => {
    const at = new Date(first + index * 86400000).toISOString();
    round.manifest.startedAt = at;
    round.manifest.config = midnightConfig;
    round.manifest.configHash = hashConfig(midnightConfig);
    round.manifest.slot = latestSlot(new Date(at), midnightConfig.scheduleHours).id;
    for (const event of round.events) {
      event.at = at;
      if (event.type === 'page') for (const observation of event.observations) observation.observedAt = at;
    }
  });
  const report = coverageReport(rounds, auditsFor(rounds), midnightConfig, 'headless');
  assert.equal(report.status, 'pass', report.reasons.join('; '));
  assert.equal(report.normalSchedule, 'daily-00');
  assert.deepEqual(report.normalSlots, ['2026-09-24-00', '2026-09-25-00', '2026-09-26-00', '2026-09-27-00']);
  assert.match(markdownReport(report), /schedule: daily-00/);
});
test('ordinal eight is a valid linked continuation after incomplete ordinals four through seven', () => {
  const { rounds } = fixture();
  const campaignId = 'rapid-20260923070000';
  const first = Date.parse('2026-09-23T07:00:00.000Z');
  const setOrdinal = (round: RoundEvidence, ordinal: number, minutes: number, complete: boolean, retryOf?: 5 | 6 | 7) => {
    const at = new Date(first + minutes * 60000).toISOString();
    round.manifest.startedAt = at;
    round.manifest.slot = `${campaignId}-${ordinal}`;
    round.manifest.accelerated = { campaignId, ordinal, scheduledAt: at, intervalMinutes: 10,
      ...(ordinal > 4 ? { replacementFor: 4 as const, retryOf } : {}) } as never;
    round.complete = complete;
    for (const event of round.events) {
      event.at = at;
      if (event.type === 'page') for (const observation of event.observations) observation.observedAt = at;
    }
  };
  rounds.forEach((round, index) => {
    round.manifest.roundId = `synthetic-ordinal-${index + 1}`;
    setOrdinal(round, index + 1, index * 10, index < 3);
  });
  const failedAttempts = [
    structuredClone(rounds[3]!), structuredClone(rounds[3]!), structuredClone(rounds[3]!),
  ];
  setOrdinal(failedAttempts[0]!, 5, 40, false);
  failedAttempts[0]!.manifest.roundId = 'synthetic-ordinal-5';
  setOrdinal(failedAttempts[1]!, 6, 50, false, 5);
  failedAttempts[1]!.manifest.roundId = 'synthetic-ordinal-6';
  setOrdinal(failedAttempts[2]!, 7, 60, false, 6);
  failedAttempts[2]!.manifest.roundId = 'synthetic-ordinal-7';
  const eighth = structuredClone(rounds[3]!);
  eighth.manifest.roundId = 'synthetic-ordinal-8';
  setOrdinal(eighth, 8, 70, true, 7);
  const selected = [...rounds.slice(0, 3), eighth];
  const audits = selected.flatMap(round => round.events.filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page')
    .flatMap(event => event.observations.map(observation => ({ roundId: round.manifest.roundId, storeKey: event.storeKey,
      productKey: `${observation.shopId}:${observation.itemId}`, observationHash: hashJson(observation),
      identityMatches: true, extraCommMatches: true, note: 'SYNTHETIC UNIT TEST ONLY', at: round.manifest.startedAt }))));
  const report = coverageReport([...rounds, ...failedAttempts, eighth], audits, config, 'headless');
  assert.equal(manifestSchema.safeParse({ ...eighth.manifest }).success, true);
  assert.equal(report.status, 'pass', report.reasons.join('; '));
  assert.deepEqual(report.normalSlots, [1, 2, 3, 8].map(ordinal => `${campaignId}-${ordinal}`));
  assert.equal(manifestSchema.safeParse({ ...eighth.manifest, accelerated: {
    ...eighth.manifest.accelerated, retryOf: 6,
  } }).success, false);
  const brokenChain = structuredClone(failedAttempts[2]!);
  brokenChain.manifest.accelerated = { ...brokenChain.manifest.accelerated!, retryOf: 5 };
  assert.equal(coverageReport([...rounds, failedAttempts[0]!, failedAttempts[1]!, brokenChain, eighth], audits, config, 'headless').status, 'fail');
  const tooLate = structuredClone(eighth);
  const lateStart = new Date(first + 20 * 60000 + 4 * 3600000 + 60000).toISOString();
  tooLate.manifest.startedAt = lateStart;
  tooLate.manifest.accelerated = { ...tooLate.manifest.accelerated!, scheduledAt: lateStart };
  assert.equal(coverageReport([...rounds, ...failedAttempts, tooLate], audits, config, 'headless').status, 'fail');
});
test('ordinal nine can replace ordinal four only after the complete failed chain and a 15-minute cooldown', () => {
  const { rounds } = fixture();
  const campaignId = 'rapid-20260923070000';
  const first = Date.parse('2026-09-23T07:00:00.000Z');
  const setOrdinal = (round: RoundEvidence, ordinal: number, minutes: number, complete: boolean,
    intervalMinutes: 10 | 15, retryOf?: 5 | 6 | 7 | 8) => {
    const at = new Date(first + minutes * 60000).toISOString();
    round.manifest.startedAt = at;
    round.manifest.slot = `${campaignId}-${ordinal}`;
    round.manifest.accelerated = { campaignId, ordinal, scheduledAt: at, intervalMinutes,
      ...(ordinal > 4 ? { replacementFor: 4 as const, retryOf } : {}),
      ...(ordinal === 9 ? { storeCooldownMinutes: 5 as const } : {}) } as never;
    round.complete = complete;
    for (const event of round.events) {
      event.at = at;
      if (event.type === 'page') for (const observation of event.observations) observation.observedAt = at;
    }
  };
  rounds.forEach((round, index) => {
    round.manifest.roundId = `synthetic-nine-${index + 1}`;
    setOrdinal(round, index + 1, index * 10, index < 3, 10);
  });
  const failed = Array.from({ length: 4 }, (_, index) => {
    const round = structuredClone(rounds[3]!);
    const ordinal = index + 5;
    round.manifest.roundId = `synthetic-nine-${ordinal}`;
    setOrdinal(round, ordinal, 40 + index * 10, false, 10, ordinal === 5 ? undefined : (ordinal - 1) as 5 | 6 | 7);
    return round;
  });
  const ninth = structuredClone(rounds[3]!);
  ninth.manifest.roundId = 'synthetic-nine-9';
  setOrdinal(ninth, 9, 480, true, 15, 8);
  const selected = [...rounds.slice(0, 3), ninth];
  const audits = selected.flatMap(round => round.events.filter((event): event is Extract<CollectorEvent, { type: 'page' }> => event.type === 'page')
    .flatMap(event => event.observations.map(observation => ({ roundId: round.manifest.roundId, storeKey: event.storeKey,
      productKey: `${observation.shopId}:${observation.itemId}`, observationHash: hashJson(observation),
      identityMatches: true, extraCommMatches: true, note: 'SYNTHETIC UNIT TEST ONLY', at: round.manifest.startedAt }))));
  const report = coverageReport([...rounds, ...failed, ninth], audits, config, 'headless');
  assert.equal(manifestSchema.safeParse(ninth.manifest).success, true);
  assert.equal(report.status, 'pass', report.reasons.join('; '));
  assert.deepEqual(report.normalSlots, [1, 2, 3, 9].map(ordinal => `${campaignId}-${ordinal}`));
  const wrongRetry = structuredClone(ninth.manifest);
  wrongRetry.accelerated = { ...wrongRetry.accelerated!, retryOf: 7 } as never;
  assert.equal(manifestSchema.safeParse(wrongRetry).success, false);
  const tooSoon = structuredClone(ninth);
  const tooSoonAt = new Date(first + 84 * 60000).toISOString();
  tooSoon.manifest.startedAt = tooSoonAt;
  tooSoon.manifest.accelerated = { ...tooSoon.manifest.accelerated!, scheduledAt: tooSoonAt };
  assert.equal(coverageReport([...rounds, ...failed, tooSoon], audits, config, 'headless').status, 'fail');
});
test('probe/recovery rounds cannot satisfy normal gate and modes never mix', () => {
  const { rounds, audits } = fixture();
  rounds[0]!.manifest.purpose = 'probe'; rounds[1]!.manifest.purpose = 'recovery'; rounds[2]!.manifest.mode = 'foreground';
  const report = coverageReport(rounds, audits, config, 'headless');
  assert.equal(report.status, 'inconclusive'); assert.equal(report.normalSlots.length, 1);
});
test('route binding keeps legacy Playwright and extension normal cohorts separate', () => {
  const { rounds, audits } = fixture();
  for (const round of rounds) round.manifest.mode = 'foreground';
  for (const round of rounds.slice(0, 2)) round.manifest = {
    ...round.manifest, schemaVersion: 2, collectorRoute: 'extension-loopback-v1',
    adapterVersion: 'shopee-v2-poc-4-react-dates', transportVersion: 1,
  };
  for (const round of rounds.slice(0, 2)) for (const event of round.events) if (event.type === 'page') {
    for (const observation of event.observations) observation.evidence.adapterVersion = 'shopee-v2-poc-4-react-dates';
  }
  rounds[0]!.manifest.purpose = 'probe';
  rounds[2]!.manifest.purpose = 'probe';
  const extension = coverageReport(rounds, audits, config, 'foreground', 'extension-loopback-v1');
  const playwright = coverageReport(rounds, audits, config, 'foreground', 'playwright-v1');
  assert.equal(extension.normalSlots.length, 0, 'unfingerprinted extension evidence is isolated from candidate cohorts');
  assert.equal(extension.isolatedHistoricalRounds, 1);
  assert.equal(playwright.normalSlots.length, 1);
  assert.equal(extension.excludedProbeOrRecoveryRounds, 1);
  assert.equal(playwright.excludedProbeOrRecoveryRounds, 1);
  assert.equal(extension.collectorRoute, 'extension-loopback-v1');
  assert.equal(playwright.collectorRoute, 'playwright-v1');
  assert.equal(extension.status, 'inconclusive');
  assert.equal(playwright.status, 'inconclusive');
});
test('restarting repeatedly in one slot cannot count as four normal rounds', () => {
  const { rounds, audits } = fixture();
  for (const r of rounds) r.manifest.slot = rounds[0]!.manifest.slot;
  const report = coverageReport(rounds, audits, config, 'headless');
  assert.equal(report.status, 'fail'); assert.equal(report.normalSlots.length, 1);
});
test('a slot cannot pass when collection started hours after its scheduled Bangkok time', () => {
  const { rounds, audits } = fixture();
  rounds[0]!.manifest.startedAt = new Date(Date.parse(rounds[0]!.manifest.startedAt) + 3 * 3600000).toISOString();
  const report = coverageReport(rounds, audits, config, 'headless');
  assert.equal(report.status, 'fail');
});
test('missing identity audits never pass and a single mismatch fails', () => {
  const { rounds, audits } = fixture();
  assert.equal(coverageReport(rounds, [], config, 'headless').status, 'inconclusive');
  audits[0]!.extraCommMatches = false;
  assert.equal(coverageReport(rounds, audits, config, 'headless').status, 'fail');
});
test('audit bound to an observation hash cannot approve changed facts', () => {
  const { rounds, audits } = fixture();
  for (const a of audits) a.observationHash = 'wrong';
  assert.equal(coverageReport(rounds, audits, config, 'headless').status, 'inconclusive');
});
test('rounded, period counters, negative resets and invalid timing are not comparable', () => {
  const { rounds } = fixture();
  const first = (rounds[0]!.events[0] as Extract<CollectorEvent, { type: 'page' }>).observations[0]!;
  const second = (rounds[1]!.events[0] as Extract<CollectorEvent, { type: 'page' }>).observations[0]!;
  assert.equal(comparable(first, second), true);
  assert.equal(first.sales.metric, 'displayed');
  assert.equal(comparable(first, { ...second, sales: { ...second.sales, metric: 'lifetime' } }), false);
  assert.equal(comparable(first, { ...second, sales: { ...second.sales, source: 'response' } }), false);
  assert.equal(comparable(first, { ...second, sales: { ...second.sales, precision: 'rounded' } }), false);
  assert.equal(comparable(first, { ...second, sales: { ...second.sales, metric: 'period' } }), false);
  assert.equal(comparable(first, { ...second, sales: { ...second.sales, value: 0 } }), false);
  assert.equal(comparable(first, { ...second, observedAt: first.observedAt }), false);
  assert.equal(comparable(first, { ...second, observedAt: '2026-10-01T01:00:00Z' }), false);
});
test('hidden counts stay out of the sales fact while low sales coverage remains informational', () => {
  const { rounds } = fixture();
  for (const round of rounds) for (const event of round.events) if (event.type === 'page') {
    for (const observation of event.observations.slice(0, 2)) {
      observation.sales = { ...observation.sales, metric: 'lifetime', source: 'response' };
    }
  }
  const report = coverageReport(rounds, auditsFor(rounds), config, 'headless');
  assert.equal(report.comparableSales.percent, 60);
  assert.equal(report.status, 'pass');
  assert.equal(report.stores[0]!.exactDisplayedObservations, 12);
  assert.match(markdownReport(report), /comparable displayed sales.*product-filtering context only, not a Collector\/G1 gate or store-selection threshold/);
});
test('sales precision distribution is reported but no longer required as a representative G1 trait', () => {
  const { rounds } = fixture();
  const gateConfig = structuredClone(config);
  for (const store of gateConfig.stores) store.traits = store.traits.filter(trait => trait !== 'rounded-sales' && trait !== 'exact-sales');
  for (const round of rounds) for (const event of round.events) if (event.type === 'page') {
    let rounded = 0;
    for (const [index, observation] of event.observations.entries()) {
      if (index === 1) {
        observation.sales = { ...observation.sales, value: 12, raw: '12+', precision: 'rounded' };
        rounded++;
      } else if (index === 2) observation.sales = { ...observation.sales, value: null, raw: 'unknown', precision: 'unknown' };
      else observation.sales = { ...observation.sales, precision: 'exact' };
    }
    event.roundedCards = rounded;
  }
  const report = coverageReport(rounds, auditsFor(rounds), gateConfig, 'headless');
  assert.equal(report.comparableSales.percent, 60);
  assert.equal(report.status, 'pass', report.reasons.join('; '));
  const salesPrecision = Reflect.get(report, 'salesPrecision') as { exact: number; rounded: number; unknown: number };
  assert.deepEqual(salesPrecision, { exact: 60, rounded: 20, unknown: 20 });
  const storeFacts = Reflect.get(report.stores[0]!, 'salesPrecision') as { exact: number; rounded: number; unknown: number };
  assert.deepEqual(storeFacts, { exact: 12, rounded: 4, unknown: 4 });
  assert.match(markdownReport(report), /sales precision exact\/rounded\/unknown: 60\/20\/20/);
});
test('no comparable sales denominator does not make otherwise complete Collector evidence inconclusive', () => {
  const { rounds } = fixture();
  for (const [roundIndex, round] of rounds.entries()) for (const event of round.events) if (event.type === 'page') {
    for (const observation of event.observations) {
      const itemId = String(Number(observation.itemId) + roundIndex * 5);
      observation.itemId = itemId;
      observation.productUrl = `https://shopee.co.th/product/${observation.shopId}/${itemId}`;
    }
  }
  const report = coverageReport(rounds, auditsFor(rounds), config, 'headless');
  assert.equal(report.comparableSales.percent, null);
  assert.ok(report.stores.every(store => store.comparableSales.percent === null));
  assert.equal(report.status, 'pass', report.reasons.join('; '));
  assert.equal(report.reasons.some(reason => reason.includes('Coverage ยอดขาย')), false);
});
test('no observed overlap is inconclusive; missing ctime independently fails its own threshold', () => {
  const { rounds, audits } = fixture();
  for (const r of rounds) for (const e of r.events) if (e.type === 'page') for (const o of e.observations) o.postedAt = null;
  const report = coverageReport(rounds, audits, config, 'headless');
  assert.equal(report.ctime.percent, 0); assert.equal(report.comparableSales.percent, 100); assert.equal(report.status, 'fail');
});
test('low date coverage in one store fails, but low sales coverage in one store stays informational', () => {
  const dateCase = fixture();
  for (const round of dateCase.rounds) for (const event of round.events) if (event.type === 'page' && event.storeKey === 'store-0') {
    for (const observation of event.observations) observation.postedAt = null;
  }
  const dateReport = coverageReport(dateCase.rounds, dateCase.audits, config, 'headless');
  assert.equal(dateReport.ctime.percent, 80);
  assert.equal(dateReport.stores[0]!.ctime.percent, 0);
  assert.equal(dateReport.status, 'fail');

  const salesCase = fixture();
  for (const round of salesCase.rounds) for (const event of round.events) if (event.type === 'page' && event.storeKey === 'store-0') {
    for (const observation of event.observations) observation.sales = { ...observation.sales, precision: 'rounded' };
  }
  const salesReport = coverageReport(salesCase.rounds, auditsFor(salesCase.rounds), config, 'headless');
  assert.equal(salesReport.comparableSales.percent, 80);
  assert.equal(salesReport.stores[0]!.comparableSales.percent, 0);
  assert.equal(salesReport.status, 'pass');
});
test('a complete zero-eligible store remains N/A and cannot pass G1', () => {
  const { rounds, audits } = fixture();
  for (const round of rounds) for (const event of round.events) if (event.type === 'page' && event.storeKey === 'store-0') event.observations = [];
  const report = coverageReport(rounds, audits, config, 'headless');
  assert.equal(report.stores[0]!.ctime.percent, null);
  assert.equal(report.stores[0]!.comparableSales.percent, null);
  assert.equal(report.status, 'inconclusive');
});
test('a zero-ExtraCOMM store can prove few-extra only with populated sorted end-of-results in all four rounds', () => {
  const { rounds, audits } = fixture();
  for (const round of rounds) for (const event of round.events) if ('storeKey' in event && event.storeKey === 'store-0') {
    if (event.type === 'page') event.observations = [];
    if (event.type === 'store-end') { event.reason = 'end-of-results'; event.count = 0; event.pages = 2; }
  }
  const valid = coverageReport(rounds, audits, config, 'headless');
  assert.equal(valid.status, 'pass', valid.reasons.join('; '));
  assert.equal(valid.stores[0]!.ctime.percent, null);
  assert.equal(valid.stores[0]!.comparableSales.percent, null);
  assert.match(markdownReport(valid), /yes \(N\/A exemption\)/);
  const page = rounds[0]!.events.find(e => e.type === 'page' && e.storeKey === 'store-0') as Extract<CollectorEvent, { type: 'page' }>;
  page.cardCount = 0;
  assert.equal(coverageReport(rounds, audits, config, 'headless').status, 'inconclusive');
  page.cardCount = 5;
  page.sortConfirmed = false;
  assert.equal(coverageReport(rounds, audits, config, 'headless').status, 'inconclusive');
});
test('few-extra needs full pagination and later-page badges count toward its limit', () => {
  const cohort = structuredClone(config);
  for (const store of cohort.stores.slice(1)) store.traits = store.traits.filter(trait => trait !== 'few-extra');
  const { rounds, audits } = fixture();
  for (const round of rounds) for (const event of round.events) if (event.type === 'store-end' && event.storeKey === 'store-0') event.reason = 'limit-reached';
  assert.equal(coverageReport(rounds, audits, cohort, 'headless').status, 'inconclusive');
  for (const round of rounds) for (const event of round.events) if (event.type === 'store-end' && event.storeKey === 'store-0') {
    event.reason = 'end-of-results'; event.pages = 2;
  }
  assert.equal(coverageReport(rounds, audits, cohort, 'headless').status, 'pass');
  const round = rounds[0]!;
  const first = round.events.find(e => e.type === 'page' && e.storeKey === 'store-0') as Extract<CollectorEvent, { type: 'page' }>;
  const store = cohort.stores[0]!;
  const later = Array.from({ length: 11 }, (_, i) => {
    const itemId = 100 + i;
    const fact = structuredItems({ shopid: store.shopId, itemid: itemId, historical_sold: 1, ctime: 1700000000 }, first.at)[0];
    return normalizeCard({ href: `https://shopee.co.th/product/${store.shopId}/${itemId}`, title: 'SYNTHETIC LATER PAGE', text: 'ExtraCOMM\nขายแล้ว 1 ชิ้น', images: [], structured: null }, store, first.at, 1, fact, null)!;
  });
  const end = round.events.find(e => e.type === 'store-end' && e.storeKey === 'store-0') as Extract<CollectorEvent, { type: 'store-end' }>;
  round.events.splice(round.events.indexOf(end), 0, { ...first, pageIndex: 2, fingerprint: 'distinct-later-page', cardCount: 11, observations: later, roundedCards: 0 });
  end.count = 16; end.pages = 3;
  const report = coverageReport(rounds, audits, cohort, 'headless');
  assert.equal(report.stores[0]!.maximumEligible, 16);
  assert.equal(report.status, 'inconclusive');
});
test('normal observations must use one adapter cohort consistent with the manifest', () => {
  const { rounds, audits } = fixture();
  const buildHash = 'b'.repeat(64);
  for (const round of rounds) round.manifest = { ...round.manifest, schemaVersion: 2, mode: 'foreground',
    collectorRoute: 'extension-loopback-v1', adapterVersion: 'shopee-v2-poc-4-react-dates', transportVersion: 1,
    candidateId: CANDIDATE_ID, sourceHash: 'c'.repeat(64), buildHash, policyHash: 'd'.repeat(64),
    accountRef: 'account-test', profileRef: 'profile-test', sessionEpoch: 'epoch-test',
    handshake: { extensionId: 'a'.repeat(32), buildHash, candidateId: CANDIDATE_ID, receivedAt: round.manifest.startedAt } };
  for (const round of rounds) for (const event of round.events) if (event.type === 'page') {
    for (const observation of event.observations) observation.evidence.adapterVersion = 'shopee-v2-poc-4-react-dates';
  }
  for (const audit of audits) {
    const round = rounds.find(r => r.manifest.roundId === audit.roundId)!;
    const observation = round.events.flatMap(e => e.type === 'page' ? e.observations : []).find(o => `${o.shopId}:${o.itemId}` === audit.productKey)!;
    audit.observationHash = hashJson(observation);
  }
  assert.equal(coverageReport(rounds, audits, config, 'foreground', 'extension-loopback-v1').status, 'pass');
  const first = (rounds[0]!.events[0] as Extract<CollectorEvent, { type: 'page' }>).observations[0]!;
  first.evidence.adapterVersion = 'shopee-v2-poc-2-displayed-sales';
  const report = coverageReport(rounds, audits, config, 'foreground', 'extension-loopback-v1');
  assert.equal(report.status, 'fail');
});

test('candidate cohort isolates changes in account, profile and manual session epoch', () => {
  const { rounds, audits } = fixture();
  const buildHash = 'b'.repeat(64);
  for (const round of rounds) round.manifest = { ...round.manifest, schemaVersion: 2, mode: 'foreground',
    collectorRoute: 'extension-loopback-v1', adapterVersion: 'shopee-v2-poc-4-react-dates', transportVersion: 1,
    candidateId: CANDIDATE_ID, sourceHash: 'c'.repeat(64), buildHash, policyHash: 'd'.repeat(64),
    accountRef: 'account-test', profileRef: 'profile-test', sessionEpoch: 'epoch-test',
    handshake: { extensionId: 'a'.repeat(32), buildHash, candidateId: CANDIDATE_ID, receivedAt: round.manifest.startedAt } };
  rounds[0]!.manifest = manifestSchema.parse({ ...rounds[0]!.manifest, sessionEpoch: 'epoch-before-recovery' });
  rounds[1]!.manifest = manifestSchema.parse({ ...rounds[1]!.manifest, accountRef: 'account-other' });
  rounds[2]!.manifest = manifestSchema.parse({ ...rounds[2]!.manifest, profileRef: 'profile-other' });
  for (const round of rounds) for (const event of round.events) if (event.type === 'page') {
    for (const observation of event.observations) observation.evidence.adapterVersion = 'shopee-v2-poc-4-react-dates';
  }
  const report = coverageReport(rounds, audits, config, 'foreground', 'extension-loopback-v1');
  assert.equal(report.normalSlots.length, 1);
  assert.equal(report.isolatedHistoricalRounds, 3);
  assert.equal(report.status, 'inconclusive');
});
test('incomplete or truncated rounds cannot pass even with otherwise valid facts', () => {
  const { rounds, audits } = fixture();
  rounds[3]!.corrupt = true;
  assert.equal(coverageReport(rounds, audits, config, 'headless').status, 'fail');
});
test('declaring a representative trait without measured evidence cannot pass', () => {
  const { rounds, audits } = fixture();
  for (const r of rounds) for (const e of r.events) if (e.type === 'store-end') e.pages = 1;
  assert.equal(coverageReport(rounds, audits, config, 'headless').status, 'inconclusive');
});

test('date quality counts missing, invalid and conflict separately without lowering the date gate', () => {
  const { rounds } = fixture();
  for (const round of rounds) for (const event of round.events) if (event.type === 'page') {
    const store = config.stores.find(s => s.key === event.storeKey)!;
    for (const [index, previous] of event.observations.entries()) {
      const response = { shopId: previous.shopId, itemId: previous.itemId, source: 'response' as const, capturedAt: event.at,
        historicalSold: null, periodSold: null, ctime: index === 1 ? null : index === 2 ? 1700000000000 : 1700000000 };
      const card = { href: previous.productUrl, title: 'SYNTHETIC', text: previous.evidence.cardText, images: [],
        structured: index === 3 ? { ...response, source: 'react' as const, ctime: 1700000100 } : null };
      const next = normalizeCard(card, store, event.at, 0, response, null)!;
      if (index === 4) { next.evidence.adapterVersion = 'shopee-v2-poc-2-displayed-sales'; delete next.evidence.date; }
      event.observations[index] = next;
    }
  }
  const report = coverageReport(rounds, [], config, 'headless');
  assert.equal(report.schemaVersion, 3); assert.equal(report.datePolicy, 'ctime-unix-seconds-v1');
  assert.deepEqual(report.stores[0]!.dateQuality, { valid: 4, missing: 4, invalid: 4, conflict: 4, legacy: 4 });
  assert.equal(report.ctime.percent, 40); assert.equal(report.status, 'fail');
  assert.ok(report.reasons.includes('Coverage วันลงต่ำกว่า 80%'));
  const markdown = markdownReport(report);
  assert.match(markdown, /Legacy without date diagnostics/);
  assert.match(markdown, /Valid ctime is used as the listing date/);
  assert.doesNotMatch(markdown, /not a separate live source audit/);
});

test('date diagnostics never count probe observations as normal coverage', () => {
  const { rounds } = fixture();
  for (const round of rounds) round.manifest.purpose = 'probe';
  const report = coverageReport(rounds, [], config, 'headless');
  assert.equal(report.ctime.percent, null); assert.equal(report.normalSlots.length, 0);
  assert.deepEqual(report.stores[0]!.dateQuality, { valid: 0, missing: 0, invalid: 0, conflict: 0, legacy: 0 });
});
