import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientSession } from 'mongoose';
import { v7 as uuidv7 } from 'uuid';
import {
  KycStatus,
  ShopSnapshotDocument,
  ShopStatus,
} from '../../database/schemas/shop-snapshot.schema';
import {
  CasConflictException,
  SHOP_SNAPSHOT_REPOSITORY_PORT,
  ShopSnapshotRepositoryPort,
} from '../repositories/shop-snapshot.repository.interface';
import {
  SHOP_RECONCILIATION_CLIENT_PORT,
  ShopReconciliationClientException,
  ShopReconciliationClientPort,
  UserShopPublicData,
} from './shop-reconciliation.client.interface';
import { BatchReconciliationResult, ShopReconciliationResult } from './dto/reconciliation.dto';
import { TransactionRunner } from '../../database/transaction.runner';
import { OutboxRepositoryPort } from '../../outbox/repositories/outbox.repository.interface';
import { AggregateType, OutboxEvent } from '../../database/schemas/outbox-event.schema';
import {
  EVENT_PRODUCT_SHOP_SNAPSHOT_UPDATED,
  TOPIC_CATALOG_EVENTS,
} from '../../integrations/kafka/kafka.constants';

export interface ReconciliationOptions {
  batchSize?: number;
  maxRetries?: number;
}

@Injectable()
export class ShopReconciliationService {
  private readonly logger = new Logger(ShopReconciliationService.name);
  public static readonly DEFAULT_BATCH_SIZE = 50;
  public static readonly MAX_BATCH_SIZE = 100;
  public static readonly MAX_CAS_RETRIES = 3;
  public static readonly MAX_NETWORK_RETRIES = 2;

  constructor(
    @Inject(SHOP_RECONCILIATION_CLIENT_PORT)
    private readonly client: ShopReconciliationClientPort,
    @Inject(SHOP_SNAPSHOT_REPOSITORY_PORT)
    private readonly shopSnapshotRepository: ShopSnapshotRepositoryPort,
    private readonly transactionRunner: TransactionRunner,
    private readonly outboxRepository: OutboxRepositoryPort,
  ) {}

