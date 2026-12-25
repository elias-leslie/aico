package lease

import (
	"strings"
	"testing"
)

func TestLocalRequestQueuesOnlyAFixedIdleCheck(t *testing.T) {
	sandbox(t)
	a, b := agent(sidA, ""), agent(sidB, "UserPromptSubmit")
	startWindow(t, a, "aaaa1111")
	startWindow(t, b, "bbbb2222")
	o := SendOpts{To: b.ID.AgentID, Text: "private request text", SourceKey: "same"}
	row, duplicate, err := a.Send(o)
	if err != nil || duplicate {
		t.Fatal("first send", err)
	}
	if line, err := a.QueueRequest(row, false); err != nil || line != InboxCheck {
		t.Fatalf("idle check: %q %v", line, err)
	}
	if len(fake.Deliveries) != 1 {
		t.Fatal(fake.Deliveries)
	}
	d := fake.Deliveries[0]
	if d["source"] != "inbox-check:"+b.ID.AgentID || d["session"] != "bbbb2222" ||
		d["ride"] != false || d["line"] != InboxCheck || strings.Contains(InboxCheck, o.Text) || a.Surfaced(row) {
		t.Fatalf("expected one content-free check without marking the request read: %v", d)
	}
	again, duplicate, err := a.Send(o)
	if err != nil || !duplicate {
		t.Fatal("retry", err)
	}
	if line, err := a.QueueRequest(again, duplicate); err != nil || line != "" || len(fake.Deliveries) != 1 {
		t.Fatalf("retry woke twice: %q %v", line, err)
	}
	// An active agent's natural turn consumes the request and cancels the idle check.
	if text, _ := b.InboxHook("turn", "codex"); !strings.Contains(text, o.Text) {
		t.Fatalf("failed to read request on active turn: %q", text)
	}
	if len(fake.Withdrawals) == 0 || fake.Withdrawals[0] != "bbbb2222/inbox-check:"+b.ID.AgentID {
		t.Fatalf("stale check left behind: %v", fake.Withdrawals)
	}
	if line, err := a.QueueRequest(row, false); err != nil || line != "" || len(fake.Deliveries) != 1 {
		t.Fatalf("read before queue should not wake: %q %v", line, err)
	}
}

func TestLocalRequestReadBeforeQueuedMarker(t *testing.T) {
	for _, scenario := range []struct {
		name  string
		newer bool
	}{{"withdraw after the last request is read", false}, {"keep while a newer request is unread", true}} {
		t.Run(scenario.name, func(t *testing.T) {
			sandbox(t)
			a, b := agent(sidA, ""), agent(sidB, "")
			startWindow(t, a, "aaaa1111")
			startWindow(t, b, "bbbb2222")
			row, _, err := a.Send(SendOpts{To: b.ID.AgentID, Text: "first request"})
			if err != nil {
				t.Fatal(err)
			}
			var read []map[string]any
			var newer map[string]any
			var sendErr error
			nextSender := agent(sidA, "")
			fake.BeforePut = func(name string) {
				if name == queuedDoc && read == nil {
					// Finish the explicit read before the sender's queued marker becomes visible.
					read = b.ReadInbox()
					if scenario.newer {
						newer, _, sendErr = nextSender.Send(SendOpts{To: b.ID.AgentID, Text: "newer request"})
					}
				}
			}
			if _, err := a.QueueRequest(row, false); err != nil {
				t.Fatal(err)
			}
			if len(read) != 1 || read[0]["id"] != row["id"] || !a.Surfaced(row) {
				t.Fatalf("recipient did not read the request: %v", read)
			}
			if scenario.newer {
				if sendErr != nil || newer == nil || a.Surfaced(newer) {
					t.Fatalf("newer request should be unread: %v %v", newer, sendErr)
				}
				if len(fake.Withdrawals) != 0 {
					t.Fatalf("withdrew a check while the newer request was unread: %v", fake.Withdrawals)
				}
				if line, err := nextSender.QueueRequest(newer, false); err != nil || line != InboxCheck {
					t.Fatalf("newer request did not queue its inbox check: %q %v", line, err)
				}
			} else if len(fake.Deliveries) != 1 || len(fake.Withdrawals) != 1 || fake.Withdrawals[0] != "bbbb2222/"+checkSource+b.ID.AgentID {
				t.Fatalf("queued inbox check survived the read: deliveries=%v withdrawals=%v", fake.Deliveries, fake.Withdrawals)
			}
		})
	}
}

