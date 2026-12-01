import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { AuthUserClientService } from '../../src/integrations/auth-user/auth-user-client.service';
import { PublishPolicyService } from '../../src/publish-policy/services/publish-policy.service';
import { ShopSnapshotRepository } from '../../src/projections/repositories/shop-snapshot.repository';
import { KycStatus, ShopStatus } from '../../src/database/schemas/shop-snapshot.schema';
import { ProductStatus } from '../../src/database/schemas/product.schema';
import { CategoryStatus } from '../../src/database/schemas/category.schema';
import { SkuStatus } from '../../src/database/schemas/sku.schema';
import { MediaStatus } from '../../src/database/schemas/product-media.schema';

describe('ShopSnapshot Read-Through Fallback & Atomic Version Protection', () => {
  const shopId = uuidv7();
  const productId = uuidv7();
  const catId = uuidv7();

  function buildPublishPolicyService(
    shopRepo: Record<string, jest.Mock>,
    authUserClient: AuthUserClientService,
    overrides?: {
      skus?: Array<Record<string, unknown>>;
      media?: Array<Record<string, unknown>>;
    },
  ): PublishPolicyService {
    return new PublishPolicyService(
      {} as never,
      {
        findByProductId: jest.fn().mockResolvedValue([{ category_id: catId, is_primary: true }]),
      } as never,
      {
        findById: jest.fn().mockResolvedValue({
          _id: catId,
          name: 'Cat',
          path: catId,
          status: CategoryStatus.ACTIVE,
        }),
      } as never,
      { resolveEffectiveTaxRateFromList: jest.fn().mockReturnValue(1000) } as never,
      {
        findByProductId: jest.fn().mockResolvedValue(
          overrides?.skus ?? [
            {
              _id: uuidv7(),
              seller_sku: 'SKU1',
              variant_key: 'k1',
              status: SkuStatus.ACTIVE,
              price_override: 50000,
            },
          ],
        ),
      } as never,
      {
        findActiveByProductId: jest
          .fn()
          .mockResolvedValue(
            overrides?.media ?? [{ _id: uuidv7(), is_cover: true, status: MediaStatus.READY }],
          ),
      } as never,
      {} as never,
      shopRepo as never,
      { findByProductId: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      {} as never,
      {} as never,
      authUserClient,
    );
  }

  function makeProduct() {
    return {
      _id: productId,
      shop_id: shopId,
      title: 'iPhone 6',
      description: 'Valid description',
      status: ProductStatus.DRAFT,
      price_summary: { base_price: 50000, sale_price: 50000, currency: 'VND' },
    } as never;
  }

  describe('AuthUserClientService', () => {
    const origEnv = process.env;

    beforeEach(() => {
      process.env = {
        ...origEnv,
        AUTH_USER_SERVICE_URL: 'http://localhost:8081',
        AUTH_USER_INTERNAL_TOKEN: 'shared-token',
        AUTH_USER_HTTP_TIMEOUT_MS: '500',
      };
    });

    afterEach(() => {
      process.env = origEnv;
      jest.restoreAllMocks();
    });

    it('handles 401, 404, and timeout safely by returning null', async () => {
      const client = new AuthUserClientService();

      jest.spyOn(global, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 401,
      } as Response);
      expect(await client.fetchShopSnapshot(shopId)).toBeNull();

      jest.spyOn(global, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 404,
      } as Response);
      expect(await client.fetchShopSnapshot(shopId)).toBeNull();

      jest.spyOn(global, 'fetch').mockRejectedValueOnce(new Error('The operation timed out'));
      expect(await client.fetchShopSnapshot(shopId)).toBeNull();
    });
  });

  describe('PublishPolicyService fallback scenarios', () => {
    it('allows publish when shop is APPROVED in user-service but missing in shop_snapshots', async () => {
      const shopRepo = {
        findByShopId: jest.fn().mockResolvedValue(null),
        upsertIfNewerVersion: jest.fn().mockImplementation(async (s) => s),
      };
      const authUserClient = {
        isConfigured: jest.fn().mockReturnValue(true),
        fetchShopSnapshot: jest.fn().mockResolvedValue({
          shop_id: shopId,
          name: 'Verified Shop',
          slug: 'verified-shop',
          logo_url: null,
          status: ShopStatus.ACTIVE,
          kyc_status: KycStatus.APPROVED,
          version: 8,
          updated_at: '2026-10-29T07:36:42Z',
        }),
      } as unknown as AuthUserClientService;

      const svc = buildPublishPolicyService(shopRepo, authUserClient);
      const readiness = await svc.validatePublishReadiness(makeProduct(), shopId);

      expect(authUserClient.fetchShopSnapshot).toHaveBeenCalledWith(shopId);
      expect(shopRepo.upsertIfNewerVersion).toHaveBeenCalledWith(
        expect.objectContaining({
          shop_id: shopId,
          kyc_status: KycStatus.APPROVED,
          source_version: BigInt(8),
        }),
      );
      expect(readiness.activeSkus).toHaveLength(1);
    });

    it.each([KycStatus.REJECTED, KycStatus.EXPIRED])(
      'rejects publish with PRODUCT_KYC_REQUIRED when remote shop KYC is %s',
      async (kycStatus) => {
        const shopRepo = {
          findByShopId: jest.fn().mockResolvedValue(null),
          upsertIfNewerVersion: jest.fn().mockImplementation(async (s) => s),
        };
        const authUserClient = {
          isConfigured: jest.fn().mockReturnValue(true),
          fetchShopSnapshot: jest.fn().mockResolvedValue({
            shop_id: shopId,
            name: 'Unverified Shop',
            slug: 'unverified-shop',
            logo_url: null,
            status: ShopStatus.ACTIVE,
            kyc_status: kycStatus,
            version: 5,
            updated_at: '2026-12-01T08:00:00Z',
          }),
        } as unknown as AuthUserClientService;

        const svc = buildPublishPolicyService(shopRepo, authUserClient);

        await expect(svc.validatePublishReadiness(makeProduct(), shopId)).rejects.toThrow(
          ForbiddenException,
        );
      },
    );

    it('never defaults KYC to APPROVED when user-service is unavailable', async () => {
      const shopRepo = {
        findByShopId: jest.fn().mockResolvedValue(null),
        upsertIfNewerVersion: jest.fn(),
      };
      const authUserClient = {
        isConfigured: jest.fn().mockReturnValue(true),
        fetchShopSnapshot: jest.fn().mockResolvedValue(null),
      } as unknown as AuthUserClientService;

      const svc = buildPublishPolicyService(shopRepo, authUserClient);

      await expect(svc.validatePublishReadiness(makeProduct(), shopId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(shopRepo.upsertIfNewerVersion).not.toHaveBeenCalled();
    });

    it('respects newer Kafka snapshot when Kafka updates concurrently during HTTP fallback', async () => {
      const newerKafkaSnapshot = {
        _id: shopId,
        shop_id: shopId,
        name: 'Shop',
        slug: 'shop',
        logo_url: null,
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.EXPIRED,
        source_version: BigInt(10),
        source_event_id: 'kafka-evt-10',
        updated_at: new Date('2026-12-01T09:00:00Z'),
      };

      const shopRepo = {
        findByShopId: jest.fn().mockResolvedValue(null),
        upsertIfNewerVersion: jest.fn().mockResolvedValue(newerKafkaSnapshot),
      };
      const authUserClient = {
        isConfigured: jest.fn().mockReturnValue(true),
        fetchShopSnapshot: jest.fn().mockResolvedValue({
          shop_id: shopId,
          name: 'Shop',
          slug: 'shop',
          logo_url: null,
          status: ShopStatus.ACTIVE,
          kyc_status: KycStatus.APPROVED,
          version: 8,
          updated_at: '2026-10-29T07:36:42Z',
        }),
      } as unknown as AuthUserClientService;

      const svc = buildPublishPolicyService(shopRepo, authUserClient);

      await expect(svc.validatePublishReadiness(makeProduct(), shopId)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('still enforces shop_status SUSPENDED even when fallback returns KYC APPROVED', async () => {
      const shopRepo = {
        findByShopId: jest.fn().mockResolvedValue(null),
        upsertIfNewerVersion: jest.fn().mockImplementation(async (s) => s),
      };
      const authUserClient = {
        isConfigured: jest.fn().mockReturnValue(true),
        fetchShopSnapshot: jest.fn().mockResolvedValue({
          shop_id: shopId,
          name: 'Suspended Verified Shop',
          slug: 'suspended-verified-shop',
          logo_url: null,
          status: ShopStatus.SUSPENDED,
          kyc_status: KycStatus.APPROVED,
          version: 9,
          updated_at: '2026-12-01T08:00:00Z',
        }),
      } as unknown as AuthUserClientService;

      const svc = buildPublishPolicyService(shopRepo, authUserClient);

      await expect(svc.validatePublishReadiness(makeProduct(), shopId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(authUserClient.fetchShopSnapshot).toHaveBeenCalledWith(shopId);
    });

    it('still enforces other publish readiness gates (e.g. missing cover media)', async () => {
      const shopRepo = {
        findByShopId: jest.fn().mockResolvedValue(null),
        upsertIfNewerVersion: jest.fn().mockImplementation(async (s) => s),
      };
      const authUserClient = {
        isConfigured: jest.fn().mockReturnValue(true),
        fetchShopSnapshot: jest.fn().mockResolvedValue({
          shop_id: shopId,
          name: 'Verified Shop',
          slug: 'verified-shop',
          logo_url: null,
          status: ShopStatus.ACTIVE,
          kyc_status: KycStatus.APPROVED,
          version: 8,
          updated_at: '2026-10-29T07:36:42Z',
        }),
      } as unknown as AuthUserClientService;

      const svc = buildPublishPolicyService(shopRepo, authUserClient, { media: [] });

      await expect(svc.validatePublishReadiness(makeProduct(), shopId)).rejects.toThrow(
        BadRequestException,
      );
      expect(authUserClient.fetchShopSnapshot).not.toHaveBeenCalled();
    });
  });

  describe('ShopSnapshotRepository.upsertIfNewerVersion atomic protection', () => {
    it('does not overwrite existing newer snapshot when MongoDB rejects stale filter with E11000', async () => {
      const newerSnapshot = {
        _id: shopId,
        shop_id: shopId,
        kyc_status: KycStatus.EXPIRED,
        source_version: BigInt(10),
      };

      const execMock = jest.fn().mockRejectedValue({ code: 11000 });
      const findOneExecMock = jest.fn().mockResolvedValue(newerSnapshot);

      const mockModel = {
        findOneAndUpdate: jest.fn().mockReturnValue({ exec: execMock }),
        findOne: jest.fn().mockReturnValue({ exec: findOneExecMock }),
      };

      const repo = new ShopSnapshotRepository(mockModel as never);
      const result = await repo.upsertIfNewerVersion({
        shop_id: shopId,
        kyc_status: KycStatus.APPROVED,
        source_version: BigInt(8),
      });

      expect(mockModel.findOneAndUpdate).toHaveBeenCalledWith(
        {
          shop_id: shopId,
          $or: [
            { source_version: { $lt: BigInt(8) } },
            { source_version: BigInt(8), kyc_status: KycStatus.PENDING },
          ],
        },
        expect.objectContaining({
          $set: expect.objectContaining({
            shop_id: shopId,
            kyc_status: KycStatus.APPROVED,
            source_version: BigInt(8),
          }),
        }),
        { upsert: true, new: true, runValidators: true },
      );
      expect(result).toEqual(newerSnapshot);
    });
  });
});
