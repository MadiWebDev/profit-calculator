import Link from "next/link";
import {
  ArrowRight, BarChart2, Shield, Zap, Globe,
  CheckCircle, X, Check, Sparkles, TrendingUp,
  ShoppingBag, Package, Users, FileText,
} from "lucide-react";
import { calculators } from "@/config/calculators";
import { CalculatorCard } from "@/components/CalculatorCard";
import { AdSlot } from "@/components/AdSlot";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  buildMetadata,
  buildLocaleLanguages,
  buildSoftwareApplicationJsonLd,
  buildFaqJsonLd,
} from "@/lib/seo";
import { JsonLd } from "@/components/seo/JsonLd";
import { BLOG_POST_LINKS } from "@/lib/blog-posts";
import {
  discountLabel,
  planFeatureStrings,
  planSummarySentence,
  trialSentence,
} from "@/lib/plan-copy";
import { PLAN_DISPLAY } from "@/lib/plans";
import { ReviewsSectionLazy } from "@/components/reviews/ReviewsSectionLazy";
import { ReviewsSchema } from "@/components/reviews/ReviewsSchema";

// ISR: the page is otherwise static; hourly regeneration lets the
// reviews AggregateRating schema (ReviewsSchema, real approved
// reviews only) appear/update without a redeploy. The visible
// reviews section itself fetches live data client-side.
export const revalidate = 3600;

// Plan numbers/prices are generated, never hand-written here, so this
// page cannot drift from the enforced limits. Live-vs-Upcoming platform
// wording is static truth (Shopify/WooCommerce/CSV live today) and must
// be updated when a platform's connection keys are deployed.
const aiString = (plan: "growth" | "pro") =>
  planFeatureStrings(plan).find((f) => f.includes("AI Profit Insights")) ?? "";
const teamString = (plan: "growth" | "pro") =>
  planFeatureStrings(plan).find((f) => f.includes("team member")) ?? "";

export const metadata = buildMetadata({
  title: "Ecommerce Profit Tracker & Free Calculators",
  description:
    "Track real ecommerce profit per order after COGS, fees, shipping and ad spend. Connect Shopify or WooCommerce, or import by CSV. Free calculators included; plans from $3/month.",
  path: "/",
  languages: buildLocaleLanguages(""),
});

// ── Data ──────────────────────────────────────────────────────────────────────

const trustBadges = [
  { icon: Zap,      label: "Real-Time Results",     desc: "Calculates as you type" },
  { icon: Shield,   label: "100% Free Calculators", desc: "No account required" },
  { icon: Globe,    label: "Multi-Currency",         desc: "USD, EUR, GBP, INR & more" },
  { icon: BarChart2,label: "Visual Breakdowns",      desc: "Charts on every calculator" },
];

const comparisonRows: {
  feature: string;
  us: string | boolean;
  them: string | boolean;
}[] = [
  { feature: "Starting price",              us: `$${PLAN_DISPLAY.starter.monthlyPrice}/month`, them: "Varies by tool" },
  { feature: "Free trial (no credit card)", us: true,         them: "Varies" },
  { feature: "Shopify + WooCommerce live, more platforms Upcoming, + CSV import", us: true, them: "Varies" },
  { feature: "AI profit insights",          us: true,         them: "Varies" },
  { feature: "What-if simulator",           us: true,         them: "Varies" },
  { feature: "Ad creative-level profit",    us: true,         them: "Varies" },
  { feature: "Profit goal + alerts",        us: true,         them: "Varies" },
  { feature: "Tax set-aside estimator",     us: true,         them: "Varies" },
  { feature: "Team roles & permissions",    us: true,         them: "Varies by plan" },
  { feature: "Free calculators hub",        us: true,         them: "Varies" },
];

