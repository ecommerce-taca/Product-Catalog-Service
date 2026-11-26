import { Inject, Injectable, Logger } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  KycStatus,
  ShopSnapshot,
  ShopSnapshotDocument,
  ShopStatus,
} from '../../database/schemas/shop-snapshot.schema';
import {
  CasConflictException,
  SHOP_SNAPSHOT_REPOSITORY_PORT,
  ShopSnapshotRepositoryPort,
} from '../repositories/shop-snapshot.repository.interface';
import { OutboxRepositoryPort } from '../../outbox/repositories/outbox.repository.interface';
import { AggregateType, OutboxEvent } from '../../database/schemas/outbox-event.schema';
import { KafkaEventEnvelope } from '../../integrations/kafka/kafka-event.interface';
import { ClientSession } from 'mongoose';
import { TransactionRunner } from '../../database/transaction.runner';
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
  TOPIC_CATALOG_EVENTS,
} from '../../integrations/kafka/kafka.constants';

export interface ShopEventPayload {
  shop_id?: string;
  name?: string;
  slug?: string;
  logo_url?: string | null;
  status?: string;
  old_status?: string;
  new_status?: string;
  version?: number | bigint;
  source_version?: number | bigint;
  kyc_status?: string;
  kyc_case_id?: string;
  approved_at?: string;
  changed_at?: string;
  updated_at?: string;
  /**
   * Auth-user `shop.updated` (contract đã triển khai): field đổi nằm lồng trong `snapshot`
   * (chỉ chứa field có trong `changed_fields`: `name`, `description`, `logo_object_key`).
   */
  snapshot?: { name?: string; description?: string; logo_object_key?: string };
  changed_fields?: string[];
  owner_user_id?: string;
  reason?: string;
  document_types?: string[];
  expires_at?: string;
  expired_documents?: string[];
}

export interface ProcessShopEventResult {
  success: boolean;
  dropped?: boolean;
  reason?:
    | 'OUT_OF_ORDER'
    | 'DUPLICATE'
    | 'STALE'
    | 'OLDER_KYC_CASE_IGNORED'
    | 'STALE_TERMINAL_PROTECTION'
    | string;
  snapshot?: ShopSnapshotDocument;
}

@Injectable()
export class ShopProjectionService {
  private readonly logger = new Logger(ShopProjectionService.name);
  public static readonly MAX_CAS_RETRIES = 3;

  constructor(
    @Inject(SHOP_SNAPSHOT_REPOSITORY_PORT)
    private readonly shopSnapshotRepository: ShopSnapshotRepositoryPort,
    private readonly outboxRepository: OutboxRepositoryPort,
    private readonly transactionRunner: TransactionRunner,
  ) {}

