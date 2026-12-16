"""Real signatures, staging and grant socket with a synthetic private channel."""

import base64
import hashlib
import json
from types import SimpleNamespace

import pytest
import test_host_steward_grants as fixtures
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from test_cloudflare_dns import connected
from test_host_steward_grants import enroll, phone_answer, phone_call, phone_fields, signed

from host_steward import collab_release as release
from host_steward import grants, grants_cli

resolved = fixtures.resolved
service = fixtures.service
MSG = {"op": release.KIND, "sequence": 4}
PRIVATE = "synthetic-credential"
REPO = "unit/collab"
BASE = f"/repos/{REPO}"


@pytest.fixture
def github(service, monkeypatch):
    svc = service[0]
    stage = svc.folder / "4"
    stage.mkdir(mode=0o700)
    signing = ed25519.Ed25519PrivateKey.generate()
    public = signing.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    policy = svc.cfg[release.POLICY]
    policy.update(stage_dir=str(svc.folder), repository_id=42, repository=REPO, apply_minutes=1,
                  public_key=base64.b64encode(public).decode(), channels={}, allow_initial=False)
    archive = b"synthetic archive"
    sha = hashlib.sha256(archive).hexdigest()
    payload = json.dumps({"format": "aico-collab-release-v1", "commit": "b" * 40, "sequence": 4,
                          "size": len(archive), "sha256": sha, "team": True})
    signature = base64.b64encode(signing.sign(release.DOMAIN + payload.encode())).decode()
    manifest = json.dumps({"payload": payload, "signature": signature}).encode()
    paths = [stage / f"{sha}.tar.gz", stage / release.MANIFEST]
    for path, body in zip(paths, [archive, manifest], strict=True):
        path.write_bytes(body)
        path.chmod(0o600)

    data = SimpleNamespace(
        repo={"full_name": REPO, "id": 42, "private": True, "archived": False, "fork": False},
        latest={"id": 3, "tag_name": "collab-3", "draft": False, "prerelease": False},
        draft={"id": 7, "tag_name": "collab-4", "draft": True, "prerelease": False, "assets": [],
               "upload_url": f"https://uploads.github.com{BASE}/releases/7/assets{{?name,label}}"},
        saved={"token": PRIVATE, "repository_id": 42}, archive=paths[0], manifest=paths[1], refs=[],
        written=[], digest=sha, mutate="", reads=[], releases=[], tags=[], errors={}, credentials=[],
    )

    class HTTPS:
        def __init__(self, host, timeout):
            assert timeout == svc.cfg["github"]["timeout_seconds"]
            self.host = host

        def request(self, method, path, body, headers):
            assert path.startswith(BASE)
            assert headers["Authorization"] == "Bearer " + data.saved["token"]
            path = path.removeprefix(BASE)
            uploading = path.startswith("/releases/7/assets?")
            assert self.host == ("uploads.github.com" if uploading else "api.github.com")
            self.status = 201 if method == "POST" else 200
            if method == "GET":
                assert body is None
                data.reads.append(path)
                self.status = data.errors.get(path, 200)
                self.reply = {"": data.repo, "/releases/latest": data.latest, "/releases/7": data.draft,
                              "/releases?per_page=2": data.releases, "/tags?per_page=2": data.tags,
                              "/git/matching-refs/tags/collab-4": data.refs}[path]
                return
            state = json.loads((svc.folder / "state.json").read_text())
            assert state["decisions"] == {"collab-release:42/collab-4": "unconfirmed"}
            data.written.append((method, path, body))
            if method == "POST" and path == "/releases":
                assert json.loads(body) == {"name": "collab-4", "tag_name": "collab-4", "draft": True}
                self.reply = data.draft
                data.releases.append(data.draft)
                if data.mutate == "extra draft":
                    data.releases.append({**data.draft, "id": 8})
                if data.mutate == "another release":
                    data.releases.append(data.latest)
                if data.mutate == "wrong draft":
                    data.releases[0] = {**data.draft, "id": 8}
                if data.mutate == "missing draft":
                    data.releases.clear()
                if data.mutate in ("matching tag", "extra tag"):
                    data.tags.append({"name": "collab-4"})
                if data.mutate in ("other tag", "extra tag"):
                    data.tags.append({"name": "other"})
                if data.mutate == "list failed":
                    data.errors["/tags?per_page=2"] = 404
            elif method == "POST" and uploading:
                assert headers["Content-Type"] == "application/octet-stream"
                name = path.split("?name=")[1]
                asset_digest = hashlib.sha256(body).hexdigest()
                self.reply = {"name": name, "digest": "sha256:" + asset_digest, "size": len(body), "state": "uploaded"}
                data.draft["assets"].append(self.reply)
                if data.mutate == "asset":
                    self.reply["digest"] = "other"
                if data.mutate == "concurrent":
                    data.latest["id"] += 1
                if data.mutate == "timeout":
                    raise OSError(PRIVATE)
            else:
                assert method == "PATCH" and path == "/releases/7"
                assert json.loads(body) == {"draft": False, "make_latest": "true"}
                self.reply = data.latest = {**data.draft, "draft": False}
                data.errors.pop("/releases/latest", None)
                if data.mutate == "readback":
                    data.latest["id"] += 1

        def getresponse(self):
            return SimpleNamespace(status=self.status, read=lambda: json.dumps(self.reply).encode())

        def close(self):
            pass

    monkeypatch.setattr(grants.attribution, "of_pid", lambda *_: {"kind": "agent", "tool": "Codex", "widget": "abc12345"})
    monkeypatch.setattr(release.http.client, "HTTPSConnection", HTTPS)
    def credential(path):
        data.credentials.append(path.name)
        return data.saved

    monkeypatch.setattr(release, "credential", credential)
    return data


