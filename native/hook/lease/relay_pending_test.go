package lease

import (
	"strings"
	"testing"
	"time"
)

func peerEndpoint(t *testing.T) *Hook {
	t.Helper()
	sandbox(t)
	t.Setenv("AICO_WIDGET_ID", "abcd1234")
	t.Setenv("AICO_AGENT_SLUG", "aico-agent")
	fake.Sessions = []map[string]any{{"id": "abcd1234", "tool": "aico-agent", "projectId": "demo", "status": "running"}}
	h := New(testConfig(), nil)
	h.BindSession()
	return h
}

func acceptRelay(msg map[string]any) (int, any) {
	return 200, map[string]any{"id": msg["id"], "accepted": true}
}

func TestRemoteFYIRetryIsVisibleWithoutNewMail(t *testing.T) {
	h := peerEndpoint(t)
	opts := SendOpts{Host: "peer", To: "1234abcd@peer", ToWindow: "1234abcd", FromWindow: "abcd1234", Project: "demo", FYI: true, Text: "new\nline"}
	if _, _, err := h.Send(opts); err == nil || len(h.Rows()) != 0 {
		t.Fatal("invalid remote text must not create a delivery attempt")
	}
	opts.Text = "another update"
	row, _, err := h.Send(opts)
	if err != nil || h.Relay(row, "send") == nil || len(h.ReadInbox()) != 1 || len(h.PendingIDs()) != 0 {
		t.Fatalf("missing FYI retry: %v %v", err, h.Rows())
	}
	fake.Relay = acceptRelay
	if err = h.Relay(row, "send"); err != nil || len(h.Inbox()) != 0 {
		t.Fatalf("accepted FYI still pending: %v %v", err, h.Rows())
	}
}

func TestRemoteAckFailureIsRetryableOnlyByItsAuthor(t *testing.T) {
	h := peerEndpoint(t)
	const id = "234abc"
	fake.Put(coordDoc, map[string]any{"messages": []map[string]any{{
		"id": id, "host": "peer", "project": "demo", "created": stamp(time.Now()), "state": "open",
		"from": "1234abcd@peer", "to": "abcd1234", "from_window": "1234abcd", "to_window": "abcd1234",
		"outgoing": false, "text": "please review",
	}}})
	for _, note := range []string{strings.Repeat("é", MaxText+1), "a\nb", "a\x1bb", "a\u200bb", "a\u2028b", "a\u2029b"} {
		if _, err := h.Ack(id, "yes", note); err == nil {
			t.Errorf("accepted invalid remote note %q", note)
		}
	}
	if row := h.Rows()[0]; row["state"] != "open" || truthy(row["relay_pending"]) {
		t.Fatalf("invalid notes changed the request: %v", row)
	}
	first, err := h.Ack(id, "yes", strings.Repeat("é", MaxText))
	if err != nil || h.Relay(first, "ack") == nil {
		t.Fatalf("expected local ack while peer unavailable: %v", err)
	}
	if rows := h.ReadInbox(); len(rows) != 1 || rows[0]["relay_pending"] != true || rows[0]["state"] != "acked" {
		t.Fatalf("failed ack was lost: %v", rows)
	}
	if len(h.PendingIDs()) != 0 || len(agent(sidB, "").ReadInbox()) != 0 {
		t.Fatal("an outgoing retry must not appear as new mail or in another inbox")
	}
	second, err := h.Ack(id, "eta:5", "finishing review")
	if err != nil {
		t.Fatal(err)
	}
	fake.Relay = acceptRelay
	if err := h.Relay(first, "ack"); err == nil || h.Rows()[0]["relay_pending"] != true {
		t.Fatal("a late success consumed the replacement answer")
	}
	if err := h.Relay(second, "ack"); err != nil || len(h.Inbox()) != 0 || truthy(h.Rows()[0]["relay_pending"]) {
		t.Fatalf("accepted retry still pending: %v %v", h.Inbox(), err)
	}
}

func TestRemoteCloseRetainsRetryAfterLateSendSuccess(t *testing.T) {
	for _, withdraw := range []bool{true, false} {
		h := peerEndpoint(t)
		opts := SendOpts{Host: "peer", To: "1234abcd@peer", ToWindow: "1234abcd", FromWindow: "abcd1234", Project: "demo", Text: "review"}
		sent, _, err := h.Send(opts)
		if err != nil {
			t.Fatal(err)
		}
		id := str(sent["id"])
		if !withdraw {
			ack := copyRow(sent)
			ack["state"], ack["acked_at"], ack["relay_pending"] = "acked", stamp(time.Now()), false
			fake.Put(coordDoc, map[string]any{"messages": []map[string]any{ack}})
		}
		closed, err := h.Confirm(id, withdraw)
		if err != nil || h.Relay(closed, "close") == nil {
			t.Fatalf("expected failed remote close: %v", err)
		}
		fake.Relay = acceptRelay
		if err = h.Relay(sent, "send"); err == nil {
			t.Fatal("send acknowledged a later close")
		}
		if rows := h.ReadInbox(); len(rows) != 1 || rows[0]["state"] != "closed" || rows[0]["relay_pending"] != true ||
			len(agent(sidB, "").ReadInbox()) != 0 || len(h.PendingIDs()) != 0 {
			t.Fatalf("failed close is not isolated to its sender: %v", rows)
		}
		retry, err := h.Confirm(id, withdraw)
		if err != nil || h.Relay(retry, "close") != nil || len(h.Inbox()) != 0 || truthy(h.Rows()[0]["relay_pending"]) {
			t.Fatalf("accepted close still pending: %v %v", h.Inbox(), err)
		}
	}
}
