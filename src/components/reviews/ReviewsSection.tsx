"use client";

/**
 * "What sellers say" — public reviews from real approved reviews only.
 *
 * Fetches GET /api/reviews on mount (below the fold; lazy-loaded via
 * ReviewsSectionLazy so it stays out of first-load JS). When there are
 * no approved reviews yet it says so plainly and invites the first
 * one — no placeholder ratings, ever.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, BadgeCheck, Store, ThumbsUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Stars } from "./Stars";
import { REVIEW_PLATFORM_OPTIONS, reviewPlatformLabel } from "./platform-label";

interface PublicReview {
  id: string;
  rating: number;
  title: string;
  body: string;
  storePlatform: string;
  displayName: string;
  verifiedPaid: boolean;
  verifiedStore: boolean;
  planSnapshot: string;
  helpfulCount: number;
  createdAt: string | null;
}

interface Aggregate {
  count: number;
  average: number;
  distribution: Record<string, number>;
}

type Sort = "newest" | "highest" | "lowest" | "helpful";

const PAGE_SIZE = 9;

const selectClass =
  "rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-3 py-2 text-sm text-[var(--color-foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]";

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("en", {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

function SectionShell({ children }: { children: React.ReactNode }) {
  return (
    <section className="border-t border-[var(--color-border)] py-12 sm:py-16">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mb-8 text-center sm:mb-10">
          <h2 className="mb-3 text-2xl font-bold text-[var(--color-foreground)] sm:text-3xl">
            What sellers say
          </h2>
          <p className="mx-auto max-w-xl text-sm text-[var(--color-muted-foreground)] sm:text-base">
            Real reviews from GetProfitCalc sellers. Every review is checked
            before it appears here.
          </p>
        </div>
        {children}
      </div>
    </section>
  );
}

function ReviewsSkeleton() {
  return (
    <div role="status" aria-label="Loading reviews">
      <span className="sr-only">Loading reviews…</span>
      <div className="mx-auto mb-8 h-36 max-w-2xl animate-pulse rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)] p-6">
        <Skeleton className="mb-3 h-10 w-24" />
        <Skeleton className="h-4 w-48" />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="space-y-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5"
          >
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-5 w-3/4" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-2/3" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ReviewsSection() {
  const [status, setStatus] = useState<"loading" | "error" | "ready">("loading");
  const [reviews, setReviews] = useState<PublicReview[]>([]);
  const [aggregate, setAggregate] = useState<Aggregate | null>(null);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sort, setSort] = useState<Sort>("newest");
  const [platform, setPlatform] = useState("");
  const [minRating, setMinRating] = useState("");
  const [helpfulBusy, setHelpfulBusy] = useState<string | null>(null);
  const [voted, setVoted] = useState<Record<string, boolean>>({});
  const [signInPrompt, setSignInPrompt] = useState(false);
  const [helpfulError, setHelpfulError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const hasLoadedRef = useRef(false);

  const load = useCallback(
    async (pageToLoad: number, append: boolean) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      if (append) setLoadingMore(true);
      // Skeleton only on first load; filter changes keep the current
      // reviews on screen until the new page arrives.
      else if (!hasLoadedRef.current) setStatus("loading");
      const params = new URLSearchParams({
        page: String(pageToLoad),
        limit: String(PAGE_SIZE),
        sort,
      });
      if (platform) params.set("platform", platform);
      if (minRating) params.set("minRating", minRating);
      try {
        const res = await fetch(`/api/reviews?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`reviews ${res.status}`);
        const data = await res.json();
        setReviews((prev) => (append ? [...prev, ...data.reviews] : data.reviews));
        setAggregate(data.aggregate);
        setPage(data.page);
        setPages(data.pages);
        hasLoadedRef.current = true;
        setStatus("ready");
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        if (!append && !hasLoadedRef.current) setStatus("error");
        else setHelpfulError("Reviews could not be refreshed. Please try again.");
      } finally {
        if (append) setLoadingMore(false);
      }
    },
    [sort, platform, minRating],
  );

  useEffect(() => {
    void load(1, false);
    return () => abortRef.current?.abort();
  }, [load]);

  async function toggleHelpful(review: PublicReview) {
    setHelpfulBusy(review.id);
    setHelpfulError(null);
    try {
      const res = await fetch(`/api/reviews/${review.id}/helpful`, { method: "POST" });
      if (res.status === 401) {
        setSignInPrompt(true);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setHelpfulError(data.error ?? "Could not save your vote. Please try again.");
        return;
      }
      setReviews((prev) =>
        prev.map((r) => (r.id === review.id ? { ...r, helpfulCount: data.helpfulCount } : r)),
      );
      setVoted((prev) => ({ ...prev, [review.id]: data.helpful === true }));
    } catch {
      setHelpfulError("Could not save your vote. Please try again.");
    } finally {
      setHelpfulBusy(null);
    }
  }

  if (status === "loading") {
    return (
      <SectionShell>
        <ReviewsSkeleton />
      </SectionShell>
    );
  }

  if (status === "error" || !aggregate) {
    return (
      <SectionShell>
        <div className="mx-auto max-w-xl rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)] p-6 text-center">
          <AlertTriangle
            className="mx-auto mb-3 h-6 w-6 text-[var(--color-muted-foreground)]"
            aria-hidden="true"
          />
          <p className="mb-4 text-sm text-[var(--color-muted-foreground)]">
            Reviews could not be loaded right now.
          </p>
          <Button variant="outline" onClick={() => void load(1, false)}>
            Try again
          </Button>
        </div>
      </SectionShell>
    );
  }

  if (aggregate.count === 0) {
    return (
      <SectionShell>
        <div className="mx-auto max-w-xl rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)] p-6 text-center sm:p-8">
          <p className="mb-5 text-base text-[var(--color-foreground)]">
            No reviews yet — be the first to share how GetProfitCalc helps
            your store.
          </p>
          <Button asChild>
            <Link href="/dashboard/reviews">Write a review</Link>
          </Button>
        </div>
      </SectionShell>
    );
  }

  const filtersActive = platform !== "" || minRating !== "";

  return (
    <SectionShell>
      {/* Summary — real approved reviews only */}
      <div className="mx-auto mb-8 flex max-w-2xl flex-col items-center gap-6 rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)] p-6 sm:flex-row sm:gap-10">
        <div className="text-center">
          <p className="text-5xl font-extrabold text-[var(--color-foreground)]">
            {aggregate.average.toFixed(1)}
          </p>
          <Stars rating={aggregate.average} className="mt-2 justify-center" starClassName="h-5 w-5" />
          <p className="mt-2 text-sm text-[var(--color-muted-foreground)]">
            {aggregate.count} {aggregate.count === 1 ? "review" : "reviews"}
          </p>
        </div>
        <div className="w-full flex-1 space-y-1.5">
          {[5, 4, 3, 2, 1].map((star) => {
            const count = aggregate.distribution[String(star)] ?? 0;
            const pct = aggregate.count > 0 ? Math.round((count / aggregate.count) * 100) : 0;
            return (
              <div key={star} className="flex items-center gap-2 text-sm">
                <span className="w-8 flex-shrink-0 text-[var(--color-muted-foreground)]">
                  {star} ★
                </span>
                <span
                  className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--color-muted)]"
                  role="img"
                  aria-label={`${count} ${count === 1 ? "review" : "reviews"} rated ${star} out of 5`}
                >
                  <span
                    className="block h-full rounded-full bg-amber-400"
                    style={{ width: `${pct}%` }}
                  />
                </span>
                <span className="w-10 flex-shrink-0 text-right text-[var(--color-muted-foreground)]">
                  {count}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Filters */}
      <div className="mb-6 flex flex-wrap items-end justify-center gap-3">
        <label className="flex flex-col gap-1 text-xs font-medium text-[var(--color-muted-foreground)]">
          Sort by
          <select
            className={selectClass}
            value={sort}
            onChange={(e) => setSort(e.target.value as Sort)}
          >
            <option value="newest">Newest first</option>
            <option value="highest">Highest rated</option>
            <option value="lowest">Lowest rated</option>
            <option value="helpful">Most helpful</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-[var(--color-muted-foreground)]">
          Store platform
          <select
            className={selectClass}
            value={platform}
            onChange={(e) => setPlatform(e.target.value)}
          >
            <option value="">All platforms</option>
            {REVIEW_PLATFORM_OPTIONS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-[var(--color-muted-foreground)]">
          Minimum rating
          <select
            className={selectClass}
            value={minRating}
            onChange={(e) => setMinRating(e.target.value)}
          >
            <option value="">Any rating</option>
            {[5, 4, 3, 2, 1].map((star) => (
              <option key={star} value={star}>
                {star} stars &amp; up
              </option>
            ))}
          </select>
        </label>
        <Button asChild variant="outline">
          <Link href="/dashboard/reviews">Write a review</Link>
        </Button>
      </div>

      {signInPrompt && (
        <p
          role="status"
          className="mx-auto mb-6 max-w-xl rounded-lg border border-[var(--color-border)] bg-[var(--color-muted)] px-4 py-3 text-center text-sm text-[var(--color-foreground)]"
        >
          Please{" "}
          <Link href="/auth/login" className="font-semibold text-[var(--color-primary)] underline underline-offset-2">
            sign in
          </Link>{" "}
          to mark a review as helpful.
        </p>
      )}
      {helpfulError && (
        <p
          role="alert"
          className="mx-auto mb-6 max-w-xl rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-center text-sm text-red-600 dark:border-red-900 dark:bg-red-950 dark:text-red-400"
        >
          {helpfulError}
        </p>
      )}

      {reviews.length === 0 ? (
        <div className="mx-auto max-w-xl rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)] p-6 text-center">
          <p className="mb-4 text-sm text-[var(--color-muted-foreground)]">
            No reviews match those filters yet.
          </p>
          {filtersActive && (
            <Button
              variant="outline"
              onClick={() => {
                setPlatform("");
                setMinRating("");
              }}
            >
              Clear filters
            </Button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {reviews.map((review) => {
            const date = formatDate(review.createdAt);
            return (
              <Card key={review.id} className="border-[var(--color-border)] bg-[var(--color-card)]">
                <CardContent className="flex h-full flex-col p-5">
                  <Stars rating={review.rating} />
                  <h3 className="mt-2 font-semibold text-[var(--color-foreground)]">
                    {review.title}
                  </h3>
                  <p className="mt-1.5 flex-1 whitespace-pre-line text-sm leading-relaxed text-[var(--color-muted-foreground)]">
                    {review.body}
                  </p>
                  <div className="mt-4 flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{reviewPlatformLabel(review.storePlatform)}</Badge>
                    {review.verifiedPaid && (
                      <Badge variant="success">
                        <BadgeCheck className="mr-1 h-3 w-3" aria-hidden="true" />
                        Verified paid plan
                      </Badge>
                    )}
                    {review.verifiedStore && (
                      <Badge variant="success">
                        <Store className="mr-1 h-3 w-3" aria-hidden="true" />
                        Verified store
                      </Badge>
                    )}
                  </div>
                  <p className="mt-3 text-sm font-medium text-[var(--color-foreground)]">
                    {review.displayName}
                    {date && (
                      <span className="font-normal text-[var(--color-muted-foreground)]">
                        {" "}
                        · {date}
                      </span>
                    )}
                  </p>
                  <div className="mt-3">
                    <Button
                      variant="outline"
                      size="sm"
                      aria-pressed={voted[review.id] === true}
                      loading={helpfulBusy === review.id}
                      onClick={() => void toggleHelpful(review)}
                    >
                      <ThumbsUp className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      Helpful ({review.helpfulCount})
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {page < pages && (
        <div className="mt-8 text-center">
          <Button
            variant="outline"
            loading={loadingMore}
            loadingText="Loading…"
            onClick={() => void load(page + 1, true)}
          >
            Load more reviews
          </Button>
        </div>
      )}
    </SectionShell>
  );
}
