package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"

	"aico/hook/lease"
)

// aico-hook agy EVENT: Antigravity's command hooks (~/.gemini/config/hooks.json), one event per call. Its payload
// is its own JSON (toolCall, conversationId, workspacePaths); this turns it into the Claude-style payload the guard
// and leases read and answers in agy's form: {"decision":"ask"} or {"decision":"deny","reason":...}.
//
// agy treats a hook that fails (non-zero exit, bad JSON, timeout, not found) as "go ahead" (seen live, agy 1.5.3).
// So only a printed deny stops a tool, and on any fault here the answer for a tool call is a deny. A missing binary
// or hooks.json can't answer at all: Tether checks both before it starts an agy session (agy.ts).
//
// "ask" leaves the call to agy's own permissions: a session's skip-permissions flag runs it, the deny rules of a
// one-shot `agy -p` still stop it. An empty answer doesn't mean that: agy -p refuses the tool (seen live, agy 1.5.3).

// agyTool maps agy's tool names to the names the guard and lease hook know.
var agyTool = map[string]string{"run_command": "Bash", "write_file": "Write", "edit_file": "Edit"}

const agyDeadlineNote = "aico-hook could not check this call"

const agyGoAhead = `{"decision":"ask"}`

func agyMain(args []string) int {
	event := ""
	if len(args) > 0 {
		event = args[0]
	}
	raw, _ := io.ReadAll(os.Stdin)
	var in map[string]any
	if json.Unmarshal(raw, &in) != nil {
		in = nil
	}
	fmt.Println(agyAnswer(event, in))
	return 0
}

func agyAnswer(event string, in map[string]any) (answer string) {
	defer func() {
		if r := recover(); r != nil {
			fmt.Fprintf(os.Stderr, "aico-hook agy crashed: %v\n%s", r, debug.Stack())
			answer = "{}"
			if event == "PreToolUse" {
				answer = agyDeny(agyDeadlineNote + fmt.Sprintf(" (it crashed: %v), so it was refused. Tell the owner.", r))
			}
		}
	}()
	switch event {
	case "PreToolUse":
		return agyPreTool(in)
	case "PostToolUse":
		if in != nil && agyLaunched() {
			agyDispatch("PostToolUse", in)
		}
	case "SessionStart":
		if in != nil && agyLaunched() {
			return agyInject(agyStart(in))
		}
	case "PreInvocation":
		if in != nil && agyLaunched() {
			return agyInject(agyInbox(in))
		}
	}
	return "{}"
}

func agyDeny(reason string) string {
	return mustJSON(map[string]any{"decision": "deny", "reason": reason})
}

func agyInject(text string) string {
	if text == "" {
		return "{}"
	}
	return mustJSON(map[string]any{"injectSteps": []any{map[string]any{"systemMessage": map[string]any{"systemMessage": text}}}})
}

// agyPayload is the Claude-style payload for one agy call. A file tool's path reaches the lease hook as file_path.
func agyPayload(event string, in map[string]any) map[string]any {
	out := map[string]any{"hook_event_name": event, "session_id": str(in["conversationId"]), "agy": true, "cwd": agyCwd(in),
		"transcript_path": str(in["transcriptPath"])}
	if src := str(in["source"]); src != "" {
		out["source"] = src
	}
	if reason := str(in["reason"]); reason != "" {
		out["reason"] = reason
	}
	call, _ := in["toolCall"].(map[string]any)
	if call == nil {
		return out
	}
	name := str(call["name"])
	args, _ := call["args"].(map[string]any)
	input := map[string]any{}
	if command, ok := args["CommandLine"]; ok {
		input["command"] = command
	}
	if path := str(args["Path"]); path != "" {
		input["file_path"] = path
	}
	if mapped, ok := agyTool[name]; ok {
		name = mapped
	}
	out["tool_name"], out["tool_input"] = name, input
	return out
}

// agyScratch is where agy works when it was given no folder (the hook itself runs in its config folder).
const agyScratch = "~/.gemini/antigravity-cli/scratch"

// agyCwd is where a shell command starts: the call's own Cwd, else agy's first folder (it works in that one).
func agyCwd(in map[string]any) string {
	if call, _ := in["toolCall"].(map[string]any); call != nil {
		if args, _ := call["args"].(map[string]any); args != nil {
			if cwd := str(args["Cwd"]); cwd != "" {
				return cwd
			}
		}
	}
	list, _ := in["workspacePaths"].([]any)
	for _, v := range list {
		if s := str(v); s != "" {
			return s
		}
	}
	return expand(agyScratch)
}

// agyPreTool runs the shared guard and leases. A lease warning can't be shown on an allowed call in agy's
// form, so an edit of a file another agent is working on is refused instead, which is the safer way round here.
func agyPreTool(in map[string]any) string {
	payload := agyPayload("PreToolUse", in)
	if str(payload["tool_name"]) == "" {
		return agyDeny(agyDeadlineNote + " (its input wasn't readable), so it was refused. Tell the owner.")
	}
	raw, _ := json.Marshal(payload)
	out := handle("agy", "PreToolUse", payload, raw)
	if out.Deny != "" {
		return agyDeny(out.Deny)
	}
	if name := str(payload["tool_name"]); name == "Write" || name == "Edit" || name == "Bash" {
		for _, line := range out.Context {
			if !lease.TeamAdvisory(line) {
				return agyDeny(line)
			}
		}
	}
	return agyGoAhead
}

func agyDispatch(event string, in map[string]any) {
	payload := agyPayload(event, in)
	raw, _ := json.Marshal(payload)
	handle("agy", event, payload, raw)
}

