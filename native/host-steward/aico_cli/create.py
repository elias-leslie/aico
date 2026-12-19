"""`st aico create`: launch policy validation, preflight checks, root creation, and receipt check."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import threading
import time
import typing

from aico_cli.admin import admin_stdin
from aico_cli.collector import Collector, emit_json, emit_unless_stopped
from aico_cli.protocol import (
    AUTO_HOST,
    ENTRY_API,
    GENERATION,
    HOST_NAME,
    KEY,
    LOCAL_HOST,
    PROMPT_BYTES,
    TOOL_SLUG,
    WIDGET,
    Stopped,
    Unavailable,
    caller_widget_id,
    entry_spec,
    launch_deferral,
    owner_endpoint,
    parse_needs,
    placement_hosts,
    pool_name,
    pool_names,
    prompt_error,
    reason_detail,
    socket_path,
    surface_identity,
    tether_socket,
    tool_slug,
)
from aico_cli.providers import (
    EFFORTS,
    LAUNCH_TOOLS,
    PI_MODEL,
    PI_MODEL_REASON,
    agent_host,
    apply_launch_defaults,
    blank_slate_workspace,
    codex_catalog,
    codex_daybreak_unavailable,
    codex_model_unavailable,
    entry_api_refusal,
    host_tool_unavailable,
    launch_refusal,
    launch_row,
    no_plan_refusal,
    opencode_go_quota_block,
    pi_provider_unavailable,
    resolve_instructions,
    retry_flags,
)
from aico_cli.root import agent_id_of, session_view

# How long `st aico create` looks for the new agent's id: it exists once the agent has started.
CREATE_AGENT_SECONDS = 6.0
# What a create keeps past its answer for the agent-id reads (2 s each) and printing: the receipt comes first.
CREATE_RECEIPT_RESERVE = 5
# A create on a host may first power it on and wait for it, and for an update of its
# Tether, within hosts.json wakeTimeoutSec (240 s by default), then waits for the host's
# own create (packages/tether/src/hub/hub.ts).
HOST_CREATE_SECONDS = 420
# How long a --host create waits for an answer before saying the host may be powering on.
HOST_WAIT_NOTICE_SECONDS = 3
# Refusals besides every 400 and 422: the owner created nothing.
REFUSED_CREATES = frozenset({"request_conflict", "recovery_pending", "conversation_open", "at_capacity"})


def started_agent_id(collector: Collector, created: dict) -> str | None:
    """The new agent's id, read for as long as starting usually takes. Null is no failure: send by request id."""
    if created.get("status") != "running" or created.get("host", "local") != "local":
        return None
    socket_name = socket_path(tether_socket())
    limit = min(time.monotonic() + CREATE_AGENT_SECONDS, collector.deadline - CREATE_RECEIPT_RESERVE)
    while True:
        try:
            agent = agent_id_of(collector, socket_name, session_view(collector, socket_name, created["hostIdentity"]))
        except (Stopped, argparse.ArgumentTypeError):
            return None
        if agent or time.monotonic() >= limit:
            return agent
        time.sleep(.5)


