import type { Metadata } from 'next';
import { Suspense, type ReactNode } from 'react';
import { AuthGate } from '../../components/auth/auth-gate';

// Workspace pages need a sign-in. Keep them out of search results.
export const metadata: Metadata = {
  robots: { index: false, follow: false, nocache: true },
};

export default function AuthenticatedAppLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<div className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">Loading...</div>}>
      <AuthGate>{children}</AuthGate>
    </Suspense>
  );
}
