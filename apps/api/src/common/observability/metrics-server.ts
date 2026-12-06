import http from 'node:http';
import { METRICS_CONTENT_TYPE, type MetricsRegistry } from './metrics.js';

export interface MetricsEndpoint {
  /** The port actually bound (useful when 0 was requested). */
  readonly port: number;
  close(): Promise<void>;
}

export interface MetricsEndpointOptions {
  readonly host: string;
  readonly port: number;
}

/**
 * A listener that serves `GET /metrics` and nothing else (spec 39). It has no authentication on purpose: it is meant for
 * the container network, and it runs only when `METRICS_PORT` is set. It is never mounted on the public API port.
 */
export function startMetricsServer(registry: MetricsRegistry, opts: MetricsEndpointOptions): Promise<MetricsEndpoint> {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/metrics') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('not found');
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    registry
      .render()
      .then((body) => {
        res.writeHead(200, { 'content-type': METRICS_CONTENT_TYPE, 'cache-control': 'no-store' });
        res.end(body);
      })
      .catch(() => {
        res.writeHead(500, { 'cache-control': 'no-store' });
        res.end();
      });
  });

  return new Promise<MetricsEndpoint>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.off('error', reject);
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : opts.port;
      resolve({
        port,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
            server.closeAllConnections();
          }),
      });
    });
  });
}
