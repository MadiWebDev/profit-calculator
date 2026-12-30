import type { MetadataRoute } from "next";
import { BASE_URL } from "@/lib/seo";

/**
 * Robots policy (SEO Phase 1, technical workstream, 2026-12-30).
 *
 * Private paths are split by how a crawler actually experiences them,
 * because "Disallow + noindex" together can trap a URL in the index:
 * a disallowed URL is never fetched, so its noindex is never seen.
 *
 * 1. Auth-gated app paths (/dashboard/, /admin/, /onboarding):
 *    a logged-out crawler only ever gets a 302 to /auth/login
 *    (verified live 2026-12-30), so the layout's noindex meta is
 *    unreachable for it and there is no content to index. Disallow
 *    them: it stops crawl-budget waste and the GSC "Page with
 *    redirect" bucket. The noindex in their layouts stays as a
 *    second layer for any fetch that does get through.
 * 2. Token-gated paths (/portal/, /shared/): Disallow + the existing
 *    noindex. These URLs carry a secret token, are never linked
 *    publicly, and must not be crawled at all.
 * 3. Publicly reachable private pages (/auth/*, /welcome): NOT
 *    disallowed. They return 200 with a noindex meta (verified live
 *    for /auth/login and /welcome), and Google must be able to fetch
 *    them to see that noindex \u2014 disallowing them is exactly how a
 *    bare URL ends up indexed with no snippet.
 * 4. /api/: disallowed, except /api/og \u2014 every page's og:image is
 *    /api/og?title=... and Google applies the longest matching rule,
 *    so /api/og wins while every other /api/* route stays blocked.
 *
 * AI crawlers are explicitly allowed (GEO citability): search /
 * citation bots (OAI-SearchBot, ChatGPT-User, Claude-SearchBot,
 * Claude-User, PerplexityBot, Perplexity-User) and, per owner policy
 * of visibility over training exclusion, the training bots GPTBot
 * and ClaudeBot. Google-Extended is also allowed: it controls
 * Gemini training/grounding use (not Google Search ranking), and
 * allowing it keeps the content eligible for AI answers. Nothing in
 * the codebase expressed a contrary policy.
 *
 * A named user-agent group replaces the "*" group entirely, so every
 * group below repeats the same allow/disallow set \u2014 otherwise an AI
 * bot named here would lose the /api/ and private-path disallows.
 */
const ALLOW = ["/", "/api/og"];
const DISALLOW = [
  "/api/",
  "/dashboard/",
  "/admin/",
  "/onboarding",
  "/portal/",
  "/shared/",
];

const AI_CRAWLERS = [
  // Search / citation (answer-engine visibility)
  "OAI-SearchBot",
  "ChatGPT-User",
  "Claude-SearchBot",
  "Claude-User",
  "PerplexityBot",
  "Perplexity-User",
  // Training / grounding \u2014 allowed per owner visibility policy
  "GPTBot",
  "ClaudeBot",
  "Google-Extended",
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: "*", allow: ALLOW, disallow: DISALLOW },
      ...AI_CRAWLERS.map((userAgent) => ({
        userAgent,
        allow: ALLOW,
        disallow: DISALLOW,
      })),
    ],
    sitemap: `${BASE_URL}/sitemap.xml`,
    host: BASE_URL,
  };
}