@pytest.fixture
def initial(service, github):
    policy = service[0].cfg[release.POLICY]
    policy["channels"]["seeyousunday"] = {
        "repository": REPO, "repository_id": 42, "credential": "project.json",
        "stage_dir": policy["stage_dir"], "public_key": policy["public_key"], "allow_initial": True,
    }
    policy.update(repository="unit/default", repository_id=43, stage_dir="/not-the-stage", public_key="invalid")
    # GitHub has no latest release until the draft is published.
    github.errors["/releases/latest"] = 404
    return {**MSG, "channel": "seeyousunday"}


@pytest.mark.parametrize("mutation", ["", "matching tag"])
def test_first_release_requires_signed_approval_and_rechecks_only_its_own_draft(service, github, initial, mutation):
    svc, tray, *_ = service
    github.mutate = mutation
    with connected(svc, initial) as receive:
        rid = receive()["id"]
        svc.publish()
        card = svc.public()["requests"][-1]
        assert f"Publish collab-4 as the first private release of {REPO}." in card["reason"]
        assert "replacing" not in card["reason"] and not github.written
        svc.handle(signed(svc, tray, rid), svc.owner)
        assert receive() == {"state": "published"}
    assert github.credentials == ["project.json"] * 2
    assert github.reads.count("/releases?per_page=2") == github.reads.count("/tags?per_page=2") == 3
    assert github.reads.count("/releases/latest") == 1
    assert [method for method, _, _ in github.written] == ["POST", "POST", "POST", "PATCH"]
    assert not svc.public()["grants"]


@pytest.mark.parametrize("channel", ["", "unknown", "SeeYouSunday", "seeyousunday ", None, [], 1])
def test_channel_lookup_is_exact_with_no_fallback(service, github, initial, channel):
    with pytest.raises(release.Refused):
        release.prepare(service[0].cfg, {**initial, "channel": channel})
    assert not github.credentials and not github.reads


def test_unnamed_channel_requires_explicit_initial_permission(service, github):
    policy = service[0].cfg[release.POLICY]
    github.errors["/releases/latest"] = 404
    del policy["allow_initial"]
    with pytest.raises(release.Refused):
        release.prepare(service[0].cfg, MSG)
    assert github.reads == ["", "/releases/latest"]
    policy["allow_initial"] = True
    first, _ = release.prepare(service[0].cfg, MSG)
    assert first.previous is None
    github.refs.append({"ref": "refs/tags/collab-40"})
    with pytest.raises(release.Refused):
        release.prepare(service[0].cfg, MSG)


@pytest.mark.parametrize("field", ["credential", "repository", "repository_id", "stage_dir", "public_key"])
def test_channel_requires_its_own_complete_identity(service, github, initial, field):
    policy = service[0].cfg[release.POLICY]
    del policy["channels"]["seeyousunday"][field]
    with pytest.raises(release.Refused):
        release.prepare(service[0].cfg, initial)
    assert not github.credentials and not github.reads


@pytest.mark.parametrize("issue", ["no opt-in", "not boolean", "release 404", "tag 403", "invalid list",
                                   "prior tag", "draft", "prerelease", "repo", "credential"])
