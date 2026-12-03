import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicJson } from '../files.js';
import { acquireLock } from '../files.js';

export const DIAGNOSTIC_RETENTION_DAYS = 14;
export const DIAGNOSTIC_RETENTION_BYTES = 1024 ** 3;
const ALLOWED_KINDS = ['logs', 'traces', 'screenshots'] as const;

export interface DiagnosticFile {
  path: string;
  kind: typeof ALLOWED_KINDS[number];
  bytes: number;
  modifiedAt: string;
  reason: 'expired' | 'size-cap';
}
export interface DiagnosticRetentionResult {
  dryRun: boolean;
  scannedFiles: number;
  scannedBytes: number;
  retainedBytes: number;
  removedBytes: number;
  removed: DiagnosticFile[];
  protected: string[];
  capSatisfied: boolean;
}
export interface DiagnosticRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  maxAgeMs?: number;
  maxBytes?: number;
  activePaths?: readonly string[];
  maxEntries?: number;
  checkpoint?: (point: 'scanned' | 'before-delete', file?: DiagnosticFile) => void;
}
type ScannedDiagnostic = Omit<DiagnosticFile, 'reason'> & {
  mtimeMs: number;
  resolvedPath: string;
  dev: number;
  ino: number;
};

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function collect(root: string, directory: string, kind: DiagnosticFile['kind'], active: ReadonlySet<string>,
  files: ScannedDiagnostic[], protectedPaths: string[],
  protectedStats: { files: number; bytes: number }, budget: { remaining: number }, depth = 0): void {
  if (depth > 32) throw new Error('Diagnostic directory depth exceeds limit');
  if (!existsSync(directory)) return;
  const directoryStat = lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) { protectedPaths.push(relative(root, directory)); return; }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (--budget.remaining < 0) throw new Error('Diagnostic entry limit exceeded');
    const filename = join(directory, entry.name);
    if (!inside(root, resolve(filename))) throw new Error('Diagnostic path escaped allowed root');
    if (entry.isSymbolicLink()) { protectedPaths.push(relative(root, filename)); continue; }
    if (entry.isDirectory()) { collect(root, filename, kind, active, files, protectedPaths, protectedStats, budget, depth + 1); continue; }
    if (!entry.isFile()) { protectedPaths.push(relative(root, filename)); continue; }
    const resolved = realpathSync(filename);
    if (!inside(root, resolved)) { protectedPaths.push(relative(root, filename)); continue; }
    const rel = relative(root, filename);
    const stat = statSync(filename);
    if (active.has(resolved) || /(?:^|[.])(active|open|lock)$/i.test(entry.name)) {
      protectedPaths.push(rel); protectedStats.files++; protectedStats.bytes += stat.size; continue;
    }
    files.push({ path: rel, kind, bytes: stat.size, modifiedAt: stat.mtime.toISOString(), mtimeMs: stat.mtimeMs,
      resolvedPath: resolved, dev: stat.dev, ino: stat.ino });
  }
}

/** Only stateDir/diagnostics/{logs,traces,screenshots} is eligible. Other state,
 * backups, restore operations, profiles, rounds and evidence are unreachable. */
function applyDiagnosticRetentionUnlocked(stateDir: string, options: DiagnosticRetentionOptions = {}): DiagnosticRetentionResult {
  const stateRoot = realpathSync(resolve(stateDir));
  const diagnostics = join(stateRoot, 'diagnostics');
  if (existsSync(diagnostics)) {
    const diagnosticStat = lstatSync(diagnostics);
    if (!diagnosticStat.isDirectory() || diagnosticStat.isSymbolicLink()) throw new Error('Diagnostics root must be a real directory');
  }
  const active = new Set((options.activePaths ?? []).map(path => {
    const resolved = realpathSync(resolve(path));
    if (!inside(diagnostics, resolved)) throw new Error('Active diagnostic path is outside allowed root');
    return resolved;
  }));
  const files: ScannedDiagnostic[] = [];
  const protectedPaths: string[] = [];
  const protectedStats = { files: 0, bytes: 0 };
  const maxEntries = options.maxEntries ?? 10_000;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error('Invalid diagnostic entry limit');
  const budget = { remaining: maxEntries };
  for (const kind of ALLOWED_KINDS) collect(diagnostics, join(diagnostics, kind), kind, active, files, protectedPaths, protectedStats, budget);
  options.checkpoint?.('scanned');
  const now = (options.now ?? new Date()).getTime();
  const maxAge = options.maxAgeMs ?? DIAGNOSTIC_RETENTION_DAYS * 24 * 60 * 60_000;
  const maxBytes = options.maxBytes ?? DIAGNOSTIC_RETENTION_BYTES;
  if (!Number.isFinite(maxAge) || maxAge < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new Error('Invalid diagnostic retention limits');
  const selected = new Map<string, ScannedDiagnostic & { reason: DiagnosticFile['reason'] }>();
  for (const file of files) if (now - file.mtimeMs > maxAge) selected.set(file.path, { ...file, reason: 'expired' });
  let retained = protectedStats.bytes + files.reduce((total, file) => total + file.bytes, 0)
    - [...selected.values()].reduce((total, file) => total + file.bytes, 0);
  for (const file of files.filter(file => !selected.has(file.path)).sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path))) {
    if (retained <= maxBytes) break;
    selected.set(file.path, { ...file, reason: 'size-cap' }); retained -= file.bytes;
  }
  const removedInternal = [...selected.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (!(options.dryRun ?? true)) for (const file of removedInternal) {
    options.checkpoint?.('before-delete', file);
    const target = resolve(diagnostics, file.path);
    const category = join(diagnostics, file.kind);
    if (!inside(diagnostics, target) || realpathSync(diagnostics) !== diagnostics
      || realpathSync(category) !== category || realpathSync(dirname(target)) !== dirname(target))
      throw new Error('Diagnostic ancestor changed before cleanup');
    const resolvedTarget = realpathSync(target);
    const stat = lstatSync(resolvedTarget);
    if (!inside(diagnostics, resolvedTarget) || resolvedTarget !== file.resolvedPath || stat.isSymbolicLink()
      || !stat.isFile() || stat.dev !== file.dev || stat.ino !== file.ino || stat.size !== file.bytes)
      throw new Error('Diagnostic target changed before cleanup');
    // Use the freshly resolved in-root name so a changed lexical ancestor cannot
    // redirect this deletion outside the diagnostic tree.
    rmSync(resolvedTarget);
  }
  const removableBytes = files.reduce((total, file) => total + file.bytes, 0);
  const scannedBytes = removableBytes + protectedStats.bytes;
  const removedBytes = removedInternal.reduce((total, file) => total + file.bytes, 0);
  const removed: DiagnosticFile[] = removedInternal.map(({path, kind, bytes, modifiedAt, reason}) => ({path, kind, bytes, modifiedAt, reason}));
  return { dryRun: options.dryRun ?? true, scannedFiles: files.length + protectedStats.files, scannedBytes,
    retainedBytes: scannedBytes - removedBytes, removedBytes, removed,
    protected: protectedPaths.sort(), capSatisfied: retained <= maxBytes };
}

