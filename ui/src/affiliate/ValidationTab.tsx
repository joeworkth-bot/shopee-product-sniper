import { displayDate } from '../display-time';
import type { ValidationResponse } from '../../../src/affiliate/types';
import { accountOriginLabel, formatBaht, formatInt, orderStatusInfo } from './model';

interface ValidationTabProps {
  data: ValidationResponse | null;
  loading: boolean;
  month: string;
  onMonthChange: (month: string) => void;
  onPageChange: (offset: number) => void;
}

export function ValidationTab({ data, loading, month, onMonthChange, onPageChange }: ValidationTabProps) {
  if (loading && !data) {
    return <p role="status">กำลังโหลดข้อมูลรอบตรวจสอบยอด…</p>;
  }
  if (!data) {
    return <section className="sd-panel"><p className="sd-muted">ยังไม่มีข้อมูลรอบตรวจสอบยอด</p></section>;
  }

  return (
    <>
      <div className="sd-disclosure">{data.disclosure}</div>

      <section className="sd-panel" aria-label="สรุปรอบตรวจสอบยอดรายเดือน">
        <div className="sd-panel-head">
          <h2>สรุปตามรอบเดือนตรวจสอบยอด (estimated_validation_month)</h2>
          {month && (
            <button type="button" onClick={() => onMonthChange('')}>แสดงทุกรอบเดือน</button>
          )}
        </div>
        {data.months.length === 0 ? (
          <p className="sd-muted">ยังไม่มีข้อมูลจาก validation_detail/v2 — กดซิงก์ข้อมูลเพื่อดึงรอบตรวจสอบยอด</p>
        ) : (
          <div className="sd-table-scroll" tabIndex={0}>
            <table className="sd-table">
              <thead>
                <tr>
                  <th>รอบเดือนตรวจสอบยอด</th>
                  <th className="sd-num">จำนวน Checkout</th>
                  <th className="sd-num">ผ่านตรวจสอบ</th>
                  <th className="sd-num">รอตรวจสอบ</th>
                  <th className="sd-num">ยกเลิก</th>
                  <th className="sd-num">ยอดประมาณการ</th>
                  <th className="sd-num">ยอดสุทธิ Affiliate</th>
                  <th className="sd-num">ส่วน Seller XTRA</th>
                </tr>
              </thead>
              <tbody>
                {data.months.map(m => (
                  <tr key={m.estimatedValidationMonth}>
                    <td>
                      <button
                        type="button"
                        aria-pressed={month === m.estimatedValidationMonth}
                        onClick={() => onMonthChange(month === m.estimatedValidationMonth ? '' : m.estimatedValidationMonth)}
                      >
                        {m.estimatedValidationMonth}
                      </button>
                    </td>
                    <td className="sd-num">{formatInt(m.checkoutsCount)}</td>
                    <td className="sd-num">{formatInt(m.validatedCount)}</td>
                    <td className="sd-num">{formatInt(m.pendingCount)}</td>
                    <td className="sd-num">{formatInt(m.cancelledCount)}</td>
                    <td className="sd-num">{formatBaht(m.estimatedTotalCommissionMicro)}</td>
                    <td className="sd-num"><strong>{formatBaht(m.affiliateNetCommissionMicro)}</strong></td>
                    <td className="sd-num">{formatBaht(m.totalBrandCommissionMicro)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {data.byAccount.length > 0 && (
        <section className="sd-panel" aria-label="สรุปรอบตรวจสอบยอดแยกตามบัญชี">
          <div className="sd-panel-head">
            <h3>แยกตามบัญชี ({data.byAccount.length} บัญชี)</h3>
          </div>
          <div className="sd-table-scroll" tabIndex={0}>
            <table className="sd-table">
              <thead>
                <tr>
                  <th>บัญชี</th>
                  <th className="sd-num">จำนวน Checkout</th>
                  <th className="sd-num">ยอดประมาณการ</th>
                  <th className="sd-num">ยอดสุทธิ Affiliate</th>
                  <th className="sd-num">ส่วน Seller XTRA</th>
                </tr>
              </thead>
              <tbody>
                {data.byAccount.map(a => (
                  <tr key={a.affiliateAccountId}>
                    <td>
                      <strong>{a.displayLabel}</strong>{' '}
                      <span className={`sd-badge ${a.accountOrigin === 'v2' ? 'sd-badge-v2' : 'sd-badge-ext'}`}>
                        {accountOriginLabel(a.accountOrigin)}
                      </span>
                      {a.verifiedUsername && <small className="sd-muted" style={{ display: 'block' }}>@{a.verifiedUsername}</small>}
                    </td>
                    <td className="sd-num">{formatInt(a.checkoutsCount)}</td>
                    <td className="sd-num">{formatBaht(a.estimatedTotalCommissionMicro)}</td>
                    <td className="sd-num"><strong>{formatBaht(a.affiliateNetCommissionMicro)}</strong></td>
                    <td className="sd-num">{formatBaht(a.totalBrandCommissionMicro)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="sd-panel" aria-label="รายการรอบตรวจสอบยอด">
        <div className="sd-panel-head">
          <h3>รายการตรวจสอบยอด ({data.total.toLocaleString('th-TH')} รายการ)</h3>
        </div>
        {data.rows.length === 0 ? (
          <p className="sd-muted">ไม่มีรายการในตัวกรองนี้</p>
        ) : (
          <>
            <div className="sd-table-scroll" tabIndex={0}>
              <table className="sd-table">
                <thead>
                  <tr>
                    <th>Checkout / Order</th>
                    <th>บัญชี</th>
                    <th>รอบเดือน</th>
                    <th>สถานะ</th>
                    <th>ช่องทาง</th>
                    <th className="sd-num">วันสั่งซื้อ</th>
                    <th className="sd-num">ยอดสุทธิ</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map(r => {
                    const st = orderStatusInfo(r.checkoutStatus);
                    return (
                      <tr key={`${r.affiliateAccountId}:${r.checkoutId}`}>
                        <td>
                          <strong>{r.orderSnSample ?? r.checkoutId}</strong>
                          <small className="sd-muted" style={{ display: 'block' }}>Checkout: {r.checkoutId}</small>
                        </td>
                        <td>{r.displayLabel}</td>
                        <td>{r.estimatedValidationMonth ?? 'ไม่ระบุรอบ'}</td>
                        <td><span className={`sd-badge sd-badge-${st.tone}`}>{st.label}</span></td>
                        <td>
                          {r.internalSource === 'Shopeevideo-Shopee' ? (
                            <span className="sd-badge sd-badge-video">Shopeevideo-Shopee</span>
                          ) : (
                            <span className="sd-badge">{r.internalSource ?? 'อื่นๆ'}</span>
                          )}
                        </td>
                        <td className="sd-num">
                          {r.purchaseTime ? displayDate(new Date(r.purchaseTime > 1e12 ? r.purchaseTime : r.purchaseTime * 1000)) : '—'}
                        </td>
                        <td className="sd-num"><strong>{formatBaht(r.affiliateNetCommissionMicro ?? r.estimatedTotalCommissionMicro)}</strong></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="sd-pager">
              <span className="sd-muted">แสดง {data.offset + 1}–{Math.min(data.offset + data.rows.length, data.total)} จาก {data.total}</span>
              <div className="sd-inline-actions">
                <button type="button" disabled={data.offset === 0} onClick={() => onPageChange(Math.max(0, data.offset - data.limit))}>ก่อนหน้า</button>
                <button type="button" disabled={data.nextOffset === null} onClick={() => data.nextOffset !== null && onPageChange(data.nextOffset)}>ถัดไป</button>
              </div>
            </div>
          </>
        )}
      </section>
    </>
  );
}
