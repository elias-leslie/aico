"""Exact root create, with private owner fixtures only; no running panes."""

import json
import shutil
import socketserver
import threading
from http.server import BaseHTTPRequestHandler
from pathlib import Path

import pytest
from aico_cli_fixtures import BASE, REAL_LAUNCH_ROW, THREAD, admin, descriptor


@pytest.fixture(autouse=True)
def outside_aico(monkeypatch, tmp_path):
    """Run as if launched outside an Aico widget unless a test says otherwise."""
    monkeypatch.delenv("AICO_WIDGET_ID", raising=False)
    monkeypatch.setattr(admin, "PROC", tmp_path)
    # No Pi install here, so the Pi credential check never reads the host's ~/.pi.
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path / "pi-agent"))
    monkeypatch.setenv("PI_MANAGED_INSTALL_ROOT", str(tmp_path / "pi-install"))
    # Nor the Codex model checks the host's ~/.codex.
    monkeypatch.setattr(admin.Path, "home", lambda: tmp_path)


def fake_process(proc, pid, ppid, environ):
    (proc / str(pid)).mkdir()
    (proc / str(pid) / "stat").write_text(f"{pid} (codex (x) y) S {ppid} 1 1 0\n")
    (proc / str(pid) / "environ").write_bytes(b"\0".join(f"{k}={v}".encode() for k, v in environ.items()) + b"\0")


def test_exact_create_is_one_content_free_request_with_no_fleet_ledger(monkeypatch):
    calls, output = [], []

    def receipt(_, path, route, payload, **kwargs):
        calls.append((path, route, payload))
        return 200, {**descriptor(payload), "text": "private-owner-content", "agentName": "Kiki"}

    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    assert admin.main([*BASE, "--root-socket", "/fixture/gui.sock"]) == 0
    assert len(calls) == 1
    assert calls[0][0:2] == ("/fixture/gui.sock", "/v1/roots")
    assert calls[0][2]["resumeSessionId"] == THREAD
    assert output[0]["requestId"] == "recovery-1"
    assert output[0]["agentName"] == "Kiki"
    assert "Reconcile after crash" not in json.dumps(output)
    assert "private-owner-content" not in json.dumps(output)


def test_a_deferred_create_says_why_and_when_it_is_tried_again(monkeypatch):
    launch = {"state": "deferred", "reason": "Nightshift has closed agent admission (Memory is tight).",
              "checkedAt": "2026-10-29T13:46:13.000Z", "nextRetryAt": "2026-10-29T13:46:43.000Z", "attempts": 1}
    output = []

    def receipt(_, path, route, payload, **kwargs):
        return 202, {**descriptor(payload), "status": "pending", "generation": None, "launch": launch}

    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    assert admin.main([*BASE, "--root-socket", "/fixture/gui.sock"]) == 0
    assert output[0]["status"] == "pending" and output[0]["launch"] == launch
    # Asking for a model keeps the deferral's reason and says what was asked for beside it.
    output.clear()
    assert admin.main([*BASE, "--model", "haiku", "--root-socket", "/fixture/gui.sock"]) == 0
    assert output[0]["launch"] == launch and output[0]["requested"]["model"] == "haiku"


def test_create_from_a_session_names_its_launcher(monkeypatch):
    """Tether makes the launcher a coordinator; the CLI only names it."""
    calls, output = [], []

    def receipt(_, path, route, payload=None, **kwargs):
        calls.append((route, payload))
        return 200, descriptor(payload)

    monkeypatch.setenv("AICO_WIDGET_ID", "abcdef01")
    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    assert admin.main([*BASE, "--root-socket", "/fixture/gui.sock"]) == 0
    assert [route for route, _ in calls] == ["/v1/roots"]
    assert calls[0][1]["launchedBy"] == "abcdef01"
    assert output[0]["launchedBy"] == "abcdef01"


def test_create_from_a_filtered_agent_shell_names_its_ancestor_widget(monkeypatch, tmp_path):
    """Codex inherit = "core" drops AICO_WIDGET_ID from exec shells; its codex parent keeps it."""
    calls, output = [], []
    fake_process(tmp_path, 300, 200, {"HOME": "/home/fixture"})
    fake_process(tmp_path, 200, 100, {"AICO_WIDGET_ID": "e96c7f15"})
    fake_process(tmp_path, 100, 1, {"AICO_WIDGET_ID": "0f442411"})
    monkeypatch.setattr(admin.os, "getppid", lambda: 300)
    monkeypatch.setattr(admin.Collector, "receipt", lambda _, path, route, payload=None, **kw: (calls.append(payload), (200, descriptor(payload)))[1])
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    assert admin.main([*BASE, "--root-socket", "/fixture/gui.sock"]) == 0
    assert calls[0]["launchedBy"] == "e96c7f15"
    assert output[0]["launchedBy"] == "e96c7f15"


@pytest.mark.parametrize("ancestor", [{"AICO_WIDGET_ID": "E96C7F15"}, {"PATH": "/usr/bin"}])
def test_create_outside_aico_or_with_an_invalid_ancestor_id_names_no_launcher(monkeypatch, tmp_path, ancestor):
    calls = []
    fake_process(tmp_path, 300, 1, ancestor)
    monkeypatch.setattr(admin.os, "getppid", lambda: 300)
    monkeypatch.setattr(admin.Collector, "receipt", lambda _, path, route, payload=None, **kw: (calls.append(payload), (200, descriptor(payload)))[1])
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    assert admin.main([*BASE, "--root-socket", "/fixture/gui.sock"]) == 0
    assert "launchedBy" not in calls[0]


@pytest.mark.parametrize("extra", [
    ["--resume-session", ""], ["--resume-session", "id; echo unsafe"],
    ["--project-root", "/fixture/../project"],
    ["--role", "invalid role"], ["--lead-root", ""],
    # The web app has no root route: --root-url is gone and --surface takes only aico.
    ["--root-url", "http://127.0.0.1:8002"], ["--surface", "a-term"],
])
def test_invalid_resume_or_metadata_never_contacts_owner(monkeypatch, extra):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_args, **_kwargs: pytest.fail("owner contacted"))
    with pytest.raises(SystemExit) as result:
        admin.main([*BASE, *extra])
    assert result.value.code == 2


@pytest.mark.parametrize("prompt", ["x" * 2001, "", "password=private", "x\rframing"])
def test_invalid_prompt_is_content_free_and_never_sent(monkeypatch, prompt, capsys):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_args, **_kwargs: pytest.fail("owner contacted"))
    with pytest.raises(SystemExit):
        admin.main([*BASE[:2], prompt, *BASE[3:]])
    assert prompt not in capsys.readouterr().err if prompt else True


