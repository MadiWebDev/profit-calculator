import Link from "next/link";
import { ArrowRight, Check, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { SeoPage } from "@/lib/seo-pages";
import { SEO_PAGES } from "@/lib/seo-pages";
import { JsonLd } from "@/components/seo/JsonLd";
import {
  BASE_URL,
  WEBSITE_ID,
  buildBreadcrumbJsonLd,
  buildFaqJsonLd,
} from "@/lib/seo";

function LandingJsonLd({ page, path }: { page: SeoPage; path: string }) {
  // WebPage + the visible Home > <page> breadcrumb + FAQPage for the
  // FAQ section rendered below (same source array, so they cannot
  // drift). No ratings: there is no verified review corpus.
  const graph: Record<string, unknown>[] = [
    {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: page.title,
      description: page.description,
      url: `${BASE_URL}${path}`,
      inLanguage: "en",
      isPartOf: { "@id": WEBSITE_ID },
    },
    buildBreadcrumbJsonLd([
      { name: "Home", path: "/" },
      { name: page.h1, path },
    ]),
  ];
  if (page.faqs.length > 0) graph.push(buildFaqJsonLd(page.faqs));
  return <JsonLd data={graph} />;
}

// Landing (automatic tracker intent) -> free calculator (one-off manual
// intent): keeps the two from cannibalising each other and gives every
// landing a contextual tool link. Slugs must exist in src/config/calculators.
const CALCULATOR_FOR_LANDING: Record<string, { href: string; label: string }> = {
  "shopify-profit-calculator": { href: "/calculators/shopify-profit", label: "Free Shopify profit calculator" },
  "shopify-net-profit-tracker": { href: "/calculators/shopify-profit", label: "Free Shopify profit calculator" },
  "shopify-cogs-tracker": { href: "/calculators/profit-margin", label: "Free margin vs markup calculator" },
  "dropshipping-profit-tracker": { href: "/calculators/dropshipping-profit", label: "Free dropshipping profit calculator" },
  "shopify-ad-spend-profit-tracker": { href: "/calculators/meta-ads-roas", label: "Free Meta Ads ROAS calculator" },
  "shopify-profit-analytics": { href: "/calculators/profit-margin", label: "Free margin vs markup calculator" },
  "shopify-profit-and-loss-report": { href: "/calculators/break-even-point", label: "Free break-even calculator" },
  "vat-shopify-profit-tracking": { href: "/calculators/tax-on-sale", label: "Free tax on sale calculator" },
  "cod-profit-tracking-shopify": { href: "/calculators/shopify-profit", label: "Free Shopify profit calculator" },
  "sellerboard-alternative": { href: "/calculators/amazon-fba-profit", label: "Free Amazon FBA profit calculator" },
  "best-shopify-profit-tracker": { href: "/calculators/shopify-profit", label: "Free Shopify profit calculator" },
  "shopify-profit-tracker-vs-spreadsheet": { href: "/calculators/shopify-profit", label: "Free Shopify profit calculator" },
  "woocommerce-profit-tracker": { href: "/calculators/margin-vs-markup-calculator", label: "Free margin vs markup calculator" },
};

export default function SeoLandingPage({ page, path }: { page: SeoPage; path: string }) {
  const calculator = CALCULATOR_FOR_LANDING[page.slug];
  // The WooCommerce landing must not inherit the Shopify connect copy.
  const isWooCommerce = page.slug === "woocommerce-profit-tracker";
  const related = page.related
    .map((slug) => SEO_PAGES[slug])
    .filter((p): p is SeoPage => Boolean(p));
  return (
    <div className="bg-[var(--color-background)]">
      <LandingJsonLd page={page} path={path} />
      {/* Breadcrumb */}
      <nav aria-label="Breadcrumb" className="mx-auto max-w-5xl px-4 sm:px-6 pt-6 text-sm text-[var(--color-muted-foreground)]">
        <Link href="/" className="hover:underline">Home</Link>
        <ChevronRight className="inline h-4 w-4 mx-1" aria-hidden />
        <span className="text-[var(--color-foreground)]">{page.h1}</span>
      </nav>
      {/* Hero */}
      <section className="py-12 sm:py-16 text-center bg-gradient-to-b from-[var(--color-accent)] to-[var(--color-background)]">
        <div className="mx-auto max-w-3xl px-4 sm:px-6">
          <Badge variant="secondary" className="mb-4">{page.eyebrow}</Badge>
          <h1 className="text-4xl sm:text-5xl font-bold tracking-tight">{page.h1}</h1>
          <p className="mt-5 text-lg text-[var(--color-muted-foreground)] leading-relaxed">{page.intro}</p>
          <div className="mt-8 flex flex-wrap justify-center gap-3">
            <Button asChild size="lg">
              <Link href="/auth/register">Start tracking free <ArrowRight className="ml-2 h-4 w-4" /></Link>
            </Button>
            <Button asChild size="lg" variant="outline">
              <Link href="/pricing">See pricing</Link>
            </Button>
            {calculator && (
              <Button asChild size="lg" variant="outline">
                <Link href={calculator.href}>{calculator.label}</Link>
              </Button>
            )}
          </div>
          <p className="mt-4 text-sm text-[var(--color-muted-foreground)]">
            {isWooCommerce
              ? "Connects with your WooCommerce API keys — no plugin to install. CSV import for older history. No spreadsheet wrangling."
              : "Connects to Shopify in minutes. CSV import for historical orders. No spreadsheet wrangling."}
          </p>
        </div>
      </section>
      {/* Features */}
      <section className="mx-auto max-w-5xl px-4 sm:px-6 py-12">
        <h2 className="text-2xl sm:text-3xl font-bold text-center">What you get with GetProfitCalc</h2>
        <div className="mt-8 grid gap-5 sm:grid-cols-2">
          {page.features.map((f) => (
            <div key={f.title} className="rounded-xl border p-5">
              <h3 className="font-semibold flex items-start gap-2">
                <Check className="mt-0.5 h-5 w-5 shrink-0 text-green-600" aria-hidden /> {f.title}
              </h3>
              <p className="mt-2 text-sm text-[var(--color-muted-foreground)] leading-relaxed">{f.desc}</p>
            </div>
          ))}
        </div>
      </section>
      {/* How it works */}
      <section className="mx-auto max-w-5xl px-4 sm:px-6 py-8">
        <h2 className="text-2xl sm:text-3xl font-bold text-center">How it works</h2>
        <ol className="mt-8 grid gap-5 sm:grid-cols-3">
          {page.steps.map((s, i) => (
            <li key={s.title} className="rounded-xl border p-5">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[var(--color-accent)] font-bold">{i + 1}</span>
              <h3 className="mt-3 font-semibold">{s.title}</h3>
              <p className="mt-2 text-sm text-[var(--color-muted-foreground)] leading-relaxed">{s.desc}</p>
            </li>
          ))}
        </ol>
      </section>
      {/* Comparison */}
      {page.compare && (
        <section className="mx-auto max-w-5xl px-4 sm:px-6 py-12">
          <h2 className="text-2xl sm:text-3xl font-bold text-center">{page.compare.title}</h2>
          <p className="mt-3 text-center text-sm text-[var(--color-muted-foreground)]">{page.compare.note}</p>
          <div className="mt-8 overflow-x-auto rounded-xl border">
            <table className="w-full min-w-[560px] text-sm">
              <thead>
                <tr className="border-b bg-[var(--color-accent)]">
                  <th className="text-left p-4 font-semibold">Feature</th>
                  <th className="text-center p-4 font-semibold">GetProfitCalc</th>
                  <th className="text-center p-4 font-semibold">{page.compare.competitor}</th>
                </tr>
              </thead>
              <tbody>
                {page.compare.rows.map((r) => (
                  <tr key={r.feature} className="border-b last:border-0">
                    <td className="p-4 font-medium">{r.feature}</td>
                    <td className="p-4 text-center">{r.us}</td>
                    <td className="p-4 text-center text-[var(--color-muted-foreground)]">{r.them}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {/* FAQ */}
      <section className="mx-auto max-w-3xl px-4 sm:px-6 py-12">
        <h2 className="text-2xl sm:text-3xl font-bold text-center">Frequently asked questions</h2>
        <div className="mt-8 space-y-3">
          {page.faqs.map((f) => (
            <details key={f.q} className="rounded-xl border p-5">
              <summary className="cursor-pointer font-semibold">{f.q}</summary>
              <p className="mt-3 text-sm text-[var(--color-muted-foreground)] leading-relaxed">{f.a}</p>
            </details>
          ))}
        </div>
      </section>
      {/* Related */}
      {related.length > 0 && (
        <section className="mx-auto max-w-5xl px-4 sm:px-6 pb-12">
          <h2 className="text-xl font-bold">Related pages</h2>
          <div className="mt-4 flex flex-wrap gap-2">
            {related.map((r) => (
              <Button key={r.slug} asChild variant="outline" size="sm">
                <Link href={`/${r.slug}`}>{r.title}</Link>
              </Button>
            ))}
          </div>
        </section>
      )}
      {/* Final CTA */}
      <section className="mx-auto max-w-5xl px-4 sm:px-6 pb-16">
        <div className="rounded-2xl bg-[var(--color-accent)] p-8 text-center">
          <h2 className="text-2xl font-bold">Know your true profit, not just your revenue</h2>
          <p className="mt-2 text-[var(--color-muted-foreground)]">{isWooCommerce ? "Connect WooCommerce, and see order-level profit with every cost included." : "Connect Shopify, and see order-level profit with every cost included."}</p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Button asChild size="lg">
              <Link href="/auth/register">Get started <ArrowRight className="ml-2 h-4 w-4" /></Link>
            </Button>
            <Button asChild size="lg" variant="outline">
              <Link href="/features">Explore all features</Link>
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
