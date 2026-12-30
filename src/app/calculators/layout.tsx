import { buildMetadata } from "@/lib/seo";
import type { Metadata } from "next";

// The calculators hub is a client component, so its metadata lives on
// this server layout. Without it the hub inherited the root layout's
// default title and description — a duplicate shared with 12 other
// pages (GSC: Crawled – currently not indexed candidate).
export const metadata: Metadata = buildMetadata({
  title: "Free Profit & Business Calculators",
  description:
    "Free profit calculators for ecommerce, Amazon FBA, dropshipping, advertising, freelancing, SaaS and more — net profit, margin, markup, ROI, ROAS and break-even. Instant answers, no account required.",
  path: "/calculators",
});

// NOTE: no JSON-LD in this layout — it also wraps every
// /calculators/<slug> page, so hub schema (e.g. ItemList) placed here
// would leak onto all calculator pages. Hub schema belongs in the
// hub page component itself.

export default function CalculatorsLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
