import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { acquireLock, atomicJson } from '../files.js';
import { ExtensionTransport, ExtensionHandshakeTimeout } from '../extension-transport.js';
import { openDatabase, schemaVersion, verifyIntegrity } from '../storage/database.js';
import { createRepositories } from '../storage/repositories.js';
import { SCHEMA_VERSION } from '../storage/schema.js';
import { ownerPid, stopRequested } from './supervisor.js';
import { acknowledgeRefreshedRoundSource } from './scan-recovery.js';
import { RestartLedger, watchdogBudget } from './watchdog-state.js';
import { writeExclusiveJson } from '../backup/backup.js';
import { windowsRpc, nativeGuardianPath, launchOutsideJob } from './windows-process.js';
import type { RuntimeFiles } from './launcher.js';

const settingsSchema = z.object({ version: z.literal(1), installationId: z.string().uuid(), taskName: z.string().regex(/^ShopeeSniperV2-[0-9a-f]{12}$/),
  userSid: z.string().regex(/^S-1-/), rootDir: z.string(), nodePath: z.string(), entryPath: z.string(), stateDir: z.string(),
  configPath: z.string(), identityPath: z.string(), secretPath: z.string(), chromePath: z.string(), chromeDataDir: z.string(),
  chromeProfile: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9 _.-]+$/).refine(v => v !== '.' && v !== '..'), extensionId: z.string().regex(/^[a-p]{32}$/),
  sourceHash: z.string().length(64), runtimeBuildHash: z.string().length(64) }).strict();
