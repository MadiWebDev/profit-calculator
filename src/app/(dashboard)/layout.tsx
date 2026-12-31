import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { getAccountStatus, type TrialInfo } from "@/lib/trial";
import { getTeamRole } from "@/lib/permissions";
import { getEffectivePlan, getUsage } from "@/lib/entitlements";
import { planDisplayName } from "@/lib/plan-copy";
import { BILLING_URL } from "@/lib/plan-limit-client";
import { DashboardSidebar } from "@/components/dashboard/DashboardSidebar";
import { DashboardTopbar } from "@/components/dashboard/DashboardTopbar";
import { NotificationBell } from "@/components/dashboard/NotificationBell";
import { CurrencySelector } from "@/components/dashboard/CurrencySelector";
import { CurrencyConverter } from "@/components/currency/CurrencyConverter";
import { RoleProvider } from "@/components/dashboard/RoleContext";
import type { UserRole, UserPlan, TeamRole } from "@/components/dashboard/RoleContext";
import { ArchivedGate } from "@/components/billing/ArchivedWall";
import { TrialBanner } from "@/components/billing/TrialBanner";
import { OnboardingModal } from "@/components/dashboard/OnboardingModal";
import type { Metadata } from "next";

// Private app area — never indexed (SEO Phase 1: the dashboard was
// linked sitewide and 302s to /auth/login for logged-out visitors).
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

function fmtDate(d: Date | null | undefined): string | null {
  return d
    ? d.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })
    : null;
}

/**
 * Account-state banner above the dashboard: past-due grace, past-due
 * ended, cancelled-and-ended, scheduled cancellation. Each states
 * what plan is in force now, until when, and the one action that
 * fixes it. Trial state keeps its own TrialBanner.
 */
function AccountBanner({
  info,
  overLimitSummary,
}: {
  info: TrialInfo;
  overLimitSummary: string | null;
}) {
  const prev = info.previousPlan ? planDisplayName(info.previousPlan) : null;
  const graceEnd = fmtDate(info.graceEndsAt);
  const cancelAt = fmtDate(info.scheduledCancelAt);

  let message: string | null = null;
  let cta = "Manage billing";
  if (info.status === "past_due") {
    message =
      `Payment failed — your ${prev ?? planDisplayName(info.plan)} plan stays active` +
      (graceEnd ? ` until ${graceEnd}` : " during the grace period") +
      ". Update your payment method to keep it.";
    cta = "Update payment method";
  } else if (info.status === "past_due_ended") {
    message =
      `Payment failed${prev ? ` and your ${prev} plan has ended` : ""} — you're now on the Free plan` +
      (overLimitSummary ? `. ${overLimitSummary}` : "") +
      ". Update your payment method or resubscribe to restore paid limits.";
    cta = "Update payment method";
  } else if (info.status === "cancelled" && info.plan === "free") {
    message =
      `${prev ? `Your ${prev} subscription has ended` : "Your subscription has ended"} — you're now on the Free plan` +
      (overLimitSummary ? `. ${overLimitSummary}` : "") +
      ". Resubscribe any time to restore paid limits.";
    cta = "Resubscribe";
  } else if (info.scheduledCancelAt) {
    message =
      `Your ${prev ?? planDisplayName(info.plan)} plan is scheduled to cancel` +
      (cancelAt ? ` on ${cancelAt}` : "") +
      ". Paid limits stay active until then; after that you'll move to the Free plan and anything over Free limits will pause (nothing is deleted).";
    cta = "Manage billing";
  }
  if (!message) return null;

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
    >
      <span className="min-w-0 flex-1">{message}</span>
      <Link href={BILLING_URL} className="shrink-0 font-semibold underline">
        {cta}
      </Link>
    </div>
  );
}

/**
 * One-line over-limit summary for ended accounts now on Free, e.g.
 * "Over Free limits: 3 connected stores (limit 1) — excess sync is
 * paused, nothing is deleted." Null when within limits or on error.
 */
