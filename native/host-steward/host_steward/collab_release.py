"""Publish exactly one signed Collab Aico package to its private GitHub channel."""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import os
import pwd
import re
import stat
from dataclasses import dataclass
from pathlib import Path

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_der_public_key

from host_steward.github_app import installation_token
from host_steward.github_release import COMMIT, REPO, valid_id
from host_steward.one_shot import Refused, credential, digest, private_record, unique_fields

KIND = "collab-release"
POLICY = "collab_release"
TITLE = "Publish a signed Aico update?"
NOTICE = "Review one private collaborator release."
RESULT = "published"
UNCONFIRMED = "Publication unconfirmed. Check the release and its assets on GitHub before continuing."
FAILED = "Could not verify the private Aico release channel."
INVALID = "Check the staged release number, signature, archive and file permissions."
MANIFEST = "collab-release.json"
DOMAIN = b"aico-collab-release-v1\n"


def read_file(directory: int, name: str, uid: int, limit: int) -> bytes:
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid
                or info.st_mode & 0o022 or not 0 < info.st_size <= limit):
            raise Refused(INVALID)
        data = stream.read(info.st_size + 1)
        if len(data) != info.st_size:
            raise Refused(INVALID)
        return data


def staged(policy: dict, sequence: int, uid: int) -> tuple[dict, dict[str, bytes]]:
    """Never run the packer, extract an archive or follow an agent-provided path as root."""
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    parent = os.open(policy["stage_dir"], flags)
    try:
        folder = os.open(str(sequence), flags, dir_fd=parent)
    finally:
        os.close(parent)
    try:
        info = os.fstat(folder)
        if info.st_uid != uid or info.st_mode & 0o022:
            raise Refused(INVALID)
        manifest = read_file(folder, MANIFEST, uid, 16384)
        envelope = json.loads(manifest, object_pairs_hook=unique_fields)
        if set(envelope) != {"payload", "signature"}:
            raise Refused(INVALID)
        key = load_der_public_key(base64.b64decode(policy["public_key"], validate=True))
        if not isinstance(key, Ed25519PublicKey):
            raise Refused(INVALID)
        payload = envelope["payload"]
        key.verify(base64.b64decode(envelope["signature"], validate=True), DOMAIN + payload.encode())
        data = json.loads(payload, object_pairs_hook=unique_fields)
        if (data["format"] != "aico-collab-release-v1" or not COMMIT.fullmatch(data["commit"])
                or not valid_id(data["sequence"]) or data["sequence"] != sequence
                or not re.fullmatch("[a-f0-9]{64}", data["sha256"])
                or not valid_id(data["size"]) or data["size"] > policy["max_archive_bytes"]
                or type(data["team"]) is not bool):
            raise Refused(INVALID)
        name = data["sha256"] + ".tar.gz"
        archive = read_file(folder, name, uid, data["size"])
        if len(archive) != data["size"] or hashlib.sha256(archive).hexdigest() != data["sha256"]:
            raise Refused(INVALID)
        return data, {name: archive, MANIFEST: manifest}
    finally:
        os.close(folder)


