import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { BASE_URL, buildBreadcrumbJsonLd, buildMetadata } from "@/lib/seo";
import { JsonLd } from "@/components/seo/JsonLd";
import { getPublishedBlogForSeo, trimMetaDescription } from "@/lib/blog-seo";
import BlogPostPageClient from "./BlogPostPageClient";

/**
 * /blog/[slug] — server shell around the client post renderer.
 *
 * Phase 2D: the post's title, description and canonical now come from
 * the server (generateMetadata), and a slug with no published post
 * returns a real 404 (notFound renders src/app/not-found.tsx with a
 * 404 status). Before this, the page was a client component that
 * fetched in useEffect: the SSR HTML had no title, no description, no
 * canonical and no H1, and /blog/<bad slug> returned 200 with a fake
 * "404" drawn in the browser. The article body itself still loads
 * client-side — its move to SSR is Phase 3.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const blog = await getPublishedBlogForSeo(slug);
  if (!blog) notFound();
  return buildMetadata({
    title: blog.title,
    description: trimMetaDescription(blog.excerpt),
    path: `/blog/${slug}`,
    image: blog.featuredImage,
  });
}

export default async function BlogPostPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const blog = await getPublishedBlogForSeo(slug);
  if (!blog) notFound();
  // Server-rendered structured data (was client-injected via useEffect,
  // invisible to non-JS crawlers, with a nonexistent /logo.png).
  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "BlogPosting",
      headline: blog.title,
      description: trimMetaDescription(blog.excerpt),
      url: `${BASE_URL}/blog/${slug}`,
      ...(blog.featuredImage ? { image: blog.featuredImage } : {}),
      ...(blog.publishedAt ? { datePublished: blog.publishedAt } : {}),
      publisher: { "@id": `${BASE_URL}/#organization` },
      isPartOf: { "@id": `${BASE_URL}/#website` },
    },
    buildBreadcrumbJsonLd([
      { name: "Home", path: "" },
      { name: "Blog", path: "/blog" },
      { name: blog.title, path: `/blog/${slug}` },
    ]),
  ];
  return (
    <>
      <JsonLd data={jsonLd} />
      <BlogPostPageClient slug={slug} />
    </>
  );
}
