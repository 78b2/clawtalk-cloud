import { isIP } from 'node:net';
import { z } from 'zod';

/** True when `value` parses to a URL with a real (non-opaque) origin, i.e. `new URL(value).origin !== 'null'`. */
function hasRealOrigin(value: string): boolean {
  try {
    return new URL(value).origin !== 'null';
  } catch {
    return false;
  }
}

/** RFC 1123 hostname: dot-separated labels, no scheme, port or whitespace. */
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const TURN_URL_RE = /^turns?:\S+$/;

/** True when `value` contains no CR or LF (an ESL frame ends at a newline). */
export function isSingleLine(value: string): boolean {
  return !/[\r\n]/.test(value);
}

/** One FreeSWITCH ESL endpoint from `FS_ESL_NODES` (spec 21 §5). */
export interface EslNode {
  readonly host: string;
  readonly port: number;
}

/**
 * Parses `FS_ESL_NODES`: comma-separated `host:port` (hostname or IPv4, port 1-65535, no spaces, no
 * duplicates). Empty means "bridge disabled" and yields `[]`. Returns `undefined` when the value is invalid.
 */
export function parseEslNodes(value: string): EslNode[] | undefined {
  if (value === '') return [];
  const nodes: EslNode[] = [];
  const seen = new Set<string>();
  for (const entry of value.split(',')) {
    const m = /^([^:\s]+):(\d{1,5})$/.exec(entry);
    if (!m) return undefined;
    const host = m[1]!;
    const port = Number(m[2]);
    if (!HOSTNAME_RE.test(host) || port < 1 || port > 65535) return undefined;
    const key = `${host.toLowerCase()}:${port}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    nodes.push({ host, port });
  }
  return nodes;
}

const ttlSeconds = (error: string) =>
  z.coerce.number({ error }).int({ error }).min(60, { error }).max(86400, { error });

/**
 * Runtime environment for the API (spec 19 §6). Unknown keys are ignored (stripped).
 *
 * Error messages are fixed strings: they never echo the input, so a bad secret or a
 * credential-bearing URL can't leak into logs. Report failures with {@link envErrorKeys}.
 */
export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production'], { error: 'must be development, test or production' }),
    PORT: z.coerce
      .number({ error: 'must be an integer between 1 and 65535' })
      .int({ error: 'must be an integer between 1 and 65535' })
      .min(1, { error: 'must be an integer between 1 and 65535' })
      .max(65535, { error: 'must be an integer between 1 and 65535' })
      .default(4000),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// or postgresql:// URL' }),
    JWT_SECRET: z.string({ error: 'is required' }).min(32, { error: 'must be at least 32 characters' }),
    JWT_ISSUER: z.string({ error: 'is required' }).min(1, { error: 'must not be empty' }),
    JWT_AUDIENCE: z.string({ error: 'is required' }).min(1, { error: 'must not be empty' }),
    // Credentialed CORS trusts this origin, so it must be a real http(s) origin (never opaque `null`).
    WEB_ORIGIN: z
      .url({ protocol: /^https?$/, error: 'must be an http:// or https:// URL' })
      .refine(hasRealOrigin, { error: 'must have a real origin' }),

    // --- Sprint 2 telephony (spec 20 §5, D6, D7) ---
    KAMAILIO_AUTH_SECRET: z.string({ error: 'is required' }).min(32, { error: 'must be at least 32 characters' }),
    TURN_AUTH_SECRET: z.string({ error: 'is required' }).min(32, { error: 'must be at least 32 characters' }),
    SIP_DOMAIN: z.string({ error: 'is required' }).regex(HOSTNAME_RE, { error: 'must be a hostname' }),
    SIP_WSS_URL: z.url({ protocol: /^wss$/, error: 'must be a wss:// URL' }),
    // Comma-separated; every entry must be a turn: or turns: URI (no empty entries).
    TURN_URLS: z
      .string({ error: 'is required' })
      .refine((v) => v.split(',').every((u) => TURN_URL_RE.test(u)), { error: 'every entry must start with turn: or turns:' })
      .transform((v) => v.split(',')),
    SIP_CREDENTIAL_TTL_SECONDS: ttlSeconds('must be an integer from 60 to 86400'),
    REDIS_URL: z.url({ protocol: /^rediss?$/, error: 'must be a redis:// or rediss:// URL' }),
    // Kept as the literal string: `'1'`, `'TRUE'`, `''` are rejected rather than coerced.
    DEV_CREDENTIALS_ENABLED: z.enum(['true', 'false'], { error: 'must be true or false' }).default('false'),

    // --- Sprint 3 (spec 21 §5) ---
    // D5 (revised after spike S7): coturn checks the username timestamp only on Allocate, so a long TURN TTL buys
    // nothing for live calls and only lets a leaked/logged-out credential allocate for longer. Same as the SIP TTL.
    TURN_CREDENTIAL_TTL_SECONDS: ttlSeconds('must be an integer from 60 to 86400').default(3600),
    // Comma-separated host:port. Empty = ESL bridge disabled (WARN at boot); not allowed in production.
    FS_ESL_NODES: z
      .string({ error: 'must be a comma-separated host:port list' })
      .default('')
      .transform((v, ctx) => {
        const nodes = parseEslNodes(v.trim());
        if (nodes === undefined) {
          ctx.addIssue({ code: 'custom', message: 'must be a comma-separated host:port list' });
          return z.NEVER;
        }
        return nodes;
      }),
    // Existing secret (FreeSWITCH event socket). Required, >= 32 characters, whenever FS_ESL_NODES is non-empty.
    // L9: no CR/LF, which would end the `auth` frame and inject a second ESL command.
    FS_ESL_PASSWORD: z
      .string({ error: 'must be at least 32 characters' })
      .min(32, { error: 'must be at least 32 characters' })
      .refine(isSingleLine, { error: 'must not contain CR or LF' })
      .optional(),
    // Literal 'true'/'false' like DEV_CREDENTIALS_ENABLED. 'false' only for plain-http local dev (spike S6).
    AUTH_COOKIE_SECURE: z.enum(['true', 'false'], { error: 'must be true or false' }).default('true'),
    // Number of reverse-proxy hops whose X-Forwarded-For is trusted for the client IP (rate limits).
    TRUST_PROXY_HOPS: z.coerce
      .number({ error: 'must be an integer from 0 to 3' })
      .int({ error: 'must be an integer from 0 to 3' })
      .min(0, { error: 'must be an integer from 0 to 3' })
      .max(3, { error: 'must be an integer from 0 to 3' })
      .default(0),

    // --- Sprint 5 (Outbound ESL :8040 + Garage S3 + Recordings) ---
    // Unauthenticated protocol: bound to loopback and IP allow-listed unless explicitly opened to the FreeSWITCH nodes.
    OUTBOUND_ESL_HOST: z.string().min(1).default('127.0.0.1'),
    OUTBOUND_ESL_ALLOWED_IPS: z
      .string({ error: 'must be a comma-separated IP list' })
      .default('127.0.0.1')
      .refine((v) => v.split(',').every((ip) => isIP(ip) !== 0), { error: 'must be a comma-separated IP list' })
      .transform((v) => v.split(',')),
    OUTBOUND_ESL_PORT: z.coerce
      .number({ error: 'must be an integer between 0 and 65535' })
      .int({ error: 'must be an integer between 0 and 65535' })
      .min(0, { error: 'must be an integer between 0 and 65535' })
      .max(65535, { error: 'must be an integer between 0 and 65535' })
      .default(8040),
    GARAGE_ENDPOINT: z.url({ protocol: /^https?$/, error: 'must be an http:// or https:// URL' }).default('http://127.0.0.1:3900'),
    GARAGE_REGION: z.string().min(1).default('garage'),
    GARAGE_DEFAULT_ACCESS_KEY: z.string().default(''),
    GARAGE_DEFAULT_SECRET_KEY: z.string().default(''),
    GARAGE_DEFAULT_BUCKET: z.string().min(1).default('azidtalk-recordings'),
    // Dev only (`docker exec`). Production mounts the recordings volume and sets FS_RECORDINGS_DIR.
    FS_CONTAINER_NAME: z.string().regex(/^[A-Za-z0-9_.-]{0,80}$/, { error: 'must be a container name' }).default(''),
    FS_RECORDINGS_DIR: z.string().default(''),

    // --- Sprint 12 (spec 39): the Prometheus listener. Off unless METRICS_PORT is set. No authentication, so it binds
    // to loopback unless METRICS_HOST names the container network interface.
    METRICS_PORT: z.preprocess(
      (v) => (v === undefined || v === '' ? undefined : v),
      z
        .coerce.number({ error: 'must be an integer between 1 and 65535' })
        .int({ error: 'must be an integer between 1 and 65535' })
        .min(1, { error: 'must be an integer between 1 and 65535' })
        .max(65535, { error: 'must be an integer between 1 and 65535' })
        .optional(),
    ),
    METRICS_HOST: z
      .string()
      .min(1)
      .refine((v) => isIP(v) !== 0 || HOSTNAME_RE.test(v), { error: 'must be an IP address or a hostname' })
      .default('127.0.0.1'),
  })
  .superRefine((env, ctx) => {
    // Plain http in production would let a network attacker act as the trusted, credentialed origin.
    // URL.canParse guards the case where WEB_ORIGIN already failed (superRefine can still run): never throw here.
    if (env.NODE_ENV === 'production' && (!URL.canParse(env.WEB_ORIGIN) || new URL(env.WEB_ORIGIN).protocol !== 'https:')) {
      ctx.addIssue({ code: 'custom', path: ['WEB_ORIGIN'], message: 'must be an https:// URL in production' });
    }
    // D6: the dev credential issuer can never be switched on in production (second gate: app.module import).
    if (env.NODE_ENV === 'production' && env.DEV_CREDENTIALS_ENABLED === 'true') {
      ctx.addIssue({ code: 'custom', path: ['DEV_CREDENTIALS_ENABLED'], message: 'must be false in production' });
    }
    // Spec 21 §5: production must run the ESL bridge, and must send the refresh cookie with `Secure`.
    if (env.NODE_ENV === 'production' && Array.isArray(env.FS_ESL_NODES) && env.FS_ESL_NODES.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['FS_ESL_NODES'], message: 'must not be empty in production' });
    }
    if (env.NODE_ENV === 'production' && env.AUTH_COOKIE_SECURE === 'false') {
      ctx.addIssue({ code: 'custom', path: ['AUTH_COOKIE_SECURE'], message: 'must be true in production' });
    }
    if (env.NODE_ENV === 'production' && (env.FS_CONTAINER_NAME !== '' || env.FS_RECORDINGS_DIR === '')) {
      ctx.addIssue({ code: 'custom', path: ['FS_RECORDINGS_DIR'], message: 'must be a mounted directory in production' });
    }
    if (Array.isArray(env.FS_ESL_NODES) && env.FS_ESL_NODES.length > 0 && env.FS_ESL_PASSWORD === undefined) {
      ctx.addIssue({ code: 'custom', path: ['FS_ESL_PASSWORD'], message: 'is required when FS_ESL_NODES is set' });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Thrown when the environment is invalid. The message names keys only, never values. */
export class EnvValidationError extends Error {
  constructor(readonly keys: readonly string[]) {
    super(`Invalid environment configuration. Fix these keys: ${keys.join(', ')}`);
    this.name = 'EnvValidationError';
  }
}

export function envErrorKeys(error: z.ZodError): string[] {
  return [...new Set(error.issues.map((i) => String(i.path[0] ?? '(root)')))];
}

/** Parses the raw environment, or throws {@link EnvValidationError}. Used by `ConfigModule.forRoot` and `main.ts`. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const res = envSchema.safeParse(raw);
  if (!res.success) throw new EnvValidationError(envErrorKeys(res.error));
  return res.data;
}
