import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configSchema } from '../contracts.js';
import { CANONICAL_SOURCE_FILES, CANDIDATE_ID, computeExtensionBuildHash, hashConfig, hashPolicy } from '../host.js';
import { openDatabase } from '../storage/database.js';
import { createRepositories } from '../storage/repositories.js';
import { runMaintenanceApi, runRuntimeHost } from './host.js';
import { manualResume, type RuntimeIdentity } from './jobs.js';
import { ownerPid, stopRequested, supervise, publishRuntimeStatus } from './supervisor.js';
import { assertNotRestoring, lockStoppedRuntime, maintenanceRequested } from './maintenance.js';
import { recoverRestore, restoreRuntime, resumeAfterRestore } from '../backup/restore.js';
import { syncFile } from '../backup/backup.js';
import { acquireLock } from '../files.js';
import { autostartCommand, autostartStatus, assertExistingDatabase, checkInstalledRuntime, installedEnvironment,
  readAutostartSettings, signedReadiness } from './autostart.js';
import { RestartLedger, watchdogBudget } from './watchdog-state.js';
/** Post-launch only: uncertain ownership stays occupied; never launch or clear here. */
export async function waitForSupervisorOwner(readOwner:()=>number|null,guardianRunning:()=>boolean,timeoutMs=15_000,intervalMs=100):Promise<number|null> {
  const end=Date.now()+timeoutMs;let unreadable:Error|undefined;
  while(Date.now()<end&&guardianRunning()){
    await new Promise(resolve=>setTimeout(resolve,intervalMs));
    if(!guardianRunning())break;
    try{const pid=readOwner();if(pid)return pid;}
    catch(error){
      const cause=error instanceof Error?error.cause:undefined,code=(cause as {code?:unknown}|undefined)?.code;
      if(!(error instanceof Error)||error.message!=='Unreadable owner lock: .runtime-supervisor-owner.json'||!(code==='ENOENT'||code===undefined&&cause instanceof SyntaxError))throw error;
      unreadable=error;
    }
  }
  if(unreadable)throw unreadable;
  return null;
}
import { launchOutsideJobSync, launchWindowsSupervisor } from './windows-process.js';