  /**
   * Reconciles a single shop by shopId against authoritative data from User Service.
   * Fully idempotent, CAS-protected, and strictly guards against stale source data:
   * 1. Protects versioned projection data (profile_version, status_event_id, kyc_case_id)
   *    from blind overwrite when HTTP response lacks source version/sequence.
   * 2. Heals missing/incomplete data safely without creating placeholders.
   * 3. Uses atomic CAS to guarantee concurrency control in MongoDB.
   */
  async reconcileShop(shopId: string, requestId?: string): Promise<ShopReconciliationResult> {
    if (!shopId || typeof shopId !== 'string' || shopId.trim() === '') {
      return {
        shopId: shopId || 'unknown',
        outcome: 'FAILED',
        error: 'Invalid shopId for reconciliation',
      };
    }
    const cleanShopId = shopId.trim();

    // 1. Fetch authoritative data from User Service with transient error retry
    let authoritativeData: UserShopPublicData;
    let networkAttempt = 0;

    while (true) {
      networkAttempt++;
      try {
        authoritativeData = await this.client.getShop(cleanShopId, requestId);
        break;
      } catch (clientError: any) {
        if (clientError instanceof ShopReconciliationClientException) {
          if (clientError.errorType === 'NOT_FOUND') {
            this.logger.warn(`Shop ${cleanShopId} not found in User Service (HTTP 404)`);
            return {
              shopId: cleanShopId,
              outcome: 'NOT_FOUND',
              details: 'Shop not found in User Service',
            };
          }

          const isTransient =
            clientError.errorType === 'TIMEOUT' || clientError.errorType === 'SERVICE_UNAVAILABLE';

          if (isTransient && networkAttempt <= ShopReconciliationService.MAX_NETWORK_RETRIES) {
            this.logger.warn(
              `Transient error fetching shop ${cleanShopId} from User Service (attempt ${networkAttempt}): ${clientError.message}. Retrying...`,
            );
            await new Promise((res) => setTimeout(res, 100 * networkAttempt + Math.random() * 50));
            continue;
          }
        }

        this.logger.error(
          `Failed fetching shop ${cleanShopId} from User Service: ${clientError?.message}`,
        );
        return {
          shopId: cleanShopId,
          outcome: 'FAILED',
          error: clientError?.message || String(clientError),
        };
      }
    }

    // 2. Perform atomic CAS-protected snapshot reconciliation inside Transaction
    let casAttempt = 0;

    while (casAttempt < ShopReconciliationService.MAX_CAS_RETRIES) {
      casAttempt++;
      try {
        return await this.transactionRunner.execute(async (session) => {
          // Fresh-read existing snapshot inside transaction session
          const existing = await this.shopSnapshotRepository.findByShopId(cleanShopId, session);

          return await this.applyReconciliationChanges(
            cleanShopId,
            authoritativeData,
            existing,
            session,
          );
        });
      } catch (error: any) {
        const isCasConflict =
          error instanceof CasConflictException || error?.name === 'CasConflictException';
        const isTransientTxError =
          error?.errorLabels?.includes('TransientTransactionError') ||
          (typeof error?.hasErrorLabel === 'function' &&
            error.hasErrorLabel('TransientTransactionError'));

        if (
          (isCasConflict || isTransientTxError) &&
          casAttempt < ShopReconciliationService.MAX_CAS_RETRIES
        ) {
          this.logger.warn(
            `CAS conflict during reconciliation for shop ${cleanShopId} (attempt ${casAttempt}/${ShopReconciliationService.MAX_CAS_RETRIES}). Retrying with fresh read in new transaction...`,
          );
          await new Promise((res) => setTimeout(res, 20 + Math.random() * 30));
          continue;
        }

        this.logger.error(
          `CAS reconciliation failed for shop ${cleanShopId} (attempt ${casAttempt}): ${error?.message}`,
        );
        return {
          shopId: cleanShopId,
          outcome: 'FAILED',
          error: error?.message || String(error),
        };
      }
    }

    return {
      shopId: cleanShopId,
      outcome: 'FAILED',
      error: `Exceeded max CAS retries (${ShopReconciliationService.MAX_CAS_RETRIES}) for shop ${cleanShopId}`,
    };
  }