func TestFYIAndReplyStayQuietAndWithdrawalPreservesOtherRequests(t *testing.T) {
	sandbox(t)
	a, b := agent(sidA, ""), agent(sidB, "")
	startWindow(t, a, "aaaa1111")
	startWindow(t, b, "bbbb2222")
	send := func(text string, fyi bool) string {
		t.Helper()
		row, _, err := a.Send(SendOpts{To: b.ID.AgentID, Text: text, FYI: fyi})
		if err != nil {
			t.Fatal(err)
		}
		if line, err := a.QueueRequest(row, false); err != nil || (line == InboxCheck) == fyi {
			t.Fatalf("unexpected line %q for %q: %v", line, text, err)
		}
		return str(row["id"])
	}
	send("for later", true)
	if fake.Deliveries[0]["ride"] != true || fake.Deliveries[0]["source"] != "coord:"+b.ID.AgentID {
		t.Fatal(fake.Deliveries)
	}
	first, second := send("one", false), send("two", false)
	if _, err := a.Confirm(first, true); err != nil {
		t.Fatal(err)
	}
	a.WithdrawStale(b.ID.AgentID)
	if len(fake.Withdrawals) != 0 {
		t.Fatal("dropped a check for the other unread request")
	}
	if _, err := b.Ack(second, "yes", "ready"); err != nil {
		t.Fatal(err)
	}
	b.WithdrawStale(b.ID.AgentID)
	if len(fake.Withdrawals) != 1 || fake.Withdrawals[0] != "bbbb2222/inbox-check:"+b.ID.AgentID {
		t.Fatalf("FYI kept the check alive: %v", fake.Withdrawals)
	}
	if line, err := b.Wake(a.ID.AgentID, b.ID.AgentID, true); err != nil || line == InboxCheck ||
		fake.Deliveries[len(fake.Deliveries)-1]["source"] != "coord:"+a.ID.AgentID {
		t.Fatalf("unexpected reply wake: %q %v", line, err)
	}
}

func TestWidgetSendPicksMainThreadAfterChildActivity(t *testing.T) {
	sandbox(t)
	sender, main, child := agent(sidA, ""), agent(sidB, "UserPromptSubmit"), agent(sidC, "")
	const widget = "abcd1234"
	fake.Sessions = []map[string]any{{"id": widget, "tool": "codex", "status": "running", "rootRequestId": "example-root"}}
	startWindow(t, main, widget)
	main.Cfg.MarkMain(main.ID)
	child.ID.Anchor = main.ID.Anchor
	child.Cfg.Observe(child.ID, false, true, false)
	for _, name := range []string{widget, "example-root"} {
		if to, err := sender.SendTarget(name); err != nil || to != main.ID.AgentID {
			t.Fatalf("%s selected %q, want main thread: %v", name, to, err)
		}
	}
	if sender.TargetFor(child.ID.AgentID) != nil {
		t.Fatal("a child must not use the main thread's wake")
	}
	if _, _, err := sender.Send(SendOpts{To: child.ID.AgentID, Text: "for the child"}); err != nil {
		t.Fatal(err)
	}
	if line, err := sender.Wake(main.ID.AgentID, sender.ID.AgentID, false); err != nil || line != "" {
		t.Fatalf("woke the main thread for a child-only request: %q %v", line, err)
	}
	row, _, err := sender.Send(SendOpts{To: widget, Text: "for the main thread"})
	if err != nil {
		t.Fatal(err)
	}
	if line, err := sender.Wake(widget, sender.ID.AgentID, false); err != nil || line == "" {
		t.Fatalf("failed to queue the notification: %q %v", line, err)
	}
	child.BindSession()
	if child.LocalWidget() != "" || len(child.Inbox()) != 1 {
		t.Fatal("child claimed a window message")
	}
	main.BindSession()
	if main.LocalWidget() != widget || len(main.Inbox()) != 1 {
		t.Fatalf("main thread did not adopt the waiting widget message: %v", main.Inbox())
	}
	if text, _ := main.InboxHook("turn", "claude_code"); !strings.Contains(text, "for the main thread") || strings.Contains(text, "for the child") {
		t.Fatalf("wrong inbox shown to the main thread: %s", text)
	}
	if line, err := sender.Wake(main.ID.AgentID, sender.ID.AgentID, false); err != nil || line != "" {
		t.Fatalf("already shown, but queued another wake: %q %v", line, err)
	}
	if _, err := main.Ack(str(row["id"]), "yes", "replied"); err != nil {
		t.Fatal(err)
	}
}