@pytest.mark.parametrize(("prompt", "reason"), [
    ("x" * 2001, "prompt is 2001 bytes; the limit is 2000. Write the brief to a file"),
    ("   ", "missing prompt"),
    ("x\x1bframing", "control characters"),
    ("password=hunter2xyz", "looks like it contains a credential"),
])
def test_each_prompt_rejection_names_its_cause(monkeypatch, prompt, reason, capsys):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_args, **_kwargs: pytest.fail("owner contacted"))
    with pytest.raises(SystemExit):
        admin.main([*BASE[:2], prompt, *BASE[3:]])
    error = capsys.readouterr().err
    assert reason in error
    assert "hunter2xyz" not in error


@pytest.mark.parametrize("response", [
    (409, {"error": "request_conflict"}), (401, {"error": "private-auth-data"}),
    (200, {"owner": "aico", "requestId": "other", "text": "private-content"}),
])
def test_conflicts_auth_and_unknown_receipts_never_retry_or_echo(monkeypatch, response):
    calls, output = [], []
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_args, **_kwargs: (calls.append(1) or response))
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    assert admin.main(BASE) == 1
    assert calls == [1]
    assert output[0]["reason"] == ("request_conflict" if response[0] == 409 else "create_receipt_unqualified")
    assert "private" not in json.dumps(output)


@pytest.mark.parametrize("widget, shown", [("0a1b2c3d", "0a1b2c3d"), ("not a session", None), (None, None)])
def test_a_create_during_recovery_names_the_session_resuming_it(monkeypatch, widget, shown):
    output = []
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_args, **_kwargs: (
        409, {"error": "recovery_pending", "widgetId": widget}))
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    monkeypatch.setattr(admin, "emit_unless_stopped", lambda _, record: output.append(record))
    assert admin.main(BASE) == 1
    assert output[0]["reason"] == "recovery_pending"
    assert output[0].get("recoveringWidget") == shown


def test_actual_owner_transport_uses_compact_utf8_and_exact_resume(tmp_path, monkeypatch):
    requests, output = [], []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            body = json.loads(raw)
            requests.append((self.path, body, raw))
            response = json.dumps(descriptor(body)).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

        def log_message(self, format: str, *args: object) -> None:
            pass

    path = str(tmp_path / "fixture.sock")
    server = socketserver.UnixStreamServer(path, Handler)
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    with server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01})
        thread.start()
        try:
            assert admin.main([*BASE[:2], "界" * 666 + "ab", *BASE[3:], "--root-socket", path]) == 0
        finally:
            server.shutdown()
            thread.join(timeout=1)
    assert len(requests) == 1
    assert requests[0][0] == "/v1/roots"
    assert requests[0][1]["resumeSessionId"] == THREAD
    assert b"\\u754c" not in requests[0][2] and "界".encode() in requests[0][2]
    assert b'": "' not in requests[0][2]
    assert "界" not in json.dumps(output, ensure_ascii=False)


def test_create_refuses_a_receipt_owned_by_the_web_app(monkeypatch):
    """Only Aico-owned roots come back from create; the web app is not an owner."""
    output = []
    monkeypatch.setattr(admin.Collector, "receipt",
                        lambda _self, _endpoint, _route, payload=None, **_kw: (200, descriptor(payload, "a-term")))
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    assert admin.main(BASE) == 1
    assert output[0]["reason"] == "create_receipt_unqualified"


def test_tool_is_required():
    without = [arg for arg in BASE if arg not in ("--tool", "codex")]
    with pytest.raises(SystemExit):
        admin.main(without)


def test_requested_model_and_effort_are_digest_bound(monkeypatch):
    calls = []

    def receipt(_, endpoint, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)

    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    assert admin.main([*BASE, "--model", "gpt-6.1-sol", "--reasoning-effort", "high", "--daybreak", "off"]) == 0
    assert calls[0]["model"] == "gpt-6.1-sol"
    assert calls[0]["reasoningEffort"] == "high"
    assert calls[0]["daybreak"] is False


def test_claude_code_model_and_effort_are_sent_for_this_launch(monkeypatch):
    calls = []

    def receipt(_, endpoint, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)

    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    argv = [arg if arg != "codex" else "claude-code" for arg in BASE]
    assert admin.main([*argv, "--model", "claude-haiku-5-5", "--reasoning-effort", "low"]) == 0
    assert calls[0]["tool"] == "claude-code"
    assert calls[0]["model"] == "claude-haiku-5-5"
    assert calls[0]["reasoningEffort"] == "low"
    assert "daybreak" not in calls[0]


@pytest.mark.parametrize("args, refused", [
    (["--daybreak", "on"], True),  # configured default lacks Daybreak
    (["--model", "gpt-6.1-sol", "--daybreak", "on"], True),
    (["--model", "gpt-6-sol", "--daybreak", "on"], False),
    (["--model", "gpt-6.1-sol", "--daybreak", "off"], False),
    (["--model", "unlisted", "--daybreak", "on"], False),
])
def test_codex_daybreak_on_a_model_without_it_is_refused_before_tether(monkeypatch, tmp_path, capsys, args, refused):
    """Codex rejects that pair before the first turn, which would leave an idle root."""
    (tmp_path / ".codex").mkdir()
    (tmp_path / ".codex/config.toml").write_text('model = "gpt-6.1-sol"\n')
    (tmp_path / ".codex/models_cache.json").write_text(json.dumps({"models": [
        {"slug": "gpt-6.1-sol", "available_access_programs": {"cyber": ["standard"]}},
        {"slug": "gpt-6-sol", "available_access_programs": {"cyber": ["standard", "daybreak_blue"]}},
        {"slug": "internal", "visibility": "hide", "available_access_programs": {"cyber": ["daybreak_blue"]}}]}))
    monkeypatch.setattr(admin.Path, "home", lambda: tmp_path)
    calls = []

    def receipt(_, endpoint, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)

    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    if refused:
        with pytest.raises(SystemExit):
            admin.main([*BASE, *args])
        assert not calls
        assert "--model gpt-6-sol or --daybreak off" in capsys.readouterr().err
    else:
        assert admin.main([*BASE, *args]) == 0
        assert len(calls) == 1