  async handleShopEvent(
    event: KafkaEventEnvelope<ShopEventPayload>,
  ): Promise<ProcessShopEventResult> {
    event = this.flattenAuthUserSnapshot(event);
    const shopId = event.payload?.shop_id || event.aggregate_id;
    if (!shopId) {
      throw new Error(`Invalid shop event ${event.event_id}: missing shop_id`);
    }

    let attempt = 0;
    while (attempt < ShopProjectionService.MAX_CAS_RETRIES) {
      attempt++;
      try {
        return await this.transactionRunner.execute(async (session) => {
          // 1. Fresh-read snapshot INSIDE the transaction session
          const existing = await this.shopSnapshotRepository.findByShopId(shopId, session);

          // 2. Idempotency check: duplicate event replay
          if (existing) {
            if (
              existing.processed_event_ids?.includes(event.event_id) ||
              existing.source_event_id === event.event_id ||
              existing.profile_event_id === event.event_id ||
              existing.kyc_event_id === event.event_id ||
              existing.status_event_id === event.event_id
            ) {
              this.logger.log(`Dropping duplicate event ${event.event_id} for shop ${shopId}`);
              return { success: true, dropped: true, reason: 'DUPLICATE' };
            }
          }

          // 3. Domain-specific Ordering & Staleness Guards
          const guardResult = this.evaluateOrderingGuards(event, existing, shopId);
          if (guardResult.drop) {
            return { success: true, dropped: true, reason: guardResult.reason };
          }

          // 4. Domain state computation (Separated Domain Versioning)
          const nextState = this.computeNextSnapshotState(event, existing);

          // 5. Atomic CAS write inside session
          let savedSnapshot: ShopSnapshotDocument;
          if (!existing) {
            // First-time insert: createSnapshot
            savedSnapshot = await this.shopSnapshotRepository.createSnapshot(
              {
                ...nextState,
                _id: shopId,
                shop_id: shopId,
                _cas_version: 1,
                processed_event_ids: [event.event_id],
                source_event_id: event.event_id,
                updated_at: new Date(event.occurred_at || Date.now()),
              },
              session,
            );
          } else {
            // Optimistic Concurrency Update with CAS filter on shop_id and _cas_version
            const isLegacyWithoutCas =
              existing._cas_version === undefined ||
              existing._cas_version === null ||
              (typeof (existing as any).$isDefault === 'function' &&
                (existing as any).$isDefault('_cas_version'));

            const casFilter: { shop_id: string; _cas_version?: number | null } = isLegacyWithoutCas
              ? { shop_id: shopId, _cas_version: null }
              : { shop_id: shopId, _cas_version: existing._cas_version };

            const nextCasVersion = isLegacyWithoutCas ? 1 : existing._cas_version + 1;

            const updated = await this.shopSnapshotRepository.casUpdate(
              casFilter,
              {
                $set: {
                  ...nextState,
                  _cas_version: nextCasVersion,
                  source_event_id: event.event_id,
                  updated_at: new Date(event.occurred_at || Date.now()),
                },
                $push: {
                  processed_event_ids: {
                    $each: [event.event_id],
                    $slice: -20,
                  },
                },
              },
              session,
            );

            if (!updated) {
              throw new CasConflictException(
                `CAS version mismatch for shop ${shopId} version ${isLegacyWithoutCas ? 'null/legacy' : existing._cas_version}`,
              );
            }
            savedSnapshot = updated;
          }

          // 6. Outbox Search Reindexing Check (Atomic within same transaction session)
          const isNameChanged =
            existing &&
            savedSnapshot.name !== null &&
            existing.name !== null &&
            savedSnapshot.name !== existing.name;
          const isSlugChanged =
            existing &&
            savedSnapshot.slug !== null &&
            existing.slug !== null &&
            savedSnapshot.slug !== existing.slug;
          const isProfileNowComplete =
            (!existing || !existing.is_profile_complete) && savedSnapshot.is_profile_complete;

          const shouldEmitOutbox =
            event.event_type === EVENT_SHOP_UPDATED &&
            savedSnapshot.is_profile_complete &&
            (isNameChanged || isSlugChanged || isProfileNowComplete);

          if (shouldEmitOutbox) {
            await this.emitShopSnapshotUpdatedOutboxEvent(
              {
                shopId,
                name: savedSnapshot.name!,
                slug: savedSnapshot.slug!,
                oldName: existing?.name ?? '',
                oldSlug: existing?.slug ?? '',
                version: savedSnapshot.source_version ?? 1n,
              },
              session,
            );
          }

          return { success: true, snapshot: savedSnapshot };
        });
      } catch (error: any) {
        // Distinguish CAS version mismatch, duplicate key on shop_id, and transient transaction error
        const isCasConflict =
          error instanceof CasConflictException || error?.name === 'CasConflictException';

        const isDuplicateKeyOnShop = this.isShopDuplicateKeyError(error, shopId);

        const isTransientTxError =
          error?.errorLabels?.includes('TransientTransactionError') ||
          (typeof error?.hasErrorLabel === 'function' &&
            error.hasErrorLabel('TransientTransactionError'));

        const isRetryable = isCasConflict || isDuplicateKeyOnShop || isTransientTxError;

        if (isRetryable && attempt < ShopProjectionService.MAX_CAS_RETRIES) {
          const conflictType = isDuplicateKeyOnShop
            ? 'E11000 duplicate key'
            : isTransientTxError
              ? 'TransientTransactionError'
              : 'CAS mismatch';
          this.logger.warn(
            `Concurrency conflict (${conflictType}) on shop ${shopId} (attempt ${attempt}/${ShopProjectionService.MAX_CAS_RETRIES}). Retrying with fresh read in new transaction...`,
          );
          // Jitter backoff (20ms - 50ms) to reduce contention
          await new Promise((res) => setTimeout(res, 20 + Math.random() * 30));
          continue;
        }

        // Unrecoverable error or max retries exceeded
        this.logger.error(
          `Failed processing shop event ${event.event_id} for shop ${shopId} (attempt ${attempt}): ${error?.message}`,
        );
        throw error;
      }
    }

    throw new Error(
      `Exceeded max retries (${ShopProjectionService.MAX_CAS_RETRIES}) processing event ${event.event_id} for shop ${shopId}`,
    );
  }

