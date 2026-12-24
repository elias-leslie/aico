package lease

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// Team receives only public project paths in a configured Review checkout.
// Local lease ownership stays in Tether, including offline and sensitive work.
type reviewWork struct {
	Project
	st string
}

const reviewBranch = "preview/review"
const freshness = "Review freshness is unconfirmed. Run st delivery prepare --target review and read changed files. Keep offline edits and recheck before sharing."
const readOnlyTeam = "Team is read-only for this session. No shared edit was announced."
const branchChanged = "Team still has work on a different branch. Check st team work list before sharing."
const unconfirmed = "Team work is unconfirmed. Preserve local changes and check st team work list before sharing."

func (h *Hook) reviewWork(p Project) *reviewWork {
	project := h.ID.env["AICO_PROJECT_ID"]
	if project == "" || p.Root == "" ||
		!widgetID.MatchString(strings.TrimPrefix(h.ID.env["AICO_WIDGET_ID"], "aico-widget-")) || h.ID.sensitive() {
		return nil
	}
	home := h.ID.env["HOME"]
	if !filepath.IsAbs(home) {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(home, ".config/aico/delivery.json"))
	var policy struct {
		Projects map[string]struct {
			Executor json.RawMessage
			ReviewHub *struct{ Checkout string }
		}
	}
	if err != nil || json.Unmarshal(raw, &policy) != nil {
		return nil
	}
	row, ok := policy.Projects[project]
	if p.ID != project {
		// A linked worktree can have an unrelated folder name. Only the
		// exact configured Review checkout may supply its project identity.
		if row.ReviewHub == nil || row.ReviewHub.Checkout == "" || realPath(row.ReviewHub.Checkout) != p.Root {
			return nil
		}
		p.ID = project
	}
	if !ok || (row.ReviewHub == nil && len(row.Executor) == 0) ||
		(row.ReviewHub != nil && row.ReviewHub.Checkout != "" && realPath(row.ReviewHub.Checkout) != p.Root) {
		return nil
	}
	branch, err := exec.Command("git", "-C", p.Root, "branch", "--show-current").Output()
	if err != nil || strings.TrimSpace(string(branch)) != reviewBranch {
		return nil
	}
	return &reviewWork{p, filepath.Join(home, ".local/bin/st")}
}

var privatePart = regexp.MustCompile(`(?i)(^|/)(\.|secrets?(/|$)|credentials?(/|$)|node_modules(/|$))|\.(key|pem|p12|pfx)$|[{}*?\\[:cntrl:]]`)

func (w *reviewWork) relative(paths []string) []string {
	var shared []string
	seen := map[string]bool{}
	for _, path := range paths {
		rel, err := filepath.Rel(w.Root, realPath(projectPath(path, w.Root)))
		if err != nil || rel == "" || strings.TrimSpace(rel) != rel || privatePart.MatchString(rel) ||
			seen[rel] || ignored(w.Root, rel) {
			continue
		}
		seen[rel] = true
		shared = append(shared, rel)
	}
	return shared
}

// Agy cannot render advisory context on a successful edit.
func TeamAdvisory(text string) bool {
	for _, line := range strings.Split(text, "\n") {
		if line != freshness && line != unconfirmed && line != readOnlyTeam && line != branchChanged {
			return false
		}
	}
	return true
}

type workReply struct {
	ReadOnly      bool
	Confirmed     bool
	BranchChanged bool
	Overlaps      []json.RawMessage
}

func (w *reviewWork) run(args ...string) workReply {
	// A hook's optional Team lookup must fit the existing coordination
	// budget. CLI commit/release have no hook deadline. Keep Tether's
	// unused allowance for local ownership if the remote call is slow.
	docMu.Lock()
	until := deadline
	docMu.Unlock()
	ctx := context.Background()
	if !until.IsZero() {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, until)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, w.st, append([]string{"-P", w.ID}, args...)...)
	if !until.IsZero() {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	}
	cmd.Dir = w.Root
	// A conflict exits nonzero with a structured receipt. Do not pass remote
	// labels, messages or command output through a trusted hook prompt.
	start := time.Now()
	out, _ := cmd.Output()
	docMu.Lock()
	if !deadline.IsZero() {
		deadline = deadline.Add(time.Since(start))
	}
	docMu.Unlock()
	var result workReply
	if ctx.Err() != nil || json.Unmarshal(out, &result) != nil {
		return workReply{}
	}
	return result
}

