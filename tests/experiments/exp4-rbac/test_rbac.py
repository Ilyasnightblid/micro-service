"""Experiment 4: role-based access control (docs/architecture-v2.md §6), against the running stack.

Every forbidden request must be rejected with the expected code, and the answer carries the correlation id
under which the rejection is logged (docker compose logs | grep <correlationId>).

Usage (repository root, on the server):
    pip install -r tests/experiments/requirements.txt
    pytest -v tests/experiments/exp4-rbac | tee tests/experiments/results/exp4.txt
Expired token: unit-tested in libs/common/test/auth.test.ts; against Keycloak, save a token, wait more than
5 minutes and run with EXPIRED_TOKEN=<token> (the test is skipped otherwise).
"""

import asyncio
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import shop  # noqa: E402

USERS = ["customer1", "customer2", "staff1", "courier1", "courier2", "courier3", "courier4", "admin1"]


async def _prepare():
    """Tokens of every role, a PAID order of customer1, and a delivery assigned to some courier."""
    async with shop.client() as http:
        tokens = {u: await shop.token(http, u) for u in USERS}
        res = await shop.create_order(http, tokens["customer1"], "DEMO-001-M")
        assert res.status_code == 201, res.text
        order_id = res.json()["orderId"]
        assert await shop.wait_state(http, tokens["customer1"], order_id, {"PAID"}) == "PAID"

        delivered = (await shop.create_order(http, tokens["customer1"], "DEMO-002-M")).json()["orderId"]
        await shop.wait_state(http, tokens["customer1"], delivered, {"PAID"})
        await http.post(f"/api/v1/orders/{delivered}/accept", headers=shop.auth(tokens["staff1"]))
        await http.post(f"/api/v1/orders/{delivered}/ready", headers=shop.auth(tokens["staff1"]))
        await shop.wait_state(http, tokens["customer1"], delivered, {"ASSIGNED"})
        owner = delivery_id = None
        for courier in ["courier1", "courier2", "courier3", "courier4"]:
            mine = await http.get("/api/v1/deliveries/mine?size=100", headers=shop.auth(tokens[courier]))
            for d in mine.json()["items"]:
                if d["orderId"] == delivered:
                    owner, delivery_id = courier, d["deliveryId"]
        return tokens, order_id, owner, delivery_id


@pytest.fixture(scope="module")
def ctx():
    tokens, order_id, owner, delivery_id = asyncio.run(_prepare())
    return {"tokens": tokens, "order": order_id, "owner": owner, "delivery": delivery_id}


def call(method: str, path: str, token: str | None = None, **kwargs):
    import httpx
    headers = shop.auth(token) if token else {}
    with httpx.Client(base_url=shop.API, verify=False, timeout=15) as http:
        return http.request(method, path, headers=headers, **kwargs)


def expect(res, status: int, code: str | None = None):
    assert res.status_code == status, f"{res.status_code} {res.text}"
    if code:
        assert res.json()["error"]["code"] == code
    print(f"  {res.request.method} {res.request.url.path} -> {res.status_code}, correlationId {res.headers.get('x-correlation-id')}")


def test_courier_cannot_accept_an_order(ctx):
    expect(call("POST", f"/api/v1/orders/{ctx['order']}/accept", ctx["tokens"]["courier1"]), 403, "FORBIDDEN")


def test_customer_cannot_end_a_delivery(ctx):
    assert ctx["delivery"], "no delivery was assigned (no free courier?)"
    expect(call("POST", f"/api/v1/deliveries/{ctx['delivery']}/end", ctx["tokens"]["customer1"]), 403, "FORBIDDEN")


def test_courier_cannot_end_another_couriers_delivery(ctx):
    assert ctx["delivery"], "no delivery was assigned (no free courier?)"
    other = "courier2" if ctx["owner"] == "courier1" else "courier1"
    expect(call("POST", f"/api/v1/deliveries/{ctx['delivery']}/end", ctx["tokens"][other]), 404, "NOT_FOUND")


def test_customer_cannot_read_another_customers_order(ctx):
    expect(call("GET", f"/api/v1/orders/{ctx['order']}", ctx["tokens"]["customer2"]), 404, "NOT_FOUND")


def test_staff_cannot_create_an_item(ctx):
    item = {"name": "Forbidden", "category": "TSHIRT", "priceCents": 100,
            "variants": [{"variantId": "RBAC-TEST-M", "size": "M", "colour": "black", "stock": 1}]}
    expect(call("POST", "/api/v1/items", ctx["tokens"]["staff1"], json=item), 403, "FORBIDDEN")


def test_no_token(ctx):
    expect(call("GET", f"/api/v1/orders/{ctx['order']}"), 401, "UNAUTHORIZED")


def test_tampered_token(ctx):
    header, payload, signature = ctx["tokens"]["customer1"].split(".")
    forged = f"{header}.{payload}.{signature[:-4]}AAAA"
    expect(call("GET", f"/api/v1/orders/{ctx['order']}", forged), 401, "UNAUTHORIZED")


@pytest.mark.skipif(not os.environ.get("EXPIRED_TOKEN"), reason="set EXPIRED_TOKEN to a token older than 5 minutes")
def test_expired_token(ctx):
    expect(call("GET", f"/api/v1/orders/{ctx['order']}", os.environ["EXPIRED_TOKEN"]), 401, "UNAUTHORIZED")


def test_internal_path_is_not_routed(ctx):
    res = call("POST", "/internal/v1/stock/reservations", json={})
    assert res.status_code == 404, res.text


def test_courier_cannot_cancel_and_customer_cannot_reject(ctx):
    expect(call("POST", f"/api/v1/orders/{ctx['order']}/cancel", ctx["tokens"]["courier1"]), 403, "FORBIDDEN")
    expect(call("POST", f"/api/v1/orders/{ctx['order']}/reject", ctx["tokens"]["customer1"], json={"reason": "nope"}), 403, "FORBIDDEN")


def test_staff_cannot_read_payments(ctx):
    expect(call("GET", f"/api/v1/payments?orderId={ctx['order']}", ctx["tokens"]["staff1"]), 403, "FORBIDDEN")
