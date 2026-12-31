import { Suspense } from "react";
import { ReviewsAdminClient } from "./ReviewsAdminClient";

export const dynamic = "force-dynamic";

export default function AdminReviewsPage() {
  return (
    <Suspense
      fallback={<div className="text-sm text-[var(--color-muted-foreground)]">Loading reviews…</div>}
    >
      <ReviewsAdminClient />
    </Suspense>
  );
}
