import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../storage/database.js';
import type { Repositories } from '../storage/repositories.js';
import {
  DEFAULT_SCOUT_NOTIFICATION_PREFERENCES,
  maskChatId,
  scoutNotificationPreferencesSchema,
  ScoutError,
  telegramConfigInputSchema,
  type DeliveryStatus,
  type ScoutAlert,
  type ScoutAlertKind,
  type ScoutAlertSeverity,
  type ScoutNotificationPreferences,
  type ScoutNotificationSettings,
} from '../scout/contracts.js';
import type { ScoutSecretVault } from '../scout/vault.js';

const SETTINGS_KEY = 'scout:notification-settings';
const TELEGRAM_META_KEY = 'scout:telegram-meta';

/** Sends a native Windows Toast notification without leaking shell arguments. */
export function windowsNotice(message: string): Promise<void> {
  if (process.platform !== 'win32') return Promise.reject(Error('Windows notification unavailable'));
  const encoded = Buffer.from(message.slice(0, 500), 'utf8').toString('base64');
  const script = `$ErrorActionPreference='Stop';[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]|Out-Null;[Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime]|Out-Null;$message=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'));$xml=New-Object Windows.Data.Xml.Dom.XmlDocument;$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>Shopee Sniper</text><text></text></binding></visual></toast>');$xml.GetElementsByTagName('text').Item(1).InnerText=$message;$toast=[Windows.UI.Notifications.ToastNotification]::new($xml);[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Shopee Sniper').Show($toast);`;
  return new Promise((resolve, reject) =>
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000, maxBuffer: 16_384 },
      error => (error ? reject(Error('Windows notification failed')) : resolve()),
    ),
  );
}

