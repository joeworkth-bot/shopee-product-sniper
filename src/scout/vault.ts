import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createWindowsDpapiBackend, sanitizeAccountFileStem, type DpapiBackend } from '../affiliate/dpapi.js';
import { ScoutError } from './contracts.js';

export interface ScoutSecretPayload {
  cookieHeader?: string | null | undefined;
  csrfToken?: string | null | undefined;
  proxyUrl?: string | null | undefined;
}

export interface TelegramSecretPayload {
  botToken: string;
  chatId: string;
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

export class ScoutSecretVault {
  readonly scoutDir: string;
  readonly privateDir: string;
  private readonly backend: DpapiBackend;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly savedTargets = new Set<string>();

  constructor(contentRoot: string, options?: { resolvePythonPath?: () => string | null; backend?: DpapiBackend }) {
    this.privateDir = join(contentRoot, 'private');
    this.scoutDir = join(this.privateDir, 'scout-accounts');
    this.backend = options?.backend ?? createWindowsDpapiBackend(options?.resolvePythonPath);
  }

  scoutBlobPath(scoutId: string): string {
    return join(this.scoutDir, `${sanitizeAccountFileStem(scoutId)}.bin`);
  }

  telegramBlobPath(): string {
    return join(this.privateDir, 'notifications-telegram.bin');
  }

  private lockPath(key: string): string {
    return join(this.scoutDir, `.lock-${key}`);
  }

  private async acquireFileLock(lockFile: string): Promise<() => void> {
    mkdirSync(dirname(lockFile), { recursive: true });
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
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > 30_000) {
            unlinkSync(lockFile);
            continue;
          }
        } catch { /* lock disappeared concurrently */ }
        if (Date.now() >= deadline) {
          throw new ScoutError(409, 'SCOUT_VAULT_BUSY', 'ไฟล์ข้อมูลลับของบัญชีสแกนกำลังถูกใช้งาน กรุณาลองอีกครั้ง');
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const next = new Promise<void>(resolve => { releaseQueue = resolve; });
    const tail = prev.catch(() => undefined).then(() => next);
    this.queues.set(key, tail);

    await prev.catch(() => undefined);
    try {
      const releaseFile = await this.acquireFileLock(this.lockPath(key));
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

  private async saveJsonWithCommit<T>(
    lockKey: string,
    target: string,
    payload: unknown | null,
    commitDb: () => T,
  ): Promise<T> {
    return this.withLock(lockKey, async () => {
      const hadDiskFile = existsSync(target);
      const priorDiskBytes = hadDiskFile ? readFileSync(target) : null;
      const priorMemoryBytes = !hadDiskFile ? await this.backend.decryptFromFile(target) : null;

      if (payload === null) {
        if (existsSync(target)) unlinkSync(target);
        if (this.backend.deleteFile) await this.backend.deleteFile(target);
        this.savedTargets.delete(target);
      } else {
        await this.backend.encryptToFile(target, Buffer.from(JSON.stringify(payload), 'utf8'));
        this.savedTargets.add(target);
      }

      try {
        return commitDb();
      } catch (error) {
        try {
          if (priorDiskBytes !== null) {
            atomicWriteBuffer(target, priorDiskBytes);
            this.savedTargets.add(target);
          } else if (priorMemoryBytes !== null) {
            await this.backend.encryptToFile(target, priorMemoryBytes);
            this.savedTargets.add(target);
          } else {
            if (existsSync(target)) unlinkSync(target);
            if (this.backend.deleteFile) await this.backend.deleteFile(target);
            this.savedTargets.delete(target);
          }
        } catch { /* best-effort rollback */ }
        throw error;
      }
    });
  }

  async readScoutSecrets(scoutId: string): Promise<ScoutSecretPayload | null> {
    const stem = sanitizeAccountFileStem(scoutId);
    const target = this.scoutBlobPath(scoutId);
    return this.withLock(`scout-${stem}`, async () => {
      const raw = await this.backend.decryptFromFile(target);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as ScoutSecretPayload;
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    });
  }

  async saveScoutSecretsWithCommit<T>(
    scoutId: string,
    patch: ScoutSecretPayload,
    commitDb: () => T,
  ): Promise<T> {
    const stem = sanitizeAccountFileStem(scoutId);
    const target = this.scoutBlobPath(scoutId);
    return this.withLock(`scout-${stem}`, async () => {
      const hadDiskFile = existsSync(target);
      const priorDiskBytes = hadDiskFile ? readFileSync(target) : null;
      const priorDecrypted = await this.backend.decryptFromFile(target);
      let existing: ScoutSecretPayload = {};
      if (priorDecrypted) {
        try {
          const parsed = JSON.parse(priorDecrypted.toString('utf8')) as ScoutSecretPayload;
          if (parsed && typeof parsed === 'object') existing = parsed;
        } catch { /* overwrite malformed blob */ }
      }
      const merged: ScoutSecretPayload = {
        cookieHeader: patch.cookieHeader !== undefined ? patch.cookieHeader : (existing.cookieHeader ?? null),
        csrfToken: patch.csrfToken !== undefined ? patch.csrfToken : (existing.csrfToken ?? null),
        proxyUrl: patch.proxyUrl !== undefined ? patch.proxyUrl : (existing.proxyUrl ?? null),
      };
      const isEmpty = !merged.cookieHeader && !merged.proxyUrl;
      if (isEmpty) {
        if (existsSync(target)) unlinkSync(target);
        if (this.backend.deleteFile) await this.backend.deleteFile(target);
      } else {
        await this.backend.encryptToFile(target, Buffer.from(JSON.stringify(merged), 'utf8'));
      }
      try {
        return commitDb();
      } catch (error) {
        try {
          if (priorDiskBytes !== null) {
            atomicWriteBuffer(target, priorDiskBytes);
          } else if (priorDecrypted !== null) {
            await this.backend.encryptToFile(target, priorDecrypted);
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

  async deleteScoutSecrets(scoutId: string): Promise<void> {
    const stem = sanitizeAccountFileStem(scoutId);
    const target = this.scoutBlobPath(scoutId);
    await this.withLock(`scout-${stem}`, async () => {
      if (existsSync(target)) unlinkSync(target);
      if (this.backend.deleteFile) await this.backend.deleteFile(target);
    });
  }

  hasTelegramSecrets(): boolean {
    const target = this.telegramBlobPath();
    return existsSync(target) || this.savedTargets.has(target);
  }

  async readTelegramSecrets(): Promise<TelegramSecretPayload | null> {
    const target = this.telegramBlobPath();
    return this.withLock('telegram-notifications', async () => {
      const raw = await this.backend.decryptFromFile(target);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as Partial<TelegramSecretPayload>;
        if (typeof parsed.botToken === 'string' && typeof parsed.chatId === 'string') {
          return { botToken: parsed.botToken, chatId: parsed.chatId };
        }
        return null;
      } catch {
        return null;
      }
    });
  }

  async saveTelegramSecretsWithCommit<T>(payload: TelegramSecretPayload, commitDb: () => T): Promise<T> {
    return this.saveJsonWithCommit('telegram-notifications', this.telegramBlobPath(), payload, commitDb);
  }

  async deleteTelegramSecretsWithCommit<T>(commitDb: () => T): Promise<T> {
    return this.saveJsonWithCommit('telegram-notifications', this.telegramBlobPath(), null, commitDb);
  }
}
