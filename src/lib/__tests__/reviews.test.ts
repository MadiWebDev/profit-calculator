import { describe, it, expect } from "vitest";
import { STORE_PLATFORM_IDS } from "@/lib/store-platforms";
import {
  REVIEW_PLATFORMS,
  aggregateFromDistribution,
  countUrls,
  displayNameSnapshot,
  distributionFromRatings,
  exceedsReviewUrlLimit,
  publicReviewsQuerySchema,
  reviewInputSchema,
  reviewSortSpec,
  serializeAdminReview,
  serializeOwnReview,
  serializePublicReview,
  toggleHelpful,
  type ReviewRecord,
} from "@/lib/reviews";

const validInput = {
  rating: 5,
  title: "Finally know my real profit",
  body: "Connected my store and the per-order profit numbers match my payouts.",
  storePlatform: "shopify",
};

describe("reviewInputSchema — validation limits", () => {
  it("accepts a valid review for every platform value", () => {
    for (const storePlatform of REVIEW_PLATFORMS) {
      expect(reviewInputSchema.safeParse({ ...validInput, storePlatform }).success).toBe(true);
    }
  });

  it("platform enum is exactly STORE_PLATFORM_IDS + other + none", () => {
    expect([...REVIEW_PLATFORMS]).toEqual([...STORE_PLATFORM_IDS, "other", "none"]);
    expect(reviewInputSchema.safeParse({ ...validInput, storePlatform: "magento" }).success).toBe(false);
  });

  it("rating must be an integer 1–5", () => {
    for (const rating of [0, 6, 4.5, -1, "5"]) {
      expect(reviewInputSchema.safeParse({ ...validInput, rating }).success).toBe(false);
    }
    for (const rating of [1, 3, 5]) {
      expect(reviewInputSchema.safeParse({ ...validInput, rating }).success).toBe(true);
    }
  });

  it("title is 3–120 chars after trim", () => {
    expect(reviewInputSchema.safeParse({ ...validInput, title: "ab" }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ ...validInput, title: "  ab  " }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ ...validInput, title: "abc" }).success).toBe(true);
    expect(reviewInputSchema.safeParse({ ...validInput, title: "x".repeat(120) }).success).toBe(true);
    expect(reviewInputSchema.safeParse({ ...validInput, title: "x".repeat(121) }).success).toBe(false);
  });

  it("body is 10–2000 chars after trim", () => {
    expect(reviewInputSchema.safeParse({ ...validInput, body: "too short" }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ ...validInput, body: "1234567890" }).success).toBe(true);
    expect(reviewInputSchema.safeParse({ ...validInput, body: "x".repeat(2000) }).success).toBe(true);
    expect(reviewInputSchema.safeParse({ ...validInput, body: "x".repeat(2001) }).success).toBe(false);
  });

  it("is strict — unknown fields (e.g. forged status/verified flags) are rejected", () => {
    expect(reviewInputSchema.safeParse({ ...validInput, status: "approved" }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ ...validInput, verifiedPaid: true }).success).toBe(false);
    expect(reviewInputSchema.safeParse({ ...validInput, helpfulCount: 999 }).success).toBe(false);
  });
});

describe("publicReviewsQuerySchema", () => {
  it("defaults page=1, limit=9, sort=newest", () => {
    const parsed = publicReviewsQuerySchema.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toMatchObject({ page: 1, limit: 9, sort: "newest" });
    }
  });

  it("clamps limit to the contract max of 30", () => {
    const parsed = publicReviewsQuerySchema.safeParse({ limit: "100" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.limit).toBe(30);
  });

  it("rejects bad sort/platform/minRating and unknown params", () => {
    expect(publicReviewsQuerySchema.safeParse({ sort: "random" }).success).toBe(false);
    expect(publicReviewsQuerySchema.safeParse({ platform: "magento" }).success).toBe(false);
    expect(publicReviewsQuerySchema.safeParse({ minRating: "6" }).success).toBe(false);
    expect(publicReviewsQuerySchema.safeParse({ status: "pending" }).success).toBe(false);
  });
});

describe("reviewSortSpec", () => {
  it("maps each sort with a createdAt tiebreak", () => {
    expect(reviewSortSpec("newest")).toEqual({ createdAt: -1 });
    expect(reviewSortSpec("highest")).toEqual({ rating: -1, createdAt: -1 });
    expect(reviewSortSpec("lowest")).toEqual({ rating: 1, createdAt: -1 });
    expect(reviewSortSpec("helpful")).toEqual({ helpfulCount: -1, createdAt: -1 });
  });
});

describe("aggregate math", () => {
  it("zero reviews → count 0, average 0, empty distribution", () => {
    expect(aggregateFromDistribution({})).toEqual({
      count: 0,
      average: 0,
      distribution: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
    });
    expect(aggregateFromDistribution(null).average).toBe(0);
    expect(aggregateFromDistribution(undefined).count).toBe(0);
  });

  it("computes count and 1-decimal average from the distribution", () => {
    const agg = aggregateFromDistribution({ "5": 3, "4": 1, "1": 1 });
    expect(agg.count).toBe(5);
    expect(agg.average).toBe(4); // (15+4+1)/5
    expect(agg.distribution).toEqual({ "1": 1, "2": 0, "3": 0, "4": 1, "5": 3 });
  });

  it("rounds the average to one decimal", () => {
    // (5+5+4)/3 = 4.666… → 4.7
    expect(aggregateFromDistribution({ "5": 2, "4": 1 }).average).toBe(4.7);
    // (5+4)/2 = 4.5
    expect(aggregateFromDistribution({ "5": 1, "4": 1 }).average).toBe(4.5);
  });

  it("ignores garbage buckets", () => {
    const agg = aggregateFromDistribution({ "5": 2, "9": 10, "3": -4 });
    expect(agg.count).toBe(2);
    expect(agg.average).toBe(5);
  });

  it("distributionFromRatings buckets valid ratings only", () => {
    expect(distributionFromRatings([5, 5, 4, 1, 0, 6, 3.5])).toEqual({
      "1": 1,
      "2": 0,
      "3": 0,
      "4": 1,
      "5": 2,
    });
  });
});

