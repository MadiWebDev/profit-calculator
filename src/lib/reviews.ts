/**
 * Review system — pure helpers (no DB, no server-only imports).
 *
 * One review per user, moderated (pending → approved/rejected). Only
 * approved reviews are ever public; aggregates are computed from real
 * approved reviews only — there is no seeding or fallback rating.
 * Validation schemas, aggregate math, spam guard and serializers live
 * here so they are unit-testable without a database
 * (src/lib/__tests__/reviews.test.ts). Routes:
 *   src/app/api/reviews/route.ts            (public list + submit/edit)
 *   src/app/api/reviews/mine/route.ts       (own review)
 *   src/app/api/reviews/[id]/helpful/route.ts
 *   src/app/api/admin/reviews/route.ts      (moderation)
 */
import { z } from "zod";
import { STORE_PLATFORM_IDS } from "@/lib/store-platforms";

/** Platforms a reviewer can claim: every store platform + other/none. */
export const REVIEW_PLATFORMS = [...STORE_PLATFORM_IDS, "other", "none"] as const;
export type ReviewPlatform = (typeof REVIEW_PLATFORMS)[number];

export const REVIEW_STATUSES = ["pending", "approved", "rejected"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const REVIEW_SORTS = ["newest", "highest", "lowest", "helpful"] as const;
export type ReviewSort = (typeof REVIEW_SORTS)[number];

/** Mongo sort spec per public sort option (createdAt breaks ties). */
export function reviewSortSpec(sort: ReviewSort): Record<string, 1 | -1> {
  switch (sort) {
    case "highest":
      return { rating: -1, createdAt: -1 };
    case "lowest":
      return { rating: 1, createdAt: -1 };
    case "helpful":
      return { helpfulCount: -1, createdAt: -1 };
    case "newest":
    default:
      return { createdAt: -1 };
  }
}

// ── Validation ────────────────────────────────────────────────────────────────

export const reviewInputSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    title: z.string().trim().min(3).max(120),
    body: z.string().trim().min(10).max(2000),
    storePlatform: z.enum(REVIEW_PLATFORMS),
  })
  .strict();
export type ReviewInput = z.infer<typeof reviewInputSchema>;

export const publicReviewsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    // Contract max is 30 — clamp rather than error so an over-asking
    // client still gets a valid page.
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .transform((v) => Math.min(v, 30))
      .default(9),
    sort: z.enum(REVIEW_SORTS).default("newest"),
    platform: z.enum(REVIEW_PLATFORMS).optional(),
    minRating: z.coerce.number().int().min(1).max(5).optional(),
  })
  .strict();

export const adminReviewsQuerySchema = z
  .object({
    status: z.enum([...REVIEW_STATUSES, "all"] as const).default("pending"),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .transform((v) => Math.min(v, 100))
      .default(50),
  })
  .strict();