def test_first_release_fails_closed_before_asking(service, github, initial, issue):
    svc = service[0]
    policy = svc.cfg[release.POLICY]
    row = policy["channels"]["seeyousunday"]
    if issue == "no opt-in":
        policy["allow_initial"] = True
        del row["allow_initial"]
    if issue == "not boolean":
        row["allow_initial"] = 1
    if issue == "release 404":
        github.errors["/releases?per_page=2"] = 404
    if issue == "tag 403":
        github.errors["/tags?per_page=2"] = 403
    if issue == "prior tag":
        github.tags.append({"name": "unrelated"})
    if issue == "draft":
        github.releases.append(github.draft)
    if issue == "prerelease":
        github.releases.append({**github.latest, "prerelease": True})
    if issue == "invalid list":
        github.releases = {}
    if issue == "repo":
        github.repo["id"] += 1
    if issue == "credential":
        github.saved["repository_id"] += 1
    with pytest.raises(release.Refused):
        release.prepare(svc.cfg, initial)
    assert not github.written and not svc.public()["requests"]


def test_existing_stable_on_initial_enabled_channel_still_prevents_rollback(service, github, initial):
    github.errors.clear()
    github.releases.append(github.latest)
    github.latest["tag_name"] = "collab-5"
    with pytest.raises(release.Refused, match="higher sequence"):
        release.prepare(service[0].cfg, initial)


@pytest.mark.parametrize("mutation", ["tag", "release", "deny"])
def test_initial_approval_cannot_cover_a_changed_channel(service, github, initial, mutation):
    svc, tray, *_ = service
    with connected(svc, initial) as receive:
        rid = receive()["id"]
        if mutation == "tag":
            github.tags.append({"name": "another"})
        if mutation == "release":
            github.releases.append(github.latest)
            github.errors.clear()
        svc.handle(signed(svc, tray, rid, "deny" if mutation == "deny" else "approve"), svc.owner)
        result = receive()
        assert "error" in result or result["state"] == "denied"
    assert not github.written


@pytest.mark.parametrize("mutation", ["extra draft", "another release", "wrong draft", "missing draft",
                                      "other tag", "extra tag", "list failed"])
def test_first_release_loses_exclusivity_before_publish(service, github, initial, mutation):
    svc, tray, *_ = service
    github.mutate = mutation
    with connected(svc, initial) as receive:
        rid = receive()["id"]
        svc.handle(signed(svc, tray, rid), svc.owner)
        assert receive() == {"error": release.UNCONFIRMED}
    assert all(method != "PATCH" for method, _, _ in github.written)
    assert svc.state["decisions"] == {"collab-release:42/collab-4": "unconfirmed"}


def test_only_the_verified_pair_is_published_once_with_a_phone_tap(service, github):
    svc, tray, _, notices, rows = service
    key = ec.generate_private_key(ec.SECP256R1())
    fields = phone_fields(key)
    enroll(svc, tray, fields)
    with connected(svc, MSG) as receive:
        rid = receive()["id"]
        svc.publish()
        card = svc.public()["requests"][-1]
        assert card["mobile_approval"] and card["grant"] == release.KIND
        assert all(s in card["reason"] for s in (REPO, "collab-3", "collab-4", github.digest, "b" * 40))
        assert not github.written
        answer = phone_answer(svc, key, fields, rid)
        with svc._lock:
            assert phone_call(svc, fields, "answer", **answer)["state"] == "approved"
            assert not svc.public()["grants"]
            for op in ({"op": "use", "id": rid}, {"op": "request", "kind": release.KIND, "reason": "test"}):
                with pytest.raises(ValueError):
                    svc.handle(op, svc.owner)
        assert receive() == {"state": "published"}
    assert [method for method, _, _ in github.written] == ["POST", "POST", "POST", "PATCH"]
    for write, path in zip(github.written[1:3], [github.archive, github.manifest], strict=True):
        assert write[1:] == (f"/releases/7/assets?name={path.name}", path.read_bytes())
    svc.publish()
    assert github.reads.count("/git/matching-refs/tags/collab-4") == 2
    assert PRIVATE not in json.dumps([svc.public(), notices, rows, svc.state])
    assert [r["event"] for r in svc.public()["uses"][:3]] == ["published", "use", "approved"]


@pytest.mark.parametrize("change", ["deny", "credential", "manifest", "archive", "latest", "public"])
def test_recheck_before_consumption(service, github, change):
    svc, tray, *_ = service
    with connected(svc, MSG) as receive:
        rid = receive()["id"]
        if change == "credential":
            github.saved["token"] = "replacement"
        if change == "manifest":
            github.manifest.write_bytes(github.manifest.read_bytes() + b"\n")
        if change == "archive":
            github.archive.write_bytes(b"synthetic archives")
        if change == "latest":
            github.latest["id"] += 1
        if change == "public":
            github.repo["private"] = False
        svc.handle(signed(svc, tray, rid, "deny" if change == "deny" else "approve"), svc.owner)
        result = receive()
        assert "error" in result or result["state"] == "denied"
    assert not github.written and not svc.public()["grants"]


