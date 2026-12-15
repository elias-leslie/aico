"""Synthetic Cloudflare MCP and real local grant socket. No live service or secrets."""

import json
import os
import socket
import socketserver
import subprocess
import threading
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest
import test_host_steward_grants as fixtures
from cryptography.hazmat.primitives.asymmetric import ec
from test_host_steward_grants import enroll, phone_answer, phone_call, phone_fields, signed

from host_steward import cloudflare_dns as dns
from host_steward import grants

resolved = fixtures.resolved
service = fixtures.service

ACCOUNT, ZONE, RECORD = ("1" * 32, "2" * 32, "3" * 32)
TARGET = {"profile": "seeyousunday", "account": ACCOUNT, "zone": "unit.example"}
MSG = {"op": "cloudflare-dns", **TARGET, "name": "www.unit.example",
       "from": "old.example", "to": "new.example"}
PRIVATE = "synthetic-private-value"


@pytest.fixture
def provider(monkeypatch):
    data = SimpleNamespace(
        account="account:" + ACCOUNT,
        saved={**TARGET, "token": PRIVATE, "zone_id": ZONE, "records": {MSG["name"]: RECORD}},
        zone={"account": {"id": ACCOUNT}, "id": ZONE, "name": TARGET["zone"], "status": "active", "paused": False},
        record={"name": MSG["name"], "id": RECORD, "type": "CNAME", "content": MSG["from"],
                "ttl": 1, "proxied": True, "modified_on": "before", "comment": PRIVATE, "tags": ["key:value"],
                "settings": {"flatten_cname": True}},
        requests=[], after_patch={}, fail=False, actor={"kind": "agent", "tool": "Codex", "widget": "abcdef12"},
    )
    monkeypatch.setattr(grants.attribution, "of_pid", lambda *_: data.actor)
    monkeypatch.setattr(dns, "credential", lambda _: data.saved)

    def rpc(_self, method, params, **_kwargs):
        if method != "tools/call":
            return {}
        if params["name"] == "whoami":
            return {"structuredContent": {"id": data.account}}
        assert params["name"] == "execute"
        code = params["arguments"]["code"]
        request = json.loads(code.removeprefix("async () => await cloudflare.request(").removesuffix(")"))
        data.requests.append(request)
        if request["method"] == "PATCH":
            if data.fail:
                raise OSError(PRIVATE)
            data.record.update(request["body"], modified_on="after", **data.after_patch)
        result = data.zone if request["path"] == f"/zones/{ZONE}" else data.record
        return {"content": [{"text": json.dumps({"success": True, "result": result})}]}

    monkeypatch.setattr(dns.Client, "rpc", rpc)
    return data


def writes(provider):
    return [r for r in provider.requests if r["method"] != "GET"]


@contextmanager
def connected(svc, msg=MSG, name="test.sock"):
    path = str(svc.folder / name)
    with socketserver.ThreadingUnixStreamServer(path, grants.handler_for(svc)) as server:
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        with socket.socket(socket.AF_UNIX) as agent:
            agent.settimeout(5)
            agent.connect(path)
            agent.sendall(json.dumps(msg).encode() + b"\n")
            with agent.makefile("rb") as replies:
                yield lambda: json.loads(replies.readline())
        thread.join()


def test_phone_reviews_exact_change_and_only_original_connection_can_apply(service, provider):
    svc, tray, _, notices, _ = service
    key = ec.generate_private_key(ec.SECP256R1())
    fields = phone_fields(key)
    enroll(svc, tray, fields)
    with connected(svc) as receive:
        pending = receive()
        assert "id" in pending, pending
        rid = pending["id"]
        svc.publish()
        review = svc.public()["requests"][-1]
        assert review["mobile_approval"] and review["minutes"] == 1 and review["id"] == rid
        assert "abcdef12" in review["agent"] and str(os.getpid()) in review["agent"]
        assert all(v in review["reason"] for v in [*TARGET.values(), MSG["name"], MSG["from"], MSG["to"],
                                                  "Traffic", "recover", "TTL", "proxied"])
        assert svc.handle({"op": "ask", "id": rid}, svc.owner)["lead"] == review["reason"]
        assert not writes(provider)
        answer = phone_answer(svc, key, fields, rid)
        with svc._lock:
            assert phone_call(svc, fields, "answer", **answer)["state"] == "approved"
            assert not svc.public()["grants"]
            for op in [{"op": "use", "id": rid}, {"op": "use", "kind": dns.KIND},
                       {"op": "test-approve", "id": rid}, {"op": dns.KIND, "id": rid}]:
                with pytest.raises(ValueError):
                    svc.handle(op, 0)
            with pytest.raises(ValueError):
                phone_call(svc, fields, "answer", **answer)
        assert receive() == {"state": "changed"}
    assert writes(provider) == [{"method": "PATCH", "path": f"/zones/{ZONE}/dns_records/{RECORD}",
                                 "body": {"content": MSG["to"]}}]
    assert [r["method"] for r in provider.requests] == ["GET"] * 4 + ["PATCH", "GET"]
    assert provider.record["comment"] == PRIVATE
    assert PRIVATE not in json.dumps([svc.public(), notices, svc.state, provider.requests])
    assert [u["event"] for u in svc.public()["uses"][:3]] == ["changed", "use", "approved"]
    restarted = grants.Grants(svc.cfg)
    with pytest.raises(ValueError):
        restarted.handle({"op": "use", "id": rid}, svc.owner)