func (w *reviewWork) send(action string, paths []string, all bool) string {
	if len(paths) == 0 && !(action == "release" && all) {
		return ""
	}
	args := []string{"team", "work", action}
	if action == "claim" {
		args = append(args, "--hook")
	}
	if action != "release" {
		args = append(args, "--branch", reviewBranch)
	}
	if action == "commit" {
		revision := os.Getenv("AICO_COMMITTED_REVISION")
		if !regexp.MustCompile("^[0-9a-f]{40}$").MatchString(revision) {
			return unconfirmed
		}
		args = append(args, "--revision", revision)
		if all {
			args = append(args, "--clean")
		}
	}
	for _, path := range paths {
		if strings.HasPrefix(path, "-") {
			args = append(args, "--path="+path)
			continue
		}
		args = append(args, "--path", path)
	}
	result := w.run(args...)
	if len(result.Overlaps) > 0 {
		return "Team reports overlapping edits. Check st team work list and coordinate with the other editor before changing shared files."
	}
	if result.BranchChanged {
		return branchChanged
	}
	if result.ReadOnly {
		return readOnlyTeam
	}
	if !result.Confirmed {
		return unconfirmed
	}
	return ""
}

// Full Review synchronization and acceptance run in the preparing agent's
// command, outside the editor's deadline. Consult the existing check receipt
// only for this exact session, Review checkout and revision.
func (w *reviewWork) prepared(widget string) bool {
	out, err := exec.Command("git", "-C", w.Root, "rev-parse", "--path-format=absolute", "--git-common-dir", "HEAD").Output()
	parts := strings.Split(strings.TrimSpace(string(out)), "\n")
	if err != nil || len(parts) != 2 {
		return false
	}
	name := "review-prepared-" + strings.TrimPrefix(widget, "aico-widget-") + ".json"
	raw, err := os.ReadFile(filepath.Join(parts[0], "aico-checks", "receipts", name))
	var r struct{ Project, Checkout, Head, State string }
	if err != nil || json.Unmarshal(raw, &r) != nil || r.Project != w.ID || r.Checkout != w.Root {
		return false
	}
	return r.Head == parts[1] && (r.State == "current" || r.State == "updated" || r.State == "ahead")
}

func (h *Hook) announce(paths []string, before bool) (bool, string) {
	if h.ID.env["AICO_PROJECT_ID"] == "" {
		return false, ""
	}
	groups := map[Project][]string{}
	for _, path := range paths {
		if p, ok := ProjectFor(path); ok {
			groups[p] = append(groups[p], path)
		}
	}
	var lines []string
	for p, group := range groups {
		w := h.reviewWork(p)
		if w == nil {
			continue
		}
		shared := w.relative(group)
		if len(shared) == 0 {
			continue
		}
		if before {
			if !w.prepared(h.ID.env["AICO_WIDGET_ID"]) {
				lines = append(lines, freshness)
			}
		}
		// A local lease is not a shared receipt. Recheck against the signed
		// snapshot, including after an offline edit or an earlier overlap.
		if line := w.send("claim", shared, false); line != "" {
			lines = append(lines, line)
		}
	}
	return false, strings.Join(lines, "\n")
}

// Only the final clean batch may clear a pending opaque unshared marker.
// Committed has already released this batch's own local file leases.
func (h *Hook) cleanCommit(p Project) bool {
	dirty, err := exec.Command("git", "-C", p.Root, "status", "--porcelain=v1", "-z", "--untracked-files=all").Output()
	if err != nil || len(dirty) != 0 {
		return false
	}
	store, err := h.storeFor(p.ID)
	if err != nil {
		return false
	}
	files, err := store.Active("file")
	if err != nil {
		return false
	}
	lin := h.lineage()
	session := lin.SessionIDs(h.ID)
	for _, l := range files {
		if isMine(l, session, lin.Anchor) {
			return false
		}
	}
	return true
}

func (h *Hook) TeamCommit(p Project, paths []string) string {
	if w := h.reviewWork(p); w != nil {
		return w.send("commit", w.relative(paths), h.cleanCommit(p))
	}
	return ""
}