export const adminReviewPatchSchema = z
  .object({
    id: z.string().min(1).max(64),
    action: z.enum(["approve", "reject"]),
    rejectionReason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

// ── Spam guard ────────────────────────────────────────────────────────────────

export const MAX_REVIEW_URLS = 2;

// http(s)://…, www.… and bare domains on common TLDs (spam links are
// usually pasted without a scheme). One regex, one count per match.
const URL_PATTERN =
  /(?:https?:\/\/|www\.)[^\s]+|\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:com|net|org|io|co|xyz|info|biz|online|site|shop|store|app|dev|me|tv|cc|top|click|link)\b(?:\/[^\s]*)?/gi;

export function countUrls(text: string): number {
  if (!text) return 0;
  return text.match(URL_PATTERN)?.length ?? 0;
}

/** True when title + body together contain more than MAX_REVIEW_URLS links. */
export function exceedsReviewUrlLimit(title: string, body: string): boolean {
  return countUrls(`${title} ${body}`) > MAX_REVIEW_URLS;
}

// ── Snapshots ─────────────────────────────────────────────────────────────────

export const FALLBACK_DISPLAY_NAME = "Verified seller";

/**
 * Public display-name snapshot from the user's profile name. Blank names
 * fall back to a generic label — the email is NEVER used publicly.
 */
export function displayNameSnapshot(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  return trimmed ? trimmed.slice(0, 80) : FALLBACK_DISPLAY_NAME;
}

// ── Aggregate math ────────────────────────────────────────────────────────────

export type RatingDistribution = Record<"1" | "2" | "3" | "4" | "5", number>;

export interface ReviewAggregate {
  count: number;
  /** Mean rating rounded to 1 decimal; 0 when there are no reviews. */
  average: number;
  distribution: RatingDistribution;
}

export function emptyDistribution(): RatingDistribution {
  return { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
}

/** Build a distribution from raw rating values (out-of-range ignored). */
export function distributionFromRatings(ratings: Iterable<number>): RatingDistribution {
  const distribution = emptyDistribution();
  for (const rating of ratings) {
    if (Number.isInteger(rating) && rating >= 1 && rating <= 5) {
      distribution[String(rating) as keyof RatingDistribution] += 1;
    }
  }
  return distribution;
}

/**
 * Aggregate from a rating distribution (e.g. a $group by rating over all
 * approved reviews). Missing/garbage buckets count as 0.
 */
export function aggregateFromDistribution(
  input: Partial<Record<string, number>> | null | undefined
): ReviewAggregate {
  const distribution = emptyDistribution();
  let count = 0;
  let weighted = 0;
  for (const star of [1, 2, 3, 4, 5] as const) {
    const raw = input?.[String(star)];
    const n = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
    distribution[String(star) as keyof RatingDistribution] = n;
    count += n;
    weighted += star * n;
  }
  const average = count === 0 ? 0 : Math.round((weighted / count) * 10) / 10;
  return { count, average, distribution };
}

// ── Helpful votes ─────────────────────────────────────────────────────────────

/**
 * Pure toggle of a helpful vote over string user ids. The route performs
 * the same toggle atomically in MongoDB; this mirrors it for tests.
 */
export function toggleHelpful(
  helpfulBy: readonly string[],
  userId: string
): { helpful: boolean; helpfulBy: string[]; helpfulCount: number } {
  const unique = [...new Set(helpfulBy)];
  if (unique.includes(userId)) {
    const next = unique.filter((id) => id !== userId);
    return { helpful: false, helpfulBy: next, helpfulCount: next.length };
  }
  const next = [...unique, userId];
  return { helpful: true, helpfulBy: next, helpfulCount: next.length };
}

// ── Serializers ───────────────────────────────────────────────────────────────

/** Structural shape of a stored review (lean doc or plain object). */
export interface ReviewRecord {
  _id?: unknown;
  id?: unknown;
  userId?: unknown;
  teamId?: unknown;
  rating: number;
  title: string;
  body: string;
  storePlatform: string;
  status?: string;
  helpfulCount?: number;
  helpfulBy?: unknown[];
  verifiedPaid?: boolean;
  verifiedStore?: boolean;
  planSnapshot?: string;
  displayName?: string;
  moderatedBy?: unknown;
  moderatedAt?: Date | string | null;
  rejectionReason?: string | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

function idString(value: unknown): string {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

function isoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Public payload for an approved review. Internal fields (userId, teamId,
 * helpfulBy, status, moderation data, rejectionReason) never leave here.
 */
export function serializePublicReview(review: ReviewRecord) {
  return {
    id: idString(review._id ?? review.id),
    rating: review.rating,
    title: review.title,
    body: review.body,
    storePlatform: review.storePlatform,
    displayName: review.displayName?.trim() || FALLBACK_DISPLAY_NAME,
    verifiedPaid: review.verifiedPaid === true,
    verifiedStore: review.verifiedStore === true,
    planSnapshot: review.planSnapshot ?? "free",
    helpfulCount: Math.max(0, review.helpfulCount ?? 0),
    createdAt: isoString(review.createdAt),
  };
}

/**
 * The author's own view: public fields + moderation status. The internal
 * rejectionReason is deliberately NOT included.
 */
export function serializeOwnReview(review: ReviewRecord) {
  return {
    ...serializePublicReview(review),
    status: review.status ?? "pending",
    updatedAt: isoString(review.updatedAt),
  };
}

/** Moderation view for superAdmins (no author email — ids + snapshots). */
export function serializeAdminReview(review: ReviewRecord) {
  return {
    ...serializeOwnReview(review),
    userId: idString(review.userId),
    teamId: idString(review.teamId),
    rejectionReason: review.rejectionReason ?? null,
    moderatedBy: review.moderatedBy ? idString(review.moderatedBy) : null,
    moderatedAt: isoString(review.moderatedAt),
  };
}
