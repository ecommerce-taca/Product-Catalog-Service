import {
  KycStatus,
  ShopSnapshotSchema,
  ShopStatus,
} from '../../src/database/schemas/shop-snapshot.schema';
import mongoose from 'mongoose';

describe('ShopSnapshotSchema', () => {
  it('should define collection name as shop_snapshots', () => {
    expect(ShopSnapshotSchema.get('collection')).toBe('shop_snapshots');
  });

  it('should have required schema paths for all domain groups', () => {
    const paths = ShopSnapshotSchema.paths;

    // Identity
    expect(paths._id).toBeDefined();
    expect(paths.shop_id).toBeDefined();

    // Shop Profile Domain
    expect(paths.name).toBeDefined();
    expect(paths.slug).toBeDefined();
    expect(paths.logo_url).toBeDefined();
    expect(paths.is_profile_complete).toBeDefined();
    expect(paths.profile_version).toBeDefined();
    expect(paths.profile_event_id).toBeDefined();
    expect(paths.profile_updated_at).toBeDefined();

    // Shop Status Domain
    expect(paths.shop_status).toBeDefined();
    expect(paths.status_event_id).toBeDefined();
    expect(paths.status_changed_at).toBeDefined();

    // KYC Domain
    expect(paths.kyc_status).toBeDefined();
    expect(paths.kyc_case_id).toBeDefined();
    expect(paths.kyc_event_id).toBeDefined();
    expect(paths.kyc_updated_at).toBeDefined();
    expect(paths.kyc_conflict).toBeDefined();
    expect(paths.kyc_conflict_reason).toBeDefined();

    // Concurrency & Idempotency
    expect(paths._cas_version).toBeDefined();
    expect(paths.processed_event_ids).toBeDefined();
    expect(paths.created_at).toBeDefined();
    expect(paths.updated_at).toBeDefined();

    // Backward compatibility fields
    expect(paths.source_version).toBeDefined();
    expect(paths.source_event_id).toBeDefined();
  });

  it('should have correct default values and enum constraints', () => {
    const paths = ShopSnapshotSchema.paths;

    // Shop status defaults to DRAFT, not ACTIVE
    expect(paths.shop_status.options.default).toBe(ShopStatus.DRAFT);
    expect(paths.shop_status.options.enum).toEqual(Object.values(ShopStatus));

    // KYC status defaults to DRAFT, not APPROVED and not PENDING
    expect(paths.kyc_status.options.default).toBe(KycStatus.DRAFT);
    expect(paths.kyc_status.options.enum).toEqual(Object.values(KycStatus));

    // Profile completion defaults to false
    expect(paths.is_profile_complete.options.default).toBe(false);

    // Profile version defaults to null (no synthetic version)
    expect(paths.profile_version.options.default).toBeNull();

    // Name and slug default to null (no placeholder generation)
    expect(paths.name.options.default).toBeNull();
    expect(paths.slug.options.default).toBeNull();

    // KYC conflict defaults to false
    expect(paths.kyc_conflict.options.default).toBe(false);

    // CAS version defaults to 1
    expect(paths._cas_version.options.default).toBe(1);
  });

  it('should define compound and unique indexes as specified in design §3.2', () => {
    const indexes = ShopSnapshotSchema.indexes();

    const uniqueShopIdIndex = indexes.find(
      (idx) => idx[1]?.name === 'idx_shop_snapshots_shop_id_unique',
    );
    expect(uniqueShopIdIndex).toBeDefined();
    expect(uniqueShopIdIndex![0]).toEqual({ shop_id: 1 });
    expect(uniqueShopIdIndex![1]?.unique).toBe(true);

    const statusKycIndex = indexes.find((idx) => idx[1]?.name === 'idx_shop_snapshots_status_kyc');
    expect(statusKycIndex).toBeDefined();
    expect(statusKycIndex![0]).toEqual({ shop_status: 1, kyc_status: 1 });

    const publishEligibilityIndex = indexes.find(
      (idx) => idx[1]?.name === 'idx_shop_snapshots_publish_eligibility',
    );
    expect(publishEligibilityIndex).toBeDefined();
    expect(publishEligibilityIndex![0]).toEqual({
      shop_status: 1,
      kyc_status: 1,
      is_profile_complete: 1,
    });

    const reconciliationQueueIndex = indexes.find(
      (idx) => idx[1]?.name === 'idx_shop_snapshots_reconciliation_queue',
    );
    expect(reconciliationQueueIndex).toBeDefined();
    expect(reconciliationQueueIndex![0]).toEqual({ kyc_conflict: 1 });
  });

  it('should be backward-compatible and able to read old documents', () => {
    const TestModel = mongoose.model('TestShopSnapshot', ShopSnapshotSchema);

    // Document structure from old database version
    const oldDocData = {
      _id: '01912f30-7a1b-7c12-9c55-8b1c34a6d920',
      shop_id: '01912f30-7a1b-7c12-9c55-8b1c34a6d920',
      name: 'Old Shop Name',
      slug: 'old-shop-name',
      logo_url: 'https://cdn.example.com/old-logo.png',
      shop_status: 'ACTIVE',
      kyc_status: 'APPROVED',
      source_version: BigInt(3),
      source_event_id: 'evt-old-001',
      updated_at: new Date('2026-09-01T00:00:00Z'),
    };

    const doc = new TestModel(oldDocData);

    // Old fields preserved and accessible
    expect(doc._id).toBe(oldDocData._id);
    expect(doc.shop_id).toBe(oldDocData.shop_id);
    expect(doc.name).toBe('Old Shop Name');
    expect(doc.slug).toBe('old-shop-name');
    expect(doc.shop_status).toBe(ShopStatus.ACTIVE);
    expect(doc.kyc_status).toBe(KycStatus.APPROVED);
    expect(doc.source_version).toBe(BigInt(3));
    expect(doc.source_event_id).toBe('evt-old-001');

    // New schema fields receive safe defaults without error
    expect(doc._cas_version).toBe(1);
    expect(doc.kyc_conflict).toBe(false);
    expect(doc.is_profile_complete).toBe(false);
    expect(doc.profile_version).toBeNull();
    expect(doc.kyc_case_id).toBeNull();

    // Model validation passes
    const validationError = doc.validateSync();
    expect(validationError).toBeUndefined();
  });
});