@pytest.mark.parametrize("args, error", [
    (["--model", "openai/gpt-6.1-sol"], "pass --model gpt-6.1-sol, not openai/gpt-6.1-sol"),
    (["--model", "openai/gpt-6-sol", "--daybreak", "on"], "pass --model gpt-6-sol, not openai/gpt-6-sol"),
    (["--model", "gpt-9"], "has no gpt-9; pass --model with one of: gpt-6.1-sol, gpt-6-sol"),
    (["--model", "gpt-6.1-sol", "--reasoning-effort", "xhigh", "--daybreak", "off"], None),
    (["--model", "internal"], None),  # hidden from the picker, still served
    ([], None),
])
def test_codex_model_missing_from_its_catalog_is_refused_before_tether(monkeypatch, tmp_path, capsys, args, error):
    """Codex sends the slug as given, so a name the account lacks fails the first turn with model_not_found."""
    (tmp_path / ".codex").mkdir()
    (tmp_path / ".codex/config.toml").write_text('model = "gpt-6.1-sol"\n')
    (tmp_path / ".codex/auth.json").write_text(json.dumps({"auth_mode": "chatgpt"}))
    (tmp_path / ".codex/models_cache.json").write_text(json.dumps({"models": [
        {"slug": "gpt-6.1-sol", "available_access_programs": {"cyber": ["standard"]}},
        {"slug": "gpt-6-sol", "available_access_programs": {"cyber": ["standard", "daybreak_blue"]}},
        {"slug": "internal", "visibility": "hide", "available_access_programs": {"cyber": ["daybreak_blue"]}}]}))
    calls = []

    def receipt(_, endpoint, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)

    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    if error:
        with pytest.raises(SystemExit):
            admin.main([*BASE, *args])
        assert not calls
        assert error in capsys.readouterr().err
    else:
        assert admin.main([*BASE, *args]) == 0
        assert len(calls) == 1


@pytest.mark.parametrize("config, auth", [
    ('model_provider = "ollama"\n', {"auth_mode": "chatgpt"}),
    ('profile = "local"\n[profiles.local]\nmodel_provider = "ollama"\n', {"auth_mode": "chatgpt"}),
    ("", {"auth_mode": "apikey"}),
    ("", None),
])
def test_codex_model_check_leaves_other_providers_and_logins_alone(tmp_path, config, auth):
    """The cached catalog is the ChatGPT login's; API keys and custom providers serve other names."""
    (tmp_path / ".codex").mkdir()
    (tmp_path / ".codex/config.toml").write_text(config)
    if auth is not None:
        (tmp_path / ".codex/auth.json").write_text(json.dumps(auth))
    (tmp_path / ".codex/models_cache.json").write_text(json.dumps({"models": [{"slug": "gpt-6.1-sol"}]}))
    assert admin.codex_model_unavailable("qwen3-coder") is None
    assert admin.codex_model_unavailable(None) is None


def fresh(tool):
    return ["create", "fresh-1", "Start.", "--tool", tool, "--project", "sample-app",
            "--project-root", "/fixture/project"]


@pytest.mark.parametrize("supported, shown", [
    (["claude-code", "codex"], ["claude-code", "codex"]),
    (["bad slug!"], None), ("codex", None),
])
def test_tether_decides_which_tools_can_start_a_root(monkeypatch, supported, shown):
    """No local tool list: Tether's refusal, and the tools it names, reach the caller."""
    calls, output = [], []

    def receipt(_, path, route, payload, **kwargs):
        calls.append(payload["tool"])
        return 400, {"error": "unsupported_tool", "supported": supported}

    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    assert admin.main(fresh("agy")) == 1
    assert calls == ["agy"]
    assert output[0]["reason"] == "unsupported_tool"
    assert output[0].get("supportedTools") == shown


def test_a_new_root_tool_needs_no_create_change(monkeypatch):
    # create keeps no tool list; `roots` observation still needs a per-tool status
    # profile (see classify), so a new tool is unobservable until one is added.
    output = []
    monkeypatch.setattr(admin.Collector, "receipt", lambda _, path, route, payload, **kw: (200, descriptor(
        {**payload, "resumeSessionId": None})))
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    assert admin.main(fresh("future-agent")) == 0
    assert output[0]["status"] == "running"


@pytest.mark.parametrize("tool", ["", "Codex", "pi; echo", "a" * 51])
def test_malformed_tool_never_contacts_owner(monkeypatch, tool):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_a, **_k: pytest.fail("contacted owner"))
    with pytest.raises(SystemExit) as exit_info:
        admin.main(fresh(tool))
    assert exit_info.value.code == 2


def test_tool_help_lists_tools_only(capsys):
    # Direct script help only: `st aico create --help` prints SummitFlow's aico
    # manifest page, which SummitFlow's own extension test covers.
    with pytest.raises(SystemExit):
        admin.main(["create", "--help"])
    help_text = " ".join(capsys.readouterr().out.split())
    assert "claude-code" in help_text and "codex" in help_text
    assert "codex, pi or agy" in help_text
    assert "opencode" not in help_text.lower()
    for policy in ("routing", "default choice", "delegated", "Neri"):
        assert policy not in help_text


@pytest.mark.parametrize("provider,effort", [("openai-codex", "xhigh"), ("openai", "high")])
def test_pi_selection_is_forwarded_without_using_another_tool(monkeypatch, provider, effort):
    calls = []
    def receipt(_, path, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)
    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    argv = ["pi" if arg == "codex" else arg for arg in BASE]
    assert admin.main([*argv, "--model", f"{provider}/gpt-6.1-sol", "--reasoning-effort", effort]) == 0
    assert calls[0]["tool"] == "pi"
    assert calls[0]["model"] == f"{provider}/gpt-6.1-sol"
    assert calls[0]["reasoningEffort"] == effort
    assert calls[0]["resumeSessionId"] == THREAD


def test_pi_daybreak_is_bound_to_create_digest(monkeypatch):
    calls = []
    def receipt(_, path, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)
    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    argv = ["pi" if arg == "codex" else arg for arg in BASE]
    assert admin.main([*argv, "--model", "openai/gpt-6-sol", "--reasoning-effort", "xhigh",
                       "--daybreak", "on"]) == 0
    assert calls[0]["daybreak"] is True


@pytest.mark.parametrize("role", ["unknown", "invalid role", ""])
def test_work_role_refuses_unregistered_ids(monkeypatch, role):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_a, **_kw: pytest.fail("owner contacted"))
    with pytest.raises(SystemExit) as result:
        admin.main([*BASE, "--work-role", role])
    assert result.value.code == 2


def test_work_role_is_explicit_independent_metadata(monkeypatch):
    calls = []
    monkeypatch.setenv("ST_WORK_ROLE", "coordinator")
    def receipt(_, path, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)
    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    assert admin.main([*BASE, "--role", "opaque-facet", "--work-role-name", "Builder"]) == 0
    assert calls[0]["workRole"] == "implementation"
    assert calls[0]["workRoleDisplayName"] == "Builder"
    assert calls[0]["role"] == "opaque-facet"
    assert calls[0]["initialPrompt"] == "Reconcile after crash."


