"""Exercise travel handoff without a real tunnel, credentials, or DNS writes."""

import hashlib
import json
import os
import runpy
from pathlib import Path
from unittest.mock import Mock, patch

import pytest

TRAVEL = Path(__file__).resolve().parents[3] / "scripts/travel"
kit = runpy.run_path(str(TRAVEL / "takeover"))
HOST = "aico.summitflow.dev"
HOME = "11111111-1111-4111-8111-111111111111"
AWAY = "22222222-2222-4222-8222-222222222222"
SUFFIX = ".cfargotunnel.com"
PLAN = {
    "hosts": {"browser_frontend": HOST},
    "access": {"team_domain": "example.cloudflareaccess.com", "audiences": {HOST: "a" * 64}},
    "account": "b" * 32,
    "zone": "c" * 32,
    "office": HOME,
}


def test_plan_only_includes_browser_and_owner_digests(tmp_path, monkeypatch):
    users = tmp_path / ".config/aico/users.json"
    users.parent.mkdir(parents=True)
    monkeypatch.setenv("HOME", str(tmp_path))
    users.write_text(json.dumps({"users": [
        {"role": "owner", "email": "O@example.invalid"},
        {"role": "collaborator", "email": "c@example.invalid"},
    ]}))
    guard = tmp_path / "packages/ops/data/cloudflare-guard.json"
    guard.parent.mkdir(parents=True)
    guard.write_text(json.dumps({"baseline": {
        "zone": {"id": PLAN["zone"]}, "account": PLAN["account"],
        "proxiedCnames": {HOST: HOME + SUFFIX},
    }}))
    identity = {"hosts": PLAN["hosts"], "access": {
        **PLAN["access"], "audiences": {HOST: "a" * 64, "unrelated": "d" * 64},
    }}
    (tmp_path / "project.identity.json").write_text(json.dumps(identity))
    runpy.run_path(str(TRAVEL / "pack.py"))["write_plan"](tmp_path, tmp_path)
    with patch.dict(kit["read_plan"].__globals__, KIT=tmp_path):
        assert kit["read_plan"]() == {
            **PLAN, "owners": [hashlib.sha256(b"o@example.invalid").hexdigest()],
        }


@pytest.mark.parametrize("info", [
    {"status": "healthy", "connections": []},
    {"status": "inactive", "connections": [{}]},
    {"status": "down"},
    {},
])
def test_refuses_takeover_if_home_active_or_unknown(info):
    request = Mock(side_effect=[info, None])
    with pytest.raises(kit["Stop"]):
        kit["Route"](PLAN, request).home_down()
    assert all(len(c.args) == 1 for c in request.call_args_list)


def test_refuses_unrelated_or_changed_browser_route():
    current = {"id": "record", "name": HOST, "type": "CNAME", "proxied": True, "content": AWAY + SUFFIX}
    request = Mock(side_effect=[[current], {"name": "other"}, [current, current]])
    route = kit["Route"](PLAN, request)
    with pytest.raises(kit["Stop"], match="changed"):
        route.move(HOME, AWAY)
    with pytest.raises(kit["Stop"], match="not a travel"):
        route.hand_back(AWAY)
    with pytest.raises(kit["Stop"], match="ambiguous"):
        route.current()
    assert all(len(c.args) == 1 for c in request.call_args_list)


def test_owner_guard_local_only_and_removed_afterwards(tmp_path):
    owner = "owner@example.invalid"
    plan = {**PLAN, "owners": [hashlib.sha256(owner.encode()).hexdigest()]}
    restart = Mock()
    local = Mock(return_value={"enabled": True, "publicHost": HOST, "email": owner})
    probe = Mock(return_value=(403, "", b""))
    protect = kit["protect_hub"]
    with patch.dict(protect.__wrapped__.__globals__, restart_web=restart, local_auth=local, call=probe):
        with pytest.raises(kit["Stop"]), protect(plan, "other@example.invalid", tmp_path):
            pytest.fail("Unexpected access")
        restart.assert_not_called()
        with protect(plan, owner, tmp_path):
            probe.assert_called_once_with(None, "/api/sessions",
                headers={"Host": HOST, "Cf-Connecting-IP": "192.0.2.1"})
            assert len(list(tmp_path.rglob("users.json"))) == 1
        assert restart.call_count == 2
        assert not list(tmp_path.rglob("*.conf"))
        assert not list(tmp_path.rglob("users.json"))
        probe.return_value = (200, "", b"")
        with pytest.raises(kit["Stop"], match="unsigned"), protect(plan, owner, tmp_path):
            pytest.fail("Unsigned requests were accepted")


def test_connector_exit_restores_only_the_browser_record():
    row = {"id": "record", "name": HOST, "type": "CNAME", "proxied": True, "content": HOME + SUFFIX}
    changes = []

    def provider(path, method="GET", data: dict | None = None):
        if method == "POST":
            return {"id": AWAY, "token": "synthetic"}
        if method == "PUT":
            assert data is not None
            rules = data["config"]["ingress"]
            assert rules[0]["hostname"] == HOST
            assert rules[0]["originRequest"]["access"]["required"]
            assert rules[1:] == [{"service": "http_status:404"}]
        elif method == "PATCH":
            assert data is not None
            assert path.endswith("/dns_records/record")
            changes.append(data)
            row.update(data)
        elif method == "DELETE":
            assert path.endswith(AWAY)
            assert row["content"] == HOME + SUFFIX
        elif path.endswith(HOME):
            return {"status": "down", "connections": []}
        elif path.endswith(AWAY):
            return {"status": "healthy", "name": "aico-travel-" + "a" * 32}
        else:
            assert path.endswith("dns_records?name=" + HOST)
            return [row]

    child = Mock(pid=os.getpid())
    child.poll.return_value = None
    # The host check interpreter lacks these Linux fd helpers. The target
    # Ubuntu interpreter supports them, and this test never starts a connector.
    with (
        patch("os.memfd_create", create=True, side_effect=lambda _: os.open(os.devnull, os.O_RDWR)),
        patch("os.pidfd_open", create=True, side_effect=lambda _: os.open(os.devnull, os.O_RDONLY)),
        patch("subprocess.Popen", return_value=child) as launch,
        patch("select.select", side_effect=lambda fds, *_: ([fds[1]], [], [])),
    ):
        kit["connect"](kit["Route"](PLAN, provider), PLAN)
    assert "synthetic" not in str(launch.call_args)
    assert changes == [{"content": AWAY + SUFFIX}, {"content": HOME + SUFFIX}]
    child.terminate.assert_called_once()