// agyLaunched: this agy is the one Tether started for a session, not an `agy -p` a session or job runs. It's the
// same check as the launch's context marker: AICO_CONTEXT_PID is this hook's parent or one of its few parents.
func agyLaunched() bool { return launchedByTether() }

func agyDeliveredMarkerPath(convID string) string {
	base := os.Getenv("XDG_RUNTIME_DIR")
	if base == "" {
		base = os.TempDir()
	}
	safe := strings.Map(func(r rune) rune {
		if r == '-' || r == '_' || r == '.' || (r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') {
			return r
		}
		return '_'
	}, convID)
	return filepath.Join(base, "aico-agy-delivered", safe)
}

func agyDeliveryAlreadySent(convID, hash string) bool {
	if convID == "" || hash == "" {
		return false
	}
	raw, err := os.ReadFile(agyDeliveredMarkerPath(convID))
	return err == nil && strings.TrimSpace(string(raw)) == hash
}

func agyMarkDelivered(convID, hash string) {
	if convID == "" || hash == "" {
		return
	}
	path := agyDeliveredMarkerPath(convID)
	if os.MkdirAll(filepath.Dir(path), 0o700) == nil {
		_ = os.WriteFile(path, []byte(hash+"\n"), 0o600)
	}
}

// agyDelivered is the context the launch wrote for this session (delivery.ts, kind hook).
func agyDelivered() string {
	dir := os.Getenv("AICO_DATA_DIR")
	if dir == "" && os.Getenv("AICO_WEB_DB") != "" {
		dir = filepath.Dir(os.Getenv("AICO_WEB_DB"))
	}
	if dir == "" {
		dir = os.Getenv("XDG_STATE_HOME")
		if dir == "" {
			dir = expand("~/.local/state")
		}
		dir = filepath.Join(dir, "aico")
	}
	body, err := os.ReadFile(filepath.Join(dir, "deliveries", os.Getenv("AICO_WIDGET_ID"), "AGENTS.md"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(body))
}

// agyStart registers the agent (so st sessions send reaches it) and hands over its instructions once per
// (conversationId, AICO_CONTEXT_DELIVERED) so re-entry/compact does not re-inject ~25KB AGENTS.md.
func agyStart(in map[string]any) string {
	convID := str(in["conversationId"])
	hash := os.Getenv("AICO_CONTEXT_DELIVERED")
	source := str(in["source"])
	if source == "" {
		source = str(in["reason"])
	}
	alreadySent := source == "compact" || agyDeliveryAlreadySent(convID, hash)
	var parts []string
	if !alreadySent {
		if body := agyDelivered(); body != "" {
			parts = append(parts, body)
			agyMarkDelivered(convID, hash)
		}
	}
	payload := agyPayload("SessionStart", in)
	if alreadySent && str(payload["source"]) == "" && str(payload["reason"]) == "" {
		// Re-entry on the same conversation with unchanged delivery hash: keep identity observed
		// without re-running startupBrief or duplicating context.
		payload["source"] = "compact"
	}
	raw, _ := json.Marshal(payload)
	if out := handle("agy", "SessionStart", payload, raw); len(out.Context) > 0 {
		parts = append(parts, out.Context...)
	}
	return strings.TrimSpace(strings.Join(parts, "\n\n"))
}

// agyInbox is what's waiting for this agent, shown before each model call: handshakes and ride-along lines.
func agyInbox(in map[string]any) string {
	cfg, err := loadConfig(dataDir())
	if err != nil {
		return ""
	}
	lease.SetBudget(started, cfg.Lease.StoreBudget())
	payload := agyPayload("UserPromptSubmit", in)
	h := lease.New(cfg.Lease, payload)
	h.Extra = func(event string) string { return memoryNotice(cfg, "antigravity", h.ID.AgentID, payload) }
	context, _ := h.InboxHook("turn", "antigravity")
	return context
}

// agyHooks is the hook set `aico-hook agy-install` writes: Aico's entry in agy's shared hooks.json. Timeouts sit
// well above the guard's own deadline (2 s); a timeout lets the tool run, so the guard must answer first.
// Matchers stay narrowed to tools the hook actually inspects so read-only calls (read_file, etc.) skip spawning.
const (
	agyPreToolMatcher  = "run_command|write_file|edit_file|mcp__.*|AskUserQuestion|request_user_input|request_user_input_async"
	agyPostToolMatcher = "run_command"
)

func agyHooks(binary string) map[string]any {
	one := func(event string, seconds int) map[string]any {
		return map[string]any{"type": "command", "command": binary + " agy " + event, "timeout": seconds}
	}
	return map[string]any{
		"SessionStart":  []any{one("SessionStart", 20)},
		"PreInvocation": []any{one("PreInvocation", 5)},
		"PreToolUse":    []any{map[string]any{"matcher": agyPreToolMatcher, "hooks": []any{one("PreToolUse", 15)}}},
		"PostToolUse":   []any{map[string]any{"matcher": agyPostToolMatcher, "hooks": []any{one("PostToolUse", 5)}}},
	}
}

// agyInstall puts Aico's entry in ~/.gemini/config/hooks.json, leaving any other named hook as it is.
func agyInstall() int {
	path := expand("~/.gemini/config/hooks.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		if err := json.Unmarshal(raw, &doc); err != nil {
			return fail("%s isn't JSON (%v); left as it is", path, err)
		}
	}
	doc["aico"] = agyHooks("~/.local/bin/aico-hook")
	body, _ := json.MarshalIndent(doc, "", "  ")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fail("%v", err)
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(body, '\n'), 0o644); err != nil {
		return fail("%v", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		return fail("%v", err)
	}
	return 0
}
