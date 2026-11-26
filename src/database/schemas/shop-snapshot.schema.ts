import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';
import { UUIDV7_REGEX } from '../base.schema';

export type ShopSnapshotDocument = ShopSnapshot & Document<string>;

export enum ShopStatus {
  DRAFT = 'DRAFT',
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
  DELETED = 'DELETED',
}

export enum KycStatus {
  DRAFT = 'DRAFT',
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  NEEDS_INFO = 'NEEDS_INFO',
  REJECTED = 'REJECTED',
  EXPIRED = 'EXPIRED',
  SUSPENDED = 'SUSPENDED',
}

@Schema({
  collection: 'shop_snapshots',
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  versionKey: false,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
})
export class ShopSnapshot {
  @Prop({
    type: String,
    required: true,
    match: UUIDV7_REGEX,
  })
  _id: string; // Đồng nhất với shop_id

  @Prop({
    type: String,
    required: true,
    match: UUIDV7_REGEX,
    unique: true,
    index: true,
  })
  shop_id: string;

  // --- Shop Profile Domain ---
  @Prop({
    type: String,
    default: null,
    trim: true,
    maxlength: 150,
  })
  name: string | null;

  @Prop({
    type: String,
    default: null,
    trim: true,
  })
  slug: string | null;

  @Prop({
    type: String,
    default: null,
    trim: true,
  })
  description?: string | null;

  @Prop({
    type: String,
    default: null,
  })
  logo_url: string | null;

  @Prop({
    type: Boolean,
    required: true,
    default: false,
    index: true,
  })
  is_profile_complete: boolean;

  @Prop({
    type: MongooseSchema.Types.BigInt,
    default: null,
  })
  profile_version: bigint | null;

  @Prop({
    type: String,
    default: null,
  })
  profile_event_id: string | null;

  @Prop({
    type: Date,
    default: null,
  })
  profile_updated_at: Date | null;

  // --- Shop Status Domain ---
  @Prop({
    type: String,
    required: true,
    enum: Object.values(ShopStatus),
    default: ShopStatus.DRAFT,
    index: true,
  })
  shop_status: ShopStatus;

  @Prop({
    type: String,
    default: null,
  })
  status_event_id: string | null;

  @Prop({
    type: Date,
    default: null,
  })
  status_changed_at: Date | null;

  // --- KYC Domain ---
  @Prop({
    type: String,
    required: true,
    enum: Object.values(KycStatus),
    default: KycStatus.DRAFT,
    index: true,
  })
  kyc_status: KycStatus;

  @Prop({
    type: String,
    default: null,
  })
  kyc_case_id: string | null;

  @Prop({
    type: String,
    default: null,
  })
  kyc_event_id: string | null;

  @Prop({
    type: Date,
    default: null,
  })
  kyc_updated_at: Date | null;

  @Prop({
    type: Boolean,
    required: true,
    default: false,
    index: true,
  })
  kyc_conflict: boolean;

  @Prop({
    type: String,
    default: null,
  })
  kyc_conflict_reason: string | null;

  // --- Concurrency & Idempotency ---
  @Prop({
    type: [String],
    default: [],
  })
  processed_event_ids: string[]; // Capped array (FIFO 20 elements)

  @Prop({
    type: Number,
    required: true,
    default: 1,
  })
  _cas_version: number; // Concurrency control counter

  // --- Backward Compatibility Fields ---
  @Prop({
    type: MongooseSchema.Types.BigInt,
    default: null,
  })
  source_version?: bigint | null;

  @Prop({
    type: String,
    default: null,
  })
  source_event_id?: string | null;

  @Prop({ type: Date })
  created_at?: Date;

  @Prop({ type: Date, default: () => new Date() })
  updated_at: Date;
}

export const ShopSnapshotSchema = SchemaFactory.createForClass(ShopSnapshot);

// Indexes
ShopSnapshotSchema.index(
  { shop_id: 1 },
  { unique: true, name: 'idx_shop_snapshots_shop_id_unique' },
);

ShopSnapshotSchema.index(
  { shop_status: 1, kyc_status: 1 },
  { name: 'idx_shop_snapshots_status_kyc' },
);

ShopSnapshotSchema.index(
  { shop_status: 1, kyc_status: 1, is_profile_complete: 1 },
  { name: 'idx_shop_snapshots_publish_eligibility' },
);

// Index phục vụ truy vấn (query index) các snapshot có kyc_conflict = true phục vụ đối soát.
// Lưu ý: Đây là index phục vụ truy vấn, phân biệt rõ với việc thực sự enqueue vào
// hàng đợi (message queue) hoặc lưu trạng thái chờ đối soát riêng biệt.
ShopSnapshotSchema.index({ kyc_conflict: 1 }, { name: 'idx_shop_snapshots_reconciliation_queue' });
