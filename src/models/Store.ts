import mongoose, { Schema, Document, model, models } from "mongoose";
import { STORE_PLATFORM_IDS, type StorePlatform } from "@/lib/store-platforms";

export type { StorePlatform };

export interface IStore extends Document {
  _id: mongoose.Types.ObjectId;
  teamId: mongoose.Types.ObjectId;
  name: string;
  platform: StorePlatform;
  domain?: string;
  currency: string;
  timezone: string;
  // Encrypted OAuth credentials
  accessToken?: string | null;
  refreshToken?: string | null;
  tokenExpiresAt?: Date;
  shopifyShopId?: string;
  // Generic provider identity (Phase 1 multi-platform): Amazon seller id,
  // Etsy shop id, eBay user id, WooCommerce site host. Shopify keeps
  // shopifyShopId above for back-compat.
  externalShopId?: string;
  /** Amazon marketplace id (ATVPDKIKX0DER…) or eBay marketplace (EBAY_US…). */
  marketplaceId?: string;
  /** Amazon SP-API region. */
  region?: "na" | "eu" | "fe";
  /** Small non-secret provider facts (shop url, seller name…). NEVER secrets — tokens/keys go in accessToken/refreshToken, encrypted. */
  metadata?: Record<string, unknown>;
  // Sync state
  lastSyncAt?: Date;
  syncPages?: number;
  syncSyncedCount?: number;
  syncStartedAt?: Date;
  /**
   * "paused_plan": sync paused because the store is beyond the team's
   * plan store allowance after a downgrade (see getStoreSyncAllowance
   * in src/lib/entitlements.ts). Data is kept and stays visible; sync
   * resumes automatically when the plan allows it again.
   */
  syncStatus: "idle" | "syncing" | "error" | "never" | "disconnected" | "paused_plan";
  syncError?: string;
  ordersCount: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const StoreSchema = new Schema<IStore>(
  {
    teamId: { type: Schema.Types.ObjectId, ref: "Team", required: true, index: true },
    name: { type: String, required: true, trim: true },
    platform: {
      type: String,
      enum: [...STORE_PLATFORM_IDS],
      required: true,
    },
    domain: String,
    // No default: a store's currency comes from its source (Shopify shop
    // data on connect, or the derivation when the app creates a manual
    // store). A silent "USD" here would vote USD in the derivation's
    // most-common-store step and mislabel manual stores.
    currency: { type: String },
    timezone: { type: String, default: "UTC" },
    accessToken: String,   // AES-encrypted before write
    refreshToken: String,  // AES-encrypted before write
    tokenExpiresAt: Date,
    shopifyShopId: String,
    externalShopId: String,
    marketplaceId: String,
    region: { type: String, enum: ["na", "eu", "fe"] },
    metadata: { type: Schema.Types.Mixed },
    lastSyncAt: Date,
    syncPages: Number,
    syncSyncedCount: Number,
    syncStartedAt: Date,
    syncStatus: {
      type: String,
      enum: ["idle", "syncing", "error", "never", "disconnected", "paused_plan"],
      default: "never",
    },
    syncError: String,
    ordersCount: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

StoreSchema.index({ teamId: 1, platform: 1 });
// One connected shop per team+platform+provider identity+marketplace
// (an Amazon seller connecting US + CA is two stores with one
// selling_partner_id). Partial (not sparse): a sparse compound index
// would still index every store because teamId/platform are always
// present, making externalShopId:null collide for a team's second
// manual/legacy store. NOTE: deployments created before marketplaceId
// joined this index must drop the old {teamId,platform,externalShopId}
// unique index manually — Mongoose does not replace existing indexes.
StoreSchema.index(
  { teamId: 1, platform: 1, externalShopId: 1, marketplaceId: 1 },
  { unique: true, partialFilterExpression: { externalShopId: { $type: "string" } } }
);

export default models.Store || model<IStore>("Store", StoreSchema);