def test_legacy_create_retry_keeps_its_original_digest(monkeypatch):
    calls = []
    def receipt(_, path, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)
    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    assert admin.main(fresh("codex")) == 0
    assert "workRole" not in calls[0]


PI = ["create", "pi-1", "Read the brief.", "--tool", "pi", "--project", "sample-app",
      "--project-root", "/fixture/project", "--work-role", "implementation", "--model", "opencode-go/sample-model"]


def usage_server(windows, seen):
    class Usage(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append((self.path, self.headers.get("X-Client-Id")))
            body = json.dumps({"state": "ok", "windows": windows}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            pass

    server = socketserver.TCPServer(("127.0.0.1", 0), Usage)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def test_pi_launch_waits_out_a_rate_limited_opencode_go_window(monkeypatch, capsys):
    monkeypatch.setattr(admin, "aico_read", lambda *_a, **_k: (200, {"facts": {"readings": [
        {"provider": "opencode-go", "used_percent": 100, "resets_at": "2099-01-01T00:00:00+00:00", "window_minutes": 300}
    ]}}))
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_a, **_k: pytest.fail("owner contacted"))
    with pytest.raises(SystemExit):
        admin.main(PI)
    assert "opencode-go quota is used up" in capsys.readouterr().err


def test_no_plan_is_refused_before_anything_reaches_tether(monkeypatch, capsys):
    row = {"allowed": True, "job": "implementation", "work_roles": ["implementation"],
           "usage": {"status": "no_plan", "plan_ended_at": "2026-11-08T19:20:00+00:00"}}
    monkeypatch.setattr(admin, "launch_row", lambda *_a, **_k: row)
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_a, **_k: pytest.fail("Tether contacted"))
    with pytest.raises(SystemExit):
        admin.main(["create", "req-no-plan", "hi", "--tool", "claude-code", "--project", "aico",
                    "--project-root", "/srv/workspaces/projects/aico", "--work-role", "implementation"])
    err = capsys.readouterr().err
    assert "claude-code has no plan since Nov 8" in err
    assert "st models route --role implementation" in err


def test_no_plan_refusal_only_for_a_row_that_says_so():
    assert admin.no_plan_refusal("review", "codex", None) is None
    assert admin.no_plan_refusal("review", "codex", {"usage": {"status": "on_credits"}}) is None
    assert admin.no_plan_refusal("review", "codex", {}) is None
    assert "pi has no plan, so" in admin.no_plan_refusal("review", "pi", {"usage": {"status": "no_plan"}})


def test_pi_launch_goes_ahead_with_quota_left_or_without_aico(monkeypatch):
    calls = []
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_a, **_k: (calls.append(1) or (409, {"error": "request_conflict"})))
    monkeypatch.setattr(admin, "emit_json", lambda *_a: None)
    monkeypatch.setattr(admin, "aico_read", lambda *_a, **_k: (200, {"facts": {"readings": [
        {"provider": "opencode-go", "used_percent": 85, "resets_at": "2099-01-01T00:00:00+00:00"}
    ]}}))
    assert admin.main(PI) == 1
    monkeypatch.setattr(admin, "aico_read", lambda *_a, **_k: None)
    assert admin.main(PI) == 1
    assert calls == [1, 1]


def test_quota_is_only_checked_for_opencode_go_models(monkeypatch):
    monkeypatch.setattr(admin.http.client, "HTTPConnection", lambda *_a, **_k: pytest.fail("quota checked"))
    assert admin.opencode_go_quota_block("openai/gpt-6-sol") is None
    assert admin.opencode_go_quota_block(None) is None


FAKE_ENV_API_KEYS = """
const vars = { opencode: "OPENCODE_API_KEY", "opencode-go": "OPENCODE_API_KEY" };
export function findEnvKeys(provider, env) { const name = vars[provider]; return name && env[name] ? [name] : undefined; }
export function getEnvApiKey(provider, env) { const name = vars[provider]; return name ? env[name] : undefined; }
"""


@pytest.fixture
def pi_home(monkeypatch, tmp_path):
    """A Pi install whose key resolver knows opencode and opencode-go, logged in to opencode-go only."""
    if shutil.which("node") is None:
        pytest.skip("node is required to run Pi's key resolver")
    agent = tmp_path / "pi-agent"
    agent.mkdir()
    (agent / "auth.json").write_text(json.dumps({"opencode-go": {"type": "api_key", "key": "secret-fixture"}}))
    install = tmp_path / "pi-install"
    module = install / "releases/9.9.9/node_modules/@earendil-works/pi-ai/dist/env-api-keys.js"
    module.parent.mkdir(parents=True)
    module.write_text(FAKE_ENV_API_KEYS)
    (install / "current-version").write_text("9.9.9\n")
    monkeypatch.setattr(admin.Path, "home", lambda: tmp_path)
    monkeypatch.delenv("OPENCODE_API_KEY", raising=False)
    return agent


def test_pi_launch_refuses_a_provider_pi_has_no_credential_for(monkeypatch, pi_home, capsys):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_args, **_kwargs: pytest.fail("owner contacted"))
    with pytest.raises(SystemExit):
        admin.main([*PI[:-1], "opencode/sample-model"])
    error = capsys.readouterr().err
    assert "Pi has no credential for provider opencode (--model opencode/sample-model)" in error
    assert "saved logins: opencode-go" in error
    assert "secret-fixture" not in error


def test_pi_credential_check_accepts_every_source_pi_reads(monkeypatch, pi_home, tmp_path):
    check = admin.pi_provider_unavailable
    assert check("opencode-go/sample-model") is None  # auth.json login under the exact name
    assert check("madeup/sample-model") is None  # Pi has no key variable for it: Pi decides
    assert check("sample-model") is None and check(None) is None
    assert check("opencode/sample-model") is not None
    monkeypatch.setenv("OPENCODE_API_KEY", "env-fixture")
    assert check("opencode/sample-model") is None
    monkeypatch.delenv("OPENCODE_API_KEY")
    (tmp_path / ".env.local").write_text('export OPENCODE_API_KEY="env-local-fixture"\n')
    assert check("opencode/sample-model") is None
    (tmp_path / ".env.local").unlink()
    (pi_home / "models.json").write_text(json.dumps({"providers": {"opencode": {"baseUrl": "http://fixture"}}}))
    assert check("opencode/sample-model") is None


