import { LegalDraft } from '../legal-draft';

export const metadata = { title: 'Terms of Service · AZID TALK' };

export default function TermsPage() {
  return (
    <LegalDraft title="Terms of Service" updated="[DATE]">
      <section>
        <h2>1. Who we are</h2>
        <p>
          These terms are between [COMPANY LEGAL NAME] (&quot;we&quot;) and the company or person that creates or uses a
          workspace (&quot;you&quot;).
        </p>
      </section>
      <section>
        <h2>2. The service</h2>
        <p>AZID TALK is a web-based contact center. It provides phone numbers, a browser softphone, call flows, reports and messaging.</p>
      </section>
      <section>
        <h2>3. Plans and payment</h2>
        <ul>
          <li>Plans are billed monthly in advance. Plan limits apply to agent seats and phone numbers.</li>
          <li>If a payment fails, the workspace can be suspended until the balance is paid. Data is kept during suspension.</li>
          <li>Phone number and usage charges are shown before you confirm a purchase.</li>
        </ul>
      </section>
      <section>
        <h2>4. Acceptable use</h2>
        <ul>
          <li>You must follow telemarketing, consent and do-not-call laws in every country you call or message.</li>
          <li>You must not use the service for fraud, spam, or calls to numbers you have no right to contact.</li>
          <li>We may suspend a workspace that breaks these rules or that puts other customers at risk.</li>
        </ul>
      </section>
      <section>
        <h2>5. Call recording and messages</h2>
        <p>
          Recording of calls is controlled by you. You must inform callers when a call is recorded, as described in the{' '}
          <a href="/recording-notice" className="text-primary underline-offset-4 hover:underline">
            Call Recording Notice
          </a>
          .
        </p>
      </section>
      <section>
        <h2>6. Availability and liability</h2>
        <p>[PLACEHOLDER: service level terms, limitation of liability, and indemnity, to be written by the lawyer.]</p>
      </section>
      <section>
        <h2>7. Ending the agreement</h2>
        <p>[PLACEHOLDER: cancellation notice period, data export and deletion timing.]</p>
      </section>
      <section>
        <h2>8. Governing law</h2>
        <p>[PLACEHOLDER: governing law and courts.]</p>
      </section>
    </LegalDraft>
  );
}
