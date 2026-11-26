import { ClientSession, UpdateQuery } from 'mongoose';
import { BaseRepository } from '../../common/repositories/base.repository.interface';
import { ShopSnapshot, ShopSnapshotDocument } from '../../database/schemas/shop-snapshot.schema';

export const SHOP_SNAPSHOT_REPOSITORY_PORT = 'ShopSnapshotRepositoryPort';

export class CasConflictException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CasConflictException';
  }
}

export interface ShopSnapshotRepositoryPort extends BaseRepository<ShopSnapshotDocument> {
  findByShopId(shopId: string, session?: ClientSession): Promise<ShopSnapshotDocument | null>;
  findByShopIds?(shopIds: string[], session?: ClientSession): Promise<ShopSnapshotDocument[]>;
  findByKycConflict?(
    hasConflict?: boolean,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument[]>;
  findPendingReconciliation?(
    limit?: number,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument[]>;
  createSnapshot(
    data: Partial<ShopSnapshot>,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument>;
  casUpdate(
    filter: { shop_id: string; _cas_version?: number | null },
    update: UpdateQuery<ShopSnapshotDocument>,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument | null>;
  updateWithCas?(
    filter: { shop_id: string; _cas_version?: number | null },
    update: UpdateQuery<ShopSnapshotDocument>,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument | null>;
  upsertSnapshot(
    snapshot: Partial<ShopSnapshot>,
    session?: ClientSession,
  ): Promise<ShopSnapshotDocument>;
}
