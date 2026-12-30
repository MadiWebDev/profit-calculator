"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import { useSession } from "next-auth/react";
import { formatCurrency } from "@/lib/utils";
import { convertCurrency } from "@/lib/profit-engine";
import { currencyForCountry } from "@/lib/country-currency";
import {
  mostCommonCurrency,
  parseFxRatesPayload,
  resolveDisplayCurrency,
} from "@/lib/display-currency";
import {
  parseDetectedCache,
  serializeDetected,
  type DetectedCurrency,
} from "@/lib/geo-detection";

// ── Currency registry ─────────────────────────────────────────────────────────

export interface CurrencyDef {
  code: string;        // ISO 4217 code, e.g. "USD"
  symbol: string;      // e.g. "$"
  name: string;        // e.g. "US Dollar"
  locale: string;      // BCP 47 locale for Intl.NumberFormat
  label: string;       // Display label in selector, e.g. "US Dollar ($)"
}

// All 148 unique currencies in use across 208 countries/territories.
// (Countries sharing a currency — e.g. Eurozone/EUR, West Africa/XOF,
// Central Africa/XAF, East Caribbean/XCD — are collapsed to one entry.)
// Stored as [code, symbol, name, locale] tuples; `label` is always
// `${name} (${symbol})`, so it is derived instead of repeated 148
// times in every page's first-load bundle.
const CURRENCY_ROWS: [string, string, string, string][] = [
  ["DZD", "د.ج", "Algerian Dinar", "ar-DZ"], ["AOA", "Kz", "Angolan Kwanza", "pt-AO"],
  ["XOF", "CFA", "West African CFA Franc", "fr-BJ"], ["BWP", "P", "Botswana Pula", "en-BW"],
  ["BIF", "FBu", "Burundian Franc", "fr-BI"], ["CVE", "$", "Cape Verdean Escudo", "pt-CV"],
  ["XAF", "FCFA", "Central African CFA Franc", "fr-CM"], ["KMF", "CF", "Comorian Franc", "fr-KM"],
  ["CDF", "FC", "Congolese Franc", "fr-CD"], ["DJF", "Fdj", "Djiboutian Franc", "fr-DJ"],
  ["EGP", "£", "Egyptian Pound", "ar-EG"], ["ERN", "Nfk", "Nakfa", "ti-ER"],
  ["SZL", "L", "Lilangeni", "en-SZ"], ["ETB", "Br", "Ethiopian Birr", "am-ET"],
  ["GMD", "D", "Dalasi", "en-GM"], ["GHS", "₵", "Ghanaian Cedi", "en-GH"],
  ["GNF", "FG", "Guinean Franc", "fr-GN"], ["LSL", "L", "Loti", "en-LS"],
  ["LRD", "$", "Liberian Dollar", "en-LR"], ["LYD", "ل.د", "Libyan Dinar", "ar-LY"],
  ["MGA", "Ar", "Malagasy Ariary", "fr-MG"], ["MWK", "MK", "Malawian Kwacha", "en-MW"],
  ["MRU", "UM", "Ouguiya", "ar-MR"], ["MUR", "₨", "Mauritian Rupee", "en-MU"],
  ["MAD", "د.م.", "Moroccan Dirham", "ar-MA"], ["MZN", "MT", "Mozambican Metical", "pt-MZ"],
  ["NAD", "$", "Namibian Dollar", "en-NA"], ["NGN", "₦", "Naira", "en-NG"],
  ["RWF", "FRw", "Rwandan Franc", "en-RW"], ["STN", "Db", "Dobra", "pt-ST"],
  ["SCR", "₨", "Seychellois Rupee", "en-SC"], ["SLE", "Le", "Leone", "en-SL"],
  ["SOS", "Sh", "Somali Shilling", "so-SO"], ["ZAR", "R", "South African Rand", "en-ZA"],
  ["SSP", "£", "South Sudanese Pound", "en-SS"], ["SDG", "ج.س.", "Sudanese Pound", "ar-SD"],
  ["TZS", "TSh", "Tanzanian Shilling", "en-TZ"], ["TND", "د.ت", "Tunisian Dinar", "ar-TN"],
  ["UGX", "USh", "Ugandan Shilling", "en-UG"], ["ZMW", "ZK", "Zambian Kwacha", "en-ZM"],
  ["ZWL", "$", "Zimbabwean Dollar", "en-ZW"], ["XCD", "$", "East Caribbean Dollar", "en-AG"],
  ["ARS", "$", "Argentine Peso", "es-AR"], ["BSD", "$", "Bahamian Dollar", "en-BS"],
  ["BBD", "$", "Barbadian Dollar", "en-BB"], ["BZD", "$", "Belize Dollar", "en-BZ"],
  ["BOB", "Bs.", "Boliviano", "es-BO"], ["BRL", "R$", "Brazilian Real", "pt-BR"],
  ["CAD", "CA$", "Canadian Dollar", "en-CA"], ["CLP", "$", "Chilean Peso", "es-CL"],
  ["COP", "$", "Colombian Peso", "es-CO"], ["CRC", "₡", "Costa Rican Colón", "es-CR"],
  ["CUP", "$", "Cuban Peso", "es-CU"], ["DOP", "RD$", "Dominican Peso", "es-DO"],
  ["USD", "$", "US Dollar", "en-US"], ["GTQ", "Q", "Quetzal", "es-GT"],
  ["GYD", "$", "Guyanese Dollar", "en-GY"], ["HTG", "G", "Gourde", "fr-HT"],
  ["HNL", "L", "Lempira", "es-HN"], ["JMD", "$", "Jamaican Dollar", "en-JM"],
  ["MXN", "$", "Mexican Peso", "es-MX"], ["NIO", "C$", "Córdoba", "es-NI"],
  ["PAB", "B/.", "Balboa", "es-PA"], ["PYG", "₲", "Guarani", "es-PY"],
  ["PEN", "S/", "Sol", "es-PE"], ["SRD", "$", "Surinamese Dollar", "nl-SR"],
  ["TTD", "$", "Trinidad Dollar", "en-TT"], ["UYU", "$U", "Uruguayan Peso", "es-UY"],
  ["VES", "Bs.S", "Bolívar", "es-VE"], ["AFN", "؋", "Afghani", "fa-AF"],
  ["AMD", "֏", "Dram", "hy-AM"], ["AZN", "₼", "Manat", "az-AZ"],
  ["BHD", ".د.ب", "Bahraini Dinar", "ar-BH"], ["BDT", "৳", "Taka", "bn-BD"],
  ["BTN", "Nu.", "Ngultrum", "dz-BT"], ["BND", "$", "Brunei Dollar", "ms-BN"],
  ["KHR", "៛", "Riel", "km-KH"], ["CNY", "¥", "Yuan Renminbi", "zh-CN"],
  ["EUR", "€", "Euro", "en-DE"], ["GEL", "₾", "Lari", "ka-GE"],
  ["INR", "₹", "Indian Rupee", "en-IN"], ["IDR", "Rp", "Rupiah", "id-ID"],
  ["IRR", "﷼", "Iranian Rial", "fa-IR"], ["IQD", "ع.د", "Iraqi Dinar", "ar-IQ"],
  ["ILS", "₪", "New Shekel", "he-IL"], ["JPY", "¥", "Yen", "ja-JP"],
  ["JOD", "د.ا", "Jordanian Dinar", "ar-JO"], ["KZT", "₸", "Tenge", "kk-KZ"],
  ["KWD", "د.ك", "Kuwaiti Dinar", "ar-KW"], ["KGS", "с", "Som", "ky-KG"],
  ["LAK", "₭", "Kip", "lo-LA"], ["LBP", "ل.ل", "Lebanese Pound", "ar-LB"],
  ["MYR", "RM", "Ringgit", "ms-MY"], ["MVR", "Rf", "Rufiyaa", "dv-MV"],
  ["MNT", "₮", "Tugrik", "mn-MN"], ["MMK", "K", "Kyat", "my-MM"],
  ["NPR", "₨", "Nepalese Rupee", "ne-NP"], ["KPW", "₩", "North Korean Won", "ko-KP"],
  ["OMR", "﷼", "Omani Rial", "ar-OM"], ["PKR", "₨", "Pakistani Rupee", "ur-PK"],
  ["PHP", "₱", "Philippine Peso", "en-PH"], ["QAR", "﷼", "Qatari Riyal", "ar-QA"],
  ["SAR", "﷼", "Saudi Riyal", "ar-SA"], ["SGD", "$", "Singapore Dollar", "en-SG"],
  ["KRW", "₩", "Won", "ko-KR"], ["LKR", "₨", "Sri Lankan Rupee", "si-LK"],
  ["SYP", "£", "Syrian Pound", "ar-SY"], ["TWD", "NT$", "New Taiwan Dollar", "zh-TW"],
  ["TJS", "ЅМ", "Somoni", "tg-TJ"], ["THB", "฿", "Baht", "th-TH"],
  ["TRY", "₺", "Turkish Lira", "tr-TR"], ["TMT", "m", "Manat", "tk-TM"],
  ["AED", "د.إ", "UAE Dirham", "ar-AE"], ["UZS", "so'm", "Som", "uz-UZ"],
  ["VND", "₫", "Dong", "vi-VN"], ["YER", "﷼", "Yemeni Rial", "ar-YE"],
  ["ALL", "L", "Lek", "sq-AL"], ["BYN", "Br", "Belarusian Ruble", "be-BY"],
  ["BAM", "KM", "Convertible Mark", "bs-BA"], ["BGN", "лв", "Bulgarian Lev", "bg-BG"],
  ["CZK", "Kč", "Czech Koruna", "cs-CZ"], ["DKK", "kr", "Danish Krone", "da-DK"],
  ["HUF", "Ft", "Forint", "hu-HU"], ["ISK", "kr", "Icelandic Króna", "is-IS"],
  ["CHF", "CHF", "Swiss Franc", "de-CH"], ["MDL", "L", "Moldovan Leu", "ro-MD"],
  ["MKD", "ден", "Denar", "mk-MK"], ["NOK", "kr", "Norwegian Krone", "nb-NO"],
  ["PLN", "zł", "Zloty", "pl-PL"], ["RON", "lei", "Romanian Leu", "ro-RO"],
  ["RUB", "₽", "Russian Ruble", "ru-RU"], ["RSD", "дин.", "Serbian Dinar", "sr-RS"],
  ["SEK", "kr", "Swedish Krona", "sv-SE"], ["UAH", "₴", "Hryvnia", "uk-UA"],
  ["GBP", "£", "British Pound", "en-GB"], ["AUD", "A$", "Australian Dollar", "en-AU"],
  ["FJD", "$", "Fijian Dollar", "en-FJ"], ["WST", "T", "Tala", "sm-WS"],
  ["SBD", "$", "Solomon Islands Dollar", "en-SB"], ["TOP", "T$", "Paʻanga", "to-TO"],
  ["VUV", "VT", "Vatu", "bi-VU"], ["PGK", "K", "Kina", "en-PG"],
  ["NZD", "NZ$", "New Zealand Dollar", "en-NZ"], ["HKD", "$", "Hong Kong Dollar", "zh-HK"],
  ["MOP", "MOP$", "Pataca", "zh-MO"], ["KYD", "$", "Cayman Islands Dollar", "en-KY"],
  ["GIP", "£", "Gibraltar Pound", "en-GI"], ["XPF", "₣", "CFP Franc", "fr-NC"],
];

