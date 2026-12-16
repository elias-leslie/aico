"""Real grant socket and signed decisions, synthetic GitHub HTTPS and owner policy."""

import json
import socketserver
import threading
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

import pytest
import test_host_steward_grants as fixtures
from cryptography.hazmat.primitives.asymmetric import ec
from test_cloudflare_dns import connected
from test_host_steward_grants import enroll, phone_answer, phone_call, phone_fields, signed

from host_steward import github_release as release
from host_steward import grants, grants_cli, one_shot

resolved = fixtures.resolved
service = fixtures.service

REPO = "unit/executor"
BASE = f"/repos/{REPO}"
RUN = f"{BASE}/actions/runs/1234"
URL = f"https://github.com/{REPO}/actions/runs/1234"
WAITING = RUN + "/pending_deployments"
LIST = BASE + "/actions/workflows/deploy.yml/runs?status=waiting&event=workflow_dispatch&branch=main&per_page=100&page="
ENV = BASE + "/environments/production"
MSG = {"op": release.KIND, "project": "site", "run_id": 1234}
VIA_URL = {"op": release.KIND, "url": URL}
PRIVATE = "synthetic-only-owner-value"
PIN = "a" * 40
VERSION = "12345678-1234-1234-1234-123456789012"
REVISION = "b" * 40
TITLE = f"aico-v1 production site tester production prod-worker unit.example {REVISION} {VERSION}"


@pytest.fixture(autouse=True)
def github(service, monkeypatch):
    svc = service[0]
    svc.cfg.update(token_dir=str(svc.folder), socket=str(svc.folder / "agent.sock"))
    owner = {"login": "reviewer", "id": 2, "type": "User"}
    actor = {"login": "dispatcher", "id": 3, "type": "User"}
    repo = {"full_name": REPO, "id": 4, "private": True, "archived": False, "default_branch": "main"}
    run = {"id": 1234, "html_url": URL, "path": ".github/workflows/deploy.yml", "event": "workflow_dispatch",
           "head_branch": "main", "head_sha": PIN, "run_attempt": 1, "workflow_id": 13, "display_title": TITLE,
           "repository": repo.copy(), "head_repository": repo.copy(), "actor": actor.copy(),
           "triggering_actor": actor.copy(), "status": "waiting", "conclusion": None}
    reviewers = [{"type": "User", "reviewer": owner.copy()}]
    env = {"name": "production", "id": 5}
    rule = {"type": "required_reviewers", "reviewers": reviewers}
    pending = {"environment": env.copy(), "reviewers": deepcopy(reviewers), "current_user_can_approve": True}
    route = {"repository": REPO, "repository_id": 4, "ref": "main", "executor_sha": PIN, "workflow": "deploy.yml",
             "source": "unit/source", "branch": "main", "actors": {"tester": actor},
             "worker": "prod-worker", "hostname": "unit.example"}
    data = SimpleNamespace(
        saved={"token": PRIVATE, "owner": owner.copy(), "projects": {"site": route}},
        routes={"/user": owner, BASE: repo, RUN: run, ENV: {**env, "protection_rules": [rule]}, WAITING: [pending],
                LIST + "1": {"total_count": 1, "workflow_runs": [run]}},
        post=[{"id": 733, "environment": "production", "ref": "main", "sha": PIN,
               "repository_url": "https://api.github.com/repos/unit/executor"}],
        run=run, route=route, pending=pending, rule=rule,
        agent={"kind": "agent", "tool": "Codex", "widget": "abc12345"},
        reads=[], writes=[], credentials=[], status=200,
    )

    def credential(path):
        assert path == svc.folder / "github-release.json"
        data.credentials.append(path)
        return deepcopy(data.saved)

    class HTTPS:
        def __init__(self, host, timeout):
            assert host == "api.github.com" and timeout == svc.cfg["github"]["timeout_seconds"]

        def request(self, method, path, body, headers):
            assert headers["Authorization"] == "Bearer " + data.saved["token"]
            assert headers["X-GitHub-Api-Version"] == "2026-03-10" and headers["User-Agent"]
            if method == "GET":
                assert body is None and path in data.routes, path
                data.reads.append(path)
                self.result = data.routes[path]
            else:
                assert method == "POST" and path == WAITING
                data.writes.append((path, json.loads(body)))
                # Consumption has reached disk before any bytes are sent.
                state = json.loads((svc.folder / "state.json").read_text())
                assert state["decisions"] == {"github-release:4/1234": "unconfirmed"}
                self.result = data.post

        def getresponse(self):
            if isinstance(self.result, Exception):
                raise self.result
            return SimpleNamespace(status=data.status, read=lambda: json.dumps(self.result).encode())

        def close(self):
            pass

    monkeypatch.setattr(grants.attribution, "of_pid", lambda *_: data.agent)
    monkeypatch.setattr(release.http.client, "HTTPSConnection", HTTPS)
    monkeypatch.setattr(release, "credential", credential)
    monkeypatch.setattr(grants, "config", lambda: svc.cfg)
    monkeypatch.setattr(grants_cli, "config", lambda: svc.cfg)
    return data


