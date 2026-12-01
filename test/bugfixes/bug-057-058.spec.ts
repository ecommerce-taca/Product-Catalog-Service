import { ConfigService } from '@nestjs/config';
import { S3StorageService } from '../../src/integrations/storage/s3-storage.service';
import { ShopProjectionService } from '../../src/projections/services/shop-projection.service';
import { PublishPolicyService } from '../../src/publish-policy/services/publish-policy.service';
import { AuthUserClientService } from '../../src/integrations/auth-user/auth-user-client.service';
import { KycStatus, ShopStatus } from '../../src/database/schemas/shop-snapshot.schema';
import { ProductStatus } from '../../src/database/schemas/product.schema';
import { CategoryStatus } from '../../src/database/schemas/category.schema';
import { SkuStatus } from '../../src/database/schemas/sku.schema';
import { MediaStatus } from '../../src/database/schemas/product-media.schema';
import {
  EVENT_SHOP_KYC_APPROVED,
  EVENT_SHOP_STATUS_CHANGED,
} from '../../src/integrations/kafka/kafka.constants';

describe('BUG-057 & BUG-058 Regression Suite', () => {
  const shopId = '01950000-0000-7000-8000-000000000001';
  const productId = '01950000-0000-7000-8000-000000000002';
  const catId = '01950000-0000-7000-8000-000000000003';

  describe('BUG-057: S3StorageService.resolveMediaUrl', () => {
    it('returns AWS SigV4 Presigned GET URL when bucket is private and CDN/publicBaseUrl is unset', async () => {
      const cfg = {
        get: () => ({
          region: 'ap-southeast-1',
          accessKeyId: 'minioadmin',
          secretAccessKey: 'minioadmin',
          bucket: 'taca-product-media-prod',
          endpoint: 'http://minio-dev:9000',
          forcePathStyle: true,
          signedUrlTtl: 600,
          readUrlTtl: 1800,
          signReadUrls: true,
          publicBaseUrl: undefined,
        }),
      } as unknown as ConfigService;

      const s3 = new S3StorageService(cfg);
      const url = await s3.resolveMediaUrl('products/shop-1/product-1/media-1.png');

      expect(url).toContain(
        'http://minio-dev:9000/taca-product-media-prod/products/shop-1/product-1/media-1.png',
      );
      expect(url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
      expect(url).toContain('X-Amz-Signature=');
      expect(url).toContain('X-Amz-Expires=1800');
    });

    it('returns clean CDN/Gateway URL when publicBaseUrl is configured and signReadUrls is false', async () => {
      const cfg = {
        get: () => ({
          region: 'ap-southeast-1',
          accessKeyId: 'minioadmin',
          secretAccessKey: 'minioadmin',
          bucket: 'taca-product-media-prod',
          endpoint: 'http://minio-dev:9000',
          forcePathStyle: true,
          signedUrlTtl: 600,
          readUrlTtl: 3600,
          signReadUrls: false,
          publicBaseUrl: 'https://taca.thanhtanengineer.id.vn/media',
        }),
      } as unknown as ConfigService;

      const s3 = new S3StorageService(cfg);
      const url = await s3.resolveMediaUrl('products/shop-1/product-1/media-1.png');

      expect(url).toBe(
        'https://taca.thanhtanengineer.id.vn/media/products/shop-1/product-1/media-1.png',
      );
      expect(url).not.toContain('X-Amz-Signature=');
    });
  });

  describe('BUG-058: ShopProjectionService ordering & PublishPolicyService fallback', () => {
    it('accepts versioned shop.kyc.approved (emitted by fixed user-auth-service) even if occurred_at slightly precedes updated_at', async () => {
      const existing = {
        _id: shopId,
        shop_id: shopId,
        name: 'Taca Shop',
        slug: 'taca-shop',
        logo_url: null,
        shop_status: ShopStatus.DRAFT,
        kyc_status: KycStatus.PENDING,
        source_version: 2n,
        source_event_id: '01950000-0000-7000-8000-000000000010',
        updated_at: new Date('2026-11-30T10:05:00Z'),
      };
      const repo = {
        findByShopId: jest.fn().mockResolvedValue(existing),
        upsertSnapshot: jest.fn().mockImplementation(async (s) => s),
      };
      const outbox = { saveEvent: jest.fn() };
      const tx = { execute: jest.fn().mockImplementation(async (fn) => fn(undefined)) };

      const svc = new ShopProjectionService(repo as any, outbox as any, tx as any);
      const res = await svc.handleShopEvent({
        event_id: '01950000-0000-7000-8000-000000000011',
        event_type: EVENT_SHOP_KYC_APPROVED,
        schema_version: 1,
        occurred_at: '2026-11-30T10:04:59Z', // 1s older than shop.updated
        aggregate_type: 'SHOP',
        aggregate_id: shopId,
        payload: {
          shop_id: shopId,
          kyc_case_id: 'case-1',
          kyc_status: 'APPROVED',
          version: 2,
          approved_at: '2026-11-30T10:04:59Z',
        },
      });

      expect(res.dropped).toBeUndefined();
      expect(repo.upsertSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ kyc_status: KycStatus.APPROVED }),
        undefined,
      );
    });

    it('accepts same-version shop.status_changed emitted in same transaction as shop.kyc.approved', async () => {
      const existing = {
        _id: shopId,
        shop_id: shopId,
        name: 'Taca Shop',
        slug: 'taca-shop',
        logo_url: null,
        shop_status: ShopStatus.DRAFT,
        kyc_status: KycStatus.APPROVED,
        source_version: 3n,
        source_event_id: '01950000-0000-7000-8000-000000000011',
        updated_at: new Date('2026-11-30T10:05:00Z'),
      };
      const repo = {
        findByShopId: jest.fn().mockResolvedValue(existing),
        upsertSnapshot: jest.fn().mockImplementation(async (s) => s),
      };
      const outbox = { saveEvent: jest.fn() };
      const tx = { execute: jest.fn().mockImplementation(async (fn) => fn(undefined)) };

      const svc = new ShopProjectionService(repo as any, outbox as any, tx as any);
      const res = await svc.handleShopEvent({
        event_id: '01950000-0000-7000-8000-000000000012',
        event_type: EVENT_SHOP_STATUS_CHANGED,
        schema_version: 1,
        occurred_at: '2026-11-30T10:05:00Z',
        aggregate_type: 'SHOP',
        aggregate_id: shopId,
        payload: { shop_id: shopId, old_status: 'DRAFT', new_status: 'ACTIVE', version: 3 },
      });

      expect(res.dropped).toBeUndefined();
      expect(repo.upsertSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ shop_status: ShopStatus.ACTIVE, kyc_status: KycStatus.APPROVED }),
        undefined,
      );
    });

    it('falls back to AuthUserClientService when shop_snapshots is missing and unlocks publish', async () => {
      const shopRepo = {
        findByShopId: jest.fn().mockResolvedValue(null),
        upsertSnapshot: jest.fn().mockImplementation(async (s) => s),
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
          version: 4,
          updated_at: '2026-11-30T10:05:00Z',
        }),
      } as unknown as AuthUserClientService;

      const svc = new PublishPolicyService(
        {} as any,
        {
          findByProductId: jest.fn().mockResolvedValue([{ category_id: catId, is_primary: true }]),
        } as any,
        {
          findById: jest.fn().mockResolvedValue({
            _id: catId,
            name: 'Cat',
            path: catId,
            status: CategoryStatus.ACTIVE,
          }),
        } as any,
        { resolveEffectiveTaxRateFromList: jest.fn().mockReturnValue(1000) } as any,
        {
          findByProductId: jest.fn().mockResolvedValue([
            {
              _id: 'sku-1',
              seller_sku: 'SKU1',
              variant_key: 'k1',
              status: SkuStatus.ACTIVE,
              price_override: 50000,
            },
          ]),
        } as any,
        {
          findActiveByProductId: jest
            .fn()
            .mockResolvedValue([{ _id: 'm-1', is_cover: true, status: MediaStatus.READY }]),
        } as any,
        {} as any,
        shopRepo as any,
        { findByProductId: jest.fn().mockResolvedValue([]) } as any,
        {} as any,
        {} as any,
        {} as any,
        authUserClient,
      );

      const readiness = await svc.validatePublishReadiness(
        {
          _id: productId,
          shop_id: shopId,
          title: 'Product',
          description: 'Desc',
          status: ProductStatus.DRAFT,
          price_summary: { base_price: 50000, sale_price: 50000, currency: 'VND' },
        } as any,
        shopId,
      );

      expect(authUserClient.fetchShopSnapshot).toHaveBeenCalledWith(shopId);
      expect(shopRepo.upsertSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ shop_id: shopId, kyc_status: KycStatus.APPROVED }),
      );
      expect(readiness.activeSkus).toHaveLength(1);
    });
  });
});
