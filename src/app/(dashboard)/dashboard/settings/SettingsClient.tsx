"use client";

import { useState, useEffect, useMemo } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import {
  CreditCard, Store, Zap, AlertTriangle, CheckCircle2,
  RefreshCw, Plus, User, Bell, Key, ExternalLink, Lock,
  Globe, Clock, Shield, ArrowRight, Check, Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Spinner } from "@/components/ui/spinner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn, formatCurrency } from "@/lib/utils";
import { useRole } from "@/components/dashboard/RoleContext";
import { getTiers } from "@/lib/tiers";
import type { PricingInterval } from "@/lib/tiers";
import { useSession } from "next-auth/react";
import { usePaddlePricing } from "@/hooks/usePaddlePricing";
import { useAsyncAction } from "@/hooks/use-async-action";
import { CURRENCIES as ALL_CURRENCIES, useCurrency } from "@/components/dashboard/CurrencyContext";
import { platformIcon, platformLabel } from "@/lib/store-platforms";
import { planFeatureStrings, planDisplayName } from "@/lib/plan-copy";
import { PLAN_LIMITS, PLAN_ORDER, type PlanId } from "@/lib/plans";
import {
  PlanLimitNotice,
  planLimitFromErrorKey,
  readPlanLimit,
  type PlanLimitInfo,
} from "@/lib/plan-limit-client";

// ── Static data ───────────────────────────────────────────────────────────────
// TIERS is NOT loaded at module level — getTiers() reads env vars and would
// throw during module evaluation if price IDs are missing. It's called lazily
// inside the component via useMemo instead.

// Interval toggle config — mirrors PricingClient exactly
const INTERVALS: { iv: PricingInterval; label: string; saving: string | null }[] = [
  { iv: "month",      label: "Monthly",    saving: null    },
  { iv: "quarter",    label: "Quarterly",  saving: "−10%"  },
  { iv: "semiannual", label: "Semiannual", saving: "−15%"  },
  { iv: "year",       label: "Annual",     saving: "−20%"  },
];

// ── Types ─────────────────────────────────────────────────────────────────────

interface AdAccountRow {
  id:          string;
  platform:    string;
  accountId:   string;
  accountName: string;
  currency:    string;
  syncStatus:  string;
  syncError?:  string;
  lastSyncAt?: string;
}

interface SettingsData {
  team: { name: string; plan: string; currency: string; timezone: string; trialEndsAt?: string } | null;
  subscription: {
    plan: string; status: string; interval: string;
    currentPeriodEnd?: string; cancelAtPeriodEnd: boolean;
    amount: number; currency: string; trialEndsAt?: string;
    hasPaddleSubscription?: boolean;
    scheduledChangeAction?: string; scheduledChangeAt?: string;
  } | null;
  stores: {
    id: string; name: string; platform: string;
    syncStatus: string; syncError?: string; lastSyncAt?: string; ordersCount: number; domain?: string;
  }[];
  adAccounts: AdAccountRow[];
  user: { name: string; email: string; image?: string; phone?: string; displayCurrency?: string | null; timezone?: string | null; onboardingCompleted?: boolean };
}

type Tab = "profile" | "billing" | "stores" | "ad-accounts" | "notifications";

// ── Small UI helpers ──────────────────────────────────────────────────────────

function TabButton({ active, onClick, children }: {
  active: boolean; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "px-4 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap",
        active
          ? "bg-[var(--color-primary)]/10 text-[var(--color-primary)]"
          : "text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)] hover:bg-[var(--color-muted)]"
      )}
    >
      {children}
    </button>
  );
}

