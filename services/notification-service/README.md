# notification-service

**Notifications (simulated)**: consumes the customer-facing events and logs the e-mail/SMS that would be sent.
Contract: `api/openapi/notification.yaml`.

## Responsibility
- Stateless, no database, no public API (not routed by Traefik).
- One JSON log line per alert: `notification`, `channel`, `recipientRole`, `orderId`, `eventType`, `correlationId`.
- Duplicate events are filtered with a bounded in-memory set of 10,000 `eventId`s; a duplicate after a restart may
  produce a second alert (accepted).

## Endpoints
`GET /health/live`, `GET /health/ready` (broker connected), `GET /metrics`.

## Events
Consumes the 11 business events (queue `notification.events`). Publishes nothing.

## Metrics
`notifications_sent_total{type,channel}`, plus the shared HTTP and messaging metrics.

## Run
```bash
npm install && npx tsc --noEmit && npm test
docker compose logs -f notification-service | grep '"notification":true'
```
