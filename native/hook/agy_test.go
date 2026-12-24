package main

import (
	"aico/hook/lease"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// One agy PreToolUse call through the real binary's logic, in a scratch project with real data/*.json.
func agyCheck(t *testing.T, root, name string, args map[string]any) string {
	t.Helper()
	in := map[string]any{"conversationId": "61981ce8-d721-429b-a226-799d8dc7106f", "workspacePaths": []any{root},
		"toolCall": map[string]any{"name": name, "args": args}}
	var out map[string]any
	if err := json.Unmarshal([]byte(agyPreTool(in)), &out); err != nil {
		t.Fatalf("answer isn't JSON: %v", err)
	}
	if d := out["decision"]; d != "deny" && d != "ask" {
		t.Fatalf("%s %v: answered %v; only deny and ask are safe in agy (an empty answer refuses in agy -p)", name, args, d)
	}
	reason, _ := out["reason"].(string)
	return reason
}

func TestAgyUsesSharedToolRules(t *testing.T) {
	root := sandbox(t)
	for _, command := range []string{
		"st service status",
		"aico vm list",
		"ssh coordinator.example true",
	} {
		if why := agyCheck(t, root, "run_command", map[string]any{"CommandLine": command}); why != "" {
			t.Errorf("refused %q: %s", command, why)
		}
	}

	outside := filepath.Join(filepath.Dir(root), "outside.go")
	if why := agyCheck(t, root, "write_file", map[string]any{"Path": outside}); why != "" {
		t.Errorf("refused an unleased edit: %s", why)
	}

	if why := agyCheck(t, root, "run_command", map[string]any{"CommandLine": "git push origin main"}); why == "" {
		t.Error("shared publication guard allowed direct push")
	}
	if why := agyCheck(t, root, "request_user_input", nil); !strings.Contains(why, "tether ask create") {
		t.Errorf("want shared Needs you handoff, got %q", why)
	}
}

func TestAgyBrokenGuardRulesRefuseShell(t *testing.T) {
	root := sandbox(t)
	path := filepath.Join(os.Getenv("AICO_HOOK_DATA"), "guard.json")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	check := func() {
		t.Helper()
		why := agyCheck(t, root, "run_command", map[string]any{"CommandLine": "pwd"})
		if !strings.Contains(why, "could not load its guard rules") {
			t.Errorf("want shared guard failure, got %q", why)
		}
	}
	check()
	if err := os.WriteFile(path, []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	check()

	for _, in := range []map[string]any{nil, {}, {"toolCall": map[string]any{}}} {
		if !strings.Contains(agyAnswer("PreToolUse", in), `"deny"`) {
			t.Errorf("allowed unreadable input: %v", in)
		}
	}
}

// A one-shot `agy -p` from inside a session inherits the launch's variables; it must not get the 25K context.
func TestAgyLaunchedOnlyForTheSessionItself(t *testing.T) {
	t.Setenv("AICO_CONTEXT_DELIVERED", "hash")
	t.Setenv("AICO_CONTEXT_PID", "999999")
	if agyLaunched() {
		t.Error("a pid that isn't a parent counted")
	}
	t.Setenv("AICO_CONTEXT_PID", strconv.Itoa(os.Getppid()))
	if !agyLaunched() {
		t.Error("the parent didn't count")
	}
	t.Setenv("AICO_CONTEXT_DELIVERED", "")
	if agyLaunched() {
		t.Error("no marker counted")
	}
}

func TestAgyInstallKeepsOtherHooks(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	path := filepath.Join(home, ".gemini/config/hooks.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"mine":{"Stop":[]}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if code := agyInstall(); code != 0 {
		t.Fatalf("exit %d", code)
	}
	raw, _ := os.ReadFile(path)
	var doc map[string]map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if doc["mine"] == nil || doc["aico"]["PreToolUse"] == nil {
		t.Fatalf("got %s", raw)
	}
	if !strings.Contains(string(raw), "aico-hook agy PreToolUse") {
		t.Fatalf("got %s", raw)
	}
	preGroup := doc["aico"]["PreToolUse"].([]any)[0].(map[string]any)
	postGroup := doc["aico"]["PostToolUse"].([]any)[0].(map[string]any)
	if preGroup["matcher"] != agyPreToolMatcher {
		t.Errorf("PreToolUse matcher = %v, want %q", preGroup["matcher"], agyPreToolMatcher)
	}
	if postGroup["matcher"] != agyPostToolMatcher {
		t.Errorf("PostToolUse matcher = %v, want %q", postGroup["matcher"], agyPostToolMatcher)
	}
}

// With no folder agy works in its scratch folder, and the hook runs in its config folder.
func TestAgyWithoutAFolderWorksInItsScratch(t *testing.T) {
	sandbox(t)
	in := map[string]any{"toolCall": map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "pwd && echo hi > a.txt"}}}
	if got := agyPreTool(in); got != agyGoAhead {
		t.Fatalf("refused: %s", got)
	}
}

