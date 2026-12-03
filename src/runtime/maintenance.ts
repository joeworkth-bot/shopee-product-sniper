import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { acquireLock } from '../files.js';
import { ownerPid } from './supervisor.js';

export const MAINTENANCE_FILE = '.runtime-maintenance.json';
export const RUNTIME_OWNERS = ['.runtime-supervisor-owner.json', '.runtime-host-owner.json', '.runtime-worker-owner.json'] as const;
export function maintenanceRequested(stateDir: string): boolean {
  return existsSync(join(stateDir, MAINTENANCE_FILE));
}
export function assertNotRestoring(stateDir: string): void {
  if (maintenanceRequested(stateDir)) throw new Error('Restore maintenance requires recovery/validated manual Resume');
}
export function runtimePaths(stateDir: string) {
  const root = realpathSync(resolve(stateDir));
  const database = join(root, 'runtime.sqlite');
  if (existsSync(database) && (!lstatSync(database).isFile() || lstatSync(database).isSymbolicLink()))
    throw new Error('Runtime database must be a regular file');
  return { root, database, backups: join(root, 'backups'), operations: join(root, 'restore-operations') };
}

/** A marker requests shutdown; these actual PID locks establish exclusive ownership. */
export function lockStoppedRuntime(stateDir: string): () => void {
  const releases: Array<() => void> = [];
  try {
    for (const name of RUNTIME_OWNERS) releases.push(acquireLock(stateDir, name));
    return () => { for (const release of releases.reverse()) release(); };
  } catch (error) { for (const release of releases.reverse()) release(); throw error; }
}

export async function waitForStoppedRuntime(stateDir: string, timeoutMs = 10_000): Promise<() => void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (!RUNTIME_OWNERS.some(name => ownerPid(stateDir, name) !== null)) {
      try { return lockStoppedRuntime(stateDir); }
      catch (error) {
        // A killed process can leave a just-created PID lock. Let the existing
        // conservative two-second acquireLock protection expire, never steal it.
        if (!(error instanceof Error) || !error.message.startsWith('Another process is acquiring')) throw error;
      }
    }
    if (Date.now() >= deadline) throw new Error('Runtime owners did not stop; maintenance retained');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
