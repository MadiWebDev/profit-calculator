/**
 * GET    /api/admin/reviews?status=pending|approved|rejected|all&page&limit
 * PATCH  /api/admin/reviews { id, action: "approve"|"reject", rejectionReason? }
 * DELETE /api/admin/reviews?id=
 *
 * superAdmin-only (same guard contract as /api/admin/users, via the
 * shared src/lib/admin-auth.ts). Moderation and deletion are recorded
 * as security events. Author emails are never returned — displayName
 * snapshot + userId only.
 */
import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireSuperAdmin } from "@/lib/admin-auth";
import { parseBody, parseQuery, fail, toObjectId } from "@/lib/validation";
import { withRateLimit } from "@/lib/rate-limit";
import { verifySameOrigin } from "@/lib/csrf";
import { connectDB } from "@/lib/db";
import { recordSecurityEvent } from "@/lib/security-events";
import { logger, toLogError } from "@/lib/logger";
import ReviewModel from "@/models/Review";
import {
  adminReviewPatchSchema,
  adminReviewsQuerySchema,
  serializeAdminReview,
  type ReviewStatus,
} from "@/lib/reviews";

function adminIdOf(session: NonNullable<Awaited<ReturnType<typeof requireSuperAdmin>>>): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((session.user as any)?.id as string) ?? "";
}

// ── GET /api/admin/reviews ────────────────────────────────────────────────────
export async function GET(req: Request) {
  const session = await requireSuperAdmin();
  if (!session) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const rl = await withRateLimit(req, "standard", `admin-reviews:${adminIdOf(session)}`);
  if (rl) return rl;

  const q = parseQuery(req, adminReviewsQuerySchema);
  if ("response" in q) return q.response;
  const { status, page, limit } = q.data;

  try {
    await connectDB();
    const filter = status === "all" ? {} : { status };

    const [docs, total, grouped] = await Promise.all([
      ReviewModel.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      ReviewModel.countDocuments(filter),
      ReviewModel.aggregate<{ _id: ReviewStatus; count: number }>([
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
    ]);

    const counts: Record<ReviewStatus, number> = { pending: 0, approved: 0, rejected: 0 };
    for (const row of grouped) {
      if (row._id in counts) counts[row._id] = row.count;
    }

    return NextResponse.json({
      reviews: docs.map(serializeAdminReview),
      total,
      page,
      pages: Math.ceil(total / limit),
      counts,
    });
  } catch (err) {
    logger.error("admin reviews list failed", toLogError(err));
    return fail("Failed to fetch reviews", 500, "REVIEWS_FAILED");
  }
}

// ── PATCH /api/admin/reviews ──────────────────────────────────────────────────
export async function PATCH(req: Request) {
  const session = await requireSuperAdmin();
  if (!session) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const csrfBlock = verifySameOrigin(req);
  if (csrfBlock) return csrfBlock;

  const adminId = adminIdOf(session);
  const rl = await withRateLimit(req, "standard", `admin-reviews:${adminId}`);
  if (rl) return rl;

  if (!mongoose.Types.ObjectId.isValid(adminId)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = await parseBody(req, adminReviewPatchSchema);
  if ("response" in parsed) return parsed.response;
  const { id, action, rejectionReason } = parsed.data;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return fail("Review not found", 404, "REVIEW_NOT_FOUND");
  }

  try {
    await connectDB();
    const now = new Date();
    const update =
      action === "approve"
        ? {
            $set: {
              status: "approved" as const,
              moderatedBy: toObjectId(adminId),
              moderatedAt: now,
            },
            $unset: { rejectionReason: "" },
          }
        : {
            $set: {
              status: "rejected" as const,
              moderatedBy: toObjectId(adminId),
              moderatedAt: now,
              ...(rejectionReason ? { rejectionReason } : {}),
            },
            ...(rejectionReason ? {} : { $unset: { rejectionReason: "" } }),
          };

    const review = await ReviewModel.findByIdAndUpdate(id, update, {
      new: true,
      runValidators: true,
    }).lean();
    if (!review) return fail("Review not found", 404, "REVIEW_NOT_FOUND");

    await recordSecurityEvent({
      teamId: review.teamId.toString(),
      userId: adminId,
      type: "review_moderated",
      metadata: { reviewId: id, action, authorId: review.userId.toString() },
    });

    return NextResponse.json({ review: serializeAdminReview(review) });
  } catch (err) {
    logger.error("admin review moderation failed", toLogError(err));
    return fail("Failed to moderate review", 500, "REVIEW_MODERATE_FAILED");
  }
}

// ── DELETE /api/admin/reviews?id= ─────────────────────────────────────────────
export async function DELETE(req: Request) {
  const session = await requireSuperAdmin();
  if (!session) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const csrfBlock = verifySameOrigin(req);
  if (csrfBlock) return csrfBlock;

  const adminId = adminIdOf(session);
  const rl = await withRateLimit(req, "standard", `admin-reviews:${adminId}`);
  if (rl) return rl;

  if (!mongoose.Types.ObjectId.isValid(adminId)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return fail("Review not found", 404, "REVIEW_NOT_FOUND");
  }

  try {
    await connectDB();
    const review = await ReviewModel.findByIdAndDelete(id).lean();
    if (!review) return fail("Review not found", 404, "REVIEW_NOT_FOUND");

    await recordSecurityEvent({
      teamId: review.teamId.toString(),
      userId: adminId,
      type: "review_deleted",
      metadata: { reviewId: id, authorId: review.userId.toString(), status: review.status },
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    logger.error("admin review delete failed", toLogError(err));
    return fail("Failed to delete review", 500, "REVIEW_DELETE_FAILED");
  }
}
