import mongoose, { Connection, Model } from 'mongoose';
import {
  ShopSnapshot,
  ShopSnapshotDocument,
  ShopSnapshotSchema,
} from '../src/database/schemas/shop-snapshot.schema';

export interface MigrationOptions {
  dryRun?: boolean;
  batchSize?: number;
  mongoUri?: string;
  rollbackCollection?: string;
  isRollback?: boolean;
}

export interface MigrationReport {
  mode: 'DRY_RUN' | 'EXECUTE' | 'ROLLBACK';
  totalScanned: number;
  totalUpdated: number;
  totalSkipped: number;
  totalFailed: number;
  candidatePlaceholdersDetected: number;
  incompleteProfilesCount: number;
  legacyMissingCasCount: number;
  legacyUnverifiedKycCount: number;
  backupCollectionName?: string;
  errors: Array<{ shopId: string; error: string }>;
}

export interface DocumentMigrationAnalysis {
  isLegacy: boolean;
  needsUpdate: boolean;
  updates: Record<string, any>;
  skipReason?: string;
  isCandidatePlaceholder: boolean;
  isProvenPlaceholder: boolean;
  isProfileIncomplete: boolean;
  needsCasInit: boolean;
  needsKycVerification: boolean;
}

/**
 * PHASE 2.2.6 — MIGRATION FOR LEGACY ShopSnapshot
 *
 * Safe, idempotent migration engine for legacy shop_snapshots collection in MongoDB.
 * Adheres strictly to Phase 2.2.6 principles:
 * 1. Safe dry-run by default without destructive updates.
 * 2. Does NOT delete names based solely on regex; flags placeholder candidates.
 * 3. Never fabricates fake name, slug, KYC case ID, or event ID.
 * 4. Never promotes KYC status to APPROVED or clears existing conflicts.
 * 5. Uses atomic filters on _cas_version to eliminate write races during backfill.
 * 6. Automated collection-level backup before applying updates with full rollback support.
 * 7. Zero sensitive data (PII) logging.
 */
export class ShopSnapshotMigrator {
  private readonly connection: Connection;
  private readonly shopModel: Model<ShopSnapshotDocument>;

  constructor(connection: Connection) {
    this.connection = connection;
    this.shopModel =
      this.connection.models[ShopSnapshot.name] ||
      this.connection.model<ShopSnapshotDocument>(ShopSnapshot.name, ShopSnapshotSchema as any);
  }