def test_pi_credential_check_leaves_an_agent_hosts_shim_to_fetch_the_key(monkeypatch, pi_home, tmp_path):
    shim = tmp_path / ".local/lib/aico/auth-bin/pi"
    shim.parent.mkdir(parents=True)
    shim.write_text("#!/bin/sh\n")
    assert admin.pi_provider_unavailable("opencode/sample-model") is not None  # not executable
    shim.chmod(0o755)
    # st hands the script its own PATH, so the install counts, not PATH.
    assert admin.pi_provider_unavailable("opencode/sample-model") is None


def test_an_agent_host_is_known_by_its_credential_shims(monkeypatch, tmp_path):
    monkeypatch.setattr(admin.Path, "home", lambda: tmp_path)
    monkeypatch.delenv("ST_AGENT_HOST", raising=False)
    monkeypatch.setattr(admin.socket, "gethostname", lambda: "agent-work.lan")
    assert admin.agent_host() is None
    (tmp_path / ".local/lib/aico/auth-bin").mkdir(parents=True)
    assert admin.agent_host() == "agent-work"


def test_pi_without_a_model_is_refused_in_one_line(monkeypatch, capsys):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_args, **_kwargs: pytest.fail("owner contacted"))
    with pytest.raises(SystemExit) as exit_info:
        admin.main(["create", "pi-1", "Read the brief.", "--tool", "pi", "--blank-slate", "--work-role", "review"])
    assert exit_info.value.code == 2
    assert capsys.readouterr().err == "st aico create: error: pi needs --model provider/model\n"


def test_create_on_an_agent_host_refuses_another_host(monkeypatch, capsys):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *_args, **_kwargs: pytest.fail("owner contacted"))
    monkeypatch.setenv("ST_AGENT_HOST", "agent-work")
    with pytest.raises(SystemExit):
        admin.main([*PI, "--host", "agent-work"])
    assert ("--host works from the workstation only; on agent host agent-work, st aico create without --host "
            "starts the session on this host") in capsys.readouterr().err


def test_pi_credential_check_launches_when_pi_cannot_be_asked(monkeypatch, pi_home, tmp_path):
    (tmp_path / "pi-install/current-version").write_text("0.0.0\n")  # resolver module missing
    assert admin.pi_provider_unavailable("opencode/sample-model") is None
    (pi_home / "auth.json").write_text("{not json")
    assert admin.pi_provider_unavailable("opencode/sample-model") is None


def test_blank_slate_creates_in_its_own_empty_workspace(monkeypatch):
    calls = []
    def receipt(_, path, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)
    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    assert admin.main(["create", "review-1", "Review the attached brief.", "--tool", "claude-code", "--blank-slate"]) == 0
    assert calls[0]["projectRoot"] == str(Path.home() / ".local/share/aico/blank-slate/review-1")
    assert calls[0]["projectId"] == "blank-slate"


@pytest.mark.parametrize("extra", [["--project-root", "/fixture/project"], ["--resume-session", THREAD]])
def test_blank_slate_refuses_project_and_resume_options(monkeypatch, extra):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *a, **k: pytest.fail("contacted owner"))
    with pytest.raises(SystemExit):
        admin.main(["create", "review-1", "Review.", "--tool", "pi", "--blank-slate", *extra])


REVISIONS = {"revisions": [
    {"id": "20110df2-9d3f-4e0d-85af-38d9b844a282", "prompt_name": "Code Reviewer", "content": "Review v2.",
     "content_hash": "b2", "created_at": "2026-10-26T10:00:00Z"},
    {"id": "20220df2-9d3f-4e0d-85af-38d9b844a282", "prompt_name": "Code Reviewer", "content": "Review v1.",
     "content_hash": "b1", "created_at": "2026-10-25T10:00:00Z"},
]}


def fake_st_prompt(current="Review v2."):
    def st_prompt(*args):
        return REVISIONS if args[0] == "revisions" else {"slug": args[1], "content": current}
    return st_prompt


@pytest.mark.parametrize(("selection", "revision"), [
    ("code-reviewer", "20110df2-9d3f-4e0d-85af-38d9b844a282"),
    ("code-reviewer@2022", "20220df2-9d3f-4e0d-85af-38d9b844a282"),
])
def test_instructions_send_one_revision_snapshot_and_pin_it_in_the_digest(monkeypatch, selection, revision):
    calls, outputs = [], []
    def receipt(_, path, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)
    monkeypatch.setattr(admin, "st_prompt", fake_st_prompt())
    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda _, value: outputs.append(value))
    assert admin.main(["create", "review-2", "Review.", "--tool", "codex", "--project", "sample-app",
                       "--project-root", "/fixture/project", "--work-role", "review",
                       "--instructions", selection]) == 0
    sent = calls[0]["instructions"]
    assert sent["prompt"] == "code-reviewer" and sent["revision"] == revision
    assert sent["content"] == next(r["content"] for r in REVISIONS["revisions"] if r["id"] == revision)
    assert outputs[0]["instructions"] == {"prompt": "code-reviewer", "name": "Code Reviewer", "revision": revision}


@pytest.mark.parametrize(("selection", "current"), [
    ("code-reviewer@20", "Review v2."),     # ambiguous prefix
    ("code-reviewer@9999", "Review v2."),   # no such revision
    ("code-reviewer", "Edited, unsaved."),  # current content has no revision
    ("../x", "Review v2."),
])
def test_instructions_refuse_an_unclear_revision_before_contacting_the_owner(monkeypatch, selection, current):
    monkeypatch.setattr(admin, "st_prompt", fake_st_prompt(current))
    monkeypatch.setattr(admin.Collector, "receipt", lambda *a, **k: pytest.fail("contacted owner"))
    with pytest.raises(SystemExit):
        admin.main(["create", "review-3", "Review.", "--tool", "pi", "--blank-slate", "--instructions", selection])


# ---- launch defaults from Aico's table (GET /api/models/launch-defaults) --------------------

def table_row(**changes):
    return {"job": "testing", "model": "claude-haiku-5-5", "effort": "high", "daybreak": None,
            "context": "blank-slate", "use": True, "work_roles": ["verification"], "why": "Owner rule.",
            "allowed": True, "deny_reason": None, **changes}


def served(monkeypatch, row, seen=None):
    calls, output = [], []

    def receipt(_, path, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)

    def lookup(role, tool, model=None, project=None):
        if seen is not None:
            seen.append((role, tool, model, project))
        return row

    monkeypatch.setattr(admin, "launch_row", lookup)
    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    monkeypatch.setattr(admin, "emit_json", lambda _, record: output.append(record))
    return calls, output


