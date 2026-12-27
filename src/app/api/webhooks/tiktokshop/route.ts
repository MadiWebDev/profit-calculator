/**
 * POST /api/webhooks/tiktokshop
 *
 * Receives TikTok Shop webhooks. Register this URL in Partner Center
 * for the ORDER_STATUS_CHANGE topic (one callback URL per topic).
 * Excluded from the auth middleware matcher — authenticity is the
 * Authorization header: lowercase-hex HMAC-SHA256 keyed with the app
 * secret over app_key + raw body (verifyTikTokShopWebhookSignature).
 * There is no timestamp in the signature (no replay protection), so
 * deliveries are deduplicated on tts_notification_id and the order
 * upsert itself is idempotent; the polling sync reconciles anything
 * missed.
 *
 * Envelope: { type: 1, tts_notification_id, shop_id, timestamp,
 * data: { order_id, order_status } }. TikTok does not publish a
 * complete numeric type → topic mapping, so this route keys off the
 * payload shape instead: any verified delivery carrying
 * data.order_id triggers a re-fetch + upsert of that order for every
 * connected store with that shop_id; deliveries without an order id
 * (deauthorization notices etc.) are acknowledged and logged —
 * subscribe only ORDER_STATUS_CHANGE to this URL.
 *
 * TikTok expects HTTP 200 within ~3 seconds: verification is
 * synchronous, processing runs in after().
 */
import { NextResponse, after } from "next/server";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { claimWebhookEvent, finishWebhookEvent } from "@/lib/webhook-dedup";
import {
  getTikTokShopOrdersByIds,
  getValidTikTokShopToken,
  tiktokShopCredentials,
  verifyTikTokShopWebhookSignature,
} from "@/lib/tiktokshop";
import {
  loadTikTokShopCogsMaps,
  mapTikTokShopOrder,
} from "@/lib/sync/tiktokshop";
import { upsertNormalizedOrder } from "@/lib/sync/order-upsert";
import { logger, toLogError } from "@/lib/logger";

interface TikTokShopWebhookEnvelope {
  type?: number;
  tts_notification_id?: string;
  shop_id?: string | number;
  timestamp?: number;
  data?: {
    order_id?: string | number;
    order_status?: string;
    [key: string]: unknown;
  };
}

export async function POST(req: Request) {
  if (!tiktokShopCredentials()) {
    return NextResponse.json(
      { error: "TikTok Shop is not configured on this server" },
      { status: 503 }
    );
  }

  const rawBody = await req.text();
  const signature = req.headers.get("authorization");
  if (!verifyTikTokShopWebhookSignature(rawBody, signature)) {
    logger.warn("tiktokshop webhook rejected: bad signature");
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let envelope: TikTokShopWebhookEnvelope;
  try {
    envelope = JSON.parse(rawBody) as TikTokShopWebhookEnvelope;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const shopId =
    envelope.shop_id !== undefined ? String(envelope.shop_id) : undefined;
  const orderId =
    envelope.data?.order_id !== undefined
      ? String(envelope.data.order_id)
      : undefined;

  if (!shopId || !orderId) {
    // Verified but not an order event (e.g. deauthorization notice):
    // acknowledge so TikTok stops retrying; polling sync reconciles.
    logger.info("tiktokshop webhook acknowledged (no order id)", {
      type: envelope.type,
      shopId,
    });
    return NextResponse.json({ received: true, ignored: true });
  }

  const notificationId = envelope.tts_notification_id;
  const orderStatus = envelope.data?.order_status;

  after(async () => {
    // Deduplicate deliveries (TikTok retries at-least-once).
    let eventId: string | null = null;
    if (notificationId) {
      eventId = `tiktokshop:${notificationId}`;
      try {
        const claim = await claimWebhookEvent({
          eventId,
          source: "tiktokshop",
          eventType: "ORDER_STATUS_CHANGE",
        });
        if (claim === "duplicate") return;
      } catch (e) {
        // Dedup must never block ingestion: log and continue unclaimed
        // (the order upsert is idempotent).
        logger.warn("tiktokshop webhook dedup failed (continuing)", {}, toLogError(e));
        eventId = null;
      }
    }

    try {
      await connectDB();
      // The same shop could theoretically be connected by more than
      // one team; resync the order into each.
      const stores = await StoreModel.find({
        platform: "tiktokshop",
        externalShopId: shopId,
        isActive: true,
      });
      if (stores.length === 0) {
        logger.info("tiktokshop webhook for unknown shop (ignored)", { shopId });
      }
      for (const store of stores) {
        const shopCipher = (store.metadata as Record<string, unknown> | undefined)
          ?.shopCipher;
        if (typeof shopCipher !== "string" || !shopCipher) {
          logger.warn("tiktokshop webhook: store has no shop cipher, skipping", {
            storeId: store._id.toString(),
          });
          continue;
        }
        const accessToken = await getValidTikTokShopToken(store);
        const [order] = await getTikTokShopOrdersByIds({
          accessToken,
          shopCipher,
          ids: [orderId],
        });
        if (!order) {
          logger.warn("tiktokshop webhook: order not found on re-fetch", {
            shopId,
            orderId,
            orderStatus,
          });
          continue;
        }
        const teamId = store.teamId.toString();
        const storeId = store._id.toString();
        const cogs = await loadTikTokShopCogsMaps(storeId, teamId).catch(
          () => undefined
        );
        // Fees/refund stay undefined here: settlement data arrives
        // via the polling sync's statement pass, and partial-merge
        // preserves whatever it recorded.
        await upsertNormalizedOrder(
          mapTikTokShopOrder(order, {
            teamId,
            storeId,
            storeCurrency: store.currency ?? undefined,
            cogsBySku: cogs?.cogsBySku,
            cogsByExternalId: cogs?.cogsByExternalId,
            importedFrom: "webhook",
          })
        );
      }
      if (eventId) await finishWebhookEvent(eventId, { status: "processed" });
    } catch (e) {
      logger.error("tiktokshop webhook processing failed", toLogError(e), {
        shopId,
        orderId,
      });
      if (eventId) {
        await finishWebhookEvent(eventId, {
          status: "failed",
          error: e instanceof Error ? e.message.slice(0, 200) : "unknown",
        }).catch(() => undefined);
      }
    }
  });

  return NextResponse.json({ received: true });
}
