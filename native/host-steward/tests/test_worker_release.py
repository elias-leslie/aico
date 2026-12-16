"""Real signed tray decisions, local grant socket and simulated Cloudflare state."""

import json
from uuid import UUID

import pytest
import test_host_steward_grants as fixtures
from test_cloudflare_dns import connected
from test_host_steward_grants import signed

from host_steward import grants
from host_steward import worker_release as release

resolved = fixtures.resolved
service = fixtures.service
SHA, ARTIFACT = "a" * 40, "b" * 64
CURRENT, EARLIER, STAGE, LIVE_REVIEW = (str(UUID(int=i)) for i in range(1, 5))
REQUEST = {"op": release.KIND, "action": "production", "value": SHA, "project": "site"}


@pytest.fixture
def remote(monkeypatch):
    route = {"project": "site", "account": "5" * 32, "hostname": "app.example",
             "worker": "live", "review": "test", "token": "fixture-only", "review_read": "fake"}
    data: dict = {"live": [CURRENT, EARLIER], "test": [LIVE_REVIEW], "writes": [],
            "stage": ARTIFACT, "exposed": False}

    def request(self, worker, resource, body=None):
        if body:
            assert worker == "live" and resource == "deployments"
            data["writes"].append(body)
            data["live"].insert(0, body["versions"][0]["version_id"])
            return {}
        if resource == "subdomain":
            return {"enabled": False, "previews_enabled": data["exposed"]}
        if resource == "deployments":
            return {"deployments": [{"versions": [{"percentage": 100, "version_id": v}]} for v in data[worker]]}
        ids = [STAGE, EARLIER] if worker == "live" else [LIVE_REVIEW]
        if resource == "versions?deployable=true":
            return {"items": [{"id": v} for v in ids]}
        assert resource == "versions?per_page=100"
        rows = []
        for v in ids:
            digest = data["stage"] if v == STAGE else ARTIFACT
            sha = SHA if v != EARLIER else "c" * 40
            label = f"aico {sha} {digest} {111 if worker == 'test' else 222}"
            rows.append({"id": v, "annotations": {"workers/message": label}})
        return rows

    monkeypatch.setattr(grants.attribution, "of_pid", lambda *_: {"kind": "agent", "widget": "test", "tool": "pi"})
    monkeypatch.setattr(release, "credential", lambda _: route)
    monkeypatch.setattr(release.Client, "request", request)
    return data


@pytest.mark.parametrize("case", ["approve", "rollback", "deny", "drift", "visibility"])
def test_only_exact_owner_decision_can_switch_traffic(service, remote, case):
    svc, tray, *_ = service
    msg = dict(REQUEST, action="rollback", value=EARLIER) if case == "rollback" else REQUEST
    target = EARLIER if case == "rollback" else STAGE
    with connected(svc, msg) as receive:
        rid = receive()["id"]
        card = svc.public()["requests"][-1]
        assert card["mobile_approval"] and all(x in card["reason"] for x in (target, CURRENT, ARTIFACT))
        assert not remote["writes"]
        if case == "drift":
            remote["stage"] = "d" * 64
        if case == "visibility":
            remote["exposed"] = True
        svc.handle(signed(svc, tray, rid, "deny" if case == "deny" else "approve"), svc.owner)
        result = receive()
    if case in ("approve", "rollback"):
        assert result == {"state": "deployed"}
        assert remote["writes"] == [{"strategy": "percentage", "versions": [{"version_id": target, "percentage": 100}]}]
    else:
        assert not remote["writes"]
    assert not svc.public()["grants"] and "fixture-only" not in json.dumps(svc.state)


def test_wrong_project_unknown_version_and_unmatched_artifact_never_prompt(service, remote):
    svc = service[0]
    remote["stage"] = "f" * 64
    for override in ({}, {"project": "other"}, {"value": "main"}, {"worker": "other"},
                     {"action": "rollback", "value": STAGE}):
        with pytest.raises(release.Refused):
            release.prepare(svc.cfg, {**REQUEST, **override})
    with pytest.raises(ValueError):
        svc.handle({"op": "request", "kind": release.KIND, "reason": "arbitrary"}, svc.owner)
    assert not remote["writes"] and not svc.state["requests"]
