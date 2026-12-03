import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { changeWindowsOwner, ownerState, processIdentity, type OwnerRecord } from './process-identity.js';

export function atomicJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx');
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}

export function appendDurable(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'a');
  try {
    const bytes = Buffer.from(JSON.stringify(value) + '\n');
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function readJournal(path: string): { entries: unknown[]; truncated: boolean } {
  if (!existsSync(path)) return { entries: [], truncated: false };
  const content = readFileSync(path, 'utf8');
  const truncated = content.length > 0 && !content.endsWith('\n');
  const lines = content.split('\n');
  lines.pop(); // An incomplete final write is never accepted as evidence.
  return { entries: lines.filter(Boolean).map(line => JSON.parse(line) as unknown), truncated };
}

/** Never steals a live or unverified owner; creation identity distinguishes recycled PIDs. */
export function acquireLock(directory: string, filename: string): () => void {
  mkdirSync(directory, { recursive: true });
  const path = join(realpathSync(directory), filename);
  const token = randomUUID();
  if (process.platform === 'win32') {
    changeWindowsOwner('acquire', path, token);
    return () => changeWindowsOwner('release', path, token);
  }
  // Other platforms serialize all acquisition attempts too. An abandoned guard
  // remains fail-closed for manual inspection rather than creating a second race.
  const guard = path + '.acquiring';
  let guardFd: number;
  try { guardFd = openSync(guard, 'wx'); } catch { throw new Error('Another process is acquiring ownership; inspect guard if abandoned'); }
  try {
  const identity = processIdentity(process.pid);
  if (identity.state !== 'alive') throw new Error('Cannot verify current process identity; ownership unavailable');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString(), processGeneration: identity.generation })); fsyncSync(fd); } finally { closeSync(fd); }
      return () => {
        if (!existsSync(path)) return;
        const owner = JSON.parse(readFileSync(path, 'utf8')) as { token?: string };
        if (owner.token === token) unlinkSync(path);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let owner: OwnerRecord; let original: string;
      try { original = readFileSync(path, 'utf8'); owner = JSON.parse(original) as OwnerRecord; }
      catch { throw new Error(`Unreadable owner lock: ${path}. Inspect before removing it.`); }
      if (!('processGeneration' in owner) && Date.now() - statSync(path).mtimeMs < 2000) throw new Error(`Another process is acquiring ${filename}`);
      if (!Number.isSafeInteger(owner.pid) || owner.pid! <= 0) throw new Error(`Invalid owner lock: ${path}`);
      if (ownerState(owner) !== 'stale') throw new Error(`Already owned by live or unverified process ${owner.pid}: ${filename}`);
      // Recheck the exact bytes to avoid removing a changed owner.
      if (readFileSync(path, 'utf8') !== original) throw new Error(`Owner changed while inspecting ${filename}`);
      unlinkSync(path);
    }
  }
  throw new Error(`Cannot acquire ${filename}`);
  } finally { closeSync(guardFd); unlinkSync(guard); }
}

export function verifiedOwnerPid(directory: string, filename: string): number | null {
  const path = join(directory, filename);
  if (!existsSync(path)) return null;
  let owner: OwnerRecord;
  try { owner = JSON.parse(readFileSync(path, 'utf8')) as OwnerRecord; }
  catch (cause) { throw new Error(`Unreadable owner lock: ${filename}`, { cause }); }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error(`Invalid owner lock: ${filename}`);
  // Unknown lookup remains occupied. acquireLock will also refuse to reclaim it.
  return ownerState(owner) === 'stale' ? null : owner.pid;
}
