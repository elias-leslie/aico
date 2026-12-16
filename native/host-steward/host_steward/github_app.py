"""Exchange a root-held GitHub App key for one private release repository token."""

from __future__ import annotations

import http.client
import json
import re
from datetime import UTC, datetime, timedelta

from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from host_steward.github_release import REPO, valid_id
from host_steward.one_shot import FAILURES, Refused, canonical, unique_fields
from host_steward.webauthn import b64url

FAILED = "Could not verify the GitHub App installation and its private release repository access."
CONTENTS = {"contents": "write"}
PERMISSIONS = {**CONTENTS, "metadata": "read"}
CLOCK_SKEW = timedelta(minutes=1)


def _jwt(saved: dict) -> str:
    key = serialization.load_pem_private_key(saved["private_key"].encode(), password=None)
    if not isinstance(key, rsa.RSAPrivateKey):
        raise TypeError
    # GitHub recommends backdating iat one minute for clock drift and limits JWTs to ten minutes.
    issued = int((datetime.now(UTC) - CLOCK_SKEW).timestamp())
    claims = {"iss": str(saved["app_id"]), "iat": issued, "exp": issued + 600}
    header = b64url(canonical({"alg": "RS256", "typ": "JWT"}).encode())
    message = f"{header}.{b64url(canonical(claims).encode())}"
    signature = key.sign(message.encode(), padding.PKCS1v15(), hashes.SHA256())
    return f"{message}.{b64url(signature)}"


def _request(api: dict, jwt: str, path: str, body: dict | None = None) -> dict:
    headers = {"Authorization": f"Bearer {jwt}", "Accept": "application/vnd.github+json",
               "User-Agent": "Aico-collab-release", "X-GitHub-Api-Version": api["api_version"],
               "Content-Type": "application/json"}
    conn = http.client.HTTPSConnection(api["api_host"], timeout=api["timeout_seconds"])
    try:
        conn.request("GET" if body is None else "POST", path,
                     None if body is None else canonical(body), headers)
        reply = conn.getresponse()
        if reply.status != (200 if body is None else 201):
            raise ValueError
        return json.loads(reply.read(), object_pairs_hook=unique_fields)
    finally:
        conn.close()


def installation_token(api: dict, policy: dict, saved: dict) -> str:
    """Constrain both the installation and the minted token. Never follow provider URLs."""
    try:
        repo, rid = policy["repository"], policy["repository_id"]
        if (not REPO.fullmatch(repo) or not valid_id(rid) or not valid_id(saved["repository_id"])
                or saved["repository_id"] != rid or not valid_id(saved["app_id"])
                or not isinstance(saved["app_slug"], str) or not saved["app_slug"].strip()):
            raise ValueError
        jwt = _jwt(saved)
        installation = _request(api, jwt, f"/repos/{repo}/installation")
        iid, account = installation["id"], installation["account"]
        if (not valid_id(iid) or not valid_id(installation["app_id"])
                or installation["app_id"] != saved["app_id"] or installation["app_slug"] != saved["app_slug"]
                or account["type"] != "Organization" or account["login"] != repo.split("/")[0]
                or installation["target_type"] != "Organization" or not valid_id(account["id"])
                or not valid_id(installation["target_id"]) or installation["target_id"] != account["id"]
                or installation["repository_selection"] != "selected" or installation["suspended_at"] is not None
                or installation["permissions"] != PERMISSIONS):
            raise ValueError
        reply = _request(api, jwt, f"/app/installations/{iid}/access_tokens",
                         {"repository_ids": [rid], "permissions": CONTENTS})
        repos, token = reply["repositories"], reply["token"]
        expires = datetime.fromisoformat(reply["expires_at"])
        now = datetime.now(UTC)
        # GitHub may omit the implicit metadata read permission in the token response.
        if (reply["permissions"] not in (CONTENTS, PERMISSIONS) or reply["repository_selection"] != "selected"
                or not isinstance(repos, list) or len(repos) != 1 or not valid_id(repos[0]["id"])
                or repos[0]["id"] != rid or repos[0]["full_name"] != repo or repos[0]["private"] is not True
                or not now < expires <= now + timedelta(hours=1) + CLOCK_SKEW
                or not re.fullmatch(r"[!-~]+", token)):
            raise ValueError
        return token
    except FAILURES + (UnsupportedAlgorithm, OverflowError):
        raise Refused(FAILED) from None
