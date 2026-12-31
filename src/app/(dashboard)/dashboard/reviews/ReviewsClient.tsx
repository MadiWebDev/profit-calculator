"use client";

/**
 * Your review — write or edit the one review tied to your account.
 *
 * Loads GET /api/reviews/mine; submitting (POST /api/reviews) always
 * sends the review back to "pending" for a quick check before it is
 * public. Validation mirrors the API: rating 1–5, title 3–120 chars,
 * body 10–2000 chars, at most 2 links.
 */

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Star, XCircle } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { REVIEW_PLATFORM_OPTIONS } from "@/components/reviews/platform-label";

type ReviewStatus = "pending" | "approved" | "rejected";

interface OwnReview {
  id: string;
  rating: number;
  title: string;
  body: string;
  storePlatform: string;
  status: ReviewStatus;
  updatedAt: string | null;
}

const TITLE_MIN = 3;
const TITLE_MAX = 120;
const BODY_MIN = 10;
const BODY_MAX = 2000;
const MAX_URLS = 2;

// Mirrors countUrls in src/lib/reviews.ts (kept local so this client
// bundle does not pull in the server validation schemas).
const URL_PATTERN =
  /(?:https?:\/\/|www\.)[^\s]+|\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:com|net|org|io|co|xyz|info|biz|online|site|shop|store|app|dev|me|tv|cc|top|click|link)\b(?:\/[^\s]*)?/gi;

function countUrls(text: string): number {
  return text.match(URL_PATTERN)?.length ?? 0;
}

const selectClass =
  "w-full rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-3 py-2 text-sm text-[var(--color-foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]";

function statusBanner(status: ReviewStatus) {
  if (status === "pending") {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3 text-sm text-yellow-800 dark:border-yellow-900 dark:bg-yellow-950 dark:text-yellow-300"
      >
        <Clock className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
        Your review is waiting for approval. It will appear on the site once
        it has been checked.
      </div>
    );
  }
  if (status === "approved") {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-400"
      >
        <CheckCircle2 className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
        Your review is live on the site. Editing it sends it back for a quick
        check before the new version appears.
      </div>
    );
  }
  return (
    <div
      role="status"
      className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600 dark:border-red-900 dark:bg-red-950 dark:text-red-400"
    >
      <XCircle className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
      Your review was not approved. Edit it below and resubmit — please keep
      it about your own experience with GetProfitCalc.
    </div>
  );
}