function Toggle({ checked, onChange, disabled }: {
  checked: boolean; onChange: () => void; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onChange}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]",
        checked ? "bg-[var(--color-primary)]" : "bg-[var(--color-border)]",
        disabled && "cursor-not-allowed opacity-50"
      )}
    >
      <span className={cn(
        "pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow transition-transform",
        checked ? "translate-x-4" : "translate-x-0"
      )} />
    </button>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export function SettingsClient({
  data,
  userPlan,
  accountStatus,
  userEmail,
  teamId,
  paddleCustomerId,
}: {
  data: SettingsData;
  /** Effective/display plan from getAccountStatus (Free once paid access ended). */
  userPlan: string;
  accountStatus?: {
    status: string;
    graceEndsAt: string | null;
    scheduledCancelAt: string | null;
    previousPlan: string | null;
  };
  userEmail?: string;
  teamId?: string;
  paddleCustomerId?: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { role, canManageBilling } = useRole();

  const defaultTab: Tab = canManageBilling ? "billing" : "profile";
  const [tab, setTab] = useState<Tab>(defaultTab);

  // ── Ad accounts state ─────────────────────────────────────────────────────

  const [adSyncActive, updateAdSyncActive] = useState<string | null>(null);
  const [adAccountSuccess, setAdAccountSuccess] = useState<string | null>(null);

  // ── Global feedback ───────────────────────────────────────────────────────
  const [error,   setError]   = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  // Plan-limit (402) feedback is persistent — it carries the upgrade
  // action, so it never auto-expires like the transient banners.
  const [planLimit, setPlanLimit] = useState<PlanLimitInfo | null>(null);

  const setFeedback = (type: "ok" | "err", msg: string) => {
    setPlanLimit(null);
    if (type === "ok") { setSuccess(msg); setError(null); }
    else               { setError(msg);   setSuccess(null); }
    setTimeout(() => { setSuccess(null); setError(null); }, 5000);
  };

  const setPlanFeedback = (info: PlanLimitInfo) => {
    setError(null);
    setSuccess(null);
    setPlanLimit(info);
  };

  // ── ?tab= query param ─────────────────────────────────────────────────────
  // Syncs the URL query param into tab state on mount — a genuine external-system sync.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    const tabParam = searchParams.get("tab") as Tab | null;
    const valid: Tab[] = ["profile", "billing", "stores", "ad-accounts", "notifications"];
    if (tabParam && valid.includes(tabParam)) {
      setTab(tabParam);
      const url = new URL(window.location.href);
      url.searchParams.delete("tab");
      window.history.replaceState({}, "", url.toString());
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */

  // OAuth redirect back — reads one-time query params into state on mount.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    const connected = searchParams.get("connected");
    const account   = searchParams.get("account");
    if (connected) {
      const platformLabels: Record<string, string> = {
        meta: "Meta Ads",
        google: "Google Ads",
        tiktok: "TikTok Ads",
        pinterest: "Pinterest Ads",
        snapchat: "Snapchat Ads",
      };
      const label = platformLabels[connected] || `${connected.toUpperCase()} Ads`;
      setTab("ad-accounts");
      setAdAccountSuccess(account
        ? `${label} "${account}" connected successfully!`
        : `${label} connected successfully!`);
      const url = new URL(window.location.href);
      url.searchParams.delete("connected");
      url.searchParams.delete("account");
      window.history.replaceState({}, "", url.toString());
    }
    const err = searchParams.get("error");
    if (err) {
      setTab("ad-accounts");
      const planInfo = planLimitFromErrorKey(err);
      if (planInfo) {
        // Ad-connect plan errors stay until acted on, with the
        // upgrade link — not a 5-second toast.
        setPlanFeedback(planInfo);
      } else {
        setFeedback("err", `Connection error: ${err.replace(/_/g, " ")}`);
      }
      const url = new URL(window.location.href);
      url.searchParams.delete("error");
      window.history.replaceState({}, "", url.toString());
    }
    // Post-checkout landing: Paddle's successUrl is
    // /dashboard/settings?upgraded=1. The success toast fires here, on
    // the landing page — a toast fired before navigation would vanish.
    // The param is stripped so a refresh doesn't re-toast.
    if (searchParams.get("upgraded")) {
      toast.success("Payment successful — your subscription is now active.");
      const url = new URL(window.location.href);
      url.searchParams.delete("upgraded");
      window.history.replaceState({}, "", url.toString());
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */

  // ── Billing — Paddle.js (mirrors PricingClient exactly) ──────────────────
  const [upgradeInterval, setUpgradeInterval] = useState<PricingInterval>("month");
  const [cancelling,     setCancelling]     = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [endNowDialogOpen, setEndNowDialogOpen] = useState(false);
  const [cancelTiming, setCancelTiming] = useState<"next_billing_period" | "immediately">(
    "next_billing_period"
  );
  // Applied from the cancel API response so the plan card reflects the
  // outcome immediately, without waiting for router.refresh() to land.
  const [cancelOverride, setCancelOverride] = useState<{
    cancelAtPeriodEnd?: boolean;
    currentPeriodEnd?: string;
    status?: string;
    scheduledChangeAction?: string;
    scheduledChangeAt?: string;
  } | null>(null);
  const [portalLoading,  setPortalLoading]  = useState(false);

  // Lazy — avoids module-level getTiers() which runs before client env vars are inlined
  const tiers = useMemo(() => getTiers(), []);
  // Effective/display plan (server-resolved): an ex-Pro/Growth account
  // whose paid access ended is Free here, so upgrade cards show and it
  // can resubscribe — never the raw subscription plan.
  const currentPlan = userPlan || "free";

  const {
    pricesLoaded,
    openingTier,
    paddleLoading,
    openCheckout,
    getDisplayPrice,
    getBillingLabel,
  } = usePaddlePricing(tiers, undefined, paddleCustomerId);

  const anyOpening = openingTier !== null;

  const handleSubscribe = (tierId: string) => {
    const tier = tiers.find((t) => t.id === tierId);
    if (!tier) return;
    openCheckout(tier, upgradeInterval, {
      userEmail,
      teamId,
      onComplete: () => router.refresh(),
    });
  };

  // ── Store state ───────────────────────────────────────────────────────────
  const [storeSyncActive, updateStoreSyncActive] = useState<string | null>(null);

  // Effective usage/limits — drives the Add Store cap prompt and the
  // Slack entitlement (trial = Growth limits even though plan is Free).
  const [usageInfo, setUsageInfo] = useState<{
    storesUsed: number;
    storesLimit: number;
    slackAlerts: boolean;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/usage")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled || !j) return;
        const storesMeter = (j.meters ?? []).find(
          (m: { key: string }) => m.key === "stores"
        );
        setUsageInfo({
          storesUsed: storesMeter?.used ?? j.usage?.stores ?? 0,
          storesLimit: storesMeter?.limit ?? j.limits?.stores ?? -1,
          slackAlerts: Boolean(j.limits?.slackAlerts),
        });
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  // At the store cap, Add Store shows the upgrade prompt instead of
  // sending the user into an OAuth flow that will 402 at the end.
  const handleAddStore = () => {
    if (
      usageInfo &&
      usageInfo.storesLimit >= 0 &&
      usageInfo.storesUsed >= usageInfo.storesLimit
    ) {
      const needed = usageInfo.storesUsed + 1;
      const upgradeTo =
        PLAN_ORDER.find((plan) => {
          const limit = PLAN_LIMITS[plan].stores;
          return limit === -1 || limit >= needed;
        }) ?? null;
      setPlanFeedback({
        message: `You've reached your plan's limit of ${usageInfo.storesLimit} connected store${usageInfo.storesLimit === 1 ? "" : "s"} (${usageInfo.storesUsed} used). Upgrade or disconnect a store first.`,
        upgradeTo,
        upgradeLabel: upgradeTo ? `Upgrade to ${planDisplayName(upgradeTo)}` : "Upgrade",
        upgradeUrl: "/dashboard/settings?tab=billing",
        action: "stores.connect",
        limit: usageInfo.storesLimit,
        used: usageInfo.storesUsed,
        plan: null,
        planSource: null,
      });
      setTab("stores");
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    router.push("/onboarding");
  };

  // ── Profile state ─────────────────────────────────────────────────────────
  const [displayName,   setDisplayName]   = useState(data.user.name);
  // Optional WhatsApp number for admin campaigns (E.164). Empty = no number on file.
  const [phone,         setPhone]         = useState(data.user.phone ?? "");

  // ── Display currency state ──────────────────────────────────────────────
  // Your own saved preference ("": Automatic — detect from location).
  // Changing it never affects teammates; the team workspace currency
  // (below) is only the fallback for members with no preference.
  const { update: updateSession } = useSession();
  const {
    currency: activeCurrency,
    detectedCurrency,
    setCurrency,
  } = useCurrency();
  const [pickedCurrency, setPickedCurrency] = useState(data.user.displayCurrency ?? "");
  const [currencySearch, setCurrencySearch] = useState("");
  // LOCKED after onboarding: once the user has a displayCurrency saved,
  // the card below becomes read-only (the API rejects any further write
  // with 400 CURRENCY_LOCKED). While unset, the first save locks it in.
  const currencyLocked = Boolean(data.user.displayCurrency);
  const timezoneLocked = Boolean(data.user.timezone);

  // The detected country's display name for the "Detected from your
  // location" line (e.g. PK → "Pakistan").
  const detectedCountryName = useMemo(() => {
    if (!detectedCurrency?.country) return null;
    try {
      return new Intl.DisplayNames(["en"], { type: "region" }).of(detectedCurrency.country)
        ?? detectedCurrency.country;
    } catch {
      return detectedCurrency.country;
    }
  }, [detectedCurrency]);

  // Searchable selector options — the current choice stays selectable
  // even when the search text hides it.
  const filteredCurrencies = useMemo(() => {
    const q = currencySearch.trim().toLowerCase();
    const list = q
      ? ALL_CURRENCIES.filter((c) =>
          c.code.toLowerCase().includes(q) ||
          c.name.toLowerCase().includes(q) ||
          c.label.toLowerCase().includes(q))
      : ALL_CURRENCIES;
    if (pickedCurrency && !list.some((c) => c.code === pickedCurrency)) {
      const def = ALL_CURRENCIES.find((c) => c.code === pickedCurrency);
      return def ? [def, ...list] : list;
    }
    return list;
  }, [currencySearch, pickedCurrency]);

  // ── Notifications state ───────────────────────────────────────────────────
  const [notifPrefs, setNotifPrefs] = useState({
    email_goal_behind: true,
    email_margin_drop: true,
    email_sync_error:  true,
    slack_goal_behind: false,
    slack_margin_drop: false,
  });
  const [slackWebhook,  setSlackWebhook]  = useState("");
  const [testingSlack,  setTestingSlack]  = useState(false);
  const [notifsLoaded,  setNotifsLoaded]  = useState(false);

  useEffect(() => {
    if (tab !== "notifications" || notifsLoaded) return;
    (async () => {
      try {
        const res = await fetch("/api/settings/notifications");
        if (res.ok) {
          const j = await res.json();
          setNotifPrefs({
            email_goal_behind: j.email_goal_behind ?? true,
            email_margin_drop: j.email_margin_drop ?? true,
            email_sync_error:  j.email_sync_error  ?? true,
            slack_goal_behind: j.slack_goal_behind ?? false,
            slack_margin_drop: j.slack_margin_drop ?? false,
          });
          setSlackWebhook(j.slackWebhookUrl ?? "");
          setNotifsLoaded(true);
        }
      } catch { /* non-fatal */ }
    })();
  }, [tab, notifsLoaded]);

  // ── Actions ───────────────────────────────────────────────────────────────

  const saveProfileAction = useAsyncAction(async () => {
    if (!displayName.trim()) return;
    try {
      const res = await fetch("/api/user", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: displayName.trim(), phone: phone.trim() }),
      });
      if (res.ok) { setFeedback("ok", "Profile updated."); router.refresh(); }
      else { const j = await res.json(); setFeedback("err", j.error ?? "Save failed."); }
    } catch { setFeedback("err", "Save failed. Check your connection and try again."); }
  });

  const saveProfile = () => {
    void saveProfileAction.run();
  };

  // ── Display currency actions ────────────────────────────────────────────
  // Save the SIGNED-IN user's own preference via PATCH /api/user — only
  // while unset (the first save LOCKS it; the API rejects any later
  // write with 400 CURRENCY_LOCKED, and the card above renders
  // read-only). There is no reset any more: clearing a locked currency
  // would defeat the lock. After save the session is refreshed with
  // useSession().update() and the provider is re-pointed without a
  // second write (persist: false — a session-only view pick).
  const persistCurrency = async (code: string) => {
    try {
      const res = await fetch("/api/user", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayCurrency: code }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setFeedback("err", j.error ?? "Save failed.");
        return;
      }
      await updateSession();
      setCurrency(code, { persist: false });
      setFeedback(
        "ok",
        `Display currency saved — money figures now show in ${code}. This is now locked and cannot be changed.`,
      );
      router.refresh();
    } catch {
      setFeedback("err", "Save failed. Check your connection and try again.");
    }
  };

  const saveCurrencyAction = useAsyncAction(async () => {
    if (!pickedCurrency) return;
    await persistCurrency(pickedCurrency);
  });

  const saveNotifsAction = useAsyncAction(async () => {
    try {
      const res = await fetch("/api/settings/notifications", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...notifPrefs, slackWebhookUrl: slackWebhook }),
      });
      if (res.ok) setFeedback("ok", "Notification preferences saved.");
      else { const j = await res.json(); setFeedback("err", j.error ?? "Save failed."); }
    } catch { setFeedback("err", "Save failed. Check your connection and try again."); }
  });

  const saveNotifications = () => {
    void saveNotifsAction.run();
  };

  const confirmCancelSubscription = async (
    effectiveFrom: "next_billing_period" | "immediately" = cancelTiming
  ) => {
    if (cancelling) return;
    setCancelling(true); setError(null);
    try {
      const res = await fetch("/api/billing/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ effectiveFrom }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok) {
        // The API explains the exact outcome (scheduled date, already
        // canceled, or no paid subscription found) — show that, not a
        // generic line.
        setFeedback("ok", j.message ?? "Subscription cancelled. Access continues until period end.");
        const scheduled = (j.cancelAtPeriodEnd ?? effectiveFrom !== "immediately") as boolean;
        setCancelOverride({
          cancelAtPeriodEnd: scheduled,
          currentPeriodEnd: j.currentPeriodEnd ?? undefined,
          status:
            j.status ??
            (effectiveFrom === "immediately" ? "cancelled" : undefined),
          // Keep the scheduled-change fields in step so an immediate
          // end doesn't still read as "cancellation scheduled".
          scheduledChangeAction: scheduled ? "cancel" : "",
          scheduledChangeAt: scheduled ? (j.currentPeriodEnd ?? undefined) : undefined,
        });
        setCancelDialogOpen(false);
        setEndNowDialogOpen(false);
        router.refresh();
      } else {
        setFeedback("err", j.error ?? "Cancellation failed. Please try again.");
      }
    } finally {
      setCancelling(false);
      setCancelDialogOpen(false);
      setEndNowDialogOpen(false);
    }
  };

  const openPortal = async () => {
    setPortalLoading(true); setError(null);
    try {
      const returnUrl = `${window.location.origin}/dashboard/settings`;
      const res = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ returnUrl }),
      });
      const json = await res.json();
      if (!res.ok || !json.url) throw new Error(json.error ?? "Could not open billing portal.");
      window.location.href = json.url;
    } catch (err) {
      setFeedback("err", err instanceof Error ? err.message : "Could not open billing portal.");
    } finally { setPortalLoading(false); }
  };

  const syncStore = async (storeId: string) => {
    updateStoreSyncActive(storeId);
    try {
      const res = await fetch(`/api/stores/${storeId}/sync`, { method: "POST" });
      const planInfo = await readPlanLimit(res);
      if (planInfo) { setPlanFeedback(planInfo); return; }
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setFeedback("err", j.error ?? "Store sync could not be started.");
        return;
      }
      setFeedback("ok", "Store sync started.");
      router.refresh();
    } catch {
      setFeedback("err", "Store sync could not be started. Check your connection and try again.");
    } finally { updateStoreSyncActive(null); }
  };

  const [disconnectingStoreId, setDisconnectingStoreId] = useState<string | null>(null);
  const [storeToDisconnect, setStoreToDisconnect] = useState<{ id: string; name: string } | null>(null);
  const confirmDisconnectStore = async () => {
    if (!storeToDisconnect || disconnectingStoreId) return;
    const storeId = storeToDisconnect.id;
    setDisconnectingStoreId(storeId);
    try {
      const res = await fetch(`/api/stores/${storeId}`, { method: "DELETE" });
      if (res.ok) {
        setFeedback("ok", "Store disconnected successfully.");
        router.refresh();
      } else {
        const j = await res.json().catch(() => ({}));
        setFeedback("err", j.error ?? "Failed to disconnect store.");
      }
    } catch {
      setFeedback("err", "Failed to disconnect store.");
    } finally {
      setDisconnectingStoreId(null);
      setStoreToDisconnect(null);
    }
  };

  const [connectingPlatform, setConnectingPlatform] = useState<string | null>(null);

  const connectAdPlatform = async (platform: string, label: string) => {
    setConnectingPlatform(platform); setError(null);
    try {
      const res = await fetch(`/api/ad-accounts/${platform}/auth`, { method: "POST" });
      const planInfo = await readPlanLimit(res);
      if (planInfo) {
        // Persistent: the user needs the upgrade action, not a toast.
        setPlanFeedback(planInfo);
        setConnectingPlatform(null);
        return;
      }
      const j   = await res.json().catch(() => ({}));
      if (res.ok && j.oauthUrl) { window.location.href = j.oauthUrl; }
      else { setFeedback("err", j.error ?? j.message ?? `${label} OAuth not configured.`); setConnectingPlatform(null); }
    } catch {
      setFeedback("err", `Failed to initiate ${label} connection.`);
      setConnectingPlatform(null);
    }
  };

  const connectTikTok = () => connectAdPlatform("tiktok", "TikTok Ads");
  const connectingTikTok = connectingPlatform === "tiktok";

  const syncAdAccount = async (adAccountId: string) => {
    updateAdSyncActive(adAccountId);
    try {
      const res = await fetch("/api/ad-accounts/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adAccountId }),
      });
      const planInfo = await readPlanLimit(res);
      if (planInfo) { setPlanFeedback(planInfo); return; }
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setFeedback("err", j.error ?? "Ad account sync could not be started.");
        return;
      }
      setFeedback("ok", "Ad account sync started.");
      router.refresh();
    } catch {
      setFeedback("err", "Ad account sync could not be started. Check your connection and try again.");
    } finally { updateAdSyncActive(null); }
  };

  const [disconnectingAdAccountId, setDisconnectingAdAccountId] = useState<string | null>(null);
  const [adAccountToDisconnect, setAdAccountToDisconnect] = useState<{ id: string; name: string } | null>(null);
  const confirmDisconnectAdAccount = async () => {
    if (!adAccountToDisconnect || disconnectingAdAccountId) return;
    const adAccountId = adAccountToDisconnect.id;
    setDisconnectingAdAccountId(adAccountId);
    try {
      const res = await fetch(`/api/ad-accounts/${adAccountId}`, { method: "DELETE" });
      if (res.ok) {
        setFeedback("ok", "Ad account disconnected successfully.");
        router.refresh();
      } else {
        const j = await res.json().catch(() => ({}));
        setFeedback("err", j.error ?? "Failed to disconnect ad account.");
      }
    } catch {
      setFeedback("err", "Failed to disconnect ad account.");
    } finally {
      setDisconnectingAdAccountId(null);
      setAdAccountToDisconnect(null);
    }
  };

  const testSlack = async () => {
    if (!slackWebhook) return;
    setTestingSlack(true);
    try {
      const res = await fetch("/api/notifications/slack-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ webhookUrl: slackWebhook }),
      });
      const planInfo = await readPlanLimit(res);
      if (planInfo) setPlanFeedback(planInfo);
      else if (res.ok) setFeedback("ok", "Slack test message sent!");
      else {
        const j = await res.json().catch(() => ({}));
        setFeedback("err", j.error ?? "Failed to send Slack test.");
      }
    } finally { setTestingSlack(false); }
  };

  // ── Derived ───────────────────────────────────────────────────────────────

  const sub        = data.subscription
    ? { ...data.subscription, ...(cancelOverride ?? {}) }
    : data.subscription;
  const isTrialing = sub?.status === "trialing";
  // Scheduled cancellation: effective date is the scheduled change
  // date when present, else the period end. Once that date has
  // passed the plan has ended even if the status never flipped
  // (missed webhook) — present Free, not the ended plan.
  const scheduledEnd = sub?.scheduledChangeAt ?? sub?.currentPeriodEnd;
  const scheduledCancel = Boolean(
    sub && (sub.cancelAtPeriodEnd || sub.scheduledChangeAction === "cancel")
  );
  const scheduledPassed = Boolean(
    scheduledCancel && scheduledEnd && new Date(scheduledEnd).getTime() <= Date.now()
  );
  const scheduledFuture = scheduledCancel && !scheduledPassed;
  // Past due beyond grace: server status is authoritative — payment
  // failed, paid access ended, account is on Free.
  const pastDueEnded = accountStatus?.status === "past_due_ended";
  const pastDueGrace = accountStatus?.status === "past_due";
  // Cancellation effective (immediate, or scheduled date passed): the
  // paid plan no longer applies — present Free as the current plan,
  // not the ended plan's features as if they were still entitlements.
  const planEnded =
    pastDueEnded ||
    scheduledPassed ||
    (sub?.status === "cancelled" && !scheduledFuture);
  // Display plan = effective plan, with the just-cancelled override
  // applied immediately (prop still holds the pre-cancel plan until
  // the server refresh lands).
  const displayPlan = planEnded ? "free" : currentPlan;
  const previousPlanName = accountStatus?.previousPlan
    ? planDisplayName(accountStatus.previousPlan as PlanId)
    : sub?.plan
      ? planDisplayName(sub.plan as PlanId)
      : null;
  // Human label for the status badge — never show the raw enum
  // (e.g. "Past_due"). A scheduled cancellation outranks the
  // underlying Paddle status.
  const statusLabel = pastDueEnded
    ? "Payment failed — ended"
    : planEnded
      ? "Ended"
      : scheduledFuture
        ? "Cancellation scheduled"
        : ({
          active:    "Active",
          trialing:  "Trial",
          past_due:  "Past due",
          cancelled: "Cancelled",
          paused:    "Paused",
        } as Record<string, string>)[sub?.status ?? ""] ??
        (sub?.status ?? "").replace(/_/g, " ");

  // The 7-day trial lives on the team, not on a Subscription — an
  // account that never paid has no Subscription row, so the Billing
  // tab would show no trial state at all even while the dashboard
  // banner counts the trial down. Same source (team.trialEndsAt) and
  // same whole-day rule as getAccountStatus in src/lib/trial.ts.
  const teamTrialDaysLeft = data.team?.trialEndsAt
    ? Math.ceil((new Date(data.team.trialEndsAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24))
    : 0;
  const teamTrialLive = !sub && teamTrialDaysLeft > 0;
  // Slack follows the effective entitlement (trial/grace included),
  // falling back to the display plan until usage loads.
  const slackEntitled =
    usageInfo?.slackAlerts ?? ["growth", "pro"].includes(displayPlan);

  const intervalLabel: Record<string, string> = {
    monthly:    "mo",
    quarterly:  "3 mo",
    semiannual: "6 mo",
    annual:     "yr",
  };

  const tabs: { key: Tab; label: string }[] = [
    { key: "profile",       label: "Profile" },
    { key: "billing",       label: "Billing & Plan" },
    { key: "stores",        label: "Connected Stores" },
    { key: "ad-accounts",   label: "Ad Accounts" },
    { key: "notifications", label: "Notifications" },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-[var(--color-foreground)]">Settings</h1>
        <p className="text-sm text-[var(--color-muted-foreground)] mt-0.5">
          Manage your account and billing preferences.
        </p>
      </div>

      {/* Alert banners */}
      {planLimit && (
        <PlanLimitNotice info={planLimit} onDismiss={() => setPlanLimit(null)} />
      )}
      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-lg bg-red-50 dark:bg-red-950 border border-red-200 px-4 py-3 text-sm text-red-600">
          <AlertTriangle className="h-4 w-4 flex-shrink-0" />{error}
          <button className="ml-auto" onClick={() => setError(null)} aria-label="Dismiss error">✕</button>
        </div>
      )}
      {success && (
        <div role="status" className="flex items-center gap-2 rounded-lg bg-green-50 dark:bg-green-950 border border-green-200 px-4 py-3 text-sm text-green-700">
          <CheckCircle2 className="h-4 w-4 flex-shrink-0" />{success}
          <button className="ml-auto" onClick={() => setSuccess(null)} aria-label="Dismiss message">✕</button>
        </div>
      )}

      {/* Tab bar */}
      <div className="md:flex grid grid-cols-3 items-center gap-1 border-b border-[var(--color-border)] pb-5 mb-2 overflow-x-auto">
        {tabs.map((t) => (
          <TabButton key={t.key} active={tab === t.key} onClick={() => setTab(t.key)}>
            {t.label}
          </TabButton>
        ))}
      </div>

      {/* ── PROFILE TAB ──────────────────────────────────────────────────────── */}
      {tab === "profile" && (
        <div className="space-y-4 max-w-xl">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <User className="h-4 w-4" /> Your Profile
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-center gap-4">
                <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--color-primary)] text-white text-xl font-bold flex-shrink-0">
                  {displayName.charAt(0).toUpperCase()}
                </div>
                <div>
                  <p className="font-semibold text-[var(--color-foreground)]">{displayName}</p>
                  <p className="text-sm text-[var(--color-muted-foreground)]">{data.user.email}</p>
                  <div className="flex items-center gap-2 mt-1.5">
                    <Badge variant="outline" className="text-xs capitalize">{role}</Badge>
                    <Badge variant={displayPlan === "pro" ? "default" : "outline"} className="text-xs capitalize">
                      {displayPlan} plan
                    </Badge>
                    {teamTrialLive && (
                      <Badge variant="warning" className="text-xs">
                        Free trial — Growth limits · {teamTrialDaysLeft} {teamTrialDaysLeft === 1 ? "day" : "days"} left
                      </Badge>
                    )}
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 pt-2 border-t border-[var(--color-border)]">
                <div className="space-y-1.5">
                  <Label className="text-xs">Display Name</Label>
                  <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Your name" className="h-9" disabled={saveProfileAction.loading} />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Email</Label>
                  <Input defaultValue={data.user.email} type="email" className="h-9" disabled />
                  <p className="text-xs text-[var(--color-muted-foreground)]">Email cannot be changed after registration.</p>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">WhatsApp Number (optional)</Label>
                  <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+92 300 0000000" className="h-9" disabled={saveProfileAction.loading} />
                  <p className="text-xs text-[var(--color-muted-foreground)]">
                    E.164 format, e.g. +92 300 0000000 (example only — not a real number). Only used to receive admin WhatsApp announcements — leave blank to opt out.
                  </p>
                </div>
                <Button
                  size="sm" className="w-fit gap-2" onClick={saveProfile}
                  loading={saveProfileAction.loading} loadingText="Saving…"
                  disabled={!displayName.trim() || (displayName.trim() === data.user.name && phone.trim() === (data.user.phone ?? ""))}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Save Changes
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* ── Display currency (your own preference) ──────────────────── */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Globe className="h-4 w-4" /> Display currency
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {currencyLocked ? (
                <>
                  <p className="text-sm text-[var(--color-muted-foreground)]">
                    All money figures across your dashboard show in this currency, converted at the live rate.
                    This currency is locked to your account.
                  </p>
                  <div className="flex h-10 items-center rounded-md border border-[var(--color-border)] bg-[var(--color-muted)] px-3 text-sm font-medium text-[var(--color-foreground)]">
                    {data.user.displayCurrency} — {ALL_CURRENCIES.find((c) => c.code === data.user.displayCurrency)?.name ?? data.user.displayCurrency}
                  </div>
                  <p className="text-xs text-[var(--color-muted-foreground)]">
                    This currency was set during onboarding and cannot be changed.
                  </p>
                  <p className="text-xs text-[var(--color-muted-foreground)]">
                    Currently showing figures in {activeCurrency}. The switcher in the dashboard header
                    changes the view for reference only — it never changes this locked currency.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-sm text-[var(--color-muted-foreground)]">
                    All money figures across your dashboard show in this currency, converted at the live rate.
                    Once saved, it cannot be changed — this becomes your locked display currency.
                  </p>
                  <div className="space-y-1.5">
                    <Label className="text-xs">Display currency</Label>
                    <Input
                      value={currencySearch}
                      onChange={(e) => setCurrencySearch(e.target.value)}
                      placeholder="Search currencies…"
                      className="h-9"
                      disabled={saveCurrencyAction.loading}
                      aria-label="Search currencies"
                    />
                    <select
                      value={pickedCurrency}
                      onChange={(e) => setPickedCurrency(e.target.value)}
                      disabled={saveCurrencyAction.loading}
                      aria-label="Display currency"
                      className="h-9 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background)] px-3 text-sm disabled:opacity-50"
                    >
                      <option value="">Automatic (detect from your location)</option>
                      {filteredCurrencies.map((c) => (
                        <option key={c.code} value={c.code}>{c.label}</option>
                      ))}
                    </select>
                    <p className="text-xs text-[var(--color-muted-foreground)]">
                      Saved preference:{" "}
                      {pickedCurrency
                        ? `${pickedCurrency} — ${ALL_CURRENCIES.find((c) => c.code === pickedCurrency)?.name ?? pickedCurrency}`
                        : "Automatic"}
                      {detectedCurrency && (
                        <>
                          {" · "}Detected from your location:{" "}
                          {detectedCountryName ? `${detectedCountryName} → ` : ""}
                          {detectedCurrency.code}
                          {detectedCurrency.source === "language" ? " (from your browser language)" : ""}
                        </>
                      )}
                    </p>
                    <p className="text-xs text-[var(--color-muted-foreground)]">
                      Currently showing figures in {activeCurrency}.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm" className="gap-2" onClick={() => void saveCurrencyAction.run()}
                      loading={saveCurrencyAction.loading} loadingText="Saving…"
                      disabled={!pickedCurrency || pickedCurrency === (data.user.displayCurrency ?? "")}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Save Currency
                    </Button>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {/* ── Timezone (locked in onboarding, read-only here) ─────────── */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Clock className="h-4 w-4" /> Your timezone
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-[var(--color-muted-foreground)]">
                Dates and times across your dashboard are shown in this timezone.
              </p>
              {timezoneLocked ? (
                <>
                  <div className="flex h-10 items-center rounded-md border border-[var(--color-border)] bg-[var(--color-muted)] px-3 text-sm font-medium text-[var(--color-foreground)]">
                    {data.user.timezone}
                  </div>
                  <p className="text-xs text-[var(--color-muted-foreground)]">
                    This timezone was set during onboarding and cannot be changed.
                  </p>
                </>
              ) : (
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  Not set yet — you will set it the next time the onboarding prompt appears on your dashboard.
                </p>
              )}
            </CardContent>
          </Card>

        </div>
      )}

      {/* ── BILLING TAB ──────────────────────────────────────────────────────── */}
      {tab === "billing" && canManageBilling && (
        <div className="space-y-4 w-full max-w-3xl">

          {/* ── Current subscription ─────────────────────────────────────── */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <CreditCard className="h-4 w-4" /> Current Plan
              </CardTitle>
            </CardHeader>
            <CardContent>
              {sub ? (
                <div className="space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4 rounded-xl bg-[var(--color-muted)] border border-[var(--color-border)]">
                    <div className="min-w-0">
                      <p className="font-bold text-[var(--color-foreground)] capitalize text-lg leading-tight">
                        {displayPlan} Plan
                      </p>
                      <p className="text-sm text-[var(--color-muted-foreground)] mt-0.5 leading-snug">
                        {[
                          // Legacy records never had an amount written;
                          // showing $0.00 for a paid plan is wrong, so
                          // omit the price until Paddle sync fills it.
                          !planEnded && sub.amount > 0
                            ? `${formatCurrency(sub.amount / 100, sub.currency)}/${intervalLabel[sub.interval] ?? "mo"}`
                            : null,
                          pastDueEnded
                            ? `Payment failed${previousPlanName ? ` — your ${previousPlanName} plan has ended` : ""}. You're now on Free; update your payment method or resubscribe below.`
                            : pastDueGrace
                            ? `Payment failed — ${previousPlanName ?? displayPlan} limits stay active${accountStatus?.graceEndsAt ? ` until ${new Date(accountStatus.graceEndsAt).toLocaleDateString()}` : " during the grace period"}. Update your payment method to keep them.`
                            : scheduledFuture
                            ? scheduledEnd
                              ? `Cancels ${new Date(scheduledEnd).toLocaleDateString()}`
                              : "Cancellation scheduled"
                            : planEnded
                            ? `${previousPlanName ?? "Paid"} subscription ended`
                            : isTrialing
                            ? sub.trialEndsAt
                              ? `Trial ends ${new Date(sub.trialEndsAt).toLocaleDateString()}`
                              : "Trial"
                            : sub.currentPeriodEnd
                            ? `Renews ${new Date(sub.currentPeriodEnd).toLocaleDateString()}`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    <Badge
                      variant={pastDueEnded ? "destructive" : scheduledFuture || pastDueGrace ? "warning" : sub.status === "active" && !planEnded ? "success" : sub.status === "trialing" || sub.status === "past_due" ? "warning" : "outline"}
                      className="capitalize text-xs self-start sm:self-center flex-shrink-0"
                    >
                      {statusLabel}
                    </Badge>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {planFeatureStrings((displayPlan ?? "free") as PlanId).map((f) => (
                      <div key={f} className="flex items-center gap-2 text-sm text-[var(--color-muted-foreground)]">
                        <CheckCircle2 className="h-3.5 w-3.5 text-green-500 flex-shrink-0" />{f}
                      </div>
                    ))}
                  </div>

                  <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 pt-2 border-t border-[var(--color-border)]">
                    {displayPlan !== "pro" && (
                      <Button
                        size="sm" className="w-full sm:w-auto gap-2"
                        onClick={() => setTab("billing")}
                        disabled={anyOpening}
                      >
                        <Zap className="h-3.5 w-3.5" /> {planEnded ? "Resubscribe" : "Upgrade"}
                      </Button>
                    )}
                    <Button
                      variant="outline" size="sm" onClick={openPortal} loading={portalLoading} loadingText="Opening…"
                      className="w-full sm:w-auto gap-2"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      Billing Portal
                    </Button>
                    {!scheduledCancel && sub.status !== "cancelled" && !planEnded && (
                      <Button
                        variant="outline" size="sm" onClick={() => { setCancelTiming("next_billing_period"); setCancelDialogOpen(true); }} loading={cancelling} loadingText="Cancelling…"
                        className="w-full sm:w-auto text-red-500 border-red-200 hover:bg-red-50 dark:hover:bg-red-950 gap-2"
                      >
                        Cancel Subscription
                      </Button>
                    )}
                    {planEnded && !pastDueEnded && (
                      <p className="text-xs text-[var(--color-muted-foreground)]">
                        This subscription has ended. No further charges will be made.
                      </p>
                    )}
                    {pastDueEnded && (
                      <p className="text-xs text-[var(--color-muted-foreground)]">
                        Update your payment method in the billing portal, or resubscribe below to restore paid limits.
                      </p>
                    )}
                    {sub.hasPaddleSubscription === false && sub.status !== "cancelled" && !scheduledCancel && !planEnded && (
                      <p className="w-full text-xs text-[var(--color-muted-foreground)]">
                        No paid Paddle subscription is linked to this plan record. Cancelling
                        ends the plan here and confirms with Paddle that nothing will be charged.
                      </p>
                    )}
                    {scheduledFuture && sub.status !== "cancelled" && (
                      <Button
                        variant="outline" size="sm" onClick={() => setEndNowDialogOpen(true)} loading={cancelling} loadingText="Cancelling…"
                        className="w-full sm:w-auto text-red-500 border-red-200 hover:bg-red-50 dark:hover:bg-red-950 gap-2"
                      >
                        End now instead
                      </Button>
                    )}
                    {scheduledFuture && (
                      <p className="text-xs text-[var(--color-muted-foreground)]">
                        Your plan was cancelled. Access ends{" "}
                        {scheduledEnd ? new Date(scheduledEnd).toLocaleDateString() : ""}, then you move to the Free plan.{" "}
                        <button
                          className="text-[var(--color-primary)] hover:underline"
                          onClick={openPortal} disabled={portalLoading}
                        >
                          {portalLoading ? "Opening…" : "Manage billing →"}
                        </button>
                      </p>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-start gap-2 p-3 rounded-lg bg-yellow-50 dark:bg-yellow-950 border border-yellow-200 text-sm text-yellow-700 dark:text-yellow-300">
                    <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                    <div>
                      <p>
                        {teamTrialLive
                          ? "You're on the Free plan — free trial with Growth limits."
                          : "You're on the Free plan."}
                      </p>
                      {teamTrialLive && (
                        <p className="mt-1">
                          Free trial — Growth limits until {data.team?.trialEndsAt ? new Date(data.team.trialEndsAt).toLocaleDateString() : ""} —{" "}
                          {teamTrialDaysLeft} {teamTrialDaysLeft === 1 ? "day" : "days"} left. After that, your dashboard becomes read-only until you pick a plan — Settings and data export stay available, and nothing is deleted.
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {planFeatureStrings(teamTrialLive ? "growth" : "free").map((f) => (
                      <div key={f} className="flex items-center gap-2 text-sm text-[var(--color-muted-foreground)]">
                        <CheckCircle2 className="h-3.5 w-3.5 text-green-500 flex-shrink-0" />{f}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* ── Upgrade plan cards — exact PricingClient layout ───────────── */}
          {displayPlan !== "pro" && (
            <Card>
              <CardHeader className="pb-3">
                <div className="flex flex-col gap-3">
                  <CardTitle className="text-base">{planEnded ? "Resubscribe" : "Upgrade Your Plan"}</CardTitle>

                  {/* 4-option interval selector — matches PricingClient exactly */}
                  <div
                    role="group"
                    aria-label="Billing interval"
                    className="inline-flex items-center rounded-xl border border-[var(--color-border)] bg-[var(--color-muted)] p-1 gap-1 flex-wrap"
                  >
                    {INTERVALS.map(({ iv, label, saving }) => {
                      const isActive = upgradeInterval === iv;
                      return (
                        <button
                          key={iv}
                          onClick={() => setUpgradeInterval(iv)}
                          aria-pressed={isActive}
                          className={cn(
                            "px-4 py-2 rounded-lg text-sm font-medium transition-all whitespace-nowrap",
                            isActive
                              ? "bg-[var(--color-card)] text-[var(--color-foreground)] shadow-sm"
                              : "text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
                          )}
                        >
                          {label}
                          {saving && (
                            <span className={cn(
                              "ml-1.5 text-[10px] font-bold",
                              isActive ? "text-green-600 dark:text-green-400" : "text-green-500/60"
                            )}>
                              {saving}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {tiers.map((tier) => {
                    const isCurrentPlan  = displayPlan === tier.id;
                    const isHighlighted  = !!tier.highlighted;
                    const isOpening      = openingTier === tier.id;
                    const displayPrice   = getDisplayPrice(tier.id, upgradeInterval);
                    const billingLabel   = getBillingLabel(tier.id, upgradeInterval);

                    return (
                      <div
                        key={tier.id}
                        className={cn(
                          "relative rounded-2xl border-2 p-5 flex flex-col transition-all",
                          isHighlighted
                            ? "border-[var(--color-primary)] shadow-lg shadow-[var(--color-primary)]/10"
                            : "border-[var(--color-border)]",
                          isCurrentPlan && "opacity-60",
                          "bg-[var(--color-card)]"
                        )}
                      >
                        {isHighlighted && (
                          <div className="absolute -top-3.5 left-1/2 -translate-x-1/2 z-10">
                            <Badge
                              variant="success"
                              className="text-[10px] font-bold px-3 py-1 uppercase tracking-wide"
                            >
                              Most Popular
                            </Badge>
                          </div>
                        )}

                        {/* Name + description */}
                        <h3 className="text-base font-bold text-[var(--color-foreground)] mb-0.5">
                          {tier.name}
                        </h3>
                        <p className="text-xs text-[var(--color-muted-foreground)] mb-4">
                          {tier.description}
                        </p>

                        {/* Price — Paddle-formatted, verbatim */}
                        <div className="mb-1 flex items-end gap-1">
                          <span
                            className={cn(
                              "text-3xl font-extrabold text-[var(--color-foreground)] transition-opacity",
                              !pricesLoaded && "opacity-40 animate-pulse"
                            )}
                            aria-label={`${displayPrice} per month`}
                          >
                            {displayPrice}
                          </span>
                          <span className="text-sm text-[var(--color-muted-foreground)] mb-1">/mo</span>
                        </div>

                        {/* Billing cadence */}
                        <p className={cn(
                          "text-xs text-[var(--color-muted-foreground)] mb-5 transition-opacity",
                          !pricesLoaded && "opacity-40"
                        )}>
                          {billingLabel}
                        </p>

                        {/* Feature list */}
                        <ul className="space-y-1.5 flex-1 mb-4">
                          {tier.features.map((f) => (
                            <li key={f} className="flex items-center gap-2 text-xs text-[var(--color-muted-foreground)]">
                              <Check className="h-3 w-3 text-green-500 flex-shrink-0" />{f}
                            </li>
                          ))}
                        </ul>

                        {/* CTA */}
                        {isCurrentPlan ? (
                          <Badge variant="success" className="w-full justify-center text-xs">Current Plan</Badge>
                        ) : (
                          <Button
                            size="sm"
                            className="w-full gap-1.5"
                            variant={isHighlighted ? "default" : "outline"}
                            disabled={anyOpening || paddleLoading}
                            loading={isOpening || paddleLoading}
                            loadingText={isOpening ? "Opening…" : "Loading checkout…"}
                            onClick={() => handleSubscribe(tier.id)}
                            aria-label={`Subscribe to ${tier.name}`}
                          >
                            Subscribe <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Trust line */}
                <p className="mt-4 flex items-center justify-center gap-1.5 text-xs text-[var(--color-muted-foreground)]">
                  <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                  Payments processed securely via Paddle. Cancel anytime.
                </p>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* ── STORES TAB ───────────────────────────────────────────────────────── */}
      {tab === "stores" && (
        <div className="space-y-4 max-w-2xl">
          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between">
                <CardTitle className="text-base flex items-center gap-2">
                  <Store className="h-4 w-4" /> Connected Stores
                </CardTitle>
                <Button size="sm" variant="outline" className="gap-1.5" onClick={handleAddStore}>
                  <Plus className="h-3.5 w-3.5" /> Add Store
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {data.stores.length === 0 ? (
                <div className="text-center py-10 space-y-3">
                  <Store className="h-10 w-10 mx-auto text-[var(--color-border)]" />
                  <div>
                    <p className="text-sm font-medium text-[var(--color-foreground)]">No stores connected</p>
                    <p className="text-xs text-[var(--color-muted-foreground)]">
                      Connect a store to start syncing orders.
                    </p>
                  </div>
                  <Button size="sm" onClick={handleAddStore} className="gap-2">
                    <Plus className="h-3.5 w-3.5" /> Connect a Store
                  </Button>
                </div>
              ) : (
                <div className="space-y-3">
                  {data.stores.map((store) => (
                    <div
                      key={store.id}
                      className="flex items-center justify-between p-4 rounded-xl border border-[var(--color-border)] hover:border-[var(--color-primary)]/30 transition-colors"
                    >
                      <div className="flex items-center gap-3">
                        <span className="text-2xl">{platformIcon(store.platform)}</span>
                        <div>
                          <p className="font-medium text-sm text-[var(--color-foreground)]">{store.name}</p>
                          <p className="text-xs text-[var(--color-muted-foreground)]">
                            <span>{platformLabel(store.platform)}</span>
                            {store.domain && ` · ${store.domain}`}
                            {" · "}{store.ordersCount.toLocaleString()} orders
                          </p>
                          <p className="text-xs text-[var(--color-muted-foreground)]">
                            {store.lastSyncAt ? `Last synced ${new Date(store.lastSyncAt).toLocaleDateString()}` : "Never synced"}
                          </p>
                          {store.syncStatus === "paused_plan" ? (
                            <p className="text-xs text-amber-600 dark:text-amber-400">
                              Sync paused — over your plan&apos;s connected-store limit.{" "}
                              <Link href="/dashboard/settings?tab=billing" className="font-semibold underline" onClick={() => setTab("billing")}>
                                Upgrade
                              </Link>{" "}
                              or disconnect an earlier store to resume.
                            </p>
                          ) : store.syncError ? (
                            <p className="text-xs text-red-600 dark:text-red-400">
                              Sync error: {store.syncError}
                            </p>
                          ) : null}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge
                          variant={store.syncStatus === "idle" ? "success" : store.syncStatus === "paused_plan" ? "warning" : store.syncStatus === "syncing" ? "outline" : store.syncStatus === "error" ? "destructive" : "outline"}
                          className="text-xs capitalize"
                        >
                          {store.syncStatus === "syncing"
                            ? <span className="flex items-center gap-1"><Spinner size="sm" className="h-2.5 w-2.5" label="" /> Syncing</span>
                            : store.syncStatus === "paused_plan"
                              ? "Paused — plan limit"
                              : store.syncStatus.replace(/_/g, " ")}
                        </Badge>
                        <Button
                          variant="ghost" size="sm" className="h-8 w-8 p-0"
                          onClick={() => syncStore(store.id)}
                          disabled={storeSyncActive === store.id || store.syncStatus === "syncing"}
                          title="Sync now"
                        >
                          <RefreshCw className={cn("h-3.5 w-3.5", storeSyncActive === store.id && "animate-spin")} />
                        </Button>
                        <Button
                          variant="ghost" size="sm" className="h-8 w-8 p-0 text-[var(--color-muted-foreground)] hover:text-red-600"
                          onClick={() => setStoreToDisconnect({ id: store.id, name: store.name })}
                          disabled={disconnectingStoreId === store.id}
                          title="Disconnect store"
                        >
                          {disconnectingStoreId === store.id ? <Spinner size="sm" className="h-3.5 w-3.5" label="" /> : <Trash2 className="h-3.5 w-3.5" />}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* ── AD ACCOUNTS TAB ──────────────────────────────────────────────────── */}
      {tab === "ad-accounts" && (
        <div className="space-y-4 max-w-2xl">
          {adAccountSuccess && (
            <div className="flex items-center gap-2 p-3 rounded-lg bg-green-50 dark:bg-green-950 border border-green-200 text-sm text-green-700 dark:text-green-300">
              <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
              {adAccountSuccess}
            </div>
          )}

          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between">
                <CardTitle className="text-base flex items-center gap-2">
                  <span className="text-lg">🎵</span> TikTok Ads
                </CardTitle>
                <Button size="sm" className="gap-1.5" onClick={connectTikTok} disabled={connectingTikTok}>
                  {connectingTikTok ? <Spinner size="sm" className="h-3.5 w-3.5" label="" /> : <Plus className="h-3.5 w-3.5" />}
                  Connect TikTok Ads
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {data.adAccounts.filter((a) => a.platform === "tiktok").length === 0 ? (
                <div className="text-center py-8 space-y-2">
                  <span className="text-4xl">🎵</span>
                  <p className="text-sm font-medium text-[var(--color-foreground)]">No TikTok Ads account connected</p>
                  <p className="text-xs text-[var(--color-muted-foreground)]">
                    Connect your TikTok Ads account to pull spend data into your dashboard.
                  </p>
                  <Button size="sm" onClick={connectTikTok} disabled={connectingTikTok} className="gap-2 mt-2">
                    {connectingTikTok ? <Spinner size="sm" className="h-3.5 w-3.5" label="" /> : <Zap className="h-3.5 w-3.5" />}
                    Connect Now
                  </Button>
                </div>
              ) : (
                <div className="space-y-3">
                  {data.adAccounts.filter((a) => a.platform === "tiktok").map((acc) => (
                    <div
                      key={acc.id}
                      className="flex items-center justify-between p-4 rounded-xl border border-[var(--color-border)] hover:border-[var(--color-primary)]/30 transition-colors"
                    >
                      <div className="flex items-center gap-3">
                        <span className="text-2xl">🎵</span>
                        <div>
                          <p className="font-medium text-sm text-[var(--color-foreground)]">{acc.accountName}</p>
                          <p className="text-xs text-[var(--color-muted-foreground)]">ID: {acc.accountId} · {acc.currency}</p>
                          <p className="text-xs text-[var(--color-muted-foreground)]">
                            {acc.lastSyncAt ? `Last synced ${new Date(acc.lastSyncAt).toLocaleDateString()}` : "Never synced"}
                          </p>
                          {acc.syncError && (
                            <p className="text-xs text-red-600 dark:text-red-400">
                              Sync error: {acc.syncError}
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge
                          variant={acc.syncStatus === "idle" ? "success" : acc.syncStatus === "syncing" ? "outline" : acc.syncStatus === "error" ? "destructive" : "outline"}
                          className="text-xs capitalize"
                        >
                          {acc.syncStatus === "syncing"
                            ? <span className="flex items-center gap-1"><Spinner size="sm" className="h-2.5 w-2.5" label="" /> Syncing</span>
                            : acc.syncStatus.replace(/_/g, " ")}
                        </Badge>
                        <Button
                          variant="ghost" size="sm" className="h-8 w-8 p-0"
                          onClick={() => syncAdAccount(acc.id)}
                          disabled={adSyncActive === acc.id || acc.syncStatus === "syncing"}
                          title="Sync now"
                        >
                          <RefreshCw className={cn("h-3.5 w-3.5", adSyncActive === acc.id && "animate-spin")} />
                        </Button>
                        <Button
                          variant="ghost" size="sm" className="h-8 w-8 p-0 text-[var(--color-muted-foreground)] hover:text-red-600"
                          onClick={() => setAdAccountToDisconnect({ id: acc.id, name: acc.accountName })}
                          disabled={disconnectingAdAccountId === acc.id}
                          title="Disconnect ad account"
                        >
                          {disconnectingAdAccountId === acc.id ? <Spinner size="sm" className="h-3.5 w-3.5" label="" /> : <Trash2 className="h-3.5 w-3.5" />}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {([
            { platform: "meta",      label: "Meta Ads",      emoji: "📘" },
            { platform: "google",    label: "Google Ads",    emoji: "🔴" },
            { platform: "pinterest", label: "Pinterest Ads", emoji: "📌" },
            { platform: "snapchat",  label: "Snapchat Ads",  emoji: "👻" },
          ] as const).map(({ platform, label, emoji }) => {
            const accounts = data.adAccounts.filter((a) => a.platform === platform);
            const connecting = connectingPlatform === platform;
            return (
            <Card key={platform}>
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-base flex items-center gap-2">
                    <span className="text-lg">{emoji}</span>
                    {label}
                  </CardTitle>
                  <Button size="sm" className="gap-1.5" onClick={() => connectAdPlatform(platform, label)} disabled={connecting}>
                    {connecting ? <Spinner size="sm" className="h-3.5 w-3.5" label="" /> : <Plus className="h-3.5 w-3.5" />}
                    Connect {label}
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                {accounts.length === 0 ? (
                  <div className="text-center py-8 space-y-2">
                    <span className="text-4xl">{emoji}</span>
                    <p className="text-sm font-medium text-[var(--color-foreground)]">No {label} account connected</p>
                    <p className="text-xs text-[var(--color-muted-foreground)]">
                      Connect your {label} account to pull spend data into your dashboard.
                    </p>
                    <Button size="sm" onClick={() => connectAdPlatform(platform, label)} disabled={connecting} className="gap-2 mt-2">
                      {connecting ? <Spinner size="sm" className="h-3.5 w-3.5" label="" /> : <Zap className="h-3.5 w-3.5" />}
                      Connect Now
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {accounts.map((acc) => (
                      <div
                        key={acc.id}
                        className="flex items-center justify-between p-4 rounded-xl border border-[var(--color-border)] hover:border-[var(--color-primary)]/30 transition-colors"
                      >
                        <div className="flex items-center gap-3">
                          <span className="text-2xl">{emoji}</span>
                          <div>
                            <p className="font-medium text-sm text-[var(--color-foreground)]">{acc.accountName}</p>
                            <p className="text-xs text-[var(--color-muted-foreground)]">ID: {acc.accountId} · {acc.currency}</p>
                            <p className="text-xs text-[var(--color-muted-foreground)]">
                              {acc.lastSyncAt ? `Last synced ${new Date(acc.lastSyncAt).toLocaleDateString()}` : "Never synced"}
                            </p>
                            {acc.syncError && (
                              <p className="text-xs text-red-600 dark:text-red-400">
                                Sync error: {acc.syncError}
                              </p>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge
                            variant={acc.syncStatus === "idle" ? "success" : acc.syncStatus === "syncing" ? "outline" : acc.syncStatus === "error" ? "destructive" : "outline"}
                            className="text-xs capitalize"
                          >
                            {acc.syncStatus === "syncing"
                              ? <span className="flex items-center gap-1"><Spinner size="sm" className="h-2.5 w-2.5" label="" /> Syncing</span>
                              : acc.syncStatus.replace(/_/g, " ")}
                          </Badge>
                          <Button
                            variant="ghost" size="sm" className="h-8 w-8 p-0"
                            onClick={() => syncAdAccount(acc.id)}
                            disabled={adSyncActive === acc.id || acc.syncStatus === "syncing"}
                            title="Sync now"
                          >
                            <RefreshCw className={cn("h-3.5 w-3.5", adSyncActive === acc.id && "animate-spin")} />
                          </Button>
                          <Button
                            variant="ghost" size="sm" className="h-8 w-8 p-0 text-[var(--color-muted-foreground)] hover:text-red-600"
                            onClick={() => setAdAccountToDisconnect({ id: acc.id, name: acc.accountName })}
                            disabled={disconnectingAdAccountId === acc.id}
                            title="Disconnect ad account"
                          >
                            {disconnectingAdAccountId === acc.id ? <Spinner size="sm" className="h-3.5 w-3.5" label="" /> : <Trash2 className="h-3.5 w-3.5" />}
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
            );
          })}
        </div>
      )}

      {/* ── NOTIFICATIONS TAB ────────────────────────────────────────────────── */}
      {tab === "notifications" && (
        <div className="space-y-4 max-w-xl">
          {!notifsLoaded && (
            <p className="text-sm text-[var(--color-muted-foreground)] flex items-center gap-2" role="status">
              <Spinner size="sm" label="" /> Loading notification settings…
            </p>
          )}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Bell className="h-4 w-4" /> Email Notifications
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {([
                { key: "email_goal_behind", label: "Goal behind pace", desc: "Alert when monthly profit goal falls below threshold" },
                { key: "email_margin_drop", label: "Margin drop",       desc: "Alert when net margin drops more than 5 points" },
                { key: "email_sync_error",  label: "Sync errors",        desc: "Alert when a store sync fails" },
              ] as const).map(({ key, label, desc }) => (
                <div key={key} className="flex items-start justify-between gap-4 py-2 border-b border-[var(--color-border)] last:border-0">
                  <div>
                    <p className="text-sm font-medium text-[var(--color-foreground)]">{label}</p>
                    <p className="text-xs text-[var(--color-muted-foreground)]">{desc}</p>
                  </div>
                  <Toggle checked={notifPrefs[key]} onChange={() => setNotifPrefs((p) => ({ ...p, [key]: !p[key] }))} disabled={saveNotifsAction.loading} />
                </div>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Bell className="h-4 w-4" /> Slack Notifications
                {!slackEntitled && (
                  <Badge variant="outline" className="ml-auto text-xs text-[var(--color-muted-foreground)]">
                    <Lock className="h-3 w-3 mr-1" /> Growth+
                  </Badge>
                )}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {!slackEntitled ? (
                <div className="text-center py-6 space-y-2">
                  <Lock className="h-8 w-8 mx-auto text-[var(--color-border)]" />
                  <p className="text-sm text-[var(--color-muted-foreground)]">
                    Slack notifications require the Growth plan or higher.
                  </p>
                  {canManageBilling && (
                    <Button size="sm" variant="outline" onClick={() => setTab("billing")}>Upgrade →</Button>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label className="text-xs">Slack Webhook URL</Label>
                    <div className="flex gap-2">
                      <Input
                        placeholder="https://hooks.slack.com/services/..."
                        value={slackWebhook}
                        onChange={(e) => setSlackWebhook(e.target.value)}
                        className="h-9 font-mono text-xs"
                        disabled={saveNotifsAction.loading || testingSlack}
                      />
                      <Button
                        size="sm" variant="outline"
                        disabled={!slackWebhook || testingSlack}
                        loading={testingSlack} loadingText="Testing…"
                        onClick={testSlack}
                        className="h-9 gap-1.5 whitespace-nowrap"
                      >
                        Test
                      </Button>
                    </div>
                    <p className="text-xs text-[var(--color-muted-foreground)]">
                      Create an incoming webhook at{" "}
                      <a href="https://api.slack.com/messaging/webhooks" target="_blank" rel="noopener noreferrer"
                        className="text-[var(--color-primary)] hover:underline inline-flex items-center gap-0.5">
                        api.slack.com <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    </p>
                  </div>
                  <div className="space-y-2 pt-2 border-t border-[var(--color-border)]">
                    <p className="text-xs font-medium text-[var(--color-foreground)]">Slack alert triggers</p>
                    {([
                      { key: "slack_goal_behind", label: "Goal behind pace" },
                      { key: "slack_margin_drop", label: "Margin drop" },
                    ] as const).map(({ key, label }) => (
                      <div key={key} className="flex items-center justify-between">
                        <span className="text-sm text-[var(--color-muted-foreground)]">{label}</span>
                        <Toggle checked={notifPrefs[key]} onChange={() => setNotifPrefs((p) => ({ ...p, [key]: !p[key] }))} disabled={saveNotifsAction.loading} />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          <Button onClick={saveNotifications} loading={saveNotifsAction.loading} loadingText="Saving…" className="gap-2">
            <CheckCircle2 className="h-3.5 w-3.5" />
            Save Notification Preferences
          </Button>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Key className="h-4 w-4" /> API Access
              </CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-[var(--color-muted-foreground)] mb-3">
                Generate API keys to access your data programmatically.
                {displayPlan !== "pro" && " Requires Pro plan."}
              </p>
              <Button size="sm" variant="outline" className="gap-2" onClick={() => router.push("/dashboard/settings/api-keys")}>
                <Key className="h-3.5 w-3.5" /> Manage API Keys
              </Button>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ── CONFIRMATION DIALOGS ─────────────────────────────────────────── */}
      <AlertDialog
        open={cancelDialogOpen}
        onOpenChange={(open) => { if (!open && cancelling) return; setCancelDialogOpen(open); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel subscription?</AlertDialogTitle>
            <AlertDialogDescription>
              {sub?.hasPaddleSubscription === false
                ? "No paid Paddle subscription is linked to this plan record. Cancelling ends the plan here and confirms with Paddle that nothing will be charged."
                : "Choose when your subscription ends. No further charges will be made either way."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2" role="radiogroup" aria-label="When should your subscription end?">
            <label className="flex items-start gap-3 rounded-lg border border-[var(--color-border)] p-3 cursor-pointer has-[:checked]:border-red-300 has-[:checked]:bg-red-50 dark:has-[:checked]:bg-red-950">
              <input
                type="radio"
                name="cancel-timing"
                value="next_billing_period"
                checked={cancelTiming === "next_billing_period"}
                onChange={() => setCancelTiming("next_billing_period")}
                disabled={cancelling}
                className="mt-1 accent-red-600"
              />
              <span>
                <span className="block text-sm font-medium text-[var(--color-foreground)]">
                  At end of billing period (recommended)
                </span>
                <span className="block text-sm text-[var(--color-muted-foreground)]">
                  {sub?.currentPeriodEnd
                    ? `You keep full access until ${new Date(sub.currentPeriodEnd).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}.`
                    : "You keep full access until the end of your current billing period."}
                </span>
              </span>
            </label>
            <label className="flex items-start gap-3 rounded-lg border border-[var(--color-border)] p-3 cursor-pointer has-[:checked]:border-red-300 has-[:checked]:bg-red-50 dark:has-[:checked]:bg-red-950">
              <input
                type="radio"
                name="cancel-timing"
                value="immediately"
                checked={cancelTiming === "immediately"}
                onChange={() => setCancelTiming("immediately")}
                disabled={cancelling}
                className="mt-1 accent-red-600"
              />
              <span>
                <span className="block text-sm font-medium text-[var(--color-foreground)]">
                  Immediately
                </span>
                <span className="block text-sm text-[var(--color-muted-foreground)]">
                  Access ends right now and your plan moves to Free. No refund
                  for unused time.
                </span>
              </span>
            </label>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancelling}>Keep subscription</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void confirmCancelSubscription(); }}
              disabled={cancelling}
              aria-busy={cancelling || undefined}
              className="bg-red-600 hover:bg-red-700"
            >
              {cancelling
                ? "Cancelling…"
                : cancelTiming === "immediately"
                  ? "Cancel immediately"
                  : "Cancel at period end"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={endNowDialogOpen}
        onOpenChange={(open) => { if (!open && cancelling) return; setEndNowDialogOpen(open); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>End subscription now?</AlertDialogTitle>
            <AlertDialogDescription>
              Your subscription is scheduled to cancel
              {sub?.currentPeriodEnd
                ? ` on ${new Date(sub.currentPeriodEnd).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}`
                : " at the end of the billing period"}
              . Ending it now removes access immediately, moves your plan to
              Free, and cannot be undone. No refund is given for unused time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancelling}>Keep scheduled cancellation</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void confirmCancelSubscription("immediately"); }}
              disabled={cancelling}
              aria-busy={cancelling || undefined}
              className="bg-red-600 hover:bg-red-700"
            >
              {cancelling ? "Cancelling…" : "End now"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={storeToDisconnect !== null}
        onOpenChange={(open) => { if (!open && !disconnectingStoreId) setStoreToDisconnect(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect store?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to disconnect
              {storeToDisconnect ? <> &quot;{storeToDisconnect.name}&quot;</> : " this store"}?
              Order history will be preserved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={disconnectingStoreId !== null}>Keep connected</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void confirmDisconnectStore(); }}
              disabled={disconnectingStoreId !== null}
              aria-busy={disconnectingStoreId !== null || undefined}
              className="bg-red-600 hover:bg-red-700"
            >
              {disconnectingStoreId !== null ? "Disconnecting…" : "Disconnect store"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={adAccountToDisconnect !== null}
        onOpenChange={(open) => { if (!open && !disconnectingAdAccountId) setAdAccountToDisconnect(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect ad account?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to disconnect
              {adAccountToDisconnect ? <> &quot;{adAccountToDisconnect.name}&quot;</> : " this ad account"}?
              Past spend data will be preserved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={disconnectingAdAccountId !== null}>Keep connected</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void confirmDisconnectAdAccount(); }}
              disabled={disconnectingAdAccountId !== null}
              aria-busy={disconnectingAdAccountId !== null || undefined}
              className="bg-red-600 hover:bg-red-700"
            >
              {disconnectingAdAccountId !== null ? "Disconnecting…" : "Disconnect ad account"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
