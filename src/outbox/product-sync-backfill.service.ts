import * as crypto from 'crypto';
import { Model } from 'mongoose';
import { AggregateType, OutboxEventDocument } from '../database/schemas/outbox-event.schema';
import { ProductDocument, ProductStatus } from '../database/schemas/product.schema';
import { CategoryDocument } from '../database/schemas/category.schema';
import { ProductMediaDocument, MediaStatus } from '../database/schemas/product-media.schema';
import { SkuDocument, SkuStatus } from '../database/schemas/sku.schema';
import { ShopSnapshotDocument } from '../database/schemas/shop-snapshot.schema';

export interface BackfillOptions {
  batchSize?: number;
  afterId?: string;
  dryRun?: boolean;
  statuses?: ProductStatus[];
  onBatchComplete?: (lastProcessedId: string) => void | Promise<void>;
}

export interface BackfillSummary {
  scanned: number;
  publishedEventsCreated: number;
  skuEventsCreated: number;
  skippedDuplicate: number;
  lastProcessedId: string | null;
}

export interface BackfillModels {
  productModel: Model<ProductDocument>;
  categoryModel: Model<CategoryDocument>;
  mediaModel: Model<ProductMediaDocument>;
  skuModel: Model<SkuDocument>;
  shopSnapshotModel: Model<ShopSnapshotDocument>;
  outboxModel: Model<OutboxEventDocument>;
}

/**
 * Generates a deterministic UUIDv7-formatted identifier for idempotent backfill
 * outbox events so retries never create duplicate events for the same product version.
 */