def test_single_review_from_phone_uses_only_verified_run_and_no_generic_grant(service, github):
    svc, tray, clock, notices, rows = service
    key = ec.generate_private_key(ec.SECP256R1())
    fields = phone_fields(key)
    enroll(svc, tray, fields)
    with connected(svc, MSG) as receive:
        pending = receive()
        assert pending["state"] == "pending" and not github.writes
        rid = pending["id"]
        svc.publish()
        card = svc.public()["requests"][-1]
        assert card["mobile_approval"] and card["grant"] == release.KIND
        assert all(value in card["reason"] for value in
                   (VERSION, REVISION, PIN, "unit/source", "prod-worker", "unit.example", "tester", "@dispatcher", URL))
        assert "abc12345" in card["agent"] and card["reason"] == svc.ask(svc.state["requests"][-1])["lead"]
        with connected(svc, VIA_URL, "duplicate.sock") as duplicate:
            assert "already" in duplicate()["error"]
        answer = phone_answer(svc, key, fields, rid)
        with svc._lock:
            assert phone_call(svc, fields, "answer", **answer)["state"] == "approved"
            assert not svc.public()["grants"]
            for op in ({"op": "use", "id": rid}, {"op": "use", "kind": release.KIND},
                       {"op": "test-approve", "id": rid}, {"op": "request", "kind": release.KIND, "reason": "test"}):
                with pytest.raises(ValueError):
                    svc.handle(op, 0)
            with pytest.raises(ValueError):
                phone_call(svc, fields, "answer", **answer)
        assert receive() == {"state": "reviewed"}
    assert github.reads == ["/user", BASE, ENV, WAITING, RUN] * 3  # includes concurrent duplicate
    assert len(github.credentials) == 3
    assert github.writes == [(WAITING, {"environment_ids": [5], "state": "approved",
                                        "comment": "Aico owner approved production run 1234."})]
    svc.publish()
    assert "review" in rows[-1]["meaning"]
    assert PRIVATE not in json.dumps([svc.public(), svc.state, notices, rows, github.writes])
    assert [u["event"] for u in svc.public()["uses"][:3]] == ["reviewed", "use", "approved"]
    clock[0] += grants.FINISHED_KEEP_S + 1
    svc.refresh()
    restarted = grants.Grants(svc.cfg, now=svc.now)
    with connected(restarted, MSG, "restart.sock") as receive:
        assert "already" in receive()["error"]
    assert len(github.writes) == 1


@pytest.mark.parametrize("case", ["deny", "disconnect", "revoke", "session", "expired", "card", "run",
                                  "credential", "policy", "pending", "workflow", "reviewers", "failed_get"])
def test_denial_or_changes_while_waiting_never_send_a_review(service, github, case):
    svc, tray, clock, *_ = service
    with connected(svc, VIA_URL) as receive:
        rid = receive()["id"]
        assert not grants.Grants(svc.cfg, now=svc.now).handle({"op": "open"}, svc.owner)["ids"]
        if case != "disconnect":
            with svc._lock:
                if case == "revoke":
                    svc.handle({"op": "revoke", "id": rid}, svc.owner)
                else:
                    svc.handle(signed(svc, tray, rid, "deny" if case == "deny" else "approve"), svc.owner)
                if case == "session":
                    github.agent["widget"] = "abcd"
                if case == "expired":
                    clock[0] += 61
                if case == "card":
                    svc.state["requests"][-1]["reason"] = "different"
                if case == "run":
                    github.run["display_title"] = TITLE.replace(REVISION, "c" * 40)
                if case == "credential":
                    github.saved["token"] = "changed"
                if case == "policy":
                    github.route["source"] = "unit/changed"
                if case == "pending":
                    github.pending["wait_timer_started_at"] = "changed"
                if case == "workflow":
                    github.run["workflow_id"] += 1
                if case == "reviewers":
                    github.rule["reviewers"].append({"type": "Team"})
                if case == "failed_get":
                    github.routes[WAITING] = OSError(PRIVATE)
            result = receive()
            assert "error" in result or result["state"] in ("denied", "revoked", "expired")
            assert PRIVATE not in str(result)
    if case == "deny":
        assert result == {"state": "denied"}
        with connected(grants.Grants(svc.cfg), MSG, "again.sock") as again:
            assert "already" in again()["error"]
    assert not github.writes and not svc.public()["grants"]


