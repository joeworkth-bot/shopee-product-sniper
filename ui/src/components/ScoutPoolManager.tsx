import { useEffect, useState } from 'react';
import {
  ApiError,
  type LocalApi,
  type ScanCoverageMode,
  type ScanPolicySummary,
  type ScoutAccount,
  type ScoutAuthMode,
  type ScoutNotificationSettings,
  type ScoutPoolSummary,
  type ScoutStatus,
} from '../api';
import { displayDateTime } from '../display-time.js';
import { ErrorNotice } from '../ErrorNotice';
import { useReadResource } from '../read-resources';
import { ThemeSwitch } from './ThemeSwitch';
import { InsightDialog } from './ProductInsight';

const statusLabels: Record<ScoutStatus, string> = {
  READY: 'พร้อมสแกน',
  ACTIVE: 'กำลังสแกน',
  COOLDOWN: 'พักคูลดาวน์',
  CAPTCHA_REQUIRED: 'ติด CAPTCHA',
  EXPIRED: 'Cookie หมดอายุ',
  DISABLED: 'ปิดใช้งาน',
};

const statusTone: Record<ScoutStatus, string> = {
  READY: 'ready',
  ACTIVE: 'active',
  COOLDOWN: 'cooldown',
  CAPTCHA_REQUIRED: 'danger',
  EXPIRED: 'danger',
  DISABLED: 'muted',
};

const authLabels: Record<ScoutAuthMode, string> = {
  browser_profile: 'โปรไฟล์ Chrome แยก',
  dpapi_cookie: 'Direct HTTP Cookie (DPAPI)',
};

