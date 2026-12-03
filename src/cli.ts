import { parseArgs } from 'node:util';
import { createServer } from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { modeSchema, purposeSchema, sessionLineageSchema } from './contracts.js';
import type { CollectorRoute } from './contracts.js';
import { DEFAULT_SESSION_LINEAGE, loadConfig, runRound, latestSlot, withinSlotStartWindow, hashConfig, hashJson } from './host.js';
import { acquireLock, appendDurable, atomicJson } from './files.js';
import { auditSchema, coverageReport, loadAudits, loadRounds, manifestRoute, markdownReport, storeObservations } from './report.js';
import { openProfile } from './browser.js';
import { EXTENSION_PORT } from './extension-protocol.js';

const HELP = `Shopee Product Sniper V2 — Collector PoC (Node 24)

npm run build
npm run poc -- probe                  One headless probe, never counted as a normal round
npm run poc -- login                  Open the dedicated profile for manual login; close it when done
npm run poc -- scan                   One normal round for the current Bangkok schedule slot
npm run poc -- watch --rounds 4        Stay running and collect four real scheduled rounds
npm run poc -- pair-extension          Pair the separate Automatic Collector extension locally
npm run poc -- watch --collector extension --mode foreground --rounds 4
npm run poc -- report                 Show/write coverage and unfulfilled acceptance requirements
npm run poc -- audit --round ID --store KEY --product SHOP:ITEM --identity pass --extra pass --note "Evidence checked..."

Common options:
  --config FILE      Default config.local.json if present, otherwise config.example.json
  --data DIR         Default data/poc (contains private browser profile and evidence)
  --mode MODE        headless | background | foreground (default headless)
  --collector ROUTE  playwright | extension (default playwright)
  --purpose PURPOSE  probe | normal | recovery (scan only)
  --account-ref ID   Stable pseudonymous account ID for extension evidence
  --profile-ref ID   Stable pseudonymous profile ID for extension evidence
  --session-epoch ID Logical session epoch; advance after manual session recovery
  --rounds N         Number of scheduled rounds to collect during this invocation (watch, default 4)
  --accelerated-start-in-minutes and --supplement-campaign are historical options disabled for this candidate

Only annotate audits after inspecting saved screenshots and product facts.
Probe/recovery/fixture data does not satisfy the four-round gate. Login and watch must not run concurrently.
`;

