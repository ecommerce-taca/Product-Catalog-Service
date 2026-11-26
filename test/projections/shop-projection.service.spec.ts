import { Test, TestingModule } from '@nestjs/testing';
import { ShopProjectionService } from '../../src/projections/services/shop-projection.service';
import {
  SHOP_SNAPSHOT_REPOSITORY_PORT,
  ShopSnapshotRepositoryPort,
} from '../../src/projections/repositories/shop-snapshot.repository.interface';
import { OutboxRepositoryPort } from '../../src/outbox/repositories/outbox.repository.interface';
import {
  KycStatus,
  ShopSnapshot,
  ShopSnapshotDocument,
  ShopStatus,
} from '../../src/database/schemas/shop-snapshot.schema';
import {
  EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
  EVENT_SHOP_CREATED,
  EVENT_SHOP_KYC_APPROVED,
  EVENT_SHOP_KYC_EXPIRED,
  EVENT_SHOP_KYC_NEEDS_INFO,
  EVENT_SHOP_KYC_REJECTED,
  EVENT_SHOP_KYC_SUBMITTED,
  EVENT_SHOP_STATUS_CHANGED,
  EVENT_SHOP_UPDATED,
} from '../../src/integrations/kafka/kafka.constants';
import { KafkaEventEnvelope } from '../../src/integrations/kafka/kafka-event.interface';
import { AggregateType } from '../../src/database/schemas/outbox-event.schema';
import { TransactionRunner } from '../../src/database/transaction.runner';