describe("spam URL guard", () => {
  it("counts scheme, www and bare-domain links", () => {
    expect(countUrls("no links here at all")).toBe(0);
    expect(countUrls("see https://example.com/page for details")).toBe(1);
    expect(countUrls("visit www.example.com or example.org today")).toBe(2);
    expect(countUrls("http://a.com http://b.com http://c.com")).toBe(3);
  });

  it("allows up to 2 URLs across title + body, blocks the third", () => {
    expect(exceedsReviewUrlLimit("Great tool", "I sell on example.com and love it here.")).toBe(false);
    expect(
      exceedsReviewUrlLimit("see example.com", "also www.other.com and third.io links here")
    ).toBe(true);
  });
});

describe("displayNameSnapshot", () => {
  it("uses the trimmed profile name", () => {
    expect(displayNameSnapshot("  Ayesha K.  ")).toBe("Ayesha K.");
  });

  it("falls back to a generic label, never an email", () => {
    expect(displayNameSnapshot("")).toBe("Verified seller");
    expect(displayNameSnapshot("   ")).toBe("Verified seller");
    expect(displayNameSnapshot(null)).toBe("Verified seller");
    expect(displayNameSnapshot(undefined)).toBe("Verified seller");
  });
});

describe("toggleHelpful", () => {
  it("adds a vote and increments the count", () => {
    expect(toggleHelpful([], "u1")).toEqual({ helpful: true, helpfulBy: ["u1"], helpfulCount: 1 });
    expect(toggleHelpful(["u1"], "u2")).toEqual({
      helpful: true,
      helpfulBy: ["u1", "u2"],
      helpfulCount: 2,
    });
  });

  it("removes an existing vote and decrements the count", () => {
    expect(toggleHelpful(["u1", "u2"], "u1")).toEqual({
      helpful: false,
      helpfulBy: ["u2"],
      helpfulCount: 1,
    });
  });

  it("dedupes so count always equals the voter list size", () => {
    const next = toggleHelpful(["u1", "u1"], "u2");
    expect(next.helpfulCount).toBe(next.helpfulBy.length);
  });
});

describe("serializers", () => {
  const record: ReviewRecord = {
    _id: "507f1f77bcf86cd799439011",
    userId: "507f1f77bcf86cd799439012",
    teamId: "507f1f77bcf86cd799439013",
    rating: 5,
    title: "Great",
    body: "Really useful for my store profits.",
    storePlatform: "shopify",
    status: "approved",
    helpfulCount: 3,
    helpfulBy: ["507f1f77bcf86cd799439014"],
    verifiedPaid: true,
    verifiedStore: true,
    planSnapshot: "growth",
    displayName: "Ayesha K.",
    moderatedBy: "507f1f77bcf86cd799439015",
    moderatedAt: new Date("2026-12-31T00:00:00.000Z"),
    rejectionReason: "internal note",
    createdAt: new Date("2026-12-30T00:00:00.000Z"),
    updatedAt: new Date("2026-12-31T00:00:00.000Z"),
  };

  it("public serializer exposes exactly the contract fields", () => {
    const pub = serializePublicReview(record);
    expect(Object.keys(pub).sort()).toEqual(
      [
        "id",
        "rating",
        "title",
        "body",
        "storePlatform",
        "displayName",
        "verifiedPaid",
        "verifiedStore",
        "planSnapshot",
        "helpfulCount",
        "createdAt",
      ].sort()
    );
    expect(pub.id).toBe("507f1f77bcf86cd799439011");
    expect(pub.createdAt).toBe("2026-12-30T00:00:00.000Z");
  });

  it("public serializer excludes every internal field", () => {
    const pub = serializePublicReview(record) as Record<string, unknown>;
    for (const field of ["userId", "teamId", "helpfulBy", "status", "moderatedBy", "moderatedAt", "rejectionReason", "_id"]) {
      expect(pub).not.toHaveProperty(field);
    }
  });

  it("own serializer adds status but never the rejectionReason", () => {
    const own = serializeOwnReview({ ...record, status: "rejected" }) as Record<string, unknown>;
    expect(own.status).toBe("rejected");
    expect(own).not.toHaveProperty("rejectionReason");
    expect(own).not.toHaveProperty("userId");
    expect(own).not.toHaveProperty("helpfulBy");
  });

  it("admin serializer includes moderation fields but no email-shaped data", () => {
    const admin = serializeAdminReview(record) as Record<string, unknown>;
    expect(admin.userId).toBe("507f1f77bcf86cd799439012");
    expect(admin.rejectionReason).toBe("internal note");
    expect(admin.moderatedBy).toBe("507f1f77bcf86cd799439015");
    expect(admin).not.toHaveProperty("email");
    expect(admin).not.toHaveProperty("helpfulBy");
  });
});
