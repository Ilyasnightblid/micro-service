# @shop/common

Code shared by the Node.js services, referenced as `"@shop/common": "file:../../libs/common"`.
The shared `Dockerfile` builds it before the service and keeps it at `/app/libs/common` in the image.

| Module | Content |
|---|---|
| `auth.ts` | `registerAuth` (Keycloak JWT: RS256 with cached JWKS, issuer, audience, expiry; public routes), `requireRole`, `getAuthUser` |
| `http.ts` | `serviceOptions` (JSON logs, `X-Correlation-Id`), `registerHttpBasics` (error format, 404, `/health/live`, `/health/ready`, `/metrics`) |
| `metrics.ts` | Prometheus registry, `http_request_duration_seconds`, re-exported `Counter`/`Gauge`/`Histogram` |
| `messaging.ts` | RabbitMQ topology (exchange, queue, retry queue, DLQ), outbox relay (publisher confirms, `FOR UPDATE SKIP LOCKED`), consumer (dedup, ack after commit, 3 attempts then DLQ), `buildEvent`, `writeOutbox` |

Services must create their metrics with the classes re-exported here (one registry per process) and must not
depend on `prom-client` or `amqplib` themselves. A lost or unreachable broker does not stop the
process: the connection is retried in the background (1 s doubling up to 10 s), events wait in the outbox, and the
consumer resumes after the reconnection; `amqp_connected` (0/1) exposes the state.

```bash
npm install && npm run build && npm test   # build before installing a service
```
