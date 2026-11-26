import { ConfigService } from '@nestjs/config';
import { ShopReconciliationClient } from '../../src/projections/reconciliation/shop-reconciliation.client';
import { ShopStatus } from '../../src/database/schemas/shop-snapshot.schema';

describe('ShopReconciliationClient', () => {
  let client: ShopReconciliationClient;
  let configService: ConfigService;
  const originalFetch = global.fetch;

  beforeEach(() => {
    configService = {
      get: jest.fn((key: string) => {
        if (key === 'userService.baseUrl') return 'http://user-service:8081';
        if (key === 'userService.internalToken') return 'secret-internal-token-123';
        if (key === 'userService.timeoutMs') return 3000;
        return undefined;
      }),
    } as any;

    client = new ShopReconciliationClient(configService);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllMocks();
  });

  describe('Contract and Header verification', () => {
    it('should call GET /api/v1/shops/{shopId} with internal token and accept headers', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            id: '01912f30-7a1b-7c12-9c55-8b1c34a6d920',
            name: 'Official Taca Store',
            slug: 'official-taca-store',
            logo_url: 'https://s3.taca.local/logos/shop.png',
            description: 'Leading brand store',
            is_verified: true,
            status: ShopStatus.ACTIVE,
            follower_count: 100,
            created_at: '2026-09-01T00:00:00Z',
          },
          meta: {
            request_id: 'req-abc-123',
          },
        }),
      });
      global.fetch = mockFetch;

      const result = await client.getShop('01912f30-7a1b-7c12-9c55-8b1c34a6d920', 'req-abc-123');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, options] = mockFetch.mock.calls[0];
      expect(url).toBe(
        'http://user-service:8081/api/v1/shops/01912f30-7a1b-7c12-9c55-8b1c34a6d920',
      );
      expect(options.method).toBe('GET');
      expect(options.headers).toEqual({
        Accept: 'application/json',
        'X-Internal-Service-Token': 'secret-internal-token-123',
        'X-Request-ID': 'req-abc-123',
      });
      expect(result.id).toBe('01912f30-7a1b-7c12-9c55-8b1c34a6d920');
      expect(result.name).toBe('Official Taca Store');
      expect(result.is_verified).toBe(true);
      expect(result.status).toBe(ShopStatus.ACTIVE);
    });

    it('should not include X-Internal-Service-Token if not configured', async () => {
      const noTokenConfig = {
        get: jest.fn(() => undefined),
      } as any;
      const clientWithoutToken = new ShopReconciliationClient(noTokenConfig);

      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            id: 'shop-uuid-1',
            name: 'Demo Shop',
            slug: 'demo-shop',
            logo_url: null,
            description: null,
            is_verified: false,
            status: ShopStatus.DRAFT,
          },
        }),
      });
      global.fetch = mockFetch;

      await clientWithoutToken.getShop('shop-uuid-1');

      const [, options] = mockFetch.mock.calls[0];
      expect(options.headers['X-Internal-Service-Token']).toBeUndefined();
    });
  });

  describe('Error handling & Status classification', () => {
    it('should throw NOT_FOUND when response is 404', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
      });

      await expect(client.getShop('non-existent-shop')).rejects.toMatchObject({
        name: 'ShopReconciliationClientException',
        errorType: 'NOT_FOUND',
        statusCode: 404,
      });
    });

    it('should throw UNAUTHORIZED when response is 401 or 403', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 401,
      });

      await expect(client.getShop('shop-1')).rejects.toMatchObject({
        name: 'ShopReconciliationClientException',
        errorType: 'UNAUTHORIZED',
        statusCode: 401,
      });

      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 403,
      });

      await expect(client.getShop('shop-1')).rejects.toMatchObject({
        name: 'ShopReconciliationClientException',
        errorType: 'UNAUTHORIZED',
        statusCode: 403,
      });
    });

    it('should throw SERVICE_UNAVAILABLE when response is 502, 503, or 504', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 503,
      });

      await expect(client.getShop('shop-1')).rejects.toMatchObject({
        name: 'ShopReconciliationClientException',
        errorType: 'SERVICE_UNAVAILABLE',
        statusCode: 503,
      });
    });

    it('should throw TIMEOUT when fetch throws TimeoutError or AbortError', async () => {
      const timeoutError = new Error('The operation was aborted');
      timeoutError.name = 'TimeoutError';
      global.fetch = jest.fn().mockRejectedValue(timeoutError);

      await expect(client.getShop('shop-1')).rejects.toMatchObject({
        name: 'ShopReconciliationClientException',
        errorType: 'TIMEOUT',
      });
    });

    it('should throw SERVICE_UNAVAILABLE on ECONNREFUSED network failure', async () => {
      const connError: any = new Error('connect ECONNREFUSED 127.0.0.1:8081');
      connError.code = 'ECONNREFUSED';
      global.fetch = jest.fn().mockRejectedValue(connError);

      await expect(client.getShop('shop-1')).rejects.toMatchObject({
        name: 'ShopReconciliationClientException',
        errorType: 'SERVICE_UNAVAILABLE',
      });
    });

    it('should throw INVALID_RESPONSE when response body lacks data.id', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          error: 'unexpected payload structure',
        }),
      });

      await expect(client.getShop('shop-1')).rejects.toMatchObject({
        name: 'ShopReconciliationClientException',
        errorType: 'INVALID_RESPONSE',
      });
    });

    it('should throw INVALID_RESPONSE when response body is not valid JSON', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON at position 0');
        },
      });

      await expect(client.getShop('shop-1')).rejects.toMatchObject({
        name: 'ShopReconciliationClientException',
        errorType: 'INVALID_RESPONSE',
      });
    });
  });
});
