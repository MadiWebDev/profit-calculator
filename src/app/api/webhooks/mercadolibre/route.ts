import { NextResponse, after } from "next/server";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { logger, toLogError } from "@/lib/logger";
import { claimWebhookEvent, finishWebhookEvent } from "@/lib/webhook-dedup";
import {
  getMercadoLibreOrder,
  getValidMercadoLibreToken,
  mercadoLibreCredentials,
} from "@/lib/mercadolibre";
import { mapMercadoLibreOrder, syncMercadoLibreStore } from "@/lib/sync/mercadolibre";
import { upsertNormalizedOrder } from "@/lib/sync/order-upsert";
import OrderModel from "@/models/Order";
import { getEffectivePlan, getStoreSyncAllowance } from "@/lib/entitlements";
import { OrderCapTracker } from "@/lib/order-cap";

/**
 * POST /api/webhooks/mercadolibre — Mercado Libre notifications.
 *
 * Mercado Libre notifications carry NO signature scheme: the payload
 * ({ _id, resource, user_id, topic, application_id, attempts, sent })
 * is an untrusted HINT, never data. This receiver is safe to run
 * because it never acts on payload content:
 *
 *  1. Shape-validates the notice (topic allowlist, numeric ids,
 *     resource must match /orders/<digits> or /payments/<digits>).
 *     The resource string is NEVER fetched — only the extracted
 *     numeric id is used to build our own API path, so a forged
 *     resource cannot point our Bearer token at another host.
 *  2. application_id must match our MERCADOLIBRE_CLIENT_ID and
 *     user_id must resolve to a connected mercadolibre Store;
 *     anything else is acknowledged and ignored.
 *  3. The order is RE-FETCHED with that store's own token and only
 *     the API response is upserted (idempotent partial-merge).
 *     A forged notice can therefore cause at most a re-read of real
 *     data for a real connected seller — never a fake order.
 *  4. Deliveries are deduped via claimWebhookEvent (notification _id,
 *     or topic+resource+user+sent when _id is absent).
 *
 * Mercado Libre expects a fast 200 (topics can be auto-disabled on
 * slow/erroring callbacks), so we validate + acknowledge immediately
 * and process in after(). Polling sync remains the source of truth;
 * notifications only accelerate order/fee/refund updates.
 *
 * Topics: orders_v2 (re-fetch + upsert that order) and payments
 * (payment ids don't map to orders without a Mercado Pago lookup, so
 * we trigger a throttled incremental sync for the store instead —
 * the sync re-reads orders with the store token, same trust model).
 */

const MAX_BODY_BYTES = 16_384;
/** Payments-triggered syncs are throttled to one per store per minute. */
const PAYMENTS_SYNC_THROTTLE_MS = 60_000;

interface MercadoLibreNotification {
  _id?: string;
  resource?: string;
  user_id?: number | string;
  topic?: string;
  application_id?: number | string;
  attempts?: number;
  sent?: string;
}

/** Health check for the developer-centre callback probe. */
export async function GET() {
  return NextResponse.json({ ok: true });
}

