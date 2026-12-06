/**
 * Which numbers the platform may dial over the PSTN trunk (toll fraud, vault 31). Closed by default:
 *   - North American numbers only (+1), and never premium (900, 976), toll-free (800, 833, 844, 855, 866, 877, 888),
 *     or N11 service codes;
 *   - a deny list of Caribbean and other NANP area codes that are known for pay-per-call and revenue-share fraud;
 *   - any other country is refused unless the operator lists its prefix in `PSTN_EXTRA_ALLOWED_PREFIXES`
 *     (for example `+962`). That is a deliberate decision, not a default.
 * Pure: it reads no environment and no database. The caller decides what to do with a refusal.
 */
export type DestinationDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'malformed' | 'country_not_allowed' | 'premium_or_special' };

const E164_RE = /^\+[1-9][0-9]{6,14}$/;
const NANP_RE = /^\+1([2-9][0-9]{2})([2-9][0-9]{2})([0-9]{4})$/;

const PREMIUM_OR_SPECIAL_NPA = new Set(['800', '833', '844', '855', '866', '877', '888', '900', '976', '500', '530', '533', '544', '566', '577', '588']);
const FRAUD_PRONE_NPA = new Set([
  '284', '340', '473', '649', '664', '670', '671', '684', '721', '758', '767', '784', '809', '829', '849', '868', '869', '876',
]);

/** `+1` numbers only from the same NANP rules; `extraPrefixes` lists other countries the operator has opened. */
export function decideOutboundDestination(e164: string, extraPrefixes: readonly string[] = []): DestinationDecision {
  if (!E164_RE.test(e164)) return { allowed: false, reason: 'malformed' };

  const nanp = NANP_RE.exec(e164);
  if (nanp) {
    const [, npa, nxx] = nanp;
    if (PREMIUM_OR_SPECIAL_NPA.has(npa!) || /^[2-9]11$/.test(nxx!)) {
      return { allowed: false, reason: 'premium_or_special' };
    }
    if (FRAUD_PRONE_NPA.has(npa!)) return { allowed: false, reason: 'country_not_allowed' };
    return { allowed: true };
  }

  const opened = extraPrefixes.some((p) => p.length > 1 && e164.startsWith(p));
  return opened ? { allowed: true } : { allowed: false, reason: 'country_not_allowed' };
}

/** Parses `PSTN_EXTRA_ALLOWED_PREFIXES` ("+962,+44"): only well-formed country prefixes survive. */
export function parseExtraPrefixes(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\+[1-9][0-9]{0,3}$/.test(s));
}
