"""One CNAME change through the official MCP. Only the grant daemon sees the account token."""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

# Transport and malformed provider responses share a closed error boundary.
FAILURES = (OSError, http.client.HTTPException, ValueError, TypeError, KeyError, AttributeError, RecursionError)
KIND = "cloudflare-dns"
TITLE = "Change one Cloudflare CNAME?"
ID = re.compile(r"[a-f0-9]{32}")
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


class Refused(ValueError):
    """Only fixed, non-provider messages may cross the grant socket."""


def hostname(value: str) -> bool:
    return (len(value) <= 253 and "." in value and not value.rsplit(".", 1)[1].isdigit()
            and all(LABEL.fullmatch(part) for part in value.split(".")))


def credential(path: Path) -> dict:
    # A fixed file under the service's private credential directory. Never a
    # caller-selected path, normal login, child environment or generic grant.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as handle:
        st = os.fstat(handle.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o077:
            raise Refused("Cloudflare DNS requires a private root-owned credential.")
        data = json.load(handle)
    if not isinstance(data, dict) or not isinstance(data.get("token"), str) or not data["token"].strip():
        raise Refused("Cloudflare DNS is not configured.")
    return data


def rpc_message(raw: str, content_type: str, rid: int) -> dict:
    if content_type == "text/event-stream":
        messages = []
        for block in raw.replace("\r\n", "\n").split("\n\n"):
            data = "\n".join(line[5:].lstrip() for line in block.splitlines() if line.startswith("data:"))
            if data:
                messages.append(json.loads(data))
        message, = [m for m in messages if m.get("id") == rid]
    else:
        message = json.loads(raw)
    if message.get("id") != rid or "error" in message or not isinstance(message.get("result"), dict):
        raise Refused("Cloudflare MCP rejected the request.")
    return message["result"]


class Client:
    """Fixed HTTPS destination. No proxies, redirects, retries or provider error text."""

    def __init__(self, policy: dict, token: str):
        self.url = urlsplit(policy["mcp"])
        self.timeout = policy["timeout_seconds"]
        self.headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                        "Accept": "application/json, text/event-stream"}
        self.rid = 0
        self.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                "clientInfo": {"name": "st-cloudflare", "version": "1"}})
        self.rpc("notifications/initialized", {}, notify=True)

    def rpc(self, method: str, params: dict, *, notify: bool = False) -> dict:
        msg = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            self.rid += 1
            msg["id"] = self.rid
        conn = http.client.HTTPSConnection(self.url.netloc, timeout=self.timeout)
        try:
            conn.request("POST", self.url.path, json.dumps(msg), self.headers)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                raise Refused("Cloudflare MCP connection or permission check failed.")
            if session := response.getheader("mcp-session-id"):
                self.headers["mcp-session-id"] = session
            if notify:
                return {}
            return rpc_message(response.read().decode(), response.headers.get_content_type(), self.rid)
        finally:
            conn.close()

    def tool(self, name: str, args: dict) -> dict:
        result = self.rpc("tools/call", {"name": name, "arguments": args})
        if result.get("isError"):
            raise Refused("Cloudflare MCP tool failed.")
        if name == "whoami" and isinstance(result.get("structuredContent"), dict):
            return result["structuredContent"]
        block, = result["content"]
        return json.loads(block["text"])

    def record(self, path: str, destination: str | None = None) -> dict:
        request: dict = {"method": "GET", "path": path}
        if destination is not None:
            request.update(method="PATCH", body={"content": destination})
        code = "async () => await cloudflare.request(" + json.dumps(request) + ")"
        reply = self.tool("execute", {"code": code, "truncate": False})
        if reply.get("success") is not True or reply.get("errors") or not isinstance(reply.get("result"), dict):
            raise Refused("Cloudflare DNS request failed.")
        return reply["result"]


def canonical(record: dict) -> str:
    return json.dumps(record, sort_keys=True, separators=(",", ":"), allow_nan=False)