@pytest.mark.parametrize("issue", ["signature", "symlink", "hardlink", "tag", "rollback", "repo", "credential", "payload"])
def test_invalid_input_never_prompts(service, github, issue):
    svc = service[0]
    if issue == "signature":
        github.manifest.write_bytes(github.manifest.read_bytes().replace(b"b" * 40, b"c" * 40))
    if issue == "symlink":
        github.archive.symlink_to(github.archive.rename(svc.folder / "elsewhere"))
    if issue == "hardlink":
        (svc.folder / "link").hardlink_to(github.manifest)
    if issue == "tag":
        github.refs.append({"ref": "refs/tags/collab-4"})
    if issue == "rollback":
        github.latest["tag_name"] = "collab-5"
    if issue == "repo":
        github.repo["id"] += 1
    if issue == "credential":
        github.saved["repository_id"] += 1
    if issue == "payload":
        github.archive.write_bytes(b"synthetic Archive")
    for extra in ({}, {"path": "../"}, {"sequence": True}, {"repository": "another"}, {"token": PRIVATE}):
        with pytest.raises(release.Refused):
            release.prepare(svc.cfg, {**MSG, **extra})
    assert not github.written and not svc.public()["requests"]


@pytest.mark.parametrize("change", ["asset", "concurrent", "timeout", "redirect", "readback"])
def test_no_retries_or_credential_forwarding_on_ambiguous_write(service, github, change):
    svc, tray, *_ = service
    github.mutate = change
    if change == "redirect":
        github.draft["upload_url"] = "https://untrusted.example/other"
    with connected(svc, MSG) as receive:
        rid = receive()["id"]
        svc.handle(signed(svc, tray, rid), svc.owner)
        assert receive() == {"error": release.UNCONFIRMED}
    assert sum(method == "PATCH" for method, _, _ in github.written) == int(change == "readback")
    assert svc.state["decisions"] == {"collab-release:42/collab-4": "unconfirmed"}
    assert PRIVATE not in json.dumps(svc.state)


def test_app_channel_binds_the_stored_key_and_never_uses_the_default_token(service, github, initial, monkeypatch):
    svc, tray, *_ = service
    row = svc.cfg[release.POLICY]["channels"]["seeyousunday"]
    row["app_name"] = "Example updates"
    calls = []

    def issue(api, policy, saved):
        calls.append(saved["app_id"])
        assert policy["repository"] == REPO
        return PRIVATE

    monkeypatch.setattr(release, "private_record", lambda _: {"app_id": 3, "repository_id": 42})
    monkeypatch.setattr(release, "installation_token", issue)
    with connected(svc, initial) as receive:
        rid = receive()["id"]
        assert calls == [3] and not github.written
        svc.handle(signed(svc, tray, rid), svc.owner)
        assert receive() == {"state": "published"}
    assert calls == [3, 3] and not github.credentials
    assert PRIVATE not in json.dumps(svc.state)


def test_app_channel_cannot_fall_back_to_a_static_token(service, github, initial, monkeypatch):
    svc = service[0]
    svc.cfg[release.POLICY]["channels"]["seeyousunday"]["app_name"] = "Example updates"
    monkeypatch.setattr(release, "private_record", lambda _: {"repository_id": 43})
    with pytest.raises(release.Refused, match="Register"):
        release.prepare(svc.cfg, initial)
    assert not github.credentials and not github.reads


def test_cli_forwards_only_sequence_and_channel_and_leaves_duration_defaults_to_daemon(monkeypatch):
    requests = []

    def call(msg, **kwargs):
        requests.append(msg)
        return {"state": "published"}

    monkeypatch.setattr(grants_cli, "call", call)
    assert grants_cli.main(["collab-release", "4"]) == 0
    assert requests == [MSG]
    assert grants_cli.main(["collab-release", "4", "--channel", "seeyousunday"]) == 0
    assert requests[-1] == {**MSG, "channel": "seeyousunday"}
    args = ["request", "github-admin", "--reason", "Create repository"]
    assert grants_cli.main(args) == 0
    assert "minutes" not in requests[-1]
    assert grants_cli.main([*args, "--minutes", "2"]) == 0
    assert requests[-1]["minutes"] == 2
