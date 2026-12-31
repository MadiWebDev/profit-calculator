"use client";

/**
 * Review moderation — approve/reject/delete seller reviews.
 * Backed by GET/PATCH/DELETE /api/admin/reviews (superAdmin only,
 * enforced by the admin layout and the route). Inline confirms and
 * inline errors; no alert()/confirm().
 */

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, BadgeCheck, Check, Store, ThumbsUp, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ListSkeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { Stars } from "@/components/reviews/Stars";
import { reviewPlatformLabel } from "@/components/reviews/platform-label";

type Status = "pending" | "approved" | "rejected";
type Tab = Status | "all";

interface AdminReview {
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
  updatedAt: string | null;
  status: Status;
  userId: string;
  teamId: string;
  rejectionReason: string | null;
  moderatedBy: string | null;
  moderatedAt: string | null;
}

const PAGE_SIZE = 20;

const TABS: { id: Tab; label: string }[] = [
  { id: "pending", label: "Pending" },
  { id: "approved", label: "Approved" },
  { id: "rejected", label: "Rejected" },
  { id: "all", label: "All" },
];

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

function statusBadge(status: Status) {
  if (status === "approved") return <Badge variant="success">Approved</Badge>;
  if (status === "rejected") return <Badge variant="destructive">Rejected</Badge>;
  return <Badge variant="warning">Pending</Badge>;
}

