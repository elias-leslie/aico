"""Real RSA signatures and an in-memory GitHub App installation exchange."""

import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa

from host_steward import github_app as app
from host_steward.one_shot import Refused
from host_steward.webauthn import unb64url

API = {"api_host": "api.example.test", "api_version": "example-version", "timeout_seconds": 9}
POLICY = {"repository": "Org/releases", "repository_id": 42}
TOKEN = "synthetic.installation-token"
REPO = {"id": 42, "full_name": "Org/releases", "private": True}
PERMISSIONS = {"contents": "write", "metadata": "read"}


def pem(key):
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                             serialization.NoEncryption()).decode()


@pytest.fixture(scope="module")
def signing_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture
def github(monkeypatch, signing_key):
    data = SimpleNamespace(
        saved={"repository_id": 42, "app_id": 31, "app_slug": "publisher", "private_key": pem(signing_key)},
        installation={"id": 55, "app_id": 31, "app_slug": "publisher", "target_type": "Organization",
                      "target_id": 7, "account": {"type": "Organization", "id": 7, "login": "Org"},
                      "repository_selection": "selected", "suspended_at": None, "permissions": PERMISSIONS,
                      "access_tokens_url": "https://elsewhere.example.test/ignore"},
        issued={"token": TOKEN, "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
                "repository_selection": "selected", "repositories": [REPO], "permissions": PERMISSIONS},
        calls=[], closed=0, status={"GET": 200, "POST": 201},
    )

    class HTTPS:
        def __init__(self, host, timeout):
            assert (host, timeout) == (API["api_host"], API["timeout_seconds"])

        def request(self, method, path, body, headers):
            data.calls.append((method, path, body, headers))
            self.method = method

        def getresponse(self):
            status = data.status[self.method]
            if isinstance(status, Exception):
                raise status
            payload = data.installation if self.method == "GET" else data.issued
            encoded = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
            return SimpleNamespace(status=status, read=lambda: encoded)

        def close(self):
            data.closed += 1

    monkeypatch.setattr(app.http.client, "HTTPSConnection", HTTPS)
    return data


@pytest.mark.parametrize("permissions", [PERMISSIONS, {"contents": "write"}])
def test_mint_only_for_this_repository(github, signing_key, permissions):
    github.issued["permissions"] = permissions
    before = int(datetime.now(UTC).timestamp())
    assert app.installation_token(API, POLICY, github.saved) == TOKEN
    after = int(datetime.now(UTC).timestamp())
    get, post = github.calls
    assert github.closed == 2
    assert get[:3] == ("GET", "/repos/Org/releases/installation", None)
    assert post[:2] == ("POST", "/app/installations/55/access_tokens")
    assert json.loads(post[2]) == {"repository_ids": [42], "permissions": {"contents": "write"}}
    headers = get[3]
    assert headers == post[3]
    assert headers["X-GitHub-Api-Version"] == API["api_version"]
    assert headers["Accept"] == "application/vnd.github+json"
    scheme, jwt = headers["Authorization"].split()
    assert scheme == "Bearer" and "=" not in jwt
    head, body, signature = jwt.split(".")
    signing_key.public_key().verify(unb64url(signature), f"{head}.{body}".encode(),
                                    padding.PKCS1v15(), hashes.SHA256())
    assert json.loads(unb64url(head)) == {"alg": "RS256", "typ": "JWT"}
    payload = json.loads(unb64url(body))
    assert payload["iss"] == "31"
    assert before - 60 <= payload["iat"] <= after - 60
    assert after < payload["exp"] <= before + 600


def refused(github, requests):
    with pytest.raises(Refused) as error:
        app.installation_token(API, POLICY, github.saved)
    assert str(error.value) == app.FAILED
    assert len(github.calls) == github.closed == requests


@pytest.mark.parametrize("change", [
    {"repository_id": 43}, {"app_id": True}, {"app_slug": ""}, {"private_key": "invalid"},
    {"private_key": pem(ec.generate_private_key(ec.SECP256R1()))},
])
def test_reject_wrong_credential_before_connecting(github, change):
    github.saved.update(change)
    refused(github, 0)


@pytest.mark.parametrize("change", [
    {"id": True}, {"app_id": 32}, {"app_slug": "different-app"}, {"target_type": "User"},
    {"account": {"type": "Organization", "login": "other", "id": 7}}, {"target_id": 8},
    {"repository_selection": "all"}, {"suspended_at": "2026-01-01T12:00:00Z"},
    {"permissions": {"contents": "read", "metadata": "read"}},
    {"permissions": {**PERMISSIONS, "issues": "read"}},
])
def test_reject_wrong_or_overbroad_installation_before_minting(github, change):
    github.installation.update(change)
    refused(github, 1)


@pytest.mark.parametrize("change", [
    {"repository_selection": "all"}, {"repositories": []}, {"repositories": [REPO, REPO]},
    {"repositories": [{**REPO, "private": False}]}, {"repositories": [{**REPO, "id": 41}]},
    {"repositories": [{**REPO, "full_name": "Org/other"}]}, {"permissions": {"contents": "read"}},
    {"permissions": {**PERMISSIONS, "administration": "write"}}, {"permissions": {"contents": "admin"}},
    {"permissions": {**PERMISSIONS, "metadata": "write"}}, {"token": ""}, {"token": TOKEN + "\n"},
    {"expires_at": "2001-01-01T00:00:00Z"}, {"expires_at": "2999-01-01T00:00:00Z"},
    {"expires_at": "2026-01-01"}, {"expires_at": None},
])
def test_reject_unusable_or_overbroad_token(github, change):
    github.issued.update(change)
    refused(github, 2)


@pytest.mark.parametrize("method,status", [("GET", 301), ("GET", 404), ("POST", 307),
                                             ("POST", 200), ("POST", OSError(TOKEN))])
def test_no_redirects_or_private_diagnostics(github, method, status, capsys):
    github.status[method] = status
    refused(github, 1 if method == "GET" else 2)
    assert capsys.readouterr() == ("", "")


def test_duplicate_token_fields_fail_closed(github):
    github.issued = b'{"token":"other",' + json.dumps(github.issued).encode()[1:]
    refused(github, 2)
