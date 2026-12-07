import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';

jest.mock('sanitize-html', () => jest.fn((html: string) => html));
jest.mock('uuid', () => ({ v7: jest.fn(() => '01910000-0000-7000-8000-000000000099') }));

import { ProductService } from './product.service';
import { TransactionRunner } from '../../database/transaction.runner';
import { OutboxRepositoryPort } from '../../outbox/repositories/outbox.repository.interface';
import { S3StorageService } from '../../integrations/storage/s3-storage.service';
import { ProductStatus } from '../../database/schemas/product.schema';
import {
  MediaScope,
  MediaStatus,
  ProductMediaDocument,
} from '../../database/schemas/product-media.schema';

describe('ProductService.getSellerProducts - cover_media', () => {
  const shopId = '01910000-0000-7000-8000-000000000010';
  const product1Id = '01912f31-0001-7000-8000-000000000001';
  const product2Id = '01912f31-0001-7000-8000-000000000002';
  const product3Id = '01912f31-0001-7000-8000-000000000003';
  const product4Id = '01912f31-0001-7000-8000-000000000004';

  const makeProduct = (id: string, title: string, status = ProductStatus.ACTIVE) => ({
    _id: id,
    shop_id: shopId,
    title,
    slug: title.toLowerCase().replace(/\s+/g, '-'),
    status,
    primary_category_id: '01912f20-7a1b-7c12-9c55-8b1c34a6d921',
    price_summary: { base_price: BigInt(29490000), sale_price: BigInt(29490000), currency: 'VND' },
    updated_at: new Date('2026-12-01T10:00:00Z'),
  });

  const makeMedia = (overrides: Partial<ProductMediaDocument>): ProductMediaDocument =>
    ({
      _id: '01912f40-0001-7000-8000-000000000001',
      product_id: product1Id,
      sku_id: null,
      scope: MediaScope.SPU,
      object_key: `products/${product1Id}/cover.webp`,
      content_type: 'image/webp',
      size_bytes: 1024,
      sha256: 'a'.repeat(64),
      sort_order: 0,
      is_cover: false,
      status: MediaStatus.READY,
      uploaded_by: 'user-1',
      created_at: new Date('2026-12-01T08:00:00Z'),
      updated_at: new Date('2026-12-01T08:00:00Z'),
      ...overrides,
    }) as ProductMediaDocument;

  let service: ProductService;
  let productRepository: { findSellerProducts: jest.Mock };
  let skuRepository: { count: jest.Mock };
  let mediaRepository: { findByProductIds: jest.Mock; findByProductId: jest.Mock };
  let storageService: S3StorageService;

  beforeEach(async () => {
    productRepository = {
      findSellerProducts: jest.fn(),
    };
    skuRepository = {
      count: jest.fn().mockResolvedValue(2),
    };
    mediaRepository = {
      findByProductIds: jest.fn().mockResolvedValue([]),
      findByProductId: jest.fn().mockResolvedValue([]),
    };

    const configService = {
      get: jest.fn().mockReturnValue({
        region: 'ap-southeast-1',
        bucket: 'taca-product-media-test',
        accessKeyId: 'test-access-key',
        secretAccessKey: 'test-secret-key',
        endpoint: 'http://localhost:9000',
        publicEndpoint: 'http://localhost:9000',
        forcePathStyle: true,
        signedUrlTtl: 600,
        readUrlTtl: 3600,
        signReadUrls: true,
      }),
    } as unknown as ConfigService;

    storageService = new S3StorageService(configService);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductService,
        { provide: 'ProductRepositoryPort', useValue: productRepository },
        { provide: 'ProductCategoryRepositoryPort', useValue: {} },
        { provide: 'CategoryRepositoryPort', useValue: {} },
        { provide: 'AttributeDefinitionRepositoryPort', useValue: {} },
        { provide: 'SkuRepositoryPort', useValue: skuRepository },
        { provide: OutboxRepositoryPort, useValue: {} },
        { provide: TransactionRunner, useValue: {} },
        { provide: 'ProductMediaRepositoryPort', useValue: mediaRepository },
        { provide: S3StorageService, useValue: storageService },
      ],
    }).compile();

    service = module.get<ProductService>(ProductService);
  });

  it('returns presigned cover_media URL for products with READY cover media and null for products without media', async () => {
    const p1 = makeProduct(product1Id, 'iPhone 10');
    const p2 = makeProduct(product2Id, 'Samsung Galaxy 14');

    productRepository.findSellerProducts.mockResolvedValue({
      items: [p1, p2],
      total: 2,
    });

    mediaRepository.findByProductIds.mockResolvedValue([
      makeMedia({
        _id: '01912f40-0001-7000-8000-000000000101',
        product_id: product1Id,
        object_key: `products/${product1Id}/non-cover.webp`,
        is_cover: false,
        sort_order: 0,
      }),
      makeMedia({
        _id: '01912f40-0001-7000-8000-000000000102',
        product_id: product1Id,
        object_key: `products/${product1Id}/cover.webp`,
        is_cover: true,
        sort_order: 1,
      }),
    ]);

    const resolveSpy = jest.spyOn(storageService, 'resolveMediaUrl');

    const result = await service.getSellerProducts(shopId, { page: 1, size: 20 });

    // Batch query used once (no N+1)
    expect(mediaRepository.findByProductIds).toHaveBeenCalledTimes(1);
    expect(mediaRepository.findByProductIds).toHaveBeenCalledWith([product1Id, product2Id]);
    expect(mediaRepository.findByProductId).not.toHaveBeenCalled();

    // Product 1 has presigned URL (not direct un-signed MinIO URL)
    expect(result.data[0].cover_media).not.toBeNull();
    expect(result.data[0].cover_media?.media_id).toBe('01912f40-0001-7000-8000-000000000102');
    expect(result.data[0].cover_media?.url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
    expect(result.data[0].cover_media?.url).toContain('X-Amz-Signature=');
    expect(result.data[0].cover_media?.url).toContain(
      `products/${product1Id}/cover.webp`.replace(/\//g, '/'),
    );
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // Product 2 has no media -> null
    expect(result.data[1].cover_media).toBeNull();

    // Pagination and existing fields preserved
    expect(result.meta).toEqual({
      page: 1,
      size: 20,
      total: 2,
      total_pages: 1,
    });
    expect(result.data[0]).toMatchObject({
      product_id: product1Id,
      title: 'iPhone 10',
      slug: 'iphone-10',
      status: ProductStatus.ACTIVE,
      sku_count: 2,
    });
  });

  it('ignores non-READY media and falls back to SPU media sorted by sort_order when no is_cover exists', async () => {
    const p1 = makeProduct(product1Id, 'Samsung Z Flip 10');
    productRepository.findSellerProducts.mockResolvedValue({ items: [p1], total: 1 });

    mediaRepository.findByProductIds.mockResolvedValue([
      makeMedia({
        _id: '01912f40-0001-7000-8000-000000000201',
        product_id: product1Id,
        object_key: `products/${product1Id}/uploading-cover.webp`,
        is_cover: true,
        status: MediaStatus.UPLOADING,
      }),
      makeMedia({
        _id: '01912f40-0001-7000-8000-000000000202',
        product_id: product1Id,
        scope: MediaScope.SKU,
        sku_id: '01912f50-0001-7000-8000-000000000001',
        object_key: `products/${product1Id}/sku-img.webp`,
        is_cover: false,
        sort_order: 0,
        status: MediaStatus.READY,
      }),
      makeMedia({
        _id: '01912f40-0001-7000-8000-000000000203',
        product_id: product1Id,
        scope: MediaScope.SPU,
        object_key: `products/${product1Id}/spu-first.webp`,
        is_cover: false,
        sort_order: 1,
        status: MediaStatus.READY,
      }),
    ]);

    const result = await service.getSellerProducts(shopId, { page: 1, size: 20 });

    expect(result.data[0].cover_media?.media_id).toBe('01912f40-0001-7000-8000-000000000203');
    expect(result.data[0].cover_media?.url).toContain('spu-first.webp');
  });

  it('isolates presigned URL errors per product so one invalid media does not fail the list', async () => {
    const p1 = makeProduct(product1Id, 'Product Invalid Media');
    const p2 = makeProduct(product2Id, 'Product Valid Media');
    const p3 = makeProduct(product3Id, 'Product No Media');
    const p4 = makeProduct(product4Id, 'Product Shared Key');

    productRepository.findSellerProducts.mockResolvedValue({
      items: [p1, p2, p3, p4],
      total: 12,
    });

    mediaRepository.findByProductIds.mockResolvedValue([
      makeMedia({
        _id: 'm-1',
        product_id: product1Id,
        object_key: 'products/bad/key.webp',
        is_cover: true,
      }),
      makeMedia({
        _id: 'm-2',
        product_id: product2Id,
        object_key: 'products/good/key.webp',
        is_cover: true,
      }),
      makeMedia({
        _id: 'm-4',
        product_id: product4Id,
        object_key: 'products/good/key.webp',
        is_cover: true,
      }),
    ]);

    const resolveSpy = jest
      .spyOn(storageService, 'resolveMediaUrl')
      .mockImplementation(async (objectKey: string) => {
        if (objectKey === 'products/bad/key.webp') {
          throw new Error('Signing failed');
        }
        return `http://localhost:9000/taca-product-media-test/${objectKey}?X-Amz-Signature=signed`;
      });

    const result = await service.getSellerProducts(shopId, { page: 2, size: 4 });

    expect(result.data[0].cover_media).toBeNull();
    expect(result.data[1].cover_media).toEqual({
      media_id: 'm-2',
      url: 'http://localhost:9000/taca-product-media-test/products/good/key.webp?X-Amz-Signature=signed',
    });
    expect(result.data[2].cover_media).toBeNull();
    expect(result.data[3].cover_media).toEqual({
      media_id: 'm-4',
      url: 'http://localhost:9000/taca-product-media-test/products/good/key.webp?X-Amz-Signature=signed',
    });

    // Deduplicated presign call for identical object_key
    expect(resolveSpy).toHaveBeenCalledTimes(2);

    // Pagination unaffected
    expect(result.meta).toEqual({
      page: 2,
      size: 4,
      total: 12,
      total_pages: 3,
    });
  });

  it('continues returning product list with cover_media null if mediaRepository throws', async () => {
    const p1 = makeProduct(product1Id, 'iPhone 6', ProductStatus.DRAFT);
    productRepository.findSellerProducts.mockResolvedValue({ items: [p1], total: 1 });
    mediaRepository.findByProductIds.mockRejectedValue(new Error('Mongo read error'));

    const result = await service.getSellerProducts(shopId, { page: 1, size: 20 });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].product_id).toBe(product1Id);
    expect(result.data[0].cover_media).toBeNull();
  });
});
