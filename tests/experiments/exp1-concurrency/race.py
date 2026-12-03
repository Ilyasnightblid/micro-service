"""Experiment 1: concurrent transitions and repeated exchanges (docs/architecture-v2.md §6).

ROUNDS rounds (default 200), PARALLEL at a time (default 10), alternating two races:
  A. cancellation (customer) vs acceptance (staff) sent at the same instant on a PAID order;
  B. cancellation (customer) at the moment the staff marks the order ready, racing with the automatic
     assignment by the two delivery-service replicas. An order that ends ASSIGNED is then cancelled by the admin,
     which releases its courier (and keeps couriers available for the next rounds).
Every 10th round also re-sends POST /orders with the same Idempotency-Key and body (must return the same order).
Finally, already processed PaymentSucceeded and OrderReady messages are republished with the same eventId
(RabbitMQ management API) and the invariants I1-I4 are checked in SQL (invariants.sql).

Usage (repository root, on the server): python3 tests/experiments/exp1-concurrency/race.py > tests/experiments/results/exp1.txt
"""

import asyncio
import base64
import collections
import json
import os
import sys
import time
import urllib.request
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import shop  # noqa: E402

ROUNDS = int(os.environ.get("ROUNDS", 200))
PARALLEL = int(os.environ.get("PARALLEL", 10))
CUSTOMERS = [f"customer{i}" for i in range(1, 11)]
# Demo items whose category has size M (catalog migration 20261203000000_demo-catalog.sql), 1,000 units each.
VARIANTS = [f"DEMO-{m:03d}-M" for m in range(1, 401) if m % 7 < 5]
outcomes: collections.Counter = collections.Counter()
errors: list[str] = []


async def race_round(http, tokens, n: int) -> None:
    customer = CUSTOMERS[n % len(CUSTOMERS)]
    ctok, stok, atok = tokens[customer], tokens["staff1"], tokens["admin1"]
    variant = VARIANTS[n % len(VARIANTS)]
    key = str(uuid.uuid4())
    res = await shop.create_order(http, ctok, variant, key)
    if res.status_code != 201:
        errors.append(f"round {n}: create {res.status_code} {res.text[:120]}")
        return
    order_id = res.json()["orderId"]

    if n % 10 == 0:  # repeated exchange: same key, same body
        again = await shop.create_order(http, ctok, variant, key)
        same = again.status_code == 201 and again.json()["orderId"] == order_id
        outcomes["idempotent replay ok" if same else "idempotent replay FAILED"] += 1

    if await shop.wait_state(http, ctok, order_id, {"PAID", "CANCELLED"}) != "PAID":
        errors.append(f"round {n}: order {order_id} not PAID")
        return

    if n % 2 == 0:  # A: cancel vs accept
        cancel, accept = await asyncio.gather(
            http.post(f"/api/v1/orders/{order_id}/cancel", headers=shop.auth(ctok)),
            http.post(f"/api/v1/orders/{order_id}/accept", headers=shop.auth(stok)),
        )
        outcomes[f"A cancel={cancel.status_code} accept={accept.status_code}"] += 1
    else:  # B: cancel vs ready + automatic assignment
        await http.post(f"/api/v1/orders/{order_id}/accept", headers=shop.auth(stok))
        ready, cancel = await asyncio.gather(
            http.post(f"/api/v1/orders/{order_id}/ready", headers=shop.auth(stok)),
            http.post(f"/api/v1/orders/{order_id}/cancel", headers=shop.auth(ctok)),
        )
        code = cancel.json().get("error", {}).get("code", "") if cancel.status_code == 409 else ""
        outcomes[f"B ready={ready.status_code} cancel={cancel.status_code} {code}".strip()] += 1
        state = await shop.wait_state(http, ctok, order_id, {"ASSIGNED", "CANCELLED"}, timeout=10)
        if state == "ASSIGNED":
            await http.post(f"/api/v1/orders/{order_id}/cancel", headers=shop.auth(atok))
            outcomes["B ended ASSIGNED, then cancelled by the admin"] += 1


def republish_processed_events() -> int:
    """Publish again 10 PaymentSucceeded and 10 OrderReady already processed (same eventId)."""
    user, password = shop.ENV.get("RABBITMQ_USER", "shop"), shop.ENV.get("RABBITMQ_PASS", "shop_secret")
    rows = shop.psql(
        "(SELECT routing_key, payload::text FROM payment.outbox WHERE type = 'PaymentSucceeded' AND sent_at IS NOT NULL LIMIT 10)"
        " UNION ALL "
        "(SELECT routing_key, payload::text FROM orders.outbox WHERE type = 'OrderReady' AND sent_at IS NOT NULL LIMIT 10)"
    ).splitlines()
    sent = 0
    for row in rows:
        routing_key, payload = row.split("|", 1)
        body = json.dumps({
            "properties": {"delivery_mode": 2, "content_type": "application/json", "message_id": json.loads(payload)["eventId"]},
            "routing_key": routing_key, "payload": payload, "payload_encoding": "string",
        }).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{shop.ENV.get('RABBITMQ_UI_PORT', '15672')}/api/exchanges/%2F/shop.events/publish", data=body, method="POST",
                                     headers={"content-type": "application/json",
                                              "authorization": "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()})
        with urllib.request.urlopen(req) as res:
            sent += json.loads(res.read())["routed"]
    return sent


async def main() -> None:
    started = time.time()
    async with shop.client() as http:
        tokens = {u: await shop.token(http, u) for u in [*CUSTOMERS, "staff1", "admin1"]}
        semaphore = asyncio.Semaphore(PARALLEL)

        async def guarded(n):
            async with semaphore:
                await race_round(http, tokens, n)

        await asyncio.gather(*(guarded(n) for n in range(ROUNDS)))
    print(f"Experiment 1: {ROUNDS} rounds, {PARALLEL} in parallel, {time.time() - started:.0f} s")
    for outcome, count in sorted(outcomes.items()):
        print(f"  {count:4d}  {outcome}")
    for e in errors[:20]:
        print(f"  error: {e}")

    print(f"Republished {republish_processed_events()} already processed messages (same eventId)")
    print("Waiting 20 s for the consumers, then checking the invariants (violations must all be 0):")
    await asyncio.sleep(20)
    sql = (Path(__file__).parent / "invariants.sql").read_text()
    print(shop.psql(sql))


asyncio.run(main())
