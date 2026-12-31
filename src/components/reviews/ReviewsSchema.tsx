/**
 * Homepage AggregateRating/Review JSON-LD from real approved reviews.
 *
 * Server component: reads the aggregate + newest approved reviews
 * straight from the database (same math/serializers as GET
 * /api/reviews) and emits schema only when at least one approved
 * review exists — buildReviewsJsonLd returns null otherwise. Any DB
 * failure or slowness renders nothing; the homepage must never break
 * or wait on reviews. The homepage uses ISR (revalidate = 3600), so
 * newly approved reviews enter the schema within the hour, matching
 * the visible "What sellers say" section (default sort: newest).
 */
import { connectDB } from "@/lib/db";
import ReviewModel from "@/models/Review";
import {
  aggregateFromDistribution,
  serializePublicReview,
  type RatingDistribution,
} from "@/lib/reviews";
import { buildReviewsJsonLd } from "@/lib/seo";
import { JsonLd } from "@/components/seo/JsonLd";

/** Homepage render budget for the schema lookup. */
const SCHEMA_TIMEOUT_MS = 2500;

async function fetchReviewsSchema() {
  await connectDB();
  const [docs, grouped] = await Promise.all([
    ReviewModel.find({ status: "approved" }).sort({ createdAt: -1 }).limit(5).lean(),
    ReviewModel.aggregate<{ _id: number; count: number }>([
      { $match: { status: "approved" } },
      { $group: { _id: "$rating", count: { $sum: 1 } } },
    ]),
  ]);
  const distribution: Partial<RatingDistribution> = {};
  for (const row of grouped) {
    distribution[String(row._id) as keyof RatingDistribution] = row.count;
  }
  return buildReviewsJsonLd(
    aggregateFromDistribution(distribution),
    docs.map(serializePublicReview),
  );
}

export async function ReviewsSchema() {
  let schema: ReturnType<typeof buildReviewsJsonLd> = null;
  try {
    schema = await Promise.race([
      fetchReviewsSchema().catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), SCHEMA_TIMEOUT_MS)),
    ]);
  } catch {
    schema = null;
  }
  if (!schema) return null;
  return <JsonLd data={schema} />;
}
