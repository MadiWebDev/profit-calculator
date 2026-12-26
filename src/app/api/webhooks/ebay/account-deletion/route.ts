import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { connectDB } from "@/lib/db";
import StoreModel from "@/models/Store";
import { WebhookEventModel } from "@/models/WebhookEvent";
import { logger, toLogError } from "@/lib/logger";
import { ebayDeletionChallengeResponse } from "@/lib/ebay";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";
/** Must match the endpoint URL registered in the eBay developer portal. */
const ENDPOINT_URL = `${SITE_URL}/api/webhooks/ebay/account-deletion`;

/**
 * eBay marketplace account-deletion endpoint — mandatory for production
 * eBay apps. Excluded from the auth middleware matcher
 * (api/webhooks/ebay).
 *
 * GET  ?challenge_code=… → { challengeResponse:
 *        SHA256(challengeCode + EBAY_VERIFICATION_TOKEN + endpointUrl) }
 * POST notification → the named eBay user's store(s) are deactivated
 *        and their tokens + username erased (same retention pattern as
 *        a manual disconnect: historical orders are kept, credentials
 *        are not). Deduped via WebhookEvent (source "ebay").
 *
 * Known limit: eBay's x-ebay-signature (ECDSA over the payload, key
 * fetched from the Notification API) is not verified yet — the worst
 * case of a forged POST is a disconnect the merchant can undo by
 * reconnecting; no data is exposed or deleted beyond credentials.
 * Tracked in docs/STORE_INTEGRATIONS.md.
 */
export async function GET(req: NextRequest) {
  const challengeCode = new URL(req.url).searchParams.get("challenge_code");
  if (!challengeCode) {
    return NextResponse.json({ error: "challenge_code required" }, { status: 400 });
  }
  const verificationToken = process.env.EBAY_VERIFICATION_TOKEN;
  if (!verificationToken) {
    logger.error("[eBay deletion] EBAY_VERIFICATION_TOKEN not configured");
    return NextResponse.json(
      { error: "eBay account-deletion endpoint is not configured" },
      { status: 503 }
    );
  }
  return NextResponse.json({
    challengeResponse: ebayDeletionChallengeResponse(
      challengeCode,
      verificationToken,
      ENDPOINT_URL
    ),
  });
}

interface EbayDeletionNotification {
  metadata?: { topic?: string; schemaVersion?: string };
  notification?: {
    notificationId?: string;
    eventDate?: string;
    data?: { username?: string; userId?: string; eiasToken?: string };
  };
}

export async function POST(req: NextRequest) {
  let payload: EbayDeletionNotification;
  try {
    payload = (await req.json()) as EbayDeletionNotification;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const topic = payload.metadata?.topic ?? "MARKETPLACE_ACCOUNT_DELETION";
  const notificationId = payload.notification?.notificationId;
  const userId = payload.notification?.data?.userId;
  const username = payload.notification?.data?.username;

  await connectDB();

  // Dedup: eBay retries until it gets a 2xx; a replayed notification
  // must not re-run (it is idempotent anyway, but record it honestly).
  if (notificationId) {
    try {
      await WebhookEventModel.create({
        eventId: notificationId,
        source: "ebay",
        eventType: topic,
        occurredAt: payload.notification?.eventDate
          ? new Date(payload.notification.eventDate)
          : undefined,
        status: "received",
      });
    } catch (e) {
      const code = (e as { code?: number })?.code;
      if (code === 11000) {
        return NextResponse.json({ received: true, duplicate: true });
      }
      logger.warn("[eBay deletion] dedup record failed (continuing)", {}, toLogError(e));
    }
  }

  if (!userId && !username) {
    logger.warn("[eBay deletion] notification without userId/username", { topic });
    if (notificationId) {
      await WebhookEventModel.updateOne(
        { eventId: notificationId },
        { status: "skipped", skipReason: "no userId/username in payload" }
      ).catch(() => undefined);
    }
    return NextResponse.json({ received: true });
  }

  try {
    const filter = userId
      ? { platform: "ebay", externalShopId: userId }
      : { platform: "ebay", "metadata.username": username };
    const res = await StoreModel.updateMany(filter, {
      $set: {
        accessToken: null,
        refreshToken: null,
        isActive: false,
        syncStatus: "disconnected",
        syncError: "eBay account deleted — store disconnected and credentials erased.",
        name: "eBay (account deleted)",
      },
      $unset: { tokenExpiresAt: "", "metadata.username": "" },
    });
    logger.info("[eBay deletion] stores deactivated", {
      matched: res.matchedCount,
      modified: res.modifiedCount,
    });
    if (notificationId) {
      await WebhookEventModel.updateOne(
        { eventId: notificationId },
        { status: "processed" }
      ).catch(() => undefined);
    }
  } catch (e) {
    logger.error("[eBay deletion] store deactivation failed", toLogError(e));
    if (notificationId) {
      await WebhookEventModel.updateOne(
        { eventId: notificationId },
        { status: "failed", error: e instanceof Error ? e.message.slice(0, 500) : "unknown" }
      ).catch(() => undefined);
    }
    // 500 so eBay retries — account deletion must not be dropped.
    return NextResponse.json({ error: "processing failed" }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}