export type AutostartSettings = z.infer<typeof settingsSchema>;
interface TaskStatus { exists: boolean; enabled: boolean; state: string | number; executionTimeLimit?: string; multipleInstances?: number; logonType?: number; xml?: string }
const settingPath = (dir: string) => join(dir, 'autostart.local.json');
export function readAutostartSettings(dir: string): AutostartSettings {
  try { return settingsSchema.parse(JSON.parse(readFileSync(settingPath(dir), 'utf8'))); }
  catch { throw new Error('Autostart installation missing or invalid; run install/doctor'); }
}
export function computeRuntimeBuildHash(root = process.cwd()): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = dir + '/' + entry.name;
      if (entry.isSymbolicLink()) throw new Error('Linked runtime build rejected');
      if (entry.isDirectory()) walk(path); else files.push(path);
    }
  };
  walk('dist/src');
  walk('ui/dist');
  files.push('dist/windows/runtime-guardian.exe');
  return createHash('sha256').update(files.sort().map(p => p + ':' + createHash('sha256').update(readFileSync(join(root, p))).digest('hex')).join('\n')).digest('hex');
}
export function assertExistingDatabase(dir: string): void {
  const path = join(dir, 'runtime.sqlite');
  if (!existsSync(path)) throw new Error('Runtime database missing; refusing automatic creation');
  const db = openDatabase(path, { readonly: true });
  try { if (schemaVersion(db) !== SCHEMA_VERSION) throw new Error('Runtime schema not prepared'); verifyIntegrity(db); }
  finally { db.close(); }
}
export function assertProfileMapping(settings: Pick<AutostartSettings, 'chromeDataDir' | 'extensionId' | 'rootDir'> & { chromeProfile?: string }): void {
  const profile = settings.chromeProfile ?? 'Profile 2';
  const prefsPath = join(settings.chromeDataDir, profile, 'Secure Preferences');
  let installedPath: unknown;
  try {
    const preferences = JSON.parse(readFileSync(prefsPath, 'utf8')) as { extensions?: { settings?: Record<string, { path?: unknown }> } };
    installedPath = preferences.extensions?.settings?.[settings.extensionId]?.path;
  } catch { throw new Error(`Chrome ${profile} mapping unavailable`); }
  if (typeof installedPath !== 'string' || realpathSync(resolve(installedPath)).toLowerCase()
    !== realpathSync(join(settings.rootDir, 'dist/collector-extension')).toLowerCase())
    throw new Error(`Chrome ${profile} extension mapping mismatch`);
}
export async function checkInstalledRuntime(settings: AutostartSettings): Promise<void> {
  const { loadRuntime } = await import('./launcher.js');
  if (resolve(process.cwd()) !== settings.rootDir || resolve(process.execPath) !== settings.nodePath) throw new Error('Installed runtime path mismatch');
  const principal = await windowsRpc<{ sid: string }>('autostart', { action: 'principal' });
  if (principal.sid !== settings.userSid) throw new Error('Installed Windows account mismatch');
  const { identity } = loadRuntime(settings);
  if (identity.sourceHash !== settings.sourceHash || computeRuntimeBuildHash() !== settings.runtimeBuildHash) throw new Error('Prepared runtime hash mismatch');
  assertExistingDatabase(settings.stateDir); assertProfileMapping(settings);
}
export async function installedEnvironment(settings: AutostartSettings): Promise<NodeJS.ProcessEnv> {
  const env = await windowsRpc<Record<string, string>>('autostart', { action: 'unseal', path: settings.secretPath });
  return validateEnvironment(env);
}
const environmentKeys = ['V2_API_TOKEN', 'V2_API_PORT', 'V2_UI_ORIGIN', 'V2_EXTENSION_ID', 'V2_EXTENSION_SECRET_HEX', 'V2_PROFILE_OWNER_DIR', 'V2_POC_DATA_DIR', 'V2_CONTENT_ROOT'] as const;
export function validateEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const token = env.V2_API_TOKEN;
  if (!token || token.length < 32 || !/^[a-p]{32}$/.test(env.V2_EXTENSION_ID ?? '') || !/^[0-9a-f]{64}$/i.test(env.V2_EXTENSION_SECRET_HEX ?? '')
    || !env.V2_PROFILE_OWNER_DIR || !env.V2_POC_DATA_DIR) throw new Error('Prepared runtime credentials/ownership environment missing');
  if (env.V2_CONTENT_ROOT !== undefined && (!env.V2_CONTENT_ROOT.trim() || /[\r\n\0"]/.test(env.V2_CONTENT_ROOT))) {
    throw new Error('Prepared content root environment invalid');
  }
  return Object.fromEntries(environmentKeys.filter(key => env[key] !== undefined).map(key => [key, env[key]!]));
}
/** Load the prepared profile without opening or closing any user-visible tab. */
export function readinessChromeArguments(chromeDataDir: string, chromeProfile = 'Profile 2'): string[] {
  return ['--user-data-dir=' + chromeDataDir, '--profile-directory=' + chromeProfile, '--no-startup-window'];
}
/** Called only while the Host holds the existing exclusive Collector profile lock. */
export async function waitForCollectorProfile(transport: Pick<ExtensionTransport,
  'waitForHandshake' | 'handshake' | 'handshakeRejection' | 'extensionId'>, stateDir: string,
  services: {
    readSettings?: typeof readAutostartSettings;
    checkMapping?: typeof assertProfileMapping;
    launch?: typeof launchOutsideJob;
  } = {}) {
  try { return await transport.waitForHandshake(5_000); }
  catch (error) { if (!(error instanceof ExtensionHandshakeTimeout)) throw error; }
  // An authenticated wrong build is a manual setup issue, not a closed browser.
  if (transport.handshakeRejection) throw new Error(transport.handshakeRejection);
  const settings = (services.readSettings ?? readAutostartSettings)(stateDir);
  if (settings.extensionId !== transport.extensionId || resolve(settings.stateDir) !== resolve(stateDir))
    throw new Error('Collector Chrome installation identity mismatch');
  (services.checkMapping ?? assertProfileMapping)(settings);
  if (transport.handshake) return transport.handshake;
  await (services.launch ?? launchOutsideJob)(settings.chromePath, readinessChromeArguments(settings.chromeDataDir, settings.chromeProfile));
  // One launch per attempt; no profile repair, alternate profile or launch loop.
  return transport.waitForHandshake(45_000);
}
export async function signedReadiness(settings: AutostartSettings, env: NodeJS.ProcessEnv): Promise<void> {
  const { loadRuntime, apiOptionsFromEnvironment } = await import('./launcher.js');
  apiOptionsFromEnvironment(env);
  const { identity } = loadRuntime(settings);
  const releases: (() => void)[] = [];
  let transport: ExtensionTransport | undefined;
  try {
    releases.push(acquireLock(env.V2_POC_DATA_DIR!, '.host-owner.json'));
    releases.push(acquireLock(env.V2_PROFILE_OWNER_DIR!, '.collector-owner.json'));
    transport = new ExtensionTransport(settings.extensionId, env.V2_EXTENSION_SECRET_HEX!, undefined, 70_000, 15_000, identity.buildHash, identity.candidateId);
    await transport.start();
    await launchOutsideJob(settings.chromePath, readinessChromeArguments(settings.chromeDataDir, settings.chromeProfile));
    await transport.waitForHandshake(45_000); // Keeps guardian detection + five-minute trigger recovery below eight minutes.
  } finally { await transport?.close(); releases.reverse().forEach(release => release()); }
}
async function taskOperation(settings: AutostartSettings, action: string, extra: Record<string, unknown> = {}): Promise<TaskStatus> {
  return windowsRpc('autostart', { action, taskName: settings.taskName, installationId: settings.installationId, ...extra });
}
export async function prepareAutostartInstallation(settings: AutostartSettings, environment: NodeJS.ProcessEnv): Promise<TaskStatus> {
  if (!existsSync(settingPath(settings.stateDir))) writeExclusiveJson(settingPath(settings.stateDir), settings);
  if (!existsSync(settings.secretPath)) await windowsRpc('autostart', { action: 'seal', path: settings.secretPath, environment });
  let task = await taskOperation(settings, 'status');
  if (!task.exists) task = await taskOperation(settings, 'install', { shellPath: nativeGuardianPath(),
    arguments: '--task "' + settings.stateDir + '"', rootDir: settings.rootDir });
  return task;
}
export async function autostartStatus(dir: string): Promise<unknown> {
  let runtime: unknown = null;
  if (existsSync(join(dir, 'autostart-status.local.json'))) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'autostart-status.local.json'), 'utf8'));
      // Only a fixed whitelist is returned, never raw configuration or environment.
      runtime = { state: raw.state, supervisorPid: raw.supervisorPid, hostPid: raw.hostPid,
        supervisorHeartbeatAt: raw.supervisorHeartbeatAt, hostHeartbeatAt: raw.hostHeartbeatAt, pauseReason: raw.pauseReason };
    } catch { runtime = { pauseReason: 'unreadable-status' }; }
  }
  if (!existsSync(settingPath(dir))) return { installed: false, runtime, restartBudget: watchdogBudget(dir) };
  const settings = readAutostartSettings(dir);
  let task: TaskStatus | { state: string };
  try { const { xml: _xml, ...publicTask } = await taskOperation(settings, 'status'); task = publicTask; }
  catch { task = { state: 'unavailable-or-owner-mismatch' }; }
  return { installed: true, task, owner: { supervisorPid: ownerPid(dir, '.runtime-supervisor-owner.json'), hostPid: ownerPid(dir, '.runtime-host-owner.json') },
    runtime, restartBudget: watchdogBudget(dir), stopped: stopRequested(dir) };
}
export async function autostartCommand(args: string[]): Promise<string> {
  const [command, ...rest] = args;
  if (command === 'install') {
    if (rest.length !== 3) throw new Error('Expected autostart install state-dir config-json identity-json');
    const [stateDir, configPath, identityPath] = rest.map(p => resolve(p));
    const paths: RuntimeFiles = { stateDir: stateDir!, configPath: configPath!, identityPath: identityPath! };
    const release = acquireLock(paths.stateDir, '.runtime-start-owner.json');
    try {
      if (['.runtime-host-owner.json', '.runtime-supervisor-owner.json', '.runtime-worker-owner.json', '.runtime-restore-helper-owner.json']
        .some(name => ownerPid(paths.stateDir, name))) throw new Error('Stop runtime before install');
      if (['.runtime-maintenance.json', '.runtime-restore-request.json', '.runtime-restore-request.claimed.json']
        .some(name => existsSync(join(paths.stateDir, name)))) throw new Error('Resolve maintenance/restore before install');
      const { loadRuntime, apiOptionsFromEnvironment } = await import('./launcher.js');
      const { identity } = loadRuntime(paths); assertExistingDatabase(paths.stateDir);
      let environment: NodeJS.ProcessEnv;
      const principal = await windowsRpc<{ sid: string }>('autostart', { action: 'principal' });
      const chromePath = process.env.V2_CHROME_PATH ?? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe');
      const chromeDataDir = process.env.V2_CHROME_USER_DATA_DIR ?? join(process.env.LOCALAPPDATA!, 'Google/Chrome/User Data');
      let settings: AutostartSettings = { ...paths, version: 1, installationId: randomUUID(),
        taskName: 'ShopeeSniperV2-' + createHash('sha256').update(paths.stateDir.toLowerCase()).digest('hex').slice(0, 12),
        userSid: principal.sid, rootDir: resolve(process.cwd()), nodePath: resolve(process.execPath), entryPath: resolve(import.meta.dirname, 'launcher.js'),
        secretPath: join(paths.stateDir, 'autostart-secrets.local.bin'), chromePath: resolve(chromePath), chromeDataDir: resolve(chromeDataDir),
        chromeProfile: process.env.V2_CHROME_PROFILE?.trim() || 'Profile 2', extensionId: process.env.V2_EXTENSION_ID!, sourceHash: identity.sourceHash, runtimeBuildHash: computeRuntimeBuildHash() };
      if (existsSync(settingPath(paths.stateDir))) {
        settings = readAutostartSettings(paths.stateDir);
        if (settings.stateDir !== paths.stateDir || settings.configPath !== paths.configPath || settings.identityPath !== paths.identityPath)
          throw new Error('Installation retry paths mismatch');
        await checkInstalledRuntime(settings);
      }
      environment = existsSync(settings.secretPath) ? await installedEnvironment(settings) : validateEnvironment(process.env);
      apiOptionsFromEnvironment(environment);
      if (environment.V2_EXTENSION_ID !== settings.extensionId) throw new Error('Prepared extension identity mismatch');
      assertProfileMapping(settings);
      // Publish the owned installation intent before its secret/Task. The same
      // checked install can resume after power loss without replacing identity.
      try {
        const task = await prepareAutostartInstallation(settings, environment);
        await signedReadiness(settings, environment);
        return JSON.stringify({ installed: true, enabled: task.enabled, taskName: settings.taskName, chromeProfile: settings.chromeProfile, signedHandshake: true });
      } catch {
        try { new RestartLedger(paths.stateDir).finish('install-readiness-required'); } catch { /* Preserve malformed evidence. */ }
        throw new Error('Autostart installation/readiness incomplete; rerun the same install after doctor/manual session check');
      }
    } finally { release(); }
  }
  if (!['enable', 'disable', 'status', 'doctor', 'refresh'].includes(command ?? '') || rest.length !== 1) throw new Error('Expected autostart enable|disable|status|doctor|refresh state-dir');
  const dir = resolve(rest[0]!);
  if (command === 'status') return JSON.stringify(await autostartStatus(dir));
  const settings = readAutostartSettings(dir);
  if (command === 'refresh') return refreshAutostartInstallation(dir, settings);
  if (command === 'disable') {
    await taskOperation(settings, 'disable');
    const { runtimeCommand } = await import('./launcher.js'); await runtimeCommand(['stop', dir]);
    const deadline = Date.now() + 30_000;
    while ((ownerPid(dir, '.runtime-supervisor-owner.json') || ownerPid(dir, '.runtime-host-owner.json')) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 200));
    return JSON.stringify({ enabled: false, stopRequested: true,
      drained: !ownerPid(dir, '.runtime-supervisor-owner.json') && !ownerPid(dir, '.runtime-host-owner.json') });
  }
  if (command === 'doctor') {
    let readiness = 'configuration-ready';
    try { await checkInstalledRuntime(settings); await windowsRpc('autostart', { action: 'acl', path: settings.secretPath }); }
    catch { readiness = 'configuration-build-profile-or-permissions-required'; }
    return JSON.stringify({ readiness, automaticBlock: stopRequested(dir) ? 'intentional-stop-maintenance-or-restore' : watchdogBudget(dir).reason,
      ...await autostartStatus(dir) as object });
  }
  await checkInstalledRuntime(settings);
  await taskOperation(settings, 'enable');
  return JSON.stringify({ enabled: true, stopPreserved: stopRequested(dir), restartBudget: watchdogBudget(dir) });
}

