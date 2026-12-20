import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { getBlogPostBySlug, getBlogPosts, getClubConfig, getWebsiteConfig } from '@/lib/data';
import { slugifyCategory } from '@/lib/utils';
import { buildBlogPostingSchema, buildBreadcrumbListSchema } from '@/lib/jsonLd';
import { toOgImageUrl } from '@/lib/ogImage';
import BlogPost from '@/components/blog/BlogPost';
import ClientTitleOverride from '@/components/ClientTitleOverride';

export const revalidate = 60;

type Props = { params: Promise<{ category: string; slug: string }> };

export async function generateStaticParams() {
  try {
    const posts = await getBlogPosts(200);
    return posts
      .filter(p => p.slug && p.category)
      .map(p => ({ category: slugifyCategory(p.category!), slug: p.slug! }));
  } catch { return []; }
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const post = await getBlogPostBySlug(slug);
  if (!post) return {};

  const title = post.metaTitle ?? post.title;
  const description = post.metaDescription ?? post.excerpt ?? '';
  const canonicalCategory = slugifyCategory(post.category ?? 'okategoriserat');

  return {
    title,
    description,
    alternates: { canonical: `https://www.nkc.nu/blogg/${canonicalCategory}/${slug}` },
    openGraph: {
      title,
      description,
      type: 'article',
      publishedTime: post.publishedAt,
      modifiedTime: post.updatedAt,
      authors: post.author ? [post.author] : undefined,
      tags: post.tags,
      ...(post.coverImage ? { images: [toOgImageUrl(post.coverImage)!] } : {}),
    },
    twitter: { card: 'summary_large_image', title, description },
  };
}

export default async function BlogPostPage({ params }: Props) {
  const { slug } = await params;
  const [post, club, config] = await Promise.all([getBlogPostBySlug(slug), getClubConfig(), getWebsiteConfig()]);
  if (!post || !post.isPublished) notFound();

  const canonicalCategory = slugifyCategory(post.category ?? 'okategoriserat');
  const canonicalUrl = `https://www.nkc.nu/blogg/${canonicalCategory}/${slug}`;
  const blogPostingSchema = buildBlogPostingSchema(post, canonicalUrl, club);
  const breadcrumbSchema = buildBreadcrumbListSchema([
    { name: 'Hem', url: 'https://www.nkc.nu/' },
    { name: 'Blogg', url: 'https://www.nkc.nu/blogg' },
    { name: post.title, url: canonicalUrl },
  ]);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(blogPostingSchema) }} />
      {breadcrumbSchema && (
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbSchema) }} />
      )}
      <ClientTitleOverride enTitle={post.titleEn} />
      <BlogPost post={post} sidebarEnabled={config?.blogConfig?.sidebarEnabled} banners={config?.blogConfig?.banners} />
    </>
  );
}