async function pairExtension(dataDir: string): Promise<void> {
  const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
  const directory = join(dataDir, 'extension-collector');
  const server = createServer();
  let attempts = 0;
  let settled = false;
  let finish!: (error?: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = error => { if (settled) return; settled = true; error ? reject(error) : resolve(); };
  });
  server.on('request', (req, res) => { void (async () => {
    const origin = String(req.headers.origin ?? '');
    const extensionId = origin.match(/^chrome-extension:\/\/([a-p]{32})$/)?.[1];
    const headers = extensionId ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' } : {};
    if (req.headers.host !== `127.0.0.1:${EXTENSION_PORT}` || !extensionId || req.url !== '/v1/pair') {
      res.writeHead(403); res.end(); return;
    }
    if (req.method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, headers); res.end(); return; }
    let size = 0; const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        size += bytes.length;
        if (size > 2048) throw new Error('Pairing request too large');
        chunks.push(bytes);
      }
      const submitted = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { code?: unknown; extensionId?: unknown };
      attempts++;
      if (submitted.code !== code || submitted.extensionId !== extensionId || attempts > 5) {
        res.writeHead(401, headers); res.end('{}');
        if (attempts >= 5) finish(new Error('Pairing attempt limit reached'));
        return;
      }
      const secretHex = randomBytes(32).toString('hex');
      atomicJson(join(directory, 'pairing.json'), { extensionId, secretHex, pairedAt: new Date().toISOString() });
      const body = JSON.stringify({ version: 1, extensionId, secretHex });
      res.writeHead(200, { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body, () => finish());
    } catch {
      res.writeHead(400, headers); res.end('{}');
    }
  })(); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(EXTENSION_PORT, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const timer = setTimeout(() => finish(new Error('Pairing code expired')), 300000);
  process.stdout.write(`Automatic Collector pairing code: ${code}. Enter it in the extension options within five minutes.\n`);
  try { await done; process.stdout.write('Automatic Collector paired in this local data directory.\n'); }
  finally { clearTimeout(timer); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

async function main(): Promise<void> {
  const parsed = parseArgs({ allowPositionals: true, strict: true, options: {
    help: { type: 'boolean' }, config: { type: 'string' }, data: { type: 'string' }, mode: { type: 'string' }, collector: { type: 'string' },
    purpose: { type: 'string' }, rounds: { type: 'string' }, 'accelerated-start-in-minutes': { type: 'string' },
    'supplement-campaign': { type: 'string' }, round: { type: 'string' }, store: { type: 'string' },
    product: { type: 'string' }, identity: { type: 'string' }, extra: { type: 'string' }, note: { type: 'string' },
    'account-ref': { type: 'string' }, 'profile-ref': { type: 'string' }, 'session-epoch': { type: 'string' },
  } });
  const command = parsed.positionals[0] ?? 'help';
  if (command === 'help' || parsed.values.help) { process.stdout.write(HELP); return; }
  if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('Use Node.js 24 LTS for this project');
  if (!['probe', 'scan', 'login', 'watch', 'report', 'audit', 'pair-extension'].includes(command)) throw new Error(`Unknown command: ${command}`);
  if (parsed.values['accelerated-start-in-minutes'] !== undefined || parsed.values['supplement-campaign'] !== undefined) {
    throw new Error('Historical acceleration options are disabled for the current candidate; record a new scoped decision before using an accelerated campaign');
  }
  const configPath = resolve(parsed.values.config ?? (existsSync('config.local.json') ? 'config.local.json' : 'config.example.json'));
  const config = loadConfig(configPath);
  const configuredDailySchedule = [...config.scheduleHours].sort((a, b) => a - b).map(hour => `${String(hour).padStart(2, '0')}:00`).join('/');
  const sessionLineage = sessionLineageSchema.parse({
    accountRef: parsed.values['account-ref'] ?? DEFAULT_SESSION_LINEAGE.accountRef,
    profileRef: parsed.values['profile-ref'] ?? DEFAULT_SESSION_LINEAGE.profileRef,
    sessionEpoch: parsed.values['session-epoch'] ?? DEFAULT_SESSION_LINEAGE.sessionEpoch,
  });
  const dataDir = resolve(parsed.values.data ?? 'data/poc');
  const route: CollectorRoute = parsed.values.collector === 'extension' ? 'extension-loopback-v1'
    : parsed.values.collector === undefined || parsed.values.collector === 'playwright' ? 'playwright-v1'
      : (() => { throw new Error('--collector must be playwright or extension'); })();
  const mode = modeSchema.parse(parsed.values.mode ?? (route === 'extension-loopback-v1' ? 'foreground' : 'headless'));
  if (route === 'extension-loopback-v1' && mode !== 'foreground') throw new Error('Extension collector requires --mode foreground');
  mkdirSync(dataDir, { recursive: true });
  const writeReport = () => {
    const report = coverageReport(loadRounds(dataDir), loadAudits(dataDir), config, mode, route);
    const directory = join(dataDir, 'reports');
    mkdirSync(directory, { recursive: true });
    const filename = route === 'extension-loopback-v1' ? `${mode}-extension` : mode;
    atomicJson(join(directory, `${filename}.json`), report);
    writeFileSync(join(directory, `${filename}.md`), markdownReport(report));
    process.stdout.write(markdownReport(report));
    return report;
  };
  if (command === 'report') { writeReport(); return; }
  const release = acquireLock(dataDir, '.host-owner.json');
  try {
    if (command === 'pair-extension') { await pairExtension(dataDir); return; }
    if (command === 'login') {
      if (route !== 'playwright-v1') throw new Error('Manual login command uses the dedicated Playwright profile');
      const profile = await openProfile(config, 'foreground', join(dataDir, 'profile'));
      try {
        const page = profile.context.pages()[0] ?? await profile.context.newPage();
        await page.goto(config.stores[0]!.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        process.stdout.write('Dedicated profile opened. Log in manually, then CLOSE THIS BROWSER WINDOW. Run a probe afterward to verify the session.\n');
        await new Promise<void>(resolveClose => profile.context.once('close', () => resolveClose()));
      } finally { await profile.close(); }
      return;
    }
    if (command === 'audit') {
      const { round, store, product, identity, extra, note } = parsed.values;
      if (!round || !store || !product || !note || !['pass', 'fail'].includes(identity ?? '') || !['pass', 'fail'].includes(extra ?? '')) throw new Error('Audit needs --round --store --product --identity pass|fail --extra pass|fail --note');
      const record = loadRounds(dataDir).find(r => r.manifest.roundId === round);
      if (!record || record.corrupt) throw new Error('Valid round evidence not found');
      const observation = storeObservations(record, store).find(o => `${o.shopId}:${o.itemId}` === product);
      if (!observation) throw new Error('Product not found in this round/store');
      const audit = auditSchema.parse({ roundId: round, storeKey: store, productKey: product, observationHash: hashJson(observation), identityMatches: identity === 'pass', extraCommMatches: extra === 'pass', note, at: new Date().toISOString() });
      appendDurable(join(dataDir, 'audits.jsonl'), audit);
      process.stdout.write('Evidence audit recorded.\n'); writeReport(); return;
    }
    if (command === 'watch') {
      const count = Number(parsed.values.rounds ?? 4);
      if (!Number.isSafeInteger(count) || count < 1 || count > 100) throw new Error('--rounds must be an integer from 1 to 100');
      const acceleratedStart = parsed.values['accelerated-start-in-minutes'];
      const supplementCampaign = parsed.values['supplement-campaign'];
      if (supplementCampaign !== undefined) {
        if (count !== 4 || acceleratedStart !== '1' || route !== 'extension-loopback-v1' || mode !== 'foreground') {
          throw new Error('Supplement requires extension foreground, --rounds 4 and one-minute startup');
        }
        const prior = loadRounds(dataDir).filter(r => r.manifest.accelerated?.campaignId === supplementCampaign
          && r.manifest.purpose === 'normal' && r.manifest.configHash === hashConfig(config)
          && manifestRoute(r.manifest) === route && r.manifest.mode === mode);
        if (prior.length < 4 || prior.length > 8 || prior.some(r => r.manifest.schemaVersion !== 2
          || r.manifest.adapterVersion !== 'shopee-v2-poc-4-react-dates')) throw new Error('Supplement needs the original four adapter-v4 rounds and at most four failed supplements');
        const nextOrdinal = prior.length + 1;
        const ordered = Array.from({ length: prior.length }, (_, index) => prior.filter(r => r.manifest.accelerated?.ordinal === index + 1));
        if (ordered.some(group => group.length !== 1)
          || ordered.slice(0, 3).some(group => !group[0]!.complete || group[0]!.corrupt)
          || ordered[3]![0]!.complete || ordered[3]![0]!.corrupt
          || ordered.slice(0, 4).some(group => group[0]!.manifest.accelerated?.replacementFor !== undefined)
          || (nextOrdinal >= 6 && (ordered[4]![0]!.complete || ordered[4]![0]!.corrupt
            || ordered[4]![0]!.manifest.accelerated?.replacementFor !== 4))
          || (nextOrdinal >= 7 && (ordered[5]![0]!.complete || ordered[5]![0]!.corrupt
            || ordered[5]![0]!.manifest.accelerated?.replacementFor !== 4
            || ordered[5]![0]!.manifest.accelerated?.retryOf !== 5))
          || (nextOrdinal >= 8 && (ordered[6]![0]!.complete || ordered[6]![0]!.corrupt
            || ordered[6]![0]!.manifest.accelerated?.replacementFor !== 4
            || ordered[6]![0]!.manifest.accelerated?.retryOf !== 6))
          || (nextOrdinal === 9 && (ordered[7]![0]!.complete || ordered[7]![0]!.corrupt
            || ordered[7]![0]!.manifest.accelerated?.replacementFor !== 4
            || ordered[7]![0]!.manifest.accelerated?.retryOf !== 7))) {
          throw new Error('Supplement needs three complete rounds and retained incomplete attempts through ordinal 8');
        }
        const lastAttemptStart = Date.parse(ordered.at(-1)![0]!.manifest.startedAt);
        const minimumAttemptGap = nextOrdinal === 9 ? 900000 : 600000;
        const firstAt = Math.max(Date.now() + 60000, lastAttemptStart + minimumAttemptGap);
        const lastComplete = Date.parse(ordered[2]![0]!.manifest.startedAt);
        const continuationWindow = nextOrdinal === 9 ? 12 * 3600000 : 4 * 3600000;
        if (firstAt - lastComplete < minimumAttemptGap || firstAt - lastComplete > continuationWindow
          || firstAt - lastAttemptStart < minimumAttemptGap) throw new Error('Supplement is outside the approved cooldown or continuation window');
        process.stdout.write(`Linked normal supplement ${supplementCampaign}-${nextOrdinal} replaces incomplete ordinal 4; first start ${new Date(firstAt).toISOString()}. Historical rounds remain unchanged.\n`);
        while (Date.now() < firstAt) await new Promise(resolveWait => setTimeout(resolveWait, Math.min(1000, firstAt - Date.now())));
        const result = await runRound(config, mode, 'normal', dataDir, route, EXTENSION_PORT,
          { campaignId: supplementCampaign, ordinal: nextOrdinal, scheduledAt: new Date(firstAt).toISOString(),
            intervalMinutes: nextOrdinal === 9 ? 15 : 10, replacementFor: 4,
            ...(nextOrdinal >= 6 ? { retryOf: (nextOrdinal - 1) as 5 | 6 | 7 | 8 } : {}),
            ...(nextOrdinal === 9 ? { storeCooldownMinutes: 5 as const } : {}) }, sessionLineage);
        writeReport();
        if (!result.complete) { process.exitCode = result.paused ? 2 : 1; return; }
        process.stdout.write(`Single normal supplement finished; restoring configured daily ${configuredDailySchedule} Asia/Bangkok watcher.\n`);
      } else if (acceleratedStart !== undefined) {
        const minutes = Number(acceleratedStart);
        if (count !== 4 || minutes !== 1 || route !== 'extension-loopback-v1') throw new Error('Accelerated campaign requires extension route, --rounds 4 and one-minute startup');
        const firstAt = Date.now() + 60000;
        const campaignId = `rapid-${new Date(firstAt).toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
        process.stdout.write(`Approved accelerated normal campaign ${campaignId}: first start ${new Date(firstAt).toISOString()}, 15-minute cooldown after each completed round and five minutes between stores. Daily config remains unchanged.\n`);
        let previousFinishedAt = 0;
        for (let ordinal = 1; ordinal <= 4; ordinal++) {
          const scheduledAt = ordinal === 1 ? firstAt : previousFinishedAt + 900000;
          while (Date.now() < scheduledAt) await new Promise(resolveWait => setTimeout(resolveWait, Math.min(1000, scheduledAt - Date.now())));
          const slot = { campaignId, ordinal, scheduledAt: new Date(scheduledAt).toISOString(),
            intervalMinutes: 15 as const, storeCooldownMinutes: 5 as const };
          const result = await runRound(config, mode, 'normal', dataDir, route, EXTENSION_PORT, slot, sessionLineage);
          writeReport();
          if (!result.complete) { process.exitCode = result.paused ? 2 : 1; return; }
          previousFinishedAt = Date.now();
        }
        process.stdout.write(`Accelerated campaign finished; restoring configured daily ${configuredDailySchedule} Asia/Bangkok watcher.\n`);
      }
      let completed = 0;
      let stopped = false;
      const stop = () => { stopped = true; };
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      try {
        while (!stopped && completed < count) {
          const slot = latestSlot(new Date(), config.scheduleHours);
          const prior = loadRounds(dataDir).filter(r => manifestRoute(r.manifest) === route && r.manifest.mode === mode
            && r.manifest.purpose === 'normal' && r.manifest.configHash === hashConfig(config) && r.manifest.slot === slot.id);
          if (prior.some(r => !r.complete || r.corrupt)) throw new Error(`Slot ${slot.id} has incomplete evidence. Resolve the session/collector and inspect it before starting a new normal run.`);
          if (!withinSlotStartWindow(new Date(), config.scheduleHours)) {
            process.stdout.write(`Current slot ${slot.id} start window has closed; waiting for ${new Date(slot.nextAt).toISOString()} without backfilling.\n`);
            while (!stopped && Date.now() < slot.nextAt) await new Promise(resolveWait => setTimeout(resolveWait, Math.min(1000, slot.nextAt - Date.now())));
            continue;
          }
          if (!prior.length) {
            const result = await runRound(config, mode, 'normal', dataDir, route, EXTENSION_PORT, undefined, sessionLineage);
            writeReport();
            if (!result.complete) { process.exitCode = result.paused ? 2 : 1; break; }
            completed++;
          }
          if (completed >= count || stopped) break;
          process.stdout.write(`Waiting for ${new Date(slot.nextAt).toISOString()} (${completed}/${count} new normal rounds). Keep this process running; missed slots coalesce.\n`);
          while (!stopped && Date.now() < slot.nextAt) await new Promise(resolveWait => setTimeout(resolveWait, Math.min(1000, slot.nextAt - Date.now())));
        }
      } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      return;
    }
    const purpose = command === 'probe' ? 'probe' : purposeSchema.parse(parsed.values.purpose ?? 'normal');
    if (purpose === 'normal') {
      if (!withinSlotStartWindow(new Date(), config.scheduleHours)) throw new Error('Normal scan must start within 30 minutes after the configured Bangkok slot; use watch to wait for the next slot.');
      const slot = latestSlot(new Date(), config.scheduleHours).id;
      const prior = loadRounds(dataDir).some(r => manifestRoute(r.manifest) === route && r.manifest.purpose === 'normal'
        && r.manifest.mode === mode && r.manifest.slot === slot && r.manifest.configHash === hashConfig(config));
      if (prior) throw new Error(`Normal slot ${slot} already has evidence. Use a probe/recovery command for troubleshooting; wait for the next real slot.`);
    }
    const result = await runRound(config, mode, purpose, dataDir, route, EXTENSION_PORT, undefined, sessionLineage);
    writeReport();
    process.stdout.write(`Saved round: ${result.directory}\n`);
    if (!result.complete) process.exitCode = result.paused ? 2 : 1;
  } finally { release(); }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
