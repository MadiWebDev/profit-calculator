import { describe, it, expect } from "vitest";
import { buildReviewsJsonLd, SOFTWARE_ID } from "@/lib/seo";

const review = (rating: number, title = "Real profit at last") => ({
  rating,
  title,
  body: "I finally see profit per order after COGS and ad spend.",
  displayName: "Ayesha K.",
  createdAt: "2026-12-20T10:00:00.000Z",
});

describe("buildReviewsJsonLd", () => {
  it("returns null when there are no approved reviews", () => {
    expect(buildReviewsJsonLd({ count: 0, average: 0 }, [])).toBeNull();
    expect(buildReviewsJsonLd(null, [review(5)])).toBeNull();
    expect(buildReviewsJsonLd(undefined, [])).toBeNull();
  });

  it("returns null for an unusable aggregate", () => {
    expect(buildReviewsJsonLd({ count: 3, average: 0 }, [review(5)])).toBeNull();
    expect(buildReviewsJsonLd({ count: 3, average: 5.5 }, [review(5)])).toBeNull();
    expect(buildReviewsJsonLd({ count: Number.NaN, average: 4 }, [])).toBeNull();
  });

  it("emits AggregateRating from the real aggregate", () => {
    const schema = buildReviewsJsonLd({ count: 12, average: 4.66 }, [review(5), review(4)]);
    expect(schema).not.toBeNull();
    expect(schema!["@type"]).toBe("SoftwareApplication");
    expect(schema!["@id"]).toBe(SOFTWARE_ID);
    expect(schema!.aggregateRating).toEqual({
      "@type": "AggregateRating",
      ratingValue: 4.7,
      reviewCount: 12,
      bestRating: 5,
      worstRating: 1,
    });
  });

  it("includes at most 5 reviews with author, date and rating", () => {
    const many = Array.from({ length: 8 }, (_, i) => review(5 - (i % 2), `Review ${i}`));
    const schema = buildReviewsJsonLd({ count: 8, average: 4.5 }, many);
    expect(schema!.review).toHaveLength(5);
    expect(schema!.review![0]).toEqual({
      "@type": "Review",
      author: { "@type": "Person", name: "Ayesha K." },
      datePublished: "2026-12-20",
      name: "Review 0",
      reviewBody: "I finally see profit per order after COGS and ad spend.",
      reviewRating: { "@type": "Rating", ratingValue: 5, bestRating: 5, worstRating: 1 },
    });
  });

  it("drops malformed reviews and omits the review key when none remain", () => {
    const schema = buildReviewsJsonLd({ count: 2, average: 3 }, [
      { rating: 9, title: "x", body: "y", displayName: "Z" },
      { rating: 3, title: "  ", body: "y", displayName: "Z" },
    ]);
    expect(schema).not.toBeNull();
    expect("review" in schema!).toBe(false);
  });
});