  /**
   * Evaluates a single shop snapshot document against schema invariants and legacy rules.
   */
  public analyzeDocument(doc: any): DocumentMigrationAnalysis {
    const shopId = doc.shop_id || doc._id;
    const updates: Record<string, any> = {};
    let needsUpdate = false;
    let isLegacy = false;

    // 1. Placeholder & Profile completeness analysis
    const idPrefix = typeof shopId === 'string' ? shopId.substring(0, 8) : '';
    const name = doc.name ? String(doc.name).trim() : null;
    const slug = doc.slug ? String(doc.slug).trim() : null;

    // Specific legacy bug pattern: 'Shop <id_prefix>' and 'shop-<id_prefix>'
    const isProvenPlaceholder = Boolean(
      idPrefix && name === `Shop ${idPrefix}` && slug === `shop-${idPrefix}`,
    );

    // Generic candidate placeholder regex
    const isCandidatePlaceholder = Boolean(
      (name && /^Shop\s+[0-9a-fA-F]{8}$/i.test(name)) ||
      (slug && /^shop-[0-9a-fA-F]{8}$/i.test(slug)) ||
      isProvenPlaceholder,
    );

    // Profile is incomplete if name or slug is missing/empty, or if candidate placeholder detected
    const isProfileMissingMandatory = !name || !slug || name.length === 0 || slug.length === 0;
    const shouldProfileBeIncomplete = isProfileMissingMandatory || isCandidatePlaceholder;

    // Invariant: Missing mandatory data MUST have is_profile_complete = false
    if (doc.is_profile_complete !== false && shouldProfileBeIncomplete) {
      updates.is_profile_complete = false;
      needsUpdate = true;
      isLegacy = true;
    } else if (doc.is_profile_complete === undefined || doc.is_profile_complete === null) {
      updates.is_profile_complete = false;
      needsUpdate = true;
      isLegacy = true;
    }

    // Do NOT wipe or overwrite name/slug if it's merely a regex match.
    // Only if it's proven beyond doubt that the record is an unconfigured placeholder stub
    // created by the old bug, we can normalize name/slug to null and mark incomplete.
    // In all other cases, we keep name as is and only ensure is_profile_complete = false.
    if (isProvenPlaceholder && doc.is_profile_complete !== false) {
      updates.is_profile_complete = false;
      needsUpdate = true;
      isLegacy = true;
    }

    // 2. KYC Domain analysis
    let needsKycVerification = false;
    // Strict domain separation: is_profile_complete ONLY reflects Profile completeness (name + slug).
    // Do NOT set is_profile_complete = false simply because kyc_status is missing/null.
    // Do NOT infer or fabricate KYC status (e.g. do NOT fabricate KycStatus.DRAFT).
    // Publish Policy independently enforces kyc_status === APPROVED.
    if (!doc.kyc_status) {
      needsKycVerification = true;
      isLegacy = true;
    }

    // Never default kyc_conflict = false if missing and unverified
    if (doc.kyc_conflict === undefined || doc.kyc_conflict === null) {
      // Mark as requiring verification; do not falsely mark safe
      needsKycVerification = true;
      isLegacy = true;
      // We do not fabricate kyc_conflict = false! We preserve existing or keep flagged for review
    }

    // Never promote to APPROVED or erase existing kyc_conflict
    if (doc.kyc_conflict === true) {
      // Preserve conflict and reason, do not touch
    }

    // 3. CAS version metadata analysis
    let needsCasInit = false;
    if (doc._cas_version === undefined || doc._cas_version === null) {
      needsCasInit = true;
      needsUpdate = true;
      isLegacy = true;
      updates._cas_version = 1;
    }

    // 4. Shop Status domain analysis
    // Strict domain separation: Do NOT infer or fabricate shop_status (e.g. do NOT fabricate ShopStatus.DRAFT).
    // If shop_status is missing/null, keep it unverified without polluting is_profile_complete.
    if (!doc.shop_status) {
      isLegacy = true;
    }

    return {
      isLegacy,
      needsUpdate,
      updates,
      isCandidatePlaceholder,
      isProvenPlaceholder,
      isProfileIncomplete: shouldProfileBeIncomplete,
      needsCasInit,
      needsKycVerification,
    };
  }

