import { IsArray, IsOptional, IsString } from 'class-validator';
import { KycStatus, ShopStatus } from '../../../database/schemas/shop-snapshot.schema';

export type ReconciliationOutcome =
  'UPDATED' | 'UNCHANGED' | 'NOT_FOUND' | 'FAILED' | 'INSUFFICIENT_AUTHORITATIVE_DATA';

export interface ShopReconciliationResult {
  shopId: string;
  outcome: ReconciliationOutcome;
  profileUpdated?: boolean;
  statusUpdated?: boolean;
  kycUpdated?: boolean;
  previousState?: {
    name?: string | null;
    slug?: string | null;
    shop_status?: ShopStatus;
    kyc_status?: KycStatus;
    kyc_conflict?: boolean;
    is_profile_complete?: boolean;
  };
  currentState?: {
    name?: string | null;
    slug?: string | null;
    shop_status?: ShopStatus;
    kyc_status?: KycStatus;
    kyc_conflict?: boolean;
    is_profile_complete?: boolean;
  };
  details?: string;
  error?: string;
}

export interface BatchReconciliationResult {
  source: 'EXPLICIT_LIST' | 'PENDING_SNAPSHOTS';
  totalRequested: number;
  processed: number;
  updated: number;
  unchanged: number;
  notFound: number;
  insufficientAuthoritativeData: number;
  failed: number;
  results: ShopReconciliationResult[];
}

export class ReconcileBatchRequestDto {
  @IsArray()
  @IsString({ each: true })
  shop_ids: string[];
}

export class ReconcilePendingRequestDto {
  @IsOptional()
  limit?: number;
}
