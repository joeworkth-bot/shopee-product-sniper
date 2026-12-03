import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

export const windowsShell = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
export const nativeGuardianPath = () => resolve('dist/windows/runtime-guardian.exe');
const windowsEnvironment = (env: NodeJS.ProcessEnv) => ({ ...env,
  PSModulePath: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/Modules') });
export async function windowsRpc<T>(script: 'runtime-native' | 'autostart', payload: unknown): Promise<T> {
  if (process.platform !== 'win32') throw new Error('Windows runtime integration requires Windows');
  const child = spawn(windowsShell(), ['-NoProfile', '-NonInteractive', '-File',
    resolve('scripts/windows/' + script + '.ps1'), '-Mode', 'Rpc'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: windowsEnvironment(process.env) });
  child.stdin!.on('error', () => {});
  const result = collectWindowsJson<T>(child, 'Windows ' + script);
  child.stdin!.end(JSON.stringify(payload));
  return result;
}
/** Wait for pipe drain, including multi-byte characters split across chunks. */
export async function collectWindowsJson<T>(child: ChildProcess, label: string): Promise<T> {
  let output = ''; let size = 0;
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    size += Buffer.byteLength(chunk); if (size > 1_000_000) child.kill(); else output += chunk;
  });
  // Native diagnostics can contain paths; never reflect raw input/stderr/credentials.
  child.stderr!.resume();
  const timer = setTimeout(() => child.kill(), 30_000);
  try {
    const code = await new Promise<number | null>((ok, fail) => { child.once('error', fail); child.once('close', ok); });
    if (code !== 0 || size > 1_000_000) throw new Error(label + ' operation failed (' + String(code) + '); inspect doctor/permissions');
    return JSON.parse(output.trim()) as T;
  } finally { clearTimeout(timer); }
}
export function launchWindowsSupervisor(executable: string, args: string[], stateDir: string, env = process.env): ChildProcess {
  if (process.platform !== 'win32') throw new Error('Managed supervisor requires Windows');
  if (!existsSync(nativeGuardianPath())) throw new Error('Prepared native guardian missing; build before Start');
  // This public launch specification contains paths/commands only. Secrets stay in environment.
  const specification = Buffer.from(JSON.stringify({ executable, args, stateDir: resolve(stateDir), cwd: process.cwd() })).toString('base64');
  const child = spawn(nativeGuardianPath(), ['--launch', specification],
    { detached: true, windowsHide: true, stdio: 'ignore', env: windowsEnvironment(env) });
  child.unref(); return child;
}
export async function launchOutsideJob(executable: string, args: string[]): Promise<number> {
  const result = await windowsRpc<{ pid: number }>('runtime-native', { action: 'outside', executable, args, cwd: process.cwd() });
  return result.pid;
}
/** Restore dispatch must complete before the Host begins draining its managed Job. */
export function launchOutsideJobSync(executable: string, args: string[]): number {
  const result = spawnSync(windowsShell(), ['-NoProfile', '-NonInteractive', '-File', resolve('scripts/windows/runtime-native.ps1'), '-Mode', 'Rpc'],
    { windowsHide: true, encoding: 'utf8', timeout: 30_000, env: windowsEnvironment(process.env),
      input: JSON.stringify({ action: 'outside', executable, args, cwd: process.cwd() }) });
  if (result.status !== 0) throw new Error('Outside-Job restore dispatch failed');
  return (JSON.parse(result.stdout.trim()) as { pid: number }).pid;
}
export async function fenceManagedChildren(): Promise<void> {
  if (!process.env.V2_RUNTIME_JOB) return;
  await windowsRpc('runtime-native', { action: 'fence', job: process.env.V2_RUNTIME_JOB, supervisorPid: process.pid });
}
