"""One owner-confirmed change of traffic to an existing Cloudflare Worker version.

No upload, DNS, account selection, or pass-through HTTP. Only the steward can see
the production credential. A collaborator request is never accepted as proof.
"""

import http.client
import json
import re
from dataclasses import dataclass
from pathlib import Path

from host_steward.one_shot import Refused, credential, digest, unique_fields

KIND = "worker-release"
POLICY = "worker_release"
TITLE = "Switch production traffic?"
NOTICE = "Review the production site, version and revision."
RESULT = "deployed"
UNCONFIRMED = "Production response unconfirmed. Check the active version before any other change."
FAILED = "Unable to verify this production Worker and its review version."
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
MESSAGE = re.compile(r"aico ([0-9a-f]{40}) ([0-9a-f]{64}) ([1-9][0-9]*)")
SLUG = re.compile(r"[a-z][a-z0-9-]*")


class Client:
    def __init__(self, cfg: dict, route: dict):
        self.cfg, self.route = cfg, route

    def request(self, worker: str, resource: str, body: dict | None = None):
        account = self.route["account"]
        api = "workers" if resource.startswith("versions?per_page=") else "scripts"
        path = f"/client/v4/accounts/{account}/workers/{api}/{worker}/{resource}"
        review = worker == self.route["review"]
        if (review and body is not None) or worker not in (self.route["worker"], self.route["review"]):
            raise Refused(FAILED)
        token = self.route["review_read" if review else "token"]
        conn = http.client.HTTPSConnection(self.cfg["api_host"], timeout=self.cfg["timeout_seconds"])
        try:
            conn.request("POST" if body else "GET", path, json.dumps(body) if body else None,
                         {"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
            response = conn.getresponse()
            if response.status not in (200, 201):
                raise Refused(FAILED)
            payload = json.loads(response.read(), object_pairs_hook=unique_fields)
            if payload["success"] is not True:
                raise Refused(FAILED)
            return payload["result"]
        finally:
            conn.close()


def deployments(client: Client, worker: str) -> list[str]:
    rows = client.request(worker, "deployments")["deployments"]
    if not rows:
        raise Refused("No active deployment. Configure the production site separately.")
    result = []
    for row in rows:
        versions = row["versions"]
        if len(versions) == 1 and versions[0]["percentage"] == 100 and UUID.fullmatch(versions[0]["version_id"]):
            result.append(versions[0]["version_id"])
        elif not result:
            raise Refused("The current traffic split requires separate review.")
    return result


def versions(client: Client, worker: str) -> dict[str, tuple[str, str, str]]:
    ids = {item["id"] for item in client.request(worker, "versions?deployable=true")["items"]}
    items = client.request(worker, "versions?per_page=100")
    valid = {}
    for item in items:
        version = item["id"]
        tag = MESSAGE.fullmatch((item.get("annotations") or {}).get("workers/message", ""))
        if tag and UUID.fullmatch(version) and version in ids:
            if version in valid:
                raise Refused(FAILED)
            valid[version] = (tag[1], tag[2], tag[3])
    return valid


@dataclass(frozen=True)
class Transfer:
    project: str
    action: str
    account: str
    worker: str
    hostname: str
    active: str
    version: str
    revision: str
    artifact: str
    build: str
    review_version: str | None

    @property
    def review(self) -> str:
        verb = "Roll back" if self.action == "rollback" else "Release"
        return (f"{verb} {self.project} on {self.hostname} ({self.worker}).\n"
                f"From {self.active} to {self.version} at 100% traffic.\n"
                f"Revision {self.revision} · build {self.build}\nArtifact {self.artifact}")

    def binding(self, agent: str) -> str:
        return digest({**vars(self), "agent": agent})

    def apply(self, client: Client) -> None:
        client.request(self.worker, "deployments", {
            "strategy": "percentage", "versions": [{"percentage": 100, "version_id": self.version}],
        })
        if deployments(client, self.worker)[0] != self.version:
            raise Refused(UNCONFIRMED)


def prepare(cfg: dict, msg: dict) -> tuple[Transfer, Client]:
    project, action, value = msg["project"], msg["action"], msg["value"]
    if (set(msg) != {"project", "op", "action", "value"} or msg["op"] != KIND or not SLUG.fullmatch(project)
            or action not in ("production", "rollback")
            or not (UUID.fullmatch(value) if action == "rollback" else re.fullmatch("[a-f0-9]{40}", value))):
        raise Refused("Use the full tested revision or a previously live version.")
    policy = cfg[POLICY]
    route = credential(Path(cfg["token_dir"]) / policy["credential"])
    worker, review, host = route["worker"], route["review"], route["hostname"]
    if (project != route["project"] or not re.fullmatch("[0-9a-f]{32}", route["account"])
            or worker == review or not SLUG.fullmatch(worker) or not SLUG.fullmatch(review)
            or not re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]+", host)):
        raise Refused(FAILED)
    client = Client(policy, route)
    for script in (review, worker):
        surface = client.request(script, "subdomain")
        if surface["enabled"] is not False or surface["previews_enabled"] is not False:
            raise Refused("Check the alternate Worker URLs.")
    history = deployments(client, worker)
    choices = versions(client, worker)
    reviewed = None
    if action == "production":
        reviewed = deployments(client, review)[0]
        proof = versions(client, review).get(reviewed)
        # Review and staging are separate runs. The bytes and source, not the
        # workflow run numbers, must match.
        matches = [v for v, meta in choices.items() if proof and meta[:2] == proof[:2] and meta[0] == value]
        if len(matches) != 1:
            raise Refused("No unique staged version matches the active review build.")
        version = matches[0]
    else:
        if value not in history[1:] or value not in choices:
            raise Refused("Select a verified version that previously served production traffic.")
        version = value
    if version == history[0]:
        raise Refused("The requested production version is already live.")
    sha, artifact, build = choices[version]
    return Transfer(project, action, route["account"], worker, host, history[0], version,
                    sha, artifact, build, reviewed), client