def create_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="st aico create", usage=(
        'st aico create REQUEST_ID "PROMPT" --tool TOOL --work-role ROLE --project P --project-root PATH '
        '[--model M] [--reasoning-effort E] [options]'), description=(
        "Start one agent session and print its receipt as one JSON line. REQUEST_ID is a name you pick; "
        "a retry uses the same ID and the same options. Read it with st aico root report REQUEST_ID, "
        "end it with st aico root end REQUEST_ID."))
    # `--help` covers a normal launch; `--help-all` also explains what few launches use.
    full = "--help-all" in sys.argv

    def rare(text: str) -> str:
        return text if full else argparse.SUPPRESS

    parser.epilog = None if full else (
        "Less common: --work-role-name --resume-session --daybreak --blank-slate --instructions --host --needs "
        "--pool --entry (--help-all explains them).")
    parser.add_argument("--help-all", action="help", help=argparse.SUPPRESS)
    parser.add_argument("request_id")
    parser.add_argument("prompt", nargs="?", help=(
        f"short prompt (<={PROMPT_BYTES} UTF-8 bytes); put a longer brief in a file and name its path here"))
    parser.add_argument("--stdin", action="store_true", help=f"read prompt from stdin instead (same {PROMPT_BYTES}-byte limit)")
    parser.add_argument("--project", help="project id; required unless --blank-slate")
    parser.add_argument("--project-root", help="its folder; required unless --blank-slate")
    # No default: the caller picks the agent on purpose. No local list either:
    # Tether decides which tools can start a root (`rootCapable` in /v1/tools)
    # and its refusal names them.
    parser.add_argument("--tool", type=tool_slug, required=True, help=(
        "required: claude-code, codex, pi or agy (Antigravity); aico-agent runs Aico's own harness."))
    parser.add_argument("--role", default="portfolio-root", help=argparse.SUPPRESS)
    parser.add_argument("--work-role",
                        help="required for a new session: coordinator, implementation, design, research, review, recon, hunting, operations, selection, verification, reporting, mapping or other; it picks the launch defaults")
    parser.add_argument("--work-role-name", help=rare("optional display name (1-128 characters)"))
    parser.add_argument("--lead-root", help=argparse.SUPPRESS)
    parser.add_argument("--facet", help=argparse.SUPPRESS)
    parser.add_argument("--resume-session", help=rare("exact native session ID: Claude/Codex/Pi UUID; owner adapter validates format/support"))
    parser.add_argument("--model", help="default: the launch table (st models route --role ROLE --tool TOOL). Pi needs provider/model, Codex a catalog name (gpt-6.1-sol), Claude Code an alias or full name. "
                        "Create prints what it filled in; a retry passes those values (retryWith)")
    parser.add_argument("--reasoning-effort", choices=EFFORTS)
    parser.add_argument("--daybreak", choices=("on", "off"), help=rare("Daybreak for this launch; leaves shared defaults alone. Codex: only models its catalog lists with "
                        "Daybreak for this account (on any other, create refuses and names the ones that have it); "
                        "Pi: openai/gpt-6-sol only"))
    parser.add_argument("--blank-slate", action="store_true", help=rare(
        "fresh session in a new empty workspace with no project, memory, skill, plugin, MCP or "
        "context hook; only the harness's own prompt and yours (claude-code, codex, pi; docs/root-control.md)"))
    parser.add_argument("--instructions", metavar="PROMPT[@REVISION]", help=rare(
        "add this prompt revision to the agent's instructions, kept for the session's restarts; "
        "default revision: the prompt's current one. A Blank Slate session gets only these"))
    parser.add_argument("--host", help=rare(
        "start it on this host from ~/.config/tether/hosts.json (powered on if off); --project-root is the "
        "host's path. auto: Tether picks one with room for --needs (st aico placement shows them)"))
    parser.add_argument("--needs", metavar="mem=6G,cpu=2[,cap=live-ready]", help=rare(
        "with --host: what the session needs, held for it on that host until it ends; no room answers at_capacity"))
    parser.add_argument("--pool", type=pool_name, metavar="NAME", help=rare(
        "with --host auto: pick only from this placement pool (placement.json pools, e.g. neri-hunt); "
        "default: the default pool"))
    parser.add_argument("--entry", type=entry_spec, metavar="NAME:ARG", help=rare(
        "run the agent through the program the host's ~/.config/tether/entries.json names NAME, with ARG; "
        "not with --instructions"))
    parser.add_argument("--root-socket", type=socket_path, help=argparse.SUPPRESS)
    # Older callers (SummitFlow before it dropped the web app surface) still pass `--surface aico`.
    parser.add_argument("--surface", choices=("aico",), default="aico", help=argparse.SUPPRESS)
    return parser


