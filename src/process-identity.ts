import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type ProcessIdentity = { state: 'alive'; generation: string; startedAt?: string } | { state: 'dead' } | { state: 'unknown' };
const nativePath = () => fileURLToPath(new URL('../windows/runtime-guardian.exe', import.meta.url));

/** Native OS mutex serializes create/reclaim/release; its lifetime survives no crashed helper. */
export function changeWindowsOwner(
  action: 'acquire' | 'release',
  path: string,
  token: string,
  run: typeof spawnSync = spawnSync,
): void {
  const exec = (op: 'acquire' | 'release') => run(nativePath(), ['--owner'], { windowsHide: true, encoding: 'utf8', timeout: 15000,
    maxBuffer: 4096, input: JSON.stringify({ action: op, path, pid: process.pid, token }) });
  const rollback = () => { if (action === 'acquire') { try { exec('release'); } catch { /* best-effort rollback of our own token */ } } };
  const result = exec(action);
  if (result.status !== 0 || result.error) { rollback(); throw new Error('Owner identity/transaction unavailable'); }
  let value: { ok?: boolean; reason?: string };
  try { value = JSON.parse(String(result.stdout)) as typeof value; } catch { rollback(); throw new Error('Unreadable owner transaction'); }
  if (value.ok !== true) throw new Error(value.reason === 'busy' ? 'Another process is acquiring ownership' :
    value.reason === 'occupied' ? 'Already owned by live or unverified process' : 'Owner transaction failed: identity, record or permissions unavailable');
}

/** Query creation identity, never a process name or PID-exists check alone. */
export function processIdentity(pid: number): ProcessIdentity {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: 'unknown' };
  if (process.platform === 'win32') {
    const result = spawnSync(nativePath(), ['--identity', String(pid)],
      { windowsHide: true, encoding: 'utf8', timeout: 3000, maxBuffer: 4096 });
    if (result.status !== 0 || result.error) return { state: 'unknown' };
    try {
      const value = JSON.parse(result.stdout) as Record<string, unknown>;
      if (value.state === 'dead') return { state: 'dead' };
      if (value.state === 'alive' && typeof value.generation === 'string' && /^\d{15,20}$/.test(value.generation)
        && typeof value.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt)))
        return { state: 'alive', generation: value.generation, startedAt: value.startedAt };
    } catch { /* Unavailable identity is not proof that an owner is dead. */ }
    return { state: 'unknown' };
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      if (fields[0] === 'Z' || fields[0] === 'X') return { state: 'dead' };
      if (!/^\d+$/.test(fields[19] ?? '')) return { state: 'unknown' };
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return { state: 'alive', generation: `${boot}:${fields[19]}` };
    } catch (error) { return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'dead' : 'unknown' }; }
  }
  return { state: 'unknown' };
}

export interface OwnerRecord { pid: number; token?: string; createdAt?: string; processGeneration?: string }
export function ownerState(owner: OwnerRecord, lookup: (pid: number) => ProcessIdentity = processIdentity): 'live' | 'stale' | 'unknown' {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return 'unknown';
  if ('processGeneration' in owner && (typeof owner.processGeneration !== 'string' || !/^(\d{15,20}|[0-9a-f-]{36}:\d+)$/.test(owner.processGeneration))) return 'unknown';
  const identity = lookup(owner.pid);
  if (identity.state === 'dead') return 'stale';
  if (identity.state === 'unknown') return 'unknown';
  if ('processGeneration' in owner) {
    return owner.processGeneration === identity.generation ? 'live' : 'stale';
  }
  // Legacy records have no generation. Only a process born after the record
  // proves reuse; older/unknown creation time is deliberately not reclaimed.
  const created = Date.parse(owner.createdAt ?? '');
  const started = Date.parse(identity.startedAt ?? '');
  return Number.isFinite(created) && Number.isFinite(started) && started > created ? 'stale' : 'live';
}
