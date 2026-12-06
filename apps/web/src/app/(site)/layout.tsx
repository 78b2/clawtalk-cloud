import Image from 'next/image';
import Link from 'next/link';
import type { ReactNode } from 'react';

const NAV = [
  { href: '/pricing', label: 'Pricing' },
  { href: '/security', label: 'Security' },
  { href: '/about', label: 'About' },
  { href: '/contact', label: 'Contact' },
] as const;

const LEGAL = [
  { href: '/terms', label: 'Terms of Service' },
  { href: '/privacy', label: 'Privacy Policy' },
  { href: '/recording-notice', label: 'Call Recording Notice' },
  { href: '/security', label: 'Security' },
] as const;

export default function SiteLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-40 border-b border-border/70 bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4">
          <Link href="/" className="flex items-center gap-2.5" aria-label="AZID TALK home">
            <Image src="/brand/azidtalk-logo.png" alt="" width={32} height={32} unoptimized className="size-8 object-contain" />
            <span className="text-base font-bold tracking-tight">AZID TALK</span>
          </Link>
          <nav aria-label="Main" className="hidden items-center gap-6 text-sm md:flex">
            {NAV.map((item) => (
              <Link key={item.href} href={item.href} className="text-muted-foreground transition hover:text-foreground">
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="flex items-center gap-2">
            <Link href="/login" className="rounded-md px-3 py-2 text-sm font-medium text-muted-foreground transition hover:text-foreground">
              Sign in
            </Link>
            <Link
              href="/signup"
              className="rounded-md bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground shadow-xs transition hover:bg-primary/90"
            >
              Get started
            </Link>
          </div>
        </div>
        <nav aria-label="Main mobile" className="flex gap-5 overflow-x-auto border-t border-border/60 px-4 py-2 text-sm md:hidden">
          {NAV.map((item) => (
            <Link key={item.href} href={item.href} className="whitespace-nowrap text-muted-foreground hover:text-foreground">
              {item.label}
            </Link>
          ))}
        </nav>
      </header>

      <main className="flex-1">{children}</main>

      <footer className="border-t border-border bg-card/40">
        <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-2">
            <p className="text-sm font-semibold">AZID TALK</p>
            <p className="text-sm text-muted-foreground">Web-based cloud contact center: phone numbers, agent softphone, visual call flows, and team reporting.</p>
          </div>
          <div>
            <p className="mb-2 text-sm font-semibold">Legal and security</p>
            <ul className="space-y-1.5 text-sm text-muted-foreground">
              {LEGAL.map((item) => (
                <li key={item.href}>
                  <Link href={item.href} className="hover:text-foreground">
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className="mb-2 text-sm font-semibold">Contact</p>
            <p className="text-sm text-muted-foreground">
              Send a quote request on the{' '}
              <Link href="/contact" className="text-primary underline-offset-4 hover:underline">
                contact page
              </Link>
              . Our team replies by email.
            </p>
          </div>
        </div>
        <div className="border-t border-border/60 px-4 py-4 text-center text-xs text-muted-foreground">
          © {new Date().getFullYear()} AZID TALK. All rights reserved.
        </div>
      </footer>
    </div>
  );
}