func TestSendTargetPrefersExactLiveWindowOverSessionPrefix(t *testing.T) {
	sandbox(t)
	sender, main, other := agent(sidA, ""), agent(sidB, ""), agent(sidC, "")
	widget := sidC[:8]
	register(t, other)
	startWindow(t, main, widget)
	session := map[string]any{"id": widget, "status": "running", "tool": "codex"}
	fake.Sessions = []map[string]any{session}
	if to, err := sender.SendTarget(widget); err != nil || to != main.ID.AgentID {
		t.Fatalf("window was mistaken for another agent: %q %v", to, err)
	}
	session["available"] = false
	if _, err := sender.SendTarget(widget); err == nil {
		t.Fatal("a stale registration must not override an unavailable window")
	}
}

func TestPiIdleWakesOnlyForActionableMail(t *testing.T) {
	sandbox(t)
	sender, recipient := agent(sidA, ""), agent(sidB, "PiIdle")
	register(t, sender, recipient)
	recipient.Extra = func(string) string { return "memory notice" }
	if _, _, err := sender.Send(SendOpts{To: recipient.ID.AgentID, Text: "just so you know", FYI: true}); err != nil {
		t.Fatal(err)
	}
	if text, _ := recipient.InboxHook("turn", "pi"); text != "" {
		t.Fatalf("an FYI should not start an idle Pi turn: %q", text)
	}
	if text, _ := agent(sidB, "UserPromptSubmit").InboxHook("turn", "pi"); !strings.Contains(text, "just so you know") {
		t.Fatalf("FYI lost before the next turn: %q", text)
	}
	if _, _, err := sender.Send(SendOpts{To: recipient.ID.AgentID, Text: "please review"}); err != nil {
		t.Fatal(err)
	}
	if text, _ := agent(sidB, "PiIdle").InboxHook("turn", "pi"); !strings.Contains(text, "please review") {
		t.Fatalf("request did not reach idle Pi: %q", text)
	}
}