  /**
   * Xác định lỗi duplicate key (E11000/E11001) có thực sự thuộc unique constraint shop_id
   * của collection shop_snapshots hay không.
   *
   * Quy tắc:
   * 1. Phải là lỗi duplicate key MongoDB (code 11000/11001 hoặc message E11000).
   * 2. Chỉ chấp nhận unique key của field `shop_id` (ví dụ index idx_shop_snapshots_shop_id_unique).
   * 3. Tuyệt đối KHÔNG mặc định keyPattern._id hoặc các index khác (sku, email, outbox event_id)
   *    là lỗi trùng shop_id.
   * 4. Nếu thông báo lỗi chỉ định collection, collection đó phải là `shop_snapshots`.
   */
  private isShopDuplicateKeyError(error: any, shopId?: string): boolean {
    const isMongoDuplicate =
      error?.code === 11000 ||
      error?.code === 11001 ||
      (typeof error?.message === 'string' && error.message.includes('E11000'));

    if (!isMongoDuplicate) {
      return false;
    }

    // Nếu error message chỉ định rõ collection, phải thuộc về shop_snapshots
    if (typeof error?.message === 'string') {
      const match = error.message.match(/collection:\s*([^.\s]+(?:\.([^.\s]+))?)/i);
      if (match) {
        const fullColl = match[0].toLowerCase();
        if (!fullColl.includes('shop_snapshots')) {
          return false;
        }
      }
    }

    // Tuyệt đối KHÔNG coi duplicate key trên _id là duplicate key trên shop_id
    if (error?.keyPattern?._id !== undefined && error?.keyPattern?.shop_id === undefined) {
      return false;
    }

    // 1. KeyPattern xác định rõ ràng unique constraint trên shop_id
    if (error?.keyPattern?.shop_id !== undefined) {
      if (shopId && error?.keyValue?.shop_id !== undefined && error.keyValue.shop_id !== shopId) {
        return false;
      }
      return true;
    }

    // 2. Dự phòng khi driver không cung cấp keyPattern: kiểm tra qua error message
    if (typeof error?.message === 'string') {
      const msg = error.message;
      // Không chấp nhận lỗi duplicate trên index _id_
      if (msg.includes('index: _id_') || msg.includes('dup key: { _id:')) {
        return false;
      }

      // Phải chỉ rõ index unique shop_id hoặc pattern dup key shop_id của collection shop_snapshots
      const isShopIdIndex =
        msg.includes('idx_shop_snapshots_shop_id_unique') ||
        (msg.includes('shop_snapshots') && msg.includes('shop_id'));

      if (isShopIdIndex) {
        if (shopId && msg.includes('dup key:')) {
          return msg.includes(shopId);
        }
        return true;
      }
    }

    return false;
  }