  /**
   * Runs the migration in dry-run or execute mode.
   */
  public async migrate(options: MigrationOptions = {}): Promise<MigrationReport> {
    const dryRun = options.dryRun !== false; // Default: true for safety
    const batchSize = Math.max(1, options.batchSize || 50);

    const report: MigrationReport = {
      mode: dryRun ? 'DRY_RUN' : 'EXECUTE',
      totalScanned: 0,
      totalUpdated: 0,
      totalSkipped: 0,
      totalFailed: 0,
      candidatePlaceholdersDetected: 0,
      incompleteProfilesCount: 0,
      legacyMissingCasCount: 0,
      legacyUnverifiedKycCount: 0,
      errors: [],
    };

    if (options.isRollback) {
      return this.rollback(options.rollbackCollection!);
    }

    // In execute mode, create collection backup before mutating anything
    if (!dryRun) {
      const backupName = `shop_snapshots_backup_${Date.now()}`;
      await this.createBackup(backupName);
      report.backupCollectionName = backupName;
    }

    // Stream / batch documents
    let lastId: string | null = null;
    let hasMore = true;

    while (hasMore) {
      const query: Record<string, any> = {};
      if (lastId) {
        query._id = { $gt: lastId };
      }

      const docs = await this.shopModel.find(query).sort({ _id: 1 }).limit(batchSize).lean().exec();

      if (docs.length === 0) {
        hasMore = false;
        break;
      }

      for (const doc of docs) {
        report.totalScanned++;
        lastId = doc._id;

        try {
          const analysis = this.analyzeDocument(doc);

          if (analysis.isCandidatePlaceholder) {
            report.candidatePlaceholdersDetected++;
          }
          if (analysis.isProfileIncomplete) {
            report.incompleteProfilesCount++;
          }
          if (analysis.needsCasInit) {
            report.legacyMissingCasCount++;
          }
          if (analysis.needsKycVerification) {
            report.legacyUnverifiedKycCount++;
          }

          if (!analysis.needsUpdate) {
            report.totalSkipped++;
            continue;
          }

          if (dryRun) {
            // Dry run: simulate update
            report.totalUpdated++;
          } else {
            // Execute mode: apply atomic CAS update to prevent write race conditions
            const atomicFilter: Record<string, any> = { _id: doc._id };
            let nextCasVersion = 1;
            if (analysis.needsCasInit) {
              // Only set _cas_version = 1 if it is still missing/null (avoids overwriting concurrent writer)
              atomicFilter.$or = [{ _cas_version: { $exists: false } }, { _cas_version: null }];
              nextCasVersion = 1;
            } else {
              atomicFilter._cas_version = doc._cas_version;
              nextCasVersion = (doc._cas_version || 1) + 1;
            }

            const updateQuery: Record<string, any> = {
              $set: {
                ...analysis.updates,
                _cas_version: nextCasVersion,
                updated_at: new Date(),
              },
            };

            const result = await this.shopModel.updateOne(atomicFilter, updateQuery).exec();
            if (result.matchedCount > 0) {
              report.totalUpdated++;
            } else {
              // Record was concurrently updated by another process; safe skip
              report.totalSkipped++;
            }
          }
        } catch (err: any) {
          report.totalFailed++;
          report.errors.push({
            shopId: doc._id || 'unknown',
            error: err?.message || String(err),
          });
        }
      }

      if (docs.length < batchSize) {
        hasMore = false;
      }
    }

    return report;
  }

  /**
   * Creates a pre-migration backup collection using MongoDB aggregation $out.
   *
   * OPERATIONAL REQUIREMENT & CONCURRENCY LIMITATION:
   * Aggregation $out is a document-level copy, NOT a transactional point-in-time snapshot.
   * If live writers (Kafka projections, reconciliation) are actively modifying documents,
   * collection consistency cannot be guaranteed, and count matching alone does not prove isolation.
   * Therefore, live migration in production MUST be performed during a Maintenance Window / Quiescence
   * with consumers paused.
   */
  public async createBackup(backupCollectionName: string): Promise<void> {
    const rawCollection = this.connection.collection('shop_snapshots');

    const count = await rawCollection.countDocuments();
    if (count === 0) return;

    // Use MongoDB aggregation $out for collection copy
    await rawCollection.aggregate([{ $match: {} }, { $out: backupCollectionName }]).toArray();

    // Verify backup collection document count matches raw collection
    const backupCollection = this.connection.collection(backupCollectionName);
    const backupCount = await backupCollection.countDocuments();
    if (backupCount !== count) {
      throw new Error(
        `Backup verification failed: expected ${count} documents in ${backupCollectionName}, but found ${backupCount}`,
      );
    }
  }

