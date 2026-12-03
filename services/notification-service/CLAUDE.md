# CLAUDE.md — notification-service

Read the root `CLAUDE.md` first. Contract: `api/openapi/notification.yaml` + notification operations in `api/asyncapi.yaml`.

## Role
Stateless consumer of every customer-facing event. "Sends" an e-mail/SMS by writing one JSON log line
(`channel`, `recipientRole`, `orderId`, `eventType`, `correlationId`). No database, no public route.

## Rules
- Keep it tiny: one queue `notification.events`, one handler mapping event type → message text.
- Duplicates: bounded in-memory set of recent `eventId`s; a duplicate after a restart may log twice (accepted, documented).
- Never fail a message for a formatting problem: log and ack (a notification is never worth a DLQ entry).
- Metric `notifications_sent_total{event_type}`.

## Status
Implemented: consumer of the 11 events with in-memory dedup, one JSON alert line per event,
`notifications_sent_total` metric.