export function ReviewsClient() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [existing, setExisting] = useState<OwnReview | null>(null);
  const [rating, setRating] = useState(0);
  const [hoverRating, setHoverRating] = useState(0);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [storePlatform, setStorePlatform] = useState("none");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch("/api/reviews/mine");
      if (!res.ok) throw new Error(`mine ${res.status}`);
      const data = await res.json();
      const review: OwnReview | null = data.review ?? null;
      setExisting(review);
      if (review) {
        setRating(review.rating);
        setTitle(review.title);
        setBody(review.body);
        setStorePlatform(review.storePlatform);
      }
    } catch {
      setLoadError("Your review could not be loaded. Please try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function validate(): boolean {
    const next: Record<string, string> = {};
    if (rating < 1 || rating > 5) next.rating = "Please pick a star rating.";
    const trimmedTitle = title.trim();
    if (trimmedTitle.length < TITLE_MIN || trimmedTitle.length > TITLE_MAX) {
      next.title = `Title must be ${TITLE_MIN}–${TITLE_MAX} characters.`;
    }
    const trimmedBody = body.trim();
    if (trimmedBody.length < BODY_MIN || trimmedBody.length > BODY_MAX) {
      next.body = `Review must be ${BODY_MIN}–${BODY_MAX} characters.`;
    }
    if (countUrls(`${trimmedTitle} ${trimmedBody}`) > MAX_URLS) {
      next.body = "Please remove extra links — reviews may contain at most 2 URLs.";
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSaved(false);
    setSubmitError(null);
    if (!validate()) return;
    setSubmitting(true);
    try {
      const res = await fetch("/api/reviews", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rating,
          title: title.trim(),
          body: body.trim(),
          storePlatform,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSubmitError(data.error ?? "Your review could not be saved. Please try again.");
        return;
      }
      setExisting(data.review);
      setSaved(true);
    } catch {
      setSubmitError("Your review could not be saved. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-[var(--color-foreground)]">Your review</h1>
        <p className="mt-1 text-sm text-[var(--color-muted-foreground)]">
          Tell other sellers how GetProfitCalc helps your store. One review
          per account; every review is checked before it appears on the site.
        </p>
      </div>

      {loading ? (
        <div role="status" aria-label="Loading your review" className="space-y-3">
          <span className="sr-only">Loading your review…</span>
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : loadError ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600 dark:border-red-900 dark:bg-red-950 dark:text-red-400"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
            {loadError}
          </span>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          {existing && statusBanner(existing.status)}
          {saved && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-400"
            >
              <CheckCircle2 className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
              Thanks — your review was saved and is waiting for approval.
            </div>
          )}

          <Card className="border-[var(--color-border)] bg-[var(--color-card)]">
            <CardHeader>
              <CardTitle className="text-lg">
                {existing ? "Edit your review" : "Write a review"}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={onSubmit} noValidate className="space-y-5">
                <fieldset>
                  <legend className="mb-2 text-sm font-medium text-[var(--color-foreground)]">
                    Your rating
                  </legend>
                  <div
                    role="radiogroup"
                    aria-label="Your rating"
                    className="flex items-center gap-1"
                    onMouseLeave={() => setHoverRating(0)}
                  >
                    {[1, 2, 3, 4, 5].map((star) => {
                      const active = star <= (hoverRating || rating);
                      return (
                        <label
                          key={star}
                          className="cursor-pointer rounded-md p-1 focus-within:ring-2 focus-within:ring-[var(--color-primary)]"
                          onMouseEnter={() => setHoverRating(star)}
                        >
                          <input
                            type="radio"
                            name="rating"
                            value={star}
                            checked={rating === star}
                            onChange={() => setRating(star)}
                            className="sr-only"
                            aria-label={`${star} ${star === 1 ? "star" : "stars"}`}
                          />
                          <Star
                            aria-hidden="true"
                            className={cn(
                              "h-8 w-8 transition-colors",
                              active
                                ? "fill-amber-400 text-amber-400"
                                : "fill-transparent text-[var(--color-border)]",
                            )}
                          />
                        </label>
                      );
                    })}
                    {rating > 0 && (
                      <span className="ml-2 text-sm text-[var(--color-muted-foreground)]">
                        {rating} out of 5
                      </span>
                    )}
                  </div>
                  {errors.rating && (
                    <p role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">
                      {errors.rating}
                    </p>
                  )}
                </fieldset>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <Label htmlFor="review-title">Title</Label>
                    <span className="text-xs text-[var(--color-muted-foreground)]">
                      {title.trim().length}/{TITLE_MAX}
                    </span>
                  </div>
                  <Input
                    id="review-title"
                    value={title}
                    maxLength={TITLE_MAX}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. Finally know my real profit per order"
                    aria-invalid={errors.title ? true : undefined}
                  />
                  {errors.title && (
                    <p role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">
                      {errors.title}
                    </p>
                  )}
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <Label htmlFor="review-body">Your review</Label>
                    <span className="text-xs text-[var(--color-muted-foreground)]">
                      {body.trim().length}/{BODY_MAX}
                    </span>
                  </div>
                  <Textarea
                    id="review-body"
                    value={body}
                    maxLength={BODY_MAX}
                    rows={6}
                    onChange={(e) => setBody(e.target.value)}
                    placeholder="What do you sell, and how does GetProfitCalc help? What changed for your store?"
                    aria-invalid={errors.body ? true : undefined}
                  />
                  {errors.body && (
                    <p role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">
                      {errors.body}
                    </p>
                  )}
                </div>

                <div>
                  <Label htmlFor="review-platform" className="mb-1.5 block">
                    Where do you sell?
                  </Label>
                  <select
                    id="review-platform"
                    className={selectClass}
                    value={storePlatform}
                    onChange={(e) => setStorePlatform(e.target.value)}
                  >
                    {REVIEW_PLATFORM_OPTIONS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>

                {submitError && (
                  <div
                    role="alert"
                    className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600 dark:border-red-900 dark:bg-red-950 dark:text-red-400"
                  >
                    <AlertTriangle className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                    {submitError}
                  </div>
                )}

                <Button type="submit" loading={submitting} loadingText="Saving…">
                  {existing ? "Save and resubmit for approval" : "Submit review"}
                </Button>
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  Your name from your profile is shown with the review — never
                  your email. Badges like “Verified paid plan” are added only
                  when they are true for your account.
                </p>
              </form>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
