import { ContactForm } from './contact-form';

export const metadata = { title: 'Contact · AZID TALK' };

export default function ContactPage() {
  return (
    <section className="mx-auto grid max-w-6xl gap-12 px-4 py-16 lg:grid-cols-[1fr_1.1fr]">
      <div className="space-y-4">
        <h1 className="text-3xl font-bold tracking-tight">Request a quote</h1>
        <p className="text-sm text-muted-foreground">
          Tell us about your team and the number of agents you need. We reply by email with a quote and the next steps.
          The form is for sales questions. For help with an existing workspace, sign in and use the in-app support
          details.
        </p>
        <p className="text-sm text-muted-foreground">
          Your details are used only to answer your request. See the{' '}
          <a href="/privacy" className="text-primary underline-offset-4 hover:underline">
            Privacy Policy
          </a>
          .
        </p>
      </div>
      <ContactForm />
    </section>
  );
}
