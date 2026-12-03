import { useState } from 'react';
import type {
  LocalApi,
  MarketplaceStoreItem,
  ProductInsightItem,
  ProductReadPage,
  PromptCategory,
  PromptCategoryMeta,
} from '../api';
import { ErrorNotice } from '../ErrorNotice';
import { useReadResource } from '../read-resources';

export function MarketplaceRadar({
  api,
  categories,
  onDetail,
  onChanged,
}: {
  api: LocalApi;
  categories: PromptCategoryMeta[];
  onDetail: (item: ProductInsightItem) => void;
  onChanged?: () => Promise<void>;
}) {
  const [category, setCategory] = useState<PromptCategory | ''>('');
  const [minCommPct, setMinCommPct] = useState('');
  const [search, setSearch] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const qs = new URLSearchParams({
    view: 'today',
    source: 'affiliate_marketplace',
    sort: 'score_v2',
    limit: '50',
    compact: '1',
    ...(category ? { category } : {}),
    ...(minCommPct ? { minCommPct } : {}),
    ...(search.trim() ? { search: search.trim() } : {}),
  });

  const productsRes = useReadResource<ProductReadPage>(api, `/api/v1/discovery/products?${qs}`, { keepPrevious: true });
  const shopsRes = useReadResource<{ stores: MarketplaceStoreItem[] }>(api, '/api/v1/stores/marketplace');

  const items = productsRes.data?.items ?? [];
  const shops = shopsRes.data?.stores ?? [];

  async function includeToday(item: ProductInsightItem) {
    const key = `${item.product.shopId}:${item.product.itemId}`;
    setBusyKey(key);
    setError('');
    setNotice('');
    try {
      await api.manualDailySelect({ shopId: item.product.shopId, itemId: item.product.itemId, action: 'include' });
      await Promise.allSettled([productsRes.refresh(), onChanged?.()]);
      setNotice(`ส่ง "${item.product.title ?? item.product.itemId}" เข้าชุดผลิตวันนี้แล้ว`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }

  async function promoteShop(storeKey: string, storeName: string) {
    setBusyKey(`shop:${storeKey}`);
    setError('');
    setNotice('');
    try {
      await api.promoteMarketplaceStore(storeKey);
      await Promise.allSettled([shopsRes.refresh(), productsRes.refresh(), onChanged?.()]);
      setNotice(`เพิ่มร้าน "${storeName}" เข้ารายการร้านที่ติดตามแล้ว (จะสแกน Baseline 2 หน้าในรอบถัดไป)`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section className="marketplace-radar" aria-label="ตลาด ExtraComm (Marketplace Radar)">
      <div className="marketplace-header">
        <div>
          <h3>ตลาด ExtraComm (Marketplace Radar)</h3>
          <p className="muted">สินค้าและร้านค้า ExtraComm จาก Affiliate Portal นอกรายการติดตาม · เลือกส่งเข้าชุดผลิตวันนี้หรือกดติดตามร้านถาวรได้ทันที</p>
        </div>
        <div className="marketplace-filters">
          <label>
            ค้นหาในตลาด
            <input
              type="search"
              placeholder="ชื่อสินค้าหรือร้านค้า"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </label>
          <label>
            ค่าคอมขั้นต่ำ (%)
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              placeholder="เช่น 8"
              value={minCommPct}
              onChange={e => setMinCommPct(e.target.value)}
            />
          </label>
        </div>
      </div>

      {categories.length > 0 && (
        <div className="category-chip-bar" role="group" aria-label="หมวดสินค้าในตลาด ExtraComm">
          <button type="button" className="category-chip" aria-pressed={category === ''} onClick={() => setCategory('')}>ทุกหมวด</button>
          {categories.map(c => (
            <button
              key={c.id}
              type="button"
              className="category-chip"
              aria-pressed={category === c.id}
              onClick={() => setCategory(category === c.id ? '' : c.id)}
            >
              {c.shortLabel}
            </button>
          ))}
        </div>
      )}

      {error && <p className="alert" role="alert"><ErrorNotice message={error} /></p>}
      {notice && <p className="success" role="status">{notice}</p>}

      {!productsRes.data && productsRes.loading ? (
        <p role="status">กำลังโหลดรายการตลาด ExtraComm…</p>
      ) : items.length === 0 ? (
        <p className="workspace-empty">ยังไม่มีสินค้าจากตลาด ExtraComm ในตัวกรองนี้</p>
      ) : (
        <div className="workspace-table-scroll">
          <table className="workspace-table marketplace-table">
            <thead>
              <tr>
                <th>สินค้า / ร้านค้า</th>
                <th>ราคา / ExtraComm</th>
                <th>คะแนน Sniper v2</th>
                <th>การจัดการ</th>
              </tr>
            </thead>
            <tbody>
              {items.map(item => {
                const key = `${item.product.shopId}:${item.product.itemId}`;
                const commPct = item.economics?.effectiveRateBps != null ? (item.economics.effectiveRateBps / 100).toFixed(1) + '%' : '—';
                const estThb = item.economics?.estCommThb != null ? `฿${item.economics.estCommThb.toFixed(0)}/ออเดอร์` : 'ยังไม่ทราบ';
                const shopTracked = !shops.some(s => s.key === item.product.storeKey);
                return (
                  <tr key={key}>
                    <td>
                      <div className="product-name">
                        {item.product.imageUrl && <img src={item.product.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />}
                        <div>
                          <strong>{item.product.title ?? 'ไม่มีชื่อสินค้า'}</strong>
                          <small>{item.product.storeName} · #{item.product.itemId}</small>
                          <div className="product-pill-row">
                            {item.category && <span className="meta-pill cat">{item.category.label}</span>}
                            <span className="meta-pill source">ตลาด ExtraComm</span>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <strong>{item.product.price != null ? `฿${item.product.price.toLocaleString('th-TH')}` : 'ไม่ทราบ'}</strong>
                      <small className="comm-highlight">คอม {commPct} · {estThb}</small>
                      <small>
                        30 วัน: {item.scoreV2?.deltas.sold30d ?? '—'} · สต็อก: {item.product.stock ?? '—'}
                      </small>
                    </td>
                    <td>
                      <strong className="sniper-score">
                        {item.scoreV2 ? item.scoreV2.score.toFixed(1) : '—'}
                        {item.scoreV2 && <span className={`tier-badge tier-${item.scoreV2.tier.toLowerCase()}`}>{item.scoreV2.tier}</span>}
                      </strong>
                      {item.scoreV2 && <small>ความมั่นใจ {item.scoreV2.confidence}</small>}
                    </td>
                    <td>
                      <div className="discovery-row-actions">
                        <button
                          type="button"
                          className="workspace-primary"
                          disabled={busyKey === key || item.selected}
                          onClick={() => void includeToday(item)}
                        >
                          {item.selected ? 'อยู่ในชุดวันนี้แล้ว' : 'ส่งเข้าชุดผลิตวันนี้'}
                        </button>
                        {!shopTracked && (
                          <button
                            type="button"
                            disabled={busyKey === `shop:${item.product.storeKey}`}
                            onClick={() => void promoteShop(item.product.storeKey, item.product.storeName)}
                          >
                            ติดตามร้านนี้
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
      )}

      {shops.length > 0 && (
        <div className="marketplace-shops-box">
          <h4>ร้านค้า ExtraComm ที่ค้นพบ ({shops.length} ร้าน)</h4>
          <div className="marketplace-shops-grid">
            {shops.map(s => (
              <article key={s.key} className="marketplace-shop-card">
                <div>
                  <strong>{s.name}</strong>
                  <small>รหัสร้าน {s.shopId ?? '—'}</small>
                </div>
                <button
                  type="button"
                  disabled={busyKey === `shop:${s.key}`}
                  onClick={() => void promoteShop(s.key, s.name)}
                >
                  ติดตามร้านนี้
                </button>
              </article>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
