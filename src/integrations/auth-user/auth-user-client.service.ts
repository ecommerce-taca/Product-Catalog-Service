import { Injectable, Logger } from '@nestjs/common';
import { KycStatus } from '../../database/schemas/shop-snapshot.schema';

export interface RemoteShopSnapshot {
  shop_id: string;
  name: string;
  slug: string;
  logo_url: string | null;
  status: string;
  kyc_status: string;
  version: number;
  updated_at: string;
}

/**
 * Internal HTTP client to Auth-User service for read-through ShopSnapshot fallback
 * when Kafka projection is missing or stale (BUG-058).
 */
@Injectable()
export class AuthUserClientService {
  private readonly logger = new Logger(AuthUserClientService.name);
  private readonly baseUrl: string;
  private readonly internalToken: string;
  private readonly timeoutMs: number;

  constructor() {
    this.baseUrl = (process.env.AUTH_USER_SERVICE_URL || '').replace(/\/$/, '');
    this.internalToken = process.env.AUTH_USER_INTERNAL_TOKEN || '';
    this.timeoutMs = parseInt(process.env.AUTH_USER_HTTP_TIMEOUT_MS || '2000', 10);
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.internalToken);
  }

  async fetchShopSnapshot(shopId: string): Promise<RemoteShopSnapshot | null> {
    if (!this.isConfigured()) {
      return null;
    }

    const url = `${this.baseUrl}/api/v1/internal/shops/${encodeURIComponent(shopId)}/snapshot`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Internal-Service-Token': this.internalToken,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        this.logger.warn(
          `Auth-User internal snapshot lookup returned HTTP ${response.status} for shop=${shopId}`,
        );
        return null;
      }

      const json = (await response.json()) as { data?: RemoteShopSnapshot } | RemoteShopSnapshot;
      const data = 'data' in json && json.data ? json.data : (json as RemoteShopSnapshot);
      if (
        !data?.shop_id ||
        !data?.kyc_status ||
        !Object.values(KycStatus).includes(data.kyc_status as KycStatus)
      ) {
        this.logger.warn(`Auth-User internal snapshot returned invalid payload for shop=${shopId}`);
        return null;
      }
      return data;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Auth-User internal snapshot lookup failed for shop=${shopId}: ${msg}`);
      return null;
    }
  }
}
