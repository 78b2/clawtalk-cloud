import { LegalDraft } from '../legal-draft';

export const metadata = { title: 'Privacy Policy · AZID TALK' };

export default function PrivacyPage() {
  return (
    <LegalDraft title="Privacy Policy" updated="[DATE]">
      <section>
        <h2>1. Who is responsible</h2>
        <p>[COMPANY LEGAL NAME], [REGISTERED ADDRESS]. Contact: [PRIVACY EMAIL].</p>
      </section>
      <section>
        <h2>2. What we collect</h2>
        <ul>
          <li>Contact form: name, company, work email, optional phone number, and your message.</li>
          <li>Workspace data: user names and emails, phone numbers, call logs, call flows, and voicemail that you create or receive.</li>
          <li>Technical data: a hashed IP address used for rate limiting and abuse prevention, and security logs.</li>
        </ul>
      </section>
      <section>
        <h2>3. Why we use it</h2>
        <p>To answer sales requests, to run the service you ordered, to bill you, to protect the platform, and to meet legal duties.</p>
      </section>
      <section>
        <h2>4. Who processes it</h2>
        <p>
          We use service providers for telephony, messaging, payments, hosting and storage. [PLACEHOLDER: list of
          sub-processors and their countries, filled in before launch.]
        </p>
      </section>
      <section>
        <h2>5. How long we keep it</h2>
        <p>[PLACEHOLDER: retention periods for call logs, recordings, voicemail, contact requests and logs.]</p>
      </section>
      <section>
        <h2>6. Your rights</h2>
        <p>
          Depending on where you live you may ask to access, correct, export or delete your personal data. [PLACEHOLDER:
          the procedure and response time.]
        </p>
      </section>
      <section>
        <h2>7. Security</h2>
        <p>
          See the{' '}
          <a href="/security" className="text-primary underline-offset-4 hover:underline">
            Security page
          </a>{' '}
          for the controls in place.
        </p>
      </section>
    </LegalDraft>
  );
}