@pytest.mark.parametrize("case", ["lost", "wrong_sha", "other_repo", "wrong_env", "empty", "two"])
def test_uncertain_post_is_spent_before_restart(service, github, case):
    svc, key, *_ = service
    if case == "lost":
        github.post = OSError(PRIVATE)
    elif case == "empty":
        github.post = []
    elif case == "two":
        github.post *= 2
    else:
        github.post[0][{"wrong_sha": "sha", "other_repo": "repository_url", "wrong_env": "environment"}[case]] = PRIVATE
    with connected(svc, MSG) as receive:
        svc.handle(signed(svc, key, receive()["id"]), svc.owner)
        assert receive() == {"error": release.UNCONFIRMED}
    with connected(grants.Grants(svc.cfg), VIA_URL, "again.sock") as again:
        assert "already" in again()["error"]
    assert len(github.writes) == 1 and svc.public()["requests"][-1]["state"] == "unconfirmed"
    assert PRIVATE not in json.dumps(svc.state)


@pytest.mark.parametrize("patch", [
    {"id": 1235}, {"status": "in_progress"}, {"status": "completed"}, {"conclusion": "cancelled"},
    {"event": "push"}, {"run_attempt": 2}, {"run_attempt": True}, {"head_sha": "c" * 40},
    {"path": ".github/workflows/other.yml"}, {"head_branch": "dev"}, {"ref": "refs/tags/main"},
    {"head_commit": {"id": "c" * 40}}, {"ref_type": "tag"},
    {"actor": {"id": 3, "login": "another", "type": "User"}},
    {"triggering_actor": {"id": 13, "login": "dispatcher", "type": "User"}},
    {"repository": {"full_name": "unit/other"}}, {"head_repository": {"full_name": "unit/fork"}},
    {"html_url": URL + "/attempts/2"}, {"inputs": {}}, {"inputs": None},
    *({"display_title": title} for title in [
        TITLE[:-1], TITLE[:-4] + "...", TITLE + " ", TITLE + "\n", TITLE.replace(" ", "  ", 1),
        TITLE.replace("production", "preview", 1), TITLE.replace("tester", "unknown"),
        TITLE.replace("production prod-worker", "review prod-worker"), TITLE.replace("unit.example", "other.example"),
        TITLE.replace("site", "other"), TITLE.replace("prod-worker", "preview"), TITLE.replace(REVISION, "abc123"),
    ]),
])
def test_run_mismatch_rejected_before_tap(service, github, patch):
    github.run.update(patch)
    with connected(service[0], MSG) as receive:
        assert "error" in receive()
    assert not github.writes and not service[0].public()["requests"]


@pytest.mark.parametrize("case", ["missing_pin", "short_pin", "owner", "reviewer", "rule", "eligibility",
                                  "extra", "absent", "environment", "environment_id", "private", "default",
                                  "repo_id", "redirect", "agent", "credential"])
def test_wrong_policy_identity_or_protection_cannot_prompt(service, github, case, monkeypatch):
    svc = service[0]
    if case == "missing_pin":
        github.route.pop("executor_sha")
    if case == "short_pin":
        github.route["executor_sha"] = PIN[:7]
    if case == "owner":
        github.routes["/user"]["id"] += 1
    if case == "reviewer":
        github.pending["reviewers"][0]["reviewer"]["login"] = "other"
    if case == "rule":
        github.rule.update(reviewers=[{"type": "Team"}])
    if case == "eligibility":
        github.pending["current_user_can_approve"] = False
    if case == "extra":
        github.routes[WAITING] *= 2
    if case == "absent":
        github.routes[WAITING] = []
    if case == "environment":
        github.pending["environment"]["name"] = "staging"
    if case == "environment_id":
        github.pending["environment"]["id"] += 1
    if case == "private":
        github.routes[BASE]["private"] = False
    if case == "default":
        github.routes[BASE]["default_branch"] = "dev"
    if case == "repo_id":
        github.routes[BASE]["id"] += 1
    if case == "redirect":
        github.status = 302
    if case == "agent":
        github.agent = None
    if case == "credential":
        monkeypatch.setattr(release, "credential", one_shot.credential)
        monkeypatch.setenv("GH_TOKEN", PRIVATE)
        monkeypatch.setenv("GITHUB_TOKEN", PRIVATE)
    with connected(svc, MSG) as receive:
        result = receive()
        assert "error" in result and PRIVATE not in str(result)
    if case in ("agent", "credential", "missing_pin", "short_pin"):
        assert not github.reads
    if case == "redirect":
        assert github.reads == ["/user"]
    assert not svc.public()["requests"] and not github.writes