func TestAgyStartDeduplicatesDeliveredContextAcrossReentry(t *testing.T) {
	root := sandbox(t)
	dataDir := t.TempDir()
	runDir := t.TempDir()
	delivDir := filepath.Join(dataDir, "deliveries", "w-agy-dedup")
	if err := os.MkdirAll(delivDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(delivDir, "AGENTS.md"), []byte("# Delivered Rules v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AICO_DATA_DIR", dataDir)
	t.Setenv("AICO_WIDGET_ID", "w-agy-dedup")
	t.Setenv("AICO_CONTEXT_DELIVERED", "hash-v1")
	t.Setenv("AICO_CONTEXT_PID", strconv.Itoa(os.Getppid()))
	t.Setenv("XDG_RUNTIME_DIR", runDir)

	in := map[string]any{"conversationId": "conv-dedup-1", "workspacePaths": []any{root}}
	first := agyStart(in)
	if !strings.Contains(first, "# Delivered Rules v1") {
		t.Fatalf("first agyStart missing delivered context: %q", first)
	}
	// Re-entry with same conversationId and delivery hash must not re-inject AGENTS.md.
	second := agyStart(in)
	if strings.Contains(second, "# Delivered Rules v1") {
		t.Fatalf("second agyStart re-injected duplicate AGENTS.md: %q", second)
	}
	// Updated delivery hash (e.g. after switchProject) delivers the new AGENTS.md.
	if err := os.WriteFile(filepath.Join(delivDir, "AGENTS.md"), []byte("# Delivered Rules v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AICO_CONTEXT_DELIVERED", "hash-v2")
	third := agyStart(in)
	if !strings.Contains(third, "# Delivered Rules v2") {
		t.Fatalf("updated hash agyStart did not deliver v2 context: %q", third)
	}
}

func TestAgyDeniedTeamWritesDoNotClaimLocalFiles(t *testing.T) {
	root := sandbox(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("AICO_WIDGET_ID", "abcd1234")
	t.Setenv("AICO_PROJECT_ID", "demo")
	t.Setenv("ST_COORD_SENSITIVE", "")
	for _, dir := range []string{".local/bin", ".config/aico"} {
		if err := os.MkdirAll(filepath.Join(home, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, ".config/aico/delivery.json"), []byte(`{"projects":{"demo":{"executor":{}}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".local/bin/st"), []byte(`#!/bin/sh
echo '{"overlaps":[{}]}'
`), 0700); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("git", "-C", root, "switch", "-c", "preview/review").Run(); err != nil {
		t.Fatal(err)
	}
	before := started
	started = time.Now()
	t.Cleanup(func() { started = before })
	for name, args := range map[string]map[string]any{
		"edit_file":   {"Path": filepath.Join(root, "a.txt")},
		"run_command": {"CommandLine": "echo hello > b.txt 2> c.txt"},
	} {
		if why := agyCheck(t, root, name, args); !strings.Contains(why, "overlap") {
			t.Errorf("expected a Team overlap for %s, got %q", name, why)
		}
	}
	other := lease.New(lease.Config{}, map[string]any{"session_id": "other"})
	paths := []string{filepath.Join(root, "a.txt"), filepath.Join(root, "b.txt"), filepath.Join(root, "c.txt")}
	if foreign, err := other.Foreign("demo", paths); err != nil || len(foreign) != 0 {
		t.Fatalf("denied command left writers or leases: %v %v", foreign, err)
	}
}
