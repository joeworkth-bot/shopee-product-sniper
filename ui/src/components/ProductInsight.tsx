import { ErrorNotice } from '../ErrorNotice';
import { displayDateTime } from '../display-time.js';
import { useViewState } from './WorkspaceMotion';
import { WorkspaceDrawer } from './WorkspaceChrome';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  LocalApi,
  type Daily,
  type ProductInsightData,
  type PromptCategory,
  type PromptCategoryMeta,
  type PromptCategorySource,
} from '../api';

const when = (at: string | null | undefined) => (at ? displayDateTime(at, true) : 'ไม่ทราบ');
const reason = (code: string) => ({
  'store-baseline-unknown': 'ข้อมูลเทียบร้านยังไม่พอ',
  'live-baseline-or-delta-unknown': 'ยังไม่มียอดขายที่เทียบได้',
  'acceleration-interval-unknown': 'ยังขาดช่วงยอดขายสำหรับการเปลี่ยนแปลงของอัตรายอดขาย',
  'posted-at-unknown': 'ไม่ทราบวันลงสินค้า',
  'snapshot-stale': 'ข้อมูลสแกนไม่สด',
  'commission-rate-unknown': 'ยังไม่ทราบอัตราค่าคอมมิชชั่น',
  'sales-momentum-unknown': 'ยังไม่ทราบยอดขาย',
  'trust-signals-unknown': 'ยังขาดข้อมูลความน่าเชื่อถือ',
  'affiliate-roi-untested': 'ยังไม่มีประวัติปิดออเดอร์จริงจาก Shopee Video',
}[code] ?? code);

const CATEGORY_SOURCE_LABELS: Record<PromptCategorySource, string> = {
  manual: 'กำหนดเอง',
  shopee_catid: 'จาก Shopee CatID',
  keyword: 'จากคำสำคัญชื่อสินค้า',
  store_default: 'จากค่าประจำร้าน',
  fallback: 'ค่าเริ่มต้นทั่วไป',
};

const FALLBACK_CATEGORIES: PromptCategoryMeta[] = [
  { id: 'FASHION_FOOTWEAR', label: 'รองเท้า', shortLabel: 'รองเท้า', icon: 'footwear' },
  { id: 'FASHION_APPAREL_BAGS', label: 'เสื้อผ้า / กระเป๋า / แฟชั่น', shortLabel: 'เสื้อผ้า/กระเป๋า', icon: 'apparel' },
  { id: 'BEAUTY_CARE', label: 'บิวตี้ / สกินแคร์', shortLabel: 'บิวตี้', icon: 'beauty' },
  { id: 'GADGET_TECH', label: 'แกดเจ็ต / ไอที', shortLabel: 'แกดเจ็ต', icon: 'gadget' },
  { id: 'HOME_LIVING', label: 'ของใช้ / แต่งบ้าน', shortLabel: 'ของใช้บ้าน', icon: 'home' },
  { id: 'FOOD_CONSUMABLE', label: 'อาหาร / เครื่องดื่ม', shortLabel: 'อาหาร', icon: 'food' },
  { id: 'GENERAL', label: 'ทั่วไป', shortLabel: 'ทั่วไป', icon: 'general' },
];

const V2_PILLAR_LABELS: Array<{ key: 'commission' | 'momentum' | 'newness' | 'trust' | 'roi'; label: string }> = [
  { key: 'commission', label: '1. ค่าคอมมิชชั่น (฿/ออเดอร์ & %)' },
  { key: 'momentum', label: '2. แรงขาย (24 ชม. & 30 วัน)' },
  { key: 'newness', label: '3. ความสดใหม่ (Early-Mover)' },
  { key: 'trust', label: '4. ความน่าเชื่อถือ & ช่วงราคา' },
  { key: 'roi', label: '5. ยอดขายจริง Affiliate Video' },
];

export function InsightDialog({
  title,
  onClose,
  children,
  direction = 'vertical',
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  direction?: 'vertical' | 'horizontal';
}) {
  return (
    <WorkspaceDrawer title={title} onClose={onClose} wide={direction === 'horizontal'}>
      {children}
    </WorkspaceDrawer>
  );
}

