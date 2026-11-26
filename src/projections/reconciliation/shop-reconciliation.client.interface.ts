import { ShopStatus } from '../../database/schemas/shop-snapshot.schema';

export interface UserShopPublicData {
  id: string;
  name: string;
  slug: string;
  logo_url: string | null;
  description: string | null;
  is_verified: boolean;
  status: ShopStatus;
  follower_count?: number;
  created_at?: string;
}

export interface UserShopResponse {
  data: UserShopPublicData;
  meta?: {
    request_id?: string;
  };
}

export type ShopReconciliationClientErrorType =
  'NOT_FOUND' | 'UNAUTHORIZED' | 'TIMEOUT' | 'SERVICE_UNAVAILABLE' | 'INVALID_RESPONSE';

export class ShopReconciliationClientException extends Error {
  constructor(
    public readonly errorType: ShopReconciliationClientErrorType,
    message: string,
    public readonly statusCode?: number,
    public readonly originalError?: any,
  ) {
    super(message);
    this.name = 'ShopReconciliationClientException';
  }
}

export const SHOP_RECONCILIATION_CLIENT_PORT = 'ShopReconciliationClientPort';

export interface ShopReconciliationClientPort {
  getShop(shopId: string, requestId?: string): Promise<UserShopPublicData>;
}