  private isKycEventType(eventType: string): boolean {
    return (
      eventType === EVENT_SHOP_KYC_SUBMITTED ||
      eventType === EVENT_SHOP_KYC_APPROVED ||
      eventType === EVENT_SHOP_KYC_NEEDS_INFO ||
      eventType === EVENT_SHOP_KYC_REJECTED ||
      eventType === EVENT_SHOP_KYC_EXPIRED
    );
  }

  private getKycTargetStatus(event: KafkaEventEnvelope<ShopEventPayload>): KycStatus | null {
    switch (event.event_type) {
      case EVENT_SHOP_KYC_SUBMITTED:
        return KycStatus.PENDING;
      case EVENT_SHOP_KYC_APPROVED:
        return KycStatus.APPROVED;
      case EVENT_SHOP_KYC_NEEDS_INFO:
        return KycStatus.NEEDS_INFO;
      case EVENT_SHOP_KYC_REJECTED:
        return KycStatus.REJECTED;
      case EVENT_SHOP_KYC_EXPIRED:
        return KycStatus.EXPIRED;
      default:
        if (
          event.payload?.kyc_status &&
          Object.values(KycStatus).includes(event.payload.kyc_status as KycStatus)
        ) {
          return event.payload.kyc_status as KycStatus;
        }
        return null;
    }
  }

  private getKycEventTime(event: KafkaEventEnvelope<ShopEventPayload>): number {
    const timeStr = event.payload?.approved_at || event.occurred_at;
    const parsed = timeStr ? new Date(timeStr).getTime() : NaN;
    return isNaN(parsed) ? Date.now() : parsed;
  }

  private evaluateOrderingGuards(
    event: KafkaEventEnvelope<ShopEventPayload>,
    existing: ShopSnapshotDocument | null,
    shopId: string,
  ): {
    drop: boolean;
    reason?:
      | 'OUT_OF_ORDER'
      | 'DUPLICATE'
      | 'STALE'
      | 'OLDER_KYC_CASE_IGNORED'
      | 'STALE_TERMINAL_PROTECTION'
      | string;
  } {
    const eventTime = new Date(
      event.payload?.approved_at || event.payload?.changed_at || event.occurred_at || Date.now(),
    ).getTime();

    if (event.event_type === EVENT_SHOP_UPDATED) {
      const eventVersion =
        event.payload?.version ??
        event.payload?.source_version ??
        (event as unknown as { version?: number | bigint }).version;

      if (eventVersion !== undefined && eventVersion !== null) {
        const ver = BigInt(eventVersion);
        const currentVersion =
          existing?.profile_version !== undefined && existing?.profile_version !== null
            ? existing.profile_version
            : existing?.source_version;

        if (currentVersion !== undefined && currentVersion !== null && ver <= currentVersion) {
          this.logger.log(
            `Dropping out-of-order profile event ${event.event_id} for shop ${shopId}. Event version: ${ver}, current: ${currentVersion}`,
          );
          return { drop: true, reason: 'OUT_OF_ORDER' };
        }
      }
    } else if (this.isKycEventType(event.event_type)) {
      if (existing?.kyc_updated_at) {
        const existingKycTime = new Date(existing.kyc_updated_at).getTime();
        const incomingTime = this.getKycEventTime(event);
        const incomingCaseId = event.payload?.kyc_case_id ?? null;
        const existingCaseId = existing.kyc_case_id ?? null;
        const existingKycStatus = existing.kyc_status ?? KycStatus.DRAFT;
        const targetStatus = this.getKycTargetStatus(event);

        // 1. Different Case evaluation
        // Invariants:
        // - Cannot use kyc_updated_at to affirm ordering between two different KYC cases.
        // - UUIDv7 kyc_case_id is not sufficient proof of business ordering.
        // Therefore, never drop as OLDER_KYC_CASE_IGNORED; pass through to computeKycTransition to flag conflict.
        if (incomingCaseId && existingCaseId && incomingCaseId !== existingCaseId) {
          return { drop: false };
        }

        // 2. Same Case (or missing case ID) evaluation
        if (incomingTime < existingKycTime) {
          this.logger.log(
            `Dropping stale KYC event ${event.event_id} for shop ${shopId}. Event time: ${incomingTime} < current KYC: ${existingKycTime}`,
          );
          return { drop: true, reason: 'STALE' };
        }

        if (incomingTime === existingKycTime) {
          if (targetStatus === existingKycStatus) {
            // Idempotent duplicate event
            return { drop: true, reason: 'DUPLICATE' };
          }
          // Timestamp tie with conflicting status -> DO NOT DROP!
          // Conflict Guard will detect and set kyc_conflict = true in computeNextSnapshotState.
          return { drop: false };
        }

        // 3. incomingTime > existingKycTime: Newer event for same case
        // Terminal state protection: APPROVED, REJECTED, EXPIRED cannot be reverted to PENDING or NEEDS_INFO
        const TERMINAL_STATES: KycStatus[] = [
          KycStatus.APPROVED,
          KycStatus.REJECTED,
          KycStatus.EXPIRED,
        ];
        if (TERMINAL_STATES.includes(existingKycStatus)) {
          if (targetStatus === KycStatus.PENDING || targetStatus === KycStatus.NEEDS_INFO) {
            this.logger.log(
              `Dropping non-terminal KYC event ${event.event_id} for shop ${shopId}. Case ${existingCaseId} is already in terminal state ${existingKycStatus}`,
            );
            return { drop: true, reason: 'STALE_TERMINAL_PROTECTION' };
          }
        }
      }
    } else if (event.event_type === EVENT_SHOP_STATUS_CHANGED) {
      if (existing?.status_changed_at) {
        const existingStatusTime = new Date(existing.status_changed_at).getTime();
        if (eventTime < existingStatusTime) {
          this.logger.log(
            `Dropping stale status event ${event.event_id} for shop ${shopId}. Event time: ${eventTime} < current status: ${existingStatusTime}`,
          );
          return { drop: true, reason: 'STALE' };
        }
      }
    }

    return { drop: false };
  }