def create_launch(args: argparse.Namespace, refuse: typing.Callable[[str], typing.NoReturn]) -> tuple[dict | None, dict]:
    """The launch table's row for the work role and what it filled in; the checks on the work role come first.
    Fills args from the row, so this runs before create_check_options reads them."""
    if args.work_role is not None and (not re.fullmatch(KEY, args.work_role) or args.work_role == "unknown"):
        refuse("expected a declared work role ID; unknown is reserved for legacy sessions")
    if args.work_role_name is not None and (not args.work_role or not args.work_role_name.strip()
            or len(args.work_role_name) > 128 or re.search(r"[\x00-\x1f\x7f]", args.work_role_name)):
        refuse("work role name must be 1-128 characters of single-line text")
    launch, applied = None, {}
    if args.work_role is not None:
        try:
            launch = launch_row(args.work_role, args.tool, args.model, args.project)
        except ValueError as error:
            if args.resume_session is None:  # a resumed session keeps the role it was started with
                refuse(str(error))
            launch = None
        # A hard rule: nothing reaches Tether, on this computer or a host, with an entry or without.
        if (reason := launch_refusal(args.work_role, args.tool, args.model, launch, args.project)) is not None:
            refuse(reason)
        # An entry has its own provider setup; a host's login is the same account's plan.
        if args.entry is None and (reason := no_plan_refusal(args.work_role, args.tool, launch)) is not None:
            refuse(reason)
        if launch is not None:
            applied = apply_launch_defaults(args, launch)
    return launch, applied


def create_check_options(args: argparse.Namespace, refuse: typing.Callable[[str], typing.NoReturn]) -> dict | None:
    """Refuse options that don't go together, settle the project of a Blank Slate, and return --needs parsed."""
    if args.blank_slate:
        if args.project_root is not None or args.resume_session is not None:
            refuse("--blank-slate starts fresh in its own empty workspace; drop --project-root, "
                   "and --resume-session")
        if args.project is None:
            # A blank slate is its own empty workspace, outside the project registry.
            args.project = "blank-slate"
    elif args.project is None or args.project_root is None:
        refuse("--project and --project-root are required unless --blank-slate")
    if any(not re.fullmatch(KEY, value) for value in
           (args.request_id, args.project, args.role, *(v for v in (args.lead_root, args.facet) if v is not None))):
        refuse("invalid root metadata")
    if args.blank_slate:
        args.project_root = blank_slate_workspace(args.request_id)
    if (not os.path.isabs(args.project_root) or os.path.normpath(args.project_root) != args.project_root
            or "\0" in args.project_root):
        refuse("project root must be an exact normalized absolute path")
    if args.resume_session is not None and not re.fullmatch(KEY, args.resume_session):
        refuse("resume requires a bounded exact native session ID")
    if args.model is not None and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}", args.model):
        refuse("invalid model identifier")
    if args.tool == "pi" and not (args.model and re.fullmatch(PI_MODEL, args.model)):
        # Pi has no default model to fall back on, here or on a host: Tether would answer invalid_body.
        refuse(PI_MODEL_REASON)
    if args.stdin and args.prompt is not None:
        refuse("conflicting prompt options")
    if args.host is not None and not re.fullmatch(HOST_NAME, args.host):
        refuse("--host expects a host name from ~/.config/tether/hosts.json")
    auto = args.host == AUTO_HOST
    needs = None
    if auto and args.needs is None:
        refuse("--host auto needs --needs mem=6G,cpu=2[,cap=live-ready]")
    if args.needs is not None:
        if args.host is None:
            refuse("--needs goes with --host auto or --host NAME")
        try:
            needs = parse_needs(args.needs)
        except ValueError as error:
            refuse(f"--needs: {error}")
    if args.pool is not None and not auto:
        refuse("--pool goes with --host auto")
    if args.entry is not None and args.tool not in ENTRY_API:
        refuse("--entry runs claude-code, codex and pi sessions only")
    if args.entry is not None and args.instructions is not None:
        refuse("--entry does not take --instructions")
    if args.host is not None and (here := agent_host()):
        # A host's Tether reaches no other host; the workstation's hub does.
        refuse(f"--host works from the workstation only; on agent host {here}, "
               "st aico create without --host starts the session on this host")
    return needs