function explainScoutError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'MONETIZATION_ACCOUNT_FORBIDDEN') {
      return error.serverMessage ?? 'ห้ามใช้บัญชีช่องทำเงินทั้ง 6 ช่องเป็นบัญชีสแกน (ระบบบล็อกเพื่อความปลอดภัย)';
    }
    return error.serverMessage ?? error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function ScoutPoolManager({
  api,
  onChanged,
}: {
  api: LocalApi;
  onChanged?: () => Promise<void>;
}) {
  const poolRes = useReadResource<ScoutPoolSummary>(api, '/api/v1/scouts');
  const notifyRes = useReadResource<{ settings: ScoutNotificationSettings }>(api, '/api/v1/scouts/notifications');
  const policyRes = useReadResource<ScanPolicySummary>(api, '/api/v1/scan/policy');

  const [newLabel, setNewLabel] = useState('');
  const [newAuthMode, setNewAuthMode] = useState<ScoutAuthMode>('browser_profile');
  const [cookieTarget, setCookieTarget] = useState<ScoutAccount | null>(null);
  const [cookieInput, setCookieInput] = useState('');
  const [proxyTarget, setProxyTarget] = useState<ScoutAccount | null>(null);
  const [proxyInput, setProxyInput] = useState('');
  const [recoveryTarget, setRecoveryTarget] = useState<ScoutAccount | null>(null);
  const [tgToken, setTgToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [waveReqDraft, setWaveReqDraft] = useState('20');
  const [waveCoolDraft, setWaveCoolDraft] = useState('15');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const policy = policyRes.data;
  useEffect(() => {
    if (policy) {
      setWaveReqDraft(String(policy.maxRequestsPerScoutWave ?? 20));
      setWaveCoolDraft(String(policy.waveCooldownMinutes ?? 15));
    }
  }, [policy?.maxRequestsPerScoutWave, policy?.waveCooldownMinutes]);

  const pool = poolRes.data;
  const notify = notifyRes.data?.settings ?? null;
  const scouts = pool?.scouts ?? [];

  async function refreshAll() {
    await Promise.allSettled([poolRes.refresh(), notifyRes.refresh(), policyRes.refresh()]);
    await onChanged?.();
  }

  async function runAction(fn: () => Promise<string>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const msg = await fn();
      await refreshAll();
      setNotice(msg);
    } catch (e) {
      setError(explainScoutError(e));
    } finally {
      setBusy(false);
    }
  }

  async function moveScout(index: number, delta: -1 | 1) {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= scouts.length) return;
    const ids = scouts.map(s => s.scoutId);
    const [moved] = ids.splice(index, 1);
    ids.splice(nextIdx, 0, moved!);
    await runAction(async () => {
      await api.reorderScouts(ids);
      return 'จัดลำดับความสำคัญบัญชีสแกนแล้ว';
    });
  }

  if (poolRes.error && !pool) {
    return (
      <section className="scout-pool-panel" aria-label="บัญชีสแกน (Scout Pool)">
        <div className="alert" role="alert">
          <strong>ระบบจัดการบัญชีสแกนยังไม่พร้อมในโหมดนี้</strong>
          <p><ErrorNotice message={poolRes.error} /></p>
        </div>
      </section>
    );
  }

  return (
    <section className="scout-pool-panel" aria-label="บัญชีสแกน (Scout Pool)">
      <div className="scout-isolation-banner" role="status">
        <span className="scout-dot ready" aria-hidden="true" />
        <div>
          <strong>แยกจาก 6 ช่องทำเงิน 100% (Isolated Scout Pool)</strong>
          <p className="muted">
            ใช้เฉพาะบัญชีรองสำหรับสแกนสินค้าเท่านั้น ระบบบล็อกการวาง Cookie ของบัญชีช่องทำเงินอัตโนมัติ (409) และสลับ Scout ถัดไปทันทีเมื่อติด CAPTCHA (0 Retry)
          </p>
        </div>
        {pool && (
          <div className="scout-pool-counters">
            <span>พร้อม <b>{pool.summary.readyCount}</b></span>
            <span>ติด CAPTCHA <b>{pool.summary.captchaCount + pool.summary.expiredCount}</b></span>
            <span>ทั้งหมด <b>{pool.summary.total}</b></span>
          </div>
        )}
      </div>

      {error && <div className="alert" role="alert"><ErrorNotice message={error} /></div>}
      {notice && <p className="success" role="status">{notice}</p>}

      {policy && (
        <div className="scout-card-section" aria-label="ตั้งค่าโควต้าคลื่นสแกน (Wave Pacing)">
          <div className="section-head">
            <h3>โควต้าคลื่นสแกน (Wave Pacing) &amp; งบคำขอต่อ Scout</h3>
            <span className="muted">
              โหมดปัจจุบัน: {policy.coverageMode === 'all_waves' ? 'สแกนครบ 100% ทุกร้านแบบแบ่งคลื่น' : 'หมุนเวียนรายวัน (Legacy)'}
            </span>
          </div>
          <div className="scout-wave-grid">
            <label>
              โหมดความครอบคลุมร้าน
              <select
                aria-label="โหมดความครอบคลุมร้าน"
                disabled={busy}
                value={policy.coverageMode ?? 'legacy_rotation'}
                onChange={e => {
                  const mode = e.target.value as ScanCoverageMode;
                  void runAction(async () => {
                    await api.updateScanPolicy({ coverageMode: mode });
                    return 'บันทึกโหมดความครอบคลุมร้านแล้ว';
                  });
                }}
              >
                <option value="all_waves">สแกนครบ 100% ทุกร้าน (Wave Pacing)</option>
                <option value="legacy_rotation">หมุนเวียนตามโควต้าเดิม</option>
              </select>
            </label>
            <label>
              คำขอสูงสุด / Scout / คลื่น
              <input
                aria-label="คำขอสูงสุดต่อคลื่น"
                type="number"
                min={5}
                max={50}
                value={waveReqDraft}
                disabled={busy}
                onChange={e => setWaveReqDraft(e.target.value)}
              />
            </label>
            <label>
              พักระหว่างคลื่น (นาที)
              <input
                aria-label="พักระหว่างคลื่น"
                type="number"
                min={0}
                max={120}
                value={waveCoolDraft}
                disabled={busy}
                onChange={e => setWaveCoolDraft(e.target.value)}
              />
            </label>
            <label>
              ขนาดหน้า Storefront JSON
              <select
                aria-label="ขนาดหน้า Storefront JSON"
                disabled={busy}
                value={String(policy.storefrontItemsPerPage ?? 30)}
                onChange={e => {
                  const n = Number(e.target.value) as 30 | 60;
                  void runAction(async () => {
                    await api.updateScanPolicy({ storefrontItemsPerPage: n });
                    return `ตั้งขนาดหน้า Storefront JSON เป็น ${n} รายการ/คำขอแล้ว`;
                  });
                }}
              >
                <option value="30">30 รายการ/คำขอ (ค่าปลอดภัยเริ่มต้น)</option>
                <option value="60">60 รายการ/คำขอ (1 คำขอ/ร้าน)</option>
              </select>
            </label>
            <button
              type="button"
              className="workspace-primary"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  await api.updateScanPolicy({
                    maxRequestsPerScoutWave: Number(waveReqDraft),
                    waveCooldownMinutes: Number(waveCoolDraft),
                  });
                  return 'บันทึกงบคำขอและเวลาพักคลื่นแล้ว';
                })
              }
            >
              บันทึกค่าคลื่นสแกน
            </button>
          </div>
        </div>
      )}

      <div className="scout-card-section">
        <div className="section-head">
          <h3>รายชื่อบัญชีสแกน ({scouts.length} บัญชี)</h3>
          <form
            className="scout-add-form"
            onSubmit={e => {
              e.preventDefault();
              if (!newLabel.trim()) return;
              void runAction(async () => {
                await api.createScout({ label: newLabel.trim(), authMode: newAuthMode });
                setNewLabel('');
                return 'เพิ่มบัญชีสแกนใหม่แล้ว';
              });
            }}
          >
            <input
              aria-label="ชื่อบัญชีสแกนใหม่"
              placeholder="เช่น Scout-01 (บัญชีรอง)"
              value={newLabel}
              maxLength={100}
              disabled={busy}
              onChange={e => setNewLabel(e.target.value)}
            />
            <select
              aria-label="วิธีเชื่อมต่อบัญชีสแกน"
              value={newAuthMode}
              disabled={busy}
              onChange={e => setNewAuthMode(e.target.value as ScoutAuthMode)}
            >
              <option value="browser_profile">โปรไฟล์ Chrome แยก</option>
              <option value="dpapi_cookie">Direct HTTP Cookie (DPAPI)</option>
            </select>
            <button type="submit" className="workspace-primary" disabled={busy || !newLabel.trim()}>
              เพิ่มบัญชีสแกน
            </button>
          </form>
        </div>

        {!scouts.length ? (
          <p className="workspace-empty">ยังไม่มีบัญชีสแกนใน Pool · เพิ่มบัญชีรองด้านบนเพื่อเปิดระบบสลับบัญชีอัตโนมัติเมื่อติด CAPTCHA</p>
        ) : (
          <div className="workspace-table-scroll">
            <table className="workspace-table scout-table">
              <thead>
                <tr>
                  <th>ลำดับ / บัญชีสแกน</th>
                  <th>สถานะ</th>
                  <th>ตัวตนที่ยืนยัน / Cookie</th>
                  <th>คำขอวันนี้ / Proxy</th>
                  <th>การจัดการ</th>
                </tr>
              </thead>
              <tbody>
                {scouts.map((s, idx) => (
                  <tr key={s.scoutId}>
                    <td>
                      <div className="scout-order-cell">
                        <span className="scout-priority-num">#{idx + 1}</span>
                        <div>
                          <strong>{s.label}</strong>
                          <small>{authLabels[s.authMode]} · {s.scoutId}</small>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span className={`scout-status-pill ${statusTone[s.status]}`}>
                        <i className={`scout-dot ${statusTone[s.status]}`} aria-hidden="true" />
                        {statusLabels[s.status]}
                      </span>
                      {(s.captchaReason || s.captchaStoreKey) && (
                        <small>{s.captchaStoreKey ? `ร้าน ${s.captchaStoreKey} · ` : ''}{s.captchaReason ?? ''}</small>
                      )}
                      {s.cooldownUntil && s.status === 'COOLDOWN' && (
                        <small>พร้อมอีกครั้ง {displayDateTime(s.cooldownUntil, true)}</small>
                      )}
                    </td>
                    <td>
                      <strong>{s.verifiedUsername ? `@${s.verifiedUsername}` : 'ยังไม่ยืนยันบัญชี'}</strong>
                      <small>
                        {s.cookieConfigured ? `Cookie เข้ารหัสแล้ว (${s.cookieSha256Prefix ?? 'DPAPI'})` : 'ยังไม่ได้วาง Cookie'}
                        {s.hasAffiliateAccess ? ' · Affiliate พร้อม' : ''}
                      </small>
                    </td>
                    <td>
                      <strong>{s.dailyRequests} คำขอ</strong>
                      <small>{s.proxyConfigured ? `Proxy เข้ารหัส (${s.proxyHostMasked ?? 'เปิดใช้'})` : 'Direct IP (ไม่ใช้ Proxy)'}</small>
                    </td>
                    <td>
                      <div className="discovery-row-actions">
                        <button type="button" disabled={busy || idx === 0} aria-label={`เลื่อนขึ้น ${s.label}`} onClick={() => void moveScout(idx, -1)}>ขึ้น</button>
                        <button type="button" disabled={busy || idx === scouts.length - 1} aria-label={`เลื่อนลง ${s.label}`} onClick={() => void moveScout(idx, 1)}>ลง</button>
                        <button type="button" disabled={busy} onClick={() => { setCookieTarget(s); setCookieInput(''); }}>วาง Cookie</button>
                        <button type="button" disabled={busy} onClick={() => { setProxyTarget(s); setProxyInput(''); }}>Proxy</button>
                        {(s.status === 'CAPTCHA_REQUIRED' || s.status === 'EXPIRED') ? (
                          <button type="button" className="workspace-primary" disabled={busy} onClick={() => setRecoveryTarget(s)}>แก้ CAPTCHA</button>
                        ) : (
                          <button type="button" disabled={busy} onClick={() => setRecoveryTarget(s)}>เปิดโปรไฟล์</button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void runAction(async () => {
                              const nextStatus = s.status === 'DISABLED' ? 'READY' : 'DISABLED';
                              await api.updateScout(s.scoutId, { revision: s.revision, status: nextStatus });
                              return nextStatus === 'DISABLED' ? `ปิดใช้งาน ${s.label} แล้ว` : `เปิดใช้งาน ${s.label} แล้ว`;
                            })
                          }
                        >
                          {s.status === 'DISABLED' ? 'เปิดใช้' : 'ปิดชั่วคราว'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {notify && (
        <div className="scout-card-section" aria-label="ตั้งค่าการแจ้งเตือน">
          <div className="section-head">
            <h3>การแจ้งเตือน (Windows Toast &amp; Telegram Bot)</h3>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  await api.sendTestNotification();
                  return 'ส่งข้อความทดสอบการแจ้งเตือนแล้ว';
                })
              }
            >
              ส่งข้อความทดสอบ
            </button>
          </div>
          <div className="scout-notify-switches">
            <label className="scout-switch-item">
              <ThemeSwitch
                label="แจ้งเตือน Windows Toast"
                disabled={busy}
                checked={notify.windowsToastEnabled}
                onClick={() =>
                  void runAction(async () => {
                    await api.updateScoutNotifications({
                      revision: notify.revision,
                      windowsToastEnabled: !notify.windowsToastEnabled,
                      telegramEnabled: notify.telegramEnabled,
                      notifyOnScoutCaptcha: notify.notifyOnScoutCaptcha,
                      notifyOnAllExhausted: notify.notifyOnAllExhausted,
                      notifyOnNewProducts: notify.notifyOnNewProducts,
                    });
                    return 'อัปเดตการแจ้งเตือน Windows Toast แล้ว';
                  })
                }
              />
              <span>แจ้งเตือน Windows Toast</span>
            </label>
            <label className="scout-switch-item">
              <ThemeSwitch
                label="แจ้งเมื่อสลับ Scout เพราะ CAPTCHA"
                disabled={busy}
                checked={notify.notifyOnScoutCaptcha}
                onClick={() =>
                  void runAction(async () => {
                    await api.updateScoutNotifications({
                      revision: notify.revision,
                      windowsToastEnabled: notify.windowsToastEnabled,
                      telegramEnabled: notify.telegramEnabled,
                      notifyOnScoutCaptcha: !notify.notifyOnScoutCaptcha,
                      notifyOnAllExhausted: notify.notifyOnAllExhausted,
                      notifyOnNewProducts: notify.notifyOnNewProducts,
                    });
                    return 'อัปเดตการแจ้งเตือน CAPTCHA Failover แล้ว';
                  })
                }
              />
              <span>แจ้งเมื่อสลับ Scout เพราะ CAPTCHA</span>
            </label>
            <label className="scout-switch-item">
              <ThemeSwitch
                label="แจ้งสรุปสินค้ามาใหม่รายวัน"
                disabled={busy}
                checked={notify.notifyOnNewProducts}
                onClick={() =>
                  void runAction(async () => {
                    await api.updateScoutNotifications({
                      revision: notify.revision,
                      windowsToastEnabled: notify.windowsToastEnabled,
                      telegramEnabled: notify.telegramEnabled,
                      notifyOnScoutCaptcha: notify.notifyOnScoutCaptcha,
                      notifyOnAllExhausted: notify.notifyOnAllExhausted,
                      notifyOnNewProducts: !notify.notifyOnNewProducts,
                    });
                    return 'อัปเดตการแจ้งสรุปสินค้ามาใหม่แล้ว';
                  })
                }
              />
              <span>แจ้งสรุปสินค้ามาใหม่รายวัน</span>
            </label>
            <label className="scout-switch-item">
              <ThemeSwitch
                label="เปิดใช้ Telegram Bot"
                disabled={busy || !notify.telegramConfigured}
                checked={notify.telegramEnabled}
                onClick={() =>
                  void runAction(async () => {
                    await api.updateScoutNotifications({
                      revision: notify.revision,
                      windowsToastEnabled: notify.windowsToastEnabled,
                      telegramEnabled: !notify.telegramEnabled,
                      notifyOnScoutCaptcha: notify.notifyOnScoutCaptcha,
                      notifyOnAllExhausted: notify.notifyOnAllExhausted,
                      notifyOnNewProducts: notify.notifyOnNewProducts,
                    });
                    return 'อัปเดตสถานะ Telegram Bot แล้ว';
                  })
                }
              />
              <span>Telegram Bot ({notify.telegramConfigured ? `ตั้งค่าแล้ว · ${notify.telegramChatIdMasked ?? 'DPAPI'}` : 'ยังไม่ตั้งค่า'})</span>
            </label>
          </div>
          <form
            className="scout-telegram-form"
            onSubmit={e => {
              e.preventDefault();
              if (!tgToken.trim() || !tgChatId.trim()) return;
              void runAction(async () => {
                await api.saveTelegramConfig(tgToken.trim(), tgChatId.trim(), crypto.randomUUID());
                setTgToken('');
                setTgChatId('');
                return 'บันทึกการตั้งค่า Telegram Bot (เข้ารหัส DPAPI) แล้ว';
              });
            }}
          >
            <input
              aria-label="Telegram Bot Token"
              type="password"
              placeholder="Bot Token (เช่น 123456:ABC...)"
              value={tgToken}
              disabled={busy}
              onChange={e => setTgToken(e.target.value)}
            />
            <input
              aria-label="Telegram Chat ID"
              placeholder="Chat ID (เช่น -100123456789)"
              value={tgChatId}
              disabled={busy}
              onChange={e => setTgChatId(e.target.value)}
            />
            <button type="submit" disabled={busy || !tgToken.trim() || !tgChatId.trim()}>บันทึก Telegram</button>
            {notify.telegramConfigured && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    await api.deleteTelegramConfig();
                    return 'ลบข้อมูล Telegram Bot แล้ว';
                  })
                }
              >
                ลบ Telegram
              </button>
            )}
          </form>
        </div>
      )}

      {cookieTarget && (
        <InsightDialog title={`วาง Cookie บัญชีรอง · ${cookieTarget.label}`} onClose={() => { setCookieTarget(null); setError(''); }}>
          {error && <div className="alert" role="alert"><ErrorNotice message={error} /></div>}
          <p className="muted">รองรับ Cookie-Editor JSON หรือ Cookie Header · ระบบจะตรวจสอบไม่ให้ซ้ำกับ 6 ช่องทำเงิน และเข้ารหัสด้วย Windows DPAPI</p>
          <textarea
            aria-label="วาง Cookie บัญชีสแกน"
            rows={5}
            value={cookieInput}
            placeholder="วาง JSON จาก Cookie-Editor หรือ SPC_EC=...; SPC_ST=..."
            disabled={busy}
            onChange={e => setCookieInput(e.target.value)}
          />
          <div className="button-row">
            <button
              type="button"
              className="workspace-primary"
              disabled={busy || !cookieInput.trim()}
              onClick={() =>
                void runAction(async () => {
                  await api.saveScoutCookie(cookieTarget.scoutId, cookieTarget.revision, cookieInput, crypto.randomUUID());
                  setCookieTarget(null);
                  setCookieInput('');
                  return `ยืนยันและบันทึก Cookie สำหรับ ${cookieTarget.label} แล้ว`;
                })
              }
            >
              ตรวจสอบและบันทึก Cookie
            </button>
            {cookieTarget.cookieConfigured && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    await api.deleteScoutCookie(cookieTarget.scoutId, cookieTarget.revision);
                    setCookieTarget(null);
                    return `ลบ Cookie ของ ${cookieTarget.label} แล้ว`;
                  })
                }
              >
                ลบ Cookie เดิม
              </button>
            )}
          </div>
        </InsightDialog>
      )}

      {proxyTarget && (
        <InsightDialog title={`ตั้งค่า Proxy เข้ารหัส · ${proxyTarget.label}`} onClose={() => { setProxyTarget(null); setError(''); }}>
          {error && <div className="alert" role="alert"><ErrorNotice message={error} /></div>}
          <p className="muted">ระบุ HTTP/SOCKS5 Proxy เฉพาะบัญชีนี้ (เว้นว่างหรือกดล้างเพื่อใช้ IP เครื่องโดยตรง) · ค่าที่บันทึกจะถูกเข้ารหัส DPAPI และไม่แสดงกลับในหน้าเว็บ</p>
          <input
            aria-label="Proxy URL"
            placeholder="http://user:pass@host:port หรือ socks5://host:port"
            value={proxyInput}
            disabled={busy}
            onChange={e => setProxyInput(e.target.value)}
          />
          <div className="button-row">
            <button
              type="button"
              className="workspace-primary"
              disabled={busy || !proxyInput.trim()}
              onClick={() =>
                void runAction(async () => {
                  await api.updateScout(proxyTarget.scoutId, { revision: proxyTarget.revision, proxyUrl: proxyInput.trim() });
                  setProxyTarget(null);
                  return `บันทึก Proxy สำหรับ ${proxyTarget.label} แล้ว`;
                })
              }
            >
              บันทึก Proxy
            </button>
            {proxyTarget.proxyConfigured && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    await api.updateScout(proxyTarget.scoutId, { revision: proxyTarget.revision, proxyUrl: null });
                    setProxyTarget(null);
                    return `ล้าง Proxy ของ ${proxyTarget.label} แล้ว`;
                  })
                }
              >
                ล้าง Proxy
              </button>
            )}
          </div>
        </InsightDialog>
      )}

      {recoveryTarget && (
        <InsightDialog title={`กู้คืน / แก้ CAPTCHA · ${recoveryTarget.label}`} onClose={() => { setRecoveryTarget(null); setError(''); }}>
          {error && <div className="alert" role="alert"><ErrorNotice message={error} /></div>}
          {notice && <p className="success" role="status">{notice}</p>}
          <div className="scout-recovery-steps">
            <p><strong>สถานะปัจจุบัน:</strong> {statusLabels[recoveryTarget.status]}</p>
            {recoveryTarget.captchaStoreKey && <p><strong>ร้านที่พบปัญหา:</strong> {recoveryTarget.captchaStoreKey}</p>}
            {recoveryTarget.captchaReason && <p><strong>สาเหตุ:</strong> {recoveryTarget.captchaReason}</p>}
            <p className="muted">ขั้นตอน: 1) กดเปิดโปรไฟล์ Chrome แยกของบัญชีนี้ → 2) แก้ CAPTCHA หรือเข้าสู่ระบบ Shopee ให้เรียบร้อย → 3) กดยืนยันแก้แล้วเพื่อให้บัญชีกลับเข้าคิวพร้อมสแกน</p>
            <div className="button-row">
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    const opened = await api.openScoutProfile(recoveryTarget.scoutId);
                    return `เปิดโปรไฟล์แยกของ ${recoveryTarget.label} แล้ว (PID ${opened.pid})`;
                  })
                }
              >
                เปิดโปรไฟล์แก้ CAPTCHA
              </button>
              <button
                type="button"
                className="workspace-primary"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    await api.markScoutReady(recoveryTarget.scoutId, true);
                    setRecoveryTarget(null);
                    return `ยืนยันและปลดพัก ${recoveryTarget.label} กลับเป็นพร้อมสแกนแล้ว`;
                  })
                }
              >
                ยืนยันแก้แล้ว
              </button>
            </div>
          </div>
        </InsightDialog>
      )}
    </section>
  );
}