  private computeNextSnapshotState(
    event: KafkaEventEnvelope<ShopEventPayload>,
    existing: ShopSnapshotDocument | null,
  ): Partial<ShopSnapshot> {
    let nextName: string | null = existing?.name ?? null;
    let nextSlug: string | null = existing?.slug ?? null;
    let nextLogoUrl: string | null = existing?.logo_url ?? null;
    let nextProfileVersion: bigint | null = existing?.profile_version ?? null;
    let nextProfileEventId: string | null = existing?.profile_event_id ?? null;
    let nextProfileUpdatedAt: Date | null = existing?.profile_updated_at ?? null;

    let nextShopStatus: ShopStatus = existing?.shop_status ?? ShopStatus.DRAFT;
    let nextStatusEventId: string | null = existing?.status_event_id ?? null;
    let nextStatusChangedAt: Date | null = existing?.status_changed_at ?? null;

    let nextKycStatus: KycStatus = existing?.kyc_status ?? KycStatus.DRAFT;
    let nextKycCaseId: string | null = existing?.kyc_case_id ?? null;
    let nextKycEventId: string | null = existing?.kyc_event_id ?? null;
    let nextKycUpdatedAt: Date | null = existing?.kyc_updated_at ?? null;
    let nextKycConflict: boolean = existing?.kyc_conflict ?? false;
    let nextKycConflictReason: string | null = existing?.kyc_conflict_reason ?? null;

    switch (event.event_type) {
      case EVENT_SHOP_CREATED: {
        // --- Profile Domain ---
        // Only update name if it appears in payload and is non-empty string.
        // If not in payload (or empty/null), preserve existing name (or null if brand new).
        if (
          event.payload?.name !== undefined &&
          event.payload.name !== null &&
          typeof event.payload.name === 'string' &&
          event.payload.name.trim() !== ''
        ) {
          nextName = event.payload.name.trim();
          nextProfileEventId = event.event_id;
          nextProfileUpdatedAt = new Date(event.occurred_at || Date.now());
        } else if (!existing) {
          nextName = null;
        }

        // Only update slug if it appears in payload and is non-empty string.
        if (
          event.payload?.slug !== undefined &&
          event.payload.slug !== null &&
          typeof event.payload.slug === 'string' &&
          event.payload.slug.trim() !== ''
        ) {
          nextSlug = event.payload.slug.trim().toLowerCase();
          nextProfileEventId = event.event_id;
          nextProfileUpdatedAt = new Date(event.occurred_at || Date.now());
        } else if (!existing) {
          nextSlug = null;
        }

        if (event.payload?.logo_url !== undefined) {
          nextLogoUrl = event.payload.logo_url;
        } else if (!existing) {
          nextLogoUrl = null;
        }

        if (event.payload?.version !== undefined && event.payload?.version !== null) {
          nextProfileVersion = BigInt(event.payload.version);
        }

        if (!existing) {
          nextProfileEventId = nextProfileEventId ?? event.event_id;
          nextProfileUpdatedAt = nextProfileUpdatedAt ?? new Date(event.occurred_at || Date.now());
        }

        // --- Status Domain ---
        // If snapshot already has shop_status, do not overwrite with DRAFT on late arrival/replay.
        if (!existing || !existing.shop_status) {
          if (
            event.payload?.status &&
            Object.values(ShopStatus).includes(event.payload.status as ShopStatus)
          ) {
            nextShopStatus = event.payload.status as ShopStatus;
          } else {
            nextShopStatus = ShopStatus.DRAFT;
          }
          nextStatusEventId = event.event_id;
          nextStatusChangedAt = new Date(event.occurred_at || Date.now());
        }

        // --- KYC Domain ---
        // Default DRAFT on brand new snapshot. Do not overwrite if existing snapshot exists.
        if (!existing) {
          if (
            event.payload?.kyc_status &&
            Object.values(KycStatus).includes(event.payload.kyc_status as KycStatus)
          ) {
            nextKycStatus = event.payload.kyc_status as KycStatus;
          } else {
            nextKycStatus = KycStatus.DRAFT;
          }
        }
        break;
      }

      case EVENT_SHOP_UPDATED: {
        const payloadName = event.payload?.name ?? event.payload?.snapshot?.name;
        if (
          payloadName !== undefined &&
          payloadName !== null &&
          typeof payloadName === 'string' &&
          payloadName.trim() !== ''
        ) {
          nextName = payloadName.trim();
        }

        const payloadSlug = event.payload?.slug;
        if (
          payloadSlug !== undefined &&
          payloadSlug !== null &&
          typeof payloadSlug === 'string' &&
          payloadSlug.trim() !== ''
        ) {
          nextSlug = payloadSlug.trim().toLowerCase();
        }

        const payloadLogo = event.payload?.logo_url ?? event.payload?.snapshot?.logo_object_key;
        if (payloadLogo !== undefined) {
          nextLogoUrl = payloadLogo;
        }

        const eventVersion = event.payload?.version ?? event.payload?.source_version;
        if (eventVersion !== undefined && eventVersion !== null) {
          nextProfileVersion = BigInt(eventVersion);
        }

        nextProfileEventId = event.event_id;
        nextProfileUpdatedAt = new Date(
          event.payload?.updated_at || event.occurred_at || Date.now(),
        );
        break;
      }

      case EVENT_SHOP_STATUS_CHANGED: {
        const targetStatus = event.payload?.new_status ?? event.payload?.status;
        if (targetStatus && Object.values(ShopStatus).includes(targetStatus as ShopStatus)) {
          nextShopStatus = targetStatus as ShopStatus;
        }
        nextStatusEventId = event.event_id;
        nextStatusChangedAt = new Date(
          event.payload?.changed_at || event.occurred_at || Date.now(),
        );
        break;
      }

      case EVENT_SHOP_KYC_SUBMITTED:
      case EVENT_SHOP_KYC_APPROVED:
      case EVENT_SHOP_KYC_NEEDS_INFO:
      case EVENT_SHOP_KYC_REJECTED:
      case EVENT_SHOP_KYC_EXPIRED: {
        const kycRes = this.computeKycTransition(event, existing);
        nextKycStatus = kycRes.kyc_status;
        nextKycCaseId = kycRes.kyc_case_id;
        nextKycEventId = kycRes.kyc_event_id;
        nextKycUpdatedAt = kycRes.kyc_updated_at;
        nextKycConflict = kycRes.kyc_conflict;
        nextKycConflictReason = kycRes.kyc_conflict_reason;
        break;
      }

      default:
        if (
          event.payload?.kyc_status &&
          Object.values(KycStatus).includes(event.payload.kyc_status as KycStatus)
        ) {
          const kycRes = this.computeKycTransition(event, existing);
          nextKycStatus = kycRes.kyc_status;
          nextKycCaseId = kycRes.kyc_case_id;
          nextKycEventId = kycRes.kyc_event_id;
          nextKycUpdatedAt = kycRes.kyc_updated_at;
          nextKycConflict = kycRes.kyc_conflict;
          nextKycConflictReason = kycRes.kyc_conflict_reason;
        }
        break;
    }

    const isProfileComplete = Boolean(
      nextName && nextName.trim() !== '' && nextSlug && nextSlug.trim() !== '',
    );

    const nextSourceVersion = nextProfileVersion ?? existing?.source_version ?? null;

    return {
      name: nextName,
      slug: nextSlug,
      logo_url: nextLogoUrl,
      is_profile_complete: isProfileComplete,
      profile_version: nextProfileVersion,
      profile_event_id: nextProfileEventId,
      profile_updated_at: nextProfileUpdatedAt,
      shop_status: nextShopStatus,
      status_event_id: nextStatusEventId,
      status_changed_at: nextStatusChangedAt,
      kyc_status: nextKycStatus,
      kyc_case_id: nextKycCaseId,
      kyc_event_id: nextKycEventId,
      kyc_updated_at: nextKycUpdatedAt,
      kyc_conflict: nextKycConflict,
      kyc_conflict_reason: nextKycConflictReason,
      source_version: nextSourceVersion,
    };
  }