  /**
   * Applies authoritative data changes to snapshot with profile, status, and KYC domain guards.
   * Strictly enforces:
   * - No blind overwrite of versioned projection data when HTTP response lacks source version.
   * - Safe population of missing profile fields without placeholders.
   * - Unversioned legacy snapshots can be safely aligned.
   */
  private async applyReconciliationChanges(
    shopId: string,
    authoritative: UserShopPublicData,
    existing: ShopSnapshotDocument | null,
    session: ClientSession,
  ): Promise<ShopReconciliationResult> {
    const prevSnapshotState = existing
      ? {
          name: existing.name,
          slug: existing.slug,
          shop_status: existing.shop_status,
          kyc_status: existing.kyc_status,
          kyc_conflict: existing.kyc_conflict,
          is_profile_complete: existing.is_profile_complete,
        }
      : undefined;

    // --- CASE 1: Brand new snapshot (Shop existed in User Service but not in Catalog) ---
    if (!existing) {
      const validName =
        typeof authoritative.name === 'string' && authoritative.name.trim() !== ''
          ? authoritative.name.trim()
          : null;
      const validSlug =
        typeof authoritative.slug === 'string' && authoritative.slug.trim() !== ''
          ? authoritative.slug.trim().toLowerCase()
          : null;

      const isProfileComplete = Boolean(
        validName && validName.trim() !== '' && validSlug && validSlug.trim() !== '',
      );

      const targetStatus =
        authoritative.status && Object.values(ShopStatus).includes(authoritative.status)
          ? authoritative.status
          : ShopStatus.DRAFT;

      // KYC Contract: verified === true definitively maps to APPROVED.
      // verified === false defaults to DRAFT (never inferred as PENDING, REJECTED, etc.)
      const targetKycStatus = authoritative.is_verified ? KycStatus.APPROVED : KycStatus.DRAFT;

      const createdSnapshot = await this.shopSnapshotRepository.createSnapshot(
        {
          _id: shopId,
          shop_id: shopId,
          name: validName,
          slug: validSlug,
          logo_url: authoritative.logo_url ?? null,
          description: authoritative.description ?? null,
          is_profile_complete: isProfileComplete,
          shop_status: targetStatus,
          kyc_status: targetKycStatus,
          kyc_conflict: false,
          kyc_conflict_reason: null,
          _cas_version: 1,
          updated_at: new Date(),
        },
        session,
      );

      if (isProfileComplete) {
        await this.emitShopSnapshotUpdatedOutboxEvent(
          {
            shopId,
            name: validName!,
            slug: validSlug!,
            oldName: '',
            oldSlug: '',
            version: 1n,
          },
          session,
        );
      }

      this.logger.log(
        `Created brand new ShopSnapshot for shop ${shopId} via reconciliation: status=${targetStatus}, kyc=${targetKycStatus}`,
      );

      return {
        shopId,
        outcome: 'UPDATED',
        profileUpdated: true,
        statusUpdated: true,
        kycUpdated: true,
        currentState: {
          name: createdSnapshot.name,
          slug: createdSnapshot.slug,
          shop_status: createdSnapshot.shop_status,
          kyc_status: createdSnapshot.kyc_status,
          kyc_conflict: createdSnapshot.kyc_conflict,
          is_profile_complete: createdSnapshot.is_profile_complete,
        },
        details: 'Snapshot created from authoritative User Service data',
      };
    }

    // --- CASE 2: Existing snapshot reconciliation ---
    let profileChanged = false;
    let statusChanged = false;
    let kycChanged = false;
    let hasStaleSourceRisk = false;
    const staleRiskReasons: string[] = [];

    // 2.1 Profile Domain Reconciliation
    // Rules:
    // - Do not overwrite valid existing data with null or empty string.
    // - Do not generate placeholder name or slug.
    // - If existing has versioned profile (profile_version != null || profile_event_id != null) and
    //   data differs from response: User Service API does not provide source version or updated_at,
    //   so we CANNOT prove response is newer. We MUST NOT overwrite valid versioned projection data.
    // - If existing lacks name/slug (null/empty): safely populating missing fields is allowed.
    let targetName = existing.name;
    const authName =
      typeof authoritative.name === 'string' && authoritative.name.trim() !== ''
        ? authoritative.name.trim()
        : null;

    if (authName) {
      if (existing.name === null || existing.name.trim() === '') {
        // Missing profile field: safe to populate
        targetName = authName;
        profileChanged = true;
      } else if (existing.name !== authName) {
        const hasVersionedProfile =
          existing.profile_version != null || existing.profile_event_id != null;
        if (hasVersionedProfile) {
          hasStaleSourceRisk = true;
          staleRiskReasons.push(
            `Cannot prove HTTP response is newer than existing profile_version (${existing.profile_version ?? 'event-versioned'}); preserved '${existing.name}'`,
          );
        } else {
          // Unversioned legacy profile: safe to synchronize
          targetName = authName;
          profileChanged = true;
        }
      }
    }

    let targetSlug = existing.slug;
    const authSlug =
      typeof authoritative.slug === 'string' && authoritative.slug.trim() !== ''
        ? authoritative.slug.trim().toLowerCase()
        : null;

    if (authSlug) {
      if (existing.slug === null || existing.slug.trim() === '') {
        // Missing slug: safe to populate
        targetSlug = authSlug;
        profileChanged = true;
      } else if (existing.slug !== authSlug) {
        const hasVersionedProfile =
          existing.profile_version != null || existing.profile_event_id != null;
        if (hasVersionedProfile) {
          hasStaleSourceRisk = true;
          staleRiskReasons.push(
            `Cannot prove HTTP response is newer than existing profile_version; preserved '${existing.slug}'`,
          );
        } else {
          targetSlug = authSlug;
          profileChanged = true;
        }
      }
    }

    let targetLogoUrl = existing.logo_url;
    if (authoritative.logo_url !== undefined && authoritative.logo_url !== existing.logo_url) {
      targetLogoUrl = authoritative.logo_url;
      profileChanged = true;
    }

    let targetDescription = existing.description;
    if (
      authoritative.description !== undefined &&
      authoritative.description !== existing.description
    ) {
      targetDescription = authoritative.description;
      profileChanged = true;
    }

    const targetIsProfileComplete = Boolean(
      targetName && targetName.trim() !== '' && targetSlug && targetSlug.trim() !== '',
    );
    if (targetIsProfileComplete !== existing.is_profile_complete) {
      profileChanged = true;
    }

    // 2.2 Shop Status Reconciliation
    // Rules:
    // - Only update when response status is a verified valid ShopStatus enum.
    // - If existing was set by status event (status_event_id != null || status_changed_at != null):
    //   User Service API does not return status_changed_at or event sequence.
    //   We cannot prove response status is newer than existing.status_changed_at.
    let targetShopStatus = existing.shop_status;
    if (
      authoritative.status &&
      Object.values(ShopStatus).includes(authoritative.status) &&
      authoritative.status !== existing.shop_status
    ) {
      const hasVersionedStatus =
        existing.status_event_id != null || existing.status_changed_at != null;
      if (hasVersionedStatus) {
        hasStaleSourceRisk = true;
        staleRiskReasons.push(
          `Cannot prove HTTP response status '${authoritative.status}' is newer than existing status_changed_at; preserved '${existing.shop_status}'`,
        );
      } else {
        targetShopStatus = authoritative.status;
        statusChanged = true;
      }
    }

    // 2.3 KYC Reconciliation & Stale-Data Guard (Phase 2.2.4-R2)
    // User Service API only returns `is_verified: boolean`, without KYC version, event sequence, or updated_at.
    // Rules:
    // 1. If snapshot has kyc_conflict === true: DO NOT clear conflict.
    // 2. If snapshot already has KYC event metadata (kyc_event_id != null || kyc_updated_at != null || kyc_case_id != null):
    //    DO NOT overwrite KYC state with unversioned HTTP response.
    // 3. Only allow updating to APPROVED when snapshot has NO KYC event metadata AND NO conflict.
    // 4. If verified === false: DO NOT map to PENDING/REJECTED/EXPIRED/NEEDS_INFO. Preserve existing kyc_status.
    // 5. Never fabricate fake KYC version, event ID, or case ID.
    // 6. If data is insufficient to prove safety, record INSUFFICIENT_AUTHORITATIVE_DATA.
    let targetKycStatus = existing.kyc_status;
    let insufficientAuthoritativeKycData = false;

    const hasKycEventMetadata =
      existing.kyc_event_id != null ||
      existing.kyc_updated_at != null ||
      existing.kyc_case_id != null;

    if (existing.kyc_conflict) {
      // Conflict cannot be cleared by GET /api/v1/shops/{shopId}
      insufficientAuthoritativeKycData = true;
      staleRiskReasons.push(
        'Active KYC conflict cannot be resolved without case/event audit history',
      );
    } else if (authoritative.is_verified) {
      if (existing.kyc_status !== KycStatus.APPROVED) {
        if (hasKycEventMetadata) {
          // Stale source guard: Snapshot already updated by a KYC event; unversioned HTTP response
          // lacks event sequence / updated_at to prove it is newer.
          insufficientAuthoritativeKycData = true;
          staleRiskReasons.push(
            `Snapshot has existing KYC event metadata (event_id=${existing.kyc_event_id}, case_id=${existing.kyc_case_id}, updated_at=${existing.kyc_updated_at}); unversioned verified=true response cannot prove ordering`,
          );
        } else {
          // Safe to update: Snapshot has NO KYC event metadata and NO conflict
          targetKycStatus = KycStatus.APPROVED;
          kycChanged = true;
        }
      }
    } else {
      // verified === false: Cannot deduce whether it is DRAFT, PENDING, REJECTED, etc.
      // We preserve existing.kyc_status without modification.
    }

    const hasChanges = profileChanged || statusChanged || kycChanged;

    // Idempotency / No-op check
    if (!hasChanges) {
      if (existing.kyc_conflict || hasStaleSourceRisk || insufficientAuthoritativeKycData) {
        return {
          shopId,
          outcome: 'INSUFFICIENT_AUTHORITATIVE_DATA',
          previousState: prevSnapshotState,
          currentState: prevSnapshotState,
          details: `Reconciliation retained existing projection state: ${staleRiskReasons.join('; ')}`,
        };
      }

      return {
        shopId,
        outcome: 'UNCHANGED',
        previousState: prevSnapshotState,
        currentState: prevSnapshotState,
        details: 'Snapshot already synchronized with User Service authoritative data',
      };
    }

    // Prepare CAS atomic update
    const isLegacyWithoutCas =
      existing._cas_version === undefined ||
      existing._cas_version === null ||
      (typeof (existing as any).$isDefault === 'function' &&
        (existing as any).$isDefault('_cas_version'));

    const casFilter: { shop_id: string; _cas_version?: number | null } = isLegacyWithoutCas
      ? { shop_id: shopId, _cas_version: null }
      : { shop_id: shopId, _cas_version: existing._cas_version };

    const nextCasVersion = isLegacyWithoutCas ? 1 : existing._cas_version + 1;

    const setPayload: any = {
      _cas_version: nextCasVersion,
      updated_at: new Date(),
    };

    if (profileChanged) {
      setPayload.name = targetName;
      setPayload.slug = targetSlug;
      setPayload.logo_url = targetLogoUrl;
      setPayload.description = targetDescription;
      setPayload.is_profile_complete = targetIsProfileComplete;
    }

    if (statusChanged) {
      setPayload.shop_status = targetShopStatus;
    }

    if (kycChanged) {
      setPayload.kyc_status = targetKycStatus;
    }

    const updatedDoc = await this.shopSnapshotRepository.casUpdate(
      casFilter,
      { $set: setPayload },
      session,
    );

    if (!updatedDoc) {
      throw new CasConflictException(
        `CAS version mismatch for shop ${shopId} during reconciliation`,
      );
    }

    // Search reindexing outbox event emission if profile changed and complete
    const isNameChanged =
      existing.name !== null && targetName !== null && targetName !== existing.name;
    const isSlugChanged =
      existing.slug !== null && targetSlug !== null && targetSlug !== existing.slug;
    const isProfileNowComplete = !existing.is_profile_complete && updatedDoc.is_profile_complete;

    if (
      updatedDoc.is_profile_complete &&
      (isNameChanged || isSlugChanged || isProfileNowComplete)
    ) {
      await this.emitShopSnapshotUpdatedOutboxEvent(
        {
          shopId,
          name: updatedDoc.name!,
          slug: updatedDoc.slug!,
          oldName: existing.name ?? '',
          oldSlug: existing.slug ?? '',
          version: updatedDoc.source_version ?? 1n,
        },
        session,
      );
    }

    const currentSnapshotState = {
      name: updatedDoc.name,
      slug: updatedDoc.slug,
      shop_status: updatedDoc.shop_status,
      kyc_status: updatedDoc.kyc_status,
      kyc_conflict: updatedDoc.kyc_conflict,
      is_profile_complete: updatedDoc.is_profile_complete,
    };

    if (hasStaleSourceRisk || insufficientAuthoritativeKycData) {
      return {
        shopId,
        outcome: 'INSUFFICIENT_AUTHORITATIVE_DATA',
        profileUpdated: profileChanged,
        statusUpdated: statusChanged,
        kycUpdated: kycChanged,
        previousState: prevSnapshotState,
        currentState: currentSnapshotState,
        details: `Partial safe reconciliation applied, but full synchronization was constrained by unverified source ordering: ${staleRiskReasons.join('; ')}`,
      };
    }

    return {
      shopId,
      outcome: 'UPDATED',
      profileUpdated: profileChanged,
      statusUpdated: statusChanged,
      kycUpdated: kycChanged,
      previousState: prevSnapshotState,
      currentState: currentSnapshotState,
      details: 'Snapshot successfully updated from User Service authoritative data',
    };
  }

