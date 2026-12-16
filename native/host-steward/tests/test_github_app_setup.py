"""Private GitHub App registration, using a generated key and a synthetic conversion response."""

import hashlib
import json
import socket
import stat
from contextlib import closing
from http.client import HTTPConnection
from queue import Queue
from threading import Thread
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa

from host_steward import github_app_setup as setup
from host_steward.one_shot import Refused

API = {"api_host": "api.example.test", "api_version": "example-version", "timeout_seconds": 10}
POLICY = {"repository": "unit/collab", "repository_id": 42, "app_name": "Aico Private Releases"}
ORIGIN = "http://127.0.0.1:43512"
CODE = "a" * 40
STATE = "b" * 32
SLUG = "aico-private-releases"


def test_manifest_requests_only_a_private_contents_writer():
    fields = setup.manifest(POLICY, ORIGIN)
    assert fields["name"] == POLICY["app_name"]
    assert fields["public"] is False
    assert fields["hook_attributes"]["active"] is False
    assert fields["redirect_url"] == f"{ORIGIN}/callback"
    assert fields["default_permissions"] == {"contents": "write"}
    assert not fields.get("default_events")
    assert not fields.get("request_oauth_on_install")
    assert not fields.get("callback_urls")


def test_callback_returns_only_the_code_for_its_own_state():
    assert setup.callback(f"/callback?state={STATE}&code={CODE}", STATE) == CODE


@pytest.mark.parametrize("path", [
    f"/other?code={CODE}&state={STATE}",
    f"https://other.example.test/callback?code={CODE}&state={STATE}",
    f"/callback?code={CODE}&state=another",
    f"/callback?code={CODE}",
    f"/callback?code={CODE}&state={STATE}&state={STATE}",
    f"/callback?state={STATE}&code={CODE}&code={CODE}",
    f"/callback?state={STATE}",
    f"/callback?state={STATE}&code=",
    f"/callback?state={STATE}&code={CODE}%2Fextra",
])
def test_callback_refuses_ambiguous_or_misdirected_response(path):
    with pytest.raises(Refused):
        setup.callback(path, STATE)


def test_browser_checks_state_and_cookie_then_redirects_even_after_favicon(monkeypatch):
    prompts = Queue()
    monkeypatch.setattr(setup, "print", lambda line, **_: prompts.put(line), raising=False)
    parent, child = socket.socketpair()
    with parent, child:
        parent.settimeout(5)
        thread = Thread(target=setup.browser, args=(POLICY, child), daemon=True)
        thread.start()
        url = urlsplit(prompts.get(timeout=5).split()[1])
        assert url.hostname == "127.0.0.1" and url.port

        def get(path, cookie=""):
            # No automatic redirects. Both GitHub URLs are inspected only as text.
            with closing(HTTPConnection("127.0.0.1", url.port, timeout=5)) as conn:
                conn.request("GET", path, headers={"Cookie": cookie} if cookie else {})
                response = conn.getresponse()
                return response.status, response.headers, response.read().decode()

        status, headers, page = get("/")
        assert status == 200
        cookie = headers["Set-Cookie"].split(";")[0]
        name, state = cookie.split("=")
        assert name == "aico_app" and state
        assert f"https://github.com/organizations/unit/settings/apps/new?state={state}" in page
        path = f"/callback?code={CODE}&state={state}"
        assert get(f"/callback?code={CODE}&state=wrong", cookie)[0] == 404
        assert get(path)[0] == 403
        status, headers, _ = get(path, cookie)
        assert status == 303 and headers["Location"] == "/install"
        assert get("/favicon.ico")[0] == 404
        with parent.makefile("rb") as incoming:
            assert incoming.read(8192) == CODE.encode()
        parent.sendall(SLUG.encode())
        status, headers, _ = get("/install")
        assert status == 303 and headers["Location"] == f"https://github.com/apps/{SLUG}/installations/new"
        thread.join(5)
        assert not thread.is_alive()


def pem(key):
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                             serialization.NoEncryption()).decode()


@pytest.fixture(scope="module")
def generated_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