describe('ShopProjectionService', () => {
  let service: ShopProjectionService;
  let mockShopRepo: jest.Mocked<ShopSnapshotRepositoryPort>;
  let mockOutboxRepo: jest.Mocked<OutboxRepositoryPort>;
  let mockTransactionRunner: { execute: jest.Mock };

  const mockShopId = '01912f30-7a1b-7c12-9c55-8b1c34a6d920';
  const mockSession = { id: 'mock-session-id' } as any;

  const createMockSnapshotDoc = (
    overrides?: Partial<ShopSnapshotDocument>,
  ): ShopSnapshotDocument => {
    return {
      _id: mockShopId,
      shop_id: mockShopId,
      name: 'Original Shop',
      slug: 'original-shop',
      logo_url: 'https://cdn.example.com/logo.png',
      is_profile_complete: true,
      profile_version: BigInt(2),
      profile_event_id: 'evt-original',
      profile_updated_at: new Date('2026-09-20T10:00:00Z'),
      shop_status: ShopStatus.ACTIVE,
      status_event_id: 'evt-status',
      status_changed_at: new Date('2026-09-20T10:00:00Z'),
      kyc_status: KycStatus.PENDING,
      kyc_case_id: 'case-001',
      kyc_event_id: 'evt-kyc-001',
      kyc_updated_at: new Date('2026-09-20T10:00:00Z'),
      kyc_conflict: false,
      _cas_version: 1,
      source_version: BigInt(2),
      source_event_id: 'evt-original',
      processed_event_ids: ['evt-original'],
      updated_at: new Date('2026-09-20T10:00:00Z'),
      ...overrides,
    } as unknown as ShopSnapshotDocument;
  };

  beforeEach(async () => {
    mockTransactionRunner = {
      execute: jest
        .fn()
        .mockImplementation((fn: (session: any) => Promise<any>) => fn(mockSession)),
    };

    mockShopRepo = {
      findByShopId: jest.fn(),
      createSnapshot: jest.fn().mockImplementation((snap: Partial<ShopSnapshot>) =>
        Promise.resolve({
          ...snap,
          _id: snap.shop_id || snap._id || mockShopId,
          shop_id: snap.shop_id || snap._id || mockShopId,
          _cas_version: 1,
        } as unknown as ShopSnapshotDocument),
      ),
      casUpdate: jest
        .fn()
        .mockImplementation(
          (filter: { shop_id: string; _cas_version?: number | null }, update: any) =>
            Promise.resolve({
              _id: filter.shop_id,
              shop_id: filter.shop_id,
              _cas_version: (filter._cas_version ?? 0) + 1,
              ...(update.$set || {}),
            } as unknown as ShopSnapshotDocument),
        ),
      upsertSnapshot: jest.fn(),
      findById: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    };

    mockOutboxRepo = {
      saveEvent: jest.fn(),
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
        ShopProjectionService,
        {
          provide: SHOP_SNAPSHOT_REPOSITORY_PORT,
          useValue: mockShopRepo,
        },
        {
          provide: OutboxRepositoryPort,
          useValue: mockOutboxRepo,
        },
        {
          provide: TransactionRunner,
          useValue: mockTransactionRunner,
        },
      ],
    }).compile();

    service = module.get<ShopProjectionService>(ShopProjectionService);
  });

  describe('shop.created', () => {
    it('should create new shop snapshot with default status DRAFT, KYC DRAFT, and null name/slug', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);

      // Realistic payload from RegisterSellerService.java (NO name, NO slug)
      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-created-01',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T08:00:00Z',
        payload: {
          shop_id: mockShopId,
          owner_user_id: '01912f20-0000-7000-8000-000000000001',
          status: 'DRAFT',
        },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(mockShopRepo.createSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: mockShopId,
          shop_id: mockShopId,
          name: null,
          slug: null,
          is_profile_complete: false,
          shop_status: ShopStatus.DRAFT,
          kyc_status: KycStatus.DRAFT,
          profile_version: null,
          source_event_id: 'evt-created-01',
          _cas_version: 1,
          processed_event_ids: ['evt-created-01'],
        }),
        mockSession,
      );
      // Profile incomplete: must NOT emit outbox event
      expect(mockOutboxRepo.saveEvent).not.toHaveBeenCalled();
    });

    it('should NOT generate placeholder names like Shop <id> or shop-<id>', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-created-noplaceholder',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T08:00:00Z',
        payload: {
          shop_id: mockShopId,
          status: 'DRAFT',
        },
      };

      await service.handleShopEvent(event);

      const savedSnapshot = mockShopRepo.createSnapshot.mock.calls[0][0];
      expect(savedSnapshot.name).toBeNull();
      expect(savedSnapshot.slug).toBeNull();
    });
  });

  describe('shop.updated', () => {
    it('should update name, profile_version and emit outbox event when name changes', async () => {
      const existing = createMockSnapshotDoc();
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-updated-01',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T08:30:00Z',
        payload: {
          shop_id: mockShopId,
          name: 'Renamed Shop',
          slug: 'renamed-shop',
          version: 3,
        },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(mockTransactionRunner.execute).toHaveBeenCalled();
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            name: 'Renamed Shop',
            slug: 'renamed-shop',
            profile_version: BigInt(3),
            is_profile_complete: true,
            _cas_version: 2,
          }),
          $push: {
            processed_event_ids: {
              $each: ['evt-updated-01'],
              $slice: -20,
            },
          },
        }),
        mockSession,
      );

      // Must emit product.shop_snapshot_updated outbox event with session
      expect(mockOutboxRepo.saveEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          aggregate_type: AggregateType.SHOP_PROJECTION,
          aggregate_id: mockShopId,
          event_type: EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
          topic: 'catalog.events.v1',
          payload: expect.objectContaining({
            shop_id: mockShopId,
            name: 'Renamed Shop',
            slug: 'renamed-shop',
            old_name: 'Original Shop',
            old_slug: 'original-shop',
          }),
        }),
        mockSession,
      );
    });

    it('should read the new name from payload.snapshot.name as user-service publishes it', async () => {
      const existing = createMockSnapshotDoc();
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-updated-auth',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-10-31T08:30:00Z',
        payload: {
          shop_id: mockShopId,
          changed_fields: ['name', 'description'],
          snapshot: { name: 'Renamed By Seller', description: 'Mô tả mới' },
          updated_at: '2026-10-31T08:30:00Z',
          version: 3,
        },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            name: 'Renamed By Seller',
            slug: 'original-shop', // slug preserved from existing
            profile_version: BigInt(3),
          }),
        }),
        mockSession,
      );
    });

    it('should NOT modify kyc_status or shop_status when shop.updated is processed', async () => {
      const existing = createMockSnapshotDoc({
        shop_status: ShopStatus.SUSPENDED,
        kyc_status: KycStatus.REJECTED,
        profile_version: BigInt(1),
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-updated-nomutate',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-10-31T08:30:00Z',
        payload: {
          shop_id: mockShopId,
          name: 'New Name Only',
          version: 2,
        },
      };

      await service.handleShopEvent(event);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.shop_status).toBe(ShopStatus.SUSPENDED);
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.REJECTED);
      expect(updateQuery.$set.profile_version).toBe(BigInt(2));
    });
  });

  describe('shop.status_changed', () => {
    it('should update shop_status using new_status without mutating profile_version or kyc_status', async () => {
      const existing = createMockSnapshotDoc({
        profile_version: BigInt(4),
        kyc_status: KycStatus.APPROVED,
        shop_status: ShopStatus.ACTIVE,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      // Realistic payload from AdminKycReviewService.java uses `new_status`
      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-status-01',
        event_type: EVENT_SHOP_STATUS_CHANGED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T09:00:00Z',
        payload: {
          shop_id: mockShopId,
          old_status: 'ACTIVE',
          new_status: 'SUSPENDED',
          reason: 'Policy violation',
          changed_at: '2026-09-26T09:00:00Z',
        },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            shop_status: ShopStatus.SUSPENDED,
            profile_version: BigInt(4),
            kyc_status: KycStatus.APPROVED,
          }),
        }),
        mockSession,
      );
      // Status change does not emit search reindex outbox
      expect(mockOutboxRepo.saveEvent).not.toHaveBeenCalled();
    });
  });

  describe('KYC domain events', () => {
    const kycTestCases = [
      { eventType: EVENT_SHOP_KYC_SUBMITTED, expected: KycStatus.PENDING },
      { eventType: EVENT_SHOP_KYC_APPROVED, expected: KycStatus.APPROVED },
      { eventType: EVENT_SHOP_KYC_NEEDS_INFO, expected: KycStatus.NEEDS_INFO },
      { eventType: EVENT_SHOP_KYC_REJECTED, expected: KycStatus.REJECTED },
      { eventType: EVENT_SHOP_KYC_EXPIRED, expected: KycStatus.EXPIRED },
    ];

    for (const { eventType, expected } of kycTestCases) {
      it(`should map event ${eventType} to KYC status ${expected}`, async () => {
        const existing = createMockSnapshotDoc({
          kyc_case_id: 'case-123',
          kyc_updated_at: new Date('2026-09-20T10:00:00Z'),
        });
        mockShopRepo.findByShopId.mockResolvedValue(existing);

        const event: KafkaEventEnvelope<any> = {
          event_id: `evt-kyc-${eventType}`,
          event_type: eventType,
          aggregate_type: 'SHOP',
          aggregate_id: mockShopId,
          occurred_at: '2026-09-26T09:00:00Z',
          payload: {
            shop_id: mockShopId,
            kyc_case_id: 'case-123',
          },
        };

        const result = await service.handleShopEvent(event);

        expect(result.success).toBe(true);
        expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
          { shop_id: mockShopId, _cas_version: 1 },
          expect.objectContaining({
            $set: expect.objectContaining({
              kyc_status: expected,
              kyc_case_id: 'case-123',
            }),
          }),
          mockSession,
        );
      });
    }

    it('KYC event should NOT change profile_version or fabricate synthetic version', async () => {
      const existing = createMockSnapshotDoc({
        profile_version: BigInt(7),
        source_version: BigInt(7),
        kyc_case_id: 'case-888',
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-no-ver-change',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T12:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-888',
          approved_at: '2026-09-26T12:00:00Z',
        },
      };

      await service.handleShopEvent(event);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.profile_version).toBe(BigInt(7)); // Remains 7n
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.APPROVED);
    });

    it('KYC event should NOT change shop_status', async () => {
      const existing = createMockSnapshotDoc({
        shop_status: ShopStatus.DRAFT,
        kyc_case_id: 'case-888',
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-no-status-change',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T12:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-888',
        },
      };

      await service.handleShopEvent(event);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.shop_status).toBe(ShopStatus.DRAFT); // NOT upgraded to ACTIVE!
    });

    it('KYC event on non-existent shop should NOT generate placeholder name or slug', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-first',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T09:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-first',
        },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(mockShopRepo.createSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: mockShopId,
          shop_id: mockShopId,
          name: null,
          slug: null,
          is_profile_complete: false,
          kyc_status: KycStatus.APPROVED,
          shop_status: ShopStatus.DRAFT,
        }),
        mockSession,
      );
    });
  });

  describe('Ordering, Concurrency & Staleness Verification', () => {
    it('should drop duplicate event when event_id was already processed', async () => {
      const existing = createMockSnapshotDoc({
        source_event_id: 'evt-dup-idempotent',
        processed_event_ids: ['evt-dup-idempotent'],
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const dupEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-dup-idempotent',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T09:00:00Z',
        payload: { shop_id: mockShopId, name: 'Duplicated' },
      };

      const result = await service.handleShopEvent(dupEvent);

      expect(result.dropped).toBe(true);
      expect(result.reason).toBe('DUPLICATE');
      expect(mockShopRepo.casUpdate).not.toHaveBeenCalled();
      expect(mockShopRepo.createSnapshot).not.toHaveBeenCalled();
    });

    it('should drop versioned profile event if event.version <= existing.profile_version', async () => {
      const existing = createMockSnapshotDoc({ profile_version: BigInt(5) });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const staleEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-stale-ver',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T09:00:00Z',
        payload: {
          shop_id: mockShopId,
          name: 'Stale Shop Name',
          version: 5, // 5 <= 5
        },
      };

      const result = await service.handleShopEvent(staleEvent);

      expect(result.dropped).toBe(true);
      expect(result.reason).toBe('OUT_OF_ORDER');
      expect(mockShopRepo.casUpdate).not.toHaveBeenCalled();
      expect(mockShopRepo.createSnapshot).not.toHaveBeenCalled();
    });

    it('should drop KYC event only when older than existing.kyc_updated_at (independent of MongoDB updated_at)', async () => {
      const existing = createMockSnapshotDoc({
        kyc_updated_at: new Date('2026-09-26T10:00:00Z'),
        updated_at: new Date('2026-09-26T15:00:00Z'), // Bumped by product update
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      // Event at 11:00:00Z is NEWER than kyc_updated_at (10:00:00Z) but older than updated_at (15:00:00Z)
      const validKycEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-valid-1100',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-09-26T11:00:00Z',
        payload: { shop_id: mockShopId, kyc_case_id: 'case-11' },
      };

      const result = await service.handleShopEvent(validKycEvent);

      expect(result.success).toBe(true);
      expect(result.dropped).toBeFalsy();
      expect(mockShopRepo.casUpdate).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // R1 — FIX PROFILE OVERWRITE TESTS (Mục 2 & 6)
  // =========================================================================
  describe('R1 — Profile Overwrite Guard & Domain Boundaries', () => {
    it('1. shop.created đến trước shop.updated -> snapshot khởi tạo an toàn, sau đó shop.updated cập nhật profile', async () => {
      let storedSnapshot: ShopSnapshotDocument | null = null;
      mockShopRepo.findByShopId.mockImplementation(() => Promise.resolve(storedSnapshot));
      mockShopRepo.createSnapshot.mockImplementation((snap: Partial<ShopSnapshot>) => {
        storedSnapshot = {
          ...snap,
          _id: mockShopId,
          shop_id: mockShopId,
          _cas_version: 1,
        } as unknown as ShopSnapshotDocument;
        return Promise.resolve(storedSnapshot);
      });
      mockShopRepo.casUpdate.mockImplementation((filter, update: any) => {
        storedSnapshot = {
          ...storedSnapshot,
          ...update.$set,
          _id: mockShopId,
          shop_id: mockShopId,
          _cas_version: (filter._cas_version ?? 0) + 1,
        } as unknown as ShopSnapshotDocument;
        return Promise.resolve(storedSnapshot);
      });

      // Step 1: shop.created arrives first (without name and slug)
      const createdEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-r1-created-first',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:00:00Z',
        payload: { shop_id: mockShopId, status: 'DRAFT' },
      };

      const step1Result = await service.handleShopEvent(createdEvent);
      expect(step1Result.success).toBe(true);
      expect(storedSnapshot).toBeDefined();
      expect(storedSnapshot!.name).toBeNull();
      expect(storedSnapshot!.slug).toBeNull();
      expect(storedSnapshot!.is_profile_complete).toBe(false);

      // Step 2: shop.updated arrives second with profile data
      const updatedEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-r1-updated-second',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:05:00Z',
        payload: {
          shop_id: mockShopId,
          name: 'First Class Store',
          slug: 'first-class-store',
          version: 1,
        },
      };

      const step2Result = await service.handleShopEvent(updatedEvent);
      expect(step2Result.success).toBe(true);
      expect(storedSnapshot!.name).toBe('First Class Store');
      expect(storedSnapshot!.slug).toBe('first-class-store');
      expect(storedSnapshot!.is_profile_complete).toBe(true);
      expect(storedSnapshot!._cas_version).toBe(2);
    });

    it('2. shop.created đến sau shop.updated (Out-of-order) -> KHÔNG xóa sạch name và slug', async () => {
      // Snapshot already populated by shop.updated
      const existing = createMockSnapshotDoc({
        name: 'Established Supermarket',
        slug: 'established-supermarket',
        is_profile_complete: true,
        profile_version: BigInt(3),
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.APPROVED,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      // Out-of-order late arrival: shop.created without name and slug
      const lateCreatedEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-r1-late-created',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T08:00:00Z', // older timestamp
        payload: {
          shop_id: mockShopId,
          owner_user_id: 'user-009',
          status: 'DRAFT',
        },
      };

      const result = await service.handleShopEvent(lateCreatedEvent);

      expect(result.success).toBe(true);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            name: 'Established Supermarket', // Preserved! NOT null!
            slug: 'established-supermarket', // Preserved! NOT null!
            is_profile_complete: true, // Preserved!
            shop_status: ShopStatus.ACTIVE, // Preserved! Not downgraded to DRAFT!
            kyc_status: KycStatus.APPROVED, // Preserved! Not downgraded to DRAFT!
          }),
        }),
        mockSession,
      );
    });

    it('3. shop.created replay sau khi Profile hoàn chỉnh -> bảo toàn name, slug, is_profile_complete', async () => {
      const completeDoc = createMockSnapshotDoc({
        name: 'Complete Brand Shop',
        slug: 'complete-brand-shop',
        is_profile_complete: true,
        _cas_version: 5,
      });
      mockShopRepo.findByShopId.mockResolvedValue(completeDoc);

      const replayCreatedEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-r1-replay-created',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T11:00:00Z',
        payload: {
          shop_id: mockShopId,
          status: 'DRAFT',
        },
      };

      const result = await service.handleShopEvent(replayCreatedEvent);

      expect(result.success).toBe(true);
      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.name).toBe('Complete Brand Shop');
      expect(updateQuery.$set.slug).toBe('complete-brand-shop');
      expect(updateQuery.$set.is_profile_complete).toBe(true);
    });

    it('4. Payload thiếu name/slug (undefined, null, whitespace) KHÔNG xóa dữ liệu hiện tại', async () => {
      const existing = createMockSnapshotDoc({
        name: 'Solid Brand',
        slug: 'solid-brand',
        is_profile_complete: true,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const emptyPayloadEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-r1-empty-fields',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T12:00:00Z',
        payload: {
          shop_id: mockShopId,
          name: '   ', // whitespace only
          slug: null, // explicit null in payload
        },
      };

      await service.handleShopEvent(emptyPayloadEvent);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.name).toBe('Solid Brand');
      expect(updateQuery.$set.slug).toBe('solid-brand');
      expect(updateQuery.$set.is_profile_complete).toBe(true);
    });

    it('5. Event không được làm thay đổi domain ngoài phạm vi của nó', async () => {
      const initialDoc = createMockSnapshotDoc({
        name: 'Domain Protected Shop',
        slug: 'domain-protected-shop',
        profile_version: BigInt(5),
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.APPROVED,
        kyc_case_id: 'case-initial',
      });
      mockShopRepo.findByShopId.mockResolvedValue(initialDoc);

      // (a) shop.status_changed must NOT alter profile or KYC domains
      const statusEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-status-change',
        event_type: EVENT_SHOP_STATUS_CHANGED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T13:00:00Z',
        payload: { shop_id: mockShopId, new_status: 'SUSPENDED' },
      };

      await service.handleShopEvent(statusEvent);

      const statusUpdate = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(statusUpdate.$set.shop_status).toBe(ShopStatus.SUSPENDED);
      expect(statusUpdate.$set.name).toBe('Domain Protected Shop');
      expect(statusUpdate.$set.profile_version).toBe(BigInt(5));
      expect(statusUpdate.$set.kyc_status).toBe(KycStatus.APPROVED);

      // (b) shop.kyc.approved must NOT alter profile or shop_status domains
      mockShopRepo.casUpdate.mockClear();
      const kycEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-action',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T13:30:00Z',
        payload: { shop_id: mockShopId, kyc_case_id: 'case-initial' },
      };

      await service.handleShopEvent(kycEvent);

      const kycUpdate = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(kycUpdate.$set.kyc_status).toBe(KycStatus.APPROVED);
      expect(kycUpdate.$set.name).toBe('Domain Protected Shop');
      expect(kycUpdate.$set.profile_version).toBe(BigInt(5));
      expect(kycUpdate.$set.shop_status).toBe(ShopStatus.ACTIVE);
    });
  });

  // =========================================================================
  // R2 — REAL CAS IMPLEMENTATION TESTS (Mục 3 & 6)
  // =========================================================================
  describe('R2 — Real CAS Concurrency & Optimistic Lock', () => {
    it('1. CAS update thành công: filter chứa shop_id và _cas_version, tăng _cas_version atomic', async () => {
      const existing = createMockSnapshotDoc({ _cas_version: 3 });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-cas-success',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T14:00:00Z',
        payload: { shop_id: mockShopId, name: 'Atomic Version Bump Shop', version: 4 },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 3 },
        expect.objectContaining({
          $set: expect.objectContaining({
            _cas_version: 4,
          }),
          $push: {
            processed_event_ids: {
              $each: ['evt-cas-success'],
              $slice: -20,
            },
          },
        }),
        mockSession,
      );
    });

    it('2. CAS conflict và fresh-read: khi _cas_version không khớp, retry đọc lại snapshot và re-evaluate', async () => {
      const initialDoc = createMockSnapshotDoc({
        _cas_version: 1,
        profile_version: BigInt(2),
      });

      const updatedByConcurrentWorkerDoc = createMockSnapshotDoc({
        _cas_version: 2, // version was bumped by another worker
        profile_version: BigInt(2),
        name: 'Concurrent Worker Modified Name',
      });

      // Attempt 1: reads initialDoc (_cas_version = 1). casUpdate returns null (CAS conflict).
      // Attempt 2: reads fresh updatedByConcurrentWorkerDoc (_cas_version = 2). casUpdate succeeds.
      let findCount = 0;
      mockShopRepo.findByShopId.mockImplementation(() => {
        findCount++;
        if (findCount === 1) return Promise.resolve(initialDoc);
        return Promise.resolve(updatedByConcurrentWorkerDoc);
      });

      let casUpdateCount = 0;
      mockShopRepo.casUpdate.mockImplementation(
        (filter: { shop_id: string; _cas_version?: number | null }) => {
          casUpdateCount++;
          if (casUpdateCount === 1) {
            // Version 1 is outdated in DB -> returns null
            return Promise.resolve(null);
          }
          // Attempt 2 succeeds with fresh _cas_version = 2
          return Promise.resolve({
            ...updatedByConcurrentWorkerDoc,
            _cas_version: (filter._cas_version ?? 0) + 1,
          } as unknown as ShopSnapshotDocument);
        },
      );

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-cas-conflict-retry',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T14:10:00Z',
        payload: { shop_id: mockShopId, name: 'Fresh Name After Retry', version: 3 },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(casUpdateCount).toBe(2);
      expect(findCount).toBe(2);
      // Attempt 1 checked _cas_version: 1
      expect(mockShopRepo.casUpdate).toHaveBeenNthCalledWith(
        1,
        { shop_id: mockShopId, _cas_version: 1 },
        expect.any(Object),
        mockSession,
      );
      // Attempt 2 checked _cas_version: 2
      expect(mockShopRepo.casUpdate).toHaveBeenNthCalledWith(
        2,
        { shop_id: mockShopId, _cas_version: 2 },
        expect.any(Object),
        mockSession,
      );
    });

    it('3. Fresh-read phải nằm trong transaction session', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-session-check',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T14:20:00Z',
        payload: { shop_id: mockShopId, status: 'DRAFT' },
      };

      await service.handleShopEvent(event);

      // Verify findByShopId was executed WITH mockSession
      expect(mockShopRepo.findByShopId).toHaveBeenCalledWith(mockShopId, mockSession);
    });

    it('4. CAS retry đạt giới hạn (MAX_CAS_RETRIES = 3) -> ném lỗi, không tạo vòng lặp vô hạn', async () => {
      const doc = createMockSnapshotDoc({ _cas_version: 1 });
      mockShopRepo.findByShopId.mockResolvedValue(doc);
      // Always returns null (simulating persistent contention)
      mockShopRepo.casUpdate.mockResolvedValue(null);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-cas-limit',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T14:30:00Z',
        payload: { shop_id: mockShopId, name: 'Never Succeeds', version: 5 },
      };

      await expect(service.handleShopEvent(event)).rejects.toThrow(
        /CAS version mismatch for shop/i,
      );

      // Exactly 3 attempts made
      expect(mockShopRepo.casUpdate).toHaveBeenCalledTimes(3);
      expect(mockShopRepo.findByShopId).toHaveBeenCalledTimes(3);
    });
  });

  // =========================================================================
  // R3 — HANDLE CONCURRENT INSERT (E11000) TESTS (Mục 4 & 6)
  // =========================================================================
  describe('R3 — Concurrent Insert (E11000) Race Condition Handling', () => {
    it('1. Concurrent insert dẫn đến E11000 -> bắt lỗi chính xác và retry bằng transaction mới', async () => {
      // Worker 2 attempts to createSnapshot because findByShopId was null at first.
      // But concurrent Worker 1 committed first, so createSnapshot throws E11000.
      const mongoE11000Error = Object.assign(
        new Error(
          'E11000 duplicate key error collection: shop_snapshots index: idx_shop_snapshots_shop_id_unique dup key: { shop_id: "01912f30-7a1b-7c12-9c55-8b1c34a6d920" }',
        ),
        {
          code: 11000,
          keyPattern: { shop_id: 1 },
          keyValue: { shop_id: mockShopId },
        },
      );

      let attempts = 0;
      mockShopRepo.findByShopId.mockImplementation(() => {
        attempts++;
        if (attempts === 1) {
          return Promise.resolve(null); // First read: sees nothing yet
        }
        // Second read in new transaction: sees Worker 1's inserted document
        return Promise.resolve(
          createMockSnapshotDoc({
            _cas_version: 1,
            profile_version: BigInt(1),
            shop_status: ShopStatus.DRAFT,
            kyc_status: KycStatus.DRAFT,
          }),
        );
      });

      mockShopRepo.createSnapshot.mockRejectedValueOnce(mongoE11000Error);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-r3-e11000-race',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T15:00:00Z',
        payload: {
          shop_id: mockShopId,
          name: 'Saved On Second Attempt',
          version: 2,
        },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      // Attempt 1: createSnapshot was called and threw E11000
      expect(mockShopRepo.createSnapshot).toHaveBeenCalledTimes(1);
      // Attempt 2: switched to casUpdate with version 1
      expect(mockShopRepo.casUpdate).toHaveBeenCalledTimes(1);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            name: 'Saved On Second Attempt',
            _cas_version: 2,
          }),
        }),
        mockSession,
      );
    });

    it('2. Retry E11000 đạt giới hạn (MAX_CAS_RETRIES = 3) -> ném lỗi E11000 ra ngoài', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);
      const e11000Error = Object.assign(new Error('E11000 duplicate key error'), {
        code: 11000,
        keyPattern: { shop_id: 1 },
      });
      mockShopRepo.createSnapshot.mockRejectedValue(e11000Error);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-e11000-fail',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T15:10:00Z',
        payload: { shop_id: mockShopId },
      };

      await expect(service.handleShopEvent(event)).rejects.toThrow('E11000 duplicate key error');
      expect(mockShopRepo.createSnapshot).toHaveBeenCalledTimes(3);
    });

    it('3. Lỗi database không phải CAS conflict và không phải E11000 shop_id -> KHÔNG retry, ném ra ngay lập tức', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);
      const castError = new Error('Cast to ObjectId failed for value "invalid-id"');

      mockShopRepo.createSnapshot.mockRejectedValueOnce(castError);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-unrecoverable-db-error',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T15:20:00Z',
        payload: { shop_id: mockShopId },
      };

      await expect(service.handleShopEvent(event)).rejects.toThrow(
        'Cast to ObjectId failed for value "invalid-id"',
      );

      // Must NOT retry
      expect(mockShopRepo.createSnapshot).toHaveBeenCalledTimes(1);
      expect(mockShopRepo.findByShopId).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // Phase 2.2.1 — 7 Verification Criteria
  // =========================================================================
  describe('Phase 2.2.1 — 7 Verification Criteria', () => {
    it('1. Shop mới không có tên -> name is null, is_profile_complete is false', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'c1-shop-created',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          owner_user_id: 'user-001',
          status: 'DRAFT',
        },
      };

      const result = await service.handleShopEvent(event);
      expect(result.success).toBe(true);

      const saved = mockShopRepo.createSnapshot.mock.calls[0][0];
      expect(saved.name).toBeNull();
      expect(saved.is_profile_complete).toBe(false);
    });

    it('2. Shop mới có trạng thái DRAFT -> shop_status is DRAFT, kyc_status is DRAFT', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'c2-shop-draft',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          status: 'DRAFT',
        },
      };

      await service.handleShopEvent(event);

      const saved = mockShopRepo.createSnapshot.mock.calls[0][0];
      expect(saved.shop_status).toBe(ShopStatus.DRAFT);
      expect(saved.kyc_status).toBe(KycStatus.DRAFT);
    });

    it('3. KYC event không làm thay đổi profile version', async () => {
      const existing = createMockSnapshotDoc({
        profile_version: BigInt(10),
        kyc_case_id: 'case-c3',
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'c3-kyc-no-profile-ver',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-c3',
        },
      };

      await service.handleShopEvent(event);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.profile_version).toBe(BigInt(10));
    });

    it('4. KYC event không làm thay đổi shop status', async () => {
      const existing = createMockSnapshotDoc({
        shop_status: ShopStatus.DRAFT,
        kyc_case_id: 'case-c4',
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'c4-kyc-no-status-change',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-c4',
        },
      };

      await service.handleShopEvent(event);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.shop_status).toBe(ShopStatus.DRAFT);
    });

    it('5. Shop.updated cập nhật profile version', async () => {
      const existing = createMockSnapshotDoc({
        profile_version: BigInt(2),
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'c5-shop-updated-ver',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          version: 5,
          name: 'Updated Version 5',
        },
      };

      await service.handleShopEvent(event);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.profile_version).toBe(BigInt(5));
      expect(updateQuery.$set.profile_updated_at).toBeDefined();
    });

    it('6. Không sinh placeholder khi tạo shop hoặc nhận unversioned event', async () => {
      mockShopRepo.findByShopId.mockResolvedValue(null);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'c6-no-placeholder',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:00:00Z',
        payload: {
          shop_id: mockShopId,
        },
      };

      await service.handleShopEvent(event);

      const saved = mockShopRepo.createSnapshot.mock.calls[0][0];
      expect(saved.name).toBeNull();
      expect(saved.slug).toBeNull();
    });

    it('7. Document cũ có thể đọc được và các domain trường nhận giá trị an toàn', async () => {
      // Simulates loading an existing document created under the legacy schema
      const legacyDoc = createMockSnapshotDoc({
        name: 'Legacy Shop',
        slug: 'legacy-shop',
        profile_version: null,
        profile_updated_at: null,
        source_version: BigInt(1),
        source_event_id: 'legacy-evt',
        is_profile_complete: true,
        _cas_version: 1,
      });

      mockShopRepo.findByShopId.mockResolvedValue(legacyDoc);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'c7-update-legacy',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-25T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          version: 2,
          name: 'Modernized Shop',
        },
      };

      const result = await service.handleShopEvent(event);
      expect(result.success).toBe(true);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.name).toBe('Modernized Shop');
      expect(updateQuery.$set.profile_version).toBe(BigInt(2));
      expect(updateQuery.$set.source_version).toBe(BigInt(2));
    });
  });

  // =========================================================================
  // PHASE 2.2.2 — KYC PROJECTION, ORDERING & CONFLICT GUARD (Task 2.2.2.5)
  // =========================================================================
  describe('Phase 2.2.2 — KYC Projection, Ordering & Conflict Guard (Task 2.2.2.5)', () => {
    it('1. KYC event không làm thay đổi Profile version', async () => {
      const existing = createMockSnapshotDoc({
        profile_version: BigInt(9),
        profile_event_id: 'evt-profile-009',
        profile_updated_at: new Date('2026-11-20T10:00:00Z'),
        name: 'Brand Name',
        slug: 'brand-name',
        is_profile_complete: true,
        kyc_status: KycStatus.PENDING,
        kyc_case_id: 'case-100',
        kyc_updated_at: new Date('2026-11-20T10:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const kycEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-test-1',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-100',
          approved_at: '2026-11-26T10:00:00Z',
        },
      };

      const result = await service.handleShopEvent(kycEvent);
      expect(result.success).toBe(true);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.profile_version).toBe(BigInt(9));
      expect(updateQuery.$set.profile_event_id).toBe('evt-profile-009');
      expect(updateQuery.$set.profile_updated_at).toEqual(new Date('2026-11-20T10:00:00Z'));
      expect(updateQuery.$set.name).toBe('Brand Name');
      expect(updateQuery.$set.slug).toBe('brand-name');
      expect(updateQuery.$set.is_profile_complete).toBe(true);
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.APPROVED);
    });

    it('2. KYC event không làm thay đổi Shop Status version / domain', async () => {
      const existing = createMockSnapshotDoc({
        shop_status: ShopStatus.DRAFT,
        status_event_id: 'evt-status-init',
        status_changed_at: new Date('2026-11-20T10:00:00Z'),
        kyc_status: KycStatus.DRAFT,
        kyc_case_id: null,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const kycEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-test-2',
        event_type: EVENT_SHOP_KYC_SUBMITTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-200',
          document_types: ['BUSINESS_REGISTRATION'],
          expires_at: '2026-12-26T10:00:00Z',
        },
      };

      const result = await service.handleShopEvent(kycEvent);
      expect(result.success).toBe(true);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.shop_status).toBe(ShopStatus.DRAFT);
      expect(updateQuery.$set.status_event_id).toBe('evt-status-init');
      expect(updateQuery.$set.status_changed_at).toEqual(new Date('2026-11-20T10:00:00Z'));
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.PENDING);
    });

    it('3. KYC event không tự tăng source_version', async () => {
      const existing = createMockSnapshotDoc({
        source_version: BigInt(4),
        profile_version: BigInt(4),
        kyc_status: KycStatus.PENDING,
        kyc_case_id: 'case-300',
        kyc_updated_at: new Date('2026-11-20T10:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const kycEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-test-3',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-300',
          approved_at: '2026-11-26T10:00:00Z',
        },
      };

      const result = await service.handleShopEvent(kycEvent);
      expect(result.success).toBe(true);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.source_version).toBe(BigInt(4)); // NOT 5n
      expect(updateQuery.$set.profile_version).toBe(BigInt(4));
    });

    it('4. Event trùng không xử lý lần hai (Idempotent)', async () => {
      // 4a: Event ID already in processed_event_ids
      const existingWithProcessed = createMockSnapshotDoc({
        processed_event_ids: ['evt-kyc-dup-1', 'evt-prev'],
        kyc_status: KycStatus.PENDING,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existingWithProcessed);

      const dupEvent1: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-dup-1',
        event_type: EVENT_SHOP_KYC_SUBMITTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T10:00:00Z',
        payload: { shop_id: mockShopId, kyc_case_id: 'case-400' },
      };

      const result1 = await service.handleShopEvent(dupEvent1);
      expect(result1.success).toBe(true);
      expect(result1.dropped).toBe(true);
      expect(result1.reason).toBe('DUPLICATE');
      expect(mockShopRepo.casUpdate).not.toHaveBeenCalled();

      // 4b: Same case, exact same timestamp, same target status
      const existingWithState = createMockSnapshotDoc({
        kyc_case_id: 'case-400',
        kyc_status: KycStatus.APPROVED,
        kyc_updated_at: new Date('2026-11-26T10:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(existingWithState);

      const dupEvent2: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-dup-2',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T10:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-400',
          approved_at: '2026-11-26T10:00:00Z',
        },
      };

      const result2 = await service.handleShopEvent(dupEvent2);
      expect(result2.success).toBe(true);
      expect(result2.dropped).toBe(true);
      expect(result2.reason).toBe('DUPLICATE');
      expect(mockShopRepo.casUpdate).not.toHaveBeenCalled();
    });

    it('5. Event cũ không ghi đè trạng thái mới', async () => {
      // 5a: Stale event for same case (older timestamp)
      const existing = createMockSnapshotDoc({
        kyc_case_id: 'case-500',
        kyc_status: KycStatus.APPROVED,
        kyc_updated_at: new Date('2026-11-26T15:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const staleEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-stale-5',
        event_type: EVENT_SHOP_KYC_SUBMITTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T14:00:00Z', // 1 hour earlier
        payload: { shop_id: mockShopId, kyc_case_id: 'case-500' },
      };

      const result = await service.handleShopEvent(staleEvent);
      expect(result.success).toBe(true);
      expect(result.dropped).toBe(true);
      expect(result.reason).toBe('STALE');
      expect(mockShopRepo.casUpdate).not.toHaveBeenCalled();

      // 5b: Terminal state protection: non-terminal event cannot reopen terminal APPROVED case
      const nonTerminalReopenEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-kyc-reopen',
        event_type: EVENT_SHOP_KYC_SUBMITTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T16:00:00Z', // Later timestamp
        payload: { shop_id: mockShopId, kyc_case_id: 'case-500' },
      };

      const resultReopen = await service.handleShopEvent(nonTerminalReopenEvent);
      expect(resultReopen.success).toBe(true);
      expect(resultReopen.dropped).toBe(true);
      expect(resultReopen.reason).toBe('STALE_TERMINAL_PROTECTION');
      expect(mockShopRepo.casUpdate).not.toHaveBeenCalled();
    });

    it('6. Không dùng kyc_updated_at hoặc UUIDv7 để khẳng định thứ tự giữa 2 case khác nhau -> Đánh dấu conflict an toàn', async () => {
      const existing = createMockSnapshotDoc({
        kyc_case_id: 'case-new-002',
        kyc_status: KycStatus.PENDING,
        kyc_updated_at: new Date('2026-11-26T16:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const olderCaseEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-older-case',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T14:00:00Z', // Different timestamp
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-old-001',
          approved_at: '2026-11-26T14:00:00Z',
        },
      };

      const result = await service.handleShopEvent(olderCaseEvent);
      expect(result.success).toBe(true);
      expect(result.dropped).toBeFalsy();
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            kyc_conflict: true,
            kyc_conflict_reason: expect.stringContaining('Different KYC cases detected'),
            kyc_status: KycStatus.PENDING, // Golden invariant: cannot become APPROVED
          }),
        }),
        mockSession,
      );
    });

    it('7. Timestamp bằng nhau hoặc khác nhau giữa các case phải được xử lý conflict an toàn', async () => {
      // 7a: Different cases detected -> conflict
      const existingAlpha = createMockSnapshotDoc({
        kyc_case_id: 'case-alpha',
        kyc_status: KycStatus.PENDING,
        kyc_updated_at: new Date('2026-11-26T12:00:00Z'),
        kyc_conflict: false,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existingAlpha);

      const tieDifferentCaseEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-tie-case-beta',
        event_type: EVENT_SHOP_KYC_SUBMITTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T12:00:00Z', // Exactly same millisecond
        payload: { shop_id: mockShopId, kyc_case_id: 'case-beta' },
      };

      const resultDiff = await service.handleShopEvent(tieDifferentCaseEvent);
      expect(resultDiff.success).toBe(true);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            kyc_conflict: true,
            kyc_conflict_reason: expect.stringContaining('Different KYC cases detected'),
          }),
        }),
        mockSession,
      );

      // 7b: Timestamp tie on same case with conflicting status
      mockShopRepo.casUpdate.mockClear();
      const existingGamma = createMockSnapshotDoc({
        kyc_case_id: 'case-gamma',
        kyc_status: KycStatus.PENDING,
        kyc_updated_at: new Date('2026-11-26T12:00:00Z'),
        kyc_conflict: false,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existingGamma);

      const tieConflictingStatusEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-tie-status-gamma',
        event_type: EVENT_SHOP_KYC_REJECTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T12:00:00Z', // Same millisecond
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-gamma',
          reason: 'Unclear document',
        },
      };

      const resultSame = await service.handleShopEvent(tieConflictingStatusEvent);
      expect(resultSame.success).toBe(true);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        expect.objectContaining({
          $set: expect.objectContaining({
            kyc_conflict: true,
            kyc_conflict_reason: expect.stringContaining(
              'Timestamp tie with conflicting status: current PENDING vs incoming REJECTED for case case-gamma',
            ),
          }),
        }),
        mockSession,
      );
    });

    it('8. Conflict không thể dẫn đến trạng thái được xem là APPROVED (Fail-Closed)', async () => {
      // 8a: Timestamp tie where incoming event claims APPROVED
      const existingPending = createMockSnapshotDoc({
        kyc_case_id: 'case-tie-8',
        kyc_status: KycStatus.PENDING,
        kyc_updated_at: new Date('2026-11-26T12:00:00Z'),
        kyc_conflict: false,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existingPending);

      const tieApprovedEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-tie-approved',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T12:00:00Z', // Same millisecond
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-tie-8',
          approved_at: '2026-11-26T12:00:00Z',
        },
      };

      await service.handleShopEvent(tieApprovedEvent);

      const updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.kyc_conflict).toBe(true);
      expect(updateQuery.$set.kyc_status).not.toBe(KycStatus.APPROVED);
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.PENDING);

      // 8b: Existing snapshot already marked as kyc_conflict=true cannot be approved by subsequent event
      mockShopRepo.casUpdate.mockClear();
      const existingInConflict = createMockSnapshotDoc({
        kyc_case_id: 'case-conflicted',
        kyc_status: KycStatus.PENDING,
        kyc_updated_at: new Date('2026-11-26T12:00:00Z'),
        kyc_conflict: true,
        kyc_conflict_reason: 'Unresolved previous conflict',
      });
      mockShopRepo.findByShopId.mockResolvedValue(existingInConflict);

      const subsequentApprovedEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-subsequent-approved',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T13:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-conflicted',
          approved_at: '2026-11-26T13:00:00Z',
        },
      };

      await service.handleShopEvent(subsequentApprovedEvent);

      const updateQueryConflict = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQueryConflict.$set.kyc_conflict).toBe(true);
      expect(updateQueryConflict.$set.kyc_status).not.toBe(KycStatus.APPROVED);
      expect(updateQueryConflict.$set.kyc_status).toBe(KycStatus.PENDING);

      // 8c: Non-approved event attempting to downgrade an already APPROVED shop marks conflict
      mockShopRepo.casUpdate.mockClear();
      const existingApproved = createMockSnapshotDoc({
        kyc_case_id: 'case-auth-01',
        kyc_status: KycStatus.APPROVED,
        kyc_updated_at: new Date('2026-11-26T12:00:00Z'),
        kyc_conflict: false,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existingApproved);

      const unverifiedDowngradeEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-unverified-downgrade',
        event_type: EVENT_SHOP_KYC_REJECTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T14:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-auth-01',
          reason: 'Manual rejection without reconciliation',
        },
      };

      await service.handleShopEvent(unverifiedDowngradeEvent);

      const updateQueryDowngrade = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQueryDowngrade.$set.kyc_conflict).toBe(true);
      expect(updateQueryDowngrade.$set.kyc_status).not.toBe(KycStatus.APPROVED);
      expect(updateQueryDowngrade.$set.kyc_status).toBe(KycStatus.PENDING);
    });

    it('9. Các event KYC hợp lệ vẫn cập nhật đúng trạng thái (Happy Path State Progression)', async () => {
      // Step 1: Initial state DRAFT -> shop.kyc.submitted (case-happy-1)
      const draftDoc = createMockSnapshotDoc({
        kyc_status: KycStatus.DRAFT,
        kyc_case_id: null,
        kyc_updated_at: null,
      });
      mockShopRepo.findByShopId.mockResolvedValue(draftDoc);

      const submitEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-happy-1-submit',
        event_type: EVENT_SHOP_KYC_SUBMITTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T10:00:00Z',
        payload: { shop_id: mockShopId, kyc_case_id: 'case-happy-1' },
      };

      await service.handleShopEvent(submitEvent);
      let updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.PENDING);
      expect(updateQuery.$set.kyc_case_id).toBe('case-happy-1');
      expect(updateQuery.$set.kyc_conflict).toBe(false);

      // Step 2: PENDING -> shop.kyc.needs_info (case-happy-1)
      mockShopRepo.casUpdate.mockClear();
      const pendingDoc = createMockSnapshotDoc({
        kyc_status: KycStatus.PENDING,
        kyc_case_id: 'case-happy-1',
        kyc_updated_at: new Date('2026-11-26T10:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(pendingDoc);

      const needsInfoEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-happy-2-needs-info',
        event_type: EVENT_SHOP_KYC_NEEDS_INFO,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T11:00:00Z',
        payload: { shop_id: mockShopId, kyc_case_id: 'case-happy-1', reason: 'Missing tax ID' },
      };

      await service.handleShopEvent(needsInfoEvent);
      updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.NEEDS_INFO);
      expect(updateQuery.$set.kyc_conflict).toBe(false);

      // Step 3: NEEDS_INFO -> shop.kyc.submitted (re-submission)
      mockShopRepo.casUpdate.mockClear();
      const needsInfoDoc = createMockSnapshotDoc({
        kyc_status: KycStatus.NEEDS_INFO,
        kyc_case_id: 'case-happy-1',
        kyc_updated_at: new Date('2026-11-26T11:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(needsInfoDoc);

      const reSubmitEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-happy-3-resubmit',
        event_type: EVENT_SHOP_KYC_SUBMITTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T12:00:00Z',
        payload: { shop_id: mockShopId, kyc_case_id: 'case-happy-1' },
      };

      await service.handleShopEvent(reSubmitEvent);
      updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.PENDING);
      expect(updateQuery.$set.kyc_conflict).toBe(false);

      // Step 4: PENDING -> shop.kyc.approved
      mockShopRepo.casUpdate.mockClear();
      const resubmittedDoc = createMockSnapshotDoc({
        kyc_status: KycStatus.PENDING,
        kyc_case_id: 'case-happy-1',
        kyc_updated_at: new Date('2026-11-26T12:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(resubmittedDoc);

      const approvedEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-happy-4-approved',
        event_type: EVENT_SHOP_KYC_APPROVED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T13:00:00Z',
        payload: {
          shop_id: mockShopId,
          kyc_case_id: 'case-happy-1',
          approved_at: '2026-11-26T13:00:00Z',
        },
      };

      await service.handleShopEvent(approvedEvent);
      updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.APPROVED);
      expect(updateQuery.$set.kyc_case_id).toBe('case-happy-1');
      expect(updateQuery.$set.kyc_conflict).toBe(false);

      // Step 5: New KYC case after a previous REJECTED case
      mockShopRepo.casUpdate.mockClear();
      const rejectedDoc = createMockSnapshotDoc({
        kyc_status: KycStatus.REJECTED,
        kyc_case_id: 'case-old-rejected',
        kyc_updated_at: new Date('2026-11-26T13:00:00Z'),
      });
      mockShopRepo.findByShopId.mockResolvedValue(rejectedDoc);

      const newCaseSubmitEvent: KafkaEventEnvelope<any> = {
        event_id: 'evt-happy-5-newcase-submit',
        event_type: EVENT_SHOP_KYC_SUBMITTED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T14:00:00Z',
        payload: { shop_id: mockShopId, kyc_case_id: 'case-new-valid-2' },
      };

      await service.handleShopEvent(newCaseSubmitEvent);
      updateQuery = mockShopRepo.casUpdate.mock.calls[0][1] as any;
      expect(updateQuery.$set.kyc_status).toBe(KycStatus.REJECTED);
      expect(updateQuery.$set.kyc_conflict).toBe(true);
      expect(updateQuery.$set.kyc_conflict_reason).toContain('Different KYC cases detected');
    });
  });

  // =========================================================================
  // PHASE 2.2.3 — TRANSACTION VÀ CONCURRENCY (10 Verification Criteria)
  // =========================================================================
  describe('Phase 2.2.3 — Transaction và Concurrency (10 Verification Criteria)', () => {
    // 1. CAS thành công
    it('1. CAS thành công: filter chứa shop_id và _cas_version, tăng _cas_version atomic và trả kết quả thành công', async () => {
      const existing = createMockSnapshotDoc({ _cas_version: 2 });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-223-cas-success',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:00:00Z',
        payload: { shop_id: mockShopId, name: 'CAS Success Shop', version: 3 },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 2 },
        expect.objectContaining({
          $set: expect.objectContaining({
            name: 'CAS Success Shop',
            _cas_version: 3,
          }),
          $push: {
            processed_event_ids: {
              $each: ['evt-223-cas-success'],
              $slice: -20,
            },
          },
        }),
        mockSession,
      );
    });

    // 2. CAS thất bại và retry với fresh read
    it('2. CAS thất bại và retry với fresh read: đọc lại snapshot mới và tính toán lại event', async () => {
      const staleDoc = createMockSnapshotDoc({
        _cas_version: 1,
        name: 'Initial Name',
        profile_version: BigInt(2),
      });

      const concurrentUpdatedDoc = createMockSnapshotDoc({
        _cas_version: 2,
        name: 'Updated Concurrently By Worker A',
        profile_version: BigInt(2),
      });

      let readCount = 0;
      mockShopRepo.findByShopId.mockImplementation(() => {
        readCount++;
        return Promise.resolve(readCount === 1 ? staleDoc : concurrentUpdatedDoc);
      });

      let casCount = 0;
      mockShopRepo.casUpdate.mockImplementation(
        (filter: { shop_id: string; _cas_version?: number | null }) => {
          casCount++;
          if (casCount === 1) {
            // Attempt 1: CAS version 1 is outdated in DB -> returns null
            return Promise.resolve(null);
          }
          return Promise.resolve({
            ...concurrentUpdatedDoc,
            _cas_version: (filter._cas_version ?? 1) + 1,
          } as unknown as ShopSnapshotDocument);
        },
      );

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-223-cas-fail-retry',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:05:00Z',
        payload: { shop_id: mockShopId, name: 'Fresh Name Worker B', version: 3 },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(readCount).toBe(2);
      expect(casCount).toBe(2);
      // Attempt 1 checked stale _cas_version 1
      expect(mockShopRepo.casUpdate).toHaveBeenNthCalledWith(
        1,
        { shop_id: mockShopId, _cas_version: 1 },
        expect.any(Object),
        mockSession,
      );
      // Attempt 2 checked fresh _cas_version 2
      expect(mockShopRepo.casUpdate).toHaveBeenNthCalledWith(
        2,
        { shop_id: mockShopId, _cas_version: 2 },
        expect.any(Object),
        mockSession,
      );
    });

    // 3. Hai event đồng thời cập nhật cùng một shop
    it('3. Hai event đồng thời cập nhật cùng một shop: xử lý đồng thời không ghi đè mất dữ liệu', async () => {
      // Simulate real concurrent storage
      let currentDbSnapshot = createMockSnapshotDoc({
        _cas_version: 1,
        name: 'Initial Concurrency Shop',
        profile_version: BigInt(1),
      });

      mockShopRepo.findByShopId.mockImplementation(() => {
        return Promise.resolve({ ...currentDbSnapshot } as ShopSnapshotDocument);
      });

      mockShopRepo.casUpdate.mockImplementation(
        (filter: { shop_id: string; _cas_version?: number | null }, update: any) => {
          if (currentDbSnapshot._cas_version !== filter._cas_version) {
            return Promise.resolve(null); // CAS mismatch
          }
          currentDbSnapshot = {
            ...currentDbSnapshot,
            ...update.$set,
            _cas_version: (currentDbSnapshot._cas_version ?? 1) + 1,
          } as unknown as ShopSnapshotDocument;
          return Promise.resolve({ ...currentDbSnapshot } as ShopSnapshotDocument);
        },
      );

      const eventA: KafkaEventEnvelope<any> = {
        event_id: 'evt-concurrent-A',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:10:00Z',
        payload: { shop_id: mockShopId, name: 'Updated by Event A', version: 2 },
      };

      const eventB: KafkaEventEnvelope<any> = {
        event_id: 'evt-concurrent-B',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:10:01Z',
        payload: { shop_id: mockShopId, name: 'Updated by Event B', version: 3 },
      };

      const [resA, resB] = await Promise.all([
        service.handleShopEvent(eventA),
        service.handleShopEvent(eventB),
      ]);

      expect(resA.success).toBe(true);
      expect(resB.success).toBe(true);
      expect(currentDbSnapshot._cas_version).toBe(3);
    });

    // 4. Hai transaction đồng thời tạo cùng shop_id
    it('4. Hai transaction đồng thời tạo cùng shop_id: transaction thứ 2 gặp E11000 retry bằng transaction mới và fresh read', async () => {
      let createdDoc: ShopSnapshotDocument | null = null;

      const duplicateKeyError = Object.assign(
        new Error(
          'E11000 duplicate key error collection: shop_snapshots index: idx_shop_snapshots_shop_id_unique dup key: { shop_id: "01912f30-7a1b-7c12-9c55-8b1c34a6d920" }',
        ),
        {
          code: 11000,
          keyPattern: { shop_id: 1 },
          keyValue: { shop_id: mockShopId },
        },
      );

      mockShopRepo.createSnapshot.mockImplementation((snap: Partial<ShopSnapshot>) => {
        if (createdDoc) {
          throw duplicateKeyError;
        }
        createdDoc = {
          ...snap,
          _id: mockShopId,
          shop_id: mockShopId,
          _cas_version: 1,
        } as unknown as ShopSnapshotDocument;
        return Promise.resolve(createdDoc);
      });

      const event1: KafkaEventEnvelope<any> = {
        event_id: 'evt-create-tx1',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:20:00Z',
        payload: { shop_id: mockShopId, status: 'DRAFT' },
      };

      const event2Replay: KafkaEventEnvelope<any> = {
        event_id: 'evt-create-tx2',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:20:00Z',
        payload: { shop_id: mockShopId, status: 'DRAFT' },
      };

      // Transaction 1 creates
      mockShopRepo.findByShopId.mockResolvedValueOnce(null);
      const res1 = await service.handleShopEvent(event1);
      expect(res1.success).toBe(true);

      // Transaction 2 initially sees null (simulating concurrent start before tx1 committed),
      // throws duplicateKeyError on createSnapshot, then in attempt 2 fresh-reads the doc created by tx1
      let tx2Reads = 0;
      mockShopRepo.findByShopId.mockImplementation(() => {
        tx2Reads++;
        if (tx2Reads === 1) return Promise.resolve(null);
        return Promise.resolve(createdDoc ? ({ ...createdDoc } as ShopSnapshotDocument) : null);
      });

      const res2 = await service.handleShopEvent(event2Replay);
      expect(res2.success).toBe(true);
      expect(tx2Reads).toBe(2);
    });

    // 5. E11000 đúng shop_id được retry
    it('5. E11000 đúng shop_id được retry: nhận diện keyPattern shop_id trên unique index idx_shop_snapshots_shop_id_unique', async () => {
      // 5a: keyPattern { shop_id: 1 }
      mockShopRepo.findByShopId
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(createMockSnapshotDoc({ _cas_version: 1 }));

      const shopIdError = Object.assign(
        new Error(
          'E11000 duplicate key error collection: mydb.shop_snapshots index: idx_shop_snapshots_shop_id_unique dup key: { shop_id: "01912f30-7a1b-7c12-9c55-8b1c34a6d920" }',
        ),
        {
          code: 11000,
          keyPattern: { shop_id: 1 },
          keyValue: { shop_id: mockShopId },
        },
      );
      mockShopRepo.createSnapshot.mockRejectedValueOnce(shopIdError);

      const eventA: KafkaEventEnvelope<any> = {
        event_id: 'evt-5a-e11000',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:30:00Z',
        payload: { shop_id: mockShopId, name: 'Retry After E11000' },
      };

      const resA = await service.handleShopEvent(eventA);
      expect(resA.success).toBe(true);
      expect(mockShopRepo.createSnapshot).toHaveBeenCalledTimes(1);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledTimes(1);
    });

    // 6. Duplicate key không liên quan không bị retry nhầm
    it('6. Duplicate key không liên quan không bị retry nhầm: duplicate _id và các index khác KHÔNG được retry', async () => {
      // 6a: Duplicate key trên _id (không mặc định keyPattern._id là trùng shop_id) -> ném lỗi ngay
      mockShopRepo.findByShopId.mockResolvedValue(null);

      const duplicateIdError = Object.assign(
        new Error(
          'E11000 duplicate key error collection: shop_snapshots index: _id_ dup key: { _id: "01912f30-7a1b-7c12-9c55-8b1c34a6d920" }',
        ),
        {
          code: 11000,
          keyPattern: { _id: 1 },
          keyValue: { _id: mockShopId },
        },
      );
      mockShopRepo.createSnapshot.mockRejectedValueOnce(duplicateIdError);

      const eventIdDuplicate: KafkaEventEnvelope<any> = {
        event_id: 'evt-6a-duplicate-id',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:40:00Z',
        payload: { shop_id: mockShopId },
      };

      await expect(service.handleShopEvent(eventIdDuplicate)).rejects.toThrow(
        'E11000 duplicate key error collection: shop_snapshots index: _id_',
      );
      expect(mockShopRepo.createSnapshot).toHaveBeenCalledTimes(1);
      expect(mockShopRepo.findByShopId).toHaveBeenCalledTimes(1);

      // 6b: Duplicate key trên index khác (sku hoặc collection outbox_events) -> ném lỗi ngay
      mockShopRepo.createSnapshot.mockClear();
      mockShopRepo.findByShopId.mockClear();
      mockShopRepo.findByShopId.mockResolvedValue(null);

      const unrelatedDuplicateError = Object.assign(
        new Error(
          'E11000 duplicate key error collection: products index: idx_sku dup key: { sku: "SKU-999" }',
        ),
        {
          code: 11000,
          keyPattern: { sku: 1 },
          keyValue: { sku: 'SKU-999' },
        },
      );
      mockShopRepo.createSnapshot.mockRejectedValueOnce(unrelatedDuplicateError);

      const eventSkuDuplicate: KafkaEventEnvelope<any> = {
        event_id: 'evt-6b-unrelated-sku',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:41:00Z',
        payload: { shop_id: mockShopId },
      };

      await expect(service.handleShopEvent(eventSkuDuplicate)).rejects.toThrow(
        'E11000 duplicate key error collection: products index: idx_sku',
      );
      expect(mockShopRepo.createSnapshot).toHaveBeenCalledTimes(1);
      expect(mockShopRepo.findByShopId).toHaveBeenCalledTimes(1);
    });

    // 7. Transaction abort không để lại Search Outbox
    it('7. Transaction abort không để lại Search Outbox: khi CAS hoặc DB update thất bại thì không có outbox event', async () => {
      const existing = createMockSnapshotDoc({
        _cas_version: 1,
        name: 'Old Name',
        slug: 'old-slug',
        is_profile_complete: true,
      });
      mockShopRepo.findByShopId.mockResolvedValue(existing);

      // casUpdate fails permanently (returns null)
      mockShopRepo.casUpdate.mockResolvedValue(null);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-7-abort-no-outbox',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T15:50:00Z',
        payload: { shop_id: mockShopId, name: 'New Name That Fails CAS', version: 5 },
      };

      await expect(service.handleShopEvent(event)).rejects.toThrow(/CAS version mismatch/i);

      // Outbox event must NEVER be emitted
      expect(mockOutboxRepo.saveEvent).not.toHaveBeenCalled();
    });

    // 8. Commit thất bại không báo thành công
    it('8. Commit thất bại không báo thành công: khi transactionRunner ném lỗi commit, service phải ném lỗi ra ngoài', async () => {
      mockTransactionRunner.execute.mockRejectedValueOnce(
        new Error('Transaction commit failed: UnknownTransactionCommitResult'),
      );

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-8-commit-fail',
        event_type: EVENT_SHOP_CREATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T16:00:00Z',
        payload: { shop_id: mockShopId },
      };

      await expect(service.handleShopEvent(event)).rejects.toThrow(
        'Transaction commit failed: UnknownTransactionCommitResult',
      );
    });

    // 9. Legacy document thiếu _cas_version
    it('9. Legacy document thiếu _cas_version: không mặc định giá trị sai trong code, dùng query an toàn và thiết lập version 1', async () => {
      // Simulates legacy document in DB that lacks _cas_version and profile_version
      const legacyDoc = createMockSnapshotDoc({
        _cas_version: undefined,
        profile_version: null,
        source_version: null,
        name: 'Legacy Unversioned Shop',
        slug: 'legacy-unversioned-shop',
      });
      delete (legacyDoc as any)._cas_version;

      mockShopRepo.findByShopId.mockResolvedValue(legacyDoc);

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-9-legacy-doc',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T16:10:00Z',
        payload: { shop_id: mockShopId, name: 'Modernized Store', version: 2 },
      };

      const result = await service.handleShopEvent(event);

      expect(result.success).toBe(true);
      expect(mockShopRepo.casUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: null },
        expect.objectContaining({
          $set: expect.objectContaining({
            name: 'Modernized Store',
            _cas_version: 1,
          }),
        }),
        mockSession,
      );
    });

    // 10. Hết số lần retry phải trả lỗi rõ ràng
    it('10. Hết số lần retry phải trả lỗi rõ ràng: không âm thầm nuốt lỗi, ném lỗi ra ngoài', async () => {
      const existing = createMockSnapshotDoc({ _cas_version: 1 });
      mockShopRepo.findByShopId.mockResolvedValue(existing);
      mockShopRepo.casUpdate.mockResolvedValue(null); // Contention persists

      const event: KafkaEventEnvelope<any> = {
        event_id: 'evt-10-retry-exhausted',
        event_type: EVENT_SHOP_UPDATED,
        aggregate_type: 'SHOP',
        aggregate_id: mockShopId,
        occurred_at: '2026-11-26T16:20:00Z',
        payload: { shop_id: mockShopId, name: 'Exhaust Retries' },
      };

      await expect(service.handleShopEvent(event)).rejects.toThrow(
        /CAS version mismatch for shop 01912f30-7a1b-7c12-9c55-8b1c34a6d920 version 1/,
      );

      expect(mockShopRepo.findByShopId).toHaveBeenCalledTimes(
        ShopProjectionService.MAX_CAS_RETRIES,
      );
      expect(mockShopRepo.casUpdate).toHaveBeenCalledTimes(ShopProjectionService.MAX_CAS_RETRIES);
    });
  });
});
