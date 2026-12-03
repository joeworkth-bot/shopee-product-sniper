import {useEffect,useState} from 'react';
import {displayDateTime} from '../display-time.js';
import type { Job, Round, Store, ActiveScanCooldown } from '../api';

export function useCooldownSeconds(cooldown?: ActiveScanCooldown | null): number | null {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!cooldown) return;
    const timer = setInterval(() => setTick(t => t + 1), 1000);
    return () => clearInterval(timer);
  }, [cooldown?.endsAt]);
  if (!cooldown) return null;
  const maxSec = Math.max(0, Math.round(cooldown.totalMs / 1000));
  const endMs = Date.parse(cooldown.endsAt);
  if (!Number.isFinite(endMs)) return maxSec;
  return Math.min(maxSec, Math.max(0, Math.ceil((endMs - Date.now()) / 1000)));
}

function failureLabel(reason: string): string {
  const labels: Record<string, string> = {
    'no-extra-comm': 'ข้ามร้านอัตโนมัติ: สแกนครบ 5 หน้าแรกแล้วไม่พบสินค้า ExtraComm',
    'dom-changed': 'อ่านโครงสร้างรายการสินค้าไม่ได้',
    'captcha-required': 'รอให้ผ่าน CAPTCHA ใน Chrome แล้วจึง ทำงานต่อ',
    'login-required': 'รอเข้าสู่ระบบ Shopee',
    'setup-required': 'ต้องตรวจการเชื่อมต่อส่วนขยายหรือการตั้งค่าหน้า Shopee',
    'sort-unverified': 'ยังยืนยันการเรียงสินค้าล่าสุดไม่ได้',
    'navigation-failed': 'เปิดหน้าร้านไม่สำเร็จ',
    'time-budget': 'หมดเวลาสแกนร้าน',
    'access-denied': 'Shopee ปฏิเสธการเข้าถึง',
  };
  return labels[reason] ? `${labels[reason]} (${reason})` : reason;
}

export function ScanProgress({ round, jobs, stores, cooldown }: {round: Round | null; jobs: Job[]; stores: Store[]; cooldown?: ActiveScanCooldown | null}) {
  // Older rounds did not persist startedAt; use their recorded job starts without rewriting history.
  const startedAt = round?.startedAt ?? jobs.map(job => job.startedAt).filter((at): at is string => Boolean(at)).sort()[0];
  const startLabel = startedAt ? displayDateTime(startedAt, true)
    : round?.status === 'queued' ? 'ยังไม่เริ่ม' : 'ไม่ทราบเวลาเริ่ม';
  const nextStoreName = cooldown ? (stores.find(s => s.key === cooldown.nextStoreKey)?.name ?? cooldown.nextStoreKey) : null;
  const remainingSec = useCooldownSeconds(cooldown);
  return <section className="panel" aria-label="สถานะการสแกน"><div className="section-head"><div><span className="eyebrow">SCAN STATUS</span><h2>ความคืบหน้าการสแกน</h2></div>
    <span className={`status ${round?.status ?? 'missing'}`}>{round?.status ?? 'ยังไม่มีรอบสแกน'}</span></div>
    {cooldown && <p className="status" role="status">กำลังพักสแกนระหว่างร้าน ({Math.round(cooldown.totalMs / 1000)} วินาที · เหลืออีก {remainingSec ?? 0} วินาที) ก่อนเริ่มร้าน {nextStoreName} · สิ้นสุด {displayDateTime(cooldown.endsAt, true)}</p>}
    {round ? <><p>รอบ {round.slot ?? round.roundId} · เริ่ม {startLabel}</p>
      {round.failureReason && <p className="alert">สาเหตุ: {failureLabel(round.failureReason)}</p>}
      <div className="progress-list">{jobs.map(job => <div className="progress-row" key={job.jobId}><strong>{stores.find(store => store.key === job.storeKey)?.name ?? job.storeKey}</strong>
        <span>{job.failureReason === 'no-extra-comm' ? 'ข้ามร้าน (ไม่มี ExtraComm)' : job.status}</span><span>{job.observationCount} รายการ</span>{job.failureReason && <small>{failureLabel(job.failureReason)}</small>}</div>)}</div></>
      : <p className="muted">เชื่อมต่อสำเร็จ แต่ยังไม่มีรอบสแกนปกติ</p>}
  </section>;
}
