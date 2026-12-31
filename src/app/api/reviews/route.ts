/**
 * GET  /api/reviews — public list of APPROVED reviews + aggregate.
 * POST /api/reviews — submit or edit your own review (one per user;
 *                     every create/edit returns to "pending" moderation).
 *
 * Aggregates come from all approved reviews only — no seeded or
 * fallback ratings anywhere in this system.
 */
import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/api-helpers";
import { parseBody, parseQuery, fail, toObjectId } from "@/lib/validation";
import { withRateLimit } from "@/lib/rate-limit";
import { connectDB } from "@/lib/db";
import { logger, toLogError } from "@/lib/logger";
import ReviewModel from "@/models/Review";
import UserModel from "@/models/User";
import StoreModel from "@/models/Store";
import {
  aggregateFromDistribution,
  displayNameSnapshot,
  exceedsReviewUrlLimit,
  publicReviewsQuerySchema,
  reviewInputSchema,
  reviewSortSpec,
  serializeOwnReview,
  serializePublicReview,
  type RatingDistribution,
} from "@/lib/reviews";

// ── GET /api/reviews (public, no auth) ────────────────────────────────────────
export async function GET(req: Request) {
  const rl = await withRateLimit(req, "lenient", "reviews-public");
  if (rl) return rl;

  const q = parseQuery(req, publicReviewsQuerySchema);
  if ("response" in q) return q.response;
  const { page, limit, sort, platform, minRating } = q.data;

  try {
    await connectDB();

    // Whitelisted fields only — no request object reaches the filter.
    const filter: Record<string, unknown> = { status: "approved" };
    if (platform) filter.storePlatform = platform;
    if (minRating) filter.rating = { $gte: minRating };

    const [docs, total, grouped] = await Promise.all([
      ReviewModel.find(filter)
        .sort(reviewSortSpec(sort))
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      ReviewModel.countDocuments(filter),
      // Aggregate is over ALL approved reviews, never the filtered page.
      ReviewModel.aggregate<{ _id: number; count: number }>([
        { $match: { status: "approved" } },
        { $group: { _id: "$rating", count: { $sum: 1 } } },
      ]),
    ]);

    const distribution: Partial<RatingDistribution> = {};
    for (const row of grouped) {
      distribution[String(row._id) as keyof RatingDistribution] = row.count;
    }

    return NextResponse.json(
      {
        reviews: docs.map(serializePublicReview),
        total,
        page,
        pages: Math.ceil(total / limit),
        aggregate: aggregateFromDistribution(distribution),
      },
      {
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
        },
      }
    );
  } catch (err) {
    logger.error("reviews list failed", toLogError(err));
    return fail("Failed to fetch reviews", 500, "REVIEWS_FAILED");
  }
}

// ── POST /api/reviews (auth) ──────────────────────────────────────────────────
export async function POST(req: Request) {
  const result = await requireAuth(req, { rateLimitKey: "reviews" });
  if (result instanceof NextResponse) return result;
  const { session } = result;

  const parsed = await parseBody(req, reviewInputSchema);
  if ("response" in parsed) return parsed.response;
  const { rating, title, body, storePlatform } = parsed.data;

  if (exceedsReviewUrlLimit(title, body)) {
    return fail("Please remove extra links — reviews may contain at most 2 URLs", 400, "TOO_MANY_LINKS");
  }

  try {
    await connectDB();

    const userId = toObjectId(session.userId);
    const teamId = toObjectId(session.teamId);
    const [user, activeStore] = await Promise.all([
      UserModel.findById(userId).select("name").lean(),
      StoreModel.exists({ teamId, isActive: true }),
    ]);

    // Snapshots of what is true right now; editing re-snapshots and
    // sends the review back through moderation.
    const fields = {
      teamId,
      rating,
      title,
      body,
      storePlatform,
      status: "pending" as const,
      verifiedPaid: session.plan !== "free",
      verifiedStore: activeStore != null,
      planSnapshot: session.plan,
      displayName: displayNameSnapshot(user?.name),
    };
    const update = {
      $set: fields,
      $unset: { moderatedBy: "", moderatedAt: "", rejectionReason: "" },
      $setOnInsert: { helpfulCount: 0, helpfulBy: [] },
    };

    let review;
    try {
      review = await ReviewModel.findOneAndUpdate({ userId }, update, {
        new: true,
        upsert: true,
        runValidators: true,
      }).lean();
    } catch (err) {
      // Concurrent first submits can race the unique userId index;
      // the loser retries as a plain update of the winner's document.
      if ((err as { code?: number })?.code !== 11000) throw err;
      review = await ReviewModel.findOneAndUpdate({ userId }, update, {
        new: true,
        runValidators: true,
      }).lean();
    }
    if (!review) return fail("Failed to save review", 500, "REVIEW_SAVE_FAILED");

    return NextResponse.json({ review: serializeOwnReview(review) });
  } catch (err) {
    logger.error("review submit failed", toLogError(err));
    return fail("Failed to save review", 500, "REVIEW_SAVE_FAILED");
  }
}
