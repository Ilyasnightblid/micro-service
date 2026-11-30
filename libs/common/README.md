# libs/common (`@shop/common`)

Code shared by the Node.js services, so that the conventions of the root `CLAUDE.md` are written once.
It is a library, not a service: each service still builds, deploys and scales on its own.

| Module | Content |
|---|---|
| `@shop/common/http` | `createApp(service, readinessChecks)`: Fastify with JSON logs + `correlationId`, `X-Correlation-Id` reused or generated and echoed, `X-Instance`, contract error body, role check from `config.roles`, `/health/live`, `/health/ready`; `onShutdown`; shared JSON schemas |
| `@shop/common/errors` | `AppError`, `errorBody`, `isUniqueViolation` |
| `@shop/common/auth` | `Caller`, `Role`, `requireRole`. **Temporary** `DEV_AUTH` header identity, replaced by JWT validation in iteration 4 |
| `@shop/common/db` | `createPool` (PG* variables, pool of 10), `migrate` (node-pg-migrate, advisory lock), `inTransaction`, `markProcessed` / `wasProcessed` (dedup by `eventId`), `databaseIsReachable` |
| `@shop/common/events` | `Envelope`, `routingKey`, `parseEnvelope`, `addToOutbox` (event written in the caller's transaction) |
| `@shop/common/broker` | `connectBroker` (exits on connection loss so Docker restarts the service), `declareQueue` (queue + `.retry` 5 s + `.dlq`) |
| `@shop/common/relay` | `startOutboxRelay`: publishes unsent outbox rows (persistent, publisher confirms, `FOR UPDATE SKIP LOCKED`) |
| `@shop/common/consumer` | `consume`: manual ack after the handler, retry queue, DLQ after 3 attempts, `RetryLaterError` (retry without limit) |

The library owns the runtime dependencies (`fastify`, `pg`, `node-pg-migrate`, `amqplib`): services import their
types from here, so there is one copy of each. Services depend on it with `"@shop/common": "file:../../libs/common"`;
the shared `Dockerfile` builds it first and copies it to `/libs/common` in every image.

## Checks
```bash
npm ci && npm run build && npm test     # build is needed before type-checking a service
```
