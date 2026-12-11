"""Terminal-chrome classification for Codex, Claude Code, and Pi panes."""

from __future__ import annotations

import re

from aico_cli.protocol import CAPTURE_LIMIT, CONTROL, SECRET, Unavailable

PROMPT = re.compile(r"^\s*[›❯]\s?(.*)$")
EMPTY_PROMPTS = {"", "Ask Codex to do anything"}
WORKED = re.compile(r"^[─━\s]*(?:[•●]\s*)?Worked for\s+\S.+$", re.IGNORECASE)
ACTIVE = re.compile(
    r"^[\s•●◦✻✽✶✳⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]*"
    r"(?:(?:Working|Compacting context)(?:…|\.\.\.)?(?:\s*\([^)]*\))?"
    r"(?:\s*·\s*\d+\s+background terminals? running(?:…|\.\.\.)?"
    r"(?:\s*·\s*/ps to view\s*·\s*/stop to close)?)?|"
    r"(?:Running|Calling|Executing|Thinking|Searching|Reading|Editing|Testing)\b.*"
    r"(?:esc to interrupt|\btool\b|\([^)]*\)))\s*$", re.IGNORECASE,
)
FOOTER = re.compile(
    r"^(?:[─━]+|.*\s·\s.*\bcontext\s+\d{1,3}%\s*(?:left|remaining)\b.*|"
    r"context\s+\d{1,3}%\s*(?:left|remaining)\b.*|"
    r"\d{1,3}%\s*context\s*(?:left|remaining)\b.*)$", re.IGNORECASE,
)
BANNERS = (
    ("approval", re.compile(
        r"^(?:[⚠!]\s*)?(?:Would you like to (?:run|proceed).*\?|"
        r"Do you want to (?:run|proceed|allow).*\?|Approval required(?:[:.].*)?|"
        r"Waiting for (?:your )?approval[.!]?)$", re.IGNORECASE)),
    ("capacity", re.compile(
        r"^(?:[⚠!]\s*)?(?:You've hit your usage limit.*|"
        r"You have hit your usage limit.*|Usage limit reached.*|"
        r"Rate limit (?:reached|exceeded).*|Model (?:is )?(?:at capacity|overloaded).*|"
        r"API Error:\s*(?:429|529)\b.*)$", re.IGNORECASE)),
    ("error", re.compile(
        r"^(?:[⚠!]\s*(?:Error|Connection failed|Authentication failed)\b.*|"
        r"API Error:\s*(?:401|403|5\d\d)\b.*|"
        r"Reconnecting\.\.\.\s*\d+/\d+.*)$", re.IGNORECASE)),
)
CLAUDE_PAUSED = re.compile(r"Session paused[.!]?", re.IGNORECASE)
CLAUDE_SAFEGUARD = re.compile(r"Safeguard\b.*\bflagged\b.*", re.IGNORECASE)
CLAUDE_CHOICE = re.compile(r"[1-9]\.\s+\S.*")
CLAUDE_RETRY = re.compile(
    r"Waiting for API response\b.*\bwill retry\s+in\s+\d+\s*"
    r"(?:s|sec(?:ond)?s?)\b[.!]?", re.IGNORECASE,
)
CLAUDE_PROMPT = re.compile(r"\s*[❯›]\s?.*")

# What tmux reports as a pane's foreground command once its agent has exited and
# the pane is back at the login shell. The launch wrapper is a shell too, and it
# leads the process group the agent runs in, so a shell there is only a hint:
# the agent is gone when every process in that group is a shell.
SHELLS = frozenset({"bash", "sh", "dash", "zsh", "fish"})


def classify_claude(raw: bytes) -> tuple[dict, str]:
    """Recognize only current modal/retry chrome; never retain Claude pane text."""
    if len(raw) > CAPTURE_LIMIT:
        raise Unavailable("capture_limit")
    lines = CONTROL.sub("", raw.decode("utf-8", errors="replace")).splitlines()
    visible = []
    fenced = False
    for line in lines:
        fence = line.strip().startswith(("```", "~~~"))
        visible.append(not fenced and not fence)
        if fence:
            fenced = not fenced
    tail = [(i, line.strip()) for i, line in enumerate(lines)
            if line.strip() and i >= len(lines) - 12]
    # A prompt in this region can be an editable draft, and a modal above a
    # later prompt is history. Neither is current decision chrome.
    current = bool(tail) and all(visible[i] for i, _ in tail) and not any(
        CLAUDE_PROMPT.fullmatch(line) for _, line in tail)
    terminal = "ambiguous"
    if current:
        body = [line for _, line in tail]
        retry = bool(CLAUDE_RETRY.fullmatch(body[-1]))
        choice = body[:-1] if retry else body
        # The complete modal must end at the visible bottom (or immediately
        # before the retry countdown). Prefix prose is allowed as context.
        paused = next((i for i, line in enumerate(choice) if CLAUDE_PAUSED.fullmatch(line)), None)
        if (paused is not None and paused + 2 < len(choice)
                and CLAUDE_SAFEGUARD.fullmatch(choice[paused + 1])
                and all(CLAUDE_CHOICE.fullmatch(line) for line in choice[paused + 2:])):
            terminal = "input_required"
        elif retry:
            terminal = "retrying"
    return {"terminal": terminal, "draft_present": False, "low_context": False,
            "banners": [], "markers": []}, ""