class Client:
    """Only the second, freshly verified snapshot is used for the uploads."""

    def __init__(self, api: dict, policy: dict, token: str, files: dict[str, bytes]):
        self.api, self.policy = api, policy
        self.token, self.files = token, files
        self.base = f"/repos/{self.policy['repository']}"

    def request(self, path: str, method: str = "GET", data: dict | bytes | None = None):
        upload = isinstance(data, bytes)
        host = self.policy["upload_host"] if upload else self.api["api_host"]
        headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/vnd.github+json",
                   "User-Agent": "Aico-collab-release", "X-GitHub-Api-Version": self.api["api_version"],
                   "Content-Type": "application/octet-stream" if upload else "application/json"}
        conn = http.client.HTTPSConnection(host, timeout=self.api["timeout_seconds"])
        try:
            conn.request(method, self.base + path, json.dumps(data) if isinstance(data, dict) else data, headers)
            reply = conn.getresponse()
            if reply.status != (201 if method == "POST" else 200):
                raise Refused(FAILED)
            return json.loads(reply.read(), object_pairs_hook=unique_fields)
        finally:
            conn.close()

    def channel(self, *, initial_draft: tuple[int, str] | None = None) -> tuple[int, str] | None:
        repo = self.request("")
        if (not valid_id(repo["id"]) or repo["id"] != self.policy["repository_id"]
                or repo["full_name"] != self.policy["repository"]
                or repo["private"] is not True or repo["fork"] is not False or repo["archived"] is not False):
            raise Refused(FAILED)
        if self.policy.get("allow_initial") is True:
            # Two results suffice to disprove an empty channel or a sole draft.
            # Never infer emptiness from a missing or inaccessible latest release.
            releases = self.request("/releases?per_page=2")
            if not isinstance(releases, list):
                raise Refused(FAILED)
            if initial_draft is not None:
                rid, tag = initial_draft
                if (len(releases) != 1 or not valid_id(releases[0]["id"]) or releases[0]["id"] != rid
                        or releases[0]["tag_name"] != tag or releases[0]["draft"] is not True
                        or releases[0]["prerelease"] is not False):
                    raise Refused(UNCONFIRMED)
                tags = self.request("/tags?per_page=2")
                if not isinstance(tags, list) or (tags and (len(tags) != 1 or tags[0]["name"] != tag)):
                    raise Refused(UNCONFIRMED)
                return None
            if not releases:
                if self.request("/tags?per_page=2") != []:
                    raise Refused(FAILED)
                return None
        latest = self.request("/releases/latest")
        if (latest["draft"] is not False or latest["prerelease"] is not False or not valid_id(latest["id"])
                or not re.fullmatch(r"collab-[1-9][0-9]*", latest["tag_name"])):
            raise Refused(FAILED)
        return latest["id"], latest["tag_name"]

    def verify_release(self, reply: dict, rid: int, tag: str, *, draft: bool) -> None:
        assets = reply["assets"]
        if (reply["id"] != rid or reply["tag_name"] != tag or reply["draft"] is not draft
                or reply["prerelease"] is not False or len(assets) != len(self.files)
                or {a["name"] for a in assets} != set(self.files)):
            raise Refused(UNCONFIRMED)
        for asset in assets:
            body = self.files[asset["name"]]
            if (asset["state"] != "uploaded" or asset["size"] != len(body)
                    or asset["digest"] != "sha256:" + hashlib.sha256(body).hexdigest()):
                raise Refused(UNCONFIRMED)


@dataclass(frozen=True)
class Release:
    repository: str
    repository_id: int
    previous: tuple[int, str] | None
    tag: str
    commit: str
    archive: str
    size: int
    team: bool
    proof: str

    @property
    def key(self) -> str:
        return f"{self.repository_id}/{self.tag}"

    @property
    def review(self) -> str:
        contents = "Aico and team tools" if self.team else "Aico only"
        action = (f"the latest private release of {self.repository}, replacing {self.previous[1]}"
                  if self.previous else f"the first private release of {self.repository}")
        return (f"Publish {self.tag} as {action}. Collaborators with automatic updates can install it.\n"
                f"{contents} · {self.size} bytes\nCommit {self.commit}\nSHA-256 {self.archive}")

    def binding(self, agent: str) -> str:
        return digest({**vars(self), "agent": agent})

    def apply(self, client: Client) -> None:
        draft = client.request("/releases", "POST", {"tag_name": self.tag, "name": self.tag, "draft": True})
        rid = draft["id"]
        path = f"/releases/{rid}"
        upload = f"https://{client.policy['upload_host']}{client.base}{path}/assets"
        if (not valid_id(rid) or draft["draft"] is not True or draft["tag_name"] != self.tag
                or draft["assets"] or draft["upload_url"] != upload + "{?name,label}"):
            raise Refused(UNCONFIRMED)
        for name, data in client.files.items():
            client.request(f"{path}/assets?name={name}", "POST", data)
        client.verify_release(client.request(path), rid, self.tag, draft=True)
        if client.channel(initial_draft=(rid, self.tag) if self.previous is None else None) != self.previous:
            raise Refused(UNCONFIRMED)
        client.request(path, "PATCH", {"draft": False, "make_latest": "true"})
        client.verify_release(client.request("/releases/latest"), rid, self.tag, draft=False)


