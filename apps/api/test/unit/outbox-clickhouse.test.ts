// Sprint 7 task 7.8: ClickHouse HTTP client, schema bootstrap, and outbox configuration (U). No server: fetch is faked.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CDRS_TABLE,
  ClickHouseClient,
  ClickHouseError,
  OutboxConfigError,
  readOutboxConfig,
  type ClickHouseConfig,
  type FetchLike,
} from '../../src/modules/outbox/clickhouse.js';

const CONFIG: ClickHouseConfig = { url: 'http://127.0.0.1:8123', user: 'azid', password: 'unit-only-clickhouse-secret' };

interface Captured {
  url: URL;
  init: RequestInit;
}

function fakeFetch(respond: () => Response): { fetchImpl: FetchLike; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push({ url: new URL(String(input)), init: init ?? {} });
    return respond();
  };
  return { fetchImpl, calls };
}

/** The request body as text (the fake only ever sends strings). */
const bodyText = (c: Captured): string => (typeof c.init.body === 'string' ? c.init.body : '');

const ok = (body = '') => new Response(body, { status: 200 });

describe('7.8 ClickHouse client (D22)', () => {
  it('binds the tenant as a typed URL parameter: the SQL text is sent untouched and never contains the tenant id', async () => {
    const tenant = randomUUID();
    const sql = `SELECT count() AS n FROM azidtalk_analytics.cdrs FINAL WHERE tenant_id = {tenant_id:UUID} FORMAT JSONEachRow`;
    const { fetchImpl, calls } = fakeFetch(() => ok('{"n":"3"}\n'));
    const client = new ClickHouseClient({ config: CONFIG, fetchImpl });

    const rows = await client.queryJsonEachRow(sql, { tenant_id: tenant }, (r) => r as { n: string });

    expect(rows).toEqual([{ n: '3' }]);
    expect(calls).toHaveLength(1);
    expect(bodyText(calls[0]!)).toBe(sql);
    expect(bodyText(calls[0]!)).not.toContain(tenant);
    expect(calls[0]!.url.searchParams.get('param_tenant_id')).toBe(tenant);
    expect(calls[0]!.url.searchParams.get('readonly')).toBe('1');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['X-ClickHouse-User']).toBe('azid');
    expect(headers['X-ClickHouse-Key']).toBe(CONFIG.password);
  });

  it('a non-2xx answer throws ClickHouseError with the status, and the message never carries the password', async () => {
    const { fetchImpl } = fakeFetch(() => new Response('Code: 62. DB::Exception: syntax error', { status: 500 }));
    const client = new ClickHouseClient({ config: CONFIG, fetchImpl });

    const err = await client.queryJsonEachRow('SELECT 1 FORMAT JSONEachRow', {}, (r) => r).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).status).toBe(500);
    expect((err as Error).message).not.toContain(CONFIG.password);
  });

  it('inserts JSONEachRow, one object per line, into the named table', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ok());
    const client = new ClickHouseClient({ config: CONFIG, fetchImpl });

    await client.insertJsonEachRow(CDRS_TABLE, [{ a: 1 }, { a: 2 }]);

    expect(calls[0]!.url.searchParams.get('query')).toBe(`INSERT INTO ${CDRS_TABLE} FORMAT JSONEachRow`);
    expect(bodyText(calls[0]!)).toBe('{"a":1}\n{"a":2}\n');
  });

  it('bootstraps the analytics schema once, with IF NOT EXISTS and the tenant as the first sort key', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ok());
    const client = new ClickHouseClient({ config: CONFIG, fetchImpl });

    await client.ensureSchema();
    await client.ensureSchema();

    const sqls = calls.map((c) => bodyText(c));
    expect(sqls).toHaveLength(2);
    expect(sqls[0]).toBe('CREATE DATABASE IF NOT EXISTS azidtalk_analytics');
    expect(sqls[1]).toContain('CREATE TABLE IF NOT EXISTS azidtalk_analytics.cdrs');
    expect(sqls[1]).toContain('ENGINE = ReplacingMergeTree(ingest_seq)');
    expect(sqls[1]).toMatch(/ORDER BY \(tenant_id, started_at, cdr_id\)/);
  });

  it('a failed bootstrap is retried on the next call instead of being cached', async () => {
    let first = true;
    const { fetchImpl, calls } = fakeFetch(() => {
      if (first) {
        first = false;
        return new Response('down', { status: 503 });
      }
      return ok();
    });
    const client = new ClickHouseClient({ config: CONFIG, fetchImpl });

    await expect(client.ensureSchema()).rejects.toBeInstanceOf(ClickHouseError);
    await client.ensureSchema();
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe('7.8 outbox configuration', () => {
  it('no CLICKHOUSE_URL means analytics are off (the relay does not start, reports answer 503), with no error', () => {
    expect(readOutboxConfig({})).toEqual({ clickhouse: null, relayEnabled: false });
  });

  it('a full configuration is accepted and the relay is on by default', () => {
    const env = { CLICKHOUSE_URL: 'http://127.0.0.1:8123', CLICKHOUSE_USER: 'azid', CLICKHOUSE_PASSWORD: 'x' };
    expect(readOutboxConfig(env)).toEqual({
      clickhouse: { url: 'http://127.0.0.1:8123', user: 'azid', password: 'x' },
      relayEnabled: true,
    });
    expect(readOutboxConfig({ ...env, OUTBOX_RELAY_ENABLED: 'false' }).relayEnabled).toBe(false);
  });

  it('a URL without a password, or a bad URL or flag, fails and names only the keys, never the values', () => {
    const secret = 'do-not-echo-this-value';
    const missingPassword = (() => {
      try {
        readOutboxConfig({ CLICKHOUSE_URL: 'http://127.0.0.1:8123', CLICKHOUSE_USER: 'azid' });
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(missingPassword).toBeInstanceOf(OutboxConfigError);
    expect((missingPassword as OutboxConfigError).keys).toEqual(['CLICKHOUSE_PASSWORD']);

    expect(() => readOutboxConfig({ CLICKHOUSE_URL: `ftp://${secret}`, CLICKHOUSE_USER: 'a', CLICKHOUSE_PASSWORD: 'b' })).toThrow(
      /CLICKHOUSE_URL/,
    );
    expect(() => readOutboxConfig({ CLICKHOUSE_URL: 'http://127.0.0.1:8123', CLICKHOUSE_USER: 'a', CLICKHOUSE_PASSWORD: 'b', OUTBOX_RELAY_ENABLED: secret })).toThrow(
      /OUTBOX_RELAY_ENABLED/,
    );
    try {
      readOutboxConfig({ CLICKHOUSE_URL: `ftp://${secret}`, CLICKHOUSE_USER: 'a', CLICKHOUSE_PASSWORD: 'b' });
    } catch (e) {
      expect((e as Error).message).not.toContain(secret);
    }
  });
});
