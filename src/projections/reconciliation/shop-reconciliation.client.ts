import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ShopReconciliationClientException,
  ShopReconciliationClientPort,
  UserShopPublicData,
  UserShopResponse,
} from './shop-reconciliation.client.interface';

@Injectable()
export class ShopReconciliationClient implements ShopReconciliationClientPort {
  private readonly logger = new Logger(ShopReconciliationClient.name);
  private readonly baseUrl: string;
  private readonly internalToken?: string;
  private readonly timeoutMs: number;

  constructor(private readonly configService: ConfigService) {
    const configuredBaseUrl =
      this.configService.get<string>('userService.baseUrl') ||
      process.env.USER_SERVICE_BASE_URL ||
      'http://localhost:8081';
    // Remove trailing slash if any
    this.baseUrl = configuredBaseUrl.replace(/\/+$/, '');

    this.internalToken =
      this.configService.get<string>('userService.internalToken') ||
      process.env.USER_SERVICE_INTERNAL_TOKEN ||
      process.env.INTERNAL_SERVICE_TOKEN;

    const configuredTimeout =
      this.configService.get<number>('userService.timeoutMs') ||
      (process.env.USER_SERVICE_TIMEOUT_MS
        ? parseInt(process.env.USER_SERVICE_TIMEOUT_MS, 10)
        : 5000);
    this.timeoutMs =
      Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 5000;
  }

  async getShop(shopId: string, requestId?: string): Promise<UserShopPublicData> {
    if (!shopId || typeof shopId !== 'string' || shopId.trim() === '') {
      throw new ShopReconciliationClientException(
        'INVALID_RESPONSE',
        'Invalid shopId provided for reconciliation',
      );
    }

    const endpoint = `${this.baseUrl}/api/v1/shops/${encodeURIComponent(shopId.trim())}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (this.internalToken) {
      headers['X-Internal-Service-Token'] = this.internalToken;
    }

    if (requestId) {
      headers['X-Request-ID'] = requestId;
    }

    this.logger.debug(`Calling User Service GET /api/v1/shops/${shopId.trim()}`);

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error: any) {
      const isTimeout =
        error?.name === 'TimeoutError' ||
        error?.name === 'AbortError' ||
        error?.code === 'ETIMEDOUT' ||
        (typeof error?.message === 'string' && error.message.toLowerCase().includes('timeout'));

      if (isTimeout) {
        throw new ShopReconciliationClientException(
          'TIMEOUT',
          `Timeout (${this.timeoutMs}ms) connecting to User Service at ${this.baseUrl} for shop ${shopId}`,
          undefined,
          error,
        );
      }

      const isUnavailable =
        error?.code === 'ECONNREFUSED' ||
        error?.code === 'ENOTFOUND' ||
        error?.cause?.code === 'ECONNREFUSED' ||
        error?.cause?.code === 'ENOTFOUND' ||
        (typeof error?.message === 'string' &&
          (error.message.includes('fetch failed') || error.message.includes('ECONNREFUSED')));

      if (isUnavailable) {
        throw new ShopReconciliationClientException(
          'SERVICE_UNAVAILABLE',
          `User Service unavailable at ${this.baseUrl} for shop ${shopId}: ${error?.message}`,
          undefined,
          error,
        );
      }

      throw new ShopReconciliationClientException(
        'SERVICE_UNAVAILABLE',
        `Network error communicating with User Service for shop ${shopId}: ${error?.message}`,
        undefined,
        error,
      );
    }

    if (response.status === 404) {
      throw new ShopReconciliationClientException(
        'NOT_FOUND',
        `Shop ${shopId} not found in User Service`,
        404,
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new ShopReconciliationClientException(
        'UNAUTHORIZED',
        `Unauthorized access to User Service endpoint for shop ${shopId} (HTTP ${response.status})`,
        response.status,
      );
    }

    if (response.status === 502 || response.status === 503 || response.status === 504) {
      throw new ShopReconciliationClientException(
        'SERVICE_UNAVAILABLE',
        `User Service returned temporary server error HTTP ${response.status} for shop ${shopId}`,
        response.status,
      );
    }

    if (!response.ok) {
      throw new ShopReconciliationClientException(
        'INVALID_RESPONSE',
        `User Service returned unexpected HTTP status ${response.status} for shop ${shopId}`,
        response.status,
      );
    }

    let body: UserShopResponse;
    try {
      body = (await response.json()) as UserShopResponse;
    } catch (parseError: any) {
      throw new ShopReconciliationClientException(
        'INVALID_RESPONSE',
        `Failed to parse User Service JSON response for shop ${shopId}: ${parseError?.message}`,
        response.status,
        parseError,
      );
    }

    if (!body || !body.data || !body.data.id) {
      throw new ShopReconciliationClientException(
        'INVALID_RESPONSE',
        `Invalid contract from User Service for shop ${shopId}: missing data.id`,
        response.status,
      );
    }

    return body.data;
  }
}