  private computeKycTransition(
    event: KafkaEventEnvelope<ShopEventPayload>,
    existing: ShopSnapshotDocument | null,
  ): {
    kyc_status: KycStatus;
    kyc_case_id: string | null;
    kyc_event_id: string;
    kyc_updated_at: Date;
    kyc_conflict: boolean;
    kyc_conflict_reason: string | null;
  } {
    const incomingCaseId = event.payload?.kyc_case_id ?? null;
    const targetStatus = this.getKycTargetStatus(event) ?? KycStatus.DRAFT;
    const incomingTime = this.getKycEventTime(event);
    const existingKycTime = existing?.kyc_updated_at
      ? new Date(existing.kyc_updated_at).getTime()
      : null;
    const existingCaseId = existing?.kyc_case_id ?? null;
    const existingKycStatus = existing?.kyc_status ?? KycStatus.DRAFT;

    let detectedConflict = false;
    let detectedConflictReason: string | null = null;

    // Condition 1: Different KYC cases detected.
    // Invariants:
    // - kyc_updated_at cannot be used to affirm business ordering between two different KYC cases.
    // - UUIDv7 kyc_case_id is not sufficient proof of business ordering.
    // Any event involving a different KYC case is an unresolvable ordering ambiguity locally,
    // requiring authoritative reconciliation, and MUST be flagged with kyc_conflict = true.
    if (incomingCaseId && existingCaseId && incomingCaseId !== existingCaseId) {
      detectedConflict = true;
      detectedConflictReason = `Different KYC cases detected (${existingCaseId} vs ${incomingCaseId}); business order cannot be determined from timestamps or UUIDv7 without authoritative reconciliation`;
    }

    // Condition 2: Timestamp tie on same case with conflicting target status
    if (
      existingKycTime !== null &&
      incomingTime === existingKycTime &&
      targetStatus !== existingKycStatus
    ) {
      detectedConflict = true;
      detectedConflictReason = `Timestamp tie with conflicting status: current ${existingKycStatus} vs incoming ${targetStatus} for case ${incomingCaseId ?? existingCaseId}`;
    }

    // Condition 3: Existing snapshot was already marked with kyc_conflict (cannot auto-resolve)
    if (existing?.kyc_conflict) {
      detectedConflict = true;
      detectedConflictReason = existing.kyc_conflict_reason ?? 'Unresolved KYC conflict';
    }

    // Condition 4: Event attempting to downgrade an already APPROVED shop without authoritative reconciliation
    if (existingKycStatus === KycStatus.APPROVED && targetStatus !== KycStatus.APPROVED) {
      detectedConflict = true;
      detectedConflictReason = `Conflicting non-approved status ${targetStatus} received for already APPROVED shop (case: ${incomingCaseId ?? existingCaseId})`;
    }

    if (detectedConflict) {
      this.logger.warn(
        `KYC conflict detected for shop ${event.aggregate_id || existing?.shop_id}: ${detectedConflictReason}`,
      );
      // Fail-closed invariant: Under NO circumstances can kyc_status be APPROVED in a conflict!
      let safeStatus: KycStatus = KycStatus.PENDING;
      if (existingKycStatus !== KycStatus.APPROVED && existingKycStatus !== KycStatus.DRAFT) {
        safeStatus = existingKycStatus;
      }
      return {
        kyc_status: safeStatus,
        kyc_case_id: existingCaseId ?? incomingCaseId,
        kyc_event_id: event.event_id,
        kyc_updated_at: new Date(incomingTime),
        kyc_conflict: true,
        kyc_conflict_reason: detectedConflictReason,
      };
    }

    // Valid forward transition
    return {
      kyc_status: targetStatus,
      kyc_case_id: incomingCaseId ?? existingCaseId,
      kyc_event_id: event.event_id,
      kyc_updated_at: new Date(incomingTime),
      kyc_conflict: false,
      kyc_conflict_reason: null,
    };
  }

