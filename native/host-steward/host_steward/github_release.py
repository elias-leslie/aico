"""Review one production deployment. The agent supplies only a GitHub run locator."""

from __future__ import annotations

import http.client
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from host_steward.one_shot import Refused, credential, digest, unique_fields

KIND = "github-release"
LIST = "github-releases"
POLICY = "github"
TITLE = "Approve this production release?"
NOTICE = "Review one pending GitHub production run."
RESULT = "reviewed"
UNCONFIRMED = "GitHub review unconfirmed. Check the run in Actions."
FAILED = "Could not verify the production request with GitHub."

SLUG = re.compile(r"[a-z][a-z0-9-]*")
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9][A-Za-z0-9._-]*")
COMMIT = re.compile(r"[0-9a-f]{40}")
VERSION = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
RUN_URL = re.compile(rf"https://github\.com/({REPO.pattern})/actions/runs/([1-9][0-9]*)")


class Mismatch(Refused):
    """An ineligible run. Discovery can skip it without hiding transport failures."""


def valid_id(value: Any) -> bool:
    return type(value) is int and value > 0


def identity(user: dict, pin: dict) -> bool:
    return (valid_id(pin["id"]) and valid_id(user["id"]) and user["id"] == pin["id"]
            and user["type"] == "User" and user["login"] == pin["login"])


def sole_owner(reviewers: list, owner: dict) -> bool:
    return (isinstance(reviewers, list) and len(reviewers) == 1 and reviewers[0]["type"] == "User"
            and identity(reviewers[0]["reviewer"], owner))


class Client:
    """No redirects, proxies, child process, caller headers or retries."""

    def __init__(self, policy: dict, token: str):
        self.policy = policy
        self.headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                        "Content-Type": "application/json", "X-GitHub-Api-Version": policy["api_version"],
                        "User-Agent": "Aico-release-review"}

    def request(self, path: str, body: dict | None = None) -> Any:
        conn = http.client.HTTPSConnection(self.policy["api_host"], timeout=self.policy["timeout_seconds"])
        try:
            conn.request("GET" if body is None else "POST", path,
                         None if body is None else json.dumps(body), self.headers)
            response = conn.getresponse()
            if response.status != 200:
                raise Refused("GitHub refused the production review request.")
            return json.loads(response.read(), object_pairs_hook=unique_fields)
        finally:
            conn.close()


def settings(cfg: dict) -> dict:
    policy = cfg[POLICY]
    try:
        saved = credential(Path(cfg["token_dir"]) / policy["credential"])
        if (not saved["projects"] or not isinstance(saved["projects"], dict)
                or not re.fullmatch(r"\S+", saved["token"])):
            raise ValueError
        for name, route in saved["projects"].items():
            if (not SLUG.fullmatch(name) or not REPO.fullmatch(route["repository"])
                    or not valid_id(route["repository_id"]) or not SLUG.fullmatch(route["ref"])
                    or not re.fullmatch(r"[A-Za-z0-9_.-]+\.ya?ml", route["workflow"])
                    or not COMMIT.fullmatch(route["executor_sha"])
                    or not isinstance(route["actors"], dict) or not route["actors"]
                    or not REPO.fullmatch(route["source"]) or not SLUG.fullmatch(route["branch"])
                    or route["source"].lower() == route["repository"].lower()
                    or not SLUG.fullmatch(route["worker"])
                    or not re.fullmatch(r"(?:[a-z0-9][a-z0-9-]*\.)+[a-z]+", route["hostname"])):
                raise ValueError
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        raise Refused("Missing or invalid private release policy, executor pin or owner credential.") from None
    return saved


def connect(cfg: dict, saved: dict) -> Client:
    client = Client(cfg[POLICY], saved["token"])
    if not identity(client.request("/user"), saved["owner"]):
        raise Refused("The release credential does not belong to the configured owner.")
    return client


