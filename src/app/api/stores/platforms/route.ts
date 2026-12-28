import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { platformConfiguredMap } from "@/lib/store-platforms";

/**
 * GET /api/stores/platforms
 *
 * Configured status for every store platform at once, so the onboarding
 * cards can show an "Upcoming" badge (blocked cursor, not selectable)
 * for platforms whose app-level env keys are not set yet, while keeping
 * every card visible. Booleans only — env var values and names never
 * leave the server here (the per-platform select-step probes remain the
 * place that names missing vars). WooCommerce (per-store keys) and
 * CSV/manual are always true.
 *
 * Authenticated, matching the neighbouring store routes: deployment
 * configuration is not published anonymously. No-store so adding keys
 * in the hosting dashboard takes effect on the next page load.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } }
    );
  }
  return NextResponse.json(
    { platforms: platformConfiguredMap() },
    { headers: { "Cache-Control": "private, no-store" } }
  );
}
