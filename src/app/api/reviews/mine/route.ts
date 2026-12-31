/**
 * GET /api/reviews/mine — the signed-in user's own review (any status),
 * or { review: null }. The internal rejectionReason is never included;
 * the author sees the plain status only.
 */
import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/api-helpers";
import { fail, toObjectId } from "@/lib/validation";
import { connectDB } from "@/lib/db";
import { logger, toLogError } from "@/lib/logger";
import ReviewModel from "@/models/Review";
import { serializeOwnReview } from "@/lib/reviews";

export async function GET(req: Request) {
  const result = await requireAuth(req, { rateLimitKey: "reviews" });
  if (result instanceof NextResponse) return result;
  const { session } = result;

  try {
    await connectDB();
    const review = await ReviewModel.findOne({ userId: toObjectId(session.userId) }).lean();
    return NextResponse.json({ review: review ? serializeOwnReview(review) : null });
  } catch (err) {
    logger.error("own review fetch failed", toLogError(err));
    return fail("Failed to fetch your review", 500, "REVIEW_FETCH_FAILED");
  }
}