const features = [
  { icon: Sparkles,   title: "AI Profit Insights",       desc: "AI reads your aggregated profit data and explains why your margin moved and what to check first. Weekly on Growth, real-time on Pro." },
  { icon: BarChart2,  title: "Store Profit Tracking",    desc: "Shopify and WooCommerce connect today, plus CSV import for historical data. Amazon, Etsy, eBay, Walmart, TikTok Shop, AliExpress, Daraz / Lazada, Mercado Libre and BigCommerce are Upcoming until their connection keys are deployed — no pretending they are live before they are." },
  { icon: TrendingUp, title: "What-If Simulator",        desc: "Drag a slider to simulate a price increase, COGS change, or ad spend cut — see projected profit before you commit." },
  { icon: ShoppingBag,title: "Ad Creative Profitability",desc: "See which specific ad creative is actually profitable after COGS, not just which has the best ROAS." },
  { icon: Package,    title: "Tax Set-Aside Estimator",  desc: "Rough quarterly tax estimate based on net profit. Stop being surprised at tax time." },
  { icon: Users,      title: "Team Roles",               desc: "Invite your VA, agency, or accountant with view-only access. Full audit log of every change." },
  { icon: FileText,   title: "Reports & Exports",        desc: "One-click CSV reports on every plan and PDF reports on Growth and Pro, for investors, accountants, or your own records." },
  { icon: Shield,     title: `Starts at $${PLAN_DISPLAY.starter.monthlyPrice}/month`, desc: `${planSummarySentence("starter")} Growth $${PLAN_DISPLAY.growth.monthlyPrice}/month, Pro $${PLAN_DISPLAY.pro.monthlyPrice}/month.` },
];

// Internal links to the SEO landing hubs (previously reachable only via
// the sitemap and each other's Related ring).
const useCaseLinks = [
  { href: "/use-cases", title: "Use cases", desc: "Dropshipping, print on demand, multi-store, agencies and COD sellers." },
  { href: "/shopify-profit-calculator", title: "Shopify profit tracker", desc: "Automatic net profit per order, after every cost." },
  { href: "/dropshipping-profit-tracker", title: "Dropshipping profit tracker", desc: "Supplier COGS, shipping, fees and ad spend per product." },
  { href: "/cod-profit-tracking-shopify", title: "COD profit tracking", desc: "Cash collected, returns to origin and courier fees — not just orders placed." },
  { href: "/multi-store-profit-tracking", title: "Multi-store profit tracking", desc: "Per-store profit and one combined picture across brands." },
  { href: "/compare", title: "Compare profit trackers", desc: "GetProfitCalc vs TrueProfit, BeProfit, Sellerboard and Profitario." },
];

const faqs = [
  { q: "Are the calculators really free?", a: "Yes — every calculator on GetProfitCalc is completely free, forever. No account needed, no limits, no credit card." },
  { q: "What's the difference between the free calculators and the SaaS platform?", a: "The free calculators are one-off tools you use manually. The SaaS platform connects to your actual store and automatically tracks every order's real profit in real time, with AI insights, goal tracking, and reports." },
  { q: "Do I need a credit card to start the free trial?", a: `No. Sign up with just your email. ${trialSentence()}` },
  { q: "Which platforms does the profit tracker support?", a: "Shopify and WooCommerce connect today, plus CSV import for historical orders from any platform. Amazon, Etsy, eBay, Walmart Marketplace, TikTok Shop, AliExpress, Daraz / Lazada, Mercado Libre and BigCommerce are Upcoming: they show an Upcoming badge on the connect screen and cannot be connected until their connection keys are deployed." },
  { q: "How does AI Insights work?", a: `We send your aggregated profit data (no personal customer info) to an AI provider (OpenRouter or Groq), which generates proactive insights about your business. Growth includes ${aiString("growth").toLowerCase()}; Pro includes ${aiString("pro").toLowerCase()}.` },
  { q: "Can I import historical orders?", a: "Yes. Use our CSV import to upload historical order data, within your plan's monthly order limit. We provide a template with all the columns we expect." },
  { q: "How much does the SaaS platform cost?", a: `Starter is $${PLAN_DISPLAY.starter.monthlyPrice}/month, Growth is $${PLAN_DISPLAY.growth.monthlyPrice}/month, and Pro is $${PLAN_DISPLAY.pro.monthlyPrice}/month. Longer billing saves more: quarterly ${discountLabel("quarterly").toLowerCase()}, semiannual ${discountLabel("semiannual").toLowerCase()}, annual ${discountLabel("annual").toLowerCase()}. ${trialSentence()}` },
  { q: "Can I invite my team?", a: `Yes, on Growth and Pro — Starter is solo use. Growth includes ${teamString("growth").toLowerCase()} and Pro includes ${teamString("pro").toLowerCase()}, beyond the account owner.` },
  { q: "Do you support multiple currencies?", a: "Yes. Order profit is converted to your store currency before totals are calculated, so mixed-currency orders are never summed 1:1. Rates come from currencyapi.net, with a fallback provider if it is unavailable." },
];

