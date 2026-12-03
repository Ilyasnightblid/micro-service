"""Helpers shared by the Python experiments (1 and 4): API base URL, tokens, polling, SQL on the server.

Configuration (environment, or the .env of the repository): SHOP_HOSTNAME (default shop.localhost).
Run from the repository root on the server, where `docker compose` and the stack are available.
"""

import asyncio
import os
import socket
import subprocess
import uuid
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[2]

# *.localhost is loopback (RFC 6761). curl and browsers resolve it themselves, but the system resolver may not
# (musl, glibc without systemd-resolved): resolve it here so that SHOP_HOSTNAME=shop.localhost works everywhere.
_getaddrinfo = socket.getaddrinfo


def _getaddrinfo_localhost(host, *args, **kwargs):
    name = host.decode() if isinstance(host, bytes) else host  # the async clients pass IDNA-encoded bytes
    if isinstance(name, str) and name.endswith(".localhost"):
        host = "127.0.0.1"
    return _getaddrinfo(host, *args, **kwargs)


socket.getaddrinfo = _getaddrinfo_localhost


def _env() -> dict:
    values = {}
    env_file = ROOT / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip()
    values.update(os.environ)
    return values


ENV = _env()
HOST = ENV.get("SHOP_HOSTNAME", "shop.localhost")
API = f"https://{HOST}"
TOKEN_URL = f"https://auth.{HOST}/realms/shop/protocol/openid-connect/token"
ADDRESS = {"street": "12 rue des Lilas", "postalCode": "69003", "city": "Lyon"}


def client() -> httpx.AsyncClient:
    """HTTPS client (self-signed or mkcert certificate accepted, as with curl -k)."""
    return httpx.AsyncClient(base_url=API, verify=False, timeout=15)


async def token(http: httpx.AsyncClient, username: str) -> str:
    """Access token of a test user (password = username, client shop-cli)."""
    res = await http.post(TOKEN_URL, data={
        "grant_type": "password", "client_id": "shop-cli", "username": username, "password": username,
    })
    res.raise_for_status()
    return res.json()["access_token"]


def auth(tok: str) -> dict:
    return {"authorization": f"Bearer {tok}"}


async def create_order(http: httpx.AsyncClient, tok: str, variant: str, key: str | None = None) -> httpx.Response:
    body = {"lines": [{"variantId": variant, "quantity": 1}], "deliveryAddress": ADDRESS}
    return await http.post("/api/v1/orders", json=body,
                           headers={**auth(tok), "idempotency-key": key or str(uuid.uuid4())})


async def wait_state(http: httpx.AsyncClient, tok: str, order_id: str, states: set[str], timeout: float = 30) -> str:
    """Poll the order until its state is in `states` (or the timeout); returns the last state."""
    state = ""
    for _ in range(int(timeout * 4)):
        res = await http.get(f"/api/v1/orders/{order_id}", headers=auth(tok))
        state = res.json().get("state", "")
        if state in states:
            break
        await asyncio.sleep(0.25)
    return state


def psql(sql: str) -> str:
    """Run SQL as the PostgreSQL superuser (reads every schema) and return the unaligned output."""
    user = ENV.get("POSTGRES_USER", "shop_admin")
    db = ENV.get("POSTGRES_DB", "shop")
    return subprocess.run(
        ["docker", "compose", "exec", "-T", "postgres", "psql", "-U", user, "-d", db, "-At", "-F", "|", "-c", sql],
        cwd=ROOT, check=True, capture_output=True, text=True,
    ).stdout.strip()
