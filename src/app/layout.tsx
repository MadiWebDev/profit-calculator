import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Providers } from "@/components/Providers";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { CookieConsent } from "@/components/CookieConsent";
import { ConsentScripts } from "@/components/ConsentScripts";
import { PwaRegister } from "@/components/PwaRegister";
import { PaddleWarmer } from "@/components/PaddleWarmer";
import {
  SITE_NAME,
  SITE_DESCRIPTION,
  BASE_URL,
  buildOrganizationJsonLd,
  buildWebSiteJsonLd,
} from "@/lib/seo";
import { JsonLd } from "@/components/seo/JsonLd";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"], display: "swap" });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"], display: "swap" });

export const metadata: Metadata = {
  metadataBase: new URL(BASE_URL),
  // SEO Phase 1 (pulled forward from Phase 2): the title template
  // "%s | GetProfitCalc" double-applied the brand — buildMetadata
  // already appends "| GetProfitCalc", and the locale pages and
  // pricing/welcome metadata do too, so every page rendered
  // "... | GetProfitCalc | GetProfitCalc" (~120/191 titles over 60
  // chars, homepage 81). The template is removed; each page's own
  // metadata now carries the brand exactly once. The default title
  // (used by pages with no metadata of their own) is unchanged.
  // (A plain string: the object form requires a template.)
  title: `${SITE_NAME} — Ecommerce Profit Tracking & Calculators`,
  description: SITE_DESCRIPTION,
  // <meta name="keywords"> removed: ignored by Google, it only
  // exposes strategy.
  authors: [{ name: "GetProfitCalc" }],
  creator: "GetProfitCalc",
  openGraph: {
    type: "website",
    locale: "en_US",
    url: BASE_URL,
    siteName: SITE_NAME,
    title: `${SITE_NAME} — Ecommerce Profit Tracking & Calculators`,
    description: SITE_DESCRIPTION,
    images: [{ url: `${BASE_URL}/api/og?title=GetProfitCalc`, width: 1200, height: 630, alt: SITE_NAME }],
  },
  twitter: {
    card: "summary_large_image",
    site: "@getprofitcalc",
    creator: "@getprofitcalc",
    title: `${SITE_NAME} — Ecommerce Profit Tracking & Calculators`,
    description: SITE_DESCRIPTION,
    images: [`${BASE_URL}/api/og?title=GetProfitCalc`],
  },
  robots: { index: true, follow: true, googleBot: { index: true, follow: true } },
  verification: { google: "google77fce3f57266cc5a" },
  manifest: '/manifest.json',
  icons: {
    icon: [{ url: '/getprofitcalc.png', type: 'image/png' }],
    shortcut: [{ url: '/getprofitcalc.png', type: 'image/png' }],
    apple: [{ url: '/getprofitcalc.png', type: 'image/png' }],
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Paddle checkout — warm the CDN connection + script early so the
            overlay is ready by the time the user reaches Subscribe. The
            script URL must match @paddle/paddle-js's PaddleBillingCDNUrl
            exactly, or the browser fetches it twice. */}
        <link rel="preconnect" href="https://cdn.paddle.com" />
        <link
          rel="preload"
          as="script"
          href="https://cdn.paddle.com/paddle/v2/paddle.js"
        />
        <link rel="manifest" href="/manifest.json" />
        <meta name="theme-color" content="#22c55e" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <meta name="apple-mobile-web-app-title" content="GetProfitCalc" />
        <link rel="apple-touch-icon" href="/getprofitcalc.png" />
        {/* Google AdSense verification */}
        <meta name="google-adsense-account" content="ca-pub-4860681021797211" />
        <script
          async
          src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-4860681021797211"
          crossOrigin="anonymous"
        />
      </head>
      <body suppressHydrationWarning className={`${geistSans.variable} ${geistMono.variable} min-h-screen flex flex-col bg-[var(--color-background)] text-[var(--color-foreground)] antialiased`}>
        <JsonLd data={[buildOrganizationJsonLd(), buildWebSiteJsonLd()]} />
        {/* Google Analytics loads only after cookie consent — see ConsentScripts */}
        <ConsentScripts />
        <Providers>
          <a
            href="#main-content"
            className="sr-only focus:not-sr-only focus:absolute focus:z-[100] focus:top-2 focus:left-2 focus:rounded-md focus:bg-[var(--color-primary)] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
          >
            Skip to content
          </a>
          <Navbar />
          <main id="main-content" className="flex-1">{children}</main>
          <Footer />
          <CookieConsent />
          <PwaRegister />
          {/* Warm Paddle.js on first app mount — the singleton in
              @/lib/paddle-init downloads the script once and shares the
              instance across navigations. */}
          <PaddleWarmer />
        </Providers>
      </body>
    </html>
  );
}
