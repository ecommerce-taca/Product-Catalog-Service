import 'dotenv/config';
import * as fs from 'fs';
import mongoose, { Model } from 'mongoose';
import { Category, CategoryDocument, CategorySchema } from '../src/database/schemas/category.schema';
import {
  OutboxEvent,
  OutboxEventDocument,
  OutboxEventSchema,
} from '../src/database/schemas/outbox-event.schema';
import {
  ProductMedia,
  ProductMediaDocument,
  ProductMediaSchema,
} from '../src/database/schemas/product-media.schema';
import { Product, ProductDocument, ProductSchema } from '../src/database/schemas/product.schema';
import {
  ShopSnapshot,
  ShopSnapshotDocument,
  ShopSnapshotSchema,
} from '../src/database/schemas/shop-snapshot.schema';
import { Sku, SkuDocument, SkuSchema } from '../src/database/schemas/sku.schema';
import { ProductSyncBackfillService } from '../src/outbox/product-sync-backfill.service';

function parseArg(prefix: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

async function main() {
  const mongoUri =
    process.env.MONGODB_URI || 'mongodb://localhost:27017/product_catalog?replicaSet=rs0';
  const dryRun = process.argv.includes('--dry-run');
  const batchSizeRaw = parseArg('--batch-size=');
  const batchSize = batchSizeRaw ? Number(batchSizeRaw) : 50;
  const checkpointFile = parseArg('--checkpoint-file=');
  let afterId = parseArg('--after-id=');

  if (!afterId && checkpointFile && fs.existsSync(checkpointFile)) {
    const saved = fs.readFileSync(checkpointFile, 'utf-8').trim();
    if (saved) {
      afterId = saved;
    }
  }

  await mongoose.connect(mongoUri);

  try {
    const service = new ProductSyncBackfillService({
      productModel: mongoose.model(Product.name, ProductSchema) as unknown as Model<ProductDocument>,
      categoryModel: mongoose.model(
        Category.name,
        CategorySchema,
      ) as unknown as Model<CategoryDocument>,
      mediaModel: mongoose.model(
        ProductMedia.name,
        ProductMediaSchema,
      ) as unknown as Model<ProductMediaDocument>,
      skuModel: mongoose.model(Sku.name, SkuSchema) as unknown as Model<SkuDocument>,
      shopSnapshotModel: mongoose.model(
        ShopSnapshot.name,
        ShopSnapshotSchema,
      ) as unknown as Model<ShopSnapshotDocument>,
      outboxModel: mongoose.model(
        OutboxEvent.name,
        OutboxEventSchema,
      ) as unknown as Model<OutboxEventDocument>,
    });

    const summary = await service.run({
      batchSize,
      afterId,
      dryRun,
      onBatchComplete: (lastId) => {
        if (checkpointFile && !dryRun) {
          fs.writeFileSync(checkpointFile, lastId, 'utf-8');
        }
      },
    });

    console.log(JSON.stringify({ event: 'search_backfill_complete', dryRun, ...summary }));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Search backfill failed:', err);
  process.exit(1);
});
