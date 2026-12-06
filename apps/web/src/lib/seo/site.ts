/**
 * Shared SEO settings for the public site. Change wording here, not in each page.
 *
 * `NEXT_PUBLIC_SITE_URL` is the public address of the installed web app (for example https://contact.example.com).
 * Canonical links, the sitemap and social preview images are built from it. On a local install it stays on localhost.
 */
export const SITE_NAME = 'ClawTalk Cloud';
export const REPO_URL = 'https://github.com/78b2/clawtalk-cloud';

export const SITE_TAGLINE = 'Open-source cloud contact center';

export const SITE_DESCRIPTION =
  'ClawTalk Cloud is a free, open-source, self-hosted alternative to hosted cloud contact centers such as CloudTalk. ' +
  'Get business phone numbers, a browser softphone, visual call flows, a live wallboard and outbound campaigns in one web app.';

export const SEO_KEYWORDS = [
  'open source CloudTalk alternative',
  'CloudTalk alternative',
  'open source contact center',
  'open source call center software',
  'cloud contact center software',
  'self-hosted contact center',
  'browser softphone',
  'web-based call center',
  'business phone numbers',
  'visual call flow builder',
  'IVR builder',
  'call center wallboard',
  'free contact center software',
];

/**
 * Open Graph and Twitter tags for a public page. Next replaces a child page's `openGraph` and `twitter` objects
 * instead of merging them, so every public page must pass its tags through here to keep the preview image.
 */
export function socialMetadata(input: { title: string; description: string; path?: string }) {
  const image = { url: '/opengraph-image', width: 1200, height: 630, alt: `${SITE_NAME}: ${SITE_TAGLINE}` };
  return {
    openGraph: {
      type: 'website' as const,
      siteName: SITE_NAME,
      locale: 'en_US',
      title: input.title,
      description: input.description,
      url: input.path,
      images: [image],
    },
    twitter: {
      card: 'summary_large_image' as const,
      title: input.title,
      description: input.description,
      images: ['/opengraph-image'],
    },
  };
}

export function siteUrl(): URL {
  const raw = process.env.NEXT_PUBLIC_SITE_URL?.trim() || 'http://localhost:3000';
  try {
    return new URL(raw);
  } catch {
    return new URL('http://localhost:3000');
  }
}

/** Pages behind sign-in. They must never appear in search results. */
export const PRIVATE_PATHS = [
  '/audit',
  '/automations',
  '/billing',
  '/calls',
  '/campaigns',
  '/dev',
  '/flows',
  '/inbox',
  '/login',
  '/numbers',
  '/onboarding',
  '/phone',
  '/reports',
  '/routing',
  '/team',
  '/voicemail',
  '/wallboard',
];
