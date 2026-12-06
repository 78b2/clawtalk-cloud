import type { ReactNode } from 'react';

/** Wraps every legal page. The notice stays until a lawyer has reviewed and approved the text. */
export function LegalDraft({ title, updated, children }: Readonly<{ title: string; updated: string; children: ReactNode }>) {
  return (
    <article className="mx-auto max-w-3xl space-y-8 px-4 py-16">
      <div role="note" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
        <strong className="font-semibold">Draft, not yet legal advice.</strong> This text is a starting point. A qualified
        lawyer must review it, and the bracketed fields must be filled in, before it is published.
      </div>
      <header className="space-y-2">
        <h1 className="text-3xl font-bold tracking-tight">{title}</h1>
        <p className="text-xs text-muted-foreground">Last updated: {updated}</p>
      </header>
      <div className="space-y-6 text-sm leading-relaxed text-muted-foreground [&_h2]:mb-2 [&_h2]:text-lg [&_h2]:font-semibold [&_h2]:text-foreground [&_li]:ms-5 [&_li]:list-disc">
        {children}
      </div>
    </article>
  );
}
