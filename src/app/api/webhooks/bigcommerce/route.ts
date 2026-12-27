/**
 * POST /api/webhooks/bigcommerce?storeId=<id>
 *
 * Receives BigCommerce order webhooks (scope store/order/*, one
 * wildcard subscription registered on connect). Excluded from the
 * auth middleware matcher — authenticity is the custom header we
 * set at registration (x-getprofitcalc-webhook-secret, a per-store
 * derived secret, see deriveBigCommerceWebhookSecret); BigCommerce
 * sends no payload signature. The store is identified by the
 * ?storeId= we put in the destination URL at registration time.
 *
 * Payloads are pointers ({ scope, store_id, data: { type, id },
 * hash }): the order is fetched from the API with the store's
 * token and upserted idempotently (importedFrom "webhook").
 * Deliveries are deduplicated by the payload hash via
 * claimWebhookEvent; failures return 500 so BigCommerce retries
 * (the dedup claim makes retry safe). A 401 from the API means the
 * token was invalidated — the store is marked reconnect-required
 * and we still answer 500 so the event is not silently dropped
 * before the merchant reconnects... except BigCommerce deactivates
 * hooks after ~48h of failures, after which cron polling is the
 * safety net (documented in the sync module).
 */
import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { safeDecrypt } from "@/lib/encryption";
import { claimWebhookEvent, finishWebhookEvent } from "@/lib/webhook-dedup";
import {
  BIGCOMMERCE_WEBHOOK_SECRET_HEADER,
  BigCommerceApiError,
  isStoreHash,
  verifyBigCommerceWebhookSecret,
} from "@/lib/bigcommerce";
import { ingestBigCommerceOrder } from "@/lib/sync/bigcommerce";
import { logger, toLogError } from "@/lib/logger";

interface BigCommerceWebhookPayload {
  scope?: string;
  store_id?: number | string;
  data?: { type?: string; id?: number | string };
  hash?: string;
}

export async function POST(req: Request) {
  const storeId = new URL(req.url).searchParams.get("storeId") ?? "";
  if (!mongoose.Types.ObjectId.isValid(storeId)) {
    return NextResponse.json({ error: "Unknown store" }, { status: 404 });
  }

  if (
    !verifyBigCommerceWebhookSecret(
      req.headers.get(BIGCOMMERCE_WEBHOOK_SECRET_HEADER),
      storeId
    )
  ) {
    logger.warn("bigcommerce webhook rejected: bad secret header", { storeId });
    return NextResponse.json({ error: "Invalid secret" }, { status: 401 });
  }

  let payload: BigCommerceWebhookPayload;
  try {
    payload = (await req.json()) as BigCommerceWebhookPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const scope = payload.scope ?? "";
  if (!scope.startsWith("store/order/")) {
    return NextResponse.json({ received: true, ignored: scope || "unknown" });
  }
  const orderId = payload.data?.id;
  if (orderId === undefined || orderId === null || String(orderId) === "") {
    return NextResponse.json({ error: "Missing order id" }, { status: 400 });
  }

  await connectDB();
  const store = await StoreModel.findOne({
    _id: storeId,
    platform: "bigcommerce",
    isActive: true,
  })
    .select("_id teamId currency externalShopId accessToken")
    .lean();
  if (!store) {
    return NextResponse.json({ error: "Unknown store" }, { status: 404 });
  }
  const accessToken = safeDecrypt(store.accessToken);
  if (!accessToken || !isStoreHash(store.externalShopId)) {
    logger.warn("bigcommerce webhook for store without usable credentials", { storeId });
    return NextResponse.json({ error: "Store not connected" }, { status: 409 });
  }

  // Deduplicate deliveries (BigCommerce retries at-least-once).
  let eventId: string | null = null;
  if (payload.hash) {
    eventId = `bigcommerce:${storeId}:${payload.hash}`;
    try {
      const claim = await claimWebhookEvent({
        eventId,
        source: "bigcommerce",
        eventType: scope,
      });
      if (claim === "duplicate") {
        return NextResponse.json({ received: true, duplicate: true });
      }
    } catch (e) {
      // Dedup must never block ingestion: log and continue unclaimed
      // (the order upsert is idempotent).
      logger.warn("bigcommerce webhook dedup failed (continuing)", {}, toLogError(e));
      eventId = null;
    }
  }

  try {
    await ingestBigCommerceOrder({
      storeId,
      teamId: store.teamId.toString(),
      storeHash: store.externalShopId,
      accessToken,
      orderId,
      storeCurrency: store.currency ?? undefined,
    });
    if (eventId) await finishWebhookEvent(eventId, { status: "processed" });
    return NextResponse.json({ received: true });
  } catch (e) {
    if (e instanceof BigCommerceApiError && e.code === "RECONNECT_REQUIRED") {
      await StoreModel.findByIdAndUpdate(storeId, {
        syncStatus: "error",
        syncError: "BigCommerce rejected the access token — reconnect the store.",
      }).catch(() => undefined);
    }
    logger.error("bigcommerce webhook processing failed", toLogError(e), { storeId, scope });
    if (eventId) {
      await finishWebhookEvent(eventId, {
        status: "failed",
        error: e instanceof Error ? e.message : "unknown",
      }).catch(() => undefined);
    }
    // 500 → BigCommerce retries; dedup claim reprocesses exactly once.
    return NextResponse.json({ error: "Processing failed" }, { status: 500 });
  }
}