  private async emitShopSnapshotUpdatedOutboxEvent(
    params: {
      shopId: string;
      name: string;
      slug: string;
      oldName: string;
      oldSlug: string;
      version: bigint;
    },
    session?: ClientSession,
  ): Promise<void> {
    const eventId = uuidv7();
    const outboxRecord: Partial<OutboxEvent> = {
      _id: eventId,
      event_id: eventId,
      aggregate_type: AggregateType.SHOP_PROJECTION,
      aggregate_id: params.shopId,
      event_type: EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
      schema_version: 1,
      payload: {
        shop_id: params.shopId,
        name: params.name,
        slug: params.slug,
        old_name: params.oldName,
        old_slug: params.oldSlug,
        updated_at: new Date(),
      },
      occurred_at: new Date(),
      topic: TOPIC_CATALOG_EVENTS,
      version: params.version,
      actor_user_id: null,
      traceparent: null,
    };

    await this.outboxRepository.saveEvent(outboxRecord, session);
    this.logger.log(
      `Emitted ${EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED} to outbox for shop=${params.shopId}`,
    );
  }

  /**
   * Auth-user gửi `shop.updated` với tên mới ở `payload.snapshot.name`; projection đọc
   * `payload.name` phẳng. Chỉ bổ sung khi payload chưa có `name`, không đổi event gốc.
   */
  private flattenAuthUserSnapshot(
    event: KafkaEventEnvelope<ShopEventPayload>,
  ): KafkaEventEnvelope<ShopEventPayload> {
    const snapshotName = event.payload?.snapshot?.name;
    if (typeof snapshotName !== 'string' || event.payload?.name !== undefined) {
      return event;
    }
    return { ...event, payload: { ...event.payload, name: snapshotName } };
  }
}
