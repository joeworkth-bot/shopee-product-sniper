import {ErrorNotice} from '../ErrorNotice';
import {displayDateTime} from '../display-time.js';
import {useDrawerBusy} from './WorkspaceChrome';
import { useEffect, useState } from 'react';
import { ApiError, type BackupManifest, type DiagnosticRetention, type LocalApi } from '../api';

function message(error: unknown) {
  if (error instanceof ApiError) return `Local API: ${error.code} (${error.status})`;
  return error instanceof Error ? error.message : String(error);
}
function size(bytes: number) { return new Intl.NumberFormat('th-TH', {maximumFractionDigits: 1}).format(bytes / 1024 / 1024) + ' MB'; }

export function BackupSettings({ api }: {api: LocalApi}) {
  const [backups, setBackups] = useState<BackupManifest[]>([]);
  const [invalidCount, setInvalidCount] = useState(0);
  const [selected, setSelected] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [retention, setRetention] = useState<DiagnosticRetention | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [maintenance, setMaintenance] = useState(false);
  async function refresh() {
    const result = await api.backups(); setBackups(result.backups); setInvalidCount(result.invalidCount);
    setSelected(current => current || result.backups[0]?.backupId || '');
  }
  useEffect(() => { let mounted = true; void Promise.all([api.backups(), api.diagnosticRetention()]).then(([status, preview]) => {
    if (!mounted) return; setBackups(status.backups); setInvalidCount(status.invalidCount); setSelected(status.backups[0]?.backupId ?? ''); setRetention(preview);
  }).catch(cause => { if (mounted) setError(message(cause)); }); return () => { mounted = false; }; }, [api]);
  async function run(action: () => Promise<void>) {
    if (busy || maintenance) return; setBusy(true); setFeedback(''); setError('');
    try { await action(); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  useDrawerBusy(busy);
  return <section className="panel backup-panel" aria-label="สำรองและกู้คืนข้อมูลสแกนและคัดสินค้า">
    <div className="section-head"><div><h2>สำรองและกู้คืนข้อมูลสแกนและคัดสินค้า</h2>
      <p className="muted">สำรองฐานข้อมูล Collector / การคัดสินค้า / ประวัติการใช้ · ไม่ใช่ชุดกู้คืนคอนเทนต์ครบระบบ</p></div>
      <span className={`status ${maintenance ? 'paused' : ''}`}>{maintenance ? 'MAINTENANCE' : 'HOST ONLINE'}</span></div>
    <div className="backup-coverage" role="note"><strong>ขอบเขต Backup ปัจจุบัน</strong><p>รวมข้อมูลสแกน คะแนน ชุดคัด Shortlist และประวัติการใช้ในฐานข้อมูลหลัก</p><p>ไม่รวมฐานข้อมูล Content Studio, คิว/หลักฐานส่งผ่าน Android, ไฟล์วิดีโอ, browser profile, cookies หรือ Local token · อย่าใช้ชุดนี้เป็นหลักฐานว่ากู้คืนทั้งระบบได้</p></div>
    {maintenance ? <div className="notice" role="status"><strong>Host กำลังหยุดเพื่อ Restore</strong><p>หน้าเว็บจะเชื่อมต่อไม่ได้ระหว่าง maintenance และระบบจะไม่ Resume หรือเริ่ม Host เอง ใช้คำสั่ง <code>restore-recover</code> เมื่อกู้คืนล้มเหลว หรือ <code>restore-resume</code> หลังตรวจ session แล้วจึงสั่ง start เองตามคู่มือ</p></div> :
      <div className="backup-grid"><div><h3>สร้างข้อมูลสำรอง</h3><p className="muted">ใช้ SQLite Backup API และเผยแพร่เมื่อ checksum/integrity ผ่าน</p>
        <div className="actions"><button type="button" disabled={busy} onClick={() => void run(async () => {
          const result = await api.backup(); setFeedback(`สร้าง backup ${result.manifest.backupId} แล้ว`); await refresh(); setSelected(result.manifest.backupId);
        })}>สำรองข้อมูลตอนนี้</button><button type="button" disabled={busy} onClick={() => void run(refresh)}>อ่านรายการใหม่</button></div>
        {invalidCount > 0 && <p className="notice">พบไฟล์ backup ที่ validation ไม่ผ่าน {invalidCount} รายการ และจะไม่เสนอให้ Restore</p>}
        <label>ชุดสำรองที่มีรายการกำกับสมบูรณ์<select aria-label="ชุดสำรองที่มีรายการกำกับสมบูรณ์" value={selected} onChange={event => {setSelected(event.target.value); setConfirmation('');}}>
          <option value="">ยังไม่มี backup</option>{backups.map(backup => <option key={backup.backupId} value={backup.backupId}>{displayDateTime(backup.createdAt, true)} · {backup.kind} · {size(backup.bytes)}</option>)}</select></label>
        {selected && <div className="manifest-card"><code>{selected}</code><small>schema {backups.find(item => item.backupId === selected)?.schemaVersion} · ตรวจ checksum/integrity ซ้ำก่อน restore</small></div>}</div>
      <div><h3>กู้คืนข้อมูล</h3><p className="muted">ระบบตรวจรายการกำกับข้อมูลสำรองซ้ำ แล้วปิด scanner/API ก่อนสลับฐานข้อมูล และเก็บ safety copy ของข้อมูลปัจจุบัน</p>
        <label>พิมพ์ Backup ID เพื่อยืนยัน<input aria-label="ยืนยัน Backup ID" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" /></label>
        <button className="danger-action" type="button" disabled={busy || !selected || confirmation !== selected} onClick={() => void run(async () => {
          const result = await api.restore(selected, confirmation); if (result.autoResume !== false || !result.maintenance) throw new Error('Restore response violated maintenance contract');
          setMaintenance(true); setFeedback('รับคำขอ Restore แล้ว; รอ Host หยุดและตรวจผลก่อน Resume');
        })}>หยุดระบบเพื่อแทนที่ข้อมูลสแกนจากชุดสำรอง</button><p className="muted">ปุ่มนี้ไม่ Resume และไม่เปิด Host กลับอัตโนมัติ</p></div></div>}
    <div className="retention"><h3>จัดการไฟล์ตรวจระบบ</h3><p className="muted">เฉพาะ diagnostics/logs, traces และ screenshots: สูงสุด 14 วันหรือ 1 GB; ไม่แตะ backup, restore, profile, business history หรือ acceptance evidence</p>
      {retention && <p>พรีวิว: {retention.removed.length} ไฟล์ / {size(retention.removedBytes)} · คงเหลือ {size(retention.retainedBytes)}{!retention.capSatisfied && ' (มีไฟล์ active ที่ห้ามลบ)'}</p>}
      <div className="actions"><button type="button" disabled={busy || maintenance} onClick={() => void run(async () => setRetention(await api.diagnosticRetention(true)))}>ดูรายการก่อนล้าง</button>
        <button type="button" disabled={busy || maintenance || !retention?.removed.length} onClick={() => void run(async () => {setRetention(await api.diagnosticRetention(false)); setFeedback('ลบไฟล์ตรวจระบบตามรายการที่ตรวจแล้ว');})}>ลบไฟล์ตรวจระบบตามรายการที่ตรวจแล้ว</button></div></div>
    {feedback && <p className="success" role="status">{feedback}</p>}{error && <p className="alert" role="alert"><ErrorNotice message={error}/></p>}
  </section>;
}