@pytest.mark.parametrize("case", ["deny", "expire", "revoke", "disconnect", "agent", "operation",
                                  "comment", "tags", "ttl", "proxy", "settings", "modified", "approval", "race"])
def test_refused_changes_never_dispatch(service, provider, case):
    svc, tray, clock, _, _ = service
    with connected(svc) as receive:
        rid = receive()["id"]
        if case != "disconnect":
            answer = signed(svc, tray, rid, "deny" if case == "deny" else "approve")
            with svc._lock:
                if case == "expire":
                    clock[0] += svc.cfg["request_seconds"] + 1
                    with pytest.raises(ValueError):
                        svc.handle(answer, svc.owner)
                elif case == "revoke":
                    svc.handle({"op": "revoke", "id": rid}, svc.owner)
                else:
                    svc.handle(answer, svc.owner)
                    if case == "agent":
                        provider.actor["widget"] = "1234abcd"
                    if case == "operation":
                        svc.state["requests"][-1]["reason"] = "altered"
                    if case == "approval":
                        clock[0] += 61
                    if case == "race":
                        provider.record["content"] = "other.example"
                    provider.record.update({"comment": {"comment": "updated"}, "tags": {"tags": []},
                                            "ttl": {"ttl": 3600}, "proxy": {"proxied": False},
                                            "settings": {"settings": {}}, "modified": {"modified_on": "changed"}}.get(case, {}))
            result = receive()
            assert "error" in result or result["state"] in ("expired", "revoked", "denied")
    if case == "disconnect":
        assert svc.state["requests"][-1]["state"] == "revoked"
    assert not writes(provider)
    with pytest.raises(ValueError):
        svc.handle({"op": "use", "id": rid}, svc.owner)


@pytest.mark.parametrize("drift", [None, {"tags": []}, {"ttl": 12}, {"proxied": False}, {"comment": ""}])
def test_failure_or_unexpected_post_write_changes_spend_the_approval(service, provider, drift):
    svc, tray, *_ = service
    provider.fail = drift is None
    provider.after_patch = drift or {}
    with connected(svc) as receive:
        rid = receive()["id"]
        answer = signed(svc, tray, rid)
        svc.handle(answer, svc.owner)
        assert receive() == {"error": "DNS result unconfirmed. Read the record before any further change."}
        with pytest.raises(ValueError):
            svc.handle(answer, svc.owner)
    assert len(writes(provider)) == 1
    assert svc.public()["requests"][-1]["state"] == "unconfirmed"


def test_denies_generic_grants_forged_targets_and_unbound_or_wrong_records(service, provider):
    svc = service[0]
    with pytest.raises(ValueError):
        svc.handle({"op": "request", "kind": dns.KIND, "reason": "generic"}, svc.owner)
    for extra in ({"profile": "personal"}, {"agent": "other"}, {"id": "a" * 32}, {"body": {}},
                  {"zone": "example.com"}, {"account": "f" * 32}, {"name": "unlisted.unit.example"},
                  {"to": "a.example\nagent"}, {"to": MSG["name"]}, {"to": MSG["from"]},
                  {"name": "*.unit.example"}, {"name": "unit.example"}, {"name": "outside.example"}):
        with pytest.raises(dns.Refused):
            dns.prepare(svc.cfg, {**MSG, **extra})
    assert not provider.requests
    provider.account = "user:" + ACCOUNT
    with pytest.raises(dns.Refused):
        dns.prepare(svc.cfg, MSG)
    provider.account = "account:" + ACCOUNT
    provider.zone["account"]["id"] = ZONE
    with pytest.raises(dns.Refused):
        dns.prepare(svc.cfg, MSG)
    provider.zone["account"]["id"] = ACCOUNT
    for kind in ["A", "AAAA", "MX", "TXT", "SRV", "NS"]:
        provider.record["type"] = kind
        with pytest.raises(dns.Refused):
            dns.prepare(svc.cfg, MSG)
    assert not writes(provider)


