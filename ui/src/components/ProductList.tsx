import { displayDate } from '../display-time.js';
import type { ProductInsightItem, ScoreV2Result } from '../api';

const PILLAR_KEYS = ['commission', 'momentum', 'newness', 'trust', 'roi'] as const;
const PILLAR_NAMES: Record<(typeof PILLAR_KEYS)[number], string> = {
  commission: 'ค่าคอม',
  momentum: 'แรงขาย',
  newness: 'ความใหม่',
  trust: 'ความน่าเชื่อถือ',
  roi: 'ROI จริง',
};

function PillarMicroBar({ scoreV2 }: { scoreV2: ScoreV2Result }) {
  return (
    <div className="v2-micro-bar" aria-label={`คะแนน 5 เสาหลัก ความมั่นใจ ${scoreV2.confidence}`}>
      {PILLAR_KEYS.map(key => {
        const val = scoreV2.pillars[key];
        const level = val === null ? 'missing' : val >= 75 ? 'high' : val >= 45 ? 'mid' : 'low';
        return (
          <span
            key={key}
            className={`v2-micro-seg ${level}`}
            title={`${PILLAR_NAMES[key]}: ${val === null ? 'ยังไม่ทราบ' : val.toFixed(0)}`}
          />
        );
      })}
    </div>
  );
}