  /**
   * Restores shop_snapshots from a specified backup collection.
   */
  public async rollback(backupCollectionName: string): Promise<MigrationReport> {
    if (!backupCollectionName || !/^shop_snapshots_backup_\d+$/.test(backupCollectionName)) {
      throw new Error(
        `Invalid backupCollectionName "${backupCollectionName}". Rollback requires a collection matching pattern "shop_snapshots_backup_<timestamp>".`,
      );
    }

    const report: MigrationReport = {
      mode: 'ROLLBACK',
      totalScanned: 0,
      totalUpdated: 0,
      totalSkipped: 0,
      totalFailed: 0,
      candidatePlaceholdersDetected: 0,
      incompleteProfilesCount: 0,
      legacyMissingCasCount: 0,
      legacyUnverifiedKycCount: 0,
      backupCollectionName,
      errors: [],
    };

    const targetCollection = this.connection.collection('shop_snapshots');
    const backupCollection = this.connection.collection(backupCollectionName);

    const backupDocs = await backupCollection.find({}).toArray();
    report.totalScanned = backupDocs.length;

    console.warn(
      `[ROLLBACK WARNING] Initiating document restoration from ${backupCollectionName}:\n` +
        `- Restoring ${backupDocs.length} documents into "shop_snapshots".\n` +
        `- Any live modifications made to these documents AFTER the backup will be overwritten.\n` +
        `- Any new documents created AFTER the backup will NOT be removed.\n` +
        `- Note: This is document-level replacement, NOT an absolute point-in-time snapshot rollback of the entire database.`,
    );

    for (const doc of backupDocs) {
      try {
        const { _id } = doc;
        await targetCollection.replaceOne({ _id }, doc, { upsert: true });
        report.totalUpdated++;
      } catch (err: any) {
        report.totalFailed++;
        report.errors.push({
          shopId: String(doc._id || 'unknown'),
          error: err?.message || String(err),
        });
      }
    }

    return report;
  }
}

/**
 * CLI execution entrypoint
 */
export async function runMigrationCli(args: string[] = process.argv.slice(2)): Promise<void> {
  const isExecute = args.includes('--execute') || args.includes('--apply');
  const isRollback = args.includes('--rollback');
  const rollbackArg = args.find((a) => a.startsWith('--backup-collection='));
  const rollbackCollection = rollbackArg ? rollbackArg.split('=')[1] : undefined;

  const batchArg = args.find((a) => a.startsWith('--batch-size='));
  const batchSize = batchArg ? parseInt(batchArg.split('=')[1], 10) : 50;

  const mongoUri =
    process.env.MONGODB_URI ||
    'mongodb://localhost:27017/product_catalog?replicaSet=rs0&directConnection=true';

  console.log(`[ShopSnapshot Migration] Connecting to MongoDB...`);
  const connection = await mongoose.createConnection(mongoUri).asPromise();

  try {
    const migrator = new ShopSnapshotMigrator(connection);

    if (isRollback) {
      if (!rollbackCollection) {
        throw new Error('Please provide --backup-collection=<collection_name> for rollback');
      }
      console.log(`[ShopSnapshot Migration] Initiating ROLLBACK from ${rollbackCollection}...`);
      const result = await migrator.rollback(rollbackCollection);
      console.log(`[ShopSnapshot Migration] Rollback completed:`, JSON.stringify(result, null, 2));
      return;
    }

    const mode = isExecute ? 'EXECUTE (destructive live update)' : 'DRY-RUN (read-only preview)';
    console.log(`[ShopSnapshot Migration] Starting migration in mode: ${mode}`);
    console.log(`[ShopSnapshot Migration] Batch size: ${batchSize}`);

    const result = await migrator.migrate({
      dryRun: !isExecute,
      batchSize,
    });

    console.log(`====================================================`);
    console.log(`[ShopSnapshot Migration Report]`);
    console.log(`Mode:                           ${result.mode}`);
    console.log(`Total scanned documents:        ${result.totalScanned}`);
    console.log(`Total documents updated:        ${result.totalUpdated}`);
    console.log(`Total documents skipped:        ${result.totalSkipped}`);
    console.log(`Total failed:                   ${result.totalFailed}`);
    console.log(`Candidate placeholders detected: ${result.candidatePlaceholdersDetected}`);
    console.log(`Incomplete profiles:            ${result.incompleteProfilesCount}`);
    console.log(`Legacy missing CAS versions:    ${result.legacyMissingCasCount}`);
    console.log(`Legacy unverified KYC records:  ${result.legacyUnverifiedKycCount}`);
    if (result.backupCollectionName) {
      console.log(`Backup collection created:      ${result.backupCollectionName}`);
    }
    console.log(`====================================================`);

    if (result.errors.length > 0) {
      console.error(`Errors encountered:`, result.errors);
      process.exitCode = 1;
    }
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  runMigrationCli().catch((err) => {
    console.error(`[ShopSnapshot Migration] Fatal error:`, err);
    process.exit(1);
  });
}
