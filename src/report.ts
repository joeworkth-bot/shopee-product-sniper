import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { journalEntrySchema, manifestSchema } from './contracts.js';
import type { BrowserMode, CollectorEvent, CollectorRoute, Config, Manifest, Observation } from './contracts.js';
import { readJournal } from './files.js';
import { hashConfig, hashJson, latestSlot, withinSlotStartWindow } from './host.js';

export interface RoundEvidence { manifest: Manifest; events: CollectorEvent[]; corrupt: boolean; complete: boolean; attempts?: number }
export function manifestRoute(manifest: Manifest): CollectorRoute {
  return manifest.schemaVersion === 2 ? manifest.collectorRoute : 'playwright-v1';
}
export const auditSchema = z.object({
  roundId: z.string(), storeKey: z.string(), productKey: z.string(), observationHash: z.string(),
  identityMatches: z.boolean(), extraCommMatches: z.boolean(), note: z.string().min(1), at: z.iso.datetime(),
}).strict();
export type Audit = z.infer<typeof auditSchema>;
export function loadRounds(dataDir: string): RoundEvidence[] {
  const directory = join(dataDir, 'rounds');
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).filter(e => e.isDirectory()).map(entry => {
    const path = join(directory, entry.name);
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as unknown);
    const journal = readJournal(join(path, 'events.jsonl'));
    const entries = journal.entries.map(e => journalEntrySchema.parse(e));
    const sequential = entries.every((e, i) => e.sequence === i + 1);
    const outcomePath = join(path, 'outcome.json');
    const outcome = existsSync(outcomePath) ? JSON.parse(readFileSync(outcomePath, 'utf8')) as { complete?: boolean } : {};
    const ended = entries.at(-1)?.event.type === 'round-end';
    return { manifest, events: entries.map(e => e.event), corrupt: journal.truncated || !sequential || manifest.configHash !== hashConfig(manifest.config), complete: outcome.complete === true && ended };
  });
}
export function loadAudits(dataDir: string): Audit[] {
  const journal = readJournal(join(dataDir, 'audits.jsonl'));
  if (journal.truncated) throw new Error('Audit journal has an incomplete final record');
  return journal.entries.map(a => auditSchema.parse(a));
}
export function storeObservations(round: RoundEvidence, storeKey: string): Observation[] {
  const unique = new Map<string, Observation>();
  for (const event of round.events) if (event.type === 'page' && event.storeKey === storeKey) {
    for (const observation of event.observations) unique.set(`${observation.shopId}:${observation.itemId}`, observation);
  }
  return [...unique.values()];
}
function ratio(valid: number, total: number) { return { valid, total, percent: total ? Math.round(valid / total * 10000) / 100 : null }; }
function intervalHours(config: Config): number {
  if (config.scheduleHours.length === 1) return 24;
  const hours = [...config.scheduleHours].sort((a, b) => a - b);
  return Math.min(hours[1]! - hours[0]!, 24 - hours[1]! + hours[0]!);
}
export function comparable(previous: Observation, current: Observation, cadence = 12): boolean {
  const elapsed = (Date.parse(current.observedAt) - Date.parse(previous.observedAt)) / 3600000;
  return elapsed >= cadence / 2 && elapsed <= cadence + 6
    && previous.sales.metric === 'displayed' && current.sales.metric === 'displayed'
    && previous.sales.source === 'dom' && current.sales.source === 'dom'
    && previous.sales.precision === 'exact' && current.sales.precision === 'exact'
    && previous.sales.value !== null && current.sales.value !== null
    && current.sales.value >= previous.sales.value;
}

export interface CandidateFilter {
  candidateId?: string;
  sourceHash?: string;
  buildHash?: string;
  policyHash?: string;
  accountRef?: string;
  profileRef?: string;
  sessionEpoch?: string;
}

