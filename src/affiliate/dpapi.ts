import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, fsyncSync, openSync, closeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AffiliateError, MAX_COOKIE_INPUT_BYTES } from './contracts.js';

export const ALLOWED_SHOPEE_COOKIES = new Set([
  'SPC_EC',
  'SPC_ST',
  'SPC_U',
  'SPC_F',
  'SPC_SI',
  'SPC_T_ID',
  'SPC_T_IV',
  'SPC_R_T_ID',
  'SPC_R_T_IV',
  'SPC_CLIENTID',
  'REC_T_ID',
  'csrftoken',
  'language',
  '_sapid',
  '_QPWSDCXHZQA',
  'shopee_webUnique_ccd',
]);

const REQUIRED_SHOPEE_COOKIES = ['SPC_EC', 'SPC_ST'] as const;
const SAFE_FILE_ID = /^[a-zA-Z0-9_-]{1,100}$/;

export interface ParsedShopeeCookie {
  cookieHeader: string;
  csrfToken: string | null;
  cookieNames: string[];
  strippedCount: number;
  sha256Prefix: string;
}

function validateCookiePair(name: string, value: string): void {
  if (!name || /[\s;=\x00-\x1f\x7f]/.test(name)) {
    throw new AffiliateError(400, 'INVALID_COOKIE_FORMAT', 'ชื่อ Cookie ไม่ถูกต้อง');
  }
  if (/[\x00-\x1f\x7f]/.test(value) || value.includes(';')) {
    throw new AffiliateError(400, 'INVALID_COOKIE_FORMAT', 'ค่า Cookie มีอักขระควบคุมที่ไม่อนุญาต');
  }
}

function isShopeeDomain(domain: unknown): boolean {
  if (typeof domain !== 'string' || !domain.trim()) return true;
  const cleaned = domain.trim().toLowerCase().replace(/^\./, '');
  return cleaned === 'shopee.co.th' || cleaned.endsWith('.shopee.co.th');
}

export function parseShopeeCookieInput(rawInput: string): ParsedShopeeCookie {
  if (typeof rawInput !== 'string') {
    throw new AffiliateError(400, 'INVALID_COOKIE_FORMAT', 'รูปแบบ Cookie ไม่ถูกต้อง');
  }
  if (Buffer.byteLength(rawInput, 'utf8') > MAX_COOKIE_INPUT_BYTES) {
    throw new AffiliateError(413, 'COOKIE_TOO_LARGE', 'ขนาดข้อมูล Cookie เกิน 128 KiB');
  }
  if (rawInput.includes('\0')) {
    throw new AffiliateError(400, 'INVALID_COOKIE_FORMAT', 'พบอักขระควบคุมที่ไม่อนุญาตใน Cookie');
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new AffiliateError(400, 'MISSING_REQUIRED_COOKIES', 'กรุณาวาง Cookie ที่มี SPC_EC และ SPC_ST');
  }

  const kept = new Map<string, string>();
  let strippedCount = 0;

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new AffiliateError(400, 'INVALID_COOKIE_FORMAT', 'JSON ของ Cookie ไม่ถูกต้อง');
    }
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { cookies?: unknown }).cookies))
        ? (parsed as { cookies: unknown[] }).cookies
        : null;
    if (!list) {
      throw new AffiliateError(400, 'INVALID_COOKIE_FORMAT', 'รูปแบบ JSON Cookie-Editor ต้องเป็นรายการอาเรย์');
    }
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as { name?: unknown; value?: unknown; domain?: unknown };
      if (typeof item.name !== 'string' || typeof item.value !== 'string') continue;
      if (!isShopeeDomain(item.domain)) {
        strippedCount++;
        continue;
      }
      const name = item.name.trim();
      const value = item.value;
      if (!ALLOWED_SHOPEE_COOKIES.has(name)) {
        strippedCount++;
        continue;
      }
      validateCookiePair(name, value);
      if (value.length > 0) kept.set(name, value);
    }
  } else {
    const withoutPrefix = trimmed.replace(/^cookie\s*:\s*/i, '');
    if (/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(withoutPrefix)) {
      throw new AffiliateError(400, 'INVALID_COOKIE_FORMAT', 'ข้อความ Cookie header มีขึ้นบรรทัดใหม่หรืออักขระควบคุมที่ไม่อนุญาต');
    }
    const segments = withoutPrefix.split(';');
    for (const seg of segments) {
      const pair = seg.trim();
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq <= 0) {
        throw new AffiliateError(400, 'INVALID_COOKIE_FORMAT', 'รูปแบบคู่ชื่อ=ค่าใน Cookie ไม่ถูกต้อง');
      }
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!ALLOWED_SHOPEE_COOKIES.has(name)) {
        strippedCount++;
        continue;
      }
      validateCookiePair(name, value);
      if (value.length > 0) kept.set(name, value);
    }
  }

  const missing = REQUIRED_SHOPEE_COOKIES.filter(name => !kept.get(name));
  if (missing.length > 0) {
    throw new AffiliateError(
      400,
      'MISSING_REQUIRED_COOKIES',
      `ไม่พบ Cookie สำคัญ (${missing.join(', ')}) กรุณาคัดลอกใหม่จาก affiliate.shopee.co.th`,
      { missing },
    );
  }

  const orderedNames = [...kept.keys()].sort();
  const cookieHeader = orderedNames.map(name => `${name}=${kept.get(name)!}`).join('; ');
  const sha256Prefix = createHash('sha256').update(cookieHeader).digest('hex').slice(0, 12);
  return {
    cookieHeader,
    csrfToken: kept.get('csrftoken') ?? null,
    cookieNames: orderedNames,
    strippedCount,
    sha256Prefix,
  };
}

