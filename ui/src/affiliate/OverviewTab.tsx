import { useState } from 'react';
import { displayDate, displayDateTime } from '../display-time';
import type { OverviewResponse } from '../../../src/affiliate/types';
import {
  accountOriginLabel,
  formatBaht,
  formatBahtNumber,
  formatInt,
  formatPct,
  sessionStatusInfo,
} from './model';

interface OverviewTabProps {
  data: OverviewResponse | null;
  loading: boolean;
  syncBusy: boolean;
  onSyncAccount: (accountId: string) => void;
  onInspectOrders: (accountId: string) => void;
  onOpenConnections: () => void;
}

export function OverviewTab({
  data,
  loading,
  syncBusy,
  onSyncAccount,
  onInspectOrders,
  onOpenConnections,
}: OverviewTabProps) {
  const [showDailyTable, setShowDailyTable] = useState(false);

  if (loading && !data) {
    return <p role="status">กำลังอ่านข้อมูลภาพรวม Shopee Dashboard…</p>;
  }
  if (!data) {
    return (
      <section className="sd-panel">
        <p className="sd-muted">ยังไม่มีข้อมูลภาพรวม</p>
      </section>
    );
  }

  const { kpis, daily, accounts, range, coverage } = data;
  const maxDaily = Math.max(1, ...daily.map(d => d.commissionMicro ?? 0));
  const chartWidth = Math.max(480, daily.length * 36 + 56);
  const chartHeight = 190;
  const plotHeight = 132;
  const barSlot = daily.length > 0 ? (chartWidth - 52) / daily.length : 40;
  const barWidth = Math.max(10, Math.min(28, barSlot - 8));

  return (
    <>
      <div className="sd-kpi-grid" aria-label="ตัวชี้วัดหลัก Shopee Dashboard">
        <article className="sd-kpi-card sd-accent-video">
          <h3 className="sd-kpi-label">
            ค่าคอมโดยประมาณ ({range.trafficScope === 'shopee_video' ? 'Shopee Video' : 'Affiliate รวม'})
          </h3>
          <strong className="sd-kpi-value">{formatBaht(kpis.estimatedCommissionMicro)}</strong>
          <span className="sd-kpi-sub">
            สำเร็จ {formatBaht(kpis.completedCommissionMicro)} · รอดำเนินการ {formatBaht(kpis.pendingCommissionMicro)}
          </span>
          <span className="sd-kpi-sub">
            Base {formatBaht(kpis.baseCommissionMicro)} · Seller XTRA {formatBaht(kpis.xtraCommissionMicro)}
          </span>
        </article>

        <article className="sd-kpi-card sd-accent-lime">
          <h3 className="sd-kpi-label">ออเดอร์ &amp; GMV</h3>
          <strong className="sd-kpi-value">{formatInt(kpis.ordersCount)}</strong>
          <span className="sd-kpi-sub">
            GMV {formatBaht(kpis.gmvMicro)}
          </span>
          <span className="sd-kpi-sub">
            สำเร็จ {formatInt(kpis.completedOrdersCount)} · รอ {formatInt(kpis.pendingOrdersCount)} · ยกเลิก {formatInt(kpis.cancelledOrdersCount)}
          </span>
        </article>

        <article className="sd-kpi-card">
          <h3 className="sd-kpi-label">คลิก &amp; อัตราสั่งซื้อ</h3>
          <strong className="sd-kpi-value">
            {formatInt(kpis.clicksCount)}{kpis.clicksPartial ? '+' : ''}
          </strong>
          <span className="sd-kpi-sub">
            อัตราสั่งซื้อ (Order Rate) {formatPct(kpis.orderRatePercent)}
          </span>
          <span className="sd-kpi-sub">
            {kpis.clicksPartial ? 'มีบางวันคลิกเกินเพดานการดึง 2,000/วัน' : 'รวมตามวันเวลาไทย'}
          </span>
        </article>

        <article className="sd-kpi-card sd-accent-green">
          <h3 className="sd-kpi-label">฿ / คลิปที่ส่ง (เฉพาะบัญชีในระบบ)</h3>
          <strong className="sd-kpi-value">{formatBahtNumber(kpis.bahtPerSentClip)}</strong>
          <span className="sd-kpi-sub">
            คลิป SENT บัญชีในระบบ (ที่ซิงก์แล้ว): {formatInt(kpis.v2SentClips)} คลิป
          </span>
          <span className="sd-kpi-sub">
            คำนวณเฉพาะค่าคอมบัญชีในระบบ ({formatBaht(kpis.v2CommissionMicro)}) ไม่รวมบัญชีนอกระบบ
          </span>
        </article>
      </div>

      <section className="sd-panel" aria-label="แนวโน้มค่าคอมมิชชั่นรายวัน">
        <div className="sd-panel-head">
          <div>
            <h2>แนวโน้มค่าคอมมิชชั่นรายวัน ({displayDate(range.from)} — {displayDate(range.to)})</h2>
            <p className="sd-muted" style={{ margin: '4px 0 0' }}>
              อิง{range.dateBasis === 'complete_time' ? 'วันสำเร็จ (complete_time)' : 'วันสั่งซื้อ (purchase_time)'} · วันไม่มีข้อมูลซิงก์แสดงช่องว่าง (—) ไม่ใช่ ฿0.00
            </p>
          </div>
          <button type="button" aria-pressed={showDailyTable} onClick={() => setShowDailyTable(v => !v)}>
            {showDailyTable ? 'ซ่อนตารางรายวัน' : 'ดูตารางรายวัน'}
          </button>
        </div>

        <div className="sd-chart-wrap">
          <svg
            className="sd-chart-svg"
            viewBox={`0 0 ${chartWidth} ${chartHeight}`}
            role="img"
            aria-label={`กราฟค่าคอมมิชชั่นรายวันช่วง ${range.from} ถึง ${range.to}`}
          >
            <line x1="40" y1="16" x2="40" y2={16 + plotHeight} stroke="#2A3542" strokeWidth="1" />
            <line x1="40" y1={16 + plotHeight} x2={chartWidth - 8} y2={16 + plotHeight} stroke="#2A3542" strokeWidth="1" />
            {daily.map((point, index) => {
              const x = 46 + index * barSlot + (barSlot - barWidth) / 2;
              const labelX = x + barWidth / 2;
              const shortDate = point.date.slice(5);
              if (point.commissionMicro === null) {
                return (
                  <g key={point.date}>
                    <title>{`${point.date}: ยังไม่มีข้อมูลซิงก์ (—)`}</title>
                    <line x1={x} y1={16 + plotHeight - 4} x2={x + barWidth} y2={16 + plotHeight - 4} stroke="#3B4958" strokeDasharray="3 3" strokeWidth="2" />
                    <text x={labelX} y={chartHeight - 10} textAnchor="middle" fill="#8C99A8" fontSize="10">{shortDate}</text>
                  </g>
                );
              }
              const h = point.commissionMicro > 0 ? Math.max(4, Math.round((point.commissionMicro / maxDaily) * (plotHeight - 8))) : 2;
              const y = 16 + plotHeight - h;
              const fill = range.trafficScope === 'shopee_video' ? '#FF6534' : '#B7FF3C';
              return (
                <g key={point.date}>
                  <title>{`${point.date}: ${formatBaht(point.commissionMicro)} · ${formatInt(point.orders)} ออเดอร์ · ${formatInt(point.clicks)} คลิก`}</title>
                  <rect x={x} y={y} width={barWidth} height={h} rx="3" fill={point.commissionMicro > 0 ? fill : '#2A3542'} />
                  <text x={labelX} y={chartHeight - 10} textAnchor="middle" fill="#A4B0BF" fontSize="10">{shortDate}</text>
                </g>
              );
            })}
          </svg>
        </div>

        {showDailyTable && (
          <div className="sd-table-scroll" tabIndex={0} aria-label="ตารางค่าคอมมิชชั่นรายวัน">
            <table className="sd-table">
              <thead>
                <tr>
                  <th>วันที่ (เวลาไทย)</th>
                  <th className="sd-num">ค่าคอมรวม</th>
                  <th className="sd-num">สำเร็จ</th>
                  <th className="sd-num">รอดำเนินการ</th>
                  <th className="sd-num">ออเดอร์</th>
                  <th className="sd-num">คลิก</th>
                </tr>
              </thead>
              <tbody>
                {daily.map(point => (
                  <tr key={point.date}>
                    <td>{displayDate(point.date)}</td>
                    <td className="sd-num">{formatBaht(point.commissionMicro)}</td>
                    <td className="sd-num">{formatBaht(point.completedCommissionMicro)}</td>
                    <td className="sd-num">{formatBaht(point.pendingCommissionMicro)}</td>
                    <td className="sd-num">{formatInt(point.orders)}</td>
                    <td className="sd-num">{formatInt(point.clicks)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="sd-panel" aria-label="ตารางเปรียบเทียบรายช่องและบัญชี">
        <div className="sd-panel-head">
          <div>
            <h2>เปรียบเทียบรายช่องและบัญชี ({accounts.length} บัญชี)</h2>
            {!coverage.comparableRanking && coverage.totalAccounts > 0 && (
              <p className="sd-muted" style={{ margin: '4px 0 0' }}>
                ความครอบคลุมยังไม่เท่ากันทุกบัญชี — แสดงตามรายการบัญชีโดยไม่จัดอันดับเปรียบเทียบจนกว่าจะซิงก์ครบ
              </p>
            )}
          </div>
          <button type="button" onClick={onOpenConnections}>จัดการ Cookie รายช่อง →</button>
        </div>

        {accounts.length === 0 ? (
          <p className="sd-muted">ยังไม่มีบัญชีในตัวกรองนี้ — ไปที่แท็บ "เชื่อมต่อ Cookie รายช่อง" เพื่อเชื่อมต่อบัญชีในระบบ หรือเพิ่มบัญชีนอกระบบ</p>
        ) : (
          <div className="sd-table-scroll" tabIndex={0}>
            <table className="sd-table">
              <thead>
                <tr>
                  <th>ช่อง / บัญชี</th>
                  <th>สถานะ Cookie</th>
                  <th>ซิงก์ล่าสุด</th>
                  <th className="sd-num">
                    {range.trafficScope === 'shopee_video' ? 'ค่าคอม (Shopee Video)' : 'ค่าคอม (Shopee Affiliate)'}
                  </th>
                  <th className="sd-num">ออเดอร์</th>
                  <th className="sd-num">GMV</th>
                  <th className="sd-num">คลิก</th>
                  <th className="sd-num">คลิป SENT (ในระบบ)</th>
                  <th>จัดการ</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map(acc => {
                  const st = sessionStatusInfo(acc.sessionStatus);
                  return (
                    <tr key={acc.affiliateAccountId}>
                      <td>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                          <strong>{acc.displayLabel}</strong>
                          <span className={`sd-badge ${acc.accountOrigin === 'v2' ? 'sd-badge-v2' : 'sd-badge-ext'}`}>
                            {accountOriginLabel(acc.accountOrigin)}
                          </span>
                          {acc.archived && <span className="sd-badge">เก็บถาวร</span>}
                        </div>
                        <small className="sd-muted">
                          {acc.verifiedUsername ? `@${acc.verifiedUsername}` : 'ยังไม่ยืนยันบัญชี'}
                          {acc.channelId ? ` · ${acc.channelId}` : ''}
                        </small>
                      </td>
                      <td>
                        <span className={`sd-badge sd-badge-${st.tone}`}>{st.label}</span>
                      </td>
                      <td>{acc.lastSuccessAt ? displayDateTime(acc.lastSuccessAt) : 'ยังไม่เคยซิงก์'}</td>
                      <td className="sd-num">
                        {formatBaht(
                          range.trafficScope === 'shopee_video'
                            ? acc.shopeeVideoCommissionMicro
                            : acc.allAffiliateCommissionMicro,
                        )}
                      </td>
                      <td className="sd-num">{formatInt(acc.ordersCount)}</td>
                      <td className="sd-num">{formatBaht(acc.gmvMicro)}</td>
                      <td className="sd-num">{formatInt(acc.clicksCount)}{acc.clicksPartial ? '+' : ''}</td>
                      <td className="sd-num">{acc.accountOrigin === 'v2' ? formatInt(acc.sentClips) : '—'}</td>
                      <td>
                        <div className="sd-inline-actions">
                          <button
                            type="button"
                            disabled={!acc.cookieConfigured || syncBusy}
                            onClick={() => onSyncAccount(acc.affiliateAccountId)}
                          >
                            ซิงก์ช่องนี้
                          </button>
                          <button type="button" onClick={() => onInspectOrders(acc.affiliateAccountId)}>
                            ดูคำสั่งซื้อ
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
