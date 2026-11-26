import { Test, TestingModule } from '@nestjs/testing';
import { ShopProjectionService } from '../../src/projections/services/shop-projection.service';
import { ShopReconciliationService } from '../../src/projections/reconciliation/shop-reconciliation.service';
import { PublishPolicyService } from '../../src/publish-policy/services/publish-policy.service';
import {
  KycStatus,
  ShopSnapshot,
  ShopSnapshotDocument,
  ShopStatus,
} from '../../src/database/schemas/shop-snapshot.schema';
import { ProductDocument, ProductStatus } from '../../src/database/schemas/product.schema';
import { SkuDocument, SkuStatus } from '../../src/database/schemas/sku.schema';
import { CategoryDocument, CategoryStatus } from '../../src/database/schemas/category.schema';
import { MediaStatus, ProductMediaDocument } from '../../src/database/schemas/product-media.schema';
import { AggregateType, OutboxEvent } from '../../src/database/schemas/outbox-event.schema';
import {
  EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
  EVENT_SHOP_CREATED,
  EVENT_SHOP_KYC_APPROVED,
  EVENT_SHOP_UPDATED,
} from '../../src/integrations/kafka/kafka.constants';
import { KafkaEventEnvelope } from '../../src/integrations/kafka/kafka-event.interface';
import { SHOP_SNAPSHOT_REPOSITORY_PORT } from '../../src/projections/repositories/shop-snapshot.repository.interface';
import { OutboxRepositoryPort } from '../../src/outbox/repositories/outbox.repository.interface';
import {
  SHOP_RECONCILIATION_CLIENT_PORT,
  ShopReconciliationClientPort,
} from '../../src/projections/reconciliation/shop-reconciliation.client.interface';
import { TransactionRunner } from '../../src/database/transaction.runner';
import { INVENTORY_PROJECTION_REPOSITORY_PORT } from '../../src/projections/repositories/inventory-projection.repository.interface';
import { InventoryStockStatus } from '../../src/database/schemas/inventory-projection.schema';
import { CategoryTreeService } from '../../src/category/services/category-tree.service';
import { CatalogAuditRepositoryPort } from '../../src/audit/repositories/audit.repository.interface';

/**
 * PHASE 2.2.6 — CROSS-MODULE INTEGRATION TEST SUITE (Part C)
 *
 * Verifies end-to-end interactions across:
 * 1. Shop Events Ingestion -> ShopSnapshot
 * 2. ShopSnapshot State -> Publish Policy Validation
 * 3. Shop Profile Update -> Search Outbox Event
 * 4. Shop Reconciliation -> ShopSnapshot & Search Outbox
 * 5. Product Lifecycle (Publish / Unpublish) -> Product State & Outbox
 * 6. Transaction Consistency, Idempotency & Rollback Guarantees
 */
