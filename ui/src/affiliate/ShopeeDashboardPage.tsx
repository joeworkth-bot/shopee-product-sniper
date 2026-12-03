import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type LocalApi } from '../api';
import { bangkokToday, displayDate, displayDateTime } from '../display-time';
import type {
  AttributionFilter,
  ConnectionsResponse,
  CoverageMeta,
  OrderStatusFilter,
  OrdersResponse,
  OverviewResponse,
  ProductsResponse,
  SyncOperationProgress,
  ValidationResponse,
} from '../../../src/affiliate/types';
import { AffiliateApi } from './api';
import {
  accountGroupOptions,
  accountOriginLabel,
  buildApiQuery,
  buildShopeeHash,
  parseShopeeRoute,
  shopeePeriods,
  shopeeTabs,
  syncStateInfo,
  type ShopeeRouteState,
  type ShopeeTab,
} from './model';
import { OverviewTab } from './OverviewTab';
import { OrdersTab } from './OrdersTab';
import { ProductsTab } from './ProductsTab';
import { ValidationTab } from './ValidationTab';
import { ConnectionsTab } from './ConnectionsTab';
import './affiliate.css';

export function ShopeeDashboardPage({ api }: { api: LocalApi }) {
  const affiliateApi = useMemo(() => new AffiliateApi(api), [api]);
  const [hash, setHash] = useState(() => location.hash);
  const route = useMemo(() => parseShopeeRoute(hash), [hash]);

  const [customOpen, setCustomOpen] = useState(route.period === 'custom');
  const [customFrom, setCustomFrom] = useState(route.from || bangkokToday());
  const [customTo, setCustomTo] = useState(route.to || bangkokToday());
  const [dateFormError, setDateFormError] = useState('');

  // Tab-local filters
  const [orderStatus, setOrderStatus] = useState<OrderStatusFilter>('all');
  const [orderAttr, setOrderAttr] = useState<AttributionFilter>('all');
  const [orderSearch, setOrderSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [orderOffset, setOrderOffset] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(orderSearch.trim()), 200);
    return () => clearTimeout(t);
  }, [orderSearch]);

  const [productView, setProductView] = useState<'products' | 'stores'>('products');
  const [productOffset, setProductOffset] = useState(0);

  const [valMonth, setValMonth] = useState('');
  const [valOffset, setValOffset] = useState(0);

  // Loaded data per tab (on-demand GET, zero 15s background polling)
  const [overviewData, setOverviewData] = useState<OverviewResponse | null>(null);
  const [ordersData, setOrdersData] = useState<OrdersResponse | null>(null);
  const [productsData, setProductsData] = useState<ProductsResponse | null>(null);
  const [validationsData, setValidationsData] = useState<ValidationResponse | null>(null);
  const [connectionsData, setConnectionsData] = useState<ConnectionsResponse | null>(null);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [exportingCsv, setExportingCsv] = useState(false);

  const [syncOp, setSyncOp] = useState<SyncOperationProgress | null>(null);
  const [syncError, setSyncError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    const onHash = () => setHash(location.hash);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    setCustomOpen(route.period === 'custom');
    if (route.from) setCustomFrom(route.from);
    if (route.to) setCustomTo(route.to);
  }, [route.period, route.from, route.to]);

  const navigate = useCallback((patch: Partial<ShopeeRouteState>) => {
    const next: ShopeeRouteState = { ...route, ...patch };
    if (patch.group !== undefined && patch.group !== route.group && patch.account === undefined) {
      next.account = '';
    }
    if (
      patch.period !== undefined
      || patch.from !== undefined
      || patch.to !== undefined
      || patch.scope !== undefined
      || patch.basis !== undefined
      || patch.group !== undefined
      || patch.account !== undefined
    ) {
      setOrderOffset(0);
      setProductOffset(0);
      setValOffset(0);
    }
    const nextHash = buildShopeeHash(next);
    setHash(nextHash);
    location.hash = nextHash;
  }, [route]);

  // Load unfiltered account list & any already-running sync once per API instance so the account dropdown never loses options when filtering.
  const connectionsLoadedForApi = useRef<AffiliateApi | null>(null);
  useEffect(() => {
    if (connectionsLoadedForApi.current === affiliateApi || route.tab === 'connections') return;
    connectionsLoadedForApi.current = affiliateApi;
    let completed = false;
    const controller = new AbortController();
    affiliateApi.connections(controller.signal).then(c => {
      completed = true;
      setConnectionsData(c);
      if (c.activeSync && c.activeSync.status === 'RUNNING') {
        setSyncOp(c.activeSync);
      }
    }).catch(() => {
      if (!completed && connectionsLoadedForApi.current === affiliateApi) connectionsLoadedForApi.current = null;
    });
    return () => {
      controller.abort();
      if (!completed && connectionsLoadedForApi.current === affiliateApi) connectionsLoadedForApi.current = null;
    };
  }, [affiliateApi, route.tab]);

  const loadActiveTab = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setErrorMsg('');
    try {
      if (route.tab === 'overview') {
        const res = await affiliateApi.overview(buildApiQuery(route), signal);
        setOverviewData(res);
      } else if (route.tab === 'orders') {
        const res = await affiliateApi.orders(
          buildApiQuery(route, {
            status: orderStatus,
            attributionType: orderAttr,
            search: debouncedSearch || undefined,
            offset: orderOffset,
            limit: 50,
          }),
          signal,
        );
        setOrdersData(res);
      } else if (route.tab === 'products') {
        const res = await affiliateApi.products(
          buildApiQuery(route, {
            view: productView,
            offset: productOffset,
            limit: 50,
          }),
          signal,
        );
        setProductsData(res);
      } else if (route.tab === 'validations') {
        const res = await affiliateApi.validations(
          buildApiQuery(route, {
            month: valMonth || undefined,
            offset: valOffset,
            limit: 50,
          }),
          signal,
        );
        setValidationsData(res);
      } else {
        const res = await affiliateApi.connections(signal);
        connectionsLoadedForApi.current = affiliateApi;
        setConnectionsData(res);
        if (res.activeSync && res.activeSync.status === 'RUNNING') {
          setSyncOp(res.activeSync);
        }
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof ApiError) {
        setErrorMsg(error.serverMessage ?? `โหลดข้อมูลไม่สำเร็จ (${error.code})`);
      } else {
        setErrorMsg(error instanceof Error ? error.message : 'โหลดข้อมูลไม่สำเร็จ');
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [affiliateApi, route, orderStatus, orderAttr, debouncedSearch, orderOffset, productView, productOffset, valMonth, valOffset]);

  useEffect(() => {
    const controller = new AbortController();
    void loadActiveTab(controller.signal);
    return () => controller.abort();
  }, [loadActiveTab, refreshTick]);

  // Poll /sync/:operationId every 1.5s ONLY while an active sync operation is RUNNING.
  const syncOpId = syncOp?.status === 'RUNNING' ? syncOp.operationId : null;
  const loadRef = useRef(loadActiveTab);
  loadRef.current = loadActiveTab;

  useEffect(() => {
    if (!syncOpId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const latest = await affiliateApi.syncStatus(syncOpId);
        if (cancelled) return;
        setSyncOp(latest);
        if (latest.status !== 'RUNNING') {
          setRefreshTick(t => t + 1);
          return;
        }
      } catch {
        if (cancelled) return;
      }
      if (!cancelled) {
        timer = setTimeout(() => void poll(), 1500);
      }
    };
    let timer = setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [affiliateApi, syncOpId]);

  const triggerSync = useCallback(async (accountIds?: string[], lookbackDays?: 7 | 14 | 30 | 90) => {
    setSyncError('');
    try {
      const op = await affiliateApi.startSync({
        ...(accountIds ? { accountIds } : {}),
        ...(lookbackDays ? { lookbackDays } : {}),
      });
      setSyncOp(op);
      if (op.status !== 'RUNNING') {
        setRefreshTick(t => t + 1);
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'SYNC_ALREADY_RUNNING' && typeof error.details?.operationId === 'string') {
        try {
          const running = await affiliateApi.syncStatus(error.details.operationId);
          setSyncOp(running);
          return;
        } catch { /* fall through to error message */ }
      }
      if (error instanceof ApiError) {
        setSyncError(error.serverMessage ?? `เริ่มซิงก์ไม่สำเร็จ (${error.code})`);
      } else {
        setSyncError(error instanceof Error ? error.message : 'เริ่มซิงก์ไม่สำเร็จ');
      }
    }
  }, [affiliateApi]);

  const handleExportCsv = useCallback(async () => {
    setExportingCsv(true);
    setErrorMsg('');
    try {
      // Only apply Tab 2 sub-filters when exporting directly from the Orders tab.
      const orderExtra = route.tab === 'orders'
        ? {
          status: orderStatus,
          attributionType: orderAttr,
          search: orderSearch.trim() || undefined,
        }
        : undefined;
      const params = buildApiQuery(route, orderExtra);
      const blob = await affiliateApi.downloadOrdersCsv(params);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `shopee-dashboard-orders-${bangkokToday()}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setErrorMsg(error instanceof ApiError ? (error.serverMessage ?? `ส่งออก CSV ไม่สำเร็จ (${error.code})`) : 'ส่งออก CSV ไม่สำเร็จ');
    } finally {
      setExportingCsv(false);
    }
  }, [affiliateApi, route, orderStatus, orderAttr, orderSearch]);

  // Account selector options from whichever loaded payload has accounts
  const accountChoices = useMemo(() => {
    const raw = connectionsData?.accounts ?? overviewData?.accounts ?? [];
    return raw.filter(a => route.group === 'all' || a.accountOrigin === route.group);
  }, [connectionsData, overviewData, route.group]);

  const activeCoverage: CoverageMeta | null =
    route.tab === 'overview' ? overviewData?.coverage ?? null
      : route.tab === 'orders' ? ordersData?.coverage ?? null
        : route.tab === 'products' ? productsData?.coverage ?? null
          : route.tab === 'validations' ? validationsData?.coverage ?? null
            : connectionsData?.coverage ?? null;

  const hasCoverageWarning = !!activeCoverage && (
    activeCoverage.coveredAccounts < activeCoverage.totalAccounts
    || activeCoverage.expiredAccountIds.length > 0
    || activeCoverage.captchaAccountIds.length > 0
  );

  const syncRunning = syncOp?.status === 'RUNNING';

  return (
    <section className="sd-page" aria-label="Shopee Dashboard รายงานค่าคอมมิชชั่นรายช่อง">
      <nav className="sd-tabs" role="tablist" aria-label="หมวดรายงาน Shopee Dashboard">
        {shopeeTabs.map(([id, label], index) => (
          <button
            key={id}
            id={`sd-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={route.tab === id}
            aria-controls={`sd-panel-${id}`}
            tabIndex={route.tab === id ? 0 : -1}
            onClick={() => navigate({ tab: id as ShopeeTab })}
            onKeyDown={event => {
              const next =
                event.key === 'ArrowRight' ? (index + 1) % shopeeTabs.length
                  : event.key === 'ArrowLeft' ? (index + shopeeTabs.length - 1) % shopeeTabs.length
                    : event.key === 'Home' ? 0
                      : event.key === 'End' ? shopeeTabs.length - 1
                        : null;
              if (next !== null) {
                event.preventDefault();
                const target = shopeeTabs[next]![0];
                navigate({ tab: target });
                document.getElementById(`sd-tab-${target}`)?.focus();
              }
            }}
          >
            {label}
          </button>
        ))}
      </nav>

      {route.tab !== 'connections' && (
        <div className="sd-toolbar" role="region" aria-label="ตัวกรองรายงาน Shopee Dashboard">
          <div className="sd-toolbar-row">
            <div className="sd-pill-group" role="group" aria-label="ช่วงเวลา">
              {shopeePeriods.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={route.period === id}
                  onClick={() => {
                    setDateFormError('');
                    if (id === 'custom') {
                      setCustomOpen(true);
                      return;
                    }
                    setCustomOpen(false);
                    setOrderOffset(0);
                    setProductOffset(0);
                    setValOffset(0);
                    navigate({ period: id, from: '', to: '' });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="sd-actions">
              <button
                type="button"
                className="sd-btn-primary"
                disabled={syncRunning}
                onClick={() => void triggerSync()}
              >
                {syncRunning ? 'กำลังซิงก์ข้อมูล…' : 'ซิงก์ข้อมูลทั้งหมด'}
              </button>
              <button type="button" disabled={exportingCsv} onClick={() => void handleExportCsv()}>
                {exportingCsv ? 'กำลังส่งออก…' : 'ส่งออก CSV'}
              </button>
              <button type="button" disabled={loading} onClick={() => setRefreshTick(t => t + 1)}>
                รีเฟรช
              </button>
            </div>
          </div>

          {customOpen && (
            <form
              className="sd-custom-dates"
              onSubmit={e => {
                e.preventDefault();
                if (!customFrom || !customTo || customFrom > customTo) {
                  setDateFormError('กรุณาระบุวันเริ่มต้นและสิ้นสุดให้ถูกต้อง');
                  return;
                }
                setDateFormError('');
                setOrderOffset(0);
                setProductOffset(0);
                setValOffset(0);
                navigate({ period: 'custom', from: customFrom, to: customTo });
              }}
            >
              <label>
                ตั้งแต่วันที่
                <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)} required />
              </label>
              <label>
                ถึงวันที่
                <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)} required />
              </label>
              <button type="submit">ใช้ช่วงวันที่</button>
              {dateFormError && <span role="alert" style={{ color: '#FFA4AC' }}>{dateFormError}</span>}
            </form>
          )}

          <div className="sd-toolbar-row">
            <div className="sd-pill-group" role="group" aria-label="กลุ่มบัญชี">
              {accountGroupOptions.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={route.group === id}
                  onClick={() => {
                    setOrderOffset(0);
                    setProductOffset(0);
                    setValOffset(0);
                    navigate({ group: id, account: '' });
                  }}
                >
                  {label}
                </button>
              ))}
              <select
                aria-label="เลือกบัญชีเฉพาะ"
                value={route.account}
                onChange={e => {
                  setOrderOffset(0);
                  setProductOffset(0);
                  setValOffset(0);
                  navigate({ account: e.target.value });
                }}
              >
                <option value="">ทุกบัญชีในกลุ่มที่เลือก</option>
                {accountChoices.map(a => (
                  <option key={a.affiliateAccountId} value={a.affiliateAccountId}>
                    {a.displayLabel} ({accountOriginLabel(a.accountOrigin)})
                  </option>
                ))}
              </select>
            </div>

            <div className="sd-pill-group" role="group" aria-label="ขอบเขตช่องทางและฐานวันที่">
              <button
                type="button"
                className="sd-pill-video"
                aria-pressed={route.scope === 'shopee_video'}
                onClick={() => navigate({ scope: 'shopee_video' })}
              >
                เฉพาะ Shopee Video
              </button>
              <button
                type="button"
                aria-pressed={route.scope === 'all_affiliate'}
                onClick={() => navigate({ scope: 'all_affiliate' })}
              >
                Affiliate รวม
              </button>

              <button
                type="button"
                aria-pressed={route.basis === 'purchase_time'}
                onClick={() => navigate({ basis: 'purchase_time' })}
              >
                วันสั่งซื้อ
              </button>
              <button
                type="button"
                aria-pressed={route.basis === 'complete_time'}
                onClick={() => navigate({ basis: 'complete_time' })}
              >
                วันสำเร็จ
              </button>
            </div>
          </div>
        </div>
      )}

      {syncError && (
        <div className="sd-error-box" role="alert">
          {syncError}
        </div>
      )}

      {syncOp && (
        <section className="sd-sync-progress" role="status" aria-label="ความคืบหน้าการซิงก์ Shopee Affiliate">
          <div className="sd-sync-progress-head">
            <strong>
              {syncOp.status === 'RUNNING'
                ? 'กำลังซิงก์ข้อมูลแบบทีละบัญชี (เว้นช่วงอัตโนมัติ)…'
                : syncOp.status === 'COMPLETED'
                  ? 'ซิงก์ข้อมูลเสร็จสมบูรณ์แล้ว'
                  : 'ซิงก์ข้อมูลเสร็จสิ้น (มีบางบัญชีต้องตรวจสอบ)'}
            </strong>
            {syncOp.status !== 'RUNNING' && (
              <button type="button" onClick={() => setSyncOp(null)}>ปิดแถบสถานะ</button>
            )}
          </div>
          <div className="sd-sync-chips">
            {syncOp.accounts.map(a => {
              const st = syncStateInfo(a.state);
              return (
                <span key={a.affiliateAccountId} className="sd-sync-chip">
                  <span>{a.displayLabel}</span>
                  <span className={`sd-badge sd-badge-${st.tone}`}>{st.label}</span>
                  {a.state === 'DONE' && <small className="sd-muted">{a.checkoutsUpserted} checkout</small>}
                </span>
              );
            })}
          </div>
        </section>
      )}

      {activeCoverage && (
        <div
          className={'sd-coverage' + (hasCoverageWarning ? ' sd-coverage-warn' : '')}
          role="status"
          aria-label="ความครอบคลุมของข้อมูล"
        >
          <span>
            ซิงก์แล้ว {activeCoverage.coveredAccounts} จาก {activeCoverage.totalAccounts} บัญชี
            {' · '}ข้อมูลถึง {activeCoverage.newestDataDate ? displayDate(activeCoverage.newestDataDate) : 'ยังไม่มีข้อมูล'}
            {activeCoverage.oldestSyncAt ? ` · ซิงก์เก่าสุด ${displayDateTime(activeCoverage.oldestSyncAt)}` : ''}
            {' · เวลาไทย'}
          </span>
          {hasCoverageWarning && (
            <span>
              {activeCoverage.expiredAccountIds.length > 0 && `Cookie หมดอายุ ${activeCoverage.expiredAccountIds.length} บัญชี · `}
              {activeCoverage.captchaAccountIds.length > 0 && `ติด CAPTCHA ${activeCoverage.captchaAccountIds.length} บัญชี · `}
              {activeCoverage.missingAccountIds.length > 0 && `ยังไม่เคยซิงก์ ${activeCoverage.missingAccountIds.length} บัญชี`}
            </span>
          )}
        </div>
      )}

      {errorMsg && (
        <div className="sd-error-box" role="alert">
          {errorMsg}{' '}
          <button type="button" onClick={() => setRefreshTick(t => t + 1)}>ลองอีกครั้ง</button>
        </div>
      )}

      <div
        role="tabpanel"
        id={`sd-panel-${route.tab}`}
        aria-labelledby={`sd-tab-${route.tab}`}
        style={{ display: 'grid', gap: 16 }}
      >
        {route.tab === 'overview' && (
          <OverviewTab
            data={overviewData}
            loading={loading}
            syncBusy={syncRunning}
            onSyncAccount={accountId => void triggerSync([accountId])}
            onInspectOrders={accountId => {
              setOrderOffset(0);
              navigate({ tab: 'orders', account: accountId });
            }}
            onOpenConnections={() => navigate({ tab: 'connections' })}
          />
        )}

        {route.tab === 'orders' && (
          <OrdersTab
            data={ordersData}
            loading={loading}
            status={orderStatus}
            attributionType={orderAttr}
            search={orderSearch}
            onStatusChange={next => { setOrderStatus(next); setOrderOffset(0); }}
            onAttributionChange={next => { setOrderAttr(next); setOrderOffset(0); }}
            onSearchChange={next => { setOrderSearch(next); setOrderOffset(0); }}
            onPageChange={setOrderOffset}
            onExportCsv={() => void handleExportCsv()}
            exportingCsv={exportingCsv}
          />
        )}

        {route.tab === 'products' && (
          <ProductsTab
            data={productsData}
            loading={loading}
            view={productView}
            onViewChange={v => { setProductView(v); setProductOffset(0); }}
            onPageChange={setProductOffset}
          />
        )}

        {route.tab === 'validations' && (
          <ValidationTab
            data={validationsData}
            loading={loading}
            month={valMonth}
            onMonthChange={m => { setValMonth(m); setValOffset(0); }}
            onPageChange={setValOffset}
          />
        )}

        {route.tab === 'connections' && (
          <ConnectionsTab
            affiliateApi={affiliateApi}
            data={connectionsData}
            loading={loading}
            syncBusy={syncRunning}
            onChanged={async () => {
              setRefreshTick(t => t + 1);
            }}
            onSyncAccount={(accountId, lookbackDays) => void triggerSync([accountId], lookbackDays)}
          />
        )}
      </div>
    </section>
  );
}