def channel_policy(default: dict, msg: dict) -> dict:
    if "channel" not in msg:
        return {key: value for key, value in default.items() if key != "channels"}
    name = msg["channel"]
    channels = default.get("channels")
    if not isinstance(name, str) or not name or not isinstance(channels, dict):
        raise Refused(FAILED)
    row = channels.get(name)
    if not isinstance(row, dict):
        raise Refused(FAILED)
    # Never inherit an identity, credential, signing key, staging path or initial release permission.
    policy = {key: default.get(key) for key in ("upload_host", "max_archive_bytes")}
    policy.update(row)
    for key in ("repository", "credential", "stage_dir", "public_key", "upload_host"):
        value = policy.get(key)
        if not isinstance(value, str) or not value.strip():
            raise Refused(FAILED)
    if (not valid_id(policy.get("max_archive_bytes")) or not Path(policy["stage_dir"]).is_absolute()
            or Path(policy["credential"]).name != policy["credential"] or policy["credential"] == ".."):
        raise Refused(FAILED)
    return policy


def prepare(cfg: dict, msg: dict) -> tuple[Release, Client]:
    if (set(msg) - {"channel"} != {"op", "sequence"} or msg["op"] != KIND or not valid_id(msg["sequence"])):
        raise Refused("Expected a positive release sequence number.")
    policy = channel_policy(cfg[POLICY], msg)
    if not REPO.fullmatch(policy["repository"]) or not valid_id(policy.get("repository_id")):
        raise Refused(FAILED)
    try:
        data, files = staged(policy, msg["sequence"], pwd.getpwnam(cfg["owner"]).pw_uid)
    except (OSError, KeyError, TypeError, ValueError, AttributeError, InvalidSignature, UnsupportedAlgorithm):
        raise Refused(INVALID) from None
    use_app = "app_name" in policy
    try:
        path = Path(cfg["token_dir"]) / policy["credential"]
        saved = private_record(path) if use_app else credential(path)
        if (not valid_id(saved["repository_id"]) or saved["repository_id"] != policy["repository_id"]
                or (not use_app and not re.fullmatch(r"\S+", saved["token"]))):
            raise ValueError
    except (KeyError, OSError, ValueError):
        if use_app:
            raise Refused("Register the private GitHub App for this update channel first.") from None
        raise Refused("Missing or invalid dedicated collaborator release credential.") from None
    # Bind approval to the installation key. Approval revalidation mints a new short-lived token.
    token = installation_token(cfg["github"], policy, saved) if use_app else saved["token"]
    client = Client(cfg["github"], policy, token, files)
    previous = client.channel()
    tag = f"collab-{msg['sequence']}"
    if previous is not None and msg["sequence"] <= int(previous[1].removeprefix("collab-")):
        raise Refused("Choose a higher sequence than the latest stable release.")
    refs = client.request(f"/git/matching-refs/tags/{tag}")
    if (not isinstance(refs, list) or (previous is None and refs)
            or any(r["ref"] == f"refs/tags/{tag}" for r in refs)):
        raise Refused("That release tag is already in use.")
    proof = digest({"policy": policy, "credential": saved, "manifest": hashlib.sha256(files[MANIFEST]).hexdigest()})
    return Release(policy["repository"], policy["repository_id"], previous, tag, data["commit"],
                   data["sha256"], data["size"], data["team"], proof), client
