package lease

import (
	"strings"
	"testing"
)

func TestRouteOrdinaryAndRootPeerSession(t *testing.T) {
	sandbox(t)
	const widget = "abcd1234"
	t.Setenv("AICO_WIDGET_ID", widget)
	t.Setenv("AICO_AGENT_SLUG", "aico-agent")
	t.Setenv("AICO_PROJECT_ID", "sample")
	guest := map[string]any{"id": "afe00000", "host": "peer", "projectId": "sample", "status": "running", "tool": "claude-code"}
	fake.Sessions = []map[string]any{{"id": widget, "tool": "aico-agent", "projectId": "sample", "status": "running"}, guest}
	h := New(testConfig(), nil)
	h.BindSession()
	for _, tool := range []string{"claude-code", "codex", "pi", "agy", "aico-agent"} {
		guest["tool"] = tool
		o, err := h.Route(SendOpts{To: "afe00000", Text: "a question", Project: "wrong"})
		if err != nil || o.To != "afe00000@peer" || o.FromWindow != widget || o.Project != "sample" {
			t.Fatalf("route: %+v %v", o, err)
		}
	}
	guest["rootRequestId"] = "guest-review"
	o, err := h.Route(SendOpts{To: "guest-review", Text: "a question", SourceKey: "same"})
	if err != nil || o.To != "afe00000@peer" {
		t.Fatalf("root: %+v %v", o, err)
	}
	bad := o
	bad.Text = "untrusted\u2028input"
	if _, _, err := h.Send(bad); err == nil || len(h.Rows()) != 0 {
		t.Fatal("invalid remote text saved")
	}
	row, dup, err := h.Send(o)
	if err != nil || dup {
		t.Fatal(err)
	}
	if err = h.Relay(row, "send"); err == nil || !strings.Contains(err.Error(), "support session mail") {
		t.Fatalf("older peer: %v", err)
	}
	fake.Relay = func(map[string]any) (int, any) { return 421, nil }
	if err = h.Relay(row, "send"); err == nil ||
		!strings.Contains(err.Error(), "not sent. No direct route") ||
		!strings.Contains(err.Error(), "st sessions coordinate request afe00000@peer") ||
		!strings.Contains(err.Error(), "After approval, pipe the message to st sessions coordinate send LINK") ||
		strings.Contains(err.Error(), "offline") || strings.Contains(err.Error(), "Retry") || strings.Contains(err.Error(), o.Text) {
		t.Fatalf("missing direct route needs a qualified approval path: %v", err)
	}
	fake.Relay = func(map[string]any) (int, any) { return 503, nil }
	if err = h.Relay(row, "send"); err == nil || !strings.Contains(err.Error(), "delivery unconfirmed") ||
		!strings.Contains(err.Error(), "Retry the same command") || strings.Contains(err.Error(), "coordinate request") {
		t.Fatalf("configured peer unavailable: %v", err)
	}
	fake.Relay = func(map[string]any) (int, any) { return 403, nil }
	if err = h.Relay(row, "send"); err == nil ||
		!strings.Contains(err.Error(), "st sessions coordinate list") ||
		!strings.Contains(err.Error(), "st sessions coordinate request afe00000") ||
		strings.Contains(err.Error(), "Retry") || strings.Contains(err.Error(), o.Text) {
		t.Fatalf("denied route needs an approval path, not a blind retry: %v", err)
	}
	second, err := h.Route(SendOpts{To: "afe00000@peer", Text: o.Text, SourceKey: o.SourceKey})
	if err != nil {
		t.Fatal(err)
	}
	again, dup, err := h.Send(second)
	if err != nil || !dup || again["id"] != row["id"] || again["relay_pending"] != true {
		t.Fatalf("retry lost: %+v %v", again, err)
	}
	fake.Relay = func(msg map[string]any) (int, any) {
		if len(msg) != 3 || msg["from"] != widget || msg["action"] != "send" || msg["id"] != row["id"] {
			return 403, nil
		}
		return 200, map[string]any{"id": msg["id"], "accepted": true}
	}
	if err = h.Relay(again, "send"); err != nil {
		t.Fatal(err)
	}
	if len(h.Rows()) != 1 || truthy(h.Rows()[0]["relay_pending"]) {
		t.Fatalf("not delivered: %+v", h.Rows())
	}
	guest["available"] = false
	for _, name := range []string{"guest-review", "cc:123456@peer", "afe00000@../../x", "missing-widget"} {
		if _, err = h.Route(SendOpts{To: name}); err == nil {
			t.Fatalf("accepted %q", name)
		}
	}
}
