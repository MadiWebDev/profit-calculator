// Real published blog posts, verified against the live database via
// /api/blogs on 2026-12-30 (15 published posts; the 8 newest are
// listed here for the homepage "Latest from the blog" grid and the
// calculators hub "Guides" grid).
//
// The previous list named 8 slugs that do not exist in the database:
// every one returned 404 live, and because the sitemap also used this
// list, 8 of its 186 URLs were 404s while none of the 15 real posts
// were in the sitemap at all. The sitemap now reads published posts
// from the database directly (src/app/sitemap.ts) and only falls back
// to this list if the database is unreachable, so a renamed/removed
// post can no longer silently 404 from the sitemap. This list is
// only for the two link grids \u2014 keep its slugs real if posts change.
export const BLOG_POST_LINKS: { slug: string; title: string }[] = [
  { slug: "profit-simulator-how-to-model-what-if-scenarios-before-you-commit", title: "Profit Simulator: How to Model 'What-If' Scenarios Before You Commit" },
  { slug: "pricing-psychology-how-small-price-changes-create-big-profit-differences", title: "Pricing Psychology: How Small Price Changes Create Big Profit Differences" },
  { slug: "how-to-calculate-and-improve-your-inventory-turnover-ratio", title: "How to Calculate and Improve Your Inventory Turnover Ratio" },
  { slug: "what-is-a-contribution-margin-and-how-do-you-use-it", title: "What Is a Contribution Margin and How Do You Use It?" },
  { slug: "gross-profit-vs-net-profit-the-numbers-you-can-t-afford-to-confuse", title: "Gross Profit vs. Net Profit: The Numbers You Can't Afford to Confuse" },
  { slug: "ad-spend-profitability-how-to-know-if-your-ads-are-actually-making-money", title: "Ad Spend Profitability: How to Know if Your Ads Are Actually Making Money" },
  { slug: "product-bundle-pricing-how-to-calculate-profit-on-bundle-offers", title: "Product Bundle Pricing: How to Calculate Profit on Bundle Offers" },
  { slug: "how-to-read-a-profit-loss-statement-without-an-accounting-degree", title: "How to Read a Profit & Loss Statement (Without an Accounting Degree)" },
];