export interface TelegramSendInput {
  botToken: string;
  chatId: string;
  text: string;
  fetchImpl?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

/** Sends a bounded, secret-redacted Telegram Bot message to api.telegram.org only. */
export async function sendTelegramMessage(input: TelegramSendInput): Promise<void> {
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 10_000);
  try {
    const endpoint = `https://api.telegram.org/bot${encodeURIComponent(input.botToken)}/sendMessage`;
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: input.chatId,
        text: input.text.slice(0, 3500),
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Telegram API HTTP ${response.status}`);
    }
    const body = await response.json().catch(() => null) as { ok?: boolean } | null;
    if (!body || body.ok !== true) {
      throw new Error('Telegram API rejected message');
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message.split(input.botToken).join('[REDACTED]') : 'Telegram send failed';
    throw new Error(msg);
  } finally {
    clearTimeout(timer);
  }
}

interface AlertRow {
  alert_id: string;
  kind: ScoutAlertKind;
  severity: ScoutAlertSeverity;
  scout_id: string | null;
  title: string;
  message: string;
  acknowledged: number;
  windows_status: DeliveryStatus | null;
  telegram_status: DeliveryStatus | null;
  created_at: string;
  acknowledged_at: string | null;
}

function toAlert(row: AlertRow): ScoutAlert {
  return {
    alertId: row.alert_id,
    kind: row.kind,
    severity: row.severity,
    scoutId: row.scout_id,
    title: row.title,
    message: row.message,
    acknowledged: row.acknowledged === 1,
    windowsStatus: row.windows_status,
    telegramStatus: row.telegram_status,
    createdAt: row.created_at,
    acknowledgedAt: row.acknowledged_at,
  };
}

export interface ScoutAlertDispatcherOptions {
  vault?: ScoutSecretVault | undefined;
  sendWindows?: ((message: string) => Promise<void>) | undefined;
  sendTelegram?: ((input: TelegramSendInput) => Promise<void>) | undefined;
  fetchImpl?: typeof fetch | undefined;
  now?: (() => Date) | undefined;
}

export interface DispatchAlertInput {
  kind: ScoutAlertKind;
  severity: ScoutAlertSeverity;
  scoutId?: string | null | undefined;
  title: string;
  message: string;
  alertId?: string | undefined;
}

export class ScoutAlertDispatcher {
  private readonly sendWindows: (message: string) => Promise<void>;
  private readonly sendTelegram: (input: TelegramSendInput) => Promise<void>;
  private readonly now: () => Date;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly repos: Repositories,
    private readonly options: ScoutAlertDispatcherOptions = {},
  ) {
    this.sendWindows = options.sendWindows ?? windowsNotice;
    this.sendTelegram = options.sendTelegram ?? ((input) => sendTelegramMessage({ ...input, fetchImpl: options.fetchImpl }));
    this.now = options.now ?? (() => new Date());
  }

  private hasTable(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scout_alerts'").get());
  }

  getSettings(): ScoutNotificationSettings {
    const saved = this.repos.settings.get(SETTINGS_KEY)?.value as { revision?: unknown; value?: unknown } | undefined;
    const parsed = scoutNotificationPreferencesSchema.safeParse(saved?.value);
    const prefs: ScoutNotificationPreferences = parsed.success ? parsed.data : DEFAULT_SCOUT_NOTIFICATION_PREFERENCES;
    const revision = typeof saved?.revision === 'number' && Number.isInteger(saved.revision) && saved.revision >= 1
      ? saved.revision
      : 1;
    const tgMeta = this.repos.settings.get(TELEGRAM_META_KEY)?.value as { configured?: unknown; chatIdMasked?: unknown } | undefined;
    const telegramConfigured = tgMeta?.configured === true && (!this.options.vault || this.options.vault.hasTelegramSecrets());
    return {
      ...prefs,
      revision,
      telegramConfigured,
      telegramChatIdMasked: telegramConfigured && typeof tgMeta?.chatIdMasked === 'string' ? tgMeta.chatIdMasked : null,
    };
  }

  updateSettings(revision: number, nextPrefs: unknown): ScoutNotificationSettings {
    const current = this.getSettings();
    if (revision !== current.revision) {
      throw new ScoutError(409, 'REVISION_CONFLICT', 'การตั้งค่าการแจ้งเตือนถูกแก้ไขแล้ว กรุณารีเฟรช');
    }
    const parsed = scoutNotificationPreferencesSchema.parse(nextPrefs);
    this.repos.settings.set({
      key: SETTINGS_KEY,
      value: { revision: current.revision + 1, value: parsed },
    });
    return this.getSettings();
  }

  async saveTelegramConfig(rawInput: unknown): Promise<ScoutNotificationSettings> {
    if (!this.options.vault) {
      throw new ScoutError(503, 'SCOUT_VAULT_UNAVAILABLE', 'ระบบจัดเก็บความลับ Telegram ยังไม่พร้อมใช้งาน');
    }
    const parsed = telegramConfigInputSchema.parse(rawInput);
    const chatIdMasked = maskChatId(parsed.chatId);
    await this.options.vault.saveTelegramSecretsWithCommit(parsed, () => {
      this.repos.settings.set({
        key: TELEGRAM_META_KEY,
        value: { configured: true, chatIdMasked, updatedAt: this.now().toISOString() },
      });
    });
    return this.getSettings();
  }

  async deleteTelegramConfig(): Promise<ScoutNotificationSettings> {
    if (!this.options.vault) {
      throw new ScoutError(503, 'SCOUT_VAULT_UNAVAILABLE', 'ระบบจัดเก็บความลับ Telegram ยังไม่พร้อมใช้งาน');
    }
    await this.options.vault.deleteTelegramSecretsWithCommit(() => {
      this.repos.settings.set({
        key: TELEGRAM_META_KEY,
        value: { configured: false, chatIdMasked: null, updatedAt: this.now().toISOString() },
      });
    });
    return this.getSettings();
  }

  private shouldPushKind(kind: ScoutAlertKind, settings: ScoutNotificationSettings): boolean {
    if (kind === 'test') return true;
    if (kind === 'scout_captcha' || kind === 'scout_expired') return settings.notifyOnScoutCaptcha;
    if (kind === 'all_scouts_exhausted') return settings.notifyOnAllExhausted;
    if (kind === 'new_products') return settings.notifyOnNewProducts;
    return false;
  }

  /** Persists the alert immediately into SQLite so UI & #issues see it atomically. */
  recordAlert(input: DispatchAlertInput): ScoutAlert {
    if (!this.hasTable()) {
      throw new ScoutError(500, 'SCOUT_SCHEMA_MISSING', 'ตาราง scout_alerts ยังไม่พร้อมใช้งาน');
    }
    const settings = this.getSettings();
    const push = this.shouldPushKind(input.kind, settings);
    const windowsStatus: DeliveryStatus = push && settings.windowsToastEnabled ? 'PENDING' : 'SKIPPED';
    const telegramStatus: DeliveryStatus = push && settings.telegramEnabled && settings.telegramConfigured ? 'PENDING' : 'SKIPPED';
    const alertId = input.alertId ?? randomUUID();
    const createdAt = this.now().toISOString();
    this.db.prepare(
      `INSERT INTO scout_alerts (alert_id, kind, severity, scout_id, title, message, acknowledged, windows_status, telegram_status, created_at, acknowledged_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL)`,
    ).run(
      alertId,
      input.kind,
      input.severity,
      input.scoutId ?? null,
      input.title.slice(0, 160),
      input.message.slice(0, 1000),
      windowsStatus,
      telegramStatus,
      createdAt,
    );
    return toAlert(this.db.prepare('SELECT * FROM scout_alerts WHERE alert_id = ?').get(alertId) as AlertRow);
  }

  /** Delivers any PENDING external channels (Windows Toast / Telegram) without throwing on channel failure. */
  async deliverPending(alertId: string): Promise<ScoutAlert> {
    if (!this.hasTable()) {
      throw new ScoutError(500, 'SCOUT_SCHEMA_MISSING', 'ตาราง scout_alerts ยังไม่พร้อมใช้งาน');
    }
    const row = this.db.prepare('SELECT * FROM scout_alerts WHERE alert_id = ?').get(alertId) as AlertRow | undefined;
    if (!row) throw new ScoutError(404, 'ALERT_NOT_FOUND', 'ไม่พบรายการแจ้งเตือนที่ระบุ');

    let windowsStatus = row.windows_status;
    let telegramStatus = row.telegram_status;
    const formatted = `${row.title}\n${row.message}`;

    if (windowsStatus === 'PENDING') {
      try {
        await this.sendWindows(formatted);
        windowsStatus = 'SENT';
      } catch {
        windowsStatus = 'FAILED';
      }
      this.db.prepare('UPDATE scout_alerts SET windows_status = ? WHERE alert_id = ?').run(windowsStatus, alertId);
    }

    if (telegramStatus === 'PENDING') {
      try {
        const creds = await this.options.vault?.readTelegramSecrets();
        if (!creds) {
          telegramStatus = 'SKIPPED';
        } else {
          await this.sendTelegram({
            botToken: creds.botToken,
            chatId: creds.chatId,
            text: `🔔 Shopee Sniper V2\n${formatted}`,
          });
          telegramStatus = 'SENT';
        }
      } catch {
        telegramStatus = 'FAILED';
      }
      this.db.prepare('UPDATE scout_alerts SET telegram_status = ? WHERE alert_id = ?').run(telegramStatus, alertId);
    }

    return toAlert(this.db.prepare('SELECT * FROM scout_alerts WHERE alert_id = ?').get(alertId) as AlertRow);
  }

  async dispatch(input: DispatchAlertInput): Promise<ScoutAlert> {
    const alert = this.recordAlert(input);
    return this.deliverPending(alert.alertId);
  }

  async sendTest(): Promise<ScoutAlert> {
    return this.dispatch({
      kind: 'test',
      severity: 'info',
      title: 'ทดสอบการแจ้งเตือนบัญชีสแกน',
      message: 'การเชื่อมต่อระบบแจ้งเตือน Shopee Sniper V2 พร้อมใช้งานแล้ว',
    });
  }

  listAlerts(limit = 50): ScoutAlert[] {
    if (!this.hasTable()) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db.prepare(
      'SELECT * FROM scout_alerts ORDER BY acknowledged ASC, created_at DESC LIMIT ?',
    ).all(safeLimit) as AlertRow[];
    return rows.map(toAlert);
  }

  activeUrgentAlerts(): ScoutAlert[] {
    if (!this.hasTable()) return [];
    const rows = this.db.prepare(
      "SELECT * FROM scout_alerts WHERE acknowledged = 0 AND severity IN ('urgent', 'warning') ORDER BY created_at DESC LIMIT 50",
    ).all() as AlertRow[];
    return rows.map(toAlert);
  }

  acknowledge(alertId: string): ScoutAlert {
    if (!this.hasTable()) throw new ScoutError(404, 'ALERT_NOT_FOUND', 'ไม่พบรายการแจ้งเตือนที่ระบุ');
    const at = this.now().toISOString();
    const res = this.db.prepare(
      'UPDATE scout_alerts SET acknowledged = 1, acknowledged_at = ? WHERE alert_id = ?',
    ).run(at, alertId);
    if (res.changes !== 1) throw new ScoutError(404, 'ALERT_NOT_FOUND', 'ไม่พบรายการแจ้งเตือนที่ระบุ');
    return toAlert(this.db.prepare('SELECT * FROM scout_alerts WHERE alert_id = ?').get(alertId) as AlertRow);
  }

  resolveScoutAlerts(scoutId: string): void {
    if (!this.hasTable()) return;
    const at = this.now().toISOString();
    this.db.prepare(
      "UPDATE scout_alerts SET acknowledged = 1, acknowledged_at = ? WHERE acknowledged = 0 AND ((scout_id = ? AND kind IN ('scout_captcha', 'scout_expired')) OR kind = 'all_scouts_exhausted')",
    ).run(at, scoutId);
  }
}