def create_launch_note(output: dict, args: argparse.Namespace, launch: dict | None, applied: dict) -> None:
    if launch is not None:
        output["launchDefault"] = {"job": launch.get("job"), "applied": applied,
                                   "table": f"st models route --role {args.work_role} --tool {args.tool}"}
        if applied:
            # The filled values are part of the request digest: a retry passes them as flags so the digest stays the same.
            output["launchDefault"]["retryWith"] = " ".join(retry_flags(applied))
        if launch.get("use", True) is not True:
            output["launchDefault"]["note"] = str(launch.get("why") or "")[:300]
    elif args.work_role is not None and args.resume_session is None and args.tool in LAUNCH_TOOLS:
        output["launchDefault"] = {"applied": {}, "note": "Aico's launch table could not be read; the tool's own settings apply"}


def refuse_unready(collector: Collector, endpoint: str, args: argparse.Namespace,
                   refuse: typing.Callable[[str], typing.NoReturn]) -> None:
    """Refuse a launch the tool can't run here before anything reaches Tether. May turn Daybreak off for it."""
    auto = args.host == AUTO_HOST
    if args.host and not auto and args.host != LOCAL_HOST:
        # This computer's Codex and Pi logins say nothing about the host's; ask its Tether.
        if (reason := host_tool_unavailable(collector, endpoint, args.host, args.tool)):
            refuse(reason)
    elif args.tool == "pi" and args.entry is None and (reason := pi_provider_unavailable(args.model)):
        # Nothing reaches Tether, so the same request id can be retried with the right provider.
        # An entry's Pi has its own provider setup; this computer's says nothing about it.
        refuse(reason)
    on_this_computer = args.host in (None, LOCAL_HOST)
    if on_this_computer and args.tool == "pi" and (block := opencode_go_quota_block(args.model)):
        # Nothing reaches Tether, so the same request id can be retried after the reset.
        refuse(f"opencode-go quota is used up ({block}); pick another model or launch after the reset")
    # This computer's Codex login and catalog say nothing about an entry's Codex.
    local_codex = on_this_computer and args.tool == "codex" and args.entry is None
    if local_codex and (reason := codex_model_unavailable(args.model)):
        # Nothing reaches Tether, so the same request id can be retried with the right model.
        refuse(reason)
    if (local_codex and args.daybreak == "on"
            and (reason := codex_daybreak_unavailable(args.model))):
        refuse(reason)
    if (local_codex and args.daybreak is None and (catalog := codex_catalog()) is not None
            and catalog[0].get("daybreak") is True and codex_daybreak_unavailable(args.model)):
        # Codex's shared config turns Daybreak on, and this model lacks it: Codex would reject
        # the first turn and leave an idle root, so this one launch runs without it.
        args.daybreak = "off"
    # The hub forwards an entry only when it runs entries for this tool itself.
    if args.entry is not None and (reason := entry_api_refusal(collector, endpoint, args.tool)):
        refuse(reason)