/** The diagnostics tree is application-owned. Every application writer and
 * retention run takes the same exclusive owner record; direct external
 * mutation, directory replacement, and reparse-point insertion are outside
 * the supported ownership boundary and trigger the fail-closed rechecks. */
export function applyDiagnosticRetention(stateDir: string, options: DiagnosticRetentionOptions = {}): DiagnosticRetentionResult {
  const stateRoot = realpathSync(resolve(stateDir)); const diagnostics = join(stateRoot, 'diagnostics');
  if (!existsSync(diagnostics)) mkdirSync(diagnostics);
  const stat = lstatSync(diagnostics);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(diagnostics) !== diagnostics)
    throw new Error('Diagnostics root must be a real directory');
  const release = acquireLock(diagnostics, '.diagnostics-owner.json');
  try { return applyDiagnosticRetentionUnlocked(stateDir, options); }
  finally { release(); }
}

export function fullTraceEnabled(env: NodeJS.ProcessEnv): boolean { return env.V2_FULL_TRACE === '1'; }

const secretKey = /token|secret|cookie|authorization|password|credential/i;
function sanitizeString(value: string): string {
  let sanitized = value
    .replace(/([A-Za-z]:\\[^\s"']*(?:profile|cookies?)[^\s"']*)/gi, '[redacted-path]')
    .replace(/\b(cookie|set-cookie)\s*:\s*[^\r\n]*/gi, '$1: [redacted]')
    .replace(/\bcookie\s*=\s*[^\s,]+/gi, 'cookie=[redacted]')
    .replace(/\b(authorization\s*:\s*(?:bearer|basic)\s+)[^\s,;]+/gi, '$1[redacted]')
    .replace(/\b(token|secret|password|credential)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
  sanitized = sanitized.replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
    try {
      const url = new URL(raw);
      url.username = ''; url.password = ''; url.search = ''; url.hash = '';
      return url.toString();
    } catch { return '[invalid-url]'; }
  });
  try {
    const url = new URL(sanitized);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      url.username = ''; url.password = ''; url.search = ''; url.hash = '';
      sanitized = url.toString();
    }
  } catch { /* ordinary diagnostic text */ }
  return sanitized.slice(0, 2000);
}
export function sanitizeDiagnostic(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return sanitizeString(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 200).map(item => sanitizeDiagnostic(item, depth + 1));
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 200)
    .map(([key, item]) => [key, secretKey.test(key) ? '[redacted]' : sanitizeDiagnostic(item, depth + 1)]));
  return String(value).slice(0, 200);
}

/** Structured diagnostic persistence always sanitizes. Full traces require the
 * exact opt-in value `V2_FULL_TRACE=1`; ordinary logs remain available. */
export function persistDiagnostic(stateDir: string, kind: 'logs' | 'traces', filename: string, value: unknown,
  env: NodeJS.ProcessEnv = process.env): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.json$/.test(filename)) throw new Error('Invalid diagnostic filename');
  if (kind === 'traces' && !fullTraceEnabled(env)) throw new Error('Full trace is not enabled');
  const stateRoot = realpathSync(resolve(stateDir));
  const root = join(stateRoot, 'diagnostics');
  if (!existsSync(root)) mkdirSync(root);
  if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error('Diagnostics root must be a real directory');
  const release = acquireLock(root, '.diagnostics-owner.json');
  try {
    if (realpathSync(root) !== root) throw new Error('Diagnostics root changed before write');
    const directory = join(root, kind);
    if (!existsSync(directory)) mkdirSync(directory);
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink() || realpathSync(directory) !== directory)
      throw new Error('Diagnostic category must be a real directory');
    const target = join(directory, filename);
    atomicJson(target, sanitizeDiagnostic(value));
    return target;
  } finally { release(); }
}
