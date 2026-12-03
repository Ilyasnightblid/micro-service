/**
 * Prometheus metrics shared by every service (ADR-07).
 *
 * registerMetrics() exposes GET /metrics (Prometheus text format, scraped every 15 s, not routed by Traefik)
 * and records the duration of every HTTP request by method, route pattern and status code.
 * Services create their business metrics with the Counter, Gauge and Histogram classes re-exported here,
 * so that every metric lands in the same registry (the one served on /metrics).
 */

import { collectDefaultMetrics, register, Histogram } from 'prom-client';
import type { FastifyInstance } from 'fastify';

export { Counter, Gauge, Histogram } from 'prom-client';

/** Latency buckets (seconds) around the targets of section 1.4: 200 ms, 300 ms, 500 ms, 1 s, 2 s. */
const HTTP_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2, 5];

/** Paths left out of the latency histogram (probes and scraping, called every few seconds). */
const UNTIMED_PREFIXES = ['/health/', '/metrics'];

let httpDuration: Histogram<'method' | 'route' | 'status_code'> | undefined;

/**
 * Register /metrics and the HTTP latency histogram on a Fastify instance.
 * `service` is added as a label to every metric of the process.
 */
export function registerMetrics(app: FastifyInstance, service: string): void {
  if (!httpDuration) {
    register.setDefaultLabels({ service });
    collectDefaultMetrics();
    httpDuration = new Histogram({
      name: 'http_request_duration_seconds',
      help: 'Duration of HTTP requests by method, route pattern and status code',
      labelNames: ['method', 'route', 'status_code'],
      buckets: HTTP_BUCKETS,
    });
  }
  const histogram = httpDuration;

  app.addHook('onResponse', async (req, reply) => {
    if (UNTIMED_PREFIXES.some((p) => req.url.startsWith(p))) return;
    histogram.observe(
      {
        method: req.method,
        // Route pattern (e.g. /api/v1/orders/:orderId) keeps the label set small; unknown paths share one label.
        route: req.routeOptions.url ?? 'unmatched',
        status_code: String(reply.statusCode),
      },
      reply.elapsedTime / 1000,
    );
  });

  app.get('/metrics', { logLevel: 'silent' }, async (_req, reply) => {
    reply.header('content-type', register.contentType);
    return register.metrics();
  });
}