async function overLimitSummary(teamId: string): Promise<string | null> {
  try {
    const [effective, usage] = await Promise.all([
      getEffectivePlan(teamId),
      getUsage(teamId),
    ]);
    const l = effective.limits;
    const parts: string[] = [];
    if (l.ordersPerMonth > 0 && usage.ordersThisMonth > l.ordersPerMonth)
      parts.push(`${usage.ordersThisMonth} orders this month (limit ${l.ordersPerMonth}) — new imports paused`);
    if (l.stores >= 0 && usage.stores > l.stores)
      parts.push(`${usage.stores} connected stores (limit ${l.stores}) — excess store sync paused`);
    if (usage.adPlatforms > l.adPlatforms)
      parts.push(
        l.adPlatforms === 0
          ? `${usage.adPlatforms} ad platform${usage.adPlatforms === 1 ? "" : "s"} connected (not included on Free) — ad sync paused`
          : `${usage.adPlatforms} ad platforms (limit ${l.adPlatforms}) — excess ad sync paused`
      );
    if (usage.teamMembers > l.teamMembers)
      parts.push(`${usage.teamMembers} team members (limit ${l.teamMembers})`);
    if (parts.length === 0) return null;
    return `Over ${planDisplayName(effective.plan)} limits: ${parts.join("; ")}. Nothing is deleted.`;
  } catch {
    return null;
  }
}

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!session?.user) redirect("/auth/login");
  // S1: a session that has not completed 2FA cannot render any dashboard
  // page — send it to the verify step instead (API routes enforce this too).
  // Team-enforced enrolment takes precedence: a member who must set up
  // 2FA goes to the setup page, not the verify page (they have no secret
  // yet, so a code prompt would be a dead end).
  const su = session.user as { twoFactorPending?: boolean; twoFactorSetupRequired?: boolean };
  if (su.twoFactorSetupRequired) {
    redirect("/auth/2fa-setup");
  }
  if (su.twoFactorPending) {
    redirect("/auth/2fa-verify");
  }

  const user = session.user as {
    id?: string | null;
    name?: string | null;
    email?: string | null;
    plan?: UserPlan;
    role?: UserRole;
    isAdmin?: boolean;
    teamRole?: string | null;
    teamId?: string | null;
  };

  const teamId: string = user.teamId ?? "";

  // The caller's team membership role. Resolved FRESH from the DB —
  // the JWT copy (src/lib/auth.ts) goes stale on promotion/demotion/
  // removal, and gating nav on a stale or missing value is how the
  // Team/Billing/API items disappeared for workspace owners. The JWT
  // value is only a fallback if the DB read fails; the server still
  // enforces permissions on every API request regardless.
  const jwtTeamRole: TeamRole | null =
    user.teamRole === "owner" || user.teamRole === "admin" ||
    user.teamRole === "member" || user.teamRole === "viewer"
      ? user.teamRole
      : null;
  let teamRole: TeamRole | null = jwtTeamRole;
  if (teamId && user.id) {
    try {
      teamRole = await getTeamRole(teamId, user.id);
    } catch {
      teamRole = jwtTeamRole;
    }
  }

  // ── Trial / archival / authoritative live plan check (reads DB every request) ──
  const trialInfo = teamId
    ? await getAccountStatus(teamId)
    : null;

  const role: UserRole = user.role ?? "user";
  // Always prefer the fresh DB plan from Subscription / Team over stale JWT session
  const plan: UserPlan = (trialInfo?.plan as UserPlan) || user.plan || "free";

  const isArchived = trialInfo?.isArchived ?? false;
  const isTrialing = trialInfo?.status === "trialing";

  // ── Archived gate: wall everywhere except allowlisted settings paths ────
  // Settings/billing (and the export link) stay reachable so payment
  // can be fixed and data taken out without upgrading first. The
  // layout has no pathname, so ArchivedGate makes the allowlist call
  // client-side; data APIs still independently 402 for archived
  // accounts.
  if (isArchived) {
    return (
      <RoleProvider role={role} plan={plan} teamRole={teamRole}>
        <ArchivedGate
          trialEndedAt={trialInfo?.trialEndsAt}
          userName={user.name ?? undefined}
          userEmail={user.email ?? undefined}
          teamId={teamId || undefined}
          paddleCustomerId={trialInfo?.paddleCustomerId}
          reason={trialInfo?.archivedReason ?? null}
          previousPlan={trialInfo?.previousPlan ?? null}
        >
          {children}
        </ArchivedGate>
      </RoleProvider>
    );
  }

  // Over-limit summary only for ended accounts now on Free — the one
  // state where "what paused?" needs answering in the banner.
  const endedOnFree =
    trialInfo &&
    (trialInfo.status === "past_due_ended" ||
      (trialInfo.status === "cancelled" && trialInfo.plan === "free"));
  const summary = endedOnFree && teamId ? await overLimitSummary(teamId) : null;

  return (
    <RoleProvider role={role} plan={plan} teamRole={teamRole}>
      <div className="flex h-screen overflow-hidden bg-[var(--color-background)]">
        {/* Pre-paint sidebar width: applies the persisted wide-collapse
            choice (localStorage "gpc-sidebar-wide-collapsed") to the
            --sidebar-w variable BEFORE the sidebar paints, so a collapsed
            user never sees a flash of the expanded width. The same key
            lives in src/components/dashboard/DashboardSidebar.tsx — keep
            the two in sync. Runs only on dashboard pages. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              'try{if(localStorage.getItem("gpc-sidebar-wide-collapsed")==="1"){document.documentElement.style.setProperty("--sidebar-w","4.5rem")}}catch(e){}',
          }}
        />
        {/* Desktop sidebar */}
        <div className="hidden lg:flex lg:flex-shrink-0">
          <DashboardSidebar
            userName={user.name ?? "User"}
            userEmail={user.email ?? ""}
            plan={plan}
            role={role}
            teamRole={teamRole}
            isAdmin={user.isAdmin === true}
            collapsible
          />
        </div>

        {/* Main content area */}
        <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
          {/* Account-state banner (past due / ended / scheduled cancel) */}
          {trialInfo && (
            <AccountBanner info={trialInfo} overLimitSummary={summary} />
          )}

          {/* Trial banner — sits above the mobile topbar */}
          {isTrialing && trialInfo && (
            <TrialBanner
              daysLeft={trialInfo.daysLeft}
              userEmail={user.email ?? undefined}
              teamId={teamId || undefined}
            />
          )}

          {/* Mobile topbar */}
          <DashboardTopbar
            userName={user.name ?? "User"}
            userEmail={user.email ?? ""}
            plan={plan}
            role={role}
            teamRole={teamRole}
            isAdmin={user.isAdmin === true}
          />

          {/* Desktop topbar strip */}
          <div className="hidden lg:flex items-center justify-end gap-2 px-6 py-3 border-b border-[var(--color-border)] bg-[var(--color-card)] flex-shrink-0">
            <CurrencyConverter />
            <CurrencySelector size="md" />
            <NotificationBell />
          </div>

          {/* Page content */}
          <main className="flex-1 overflow-y-auto">
            <div className="mx-auto max-w-7xl px-4 sm:px-6 py-6 lg:py-8">
              {children}
            </div>
          </main>
        </div>
      </div>
      {/* Blocking onboarding modal (first dashboard visit): mounts on the
          dashboard layout, gated on session + team + onboardingCompleted.
          No team yet → the user is on /onboarding, not here. */}
      <OnboardingModal />
    </RoleProvider>
  );
}
