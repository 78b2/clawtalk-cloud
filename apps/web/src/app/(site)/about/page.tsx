export const metadata = { title: 'About · AZID TALK' };

export default function AboutPage() {
  return (
    <article className="mx-auto max-w-3xl space-y-8 px-4 py-16">
      <header className="space-y-3">
        <h1 className="text-3xl font-bold tracking-tight">About AZID TALK</h1>
        <p className="text-muted-foreground">
          AZID TALK is a web-based cloud contact center. It gives businesses phone numbers, a browser softphone, visual
          call flows and team reporting, without desk phones or installed apps.
        </p>
      </header>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">How we build it</h2>
        <ul className="list-disc space-y-2 ps-5 text-sm text-muted-foreground">
          <li>Call routing is rules-based. Every call follows a flow the customer designs. No AI decides who gets a call.</li>
          <li>Each customer workspace is separated at the database level, so one company cannot read another company's data.</li>
          <li>The product runs in the browser only. There is no mobile or desktop app to install.</li>
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Company details</h2>
        <p className="text-sm text-muted-foreground">
          Legal name: <span className="font-medium text-foreground">[COMPANY LEGAL NAME]</span>
          <br />
          Registered address: <span className="font-medium text-foreground">[REGISTERED ADDRESS]</span>
          <br />
          Support email: <span className="font-medium text-foreground">[SUPPORT EMAIL]</span>
        </p>
        <p className="text-xs text-muted-foreground">
          The bracketed fields are placeholders. They are filled in with your company's real details before launch.
        </p>
      </section>
    </article>
  );
}