export interface RuntimeFiles { stateDir: string; configPath: string; identityPath: string }
const RUNTIME_SOURCE_FILES = [
  'src/content/production-requeue.ts','ui/src/content/ProductionRequeue.tsx',
  'src/analytics/system.ts','src/analytics/health.ts','src/analytics/exports.ts','ui/src/analytics/print-report.ts','src/analytics/storage.ts','src/analytics/storage-sampler.ts','src/analytics/storage-scope.ts','src/analytics/products.ts','src/analytics/events.ts','src/analytics/comparison.ts','src/analytics/collector-pauses.ts','src/analytics/capacity-history.ts','src/analytics/production.ts',
  'src/analytics/contracts.ts','src/analytics/overview.ts','src/analytics/service.ts','src/analytics/routes.ts','src/analytics/uploads.ts','src/analytics/worker.ts','src/analytics/lite-types.ts','src/analytics/lite.ts',
  'ui/src/analytics/analytics-model.ts','ui/src/analytics/AnalyticsPage.tsx','ui/src/analytics/TrendChart.tsx','ui/src/analytics/analytics.css',
  'scripts/affiliate/dpapi.py','src/affiliate/contracts.ts','src/affiliate/types.ts','src/affiliate/dpapi.ts','src/affiliate/database.ts','src/affiliate/client.ts','src/affiliate/sync.ts','src/affiliate/service.ts','src/affiliate/routes.ts',
  'src/core/notifications.ts','src/scout/contracts.ts','src/scout/vault.ts','src/scout/database.ts','src/scout/pool.ts','src/scout/routes.ts',
  'src/collector/affiliate-lane.ts','src/collector/storefront-lane.ts','src/collector/hybrid-engine.ts',
  'ui/src/affiliate/model.ts','ui/src/affiliate/api.ts','ui/src/affiliate/affiliate.css','ui/src/affiliate/OverviewTab.tsx','ui/src/affiliate/OrdersTab.tsx','ui/src/affiliate/ProductsTab.tsx','ui/src/affiliate/ValidationTab.tsx','ui/src/affiliate/ConnectionsTab.tsx','ui/src/affiliate/ShopeeDashboardPage.tsx',
  'src/content/daily-rollover.ts','src/content/failed-media.ts','src/content/recovery.ts','src/content/result-poll-policy.ts','src/content/daily-product-set-plan.ts','src/content/permanent-failure.ts','ui/src/terminology.ts','ui/src/content/meta-conversation-link.ts',
  'src/content/product-retirement.ts',
  'ui/src/components/RetiredProducts.tsx',
  'src/content/meta-inflight.ts',
  'src/content/no-video-result.ts',
  'src/content/product-data.ts',
  'src/content/production-drain.ts',
  'src/content/production-prompt-20261013.ts',
  'src/content/manual-hold.ts','src/content/prompt-style-config.ts','src/content/round-one-plan.ts','src/content/round-one-template.ts','src/content/thai-syllables.ts','src/content/variation-seed.ts','scripts/content/syllables.py','src/content/shopee-prompt-studio.ts','src/content/shopee-turn-templates.ts','src/content/shopee-turn-plan.ts','src/content/shopee-caption.ts',
  'ui/src/read-resources.ts',
  'ui/src/components/BackupSettings.tsx','ui/src/components/PhoneReadinessStrip.tsx','ui/src/components/WorkspaceMotion.tsx','ui/src/content/production.css','ui/src/content/ProductionWorkspace.tsx',
  'experiments/collector-extension/options.html','experiments/collector-extension/options.js','experiments/collector-extension/options.css',
  'src/core/store-workspace.ts','ui/src/components/WorkspaceChrome.tsx','ui/src/components/workspace-chrome.css','ui/src/assets/icons/account-device-160.webp','ui/src/assets/icons/issues-ai-core-160.webp','ui/src/assets/icons/settings-meta-160.webp','ui/src/components/RuntimeControlContext.tsx','ui/src/components/scan-workspace.css','ui/src/content/ProductionSettings.tsx','ui/src/content/production-policy.ts','ui/src/content/SharedPromptSettings.tsx','ui/src/content/LibrarySettings.tsx','ui/src/content/WorkDelayEditor.tsx','ui/src/content/SetupReadiness.ts','ui/src/content/android-status.ts',
  'src/content/job-index.ts','src/content/prompt-render.ts','src/android/inventory.ts',
  'src/android/gallery.ts','src/android/recovery.ts','src/content/job-summary.ts','ui/src/content/PhoneStorageSettings.tsx','ui/src/content/RecoverySettings.tsx','ui/src/components/ThemeSwitch.tsx','ui/src/components/SystemOverview.tsx','ui/src/components/system-overview.css','ui/src/components/automation-controls.css',
  'ui/public/assets/cyber-overview-v1.webp','ui/public/assets/cyber-scan-v1.webp','ui/public/assets/cyber-production-v1.webp','ui/public/assets/cyber-library-v1.webp','ui/public/assets/cyber-upload-v1.webp','ui/public/assets/cyber-empty-v1.webp','ui/public/assets/cyber-paused-v1.webp','ui/public/assets/cyber-attention-v1.webp','ui/public/assets/settings-meta-v1.webp','ui/public/assets/settings-android-v1.webp','ui/public/assets/issues-ai-core-v1.webp','ui/public/assets/account-device-v1.webp','ui/public/assets/sniper-hero.webp',
  'src/android/work-delay.ts',
  'src/android/engagement.ts','src/android/engagement-policy.ts','src/android/engagement-defaults.ts','src/android/engagement-scheduler.ts','src/android/engagement-runner.ts','src/android/post-identity.ts','ui/src/content/EngagementPage.tsx','ui/src/content/engagement.css',
  'src/stores/link-resolver.ts','src/stores/onboarding.ts','src/api/store-routes.ts',
  'ui/src/components/StoreManager.tsx','ui/src/components/CyberVisual.tsx','ui/src/components/cyber.css','ui/src/content/ProductionBoard.tsx','ui/src/content/production-board-model.ts',
  'ui/public/assets/cyber-overview-v1.png','ui/public/assets/cyber-scan-v1.png','ui/public/assets/cyber-production-v1.png','ui/public/assets/cyber-library-v1.png','ui/public/assets/cyber-upload-v1.png','ui/public/assets/cyber-empty-v1.png','ui/public/assets/cyber-paused-v1.png','ui/public/assets/cyber-attention-v1.png',
  'ui/src/content/IssuesPage.tsx','ui/src/content/IssuesWorkTable.tsx','ui/src/content/issues-model.ts','ui/src/content/issues.css','ui/public/assets/issues-ai-core-v1.png',
  'src/android/setup-diagnostics.ts','ui/src/content/SettingsShell.tsx','ui/src/content/SettingsHelp.tsx','ui/src/content/ConnectionWizards.tsx','ui/src/content/settings-model.ts','ui/src/content/settings.css','ui/public/assets/settings-android-v1.png','ui/public/assets/settings-meta-v1.png',
  'src/core/workspace-summary.ts',
  'src/core/score-policy.ts','src/core/daily-target.ts','src/core/discovery.ts','src/core/score.ts','src/core/score-types.ts','src/core/categories.ts','src/core/score-v2.ts','src/core/selection.ts','src/content/discovery.ts',
  'ui/src/components/ScorePolicyEditor.tsx','ui/src/components/ProductInsight.tsx','ui/src/components/AutomationControls.tsx','ui/src/components/StoreSettings.tsx','ui/src/components/ScoutPoolManager.tsx','ui/src/components/MarketplaceRadar.tsx',
  'src/runtime/scan-recovery.ts','ui/src/components/ScanRecovery.tsx',
  'src/core/score-service.ts','src/core/use-events.ts','src/core/shortlist.ts',
  'ui/src/Workspace.tsx','ui/src/ScanPage.tsx','ui/src/workspace-model.ts','ui/src/workspace.css',
  'ui/src/components/ProductList.tsx','src/content/library-workspace.ts', 'src/content/production-recovery.ts','src/content/production-status.ts','src/content/workspace-reset.ts','ui/src/content/ProductionRecoverySettings.tsx','ui/src/content/production-model.ts', 'src/content/production-queue.ts', 'src/content/production-workspace.ts', 'src/content/production-retry.ts', 'src/content/meta-broker.ts', 'scripts/content/meta_broker.py','ui/src/content/LibraryUploads.tsx', 'ui/src/content/ProductionQueueSettings.tsx', 'ui/src/content/ProductionJobDetail.tsx','ui/src/content/LibraryUploadDetail.tsx','ui/src/content/library-uploads.css','ui/public/assets/sniper-hero.png','ui/index.html',
  'src/android/adb.ts','src/android/inspection.ts','src/android/contracts.ts','src/android/queue.ts',
  'src/android/coordinator.ts','src/android/appium.ts','src/android/accounts.ts','src/android/screen.ts',
  'src/android/publisher.ts','src/android/compose.ts','src/android/handoff.ts','src/android/transport.ts',
  'src/android/management.ts','src/android/routes.ts','src/android/notifications.ts',
  'src/content/lifecycle.ts','src/content/library-clear.ts','src/content/library-retention.ts','ui/src/content/ComputerStorageSettings.tsx',
  'ui/src/content/ChannelProfile.tsx','ui/src/content/DeviceChannels.tsx','ui/src/content/SystemSettings.tsx','ui/src/content/StudioOverview.tsx',
  'ui/src/content/DeviceAccountList.tsx','ui/src/content/AccountOnboarding.tsx','ui/src/content/device-account-model.ts','ui/src/content/devices.css','ui/public/assets/account-device-v1.png',
  'experiments/collector-extension/window-lifecycle.js',
  'src/runtime/autostart.ts', 'src/runtime/watchdog-state.ts', 'src/runtime/windows-process.ts',
  'src/runtime/dashboard.ts', 'ui/vite.config.ts', 'ui/src/App.tsx', 'ui/src/api.ts', 'ui/src/styles.css',
  'src/core/selection-service.ts',
  'scripts/windows/autostart.ps1', 'scripts/windows/runtime-native.ps1',
  'src/backup/backup.ts', 'src/backup/manifest.ts',
  'src/backup/restore.ts', 'src/runtime/maintenance.ts',
  'src/runtime/diagnostics.ts',
  'src/api/contracts.ts', 'src/api/routes.ts', 'src/api/security.ts', 'src/api/server.ts',
  'src/runtime/collector-worker.ts', 'src/runtime/host.ts', 'src/runtime/ingestion.ts',
  'src/runtime/jobs.ts', 'src/runtime/launcher.ts', 'src/runtime/scheduler.ts',
  'src/runtime/supervisor.ts', 'src/runtime/worker-protocol.ts',
  'src/storage/database.ts', 'src/storage/migrations.ts', 'src/storage/repositories.ts',
  'src/content/library.ts','ui/src/content/ClipReview.tsx','src/content/contracts.ts','src/content/database.ts','src/content/compact-db.ts','src/content/prompts.ts','src/content/service.ts','src/content/routes.ts','src/content/coordinator.ts','src/content/media.ts','src/content/delivery.ts','scripts/content/meta_worker.py',
  'src/content/creative-config.ts','src/content/creative-plan.ts','src/content/creative-validation.ts','src/content/compiler.ts','src/content/social.ts','src/content/connection.ts',
  'src/content/grounding.ts','src/content/meta-planner.ts','src/content/meta-runner.ts','src/content/copy-review.ts',
  'src/content/daily.ts','src/content/direct.ts','src/content/prompt-presets.ts','src/content/publication.ts','ui/src/content/studio.css',
  'src/content/prompt-templates.ts','src/content/prompt-bundle.ts','src/content/account-quarantine.ts','src/content/account-limit.ts','scripts/content/reset-studio.ps1',
  'ui/src/content/PromptTemplatesEditor.tsx','ui/src/content/PromptBundleEditor.tsx',
  'ui/src/content/api.ts','ui/src/content/JobInspector.tsx','ui/src/content/StudioPrimitives.tsx','ui/src/content/ContentStudio.tsx','ui/src/content/CreativeControls.tsx','ui/src/content/content.css',
  'src/storage/schema.ts', 'package.json', 'package-lock.json', 'tsconfig.json',
];
export function apiOptionsFromEnvironment(env: NodeJS.ProcessEnv): { token: string; port: number; allowedOrigins: string[] } {
  const token = env.V2_API_TOKEN;
  if (!token || token.length < 32) throw new Error('Missing or short V2_API_TOKEN');
  const port = env.V2_API_PORT === undefined ? 17644 : Number(env.V2_API_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid V2_API_PORT');
  const rawOrigins = env.V2_UI_ORIGIN === undefined ? ['http://127.0.0.1:5173', 'http://localhost:5173'] : [env.V2_UI_ORIGIN];
  const configuredOrigins = rawOrigins.map(value => {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('Invalid V2_UI_ORIGIN'); }
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || value !== url.origin) throw new Error('V2_UI_ORIGIN must be an HTTP loopback origin');
    return url.origin;
  });
  return { token, port, allowedOrigins: [...new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...configuredOrigins])] };
}
export function computeRuntimeSourceHash(rootDir = process.cwd()): string {
  const files = [...new Set([...CANONICAL_SOURCE_FILES, ...RUNTIME_SOURCE_FILES])].sort();
  const lines = files.map(file => {
    const full = join(rootDir, file);
    if (!existsSync(full)) throw new Error(`Runtime source file missing: ${file}`);
    return `${file}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
  });
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}
export function verifyRuntimeIdentity(identity: RuntimeIdentity, rootDir = process.cwd()): void {
  if (identity.candidateId !== CANDIDATE_ID || identity.policyHash !== hashPolicy()
    || identity.sourceHash !== computeRuntimeSourceHash(rootDir)
    || identity.buildHash !== computeExtensionBuildHash(join(rootDir, 'dist/collector-extension')))
    throw new Error('Runtime source, policy or extension build identity mismatch');
}
function files(args: string[]): RuntimeFiles {
  if (args.length !== 3) throw new Error('Expected state-dir config-json identity-json');
  return { stateDir: resolve(args[0]!), configPath: resolve(args[1]!), identityPath: resolve(args[2]!) };
}
export function loadRuntime(files: RuntimeFiles) {
  const config = configSchema.parse(JSON.parse(readFileSync(files.configPath, 'utf8')) as unknown);
  const identity = JSON.parse(readFileSync(files.identityPath, 'utf8')) as RuntimeIdentity;
  if (config.scheduleHours.length !== 1 || config.scheduleHours[0] !== 0) throw new Error('Runtime schedule must be 00:00 Asia/Bangkok');
  if (identity.configHash !== hashConfig(config)) throw new Error('Runtime config hash mismatch');
  for (const key of ['candidateId', 'sourceHash', 'buildHash', 'policyHash', 'accountRef', 'profileRef', 'sessionEpoch'] as const)
    if (typeof identity[key] !== 'string' || !identity[key]) throw new Error(`Missing runtime identity: ${key}`);
  verifyRuntimeIdentity(identity);
  return { config, identity };
}
function stopPath(stateDir: string): string { return join(stateDir, '.runtime-stop'); }
function restoreRequestPath(stateDir: string): string { return join(stateDir, '.runtime-restore-request.json'); }
function claimedRestoreRequestPath(stateDir: string): string { return join(stateDir, '.runtime-restore-request.claimed.json'); }

export async function runtimeCommand(args: string[]): Promise<string> {
  const [command, ...rest] = args;
  if (command === 'autostart') return autostartCommand(rest);
  if (command === 'serve-autostart') {
    if (rest.length !== 1) throw new Error('Expected autostart state-dir');
    const stateDir = resolve(rest[0]!);
    const paused = (reason: string) => {
      publishRuntimeStatus(stateDir, { version: 1, supervisorPid: process.pid,
        supervisorHeartbeatAt: new Date().toISOString(), hostPid: null, hostHeartbeatAt: null, state: 'paused', pauseReason: reason });
      return JSON.stringify({ state: 'paused', reason });
    };
    // Automatic start never enters the manual path that clears the stop marker.
    if (stopRequested(stateDir)) return paused('intentional-stop-maintenance-or-restore');
    if (watchdogBudget(stateDir).reason) return paused(watchdogBudget(stateDir).reason!);
    let release: (() => void) | undefined;
    try {
      try { release = acquireLock(stateDir, '.runtime-start-owner.json'); }
      catch { return 'Another startup is acquiring ownership; no new instance'; }
      if (ownerPid(stateDir, '.runtime-supervisor-owner.json') || ownerPid(stateDir, '.runtime-host-owner.json')
        || ownerPid(stateDir, '.runtime-worker-owner.json')) return 'Existing runtime owner; no new instance';
      if (stopRequested(stateDir)) return paused('intentional-stop-maintenance-or-restore');
      const settings = readAutostartSettings(stateDir);
      await checkInstalledRuntime(settings);
      Object.assign(process.env, await installedEnvironment(settings));
      process.env.V2_REQUIRE_PREPARED_DB = '1';
      await supervise({ stateDir, hostPath: settings.entryPath,
        hostArgs: ['serve-host', stateDir, settings.configPath, settings.identityPath],
        beforeHost: async () => { await checkInstalledRuntime(settings); await signedReadiness(settings, process.env); } });
      return 'Autostart supervisor stopped';
    } catch {
      // Fail closed, retaining a durable reason until an explicit checked Start.
      const reason = watchdogBudget(stateDir).reason;
      if (reason) return paused(reason);
      try { new RestartLedger(stateDir).finish('autostart-readiness-required'); } catch { /* Keep malformed original evidence. */ }
      return paused('autostart-readiness-required');
    } finally { release?.(); }
  }
  if (!command) throw new Error('Expected start, stop, status, resume, maintenance, serve-supervisor or serve-host');
  if (command === 'restore') {
    if (rest.length !== 2) throw new Error('Expected state-dir backup-id');
    return JSON.stringify(await restoreRuntime(resolve(rest[0]!), rest[1]!));
  }
  if (command === 'restore-request') {
    if (rest.length !== 2) throw new Error('Expected state-dir backup-id');
    const stateDir = resolve(rest[0]!); const backupId = rest[1]!;
    const request = restoreRequestPath(stateDir); const claimed = claimedRestoreRequestPath(stateDir);
    const releaseHelper = acquireLock(stateDir, '.runtime-restore-helper-owner.json');
    try {
      if (!existsSync(request)) throw new Error('Pending restore request was cancelled or is missing');
      const value = JSON.parse(readFileSync(request, 'utf8')) as { backupId?: unknown };
      if (value.backupId !== backupId) throw new Error('Pending restore backup identity mismatch');
      if (existsSync(claimed)) throw new Error('Restore helper already claimed the request');
      renameSync(request, claimed);
      try {
        syncFile(claimed);
        return JSON.stringify(await restoreRuntime(stateDir, backupId));
      } catch (error) {
        if (existsSync(claimed) && !maintenanceRequested(stateDir) && !existsSync(request)) {
          renameSync(claimed, request); syncFile(request);
        }
        throw error;
      }
    } finally { releaseHelper(); }
  }
  if (command === 'restore-recover') {
    if (rest.length !== 1) throw new Error('Expected state-dir');
    await recoverRestore(rest[0]!); return 'Rolled back; manual restore-resume required';
  }
  if (command === 'restore-cancel') {
    if (rest.length !== 3) throw new Error('Expected state-dir backup-id confirmation-backup-id');
    const [stateDirArg, backupId, confirmation] = rest;
    if (!backupId || backupId !== confirmation || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(backupId))
      throw new Error('Restore cancellation requires the exact backup UUID twice');
    const stateDir = resolve(stateDirArg!); assertNotRestoring(stateDir);
    const requestPath = restoreRequestPath(stateDir);
    if (existsSync(claimedRestoreRequestPath(stateDir))) throw new Error('Restore helper has claimed this request; wait for its result');
    if (!existsSync(requestPath)) throw new Error('No pending restore request');
    const request = JSON.parse(readFileSync(requestPath, 'utf8')) as { backupId?: unknown };
    if (request.backupId !== backupId) throw new Error('Pending restore backup identity mismatch');
    const release = lockStoppedRuntime(stateDir);
    try { assertNotRestoring(stateDir); unlinkSync(requestPath); }
    finally { release(); }
    return 'Pending pre-maintenance restore cancelled; explicitly start Host';
  }
  if (command === 'restore-claim-recover') {
    if (rest.length !== 3) throw new Error('Expected state-dir backup-id confirmation-backup-id');
    const [stateDirArg, backupId, confirmation] = rest;
    if (!backupId || backupId !== confirmation || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(backupId))
      throw new Error('Claim recovery requires the exact backup UUID twice');
    const stateDir = resolve(stateDirArg!); assertNotRestoring(stateDir);
    const claimed = claimedRestoreRequestPath(stateDir); const request = restoreRequestPath(stateDir);
    if (!existsSync(claimed) || existsSync(request)) throw new Error('No isolated claimed restore request to recover');
    const releaseHelper = acquireLock(stateDir, '.runtime-restore-helper-owner.json');
    try {
      const releaseRuntime = lockStoppedRuntime(stateDir);
      try {
        assertNotRestoring(stateDir);
        const value = JSON.parse(readFileSync(claimed, 'utf8')) as { backupId?: unknown };
        if (value.backupId !== backupId) throw new Error('Claimed restore backup identity mismatch');
        renameSync(claimed, request); syncFile(request);
      } finally { releaseRuntime(); }
    } finally { releaseHelper(); }
    return 'Stale pre-maintenance restore claim returned to pending; retry restore or cancel explicitly';
  }
  if (command === 'restore-resume') {
    if (rest.length !== 1 && rest.length !== 5) throw new Error('Expected state-dir [round-id checked-epoch checked-account checked-profile]');
    const [stateDir, roundId, sessionEpoch, accountRef, profileRef] = rest;
    await resumeAfterRestore(stateDir!, roundId ? { roundId, sessionEpoch: sessionEpoch!, accountRef: accountRef!, profileRef: profileRef! } : undefined);
    const resolvedStateDir = resolve(stateDir!);
    for (const requestPath of [restoreRequestPath(resolvedStateDir), claimedRestoreRequestPath(resolvedStateDir)])
      if (existsSync(requestPath)) unlinkSync(requestPath);
    return 'Restore validated and manual Resume recorded; explicitly start Host';
  }
  if (command === 'status') {
    if (rest.length !== 1 || !rest[0]) throw new Error('Expected exactly one state-dir for status');
    const stateDir = resolve(rest[0]);
    return JSON.stringify({ supervisorPid: ownerPid(stateDir, '.runtime-supervisor-owner.json'),
      hostPid: ownerPid(stateDir, '.runtime-host-owner.json'), stopped: stopRequested(stateDir), maintenance: maintenanceRequested(stateDir),
      pendingRestore: existsSync(restoreRequestPath(stateDir)), restoreClaimed: existsSync(claimedRestoreRequestPath(stateDir)),
      autostart: await autostartStatus(stateDir) });
  }
  if (command === 'stop') {
    if (rest.length !== 1 || !rest[0]) throw new Error('Expected exactly one state-dir for stop');
    const stateDir = resolve(rest[0]);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(stopPath(stateDir), `${new Date().toISOString()}\n`, { flag: 'w' });
    return 'Stop requested';
  }
  if (command === 'resume') {
    const [stateDirArg, roundId, epoch, account, profile] = rest;
    if (!stateDirArg || !roundId || !epoch || !account || !profile) throw new Error('Expected state-dir round-id checked-epoch checked-account checked-profile');
    const stateDir = resolve(stateDirArg);
    assertNotRestoring(stateDir);
    if (ownerPid(stateDir, '.runtime-host-owner.json') || ownerPid(stateDir, '.runtime-supervisor-owner.json'))
      throw new Error('Stop Host before manual Resume');
    const dbPath = join(stateDir, 'runtime.sqlite');
    if (!existsSync(dbPath)) throw new Error('Runtime database missing');
    const release = lockStoppedRuntime(stateDir);
    try {
      assertNotRestoring(stateDir);
      const db = openDatabase(dbPath);
      try { manualResume(db, createRepositories(db), roundId, epoch, account, profile); }
      finally { db.close(); }
    } finally { release(); }
    return 'Manual Resume recorded; explicitly start Host';
  }
  const paths = files(rest);
  assertNotRestoring(paths.stateDir);
  if (command === 'start' && (existsSync(restoreRequestPath(paths.stateDir)) || existsSync(claimedRestoreRequestPath(paths.stateDir))))
    throw new Error('Pending restore request must be completed and restore-resume run before start');
  const { config, identity } = loadRuntime(paths);
  if (command === 'maintenance') {
    if (ownerPid(paths.stateDir, '.runtime-supervisor-owner.json') || ownerPid(paths.stateDir, '.runtime-host-owner.json'))
      throw new Error('Stop Host and supervisor before maintenance API');
    if (existsSync(stopPath(paths.stateDir))) unlinkSync(stopPath(paths.stateDir));
    const api = apiOptionsFromEnvironment(process.env);
    let stopping = false;
    process.on('SIGTERM', () => { stopping = true; });
    process.on('SIGINT', () => { stopping = true; });
    await runMaintenanceApi({ stateDir: paths.stateDir, databasePath: join(paths.stateDir, 'runtime.sqlite'), config, identity, api,
      ...(existsSync(join(paths.stateDir, 'autostart.local.json')) ? { contentRoot: resolve(process.env.V2_CONTENT_ROOT ?? 'C:/Data/ShopeeSniper'), dashboard: { root: resolve('ui/dist'), port: 5173 } } : {}) },
      () => stopping || stopRequested(paths.stateDir));
    return 'Runtime maintenance API stopped';
  }
  if (command === 'start') {
    mkdirSync(paths.stateDir, { recursive: true });
    if (ownerPid(paths.stateDir, '.runtime-supervisor-owner.json') || ownerPid(paths.stateDir, '.runtime-host-owner.json'))
      throw new Error('Runtime supervisor or Host already active');
    const release = acquireLock(paths.stateDir, '.runtime-start-owner.json');
    try {
      assertNotRestoring(paths.stateDir);
      if (stopRequested(paths.stateDir) && (existsSync(restoreRequestPath(paths.stateDir)) || existsSync(claimedRestoreRequestPath(paths.stateDir))))
        throw new Error('Pending restore request must be completed before start');
      if (ownerPid(paths.stateDir, '.runtime-supervisor-owner.json') || ownerPid(paths.stateDir, '.runtime-host-owner.json')
        || ownerPid(paths.stateDir, '.runtime-worker-owner.json')) throw new Error('Runtime already active');
      if (existsSync(join(paths.stateDir, 'autostart.local.json'))) {
        const settings = readAutostartSettings(paths.stateDir);
        if (settings.configPath !== paths.configPath || settings.identityPath !== paths.identityPath) throw new Error('Installed path mismatch');
        await checkInstalledRuntime(settings); Object.assign(process.env, await installedEnvironment(settings));
        process.env.V2_REQUIRE_PREPARED_DB = '1';
      }
      if (!process.env.V2_EXTENSION_ID || !process.env.V2_EXTENSION_SECRET_HEX
        || !process.env.V2_PROFILE_OWNER_DIR || !process.env.V2_POC_DATA_DIR) throw new Error('Missing extension/profile ownership environment');
      apiOptionsFromEnvironment(process.env);
      if (existsSync(join(paths.stateDir, 'autostart.local.json'))) assertExistingDatabase(paths.stateDir);
      new RestartLedger(paths.stateDir).resetAfterCheckedStart();
      if (existsSync(stopPath(paths.stateDir))) unlinkSync(stopPath(paths.stateDir));
      if (process.platform !== 'win32') throw new Error('Managed runtime start requires Windows');
      const entry = resolve(import.meta.dirname, 'launcher.js');
      const guardian = launchWindowsSupervisor(process.execPath, [entry, 'serve-supervisor', ...rest.map(p => resolve(p))], paths.stateDir);
      const pid = await waitForSupervisorOwner(()=>ownerPid(paths.stateDir, '.runtime-supervisor-owner.json'),()=>guardian.exitCode===null);
      if (!pid) throw new Error('Managed supervisor did not acquire ownership; run doctor');
      return `Runtime supervisor launched PID ${pid}`;
    } finally { release(); }
  }
  if (command === 'serve-supervisor') {
    const settings = existsSync(join(paths.stateDir, 'autostart.local.json')) ? readAutostartSettings(paths.stateDir) : undefined;
    await supervise({ stateDir: paths.stateDir, hostPath: process.argv[1]!, hostArgs: ['serve-host', ...rest],
      ...(settings ? { beforeHost: async () => { await checkInstalledRuntime(settings); await signedReadiness(settings, process.env); } } : {}) });
    return 'Runtime supervisor stopped';
  }
  if (command === 'serve-host') {
    const extensionId = process.env.V2_EXTENSION_ID;
    const secretHex = process.env.V2_EXTENSION_SECRET_HEX;
    const profileOwnerDir = process.env.V2_PROFILE_OWNER_DIR;
    const legacyDataDir = process.env.V2_POC_DATA_DIR;
    if (!extensionId || !secretHex || !profileOwnerDir || !legacyDataDir)
      throw new Error('Missing extension/profile ownership environment');
    const api = apiOptionsFromEnvironment(process.env);
    let stopping = false;
    const stop = () => { stopping = true; };
    const stopMessage = (raw: unknown) => { if ((raw as { type?: unknown } | null)?.type === 'runtime-stop') stopping = true; };
    process.on('SIGTERM', stop); process.on('SIGINT', stop); process.on('message', stopMessage);
    try { await runRuntimeHost({ stateDir: paths.stateDir, databasePath: join(paths.stateDir, 'runtime.sqlite'),
      config, identity, extensionId, secretHex, profileOwnerDir, legacyDataDir, api,
      requirePreparedDatabase: process.env.V2_REQUIRE_PREPARED_DB === '1',
      ...(existsSync(join(paths.stateDir, 'autostart.local.json')) ? { contentRoot: resolve(process.env.V2_CONTENT_ROOT ?? 'C:/Data/ShopeeSniper'), dashboard: { root: resolve('ui/dist'), port: 5173 } } : {}),
      // Restore helper starts before this Host exits, then waits for all owner
      // locks to drain. The durable stop/request markers prevent relaunch races.
      launchRestore: backupId => {
        launchOutsideJobSync(process.execPath, [process.argv[1]!, 'restore-request', paths.stateDir, backupId]);
      } },
      () => stopping || stopRequested(paths.stateDir)); }
    finally {
      process.off('SIGTERM', stop); process.off('SIGINT', stop); process.off('message', stopMessage);
      // Adding a message handler refs fork IPC. Release it after Host/Worker
      // teardown so graceful Stop cannot consume the restore helper's wait.
      if (process.connected) process.disconnect();
    }
    return 'Runtime Host stopped';
  }
  throw new Error(`Unknown runtime command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void runtimeCommand(process.argv.slice(2)).then(output => { process.stdout.write(`${output}\n`); },
    error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
