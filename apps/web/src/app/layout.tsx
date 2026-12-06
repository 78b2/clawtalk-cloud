import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';

import { SEO_KEYWORDS, SITE_DESCRIPTION, SITE_NAME, SITE_TAGLINE, siteUrl, socialMetadata } from '../lib/seo/site';

import './globals.css';

// Site-wide defaults. Pages set their own title, and canonical URL where needed.
// Authenticated pages override robots in their own layouts, so only public pages are indexed.
export const metadata: Metadata = {
  metadataBase: siteUrl(),
  applicationName: SITE_NAME,
  title: {
    default: `${SITE_NAME} · ${SITE_TAGLINE}`,
    template: `%s · ${SITE_NAME}`,
  },
  description: SITE_DESCRIPTION,
  keywords: SEO_KEYWORDS,
  robots: { index: true, follow: true },
  ...socialMetadata({ title: `${SITE_NAME} · ${SITE_TAGLINE}`, description: SITE_DESCRIPTION }),
  icons: {
    icon: '/brand/clawtalk-logo.svg',
    shortcut: '/brand/clawtalk-logo.svg',
    apple: '/apple-icon.png',
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  // D29: reading the request headers makes every page render per request, so Next can put the proxy's per-request
  // nonce (taken from the forwarded Content-Security-Policy header) on its scripts. A static page would ship none.
  await headers();
  return (
    <html lang="en">
      <body className="min-h-dvh bg-background text-foreground">{children}</body>
    </html>
  );
}
