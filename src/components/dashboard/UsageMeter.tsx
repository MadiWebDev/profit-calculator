"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Crown } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  BILLING_URL,
  visibleUsageMeters,
  type UsageMeterData,
} from "@/lib/plan-limit-client";
import { planDisplayName } from "@/lib/plan-copy";
import { PLAN_ORDER, type PlanId } from "@/lib/plans";

interface UsageResponse {
  plan: string;
  planSource: string;
  /** Trial window — only present when planSource === "trial". */
  trialEndsAt?: string | null;
  daysLeft?: number | null;
  meters: UsageMeterData[];
  upgradeUrl: string;
}

function formatResetDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  // Reset boundary is UTC (1st of next month) — format in UTC so the
  // date shown is the date the counter actually resets.
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Sidebar usage meter — warns near a limit, shows an upgrade CTA at
 * the cap. Refetches on route change and window focus so an import,
 * connect or upgrade is reflected without a full reload. The CTA
 * lands on Settings → Billing & Plan (same target as every 402).
 */
export function UsageMeter() {
  const [data, setData] = useState<UsageResponse | null>(null);
  const pathname = usePathname();

  const refetch = useCallback(() => {
    let cancelled = false;
    fetch("/api/usage")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: UsageResponse | null) => {
        if (!cancelled && j) setData(j);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Route change (including first mount) — usage may have moved.
  useEffect(() => refetch(), [refetch, pathname]);

  // Returning to the tab — a sync/upgrade may have landed meanwhile.
  useEffect(() => {
    const onFocus = () => refetch();
    const onVisible = () => {
      if (document.visibilityState === "visible") refetch();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refetch]);

  if (!data) return null;

  const visible = visibleUsageMeters(data.meters ?? []);
  const isTrial = data.planSource === "trial";
  const isGrace = data.planSource === "grace";
  // Trial/grace labels stay visible even when no meter warns (e.g. an
  // unlimited-orders plan in grace) — the label is the warning.
  if (visible.length === 0 && !isTrial && !isGrace) return null;

  const anyExhausted = visible.some((m) => m.exhausted);
  const anyWarn = visible.some((m) => m.warn);

  // The plan label is the account's actual plan — NOT the entitlement
  // level. During the 7-day trial getEffectivePlan returns growth-level
  // LIMITS (deliberate: trial users evaluate the full product), but the
  // account's plan is Free — the sidebar chip, the trial banner and
  // Settings all say "Free". Calling it a "Growth plan" here was the
  // contradiction users saw. During a trial, say so plainly instead.
  const planName = (PLAN_ORDER as string[]).includes(data.plan)
    ? planDisplayName(data.plan as PlanId)
    : data.plan;
  const planLabel = isTrial ? "Free plan" : `${planName} plan`;
  const trialDaysLeft =
    typeof data.daysLeft === "number" && data.daysLeft > 0 ? data.daysLeft : null;

  return (
    <div className="rounded-xl border border-[var(--color-border)] p-3 space-y-2.5">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-[var(--color-foreground)]">
          {planLabel}
        </p>
        {anyExhausted && (
          <span className="text-[10px] font-semibold uppercase tracking-wide text-red-600 dark:text-red-400">
            Limit reached
          </span>
        )}
      </div>
      {isTrial && (
        <p className="text-[11px] text-[var(--color-muted-foreground)]">
          Free trial — Growth limits
          {trialDaysLeft !== null
            ? ` · ${trialDaysLeft} ${trialDaysLeft === 1 ? "day" : "days"} left`
            : ""}
        </p>
      )}
      {isGrace && (
        <p className="text-[11px] text-amber-600 dark:text-amber-400">
          Payment past due — {planName} limits during the grace period.{" "}
          <Link href={BILLING_URL} className="font-semibold underline">
            Update payment
          </Link>
        </p>
      )}
      {visible.map((m) => {
        const resetDate = m.key === "orders" ? formatResetDate(m.resetAt) : null;
        return (
          <div key={m.key}>
            <div className="flex items-center justify-between text-xs mb-1">
              <span className="text-[var(--color-muted-foreground)]">{m.label}</span>
              <span
                className={cn(
                  "font-medium tabular-nums",
                  m.exhausted
                    ? "text-red-600 dark:text-red-400"
                    : m.warn
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-[var(--color-muted-foreground)]"
                )}
              >
                {m.notIncluded
                  ? "Not included"
                  : m.unlimited
                    ? `${m.used} / ∞`
                    : `${m.used} / ${m.limit}`}
              </span>
            </div>
            {!m.unlimited && !m.notIncluded && (
              <div
                className="h-1.5 rounded-full bg-[var(--color-muted)] overflow-hidden"
                role="progressbar"
                aria-valuenow={Math.round(m.ratio * 100)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={`${m.label} usage`}
              >
                <div
                  className={cn(
                    "h-full rounded-full transition-all",
                    m.exhausted
                      ? "bg-red-500"
                      : m.warn
                        ? "bg-amber-500"
                        : "bg-[var(--color-primary)]"
                  )}
                  style={{ width: `${Math.min(100, Math.round(m.ratio * 100))}%` }}
                />
              </div>
            )}
            {m.notIncluded && m.used > 0 && (
              <p className="text-[11px] text-red-600 dark:text-red-400 mt-0.5">
                {m.used} connected — sync paused on this plan.
              </p>
            )}
            {m.key === "orders" && m.overLimit && (
              <p className="text-[11px] text-red-600 dark:text-red-400 mt-0.5">
                Over limit — new imports paused
                {resetDate ? `. Resets ${resetDate}.` : "."}
              </p>
            )}
            {m.key === "orders" && m.exhausted && !m.overLimit && resetDate && (
              <p className="text-[11px] text-red-600 dark:text-red-400 mt-0.5">
                New imports paused. Resets {resetDate}.
              </p>
            )}
          </div>
        );
      })}

      {(anyExhausted || anyWarn) && (
        <Link
          href={data.upgradeUrl || BILLING_URL}
          className={cn(
            "flex items-center justify-center gap-1.5 w-full rounded-lg px-3 py-1.5",
            "text-xs font-semibold text-white",
            "bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600",
            "transition-colors"
          )}
        >
          <Crown className="h-3.5 w-3.5" />
          {anyExhausted ? "Upgrade to continue" : "Upgrade for more"}
        </Link>
      )}
    </div>
  );
}