export async function refreshAutostartInstallation(dir: string, settings: AutostartSettings): Promise<string> {
    if (settings.stateDir !== resolve(dir)) throw new Error('Installed state directory mismatch');
    const release = acquireLock(dir, '.runtime-start-owner.json');
    try {
      assertAutostartRefreshStopped(dir);
      const task = await taskOperation(settings, 'status');
      if (!task.exists || task.enabled) throw new Error('Disable the installed Task before refresh');
      const { loadRuntime } = await import('./launcher.js');
      const { identity } = loadRuntime(settings);
      const next = { ...settings, sourceHash: identity.sourceHash, runtimeBuildHash: computeRuntimeBuildHash() };
      await checkInstalledRuntime(next);
      const environment = await installedEnvironment(settings);
      if (environment.V2_EXTENSION_ID !== settings.extensionId) throw new Error('Prepared extension identity mismatch');
      await signedReadiness(next, environment);
      await checkInstalledRuntime(next);
      assertAutostartRefreshStopped(dir);
      const currentTask = await taskOperation(settings, 'status');
      if (!currentTask.exists || currentTask.enabled) throw new Error('Task changed during refresh');
      if (JSON.stringify(readAutostartSettings(dir)) !== JSON.stringify(settings)) throw new Error('Installation changed during refresh');
      const db = openDatabase(join(dir, 'runtime.sqlite'));
      let scanSourceContinued = false;
      try {
        scanSourceContinued = acknowledgeRefreshedRoundSource(db, createRepositories(db), identity, 'autostart-refresh:' + randomUUID());
      } finally { db.close(); }
      atomicJson(settingPath(dir), next);
      return JSON.stringify({ refreshed: true, enabled: false, signedHandshake: true, scanSourceContinued,
        sourceHash: next.sourceHash, runtimeBuildHash: next.runtimeBuildHash, stopPreserved: true, restartBudget: watchdogBudget(dir) });
    } finally { release(); }
}

export function assertAutostartRefreshStopped(dir: string): void {
  if (!existsSync(join(dir, '.runtime-stop'))) throw new Error('Explicit Stop required before refresh');
  if (['.runtime-maintenance.json', '.runtime-restore-request.json', '.runtime-restore-request.claimed.json'].some(name => existsSync(join(dir, name))))
    throw new Error('Resolve maintenance/restore before refresh');
  if (['.runtime-supervisor-owner.json', '.runtime-host-owner.json', '.runtime-worker-owner.json', '.runtime-restore-helper-owner.json']
    .some(name => ownerPid(dir, name))) throw new Error('Drain runtime and restore owners before refresh');
}
