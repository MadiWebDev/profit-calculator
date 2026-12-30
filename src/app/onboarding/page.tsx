import { Suspense } from "react";
import { Loader2 } from "lucide-react";
import { platformConfiguredMap } from "@/lib/store-platforms";
import { OnboardingClient } from "./OnboardingClient";

// Platform availability is server-known config (which app keys are
// deployed). Reading it here means the first paint already shows
// Shopify/WooCommerce/CSV enabled and the rest labelled Upcoming —
// no all-disabled flash while a client fetch resolves.
export const dynamic = "force-dynamic";

export default function OnboardingPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-[var(--color-muted)] flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-[var(--color-primary)]" />
      </div>
    }>
      <OnboardingClient initialPlatformStatus={platformConfiguredMap()} />
    </Suspense>
  );
}