export function ReviewsAdminClient() {
  const [tab, setTab] = useState<Tab>("pending");
  const [reviews, setReviews] = useState<AdminReview[]>([]);
  const [counts, setCounts] = useState<Record<Status, number>>({
    pending: 0,
    approved: 0,
    rejected: 0,
  });
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const load = useCallback(
    async (tabToLoad: Tab, pageToLoad: number) => {
      setLoading(true);
      setLoadError(null);
      try {
        const params = new URLSearchParams({
          status: tabToLoad,
          page: String(pageToLoad),
          limit: String(PAGE_SIZE),
        });
        const res = await fetch(`/api/admin/reviews?${params.toString()}`);
        if (!res.ok) throw new Error(`admin reviews ${res.status}`);
        const data = await res.json();
        // Last item on a page was moderated away — step back a page.
        if (data.reviews.length === 0 && pageToLoad > 1 && data.total > 0) {
          await load(tabToLoad, pageToLoad - 1);
          return;
        }
        setReviews(data.reviews);
        setCounts(data.counts);
        setPage(data.page);
        setPages(Math.max(1, data.pages));
        setTotal(data.total);
      } catch {
        setLoadError("Reviews could not be loaded. Please try again.");
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void load(tab, 1);
  }, [tab, load]);

  async function moderate(review: AdminReview, action: "approve" | "reject") {
    setBusyId(review.id);
    setActionError(null);
    try {
      const res = await fetch("/api/admin/reviews", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: review.id,
          action,
          ...(action === "reject" && rejectionReason.trim()
            ? { rejectionReason: rejectionReason.trim() }
            : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setActionError(data.error ?? "That change could not be saved. Please try again.");
        return;
      }
      setRejectingId(null);
      setRejectionReason("");
      await load(tab, page);
    } catch {
      setActionError("That change could not be saved. Please try again.");
    } finally {
      setBusyId(null);
    }
  }

  async function remove(review: AdminReview) {
    setBusyId(review.id);
    setActionError(null);
    try {
      const res = await fetch(`/api/admin/reviews?id=${encodeURIComponent(review.id)}`, {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setActionError(data.error ?? "That review could not be deleted. Please try again.");
        return;
      }
      setConfirmDeleteId(null);
      await load(tab, page);
    } catch {
      setActionError("That review could not be deleted. Please try again.");
    } finally {
      setBusyId(null);
    }
  }

  const tabCount = (id: Tab) =>
    id === "all" ? counts.pending + counts.approved + counts.rejected : counts[id];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-[var(--color-foreground)]">Reviews</h1>
        <p className="mt-1 text-sm text-[var(--color-muted-foreground)]">
          Seller reviews waiting for a check. Only approved reviews appear on
          the site and in the rating summary.
        </p>
      </div>

      <div role="tablist" aria-label="Review status" className="flex flex-wrap gap-2">
        {TABS.map(({ id, label }) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={cn(
              "rounded-full border px-4 py-1.5 text-sm font-medium transition-colors",
              tab === id
                ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                : "border-[var(--color-border)] bg-[var(--color-card)] text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]",
            )}
          >
            {label} ({tabCount(id)})
          </button>
        ))}
      </div>

      {actionError && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600 dark:border-red-900 dark:bg-red-950 dark:text-red-400"
        >
          <AlertTriangle className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
          {actionError}
        </div>
      )}

      {loading ? (
        <ListSkeleton rows={4} />
      ) : loadError ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600 dark:border-red-900 dark:bg-red-950 dark:text-red-400"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
            {loadError}
          </span>
          <Button variant="outline" size="sm" onClick={() => void load(tab, page)}>
            Try again
          </Button>
        </div>
      ) : reviews.length === 0 ? (
        <p className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)] p-6 text-center text-sm text-[var(--color-muted-foreground)]">
          No {tab === "all" ? "" : `${tab} `}reviews{total === 0 ? " yet" : " on this page"}.
        </p>
      ) : (
        <div className="space-y-4">
          {reviews.map((review) => {
            const created = formatDate(review.createdAt);
            const moderated = formatDate(review.moderatedAt);
            const busy = busyId === review.id;
            return (
              <Card key={review.id} className="border-[var(--color-border)] bg-[var(--color-card)]">
                <CardContent className="p-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Stars rating={review.rating} />
                    {statusBadge(review.status)}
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
                    <span className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)]">
                      <ThumbsUp className="h-3 w-3" aria-hidden="true" />
                      {review.helpfulCount} helpful
                    </span>
                  </div>

                  <h2 className="mt-2 font-semibold text-[var(--color-foreground)]">
                    {review.title}
                  </h2>
                  <p className="mt-1 whitespace-pre-line text-sm leading-relaxed text-[var(--color-muted-foreground)]">
                    {review.body}
                  </p>

                  <p className="mt-3 text-sm text-[var(--color-foreground)]">
                    {review.displayName}
                    <span className="text-[var(--color-muted-foreground)]">
                      {" "}
                      · plan: {review.planSnapshot}
                      {created ? ` · ${created}` : ""}
                      {moderated ? ` · moderated ${moderated}` : ""}
                    </span>
                  </p>
                  <p className="mt-1 break-all font-mono text-[11px] text-[var(--color-muted-foreground)]">
                    user {review.userId} · team {review.teamId}
                  </p>
                  {review.rejectionReason && (
                    <p className="mt-2 text-sm text-red-600 dark:text-red-400">
                      Rejection reason (internal): {review.rejectionReason}
                    </p>
                  )}

                  {rejectingId === review.id ? (
                    <div className="mt-4 space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-muted)] p-3">
                      <label
                        htmlFor={`reject-reason-${review.id}`}
                        className="block text-xs font-medium text-[var(--color-muted-foreground)]"
                      >
                        Reason (optional, internal only — the seller does not see it)
                      </label>
                      <Input
                        id={`reject-reason-${review.id}`}
                        value={rejectionReason}
                        maxLength={500}
                        onChange={(e) => setRejectionReason(e.target.value)}
                        placeholder="e.g. Not about GetProfitCalc"
                      />
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="destructive"
                          loading={busy}
                          loadingText="Rejecting…"
                          onClick={() => void moderate(review, "reject")}
                        >
                          Reject review
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => {
                            setRejectingId(null);
                            setRejectionReason("");
                          }}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : confirmDeleteId === review.id ? (
                    <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-600 dark:border-red-900 dark:bg-red-950 dark:text-red-400">
                      <span>Delete this review permanently?</span>
                      <Button
                        size="sm"
                        variant="destructive"
                        loading={busy}
                        loadingText="Deleting…"
                        onClick={() => void remove(review)}
                      >
                        Yes, delete
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <div className="mt-4 flex flex-wrap gap-2">
                      {review.status !== "approved" && (
                        <Button
                          size="sm"
                          loading={busy}
                          loadingText="Approving…"
                          onClick={() => void moderate(review, "approve")}
                        >
                          <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                          Approve
                        </Button>
                      )}
                      {review.status !== "rejected" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => {
                            setRejectingId(review.id);
                            setRejectionReason("");
                            setConfirmDeleteId(null);
                          }}
                        >
                          <X className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                          Reject
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        className="text-red-600 hover:bg-red-50 hover:text-red-700 dark:text-red-400 dark:hover:bg-red-950"
                        onClick={() => {
                          setConfirmDeleteId(review.id);
                          setRejectingId(null);
                        }}
                      >
                        <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                        Delete
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {pages > 1 && (
        <div className="flex items-center justify-center gap-3 text-sm text-[var(--color-muted-foreground)]">
          <Button
            variant="outline"
            size="sm"
            disabled={loading || page <= 1}
            onClick={() => void load(tab, page - 1)}
          >
            Previous
          </Button>
          <span>
            Page {page} of {pages} · {total} {total === 1 ? "review" : "reviews"}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || page >= pages}
            onClick={() => void load(tab, page + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </div>
  );
}
