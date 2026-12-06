import { Suspense } from 'react';
import { SignupForm } from './signup-form';

export const metadata = { title: 'Create a workspace · AZID TALK' };

export default function SignupPage() {
  return (
    <section className="mx-auto max-w-xl px-4 py-16">
      <header className="mb-8 space-y-2 text-center">
        <h1 className="text-3xl font-bold tracking-tight">Create your workspace</h1>
        <p className="text-sm text-muted-foreground">
          Start with a 14-day free trial. Add your phone number, invite your team and set up call flows from the
          onboarding checklist.
        </p>
      </header>
      <Suspense fallback={<div className="surface-card h-96 animate-pulse rounded-2xl" aria-busy="true" />}>
        <SignupForm />
      </Suspense>
    </section>
  );
}