class Conversion(SimpleNamespace):
    def __repr__(self):
        return f"Conversion(status={self.status}, calls={self.calls})"


@pytest.fixture
def github(monkeypatch, generated_key, tmp_path):
    result = {
        "id": 73, "slug": SLUG, "name": POLICY["app_name"],
        "owner": {"login": "unit", "type": "Organization", "id": 17},
        "permissions": {"contents": "write", "metadata": "read"}, "public": False, "events": [],
        "pem": pem(generated_key), "client_secret": "unused-synthetic", "webhook_secret": "unused-synthetic",
    }
    data = Conversion(reply=result, status=201, calls=0, destination=tmp_path / "channel.json")

    class HTTPS:
        def __init__(self, host, timeout):
            assert host == API["api_host"] and timeout == API["timeout_seconds"]

        def request(self, method, path, body=None, headers=None):
            assert method == "POST" and path == f"/app-manifests/{CODE}/conversions"
            assert headers is not None and "authorization" not in {name.lower() for name in headers}
            assert headers["X-GitHub-Api-Version"] == API["api_version"]
            data.calls += 1

        def getresponse(self):
            return SimpleNamespace(status=data.status, read=lambda *_: json.dumps(data.reply).encode())

        def close(self):
            pass

    monkeypatch.setattr(setup.http.client, "HTTPSConnection", HTTPS)
    return data


@pytest.mark.parametrize("include_public", [True, False])
def test_registration_saves_only_the_bound_key_as_a_private_file(github, generated_key, include_public):
    if not include_public:
        del github.reply["public"]
    assert setup.register(API, POLICY, CODE, github.destination) == SLUG
    assert github.calls == 1
    info = github.destination.lstat()
    assert stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
    saved = json.loads(github.destination.read_text())
    fingerprint = hashlib.sha256(saved.pop("private_key").encode()).digest()
    assert fingerprint == hashlib.sha256(pem(generated_key).encode()).digest()
    assert saved == {"repository_id": 42, "app_id": 73, "app_slug": SLUG}


@pytest.mark.parametrize("change", [
    {"owner": {"login": "another", "type": "Organization", "id": 17}},
    {"owner": {"login": "UNIT", "type": "Organization", "id": 17}},
    {"slug": "../other"}, {"slug": "app/other"}, {"id": True}, {"id": 0}, {"id": "73"},
    {"public": True}, {"permissions": {"contents": "read"}}, {"events": ["push"]},
    {"permissions": {"contents": "write", "metadata": "read", "issues": "read"}},
    {"pem": "invalid"},
])
def test_registration_rejects_unexpected_identity_permissions_or_key(github, change):
    github.reply.update(change)
    with pytest.raises(Refused):
        setup.register(API, POLICY, CODE, github.destination)
    assert not github.destination.exists()


def test_registration_rejects_non_rsa_key(github):
    github.reply["pem"] = pem(ec.generate_private_key(ec.SECP256R1()))
    with pytest.raises(Refused):
        setup.register(API, POLICY, CODE, github.destination)
    assert not github.destination.exists()


@pytest.mark.parametrize("status", [302, 403, 500])
def test_conversion_does_not_follow_redirects_or_retry_errors(github, status):
    github.status = status
    with pytest.raises(Refused):
        setup.register(API, POLICY, CODE, github.destination)
    assert github.calls == 1 and not github.destination.exists()


@pytest.mark.parametrize("kind", ["file", "symlink", "dangling"])
def test_registration_never_replaces_a_file_or_follows_a_link(github, kind):
    path = github.destination
    target = path if kind == "file" else path.with_name("existing")
    if kind != "dangling":
        target.write_text("preserve")
    if path != target:
        path.symlink_to(target)
    with pytest.raises((Refused, FileExistsError)):
        setup.register(API, POLICY, CODE, path)
    if kind != "file":
        assert path.is_symlink()
    if kind == "dangling":
        assert not target.exists()
    else:
        fingerprint = hashlib.sha256(target.read_bytes()).digest()
        assert fingerprint == hashlib.sha256(b"preserve").digest()
