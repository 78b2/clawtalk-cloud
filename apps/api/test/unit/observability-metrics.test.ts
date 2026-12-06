// Sprint 12 metrics: Prometheus text exposition, bounded labels, collectors that run at scrape time, and the separate
// metrics listener (GET /metrics only, no auth, bound to the port it is given).
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { METRICS_CONTENT_TYPE, MetricsRegistry } from '../../src/common/observability/metrics.js';
import { startMetricsServer, type MetricsEndpoint } from '../../src/common/observability/metrics-server.js';

function get(url: string, method = 'GET'): Promise<{ status: number; type: string | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('MetricsRegistry (Prometheus text format)', () => {
  it('renders HELP and TYPE once per metric, then one line per label set', async () => {
    const reg = new MetricsRegistry();
    const http = reg.counter('azidtalk_http_requests_total', 'HTTP answers by route and status.', ['route', 'status']);
    http.inc({ route: '/health', status: '200' });
    http.inc({ route: '/health', status: '200' }, 2);
    http.inc({ route: '/health', status: '503' });

    const text = await reg.render();
    expect(text).toContain('# HELP azidtalk_http_requests_total HTTP answers by route and status.');
    expect(text).toContain('# TYPE azidtalk_http_requests_total counter');
    expect(text).toContain('azidtalk_http_requests_total{route="/health",status="200"} 3');
    expect(text).toContain('azidtalk_http_requests_total{route="/health",status="503"} 1');
    expect(text.match(/# TYPE azidtalk_http_requests_total/g)).toHaveLength(1);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('escapes backslash, double quote and newline in label values', async () => {
    const reg = new MetricsRegistry();
    reg.counter('azidtalk_test_total', 'test', ['route']).inc({ route: 'a"b\\c\nd' });
    expect(await reg.render()).toContain('azidtalk_test_total{route="a\\"b\\\\c\\nd"} 1');
  });

  it('refuses a metric name that is not a Prometheus name, a label name that is not declared, and a negative increment', () => {
    const reg = new MetricsRegistry();
    expect(() => reg.counter('bad-name', 'x', [])).toThrow(TypeError);
    const c = reg.counter('azidtalk_ok_total', 'x', ['route']);
    expect(() => c.inc({ phone: '+1555' })).toThrow(TypeError);
    expect(() => c.inc({ route: '/x' }, -1)).toThrow(TypeError);
  });

  it('gauges are read at scrape time by their collector; a failing collector drops only its own gauge', async () => {
    const reg = new MetricsRegistry();
    reg.gauge('azidtalk_dialer_queue_depth', 'Contacts waiting in dialer queues.', async () => 7);
    reg.gauge('azidtalk_outbox_lag_seconds', 'Age of the oldest unsent outbox row.', async () => {
      throw new Error('database down');
    });

    const text = await reg.render();
    expect(text).toContain('# TYPE azidtalk_dialer_queue_depth gauge');
    expect(text).toContain('azidtalk_dialer_queue_depth 7');
    expect(text).not.toContain('azidtalk_outbox_lag_seconds 0');
    expect(text).toContain('azidtalk_metrics_collector_errors_total{collector="azidtalk_outbox_lag_seconds"} 1');
  });
});

describe('metrics listener', () => {
  let endpoint: MetricsEndpoint | undefined;

  afterEach(async () => {
    await endpoint?.close();
    endpoint = undefined;
  });

  it('serves GET /metrics as Prometheus text on its own port, refuses other methods and paths', async () => {
    const reg = new MetricsRegistry();
    reg.counter('azidtalk_call_events_total', 'Call events by type.', ['type']).inc({ type: 'call.answered' });
    endpoint = await startMetricsServer(reg, { host: '127.0.0.1', port: 0 });

    const ok = await get(`http://127.0.0.1:${endpoint.port}/metrics`);
    expect(ok.status).toBe(200);
    expect(ok.type).toBe(METRICS_CONTENT_TYPE);
    expect(ok.body).toContain('azidtalk_call_events_total{type="call.answered"} 1');

    expect((await get(`http://127.0.0.1:${endpoint.port}/metrics`, 'POST')).status).toBe(405);
    expect((await get(`http://127.0.0.1:${endpoint.port}/audit`)).status).toBe(404);
    expect((await get(`http://127.0.0.1:${endpoint.port}/`)).status).toBe(404);
  });
});