export function DiscoveryProductList({
  items,
  onDetail,
  onManualSelect,
  manualBusy = false,
  lockedKeys = [],
  pinnedKeys = [],
  productionLockedKeys = [],
}: {
  items: ProductInsightItem[];
  onDetail: (item: ProductInsightItem) => void;
  onManualSelect?: ((item: ProductInsightItem, action: 'include' | 'exclude') => void) | undefined;
  manualBusy?: boolean | undefined;
  lockedKeys?: string[] | undefined;
  pinnedKeys?: string[] | undefined;
  productionLockedKeys?: string[] | undefined;
}) {
  if (!items.length) return <p className="workspace-empty">ไม่พบสินค้าตามตัวกรองนี้</p>;
  const lockedSet = new Set(lockedKeys);
  const pinnedSet = new Set(pinnedKeys);
  const prodLockedSet = new Set(productionLockedKeys);

  return (
    <div className="workspace-table-scroll">
      <table className="workspace-table discovery-table">
        <thead>
          <tr>
            <th>สินค้า / ร้าน</th>
            <th>ราคา / ยอดขาย</th>
            <th>คะแนนคัดเลือก</th>
            <th>สถานะ</th>
            <th>การจัดการ</th>
          </tr>
        </thead>
        <tbody>
          {items.map(item => {
            const product = item.product;
            const identity = product.shopId + ':' + product.itemId;
            const precision =
              product.salesPrecision === 'rounded'
                ? 'ยอดปัดเศษ'
                : product.salesPrecision === 'exact'
                  ? 'ตัวเลขตรง'
                  : 'ยังไม่ทราบยอด';
            const isProdLocked = prodLockedSet.has(identity);
            const isPinned = pinnedSet.has(identity);
            const isLocked = lockedSet.has(identity);
            const isV2Policy = item.policy.formulaVersion === 'sniper-v2';
            const snap = item.selected ? item.selectionScore : null;
            const incomplete = !isV2Policy && item.group !== 'new' && Boolean(item.score && !item.score.complete);
            const isSnapNew = Boolean(
              snap
              && (snap.result.reasons.includes('ยังไม่เคยใช้')
                || (snap.result.quality as { policy?: string } | undefined)?.policy === 'never-used'),
            );
            const scoreV2 = item.scoreV2;
            const scoreText = isV2Policy && scoreV2
              ? scoreV2.score.toFixed(1)
              : snap
                ? snap.result.score.toFixed(1)
                : incomplete
                  ? '—'
                  : (item.score?.score.toFixed(1) ?? '—');
            const scoreNote = isV2Policy && scoreV2
              ? `ความมั่นใจ ${scoreV2.confidence} · ${item.group === 'new' ? 'ยังไม่เคยใช้' : `ใช้แล้ว ${item.useCycles} รอบ`}${scoreV2.breakout ? ' · Breakout' : scoreV2.hot ? ' · กำลังเร่งตัว' : ''}`
              : snap
                ? (isSnapNew ? 'คัดจากกลุ่ม: ยังไม่เคยใช้' : `คัดจากกลุ่ม: ใช้ซ้ำ (${item.useCycles} รอบ)`)
                  + (item.usedToday || item.dailyStatus === 'used' ? ' · โพสต์วันนี้แล้ว' : snap.result.hot ? ' · กำลังเร่งตัว' : '')
                : item.group === 'new'
                  ? 'ยังไม่เคยใช้'
                  : incomplete
                    ? `ใช้แล้ว (${item.useCycles} รอบ) · รอผลสแกนครบ 3 รอบ`
                    : `สินค้าที่ใช้แล้ว (${item.useCycles} รอบ)` + (item.score?.hot ? ' · กำลังเร่งตัว' : '');
            const badgeClass = item.selected ? 'selected' : item.eligible ? 'eligible' : 'waiting';
            const badgeLabel = item.selected ? 'เลือกแล้ว · #' + item.rank : item.eligible ? 'พร้อมคัดเลือก' : 'รอเงื่อนไข';
            const statusNote = item.selected
              ? item.usedToday || item.dailyStatus === 'used'
                ? `โพสต์แล้ววันนี้ · เริ่มพัก ${item.policy.cooldownHours} ชม.`
                : isProdLocked
                  ? 'ล็อกงานผลิตแล้ว (ห้ามแทนที่)'
                  : isPinned
                    ? 'ปักหมุดล็อกในชุดวันนี้'
                    : isLocked
                      ? 'ล็อกในชุดวันนี้'
                      : 'อยู่ในชุดหลักวันนี้ (ปรับอันดับได้)'
              : item.eligible
                ? 'รอเติมตามเป้าสินค้า'
                : (item.usedToday ? 'เพิ่งโพสต์วันนี้ · ' : '') + (item.reasons[0] ?? 'ยังไม่ผ่านเกณฑ์');

            const econ = item.economics;
            const commPct = econ?.effectiveRateBps != null ? (econ.effectiveRateBps / 100).toFixed(1) + '%' : null;
            const estThb = econ?.estCommThb != null ? `฿${econ.estCommThb.toFixed(0)}/ออเดอร์` : null;
            const sold30d = scoreV2?.deltas.sold30d ?? null;
            const deltaDisplay = item.salesDelta ?? scoreV2?.deltas.current ?? null;
            const postedMs = product.postedAt ? Date.parse(product.postedAt) : NaN;
            const isPosted24h = Number.isFinite(postedMs) && Date.parse(product.observedAt) - postedMs <= 24 * 3_600_000 && Date.parse(product.observedAt) >= postedMs;

            return (
              <tr key={identity}>
                <td>
                  <div className="product-name">
                    {product.imageUrl && <img src={product.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />}
                    <div>
                      <strong>{product.title ?? 'ไม่มีชื่อสินค้า'}</strong>
                      <small>{product.storeName} · #{product.itemId}</small>
                      <div className="product-pill-row">
                        {item.category && <span className="meta-pill cat">{item.category.label}</span>}
                        {item.isNewToday && <span className="meta-pill new">ใหม่วันนี้</span>}
                        {!item.isNewToday && isPosted24h && <span className="meta-pill fresh">ลงขาย 24 ชม.</span>}
                        {product.discoverySource === 'affiliate_marketplace' && <span className="meta-pill source">ตลาด ExtraComm</span>}
                        {product.discoverySource === 'intraday_watch' && <span className="meta-pill source">เฝ้าระวัง</span>}
                      </div>
                      <small>ลงสินค้า {product.postedAt ? displayDate(product.postedAt) : 'ไม่ทราบวันที่'}</small>
                    </div>
                  </div>
                </td>
                <td data-label="ราคา / ยอดขาย">
                  <span data-label="ราคา">{product.price === null ? 'ไม่ทราบ' : '฿' + product.price.toLocaleString('th-TH')}</span>
                  {' · '}
                  <span data-label="ยอดขาย">{product.salesRaw ?? 'ไม่ทราบ'}</span>
                  {(commPct || estThb) && (
                    <small className="comm-highlight">
                      ExtraComm {commPct ?? '—'}{estThb ? ` · ${estThb}` : ''}
                    </small>
                  )}
                  <small>
                    {precision} · {deltaDisplay === null ? 'ยังเทียบยอดไม่ได้' : 'เพิ่ม ' + deltaDisplay}
                    {sold30d !== null ? ` · 30วัน ${sold30d}` : ''}
                    {product.stock !== null && product.stock !== undefined ? ` · สต็อก ${product.stock}` : ''}
                    {product.rating !== null ? ` · ★${product.rating.toFixed(1)}` : ''}
                  </small>
                </td>
                <td data-label="คะแนนคัดเลือก">
                  <div className="score-cell-head">
                    <strong className="sniper-score">{scoreText}</strong>
                    {scoreV2 && (
                      <span className={`tier-badge tier-${scoreV2.tier.toLowerCase()}`} title={`Sniper v2: ${scoreV2.score.toFixed(1)} (${scoreV2.confidence})`}>
                        {scoreV2.tier}
                      </span>
                    )}
                  </div>
                  {scoreV2 && <PillarMicroBar scoreV2={scoreV2} />}
                  <small>{scoreNote}</small>
                </td>
                <td data-label="สถานะ">
                  <span className={'insight-badge ' + badgeClass}>{badgeLabel}</span>
                  {item.affiliateRoi && item.affiliateRoi.orders > 0 && (
                    <span className="meta-pill roi">
                      ออเดอร์จริง {item.affiliateRoi.orders} · ฿{item.affiliateRoi.netCommissionThb.toFixed(0)}
                    </span>
                  )}
                  <small>{statusNote}</small>
                </td>
                <td data-label="การจัดการ">
                  <div className="discovery-row-actions">
                    {onManualSelect && !isProdLocked && !item.selected && (
                      <button
                        type="button"
                        disabled={manualBusy || !item.eligible}
                        onClick={() => onManualSelect(item, 'include')}
                      >
                        ดึงเข้าชุดวันนี้
                      </button>
                    )}
                    <button type="button" onClick={() => onDetail(item)}>จัดการ</button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
