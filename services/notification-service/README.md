# notification-service

**Notifications (simulated)**: consumes business events and logs the email/SMS that would be sent.

## Responsibility
- Stateless, no database, no public API (not routed by Traefik).
- Duplicate events are filtered with a bounded in-memory set of `eventId`; a duplicate after a restart may produce a second log line (accepted, documented).

## Events
Consumes all business events. Publishes nothing.

## Current status — iteration 3
- Queue `notification.events`, bound to the 11 business events; one JSON log line per message
  (`notification: true`, `channel`, `recipientRole`, `orderId`, `eventType`, `correlationId`).
- Never fails a message (a notification is not worth a DLQ entry).
- `GET /health/live` · `/health/ready` (broker connected).

```bash
docker compose logs -f notification-service | grep '"notification":true'
```

## Checks
```bash
(cd ../../libs/common && npm ci && npm run build)   # once, and after each change of the library
npm ci && npm run typecheck
```