  /**
   * Reconciles a batch of shops from an explicit list of shop IDs.
   * Enforces batch size limits and fault tolerance (one shop failure does not stop the batch).
   */
  async reconcileBatch(
    shopIds: string[],
    options?: ReconciliationOptions,
  ): Promise<BatchReconciliationResult> {
    if (!shopIds || !Array.isArray(shopIds)) {
      return {
        source: 'EXPLICIT_LIST',
        totalRequested: 0,
        processed: 0,
        updated: 0,
        unchanged: 0,
        notFound: 0,
        insufficientAuthoritativeData: 0,
        failed: 0,
        results: [],
      };
    }

    // Deduplicate IDs
    const uniqueIds = Array.from(
      new Set(shopIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)),
    );
    const batchSizeLimit = Math.min(
      options?.batchSize || ShopReconciliationService.DEFAULT_BATCH_SIZE,
      ShopReconciliationService.MAX_BATCH_SIZE,
    );

    const idsToProcess = uniqueIds.slice(0, batchSizeLimit);

    this.logger.log(
      `Starting batch reconciliation: requested=${shopIds.length}, unique=${uniqueIds.length}, processing=${idsToProcess.length} (limit=${batchSizeLimit})`,
    );

    const results: ShopReconciliationResult[] = [];
    let updatedCount = 0;
    let unchangedCount = 0;
    let notFoundCount = 0;
    let insufficientCount = 0;
    let failedCount = 0;

