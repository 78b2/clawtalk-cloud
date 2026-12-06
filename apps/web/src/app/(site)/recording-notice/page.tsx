import { LegalDraft } from '../legal-draft';

export const metadata = { title: 'Call Recording Notice · AZID TALK' };

export default function RecordingNoticePage() {
  return (
    <LegalDraft title="Call Recording Notice" updated="[DATE]">
      <section>
        <h2>For customers who use AZID TALK</h2>
        <p>
          Calls can be recorded only if the workspace owner turns recording on. Where recording is on, the owner is
          responsible for telling callers before the recording starts, using an announcement or message in the call flow.
        </p>
      </section>
      <section>
        <h2>Suggested announcement</h2>
        <p>&quot;This call may be recorded for quality and training purposes.&quot;</p>
        <p>[PLACEHOLDER: wording reviewed by a lawyer for each country where calls are recorded.]</p>
      </section>
      <section>
        <h2>Consent</h2>
        <p>Some countries and US states require every party to consent. The workspace owner must check the rules that apply to its calls.</p>
      </section>
    </LegalDraft>
  );
}