export const CURRENCIES: CurrencyDef[] = CURRENCY_ROWS.map(
  ([code, symbol, name, locale]) => ({
    code,
    symbol,
    name,
    locale,
    label: `${name} (${symbol})`,
  }),
);
/**
 * The fixed server default. The registry is ordered by region (Africa
 * first), so CURRENCIES[0] is DZD — NOT a sensible default. The server
 * renders this before any client-side resolution runs, so it must be
 * USD: Googlebot and every first paint see USD, and geo detection only
 * ever runs client-side after mount (see the geo effect below). The
 * documented precedence (user > team > stored > geo > store > USD)
 * ends in USD, so the initial state matches the last resort.
 */
const FALLBACK = CURRENCIES.find((c) => c.code === "USD") ?? CURRENCIES[0];
const LS_KEY   = "profit_selected_currency";
// Auto-detected currency (location / IP), cached separately from the
// explicit choice so a detected default never overwrites a saved one.
const DET_KEY  = "profit_detected_currency";

// The detection result type lives in @/lib/geo-detection (with the
// cache helpers); re-exported here so existing importers keep working.
export type { DetectedCurrency } from "@/lib/geo-detection";

// ── Context shape ─────────────────────────────────────────────────────────────

export interface CurrencyContextValue {
  /** ISO 4217 code, e.g. "USD" */
  currency: string;
  /** Symbol string, e.g. "$" */
  symbol: string;
  /** Full definition object */
  currencyDef: CurrencyDef;
  /**
   * Change the active currency — SESSION-ONLY view currency, since the
   * onboarding build. It re-renders figures in the picked currency for
   * reference, and nothing is persisted: no PATCH /api/user, no
   * localStorage write. The locked display currency returns on reload
   * or navigation. `opts.persist` is accepted for backward
   * compatibility and ignored. Logged-out visitors get the same
   * in-memory behaviour.
   */
  setCurrency: (code: string, opts?: { persist?: boolean }) => void;
  /**
   * True when the currency currently shown is a session-only view
   * override (picked in the navbar converter) rather than the user's
   * locked display currency.
   */
  viewOnly: boolean;
  /**
   * Forget the explicit choice and re-resolve from the precedence
   * rule (used by Settings after the saved preference is cleared).
   * The next resolution run picks up the team setting / geo / store
   * default. Does not write anything server-side by itself.
   */
  resetCurrencyPreference: () => void;
  /**
   * The auto-detected currency (location / IP), or null when nothing
   * was detected. Shown in Settings so the user can see what their
   * location suggests. Never overwrites a saved preference.
   */
  detectedCurrency: DetectedCurrency | null;
  /**
   * Report base currency: the team's most common store currency (the
   * same rule the server uses when aggregating reports). Money figures
   * arrive in the client in this currency; formatMoney converts FROM
   * it into the display currency. "USD" until the stores list
   * resolves — see the convert() guard for why that is safe.
   */
  baseCurrency: string;
  /** ISO timestamp of the provider data behind the current rates, or null when unknown. */
  ratesAsOf: string | null;
  /** True once a rates table has loaded (refreshed every 60s while open). */
  ratesAvailable: boolean;
  /**
   * True while the first rates load is still outstanding. The converter
   * shows "Loading rates…" instead of "Rates unavailable" in this state,
   * so a signed-in user never sees an error for a fetch that simply
   * hasn't run yet (see the FX effect below).
   */
  ratesLoading: boolean;
  /**
   * Convert between any two currencies at the live rate — the
   * converter widget's engine. Fail-open like convert(): unknown
   * currencies or missing rates return the amount unchanged.
   */
  convertTo: (amount: number, fromCurrency: string, toCurrency: string) => number;
  /**
   * Convert an amount FROM the given currency INTO the display currency
   * using cached FX rates. Returns the amount unchanged when rates are
   * unavailable or the currencies match — never throws in the UI.
   */
  convert: (amount: number, fromCurrency: string) => number;
  /** convert() + formatCurrency() in one step. */
  formatMoney: (amount: number, fromCurrency: string) => string;
}