export function coverageReport(
  rounds: RoundEvidence[],
  audits: Audit[],
  config: Config,
  mode: BrowserMode,
  route: CollectorRoute = 'playwright-v1',
  candidateFilter?: CandidateFilter,
) {
  let isolatedHistoricalRounds = 0;
  let normal = rounds.filter(r => manifestRoute(r.manifest) === route && r.manifest.mode === mode
    && r.manifest.purpose === 'normal' && r.manifest.configHash === hashConfig(config));

  const latestNormal = [...normal].sort((a, b) => a.manifest.startedAt.localeCompare(b.manifest.startedAt)).at(-1);
  if (route === 'extension-loopback-v1' || candidateFilter) {
    const latestManifest = latestNormal?.manifest.schemaVersion === 2 ? latestNormal.manifest : undefined;
    const targetCandidateId = candidateFilter?.candidateId ?? latestManifest?.candidateId;
    const targetBuildHash = candidateFilter?.buildHash ?? latestManifest?.buildHash;
    const targetPolicyHash = candidateFilter?.policyHash ?? latestManifest?.policyHash;
    const targetSourceHash = candidateFilter?.sourceHash ?? latestManifest?.sourceHash;
    const targetAccountRef = candidateFilter?.accountRef ?? latestManifest?.accountRef;
    const targetProfileRef = candidateFilter?.profileRef ?? latestManifest?.profileRef;
    const targetSessionEpoch = candidateFilter?.sessionEpoch ?? latestManifest?.sessionEpoch;
    const completeTargetIdentity = [targetCandidateId, targetBuildHash, targetPolicyHash, targetSourceHash,
      targetAccountRef, targetProfileRef, targetSessionEpoch].every(value => typeof value === 'string' && value.length > 0);

    const filtered: RoundEvidence[] = [];
    for (const r of normal) {
      const m = r.manifest;
      const handshake = m.schemaVersion === 2 ? m.handshake : undefined;
      const isCandidateRound = completeTargetIdentity && m.schemaVersion === 2
        && m.candidateId === targetCandidateId
        && m.buildHash === targetBuildHash
        && m.policyHash === targetPolicyHash
        && m.sourceHash === targetSourceHash
        && m.accountRef === targetAccountRef
        && m.profileRef === targetProfileRef
        && m.sessionEpoch === targetSessionEpoch
        && Boolean(handshake && handshake.candidateId === targetCandidateId && handshake.buildHash === targetBuildHash);

      if (isCandidateRound) {
        filtered.push(r);
      } else {
        isolatedHistoricalRounds++;
      }
    }
    normal = filtered;
  }
  const latestRapidRound = normal.filter(r => r.manifest.accelerated)
    .sort((a, b) => a.manifest.startedAt.localeCompare(b.manifest.startedAt)).at(-1);
  const latestDailyRound = normal.filter(r => !r.manifest.accelerated)
    .sort((a, b) => a.manifest.startedAt.localeCompare(b.manifest.startedAt)).at(-1);
  const latestRapid = latestRapidRound && (!latestDailyRound || latestRapidRound.manifest.startedAt >= latestDailyRound.manifest.startedAt)
    ? latestRapidRound.manifest.accelerated!.campaignId : undefined;
  const cohort = latestRapid ? normal.filter(r => r.manifest.accelerated?.campaignId === latestRapid)
    : normal.filter(r => !r.manifest.accelerated);
  const slots = new Map<string, RoundEvidence[]>();
  for (const round of cohort) {
    if (!round.manifest.slot) continue;
    const list = slots.get(round.manifest.slot) ?? [];
    list.push(round); slots.set(round.manifest.slot, list);
  }
  const supplementOrdinal = latestRapid && slots.has(`${latestRapid}-9`) ? 9
    : latestRapid && slots.has(`${latestRapid}-8`) ? 8
    : latestRapid && slots.has(`${latestRapid}-7`) ? 7
    : latestRapid && slots.has(`${latestRapid}-6`) ? 6
    : latestRapid && slots.has(`${latestRapid}-5`) ? 5 : null;
  const supplementSlot = supplementOrdinal && latestRapid ? slots.get(`${latestRapid}-${supplementOrdinal}`) : undefined;
  const originalFourth = latestRapid ? slots.get(`${latestRapid}-4`) : undefined;
  const priorFifth = supplementOrdinal && supplementOrdinal >= 6 && latestRapid ? slots.get(`${latestRapid}-5`) : undefined;
  const priorSixth = supplementOrdinal !== null && supplementOrdinal >= 7 && latestRapid ? slots.get(`${latestRapid}-6`) : undefined;
  const priorSeventh = supplementOrdinal !== null && supplementOrdinal >= 8 && latestRapid ? slots.get(`${latestRapid}-7`) : undefined;
  const priorEighth = supplementOrdinal === 9 && latestRapid ? slots.get(`${latestRapid}-8`) : undefined;
  const selectedSlots = supplementSlot && latestRapid
    ? [1, 2, 3, supplementOrdinal].map(ordinal => `${latestRapid}-${ordinal}`).filter(slot => slots.has(slot))
    : [...slots.keys()].sort().slice(-4);
  const selected = selectedSlots.map(slot => slots.get(slot)!.sort((a, b) => a.manifest.startedAt.localeCompare(b.manifest.startedAt)).at(-1)!);
  const reasons: string[] = [];
  const failures: string[] = [];
  if (config.stores.length < 5) reasons.push('ต้องมีร้านทดสอบอย่างน้อย 5 ร้าน');
  if (selected.length < 4) reasons.push(`มีรอบ normal ที่ต่างช่วงเวลา ${selected.length}/4 รอบ (${mode})`);
  if (selectedSlots.some(slot => slots.get(slot)!.length > 1)) failures.push('มีการเริ่มรอบ normal ซ้ำในช่วงเดียวกัน ต้องพิสูจน์ 4 รอบใหม่ที่ไม่ต้องช่วย');
  if (selected.some(r => r.corrupt || !r.complete)) failures.push('มีรอบไม่ครบ ขาด outcome หรือหลักฐานเสียหาย');
  if (supplementSlot) {
    const old = originalFourth?.[0];
    const replacement = supplementSlot[0];
    if (originalFourth?.length !== 1 || !old || old.complete || old.corrupt
      || supplementSlot.length !== 1 || !replacement || replacement.manifest.accelerated?.replacementFor !== 4
      || replacement.manifest.accelerated.ordinal !== supplementOrdinal
      || Date.parse(replacement.manifest.startedAt) <= Date.parse(old.manifest.startedAt)
      || (supplementOrdinal && supplementOrdinal >= 6 && (priorFifth?.length !== 1 || priorFifth[0]!.complete || priorFifth[0]!.corrupt
        || priorFifth[0]!.manifest.accelerated?.replacementFor !== 4))
      || (supplementOrdinal === 6 && (replacement.manifest.accelerated.retryOf !== 5
        || Date.parse(replacement.manifest.startedAt) - Date.parse(priorFifth![0]!.manifest.startedAt) < 600000))
      || (supplementOrdinal === 7 && (priorSixth?.length !== 1 || priorSixth[0]!.complete || priorSixth[0]!.corrupt
        || priorSixth[0]!.manifest.accelerated?.replacementFor !== 4 || priorSixth[0]!.manifest.accelerated?.retryOf !== 5
        || replacement.manifest.accelerated.retryOf !== 6
        || Date.parse(priorSixth[0]!.manifest.startedAt) - Date.parse(priorFifth![0]!.manifest.startedAt) < 600000
        || Date.parse(replacement.manifest.startedAt) - Date.parse(priorSixth[0]!.manifest.startedAt) < 600000))
      || (supplementOrdinal === 8 && (priorSixth?.length !== 1 || priorSixth[0]!.complete || priorSixth[0]!.corrupt
        || priorSixth[0]!.manifest.accelerated?.replacementFor !== 4 || priorSixth[0]!.manifest.accelerated?.retryOf !== 5
        || priorSeventh?.length !== 1 || priorSeventh[0]!.complete || priorSeventh[0]!.corrupt
        || priorSeventh[0]!.manifest.accelerated?.replacementFor !== 4 || priorSeventh[0]!.manifest.accelerated?.retryOf !== 6
        || replacement.manifest.accelerated.retryOf !== 7
        || Date.parse(priorSixth[0]!.manifest.startedAt) - Date.parse(priorFifth![0]!.manifest.startedAt) < 600000
        || Date.parse(priorSeventh[0]!.manifest.startedAt) - Date.parse(priorSixth[0]!.manifest.startedAt) < 600000
        || Date.parse(replacement.manifest.startedAt) - Date.parse(priorSeventh[0]!.manifest.startedAt) < 600000))
      || (supplementOrdinal === 9 && (priorSixth?.length !== 1 || priorSixth[0]!.complete || priorSixth[0]!.corrupt
        || priorSixth[0]!.manifest.accelerated?.replacementFor !== 4 || priorSixth[0]!.manifest.accelerated?.retryOf !== 5
        || priorSeventh?.length !== 1 || priorSeventh[0]!.complete || priorSeventh[0]!.corrupt
        || priorSeventh[0]!.manifest.accelerated?.replacementFor !== 4 || priorSeventh[0]!.manifest.accelerated?.retryOf !== 6
        || priorEighth?.length !== 1 || priorEighth[0]!.complete || priorEighth[0]!.corrupt
        || priorEighth[0]!.manifest.accelerated?.replacementFor !== 4 || priorEighth[0]!.manifest.accelerated?.retryOf !== 7
        || replacement.manifest.accelerated.retryOf !== 8 || replacement.manifest.accelerated.intervalMinutes !== 15
        || replacement.manifest.accelerated.storeCooldownMinutes !== 5
        || Date.parse(priorSixth[0]!.manifest.startedAt) - Date.parse(priorFifth![0]!.manifest.startedAt) < 600000
        || Date.parse(priorSeventh[0]!.manifest.startedAt) - Date.parse(priorSixth[0]!.manifest.startedAt) < 600000
        || Date.parse(priorEighth[0]!.manifest.startedAt) - Date.parse(priorSeventh[0]!.manifest.startedAt) < 600000
        || Date.parse(replacement.manifest.startedAt) - Date.parse(priorEighth[0]!.manifest.startedAt) < 900000))) {
      failures.push('รอบเสริมต้องผูกกับรอบที่ 4 เดิมซึ่งไม่ครบ และห้ามแก้หรือนับรอบเดิมเป็นรอบผ่าน');
    }
  }
  for (const round of selected) {
    const started = Date.parse(round.manifest.startedAt);
    if (latestRapid) {
      const accelerated = round.manifest.accelerated;
      if (!accelerated || round.manifest.slot !== `${latestRapid}-${accelerated.ordinal}`
        || started < Date.parse(accelerated.scheduledAt) || started - Date.parse(accelerated.scheduledAt) > 120000) {
        failures.push(`รอบ ${round.manifest.roundId}: เริ่มนอกช่วงเวลาเร่งที่กำหนด`);
      }
    } else {
      const expected = latestSlot(new Date(started), config.scheduleHours);
      if (round.manifest.slot !== expected.id || !withinSlotStartWindow(new Date(started), config.scheduleHours)) {
        failures.push(`รอบ ${round.manifest.roundId}: เริ่มนอกช่วง 30 นาทีของ slot เวลาไทย`);
      }
    }
  }
  const cadence = latestRapid ? (selected[1]?.manifest.accelerated?.intervalMinutes ?? 10) / 60 : intervalHours(config);
  if (latestRapid && selected.length === 4 && selected.some((round, index) => round.manifest.accelerated?.ordinal !== (supplementOrdinal && index === 3 ? supplementOrdinal : index + 1))) {
    failures.push('รอบเร่งต้องเป็นลำดับ 1–4 หรือ 1,2,3 พร้อมรอบเสริมที่ผูกกับรอบที่ 4 เดิม');
  }
  for (let i = 1; i < selected.length; i++) {
    const gap = (Date.parse(selected[i]!.manifest.startedAt) - Date.parse(selected[i - 1]!.manifest.startedAt)) / 3600000;
    const acceleratedCadence = (selected[i]!.manifest.accelerated?.intervalMinutes ?? 10) / 60;
    const rapidMaximum = supplementSlot && i === 3 ? (supplementOrdinal === 9 ? 12 : supplementOrdinal === 8 ? 4 : 2) : 2;
    if (latestRapid ? gap < acceleratedCadence - 2 / 3600 || gap > rapidMaximum : gap < cadence / 2 || gap > cadence + 6) {
      failures.push('ระยะห่างรอบ normal ไม่ผ่านช่วงเวลาจริงที่กำหนด');
    }
  }
  const rows = config.stores.map(store => {
    const byProduct = new Map<string, { roundId: string; observation: Observation }[]>();
    let ctimeValid = 0, ctimeTotal = 0, pages = 0, roundedCards = 0;
    let completeRounds = 0;
    let maximumPages = 0;
    let exactDisplayedObservations = 0;
    const salesPrecisionCounts = { exact: 0, rounded: 0, unknown: 0 };
    let sorted = true;
    let identityUnverified = 0;
    const dateQuality = { valid: 0, missing: 0, invalid: 0, conflict: 0, legacy: 0 };
    const counts: number[] = [];
    for (const round of selected) {
      const observations = storeObservations(round, store.key);
      counts.push(observations.length);
      for (const observation of observations) {
        ctimeTotal++;
        salesPrecisionCounts[observation.sales.precision]++;
        const date = observation.evidence.date;
        const status = date && date.postedAt !== observation.postedAt ? 'invalid' : date?.status ?? 'legacy';
        dateQuality[status]++;
        if (observation.postedAt && (!date || status === 'valid')) ctimeValid++;
        if (observation.sales.metric === 'displayed' && observation.sales.source === 'dom' && observation.sales.precision === 'exact') exactDisplayedObservations++;
        if (observation.identityEvidence === 'card-only') identityUnverified++;
        const key = `${observation.shopId}:${observation.itemId}`;
        const items = byProduct.get(key) ?? [];
        items.push({ roundId: round.manifest.roundId, observation }); byProduct.set(key, items);
      }
      for (const event of round.events) {
        if (event.type === 'page' && event.storeKey === store.key) { pages++; roundedCards += event.roundedCards; sorted &&= event.sortConfirmed; }
        if (event.type === 'store-end' && event.storeKey === store.key && event.status === 'complete') { completeRounds++; maximumPages = Math.max(maximumPages, event.pages); }
      }
    }
    let comparableCount = 0, comparableDenominator = 0, auditedCount = 0, badAudits = 0;
    for (const [key, values] of byProduct) {
      const observed = values.map(v => v.observation).sort((a, b) => a.observedAt.localeCompare(b.observedAt));
      if (observed.length >= 2) {
        comparableDenominator++;
        if (observed.slice(1).some((o, i) => comparable(observed[i]!, o, cadence))) comparableCount++;
      }
      const matching = audits.filter(a => a.storeKey === store.key && a.productKey === key
        && values.some(v => v.roundId === a.roundId && hashJson(v.observation) === a.observationHash));
      if (matching.some(a => !a.identityMatches || !a.extraCommMatches)) badAudits++;
      else if (matching.some(a => a.identityMatches && a.extraCommMatches)) auditedCount++;
    }
    const requiredAudits = Math.min(5, byProduct.size);
    const fullPaginationVerified = selected.length === 4 && selected.every(round => {
      const pageEvents = round.events.filter((e): e is Extract<CollectorEvent, { type: 'page' }> => e.type === 'page' && e.storeKey === store.key);
      const ends = round.events.filter((e): e is Extract<CollectorEvent, { type: 'store-end' }> => e.type === 'store-end' && e.storeKey === store.key);
      if (ends.length !== 1) return false;
      const end = ends[0]!;
      return round.complete && !round.corrupt && end.status === 'complete' && end.reason === 'end-of-results'
        && end.count === storeObservations(round, store.key).length && end.pages === pageEvents.length && pageEvents.length > 0
        && pageEvents.every((page, i) => page.pageIndex === i && page.cardCount > 0 && page.sortConfirmed)
        && new Set(pageEvents.map(page => page.fingerprint)).size === pageEvents.length;
    });
    const zeroEligibleVerified = fullPaginationVerified && byProduct.size === 0;
    if (completeRounds !== 4 || !sorted) reasons.push(`${store.name}: รอบครบและยืนยันการเรียงใหม่สุด ${completeRounds}/4`);
    if (identityUnverified) reasons.push(`${store.name}: ยังต้องยืนยัน Shop ID (${identityUnverified} observation)`);
    if (auditedCount < requiredAudits) reasons.push(`${store.name}: ตรวจหลักฐานตัวตน/ExtraCOMM ${auditedCount}/${requiredAudits}`);
    if (badAudits) failures.push(`${store.name}: พบตัวตนหรือ ExtraCOMM ไม่ตรงหลักฐาน ${badAudits} สินค้า`);
    return { key: store.key, name: store.name, completeRounds, uniqueProducts: byProduct.size, ctime: ratio(ctimeValid, ctimeTotal), dateQuality, comparableSales: ratio(comparableCount, comparableDenominator), salesPrecision: salesPrecisionCounts, audits: { valid: auditedCount, required: requiredAudits, mismatches: badAudits }, pages, maximumPages, roundedCards, exactDisplayedObservations, maximumEligible: Math.max(0, ...counts), identityUnverified, fullPaginationVerified, zeroEligibleVerified };
  });
  for (const row of rows) {
    if (row.ctime.percent === null) {
      if (!row.zeroEligibleVerified) reasons.push(`${row.name}: Coverage วันลง N/A (ไม่มี eligible observations หรือหลักฐานร้านศูนย์ไม่ครบ)`);
    } else if (row.ctime.percent < 80) failures.push(`${row.name}: Coverage วันลงต่ำกว่า 80%`);
  }
  const adapterVersions = new Set<string>();
  for (const round of selected) for (const store of config.stores) for (const observation of storeObservations(round, store.key)) {
    const version = observation.evidence.adapterVersion;
    adapterVersions.add(version);
    if (round.manifest.schemaVersion === 2 && version !== round.manifest.adapterVersion) failures.push('Adapter version of normal observation does not match its manifest');
  }
  if (adapterVersions.size > 1) failures.push('Normal rounds contain mixed adapter versions');
  const ctime = ratio(rows.reduce((n, r) => n + r.ctime.valid, 0), rows.reduce((n, r) => n + r.ctime.total, 0));
  const sales = ratio(rows.reduce((n, r) => n + r.comparableSales.valid, 0), rows.reduce((n, r) => n + r.comparableSales.total, 0));
  const salesPrecision = rows.reduce((total, row) => ({
    exact: total.exact + row.salesPrecision.exact,
    rounded: total.rounded + row.salesPrecision.rounded,
    unknown: total.unknown + row.salesPrecision.unknown,
  }), { exact: 0, rounded: 0, unknown: 0 });
  if (ctime.percent === null) reasons.push('ยังไม่มีสินค้าให้วัด Coverage วันลง');
  else if (ctime.percent < 80) failures.push('Coverage วันลงต่ำกว่า 80%');
  const traits = new Set(config.stores.flatMap(s => s.traits));
  for (const trait of ['many-extra', 'few-extra', 'multi-page']) {
    if (!traits.has(trait as Config['stores'][number]['traits'][number])) reasons.push(`ยังไม่ได้ยืนยันความครอบคลุมชุดร้าน: ${trait}`);
    else {
      const proven = rows.some(row => {
        const store = config.stores.find(s => s.key === row.key)!;
        if (!store.traits.includes(trait as Config['stores'][number]['traits'][number])) return false;
        if (trait === 'many-extra') return row.maximumEligible >= Math.min(20, store.limit);
        if (trait === 'few-extra') return row.fullPaginationVerified && row.maximumEligible <= 10;
        if (trait === 'multi-page') return row.maximumPages >= 2;
        return row.maximumPages >= 2;
      });
      if (!proven) reasons.push(`ยังไม่มีหลักฐานจริงรองรับชนิดร้าน: ${trait}`);
    }
  }
  return {
    schemaVersion: 3, salesPolicy: 'displayed-only-v1', datePolicy: 'ctime-unix-seconds-v1', generatedAt: new Date().toISOString(), mode, collectorRoute: route,
    status: failures.length ? 'fail' : reasons.length ? 'inconclusive' : 'pass',
    normalSlots: selectedSlots, completeNormalRounds: selected.filter(round => round.complete && !round.corrupt).length,
    normalSchedule: latestRapid ? `accelerated-${cohort.find(round => round.manifest.accelerated?.ordinal === 1)?.manifest.accelerated?.intervalMinutes ?? 10}m:${latestRapid}${supplementSlot ? `+supplement-4${supplementOrdinal && supplementOrdinal >= 6 ? `-retry${supplementOrdinal - 1}${supplementOrdinal === 9 ? '-15m' : ''}` : ''}` : ''}` : `daily-${[...config.scheduleHours].sort((a, b) => a - b).map(hour => String(hour).padStart(2, '0')).join('-')}`,
    replacement: supplementSlot ? { excludedRoundId: originalFourth?.[0]?.manifest.roundId ?? null,
      priorFailedRoundId: (priorEighth ?? priorSeventh ?? priorSixth ?? priorFifth)?.[0]?.manifest.roundId ?? null,
      replacementRoundId: supplementSlot[0]?.manifest.roundId ?? null } : null,
    ctime, comparableSales: sales, salesPrecision, stores: rows,
    reasons: [...new Set([...failures, ...reasons])],
    isolatedHistoricalRounds,
    excludedProbeOrRecoveryRounds: rounds.filter(r => manifestRoute(r.manifest) === route && r.manifest.mode === mode
      && r.manifest.configHash === hashConfig(config) && r.manifest.purpose !== 'normal').length,
    definitions: { ctime: 'Valid postedAt / all eligible product observations in the selected four normal rounds; a verified zero-eligible store is N/A and exempt only with four populated sorted end-of-results rounds', salesPrecision: 'Counts of exact, rounded and unknown observation facts; informational only and not a Collector/G1 gate or store-selection threshold', comparableSales: 'Informational product-filtering context only, not a Collector/G1 gate or store-selection threshold. Exact DOM-displayed-sales intervals may be evaluated later during product filtering; rounded, unknown, explicit period and hidden counts cannot supply an exact interval. A zero denominator is N/A and does not affect Collector/G1 status.', audit: 'At least five distinct eligible products per store, or all if fewer, checked against evidence; any mismatch fails', syntheticTestsAreLiveEvidence: false },
  };
}
export function markdownReport(report: ReturnType<typeof coverageReport>): string {
  const percent = (value: number | null) => value === null ? 'N/A' : `${value}%`;
  return [
    '# Collector PoC — live gate report', '', `Status: **${report.status.toUpperCase()}** · Browser: ${report.mode} · Route: ${report.collectorRoute}`, '',
    `Normal slots: ${report.normalSlots.length}/4 · complete rounds: ${report.completeNormalRounds}/4 · schedule: ${report.normalSchedule} · ctime: ${percent(report.ctime.percent)} · sales precision exact/rounded/unknown: ${report.salesPrecision.exact}/${report.salesPrecision.rounded}/${report.salesPrecision.unknown} · comparable displayed sales (product-filtering context only, not a Collector/G1 gate or store-selection threshold): ${percent(report.comparableSales.percent)}`, '',
    ...(report.isolatedHistoricalRounds > 0 ? [`Isolated historical unfingerprinted rounds: ${report.isolatedHistoricalRounds}`, ''] : []),
    ...(report.replacement ? [`Supplement: ${report.replacement.replacementRoundId}; original incomplete round ${report.replacement.excludedRoundId}${report.replacement.priorFailedRoundId ? ` and paused prior supplement ${report.replacement.priorFailedRoundId}` : ''} remain excluded.`, ''] : []),
    '| Store | Complete rounds | ctime | Comparable sales (informational) | Sales precision E/R/U (facts) | Audited | Verified zero eligible |', '|---|---:|---:|---:|---:|---:|---:|',
    ...report.stores.map(r => `| ${r.name.replaceAll('|', '\\|')} | ${r.completeRounds}/4 | ${percent(r.ctime.percent)} (${r.ctime.valid}/${r.ctime.total}) | ${percent(r.comparableSales.percent)} (${r.comparableSales.valid}/${r.comparableSales.total}) | ${r.salesPrecision.exact}/${r.salesPrecision.rounded}/${r.salesPrecision.unknown} | ${r.audits.valid}/${r.audits.required} | ${r.zeroEligibleVerified ? 'yes (N/A exemption)' : 'no'} |`),
    '', 'Date evidence in selected normal rounds (Valid ctime is used as the listing date under ctime-unix-seconds-v1):', '',
    '| Store | Valid | Missing | Invalid | Conflict | Legacy without date diagnostics |', '|---|---:|---:|---:|---:|---:|',
    ...report.stores.map(r => `| ${r.name.replaceAll('|', '\\|')} | ${r.dateQuality.valid} | ${r.dateQuality.missing} | ${r.dateQuality.invalid} | ${r.dateQuality.conflict} | ${r.dateQuality.legacy} |`),
    '', ...report.reasons.map(r => `- ${r}`), '',
    'Probe/recovery rounds and automated fixtures never count toward the live acceptance gate. A passing collector gate does not certify the later seven-day application soak.', '',
  ].join('\n');
}