export function buildDeterministicBackfillEventId(
  productId: string,
  version: bigint | number,
  eventType: string,
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`backfill:${productId}:${String(version)}:${eventType}`)
    .digest('hex');
  const variantNibble = ['8', '9', 'a', 'b'][parseInt(hash[16], 16) % 4];
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `7${hash.slice(13, 16)}`,
    `${variantNibble}${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join('-');
}

export class ProductSyncBackfillService {
  constructor(private readonly models: BackfillModels) {}

  async run(options: BackfillOptions = {}): Promise<BackfillSummary> {
    const batchSize = Math.max(1, options.batchSize ?? 50);
    const statuses = options.statuses ?? [ProductStatus.ACTIVE];
    const dryRun = Boolean(options.dryRun);

    const summary: BackfillSummary = {
      scanned: 0,
      publishedEventsCreated: 0,
      skuEventsCreated: 0,
      skippedDuplicate: 0,
      lastProcessedId: options.afterId ?? null,
    };

    let cursorId = options.afterId;

    while (true) {
      const filter: Record<string, unknown> = {
        status: { $in: statuses },
      };
      if (cursorId) {
        filter._id = { $gt: cursorId };
      }

      const batch = await this.models.productModel
        .find(filter)
        .sort({ _id: 1 })
        .limit(batchSize)
        .lean()
        .exec();

      if (!batch || batch.length === 0) {
        break;
      }

      for (const product of batch) {
        summary.scanned += 1;
        await this.syncProduct(product as unknown as ProductDocument, dryRun, summary);
        cursorId = product._id;
        summary.lastProcessedId = cursorId;
      }

      if (options.onBatchComplete && summary.lastProcessedId) {
        await options.onBatchComplete(summary.lastProcessedId);
      }

      if (batch.length < batchSize) {
        break;
      }
    }

    return summary;
  }

  private async syncProduct(
    product: ProductDocument,
    dryRun: boolean,
    summary: BackfillSummary,
  ): Promise<void> {
    const version = BigInt(product.version ?? 1);
    const now = new Date();

    const [categoryPath, mediaList, activeSkus, shopSnapshot] = await Promise.all([
      this.resolveCategoryPath(product.primary_category_id),
      this.models.mediaModel
        .find({ product_id: product._id, status: MediaStatus.READY })
        .sort({ sort_order: 1 })
        .lean()
        .exec(),
      this.models.skuModel
        .find({ product_id: product._id, status: SkuStatus.ACTIVE })
        .lean()
        .exec(),
      this.models.shopSnapshotModel.findById(product.shop_id).lean().exec(),
    ]);

    const publishedEventId = buildDeterministicBackfillEventId(
      product._id,
      version,
      'product.published',
    );

    const publishedPayload: Record<string, unknown> = {
      product_id: product._id,
      shop_id: product.shop_id,
      title: product.title,
      slug: product.slug,
      description: product.description ?? '',
      brand: product.brand ?? '',
      primary_category_id: product.primary_category_id ?? null,
      category_path: categoryPath,
      visibility_status: 'PUBLISHED',
      media: (mediaList || []).map((m) => ({
        media_id: m._id,
        url: m.object_key,
        is_cover: Boolean(m.is_cover),
        status: m.status,
      })),
      price: {
        base: product.price_summary?.base_price ? Number(product.price_summary.base_price) : 0,
        sale: product.price_summary?.sale_price ? Number(product.price_summary.sale_price) : 0,
        currency: product.price_summary?.currency || 'VND',
      },
      active_sku_ids: (activeSkus || []).map((s) => s._id),
      created_at: product.created_at
        ? new Date(product.created_at).toISOString()
        : now.toISOString(),
      published_at: product.published_at
        ? new Date(product.published_at).toISOString()
        : now.toISOString(),
      version: Number(version),
    };

    if (shopSnapshot) {
      publishedPayload.shop = {
        shop_id: product.shop_id,
        name: (shopSnapshot as { name?: string }).name || '',
      };
    }

    const publishedInserted = await this.insertOutboxIdempotent(
      {
        _id: publishedEventId,
        event_id: publishedEventId,
        aggregate_type: AggregateType.PRODUCT,
        aggregate_id: product._id,
        event_type: 'product.published',
        schema_version: 1,
        payload: publishedPayload,
        occurred_at: now,
        topic: 'product.events.v1',
        version,
        actor_user_id: null,
        traceparent: null,
      },
      dryRun,
    );

    if (publishedInserted) {
      summary.publishedEventsCreated += 1;
    } else {
      summary.skippedDuplicate += 1;
    }

    if (activeSkus && activeSkus.length > 0) {
      const skusEventId = buildDeterministicBackfillEventId(
        product._id,
        version,
        'product.skus_updated',
      );
      const skusInserted = await this.insertOutboxIdempotent(
        {
          _id: skusEventId,
          event_id: skusEventId,
          aggregate_type: AggregateType.PRODUCT,
          aggregate_id: product._id,
          event_type: 'product.skus_updated',
          schema_version: 1,
          payload: {
            product_id: product._id,
            shop_id: product.shop_id,
            version: Number(version),
            skus: activeSkus.map((s) => ({
              sku_id: s._id,
              product_id: s.product_id,
              shop_id: s.shop_id,
              seller_sku: s.seller_sku,
              attributes: s.attributes ?? {},
              variant_key: s.variant_key ?? '',
              price_override:
                s.price_override !== null && s.price_override !== undefined
                  ? Number(s.price_override)
                  : null,
              status: s.status,
              version: Number(s.version ?? 1),
            })),
          },
          occurred_at: new Date(now.getTime() + 1),
          topic: 'product.events.v1',
          version,
          actor_user_id: null,
          traceparent: null,
        },
        dryRun,
      );

      if (skusInserted) {
        summary.skuEventsCreated += 1;
      } else {
        summary.skippedDuplicate += 1;
      }
    }
  }

  private async resolveCategoryPath(primaryCategoryId?: string | null): Promise<string[]> {
    if (!primaryCategoryId) {
      return [];
    }
    const primary = await this.models.categoryModel.findById(primaryCategoryId).lean().exec();
    if (!primary) {
      return [];
    }
    const pathIds = (primary.path || '').split('/').filter(Boolean);
    if (pathIds.length === 0) {
      return primary.name ? [primary.name] : [];
    }
    const categories = await this.models.categoryModel
      .find({ _id: { $in: pathIds } })
      .lean()
      .exec();
    const byId = new Map(categories.map((c) => [c._id, c.name]));
    return pathIds.map((id) => byId.get(id)).filter((n): n is string => Boolean(n));
  }

  private async insertOutboxIdempotent(
    doc: Record<string, unknown>,
    dryRun: boolean,
  ): Promise<boolean> {
    if (dryRun) {
      return true;
    }
    try {
      await this.models.outboxModel.create(doc);
      return true;
    } catch (err: unknown) {
      const code = (err as { code?: number })?.code;
      if (code === 11000) {
        return false;
      }
      throw err;
    }
  }
}