export async function POST(req: Request) {
  const raw = await req.text().catch(() => "");
  if (raw.length > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }
  let notice: MercadoLibreNotification;
  try {
    notice = JSON.parse(raw) as MercadoLibreNotification;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const topic = typeof notice.topic === "string" ? notice.topic : "";
  const resource = typeof notice.resource === "string" ? notice.resource : "";
  const userId =
    notice.user_id !== undefined && /^\d+$/.test(String(notice.user_id))
      ? String(notice.user_id)
      : null;

  const orderMatch = topic === "orders_v2" ? resource.match(/^\/orders\/(\d+)$/) : null;
  const paymentMatch = topic === "payments" ? resource.match(/^\/payments\/(\d+)$/) : null;
  if (!userId || (!orderMatch && !paymentMatch)) {
    // Well-formed JSON but not a notice we act on (other topics,
    // malformed resource): acknowledge so Mercado Libre does not
    // retry/disable, and do nothing.
    logger.info("mercadolibre webhook: ignored notice", { topic });
    return NextResponse.json({ ok: true, ignored: true });
  }

  // application_id is public (it appears in the consent URL), so this
  // is a routing check, not authentication — authentication comes
  // from re-fetching with the store's token below.
  const creds = mercadoLibreCredentials();
  if (
    creds &&
    notice.application_id !== undefined &&
    String(notice.application_id) !== creds.clientId
  ) {
    logger.info("mercadolibre webhook: application_id mismatch, ignored");
    return NextResponse.json({ ok: true, ignored: true });
  }

  const eventId =
    typeof notice._id === "string" && notice._id
      ? `mercadolibre:${notice._id}`
      : `mercadolibre:${topic}:${resource}:${userId}:${notice.sent ?? ""}`;
  const orderId = orderMatch?.[1] ?? null;

  after(async () => {
    try {
      await connectDB();
      const claim = await claimWebhookEvent({
        eventId,
        source: "mercadolibre",
        eventType: topic,
        occurredAt: notice.sent ? new Date(notice.sent) : undefined,
      });
      if (claim === "duplicate") return;

      try {
        const store = await StoreModel.findOne({
          platform: "mercadolibre",
          externalShopId: userId,
          isActive: true,
        });
        if (!store) {
          logger.info("mercadolibre webhook: no connected store for seller, ignored");
          await finishWebhookEvent(eventId, { status: "processed" });
          return;
        }

        if (orderId) {
          // Re-fetch with the store's own token — the ONLY data acted on.
          const accessToken = await getValidMercadoLibreToken(store);
          const order = await getMercadoLibreOrder(orderId, accessToken);
          // The fetched order must belong to this seller.
          if (order.seller?.id && String(order.seller.id) !== userId) {
            logger.warn("mercadolibre webhook: order seller mismatch, ignored", {
              orderId,
            });
            await finishWebhookEvent(eventId, { status: "processed" });
            return;
          }
          const teamId = store.teamId.toString();
          const storeId = store._id.toString();
          const mapped = mapMercadoLibreOrder(order, {
            teamId,
            storeId,
            storeCurrency: store.currency ?? "USD",
          });
          // Plan gate (Wave B2): updates always apply; a NEW order is
          // skipped when the store is paused by plan or its orderDate
          // month is at the order cap (cancelled never counts). The
          // polling sync backfills it after an upgrade.
          const existing = await OrderModel.exists({
            teamId: store.teamId,
            storeId: store._id,
            externalId: mapped.externalId,
          });
          let skip = false;
          if (!existing) {
            const allowance = await getStoreSyncAllowance(teamId);
            if (allowance.pausedStoreIds.has(storeId)) {
              logger.info("mercadolibre order webhook skipped: store paused by plan", { storeId });
              skip = true;
            } else if (mapped.status !== "cancelled") {
              const effective = await getEffectivePlan(teamId);
              const tracker = await OrderCapTracker.forTeam(
                teamId,
                effective.limits.ordersPerMonth
              );
              if (!tracker.tryConsume(mapped.orderDate, false)) {
                logger.info("mercadolibre order webhook skipped: monthly order cap", { storeId });
                skip = true;
              }
            }
          }
          if (!skip) await upsertNormalizedOrder(mapped);
        } else {
          // payments topic: throttled incremental sync re-reads the
          // affected orders (refunds/fees) with the store token. The
          // sync module self-caps (plan-guard: paused store + order
          // tracker, Wave B1), so no extra gate is needed here.
          const lastSync = store.lastSyncAt?.getTime() ?? 0;
          if (Date.now() - lastSync >= PAYMENTS_SYNC_THROTTLE_MS) {
            await syncMercadoLibreStore(
              store._id.toString(),
              store.teamId.toString()
            );
          }
        }
        await finishWebhookEvent(eventId, { status: "processed" });
      } catch (e) {
        await finishWebhookEvent(eventId, {
          status: "failed",
          error: e instanceof Error ? e.message : "processing failed",
        }).catch(() => undefined);
        throw e;
      }
    } catch (e) {
      logger.error("mercadolibre webhook processing failed", toLogError(e), {
        topic,
      });
    }
  });

  return NextResponse.json({ ok: true });
}
