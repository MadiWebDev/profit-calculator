"use client";

import { useState, useEffect, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  Upload, ShoppingBag, Package, Store, Tag, Globe,
  CheckCircle2, ArrowRight, ArrowLeft, Loader2,
  Calculator, AlertCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import Link from "next/link";
import { STORE_PLATFORMS } from "@/lib/store-platforms";
import {
  PlanLimitNotice,
  parsePlanLimit,
  planLimitFromErrorKey,
  type PlanLimitInfo,
} from "@/lib/plan-limit-client";

type Phase2Platform = "walmart" | "tiktokshop" | "aliexpress" | "daraz" | "mercadolibre" | "bigcommerce";
type Step = "choose" | "shopify" | "amazon" | "etsy" | "ebay" | "woocommerce" | Phase2Platform | "csv" | "done";

const PHASE2_PLATFORMS: Phase2Platform[] = [
  "walmart", "tiktokshop", "aliexpress", "daraz", "mercadolibre", "bigcommerce",
];
const CONNECTABLE_PLATFORMS = [
  "shopify", "amazon", "etsy", "ebay", "woocommerce", ...PHASE2_PLATFORMS,
];

/** Phase 2 OAuth platforms share one connect step; selectors/body differ. */
const PHASE2_UI: Record<Phase2Platform, {
  blurb: string;
  selectorLabel?: string;
  selectorOptions?: readonly { id: string; label: string }[];
  defaultChoice?: string;
  bodyKey?: string;
  notConfiguredNote: string;
}> = {
  walmart: {
    blurb: "We'll redirect you to Walmart Seller Center to authorise the connection. Orders sync automatically; referral commission arrives from Walmart's reconciliation reports after settlement.",
    selectorLabel: "Walmart market",
    selectorOptions: STORE_PLATFORMS.walmart.marketplaces,
    defaultChoice: "us",
    bodyKey: "market",
    notConfiguredNote: "Walmart requires an approved Solution Provider app before merchants can connect.",
  },
  tiktokshop: {
    blurb: "We'll redirect you to TikTok Shop to authorise the connection. Orders sync automatically and settlement fees are imported from TikTok's finance statements.",
    selectorLabel: "Seller region",
    selectorOptions: [
      { id: "", label: "Global (non-US)" },
      { id: "US", label: "United States" },
    ],
    defaultChoice: "",
    bodyKey: "region",
    notConfiguredNote: "TikTok Shop requires a Partner Center app that has passed review before arbitrary sellers can connect.",
  },
  aliexpress: {
    blurb: "We'll redirect you to AliExpress to authorise the connection. Seller orders then sync automatically.",
    notConfiguredNote: "AliExpress requires developer, app-category and API permission-group approval — setting the env vars alone does not enable seller orders.",
  },
  daraz: {
    blurb: "Pick your country, then we'll redirect you to Daraz / Lazada to authorise the connection. Orders and finance fees (commission, payment and shipping fees) sync automatically. Connect each country separately.",
    selectorLabel: "Country",
    selectorOptions: STORE_PLATFORMS.daraz.marketplaces,
    defaultChoice: "PK",
    bodyKey: "region",
    notConfiguredNote: "Daraz / Lazada requires an approved Open Platform app for your country.",
  },
  mercadolibre: {
    blurb: "Pick your country, then we'll redirect you to Mercado Libre to authorise the connection. Orders and marketplace sale fees sync automatically. Connect each country separately.",
    selectorLabel: "Country",
    selectorOptions: STORE_PLATFORMS.mercadolibre.marketplaces,
    defaultChoice: "MLA",
    bodyKey: "site",
    notConfiguredNote: "Mercado Libre requires a registered developer application.",
  },
  bigcommerce: {
    blurb: "We'll redirect you to BigCommerce to authorise read-only access to orders and products. Orders then sync automatically. Connect from here (not from the BigCommerce app marketplace) so the store links to your workspace.",
    notConfiguredNote: "BigCommerce requires a registered developer app; other merchants' stores need marketplace approval.",
  },
};

/** Onboarding checklist: connect store, import
 * data, set costs, connect ads, connect couriers. */
const ONBOARDING_CHECKLIST = [
  "1. Connect your store",
  "2. Import your historical orders",
  "3. Set product costs (COGS)",
  "4. Connect your ad accounts",
  "5. Connect your couriers",
];

const PLATFORMS = [
  { id: "shopify",     label: "Shopify",     icon: ShoppingBag, desc: "Connect via OAuth — orders sync automatically" },
  { id: "amazon",      label: "Amazon",      icon: Package,     desc: "Connect Seller Central — orders, fees and refunds sync automatically" },
  { id: "etsy",        label: "Etsy",        icon: Store,       desc: "Connect via OAuth — receipts sync automatically" },
  { id: "ebay",        label: "eBay",        icon: Tag,         desc: "Connect via eBay OAuth — orders and marketplace fees sync automatically" },
  { id: "woocommerce", label: "WooCommerce", icon: Globe,       desc: "Connect with REST API keys — orders sync automatically" },
  { id: "walmart",     label: "Walmart Marketplace", icon: Store, desc: "Connect Seller Center (US/CA/MX) — orders and commission sync automatically" },
  { id: "tiktokshop",  label: "TikTok Shop", icon: ShoppingBag, desc: "Connect via OAuth — orders and settlement fees sync automatically" },
  { id: "aliexpress",  label: "AliExpress",  icon: Globe,       desc: "Connect your seller account — orders sync automatically" },
  { id: "daraz",       label: "Daraz / Lazada", icon: Package,  desc: "Connect your country store — orders and finance fees sync automatically" },
  { id: "mercadolibre", label: "Mercado Libre", icon: Tag,      desc: "Connect your country account — orders and sale fees sync automatically" },
  { id: "bigcommerce", label: "BigCommerce", icon: Store,       desc: "Connect via OAuth — orders and products sync automatically" },
  { id: "csv",         label: "CSV Upload",  icon: Upload,      desc: "Upload a CSV export from your store" },
];

const AMAZON_REGION_LABELS: Record<string, string> = {
  na: "North America",
  eu: "Europe",
  fe: "Far East / Asia-Pacific",
};
const AMAZON_MARKETPLACES = STORE_PLATFORMS.amazon.marketplaces ?? [];

/** eBay marketplaces (mirrors the store-platform registry). */
const EBAY_MARKETPLACES = [
  { id: "EBAY_US", label: "eBay US" },
  { id: "EBAY_GB", label: "eBay UK" },
  { id: "EBAY_DE", label: "eBay Germany" },
  { id: "EBAY_AU", label: "eBay Australia" },
  { id: "EBAY_CA", label: "eBay Canada" },
  { id: "EBAY_FR", label: "eBay France" },
  { id: "EBAY_IT", label: "eBay Italy" },
  { id: "EBAY_ES", label: "eBay Spain" },
];

const ERROR_MESSAGES: Record<string, string> = {
  invalid_callback:      "The platform returned an invalid response. Please try again.",
  invalid_state:         "OAuth state was invalid or expired. Please try again.",
  csrf_mismatch:         "Security check failed (CSRF). Please try connecting again.",
  invalid_shop:          "That Shopify store domain looks invalid. Please check it and try again.",
  shop_mismatch:         "The store that authorised doesn't match what you entered. Please try again.",
  token_exchange_failed: "The platform refused the authorisation code. Make sure the app credentials are correct.",
  db_error:              "We saved the connection but hit a database error. Please try again.",
  plan_limit:            "You've reached your plan's connected-store limit. Upgrade or disconnect a store first.",
  not_configured:        "This integration is not configured on the server yet. Please contact support.",
  marketplace_not_participating: "Your seller account doesn't sell in the marketplace you picked. Choose a marketplace you participate in and try again.",
  etsy_denied:           "Etsy authorisation was declined. Please try again and approve access.",
  etsy_oauth_failed:     "Etsy returned an error during authorisation. Please try again.",
  pkce_missing:          "The secure Etsy sign-in session expired. Please start the connection again.",
  no_etsy_shop:          "That Etsy account has no shop. Sign in with the account that owns your Etsy shop.",
  shop_lookup_failed:    "We couldn't read your Etsy shop details. Please try connecting again.",
  access_denied:         "The connection was cancelled on the provider's consent screen. Please try again.",
  walmart_denied:        "Walmart authorisation was declined. Please try again and approve access.",
  walmart_oauth_failed:  "Walmart returned an error during authorisation. Please try again.",
  tiktokshop_denied:     "TikTok Shop authorisation was declined. Please try again and approve access.",
  tiktokshop_oauth_failed: "TikTok Shop returned an error during authorisation. Please try again.",
  no_tiktokshop_shop:    "That TikTok account has no shop. Sign in with the account that owns your TikTok Shop.",
  aliexpress_denied:     "AliExpress authorisation was declined. Please try again and approve access.",
  aliexpress_oauth_failed: "AliExpress returned an error during authorisation. Please try again.",
  no_aliexpress_shop:    "That AliExpress account has no seller shop. Sign in with your seller account.",
  daraz_denied:          "Daraz / Lazada authorisation was declined. Please try again and approve access.",
  daraz_oauth_failed:    "Daraz / Lazada returned an error during authorisation. Please try again.",
  no_daraz_seller:       "That account has no Daraz / Lazada seller shop in the country you picked.",
  mercadolibre_denied:   "Mercado Libre authorisation was declined. Please try again and approve access.",
  unsupported_site:      "That Mercado Libre country isn't supported yet. Pick another country.",
  bigcommerce_denied:    "BigCommerce authorisation was declined. Please try again and approve access.",
  bigcommerce_oauth_failed: "BigCommerce returned an error during authorisation. Please try again.",
  bigcommerce_install_from_app: "Installed from BigCommerce? Connect from here instead, so the store links to your workspace.",
};

const EBAY_ERROR_KEYS = new Set(["access_denied"]);

const ETSY_ERROR_KEYS = new Set([
  "etsy_denied", "etsy_oauth_failed", "pkce_missing", "no_etsy_shop", "shop_lookup_failed",
]);

const CSV_TEMPLATE_HEADERS = [
  "order_id", "order_date", "order_number", "customer_email",
  "gross_revenue", "discounts", "shipping_revenue", "shipping_cost",
  "cogs", "transaction_fees", "taxes", "refund_amount",
  "ad_spend_allocated", "status",
].join(",");

// ── Inner component that uses useSearchParams ────────────────────────────────

function OnboardingInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { update: updateSession } = useSession();

  const [step,      setStep]      = useState<Step>("choose");
  const [,         setPlatform]  = useState<string>("");
  const [loading,   setLoading]   = useState(false);
  const [skipping,  setSkipping]  = useState(false);
  const [error,     setError]     = useState<string | null>(null);
  // Plan-limit errors render as a persistent notice with an upgrade
  // button, separate from the plain error banner.
  const [planLimit, setPlanLimit] = useState<PlanLimitInfo | null>(null);
  const clearError = () => { setError(null); setPlanLimit(null); };
  const [connectedShop, setConnectedShop] = useState<string>("");
  const [connectedPlatform, setConnectedPlatform] = useState<string>("");

  // All-platforms configured status for the choose-step cards: a card is
  // only clickable when its app keys are deployed in the environment;
  // unconfigured platforms stay visible with an "Upcoming" badge and a
  // blocked cursor. null = still loading (cards neutral, non-interactive,
  // no badge — no wrong-state flash, no layout shift). On fetch failure
  // we fall back to the previous behaviour (cards selectable; the
  // per-platform select-step probes still guard) — never hide cards.
  const [platformStatus, setPlatformStatus] = useState<Record<string, boolean> | null>(null);
  const [platformStatusFailed, setPlatformStatusFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/stores/platforms")
      .then((res) => {
        if (!res.ok) throw new Error(`status ${res.status}`);
        return res.json();
      })
      .then((json) => {
        if (cancelled) return;
        const platforms = json?.platforms;
        if (
          platforms && typeof platforms === "object" &&
          Object.values(platforms).every((v) => typeof v === "boolean")
        ) {
          setPlatformStatus(platforms as Record<string, boolean>);
        } else {
          setPlatformStatusFailed(true);
        }
      })
      .catch(() => { if (!cancelled) setPlatformStatusFailed(true); });
    return () => { cancelled = true; };
  }, []);

  // Etsy configuration probe (honest not-configured state)
  const [etsyConfig, setEtsyConfig] = useState<{ configured: boolean; missingEnvVars: string[] } | null>(null);
  const [ebayMarketplace, setEbayMarketplace] = useState<string>("EBAY_US");

  // Shopify
  const [shopDomain, setShopDomain] = useState("");

  // Amazon
  const [amazonRegion, setAmazonRegion] = useState<string>("na");
  const [amazonMarketplaceId, setAmazonMarketplaceId] = useState<string>(
    AMAZON_MARKETPLACES.find((m) => m.region === "na")?.id ?? ""
  );
  const [amazonConfig, setAmazonConfig] = useState<
    { configured: boolean; missingEnvVars: string[] } | null
  >(null);
  // WooCommerce
  const [wooStoreUrl, setWooStoreUrl] = useState("");
  const [wooConsumerKey, setWooConsumerKey] = useState("");
  const [wooConsumerSecret, setWooConsumerSecret] = useState("");


  // Phase 2 OAuth platforms (shared step)
  const [phase2Config, setPhase2Config] = useState<
    Partial<Record<Phase2Platform, { configured: boolean; missingEnvVars: string[] }>>
  >({});
  const [phase2Choice, setPhase2Choice] = useState<Partial<Record<Phase2Platform, string>>>({});
  // Walmart Seller-Center-initiated entry forwards these to the auth POST.
  const [walmartEntry, setWalmartEntry] = useState<{ walmartCallbackUri?: string; clientType?: string }>({});

  // CSV
  const [csvFile,    setCsvFile]    = useState<File | null>(null);
  const [csvStoreName, setCsvStoreName] = useState("");
  const [csvStatus,  setCsvStatus]  = useState<{ imported: number; errors: number } | null>(null);

  // ── Handle ?connected=shopify or ?error=xxx from the OAuth callback ────────
  /* eslint-disable react-hooks/set-state-in-effect -- OAuth-callback handling: the step/error state must be derived from the client-side query string once after the redirect lands; no SSR alternative */
  useEffect(() => {
    const connected = searchParams.get("connected");
    const errKey    = searchParams.get("error");
    const shop      = searchParams.get("shop");
    const platform  = searchParams.get("platform");
    const walmartCallbackUri = searchParams.get("walmartCallbackUri");
    const clientType = searchParams.get("clientType");
    if (walmartCallbackUri || clientType) {
      setWalmartEntry({
        ...(walmartCallbackUri ? { walmartCallbackUri } : {}),
        ...(clientType ? { clientType } : {}),
      });
      setStep("walmart");
    }

    if (connected && CONNECTABLE_PLATFORMS.includes(connected)) {
      setConnectedShop(shop ?? "");
      setConnectedPlatform(connected);
      setStep("done");
    } else if (errKey) {
      const planInfo = planLimitFromErrorKey(errKey);
      if (planInfo) {
        setPlanLimit(planInfo);
      } else {
        const msg = ERROR_MESSAGES[errKey] ?? `Connection failed (${errKey}). Please try again.`;
        setError(msg);
      }
      setStep(
        platform && CONNECTABLE_PLATFORMS.includes(platform)
          ? (platform as Step)
          : ETSY_ERROR_KEYS.has(errKey) ? "etsy"
          : EBAY_ERROR_KEYS.has(errKey) ? "ebay" : "shopify"
      );
    }
    // Clean query params from URL without re-rendering
    if (connected || errKey) {
      window.history.replaceState({}, "", "/onboarding");
    }
  }, [searchParams]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // ── Helpers ───────────────────────────────────────────────────────────────

  const downloadTemplate = () => {
    // Use today's date so imported orders fall in the current period
    const today = new Date();
    const pad   = (n: number) => String(n).padStart(2, "0");
    const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const exampleRow = [
      "1001", todayStr, "#1001", "customer@example.com",
      "49.99", "0", "0", "4.50",
      "12.00", "1.75", "0", "0",
      "8.00", "fulfilled",
    ].join(",");
    const csv  = [CSV_TEMPLATE_HEADERS, exampleRow].join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href     = url;
    a.download = "getprofitcalc-import-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  /** Normalise + validate the shop domain the user typed */
  const normaliseShopDomain = (raw: string): string | null => {
    let d = raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
    // If user typed just "mystorename" without the TLD, append it
    if (!d.includes(".")) d = `${d}.myshopify.com`;
    if (!/^[a-z0-9-]+\.myshopify\.com$/.test(d)) return null;
    return d;
  };

  // ── Connect handlers ──────────────────────────────────────────────────────

  const connectShopify = async () => {
    const domain = normaliseShopDomain(shopDomain);
    if (!domain) {
      setError("Enter a valid Shopify domain — e.g. your-store.myshopify.com");
      return;
    }
    setLoading(true);
    clearError();
    try {
      const res  = await fetch("/api/stores/shopify/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shop: domain }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "Failed to start Shopify connection.");
        return;
      }
      // Redirect to Shopify's OAuth page — page will navigate away
      if (json.oauthUrl) {
        window.location.href = json.oauthUrl;
      } else {
        setError(json.message ?? "No OAuth URL returned.");
      }
    } catch {
      setError("Network error — please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  // Amazon: check server configuration when the step is opened so a
  // not-configured deployment says so honestly (with the missing vars)
  // instead of failing at redirect time.
  useEffect(() => {
    if (step !== "amazon" || amazonConfig) return;
    let cancelled = false;
    fetch("/api/stores/amazon/auth")
      .then((res) => res.json())
      .then((json) => {
        if (!cancelled && typeof json?.configured === "boolean") {
          setAmazonConfig({
            configured: json.configured,
            missingEnvVars: Array.isArray(json.missingEnvVars) ? json.missingEnvVars : [],
          });
        }
      })
      .catch(() => {
        if (!cancelled) setAmazonConfig({ configured: false, missingEnvVars: [] });
      });
    return () => { cancelled = true; };
  }, [step, amazonConfig]);

  const connectAmazon = async () => {
    setLoading(true);
    clearError();
    try {
      const res = await fetch("/api/stores/amazon/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ region: amazonRegion, marketplaceId: amazonMarketplaceId }),
      });
      const json = await res.json();
      if (!res.ok) {
        if (json.code === "not_configured") {
          setAmazonConfig({ configured: false, missingEnvVars: json.missingEnvVars ?? [] });
        }
        setError(json.error ?? "Failed to start Amazon connection.");
        return;
      }
      if (json.oauthUrl) {
        window.location.href = json.oauthUrl;
      } else {
        setError("No authorisation URL returned.");
      }
    } catch {
      setError("Network error — please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  // Probe Etsy server configuration when the Etsy step opens, so a
  // not-configured deployment says so (with the missing env vars)
  // instead of failing after the click.
  useEffect(() => {
    if (step !== "etsy" || etsyConfig) return;
    fetch("/api/stores/etsy/auth")
      .then((r) => r.json())
      .then((j) => setEtsyConfig({
        configured: !!j.configured,
        missingEnvVars: Array.isArray(j.missingEnvVars) ? j.missingEnvVars : [],
      }))
      .catch(() => setEtsyConfig({ configured: true, missingEnvVars: [] }));
  }, [step, etsyConfig]);

  const connectEtsy = async () => {
    setLoading(true);
    clearError();
    try {
      const res  = await fetch("/api/stores/etsy/auth", { method: "POST" });
      const json = await res.json();
      if (!res.ok) {
        if (Array.isArray(json.missingEnvVars)) {
          setEtsyConfig({ configured: false, missingEnvVars: json.missingEnvVars });
        }
        setError(json.error ?? "Failed to start Etsy connection.");
        return;
      }
      if (json.oauthUrl) {
        window.location.href = json.oauthUrl;
      } else {
        setError("No authorisation URL returned.");
      }
    } catch {
      setError("Network error — please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  const connectEbay = async () => {
    setLoading(true);
    clearError();
    try {
      const res  = await fetch("/api/stores/ebay/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketplaceId: ebayMarketplace }),
      });
      const json = await res.json();
      if (!res.ok) {
        // Honest not-configured: the server lists the missing EBAY_* vars.
        setError(
          Array.isArray(json.missing) && json.missing.length > 0
            ? `eBay is not configured on this server yet (missing ${json.missing.join(", ")}).`
            : json.error ?? "Failed to start eBay connection."
        );
        return;
      }
      if (json.oauthUrl) {
        window.location.href = json.oauthUrl;
      } else {
        setError("No authorisation URL returned.");
      }
    } catch {
      setError("Network error — please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  const connectWooCommerce = async () => {
    if (!wooStoreUrl.trim() || !wooConsumerKey.trim() || !wooConsumerSecret.trim()) {
      setError("Enter your store URL and both API keys.");
      return;
    }
    setLoading(true);
    clearError();
    try {
      const res = await fetch("/api/stores/woocommerce/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeUrl: wooStoreUrl.trim(),
          consumerKey: wooConsumerKey.trim(),
          consumerSecret: wooConsumerSecret.trim(),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const planInfo = parsePlanLimit(res.status, json);
        if (planInfo) setPlanLimit(planInfo);
        else setError(json.error ?? "Couldn't connect your WooCommerce store. Please try again.");
        return;
      }
      setConnectedPlatform("woocommerce");
      setConnectedShop(json.name ?? json.domain ?? "");
      setWooConsumerKey("");
      setWooConsumerSecret("");
      setStep("done");
    } catch {
      setError("Network error — please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  // Phase 2: probe server configuration when a platform step opens so a
  // not-configured deployment says so honestly (missing env vars + the
  // provider approval note) instead of failing at redirect time.
  useEffect(() => {
    if (!PHASE2_PLATFORMS.includes(step as Phase2Platform)) return;
    const platform = step as Phase2Platform;
    if (phase2Config[platform]) return;
    let cancelled = false;
    fetch(`/api/stores/${platform}/auth`)
      .then((res) => res.json())
      .then((json) => {
        if (!cancelled && typeof json?.configured === "boolean") {
          setPhase2Config((prev) => ({
            ...prev,
            [platform]: {
              configured: json.configured,
              missingEnvVars: Array.isArray(json.missingEnvVars) ? json.missingEnvVars : [],
            },
          }));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPhase2Config((prev) => ({ ...prev, [platform]: { configured: false, missingEnvVars: [] } }));
        }
      });
    return () => { cancelled = true; };
  }, [step, phase2Config]);

  const connectPhase2 = async (platform: Phase2Platform) => {
    const ui = PHASE2_UI[platform];
    const choice = phase2Choice[platform] ?? ui.defaultChoice ?? "";
    const body: Record<string, string> = {};
    if (ui.bodyKey && choice) body[ui.bodyKey] = choice;
    if (platform === "walmart") Object.assign(body, walmartEntry);
    setLoading(true);
    clearError();
    try {
      const res = await fetch(`/api/stores/${platform}/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (Array.isArray(json.missingEnvVars) || Array.isArray(json.missing)) {
          setPhase2Config((prev) => ({
            ...prev,
            [platform]: { configured: false, missingEnvVars: json.missingEnvVars ?? json.missing ?? [] },
          }));
        }
        setError(json.error ?? `Failed to start ${STORE_PLATFORMS[platform].label} connection.`);
        return;
      }
      if (json.oauthUrl) {
        window.location.href = json.oauthUrl;
      } else {
        setError("No authorisation URL returned.");
      }
    } catch {
      setError("Network error — please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  const importCSV = async () => {
    if (!csvFile)              { setError("Select a CSV file to upload.");  return; }
    if (!csvStoreName.trim())  { setError("Enter a store name.");           return; }
    setLoading(true);
    clearError();
    try {
      const formData = new FormData();
      formData.append("file",      csvFile);
      formData.append("storeName", csvStoreName);
      const res  = await fetch("/api/orders/import", { method: "POST", body: formData });
      const json = await res.json();
      if (!res.ok) {
        const info = parsePlanLimit(res.status, json);
        if (info) setPlanLimit(info);
        else setError(json.error ?? "Import failed.");
        return;
      }
      if (json.planLimitSkipped > 0 && json.message) setError(json.message);
      setCsvStatus({ imported: json.imported, errors: json.errors });
      setStep("done");
    } catch {
      setError("Network error — please try again.");
    } finally {
      setLoading(false);
    }
  };

  /**
   * "I'll do this later" — a real skip, not just a navigation.
   *
   * The old button only did router.push("/dashboard"): it changed no
   * state, so the dashboard's blocking OnboardingModal (which shows
   * whenever onboardingCompleted is false) came straight back — the
   * user experienced it as being sent back to onboarding. This handler
   * completes onboarding first (PATCH /api/user, flag only — currency
   * and timezone stay unset, so the user can set them later in Settings
   * instead of having detected values locked in for them), refreshes
   * the session so the JWT carries onboardingCompleted: true (same
   * updateSession pattern the modal uses — without it the modal would
   * reappear on the next page from the stale token), and only then
   * navigates. If the save fails we stay on this page with the error
   * shown — navigating without the flag would just loop again.
   */
  const skipOnboarding = async () => {
    if (skipping) return;
    setSkipping(true);
    clearError();
    try {
      const res = await fetch("/api/user", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ onboardingCompleted: true }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setError(typeof j?.error === "string" ? j.error : "Couldn't skip setup. Check your connection and try again.");
        return;
      }
      await updateSession({ user: { onboardingCompleted: true } }).catch(() => {});
      router.push("/dashboard");
      router.refresh();
    } catch {
      setError("Network error — please check your connection and try again.");
    } finally {
      setSkipping(false);
    }
  };

  // ── Render ────────────────────────────────────────────────────────────────

  const stepTitle: Record<Step, string> = {
    choose:      "Connect your first store",
    shopify:     "Connect Shopify",
    amazon:      "Connect Amazon",
    etsy:        "Connect Etsy",
    ebay:        "Connect eBay",
    woocommerce: "Connect WooCommerce",
    walmart:     "Connect Walmart Marketplace",
    tiktokshop:  "Connect TikTok Shop",
    aliexpress:  "Connect AliExpress",
    daraz:       "Connect Daraz / Lazada",
    mercadolibre: "Connect Mercado Libre",
    bigcommerce: "Connect BigCommerce",
    csv:         "Import via CSV",
    done:        "You're all set! 🎉",
  };

  return (
    <div className="min-h-screen bg-[var(--color-muted)] flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-2xl">
        {/* Header */}
        <div className="text-center mb-8">
          <Link href="/" className="inline-flex items-center gap-2 font-bold text-2xl mb-6">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--color-primary)] text-white">
              <Calculator className="h-5 w-5" />
            </span>
            <span>Profit<span className="text-[var(--color-primary)]">Calc</span></span>
          </Link>
          <h1 className="text-2xl font-bold text-[var(--color-foreground)]">
            {stepTitle[step]}
          </h1>
          {step === "choose" && (
            <p className="text-[var(--color-muted-foreground)] mt-1 text-sm">
              Connect your store or upload a CSV — takes less than 2 minutes.
            </p>
          )}
          {step === "done" && (
            <p className="text-[var(--color-muted-foreground)] mt-1 text-sm">
              Your data is importing. Profit insights will appear within minutes.
            </p>
          )}
        </div>

        <div className="bg-[var(--color-card)] rounded-2xl border border-[var(--color-border)] p-6 sm:p-8 shadow-sm">

          {/* Error banner — plan limits get the persistent upgrade notice */}
          {planLimit ? (
            <div className="mb-5">
              <PlanLimitNotice info={planLimit} onDismiss={() => setPlanLimit(null)} />
            </div>
          ) : error && (
            <div className="mb-5 flex items-start gap-3 rounded-lg bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 px-4 py-3 text-sm text-red-600 dark:text-red-400">
              <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* ── Choose platform ── */}
          {step === "choose" && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" aria-busy={platformStatus === null && !platformStatusFailed}>
                {PLATFORMS.map(({ id, label, icon: Icon, desc }) => {
                  // Registry key for this card (CSV card = csv_manual).
                  const statusKey = id === "csv" ? "csv_manual" : id;
                  const statusLoading = platformStatus === null && !platformStatusFailed;
                  // Only clickable when its keys are deployed in the
                  // environment. WooCommerce/CSV report true always.
                  // Unknown id in the map counts as upcoming, never open.
                  const upcoming = platformStatus !== null && platformStatus[statusKey] !== true;
                  const blocked = statusLoading || upcoming;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-disabled={blocked || undefined}
                      aria-label={upcoming ? `${label} — upcoming, not available yet` : undefined}
                      title={upcoming ? `${label} is coming soon` : undefined}
                      onClick={() => {
                        if (blocked) return;
                        setPlatform(id); setStep(id as Step); clearError();
                      }}
                      className={cn(
                        "flex items-start gap-3 text-left p-4 rounded-xl border-2 transition-all",
                        upcoming
                          ? "border-[var(--color-border)] cursor-not-allowed opacity-60"
                          : statusLoading
                            ? "border-[var(--color-border)] cursor-progress"
                            : "border-[var(--color-border)] hover:border-[var(--color-primary)] hover:bg-[var(--color-accent)]"
                      )}
                    >
                      <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--color-muted)] flex-shrink-0 mt-0.5">
                        <Icon className={cn("h-5 w-5", upcoming ? "text-[var(--color-muted-foreground)]" : "text-[var(--color-primary)]")} />
                      </span>
                      <div className="min-w-0">
                        <p className="font-semibold text-[var(--color-foreground)] flex flex-wrap items-center gap-x-2 gap-y-1">
                          {label}
                          {upcoming && (
                            <span className="inline-flex items-center rounded-full bg-amber-100 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                              Upcoming
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-[var(--color-muted-foreground)] mt-0.5 leading-relaxed">{desc}</p>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="text-center pt-1">
                <button
                  onClick={() => void skipOnboarding()}
                  disabled={skipping}
                  className="text-sm text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)] transition-colors underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {skipping ? "Skipping…" : "I'll do this later"}
                </button>
              </div>
            </div>
          )}

          {/* ── Shopify ── */}
          {step === "shopify" && (
            <div className="space-y-5">
              <p className="text-sm text-[var(--color-muted-foreground)]">
                We&apos;ll redirect you to Shopify to authorise the connection. Your store domain looks like{" "}
                <code className="bg-[var(--color-muted)] px-1.5 py-0.5 rounded text-xs">your-store.myshopify.com</code>.
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="shop-domain">Shopify Store Domain</Label>
                <Input
                  id="shop-domain"
                  placeholder="your-store.myshopify.com"
                  value={shopDomain}
                  onChange={(e) => { setShopDomain(e.target.value); clearError(); }}
                  onKeyDown={(e) => e.key === "Enter" && connectShopify()}
                  autoFocus
                />
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  You can also paste the full URL — we&apos;ll extract the domain.
                </p>
              </div>
              <div className="flex gap-3">
                <Button
                  onClick={connectShopify}
                  disabled={loading || !shopDomain.trim()}
                  className="gap-2 flex-1"
                >
                  {loading
                    ? <><Loader2 className="h-4 w-4 animate-spin" /> Redirecting to Shopify…</>
                    : <><ArrowRight className="h-4 w-4" /> Connect via OAuth</>}
                </Button>
                <Button variant="outline" onClick={() => { setStep("choose"); clearError(); }}>
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}



          {/* ── Amazon ── */}
          {step === "amazon" && (
            <div className="space-y-5">
              <p className="text-sm text-[var(--color-muted-foreground)]">
                We&apos;ll redirect you to Seller Central to authorise the connection.
                Pick the region and marketplace you sell in — connect each marketplace separately.
                Orders sync automatically; Amazon fees and refunds post a few days after each
                order, so recent profit figures fill in as Amazon reports them.
              </p>
              {amazonConfig && !amazonConfig.configured && (
                <div className="flex items-start gap-3 rounded-lg bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
                  <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
                  <span>
                    Amazon connection isn&apos;t configured on this server yet
                    {amazonConfig.missingEnvVars.length > 0 && (
                      <> — missing {amazonConfig.missingEnvVars.join(", ")}</>
                    )}
                    . Once the SP-API app credentials are set, this step will work.
                  </span>
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="amazon-region">Region</Label>
                  <select
                    id="amazon-region"
                    value={amazonRegion}
                    onChange={(e) => {
                      const region = e.target.value;
                      setAmazonRegion(region);
                      setAmazonMarketplaceId(
                        AMAZON_MARKETPLACES.find((m) => m.region === region)?.id ?? ""
                      );
                      clearError();
                    }}
                    className="flex h-10 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-3 py-2 text-sm text-[var(--color-foreground)]"
                  >
                    {(STORE_PLATFORMS.amazon.regions ?? []).map((region) => (
                      <option key={region} value={region}>
                        {AMAZON_REGION_LABELS[region] ?? region}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="amazon-marketplace">Marketplace</Label>
                  <select
                    id="amazon-marketplace"
                    value={amazonMarketplaceId}
                    onChange={(e) => { setAmazonMarketplaceId(e.target.value); clearError(); }}
                    className="flex h-10 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-3 py-2 text-sm text-[var(--color-foreground)]"
                  >
                    {AMAZON_MARKETPLACES.filter((m) => m.region === amazonRegion).map((m) => (
                      <option key={m.id} value={m.id}>{m.label}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="flex gap-3">
                <Button
                  onClick={connectAmazon}
                  disabled={loading || !amazonMarketplaceId || amazonConfig?.configured === false}
                  className="gap-2 flex-1"
                >
                  {loading
                    ? <><Loader2 className="h-4 w-4 animate-spin" /> Redirecting to Seller Central…</>
                    : <><ArrowRight className="h-4 w-4" /> Connect via Seller Central</>}
                </Button>
                <Button variant="outline" onClick={() => { setStep("choose"); clearError(); }}>
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* ── Etsy ── */}
          {step === "etsy" && (
            <div className="space-y-5">
              <p className="text-sm text-[var(--color-muted-foreground)]">
                We&apos;ll redirect you to Etsy to authorise read-only access to your
                shop, receipts and listings. Orders then sync automatically —
                Etsy has no webhooks, so updates arrive on our regular sync schedule.
              </p>
              {etsyConfig && !etsyConfig.configured && (
                <div className="flex items-start gap-3 p-4 rounded-lg bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 text-sm text-amber-700 dark:text-amber-300">
                  <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
                  <span>
                    Etsy connection isn&apos;t configured on this server yet.
                    Missing environment variables:{" "}
                    <code className="font-mono text-xs">{etsyConfig.missingEnvVars.join(", ")}</code>.
                    Once the Etsy developer app credentials are set, this button will work.
                  </span>
                </div>
              )}
              <div className="flex gap-3">
                <Button
                  onClick={connectEtsy}
                  disabled={loading || (etsyConfig !== null && !etsyConfig.configured)}
                  className="gap-2 flex-1"
                >
                  {loading
                    ? <><Loader2 className="h-4 w-4 animate-spin" /> Redirecting to Etsy…</>
                    : <><ArrowRight className="h-4 w-4" /> Connect Etsy via OAuth</>}
                </Button>
                <Button variant="outline" onClick={() => { setStep("choose"); clearError(); }}>
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* ── eBay ── */}
          {step === "ebay" && (
            <div className="space-y-5">
              <p className="text-sm text-[var(--color-muted-foreground)]">
                We&apos;ll redirect you to eBay to authorise the connection. Orders and
                marketplace fees sync automatically; we never see your eBay password.
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="ebay-marketplace">eBay Marketplace</Label>
                <select
                  id="ebay-marketplace"
                  value={ebayMarketplace}
                  onChange={(e) => { setEbayMarketplace(e.target.value); clearError(); }}
                  className="flex h-10 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-3 py-2 text-sm text-[var(--color-foreground)]"
                >
                  {EBAY_MARKETPLACES.map((m) => (
                    <option key={m.id} value={m.id}>{m.label}</option>
                  ))}
                </select>
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  Pick the eBay site you sell on — it sets the store currency.
                </p>
              </div>
              <div className="flex gap-3">
                <Button onClick={connectEbay} disabled={loading} className="gap-2 flex-1">
                  {loading
                    ? <><Loader2 className="h-4 w-4 animate-spin" /> Redirecting to eBay…</>
                    : <><ArrowRight className="h-4 w-4" /> Connect via eBay OAuth</>}
                </Button>
                <Button variant="outline" onClick={() => { setStep("choose"); clearError(); }}>
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* ── WooCommerce ── */}
          {step === "woocommerce" && (
            <div className="space-y-5">
              <p className="text-sm text-[var(--color-muted-foreground)]">
                In your WordPress admin, go to{" "}
                <strong>WooCommerce → Settings → Advanced → REST API → Add key</strong>,
                set permissions to <strong>Read/Write</strong>, and paste the consumer
                key and secret here. Your store must use HTTPS.
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="woo-store-url">Store URL</Label>
                <Input
                  id="woo-store-url"
                  placeholder="https://yourstore.com"
                  value={wooStoreUrl}
                  onChange={(e) => { setWooStoreUrl(e.target.value); clearError(); }}
                  autoFocus
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="woo-consumer-key">Consumer Key</Label>
                <Input
                  id="woo-consumer-key"
                  placeholder="ck_…"
                  type="password"
                  autoComplete="off"
                  value={wooConsumerKey}
                  onChange={(e) => { setWooConsumerKey(e.target.value); clearError(); }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="woo-consumer-secret">Consumer Secret</Label>
                <Input
                  id="woo-consumer-secret"
                  placeholder="cs_…"
                  type="password"
                  autoComplete="off"
                  value={wooConsumerSecret}
                  onChange={(e) => { setWooConsumerSecret(e.target.value); clearError(); }}
                  onKeyDown={(e) => e.key === "Enter" && connectWooCommerce()}
                />
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  Keys are encrypted at rest and only used to read your orders and products.
                </p>
              </div>
              <div className="flex gap-3">
                <Button
                  onClick={connectWooCommerce}
                  disabled={loading || !wooStoreUrl.trim() || !wooConsumerKey.trim() || !wooConsumerSecret.trim()}
                  className="gap-2 flex-1"
                >
                  {loading
                    ? <><Loader2 className="h-4 w-4 animate-spin" /> Checking your keys…</>
                    : <><ArrowRight className="h-4 w-4" /> Connect WooCommerce</>}
                </Button>
                <Button variant="outline" onClick={() => { setStep("choose"); clearError(); }}>
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* ── Phase 2 OAuth platforms (shared step) ── */}
          {PHASE2_PLATFORMS.includes(step as Phase2Platform) && (() => {
            const platform = step as Phase2Platform;
            const ui = PHASE2_UI[platform];
            const config = phase2Config[platform];
            const label = STORE_PLATFORMS[platform].label;
            return (
              <div className="space-y-5">
                <p className="text-sm text-[var(--color-muted-foreground)]">{ui.blurb}</p>
                {config && !config.configured && (
                  <div className="flex items-start gap-3 rounded-lg bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
                    <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
                    <span>
                      {label} connection isn&apos;t configured on this server yet
                      {config.missingEnvVars.length > 0 && (
                        <> — missing <code className="font-mono text-xs">{config.missingEnvVars.join(", ")}</code></>
                      )}
                      . {ui.notConfiguredNote}
                    </span>
                  </div>
                )}
                {ui.selectorLabel && ui.selectorOptions && (
                  <div className="space-y-1.5">
                    <Label htmlFor={`${platform}-choice`}>{ui.selectorLabel}</Label>
                    <select
                      id={`${platform}-choice`}
                      value={phase2Choice[platform] ?? ui.defaultChoice ?? ""}
                      onChange={(e) => {
                        setPhase2Choice((prev) => ({ ...prev, [platform]: e.target.value }));
                        clearError();
                      }}
                      className="flex h-10 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-3 py-2 text-sm text-[var(--color-foreground)]"
                    >
                      {ui.selectorOptions.map((m) => (
                        <option key={m.id} value={m.id}>{m.label}</option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="flex gap-3">
                  <Button
                    onClick={() => connectPhase2(platform)}
                    disabled={loading || config?.configured === false}
                    className="gap-2 flex-1"
                  >
                    {loading
                      ? <><Loader2 className="h-4 w-4 animate-spin" /> Redirecting to {label}…</>
                      : <><ArrowRight className="h-4 w-4" /> Connect {label} via OAuth</>}
                  </Button>
                  <Button variant="outline" onClick={() => { setStep("choose"); clearError(); }}>
                    <ArrowLeft className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            );
          })()}

          {/* ── CSV ── */}
          {step === "csv" && (
            <div className="space-y-4">
              <div className="flex items-start gap-3 p-4 rounded-lg bg-[var(--color-accent)] border border-[var(--color-border)]">
                <Upload className="h-5 w-5 text-[var(--color-primary)] flex-shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-medium text-[var(--color-foreground)]">CSV Format</p>
                  <p className="text-xs text-[var(--color-muted-foreground)] mt-0.5">
                    Download our template to see the expected column format.
                  </p>
                  <button onClick={downloadTemplate} className="text-xs text-[var(--color-primary)] hover:underline mt-1">
                    ↓ Download CSV template
                  </button>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="csv-store-name">Store Name</Label>
                <Input id="csv-store-name" placeholder="My Store (CSV Import)" value={csvStoreName} onChange={(e) => setCsvStoreName(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="csv-file">CSV File</Label>
                <Input
                  id="csv-file"
                  type="file"
                  accept=".csv"
                  className="cursor-pointer"
                  onChange={(e) => setCsvFile(e.target.files?.[0] ?? null)}
                />
                {csvFile && (
                  <p className="text-xs text-[var(--color-muted-foreground)]">
                    Selected: {csvFile.name} ({(csvFile.size / 1024).toFixed(1)} KB)
                  </p>
                )}
              </div>
              <div className="flex gap-3">
                <Button onClick={importCSV} disabled={loading || !csvFile} className="gap-2 flex-1">
                  {loading
                    ? <><Loader2 className="h-4 w-4 animate-spin" /> Importing…</>
                    : <><Upload className="h-4 w-4" /> Import Orders</>}
                </Button>
                <Button variant="outline" onClick={() => { setStep("choose"); clearError(); }}>
                  <ArrowLeft className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* ── Done ── */}
          {step === "done" && (
            <div className="text-center space-y-6 py-4">
              <div className="inline-flex h-16 w-16 items-center justify-center rounded-full bg-green-100 dark:bg-green-950">
                <CheckCircle2 className="h-8 w-8 text-green-600 dark:text-green-400" />
              </div>

              {connectedShop && (
                <div className="rounded-lg bg-[var(--color-muted)] p-4 text-sm">
                  <p className="font-semibold text-[var(--color-foreground)] mb-1">
                    {(STORE_PLATFORMS[connectedPlatform as keyof typeof STORE_PLATFORMS]?.label ?? "Store")} connected
                  </p>
                  <p className="text-[var(--color-muted-foreground)]">
                    <strong>{connectedShop}</strong> is connected. Orders are syncing in the background.
                  </p>
                </div>
              )}

              {csvStatus && (
                <div className="rounded-lg bg-[var(--color-muted)] p-4 text-sm">
                  <p className="font-semibold text-[var(--color-foreground)] mb-1">Import complete</p>
                  <p className="text-[var(--color-muted-foreground)]">
                    ✅ {csvStatus.imported} orders imported
                    {csvStatus.errors > 0 && ` · ⚠️ ${csvStatus.errors} rows skipped`}
                  </p>
                </div>
              )}

              <div className="rounded-lg bg-[var(--color-muted)] p-4 text-left text-sm">
                <p className="font-semibold text-[var(--color-foreground)] mb-2">Next steps</p>
                <ul className="space-y-1 text-[var(--color-muted-foreground)]">
                  {ONBOARDING_CHECKLIST.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>

              <div className="space-y-3">
                <Button className="w-full gap-2" onClick={() => router.push("/dashboard")}>
                  <ArrowRight className="h-4 w-4" /> Go to Dashboard
                </Button>
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={() => {
                    setStep("choose");
                    setCsvStatus(null);
                    setConnectedShop("");
                    setConnectedPlatform("");
                    clearError();
                  }}
                >
                  Connect Another Store
                </Button>
              </div>
            </div>
          )}
        </div>

        <p className="text-center text-xs text-[var(--color-muted-foreground)] mt-6">
          All store data is encrypted at rest and never shared with third parties.
        </p>
      </div>
    </div>
  );
}

// ── Page wrapper — Suspense boundary required for useSearchParams ─────────────

export default function OnboardingPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-[var(--color-muted)] flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-[var(--color-primary)]" />
      </div>
    }>
      <OnboardingInner />
    </Suspense>
  );
}