    for (const shopId of idsToProcess) {
      try {
        const res = await this.reconcileShop(shopId);
        results.push(res);
        switch (res.outcome) {
          case 'UPDATED':
            updatedCount++;
            break;
          case 'UNCHANGED':
            unchangedCount++;
            break;
          case 'NOT_FOUND':
            notFoundCount++;
            break;
          case 'INSUFFICIENT_AUTHORITATIVE_DATA':
            insufficientCount++;
            break;
          case 'FAILED':
            failedCount++;
            break;
        }
      } catch (shopError: any) {
        // Individual shop exception does NOT halt the batch
        this.logger.error(
          `Unexpected exception reconciling shop ${shopId} in batch: ${shopError?.message}`,
        );
        results.push({
          shopId,
          outcome: 'FAILED',
          error: shopError?.message || String(shopError),
        });
        failedCount++;
      }
    }

    this.logger.log(
      `Batch reconciliation finished: processed=${idsToProcess.length}, updated=${updatedCount}, unchanged=${unchangedCount}, notFound=${notFoundCount}, insufficientData=${insufficientCount}, failed=${failedCount}`,
    );

    return {
      source: 'EXPLICIT_LIST',
      totalRequested: shopIds.length,
      processed: idsToProcess.length,
      updated: updatedCount,
      unchanged: unchangedCount,
      notFound: notFoundCount,
      insufficientAuthoritativeData: insufficientCount,
      failed: failedCount,
      results,
    };
  }

  /**
   * Reconciles snapshots in Catalog Service that need reconciliation
   * (kyc_conflict: true, is_profile_complete: false, or missing name/slug).
   */
  async reconcilePendingSnapshots(options?: {
    limit?: number;
  }): Promise<BatchReconciliationResult> {
    const limit = Math.min(
      options?.limit || ShopReconciliationService.DEFAULT_BATCH_SIZE,
      ShopReconciliationService.MAX_BATCH_SIZE,
    );

    const pendingDocs = this.shopSnapshotRepository.findPendingReconciliation
      ? await this.shopSnapshotRepository.findPendingReconciliation(limit)
      : this.shopSnapshotRepository.findByKycConflict
        ? await this.shopSnapshotRepository.findByKycConflict(true)
        : [];

    const shopIds = pendingDocs.map((doc) => doc.shop_id).filter(Boolean);

    if (shopIds.length === 0) {
      this.logger.log('No pending snapshots found for reconciliation');
      return {
        source: 'PENDING_SNAPSHOTS',
        totalRequested: 0,
        processed: 0,
        updated: 0,
        unchanged: 0,
        notFound: 0,
        insufficientAuthoritativeData: 0,
        failed: 0,
        results: [],
      };
    }

    const batchResult = await this.reconcileBatch(shopIds, { batchSize: limit });
    return {
      ...batchResult,
      source: 'PENDING_SNAPSHOTS',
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
}
