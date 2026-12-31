/**
 * POST /api/reviews/[id]/helpful — toggle your "helpful" vote on an
 * approved review. 404 when the review is missing or not approved,
 * 400 on a self-vote. The toggle is atomic: the filter requires the
 * opposite vote state, and helpfulCount is recomputed from helpfulBy
 * in the same pipeline update so the two can never drift apart.
 */
import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireAuth } from "@/lib/api-helpers";
import { fail, toObjectId } from "@/lib/validation";
import { connectDB } from "@/lib/db";
import { logger, toLogError } from "@/lib/logger";
import ReviewModel from "@/models/Review";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const result = await requireAuth(req, { rateLimitKey: "reviews-helpful" });
  if (result instanceof NextResponse) return result;
  const { session } = result;

  const { id } = await params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return fail("Review not found", 404, "REVIEW_NOT_FOUND");
  }

  try {
    await connectDB();
    const reviewId = toObjectId(id);
    const userId = toObjectId(session.userId);

    const existing = await ReviewModel.findOne({ _id: reviewId, status: "approved" })
      .select("userId")
      .lean();
    if (!existing) return fail("Review not found", 404, "REVIEW_NOT_FOUND");
    if (existing.userId.toString() === session.userId) {
      return fail("You cannot mark your own review as helpful", 400, "SELF_VOTE");
    }

    // Add the vote only if absent; otherwise remove it. Exactly one of
    // the two updates can match for a given prior state.
    const added = await ReviewModel.findOneAndUpdate(
      { _id: reviewId, status: "approved", helpfulBy: { $ne: userId } },
      [
        { $set: { helpfulBy: { $setUnion: ["$helpfulBy", [userId]] } } },
        { $set: { helpfulCount: { $size: "$helpfulBy" } } },
      ],
      { new: true }
    ).lean();
    if (added) {
      return NextResponse.json({ helpfulCount: added.helpfulCount, helpful: true });
    }

    const removed = await ReviewModel.findOneAndUpdate(
      { _id: reviewId, status: "approved", helpfulBy: userId },
      [
        { $set: { helpfulBy: { $setDifference: ["$helpfulBy", [userId]] } } },
        { $set: { helpfulCount: { $size: "$helpfulBy" } } },
      ],
      { new: true }
    ).lean();
    if (removed) {
      return NextResponse.json({ helpfulCount: removed.helpfulCount, helpful: false });
    }

    // Status changed under us (e.g. un-approved between check and vote).
    return fail("Review not found", 404, "REVIEW_NOT_FOUND");
  } catch (err) {
    logger.error("review helpful toggle failed", toLogError(err));
    return fail("Failed to update helpful vote", 500, "HELPFUL_FAILED");
  }
}