def classify_pi(raw: bytes) -> tuple[dict, str]:
    """Recognize only Pi's working indicator and bottom banners; never retain Pi pane text."""
    if len(raw) > CAPTURE_LIMIT:
        raise Unavailable("capture_limit")
    lines = CONTROL.sub("", raw.decode("utf-8", errors="replace")).splitlines()
    tail = []
    fenced = False
    for i, line in enumerate(lines):
        fence = line.strip().startswith(("```", "~~~"))
        if not fenced and not fence and line.strip() and i >= len(lines) - 12:
            tail.append(line.strip())
        if fence:
            fenced = not fenced
    banners = sorted({kind for kind, pattern in BANNERS
                      if kind != "approval" and any(pattern.fullmatch(line) for line in tail)})
    terminal = "busy" if any(ACTIVE.fullmatch(line) for line in tail) else "ambiguous"
    return {"terminal": terminal, "draft_present": False, "low_context": False,
            "banners": banners, "markers": []}, ""


def classify(raw: bytes, profile: str = "codex") -> tuple[dict, str]:
    """Returns closed metadata and one sanitized sample; neither draft nor prose is emitted."""
    if profile == "claude-code":
        return classify_claude(raw)
    if profile == "pi":
        return classify_pi(raw)
    if profile != "codex":
        raise Unavailable("unsupported_profile")
    if len(raw) > CAPTURE_LIMIT:
        raise Unavailable("capture_limit")
    text = CONTROL.sub("", raw.decode("utf-8", errors="replace"))
    lines = text.splitlines()
    visible = []
    fenced = False
    for line in lines:
        fence = line.strip().startswith(("```", "~~~"))
        visible.append(not fenced and not fence)
        if fence:
            fenced = not fenced
    prompts = [i for i, line in enumerate(lines) if visible[i] and PROMPT.match(line)]
    final_prompt = prompts[-1] if prompts else len(lines)
    worked = [i for i, line in enumerate(lines)
              if i < final_prompt and visible[i] and WORKED.match(line)]
    prompt = prompts[-1] if prompts else None
    completion = worked[-1] if worked else -1
    # The editable region begins at the final prompt. Wrapped lines are drafts
    # until recognizable footer chrome; no draft bytes enter retained samples.
    draft = False
    if prompt is not None:
        match = PROMPT.match(lines[prompt])
        assert match is not None
        draft = match.group(1).strip() not in EMPTY_PROMPTS
        lines[prompt] = "[input_prompt]"
        i = prompt + 1
        while i < len(lines) and not FOOTER.match(lines[i].strip()):
            draft = draft or bool(lines[i].strip())
            lines[i] = "[draft_suppressed]" if lines[i].strip() else ""
            i += 1
    # Restrict warning recognition to the current bottom chrome after completion
    # and the previous submitted prompt; quoted/code/history lines never match.
    current_start = max(completion + 1, prompts[-2] + 1 if len(prompts) > 1 else 0)
    unquoted = []
    active = False
    for i, line in enumerate(lines):
        if visible[i]:
            active = active or (i > completion and bool(ACTIVE.fullmatch(line)))
            if i >= max(current_start, len(lines) - 12):
                unquoted.append(line)
    banners = sorted({kind for kind, pattern in BANNERS
                      if any(pattern.fullmatch(line.strip()) for line in unquoted)})
    if active:
        terminal = "busy"
    elif banners:
        terminal = "awaiting_input" if "approval" in banners else "ambiguous"
    elif prompt is not None and 0 <= completion < prompt:
        terminal = "turn_finished"
    elif prompt is not None:
        terminal = "awaiting_input"
    else:
        terminal = "ambiguous"
    context = re.findall(
        r"(?:\bcontext\s+(\d{1,3})%\s*(?:left|remaining)\b|"
        r"\b(\d{1,3})%\s*context\s*(?:left|remaining)\b)",
        "\n".join(unquoted), re.IGNORECASE,
    )
    low_context = bool(context and int(context[-1][0] or context[-1][1]) <= 10)
    markers = []
    if terminal == "ambiguous":
        # Future typed evaluation seam: structural markers only, never excerpts
        # of potentially private work, target content, prompts, or credentials.
        markers = ["visible_screen", *(["worked_marker"] if worked else []),
                   *(["input_prompt"] if prompts else []),
                   *[f"current_{kind}_banner" for kind in banners]]
    return {"terminal": terminal, "draft_present": draft, "low_context": low_context,
            "banners": banners, "markers": markers}, SECRET.sub("[redacted]", "\n".join(lines))


def is_shell(name: str) -> bool:
    return name.lstrip("-") in SHELLS


def group_is_shells(listing: str) -> bool:
    """pgrep -l output (pid, name per line) for the pane's foreground group."""
    names = [line.split(None, 1)[1] if len(line.split(None, 1)) == 2 else ""
             for line in listing.splitlines() if line.strip()]
    return bool(names) and all(is_shell(name) for name in names)
