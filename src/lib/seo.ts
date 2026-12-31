import type { Metadata } from "next";
import { LOCALES } from "./seo-locales";
import { PLAN_DISPLAY, TRIAL_DAYS } from "./plans";
import { planSummarySentence } from "./plan-copy";

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "https://getprofitcalc.com";

export const SITE_NAME = "GetProfitCalc";
/**
 * Entity definition (AEO/GEO): what GetProfitCalc is, who it is for, and
 * the honest platform status. Shopify, WooCommerce and CSV import are
 * connectable today; every other store platform is Upcoming until the
 * owner deploys its connection keys — never claim those as live.
 */
export const SITE_DESCRIPTION =
  "GetProfitCalc is profit-tracking software for ecommerce sellers, plus free profit calculators. Connect Shopify or WooCommerce, or import by CSV; more platforms upcoming. From $3/month.";
export { BASE_URL };

/**
 * The hreflang cluster for a page that exists in English and in all 19
 * locales (the homepage and the 5 core topics). x-default and `en` are
 * the English URL; every other code is the locale URL. One source of
 * truth — the locale pages and the sitemap use this too, so the cluster
 * can never drift one-way again (Phase 0 found hreflang only on the
 * locale pages, never on the English ones).
 */
export function buildLocaleLanguages(path: string): Record<string, string> {
  const languages: Record<string, string> = {
    "x-default": `${BASE_URL}${path}`,
    en: `${BASE_URL}${path}`,
  };
  for (const l of LOCALES) languages[l.code] = `${BASE_URL}/${l.code}${path}`;
  return languages;
}

export function buildMetadata({
  title,
  description,
  path = "",
  image,
  noIndex = false,
  languages,
  ogType = "website",
}: {
  title: string;
  description: string;
  path?: string;
  image?: string;
  noIndex?: boolean;
  languages?: Record<string, string>;
  ogType?: "website" | "article";
}): Metadata {
  const url = `${BASE_URL}${path}`;
  const ogImage = image ?? `${BASE_URL}/api/og?title=${encodeURIComponent(title)}`;
  // Append the brand exactly once. Several callers already carry it in
  // the title ("About GetProfitCalc", "TrueProfit Alternative —
  // GetProfitCalc", "Use Cases — Who GetProfitCalc Is Built For") and
  // were rendering "... GetProfitCalc | GetProfitCalc".
  const fullTitle = title.includes(SITE_NAME) ? title : `${title} | ${SITE_NAME}`;

  return {
    title: fullTitle,
    description,
    metadataBase: new URL(BASE_URL),
    alternates: { canonical: url, ...(languages ? { languages } : {}) },
    robots: noIndex ? { index: false, follow: false } : { index: true, follow: true },
    openGraph: {
      title: fullTitle,
      description,
      url,
      siteName: SITE_NAME,
      locale: "en_US",
      images: [{ url: ogImage, width: 1200, height: 630, alt: title }],
      type: ogType,
    },
    twitter: {
      card: "summary_large_image",
      title: fullTitle,
      description,
      images: [ogImage],
      site: "@getprofitcalc",
      creator: "@getprofitcalc",
    },
  };
}

/* ------------------------------------------------------------------ */
/* Structured data (JSON-LD)                                           */
/*                                                                     */
/* Rules (schema-markup skill): schema must match visible content,     */
/* no fabricated ratings/reviews/users, minimal purposeful markup.     */
/* aggregateRating appears ONLY via buildReviewsJsonLd below, built    */
/* from real approved reviews, and is omitted entirely when there      */
/* are none — never a seeded or fallback rating.                       */
/* ------------------------------------------------------------------ */

export const ORGANIZATION_ID = `${BASE_URL}/#organization`;
export const WEBSITE_ID = `${BASE_URL}/#website`;
export const SOFTWARE_ID = `${BASE_URL}/#software`;

/** Brand entity, emitted sitewide from the root layout. */
export function buildOrganizationJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    "@id": ORGANIZATION_ID,
    name: SITE_NAME,
    url: BASE_URL,
    logo: `${BASE_URL}/getprofitcalc.png`,
    description: SITE_DESCRIPTION,
  };
}

/**
 * WebSite entity, emitted sitewide from the root layout.
 * No SearchAction: there is no sitewide search URL to point it at
 * (the calculators directory filters client-side and /blog?search=
 * searches blog posts only), and Google retired the sitelinks
 * search box in November 2024 — marking one up would misrepresent
 * the site.
 */
export function buildWebSiteJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    "@id": WEBSITE_ID,
    name: SITE_NAME,
    url: BASE_URL,
    description: SITE_DESCRIPTION,
    inLanguage: "en",
    publisher: { "@id": ORGANIZATION_ID },
  };
}

/**
 * The SaaS product with its real plan offers. Prices and limits are
 * generated from PLAN_DISPLAY / planSummarySentence so the schema can
 * never drift from the enforced limits. Monthly USD list prices; the
 * pricing page shows localised Paddle prices and longer-interval
 * discounts, which is why each offer links to /pricing.
 */