def test_concurrent_reviews_cannot_overwrite_one_another(service, provider):
    svc, key, *_ = service
    with connected(svc) as first, connected(svc, {**MSG, "to": "another.example"}, "second.sock") as second:
        a, b = first()["id"], second()["id"]
        with svc._lock:
            svc.handle(signed(svc, key, a), svc.owner)
            svc.handle(signed(svc, key, b, count=2), svc.owner)
        replies = [first(), second()]
    assert replies.count({"state": "changed"}) == 1
    assert sum("error" in r for r in replies) == 1
    assert len(writes(provider)) == 1


def test_expiry_during_local_consumption_still_blocks_dispatch(service, provider, monkeypatch):
    svc, key, clock, *_ = service
    audit = svc.audit

    def slow_use(event, req, uid):
        audit(event, req, uid)
        if event == "use":
            clock[0] += 61

    monkeypatch.setattr(svc, "audit", slow_use)
    with connected(svc) as receive:
        rid = receive()["id"]
        svc.handle(signed(svc, key, rid), svc.owner)
        assert receive()["state"] == "expired"
    assert not writes(provider)


def test_cli_through_grant_socket_signed_phone_denial_and_restart(service, provider):
    svc, tray, *_ = service
    key = ec.generate_private_key(ec.SECP256R1())
    fields = phone_fields(key)
    enroll(svc, tray, fields)
    path = str(svc.folder / "test.sock")
    # The native gate supplies Node. Launcher shell behavior is exercised by the CLI suite.
    entry = Path(__file__).resolve().parents[2] / "cloudflare" / "cloudflare.mjs"
    args = ["node", str(entry), "--launcher", "dns-change"]
    for name, value in MSG.items():
        if name != "op":
            args.extend(["--" + name, value])
    env = {"PATH": os.environ["PATH"], "HOME": str(svc.folder), "AICO_GRANTS_SOCKET": path,
           "AICO_BIN": str(svc.folder / "must-not-use-logins")}
    with (
        socketserver.ThreadingUnixStreamServer(path, grants.handler_for(svc)) as server,
        subprocess.Popen(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as agent,
    ):
        server.timeout = 5
        server.handle_request()
        assert agent.stdout is not None
        line = agent.stdout.readline()
        assert line, agent.communicate(timeout=5)[1]
        rid, = svc.handle({"op": "open"}, svc.owner)["ids"]
        assert rid in line and PRIVATE not in line
        restarted = grants.Grants(svc.cfg)
        assert not restarted.handle({"op": "open"}, svc.owner)["ids"]
        answer = phone_answer(svc, key, fields, rid, decision="deny")
        with pytest.raises(ValueError):
            phone_call(svc, fields, "answer", **{**answer, "decision": "approve"})
        assert phone_call(svc, fields, "answer", **answer)["state"] == "denied"
        out, err = agent.communicate(timeout=5)
        assert agent.returncode != 0 and "denied" in err and PRIVATE not in out + err
    assert not writes(provider)


def test_unattributed_process_cannot_even_start_a_review(service, provider):
    svc = service[0]
    provider.actor = None
    with connected(svc) as receive:
        assert "agent session" in receive()["error"]
    assert not provider.requests and not svc.public()["requests"]


def test_config_is_private_and_only_matching_mcp_response_is_used(tmp_path):
    path = tmp_path / "public"
    path.write_text("{}")
    path.chmod(0o644)
    with pytest.raises(dns.Refused):
        dns.credential(path)
    link = tmp_path / "link"
    link.symlink_to(path)
    with pytest.raises(OSError):
        dns.credential(link)
    ok = '{"id":1,"result":{"ok":true}}'
    assert dns.rpc_message(ok, "application/json", 1) == {"ok": True}
    assert dns.rpc_message(f'data: {{"id":4}}\n\ndata: {ok}\n\n', "text/event-stream", 1) == {"ok": True}
    with pytest.raises(dns.Refused):
        dns.rpc_message(ok, "application/json", 2)
