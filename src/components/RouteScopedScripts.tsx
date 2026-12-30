"use client";

/**
 * RouteScopedScripts
 * ──────────────────
 * Third-party script weight, scoped to the routes that can use it.
 * Previously the root layout preloaded Paddle.js, warmed it on every
 * mount, and loaded AdSense on every page — including the dashboard
 * and auth screens, where checkout intent is absent and ads must
 * never run.
 *
 * - Paddle: warmed only on billing-intent routes (/pricing and the
 *   dashboard settings/billing surface). Every checkout surface also
 *   warms itself via usePaddlePricing, so nothing depends on this.
 * - AdSense: injected only on public marketing / calculator / blog
 *   routes — never dashboard, admin, auth, portal, shared,
 *   onboarding or welcome. The google-adsense-account meta tag stays
 *   in the root layout for site verification.
 */

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { warmPaddle } from "@/lib/paddle-init";

const ADSENSE_SRC =
  "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-4860681021797211";

const PRIVATE_PREFIXES = [
  "/dashboard",
  "/admin",
  "/auth",
  "/portal",
  "/shared",
  "/onboarding",
  "/welcome",
  "/api",
];

export function isAdSenseRoute(pathname: string | null): boolean {
  if (!pathname) return false;
  return !PRIVATE_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

export function isPaddleRoute(pathname: string | null): boolean {
  if (!pathname) return false;
  return (
    pathname === "/pricing" ||
    pathname.startsWith("/pricing/") ||
    pathname === "/dashboard/settings" ||
    pathname.startsWith("/dashboard/settings/")
  );
}

export function RouteScopedScripts() {
  const pathname = usePathname();

  useEffect(() => {
    if (isPaddleRoute(pathname)) warmPaddle();
  }, [pathname]);

  useEffect(() => {
    if (!isAdSenseRoute(pathname)) return;
    if (document.querySelector('script[src*="adsbygoogle.js"]')) return;
    const script = document.createElement("script");
    script.async = true;
    script.src = ADSENSE_SRC;
    script.crossOrigin = "anonymous";
    document.head.appendChild(script);
  }, [pathname]);

  return null;
}
