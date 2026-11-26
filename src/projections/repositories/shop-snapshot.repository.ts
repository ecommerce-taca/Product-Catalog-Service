import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, UpdateQuery } from 'mongoose';
import { MongooseBaseRepository } from '../../common/repositories/mongoose.base.repository';
import { ShopSnapshot, ShopSnapshotDocument } from '../../database/schemas/shop-snapshot.schema';
import { ShopSnapshotRepositoryPort } from './shop-snapshot.repository.interface';

@Injectable()
export class ShopSnapshotRepository
  extends MongooseBaseRepository<ShopSnapshotDocument>
  implements ShopSnapshotRepositoryPort
{
  constructor(
    @InjectModel(ShopSnapshot.name)
    model: Model<ShopSnapshotDocument>,
  ) {
    super(model);
  }

  async findByShopId(
    shopId: string,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument | null> {
    const query = this.model.findOne({ shop_id: shopId });
    if (session) {
      query.session(session);
    }
    return query.exec();
  }

  async findByShopIds(shopIds: string[], session?: ClientSession): Promise<ShopSnapshotDocument[]> {
    if (!shopIds || shopIds.length === 0) return [];
    const query = this.model.find({ shop_id: { $in: shopIds } });
    if (session) {
      query.session(session);
    }
    return query.exec();
  }

  async findByKycConflict(
    hasConflict = true,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument[]> {
    const query = this.model.find({ kyc_conflict: hasConflict });
    if (session) {
      query.session(session);
    }
    return query.exec();
  }

  async findPendingReconciliation(
    limit = 50,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument[]> {
    const query = this.model
      .find({
        $or: [
          { kyc_conflict: true },
          { is_profile_complete: false },
          { name: null },
          { slug: null },
          { kyc_status: null },
          { kyc_status: { $exists: false } },
          { shop_status: null },
          { shop_status: { $exists: false } },
        ],
      })
      .limit(limit);
    if (session) {
      query.session(session);
    }
    return query.exec();
  }

  async createSnapshot(
    data: Partial<ShopSnapshot>,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument> {
    const shopId = data.shop_id || data._id;
    if (!shopId) {
      throw new Error('shop_id is required for createSnapshot');
    }

    const doc = new this.model({
      ...data,
      _id: shopId,
      shop_id: shopId,
    });

    return doc.save({ session });
  }

  async casUpdate(
    filter: { shop_id: string; _cas_version?: number | null },
    update: UpdateQuery<ShopSnapshotDocument>,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument | null> {
    const queryFilter: any = { shop_id: filter.shop_id };
    if (filter._cas_version !== undefined && filter._cas_version !== null) {
      queryFilter._cas_version = filter._cas_version;
    } else {
      queryFilter.$or = [{ _cas_version: { $exists: false } }, { _cas_version: null }];
    }

    const query = this.model.findOneAndUpdate(queryFilter, update, {
      new: true,
      runValidators: true,
    });

    if (session) {
      query.session(session);
    }

    return query.exec();
  }

  async updateWithCas(
    filter: { shop_id: string; _cas_version?: number | null },
    update: UpdateQuery<ShopSnapshotDocument>,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument | null> {
    return this.casUpdate(filter, update, session);
  }

  async upsertSnapshot(
    snapshot: Partial<ShopSnapshot>,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument> {
    const shopId = snapshot.shop_id || snapshot._id;
    if (!shopId) {
      throw new Error('shop_id is required for upsertSnapshot');
    }

    const filter = { shop_id: shopId };
    const update = {
      $set: {
        ...snapshot,
        _id: shopId,
        shop_id: shopId,
      },
    };

    const query = this.model.findOneAndUpdate(filter, update, {
      upsert: true,
      new: true,
      runValidators: true,
    });

    if (session) {
      query.session(session);
    }

    const result = await query.exec();
    return result as ShopSnapshotDocument;
  }
}