def test_table_model_effort_and_blank_slate_apply_when_not_given(monkeypatch):
    seen = []
    calls, output = served(monkeypatch, table_row(), seen)
    assert admin.main(["create", "test-1", "Try the CLI.", "--tool", "claude-code", "--work-role", "verification"]) == 0
    assert seen == [("verification", "claude-code", None, None)]
    assert (calls[0]["model"], calls[0]["reasoningEffort"], calls[0]["projectId"]) == ("claude-haiku-5-5", "high", "blank-slate")
    assert "daybreak" not in calls[0]
    assert output[0]["launchDefault"] == {
        "job": "testing", "table": "st models route --role verification --tool claude-code",
        "applied": {"context": "blank-slate", "model": "claude-haiku-5-5", "reasoningEffort": "high"},
        "retryWith": "--blank-slate --model claude-haiku-5-5 --reasoning-effort high"}


def test_explicit_flags_win_over_the_table(monkeypatch):
    calls, output = served(monkeypatch, table_row())
    argv = ["create", "test-2", "Try it.", "--tool", "claude-code", "--work-role", "verification",
            "--project", "sample-app", "--project-root", "/fixture/project"]
    assert admin.main([*argv, "--model", "claude-sonnet-5-5"]) == 0
    # The table's effort belongs to its model: an explicit model keeps the tool's own effort.
    assert calls[0]["model"] == "claude-sonnet-5-5" and calls[0].get("reasoningEffort") is None
    assert calls[0]["projectRoot"] == "/fixture/project" and output[0]["launchDefault"]["applied"] == {}
    assert admin.main([*argv, "--reasoning-effort", "low"]) == 0
    assert (calls[1]["model"], calls[1]["reasoningEffort"]) == ("claude-haiku-5-5", "low")


def test_codex_hunting_default_turns_daybreak_on_unless_told_otherwise(monkeypatch):
    row = table_row(job="hunting", model="gpt-6-sol", effort="xhigh", daybreak=True, context="full")
    calls, _ = served(monkeypatch, row)
    argv = ["create", "hunt-1", "Hunt.", "--tool", "codex", "--work-role", "hunting",
            "--project", "neri-hunters", "--project-root", "/fixture/project"]
    assert admin.main(argv) == 0
    assert (calls[0]["model"], calls[0]["reasoningEffort"], calls[0]["daybreak"]) == ("gpt-6-sol", "xhigh", True)
    assert admin.main([*argv, "--daybreak", "off"]) == 0
    assert calls[1]["daybreak"] is False and calls[1]["model"] == "gpt-6-sol"


def test_a_row_the_owner_ruled_out_applies_nothing_and_says_why(monkeypatch):
    row = table_row(job="review", model=None, effort=None, use=False, context="full",
                    why="Owner 2026-11-01: no Codex reviews.")
    calls, output = served(monkeypatch, row)
    assert admin.main(["create", "rev-1", "Review.", "--tool", "codex", "--work-role", "review",
                       "--project", "sample-app", "--project-root", "/fixture/project"]) == 0
    assert "model" not in calls[0] and output[0]["launchDefault"]["note"] == "Owner 2026-11-01: no Codex reviews."


def test_antigravity_gets_the_table_model(monkeypatch):
    calls, output = served(monkeypatch, table_row(job="implementation", model="gemini-3.8-flash-high", context="full"))
    assert admin.main(["create", "agy-1", "Fix it.", "--tool", "agy", "--work-role", "implementation",
                       "--project", "sample-app", "--project-root", "/fixture/project"]) == 0
    assert calls[0]["model"] == "gemini-3.8-flash-high"
    assert output[0]["launchDefault"]["applied"]["model"] == "gemini-3.8-flash-high"


def test_resume_takes_no_table_model(monkeypatch):
    calls, output = served(monkeypatch, table_row(job="implementation", model="claude-sonnet-5-5", context="full"))
    argv = [arg if arg != "codex" else "claude-code" for arg in BASE]
    assert admin.main(argv) == 0
    assert "model" not in calls[0] and output[0]["launchDefault"]["applied"] == {}


def test_unreadable_table_launches_on_the_tools_own_settings_and_says_so(monkeypatch):
    calls, output = served(monkeypatch, None)
    assert admin.main(["create", "impl-1", "Build it.", "--tool", "claude-code", "--work-role", "implementation",
                       "--project", "sample-app", "--project-root", "/fixture/project"]) == 0
    assert "model" not in calls[0] and "could not be read" in output[0]["launchDefault"]["note"]


def test_a_mistyped_work_role_is_refused_before_tether(monkeypatch, capsys):
    def lookup(role, tool, *_args):
        raise ValueError(f"--work-role {role} is not a work role Aico knows.")

    monkeypatch.setattr(admin, "launch_row", lookup)
    monkeypatch.setattr(admin.Collector, "receipt", lambda *a, **k: pytest.fail("contacted owner"))
    with pytest.raises(SystemExit):
        admin.main(["create", "t-1", "Test.", "--tool", "claude-code", "--work-role", "tester", "--blank-slate"])
    assert "--work-role tester is not a work role" in capsys.readouterr().err