@dataclass(frozen=True)
class Change:
    profile: str
    account: str
    zone: str
    zone_id: str
    record_id: str
    name: str
    old: str
    new: str
    original: str

    @property
    def path(self) -> str:
        return f"/zones/{self.zone_id}/dns_records/{self.record_id}"

    @property
    def review(self) -> str:
        before = json.loads(self.original)
        proxy = "proxied" if before["proxied"] else "DNS only"
        ttl = "automatic" if before["ttl"] == 1 else f"{before['ttl']}s"
        return (f"{self.profile} · account {self.account}\nZone {self.zone} · CNAME {self.name}\n"
                f"From {self.old}\nTo {self.new}\nKeep {proxy}, TTL {ttl}, comments and tags.\n"
                "Traffic could go to the wrong site or stop. To recover, approve a change back to the old target. "
                "Cached answers may take time to clear.")

    def binding(self, agent: str) -> str:
        # Covers the record ID and every old field without publishing the raw record.
        return hashlib.sha256(canonical({**vars(self), "agent": agent}).encode()).hexdigest()

    def apply(self, client: Client) -> None:
        expected = json.loads(self.original)
        expected["content"] = self.new
        expected.pop("modified_on")
        client.record(self.path, self.new)
        actual = client.record(self.path)
        actual.pop("modified_on", None)
        if canonical(expected) != canonical(actual):
            raise Refused("Could not confirm the exact DNS result.")


def prepare(cfg: dict, msg: dict) -> tuple[Change, Client]:
    """Repeat from the credential and live account after approval, before consuming it."""
    policy = cfg["cloudflare"]
    if (set(msg) != {"op", "profile", "account", "zone", "name", "from", "to"}
            or not all(isinstance(v, str) for v in msg.values())
            or msg["op"] != KIND or msg["profile"] != policy["profile"]
            or not ID.fullmatch(msg["account"]) or not all(hostname(msg[k]) for k in ("zone", "name", "from", "to"))
            or not msg["name"].endswith("." + msg["zone"]) or msg["to"] in (msg["from"], msg["name"])):
        raise Refused("Expected one project CNAME and two distinct, lowercase hostnames.")
    try:
        saved = credential(Path(cfg["token_dir"]) / policy["credential"])
    except OSError:
        raise Refused("Cloudflare DNS is not configured.") from None
    record_id = saved["records"].get(msg["name"], "")
    zid = saved["zone_id"]
    if (not ID.fullmatch(zid) or not ID.fullmatch(record_id)
            or any(saved[k] != msg[k] for k in ("profile", "account", "zone"))):
        raise Refused("This profile, account, zone or record is outside the DNS configuration.")
    client = Client(policy, saved["token"])
    if client.tool("whoami", {}).get("id") != "account:" + msg["account"]:
        raise Refused("The Cloudflare account does not match.")
    zone = client.record(f"/zones/{zid}")
    if (zone.get("id") != zid or zone.get("name") != msg["zone"] or zone.get("status") != "active"
            or zone.get("paused") is not False or zone["account"]["id"] != msg["account"]):
        raise Refused("The Cloudflare zone is inactive or does not match.")
    record = client.record(f"/zones/{zid}/dns_records/{record_id}")
    if (record.get("id") != record_id or record.get("name") != msg["name"]
            or record.get("type") != "CNAME" or record.get("content") != msg["from"]
            or type(record.get("ttl")) is not int or record["ttl"] <= 0
            or not isinstance(record.get("proxied"), bool) or not record.get("modified_on")
            or record.get("zone_id", zid) != zid or record.get("zone_name", msg["zone"]) != msg["zone"]):
        raise Refused("The existing CNAME does not match. Read DNS again.")
    return Change(msg["profile"], msg["account"], msg["zone"], zid, record_id, msg["name"],
                  msg["from"], msg["to"], canonical(record)), client
