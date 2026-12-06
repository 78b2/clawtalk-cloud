import type { ClickHouseCdrRow } from './outbox-row.js';
import type { CdrSink } from './outbox-relay.js';

/** Database and table of the analytics store (spec 08, ClickHouse 26.3). */
export const ANALYTICS_DATABASE = 'azidtalk_analytics';
export const CDRS_TABLE = `${ANALYTICS_DATABASE}.cdrs`;

export const CREATE_ANALYTICS_DATABASE_SQL = `CREATE DATABASE IF NOT EXISTS ${ANALYTICS_DATABASE}`;

/**
 * One row per CDR leg. ReplacingMergeTree keyed on the CDR (tenant first, then time, then cdr_id), so a re-delivered
 * row collapses into one on merge, and FINAL collapses it at read time. `ingest_seq` is the version: the newest wins.
 */
export const CREATE_CDRS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${CDRS_TABLE} (
  tenant_id UUID,
  cdr_id UUID,
  call_id UUID,
  leg_uuid UUID,
  leg LowCardinality(String),
  fs_node String,
  sip_user Nullable(String),
  user_id Nullable(UUID),
  caller_number Nullable(String),
  destination_number Nullable(String),
  started_at DateTime64(3, 'UTC'),
  answered_at Nullable(DateTime64(3, 'UTC')),
  ended_at DateTime64(3, 'UTC'),
  billsec UInt32,
  hangup_cause LowCardinality(String),
  disposition LowCardinality(String),
  ingest_seq UInt64
) ENGINE = ReplacingMergeTree(ingest_seq)
PARTITION BY toYYYYMM(started_at)
ORDER BY (tenant_id, started_at, cdr_id)
TTL started_at + INTERVAL 24 MONTH
SETTINGS index_granularity = 8192`;

export interface ClickHouseConfig {
  readonly url: string;
  readonly user: string;
  readonly password: string;
}

export class ClickHouseError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'ClickHouseError';
  }
}

/** Names keys only, never values (same rule as the env validation). */
export class OutboxConfigError extends Error {
  constructor(readonly keys: readonly string[]) {
    super(`Invalid analytics configuration. Fix these keys: ${keys.join(', ')}`);
    this.name = 'OutboxConfigError';
  }
}

const REQUEST_TIMEOUT_MS = 10_000;
const QUERY_MAX_EXECUTION_SECONDS = 10;

/** The part of `fetch` the client uses. The global `fetch` satisfies it; tests pass a fake. */
export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface ClickHouseClientOptions {
  readonly config: ClickHouseConfig;
  readonly fetchImpl?: FetchLike;
}

/**
 * Minimal ClickHouse HTTP client on the global fetch (no dependency).
 * - Credentials travel in headers, never in the URL.
 * - Queries are sent as a fixed SQL text, and every value goes through a typed URL parameter (`{name:Type}` in the SQL,
 *   `param_name` in the URL). Nothing is concatenated into the SQL.
 * - Queries run with `readonly=1` and a 10 s execution cap.
 */
export class ClickHouseClient {
  private readonly config: ClickHouseConfig;
  private readonly fetchImpl: FetchLike;
  private schemaReady: Promise<void> | null = null;

  constructor(opts: ClickHouseClientOptions) {
    this.config = opts.config;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Runs the DDL once per process. A failure is not cached, so the next call tries again. */
  ensureSchema(): Promise<void> {
    this.schemaReady ??= (async () => {
      await this.command(CREATE_ANALYTICS_DATABASE_SQL);
      await this.command(CREATE_CDRS_TABLE_SQL);
    })().catch((err: unknown) => {
      this.schemaReady = null;
      throw err;
    });
    return this.schemaReady;
  }

  /** A statement with no result (DDL, TRUNCATE, OPTIMIZE). */
  async command(sql: string): Promise<void> {
    await this.post({}, sql);
  }

  /** Appends rows with `INSERT ... FORMAT JSONEachRow`. `table` must be one of this module's constants. */
  async insertJsonEachRow(table: string, rows: readonly object[]): Promise<void> {
    if (rows.length === 0) return;
    const body = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    await this.post({ query: `INSERT INTO ${table} FORMAT JSONEachRow` }, body);
  }

  /** Runs a read-only query. `sql` must end with `FORMAT JSONEachRow`. `params` are bound server-side. */
  async queryJsonEachRow<T>(sql: string, params: Readonly<Record<string, string>>, parse: (row: unknown) => T): Promise<T[]> {
    const query: Record<string, string> = {
      readonly: '1',
      max_execution_time: String(QUERY_MAX_EXECUTION_SECONDS),
    };
    for (const [name, value] of Object.entries(params)) query[`param_${name}`] = value;
    const text = await this.post(query, sql);
    return text
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => parse(JSON.parse(line) as unknown));
  }

  private async post(query: Record<string, string>, body: string): Promise<string> {
    const url = new URL('/', this.config.url);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'X-ClickHouse-User': this.config.user,
          'X-ClickHouse-Key': this.config.password,
          'Content-Type': 'text/plain; charset=utf-8',
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.name : 'error';
      throw new ClickHouseError(`ClickHouse unreachable (${reason})`, null);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new ClickHouseError(`ClickHouse HTTP ${res.status}: ${text.slice(0, 200)}`, res.status);
    }
    return text;
  }
}

/** Writes outbox rows into `azidtalk_analytics.cdrs`. Creates the schema on first use. */
export class ClickHouseCdrSink implements CdrSink {
  constructor(private readonly client: ClickHouseClient) {}

  async insert(rows: readonly ClickHouseCdrRow[]): Promise<void> {
    await this.client.ensureSchema();
    await this.client.insertJsonEachRow(CDRS_TABLE, rows);
  }
}

export interface OutboxSettings {
  readonly clickhouse: ClickHouseConfig | null;
  readonly relayEnabled: boolean;
}

/**
 * Reads the analytics settings. CLICKHOUSE_URL unset means analytics are off: the relay does not start and the report
 * endpoints answer 503. A URL with a missing user or password is refused at boot.
 */
export function readOutboxConfig(env: Readonly<Record<string, string | undefined>>): OutboxSettings {
  const url = (env.CLICKHOUSE_URL ?? '').trim();
  const flag = env.OUTBOX_RELAY_ENABLED ?? 'true';
  if (flag !== 'true' && flag !== 'false') throw new OutboxConfigError(['OUTBOX_RELAY_ENABLED']);
  if (url === '') return { clickhouse: null, relayEnabled: false };

  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new OutboxConfigError(['CLICKHOUSE_URL']);
  const user = env.CLICKHOUSE_USER ?? '';
  const password = env.CLICKHOUSE_PASSWORD ?? '';
  const missing = [
    ...(user === '' ? ['CLICKHOUSE_USER'] : []),
    ...(password === '' ? ['CLICKHOUSE_PASSWORD'] : []),
  ];
  if (missing.length > 0) throw new OutboxConfigError(missing);
  return { clickhouse: { url, user, password }, relayEnabled: flag === 'true' };
}
