import type { MetadataRoute } from 'next';
import { PRIVATE_PATHS, siteUrl } from '../lib/seo/site';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', ...PRIVATE_PATHS],
      },
    ],
    sitemap: new URL('/sitemap.xml', siteUrl()).toString(),
  };
}
