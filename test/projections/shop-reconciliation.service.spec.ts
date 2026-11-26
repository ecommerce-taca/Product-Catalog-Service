import { Test, TestingModule } from '@nestjs/testing';
import { ShopReconciliationService } from '../../src/projections/reconciliation/shop-reconciliation.service';
import {
  SHOP_RECONCILIATION_CLIENT_PORT,
  ShopReconciliationClientException,
  ShopReconciliationClientPort,
  UserShopPublicData,
} from '../../src/projections/reconciliation/shop-reconciliation.client.interface';
import {
  SHOP_SNAPSHOT_REPOSITORY_PORT,
  ShopSnapshotRepositoryPort,
} from '../../src/projections/repositories/shop-snapshot.repository.interface';
import { TransactionRunner } from '../../src/database/transaction.runner';
import { OutboxRepositoryPort } from '../../src/outbox/repositories/outbox.repository.interface';
import {
  KycStatus,
  ShopSnapshot,
  ShopSnapshotDocument,
  ShopStatus,
} from '../../src/database/schemas/shop-snapshot.schema';
import { EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED } from '../../src/integrations/kafka/kafka.constants';

describe('ShopReconciliationService (Phase 2.2.4)', () => {
  let service: ShopReconciliationService;
  let mockClient: jest.Mocked<ShopReconciliationClientPort>;
  let mockRepo: jest.Mocked<ShopSnapshotRepositoryPort>;
  let mockTransactionRunner: jest.Mocked<TransactionRunner>;
  let mockOutboxRepo: jest.Mocked<OutboxRepositoryPort>;

  const SHOP_ID = '01912f30-7a1b-7c12-9c55-8b1c34a6d920';

  const createMockSnapshot = (overrides: Partial<ShopSnapshot> = {}): ShopSnapshotDocument =>
    ({
      _id: SHOP_ID,
      shop_id: SHOP_ID,
      name: 'Existing Shop',
      slug: 'existing-shop',
      logo_url: null,
      description: null,
      is_profile_complete: true,
      shop_status: ShopStatus.ACTIVE,
      kyc_status: KycStatus.APPROVED,
      kyc_conflict: false,
      kyc_conflict_reason: null,
      _cas_version: 1,
      profile_version: null,
      profile_event_id: null,
      status_event_id: null,
      status_changed_at: null,
      kyc_case_id: null,
      kyc_event_id: null,
      kyc_updated_at: null,
      source_version: 1n,
      updated_at: new Date('2026-10-01T00:00:00Z'),
      ...overrides,
    }) as any;

  beforeEach(async () => {
    mockClient = {
      getShop: jest.fn(),
    };

    mockRepo = {
      findByShopId: jest.fn(),
      findByShopIds: jest.fn(),
      findByKycConflict: jest.fn(),
      findPendingReconciliation: jest.fn(),
      createSnapshot: jest.fn(),
      casUpdate: jest.fn(),
      updateWithCas: jest.fn(),
      upsertSnapshot: jest.fn(),
      findById: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    };

    mockTransactionRunner = {
      execute: jest.fn((cb: any) => cb({} as any)),
    } as any;

    mockOutboxRepo = {
      saveEvent: jest.fn().mockResolvedValue({} as any),
      findById: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ShopReconciliationService,
        {
          provide: SHOP_RECONCILIATION_CLIENT_PORT,
          useValue: mockClient,
        },
        {
          provide: SHOP_SNAPSHOT_REPOSITORY_PORT,
          useValue: mockRepo,
        },
        {
          provide: TransactionRunner,
          useValue: mockTransactionRunner,
        },
        {
          provide: OutboxRepositoryPort,
          useValue: mockOutboxRepo,
        },
      ],
    }).compile();

    service = module.get<ShopReconciliationService>(ShopReconciliationService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // =========================================================================
  // 13 REQUIRED VERIFICATION CRITERIA (Mục 8)
  // =========================================================================

  describe('8.1 — Shop chưa có snapshot', () => {
    it('should create new snapshot from authoritative data and NOT fabricate placeholder name or slug', async () => {
      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Official Flagship Store',
        slug: 'official-flagship-store',
        logo_url: 'https://s3.taca.local/logos/flagship.png',
        description: 'Authentic items only',
        is_verified: true,
        status: ShopStatus.ACTIVE,
        follower_count: 50,
        created_at: '2026-09-01T00:00:00Z',
      });

      mockRepo.findByShopId.mockResolvedValueOnce(null); // No snapshot exists

      const createdDoc = createMockSnapshot({
        name: 'Official Flagship Store',
        slug: 'official-flagship-store',
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.APPROVED,
        is_profile_complete: true,
      });
      mockRepo.createSnapshot.mockResolvedValueOnce(createdDoc);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('UPDATED');
      expect(result.shopId).toBe(SHOP_ID);
      expect(mockRepo.createSnapshot).toHaveBeenCalledTimes(1);

      const createArg = mockRepo.createSnapshot.mock.calls[0][0];
      expect(createArg._id).toBe(SHOP_ID);
      expect(createArg.shop_id).toBe(SHOP_ID);
      expect(createArg.name).toBe('Official Flagship Store');
      expect(createArg.slug).toBe('official-flagship-store');
      expect(createArg.is_profile_complete).toBe(true);
      expect(createArg.shop_status).toBe(ShopStatus.ACTIVE);
      expect(createArg.kyc_status).toBe(KycStatus.APPROVED);
      expect(createArg._cas_version).toBe(1);

      // Verify search outbox event was emitted for new complete profile
      expect(mockOutboxRepo.saveEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event_type: EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
          aggregate_id: SHOP_ID,
          payload: expect.objectContaining({
            name: 'Official Flagship Store',
            slug: 'official-flagship-store',
          }),
        }),
        expect.anything(),
      );
    });

    it('should create snapshot with null name/slug if response has missing name/slug (no placeholders)', async () => {
      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: '',
        slug: '',
        logo_url: null,
        description: null,
        is_verified: false,
        status: ShopStatus.DRAFT,
      } as any);

      mockRepo.findByShopId.mockResolvedValueOnce(null);

      const createdDoc = createMockSnapshot({
        name: null,
        slug: null,
        is_profile_complete: false,
        shop_status: ShopStatus.DRAFT,
        kyc_status: KycStatus.DRAFT,
      });
      mockRepo.createSnapshot.mockResolvedValueOnce(createdDoc);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('UPDATED');
      const createArg = mockRepo.createSnapshot.mock.calls[0][0];
      expect(createArg.name).toBeNull();
      expect(createArg.slug).toBeNull();
      expect(createArg.is_profile_complete).toBe(false);
      // Ensure no search outbox event is emitted when profile is incomplete
      expect(mockOutboxRepo.saveEvent).not.toHaveBeenCalled();
    });
  });

  describe('8.2 — Profile snapshot thiếu name/slug', () => {
    it('should populate missing name/slug and update is_profile_complete to true', async () => {
      const incompleteSnapshot = createMockSnapshot({
        name: null,
        slug: null,
        is_profile_complete: false,
        _cas_version: 2,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(incompleteSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Recovered Store Name',
        slug: 'recovered-store-name',
        logo_url: null,
        description: 'New bio',
        is_verified: false,
        status: ShopStatus.DRAFT,
      });

      const updatedSnapshot = createMockSnapshot({
        name: 'Recovered Store Name',
        slug: 'recovered-store-name',
        is_profile_complete: true,
        _cas_version: 3,
      });
      mockRepo.casUpdate.mockResolvedValueOnce(updatedSnapshot);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('UPDATED');
      expect(result.profileUpdated).toBe(true);
      expect(mockRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: SHOP_ID, _cas_version: 2 },
        {
          $set: expect.objectContaining({
            name: 'Recovered Store Name',
            slug: 'recovered-store-name',
            is_profile_complete: true,
            _cas_version: 3,
          }),
        },
        expect.anything(),
      );

      // Search reindexing outbox event emitted when profile becomes complete
      expect(mockOutboxRepo.saveEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe('8.3 — Profile snapshot chứa dữ liệu cũ', () => {
    it('should overwrite stale name and slug with authoritative data and emit outbox event', async () => {
      const oldSnapshot = createMockSnapshot({
        name: 'Old Store Brand',
        slug: 'old-store-brand',
        is_profile_complete: true,
        _cas_version: 5,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(oldSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'New Rebranded Store',
        slug: 'new-rebranded-store',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const updatedSnapshot = createMockSnapshot({
        name: 'New Rebranded Store',
        slug: 'new-rebranded-store',
        is_profile_complete: true,
        _cas_version: 6,
      });
      mockRepo.casUpdate.mockResolvedValueOnce(updatedSnapshot);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('UPDATED');
      expect(result.profileUpdated).toBe(true);
      expect(mockRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: SHOP_ID, _cas_version: 5 },
        {
          $set: expect.objectContaining({
            name: 'New Rebranded Store',
            slug: 'new-rebranded-store',
            _cas_version: 6,
          }),
        },
        expect.anything(),
      );

      // Emitted search update outbox event
      expect(mockOutboxRepo.saveEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event_type: EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
          payload: expect.objectContaining({
            name: 'New Rebranded Store',
            slug: 'new-rebranded-store',
            old_name: 'Old Store Brand',
            old_slug: 'old-store-brand',
          }),
        }),
        expect.anything(),
      );
    });
  });

  describe('8.4 — Response có null hoặc thiếu trường', () => {
    it('should NOT overwrite valid existing data with null or empty string', async () => {
      const validSnapshot = createMockSnapshot({
        name: 'Existing Good Store',
        slug: 'existing-good-store',
        is_profile_complete: true,
        _cas_version: 3,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(validSnapshot);

      // Response has empty / null name and slug
      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: '   ',
        slug: '',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      } as any);

      const result = await service.reconcileShop(SHOP_ID);

      // No field changed because valid existing data was not overwritten
      expect(result.outcome).toBe('UNCHANGED');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });

    it('should NOT mark is_profile_complete = true if required fields are missing', async () => {
      const incompleteSnapshot = createMockSnapshot({
        name: null,
        slug: null,
        is_profile_complete: false,
        _cas_version: 1,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(incompleteSnapshot);

      // Response only has name, slug is null/empty
      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Only Name Available',
        slug: '',
        logo_url: null,
        description: null,
        is_verified: false,
        status: ShopStatus.DRAFT,
      } as any);

      const updatedSnapshot = createMockSnapshot({
        name: 'Only Name Available',
        slug: null,
        is_profile_complete: false,
        _cas_version: 2,
      });
      mockRepo.casUpdate.mockResolvedValueOnce(updatedSnapshot);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('UPDATED');
      expect(mockRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: SHOP_ID, _cas_version: 1 },
        {
          $set: expect.objectContaining({
            name: 'Only Name Available',
            is_profile_complete: false, // Must remain false!
          }),
        },
        expect.anything(),
      );
    });
  });

  describe('8.5 — verified: true với contract đã xác minh', () => {
    it('should update KYC to APPROVED when verified: true and NO conflict exists, without synthetic case id', async () => {
      const draftSnapshot = createMockSnapshot({
        kyc_status: KycStatus.DRAFT,
        kyc_case_id: null,
        kyc_conflict: false,
        _cas_version: 1,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(draftSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const updatedSnapshot = createMockSnapshot({
        kyc_status: KycStatus.APPROVED,
        _cas_version: 2,
      });
      mockRepo.casUpdate.mockResolvedValueOnce(updatedSnapshot);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('UPDATED');
      expect(result.kycUpdated).toBe(true);

      const setArg = mockRepo.casUpdate.mock.calls[0][1].$set;
      expect(setArg.kyc_status).toBe(KycStatus.APPROVED);
      // Strict rule: do NOT create synthetic kyc_case_id or version
      expect(setArg.kyc_case_id).toBeUndefined();
    });
  });

  describe('8.6 — verified: false không làm suy diễn KYC state', () => {
    it('should NOT map verified: false to PENDING, REJECTED, EXPIRED, or NEEDS_INFO', async () => {
      const pendingSnapshot = createMockSnapshot({
        kyc_status: KycStatus.PENDING,
        kyc_case_id: 'case-abc',
        _cas_version: 4,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(pendingSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: false,
        status: ShopStatus.ACTIVE,
      });

      const result = await service.reconcileShop(SHOP_ID);

      // Snapshot should be unchanged because verified: false does not alter existing KYC status
      expect(result.outcome).toBe('UNCHANGED');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });
  });

  describe('8.7 — KYC conflict không bị xóa khi response thiếu thông tin', () => {
    it('should retain kyc_conflict: true and report INSUFFICIENT_AUTHORITATIVE_DATA', async () => {
      const conflictedSnapshot = createMockSnapshot({
        kyc_status: KycStatus.PENDING,
        kyc_conflict: true,
        kyc_conflict_reason: 'Concurrent KYC case mismatch (case-1 vs case-2)',
        _cas_version: 2,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(conflictedSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true, // Even if verified is true, case details are absent
        status: ShopStatus.ACTIVE,
      });

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('INSUFFICIENT_AUTHORITATIVE_DATA');
      expect(result.details).toContain('KYC conflict cannot be resolved');
      // No DB modification because conflict cannot be cleared and profile is unchanged
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });

    it('should update profile but keep conflict and return INSUFFICIENT_AUTHORITATIVE_DATA when profile changes with conflict', async () => {
      const conflictedSnapshot = createMockSnapshot({
        name: 'Old Name',
        kyc_conflict: true,
        kyc_conflict_reason: 'Case conflict',
        _cas_version: 2,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(conflictedSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'New Name',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const updatedSnapshot = createMockSnapshot({
        name: 'New Name',
        kyc_conflict: true,
        _cas_version: 3,
      });
      mockRepo.casUpdate.mockResolvedValueOnce(updatedSnapshot);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('INSUFFICIENT_AUTHORITATIVE_DATA');
      expect(result.profileUpdated).toBe(true);

      const setArg = mockRepo.casUpdate.mock.calls[0][1].$set;
      expect(setArg.name).toBe('New Name');
      // Must NOT clear kyc_conflict
      expect(setArg.kyc_conflict).toBeUndefined();
    });
  });

  describe('8.8 — User Service trả NOT_FOUND', () => {
    it('should return NOT_FOUND outcome without crashing or throwing unhandled error', async () => {
      mockClient.getShop.mockRejectedValueOnce(
        new ShopReconciliationClientException(
          'NOT_FOUND',
          `Shop ${SHOP_ID} not found in User Service`,
          404,
        ),
      );

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('NOT_FOUND');
      expect(result.shopId).toBe(SHOP_ID);
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
      expect(mockRepo.createSnapshot).not.toHaveBeenCalled();
    });
  });

  describe('8.9 — User Service timeout hoặc unavailable', () => {
    it('should retry transient error up to MAX_NETWORK_RETRIES and fail gracefully with FAILED outcome', async () => {
      const timeoutException = new ShopReconciliationClientException(
        'TIMEOUT',
        'Timeout connecting to User Service',
      );
      mockClient.getShop
        .mockRejectedValueOnce(timeoutException)
        .mockRejectedValueOnce(timeoutException)
        .mockRejectedValueOnce(timeoutException);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('FAILED');
      expect(result.error).toContain('Timeout connecting to User Service');
      // 1 initial attempt + 2 retries = 3 attempts total
      expect(mockClient.getShop).toHaveBeenCalledTimes(3);
    });

    it('should succeed if transient error resolves on retry', async () => {
      const unavailableException = new ShopReconciliationClientException(
        'SERVICE_UNAVAILABLE',
        'Service Unavailable 503',
        503,
      );
      mockClient.getShop.mockRejectedValueOnce(unavailableException).mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      mockRepo.findByShopId.mockResolvedValueOnce(createMockSnapshot());

      const result = await service.reconcileShop(SHOP_ID);

      expect(mockClient.getShop).toHaveBeenCalledTimes(2);
      expect(result.outcome).toBe('UNCHANGED');
    });
  });

  describe('8.10 — Reconciliation chạy lặp lại không tạo thay đổi dư thừa (Idempotency)', () => {
    it('should return UNCHANGED on second run without incrementing CAS version or database writes', async () => {
      const cleanSnapshot = createMockSnapshot({
        name: 'Synchronized Shop',
        slug: 'synchronized-shop',
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.APPROVED,
        is_profile_complete: true,
        _cas_version: 7,
      });
      mockRepo.findByShopId.mockResolvedValue(cleanSnapshot);

      mockClient.getShop.mockResolvedValue({
        id: SHOP_ID,
        name: 'Synchronized Shop',
        slug: 'synchronized-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      // Run 1
      const res1 = await service.reconcileShop(SHOP_ID);
      expect(res1.outcome).toBe('UNCHANGED');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();

      // Run 2
      const res2 = await service.reconcileShop(SHOP_ID);
      expect(res2.outcome).toBe('UNCHANGED');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });
  });

  describe('8.11 — CAS conflict trong lúc reconciliation', () => {
    it('should retry with fresh read and succeed when CAS conflict occurs', async () => {
      const snapshotV1 = createMockSnapshot({
        name: 'Old Store',
        _cas_version: 1,
      });
      const snapshotV2 = createMockSnapshot({
        name: 'Concurrent Update Happened',
        _cas_version: 2,
      });
      const finalDoc = createMockSnapshot({
        name: 'Authoritative Reconciled Store',
        _cas_version: 3,
      });

      // 1st attempt: reads snapshotV1, casUpdate fails (returns null)
      // 2nd attempt: reads snapshotV2, casUpdate succeeds
      mockRepo.findByShopId.mockResolvedValueOnce(snapshotV1).mockResolvedValueOnce(snapshotV2);

      mockClient.getShop.mockResolvedValue({
        id: SHOP_ID,
        name: 'Authoritative Reconciled Store',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      mockRepo.casUpdate
        .mockResolvedValueOnce(null) // CAS mismatch!
        .mockResolvedValueOnce(finalDoc); // Second attempt succeeds

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('UPDATED');
      expect(mockRepo.findByShopId).toHaveBeenCalledTimes(2);
      expect(mockRepo.casUpdate).toHaveBeenCalledTimes(2);

      // Verify the second CAS update used fresh version 2
      expect(mockRepo.casUpdate.mock.calls[1][0]).toEqual({
        shop_id: SHOP_ID,
        _cas_version: 2,
      });
    });

    it('should fail with FAILED outcome if CAS retries exceed MAX_CAS_RETRIES', async () => {
      const snapshot = createMockSnapshot({
        name: 'Old Store',
        _cas_version: 1,
      });
      mockRepo.findByShopId.mockResolvedValue(snapshot);

      mockClient.getShop.mockResolvedValue({
        id: SHOP_ID,
        name: 'New Authoritative Name',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      // Always return null (simulating persistent CAS contention)
      mockRepo.casUpdate.mockResolvedValue(null);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('FAILED');
      expect(result.error).toContain('CAS version mismatch');
      expect(mockRepo.casUpdate).toHaveBeenCalledTimes(ShopReconciliationService.MAX_CAS_RETRIES);
    });
  });

  describe('8.12 — Một Shop lỗi không làm hỏng cả batch', () => {
    it('should process entire batch and collect individual results even if one shop fails', async () => {
      const shop1 = '01912f30-7a1b-7c12-9c55-8b1c34a6d901';
      const shop2 = '01912f30-7a1b-7c12-9c55-8b1c34a6d902';
      const shop3 = '01912f30-7a1b-7c12-9c55-8b1c34a6d903';

      // Shop 1: Success (Updated)
      mockClient.getShop.mockImplementation(async (id: string) => {
        if (id === shop1) {
          return {
            id: shop1,
            name: 'Shop One',
            slug: 'shop-one',
            logo_url: null,
            description: null,
            is_verified: true,
            status: ShopStatus.ACTIVE,
          } as UserShopPublicData;
        }
        if (id === shop2) {
          throw new ShopReconciliationClientException('UNAUTHORIZED', '403 Forbidden', 403);
        }
        if (id === shop3) {
          return {
            id: shop3,
            name: 'Shop Three',
            slug: 'shop-three',
            logo_url: null,
            description: null,
            is_verified: true,
            status: ShopStatus.ACTIVE,
          } as UserShopPublicData;
        }
        throw new Error('Unexpected shopId');
      });

      mockRepo.findByShopId.mockImplementation(async (id: string) => {
        if (id === shop1) {
          return createMockSnapshot({
            shop_id: shop1,
            name: 'Old Name 1',
            _cas_version: 1,
          });
        }
        if (id === shop3) {
          return createMockSnapshot({
            shop_id: shop3,
            name: 'Shop Three',
            slug: 'shop-three',
            _cas_version: 1,
          });
        }
        return null;
      });

      mockRepo.casUpdate.mockResolvedValueOnce(
        createMockSnapshot({
          shop_id: shop1,
          name: 'Shop One',
          _cas_version: 2,
        }),
      );

      const batchResult = await service.reconcileBatch([shop1, shop2, shop3]);

      expect(batchResult.totalRequested).toBe(3);
      expect(batchResult.processed).toBe(3);
      expect(batchResult.updated).toBe(1); // Shop 1
      expect(batchResult.failed).toBe(1); // Shop 2
      expect(batchResult.unchanged).toBe(1); // Shop 3

      expect(batchResult.results).toHaveLength(3);
      expect(batchResult.results[0].outcome).toBe('UPDATED');
      expect(batchResult.results[1].outcome).toBe('FAILED');
      expect(batchResult.results[2].outcome).toBe('UNCHANGED');
    });
  });

  describe('8.13 — Shop không có trong nguồn danh sách không bị coi là đã đối soát', () => {
    it('should only report requested shops and explicit batch source metadata', async () => {
      const explicitIds = [
        '01912f30-7a1b-7c12-9c55-8b1c34a6d010',
        '01912f30-7a1b-7c12-9c55-8b1c34a6d020',
      ];

      mockClient.getShop.mockResolvedValue({
        id: 'some-id',
        name: 'Some Shop',
        slug: 'some-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      mockRepo.findByShopId.mockResolvedValue(
        createMockSnapshot({ name: 'Some Shop', slug: 'some-shop' }),
      );

      const batchResult = await service.reconcileBatch(explicitIds);

      expect(batchResult.source).toBe('EXPLICIT_LIST');
      expect(batchResult.totalRequested).toBe(2);
      expect(batchResult.processed).toBe(2);
      expect(batchResult.results.map((r) => r.shopId)).toEqual(explicitIds);
      // Ensure no phantom shops exist in results
      expect(batchResult.results.some((r) => !explicitIds.includes(r.shopId))).toBe(false);
    });

    it('should enforce batch limit and not exceed MAX_BATCH_SIZE', async () => {
      const largeListOfIds = Array.from({ length: 120 }, (_, i) => `shop-id-${i}`);

      mockClient.getShop.mockResolvedValue({
        id: 'any',
        name: 'Any Name',
        slug: 'any-slug',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });
      mockRepo.findByShopId.mockResolvedValue(
        createMockSnapshot({ name: 'Any Name', slug: 'any-slug' }),
      );

      const batchResult = await service.reconcileBatch(largeListOfIds, { batchSize: 150 });

      // Must be capped at MAX_BATCH_SIZE (100)
      expect(batchResult.processed).toBe(ShopReconciliationService.MAX_BATCH_SIZE);
      expect(batchResult.results).toHaveLength(ShopReconciliationService.MAX_BATCH_SIZE);
    });
  });

  // =========================================================================
  // P0 — STALE SOURCE DATA SAFEGUARDS (PHASE 2.2.4-R)
  // =========================================================================
  describe('P0 — Stale Source Data Safeguards (Phase 2.2.4-R)', () => {
    it('should NOT overwrite versioned profile data when profile_version is present and response name differs', async () => {
      const versionedSnapshot = createMockSnapshot({
        name: 'Versioned Store A',
        slug: 'versioned-store-a',
        profile_version: 5n,
        profile_event_id: 'evt-profile-5',
        _cas_version: 3,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(versionedSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Unversioned HTTP Response Store B',
        slug: 'versioned-store-a',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const result = await service.reconcileShop(SHOP_ID);

      // Must NOT overwrite versioned projection with unversioned response!
      expect(result.outcome).toBe('INSUFFICIENT_AUTHORITATIVE_DATA');
      expect(result.details).toContain(
        'Cannot prove HTTP response is newer than existing profile_version',
      );
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });

    it('should NOT overwrite versioned shop_status when status_event_id is present', async () => {
      const versionedStatusSnapshot = createMockSnapshot({
        shop_status: ShopStatus.SUSPENDED,
        status_event_id: 'evt-status-change-99',
        status_changed_at: new Date('2026-11-20T10:00:00Z'),
        _cas_version: 4,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(versionedStatusSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE, // Response says ACTIVE, but snapshot was SUSPENDED by event
      });

      const result = await service.reconcileShop(SHOP_ID);

      // Must NOT overwrite event-driven status transition!
      expect(result.outcome).toBe('INSUFFICIENT_AUTHORITATIVE_DATA');
      expect(result.details).toContain('Cannot prove HTTP response status');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });

    it('should safely update profile when existing snapshot profile is unversioned (profile_version is null)', async () => {
      const unversionedSnapshot = createMockSnapshot({
        name: 'Legacy Unversioned Store',
        slug: 'legacy-unversioned-store',
        profile_version: null,
        profile_event_id: null,
        _cas_version: 1,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(unversionedSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Modernized Reconciled Store',
        slug: 'modernized-reconciled-store',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const updatedSnapshot = createMockSnapshot({
        name: 'Modernized Reconciled Store',
        slug: 'modernized-reconciled-store',
        _cas_version: 2,
      });
      mockRepo.casUpdate.mockResolvedValueOnce(updatedSnapshot);

      const result = await service.reconcileShop(SHOP_ID);

      // Safe update because existing snapshot had no event versioning
      expect(result.outcome).toBe('UPDATED');
      expect(mockRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: SHOP_ID, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            name: 'Modernized Reconciled Store',
            slug: 'modernized-reconciled-store',
          }),
        }),
        expect.anything(),
      );
    });
  });

  // =========================================================================
  // PHASE 2.2.4-R2 — KYC RECONCILIATION STALE-DATA GUARD
  // =========================================================================
  describe('Phase 2.2.4-R2 — KYC Reconciliation Stale-Data Guard', () => {
    // 1. verified=true, snapshot chưa có KYC event metadata: xử lý theo quy tắc an toàn
    it('1. should update KYC to APPROVED when verified=true, snapshot has NO KYC event metadata, and NO conflict', async () => {
      const cleanDraftSnapshot = createMockSnapshot({
        kyc_status: KycStatus.DRAFT,
        kyc_event_id: null,
        kyc_case_id: null,
        kyc_updated_at: null,
        kyc_conflict: false,
        _cas_version: 1,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(cleanDraftSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const updatedSnapshot = createMockSnapshot({
        kyc_status: KycStatus.APPROVED,
        _cas_version: 2,
      });
      mockRepo.casUpdate.mockResolvedValueOnce(updatedSnapshot);

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('UPDATED');
      expect(result.kycUpdated).toBe(true);

      const setArg = mockRepo.casUpdate.mock.calls[0][1].$set;
      expect(setArg.kyc_status).toBe(KycStatus.APPROVED);
      expect(setArg.kyc_case_id).toBeUndefined();
      expect(setArg.kyc_event_id).toBeUndefined();
    });

    // 2. verified=true, snapshot có kyc_event_id: không ghi đè
    it('2. should NOT overwrite KYC state when snapshot has kyc_event_id and return INSUFFICIENT_AUTHORITATIVE_DATA', async () => {
      const snapshotWithEventId = createMockSnapshot({
        kyc_status: KycStatus.PENDING,
        kyc_event_id: 'evt-kyc-sub-001',
        kyc_case_id: 'case-001',
        kyc_updated_at: new Date('2026-11-20T00:00:00Z'),
        kyc_conflict: false,
        _cas_version: 2,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(snapshotWithEventId);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const result = await service.reconcileShop(SHOP_ID);

      // Must NOT overwrite KYC state established by event stream
      expect(result.outcome).toBe('INSUFFICIENT_AUTHORITATIVE_DATA');
      expect(result.details).toContain('Snapshot has existing KYC event metadata');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });

    // 3. verified=true, snapshot có kyc_updated_at: không ghi đè
    it('3. should NOT overwrite KYC state when snapshot has kyc_updated_at and return INSUFFICIENT_AUTHORITATIVE_DATA', async () => {
      const snapshotWithUpdatedAt = createMockSnapshot({
        kyc_status: KycStatus.NEEDS_INFO,
        kyc_event_id: null,
        kyc_case_id: null,
        kyc_updated_at: new Date('2026-11-25T12:00:00Z'),
        kyc_conflict: false,
        _cas_version: 3,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(snapshotWithUpdatedAt);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('INSUFFICIENT_AUTHORITATIVE_DATA');
      expect(result.details).toContain('Snapshot has existing KYC event metadata');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });

    // 4. verified=true, snapshot có kyc_conflict=true: không ghi đè và không xóa conflict
    it('4. should NOT overwrite KYC or clear conflict when snapshot has kyc_conflict=true', async () => {
      const snapshotWithConflict = createMockSnapshot({
        kyc_status: KycStatus.PENDING,
        kyc_conflict: true,
        kyc_conflict_reason: 'Contradictory KYC case decisions',
        _cas_version: 1,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(snapshotWithConflict);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const result = await service.reconcileShop(SHOP_ID);

      expect(result.outcome).toBe('INSUFFICIENT_AUTHORITATIVE_DATA');
      expect(result.details).toContain('Active KYC conflict cannot be resolved');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });

    // 5. verified=false: không suy diễn trạng thái
    it('5. should NOT infer KYC state when verified=false and preserve existing state', async () => {
      const rejectedSnapshot = createMockSnapshot({
        kyc_status: KycStatus.REJECTED,
        kyc_case_id: 'case-rej-9',
        kyc_event_id: 'evt-rej-9',
        _cas_version: 2,
      });
      mockRepo.findByShopId.mockResolvedValueOnce(rejectedSnapshot);

      mockClient.getShop.mockResolvedValueOnce({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: false,
        status: ShopStatus.ACTIVE,
      });

      const result = await service.reconcileShop(SHOP_ID);

      // Snapshot already matches profile and status, KYC is preserved without inference
      expect(result.outcome).toBe('UNCHANGED');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });

    // 6. CAS conflict, retry đọc snapshot có KYC event mới: không áp dụng lại HTTP response cũ
    it('6. should NOT apply pre-fetched verified=true when concurrent KYC event updated snapshot on retry', async () => {
      const initialSnapshot = createMockSnapshot({
        kyc_status: KycStatus.DRAFT,
        kyc_event_id: null,
        kyc_case_id: null,
        kyc_updated_at: null,
        _cas_version: 1,
      });

      // Concurrent event updated snapshot to PENDING with event metadata before casUpdate
      const concurrentUpdatedSnapshot = createMockSnapshot({
        kyc_status: KycStatus.PENDING,
        kyc_event_id: 'evt-kyc-concurrent-01',
        kyc_case_id: 'case-concurrent',
        kyc_updated_at: new Date('2026-11-26T15:00:00Z'),
        _cas_version: 2,
      });

      // 1st attempt reads initialSnapshot, casUpdate fails (CAS mismatch)
      // 2nd attempt reads concurrentUpdatedSnapshot
      mockRepo.findByShopId
        .mockResolvedValueOnce(initialSnapshot)
        .mockResolvedValueOnce(concurrentUpdatedSnapshot);

      mockClient.getShop.mockResolvedValue({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true, // Old HTTP response fetched before concurrent event
        status: ShopStatus.ACTIVE,
      });

      mockRepo.casUpdate.mockResolvedValueOnce(null); // CAS conflict on attempt 1!

      const result = await service.reconcileShop(SHOP_ID);

      // On retry, the stale guard detects kyc_event_id on fresh snapshot and refuses to overwrite!
      expect(result.outcome).toBe('INSUFFICIENT_AUTHORITATIVE_DATA');
      expect(result.details).toContain('Snapshot has existing KYC event metadata');
      // Only 1 casUpdate was attempted (attempt 1); attempt 2 aborted write cleanly
      expect(mockRepo.casUpdate).toHaveBeenCalledTimes(1);
    });

    // 7. Idempotency: reconciliation lặp lại không gây thay đổi không cần thiết
    it('7. should return UNCHANGED when snapshot is already APPROVED and verified=true (idempotent)', async () => {
      const approvedSnapshot = createMockSnapshot({
        kyc_status: KycStatus.APPROVED,
        kyc_conflict: false,
        _cas_version: 5,
      });
      mockRepo.findByShopId.mockResolvedValue(approvedSnapshot);

      mockClient.getShop.mockResolvedValue({
        id: SHOP_ID,
        name: 'Existing Shop',
        slug: 'existing-shop',
        logo_url: null,
        description: null,
        is_verified: true,
        status: ShopStatus.ACTIVE,
      });

      const res1 = await service.reconcileShop(SHOP_ID);
      expect(res1.outcome).toBe('UNCHANGED');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();

      const res2 = await service.reconcileShop(SHOP_ID);
      expect(res2.outcome).toBe('UNCHANGED');
      expect(mockRepo.casUpdate).not.toHaveBeenCalled();
    });
  });
});