@dataclass(frozen=True)
class Release:
    repository: str
    repository_id: int
    run_id: int
    environment_id: int
    executor_sha: str
    ref: str
    login: str
    inputs: dict[str, str]
    proof: str

    @property
    def key(self) -> str:
        return f"{self.repository_id}/{self.run_id}"

    @property
    def url(self) -> str:
        return f"https://github.com/{self.repository}/actions/runs/{self.run_id}"

    @property
    def review(self) -> str:
        data = self.inputs
        verb = "Roll back" if data["action"] == "rollback" else "Release"
        return (f"{verb} {data['project']} on {data['hostname']} (production Worker {data['worker']}).\n"
                f"Version {data['version']}\n{data['source']} · {data['branch']} · {data['revision']}\n"
                f"Requested by {data['actor']} (@{self.login})\n{self.url}\n"
                f"Executor {self.ref} · {self.executor_sha}\n"
                "Approval lets this run change live traffic.")

    def binding(self, agent: str) -> str:
        return digest({**vars(self), "agent": agent})

    def apply(self, client: Client) -> None:
        path = f"/repos/{self.repository}/actions/runs/{self.run_id}/pending_deployments"
        reply = client.request(path, {"environment_ids": [self.environment_id], "state": "approved",
                                      "comment": f"Aico owner approved production run {self.run_id}."})
        if (not isinstance(reply, list) or len(reply) != 1 or reply[0]["environment"] != "production"
                or reply[0]["sha"] != self.executor_sha or reply[0]["ref"] not in (self.ref, f"refs/heads/{self.ref}")
                or not valid_id(reply[0]["id"])
                or reply[0]["repository_url"] != f"https://{client.policy['api_host']}/repos/{self.repository}"):
            raise Refused(UNCONFIRMED)


def request_inputs(run: dict, projects: dict, selected: str | None) -> dict[str, str]:
    # The REST run endpoint documents display_title, not dispatch inputs.
    # Never recover missing/truncated fields from defaults or caller text.
    fields = run["display_title"].split(" ")
    if len(fields) != 9 or fields[0] != "aico-v1":
        raise Mismatch("Expected a complete aico-v1 release title.")
    _, action, project, actor, target, worker, hostname, revision, version = fields
    route = projects.get(project)
    if (not route or (selected is not None and selected != project)
            or action not in ("production", "rollback") or target != "production"
            or not SLUG.fullmatch(actor) or actor not in route["actors"]
            or worker != route["worker"] or hostname != route["hostname"]
            or not COMMIT.fullmatch(revision) or not VERSION.fullmatch(version)):
        raise Mismatch("Incomplete or unexpected production release details.")
    inputs = {"action": action, "project": project, "actor": actor, "target": target, "worker": worker,
              "hostname": hostname, "revision": revision, "version": version,
              "source": route["source"], "branch": route["branch"]}
    if "inputs" in run and run["inputs"] != inputs:
        raise Mismatch("Dispatch inputs do not match the production request.")
    return inputs