// Safe default used by createContext (never actually reaches consumers
// that are wrapped in <CurrencyProvider>)
export const CurrencyContext = createContext<CurrencyContextValue>({
  currency:    FALLBACK.code,
  symbol:      FALLBACK.symbol,
  currencyDef: FALLBACK,
  setCurrency: () => {},
  viewOnly: false,
  resetCurrencyPreference: () => {},
  detectedCurrency: null,
  baseCurrency: FALLBACK.code,
  ratesAsOf: null,
  ratesAvailable: false,
  ratesLoading: true,
  convertTo: (amount) => amount,
  convert: (amount) => amount,
  formatMoney: (amount, fromCurrency) => formatCurrency(amount, fromCurrency),
});

// ── Hook ──────────────────────────────────────────────────────────────────────

export function useCurrency(): CurrencyContextValue {
  return useContext(CurrencyContext);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

export function getCurrencyDef(code: string): CurrencyDef {
  return CURRENCIES.find((c) => c.code === code) ?? FALLBACK;
}

/**
 * A saved/remote currency code is usable only when it is a real
 * registry currency — stricter than isValidCurrencyCode (shape only),
 * so a stale or hand-edited value can never select a currency the
 * selector does not know. Returns the upper-cased code or null.
 */
export function normalizeSavedCurrency(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const upper = code.toUpperCase().trim();
  return CURRENCIES.some((c) => c.code === upper) ? upper : null;
}

// ── Provider ──────────────────────────────────────────────────────────────────

export function CurrencyProvider({ children }: { children: ReactNode }) {
  // The signed-in user's saved preference, from the session (populated
  // by auth.config.ts from the JWT; refreshed by the jwt() backfill in
  // auth.ts). Null until the session loads, or when the user never set
  // a preference.
  const { data: session, status } = useSession();
  const sessionPref = normalizeSavedCurrency(session?.user?.displayCurrency);

  // Always start with the fallback so server and client render identically.
  // We read localStorage only after mount to avoid the SSR/client hydration
  // mismatch that occurs when the lazy useState initialiser runs immediately
  // on the client with a value the server never saw.
  const [currencyCode, setCurrencyCode] = useState<string>(FALLBACK.code);

  // Session-only VIEW currency (navbar converter, since the onboarding
  // build): an in-memory override that re-renders figures for reference.
  // It is never persisted (no PATCH, no localStorage) and never touches
  // the locked display currency — a reload or navigation drops it and
  // the locked currency returns. Null = show the resolved currency.
  const [viewCurrency, setViewCurrency] = useState<string | null>(null);

  // Report base currency: the team's most common active store currency
  // (the same rule the server uses when aggregating reports, see
  // getReportBaseCurrency). "USD" until the stores list resolves.
  // baseLoaded stays false until that fetch SUCCEEDS, so convert()
  // never converts from a guessed base (see the guard there).
  const [baseCurrency, setBaseCurrency] = useState<string>(FALLBACK.code);
  const [baseLoaded, setBaseLoaded] = useState(false);

  // ISO timestamp of the provider data behind the current rates —
  // the "Rates as of HH:MM" stamp. Null until the first rates load.
  const [ratesAsOf, setRatesAsOf] = useState<string | null>(null);

  // The precedence sources, each resolved independently (null until
  // its fetch/storage read settles). The single resolution effect
  // below combines them with resolveDisplayCurrency:
  //   user (session) > team workspace > browser (localStorage)
  //   > geo-detected > store/base > USD.
  const [serverCurrency, setServerCurrency] = useState<string | null>(null);
  const [serverResolved, setServerResolved] = useState(false);
  const [storedChoice, setStoredChoice] = useState<string | null>(null);
  const [detected, setDetected] = useState<DetectedCurrency | null>(null);

  // Bumps to force the resolution effect to re-run (refs don't trigger
  // renders) — used by resetCurrencyPreference after a cleared save.
  const [resolutionTick, setResolutionTick] = useState(0);

  // Geo lookup attempted at most once per mount.
  const geoTriedRef = useRef(false);
  // An expired cached detection, kept only as a fail-open fallback
  // when the re-fetch fails — it must never satisfy the geo effect's
  // guard, or the re-fetch would never run (see geo-detection.ts).
  const staleDetectedRef = useRef<DetectedCurrency | null>(null);

  // On mount: hydrate the browser choices from localStorage
  // (client-only, runs after first render). The explicit choice goes
  // to storedChoice (a resolution source, not the final currency —
  // the resolution effect decides); a cached detection goes to
  // `detected` only while it is fresh (24 h TTL — see
  // geo-detection.ts), so repeat visits don't re-fetch the geo
  // endpoint. An expired (or pre-TTL, untimestamped) detection is
  // kept only as the fallback for a failed re-fetch — it must not
  // satisfy the geo effect's guard, or the re-fetch would never run.
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(LS_KEY);
      const storedCode = stored ? normalizeSavedCurrency(stored) : null;
      if (storedCode) {
        // One-time mount hydration, not a render cascade.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setStoredChoice(storedCode);
      }
      const { fresh, stale } = parseDetectedCache(window.localStorage.getItem(DET_KEY));
      if (fresh && normalizeSavedCurrency(fresh.code)) {
        setDetected(fresh);
      } else if (stale && normalizeSavedCurrency(stale.code)) {
        staleDetectedRef.current = stale;
      }
    } catch {
      // Storage may be blocked in private browsing — fail silently
    }
  }, []);

  // On mount AND whenever the auth state changes: hydrate the display
  // currency from the team's saved workspace settings — the team
  // default for members who never picked a personal currency.
  //
  // Auth-state matters: this provider lives in the root layout, so it
  // does NOT remount on the client-side login navigation. A mount-only
  // fetch runs while the user is still signed out (401), marks the
  // team value "settled", and never re-runs after sign-in — so a team
  // that DID set a display currency would keep showing the
  // auto-detected one (the workspace value was never fetched). Hence
  // the fetch is keyed on `status`: it runs when the session becomes
  // authenticated, and resets when it is definitely logged out.
  // A 401 (signed out) or network failure leaves the other sources
  // to resolve; serverResolved still flips so the geo effect knows
  // the team value is settled.
  useEffect(() => {
    if (status === "unauthenticated") {
      // Definitely signed out: no team setting exists for this viewer,
      // and a stale one must not survive the sign-out. One-time
      // auth-state reset, not a render cascade.
      /* eslint-disable react-hooks/set-state-in-effect -- auth-state reset: clear the team currency when the session ends. */
      setServerCurrency(null);
      setServerResolved(false);
      /* eslint-enable react-hooks/set-state-in-effect */
      return;
    }
    if (status !== "authenticated") return; // still loading — keep the last value
    let cancelled = false;
    fetch("/api/settings/workspace", { signal: AbortSignal.timeout(8_000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled) return;
        setServerCurrency(normalizeSavedCurrency(j?.settings?.displayCurrency));
      })
      .catch(() => {
        // Network failure — other sources resolve
      })
      .finally(() => {
        if (!cancelled) setServerResolved(true);
      });
    return () => {
      cancelled = true;
    };
  }, [status]);

  // On mount: resolve the report base currency from the team's active
  // stores (most common store currency, USD when there is none).
  // A 401 (signed out) or network failure leaves baseLoaded false,
  // which keeps convert() fail-open rather than guessing.
  useEffect(() => {
    if (status !== "authenticated") return; // signed-out: no stores, no 401
    let cancelled = false;
    fetch("/api/stores", { signal: AbortSignal.timeout(8_000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled) return;
        const stores = Array.isArray(j?.stores) ? j.stores : null;
        if (!stores) return;
        setBaseCurrency(mostCommonCurrency(stores.map((s: { currency?: string }) => s?.currency)));
        setBaseLoaded(true);
      })
      .catch(() => {
        // Stores unknown — convert() stays fail-open
      });
    return () => {
      cancelled = true;
    };
  }, [status]);

  // The single resolution point: whenever any source settles, pick the
  // highest-precedence usable one. This resolves the LOCKED display
  // currency only — a session-only view override (viewCurrency) lives
  // outside this effect and is never overwritten by it. The reporting
  // currency is only passed once the stores list has loaded, so a "USD"
  // guess never short-circuits geo detection.
  useEffect(() => {
    const resolved = resolveDisplayCurrency({
      user: sessionPref,
      server: serverCurrency,
      stored: storedChoice,
      geo: detected?.code ?? null,
      reportingCurrency: baseLoaded ? baseCurrency : null,
    });
    // One-time resolution (not a render cascade): a state is the only
    // way to hand the resolved currency to every consumer at once.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (resolved !== currencyCode) setCurrencyCode(resolved);
  }, [sessionPref, serverCurrency, storedChoice, detected, baseCurrency, baseLoaded, currencyCode, resolutionTick]);

  // Location auto-detect — runs only when nothing higher exists and
  // the team value is settled. Never overwrites a saved preference, a
  // team setting, or a browser choice: the guard below skips it
  // entirely in those cases. Server first (Vercel country header via
  // /api/geo/currency), browser-language region as the fallback.
  //
  // "Settled" is auth-aware: a signed-out visitor has no team to wait
  // for, so detection runs at once (it is the right default for them);
  // a signed-in user waits for the workspace fetch, so a team setting
  // (when one exists) is never beaten by a detection that fired while
  // the fetch was still in flight.
  useEffect(() => {
    const teamSettled = status !== "authenticated" || serverResolved;
    if (
      !teamSettled ||
      sessionPref || serverCurrency || storedChoice || detected ||
      geoTriedRef.current
    ) {
      return;
    }
    geoTriedRef.current = true;
    let cancelled = false;
    const cacheAndSet = (d: DetectedCurrency) => {
      try {
        window.localStorage.setItem(DET_KEY, serializeDetected(d));
      } catch {
        // Storage may be blocked — the in-memory value still applies
      }
      if (!cancelled) setDetected(d);
    };
    // A failed re-fetch falls back to the expired detection (a real
    // earlier Vercel result beats a language guess or nothing) — the
    // stored entry keeps its old timestamp, so the next visit still
    // retries the endpoint.
    const applyStaleFallback = () => {
      const stale = staleDetectedRef.current;
      if (!stale) return false;
      setDetected(stale);
      return true;
    };
    const languageFallback = () => {
      try {
        const region = (window.navigator.language || "").split("-")[1]?.toUpperCase() ?? "";
        const code = region ? currencyForCountry(region) : null;
        if (code) cacheAndSet({ code, country: region || null, source: "language" });
      } catch {
        // No detection — fall through to base/USD
      }
    };
    fetch("/api/geo/currency", { signal: AbortSignal.timeout(8_000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled) return;
        const code = normalizeSavedCurrency(j?.currency);
        if (code) {
          cacheAndSet({
            code,
            country: typeof j?.country === "string" ? j.country.toUpperCase() : null,
            source: "vercel-geo",
          });
          return;
        }
        if (!applyStaleFallback()) languageFallback();
      })
      .catch(() => {
        if (cancelled) return;
        if (!applyStaleFallback()) languageFallback();
      });
    return () => {
      cancelled = true;
    };
  }, [status, serverResolved, sessionPref, serverCurrency, storedChoice, detected]);

  const def = getCurrencyDef(viewCurrency ?? currencyCode);

  // Session-only view-currency pick (navbar converter). Sets the
  // in-memory override and nothing else: the display currency is
  // LOCKED after onboarding, so this must never PATCH /api/user and
  // never write localStorage — a persisted pick would survive a reload
  // and look like a changed preference. opts.persist is ignored.
  const setCurrency = (code: string) => {
    const resolved = getCurrencyDef(code).code; // validates & falls back
    setViewCurrency(resolved);
  };

  // Clear the view override (and the legacy stored browser choice, so
  // a pre-lock localStorage value cannot keep beating detection) and
  // re-resolve from the precedence rule. Writes nothing server-side.
  const resetCurrencyPreference = useCallback(() => {
    setViewCurrency(null);
    try {
      window.localStorage.removeItem(LS_KEY);
    } catch {
      // Storage may be blocked — the in-memory clear still applies
    }
    setStoredChoice(null);
    setResolutionTick((t) => t + 1);
  }, []);

  // FX rates for display conversion — re-fetched every 60 seconds while
  // the page is open, matching /api/fx/rates' browser cache (60s), so
  // display conversion tracks live rates without a page reload.
  // Missing rates = no conversion. The provider's fetchedAt timestamp
  // is kept alongside the rates for the "Rates as of" stamp.
  //
  // Auth-aware (this provider lives in the root layout, so it does NOT
  // remount on the client-side login navigation): the fetch is keyed on
  // `status` so it runs the moment the session resolves — authenticated
  // OR unauthenticated — and re-runs after sign-in, when the endpoint
  // starts returning the team's overridden rates instead of the public
  // ones. /api/fx/rates serves anonymous requests (shared rates, no
  // team overrides), so signed-out visitors get live conversion too;
  // the old early return for "unauthenticated" left the footer
  // converter stuck on "Rates unavailable" for every logged-out
  // visitor. While the session is still resolving ("loading") the
  // fetch waits — the first load retries a few times at 5s instead of
  // waiting a full minute.
  const [fxRates, setFxRates] = useState<Record<string, number> | null>(null);
  const [ratesLoading, setRatesLoading] = useState(true);
  const fxRetryRef = useRef(0);
  useEffect(() => {
    // Start immediately, even while the session resolves: the endpoint
    // serves anonymous shared rates, and gating on session status left
    // the footer stuck on "Loading rates…" when the session was slow.
    // Re-runs when status settles so signed-in overrides replace them.
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    fxRetryRef.current = 0;
    const scheduleRetry = () => {
      if (cancelled || fxRetryRef.current >= 3) {
        if (!cancelled) setRatesLoading(false);
        return;
      }
      fxRetryRef.current += 1;
      retryTimer = setTimeout(() => {
        if (!cancelled) load();
      }, 5_000);
    };
    const load = () => {
      fetch("/api/fx/rates?base=USD", { signal: AbortSignal.timeout(8_000) })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (cancelled) return;
          const parsed = parseFxRatesPayload(j);
          if (parsed) {
            setFxRates(parsed.rates);
            setRatesAsOf(parsed.fetchedAt);
            fxRetryRef.current = 0;
            setRatesLoading(false);
          } else {
            // No usable payload — retry briefly, then give up honestly.
            scheduleRetry();
          }
        })
        .catch(() => {
          // Rates unavailable — retry briefly, then amounts render
          // unconverted (documented fallback).
          if (!cancelled) scheduleRetry();
        });
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [status]);

  const convert = useCallback(
    (amount: number, fromCurrency: string): number => {
      if (!fxRates) return amount;
      // The base currency is still a guess (stores list unresolved):
      // never convert FROM it — a "USD" guess for a PKR team would
      // inflate every figure ~278x. Showing the raw figure in the
      // display currency until the base resolves is the least wrong
      // rendering, and identical to the final one when display == base.
      if (!baseLoaded && fromCurrency.toUpperCase().trim() === baseCurrency) return amount;
      try {
        return convertCurrency(amount, fromCurrency, def.code, fxRates);
      } catch {
        return amount;
      }
    },
    [fxRates, def.code, baseCurrency, baseLoaded]
  );

  // Convert between any two currencies at the live rate — the
  // converter widget's engine. Fail-open like convert().
  const convertTo = useCallback(
    (amount: number, fromCurrency: string, toCurrency: string): number => {
      if (!fxRates) return amount;
      try {
        return convertCurrency(amount, fromCurrency, toCurrency, fxRates);
      } catch {
        return amount;
      }
    },
    [fxRates]
  );

  const formatMoney = useCallback(
    (amount: number, fromCurrency: string): string =>
      formatCurrency(convert(amount, fromCurrency), def.code),
    [convert, def.code]
  );

  return (
    <CurrencyContext.Provider
      value={{
        currency:    def.code,
        symbol:      def.symbol,
        currencyDef: def,
        setCurrency,
        viewOnly:    viewCurrency !== null,
        resetCurrencyPreference,
        detectedCurrency: detected,
        baseCurrency,
        ratesAsOf,
        ratesAvailable: fxRates !== null,
        ratesLoading,
        convertTo,
        convert,
        formatMoney,
      }}
    >
      {children}
    </CurrencyContext.Provider>
  );
}
