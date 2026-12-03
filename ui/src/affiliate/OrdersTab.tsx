import { useState } from 'react';
import { displayDate } from '../display-time';
import { WorkspaceDrawer } from '../components/WorkspaceChrome';
import type {
  AttributionFilter,
  CheckoutOrderRow,
  OrderStatusFilter,
  OrdersResponse,
} from '../../../src/affiliate/types';
import { accountOriginLabel, formatBaht, orderStatusInfo } from './model';

interface OrdersTabProps {
  data: OrdersResponse | null;
  loading: boolean;
  status: OrderStatusFilter;
  attributionType: AttributionFilter;
  search: string;
  onStatusChange: (next: OrderStatusFilter) => void;
  onAttributionChange: (next: AttributionFilter) => void;
  onSearchChange: (next: string) => void;
  onPageChange: (offset: number) => void;
  onExportCsv: () => void;
  exportingCsv: boolean;
}

export function OrdersTab({
  data,
  loading,
  status,
  attributionType,
  search,
  onStatusChange,
  onAttributionChange,
  onSearchChange,
  onPageChange,
  onExportCsv,
  exportingCsv,
}: OrdersTabProps) {
  const [selected, setSelected] = useState<CheckoutOrderRow | null>(null);

  return (
    <section className="sd-panel" aria-label="รายการคำสั่งซื้อ Affiliate">
      <div className="sd-panel-head">
        <div>
          <h2>คำสั่งซื้อ ({data ? data.total.toLocaleString('th-TH') : '—'} Checkout)</h2>
          <p className="sd-muted" style={{ margin: '4px 0 0' }}>
            แสดงค่าคอมระดับ Checkout เพียงครั้งเดียวต่อแถว กด "รายละเอียด" เพื่อดูรายการสินค้าในแต่ละออเดอร์โดยไม่นับซ้ำ
          </p>
        </div>
        <button type="button" disabled={exportingCsv} onClick={onExportCsv}>
          {exportingCsv ? 'กำลังส่งออก CSV…' : 'ส่งออก CSV ตามตัวกรองนี้'}
        </button>
      </div>

      <div className="sd-sub-filters">
        <label htmlFor="sd-order-status">
          สถานะคำสั่งซื้อ
          <select id="sd-order-status" aria-label="สถานะคำสั่งซื้อ" value={status} onChange={e => onStatusChange(e.target.value as OrderStatusFilter)}>
            <option value="all">ทั้งหมด</option>
            <option value="pending">รอดำเนินการ</option>
            <option value="completed">สำเร็จ</option>
            <option value="cancelled">ยกเลิก</option>
          </select>
        </label>

        <label htmlFor="sd-order-attr">
          แหล่งที่มาของออเดอร์
          <select id="sd-order-attr" aria-label="แหล่งที่มาของออเดอร์" value={attributionType} onChange={e => onAttributionChange(e.target.value as AttributionFilter)}>
            <option value="all">ทั้งหมด</option>
            <option value="direct">ตรงร้าน (Direct)</option>
            <option value="indirect">ต่างร้าน (Indirect/Halo)</option>
          </select>
        </label>

        <label htmlFor="sd-order-search" style={{ flex: '1 1 240px' }}>
          ค้นหา (Order SN / ชื่อสินค้า / ร้านค้า)
          <input
            id="sd-order-search"
            aria-label="ค้นหา (Order SN / ชื่อสินค้า / ร้านค้า)"
            type="search"
            value={search}
            placeholder="พิมพ์เลขคำสั่งซื้อ ชื่อสินค้า หรือชื่อร้าน…"
            onChange={e => onSearchChange(e.target.value)}
          />
        </label>
      </div>

      {loading && !data ? (
        <p role="status">กำลังโหลดคำสั่งซื้อ…</p>
      ) : !data || data.rows.length === 0 ? (
        <p className="sd-muted">ไม่พบคำสั่งซื้อในช่วงเวลาและตัวกรองที่เลือก</p>
      ) : (
        <>
          <div className="sd-table-scroll" tabIndex={0}>
            <table className="sd-table">
              <thead>
                <tr>
                  <th>วันสั่งซื้อ / Checkout</th>
                  <th>ช่อง / บัญชี</th>
                  <th>ช่องทาง</th>
                  <th>สถานะ</th>
                  <th>สินค้าหลัก / ร้าน</th>
                  <th className="sd-num">Base Comm</th>
                  <th className="sd-num">XTRA Comm</th>
                  <th className="sd-num">ค่าคอมรวม Checkout</th>
                  <th>จัดการ</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map(row => {
                  const st = orderStatusInfo(row.checkoutStatus);
                  const allItems = row.orders.flatMap(o => o.items);
                  const firstItem = allItems[0];
                  const firstOrderSn = row.orders[0]?.orderSn;
                  const checkoutComm = row.estimatedTotalCommissionMicro ?? row.affiliateNetCommissionMicro;
                  const xtra = row.totalBrandCommissionMicro ?? 0;
                  const base = checkoutComm !== null ? Math.max(0, checkoutComm - xtra) : null;
                  const hasV2Proof = allItems.some(it => it.matchedV2Clip !== null);

                  return (
                    <tr key={`${row.affiliateAccountId}:${row.checkoutId}`}>
                      <td>
                        <strong>{displayDate(row.purchaseLocalDate)}</strong>
                        <small className="sd-muted" style={{ display: 'block' }}>
                          {firstOrderSn ? `SN: ${firstOrderSn}` : `Checkout: ${row.checkoutId}`}
                        </small>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <span>{row.accountLabel}</span>
                          <span className={`sd-badge ${row.accountOrigin === 'v2' ? 'sd-badge-v2' : 'sd-badge-ext'}`}>
                            {accountOriginLabel(row.accountOrigin)}
                          </span>
                        </div>
                        {row.verifiedUsername && <small className="sd-muted">@{row.verifiedUsername}</small>}
                      </td>
                      <td>
                        {row.internalSource === 'Shopeevideo-Shopee' ? (
                          <span className="sd-badge sd-badge-video">Shopeevideo-Shopee</span>
                        ) : (
                          <span className="sd-badge">{row.internalSource ?? 'อื่นๆ'}</span>
                        )}
                      </td>
                      <td>
                        <span className={`sd-badge sd-badge-${st.tone}`}>{st.label}</span>
                      </td>
                      <td>
                        <div>{firstItem?.itemName ?? `(${allItems.length} รายการ)`}</div>
                        <small className="sd-muted">
                          {firstItem?.shopName ?? ''}
                          {allItems.length > 1 ? ` · +อีก ${allItems.length - 1} ชิ้น` : ''}
                        </small>
                        {hasV2Proof && (
                          <div style={{ marginTop: 4 }}>
                            <span className="sd-badge sd-badge-ok">ตรงช่อง + สินค้า (คลังในระบบ)</span>
                          </div>
                        )}
                      </td>
                      <td className="sd-num">{formatBaht(base)}</td>
                      <td className="sd-num">{formatBaht(xtra)}</td>
                      <td className="sd-num"><strong>{formatBaht(checkoutComm)}</strong></td>
                      <td>
                        <button type="button" onClick={() => setSelected(row)}>รายละเอียด</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="sd-pager">
            <span className="sd-muted">
              แสดง {data.offset + 1}–{Math.min(data.offset + data.rows.length, data.total)} จาก {data.total.toLocaleString('th-TH')} Checkout
            </span>
            <div className="sd-inline-actions">
              <button type="button" disabled={data.offset === 0} onClick={() => onPageChange(Math.max(0, data.offset - data.limit))}>
                ก่อนหน้า
              </button>
              <button type="button" disabled={data.nextOffset === null} onClick={() => data.nextOffset !== null && onPageChange(data.nextOffset)}>
                ถัดไป
              </button>
            </div>
          </div>
        </>
      )}

      {selected && (
        <WorkspaceDrawer title={`รายละเอียด Checkout ${selected.checkoutId}`} wide onClose={() => setSelected(null)}>
          <div className="sd-drawer-stack">
            <div className="sd-order-card">
              <div>
                <strong>{selected.accountLabel}</strong>{' '}
                {selected.verifiedUsername && <span className="sd-muted">(@{selected.verifiedUsername})</span>}
              </div>
              <div className="sd-muted">
                วันสั่งซื้อ: {displayDate(selected.purchaseLocalDate)} · วันสำเร็จ: {displayDate(selected.completeLocalDate)} · ช่องทาง: {selected.internalSource ?? '—'}
              </div>
              <div>
                ค่าคอมรวมระดับ Checkout: <strong>{formatBaht(selected.estimatedTotalCommissionMicro ?? selected.affiliateNetCommissionMicro)}</strong>
                {' · '}XTRA: {formatBaht(selected.totalBrandCommissionMicro)}
                {selected.isShopeeCapped ? ' · ติดเพดาน Checkout Cap' : ''}
              </div>
            </div>

            {selected.orders.map(order => {
              const ost = orderStatusInfo(order.orderStatus);
              return (
                <div key={order.orderId} className="sd-order-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <strong>Order {order.orderSn ?? order.orderId}</strong>
                    <span className={`sd-badge sd-badge-${ost.tone}`}>{ost.label}</span>
                  </div>
                  {order.cancelReason && <div className="sd-warning-box">เหตุผลยกเลิก: {order.cancelReason}</div>}
                  <div className="sd-table-scroll">
                    <table className="sd-table">
                      <thead>
                        <tr>
                          <th>สินค้า / ร้านค้า</th>
                          <th className="sd-num">จำนวน</th>
                          <th className="sd-num">ยอดซื้อจริง</th>
                          <th className="sd-num">Base Comm</th>
                          <th className="sd-num">XTRA Comm</th>
                        </tr>
                      </thead>
                      <tbody>
                        {order.items.map(it => (
                          <tr key={`${it.itemId}:${it.modelId}`}>
                            <td>
                              <div><strong>{it.itemName ?? it.itemId}</strong></div>
                              <small className="sd-muted">{it.shopName ?? `Shop ${it.shopId}`} · Item {it.itemId}</small>
                              {it.matchedV2Clip && (
                                <div style={{ marginTop: 4 }}>
                                  <span className="sd-badge sd-badge-ok">
                                    {it.matchedV2Clip.proofLabel} ({it.matchedV2Clip.channelId})
                                  </span>
                                </div>
                              )}
                            </td>
                            <td className="sd-num">{it.qty}</td>
                            <td className="sd-num">{formatBaht(it.actualAmountMicro)}</td>
                            <td className="sd-num">{formatBaht(it.itemCommissionMicro)}</td>
                            <td className="sd-num">{formatBaht(it.cappedBrandCommissionMicro)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        </WorkspaceDrawer>
      )}
    </section>
  );
}
