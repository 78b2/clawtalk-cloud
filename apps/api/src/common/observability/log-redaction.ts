import { inspect } from 'node:util';
import { ConsoleLogger, type LogLevel } from '@nestjs/common';

/**
 * Log redaction (spec 39, Sprint 12 task 5). Applied to every line the API prints, so a bearer token, a password field,
 * a message body or a phone number cannot reach stdout or stderr, whichever logger call produced it.
 */

const BEARER_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;

/** Field names whose value is a credential. Matched as a whole word, in JSON or in key=value / key: value text. */
const SECRET_KEYS =
  'password|passwordHash|password_hash|secret|secretKey|secret_key|clientSecret|client_secret|token|accessToken|access_token|refreshToken|refresh_token|apiKey|api_key|authorization|cookie';
/** Field names whose value is the content of a message. */
const BODY_KEYS = 'body|messageBody|message_body';

const QUOTED = `"(?:[^"\\\\]|\\\\.)*"|'[^']*'`;
const SECRET_FIELD_RE = new RegExp(`(["']?)\\b(${SECRET_KEYS})\\1(\\s*[:=]\\s*)(${QUOTED}|[^\\s,&}\\]"']+)`, 'gi');
/** A body runs to the end of the line when it is not quoted, because its text can contain spaces. */
const BODY_FIELD_RE = new RegExp(`(["']?)\\b(${BODY_KEYS})\\1(\\s*[:=]\\s*)(${QUOTED}|[^\\n]*)`, 'gi');
/** E.164: a plus sign, a non-zero country digit and 6 to 14 more digits. */
const PHONE_RE = /\+[1-9][0-9]{6,14}\b/g;

function replaceField(all: string, quote: string, key: string, sep: string, value: string): string {
  // `Authorization: Bearer <token>`: the Bearer rule has already redacted the token, so keep the scheme word visible.
  if (/^bearer$/i.test(value)) return all;
  const wrap = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
  return `${quote}${key}${quote}${sep}${wrap}[REDACTED]${wrap}`;
}

/** Returns `text` with every bearer token, credential field, message body and E.164 number replaced. */
export function redactLogText(text: string): string {
  return text
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(SECRET_FIELD_RE, replaceField)
    .replace(BODY_FIELD_RE, replaceField)
    .replace(PHONE_RE, '[REDACTED_NUMBER]');
}

/**
 * The Nest console logger with redaction on every printed message and error stack. Objects are inspected first, so a
 * credential inside an object is redacted the same way as one in a string.
 */
export class RedactingLogger extends ConsoleLogger {
  protected override printMessages(
    messages: unknown[],
    context?: string,
    logLevel?: LogLevel,
    writeStreamType?: 'stdout' | 'stderr',
    errorStack?: unknown,
    params?: Record<string, unknown>,
  ): void {
    const safe = messages.map((m) => redactLogText(typeof m === 'string' ? m : inspect(m, { depth: 4, breakLength: Infinity })));
    const stack = errorStack === undefined ? undefined : redactLogText(typeof errorStack === 'string' ? errorStack : inspect(errorStack));
    super.printMessages(safe, context, logLevel, writeStreamType, stack, params);
  }

  /** `error()` prints the stack through this method as well, so it needs the same redaction. */
  protected override printStackTrace(stack: string): void {
    super.printStackTrace(redactLogText(stack));
  }
}
