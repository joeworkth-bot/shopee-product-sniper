import type { LocalApi } from '../api';
import type {
  AffiliateAccount,
  ConnectionsResponse,
  OrdersResponse,
  OverviewResponse,
  ProductsResponse,
  SyncOperationProgress,
  SyncSettings,
  ValidationResponse,
} from '../../../src/affiliate/types';

const PREFIX = '/api/v1/shopee-dashboard';

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sd-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export class AffiliateApi {
  constructor(private readonly api: LocalApi) {}

  overview(params: URLSearchParams, signal?: AbortSignal): Promise<OverviewResponse> {
    return this.api.request<OverviewResponse>(`${PREFIX}/overview?${params.toString()}`, signal ? { signal } : {});
  }

  orders(params: URLSearchParams, signal?: AbortSignal): Promise<OrdersResponse> {
    return this.api.request<OrdersResponse>(`${PREFIX}/orders?${params.toString()}`, signal ? { signal } : {});
  }

  async downloadOrdersCsv(params: URLSearchParams): Promise<Blob> {
    return this.api.blob(`${PREFIX}/orders/export.csv?${params.toString()}`, {}, 60_000);
  }

  products(params: URLSearchParams, signal?: AbortSignal): Promise<ProductsResponse> {
    return this.api.request<ProductsResponse>(`${PREFIX}/products?${params.toString()}`, signal ? { signal } : {});
  }

  validations(params: URLSearchParams, signal?: AbortSignal): Promise<ValidationResponse> {
    return this.api.request<ValidationResponse>(`${PREFIX}/validations?${params.toString()}`, signal ? { signal } : {});
  }

  connections(signal?: AbortSignal): Promise<ConnectionsResponse> {
    return this.api.request<ConnectionsResponse>(`${PREFIX}/connections`, signal ? { signal } : {});
  }

  createExternalAccount(displayLabel: string): Promise<{ account: AffiliateAccount }> {
    return this.api.request<{ account: AffiliateAccount }>(`${PREFIX}/accounts/external`, {
      method: 'POST',
      headers: { 'Idempotency-Key': makeIdempotencyKey() },
      body: JSON.stringify({ displayLabel }),
    });
  }

  updateAccount(accountId: string, body: { revision: number; displayLabel?: string; archived?: boolean }): Promise<{ account: AffiliateAccount }> {
    return this.api.request<{ account: AffiliateAccount }>(`${PREFIX}/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      headers: { 'Idempotency-Key': makeIdempotencyKey() },
      body: JSON.stringify(body),
    });
  }

  saveCookie(
    accountId: string,
    body: { revision: number; cookieInput: string; confirmUsername?: string },
  ): Promise<{ account: AffiliateAccount; cookieNames: string[]; strippedCount: number }> {
    return this.api.request<{ account: AffiliateAccount; cookieNames: string[]; strippedCount: number }>(
      `${PREFIX}/connections/${encodeURIComponent(accountId)}/cookie`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': makeIdempotencyKey() },
        body: JSON.stringify(body),
      },
    );
  }

  deleteCookie(accountId: string, revision: number): Promise<{ account: AffiliateAccount; historyPreserved: boolean }> {
    return this.api.request<{ account: AffiliateAccount; historyPreserved: boolean }>(
      `${PREFIX}/connections/${encodeURIComponent(accountId)}/cookie?revision=${encodeURIComponent(String(revision))}`,
      {
        method: 'DELETE',
        headers: { 'Idempotency-Key': makeIdempotencyKey() },
      },
    );
  }

  updateSettings(body: { revision: number; autoSyncEnabled: boolean; autoSyncTimeIct: string }): Promise<{ syncSettings: SyncSettings }> {
    return this.api.request<{ syncSettings: SyncSettings }>(`${PREFIX}/settings`, {
      method: 'PATCH',
      headers: { 'Idempotency-Key': makeIdempotencyKey() },
      body: JSON.stringify(body),
    });
  }

  startSync(body?: { accountIds?: string[]; lookbackDays?: 7 | 14 | 30 | 90 }): Promise<SyncOperationProgress> {
    return this.api.request<SyncOperationProgress>(`${PREFIX}/sync`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    });
  }

  syncStatus(operationId: string, signal?: AbortSignal): Promise<SyncOperationProgress> {
    return this.api.request<SyncOperationProgress>(
      `${PREFIX}/sync/${encodeURIComponent(operationId)}`,
      signal ? { signal } : {},
    );
  }
}