export interface DpapiBackend {
  encryptToFile(path: string, plaintext: Buffer): Promise<void>;
  decryptFromFile(path: string): Promise<Buffer | null>;
  deleteFile?(path: string): Promise<void>;
}

function runProcess(
  command: string,
  args: string[],
  stdinText: string,
  timeoutMs = 15_000,
): Promise<{ code: number; stdout: string }> {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error('DPAPI helper timeout')));
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      if (stdout.length < 512 * 1024) stdout += String(chunk);
    });
    child.stderr.on('data', () => { /* Never surface secret-adjacent stderr */ });
    child.once('error', err => finish(() => reject(err)));
    child.once('close', code => finish(() => done({ code: code ?? 1, stdout })));
    child.stdin.on('error', () => { /* handled via close */ });
    child.stdin.end(stdinText);
  });
}

function atomicWriteBuffer(path: string, data: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const pending = `${path}.${randomUUID()}.pending`;
  try {
    const fd = openSync(pending, 'wx');
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(pending, path);
  } catch (error) {
    try {
      if (existsSync(pending)) unlinkSync(pending);
    } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}

async function runPowerShellDpapi(op: 'encrypt' | 'decrypt', payloadB64: string): Promise<string> {
  const script = op === 'encrypt'
    ? [
      'Add-Type -AssemblyName System.Security',
      '$raw = [Console]::In.ReadToEnd().Trim()',
      '$bytes = [Convert]::FromBase64String($raw)',
      '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Console]::Out.Write([Convert]::ToBase64String($enc))',
    ].join('; ')
    : [
      'Add-Type -AssemblyName System.Security',
      '$raw = [Console]::In.ReadToEnd().Trim()',
      '$bytes = [Convert]::FromBase64String($raw)',
      '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Console]::Out.Write([Convert]::ToBase64String($dec))',
    ].join('; ');
  const result = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], payloadB64, 20_000);
  if (result.code !== 0 || !result.stdout.trim()) {
    throw new AffiliateError(500, 'DPAPI_ERROR', 'การเข้ารหัสหรือถอดรหัส DPAPI ไม่สำเร็จ');
  }
  return result.stdout.trim();
}

export function createPowerShellDpapiBackend(): DpapiBackend {
  return {
    async encryptToFile(path: string, plaintext: Buffer): Promise<void> {
      if (process.platform !== 'win32') {
        throw new AffiliateError(500, 'DPAPI_UNSUPPORTED', 'ต้องใช้ Windows Current-User DPAPI');
      }
      const encB64 = await runPowerShellDpapi('encrypt', plaintext.toString('base64'));
      atomicWriteBuffer(path, Buffer.from(encB64, 'base64'));
    },
    async decryptFromFile(path: string): Promise<Buffer | null> {
      if (!existsSync(path)) return null;
      if (process.platform !== 'win32') {
        throw new AffiliateError(500, 'DPAPI_UNSUPPORTED', 'ต้องใช้ Windows Current-User DPAPI');
      }
      const raw = readFileSync(path);
      const decB64 = await runPowerShellDpapi('decrypt', raw.toString('base64'));
      return Buffer.from(decB64, 'base64');
    },
  };
}

