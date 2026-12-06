/** Longer input is refused before any parsing: no legitimate phone number is this long. */
const MAX_INPUT_LENGTH = 40;
/** The characters people type between digits. Anything else (letters, `x` extensions, `;`) is refused. */
const ALLOWED_RE = /^[+0-9 ().-]+$/;
/** E.164: a country code starting 1-9, 8 to 15 digits in total. */
const E164_DIGITS_RE = /^[1-9][0-9]{7,14}$/;

/**
 * Normalizes a phone number typed in a contact list to E.164 (`+` and digits), or returns `null`.
 * - `+` or `00` in front is the international prefix. Without one, the digits must already start with a country code.
 *   No default country is assumed, so a national number such as `0412 345 678` is refused rather than guessed.
 * - Spaces, dots, dashes and brackets are ignored.
 */
export function normalizePhone(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_INPUT_LENGTH) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !ALLOWED_RE.test(trimmed)) return null;

  let digits = trimmed.replace(/[ ().-]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);

  if (!E164_DIGITS_RE.test(digits)) return null;
  return `+${digits}`;
}
