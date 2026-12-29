/**
 * POST /api/stores/woocommerce/connect
 *
 * Connect a WooCommerce store with merchant-created REST API keys
 * (WooCommerce → Settings → Advanced → REST API, Read/Write).
 *
 * Flow: session + team → validate store URL (HTTPS only, SSRF guard) →
 * plan entitlement (reconnecting the same domain is exempt) → prove the
 * keys against the store (system_status, falling back to /orders) →
 * upsert Store with the consumer key encrypted in accessToken and the
 * consumer secret encrypted in refreshToken (see src/lib/woocommerce.ts)
 * → audit → after(): register order webhooks + initial sync.
 *
 * Errors are honest JSON and never echo the submitted secrets.
 */
import { NextResponse, after } from "next/server";
import { z } from "zod";
import mongoose from "mongoose";
import { requireAuth } from "@/lib/api-helpers";
import { parseBody, fail, toObjectId } from "@/lib/validation";
import { checkEntitlement } from "@/lib/entitlements";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { encrypt } from "@/lib/encryption";
import { logAudit } from "@/lib/audit";
import { logger, toLogError } from "@/lib/logger";
import {
  normalizeWooStoreUrl,
  registerWooWebhooks,
  validateWooCredentials,
  WooApiError,
} from "@/lib/woocommerce";
import { syncWooCommerceStore } from "@/lib/sync/woocommerce";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "https://getprofitcalc.com";

const ConnectSchema = z
  .object({
    storeUrl: z.string().trim().min(1).max(2048),
    consumerKey: z.string().trim().min(1).max(512),
    consumerSecret: z.string().trim().min(1).max(512),
    name: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export async function POST(req: Request) {
  const authed = await requireAuth(req, {
    rateLimitKey: "stores-woocommerce-connect",
    permission: "write:data",
  });
  if (authed instanceof NextResponse) return authed;
  const { session } = authed;

  const parsed = await parseBody(req, ConnectSchema);
  if ("response" in parsed) return parsed.response;
  const { storeUrl, consumerKey, consumerSecret, name } = parsed.data;

  if (consumerKey.startsWith("cs_") && consumerSecret.startsWith("ck_")) {
    return fail(
      "The consumer key and secret look swapped — the key starts with ck_ and the secret with cs_.",
      400,
      "WOO_KEYS_SWAPPED"
    );
  }

  const normalized = normalizeWooStoreUrl(storeUrl);
  if (!normalized.ok) return fail(normalized.error, 400, "WOO_BAD_STORE_URL");
  const { baseUrl, host, externalShopId } = normalized.value;

  await connectDB();
  const teamOid = toObjectId(session.teamId);
  const existing = await StoreModel.findOne({
    teamId: teamOid,
    platform: "woocommerce",
    externalShopId,
  })
    .select("_id metadata currency timezone name isActive")
    .lean();

  // Plan limit: connected stores. Reconnecting the same domain is
  // exempt only while that row is ACTIVE; reactivating an inactive
  // store consumes a slot like a new connect (Wave B2). The row is
  // still loaded either way so name/metadata survive a reconnect.
  if (!existing?.isActive) {
    const ent = await checkEntitlement(session.teamId, "stores.connect");
    if ("response" in ent) return ent.response;
  }

  // Prove the keys against the live store before saving anything.
  let info;
  try {
    info = await validateWooCredentials({ baseUrl, consumerKey, consumerSecret });
  } catch (e) {
    if (e instanceof WooApiError) {
      if (e.status === 401 || e.status === 403) {
        return fail(
          "WooCommerce rejected those keys. Check you copied the full consumer key (ck_…) and secret (cs_…) for a user with shop-manager or admin access. If the keys look right, your host or a security plugin may be stripping the Authorization header — see docs/STORE_INTEGRATIONS.md.",
          400,
          "WOO_INVALID_KEYS"
        );
      }
      if (e.status === 404) {
        return fail(
          "We reached your site but the WooCommerce REST API wasn't found there. Make sure WooCommerce is active and permalinks are not set to \"Plain\" (Settings → Permalinks), then try again.",
          400,
          "WOO_REST_NOT_FOUND"
        );
      }
      if (e.status === 400) return fail(e.message, 400, "WOO_BAD_STORE_URL");
      if (e.status === 0) {
        return fail(
          "We couldn't reach your store — check it's online and the URL is correct, then try again.",
          502,
          "WOO_UNREACHABLE"
        );
      }
      return fail(
        `Your store returned an error (${e.status}) while we checked the keys. Try again in a few minutes.`,
        502,
        "WOO_STORE_ERROR"
      );
    }
    logger.error("woocommerce connect validation failed", toLogError(e));
    return fail("Couldn't verify your store. Please try again.", 500, "WOO_CONNECT_FAILED");
  }

  const storeName = name ?? existing?.name ?? host;
  const metadata: Record<string, unknown> = {
    ...((existing?.metadata as Record<string, unknown> | undefined) ?? {}),
    siteUrl: baseUrl,
  };

  let storeId: string;
  try {
    const set: Record<string, unknown> = {
      teamId: teamOid,
      name: storeName,
      platform: "woocommerce",
      domain: host,
      externalShopId,
      // Consumer key → accessToken, consumer secret → refreshToken,
      // both encrypted; never in metadata (see src/lib/woocommerce.ts).
      accessToken: encrypt(consumerKey),
      refreshToken: encrypt(consumerSecret),
      metadata,
      syncStatus: "syncing",
      syncError: null,
      isActive: true,
    };
    if (info.currency) set.currency = info.currency;
    if (info.timezone) set.timezone = info.timezone;
    const store = await StoreModel.findOneAndUpdate(
      { teamId: teamOid, platform: "woocommerce", externalShopId },
      { $set: set },
      { upsert: true, new: true }
    );
    storeId = store._id.toString();
  } catch (e) {
    logger.error("woocommerce store upsert failed", toLogError(e));
    return fail("We verified your keys but couldn't save the connection. Please try again.", 500, "WOO_CONNECT_FAILED");
  }

  try {
    await logAudit({
      teamId: teamOid,
      userId: new mongoose.Types.ObjectId(session.userId),
      action: "store.connected",
      description: `Connected WooCommerce store: ${storeName} (${host})`,
      resourceType: "Store",
      resourceId: storeId,
    });
  } catch (e) {
    logger.warn("audit log failed (non-fatal)", {}, toLogError(e));
  }

  // Register webhooks (best-effort; needs Read/Write keys) and run the
  // initial sync in the background — the response is not blocked, and
  // failures land in Store.syncStatus/syncError with sanitized messages.
  const creds = { baseUrl, consumerKey, consumerSecret };
  after(async () => {
    try {
      const webhookIds = await registerWooWebhooks(creds, storeId, SITE_URL);
      if (webhookIds.length > 0) {
        await StoreModel.findByIdAndUpdate(storeId, {
          metadata: { ...metadata, webhookIds },
        }).catch(() => undefined);
      }
    } catch (e) {
      logger.warn("woocommerce webhook registration failed (non-fatal)", { storeId }, toLogError(e));
    }
    try {
      await syncWooCommerceStore(storeId, session.teamId);
    } catch (e) {
      logger.error("woocommerce initial sync failed", toLogError(e), { storeId });
    }
  });

  return NextResponse.json(
    {
      id: storeId,
      name: storeName,
      platform: "woocommerce",
      domain: host,
      connected: "woocommerce",
    },
    { status: existing ? 200 : 201 }
  );
}