func TestAgentWithoutHookCanReadAndReplyUsingItsLiveWidget(t *testing.T) {
	sandbox(t)
	const widget = "abcd1234"
	fake.Sessions = []map[string]any{{"id": widget, "tool": "aico-agent", "status": "running"}}
	t.Setenv("AICO_WIDGET_ID", widget)
	t.Setenv("AICO_AGENT_SLUG", "aico-agent")
	sender := agent(sidA, "")
	row, _, err := sender.Send(SendOpts{To: widget, Text: "can you see this?"})
	if err != nil {
		t.Fatal(err)
	}
	local := func() *Hook {
		h := New(testConfig(), nil)
		h.BindSession()
		return h
	}
	inbox := local().Inbox()
	if len(inbox) != 1 || inbox[0]["id"] != row["id"] || sender.Surfaced(row) {
		t.Fatalf("widget-only inbox: %+v", inbox)
	}
	if len(local().ReadInbox()) != 1 || !sender.Surfaced(row) {
		t.Fatal("an explicit widget read did not surface the request")
	}
	acked, err := local().Ack(str(row["id"]), "yes", "received")
	if err != nil || acked["acked_by"] != widget {
		t.Fatalf("ack: %v %v", acked, err)
	}
	reply, _, err := local().Send(SendOpts{To: sender.ID.AgentID, Text: "next step"})
	if err != nil || reply["from"] != widget || reply["from_window"] != widget {
		t.Fatalf("reply: %v %v", reply, err)
	}
	if _, err := sender.Ack(str(reply["id"]), "yes", "ready"); err != nil {
		t.Fatal(err)
	}
	if line, err := sender.Wake(widget, sender.ID.AgentID, true); err != nil || !strings.Contains(line, "Ack") {
		t.Fatalf("return notification: %q %v", line, err)
	}
	if ids := local().PendingIDs(); len(ids) != 1 || ids[0] != reply["id"] {
		t.Fatalf("missing pending reply id: %v", ids)
	}
	if len(local().ReadInbox()) != 1 || len(local().PendingIDs()) != 0 {
		t.Fatal("expected to read an ack")
	}
	if line, err := sender.Wake(widget, sender.ID.AgentID, true); err != nil || line != "" {
		t.Fatalf("reading the ack must suppress another notification: %q %v", line, err)
	}
	if _, err := local().Confirm(str(reply["id"]), false); err != nil {
		t.Fatalf("widget could not confirm reply: %v", err)
	}
}

func TestExplicitReadOnlyConsumesMyDisplayedNotifications(t *testing.T) {
	sandbox(t)
	sender, recipient, other := agent(sidA, ""), agent(sidB, ""), agent(sidC, "")
	req, _, err := sender.Send(SendOpts{To: recipient.ID.AgentID, Text: "please review"})
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range []*Hook{recipient, other} {
		if _, _, err := sender.Send(SendOpts{To: target.ID.AgentID, Text: "context", FYI: true}); err != nil {
			t.Fatal(err)
		}
	}
	if len(sender.PendingIDs()) != 0 || len(sender.ReadInbox()) != 1 || sender.Surfaced(req) || len(seenKeys(sender.ID.AgentID)) != 0 {
		t.Fatal("a sender cannot read a request on behalf of its recipient")
	}
	if ids := recipient.PendingIDs(); len(ids) != 2 || ids[0] != req["id"] {
		t.Fatalf("wrong pending IDs: %v", ids)
	}
	if len(recipient.Inbox()) != 2 || len(recipient.PendingIDs()) != 2 || len(recipient.ReadInbox()) != 2 {
		t.Fatal("a peek must leave the request and the FYI unread")
	}
	if rows := recipient.ReadInbox(); len(rows) != 1 || rows[0]["id"] != req["id"] || !sender.Surfaced(req) || len(recipient.PendingIDs()) != 0 {
		t.Fatal("the FYI should have been consumed, with the open request still listed as seen")
	}
	if len(other.Inbox()) != 1 || len(seenKeys(other.ID.AgentID)) != 0 {
		t.Fatal("an explicit read cannot consume another recipient's notifications")
	}
}

func TestSessionBindingRequiresLocalRunningAgent(t *testing.T) {
	sandbox(t)
	const widget = "abcd1234"
	t.Setenv("AICO_WIDGET_ID", widget)
	for _, descriptor := range []map[string]any{
		{"id": widget, "status": "running", "tool": "shell"},
		{"id": widget, "status": "running", "tool": "aico-agent", "host": "other"},
		{"id": widget, "status": "running", "tool": "aico-agent", "available": false},
		{"id": widget, "status": "ended", "tool": "aico-agent"},
		{"id": "1234abcd", "status": "running", "tool": "aico-agent"},
	} {
		fake.Sessions = []map[string]any{descriptor}
		h := New(testConfig(), nil)
		h.BindSession()
		if h.ID.AgentID == widget || h.LocalWidget() != "" {
			t.Fatalf("claimed unavailable session %+v", descriptor)
		}
	}
	fake.Sessions = []map[string]any{{"id": widget, "status": "running", "tool": "codex"}}
	t.Setenv("AICO_PROJECT_ID", "other")
	if New(testConfig(), nil).LocalWidget() != "" {
		t.Fatal("a different project's widget was treated as the sender")
	}
	t.Setenv("AICO_PROJECT_ID", "")
	h := New(testConfig(), nil)
	h.ID.Anchor = "1:2"
	h.BindSession()
	if h.ID.AgentID == widget || h.LocalWidget() != "" {
		t.Fatal("a stale harness claimed a live widget")
	}
}