def create_payload(args: argparse.Namespace, prompt: str, instructions: dict | None, needs: dict | None,
                   output: dict) -> tuple[dict, str]:
    """What goes to Tether and the digest of the fields a retry must repeat."""
    payload = {"requestId": args.request_id, "tool": args.tool, "projectId": args.project,
               "projectRoot": args.project_root, "initialPrompt": prompt, "role": args.role,
               "leadRootReference": args.lead_root, "facetCapsuleRef": args.facet}
    # Run from an Aico session: Tether records it as the
    # launcher, so the root joins its coordinator (or makes it one).
    creator = caller_widget_id()
    if isinstance(creator, str) and re.fullmatch(WIDGET, creator):
        payload["launchedBy"] = creator
    if args.host:
        # Not part of the digest: the host's Tether computes it without the field.
        payload["host"] = args.host
    if needs is not None:
        payload["needs"] = needs
    if args.pool is not None:
        payload["pool"] = args.pool
    fields = [args.tool, args.project, args.project_root, prompt, args.role, args.lead_root, args.facet]
    if args.resume_session:
        payload["resumeSessionId"] = args.resume_session
        fields.append(args.resume_session)
    if args.model or args.reasoning_effort or args.daybreak is not None:
        selection = {"model": args.model, "reasoningEffort": args.reasoning_effort}
        if args.daybreak is not None:
            selection["daybreak"] = args.daybreak == "on"
        payload.update(selection)
        fields.append(selection)
    if args.work_role:
        payload.update(workRole=args.work_role, workRoleDisplayName=args.work_role_name)
        fields.append({"workRole": args.work_role, "workRoleDisplayName": args.work_role_name})
    if instructions:
        payload["instructions"] = instructions
        fields.append({"instructions": instructions["revision"]})
        output["instructions"] = {key: instructions[key] for key in ("prompt", "name", "revision")}
    if args.entry is not None:
        payload["entry"] = args.entry
        fields.append({"entry": [args.entry["name"], args.entry["arg"]]})
        output["entry"] = args.entry
    digest = hashlib.sha256(json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
    return payload, digest


def post_root(collector: Collector, endpoint: str, args: argparse.Namespace, payload: dict,
              receipt_seconds: int) -> tuple[int, dict]:
    auto = args.host == AUTO_HOST
    # Said only once the host is slow to answer (powering on): a refusal comes back at once.
    waiting = threading.Timer(HOST_WAIT_NOTICE_SECONDS, lambda: print(
        f"st aico create: starting on {'the host Tether picks' if auto else args.host}; "
        "if it is off this waits for it to power on "
        f"(up to {HOST_CREATE_SECONDS // 60} min)", file=sys.stderr, flush=True))
    if args.host and args.host != LOCAL_HOST:
        waiting.daemon = True
        waiting.start()
    try:
        return collector.receipt(endpoint, "/v1/roots", payload, timeout=receipt_seconds)
    finally:
        waiting.cancel()


def raise_create_refusal(status: int, data: dict, output: dict) -> typing.NoReturn:
    """Tether's answer other than a receipt, as the refusal to report; output gets what it named."""
    errors = {400: ("invalid_body", "unsupported_tool", "work_role_required", "prompt_too_long", "unknown_host",
                    "unknown_pool", "unknown_entry", "entry_unsupported"),
              409: ("request_conflict", "recovery_pending", "conversation_open", "host_unavailable",
                    "outcome_uncertain", "at_capacity"),
              422: ("launch_unavailable", "unknown_agent", "unknown_model", "entry_unavailable"),
              503: ("unavailable",)}
    reason = data.get("error")
    if reason not in errors.get(status, ()):
        raise Unavailable("create_receipt_unqualified")
    supported = data.get("supported")
    if (reason == "unsupported_tool" and isinstance(supported, list) and 0 < len(supported) <= 50
            and all(isinstance(slug, str) and re.fullmatch(TOOL_SLUG, slug) for slug in supported)):
        output["supportedTools"] = supported
    # Tether is resuming this conversation in its own session after a crash.
    if reason == "recovery_pending" and isinstance(data.get("widgetId"), str) \
            and re.fullmatch(WIDGET, data["widgetId"]):
        output["recoveringWidget"] = data["widgetId"]
    if reason == "at_capacity":
        # Nothing was reserved or created: the same create can be repeated.
        output["hosts"] = placement_hosts(data.get("hosts"))
    if reason == "unknown_pool":
        output["pools"] = pool_names(data.get("pools"))
    refusal = Unavailable(reason)
    # The hub's own words for why the host could not take it (host_unavailable).
    refusal.detail = reason_detail(data.get("reason"))
    refusal.refused = status in (400, 422) or reason in REFUSED_CREATES
    raise refusal


def check_create_receipt(args: argparse.Namespace, status: int, data: dict, digest: str) -> None:
    host = data.get("hostIdentity")
    generation = data.get("generation")
    state = data.get("status")
    if (data.get("owner") != "aico" or data.get("requestId") != args.request_id
            or data.get("digest") != digest or data.get("role") != args.role
            or data.get("workRole") != args.work_role or data.get("workRoleDisplayName") != args.work_role_name
            or data.get("leadRootReference") != args.lead_root or data.get("facetCapsuleRef") != args.facet
            or not surface_identity("aico", host, data.get("surfaceLocator"))
            or not isinstance(data.get("logicalSessionId"), str)
            or not re.fullmatch(KEY, data["logicalSessionId"])
            or state not in ("running", "pending", "uncertain", "ended")
            or status != (202 if state in ("pending", "uncertain") else 200)
            or state == "running" and generation is None
            or generation is not None and (not isinstance(generation, str) or not re.fullmatch(GENERATION, generation))
            or state == "ended" and generation is not None):
        raise Unavailable("create_receipt_unqualified")


def create_output(collector: Collector, args: argparse.Namespace, payload: dict, data: dict, output: dict) -> None:
    auto = args.host == AUTO_HOST
    output.update({key: data[key] for key in ("digest", "hostIdentity", "logicalSessionId", "generation", "surfaceLocator", "status")})
    if auto:
        # Where Tether put it: a remote root's answer names its host.
        picked = data.get("host")
        output["host"] = picked if isinstance(picked, str) and re.fullmatch(HOST_NAME, picked) else "local"
    output.update(launch_deferral(data))
    output.update(workRole=args.work_role, workRoleDisplayName=args.work_role_name)
    if "launchedBy" in payload:
        output["launchedBy"] = payload["launchedBy"]
    # Either name reaches a local one with `st sessions send`; the agent id exists once its agent has started.
    if output.get("host", "local") == "local":
        output["sendTo"] = args.request_id
    if isinstance(name := data.get("agentName"), str) and re.fullmatch("[A-Za-z]+", name):
        output["agentName"] = name
    output["agentId"] = started_agent_id(collector, output)
    if args.model or args.reasoning_effort:
        output["requested"] = {"model": args.model, "effort": args.reasoning_effort}
    output["next"] = (f"st aico wait session {args.request_id}, st aico root report {args.request_id}, "
                      f"st aico root end {args.request_id}")


def create_main(argv: list[str]) -> int:
    parser = create_parser()
    args = parser.parse_args(argv)

    def refuse(message: str) -> typing.NoReturn:
        """The options parsed: a refusal from here on is one line, without the usage."""
        parser.exit(2, f"{parser.prog}: error: {message}\n")

    launch, applied = create_launch(args, refuse)
    needs = create_check_options(args, refuse)
    try:
        endpoint = owner_endpoint(args.root_socket)
    except argparse.ArgumentTypeError as error:
        refuse(f"invalid owner transport configuration: {error}")
    receipt_seconds = HOST_CREATE_SECONDS if args.host else 10
    collector = Collector(endpoint, "", "", time.monotonic() + receipt_seconds + CREATE_RECEIPT_RESERVE, threading.Event())
    output = {"owner": "aico", "requestId": args.request_id}
    if args.host:
        output["host"] = args.host
    create_launch_note(output, args, launch, applied)
    try:
        prompt = admin_stdin(collector) if args.stdin else args.prompt
        if prompt is None and args.resume_session:
            prompt = "Resume this exact saved session. Reconcile current state after the crash before continuing."
        if (problem := prompt_error(prompt)) is not None:
            refuse(problem)
        refuse_unready(collector, endpoint, args, refuse)
        instructions = None
        if args.instructions is not None:
            try:
                instructions = resolve_instructions(args.instructions)
            except ValueError as error:
                refuse(str(error))
        payload, digest = create_payload(args, prompt, instructions, needs, output)
        status, data = post_root(collector, endpoint, args, payload, receipt_seconds)
        if status not in (200, 202):
            raise_create_refusal(status, data, output)
        check_create_receipt(args, status, data, digest)
        create_output(collector, args, payload, data, output)
        emit_json(collector, output)
        return 0
    except (ValueError, UnicodeError):
        refuse("invalid prompt or UTF-8 input")
    except (Unavailable, Stopped) as error:
        refused = isinstance(error, Unavailable) and error.refused
        output.update(status="refused" if refused else "uncertain",
                      reason=str(error) if isinstance(error, Unavailable) else "deadline")
        if isinstance(error, Unavailable) and error.detail:
            output["detail"] = error.detail
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0
    return 1
