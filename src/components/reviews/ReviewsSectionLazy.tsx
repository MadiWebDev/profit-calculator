"use client";

/**
 * Below-the-fold lazy loader for the reviews section, following the
 * Footer CurrencyConverter pattern: the section's code stays out of
 * every page's first-load bundle and loads as its own chunk.
 */
import dynamic from "next/dynamic";

const ReviewsSection = dynamic(
  () => import("./ReviewsSection").then((m) => m.ReviewsSection),
  {
    ssr: false,
    loading: () => (
      <section
        aria-hidden="true"
        className="border-t border-[var(--color-border)] py-12 sm:py-16"
      >
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <div className="mx-auto mb-8 h-10 w-64 animate-pulse rounded-md bg-[var(--color-muted)]" />
          <div className="mx-auto h-36 max-w-2xl animate-pulse rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)]" />
        </div>
      </section>
    ),
  },
);

export function ReviewsSectionLazy() {
  return <ReviewsSection />;
}
