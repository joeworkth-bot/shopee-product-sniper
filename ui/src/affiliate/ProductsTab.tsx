import type { ProductsResponse } from '../../../src/affiliate/types';
import { classificationInfo, formatBaht, formatInt } from './model';

interface ProductsTabProps {
  data: ProductsResponse | null;
  loading: boolean;
  view: 'products' | 'stores';
  onViewChange: (view: 'products' | 'stores') => void;
  onPageChange: (offset: number) => void;
}

export function ProductsTab({ data, loading, view, onViewChange, onPageChange }: ProductsTabProps) {
  return (
    <section className="sd-panel" aria-label="สินค้าและร้านค้าทำเงิน">
      <div className="sd-panel-head">
        <div>
          <h2>สินค้าและร้านทำเงิน (ROI + Direct vs Halo + Sniper Score)</h2>
          <p className="sd-muted" style={{ margin: '4px 0 0' }}>
            จัดอันดับจากค่าคอมระดับสินค้า (Base Shopee + Seller XTRA) ไม่รวมคำสั่งซื้อที่ยกเลิก
          </p>
        </div>
        <div className="sd-pill-group" role="group" aria-label="มุมมองอันดับ">
          <button type="button" aria-pressed={view === 'products'} onClick={() => onViewChange('products')}>
            อันดับสินค้า
          </button>
          <button type="button" aria-pressed={view === 'stores'} onClick={() => onViewChange('stores')}>
            อันดับร้านค้า
          </button>
        </div>
      </div>

      {data && (
        <>
          <div className="sd-halo-strip" aria-label="สรุปค่าคอมแยกตามประเภทความเชื่อมโยงในระบบ">
            <div className="sd-halo-card">
              <span className="sd-badge sd-badge-ok">ตรงคลิปที่โพสต์ (Direct Hit)</span>
              <strong>{formatBaht(data.classificationSummary.directHitCommissionMicro)}</strong>
            </div>
            <div className="sd-halo-card">
              <span className="sd-badge sd-badge-info">ร้านเดียวกัน (Same-Shop Spillover)</span>
              <strong>{formatBaht(data.classificationSummary.sameShopSpilloverCommissionMicro)}</strong>
            </div>
            <div className="sd-halo-card">
              <span className="sd-badge">สินค้านอกร้านที่ติดตาม (Cross-Shop Halo)</span>
              <strong>{formatBaht(data.classificationSummary.crossShopHaloCommissionMicro)}</strong>
            </div>
          </div>
          <div className="sd-disclosure">{data.scoreNote}</div>
        </>
      )}

      {loading && !data ? (
        <p role="status">กำลังวิเคราะห์สินค้าและร้านค้าทำเงิน…</p>
      ) : !data ? (
        <p className="sd-muted">ยังไม่มีข้อมูล</p>
      ) : view === 'products' ? (
        data.products.length === 0 ? (
          <p className="sd-muted">ไม่พบข้อมูลสินค้าในช่วงเวลาที่เลือก</p>
        ) : (
          <>
            <div className="sd-table-scroll" tabIndex={0}>
              <table className="sd-table">
                <thead>
                  <tr>
                    <th>สินค้า / ร้านค้า</th>
                    <th>ประเภทผลลัพธ์</th>
                    <th className="sd-num">คลิป SENT (ในระบบ)</th>
                    <th>Sniper Score</th>
                    <th className="sd-num">ออเดอร์ / ชิ้น</th>
                    <th className="sd-num">GMV</th>
                    <th className="sd-num">Base Comm</th>
                    <th className="sd-num">XTRA Comm</th>
                    <th className="sd-num">ค่าคอมรวมสินค้า</th>
                  </tr>
                </thead>
                <tbody>
                  {data.products.map(p => {
                    const cls = classificationInfo(p.classification);
                    return (
                      <tr key={`${p.shopId}:${p.itemId}`}>
                        <td>
                          <strong>{p.itemName ?? p.itemId}</strong>
                          <small className="sd-muted" style={{ display: 'block' }}>
                            {p.shopName ?? `Shop ${p.shopId}`} · {p.shopId}:{p.itemId}
                          </small>
                        </td>
                        <td>
                          <span className={`sd-badge sd-badge-${cls.tone}`}>{cls.label}</span>
                        </td>
                        <td className="sd-num">{formatInt(p.v2SentClips)}</td>
                        <td>
                          {p.sniperScore !== null ? (
                            <div>
                              <strong>{p.sniperScore.toFixed(1)}</strong>{' '}
                              <span className={`sd-badge ${p.scoreKind === 'policy' ? 'sd-badge-warn' : 'sd-badge-info'}`}>
                                {p.scoreKind === 'policy' ? 'policy100' : 'วัดผลจริง'}
                              </span>
                              {p.scoreVersion && <small className="sd-muted" style={{ display: 'block' }}>{p.scoreVersion}</small>}
                            </div>
                          ) : (
                            <span className="sd-muted">—</span>
                          )}
                        </td>
                        <td className="sd-num">{formatInt(p.ordersCount)} / {formatInt(p.qty)}</td>
                        <td className="sd-num">{formatBaht(p.gmvMicro)}</td>
                        <td className="sd-num">{formatBaht(p.baseCommissionMicro)}</td>
                        <td className="sd-num">{formatBaht(p.xtraCommissionMicro)}</td>
                        <td className="sd-num"><strong>{formatBaht(p.totalItemCommissionMicro)}</strong></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="sd-pager">
              <span className="sd-muted">ทั้งหมด {data.total.toLocaleString('th-TH')} สินค้า</span>
              <div className="sd-inline-actions">
                <button type="button" disabled={data.offset === 0} onClick={() => onPageChange(Math.max(0, data.offset - data.limit))}>ก่อนหน้า</button>
                <button type="button" disabled={data.nextOffset === null} onClick={() => data.nextOffset !== null && onPageChange(data.nextOffset)}>ถัดไป</button>
              </div>
            </div>
          </>
        )
      ) : data.stores.length === 0 ? (
        <p className="sd-muted">ไม่พบข้อมูลร้านค้าในช่วงเวลาที่เลือก</p>
      ) : (
        <>
          <div className="sd-table-scroll" tabIndex={0}>
            <table className="sd-table">
              <thead>
                <tr>
                  <th>ร้านค้า</th>
                  <th>สถานะในระบบ</th>
                  <th className="sd-num">จำนวนสินค้า</th>
                  <th className="sd-num">คลิป SENT (ในระบบ)</th>
                  <th className="sd-num">ออเดอร์ / ชิ้น</th>
                  <th className="sd-num">GMV</th>
                  <th className="sd-num">Base Comm</th>
                  <th className="sd-num">XTRA Comm</th>
                  <th className="sd-num">ค่าคอมรวมร้าน</th>
                </tr>
              </thead>
              <tbody>
                {data.stores.map(s => (
                  <tr key={s.shopId}>
                    <td>
                      <strong>{s.shopName ?? `Shop ${s.shopId}`}</strong>
                      <small className="sd-muted" style={{ display: 'block' }}>
                        shopId: {s.shopId}{s.trackedStoreKey ? ` · ${s.trackedStoreKey}` : ''}
                      </small>
                    </td>
                    <td>
                      <span className={`sd-badge ${s.trackedInV2 ? 'sd-badge-v2' : ''}`}>
                        {s.trackedInV2 ? 'ติดตามในระบบ' : 'ร้านนอกระบบ'}
                      </span>
                    </td>
                    <td className="sd-num">{formatInt(s.distinctItems)}</td>
                    <td className="sd-num">{formatInt(s.v2SentClips)}</td>
                    <td className="sd-num">{formatInt(s.ordersCount)} / {formatInt(s.qty)}</td>
                    <td className="sd-num">{formatBaht(s.gmvMicro)}</td>
                    <td className="sd-num">{formatBaht(s.baseCommissionMicro)}</td>
                    <td className="sd-num">{formatBaht(s.xtraCommissionMicro)}</td>
                    <td className="sd-num"><strong>{formatBaht(s.totalItemCommissionMicro)}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="sd-pager">
            <span className="sd-muted">ทั้งหมด {data.total.toLocaleString('th-TH')} ร้านค้า</span>
            <div className="sd-inline-actions">
              <button type="button" disabled={data.offset === 0} onClick={() => onPageChange(Math.max(0, data.offset - data.limit))}>ก่อนหน้า</button>
              <button type="button" disabled={data.nextOffset === null} onClick={() => data.nextOffset !== null && onPageChange(data.nextOffset)}>ถัดไป</button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