def verify(saved: dict, client: Client, repository: str, rid: int, project: str | None) -> Release:
    base = f"/repos/{repository}"
    path = f"{base}/actions/runs/{rid}"
    repo = client.request(base)
    env = client.request(f"{base}/environments/production")
    rules = [rule for rule in env["protection_rules"] if rule["type"] == "required_reviewers"]
    owner = saved["owner"]
    if (not valid_id(env["id"]) or env["name"] != "production" or len(rules) != 1
            or not sole_owner(rules[0]["reviewers"], owner)):
        raise Mismatch("Production must require the owner as sole reviewer.")
    pending = client.request(f"{path}/pending_deployments")
    if (not isinstance(pending, list) or len(pending) != 1
            or pending[0]["current_user_can_approve"] is not True
            or pending[0]["environment"]["name"] != "production"
            or not valid_id(pending[0]["environment"]["id"]) or pending[0]["environment"]["id"] != env["id"]
            or not sole_owner(pending[0]["reviewers"], owner)):
        raise Mismatch("No single production deployment awaiting this owner.")

    # Review is addressed by run ID, not attempt. Read the attempt last.
    # The pinned job must independently enforce the full ref and first attempt.
    run = client.request(path)
    inputs = request_inputs(run, saved["projects"], project)
    route = saved["projects"][inputs["project"]]
    actor = route["actors"][inputs["actor"]]
    ref, sha = route["ref"], route["executor_sha"]
    if (repository != route["repository"] or not valid_id(run["id"]) or run["id"] != rid
            or run["html_url"] != f"https://github.com/{repository}/actions/runs/{rid}"
            or run["event"] != "workflow_dispatch" or run["head_branch"] != ref
            or run.get("ref_type", "branch") != "branch"
            or run.get("ref", f"refs/heads/{ref}") != f"refs/heads/{ref}"
            or ("head_commit" in run and run["head_commit"]["id"] != sha)
            or run["path"] != f".github/workflows/{route['workflow']}" or run["head_sha"] != sha
            or not valid_id(run["workflow_id"]) or not valid_id(run["run_attempt"]) or run["run_attempt"] != 1
            or run["status"] != "waiting" or run["conclusion"] is not None
            or not all(identity(run[k], actor) for k in ("actor", "triggering_actor"))):
        raise Mismatch("Run, executor, actor or first waiting attempt does not match the production policy.")
    if (any(r["full_name"] != repository or r["private"] is not True or not valid_id(r["id"])
            or r["id"] != route["repository_id"] for r in (repo, run["repository"], run["head_repository"]))
            or repo["archived"] is not False or repo["default_branch"] != ref):
        raise Mismatch("Expected the configured private executor and default branch.")
    proof = digest({"policy": saved, "run": run, "environment": env, "pending": pending})
    return Release(repository, repo["id"], rid, env["id"], sha, ref, actor["login"], inputs, proof)


def prepare(cfg: dict, msg: dict) -> tuple[Release, Client]:
    if msg.get("op") != KIND:
        raise Refused("Expected a release request.")
    if set(msg) == {"op", "project", "run_id"} and valid_id(msg["run_id"]) and SLUG.fullmatch(msg["project"]):
        project, rid = msg["project"], msg["run_id"]
        saved = settings(cfg)
        if project not in saved["projects"]:
            raise Refused("Unregistered release project.")
        repository = saved["projects"][project]["repository"]
    elif set(msg) == {"op", "url"} and (match := RUN_URL.fullmatch(msg["url"])):
        repository, rid, project = match[1], int(match[2]), None
        saved = settings(cfg)
        if not any(route["repository"] == repository for route in saved["projects"].values()):
            raise Refused("Unregistered executor repository.")
    else:
        raise Refused("Expected a project and run ID or a GitHub Actions run URL.")
    client = connect(cfg, saved)
    return verify(saved, client, repository, rid, project), client


def discover(cfg: dict, msg: dict) -> dict:
    if (msg.get("op") != LIST or set(msg) - {"op", "project"}
            or ("project" in msg and not SLUG.fullmatch(msg["project"]))):
        raise Refused("Expected an optional release project.")
    saved = settings(cfg)
    project = msg.get("project")
    projects = saved["projects"]
    if project is not None:
        if project not in projects:
            raise Refused("Unregistered release project.")
        projects = {project: projects[project]}
    client = connect(cfg, saved)
    workflows = {(r["repository"], r["workflow"], r["ref"]) for r in projects.values()}
    releases = {}
    for repository, workflow, ref in sorted(workflows):
        path = f"/repos/{repository}/actions/workflows/{workflow}/runs"
        query = f"status=waiting&event=workflow_dispatch&branch={ref}&per_page=100"
        page = 1
        while True:
            listing = client.request(f"{path}?{query}&page={page}")
            for entry in listing["workflow_runs"]:
                rid = entry["id"]
                if not valid_id(rid):
                    raise Refused(FAILED)
                try:
                    request_inputs(entry, projects, project)
                    release = verify(saved, client, repository, rid, project)
                except Mismatch:
                    continue
                releases[release.key] = {**release.inputs, "run_id": rid, "url": release.url}
            if page * 100 >= listing["total_count"]:
                break
            if page == 10:  # GitHub caps filtered lists at 1,000.
                raise Refused("Too many matching GitHub runs to verify the full list.")
            page += 1
    return releases
