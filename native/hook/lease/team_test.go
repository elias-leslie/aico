package lease

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func reviewFixture(t *testing.T) (string, func(string) *Hook, func() string) {
	t.Helper()
	root := sandbox(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("AICO_WIDGET_ID", "abcd1234")
	t.Setenv("AICO_PROJECT_ID", "demo")
	for _, dir := range []string{".local/bin", ".config/aico"} {
		if err := os.MkdirAll(filepath.Join(home, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, ".config/aico/delivery.json"), []byte(`{"projects":{"demo":{"executor":{}}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	st := `#!/bin/sh
echo "$@" >> "$HOME/calls"
echo "$WORK"
`
	if err := os.WriteFile(filepath.Join(home, ".local/bin/st"), []byte(st), 0700); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"switch", "-c", reviewBranch}, {"-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "base"}} {
		if out, err := exec.Command("git", append([]string{"-C", root}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("%s %v", out, err)
		}
	}
	t.Setenv("WORK", `{"confirmed":true}`)
	makeHook := func(path string) *Hook {
		return New(testConfig(), edit("test", filepath.Join(root, path)))
	}
	return root, makeHook, func() string {
		b, _ := os.ReadFile(filepath.Join(home, "calls"))
		return string(b)
	}
}

func TestPrepareClaimReleaseAndCommit(t *testing.T) {
	root, hook, calls := reviewFixture(t)
	path := "pages/[slug].tsx"
	h := hook(path)
	if stop, note := h.Edit(); stop || note != freshness || strings.Contains(calls(), "delivery prepare") {
		t.Fatal("expected local check, not a long remote build", note, calls())
	}
	sha, err := exec.Command("git", "-C", root, "rev-parse", "HEAD").Output()
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, ".git", "aico-checks", "receipts")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]string{"project": "demo", "checkout": root, "head": strings.TrimSpace(string(sha)), "state": "updated"})
	if err := os.WriteFile(filepath.Join(dir, "review-prepared-abcd1234.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AICO_COMMITTED_REVISION", strings.Repeat("b", 40))
	for range 2 {
		if stop, note := hook(path).Edit(); stop || note != "" {
			t.Fatal(stop, note, calls())
		}
	}
	if strings.Count(calls(), "claim") != 3 || !strings.Contains(calls(), "claim --hook --branch preview/review --path "+path) {
		t.Fatal(calls())
	}
	if _, err := h.Release("demo", root, path, false); err != nil || !strings.Contains(calls(), "release --path "+path) {
		t.Fatal(err, calls())
	}
	if line := h.TeamCommit(Project{"demo", root}, []string{path}); line != "" || !strings.Contains(calls(), "commit --branch preview/review --revision "+strings.Repeat("b", 40)) {
		t.Fatal(line, calls())
	}
}

func TestReviewOfflineOverlapAndPrivatePaths(t *testing.T) {
	root, hook, calls := reviewFixture(t)
	for _, p := range []string{".env", "assets/private.pem", "secrets/key", ".git/config", "../other"} {
		hook(p).Edit()
	}
	if calls() != "" {
		t.Fatal(calls())
	}
	t.Setenv("WORK", `{"confirmed":false}`)
	if stop, line := hook("page.ts").Edit(); stop || !TeamAdvisory(line) {
		t.Fatal(stop, line)
	}
	t.Setenv("WORK", `{"overlaps":[{"title":"never trust this"}]}`)
	if _, line := hook("other.ts").Edit(); !strings.Contains(line, "overlap") || strings.Contains(line, "never trust") || TeamAdvisory(line) {
		t.Fatal(line)
	}
	before := calls()
	if err := exec.Command("git", "-C", root, "switch", "-c", "private").Run(); err != nil {
		t.Fatal(err)
	}
	hook("private.ts").Edit()
	if calls() != before {
		t.Fatal("private work was announced")
	}
}

func TestReviewCheckoutMayDifferFromRegisteredRoot(t *testing.T) {
	root, hook, calls := reviewFixture(t)
	t.Setenv("AICO_PROJECT_ID", "registered")
	config := filepath.Join(os.Getenv("HOME"), ".config/aico/delivery.json")
	write := func(checkout string) {
		raw, _ := json.Marshal(map[string]any{"projects": map[string]any{"registered": map[string]any{"reviewHub": map[string]string{"checkout": checkout}}}})
		if err := os.WriteFile(config, raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(root, "other"))
	hook("page.ts").Edit()
	if calls() != "" {
		t.Fatal(calls())
	}
	write(root)
	for range 2 {
		t.Setenv("WORK", `{"overlaps":[{}]}`)
		if _, line := hook("page.ts").Edit(); !strings.Contains(line, "overlap") {
			t.Fatal(line)
		}
	}
	if strings.Count(calls(), "-P registered team work claim --hook") != 2 {
		t.Fatal(calls())
	}
}
