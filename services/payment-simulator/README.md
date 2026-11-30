# payment-simulator

Simulated external payment provider, called only by payment-service on the backend network. **Not a business
service** (no database; results kept in memory, lost on restart). Contract: `api/openapi/payment-simulator.yaml`.

| Endpoint | Purpose |
|---|---|
| `POST /charges` · `POST /refunds` | `Idempotency-Key` required; 200 SUCCEEDED, 402 DECLINED (charges), 503 UNAVAILABLE |
| `GET /health` | running, with the current failure settings |

A repeated key returns the first final result (a 503 is not stored, so the client can retry).

Failure injection (variables in `.env`, then `docker compose up -d payment-simulator`):

| Variable | Default | Effect |
|---|---|---|
| `FAILURE_RATE` | 0 | share of requests answered 503 |
| `DECLINE_RATE` | 0 | share of charges answered 402 |
| `LATENCY_MS` | 50 | added delay (above 5000 the payment-service times out) |
| `OUTAGE` | false | every request answers 503 |

## Checks
```bash
(cd ../../libs/common && npm ci && npm run build)
npm ci && npm run typecheck
```
