import Image from 'next/image';
import Link from 'next/link';
import type { ReactNode } from 'react';

const REPO = 'https://github.com/78b2/clawtalk-cloud';

export default function SiteLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-40 border-b border-border/70 bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4">
          <Link href="/" className="flex items-center gap-2.5" aria-label="ClawTalk Cloud home">
            <Image src="/brand/clawtalk-logo.svg" alt="" width={32} height={32} unoptimized className="size-8" />
            <span className="text-base font-bold tracking-tight">ClawTalk Cloud</span>
          </Link>
          <nav aria-label="Main" className="hidden items-center gap-6 text-sm md:flex">
            <Link href="/security" className="text-muted-foreground transition hover:text-foreground">Security</Link>
            <a href={REPO} className="text-muted-foreground transition hover:text-foreground">GitHub</a>
          </nav>
          <Link
            href="/login"
            className="rounded-md bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground shadow-xs transition hover:bg-primary/90"
          >
            Sign in
          </Link>
        </div>
      </header>

      <main className="flex-1">{children}</main>

      <footer className="border-t border-border bg-card/40">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-4 py-6 text-sm text-muted-foreground sm:flex-row">
          <p>© 2026 Jawad · ClawTalk Cloud is open source under the MIT License.</p>
          <div className="flex gap-5">
            <Link href="/security" className="hover:text-foreground">Security</Link>
            <a href={REPO} className="hover:text-foreground">Source code</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
