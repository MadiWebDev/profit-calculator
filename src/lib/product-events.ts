import mongoose from "mongoose";
import ProductEventModel, {
  type ProductEventType,
} from "@/models/ProductEvent";
import { logger } from "@/lib/logger";

/**
 * Record the first occurrence of a funnel event for a team.
 * Idempotent (unique teamId+type, $setOnInsert) and non-fatal:
 * funnel counting must never break the user-facing action.
 * Assumes the caller already connected to the DB.
 */
export async function recordProductEvent(
  teamId: string,
  type: ProductEventType,
  userId?: string,
): Promise<void> {
  try {
    if (!mongoose.Types.ObjectId.isValid(teamId)) return;
    await ProductEventModel.updateOne(
      { teamId: new mongoose.Types.ObjectId(teamId), type },
      {
        $setOnInsert: {
          teamId: new mongoose.Types.ObjectId(teamId),
          type,
          ...(userId && mongoose.Types.ObjectId.isValid(userId)
            ? { userId: new mongoose.Types.ObjectId(userId) }
            : {}),
        },
      },
      { upsert: true },
    );
  } catch (err) {
    logger.warn("product-event record failed (non-fatal)", {
      type,
      error: err instanceof Error ? err.message : "unknown",
    });
  }
}