export function buildSoftwareApplicationJsonLd() {
  const offer = (name: string, price: number, description: string) => ({
    "@type": "Offer",
    name,
    price: price.toFixed(2),
    priceCurrency: "USD",
    url: `${BASE_URL}/pricing`,
    description,
  });
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "@id": SOFTWARE_ID,
    name: SITE_NAME,
    url: BASE_URL,
    description:
      "Profit-tracking software for ecommerce sellers: order-level net profit after COGS, shipping, fees, discounts, refunds and ad spend, plus free profit calculators. Shopify and WooCommerce connect today and CSV import works on every plan; Amazon, Etsy, eBay, Walmart, TikTok Shop, AliExpress, Daraz/Lazada, Mercado Libre and BigCommerce are upcoming until their connection keys are deployed.",
    applicationCategory: "FinanceApplication",
    operatingSystem: "Web",
    publisher: { "@id": ORGANIZATION_ID },
    offers: [
      offer("Free", 0, `${planSummarySentence("free")} Free calculators need no account.`),
      offer(
        PLAN_DISPLAY.starter.name,
        PLAN_DISPLAY.starter.monthlyPrice,
        `${planSummarySentence("starter")} Per month, billed via Paddle.`,
      ),
      offer(
        PLAN_DISPLAY.growth.name,
        PLAN_DISPLAY.growth.monthlyPrice,
        `${planSummarySentence("growth")} Weekly AI profit insights, PDF reports and Slack alerts. Per month, billed via Paddle.`,
      ),
      offer(
        PLAN_DISPLAY.pro.name,
        PLAN_DISPLAY.pro.monthlyPrice,
        `${planSummarySentence("pro")} Real-time AI profit insights and API access. Per month, billed via Paddle.`,
      ),
    ],
    featureList: [
      "Order-level net profit after COGS, shipping, fees, discounts, refunds and ad spend",
      "Shopify and WooCommerce store connections, plus CSV order import",
      "Ad profit by campaign and creative (Meta, Google, TikTok)",
      "Free profit and ROI calculators, no account required",
      `${TRIAL_DAYS}-day free trial at Growth limits, no card required`,
    ],
  };
}

/** FAQPage — only call this with Q&A that is visibly rendered on the page. */
export function buildFaqJsonLd(faqs: { q: string; a: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map(({ q, a }) => ({
      "@type": "Question",
      name: q,
      acceptedAnswer: { "@type": "Answer", text: a },
    })),
  };
}

/** BreadcrumbList — only where a matching breadcrumb is visible. */
export function buildBreadcrumbJsonLd(items: { name: string; path: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: item.name,
      item: `${BASE_URL}${item.path}`,
    })),
  };
}

export function buildCalculatorJsonLd({
  name,
  description,
  url,
  faqs,
}: {
  name: string;
  description: string;
  url: string;
  faqs: { q: string; a: string }[];
}) {
  const graph: Record<string, unknown>[] = [
    {
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      name,
      description,
      url: `${BASE_URL}${url}`,
      applicationCategory: "FinanceApplication",
      operatingSystem: "Web",
      publisher: { "@id": ORGANIZATION_ID },
      offers: {
        "@type": "Offer",
        price: "0",
        priceCurrency: "USD",
      },
    },
    // The calculator template renders a visible Home > Calculators >
    // <calculator> breadcrumb; mark up exactly that trail.
    buildBreadcrumbJsonLd([
      { name: "Home", path: "/" },
      { name: "Calculators", path: "/calculators" },
      { name, path: url },
    ]),
  ];
  // An FAQPage with no questions is invalid — omit it entirely.
  if (faqs.length > 0) graph.push(buildFaqJsonLd(faqs));
  return graph;
}

/** Structural shape of a public approved review (see src/lib/reviews.ts). */
export interface ReviewSchemaInput {
  rating: number;
  title: string;
  body: string;
  displayName: string;
  createdAt?: string | null;
}

/**
 * AggregateRating + Review markup for the homepage, from REAL approved
 * reviews only. Returns null when there are no approved reviews (or the
 * aggregate is unusable), so no rating is ever marked up that a visitor
 * cannot see in the "What sellers say" section. At most 5 individual
 * reviews are included; callers pass the newest approved ones, matching
 * the section's default sort.
 */
export function buildReviewsJsonLd(
  aggregate: { count: number; average: number } | null | undefined,
  reviews: ReviewSchemaInput[],
) {
  if (!aggregate || !Number.isFinite(aggregate.count) || aggregate.count <= 0) return null;
  if (!Number.isFinite(aggregate.average) || aggregate.average < 1 || aggregate.average > 5) {
    return null;
  }
  const ratingValue = Math.round(aggregate.average * 10) / 10;
  const reviewEntries = reviews
    .filter(
      (r) =>
        Number.isInteger(r.rating) &&
        r.rating >= 1 &&
        r.rating <= 5 &&
        r.title.trim().length > 0 &&
        r.body.trim().length > 0 &&
        r.displayName.trim().length > 0,
    )
    .slice(0, 5)
    .map((r) => ({
      "@type": "Review",
      author: { "@type": "Person", name: r.displayName.trim() },
      ...(r.createdAt ? { datePublished: r.createdAt.slice(0, 10) } : {}),
      name: r.title.trim(),
      reviewBody: r.body.trim(),
      reviewRating: {
        "@type": "Rating",
        ratingValue: r.rating,
        bestRating: 5,
        worstRating: 1,
      },
    }));
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "@id": SOFTWARE_ID,
    name: SITE_NAME,
    url: BASE_URL,
    applicationCategory: "FinanceApplication",
    operatingSystem: "Web",
    aggregateRating: {
      "@type": "AggregateRating",
      ratingValue,
      reviewCount: Math.floor(aggregate.count),
      bestRating: 5,
      worstRating: 1,
    },
    ...(reviewEntries.length > 0 ? { review: reviewEntries } : {}),
  };
}