def launch_server(answers, seen):
    """A fake Aico API: answers[path] is (status, body); seen gets each request's path and query."""
    from urllib.parse import parse_qs, urlsplit

    class Hub(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            seen.append((url.path, {key: values[0] for key, values in parse_qs(url.query).items()}))
            status, body = answers.get(url.path, (404, {"error": "http_error", "message": "Not Found"}))
            data = json.dumps(body).encode() if not isinstance(body, bytes) else body
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format, *args):
            pass

    server = socketserver.TCPServer(("127.0.0.1", 0), Hub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@pytest.fixture
def launch_api(monkeypatch):
    """The real launch_row against the Aico command's JSON contract."""
    def start(status, body):
        seen = []
        def read(args, timeout=10):
            flags = [arg for arg in args[2:] if arg != "--json"]
            params = {key.removeprefix("--"): value for key, value in zip(flags[::2], flags[1::2])}
            seen.append(("/api/models/launch-defaults", params))
            return status, body
        monkeypatch.setattr(admin, "aico_read", read)
        monkeypatch.setattr(admin, "launch_row", REAL_LAUNCH_ROW)
        return seen
    return start


def launch_answer(row, **top):
    return {"version": 3, "role": "verification", "work_roles": ["verification", "review", "hunting", "coordinator"],
            "rows": [row], **top}


def test_launch_row_reads_aicos_launch_defaults_for_the_model_and_project(launch_api):
    seen = launch_api(200, launch_answer(table_row()))
    assert REAL_LAUNCH_ROW("verification", "pi", "anthropic/claude-opus-5-5", "neri-hunters") == table_row()
    assert seen == [("/api/models/launch-defaults", {"role": "verification", "tool": "pi",
                                                     "model": "anthropic/claude-opus-5-5", "project": "neri-hunters"})]
    seen.clear()
    REAL_LAUNCH_ROW("verification", "claude-code")
    assert seen == [("/api/models/launch-defaults", {"role": "verification", "tool": "claude-code"})]


def test_launch_row_asks_for_agy_by_the_launch_tables_name(launch_api):
    seen = launch_api(200, launch_answer(table_row(), work_roles=["implementation"]))
    REAL_LAUNCH_ROW("implementation", "agy")
    assert seen == [("/api/models/launch-defaults", {"role": "implementation", "tool": "agy"})]


def test_launch_row_takes_allowed_and_deny_reason_beside_the_row(launch_api):
    row = {key: value for key, value in table_row().items() if key not in ("allowed", "deny_reason")}
    launch_api(200, launch_answer(row, allowed=False, deny_reason="Owner: no."))
    assert REAL_LAUNCH_ROW("verification", "claude-code") == {**row, "allowed": False, "deny_reason": "Owner: no."}


def test_launch_row_refuses_unknown_roles_and_jobs_that_are_not_work_roles(launch_api):
    message = "Unknown work role or job 'tester'. Work roles: review, verification."
    launch_api(422, {"error": "http_error", "message": message, "details": []})
    with pytest.raises(ValueError, match=r"tester is not a work role Aico knows\. Unknown work role or job 'tester'\. Work roles: review"):
        REAL_LAUNCH_ROW("tester", "claude-code")
    launch_api(200, launch_answer(table_row()))
    with pytest.raises(ValueError, match="testing is a job, not a work role: use --work-role verification"):
        REAL_LAUNCH_ROW("testing", "claude-code")


@pytest.mark.parametrize("status, body", [
    (500, {"error": "internal"}), (200, b"not json"), (200, {"rows": []}),
    (422, {"error": "http_error", "message": "Unknown tool 'gemini'; use one of: claude-code"})])
def test_launch_row_is_none_when_the_table_cannot_be_read(launch_api, status, body):
    launch_api(status, body)
    assert REAL_LAUNCH_ROW("implementation", "codex") is None


def test_launch_row_is_none_when_the_table_cannot_be_asked():
    assert REAL_LAUNCH_ROW("implementation", "codex") is None


# ---- hard rules: a launch Aico denies never reaches Tether ---------------------------------

DENY = "Owner 2026-11-01: Claude never for active hunting or recon"


def refused_create(monkeypatch, capsys, argv):
    monkeypatch.setattr(admin.Collector, "receipt", lambda *a, **k: pytest.fail("contacted owner"))
    with pytest.raises(SystemExit) as exit_info:
        admin.main(argv)
    assert exit_info.value.code == 2
    return capsys.readouterr().err


HUNT = ["create", "hunt-9", "Hunt.", "--work-role", "hunting", "--project", "neri-hunters",
        "--project-root", "/fixture/project"]


@pytest.mark.parametrize("launch", [
    ["--tool", "claude-code"],
    ["--tool", "pi", "--model", "anthropic/claude-opus-5-5"],
    ["--tool", "claude-code", "--host", "agent-work", "--needs", "mem=6G,cpu=2", "--entry", "neri-hunt:h-1"],
    ["--tool", "pi", "--model", "anthropic/claude-opus-5-5", "--host", "auto", "--needs", "mem=6G,cpu=2",
     "--pool", "neri-hunt", "--entry", "neri-hunt:h-1"],
])
def test_a_denied_hunting_launch_is_refused_with_aicos_reason(launch_api, monkeypatch, capsys, launch):
    seen = launch_api(200, launch_answer(table_row(job="hunting", work_roles=["hunting"], model=None, context="full",
                                                   allowed=False, deny_reason=DENY)))
    error = refused_create(monkeypatch, capsys, [*HUNT, *launch])
    assert DENY in error and "is not allowed for hunting work" in error
    assert "st models route --role hunting" in error
    model = launch[launch.index("--model") + 1] if "--model" in launch else None
    assert seen[0][1] == {"role": "hunting", "tool": launch[1], "project": "neri-hunters",
                          **({"model": model} if model else {})}




def test_an_allowed_launch_goes_ahead(launch_api, monkeypatch):
    launch_api(200, launch_answer(table_row(job="hunting", work_roles=["hunting"], model="gpt-6-sol", effort="xhigh",
                                            daybreak=True, context="full")))
    calls = []
    monkeypatch.setattr(admin.Collector, "receipt", lambda _, path, route, payload, **k: (calls.append(payload), (200, descriptor(payload)))[1])
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    monkeypatch.setattr(admin, "codex_model_unavailable", lambda *_: None)
    monkeypatch.setattr(admin, "codex_daybreak_unavailable", lambda *_: None)
    assert admin.main([*HUNT, "--tool", "codex"]) == 0
    assert (calls[0]["tool"], calls[0]["model"], calls[0]["daybreak"]) == ("codex", "gpt-6-sol", True)


@pytest.mark.parametrize(("role", "project"), [("hunting", None), ("recon", "sample-app"), ("verification", "neri-hunters")])
def test_without_the_rules_a_claude_launch_for_case_work_is_refused(monkeypatch, capsys, role, project):
    monkeypatch.setattr(admin, "launch_row", REAL_LAUNCH_ROW)
    error = refused_create(monkeypatch, capsys, ["create", "case-1", "Work.", "--tool", "claude-code",
                                                 "--work-role", role, "--blank-slate",
                                                 *(["--project", project] if project else [])])
    assert "launch rules could not be read" in error and f"for {role} work" in error


@pytest.mark.parametrize("project", [None, "neri", "sample-app"])
def test_without_the_rules_verification_outside_neri_hunters_keeps_claude(monkeypatch, project):
    monkeypatch.setattr(admin, "launch_row", REAL_LAUNCH_ROW)
    calls = []
    monkeypatch.setattr(admin.Collector, "receipt", lambda _, path, route, payload, **k: (calls.append(payload), (200, descriptor(payload)))[1])
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    assert admin.main(["create", "ver-1", "Verify.", "--tool", "claude-code", "--work-role", "verification",
                       *(["--project", project] if project else ["--blank-slate"]),
                       *(["--project-root", "/fixture/project"] if project else [])]) == 0
    assert calls[0]["tool"] == "claude-code"


@pytest.mark.parametrize("model", ["anthropic/claude-opus-5-5", "Sonnet-5-5", "haiku-5-5"])
def test_without_the_rules_a_claude_model_on_another_tool_is_refused_for_case_work(monkeypatch, capsys, model):
    monkeypatch.setattr(admin, "launch_row", REAL_LAUNCH_ROW)
    error = refused_create(monkeypatch, capsys, ["create", "case-2", "Work.", "--tool", "pi", "--model", model,
                                                 "--work-role", "hunting", "--blank-slate"])
    assert "launch rules could not be read" in error


def test_a_row_that_does_not_say_allowed_is_the_floor_too(monkeypatch, capsys):
    row = {key: value for key, value in table_row(job="hunting").items() if key not in ("allowed", "deny_reason")}
    monkeypatch.setattr(admin, "launch_row", lambda *_args: row)
    assert "could not be read" in refused_create(monkeypatch, capsys, [*HUNT, "--tool", "claude-code"])


@pytest.mark.parametrize("launch", [["--tool", "claude-code", "--work-role", "coordinator"],
                                    ["--tool", "codex", "--work-role", "hunting"]])
def test_without_the_rules_other_launches_go_ahead(monkeypatch, launch):
    monkeypatch.setattr(admin, "launch_row", REAL_LAUNCH_ROW)
    monkeypatch.setattr(admin, "codex_model_unavailable", lambda *_: None)
    calls = []
    monkeypatch.setattr(admin.Collector, "receipt", lambda _, path, route, payload, **k: (calls.append(payload), (200, descriptor(payload)))[1])
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    assert admin.main(["create", "coord-1", "Coordinate.", *launch, "--blank-slate"]) == 0
    assert calls[0]["tool"] == launch[1]


def test_a_denied_resume_is_refused_too(monkeypatch, capsys):
    row = table_row(job="hunting", work_roles=["hunting"], allowed=False, deny_reason=DENY)
    monkeypatch.setattr(admin, "launch_row", lambda *_args: row)
    argv = [arg if arg != "codex" else "claude-code" for arg in BASE]
    argv[argv.index("implementation")] = "hunting"
    assert DENY in refused_create(monkeypatch, capsys, argv)


@pytest.mark.parametrize("given", [["--project", "sample-app"], ["--project-root", "/fixture/project"]])
def test_table_blank_slate_does_not_apply_when_only_one_project_flag_is_given(monkeypatch, capsys, given):
    served(monkeypatch, table_row())
    monkeypatch.setattr(admin.Collector, "receipt", lambda *a, **k: pytest.fail("contacted owner"))
    with pytest.raises(SystemExit):
        admin.main(["create", "half-1", "Try it.", "--tool", "claude-code", "--work-role", "verification", *given])
    assert "--project and --project-root are required unless --blank-slate" in capsys.readouterr().err


def test_table_pi_model_passes_the_pi_model_check(monkeypatch):
    row = table_row(model="opencode-go/deepseek-v4.1-flash", effort="high")
    calls, output = served(monkeypatch, row)
    assert admin.main(["create", "pi-table-1", "Try it.", "--tool", "pi", "--work-role", "verification"]) == 0
    assert (calls[0]["tool"], calls[0]["model"], calls[0]["reasoningEffort"]) == ("pi", "opencode-go/deepseek-v4.1-flash", "high")
    assert output[0]["launchDefault"]["retryWith"] == "--blank-slate --model opencode-go/deepseek-v4.1-flash --reasoning-effort high"


def test_create_prints_the_flags_that_repeat_what_the_table_filled_in(monkeypatch):
    row = table_row(job="hunting", model="gpt-6-sol", effort="xhigh", daybreak=True, context="full")
    _, output = served(monkeypatch, row)
    assert admin.main(["create", "hunt-2", "Hunt.", "--tool", "codex", "--work-role", "hunting",
                       "--project", "neri-hunters", "--project-root", "/fixture/project"]) == 0
    assert output[0]["launchDefault"]["retryWith"] == "--model gpt-6-sol --reasoning-effort xhigh --daybreak on"


def test_resume_is_not_refused_over_a_work_role_aico_no_longer_lists(monkeypatch):
    def lookup(role, tool, *_args):
        raise ValueError(f"--work-role {role} is not a work role Aico knows.")

    calls = []
    monkeypatch.setattr(admin, "launch_row", lookup)
    monkeypatch.setattr(admin.Collector, "receipt", lambda _, path, route, payload, **k: (calls.append(payload), (200, descriptor(payload)))[1])
    monkeypatch.setattr(admin, "emit_json", lambda *_: None)
    argv = [arg if arg != "codex" else "claude-code" for arg in BASE]
    assert admin.main(argv) == 0 and calls[0]["resumeSessionId"] == THREAD


def test_codex_shared_daybreak_default_is_turned_off_for_a_model_without_it(monkeypatch, tmp_path):
    """config.toml's daybreak = true would make Codex reject gpt-6.1-sol's first turn (2026-11-06)."""
    (tmp_path / ".codex").mkdir()
    (tmp_path / ".codex/config.toml").write_text('model = "gpt-6.1-sol"\ndaybreak = true\n')
    (tmp_path / ".codex/models_cache.json").write_text(json.dumps({"models": [
        {"slug": "gpt-6.1-sol", "available_access_programs": {"cyber": ["standard"]}},
        {"slug": "gpt-6-sol", "available_access_programs": {"cyber": ["standard", "daybreak_blue"]}}]}))
    monkeypatch.setattr(admin.Path, "home", lambda: tmp_path)
    calls = []

    def receipt(_, endpoint, route, payload, **kwargs):
        calls.append(payload)
        return 200, descriptor(payload)

    monkeypatch.setattr(admin.Collector, "receipt", receipt)
    assert admin.main([*BASE, "--model", "gpt-6.1-sol", "--reasoning-effort", "xhigh"]) == 0
    assert calls[0]["daybreak"] is False
    assert admin.main([*BASE, "--model", "gpt-6-sol"]) == 0
    assert "daybreak" not in calls[1]


def test_explicit_table_model_still_takes_the_tables_daybreak(monkeypatch):
    row = table_row(job="review", model="gpt-6.1-sol", effort="xhigh", daybreak=False, context="full")
    calls, _ = served(monkeypatch, row)
    assert admin.main(["create", "rev-2", "Review.", "--tool", "codex", "--work-role", "review",
                       "--project", "sample-app", "--project-root", "/fixture/project",
                       "--model", "gpt-6.1-sol", "--reasoning-effort", "xhigh"]) == 0
    assert calls[0]["daybreak"] is False
