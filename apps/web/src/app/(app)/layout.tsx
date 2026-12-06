import { Suspense, type ReactNode } from 'react';
import { AuthGate } from '../../components/auth/auth-gate';

export default function AuthenticatedAppLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<div className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">Loading...</div>}>
      <AuthGate>{children}</AuthGate>
    </Suspense>
  );
}