describe('Phase 2.2.6 Part C — Cross-module Integration', () => {
  // Shared state stores
  const shopStore = new Map<string, ShopSnapshotDocument>();
  const productStore = new Map<string, ProductDocument>();
  const skuStore = new Map<string, SkuDocument[]>();
  const categoryStore = new Map<string, CategoryDocument>();
  const mediaStore = new Map<string, ProductMediaDocument[]>();
  const outboxStore: OutboxEvent[] = [];
  const auditStore: any[] = [];

  const mockShopId = '01912f30-7a1b-7c12-9c55-8b1c34a6d920';
  const mockProductId = '01912f31-7a1b-7c12-9c55-8b1c34a6d921';
  const mockCategoryId = '01912f20-7a1b-7c12-9c55-8b1c34a6d005';
  const mockSkuId = '01912f33-7a1b-7c12-9c55-8b1c34a6d006';
  const mockMediaId = '01912f32-7a1b-7c12-9c55-8b1c34a6d007';
  const mockUserId = '01912f30-7a1b-7c12-9c55-8b1c34a6d003';

  let projectionService: ShopProjectionService;
  let reconciliationService: ShopReconciliationService;
  let publishPolicyService: PublishPolicyService;
  let mockReconciliationClient: jest.Mocked<ShopReconciliationClientPort>;

  beforeEach(async () => {
    shopStore.clear();
    productStore.clear();
    skuStore.clear();
    categoryStore.clear();
    mediaStore.clear();
    outboxStore.length = 0;
    auditStore.length = 0;

    // 1. In-memory ShopSnapshot Repository
    const mockShopRepo = {
      findByShopId: jest.fn().mockImplementation(async (id: string) => {
        const item = shopStore.get(id);
        return item ? ({ ...item } as ShopSnapshotDocument) : null;
      }),
      findByShopIds: jest.fn().mockImplementation(async (ids: string[]) => {
        return ids.map((id) => shopStore.get(id)).filter(Boolean) as ShopSnapshotDocument[];
      }),
      findByKycConflict: jest.fn().mockImplementation(async (conflict: boolean) => {
        return Array.from(shopStore.values()).filter((s) => s.kyc_conflict === conflict);
      }),
      findPendingReconciliation: jest.fn().mockImplementation(async (limit: number) => {
        return Array.from(shopStore.values())
          .filter(
            (s) =>
              s.kyc_conflict ||
              !s.is_profile_complete ||
              !s.name ||
              !s.slug ||
              s.kyc_status === null ||
              s.kyc_status === undefined ||
              s.shop_status === null ||
              s.shop_status === undefined,
          )
          .slice(0, limit);
      }),
      createSnapshot: jest.fn().mockImplementation(async (snap: Partial<ShopSnapshot>) => {
        const id = snap.shop_id || snap._id || mockShopId;
        const doc = {
          _id: id,
          shop_id: id,
          name: snap.name ?? null,
          slug: snap.slug ?? null,
          description: snap.description ?? null,
          logo_url: snap.logo_url ?? null,
          shop_status: snap.shop_status || ShopStatus.DRAFT,
          kyc_status: snap.kyc_status || KycStatus.DRAFT,
          kyc_conflict: snap.kyc_conflict || false,
          is_profile_complete: snap.is_profile_complete || false,
          processed_event_ids: snap.processed_event_ids || [],
          _cas_version: 1,
          updated_at: new Date(),
        } as unknown as ShopSnapshotDocument;
        shopStore.set(id, doc);
        return doc;
      }),
      casUpdate: jest
        .fn()
        .mockImplementation(
          async (filter: { shop_id: string; _cas_version: number }, update: any) => {
            const existing = shopStore.get(filter.shop_id);
            if (!existing) return null;
            if (
              filter._cas_version !== undefined &&
              existing._cas_version !== filter._cas_version
            ) {
              return null;
            }

            const setFields = update.$set || {};
            const pushed = update.$push?.processed_event_ids?.$each || [];
            const nextVersion = (existing._cas_version ?? 1) + 1;

            const updated = {
              ...existing,
              ...setFields,
              _cas_version: nextVersion,
              processed_event_ids: [...(existing.processed_event_ids || []), ...pushed].slice(-20),
              updated_at: new Date(),
            } as unknown as ShopSnapshotDocument;

            shopStore.set(filter.shop_id, updated);
            return updated;
          },
        ),
      updateWithCas: jest.fn().mockImplementation(async (filter: any, update: any) => {
        return mockShopRepo.casUpdate(filter, update);
      }),
      upsertSnapshot: jest.fn().mockImplementation(async (snap: any) => {
        return mockShopRepo.createSnapshot(snap);
      }),
    };

    // 2. Outbox Repository
    const mockOutboxRepo = {
      saveEvent: jest.fn().mockImplementation(async (event: OutboxEvent) => {
        outboxStore.push({ ...event });
        return event;
      }),
    };

    // 3. Product Repository
    const mockProductRepo = {
      findById: jest.fn().mockImplementation(async (id: string) => {
        const p = productStore.get(id);
        return p ? ({ ...p } as ProductDocument) : null;
      }),
      atomicCasUpdate: jest
        .fn()
        .mockImplementation(
          async (id: string, shopId: string, expectedVersion: any, update: any) => {
            const existing = productStore.get(id);
            if (!existing) return null;
            if (existing.shop_id !== shopId) return null;
            if (BigInt(existing.version) !== BigInt(expectedVersion)) return null;

            const setValues = update.$set || update;
            const updated = {
              ...existing,
              ...setValues,
              version: BigInt(expectedVersion) + 1n,
              updated_at: new Date(),
            } as unknown as ProductDocument;
            productStore.set(id, updated);
            return updated;
          },
        ),
    };

    // 4. SKU Repository
    const mockSkuRepo = {
      findByProductId: jest.fn().mockImplementation(async (id: string) => {
        return skuStore.get(id) || [];
      }),
    };

    // 5. Category Repository
    const mockCategoryRepo = {
      findById: jest.fn().mockImplementation(async (id: string) => {
        return categoryStore.get(id) || null;
      }),
    };

    // 6. Media Repository
    const mockMediaRepo = {
      findByProductId: jest.fn().mockImplementation(async (id: string) => {
        return mediaStore.get(id) || [];
      }),
      findActiveByProductId: jest.fn().mockImplementation(async (id: string) => {
        return mediaStore.get(id) || [];
      }),
    };

    // 7. Product Category Repository
    const mockProductCategoryRepo = {
      findByProductId: jest.fn().mockImplementation(async (id: string) => {
        return [{ product_id: id, category_id: mockCategoryId, is_primary: true }];
      }),
    };

    // 8. Inventory Projection Repository
    const mockInventoryRepo = {
      findByProductId: jest.fn().mockResolvedValue([
        {
          sku_id: mockSkuId,
          available_qty_snapshot: 10n,
          stock_status: InventoryStockStatus.IN_STOCK,
          as_of: new Date(),
        },
      ]),
    };

    // 9. Catalog Audit Repository
    const mockAuditRepo = {
      record: jest.fn().mockImplementation(async (audit: any) => {
        auditStore.push(audit);
        return audit;
      }),
    };

    // 10. Pass-through Transaction Runner
    const mockTransactionRunner = {
      execute: jest.fn().mockImplementation(async (cb: (session: any) => Promise<any>) => cb({})),
    };

    // 11. Mock User Service Client for Reconciliation
    mockReconciliationClient = {
      getShop: jest.fn(),
    };

    const mockCategoryTreeService = {
      resolveEffectiveTaxRateFromList: jest.fn().mockReturnValue(1000),
      buildCategoryPath: jest
        .fn()
        .mockResolvedValue([{ _id: mockCategoryId, name: 'Electronics' }]),
    };

    const mockAttributeRepo = {
      findByScope: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PublishPolicyService,
        ShopProjectionService,
        ShopReconciliationService,
        { provide: 'ProductRepositoryPort', useValue: mockProductRepo },
        { provide: 'ProductCategoryRepositoryPort', useValue: mockProductCategoryRepo },
        { provide: 'CategoryRepositoryPort', useValue: mockCategoryRepo },
        { provide: CategoryTreeService, useValue: mockCategoryTreeService },
        { provide: 'SkuRepositoryPort', useValue: mockSkuRepo },
        { provide: 'ProductMediaRepositoryPort', useValue: mockMediaRepo },
        { provide: 'AttributeDefinitionRepositoryPort', useValue: mockAttributeRepo },
        { provide: SHOP_SNAPSHOT_REPOSITORY_PORT, useValue: mockShopRepo },
        { provide: INVENTORY_PROJECTION_REPOSITORY_PORT, useValue: mockInventoryRepo },
        { provide: OutboxRepositoryPort, useValue: mockOutboxRepo },
        { provide: CatalogAuditRepositoryPort, useValue: mockAuditRepo },
        { provide: TransactionRunner, useValue: mockTransactionRunner },
        { provide: SHOP_RECONCILIATION_CLIENT_PORT, useValue: mockReconciliationClient },
      ],
    }).compile();

    publishPolicyService = module.get<PublishPolicyService>(PublishPolicyService);
    projectionService = module.get<ShopProjectionService>(ShopProjectionService);
    reconciliationService = module.get<ShopReconciliationService>(ShopReconciliationService);

    // Setup Category
    categoryStore.set(mockCategoryId, {
      _id: mockCategoryId,
      name: 'Electronics',
      status: CategoryStatus.ACTIVE,
    } as CategoryDocument);

    // Setup SKU
    skuStore.set(mockProductId, [
      {
        _id: mockSkuId,
        product_id: mockProductId,
        sku_code: 'SKU-001',
        variant_key: 'BLACK',
        price: 500000n,
        status: SkuStatus.ACTIVE,
      } as unknown as SkuDocument,
    ]);

    // Setup Media (Ready Cover)
    mediaStore.set(mockProductId, [
      {
        _id: mockMediaId,
        product_id: mockProductId,
        is_cover: true,
        status: MediaStatus.READY,
        object_key: 'products/media-001.png',
      } as unknown as ProductMediaDocument,
    ]);

    // Setup Base Product in DRAFT
    productStore.set(mockProductId, {
      _id: mockProductId,
      shop_id: mockShopId,
      title: 'Ergonomic Mechanical Keyboard',
      slug: 'ergonomic-mechanical-keyboard',
      description: 'High quality keyboard with hot-swappable switches.',
      status: ProductStatus.DRAFT,
      version: 1n,
      price_summary: { base_price: 500000n, sale_price: 450000n },
    } as unknown as ProductDocument);
  });

  describe('1. Shop Events -> ShopSnapshot -> Publish Policy Enforcement', () => {
    it('should reject publish when ShopSnapshot has incomplete profile after shop.created', async () => {
      // Step 1: Ingest shop.created event with empty profile
      const shopCreatedEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-c-01',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T12:00:00Z',
        payload: {
          shop_id: mockShopId,
          status: 'DRAFT',
        },
      };

      const projResult = await projectionService.handleShopEvent(shopCreatedEvent);
      expect(projResult.success).toBe(true);

      const snapshot = shopStore.get(mockShopId);
      expect(snapshot).toBeDefined();
      expect(snapshot?.is_profile_complete).toBe(false);
      expect(snapshot?.kyc_status).toBe(KycStatus.DRAFT);

      // Step 2: Attempt product publish -> should fail Publish Policy with KYC/Profile error
      await expect(
        publishPolicyService.publish(mockUserId, mockShopId, mockProductId, { version: 1 }),
      ).rejects.toMatchObject({
        response: { code: 'PRODUCT_KYC_REQUIRED' },
      });
    });

    it('should permit product publish only after Shop is KYC APPROVED, ACTIVE, and Profile Complete', async () => {
      // Step 1: Ingest shop.created
      await projectionService.handleShopEvent({
        event_id: 'evt-c-02',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T12:00:00Z',
        payload: { shop_id: mockShopId, status: 'ACTIVE' },
      });

      // Step 2: Ingest shop.updated with complete profile
      await projectionService.handleShopEvent({
        event_id: 'evt-c-03',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T12:05:00Z',
        payload: {
          shop_id: mockShopId,
          name: 'TechGear Official Store',
          slug: 'techgear-official-store',
          version: 2,
        },
      });

      // Step 3: Ingest shop.kyc.approved
      await projectionService.handleShopEvent({
        event_id: 'evt-c-04',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T12:10:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'kyc-case-999',
          kyc_status: 'APPROVED',
          approved_at: '2026-11-26T12:10:00Z',
        },
      });

      const snapshot = shopStore.get(mockShopId);
      expect(snapshot?.kyc_status).toBe(KycStatus.APPROVED);
      expect(snapshot?.is_profile_complete).toBe(true);

      // Step 4: Publish product -> MUST succeed
      const publishResult = await publishPolicyService.publish(
        mockUserId,
        mockShopId,
        mockProductId,
        { version: 1 },
      );

      expect(publishResult.status).toBe(ProductStatus.ACTIVE);
      expect(productStore.get(mockProductId)?.status).toBe(ProductStatus.ACTIVE);

      // Step 5: Verify outbox contains product.published event
      const publishedOutbox = outboxStore.find((e) => e.event_type === 'product.published');
      expect(publishedOutbox).toBeDefined();
      expect(publishedOutbox?.aggregate_id).toBe(mockProductId);
      expect(publishedOutbox?.payload.shop_id).toBe(mockShopId);
    });
  });

  describe('2. Shop Profile Update -> Search Outbox Integration', () => {
    it('should emit product.shop_snapshot_updated Outbox event when complete shop profile changes', async () => {
      // Setup active complete shop
      await projectionService.handleShopEvent({
        event_id: 'evt-c-05',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T13:00:00Z',
        payload: { shop_id: mockShopId, name: 'Old Shop Name', slug: 'old-shop-slug' },
      });

      outboxStore.length = 0; // Clear initial creation outbox

      // Ingest profile update
      await projectionService.handleShopEvent({
        event_id: 'evt-c-06',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T13:05:00Z',
        payload: {
          shop_id: mockShopId,
          name: 'New Rebranded Shop Name',
          slug: 'new-rebranded-shop-name',
          version: 2,
        },
      });

      // Search outbox must be emitted with old and new names
      const searchOutbox = outboxStore.find(
        (e) => e.event_type === EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
      );
      expect(searchOutbox).toBeDefined();
      expect(searchOutbox?.aggregate_type).toBe(AggregateType.SHOP_PROJECTION);
      expect(searchOutbox?.payload.name).toBe('New Rebranded Shop Name');
      expect(searchOutbox?.payload.old_name).toBe('Old Shop Name');
      expect(searchOutbox?.payload.slug).toBe('new-rebranded-shop-name');
    });
  });

  describe('3. Reconciliation -> ShopSnapshot & Search Outbox Integration', () => {
    it('should safely heal shop snapshot and emit Search Outbox event during reconciliation', async () => {
      // Pre-seed snapshot with missing slug
      shopStore.set(mockShopId, {
        _id: mockShopId,
        shop_id: mockShopId,
        name: 'Healable Store',
        slug: null,
        is_profile_complete: false,
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.APPROVED,
        kyc_conflict: false,
        _cas_version: 1,
        processed_event_ids: [],
      } as unknown as ShopSnapshotDocument);

      outboxStore.length = 0;

      // Mock User Service returning authoritative data
      mockReconciliationClient.getShop.mockResolvedValueOnce({
        id: mockShopId,
        name: 'Healable Store',
        slug: 'healable-store',
        status: ShopStatus.ACTIVE,
        is_verified: true,
        logo_url: null,
        description: null,
      });

      const reconResult = await reconciliationService.reconcileShop(mockShopId);
      expect(reconResult.outcome).toBe('UPDATED');

      const healedSnap = shopStore.get(mockShopId);
      expect(healedSnap?.slug).toBe('healable-store');
      expect(healedSnap?.is_profile_complete).toBe(true);

      // Verify outbox emitted for search reindexing
      const searchOutbox = outboxStore.find(
        (e) => e.event_type === EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
      );
      expect(searchOutbox).toBeDefined();
      expect(searchOutbox?.payload.name).toBe('Healable Store');
      expect(searchOutbox?.payload.slug).toBe('healable-store');
    });
  });

  describe('4. Product Unpublish -> Product State & Outbox Integration', () => {
    it('should transition ACTIVE product to INACTIVE and emit product.unpublished Outbox event', async () => {
      // Set product to ACTIVE
      productStore.set(mockProductId, {
        _id: mockProductId,
        shop_id: mockShopId,
        title: 'Ergonomic Mechanical Keyboard',
        status: ProductStatus.ACTIVE,
        version: 2n,
      } as unknown as ProductDocument);

      const unpublishResult = await publishPolicyService.unpublish(
        mockUserId,
        mockShopId,
        mockProductId,
        { version: 2 },
      );

      expect(unpublishResult.status).toBe(ProductStatus.INACTIVE);
      expect(productStore.get(mockProductId)?.status).toBe(ProductStatus.INACTIVE);

      const unpublishedEvent = outboxStore.find((e) => e.event_type === 'product.unpublished');
      expect(unpublishedEvent).toBeDefined();
      expect(unpublishedEvent?.aggregate_id).toBe(mockProductId);
      expect(unpublishedEvent?.payload.product_id).toBe(mockProductId);
    });
  });

  describe('5. Transaction Consistency, Idempotency & Replay Protection', () => {
    it('should drop duplicate event idempotently without bumping _cas_version or emitting outbox', async () => {
      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-c-duplicate',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T14:00:00Z',
        payload: {
          shop_id: mockShopId,
          name: 'Idempotent Shop',
          slug: 'idempotent-shop',
          version: 1,
        },
      };

      // First run: processes event
      const res1 = await projectionService.handleShopEvent(event);
      expect(res1.success).toBe(true);
      const versionAfterFirst = shopStore.get(mockShopId)?._cas_version;
      const outboxCountAfterFirst = outboxStore.length;

      // Second run: replaying the same event
      const res2 = await projectionService.handleShopEvent(event);
      expect(res2.success).toBe(true);
      expect(res2.dropped).toBe(true);
      expect(res2.reason).toBe('DUPLICATE');

      // Version and outbox count must remain unchanged
      expect(shopStore.get(mockShopId)?._cas_version).toBe(versionAfterFirst);
      expect(outboxStore.length).toBe(outboxCountAfterFirst);
    });

    it('should enforce OCC version conflict check if product version mismatches during publish', async () => {
      // Set snapshot to valid state
      shopStore.set(mockShopId, {
        _id: mockShopId,
        shop_id: mockShopId,
        name: 'Valid Shop',
        slug: 'valid-shop',
        is_profile_complete: true,
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.APPROVED,
        kyc_conflict: false,
        _cas_version: 1,
      } as unknown as ShopSnapshotDocument);

      // Product is at version 1n, but seller passes expectedVersion = 99
      await expect(
        publishPolicyService.publish(mockUserId, mockShopId, mockProductId, { version: 99 }),
      ).rejects.toMatchObject({
        response: { code: 'PRODUCT_VERSION_CONFLICT' },
      });
    });
  });

  describe('6. Profile Completeness vs KYC Verification Independence', () => {
    it('1. Profile complete + KYC missing: Profile is complete (true) but CANNOT publish (blocked by PRODUCT_KYC_REQUIRED)', async () => {
      shopStore.set(mockShopId, {
        _id: mockShopId,
        shop_id: mockShopId,
        name: 'Official Sony Store',
        slug: 'official-sony-store',
        is_profile_complete: true,
        shop_status: ShopStatus.ACTIVE,
        kyc_status: null as any, // Missing / unknown legacy KYC
        kyc_conflict: false,
        _cas_version: 1,
      } as unknown as ShopSnapshotDocument);

      const snap = shopStore.get(mockShopId);
      expect(snap?.is_profile_complete).toBe(true);

      // Publish Policy must reject with PRODUCT_KYC_REQUIRED
      await expect(
        publishPolicyService.publish(mockUserId, mockShopId, mockProductId, { version: 1 }),
      ).rejects.toMatchObject({
        response: { code: 'PRODUCT_KYC_REQUIRED' },
      });
    });

    it('2. Profile incomplete + KYC APPROVED: CANNOT publish (blocked by PRODUCT_SHOP_PROFILE_INCOMPLETE)', async () => {
      shopStore.set(mockShopId, {
        _id: mockShopId,
        shop_id: mockShopId,
        name: null, // Incomplete profile
        slug: null,
        is_profile_complete: false,
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.APPROVED,
        kyc_conflict: false,
        _cas_version: 1,
      } as unknown as ShopSnapshotDocument);

      const snap = shopStore.get(mockShopId);
      expect(snap?.kyc_status).toBe(KycStatus.APPROVED);
      expect(snap?.is_profile_complete).toBe(false);

      // Publish Policy must reject with PRODUCT_SHOP_PROFILE_INCOMPLETE
      await expect(
        publishPolicyService.publish(mockUserId, mockShopId, mockProductId, { version: 1 }),
      ).rejects.toMatchObject({
        response: { code: 'PRODUCT_SHOP_PROFILE_INCOMPLETE' },
      });
    });

    it('3. KYC unknown is included in reconciliation set without faking Profile incomplete', async () => {
      shopStore.set(mockShopId, {
        _id: mockShopId,
        shop_id: mockShopId,
        name: 'Official Apple Store',
        slug: 'official-apple-store',
        is_profile_complete: true, // Profile is genuinely complete
        shop_status: ShopStatus.ACTIVE,
        kyc_status: null as any, // Missing KYC
        kyc_conflict: false,
        _cas_version: 1,
      } as unknown as ShopSnapshotDocument);

      mockReconciliationClient.getShop.mockResolvedValueOnce({
        id: mockShopId,
        name: 'Official Apple Store',
        slug: 'official-apple-store',
        status: ShopStatus.ACTIVE,
        is_verified: true,
        logo_url: null,
        description: null,
      });

      const snap = shopStore.get(mockShopId);
      expect(snap?.is_profile_complete).toBe(true);

      // Reconciliation must discover this shop via findPendingReconciliation
      const pendingResult = await reconciliationService.reconcilePendingSnapshots();
      expect(pendingResult.totalRequested).toBeGreaterThanOrEqual(1);
      expect(pendingResult.results[0].shopId).toBe(mockShopId);
    });
  });
});