func TestRemoteSendAndCloseRetriesBelongToOriginalSender(t *testing.T) {
	sandbox(t)
	const widget = "abcd1234"
	fake.Sessions = []map[string]any{{"id": widget, "tool": "codex", "status": "running", "projectId": "demo"}}
	sender, other := agent(sidA, ""), agent(sidB, "")
	startWindow(t, sender, widget)
	o := SendOpts{To: "1234abcd@peer", Host: "peer", FromWindow: widget, ToWindow: "1234abcd", Project: "demo", Text: "check the test"}
	if _, _, err := other.Send(o); err == nil {
		t.Fatal("accepted a different sender's window")
	}
	wrong := o
	wrong.To = "1234abcd@other"
	if _, _, err := sender.Send(wrong); err == nil {
		t.Fatal("accepted a mismatched remote address")
	}
	row, dupe, err := sender.Send(o)
	if err != nil || dupe {
		t.Fatalf("send: %v %t", err, dupe)
	}
	id := str(row["id"])
	if r, dupe, err := sender.Send(o); err != nil || !dupe || str(r["id"]) != id {
		t.Fatalf("send retry: %v %t %v", err, dupe, r)
	}
	entries := ledgerRows(t)
	if len(entries) != 1 || entries[0]["from_window"] != widget || entries[0]["host"] != o.Host ||
		entries[0]["to_window"] != o.ToWindow ||
		entries[0]["outgoing"] != true || entries[0]["relay_pending"] != true {
		t.Fatalf("remote routing data did not persist: %v", entries)
	}
	for range 2 {
		if r, err := sender.Confirm(id, true); err != nil || r["withdrawn"] != true || r["state"] != "closed" {
			t.Fatalf("withdraw: %v %v", err, r)
		}
	}
	if _, err := sender.Confirm(id, false); err == nil {
		t.Fatal("a withdrawal cannot be retried as a confirmation")
	}
	if _, err := other.Confirm(id, true); err == nil {
		t.Fatal("another agent claimed a remote withdrawal")
	}
}

func TestRemoteAcknowledgementNeverAuthorizesLocalChanges(t *testing.T) {
	sandbox(t)
	a, b := agent(sidA, ""), agent(sidB, "")
	req, _, err := a.Send(SendOpts{To: b.ID.AgentID, Text: "test"})
	if err != nil {
		t.Fatal(err)
	}
	id := str(req["id"])
	if _, err := b.Ack(id, "yes", "received"); err != nil {
		t.Fatal(err)
	}
	rows := ledgerRows(t)
	rows[0]["host"] = "peer"
	rows[0]["from_window"] = "abcd1234"
	fake.Put(coordDoc, map[string]any{"messages": rows})
	if a.AckAuthorizes(id, Lease{AgentID: b.ID.AgentID}, "demo") || a.yesForGone(id, "cc:gone") != nil {
		t.Fatal("remote yes authorized local leases or writer handover")
	}
	if b.mayCloseFor(rows[0]) {
		t.Fatal("a guest sender's window disappeared from local inventory and its exchange was taken over")
	}
	preflight := a.disruption("demo", []string{id}, func([]string) (string, error) { return "", nil })
	if len(preflight["handshakes"].([]map[string]any)) != 0 {
		t.Fatal("a remote reply counted as a local handover")
	}
}
