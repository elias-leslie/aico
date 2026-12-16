"""One-time GitHub App manifest handoff. Only the unprivileged child accepts HTTP."""

from __future__ import annotations

import html
import http.client
import json
import os
import pwd
import re
import secrets
import socket
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPrivateKey
from cryptography.hazmat.primitives.serialization import load_pem_private_key

from host_steward.collab_release import POLICY, channel_policy
from host_steward.github_release import REPO, valid_id
from host_steward.one_shot import FAILURES, Refused, unique_fields

FAILED = "Could not verify this private GitHub App. No release was published."
GITHUB = "https://github.com"


def manifest(policy: dict, origin: str) -> dict:
    return {
        "name": policy["app_name"],
        "url": f"{GITHUB}/{policy['repository']}",
        "redirect_url": origin + "/callback",
        "public": False,
        # GitHub requires a webhook URL whenever hook_attributes is present,
        # even when active is false. This app receives no webhook events.
        "default_permissions": {"contents": "write"},
        "default_events": [],
    }


def callback(path: str, state: str) -> str:
    url = urlsplit(path)
    query = parse_qs(url.query, keep_blank_values=True)
    if (url.scheme or url.netloc or url.path != "/callback" or url.fragment
            or len(query.get("state", [])) != 1 or not secrets.compare_digest(query["state"][0].encode(), state.encode())
            or len(query.get("code", [])) != 1 or not re.fullmatch(r"[a-zA-Z0-9_-]+", query["code"][0])):
        raise Refused(FAILED)
    return query["code"][0]


def register(api: dict, policy: dict, code: str, destination: Path) -> str:
    # The code, response and key never appear in logs, argv or a browser receipt.
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", code):
        raise Refused(FAILED)
    conn = http.client.HTTPSConnection(api["api_host"], timeout=api["timeout_seconds"])
    try:
        conn.request("POST", f"/app-manifests/{code}/conversions", headers={
            "Accept": "application/vnd.github+json", "User-Agent": "Aico-collab-release",
            "X-GitHub-Api-Version": api["api_version"],
        })
        response = conn.getresponse()
        if response.status != 201:
            raise Refused(FAILED)
        app = json.loads(response.read(), object_pairs_hook=unique_fields)
        slug = app["slug"]
        owner = policy["repository"].split("/")[0]
        if (app["owner"]["login"] != owner or not valid_id(app["id"])
                or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", slug)
                or app.get("public", False) is not False or app.get("events")
                or app["permissions"] not in ({"contents": "write", "metadata": "read"}, {"contents": "write"})
                or not isinstance(load_pem_private_key(app["pem"].encode(), None), RSAPrivateKey)):
            raise Refused(FAILED)
        record = {"app_id": app["id"], "app_slug": slug, "repository_id": policy["repository_id"],
                  "private_key": app["pem"]}
        fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as output:
            output.write(json.dumps(record).encode())
        return slug
    except FAILURES + (UnsupportedAlgorithm,):
        raise Refused(FAILED) from None
    finally:
        conn.close()


def browser(policy: dict, pipe: socket.socket) -> None:
    state = secrets.token_hex(32)
    org = policy["repository"].split("/")[0]
    submitted = False
    finished = False

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args):
            pass

        def do_GET(self):
            nonlocal submitted, finished
            if self.headers.get("Host") != address:
                return self.send_error(403)
            if self.path == "/":
                data = html.escape(json.dumps(manifest(policy, "http://" + address)))
                action = f"{GITHUB}/organizations/{org}/settings/apps/new?state={state}"
                body = (f'<!doctype html><title>Aico updates</title><form method="post" action="{action}">'
                        f'<input type="hidden" name="manifest" value="{data}">'
                        '<button>Continue to GitHub</button></form>').encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Security-Policy", f"default-src 'none'; form-action {GITHUB}; frame-ancestors 'none'")
                self.send_header("Set-Cookie", f"aico_app={state}; HttpOnly; SameSite=Lax; Path=/callback")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Referrer-Policy", "no-referrer")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/install" and submitted:
                slug = pipe.recv(1024).decode()
                finished = True
                if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", slug):
                    return self.send_error(502, FAILED)
                self.redirect(f"{GITHUB}/apps/{slug}/installations/new")
                return
            try:
                code = callback(self.path, state)
            except ValueError:
                return self.send_error(404)
            if submitted or f"aico_app={state}" not in self.headers.get("Cookie", "").split("; "):
                return self.send_error(403)
            submitted = True
            self.redirect("/install")
            pipe.sendall(code.encode())
            pipe.shutdown(socket.SHUT_WR)

        def redirect(self, target: str):
            self.send_response(303)
            self.send_header("Location", target)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()

    class Local(HTTPServer):
        def handle_error(self, request, client_address):
            pass  # No tracebacks from a request that may carry a code.

    with Local(("127.0.0.1", 0), Handler) as server:
        address = f"127.0.0.1:{server.server_port}"
        print(f"Open http://{address}/ on this workstation. Select only {policy['repository']} during installation.",
              flush=True)
        while not finished:
            server.handle_request()


def provision(cfg: dict, channel: str) -> None:
    policy = channel_policy(cfg[POLICY], {"channel": channel})
    if (not policy.get("app_name") or not REPO.fullmatch(policy["repository"]) or os.geteuid() != 0):
        raise Refused("Use the signed workstation installer as root for an App-enabled channel.")
    path = Path(cfg["token_dir"]) / policy["credential"]
    if path.exists() or path.is_symlink():
        raise Refused("This channel already has a credential. It was left unchanged.")
    user = pwd.getpwnam(cfg["owner"])
    parent, child = socket.socketpair()
    pid = os.fork()
    if pid == 0:
        parent.close()
        try:
            os.setgroups([])
            os.setgid(user.pw_gid)
            os.setuid(user.pw_uid)
            if os.geteuid() == 0:
                os._exit(1)
            browser(policy, child)
        except FAILURES:
            os._exit(1)
        os._exit(0)
    child.close()
    try:
        with parent, parent.makefile("rb") as incoming:
            code = incoming.read(8192).decode("ascii")
            slug = register(cfg["github"], policy, code, path)
            parent.sendall(slug.encode())
    finally:
        os.waitpid(pid, 0)
    print(f"App registered. Finish installation on GitHub for {policy['repository']} only.")
