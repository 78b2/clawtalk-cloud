import type { MetadataRoute } from 'next';
import { siteUrl } from '../lib/seo/site';

// Only public pages. Workspace and sign-in pages are blocked in robots.ts.
export default function sitemap(): MetadataRoute.Sitemap {
  const base = siteUrl();
  return [
    { url: new URL('/', base).toString(), changeFrequency: 'weekly', priority: 1 },
    { url: new URL('/security', base).toString(), changeFrequency: 'monthly', priority: 0.5 },
  ];
}
