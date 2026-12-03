import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type LocalApi } from '../api';
import { bangkokToday, displayDate, displayTime } from '../display-time';
import type { LiteAnalyticsReport, LitePeriod } from '../../../src/analytics/lite-types';
import {
  buildAnalyticsHash,
  buildLiteApiQuery,
  channelStatusMeta,
  daysBetweenInclusive,
  formatDiskGb,
  formatInt,
  formatPct,
  litePeriods,
  parseAnalyticsRoute,
  periodLabel,
  type AnalyticsRouteState,
} from './analytics-model';
import { TrendChart } from './TrendChart';
import { printLiteReport } from './print-report';
import './analytics.css';

const MAX_CUSTOM_DAYS = 90;

function KpiIcon({ kind }: { kind: 'upload' | 'video' | 'scan' | 'quota' }) {
  return (
    <svg className="an-kpi-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === 'upload' && <><path d="M12 16V4m0 0-4 4m4-4 4 4" /><path d="M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2" /></>}
      {kind === 'video' && <><rect x="3" y="6" width="14" height="12" rx="2" /><path d="m17 10 4-2.5v9L17 14Z" /></>}
      {kind === 'scan' && <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" /><path d="M12 2v3m0 14v3M2 12h3m14 0h3" /></>}
      {kind === 'quota' && <><path d="M12 20a8 8 0 1 0-8-8" /><path d="M12 12l4-3" /><circle cx="12" cy="12" r="1.5" fill="currentColor" /></>}
    </svg>
  );
}

export function AnalyticsPage({ api }: { api: LocalApi }) {
  const [hash, setHash] = useState(() => location.hash);
  const route = useMemo(() => parseAnalyticsRoute(hash), [hash]);
  const customIncomplete = route.period === 'custom' && (!route.from || !route.to);

  const [customOpen, setCustomOpen] = useState(route.period === 'custom');
  const [customFrom, setCustomFrom] = useState(() => route.from || bangkokToday());
  const [customTo, setCustomTo] = useState(() => route.to || bangkokToday());
  const [dateError, setDateError] = useState('');

  // On-demand fetch state: zero 15s polling and zero SSE refetch storms.
  const [data, setData] = useState<LiteAnalyticsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [exportingCsv, setExportingCsv] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    const onHash = () => setHash(location.hash);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    setCustomOpen(route.period === 'custom');
    if (route.from) setCustomFrom(route.from);
    if (route.to) setCustomTo(route.to);
    setDateError('');
  }, [route.period, route.from, route.to]);

  const navigate = useCallback((patch: Partial<AnalyticsRouteState>) => {
    const next: AnalyticsRouteState = { ...route, ...patch };
    if (next.period !== 'custom') {
      next.from = '';
      next.to = '';
    }
    const nextHash = buildAnalyticsHash(next);
    if (nextHash !== location.hash) {
      setHash(nextHash);
      location.hash = nextHash;
    }
  }, [route]);

  const apiQuery = useMemo(() => buildLiteApiQuery(route), [route]);

  useEffect(() => {
    if (customIncomplete) {
      setLoading(false);
      return;
    }
    const seq = ++reqSeq.current;
    const controller = new AbortController();
    setLoading(true);
    setErrorMsg('');

    api.request<LiteAnalyticsReport>(`/api/v1/analytics/lite?${apiQuery}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted || reqSeq.current !== seq) return;
        setData(result);
        setLoadedAt(Date.now());
      })
      .catch(error => {
        if (controller.signal.aborted || reqSeq.current !== seq) return;
        if (error instanceof ApiError) {
          if (error.status === 401) {
            setErrorMsg('Token ไม่ถูกต้องหรือหมดอายุ กรุณาเชื่อมต่อระบบใหม่');
          } else if (error.status === 403) {
            setErrorMsg('ที่อยู่หน้าเว็บนี้ไม่ได้รับอนุญาตให้เชื่อมต่อระบบ');
          } else if (error.code === 'report-range-too-large') {
            setErrorMsg(`เลือกช่วงเวลาได้สูงสุด ${MAX_CUSTOM_DAYS} วันต่อครั้ง เพื่อให้โหลดเร็วและเบาเครื่อง`);
          } else if (error.status === 400) {
            setErrorMsg('ช่วงเวลาหรือตัวกรองไม่ถูกต้อง กรุณาเลือกใหม่');
          } else {
            setErrorMsg(error.serverMessage ?? 'โหลดข้อมูลสถิติไม่สำเร็จ กรุณาลองอีกครั้ง');
          }
        } else {
          setErrorMsg('โหลดข้อมูลสถิติไม่สำเร็จ กรุณาลองอีกครั้ง');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && reqSeq.current === seq) {
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [api, apiQuery, customIncomplete, refreshTick]);

  const handleSelectPeriod = (period: LitePeriod) => {
    setDateError('');
    if (period === 'custom') {
      const today = bangkokToday();
      if (!customFrom) setCustomFrom(today);
      if (!customTo) setCustomTo(today);
      setCustomOpen(true);
      return;
    }
    setCustomOpen(false);
    navigate({ period, from: '', to: '' });
  };

  const handleApplyCustomDates = (event: React.FormEvent) => {
    event.preventDefault();
    const today = bangkokToday();
    if (!customFrom || !customTo || customFrom > customTo) {
      setDateError('กรุณาระบุวันเริ่มต้นและวันสิ้นสุดให้ถูกต้อง');
      return;
    }
    if (customTo > today) {
      setDateError('ไม่สามารถเลือกวันที่ในอนาคตได้');
      return;
    }
    const span = daysBetweenInclusive(customFrom, customTo);
    if (!span || span > MAX_CUSTOM_DAYS) {
      setDateError(`เลือกช่วงเวลาได้สูงสุด ${MAX_CUSTOM_DAYS} วันต่อครั้ง`);
      return;
    }
    setDateError('');
    navigate({ period: 'custom', from: customFrom, to: customTo });
  };

  const handleExportCsv = async () => {
    if (customIncomplete) return;
    setExportingCsv(true);
    setErrorMsg('');
    try {
      const blob = await api.blob(`/api/v1/analytics/lite/export.csv?${apiQuery}`, {}, 30000);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `shopee-sniper-report-${bangkokToday()}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setErrorMsg('ดาวน์โหลดไฟล์ CSV ไม่สำเร็จ กรุณาลองอีกครั้ง');
    } finally {
      setExportingCsv(false);
    }
  };

  const handlePrint = () => {
    if (!data || customIncomplete) return;
    setErrorMsg('');
    try {
      printLiteReport(data);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : 'เปิดหน้าพิมพ์ไม่ได้');
    }
  };

  const todayHasQuota = data?.kpis.todayCap !== null && data?.kpis.todayCap !== undefined;
  const todayRemaining = todayHasQuota && data.kpis.todayUploaded !== null
    ? Math.max(0, data.kpis.todayCap! - data.kpis.todayUploaded)
    : null;
  const todayPct = todayHasQuota && data.kpis.todayCap! > 0 && data.kpis.todayUploaded !== null
    ? Math.min(100, Math.round((data.kpis.todayUploaded / data.kpis.todayCap!) * 100))
    : 0;

  const diskUsedPct = data?.health.diskFreeBytes !== null && data?.health.diskTotalBytes && data.health.diskTotalBytes > 0
    ? Math.min(100, Math.max(0, Math.round(((data.health.diskTotalBytes - data.health.diskFreeBytes!) / data.health.diskTotalBytes) * 100)))
    : null;
  const diskTone = diskUsedPct === null ? 'normal' : diskUsedPct >= 92 ? 'danger' : diskUsedPct >= 85 ? 'warn' : 'normal';

  const highlightDate = route.period === 'today' || route.period === 'yesterday'
    ? data?.range.to ?? null
    : null;

  const chartTitle = route.period === 'today'
    ? 'แนวโน้ม 7 วันล่าสุด'
    : route.period === 'yesterday'
      ? 'แนวโน้ม 7 วันถึงเมื่อวาน'
      : 'แนวโน้มรายวัน (ผลิตผ่าน vs อัปโหลดสำเร็จ)';

  const attentionKnown = data !== null && (data.health.attentionNow !== null || data.health.pausedDevices !== null);
  const attentionTotal = (data?.health.attentionNow ?? 0) + (data?.health.pausedDevices ?? 0);
  const autoUploadOff = data?.health.publishingEnabled === false;
  const pulseBadgeTone = !attentionKnown
    ? 'an-badge-muted'
    : attentionTotal > 0 || autoUploadOff
      ? 'an-badge-warn'
      : 'an-badge-ok';
  const pulseBadgeLabel = !attentionKnown
    ? 'ยังไม่มีข้อมูล'
    : attentionTotal > 0
      ? `ควรตรวจ ${formatInt(attentionTotal)} รายการ`
      : autoUploadOff
        ? 'ปิดอัปโหลดอัตโนมัติ'
        : 'สถานะปกติ';
  const hasSelectedOption = !route.channelId || Boolean(data?.channelOptions.some(opt => opt.channelId === route.channelId));

  return (
    <section className="an-page" aria-label="สถิติและรายงาน">
      {/* Unified Command Toolbar */}
      <div className="an-toolbar" role="region" aria-label="ตัวเลือกช่วงเวลาและส่งออกรายงาน">
        <div className="an-toolbar-main">
          <div className="an-period-pills" role="group" aria-label="ช่วงเวลารายงาน">
            {litePeriods.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === 'custom' ? (customOpen || route.period === 'custom') : (!customOpen && route.period === id)}
                onClick={() => handleSelectPeriod(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="an-toolbar-right">
            <label className="an-channel-picker">
              <span className="an-sr-only">เลือกช่อง</span>
              <select
                aria-label="เลือกช่อง"
                value={route.channelId}
                onChange={e => navigate({ channelId: e.target.value })}
              >
                <option value="">{data ? `ทุกช่อง (${data.channelOptions.length})` : 'ทุกช่อง'}</option>
                {!hasSelectedOption && route.channelId && (
                  <option value={route.channelId}>{data?.range.channelName ?? route.channelId}</option>
                )}
                {(data?.channelOptions ?? []).map(opt => (
                  <option key={opt.channelId} value={opt.channelId}>
                    {opt.channelName}{opt.deviceName ? ` · ${opt.deviceName}` : ''}{opt.status === 'archived' ? ' (เก็บถาวร)' : ''}
                  </option>
                ))}
              </select>
            </label>

            <div className="an-actions">
              <button
                type="button"
                className="an-btn-primary"
                disabled={exportingCsv || loading || !data || customIncomplete}
                onClick={() => void handleExportCsv()}
              >
                {exportingCsv ? 'กำลังส่งออก…' : 'ดาวน์โหลด CSV'}
              </button>
              <button
                type="button"
                disabled={loading || !data || customIncomplete}
                onClick={handlePrint}
              >
                พิมพ์ / PDF
              </button>
              <button
                type="button"
                disabled={loading || customIncomplete}
                onClick={() => setRefreshTick(t => t + 1)}
              >
                {loading ? 'กำลังโหลด…' : 'รีเฟรช'}
              </button>
            </div>
          </div>
        </div>

        {customOpen && (
          <form className="an-custom-dates" onSubmit={handleApplyCustomDates}>
            <label>
              ตั้งแต่วันที่
              <input
                type="date"
                value={customFrom}
                max={bangkokToday()}
                onChange={e => setCustomFrom(e.target.value)}
                required
              />
            </label>
            <label>
              ถึงวันที่
              <input
                type="date"
                value={customTo}
                max={bangkokToday()}
                onChange={e => setCustomTo(e.target.value)}
                required
              />
            </label>
            <button type="submit" className="an-btn-primary">ดูรายงาน</button>
            <span className="an-date-hint">สูงสุด {MAX_CUSTOM_DAYS} วันต่อครั้ง</span>
            {dateError && <p className="an-inline-error" role="alert">{dateError}</p>}
          </form>
        )}

        <div className="an-toolbar-meta">
          <div className="an-meta-left">
            {customIncomplete ? (
              <span>กรุณาเลือกวันเริ่มต้นและวันสิ้นสุดด้านบน แล้วกด &ldquo;ดูรายงาน&rdquo;</span>
            ) : data ? (
              <span>
                <strong>{periodLabel(data.range.period)}</strong>
                {' · '}
                {displayDate(data.range.from)}
                {data.range.from !== data.range.to ? ` — ${displayDate(data.range.to)}` : ''}
                {' (เวลาไทย)'}
              </span>
            ) : (
              <span>กำลังเตรียมข้อมูลรายงาน…</span>
            )}
            {route.channelId && (
              <span className="an-active-chip">
                เฉพาะช่อง: <strong>{data?.range.channelName ?? route.channelId}</strong>
                <button
                  type="button"
                  aria-label="ล้างตัวกรองช่อง"
                  onClick={() => navigate({ channelId: '' })}
                >
                  × ดูทุกช่อง
                </button>
              </span>
            )}
          </div>
          <div className="an-meta-right">
            {data?.health.publishingEnabled === false && (
              <span className="an-badge an-badge-warn">อัปโหลดอัตโนมัติปิดอยู่</span>
            )}
            {loadedAt && <span>อัปเดตเมื่อ {displayTime(loadedAt, true)}</span>}
            <span className="an-eco-pill">โหมดเบา · โหลดเมื่อสั่ง</span>
          </div>
        </div>
      </div>

      {errorMsg && (
        <div className="an-alert" role="alert">
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setRefreshTick(t => t + 1)}>ลองอีกครั้ง</button>
        </div>
      )}

      {data && (!data.availability.collector || !data.availability.content) && (
        <div className="an-notice" role="status">
          {!data.availability.collector && !data.availability.content
            ? 'ยังไม่สามารถเชื่อมต่อฐานข้อมูลสแกนและคลังวิดีโอได้ในขณะนี้'
            : !data.availability.collector
              ? 'ฐานข้อมูลสแกนสินค้าไม่พร้อมชั่วคราว (ยอดสแกนแสดง —)'
              : 'ฐานข้อมูลคลังวิดีโอไม่พร้อมชั่วคราว (ยอดผลิตและอัปโหลดแสดง —)'}
        </div>
      )}

      {!data && customIncomplete ? (
        <div className="an-empty-box">
          <p>เลือกวันเริ่มต้นและวันสิ้นสุดที่ต้องการ แล้วกด &ldquo;ดูรายงาน&rdquo;</p>
        </div>
      ) : !data && loading ? (
        <div className="an-skeleton-grid" role="status" aria-label="กำลังโหลดสถิติและรายงาน">
          <div className="an-skeleton-card" />
          <div className="an-skeleton-card" />
          <div className="an-skeleton-card" />
          <div className="an-skeleton-card" />
        </div>
      ) : data && (
        <>
          {/* 4 Hero KPI Cards */}
          <div className="an-kpi-grid" aria-label="ตัวชี้วัดหลัก">
            <article className="an-kpi-card an-accent-green">
              <div className="an-kpi-top">
                <span className="an-kpi-label">อัปโหลดสำเร็จ</span>
                <KpiIcon kind="upload" />
              </div>
              <div className="an-kpi-value-row">
                <strong className="an-kpi-value">{formatInt(data.kpis.uploaded)}</strong>
                <span className="an-kpi-unit">คลิป</span>
              </div>
              <div className="an-kpi-foot">
                {data.kpis.uploadSuccess && data.kpis.uploadSuccess.ratePercent !== null ? (
                  <>
                    <span className="an-pill an-pill-ok">สำเร็จ {formatPct(data.kpis.uploadSuccess.ratePercent)}</span>
                    <span className="an-muted">ล้มเหลว {formatInt(data.kpis.uploadSuccess.failed)}</span>
                  </>
                ) : (
                  <span className="an-muted">ในช่วง {periodLabel(data.range.period)}</span>
                )}
              </div>
            </article>

            <article className="an-kpi-card an-accent-cyan">
              <div className="an-kpi-top">
                <span className="an-kpi-label">ผลิตคลิปผ่านเข้าคลัง</span>
                <KpiIcon kind="video" />
              </div>
              <div className="an-kpi-value-row">
                <strong className="an-kpi-value">{formatInt(data.kpis.produced)}</strong>
                <span className="an-kpi-unit">คลิป</span>
              </div>
              <div className="an-kpi-foot">
                {data.kpis.productionSuccess && data.kpis.productionSuccess.ratePercent !== null ? (
                  <>
                    <span className="an-pill an-pill-cyan">สำเร็จ {formatPct(data.kpis.productionSuccess.ratePercent)}</span>
                    <span className="an-muted">ล้มเหลว {formatInt(data.kpis.productionSuccess.failed)}</span>
                  </>
                ) : (
                  <span className="an-muted">ในช่วง {periodLabel(data.range.period)}</span>
                )}
              </div>
            </article>

            <article className="an-kpi-card an-accent-orange">
              <div className="an-kpi-top">
                <span className="an-kpi-label">สินค้าที่สแกนพบ</span>
                <KpiIcon kind="scan" />
              </div>
              <div className="an-kpi-value-row">
                <strong className="an-kpi-value">{formatInt(data.kpis.scannedProducts)}</strong>
                <span className="an-kpi-unit">สินค้า</span>
              </div>
              <div className="an-kpi-foot">
                {route.channelId ? (
                  <span className="an-muted">การสแกนเป็นภาพรวมทุกช่อง</span>
                ) : (
                  <>
                    <span className="an-muted">
                      {data.kpis.scannedStores !== null
                        ? `จาก ${formatInt(data.kpis.scannedStores)} ร้านค้าในช่วงนี้`
                        : 'ยังไม่มีข้อมูลการสแกน'}
                    </span>
                    {data.kpis.dailyProductTarget !== null && (
                      <span className="an-muted">เป้า {formatInt(data.kpis.dailyProductTarget)} สินค้า/วัน</span>
                    )}
                  </>
                )}
              </div>
            </article>

            <article className="an-kpi-card an-accent-lime">
              <div className="an-kpi-top">
                <span className="an-kpi-label">โควตาอัปโหลดวันนี้</span>
                <KpiIcon kind="quota" />
              </div>
              <div className="an-kpi-value-row">
                {todayHasQuota ? (
                  <>
                    <strong className="an-kpi-value">
                      {formatInt(data.kpis.todayUploaded)}
                      <span className="an-kpi-denom"> / {formatInt(data.kpis.todayCap)}</span>
                    </strong>
                    <span className="an-kpi-unit">คลิป</span>
                  </>
                ) : (
                  <strong className="an-kpi-value">—</strong>
                )}
              </div>
              {todayHasQuota && (
                <div className="an-progress" role="progressbar" aria-label="ความคืบหน้าโควตาวันนี้" aria-valuenow={todayPct} aria-valuemin={0} aria-valuemax={100}>
                  <div className="an-progress-fill an-fill-lime" style={{ width: `${todayPct}%` }} />
                </div>
              )}
              <div className="an-kpi-foot">
                {todayHasQuota ? (
                  <>
                    <span className="an-muted">
                      {data.kpis.todayCap === 0
                        ? 'ยังไม่มีช่องที่เปิดโควตา'
                        : todayRemaining !== null && todayRemaining > 0
                          ? `เหลือส่งได้อีก ${formatInt(todayRemaining)} คลิป`
                          : 'ครบโควตาวันนี้แล้ว'}
                    </span>
                    {data.kpis.todayReserved !== null && data.kpis.todayReserved > 0 && (
                      <span className="an-muted">รวมรอผล/กำลังส่ง {formatInt(data.kpis.todayReserved)}</span>
                    )}
                  </>
                ) : (
                  <span className="an-muted">
                    {!data.availability.content
                      ? 'ข้อมูลโควตาไม่พร้อม'
                      : route.channelId
                        ? 'ไม่มีโควตาในช่องที่เลือก'
                        : 'ยังไม่มีช่องที่เปิดโควตา'}
                  </span>
                )}
              </div>
            </article>
          </div>

          {/* Interactive Dual-Bar Trend Chart */}
          <TrendChart
            daily={data.daily}
            title={chartTitle}
            subtitle={`ช่วง ${displayDate(data.range.trendFrom)} — ${displayDate(data.range.trendTo)} · กด ชี้ หรือใช้ลูกศรซ้าย-ขวาเพื่อดูยอดแต่ละวัน`}
            highlightDate={highlightDate}
          />

          {/* Unified Channel Performance & Today's Quota Table */}
          <section className="an-panel" aria-label="ผลงานและโควตารายช่อง">
            <div className="an-panel-head">
              <div>
                <h2>ผลงานและโควตารายช่อง ({data.channels.length} ช่อง)</h2>
                <p className="an-muted">สรุปยอดผลิตและอัปโหลดในช่วงที่เลือก พร้อมโควตาและคลิปพร้อมส่งของวันนี้</p>
              </div>
              {route.channelId && (
                <button type="button" className="an-btn-subtle" onClick={() => navigate({ channelId: '' })}>
                  แสดงทุกช่อง
                </button>
              )}
            </div>

            {data.channels.length === 0 ? (
              <div className="an-empty-box">
                <p>ยังไม่มีข้อมูลช่องในตัวกรองที่เลือก</p>
              </div>
            ) : (
              <div className="an-table-scroll an-channel-table-wrap" tabIndex={0}>
                <table className="an-table an-channel-table" role="table" aria-label="ตารางผลงานรายช่อง">
                  <thead role="rowgroup">
                    <tr role="row">
                      <th role="columnheader">ช่อง / บัญชี</th>
                      <th role="columnheader">เครื่องที่ใช้</th>
                      <th role="columnheader">สถานะ</th>
                      <th role="columnheader" className="an-num">ผลิตผ่าน</th>
                      <th role="columnheader" className="an-num">อัปโหลดสำเร็จ</th>
                      <th role="columnheader">โควตาวันนี้</th>
                      <th role="columnheader" className="an-num">พร้อมส่งตอนนี้</th>
                      <th role="columnheader" className="an-action-col">มุมมอง</th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup">
                    {data.channels.map(ch => {
                      const st = channelStatusMeta(ch.status);
                      const isSelected = route.channelId === ch.channelId;
                      const pct = ch.todayCap && ch.todayCap > 0 && ch.todayUsed !== null
                        ? Math.min(100, Math.round((ch.todayUsed / ch.todayCap) * 100))
                        : 0;
                      const waitingClips = ch.status === 'active'
                        && data.health.publishingEnabled !== false
                        && (ch.todayRemaining ?? 0) > 0
                        && ch.readyNow === 0
                        && ch.inProgressNow === 0
                        && ch.attentionNow === 0;
                      const canFilter = ch.channelId !== '~unknown' && ch.channelId !== '__unknown__';

                      return (
                        <tr key={ch.channelId} role="row" className={isSelected ? 'an-row-highlight' : undefined}>
                          <td role="cell" className="an-col-channel">
                            <div className="an-ch-title">
                              <strong>{ch.channelName}</strong>
                            </div>
                            <small className="an-muted">
                              {ch.accountId ? `@${ch.accountId}` : 'ยังไม่ระบุบัญชี'}
                            </small>
                          </td>
                          <td role="cell" className="an-col-device" data-label="เครื่องที่ใช้">
                            <span>{ch.deviceName ?? 'ยังไม่ผูกเครื่อง'}</span>
                          </td>
                          <td role="cell" className="an-col-status" data-label="สถานะ">
                            <span className={`an-badge an-badge-${st.tone}`}>{st.label}</span>
                          </td>
                          <td role="cell" className="an-num an-col-metric" data-label="ผลิตผ่าน">{formatInt(ch.produced)}</td>
                          <td role="cell" className="an-num an-num-accent an-col-metric" data-label="อัปโหลดสำเร็จ">{formatInt(ch.uploaded)}</td>
                          <td role="cell" className="an-quota-cell" data-label="โควตาวันนี้">
                            {ch.todayCap !== null && ch.todayUsed !== null ? (
                              <div className="an-mini-quota">
                                <span>{formatInt(ch.todayUsed)} / {formatInt(ch.todayCap)}</span>
                                <div className="an-progress an-progress-sm">
                                  <div className="an-progress-fill an-fill-lime" style={{ width: `${pct}%` }} />
                                </div>
                              </div>
                            ) : (
                              <span className="an-muted">—</span>
                            )}
                          </td>
                          <td role="cell" className="an-num an-col-ready" data-label="พร้อมส่งตอนนี้">
                            <span className="an-ready-cell">
                              {formatInt(ch.readyNow)}
                              {ch.attentionNow > 0 ? (
                                <span className="an-badge an-badge-danger">ติดขัด {formatInt(ch.attentionNow)}</span>
                              ) : ch.inProgressNow > 0 ? (
                                <span className="an-badge an-badge-cyan">กำลังส่ง {formatInt(ch.inProgressNow)}</span>
                              ) : waitingClips ? (
                                <span className="an-badge an-badge-warn">รอคลิป</span>
                              ) : null}
                            </span>
                          </td>
                          <td role="cell" className="an-action-col">
                            {canFilter ? (
                              <button
                                type="button"
                                className={isSelected ? 'an-btn-chip-active' : 'an-btn-subtle'}
                                onClick={() => navigate({ channelId: isSelected ? '' : ch.channelId })}
                              >
                                {isSelected ? 'ดูทุกช่อง' : 'ดูเฉพาะช่อง'}
                              </button>
                            ) : (
                              <span className="an-muted">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Compact System Pulse & Shortcuts (3 cards) */}
          <div className="an-pulse-grid" aria-label="สถานะคลังและพื้นที่เครื่อง">
            <section className="an-pulse-card">
              <h3>สถานะคลังวันนี้</h3>
              <dl className="an-pulse-stats">
                <div>
                  <dt>พร้อมส่งวันนี้</dt>
                  <dd>{formatInt(data.health.readyNow)} คลิป</dd>
                </div>
                <div>
                  <dt>กำลังอัปโหลด</dt>
                  <dd>{formatInt(data.health.inProgressNow)} คลิป</dd>
                </div>
                <div>
                  <dt>ช่องพร้อมทำงาน</dt>
                  <dd>{formatInt(data.health.activeChannels)} ช่อง</dd>
                </div>
                <div>
                  <dt>ช่องที่พักอยู่</dt>
                  <dd>{formatInt(data.health.pausedChannels)} ช่อง</dd>
                </div>
              </dl>
            </section>

            <section className="an-pulse-card">
              <div className="an-pulse-head">
                <h3>งานที่ควรตรวจสอบ</h3>
                <span className={`an-badge ${pulseBadgeTone}`}>{pulseBadgeLabel}</span>
              </div>
              <p className="an-muted">
                คิวติดขัด {formatInt(data.health.attentionNow)} รายการ · โทรศัพท์พักอยู่ {formatInt(data.health.pausedDevices)} เครื่อง
                {autoUploadOff ? ' · อัปโหลดอัตโนมัติปิดอยู่' : ''}
              </p>
              <div className="an-pulse-links">
                <a className="an-link-btn" href="#issues">เปิดหน้างานต้องจัดการ →</a>
                <a className="an-link-btn" href="#shopee-dashboard">ดูค่าคอม Shopee →</a>
              </div>
            </section>

            <section className="an-pulse-card">
              <div className="an-pulse-head">
                <h3>พื้นที่ว่างบนเครื่อง</h3>
                {diskUsedPct !== null && (
                  <span className={`an-badge ${diskTone === 'danger' ? 'an-badge-danger' : diskTone === 'warn' ? 'an-badge-warn' : 'an-badge-ok'}`}>
                    ใช้ไป {diskUsedPct}%
                  </span>
                )}
              </div>
              <div className="an-disk-readout">
                <strong>ว่าง {formatDiskGb(data.health.diskFreeBytes)}</strong>
                <span className="an-muted">จาก {formatDiskGb(data.health.diskTotalBytes)}</span>
              </div>
              {diskUsedPct !== null && (
                <div className="an-progress" role="progressbar" aria-label="การใช้พื้นที่ดิสก์" aria-valuenow={diskUsedPct} aria-valuemin={0} aria-valuemax={100}>
                  <div className={`an-progress-fill an-fill-${diskTone}`} style={{ width: `${diskUsedPct}%` }} />
                </div>
              )}
              <small className="an-muted">ตรวจจากไดรฟ์โดยตรง · ไม่สแกนไฟล์ให้หนักเครื่อง</small>
            </section>
          </div>
        </>
      )}
    </section>
  );
}