function resolveDpapiScriptPath(): string | null {
  const candidates = [
    resolve('scripts/affiliate/dpapi.py'),
    fileURLToPath(new URL('../../scripts/affiliate/dpapi.py', import.meta.url)),
    fileURLToPath(new URL('../../../scripts/affiliate/dpapi.py', import.meta.url)),
  ];
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

export function createWindowsDpapiBackend(resolvePythonPath?: () => string | null): DpapiBackend {
  const fallback = createPowerShellDpapiBackend();
  const findPython = (): string | null => {
    const candidates = [
      resolvePythonPath?.() ?? null,
      'C:\\Data\\ShopeeSniper\\python-venv\\Scripts\\python.exe',
    ].filter((value): value is string => !!value && existsSync(value));
    return candidates[0] ?? null;
  };

  return {
    async encryptToFile(path: string, plaintext: Buffer): Promise<void> {
      if (process.platform !== 'win32') {
        throw new AffiliateError(500, 'DPAPI_UNSUPPORTED', 'ต้องใช้ Windows Current-User DPAPI');
      }
      const python = findPython();
      const scriptPath = resolveDpapiScriptPath();
      if (python && scriptPath) {
        try {
          const response = await runProcess(
            python,
            ['-u', scriptPath],
            JSON.stringify({ op: 'encrypt', path, plaintext_b64: plaintext.toString('base64') }),
          );
          const parsed = JSON.parse(response.stdout.trim() || '{}') as { ok?: boolean };
          if (response.code === 0 && parsed.ok) return;
        } catch {
          // Fall back to PowerShell ProtectedData below.
        }
      }
      await fallback.encryptToFile(path, plaintext);
    },

    async decryptFromFile(path: string): Promise<Buffer | null> {
      if (!existsSync(path)) return null;
      if (process.platform !== 'win32') {
        throw new AffiliateError(500, 'DPAPI_UNSUPPORTED', 'ต้องใช้ Windows Current-User DPAPI');
      }
      const python = findPython();
      const scriptPath = resolveDpapiScriptPath();
      if (python && scriptPath) {
        try {
          const response = await runProcess(
            python,
            ['-u', scriptPath],
            JSON.stringify({ op: 'decrypt', path }),
          );
          const parsed = JSON.parse(response.stdout.trim() || '{}') as { ok?: boolean; code?: string; plaintext_b64?: string };
          if (parsed.code === 'NOT_FOUND') return null;
          if (response.code === 0 && parsed.ok && typeof parsed.plaintext_b64 === 'string') {
            return Buffer.from(parsed.plaintext_b64, 'base64');
          }
        } catch {
          // Fall back to PowerShell ProtectedData below.
        }
      }
      return fallback.decryptFromFile(path);
    },
  };
}

export function sanitizeAccountFileStem(affiliateAccountId: string): string {
  const normalized = affiliateAccountId.replaceAll(':', '__');
  if (!SAFE_FILE_ID.test(normalized)) {
    throw new AffiliateError(400, 'INVALID_ACCOUNT_ID', 'รหัสบัญชีไม่ถูกต้อง');
  }
  return normalized;
}

export class AffiliateCookieVault {
  readonly directory: string;
  private readonly backend: DpapiBackend;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(contentRoot: string, options?: { resolvePythonPath?: () => string | null; backend?: DpapiBackend }) {
    this.directory = join(contentRoot, 'private', 'shopee-affiliate');
    this.backend = options?.backend ?? createWindowsDpapiBackend(options?.resolvePythonPath);
  }

  blobPath(affiliateAccountId: string): string {
    return join(this.directory, `${sanitizeAccountFileStem(affiliateAccountId)}.bin`);
  }

  private lockPath(affiliateAccountId: string): string {
    return join(this.directory, `.lock-${sanitizeAccountFileStem(affiliateAccountId)}`);
  }

  private async acquireFileLock(lockFile: string): Promise<() => void> {
    mkdirSync(this.directory, { recursive: true });
    const token = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + 5000;
    while (true) {
      try {
        const fd = openSync(lockFile, 'wx');
        try {
          writeFileSync(fd, token, 'utf8');
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        return () => {
          try {
            if (existsSync(lockFile) && readFileSync(lockFile, 'utf8') === token) {
              unlinkSync(lockFile);
            }
          } catch { /* best-effort lock cleanup */ }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        // Reclaim clearly abandoned lock (>30s old; DPAPI ops complete in <1s).
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > 30_000) {
            unlinkSync(lockFile);
            continue;
          }
        } catch { /* lock disappeared concurrently */ }
        if (Date.now() >= deadline) {
          throw new AffiliateError(409, 'COOKIE_VAULT_BUSY', 'ไฟล์ Cookie ของบัญชีนี้กำลังถูกใช้งาน กรุณาลองอีกครั้ง');
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
  }

  private async withAccountLock<T>(affiliateAccountId: string, fn: () => Promise<T>): Promise<T> {
    const key = sanitizeAccountFileStem(affiliateAccountId);
    const prev = this.queues.get(key) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const next = new Promise<void>(resolve => { releaseQueue = resolve; });
    const tail = prev.catch(() => undefined).then(() => next);
    this.queues.set(key, tail);

    await prev.catch(() => undefined);
    try {
      const releaseFile = await this.acquireFileLock(this.lockPath(affiliateAccountId));
      try {
        return await fn();
      } finally {
        releaseFile();
      }
    } finally {
      releaseQueue();
      if (this.queues.get(key) === tail) this.queues.delete(key);
    }
  }

  hasCookie(affiliateAccountId: string): boolean {
    return existsSync(this.blobPath(affiliateAccountId));
  }

  async saveCookie(affiliateAccountId: string, canonicalCookieHeader: string): Promise<void> {
    const target = this.blobPath(affiliateAccountId);
    await this.withAccountLock(affiliateAccountId, async () => {
      await this.backend.encryptToFile(target, Buffer.from(canonicalCookieHeader, 'utf8'));
    });
  }

  /** Encrypts the cookie under the account lock and rolls back the prior encrypted blob if DB commit fails. */
  async saveCookieWithCommit<T>(
    affiliateAccountId: string,
    canonicalCookieHeader: string,
    commitDb: () => T,
  ): Promise<T> {
    const target = this.blobPath(affiliateAccountId);
    return this.withAccountLock(affiliateAccountId, async () => {
      const hadDiskFile = existsSync(target);
      const priorDiskBytes = hadDiskFile ? readFileSync(target) : null;
      const priorMemoryBytes = !hadDiskFile ? await this.backend.decryptFromFile(target) : null;
      await this.backend.encryptToFile(target, Buffer.from(canonicalCookieHeader, 'utf8'));
      try {
        return commitDb();
      } catch (error) {
        try {
          if (priorDiskBytes !== null) {
            atomicWriteBuffer(target, priorDiskBytes);
          } else if (priorMemoryBytes !== null) {
            await this.backend.encryptToFile(target, priorMemoryBytes);
          } else if (existsSync(target)) {
            unlinkSync(target);
          } else if (this.backend.deleteFile) {
            await this.backend.deleteFile(target);
          }
        } catch { /* best-effort rollback */ }
        throw error;
      }
    });
  }

  async readCookie(affiliateAccountId: string): Promise<string | null> {
    const target = this.blobPath(affiliateAccountId);
    return this.withAccountLock(affiliateAccountId, async () => {
      const decrypted = await this.backend.decryptFromFile(target);
      return decrypted ? decrypted.toString('utf8') : null;
    });
  }

  async deleteCookie(affiliateAccountId: string): Promise<void> {
    const target = this.blobPath(affiliateAccountId);
    await this.withAccountLock(affiliateAccountId, async () => {
      if (existsSync(target)) unlinkSync(target);
      if (this.backend.deleteFile) await this.backend.deleteFile(target);
    });
  }
}