// ── Components ────────────────────────────────────────────────────────────────

function ComparisonCell({ value }: { value: string | boolean }) {
  // Icon-only cells are invisible to screen readers and to any text
  // extraction, so each carries sr-only text with its meaning.
  if (value === true) return (
    <span className="inline-flex items-center justify-center">
      <Check className="h-4 w-4 sm:h-5 sm:w-5 text-green-500 mx-auto" aria-hidden />
      <span className="sr-only">Included</span>
    </span>
  );
  if (value === false) return (
    <span className="inline-flex items-center justify-center">
      <X className="h-4 w-4 sm:h-5 sm:w-5 text-red-400 mx-auto" aria-hidden />
      <span className="sr-only">Not included</span>
    </span>
  );
  return <span className="text-xs sm:text-sm text-[var(--color-muted-foreground)] whitespace-nowrap">{value}</span>;
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function HomePage() {
  const featuredCalcs = calculators.slice(0, 6);

  return (
    <div className="overflow-x-hidden">
      <JsonLd data={[buildSoftwareApplicationJsonLd(), buildFaqJsonLd(faqs)]} />
      {/* ── HERO ──────────────────────────────────────────────────────── */}
      <section className="relative overflow-hidden bg-gradient-to-b from-[var(--color-accent)] to-[var(--color-background)] pt-12 pb-14 sm:pt-24 sm:pb-28">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 text-center">
          <Badge variant="success" className="mb-5 text-xs font-semibold">
            Free Calculators · SaaS Platform from ${PLAN_DISPLAY.starter.monthlyPrice}/mo · No Credit Card Trial
          </Badge>
          <h1 className="text-3xl sm:text-5xl lg:text-6xl font-extrabold text-[var(--color-foreground)] tracking-tight mb-6 leading-tight">
            Know Your Real{" "}
            <span className="text-[var(--color-primary)]">Profit</span>
            <br className="hidden sm:block" />
            Before You Spend a Dime
          </h1>
          <p className="max-w-2xl mx-auto text-base sm:text-xl text-[var(--color-muted-foreground)] mb-4 leading-relaxed">
            Free profit calculators for every business model. Plus a full profit-tracking SaaS that actually costs less than a coffee subscription — starting at <strong className="text-[var(--color-foreground)]">${PLAN_DISPLAY.starter.monthlyPrice}/month</strong>.
          </p>
          <p className="max-w-2xl mx-auto text-sm text-[var(--color-muted-foreground)] mb-8 leading-relaxed">
            GetProfitCalc is profit-tracking software for ecommerce sellers: it
            shows net profit per order after COGS, shipping, fees, discounts,
            refunds and ad spend. Connect Shopify or WooCommerce today, or
            import orders by CSV — Amazon, Etsy, eBay, Walmart, TikTok Shop,
            AliExpress, Daraz/Lazada, Mercado Libre and BigCommerce are
            upcoming until their connection keys are deployed, and show as
            Upcoming rather than pretending to be live.
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
            <Button asChild size="lg" className="w-full sm:w-auto text-base font-semibold px-8 gap-2">
              <Link href="/auth/register">
                Start Free Trial <ArrowRight className="h-5 w-5" />
              </Link>
            </Button>
            <Button asChild size="lg" variant="outline" className="w-full sm:w-auto text-base">
              <Link href="/calculators">Use Free Calculators</Link>
            </Button>
          </div>
          <p className="text-xs text-[var(--color-muted-foreground)] mt-4">
            {trialSentence()} Cancel anytime.
          </p>
        </div>
      </section>

      {/* ── TRUST BADGES ──────────────────────────────────────────────── */}
      <section className="border-y border-[var(--color-border)] bg-[var(--color-muted)] py-6 sm:py-8">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 sm:gap-6">
            {trustBadges.map(({ icon: Icon, label, desc }) => (
              <div key={label} className="flex flex-col sm:flex-row items-center sm:items-start gap-2 sm:gap-3 text-center sm:text-left">
                <span className="flex-shrink-0 flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-lg bg-[var(--color-primary)]/10 text-[var(--color-primary)]">
                  <Icon className="h-5 w-5" />
                </span>
                <div>
                  <p className="text-xs sm:text-sm font-semibold text-[var(--color-foreground)]">{label}</p>
                  <p className="text-[11px] sm:text-xs text-[var(--color-muted-foreground)]">{desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── FEATURES GRID ─────────────────────────────────────────────── */}
      <section className="py-12 sm:py-20">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <div className="text-center mb-10 sm:mb-12">
            <Badge variant="outline" className="mb-3">Why GetProfitCalc Wins</Badge>
            <h2 className="text-2xl sm:text-4xl font-bold text-[var(--color-foreground)] mb-3">
              Profit tracking built around every cost
            </h2>
            <p className="text-sm sm:text-base text-[var(--color-muted-foreground)] max-w-xl mx-auto">
              Order-level profit after COGS, fees, shipping, refunds and ad spend — priced for real sellers.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
            {features.map(({ icon: Icon, title, desc }) => (
              <div key={title} className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5 hover:border-[var(--color-primary)]/40 transition-colors">
                <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--color-primary)]/10 text-[var(--color-primary)] mb-3">
                  <Icon className="h-5 w-5" />
                </span>
                <h3 className="font-semibold text-[var(--color-foreground)] mb-1.5">{title}</h3>
                <p className="text-sm text-[var(--color-muted-foreground)] leading-relaxed">{desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── COMPARISON TABLE ──────────────────────────────────────────── */}
      <section className="py-12 sm:py-16 bg-[var(--color-muted)]">
        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          <div className="text-center mb-6 sm:mb-8">
            <h2 className="text-2xl sm:text-3xl font-bold text-[var(--color-foreground)] mb-2">GetProfitCalc vs. Other Profit Trackers</h2>
            <p className="text-[var(--color-muted-foreground)] text-sm">What GetProfitCalc includes. Other tools vary by plan — check their current pricing before switching.</p>
          </div>
          {/*
            Phones (<sm): a stacked card per row — feature name on top, then
            GetProfitCalc vs Others side by side as labelled chips. No
            horizontal scrolling, nothing gets squished.
          */}
          <div className="sm:hidden rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)] divide-y divide-[var(--color-border)] overflow-hidden shadow-sm">
            {comparisonRows.map(({ feature, us, them }) => (
              <div key={feature} className="px-4 py-3">
                <p className="text-sm font-medium text-[var(--color-foreground)] mb-2">{feature}</p>
                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-lg bg-[var(--color-primary)]/5 px-2 py-1.5 text-center">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-[var(--color-primary)] mb-1">
                      GetProfitCalc
                    </p>
                    <ComparisonCell value={us} />
                  </div>
                  <div className="rounded-lg bg-[var(--color-muted)] px-2 py-1.5 text-center">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-[var(--color-muted-foreground)] mb-1">
                      Others
                    </p>
                    <ComparisonCell value={them} />
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Tablet and up: the full table, safely scrollable as a fallback. */}
          <div className="hidden sm:block rounded-2xl border border-[var(--color-border)] shadow-sm overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[480px] text-sm">
                <thead>
                  <tr className="bg-[var(--color-card)] border-b border-[var(--color-border)]">
                    <th className="px-5 py-4 text-left font-semibold text-[var(--color-foreground)]">Feature</th>
                    <th className="px-5 py-4 text-center font-bold text-[var(--color-primary)] whitespace-nowrap">GetProfitCalc</th>
                    <th className="px-5 py-4 text-center font-semibold text-[var(--color-muted-foreground)] whitespace-nowrap">Others</th>
                  </tr>
                </thead>
                <tbody className="bg-[var(--color-card)] divide-y divide-[var(--color-border)]">
                  {comparisonRows.map(({ feature, us, them }) => (
                    <tr key={feature} className="hover:bg-[var(--color-muted)]/40">
                      <td className="px-5 py-3 text-[var(--color-foreground)]">{feature}</td>
                      <td className="px-5 py-3 text-center"><ComparisonCell value={us} /></td>
                      <td className="px-5 py-3 text-center"><ComparisonCell value={them} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <p className="text-xs text-center text-[var(--color-muted-foreground)] mt-3">
            Vendor plans and features change. Verify current pricing and plan limits on each vendor&apos;s site before switching.
          </p>
        </div>
      </section>

      {/* ── PRICING PREVIEW ───────────────────────────────────────────── */}
      <section className="py-12 sm:py-16 px-4 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-5xl">
          <div className="text-center mb-8 sm:mb-10">
            <Badge variant="outline" className="mb-3">Simple Pricing</Badge>
            <h2 className="text-2xl sm:text-4xl font-bold text-[var(--color-foreground)] mb-3">
              Starts at <span className="text-[var(--color-primary)]">${PLAN_DISPLAY.starter.monthlyPrice}/month</span>
            </h2>
            <p className="text-sm sm:text-base text-[var(--color-muted-foreground)] max-w-xl mx-auto">
              {trialSentence()}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-5 sm:gap-6">
            {/* Starter */}
            <div className="rounded-2xl border-2 border-[var(--color-border)] bg-[var(--color-card)] p-5 sm:p-6 flex flex-col">
              <h3 className="text-lg font-bold text-[var(--color-foreground)] mb-1">Starter</h3>
              <div className="flex items-end gap-1 mb-1">
                <span className="text-4xl font-extrabold text-[var(--color-foreground)]">${PLAN_DISPLAY.starter.monthlyPrice}</span>
                <span className="text-sm text-[var(--color-muted-foreground)] mb-1">/month</span>
              </div>
              <p className="text-xs text-[var(--color-muted-foreground)] mb-4">Perfect for side-hustlers and early-stage stores.</p>
              <ul className="space-y-2 mb-6 flex-1">
                {[...planFeatureStrings("starter"), "Order-level profit", "What-if simulator", "Profit goal tracking"].map((f) => (
                  <li key={f} className="flex items-start gap-2 text-sm text-[var(--color-muted-foreground)]">
                    <CheckCircle className="h-4 w-4 text-[var(--color-primary)] flex-shrink-0 mt-0.5" />
                    {f}
                  </li>
                ))}
              </ul>
              <Button asChild variant="outline" className="w-full">
                <Link href="/auth/register">Start Free Trial</Link>
              </Button>
            </div>

            {/* Growth — highlighted */}
            <div className="rounded-2xl border-2 border-[var(--color-primary)] bg-[var(--color-card)] p-5 sm:p-6 flex flex-col relative shadow-xl shadow-green-500/10 mt-3 sm:mt-0">
              <div className="absolute -top-3.5 left-1/2 -translate-x-1/2">
                <Badge variant="success" className="text-xs font-bold px-3 py-1">AI + PDF + Slack</Badge>
              </div>
              <h3 className="text-lg font-bold text-[var(--color-foreground)] mb-1">Growth</h3>
              <div className="flex items-end gap-1 mb-1">
                <span className="text-4xl font-extrabold text-[var(--color-foreground)]">${PLAN_DISPLAY.growth.monthlyPrice}</span>
                <span className="text-sm text-[var(--color-muted-foreground)] mb-1">/month</span>
              </div>
              <p className="text-xs text-[var(--color-muted-foreground)] mb-4">For growing stores ready for real insights.</p>
              <ul className="space-y-2 mb-6 flex-1">
                {[...planFeatureStrings("growth"), "Everything in Starter", "Ad creative-level ROI"].map((f) => (
                  <li key={f} className="flex items-start gap-2 text-sm text-[var(--color-muted-foreground)]">
                    <CheckCircle className="h-4 w-4 text-[var(--color-primary)] flex-shrink-0 mt-0.5" />
                    {f}
                  </li>
                ))}
              </ul>
              <Button asChild className="w-full">
                <Link href="/auth/register">Start Free Trial</Link>
              </Button>
            </div>

            {/* Pro */}
            <div className="rounded-2xl border-2 border-[var(--color-border)] bg-[var(--color-card)] p-5 sm:p-6 flex flex-col">
              <h3 className="text-lg font-bold text-[var(--color-foreground)] mb-1">Pro</h3>
              <div className="flex items-end gap-1 mb-1">
                <span className="text-4xl font-extrabold text-[var(--color-foreground)]">${PLAN_DISPLAY.pro.monthlyPrice}</span>
                <span className="text-sm text-[var(--color-muted-foreground)] mb-1">/month</span>
              </div>
              <p className="text-xs text-[var(--color-muted-foreground)] mb-4">For scaling brands with no limits.</p>
              <ul className="space-y-2 mb-6 flex-1">
                {[...planFeatureStrings("pro"), "Everything in Growth"].map((f) => (
                  <li key={f} className="flex items-start gap-2 text-sm text-[var(--color-muted-foreground)]">
                    <CheckCircle className="h-4 w-4 text-[var(--color-primary)] flex-shrink-0 mt-0.5" />
                    {f}
                  </li>
                ))}
              </ul>
              <Button asChild variant="outline" className="w-full">
                <Link href="/auth/register">Start Free Trial</Link>
              </Button>
            </div>
          </div>

          <p className="text-center text-xs text-[var(--color-muted-foreground)] mt-5">
            {discountLabel("annual")} with annual billing.{" "}
            <Link href="/pricing" className="underline underline-offset-2 hover:text-[var(--color-foreground)]">
              See full pricing details →
            </Link>
          </p>
        </div>
      </section>

      {/* ── AD SLOT ───────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-4xl px-4 pb-8 flex justify-center overflow-x-auto">
        <AdSlot position="leaderboard" />
      </div>

      {/* ── FREE CALCULATORS GRID ─────────────────────────────────────── */}
      <section className="py-12 sm:py-16 bg-[var(--color-muted)]">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <div className="text-center mb-8 sm:mb-10">
            <h2 className="text-2xl sm:text-4xl font-bold text-[var(--color-foreground)] mb-3">
              Free Profit Calculators
            </h2>
            <p className="text-sm sm:text-base text-[var(--color-muted-foreground)] max-w-xl mx-auto">
              No account needed. Use any calculator instantly for free.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {featuredCalcs.map((config) => (
              <CalculatorCard key={config.slug} config={config} />
            ))}
          </div>
          <div className="text-center mt-8">
            <Button asChild variant="outline">
              <Link href="/calculators">View All {calculators.length} Free Calculators</Link>
            </Button>
          </div>
        </div>
      </section>

      {/* ── USE CASES / LANDING HUBS ──────────────────────────────── */}
      <section className="py-12 sm:py-20">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <div className="text-center mb-8 sm:mb-10">
            <h2 className="text-2xl sm:text-3xl font-bold text-[var(--color-foreground)] mb-3">Built for the way you sell</h2>
            <p className="text-sm sm:text-base text-[var(--color-muted-foreground)] max-w-xl mx-auto">
              Start with the page that matches your business model.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {useCaseLinks.map((u) => (
              <Link key={u.href} href={u.href} className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5 hover:border-[var(--color-primary)]/40 transition-colors">
                <h3 className="font-semibold text-[var(--color-foreground)] mb-1.5">{u.title}</h3>
                <p className="text-sm text-[var(--color-muted-foreground)] leading-relaxed">{u.desc}</p>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* ── FAQ ───────────────────────────────────────────────────────── */}
      <section className="py-12 sm:py-16 bg-[var(--color-muted)]">
        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          <h2 className="text-2xl sm:text-3xl font-bold text-[var(--color-foreground)] mb-6 sm:mb-8 text-center">Frequently Asked Questions</h2>
          <div className="space-y-4">
            {faqs.map(({ q, a }) => (
              <div key={q} className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-4 sm:p-5">
                <h3 className="font-semibold text-[var(--color-foreground)] mb-2 text-sm sm:text-base">{q}</h3>
                <p className="text-sm text-[var(--color-muted-foreground)] leading-relaxed">{a}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── LATEST FROM THE BLOG ────────────────────────────────────────
          Server-rendered links to every post: before this, the posts
          were linked only from the client-rendered /blog hub, so the
          crawl found 1 inlink per post. */}
      <section className="py-12 sm:py-16">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <div className="text-center mb-8 sm:mb-10">
            <h2 className="text-2xl sm:text-3xl font-bold text-[var(--color-foreground)] mb-3">
              Latest from the Blog
            </h2>
            <p className="text-sm sm:text-base text-[var(--color-muted-foreground)] max-w-xl mx-auto">
              Practical guides on pricing, margins, ad profit and
              break-even analysis for ecommerce sellers.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {BLOG_POST_LINKS.map((post) => (
              <Link
                key={post.slug}
                href={`/blog/${post.slug}`}
                className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5 hover:border-[var(--color-primary)]/40 transition-colors"
              >
                <h3 className="font-semibold text-[var(--color-foreground)] leading-snug">
                  {post.title}
                </h3>
                <p className="mt-2 text-sm text-[var(--color-primary)]">
                  Read the guide →
                </p>
              </Link>
            ))}
          </div>
          <div className="text-center mt-8">
            <Button asChild variant="outline">
              <Link href="/blog">View All Articles</Link>
            </Button>
          </div>
        </div>
      </section>

      {/* ── REVIEWS ─────────────────────────────────────────────────────
          Real approved seller reviews only; honest empty state until
          the first one is approved. Schema mirrors the same data. */}
      <ReviewsSchema />
      <ReviewsSectionLazy />

      {/* ── CTA ───────────────────────────────────────────────────────── */}
      <section className="py-12 sm:py-16 bg-[var(--color-primary)]">
        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8 text-center">
          <h2 className="text-2xl sm:text-3xl font-bold text-white mb-3">Ready to see your real profit?</h2>
          <p className="text-green-100 mb-6 text-base sm:text-lg">
            {trialSentence()} Connect your store in under 2 minutes.
          </p>
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <Button asChild size="lg" variant="secondary" className="font-semibold text-base px-8 w-full sm:w-auto">
              <Link href="/auth/register">
                Start Free Trial <ArrowRight className="h-5 w-5" />
              </Link>
            </Button>
            <Button asChild size="lg" variant="outline" className="font-semibold text-base border-white/40  w-full sm:w-auto">
              <Link href="/calculators">Use Free Calculators</Link>
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}