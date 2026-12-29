/**
 * POST /api/webhooks/woocommerce?storeId=<id>
 *
 * Receives WooCommerce order webhooks (order.created / order.updated).
 * Excluded from the auth middleware matcher (verified in
 * src/middleware.ts) — authenticity is the X-WC-Webhook-Signature:
 * base64 HMAC-SHA256 of the RAW body, keyed with the per-store derived
 * secret (deriveWooWebhookSecret — nothing stored, see
 * src/lib/woocommerce.ts). The store is identified by the ?storeId=
 * we put in the delivery URL at registration time.
 *
 * WooCommerce also sends an unsigned ping (form body "webhook_id=<id>")
 * when a webhook is created/activated — answered 200.
 *
 * Deliveries are deduplicated by X-WC-Webhook-Delivery-ID via
 * claimWebhookEvent; the order upsert itself is idempotent. Failures
 * return 500 so WooCommerce retries (the dedup claim makes retry safe).
 */
import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { claimWebhookEvent, finishWebhookEvent } from "@/lib/webhook-dedup";
import {
  deriveWooWebhookSecret,
  verifyWooWebhookSignature,
} from "@/lib/woocommerce";
import {
  loadWooCogsMaps,
  mapWooOrder,
  type WooOrder,
} from "@/lib/sync/woocommerce";
import { upsertNormalizedOrder } from "@/lib/sync/order-upsert";
import OrderModel from "@/models/Order";
import { getEffectivePlan, getStoreSyncAllowance } from "@/lib/entitlements";
import { OrderCapTracker } from "@/lib/order-cap";
import { logger, toLogError } from "@/lib/logger";

const ORDER_TOPICS = new Set(["order.created", "order.updated"]);

export async function POST(req: Request) {
  const rawBody = await req.text();

  // Ping on webhook creation/activation: form-encoded, no signature.
  if (/^webhook_id=\d+/.test(rawBody.trim())) {
    return NextResponse.json({ received: true, ping: true });
  }

  const storeId = new URL(req.url).searchParams.get("storeId") ?? "";
  if (!mongoose.Types.ObjectId.isValid(storeId)) {
    return NextResponse.json({ error: "Unknown store" }, { status: 404 });
  }

  await connectDB();
  const store = await StoreModel.findOne({
    _id: storeId,
    platform: "woocommerce",
    isActive: true,
  })
    .select("_id teamId currency")
    .lean();
  if (!store) {
    return NextResponse.json({ error: "Unknown store" }, { status: 404 });
  }

  const signature = req.headers.get("x-wc-webhook-signature");
  if (!verifyWooWebhookSignature(rawBody, signature, deriveWooWebhookSecret(storeId))) {
    logger.warn("woocommerce webhook rejected: bad signature", { storeId });
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  const topic = req.headers.get("x-wc-webhook-topic") ?? "";
  if (!ORDER_TOPICS.has(topic)) {
    return NextResponse.json({ received: true, ignored: topic || "unknown" });
  }

  let order: WooOrder;
  try {
    order = JSON.parse(rawBody) as WooOrder;
    if (!order || typeof order.id !== "number") throw new Error("no order id");
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  // Deduplicate deliveries (WooCommerce retries at-least-once).
  const deliveryId = req.headers.get("x-wc-webhook-delivery-id");
  let eventId: string | null = null;
  if (deliveryId) {
    eventId = `woocommerce:${storeId}:${deliveryId}`;
    try {
      const claim = await claimWebhookEvent({
        eventId,
        source: "woocommerce",
        eventType: topic,
      });
      if (claim === "duplicate") {
        return NextResponse.json({ received: true, duplicate: true });
      }
    } catch (e) {
      // Dedup must never block ingestion: log and continue unclaimed
      // (the order upsert is idempotent).
      logger.warn("woocommerce webhook dedup failed (continuing)", {}, toLogError(e));
      eventId = null;
    }
  }

  try {
    const teamId = store.teamId.toString();
    const cogs = await loadWooCogsMaps(storeId, teamId).catch(() => undefined);
    const mapped = mapWooOrder(order, {
      teamId,
      storeId,
      storeCurrency: store.currency ?? undefined,
      cogs,
      importedFrom: "webhook",
    });
    // Plan gate (Wave B2): updates always apply; a NEW order is
    // skipped when the store is paused by plan or its orderDate month
    // is at the order cap (cancelled never counts). Processed 200 —
    // no retry storm; a later sync after an upgrade backfills it.
    const existing = await OrderModel.exists({
      teamId: store.teamId,
      storeId: store._id,
      externalId: mapped.externalId,
    });
    if (!existing) {
      const allowance = await getStoreSyncAllowance(teamId);
      if (allowance.pausedStoreIds.has(storeId)) {
        logger.info("woocommerce order webhook skipped: store paused by plan", { storeId, topic });
        if (eventId) await finishWebhookEvent(eventId, { status: "processed" });
        return NextResponse.json({ received: true, skipped: "paused_plan" });
      }
      if (mapped.status !== "cancelled") {
        const effective = await getEffectivePlan(teamId);
        const tracker = await OrderCapTracker.forTeam(
          teamId,
          effective.limits.ordersPerMonth
        );
        if (!tracker.tryConsume(mapped.orderDate, false)) {
          logger.info("woocommerce order webhook skipped: monthly order cap", { storeId, topic });
          if (eventId) await finishWebhookEvent(eventId, { status: "processed" });
          return NextResponse.json({ received: true, skipped: "plan_limit" });
        }
      }
    }
    await upsertNormalizedOrder(mapped);
    if (eventId) await finishWebhookEvent(eventId, { status: "processed" });
    return NextResponse.json({ received: true });
  } catch (e) {
    logger.error("woocommerce webhook processing failed", toLogError(e), { storeId, topic });
    if (eventId) {
      await finishWebhookEvent(eventId, {
        status: "failed",
        error: e instanceof Error ? e.message : "unknown",
      }).catch(() => undefined);
    }
    // 500 → WooCommerce retries; dedup claim reprocesses exactly once.
    return NextResponse.json({ error: "Processing failed" }, { status: 500 });
  }
}
