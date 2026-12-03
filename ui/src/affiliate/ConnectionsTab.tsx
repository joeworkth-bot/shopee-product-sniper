import { useEffect, useState } from 'react';
import { ApiError } from '../api';
import { displayDateTime } from '../display-time';
import { WorkspaceDrawer } from '../components/WorkspaceChrome';
import { ThemeSwitch } from '../components/ThemeSwitch';
import {
  isValidAutoSyncTimeIct,
  type ConnectionAccountItem,
  type ConnectionsResponse,
} from '../../../src/affiliate/types';
import type { AffiliateApi } from './api';
import { accountOriginLabel, formatBaht, sessionStatusInfo } from './model';

interface ConnectionsTabProps {
  affiliateApi: AffiliateApi;
  data: ConnectionsResponse | null;
  loading: boolean;
  syncBusy: boolean;
  onChanged: () => Promise<void>;
  onSyncAccount: (accountId: string, lookbackDays: 14 | 30 | 90) => void;
}

export function ConnectionsTab({
  affiliateApi,
  data,
  loading,
  syncBusy,
  onChanged,
  onSyncAccount,
}: ConnectionsTabProps) {
  const [lookbacks, setLookbacks] = useState<Record<string, 14 | 30 | 90>>({});
  const [cookieTarget, setCookieTarget] = useState<ConnectionAccountItem | null>(null);
  const [cookieInput, setCookieInput] = useState('');
  const [showRawCookie, setShowRawCookie] = useState(false);
  const [pendingConfirmUsername, setPendingConfirmUsername] = useState<string | null>(null);
  const [cookieSaving, setCookieSaving] = useState(false);
  const [cookieError, setCookieError] = useState('');
  const [statusNotice, setStatusNotice] = useState('');

  const [deleteTarget, setDeleteTarget] = useState<ConnectionAccountItem | null>(null);
  const [deletingCookie, setDeletingCookie] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const [addExternalOpen, setAddExternalOpen] = useState(false);
  const [externalLabel, setExternalLabel] = useState('');
  const [addingExternal, setAddingExternal] = useState(false);
  const [externalError, setExternalError] = useState('');

  const [editTarget, setEditTarget] = useState<ConnectionAccountItem | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editArchived, setEditArchived] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState('');

  const [autoEnabled, setAutoEnabled] = useState(false);
  const [autoTime, setAutoTime] = useState('06:30');
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [settingsSaved, setSettingsSaved] = useState('');

  useEffect(() => {
    if (data?.syncSettings) {
      setAutoEnabled(data.syncSettings.autoSyncEnabled);
      setAutoTime(data.syncSettings.autoSyncTimeIct);
    }
  }, [data?.syncSettings?.revision]);

  const closeCookieDrawer = () => {
    setCookieInput('');
    setShowRawCookie(false);
    setPendingConfirmUsername(null);
    setCookieError('');
    setCookieTarget(null);
  };

  const submitCookie = async (confirmUsername?: string) => {
    if (!cookieTarget) return;
    setCookieSaving(true);
    setCookieError('');
    try {
      const res = await affiliateApi.saveCookie(cookieTarget.affiliateAccountId, {
        revision: cookieTarget.revision,
        cookieInput,
        ...(confirmUsername ? { confirmUsername } : {}),
      });
      setCookieInput('');
      setPendingConfirmUsername(null);
      setCookieTarget(null);
      setStatusNotice(
        `บันทึก Cookie แบบเข้ารหัส DPAPI สำหรับ "${res.account.displayLabel}" (@${res.account.verifiedUsername ?? '—'}) แล้ว` +
        (res.strippedCount > 0 ? ` · ตัด Cookie ติดตามออก ${res.strippedCount} รายการ` : ''),
      );
      await onChanged();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'USERNAME_CONFIRMATION_REQUIRED') {
        const detected = typeof error.details?.detectedUsername === 'string' ? error.details.detectedUsername : '';
        setPendingConfirmUsername(detected || null);
        setCookieError(error.serverMessage ?? 'กรุณายืนยันชื่อบัญชี Shopee ที่ตรวจพบก่อนบันทึก');
      } else if (error instanceof ApiError) {
        setCookieError(error.serverMessage ?? `บันทึก Cookie ไม่สำเร็จ (${error.code})`);
      } else {
        setCookieError(error instanceof Error ? error.message : 'บันทึก Cookie ไม่สำเร็จ');
      }
    } finally {
      setCookieSaving(false);
    }
  };

  const confirmDeleteCookie = async () => {
    if (!deleteTarget) return;
    setDeletingCookie(true);
    setDeleteError('');
    try {
      await affiliateApi.deleteCookie(deleteTarget.affiliateAccountId, deleteTarget.revision);
      setStatusNotice(`ลบไฟล์ Cookie ของ "${deleteTarget.displayLabel}" แล้ว · ประวัติค่าคอมมิชชั่นและคำสั่งซื้อเดิมยังอยู่ครบถ้วน`);
      setDeleteTarget(null);
      await onChanged();
    } catch (error) {
      setDeleteError(error instanceof ApiError ? (error.serverMessage ?? error.code) : 'ลบ Cookie ไม่สำเร็จ');
    } finally {
      setDeletingCookie(false);
    }
  };

  const submitAddExternal = async () => {
    const trimmed = externalLabel.trim();
    if (!trimmed) {
      setExternalError('กรุณาระบุชื่อเรียกบัญชีนอกระบบ');
      return;
    }
    setAddingExternal(true);
    setExternalError('');
    try {
      const created = await affiliateApi.createExternalAccount(trimmed);
      setExternalLabel('');
      setAddExternalOpen(false);
      setStatusNotice(`เพิ่มบัญชีนอกระบบ "${created.account.displayLabel}" แล้ว — ขั้นถัดไปกด "ใส่ Cookie"`);
      await onChanged();
    } catch (error) {
      setExternalError(error instanceof ApiError ? (error.serverMessage ?? error.code) : 'เพิ่มบัญชีไม่สำเร็จ');
    } finally {
      setAddingExternal(false);
    }
  };

  const submitEditExternal = async () => {
    if (!editTarget) return;
    const trimmed = editLabel.trim();
    if (!trimmed) {
      setEditError('กรุณาระบุชื่อบัญชี');
      return;
    }
    setSavingEdit(true);
    setEditError('');
    try {
      await affiliateApi.updateAccount(editTarget.affiliateAccountId, {
        revision: editTarget.revision,
        displayLabel: trimmed,
        archived: editArchived,
      });
      setStatusNotice(`อัปเดตบัญชี "${trimmed}" แล้ว`);
      setEditTarget(null);
      await onChanged();
    } catch (error) {
      setEditError(error instanceof ApiError ? (error.serverMessage ?? error.code) : 'บันทึกไม่สำเร็จ');
    } finally {
      setSavingEdit(false);
    }
  };

  const autoTimeValid = isValidAutoSyncTimeIct(autoTime);

  const submitSettings = async () => {
    if (!data) return;
    if (!autoTimeValid) {
      setSettingsError('เวลาซิงก์อัตโนมัติต้องอยู่ในรูปแบบ HH:MM และอยู่นอกช่วง 00:00–00:30 (เวลาไทย)');
      return;
    }
    setSavingSettings(true);
    setSettingsError('');
    setSettingsSaved('');
    try {
      await affiliateApi.updateSettings({
        revision: data.syncSettings.revision,
        autoSyncEnabled: autoEnabled,
        autoSyncTimeIct: autoTime,
      });
      setSettingsSaved('บันทึกการตั้งค่าการซิงก์อัตโนมัติแล้ว');
      await onChanged();
    } catch (error) {
      setSettingsError(error instanceof ApiError ? (error.serverMessage ?? error.code) : 'บันทึกการตั้งค่าไม่สำเร็จ');
    } finally {
      setSavingSettings(false);
    }
  };

  if (loading && !data) {
    return <p role="status">กำลังอ่านรายการบัญชีและการเชื่อมต่อ Cookie…</p>;
  }

  const accounts = data?.accounts ?? [];

  return (
    <>
      {statusNotice && (
        <div className="sd-coverage" role="status">
          <span>{statusNotice}</span>
          <button type="button" onClick={() => setStatusNotice('')}>รับทราบ</button>
        </div>
      )}

      <section className="sd-panel" aria-label="การเชื่อมต่อ Cookie บัญชีในระบบและบัญชีนอกระบบ">
        <div className="sd-panel-head">
          <div>
            <h2>บัญชี Shopee Affiliate ทั้งหมด ({accounts.length} บัญชี)</h2>
            <p className="sd-muted" style={{ margin: '4px 0 0' }}>
              ดึงบัญชีในระบบอัตโนมัติจากหน้า "โทรศัพท์และช่อง" (รวมช่องเก็บถาวร) พร้อมรองรับการเพิ่มบัญชีนอกระบบ
            </p>
          </div>
          <button
            type="button"
            className="sd-btn-primary"
            onClick={() => {
              setExternalLabel('');
              setExternalError('');
              setAddExternalOpen(true);
            }}
          >
            + เพิ่มบัญชีนอกระบบ
          </button>
        </div>

        <div className="sd-table-scroll" tabIndex={0}>
          <table className="sd-table">
            <thead>
              <tr>
                <th>ชื่อช่อง / บัญชี</th>
                <th>บัญชีที่ยืนยัน</th>
                <th>สถานะ Cookie</th>
                <th>ซิงก์ล่าสุด / เพดาน Cap</th>
                <th>ช่วงดึงย้อนหลัง</th>
                <th>จัดการ</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map(acc => {
                const st = sessionStatusInfo(acc.sessionStatus);
                const selectedLookback = lookbacks[acc.affiliateAccountId] ?? (acc.lastSuccessAt ? 14 : 30);
                return (
                  <tr key={acc.affiliateAccountId}>
                    <td>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                        <strong>{acc.displayLabel}</strong>
                        <span className={`sd-badge ${acc.accountOrigin === 'v2' ? 'sd-badge-v2' : 'sd-badge-ext'}`}>
                          {accountOriginLabel(acc.accountOrigin)}
                        </span>
                        {acc.archived && <span className="sd-badge">เก็บถาวร</span>}
                        {acc.channelState && acc.channelState !== 'ACTIVE' && (
                          <span className="sd-badge">{acc.channelState}</span>
                        )}
                      </div>
                      <small className="sd-muted">
                        {acc.channelId ? `ช่องในระบบ: ${acc.channelId}` : acc.affiliateAccountId}
                        {acc.channelPublishingAccountId ? ` · ผูกกับ @${acc.channelPublishingAccountId}` : ''}
                      </small>
                    </td>
                    <td>
                      {acc.verifiedUsername ? (
                        <div>
                          <strong>@{acc.verifiedUsername}</strong>
                          <small className="sd-muted" style={{ display: 'block' }}>
                            Affiliate ID: {acc.shopeeAffiliateId ?? '—'}
                          </small>
                        </div>
                      ) : (
                        <span className="sd-muted">ยังไม่ยืนยัน</span>
                      )}
                    </td>
                    <td>
                      <span className={`sd-badge sd-badge-${st.tone}`}>{st.label}</span>
                      {acc.cookieUpdatedAt && acc.cookieConfigured && (
                        <small className="sd-muted" style={{ display: 'block' }}>
                          อัปเดต {displayDateTime(acc.cookieUpdatedAt)}
                        </small>
                      )}
                      {acc.lastErrorMessage && (
                        <small style={{ display: 'block', color: '#FFA4AC', maxWidth: 260 }}>
                          {acc.lastErrorMessage}
                        </small>
                      )}
                    </td>
                    <td>
                      <div>{acc.lastSuccessAt ? displayDateTime(acc.lastSuccessAt) : 'ยังไม่เคยซิงก์'}</div>
                      <small className="sd-muted">
                        Cap: {acc.checkoutCapMicro !== null ? formatBaht(acc.checkoutCapMicro) : '—'}
                      </small>
                    </td>
                    <td>
                      <select
                        aria-label={`ช่วงดึงข้อมูล ${acc.displayLabel}`}
                        value={selectedLookback}
                        onChange={e =>
                          setLookbacks(prev => ({
                            ...prev,
                            [acc.affiliateAccountId]: Number(e.target.value) as 14 | 30 | 90,
                          }))
                        }
                      >
                        <option value={14}>14 วันล่าสุด</option>
                        <option value={30}>30 วันล่าสุด</option>
                        <option value={90}>90 วัน (ย้อนหลัง)</option>
                      </select>
                    </td>
                    <td>
                      <div className="sd-inline-actions">
                        <button
                          type="button"
                          disabled={!acc.cookieConfigured || syncBusy}
                          onClick={() => onSyncAccount(acc.affiliateAccountId, selectedLookback)}
                        >
                          ซิงก์ช่องนี้
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCookieTarget(acc);
                            setCookieInput('');
                            setShowRawCookie(false);
                            setPendingConfirmUsername(null);
                            setCookieError('');
                          }}
                        >
                          {acc.cookieConfigured ? 'อัปเดต Cookie' : 'ใส่ Cookie'}
                        </button>
                        {acc.cookieConfigured && (
                          <button
                            type="button"
                            onClick={() => {
                              setDeleteTarget(acc);
                              setDeleteError('');
                            }}
                          >
                            ลบ Cookie
                          </button>
                        )}
                        {acc.accountOrigin === 'external' && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditTarget(acc);
                              setEditLabel(acc.displayLabel);
                              setEditArchived(acc.archived);
                              setEditError('');
                            }}
                          >
                            แก้ไข
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="sd-panel" aria-label="ตั้งค่าซิงก์อัตโนมัติรายวัน">
        <div className="sd-panel-head">
          <div>
            <h3>ซิงก์อัตโนมัติวันละ 1 ครั้ง (ตัวเลือกเสริม · ค่าเริ่มต้นปิด)</h3>
            <p className="sd-muted" style={{ margin: '4px 0 0' }}>
              ซิงก์ทีละ 1 บัญชีแบบเว้นช่วงสุ่ม 15–45 วินาที · ห้ามตั้งเวลาในช่วง 00:00–00:30 (เวลาไทย) และจะเลื่อนอัตโนมัติหากระบบสแกนกำลังทำงาน
            </p>
          </div>
        </div>

        <div className="sd-settings-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <ThemeSwitch
              label="ซิงก์อัตโนมัติวันละ 1 ครั้ง"
              checked={autoEnabled}
              onClick={() => setAutoEnabled(v => !v)}
            />
            <span>{autoEnabled ? 'เปิดใช้งาน (วันละ 1 ครั้ง)' : 'ปิดอยู่ (ซิงก์ด้วยปุ่มเองเท่านั้น)'}</span>
          </div>

          <label>
            เวลาซิงก์ (เวลาไทย ICT)
            <input
              type="time"
              aria-label="เวลาซิงก์ (เวลาไทย ICT)"
              aria-invalid={!autoTimeValid}
              value={autoTime}
              onChange={e => setAutoTime(e.target.value)}
            />
          </label>

          <button
            type="button"
            disabled={savingSettings || !autoTimeValid}
            onClick={() => void submitSettings()}
          >
            {savingSettings ? 'กำลังบันทึก…' : 'บันทึกการตั้งค่าซิงก์'}
          </button>
        </div>

        {!autoTimeValid && (
          <div className="sd-error-box" role="alert">
            เวลาซิงก์อัตโนมัติต้องอยู่นอกช่วง 00:00–00:30 (เวลาไทย) เพื่อไม่ชนรอบสแกนสินค้าเที่ยงคืน
          </div>
        )}
        {settingsError && <div className="sd-error-box" role="alert">{settingsError}</div>}
        {settingsSaved && <div className="sd-coverage" role="status">{settingsSaved}</div>}
        {data?.backupDisclosure && <div className="sd-disclosure">{data.backupDisclosure}</div>}
      </section>

      {cookieTarget && (
        <WorkspaceDrawer
          title={`${cookieTarget.cookieConfigured ? 'อัปเดต' : 'ใส่'} Cookie · ${cookieTarget.displayLabel}`}
          busy={cookieSaving}
          onClose={closeCookieDrawer}
        >
          <div className="sd-drawer-stack">
            <div className="sd-disclosure">
              <strong>ความปลอดภัยของ Cookie:</strong> ระบบอนุญาตเฉพาะคำขอ <code>GET</code> แบบอ่านอย่างเดียวไปยัง 5 API ของ{' '}
              <code>affiliate.shopee.co.th</code> เท่านั้น ตัด Cookie ติดตามโฆษณาออกอัตโนมัติ เข้ารหัสด้วย Windows Current-User DPAPI
              ลงไฟล์ส่วนตัว <code>private/shopee-affiliate/</code> และไม่เก็บหรือส่งออก Cookie ลง SQLite, log หรือ CSV
            </div>

            <details>
              <summary>วิธีคัดลอก Cookie จากเบราว์เซอร์ (รองรับทั้ง DevTools และ Cookie-Editor JSON)</summary>
              <ol style={{ margin: '8px 0 0', paddingLeft: 20, color: '#C2D0DC' }}>
                <li>ล็อกอินบัญชีนี้ที่ <code>https://affiliate.shopee.co.th</code></li>
                <li>วิธีที่ 1: เปิดส่วนขยาย <strong>Cookie-Editor</strong> แล้วกด <strong>Export → JSON</strong></li>
                <li>วิธีที่ 2: กด <code>F12</code> → แท็บ <strong>Network</strong> → คลิกคำขอ <code>profile</code> → คัดลอกค่า <code>Cookie:</code> ใน Request Headers</li>
                <li>นำมาวางในช่องด้านล่าง (ต้องมี <code>SPC_EC</code> และ <code>SPC_ST</code>)</li>
              </ol>
            </details>

            <label>
              วางข้อมูล Cookie (Cookie-Editor JSON หรือ Cookie Header)
              <textarea
                aria-label="ข้อมูล Cookie Shopee"
                className={'sd-cookie-textarea' + (showRawCookie ? '' : ' sd-cookie-masked')}
                value={cookieInput}
                autoComplete="off"
                spellCheck={false}
                placeholder="วาง JSON จาก Cookie-Editor หรือ SPC_EC=...; SPC_ST=...; ..."
                onChange={e => {
                  setCookieInput(e.target.value);
                  setPendingConfirmUsername(null);
                }}
              />
            </label>

            <div className="sd-inline-actions">
              <button type="button" onClick={() => setShowRawCookie(v => !v)}>
                {showRawCookie ? 'ซ่อนข้อความ Cookie' : 'แสดงข้อความ Cookie'}
              </button>
              <button
                type="button"
                className="sd-btn-primary"
                disabled={cookieSaving || !cookieInput.trim()}
                onClick={() => void submitCookie()}
              >
                {cookieSaving ? 'กำลังตรวจสอบกับ Shopee…' : 'ตรวจสอบและบันทึกแบบเข้ารหัส'}
              </button>
            </div>

            {cookieError && <div className="sd-error-box" role="alert">{cookieError}</div>}

            {pendingConfirmUsername && (
              <div className="sd-warning-box">
                <p style={{ margin: '0 0 8px' }}>
                  ช่องนี้ยังไม่ได้ผูกชื่อบัญชีอัปโหลดในระบบ แต่ตรวจพบว่า Cookie เป็นของบัญชี <strong>@{pendingConfirmUsername}</strong>
                </p>
                <button
                  type="button"
                  className="sd-btn-primary"
                  disabled={cookieSaving}
                  onClick={() => void submitCookie(pendingConfirmUsername)}
                >
                  ยืนยันผูกบัญชี @{pendingConfirmUsername} กับช่องนี้
                </button>
              </div>
            )}
          </div>
        </WorkspaceDrawer>
      )}

      {deleteTarget && (
        <WorkspaceDrawer title={`ลบ Cookie · ${deleteTarget.displayLabel}`} busy={deletingCookie} onClose={() => setDeleteTarget(null)}>
          <div className="sd-drawer-stack">
            <div className="sd-warning-box">
              การลบ Cookie จะลบไฟล์เข้ารหัส DPAPI ของบัญชีนี้ออกจากเครื่องทันที แต่จะ<strong>เก็บรักษาประวัติค่าคอมมิชชั่น คำสั่งซื้อ คลิก และรอบตรวจสอบยอดทั้งหมดไว้ครบถ้วน</strong>
            </div>
            {deleteError && <div className="sd-error-box" role="alert">{deleteError}</div>}
            <div className="sd-inline-actions">
              <button type="button" disabled={deletingCookie} onClick={() => setDeleteTarget(null)}>ยกเลิก</button>
              <button type="button" className="sd-btn-primary" disabled={deletingCookie} onClick={() => void confirmDeleteCookie()}>
                {deletingCookie ? 'กำลังลบ…' : 'ยืนยันลบ Cookie (เก็บประวัติเดิมไว้)'}
              </button>
            </div>
          </div>
        </WorkspaceDrawer>
      )}

      {addExternalOpen && (
        <WorkspaceDrawer title="เพิ่มบัญชีนอกระบบ" busy={addingExternal} onClose={() => setAddExternalOpen(false)}>
          <div className="sd-drawer-stack">
            <p className="sd-muted" style={{ margin: 0 }}>
              สำหรับบัญชี Shopee Affiliate ที่ไม่ได้ผูกกับช่องผลิตวิดีโอในระบบ สามารถติดตามยอดค่าคอมรวมได้ โดยจะติดป้าย "บัญชีนอกระบบ" และไม่นำไปหารรวมในตัวชี้วัด "฿ / คลิปที่ส่ง" ของบัญชีในระบบ
            </p>
            <label>
              ชื่อเรียกบัญชีนอกระบบ
              <input
                type="text"
                aria-label="ชื่อเรียกบัญชีนอกระบบ"
                maxLength={100}
                value={externalLabel}
                placeholder="เช่น บัญชีเพจ Facebook / บัญชีหลักส่วนตัว"
                onChange={e => setExternalLabel(e.target.value)}
              />
            </label>
            {externalError && <div className="sd-error-box" role="alert">{externalError}</div>}
            <div className="sd-inline-actions">
              <button type="button" disabled={addingExternal} onClick={() => setAddExternalOpen(false)}>ยกเลิก</button>
              <button type="button" className="sd-btn-primary" disabled={addingExternal} onClick={() => void submitAddExternal()}>
                {addingExternal ? 'กำลังสร้าง…' : 'สร้างบัญชีนอกระบบ'}
              </button>
            </div>
          </div>
        </WorkspaceDrawer>
      )}

      {editTarget && (
        <WorkspaceDrawer title={`แก้ไขบัญชีนอกระบบ · ${editTarget.displayLabel}`} busy={savingEdit} onClose={() => setEditTarget(null)}>
          <div className="sd-drawer-stack">
            <label>
              ชื่อเรียกบัญชี
              <input
                type="text"
                aria-label="ชื่อเรียกบัญชี"
                maxLength={100}
                value={editLabel}
                onChange={e => setEditLabel(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <input
                type="checkbox"
                checked={editArchived}
                onChange={e => setEditArchived(e.target.checked)}
              />
              <span>เก็บถาวรบัญชีนี้ (หยุดซิงก์อัตโนมัติ แต่เก็บประวัติเดิมไว้)</span>
            </label>
            {editError && <div className="sd-error-box" role="alert">{editError}</div>}
            <div className="sd-inline-actions">
              <button type="button" disabled={savingEdit} onClick={() => setEditTarget(null)}>ยกเลิก</button>
              <button type="button" className="sd-btn-primary" disabled={savingEdit} onClick={() => void submitEditExternal()}>
                {savingEdit ? 'กำลังบันทึก…' : 'บันทึกการแก้ไข'}
              </button>
            </div>
          </div>
        </WorkspaceDrawer>
      )}
    </>
  );
}
