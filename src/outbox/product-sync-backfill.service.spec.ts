import { UUIDV7_REGEX } from '../database/base.schema';
import { ProductStatus } from '../database/schemas/product.schema';
import {
  buildDeterministicBackfillEventId,
  ProductSyncBackfillService,
} from './product-sync-backfill.service';

function makeFindChain<T>(result: T) {
  return {
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(result),
  };
}

describe('ProductSyncBackfillService', () => {
  it('generates deterministic UUIDv7-compliant event IDs', () => {
    const id1 = buildDeterministicBackfillEventId('prod-1', 14n, 'product.published');
    const id2 = buildDeterministicBackfillEventId('prod-1', 14n, 'product.published');
    const id3 = buildDeterministicBackfillEventId('prod-1', 15n, 'product.published');

    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(UUIDV7_REGEX.test(id1)).toBe(true);
  });

  it('emits product.published and product.skus_updated for ACTIVE products', async () => {
    const activeProduct = {
      _id: '01a1dedb-3bca-76e5-b7b0-d35e66c56ef9',
      shop_id: '01a1867d-a1a6-7089-bcab-92e2898d0680',
      title: 'Samsung Galaxy 14',
      slug: 'samsung-galaxy-14',
      description: 'ok',
      brand: 'Samsung',
      status: ProductStatus.ACTIVE,
      primary_category_id: 'cat-2',
      price_summary: { base_price: 2490000n, sale_price: 2490000n, currency: 'VND' },
      version: 14n,
      created_at: new Date('2026-11-15T10:57:52.085Z'),
      published_at: new Date('2026-12-07T16:40:03.767Z'),
    };

    const productModel = {
      find: jest.fn().mockReturnValue(makeFindChain([activeProduct])),
    };
    const categoryModel = {
      findById: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue({ _id: 'cat-2', name: 'Phones', path: 'cat-1/cat-2' }),
      }),
      find: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue([
          { _id: 'cat-1', name: 'Electronics' },
          { _id: 'cat-2', name: 'Phones' },
        ]),
      }),
    };
    const mediaModel = {
      find: jest
        .fn()
        .mockReturnValue(
          makeFindChain([{ _id: 'm1', object_key: 'cover.jpg', is_cover: true, status: 'ACTIVE' }]),
        ),
    };
    const skuModel = {
      find: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue([
          {
            _id: 'sku-1',
            product_id: activeProduct._id,
            shop_id: activeProduct.shop_id,
            seller_sku: 'SG14-BLK',
            attributes: { color: 'Black' },
            variant_key: 'color:Black',
            price_override: null,
            status: 'ACTIVE',
            version: 1n,
          },
        ]),
      }),
    };
    const shopSnapshotModel = {
      findById: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue({ _id: activeProduct.shop_id, name: 'Taca Official' }),
      }),
    };
    const outboxModel = {
      create: jest.fn().mockResolvedValue({}),
    };

    const service = new ProductSyncBackfillService({
      productModel: productModel as never,
      categoryModel: categoryModel as never,
      mediaModel: mediaModel as never,
      skuModel: skuModel as never,
      shopSnapshotModel: shopSnapshotModel as never,
      outboxModel: outboxModel as never,
    });

    const summary = await service.run({ batchSize: 50 });

    expect(summary).toEqual({
      scanned: 1,
      publishedEventsCreated: 1,
      skuEventsCreated: 1,
      skippedDuplicate: 0,
      lastProcessedId: activeProduct._id,
    });
    expect(outboxModel.create).toHaveBeenCalledTimes(2);
    expect(outboxModel.create.mock.calls[0][0]).toMatchObject({
      event_type: 'product.published',
      topic: 'product.events.v1',
      aggregate_id: activeProduct._id,
      version: 14n,
      payload: {
        title: 'Samsung Galaxy 14',
        visibility_status: 'PUBLISHED',
        category_path: ['Electronics', 'Phones'],
        price: { base: 2490000, sale: 2490000, currency: 'VND' },
        shop: { shop_id: activeProduct.shop_id, name: 'Taca Official' },
      },
    });
    expect(outboxModel.create.mock.calls[1][0]).toMatchObject({
      event_type: 'product.skus_updated',
      topic: 'product.events.v1',
      aggregate_id: activeProduct._id,
      version: 14n,
    });
  });

  it('skips duplicate outbox events idempotently on 11000 error and supports resume cursor', async () => {
    const productModel = {
      find: jest.fn().mockReturnValue(
        makeFindChain([
          {
            _id: 'prod-2',
            shop_id: 'shop-1',
            title: 'Phone',
            slug: 'phone',
            status: ProductStatus.ACTIVE,
            version: 2n,
          },
        ]),
      ),
    };
    const emptyLean = { lean: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue(null) };
    const emptyList = { lean: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue([]) };
    const outboxModel = {
      create: jest.fn().mockRejectedValue({ code: 11000 }),
    };

    const service = new ProductSyncBackfillService({
      productModel: productModel as never,
      categoryModel: { findById: jest.fn().mockReturnValue(emptyLean) } as never,
      mediaModel: { find: jest.fn().mockReturnValue(makeFindChain([])) } as never,
      skuModel: { find: jest.fn().mockReturnValue(emptyList) } as never,
      shopSnapshotModel: { findById: jest.fn().mockReturnValue(emptyLean) } as never,
      outboxModel: outboxModel as never,
    });

    const onBatchComplete = jest.fn();
    const summary = await service.run({ afterId: 'prod-1', batchSize: 10, onBatchComplete });

    expect(productModel.find).toHaveBeenCalledWith({
      status: { $in: [ProductStatus.ACTIVE] },
      _id: { $gt: 'prod-1' },
    });
    expect(summary.skippedDuplicate).toBe(1);
    expect(summary.publishedEventsCreated).toBe(0);
    expect(onBatchComplete).toHaveBeenCalledWith('prod-2');
  });
});
