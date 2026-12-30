# GetProfitCalc SEO / GEO / AEO program

White-hat only. No bought links, link farms, doorway pages, keyword
stuffing, fake reviews/ratings/stats, or indexing hacks. Honest product
claims only: Shopify + WooCommerce + CSV connect today; Amazon, Etsy,
eBay, Walmart, TikTok Shop, AliExpress, Daraz/Lazada, Mercado Libre and
BigCommerce are **Upcoming** until the owner's developer keys are deployed
in the environment — never describe them as live before then.

## GSC baseline (owner export, 2026-12-30)

- Indexed grew 39 (2026-10-04) → **185** (2026-12-25); not indexed 59.
- Buckets: Page with redirect 17 · Blocked by robots.txt 6 ·
  Crawled-not-indexed 13 · 404 6 · 5xx 2 · noindex 2 ·
  duplicate-no-canonical 1 · alternate-canonical 1 ·
  Discovered-not-indexed 11.
- Impressions ≈70/day average, ≈75/day in December.
- No URL-level export was provided; bucket attribution below is inferred
  from live crawls of the sitemap/routes, not from GSC URL lists.

## Phase 1 (2026-12-30) — technical foundation + honesty + AEO

### Headline fix
All 8 blog URLs in the sitemap were 404 (hardcoded slug list that did not
exist in the DB) and none of the 15 real published posts were in it. The
same list fed homepage/calculators "guides" grids. Sitemap now reads
published posts from the DB (per-post lastmod, hourly revalidate, fallback
list of real posts); grids link real posts. Expected sitemap size 194.

### Crawl / index
- robots.txt rewritten: disallow `/dashboard/ /admin/ /onboarding
  /portal/ /shared/ /api/` (with `/api/og` allowed); `/auth/*` and
  `/welcome` stay crawlable so Google can see their noindex.
- AI search/citation crawlers explicitly allowed (OAI-SearchBot,
  ChatGPT-User, Claude-SearchBot, Claude-User, PerplexityBot,
  Perplexity-User, Google-Extended, GPTBot, ClaudeBot) with the same
  private-path disallows — citability without exposing app pages.
- Canonicals added where missing (`/pricing`, `/docs/api`); every public
  page type sampled live has correct self-canonical.
- Dashboard rename redirects 307 → 308; www→apex host redirect added in
  `vercel.json` (works only if www is attached to the Vercel project —
  owner check). Internal links audited: no link points at a redirect
  source or dead route after the blog fix.
- `/dpa` added to sitemap + footer (was orphaned).

### Metadata / schema / AEO
- Double-brand titles fixed sitewide ("…GetProfitCalc | GetProfitCalc").
- Home/hub/layout title cannibalization resolved; pricing metadata now
  full (canonical/OG/Twitter, real prices in description).
- Organization + WebSite schema sitewide; SoftwareApplication with honest
  real-price offers on home + pricing (no ratings); FAQPage from the same
  visible FAQ data; BreadcrumbList on calculators/blog/landings;
  BlogPosting server-rendered (was client-injected with a dead logo URL).
- Answer-first entity definition on the homepage; `public/llms.txt` with
  accurate pricing and explicit Upcoming-platform status.

### Content truth + internal linking
- Removed 3 unverified named 5-star testimonials and unverified
  competitor price claims; every public page now states Shopify +
  WooCommerce + CSV live today, other platforms Upcoming.
- 21 SEO landings were orphans (sitemap + related ring only): footer hub
  links + homepage use-case cards added; landings link their matching
  free calculator; blog posts link matching calculator + product page.
- Shopify tracker landing vs free calculator intent differentiated.

## Owner-only GSC steps (not done by agents)

1. Search Console → Manual Actions + Security Issues: confirm both clean.
2. Sitemaps: resubmit `https://getprofitcalc.com/sitemap.xml` after deploy;
   confirm discovered count ≈194 and blog posts appear.
3. URL Inspection → Request indexing for ~10/day: homepage, pricing,
   features, calculators hub, top calculators, WooCommerce/Shopify pages,
   newest blog posts. Do not press "Validate fix" on crawled-not-indexed.
4. Vercel → Domains: confirm `www.getprofitcalc.com` is attached to the
   project (www currently fails live); verify www→apex 308 after deploy.
5. After deploy, spot-check `/robots.txt`, sitemap count, and that
   `/auth/login` remains crawlable-but-noindex.

## Phase 2 — content (gated batches of ~10, tool first)

Gate: next batch only after the previous is deployed and ≥50% indexed.
Volumes are not asserted (no keyword tool in Phase 1); validate in GSC
queries before each batch. Full cluster map in the Phase 1 report.

Batch A: WooCommerce profit tracker landing (live platform, no landing
today) · Etsy fee calculator · eBay fee calculator · break-even ROAS
calculator · COD profit calculator (PK, PKR, courier fee + RTO) · Daraz
commission calculator · TikTok Shop fee calculator (per-region) ·
Walmart referral fee calculator · POD pricing calculator · margin vs
markup guide. Fee calculators carry honest "tracker Upcoming, CSV today"
notes until that platform's keys are deployed.

Batch A status (2026-12-30): built — WooCommerce profit tracker landing
(live platform), Etsy/eBay/TikTok Shop/Walmart/Daraz fee calculators,
COD profit calculator Pakistan, break-even ROAS, print-on-demand pricing,
margin vs markup guide+calculator. Fee defaults editable + verify-current
notes; Upcoming sync status stated on each marketplace page. Owner
indexing requests after deploy (~10/day): /woocommerce-profit-tracker,
/calculators/etsy-fee-calculator, /calculators/ebay-fee-calculator,
/calculators/tiktok-shop-fee-calculator,
/calculators/walmart-referral-fee-calculator,
/calculators/daraz-commission-calculator,
/calculators/cod-profit-calculator-pakistan,
/calculators/break-even-roas-calculator,
/calculators/print-on-demand-pricing-calculator,
/calculators/margin-vs-markup-calculator. Gate for Batch B: Batch A
deployed and ≥50% indexed.

Batch B: Mercado Libre fee calculator, Amazon referral-fee table,
GST/VAT guides (UK/IN/AU/EU-OSS as unique pages), CAC payback,
currency-conversion-fee calculator, qualitative alternatives pages,
AliExpress dropshipping margin guide.

Batch C (only as keys deploy): per-platform tracker landings as each
platform goes live; ES/PT/DE localisations of top calculators with
unique local fee data; PK/IN local-language COD/Daraz guides.

## Honest limits

Ranking worldwide takes time, content depth, and earned authority; no
plugin or schema forces it. Phase 1 removes technical/honesty blockers
and makes the site citable; impressions growth depends on Phase 2
content being indexed and on real user signals. Blog post bodies live in
the DB — claims inside the 15 posts still need a DB/live audit.