export function ProductInsight({
  api,
  shopId,
  itemId,
  daily,
  onChanged,
  onClose,
}: {
  api: LocalApi;
  shopId: string;
  itemId: string;
  daily?: Daily | null;
  onChanged?: () => Promise<void>;
  onClose: () => void;
}) {
  const [data, setData] = useState<ProductInsightData | null>(null);
  const [categories, setCategories] = useState<PromptCategoryMeta[]>(FALLBACK_CATEGORIES);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [tab, setTab] = useViewState('product-insight:' + api.base + ':' + shopId + ':' + itemId, 'score');
  const generation = useRef(0);
  const identity = useRef('');
  const loaded = useRef<Set<string>>(new Set());
  identity.current = shopId + ':' + itemId;

  useEffect(() => {
    let alive = true;
    void api.categories().then(res => { if (alive && res.categories?.length) setCategories(res.categories); }).catch(() => { /* keep fallback */ });
    return () => { alive = false; };
  }, [api]);

  useEffect(() => {
    const request = ++generation.current;
    const section = (tab === 'sales' || tab === 'usage' || tab === 'jobs' ? tab : 'score') as 'score' | 'sales' | 'usage' | 'jobs';
    loaded.current = new Set(['score', section]);
    setData(null);
    setError('');
    setNotice('');
    setBusy(false);
    void api.insight(shopId, itemId, undefined, section).then(d => {
      if (request !== generation.current) return;
      if (d.observationCount > 0 || d.observations.length > 0) loaded.current.add('sales');
      if (d.content) {
        if (d.content.jobs.length > 0) loaded.current.add('jobs');
        if (d.content.sentHistory.length > 0 || d.useHistory.length > 0) loaded.current.add('usage');
      }
      setData(d);
    }).catch(e => {
      if (request === generation.current) setError(e instanceof Error ? e.message : String(e));
    });
    return () => { generation.current++; };
  }, [api, shopId, itemId, readAttempt]);

  useEffect(() => {
    if (!data || loaded.current.has(tab) || (tab !== 'sales' && tab !== 'usage' && tab !== 'jobs')) return;
    const request = generation.current;
    const product = identity.current;
    const section = tab;
    loaded.current.add(section);
    void api.insight(shopId, itemId, undefined, section).then(next => {
      if (request !== generation.current || product !== identity.current) return;
      setData(prev => !prev ? next : {
        ...prev,
        observations: section === 'sales' ? next.observations : prev.observations,
        observationCount: section === 'sales' ? next.observationCount : prev.observationCount,
        nextObservationCursor: section === 'sales' ? next.nextObservationCursor : prev.nextObservationCursor,
        useHistory: section === 'usage' ? next.useHistory : prev.useHistory,
        useEventCount: section === 'usage' ? next.useEventCount : prev.useEventCount,
        nextUseCursor: section === 'usage' ? next.nextUseCursor : prev.nextUseCursor,
        content: prev.content && next.content ? {
          ...prev.content,
          ...next.content,
          sentHistory: section === 'usage' ? next.content.sentHistory : prev.content.sentHistory,
          nextCursor: section === 'usage' ? next.content.nextCursor : prev.content.nextCursor,
          unknownCount: section === 'usage' ? next.content.unknownCount : prev.content.unknownCount,
          jobs: section === 'jobs' ? next.content.jobs : prev.content.jobs,
          nextJobCursor: section === 'jobs' ? next.content.nextJobCursor : prev.content.nextJobCursor,
        } : (next.content ?? prev.content),
      });
    }).catch(e => {
      if (request === generation.current && product === identity.current) {
        loaded.current.delete(section);
        setError(e instanceof Error ? e.message : String(e));
      }
    });
  }, [api, shopId, itemId, tab, data]);

  async function more() {
    if (!data || busy) return;
    const cursor = tab === 'sales' ? data.nextObservationCursor : tab === 'jobs' ? data.content?.nextJobCursor : (data.content?.nextCursor ?? data.nextUseCursor);
    if (!cursor) return;
    const request = generation.current;
    const product = identity.current;
    const current = () => request === generation.current && product === identity.current;
    setBusy(true);
    try {
      const next = await api.insight(shopId, itemId, cursor, tab as 'score' | 'sales' | 'usage' | 'jobs');
      if (current()) {
        setData({
          ...data,
          ...next,
          nextObservationCursor: tab === 'sales' ? next.nextObservationCursor : data.nextObservationCursor,
          nextUseCursor: tab === 'usage' ? next.nextUseCursor : data.nextUseCursor,
          observations: tab === 'sales' ? [...data.observations, ...next.observations] : data.observations,
          useHistory: tab === 'usage' ? [...data.useHistory, ...next.useHistory] : data.useHistory,
          content: data.content && next.content ? {
            ...data.content,
            ...next.content,
            nextCursor: tab === 'usage' ? next.content.nextCursor : data.content.nextCursor,
            nextJobCursor: tab === 'jobs' ? next.content.nextJobCursor : data.content.nextJobCursor,
            sentHistory: tab === 'usage' ? [...data.content.sentHistory, ...next.content.sentHistory] : data.content.sentHistory,
            jobs: tab === 'jobs' ? [...data.content.jobs, ...next.content.jobs] : data.content.jobs,
          } : (next.content ?? data.content),
        });
      }
    } catch (e) {
      if (current()) setError(String(e));
    } finally {
      if (current()) setBusy(false);
    }
  }

  async function manualAction(action: 'pin' | 'unpin' | 'include' | 'exclude', successMsg: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api.manualDailySelect({ shopId, itemId, action });
      const section = (tab === 'sales' || tab === 'usage' || tab === 'jobs' ? tab : 'score') as 'score' | 'sales' | 'usage' | 'jobs';
      loaded.current = new Set(['score', section]);
      const refreshed = await api.insight(shopId, itemId, undefined, section);
      setData(refreshed);
      await onChanged?.();
      setNotice(successMsg);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function changeCategory(value: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const nextCat = value === '__auto__' ? null : (value as PromptCategory);
      const updated = await api.setProductCategory(shopId, itemId, nextCat);
      setData(prev => prev ? { ...prev, item: { ...prev.item, category: updated.category } } : prev);
      await onChanged?.();
      setNotice(nextCat ? `เปลี่ยนหมวดสินค้าเป็น "${updated.category.label}" แล้ว` : `คืนค่าหมวดสินค้าเป็นอัตโนมัติ (${updated.category.label}) แล้ว`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const r = data?.item;
  const prodKey = `${shopId}:${itemId}`;
  const isProdLocked = Boolean(daily?.productionLockedKeys?.includes(prodKey));
  const isPinned = Boolean(daily?.pinnedKeys?.includes(prodKey));
  const isV2Policy = r?.policy.formulaVersion === 'sniper-v2';
  const snap = r?.selected ? r.selectionScore : null;
  const incomplete = Boolean(r && !isV2Policy && r.group !== 'new' && r.score && !r.score.complete);
  const isSnapNew = (s: NonNullable<typeof r>['selectionScore']) =>
    Boolean(s && (s.result.reasons.includes('ยังไม่เคยใช้') || (s.result.quality as { policy?: string } | undefined)?.policy === 'never-used'));
  const scoreV2 = r?.scoreV2;
  const econ = r?.economics ?? scoreV2?.economics;

  return (
    <InsightDialog title={r?.product.title ?? 'จัดการสินค้า'} onClose={onClose}>
      {error && data && <p role="alert"><ErrorNotice message={error} /></p>}
      {!data && error && (
        <>
          <div role="alert">
            <h3>{/^Product not found(?: \(409\))?$/.test(error) ? 'ไม่พบสินค้านี้' : 'ยังอ่านรายละเอียดสินค้าไม่ได้'}</h3>
            <p>กลับไปรายการเพื่อตรวจสินค้าที่มีอยู่ หรือลองอ่านรายละเอียดใหม่</p>
          </div>
          <details>
            <summary>รายละเอียดข้อผิดพลาด</summary>
            <p><ErrorNotice message={error} /></p>
          </details>
          <div className="button-row">
            <button onClick={() => { setError(''); setReadAttempt(n => n + 1); }}>ลองอ่านรายละเอียดใหม่</button>
            <button onClick={onClose}>กลับไปรายการสินค้า</button>
          </div>
        </>
      )}
      {notice && <p className="success" role="status">{notice}</p>}
      {!data && !error && <p role="status">กำลังอ่านรายละเอียด…</p>}
      {data && r && (
        <>
          <p className="muted">
            {r.product.storeName} · {shopId}:{itemId}{' '}
            <a href={r.product.productUrl} target="_blank" rel="noopener noreferrer">เปิด Shopee ↗</a>
          </p>
          <div className="button-row">
            <button
              onClick={() => {
                setNotice('');
                setError('');
                void navigator.clipboard.writeText(r.product.productUrl).then(() => setNotice('คัดลอกลิงก์สำเร็จ')).catch(e => setError(String(e)));
              }}
            >
              คัดลอกลิงก์
            </button>
            <button
              onClick={() => {
                setNotice('');
                setError('');
                void api.shortlist(r.product.observationId).then(() => setNotice('บันทึกสินค้าไว้แล้ว')).catch(e => setError(String(e)));
              }}
            >
              บันทึกไว้
            </button>
            {isProdLocked ? (
              <span className="insight-badge selected">ล็อกงานผลิตแล้ว (เริ่มผลิต/ใช้งานแล้ว)</span>
            ) : r.selected ? (
              isPinned ? (
                <button disabled={busy} onClick={() => void manualAction('unpin', 'ปลดปักหมุดแล้ว')}>ปลดปักหมุด</button>
              ) : (
                <button disabled={busy} onClick={() => void manualAction('pin', 'ปักหมุดล็อกในชุดวันนี้แล้ว')}>ปักหมุดล็อกในชุดวันนี้</button>
              )
            ) : r.eligible ? (
              <button disabled={busy} onClick={() => void manualAction('include', 'ดึงสินค้าเข้าชุดวันนี้และปักหมุดแล้ว')}>ดึงเข้าชุดวันนี้</button>
            ) : null}
          </div>

          <div className="insight-v2-topgrid">
            <div className="insight-comm-card" aria-label="คำนวณค่าคอมมิชชั่น">
              <div className="section-head">
                <strong>ประมาณการค่าคอม Video</strong>
                <span className="comm-baht-big">
                  {econ?.estCommThb != null ? `฿${econ.estCommThb.toFixed(2)} / ออเดอร์` : 'ยังไม่ทราบค่าคอม'}
                </span>
              </div>
              <p className="muted">
                ราคา {r.product.price != null ? `฿${r.product.price.toLocaleString('th-TH')}` : 'ไม่ทราบ'}
                {' × '}
                {econ?.effectiveRateBps != null ? `${(econ.effectiveRateBps / 100).toFixed(1)}%` : '—'}
                {econ?.sellerCommThb != null ? ` · Seller ExtraComm ฿${econ.sellerCommThb.toFixed(2)}${econ.isSellerCapped ? ' (ติดเพดานร้าน)' : ''}` : ''}
                {econ?.platformCommThb != null && econ.platformCommThb > 0 ? ` · Platform ฿${econ.platformCommThb.toFixed(2)}${econ.isPlatformCapped ? ` (ติดเพดาน ฿${econ.platformCapThb})` : ''}` : ''}
              </p>
              <small className="muted">
                สต็อก: {r.product.stock ?? 'ไม่ทราบ'} · คะแนนรีวิว: {r.product.rating != null ? `★${r.product.rating.toFixed(1)}` : 'ไม่ทราบ'}
                {r.product.ratingCount != null ? ` (${r.product.ratingCount} รีวิว)` : ''}
                {r.product.shopType ? ` · ร้าน ${r.product.shopType}` : ''}
              </small>
            </div>

            <div className="insight-category-card" aria-label="หมวดสินค้าสำหรับ Prompt Studio">
              <label>
                หมวดสินค้า (Prompt Category)
                <select
                  aria-label="หมวดสินค้า (Prompt Category)"
                  disabled={busy}
                  value={r.category?.source === 'manual' ? r.category.category : '__auto__'}
                  onChange={e => void changeCategory(e.target.value)}
                >
                  <option value="__auto__">อัตโนมัติ ({r.category?.label ?? 'ทั่วไป'})</option>
                  {categories.map(c => (
                    <option key={c.id} value={c.id}>{c.label}</option>
                  ))}
                </select>
              </label>
              <small className="muted">
                ปัจจุบัน: <strong>{r.category?.label ?? 'ทั่วไป'}</strong>
                {r.category ? ` · ที่มา: ${CATEGORY_SOURCE_LABELS[r.category.source]}` : ''}
              </small>
            </div>
          </div>

          <div className="insight-stats">
            <strong>
              {isV2Policy && scoreV2 ? scoreV2.score.toFixed(1) : snap ? snap.result.score.toFixed(1) : incomplete ? '—' : (r.score?.score.toFixed(1) ?? '—')}
              <small>
                {isV2Policy && scoreV2
                  ? `Sniper Score v2 · เกรด ${scoreV2.tier} · ความมั่นใจ ${scoreV2.confidence}`
                  : snap
                    ? `คะแนนตอนคัดเลือก (กฎฉบับที่ ${snap.policy.revision}) · ${isSnapNew(snap) ? 'คัดจากกลุ่มสินค้าใหม่' : 'คัดจากกลุ่มใช้ซ้ำคะแนนสูง'}`
                    : incomplete
                      ? 'รอผลสแกนหลังใช้ครบ 3 รอบจึงจะคำนวณคะแนนรวม'
                      : 'คะแนนจัดลำดับคัดเลือก · 100 คือสิทธิ์เลือกก่อนสำหรับสินค้าที่ยังไม่เคยใช้'}
              </small>
            </strong>
            <strong title="นับตามประวัติที่ผูกชุดงาน ข้อมูลเดิมที่ไม่ผูกชุดอาจไม่ครบ ไม่ใช่จำนวนวันหรือคลิป">
              {r.useCycles}
              <small>ชุดงานที่ใช้ · ใช้ในชุดใหม่ {r.reuseCycles} ครั้ง</small>
            </strong>
            <strong>
              {r.content?.sentCount ?? '—'}
              <small title="รับคำสั่งส่งอัปโหลดแล้ว ไม่ใช่การยืนยันเผยแพร่">รับคำสั่งส่งแล้ว · คลิป</small>
            </strong>
          </div>

          <div className="tabs" aria-label="รายละเอียดสินค้า">
            {[['score', 'คะแนน'], ['sales', 'ยอดขาย'], ['usage', 'การใช้และการส่ง'], ['jobs', 'งานที่เกี่ยวข้อง']].map(([id, label]) => (
              <button key={id} aria-pressed={tab === id} onClick={() => setTab(id!)}>{label}</button>
            ))}
          </div>

          {tab === 'score' && (
            <section>
              {scoreV2 && (
                <div className="insight-v2-pillars">
                  <div className="section-head">
                    <h3>รายละเอียด Sniper Score v2 (5 เสาหลัก)</h3>
                    <span className={`tier-badge tier-${scoreV2.tier.toLowerCase()}`}>
                      {scoreV2.score.toFixed(1)} · เกรด {scoreV2.tier} ({scoreV2.confidence})
                    </span>
                  </div>
                  <div className="v2-pillar-bars">
                    {V2_PILLAR_LABELS.map(({ key, label }) => {
                      const val = scoreV2.pillars[key];
                      const weight = scoreV2.weights[key];
                      return (
                        <div key={key} className="v2-pillar-row">
                          <div className="v2-pillar-label">
                            <span>{label}</span>
                            <strong>{val === null ? 'ไม่ทราบ' : val.toFixed(1)} <small>({weight}%)</small></strong>
                          </div>
                          <div className="v2-pillar-track" aria-hidden="true">
                            <span style={{ width: `${val ?? 0}%` }} className={val === null ? 'missing' : ''} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {r.affiliateRoi && r.affiliateRoi.orders > 0 && (
                    <p className="insight-roi-box">
                      <strong>ประวัติปิดออเดอร์จริง (Shopee Video):</strong>{' '}
                      ทั้งหมด {r.affiliateRoi.orders} ออเดอร์ (สำเร็จ {r.affiliateRoi.completedOrders} · ยกเลิก {r.affiliateRoi.cancelledOrders}) · ค่าคอมสุทธิ ฿{r.affiliateRoi.netCommissionThb.toFixed(2)}
                    </p>
                  )}
                </div>
              )}

              <h3>คะแนนตามกฎปัจจุบัน · ฉบับที่ {r.policy.revision} ({r.policy.formulaVersion})</h3>
              <p>
                {isV2Policy
                  ? (r.score?.reasons.map(reason).join(' · ') || 'คำนวณครบทั้ง 5 เสาหลักเชิงพาณิชย์')
                  : r.group === 'new'
                    ? (r.score ? '100 · ยังไม่เคยใช้' : 'ยังไม่เคยใช้ · รอข้อมูลสแกนที่ผ่านเกณฑ์')
                    : incomplete
                      ? 'ยังไม่รวมเป็นคะแนนคัดเลือก (ต้องมีผลสแกนหลังใช้ครบ 3 รอบและฐานเทียบครบ) · ' + (r.score?.reasons.map(reason).join(' · ') || 'กำลังเก็บข้อมูลเพิ่ม')
                      : r.score?.reasons.map(reason).join(' · ') || 'คำนวณจากหลักฐานยอดขาย'}
              </p>
              {!isV2Policy && (
                <dl className="score-components">
                  {Object.entries({ store: 'ผลงานเทียบร้าน', live: 'ยอดขายล่าสุด', acceleration: 'การเปลี่ยนแปลงของอัตรายอดขาย', freshness: 'ความใหม่' }).map(([k, label]) => (
                    <div key={k}>
                      <dt>{label} · {r.policy.weights[k as keyof typeof r.policy.weights]}%</dt>
                      <dd>{r.score?.components[k as keyof typeof r.policy.weights]?.toFixed(1) ?? 'ไม่ทราบ'}</dd>
                    </div>
                  ))}
                </dl>
              )}

              <h3>
                {r.selected
                  ? 'อยู่ในชุดหลักวันนี้ · อันดับ #' + r.rank + (r.usedToday || r.dailyStatus === 'used' ? ` (โพสต์แล้ววันนี้ · เริ่มพัก ${r.policy.cooldownHours} ชม.)` : '')
                  : r.eligible
                    ? 'เข้าเกณฑ์ · รอเติมตามเป้า'
                    : 'เงื่อนไขที่ยังขาด'}
              </h3>
              {r.reasons.length > 0 && <ul>{r.reasons.map(s => <li key={s}>{s}</li>)}</ul>}

              <h3>คะแนนตอนคัดเลือก</h3>
              {r.selectionScore ? (
                <p>
                  {r.selectionScore.result.score.toFixed(1)} คะแนน · กฎฉบับที่ {r.selectionScore.policy.revision} · {isSnapNew(r.selectionScore) ? 'คัดจากกลุ่มยังไม่เคยใช้' : 'คัดจากกลุ่มใช้ซ้ำคะแนนสูง'}
                  <br />เลือกเมื่อ {when(r.selectionScore.selectedAt)} · อ้างอิง observation เดิม
                </p>
              ) : (
                <p>ไม่มีข้อมูลที่บันทึกไว้</p>
              )}
              <p className="muted">
                เวลาใช้ล่าสุด {when(r.lastUsedAt)} · ครบพัก {when(r.cooldownUntil)}
                <br />ครบเวลาพักยังต้องผ่านเงื่อนไขข้อมูลและเพดานชุดงานที่ใช้
              </p>
            </section>
          )}

          {tab === 'sales' && (
            <section>
              <h3>หลักฐานยอดขาย · {data.observationCount} observations</h3>
              <p>ยอดเปลี่ยนแปลงล่าสุดที่เทียบได้: {r.salesDelta === null ? 'ยังคำนวณไม่ได้' : `+${r.salesDelta}`}</p>
              <table>
                <thead>
                  <tr><th>สแกนเมื่อ</th><th>ยอดต้นทาง</th><th>ความแม่นยำ</th><th>เปลี่ยนแปลงที่เทียบได้</th><th>หลักฐาน</th><th>วันลงสินค้า</th></tr>
                </thead>
                <tbody>
                  {data.observations.map(o => (
                    <tr key={o.observationId}>
                      <td>{when(o.observedAt)}</td>
                      <td>{o.salesRaw ?? 'ไม่ทราบ'}</td>
                      <td>{o.salesPrecision === 'exact' ? 'ตัวเลขตรง' : o.salesPrecision === 'rounded' ? 'ปัดเศษ' : 'ไม่ทราบ'}</td>
                      <td>{o.salesDelta === null ? 'ไม่ทราบ' : o.salesDelta}</td>
                      <td>{o.purpose === 'normal' ? 'รอบปกติ' : o.purpose === 'recovery' ? 'กู้คืน · ไม่นับรอบปกติ' : o.purpose + ' · ไม่นับรอบปกติ'}</td>
                      <td>{when(o.postedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="muted">ยอดปัดเศษใช้คำนวณยอดเพิ่มที่แน่นอนไม่ได้ และข้อมูลไม่ทราบไม่แทนด้วยศูนย์</p>
            </section>
          )}

          {tab === 'usage' && (
            <section>
              <h3>ใช้สินค้าแล้ว {r.useCycles} ชุดงาน · นำกลับมาใช้ในชุดใหม่ {r.reuseCycles} ครั้ง · รับคำสั่งส่งแล้ว {r.content?.sentCount ?? 'ไม่ทราบ'} ครั้ง</h3>
              <p>จำนวนชุดอิงประวัติที่ผูกชุดงาน ข้อมูลเดิมที่ไม่ผูกชุดอาจไม่ครบ · เริ่มพักเมื่อรับคำสั่งส่งครั้งแรกในชุดรายวัน การส่งเพิ่มในชุดเดียวกันไม่เริ่มเวลาพักใหม่</p>
              {r.content?.byChannel.map(c => (
                <p key={c.channelId}><a href={'#devices/channel/' + encodeURIComponent(c.channelId)}>{c.channelId}</a> · SENT {c.sentCount} ครั้ง</p>
              ))}
              {data.content ? (
                <>
                  <p>หลักฐานเผยแพร่เดิม {data.content.legacyPublishedCount} ครั้ง (แยกจาก SENT) · ผลไม่ทราบ {data.content.unknownCount} งาน · ไม่เพิ่ม SENT และห้ามส่งซ้ำ</p>
                  <table>
                    <thead><tr><th>รับคำสั่งส่งหรือยืนยันเผยแพร่เมื่อ</th><th>บัญชี / เครื่องตอนส่ง</th><th>วันชุดงาน</th></tr></thead>
                    <tbody>
                      {data.content.sentHistory.map(s => (
                        <tr key={s.packageId}>
                          <td>{when(s.sentAt ?? s.verifiedAt)}</td>
                          <td>@{s.accountId}<small>{s.serial}</small></td>
                          <td>{s.localDate ?? 'ไม่ทราบ'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              ) : !r.content ? (
                <p role="status">ประวัติการส่งยังอ่านไม่ได้ · ประวัติใช้จากฐานสแกนยังแสดงได้</p>
              ) : null}
              <details>
                <summary>เหตุการณ์เดิมและการย้อนรายการ</summary>
                {data.useHistory.map(e => (
                  <p key={e.useEventId}>
                    {when(e.occurredAt)} · {e.source === 'studio' ? 'หลักฐานงาน' : 'บันทึกเดิม'} · {e.eventKind === 'reversal' ? 'ย้อนรายการ' : e.reason ?? 'เหตุการณ์ใช้สินค้าเดิม'} · {e.useEventId}
                  </p>
                ))}
              </details>
            </section>
          )}

          {tab === 'jobs' && (
            <section>
              <h3>งานผลิตและคลิปที่เกี่ยวข้อง</h3>
              {data.content?.jobs.map(j => (
                <article className="insight-job" key={j.id}>
                  <strong>{j.channelName}</strong>
                  <p>บัญชี @{j.accountId ?? 'ไม่ทราบ'}</p>
                  <p>ดูสถานะล่าสุดในรายละเอียดงาน</p>
                  <details>
                    <summary>ข้อมูลทางเทคนิคของงาน</summary>
                    <p>สถานะที่บันทึก: {j.state}</p>
                    <p>รหัสงาน: {j.id}</p>
                    <p>รหัสเครื่อง: {j.serial ?? 'ไม่ทราบ'}</p>
                  </details>
                  <a href={'#production/job/' + encodeURIComponent(j.id) + '?fromProduct=' + shopId + '/' + itemId}>เปิดงานผลิต</a>{' '}
                  {j.videoAssetId && <a href={'#library/clip/' + encodeURIComponent(j.id)}>ดูคลิป</a>}{' '}
                  <a href={'#upload/product/' + shopId + '/' + itemId}>ดูคิวอัปโหลด</a>
                </article>
              ))}
              {!data.content && !r.content && <p>คลังคอนเทนต์ไม่พร้อม</p>}
              {data.content && !data.content.jobs.length && <p>ยังไม่มีงานที่เกี่ยวข้อง</p>}
            </section>
          )}

          {(tab === 'sales' ? data.nextObservationCursor : tab === 'jobs' ? data.content?.nextJobCursor : tab === 'usage' ? (data.content?.nextCursor ?? data.nextUseCursor) : null) && (
            <button disabled={busy} onClick={() => void more()}>โหลดประวัติเพิ่ม</button>
          )}
          <small>ข้อมูลเมื่อ {when(data.updatedAt)}</small>
        </>
      )}
    </InsightDialog>
  );
}