@pytest.mark.parametrize("msg", [
    {**MSG, "token": PRIVATE}, {**MSG, "run_id": True}, {**MSG, "project": "../other"},
    {**MSG, "version": VERSION}, {**MSG, "url": URL}, {**MSG, "project": "unregistered"},
    {"op": release.LIST, "project": "site", "path": "no"},
    *({"op": release.KIND, "url": u} for u in
      (URL + "?query", URL + "/attempts/1", URL.replace("github.com", "github.com@other.example"),
       URL.replace(REPO, "unit/other"), URL.replace("https", "http"))),
])
def test_only_registered_locators_accepted(service, github, msg):
    with connected(service[0], msg) as receive:
        assert "error" in receive()
    assert not github.reads and not service[0].public()["requests"]


@pytest.mark.parametrize("decision", ["approve", "deny"])
def test_cli_waits_on_original_socket_for_rollback(service, github, decision, capsys, monkeypatch):
    svc, key, *_ = service
    github.run["display_title"] = TITLE.replace("production", "rollback", 1)
    github.run["inputs"] = {"project": "site", "actor": "tester", "action": "rollback", "target": "production",
                            "source": "unit/source", "branch": "main", "worker": "prod-worker",
                            "hostname": "unit.example", "version": VERSION, "revision": REVISION}

    def submit(msg, *, pending):
        def decide(row):
            pending(row)
            assert "Roll back" in svc.public()["requests"][-1]["reason"]
            svc.handle(signed(svc, key, row["id"], decision), svc.owner)

        return grants.call(msg, pending=decide)

    monkeypatch.setattr(grants_cli, "call", submit)
    with socketserver.ThreadingUnixStreamServer(svc.cfg["socket"], grants.handler_for(svc)) as server:
        server.timeout = 5
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        approving = decision == "approve"
        code = grants_cli.main(["release", URL] if approving else ["release", "site", "1234"])
        thread.join()
    assert code == (0 if approving else 3)
    pending, final = map(json.loads, capsys.readouterr().out.splitlines())
    assert pending["state"] == "pending"
    assert final == {"state": "reviewed" if approving else "denied"} and len(github.writes) == int(approving)


def test_discovery_is_read_only_and_checks_full_details_across_pages(service, github, capsys):
    svc = service[0]
    github.routes[LIST + "1"] = {"total_count": 101, "workflow_runs": [
        {**github.run, "display_title": "preview"} for _ in range(100)]}
    github.routes[LIST + "2"] = {"total_count": 101, "workflow_runs": [github.run]}
    with socketserver.ThreadingUnixStreamServer(svc.cfg["socket"], grants.handler_for(svc)) as server:
        server.timeout = 5
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        assert grants_cli.main(["releases", "site"]) == 0
        thread.join()
    item, = json.loads(capsys.readouterr().out)["releases"]
    assert (item["state"], item["run_id"], item["url"], item["version"]) == ("waiting", 1234, URL, VERSION)
    assert github.reads == ["/user", LIST + "1", LIST + "2", BASE, ENV, WAITING, RUN]
    github.pending["current_user_can_approve"] = False
    with connected(svc, {"op": release.LIST}) as receive:
        assert receive() == {"releases": []}
    assert not github.writes and not svc.public()["requests"]


def test_private_regular_file_only(tmp_path: Path):
    path = tmp_path / "private.json"
    path.write_text(json.dumps({"token": PRIVATE}))
    path.chmod(0o640)
    with pytest.raises(release.Refused):
        one_shot.credential(path)
    link = tmp_path / "link"
    link.symlink_to(path)
    with pytest.raises(OSError):
        one_shot.credential(link)
    path.chmod(0o600)
    (tmp_path / "hard").hardlink_to(path)
    with pytest.raises(release.Refused):
        one_shot.credential(path)


def test_third_provider_uses_its_own_key_and_frozen_operation(service, monkeypatch):
    cfg, key = service[0].cfg, service[1]
    cfg["kinds"]["unit"] = {"label": "Unit", "what": "one test", "env": []}
    cfg["unit_policy"] = {"apply_minutes": 1}
    writes = []
    change = SimpleNamespace(review="Review", key="4/1234", binding=lambda agent: agent, apply=writes.append)
    provider = SimpleNamespace(KIND="unit", POLICY="unit_policy", TITLE="Test?", NOTICE="Review",
                               RESULT="done", UNCONFIRMED="Unknown", FAILED="Failed",
                               prepare=lambda *_: (change, "unit"))
    monkeypatch.setitem(grants.ONE_SHOTS, "unit", provider)
    svc = grants.Grants(cfg)
    svc.state["decisions"] = {"github-release:4/1234": "denied"}
    with connected(svc, {"op": "unit"}) as receive:
        svc.handle(signed(svc, key, receive()["id"]), svc.owner)
        assert receive() == {"state": "done"}
    assert writes == ["unit"] and svc.state["decisions"]["unit:4/1234"] == "done"
    assert not svc.public()["grants"]
